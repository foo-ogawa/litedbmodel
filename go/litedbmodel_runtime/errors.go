// litedbmodel v2 SCP — Error Mapping (Go port of src/scp/errors.ts).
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
	pgconn "github.com/jackc/pgx/v5/pgconn"

	sqlite "modernc.org/sqlite"
)

// SqlFailureKind is the SCP failure kind a SQL driver error maps to (errors.ts SqlFailureKind).
// @implements TX-14, API-1
type SqlFailureKind string

// @implements TX-14, API-1
const (
	KindConstraintViolation SqlFailureKind = "constraint_violation"  // UNIQUE/PK/CHECK/NOT NULL
	KindForeignKeyViolation SqlFailureKind = "foreign_key_violation" // FK constraint
	KindRetryable           SqlFailureKind = "retryable"             // BUSY/LOCKED (Policy: retry)
	KindDriverError         SqlFailureKind = "driver_error"          // anything else (loud, fail)
	// A write outside a transaction, and one in [DBModel.WithWriter]: no SQL was issued.
	KindWriteOutsideTransaction SqlFailureKind = "write_outside_transaction"
	KindWriteInReadOnlyContext  SqlFailureKind = "write_in_read_only_context"
)

// SqlFailure is a mapped SCP failure: the SCP Kind, the honored bc Policy, the original SQLite
// code, and a human message (errors.ts SqlFailure).
// @implements TX-14, API-1, SEC-2
type SqlFailure struct {
	Kind       SqlFailureKind
	Policy     string // bc PolicyKind: "fail" / "retry" / "continue"
	SqliteCode string
	Msg        string
	// wrapped retains the ORIGINAL concrete driver error (a live *pgconn.PgError / *mysql.MySQLError)
	// when this failure maps a live-DB driver error (Phase B / #83). mapSqliteError flattens the driver
	// error's TEXT into Msg, but a text string is opaque to errors.As — so isRetryableTxError's typed
	// SQLSTATE/errno extraction (the robust, driver-version-independent classifier) would be DEAD unless
	// the concrete error stays reachable. Unwrap() re-exposes it so errors.As(sqlFailure, &pg) traverses
	// to the *pgconn.PgError even at COMMIT time (where mapSqliteError wraps tx.Commit()'s error). nil
	// for a synthetically-constructed failure or an in-proc SQLite error (which carries its own typed
	// path via sqliteCodeString). This field is UNEXPORTED so it never touches the byte-identical
	// conformance surface (the corpus compares the encoded result, never the error struct).
	wrapped error
	// commitOutcomeUnknown marks a connection error raised by the COMMIT statement itself (#330): the
	// server may have committed before the response was lost, so the failure is NOT retryable
	// ([isRetryableTxError]) — re-running the body could write twice. Unexported (never on the
	// conformance surface).
	commitOutcomeUnknown bool
}

// @implements TX-14
func (e *SqlFailure) Error() string { return e.Msg }

// LimitExceededContext is the context a LimitExceededError was raised from (errors.ts
// LimitExceededContext; v1 LimitExceededError):
//   - "find"     — a top-level read exceeded findHardLimit. The read injects `LIMIT hardLimit + 1`
//     when the author set no explicit limit, so the reported Count is the N+1 fetch size: the TOTAL
//     is only known to be MORE than the limit.
//   - "relation" — a hasMany relation batch exceeded hasManyHardLimit. The read stops at the limit + 1 too,
//     so the TOTAL can be more than the reported Count.
//
// @implements LIMIT-1
type LimitExceededContext string

// @implements LIMIT-1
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
//     ("find"|"relation"), Model (the read model — for relation: the model that declares it),
//     Relation (the relation name, "relation" context only);
//   - message: `Query limit exceeded: <where> returned <count-phrase> records, but limit is <limit>.
//     This usually indicates a missing WHERE clause or an N+1 query pattern. Set a higher limit or
//     use pagination.` — "find" reports `more than <limit>` (N+1 fetch), "relation" reports
//     `<count>`, the limit + 1.
//
// NOT a SqlFailure: a runaway guard is a litedbmodel-level policy error, not a mapped driver failure,
// and it carries no SQLITE_ code (so the SQLITE_-keyed driver-error mapping propagates it unchanged).
// @implements LIMIT-1
type LimitExceededError struct {
	Limit    int
	Count    int
	Context  LimitExceededContext
	Model    string // present ("" ⇒ absent, encoded "unknown" in the message)
	Relation string // relation context only ("" ⇒ absent)
}

// @implements LIMIT-1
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

// checkHardLimit is the SHARED post-fetch runaway check (SSoT, epic #74) — the ONE
// `count > limit ⇒ *LimitExceededError` primitive the relation child-fetch guard (the `guard` control field the emitter bakes) calls, so no path
// re-implements the comparison or the error assembly (the message is rendered by `Error()`). The caller
// supplies the resolved `limit` (the cap baked on the compiled artifact), the fetched `count`, and the
// context/model/relation identity. nil when within the cap. Go twin of rust `LimitExceededError::check`.
// @implements LIMIT-1, GEN-10
func checkHardLimit(limit, count int, context LimitExceededContext, model, relation string) error {
	if count > limit {
		return &LimitExceededError{Limit: limit, Count: count, Context: context, Model: model, Relation: relation}
	}
	return nil
}

// Unwrap re-exposes the original wrapped driver error (Phase B / #83) so errors.As can reach a
// concrete live-DB error type (*pgconn.PgError / *mysql.MySQLError) through the mapped SqlFailure —
// keeping isRetryableTxError's typed SQLSTATE/errno classifier LOAD-BEARING (not dead code behind the
// string fallback). Returns nil when no driver error was wrapped.
// @implements TX-14
func (e *SqlFailure) Unwrap() error { return e.wrapped }

// primary result codes (code & 0xFF). Ported to the `SQLITE_*` string family errors.ts branches on.
// @implements TX-14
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
// @implements TX-14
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

// driverCode is the number the database gave err, with the database it comes from: "sqlite:SQLITE_…"
// (modernc sqlite, [sqliteCodeString]), "postgres:<SQLSTATE>" (*pgconn.PgError), "mysql:<errno>"
// (*mysql.MySQLError); errors.As reaches it through a mapped [SqlFailure]. "" for an error that carries
// none (a lost connection, an error of database/sql or of the library). The kind of a failure
// ([mapSqliteError]), whether a transaction may run again ([isRetryableTxError]) and whether the
// connection is lost ([IsConnectionError]) are all read from it.
// @implements TX-14
func driverCode(err error) string {
	if code := sqliteCodeString(err); code != "" {
		return "sqlite:" + code
	}
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		return "postgres:" + pg.Code
	}
	var my *gomysql.MySQLError
	if errors.As(err, &my) {
		return "mysql:" + strconv.Itoa(int(my.Number))
	}
	return ""
}

// codeConnection is what [failureOfCode] says of a number that means the connection is lost.
// @implements TX-14
const codeConnection SqlFailureKind = "connection"

// byCode is what a PostgreSQL / MySQL number ([driverCode]) says the failure is.
// @implements TX-14
var byCode = map[string]SqlFailureKind{
	"postgres:23502": KindConstraintViolation, // not_null_violation
	"postgres:23505": KindConstraintViolation, // unique_violation
	"postgres:23514": KindConstraintViolation, // check_violation
	"postgres:23P01": KindConstraintViolation, // exclusion_violation
	"postgres:23503": KindForeignKeyViolation, // foreign_key_violation
	"postgres:40001": KindRetryable,           // serialization_failure
	"postgres:40P01": KindRetryable,           // deadlock_detected
	"postgres:57P01": codeConnection,          // admin_shutdown: the server ended the connection
	"mysql:4031":     codeConnection,          // ER_CLIENT_INTERACTION_TIMEOUT: the server ended the connection, which nobody used
	"mysql:1048":     KindConstraintViolation, // ER_BAD_NULL_ERROR
	"mysql:1062":     KindConstraintViolation, // ER_DUP_ENTRY
	"mysql:3819":     KindConstraintViolation, // ER_CHECK_CONSTRAINT_VIOLATED
	"mysql:1216":     KindForeignKeyViolation, // ER_NO_REFERENCED_ROW
	"mysql:1217":     KindForeignKeyViolation, // ER_ROW_IS_REFERENCED
	"mysql:1451":     KindForeignKeyViolation, // ER_ROW_IS_REFERENCED_2
	"mysql:1452":     KindForeignKeyViolation, // ER_NO_REFERENCED_ROW_2
	"mysql:1205":     KindRetryable,           // ER_LOCK_WAIT_TIMEOUT
	"mysql:1213":     KindRetryable,           // ER_LOCK_DEADLOCK
}

// failureOfCode is what the number code ([driverCode]) of a PostgreSQL / MySQL failure says: a kind,
// [codeConnection], or "" for a number not in the table.
// @implements TX-14
func failureOfCode(code string) SqlFailureKind { return byCode[code] }

// mapSqliteError maps a caught driver error to an SqlFailure (errors.ts mapSqliteError, byte-true
// on kind/policy). The message is the driver's; a SQLite one leads with its `[SQLITE_*]` code, so that the
// code survives being wrapped. The driver error stays reachable (Unwrap), so its number is read through it.
// @implements TX-14
func mapSqliteError(err error) *SqlFailure {
	code := sqliteCodeString(err)
	if code == "" {
		msg := err.Error()
		switch kind := failureOfCode(driverCode(err)); kind {
		case KindConstraintViolation, KindForeignKeyViolation:
			return &SqlFailure{Kind: kind, Policy: "fail", Msg: msg, wrapped: err}
		case KindRetryable:
			return &SqlFailure{Kind: kind, Policy: "retry", Msg: msg, wrapped: err}
		}
		return &SqlFailure{Kind: KindDriverError, Policy: "fail", Msg: msg, wrapped: err}
	}
	tagged := fmt.Sprintf("[%s] %s", code, err.Error())
	if code == "SQLITE_CONSTRAINT_FOREIGNKEY" {
		return &SqlFailure{Kind: KindForeignKeyViolation, Policy: "fail", SqliteCode: code, Msg: tagged, wrapped: err}
	}
	if len(code) >= len("SQLITE_CONSTRAINT") && code[:len("SQLITE_CONSTRAINT")] == "SQLITE_CONSTRAINT" {
		return &SqlFailure{Kind: KindConstraintViolation, Policy: "fail", SqliteCode: code, Msg: tagged, wrapped: err}
	}
	if code == "SQLITE_BUSY" || code == "SQLITE_LOCKED" {
		return &SqlFailure{Kind: KindRetryable, Policy: "retry", SqliteCode: code, Msg: tagged, wrapped: err}
	}
	return &SqlFailure{Kind: KindDriverError, Policy: "fail", SqliteCode: code, Msg: tagged, wrapped: err}
}
