// litedbmodel v2 SCP — Error Mapping (Go port of src/scp/errors.ts; spec §11 item 5).
//
// Maps a SQLite driver error to an SCP SqlFailure: a structured Failure with a stable `Kind` and
// the bc Execution-Plan Policy the runtime honors (fail / retry / continue). The mapping is closed
// and explicit (no silent catch-all): an unrecognized SQLite code maps to `driver_error` /
// `fail` — loud, carrying the original code + message for diagnosis. Ported byte-true to errors.ts.

package litedbmodel_runtime

import (
	"errors"
	"fmt"
	"strconv"

	gomysql "github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5/pgconn"
	sqlite "modernc.org/sqlite"
)

// SqlFailureKind is the SCP failure kind a SQL driver error maps to (errors.ts SqlFailureKind).
type SqlFailureKind string

const (
	KindConstraintViolation SqlFailureKind = "constraint_violation"  // UNIQUE/PK/CHECK/NOT NULL
	KindForeignKeyViolation SqlFailureKind = "foreign_key_violation" // FK constraint
	KindRetryable           SqlFailureKind = "retryable"             // BUSY/LOCKED (Policy: retry)
	KindDriverError         SqlFailureKind = "driver_error"          // anything else (loud, fail)
)

// SqlFailure is a mapped SCP failure: the SCP Kind, the honored bc Policy, the original SQLite
// code, and a human message (errors.ts SqlFailure).
type SqlFailure struct {
	Kind SqlFailureKind
	// Constraint is the constraint a write violated; "" when the failure is not one, or names none.
	Constraint ConstraintKind
	Policy     string // bc PolicyKind: "fail" / "retry" / "continue"
	SqliteCode string
	Msg        string
	// wrapped retains the ORIGINAL concrete driver error (a live *pgconn.PgError / *mysql.MySQLError)
	// when this failure maps a live-DB driver error (Phase B / #83). mapSqliteError flattens the driver
	// error's TEXT into Msg, but a text string is opaque to errors.As — so IsRetryableTxError's typed
	// SQLSTATE/errno extraction (the robust, driver-version-independent classifier) would be DEAD unless
	// the concrete error stays reachable. Unwrap() re-exposes it so errors.As(sqlFailure, &pg) traverses
	// to the *pgconn.PgError even at COMMIT time (where mapSqliteError wraps tx.Commit()'s error). nil
	// for a synthetically-constructed failure or an in-proc SQLite error (which carries its own typed
	// path via sqliteCodeString). This field is UNEXPORTED so it never touches the byte-identical
	// conformance surface (the corpus compares the encoded result, never the error struct).
	wrapped error
	// commitOutcomeUnknown marks a connection error raised by the COMMIT statement itself (#330): the
	// server may have committed before the response was lost, so the failure is NOT retryable
	// ([IsRetryableTxError]) — re-running the body could write twice. Unexported (never on the
	// conformance surface).
	commitOutcomeUnknown bool
}

func (e *SqlFailure) Error() string { return e.Msg }

// LimitExceededContext is the context a LimitExceededError was raised from (errors.ts
// LimitExceededContext; spec §E-2 / v1 LimitExceededError):
//   - "find"     — a top-level read exceeded findHardLimit. The read injects `LIMIT hardLimit + 1`
//     when the author set no explicit limit, so the reported Count is the N+1 fetch size: the TOTAL
//     is only known to be MORE than the limit.
//   - "relation" — a hasMany relation batch exceeded hasManyHardLimit. The batch is fetched in full
//     (no N+1), so the reported Count is the EXACT batch total.
type LimitExceededContext string

const (
	LimitContextFind     LimitExceededContext = "find"
	LimitContextRelation LimitExceededContext = "relation"
)

// LimitExceededError is the SHARED cross-language runaway-prevention contract (Phase E-2, epic #74;
// Go port of src/scp/errors.ts LimitExceededError). Thrown post-fetch when a read / relation batch
// returns MORE rows than the configured hard limit baked onto the artifact, so an accidental
// missing-WHERE / N+1 pattern fails LOUD instead of loading an unbounded result.
//
// Byte-for-byte mirror of the TS reference error shape (#99):
//   - fields: Limit (the cap), Count (rows fetched — see LimitExceededContext), Context
//     ("find"|"relation"), Model (the read/parent model — for relation: the relation TARGET TABLE),
//     Relation (the relation name, "relation" context only);
//   - message: `Query limit exceeded: <where> returned <count-phrase> records, but limit is <limit>.
//     This usually indicates a missing WHERE clause or an N+1 query pattern. Set a higher limit or
//     use pagination.` — "find" reports `more than <limit>` (N+1 fetch), "relation" reports the
//     exact `<count>`.
//
// NOT a SqlFailure: a runaway guard is a litedbmodel-level policy error, not a mapped driver failure,
// and it carries no SQLITE_ code (so the SQLITE_-keyed driver-error mapping propagates it unchanged).
type LimitExceededError struct {
	Limit    int
	Count    int
	Context  LimitExceededContext
	Model    string // present ("" ⇒ absent, encoded "unknown" in the message)
	Relation string // relation context only ("" ⇒ absent)
}

// @implements FR-404
func (e *LimitExceededError) Error() string {
	var where string
	var countPhrase string
	if e.Context == LimitContextFind {
		model := e.Model
		if model == "" {
			model = "unknown"
		}
		where = fmt.Sprintf("find() on %s", model)
		countPhrase = fmt.Sprintf("more than %d", e.Limit)
	} else {
		relation := e.Relation
		if relation == "" {
			relation = "unknown"
		}
		model := e.Model
		if model == "" {
			model = "unknown"
		}
		where = fmt.Sprintf("relation '%s' on %s", relation, model)
		countPhrase = fmt.Sprintf("%d", e.Count)
	}
	return fmt.Sprintf("Query limit exceeded: %s returned %s records, "+
		"but limit is %d. This usually indicates a missing WHERE clause or "+
		"an N+1 query pattern. Set a higher limit or use pagination.",
		where, countPhrase, e.Limit)
}

// checkHardLimit is the SHARED post-fetch runaway check (SSoT, spec §E-2 / epic #74) — the ONE
// `count > limit ⇒ *LimitExceededError` primitive BOTH the native-read find guard ([CheckFindHardLimit])
// and the relation child-fetch guard (the `guard` control field the emitter bakes) call, so no path
// re-implements the comparison or the error assembly (the message is rendered by `Error()`). The caller
// supplies the resolved `limit` (the cap baked on the compiled artifact), the fetched `count`, and the
// context/model/relation identity. nil when within the cap. Go twin of rust `LimitExceededError::check`.
// @implements FR-803
func checkHardLimit(limit, count int, context LimitExceededContext, model, relation string) error {
	if count > limit {
		return &LimitExceededError{Limit: limit, Count: count, Context: context, Model: model, Relation: relation}
	}
	return nil
}

// CheckFindHardLimit is the FIND-context runaway guard for the native read plane (rust
// `check_find_hard_limit`): a top-level read injects `LIMIT hardLimit + 1`, then this checks the fetched
// `count` against the cap — `count > limit ⇒ *LimitExceededError`, else nil. Delegates the comparison to
// the shared [checkHardLimit] SSoT (relation ctx has no bearing here). It is an AVAILABLE guard the
// consumer invokes around a find-hard-limit read; like rust's, it is NOT wired into the op-agnostic
// transport (the current 19 ops bake explicit bounded LIMITs into SQL, so none inject a find cap).
func CheckFindHardLimit(limit, count int, model string) error {
	return checkHardLimit(limit, count, LimitContextFind, model, "")
}

// Unwrap re-exposes the original wrapped driver error (Phase B / #83) so errors.As can reach a
// concrete live-DB error type (*pgconn.PgError / *mysql.MySQLError) through the mapped SqlFailure —
// keeping IsRetryableTxError's typed SQLSTATE/errno classifier LOAD-BEARING (not dead code behind the
// string fallback). Returns nil when no driver error was wrapped.
func (e *SqlFailure) Unwrap() error { return e.wrapped }

// driverCode is the stable code of the database error in err's chain — "pg 23505" (SQLSTATE), "mysql 1062" (errno),
// "sqlite 2067" (the extended result code, or the primary one when it says no more) — or "" when there is none. A failure is told apart by its code only:
// its text may hold any value a statement was given.
// @implements FR-401
func driverCode(err error) string {
	var pg *pgconn.PgError
	var my *gomysql.MySQLError
	var lite *sqlite.Error
	switch {
	case errors.As(err, &pg):
		return "pg " + pg.Code
	case errors.As(err, &my):
		return "mysql " + strconv.Itoa(int(my.Number))
	case errors.As(err, &lite):
		if code := "sqlite " + strconv.Itoa(lite.Code()); failureClasses[code].kind != "" {
			return code
		}
		return "sqlite " + strconv.Itoa(lite.Code()&0xFF)
	}
	return ""
}

// ConstraintKind says which constraint a write violated.
type ConstraintKind string

const (
	ConstraintUnique     ConstraintKind = "unique" // a primary key too
	ConstraintForeignKey ConstraintKind = "foreign_key"
	ConstraintNotNull    ConstraintKind = "not_null"
	ConstraintCheck      ConstraintKind = "check"
)

type failureClass struct {
	kind       SqlFailureKind
	constraint ConstraintKind
}

// failureClasses is what the databases' codes mean; a code that is not here is a [KindDriverError].
var failureClasses map[string]failureClass

func init() {
	failureClasses = map[string]failureClass{}
	for class, codes := range map[failureClass][]string{
		{KindConstraintViolation, ConstraintUnique}:     {"pg 23505", "mysql 1062", "mysql 1022", "mysql 1169", "mysql 1586", "sqlite 2067", "sqlite 1555"},
		{KindForeignKeyViolation, ConstraintForeignKey}: {"pg 23503", "pg 23001", "mysql 1451", "mysql 1452", "mysql 1216", "mysql 1217", "sqlite 787"},
		{KindConstraintViolation, ConstraintNotNull}:    {"pg 23502", "mysql 1048", "mysql 1364", "sqlite 1299"},
		{KindConstraintViolation, ConstraintCheck}:      {"pg 23514", "mysql 3819", "mysql 4025", "sqlite 275"},
		{KindConstraintViolation, ""}:                   {"pg 23P01", "pg 23000", "sqlite 19"},
		{KindRetryable, ""}:                             {"pg 40001", "pg 40P01", "mysql 1213", "mysql 1205", "sqlite 5", "sqlite 6"},
	} {
		for _, code := range codes {
			failureClasses[code] = class
		}
	}
}

// SqlFailureOf is the SQL failure in err's chain: what kind it is, which constraint it violated, and — through
// errors.As — the driver's own error (*pgconn.PgError, *mysql.MySQLError, *sqlite.Error). nil when err is not one.
// @implements FR-402
func SqlFailureOf(err error) *SqlFailure {
	var f *SqlFailure
	if errors.As(err, &f) {
		return f
	}
	if driverCode(err) == "" {
		return nil
	}
	return mapSqliteError(err)
}

// primary result codes (code & 0xFF). Ported to the `SQLITE_*` string family errors.ts branches on.
const (
	rcConstraint = 19
	rcBusy       = 5
	rcLocked     = 6
	// extended: SQLITE_CONSTRAINT_FOREIGNKEY = 787 (19 | (3<<8))
	rcConstraintForeignKey = 787
)

// sqliteCodeString returns the `SQLITE_*` string code for a caught driver error, or "" if the
// error is not a modernc sqlite Error. It reproduces the string codes errors.ts branches on
// (better-sqlite3 exposes them as strings).
func sqliteCodeString(err error) string {
	var se *sqlite.Error
	if !errors.As(err, &se) {
		return ""
	}
	ext := se.Code()
	switch ext {
	case rcConstraintForeignKey:
		return "SQLITE_CONSTRAINT_FOREIGNKEY"
	}
	switch ext & 0xFF {
	case rcConstraint:
		return "SQLITE_CONSTRAINT" // UNIQUE/PRIMARYKEY/CHECK/NOTNULL/… family
	case rcBusy:
		return "SQLITE_BUSY"
	case rcLocked:
		return "SQLITE_LOCKED"
	}
	return fmt.Sprintf("SQLITE_%d", ext)
}

// mapSqliteError maps a caught driver error to an SqlFailure (errors.ts mapSqliteError). The message is the
// driver's; a SQLite one embeds the `[SQLITE_*]` code so it survives being wrapped.
func mapSqliteError(err error) *SqlFailure {
	class, known := failureClasses[driverCode(err)]
	if !known {
		class.kind = KindDriverError
	}
	f := &SqlFailure{Kind: class.kind, Constraint: class.constraint, Policy: "fail", SqliteCode: sqliteCodeString(err), wrapped: err}
	if f.Kind == KindRetryable {
		f.Policy = "retry"
	}
	f.Msg = err.Error()
	if f.SqliteCode != "" {
		f.Msg = "[" + f.SqliteCode + "] " + f.Msg
	}
	return f
}
