// litedbmodel v2 SCP — the **tx-completeness contract** (Phase B / #83, go port of
// `src/scp/tx-options.ts` + the rust `tx_options.rs`): the [TransactionOptions] shape + defaults,
// the [IsolationLevel] enum + per-dialect isolation-level SQL, the retryable-error classifier, and
// the write=tx guard errors ([writeOutsideTransaction] / [writeInReadOnly]).
//
// This is the go mirror of the Phase B **API REFERENCE** (`tx-options.ts`, #81): the option field
// names + defaults, guard-error semantics, isolation-level→SQL mapping per dialect,
// retryable-error classification, and retry-loop policy all match that contract exactly. It is
// dialect-neutral and driver-agnostic on purpose: [Transaction] (exec_context.go) consumes it;
// nothing here touches a connection. It layers the options/guards/retry/isolation on top of the
// Phase A [ExecutionContext] + owned-connection ownership ([WithTransactionDecided]); it does NOT
// re-implement connection ownership. It mirrors v1 `DBModel.ts` (`transaction` :2787,
// `checkWriteAllowed` :886, `isRetryableError` :2865) but on the SCP seam.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	gomysql "github.com/go-sql-driver/mysql"
	pgconn "github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/stdlib"
	sqlite "modernc.org/sqlite"
)

// ── Isolation level (the portable enum + per-dialect SQL) ─────────────────────

// IsolationLevel is one of the three portable SQL isolation levels the tx API exposes (matching the
// v2 public surface). READ UNCOMMITTED is deliberately NOT offered — neither PG (which silently
// upgrades it to READ COMMITTED) nor a correctness-minded default wants it, and omitting it keeps
// the ports' enum identical. The value maps to the canonical SQL phrase via [IsolationLevel.Phrase].
// The zero value [IsolationNone] means "no per-tx level requested" (the engine default; a bare
// BEGIN) — Go has no Option type, so the enum carries an explicit unset variant.
// @implements TX-10-1
type IsolationLevel int

// @implements TX-10-1
const (
	// IsolationNone requests NO per-transaction level (the engine default; a bare BEGIN). The zero
	// value, so an omitted TransactionOptions.Isolation naturally means "engine default".
	IsolationNone IsolationLevel = iota
	// IsolationReadCommitted — a statement sees rows committed before it began (no dirty reads).
	IsolationReadCommitted
	// IsolationRepeatableRead — a re-read inside one tx sees the SAME snapshot (no non-repeatable reads).
	IsolationRepeatableRead
	// IsolationSerializable — the strongest level; concurrent txs serialize (PG raises 40001 on write-skew).
	IsolationSerializable
)

// Phrase is the canonical SQL phrase for this level (e.g. `SERIALIZABLE`). Mirrors `isolationPhrase`.
// Fails-closed on an unknown/unset level (a corrupt value must NOT silently run at the engine
// default — that would hide a mis-set isolation), returning ("", err); [IsolationNone] is handled by
// the callers (a bare BEGIN) and never reaches here.
// @implements TX-10-1
func (l IsolationLevel) Phrase() (string, error) {
	switch l {
	case IsolationReadCommitted:
		return "READ COMMITTED", nil
	case IsolationRepeatableRead:
		return "REPEATABLE READ", nil
	case IsolationSerializable:
		return "SERIALIZABLE", nil
	default:
		return "", txFailure(fmt.Sprintf("scp tx: unknown isolation level '%d'", int(l)))
	}
}

// beginStatements returns the tx-start statements for `dialectName` at `isolation` (in issue order).
// Per-dialect because the three engines express per-transaction isolation DIFFERENTLY (mirror
// `beginStatements`):
//
//   - postgres: `BEGIN ISOLATION LEVEL <phrase>` — one statement, the level rides the BEGIN.
//   - mysql: `SET TRANSACTION ISOLATION LEVEL <phrase>` MUST precede `BEGIN` (it scopes the very
//     NEXT transaction only), so this returns TWO statements: the SET, then a bare `BEGIN`.
//   - sqlite: SQLite has NO per-transaction isolation-level knob — its isolation is a process/PRAGMA
//     property (`journal_mode=WAL` for snapshot reads), NOT a `BEGIN` clause. So an isolation
//     request on SQLite is a HARD ERROR here (we do NOT silently drop it — that would fake honoring
//     the level). Absent `isolation` SQLite emits a bare `BEGIN`.
//
// With [IsolationNone], every dialect emits a single bare `BEGIN` (the Phase A behavior).
// @implements TX-10-1
func beginStatements(dialectName string, isolation IsolationLevel) ([]string, error) {
	if isolation == IsolationNone {
		return []string{"BEGIN"}, nil
	}
	phrase, err := isolation.Phrase()
	if err != nil {
		return nil, err
	}
	switch dialectName {
	case "postgres":
		return []string{fmt.Sprintf("BEGIN ISOLATION LEVEL %s", phrase)}, nil
	case "mysql":
		// The SET scopes ONLY the next tx; it must be issued before BEGIN, on the SAME connection.
		return []string{fmt.Sprintf("SET TRANSACTION ISOLATION LEVEL %s", phrase), "BEGIN"}, nil
	case "sqlite":
		return nil, txFailure(fmt.Sprintf(
			"scp tx: SQLite does not support a per-transaction isolation level ('%s'). "+
				"SQLite isolation is a connection/PRAGMA property (e.g. journal_mode=WAL for snapshot "+
				"reads), not a BEGIN clause — set it on the connection, and omit "+
				"TransactionOptions.Isolation for SQLite.", phrase))
	default:
		return nil, txFailure(fmt.Sprintf("scp tx: unknown dialect '%s'", dialectName))
	}
}

// ── TransactionOptions (the Phase B public option shape) ──────────────────────

// TransactionOptions is the Phase B tx contract (mirrors v1 `TransactionOptions` in `src/types.ts`
// plus the new `isolation`, and the TS/rust `TransactionOptions`). Every field has a stable default
// via [DefaultTransactionOptions]; the field names + defaults match the other ports EXACTLY. NB the
// zero value is NOT the intended default (a zero RetryLimit would mean "never even try once") — a
// caller building options by hand should start from [DefaultTransactionOptions]. The [Transaction]
// entry itself normalizes (a zero RetryLimit floors to 1).
// @implements TX-10, TX-10-1
type TransactionOptions struct {
	// Isolation is the per-transaction isolation level. Issued via [beginStatements] on the tx-owned
	// connection (PostgreSQL: in the BEGIN; MySQL: a SET before it). [IsolationNone] ⇒ the engine default.
	// SQLite has no per-tx level ⇒ passing this on SQLite is an error.
	Isolation IsolationLevel
	// RetryOnError retries the whole tx on a retryable error (deadlock / serialization / connection).
	// Default true.
	RetryOnError bool
	// RetryLimit is the max attempts before giving up (the FIRST try counts as attempt 1). Default 3.
	RetryLimit int
	// RetryDurationMs is the backoff base in ms; attempt k waits `RetryDurationMs * 2^(k-1)`
	// (exponential). Default 200.
	RetryDurationMs int
	// RollbackOnly ROLLBACKs instead of COMMITting at the end of a SUCCESSFUL body (dry-run /
	// preview): the body runs and its result is returned, but NO change is committed. A body error
	// still ROLLBACKs + re-raises as usual. Default false.
	RollbackOnly bool
	// Connection is the connection the transaction runs on, instead of taking one ([DBModel.AcquireConnection],
	// [ConnectionOf]). The transaction does not release it. A connection error on it is not retried, and a deadlock is
	// retried on the same connection. Inside a transaction it is the connection of that transaction, or a failure.
	Connection *AcquiredConnection
}

// DefaultTransactionOptions returns the Phase B defaults (mirror TS `resolveTxOptions` / rust
// `TransactionOptions::default`: RetryOnError=true, RetryLimit=3, RetryDurationMs=200,
// RollbackOnly=false, Isolation=none). NB this DIFFERS from the v1 defaults (retry OFF, 100ms) — the
// v2 Phase B contract (`tx-options.ts`) is the SSoT the 5 ports mirror, and it defaults retry ON
// with a 200ms base.
// @implements TX-10
func DefaultTransactionOptions() TransactionOptions {
	return TransactionOptions{
		Isolation:       IsolationNone,
		RetryOnError:    true,
		RetryLimit:      3,
		RetryDurationMs: 200,
		RollbackOnly:    false,
	}
}

// ── Retryable-error classification (per dialect) ──────────────────────────────

// isRetryableTxError reports whether `err` is a RETRYABLE transaction failure — a deadlock, a
// serialization failure, or a broken connection — for which re-running the whole transaction can
// succeed. A failure the database gave a number ([driverCode]: PG SQLSTATE via *pgconn.PgError.Code,
// MySQL errno via *mysql.MySQLError.Number, reached through a mapped [SqlFailure] by Unwrap) is decided
// by that number only; the v1 message substrings decide only a failure without one (mirrors TS
// `isRetryableTxError` / rust `is_retryable_tx_error`). A data conflict (unique/FK/check) is NOT
// retryable — re-running would fail identically.
//
// Codes (per dialect):
//   - postgres SQLSTATE: `40001` serialization_failure, `40P01` deadlock_detected.
//   - mysql errno: `1213` ER_LOCK_DEADLOCK, `1205` ER_LOCK_WAIT_TIMEOUT.
//   - connection errors (either dialect): via [IsConnectionError] — a dropped/reset/refused
//     connection is retryable (reconnect on the next attempt).
//
// @implements TX-1, TX-14, TX-8-1, TX-8
func isRetryableTxError(err error) bool {
	if err == nil {
		return false
	}
	// A connection error at COMMIT has an unknown outcome — never re-run the body (see SqlFailure).
	var sf *SqlFailure
	if errors.As(err, &sf) && sf.commitOutcomeUnknown {
		return false
	}
	// A transaction closed under a still-running query is never retried, even when its cause (the body's
	// error, reachable through Unwrap) is a retryable one.
	if errors.As(err, &sf) && sf.Kind == "transaction_closed" {
		return false
	}
	if IsConnectionError(err) {
		return true
	}
	if code := driverCode(err); code != "" {
		return failureOfCode(code) == KindRetryable
	}
	// A failure without a number: the v1 message substrings (driver-version-independent phrasing).
	m := err.Error()
	return strings.Contains(m, "The transaction might succeed if retried") ||
		strings.Contains(m, "try restarting transaction") ||
		strings.Contains(m, "could not serialize access due to concurrent update") ||
		strings.Contains(m, "could not serialize access") ||
		strings.Contains(m, "Deadlock found") ||
		strings.Contains(m, "deadlock detected") ||
		strings.Contains(m, "Lock wait timeout exceeded")
}

// IsConnectionError reports whether `err` is a broken/stale connection (retryable via reconnect). A
// failure the database gave a number ([driverCode]) is decided by the number (PG SQLSTATE 57P01
// admin_shutdown: the server ended this connection — pg_terminate_backend, a shutdown, a failover — and
// answers the statement in flight with it before closing); one without a number by a message/-code
// heuristic matching `src/connection-errors.ts` (`isConnectionError`) plus the go driver-closed
// phrasings. A dropped/reset/refused connection reconnects on the next attempt (a fresh pooled
// connection / *sql.Tx). database/sql's own sentinels (sql.ErrConnDone / driver.ErrBadConn) are also
// treated as connection errors.
// @implements TX-8-1, TX-11, TX-14
func IsConnectionError(err error) bool {
	if err == nil {
		return false
	}
	if code := driverCode(err); code != "" {
		return failureOfCode(code) == codeConnection
	}
	m := err.Error()
	return strings.Contains(m, "Connection terminated") ||
		strings.Contains(m, "Client has encountered a connection error") ||
		strings.Contains(m, "ECONNRESET") ||
		strings.Contains(m, "ECONNREFUSED") ||
		strings.Contains(m, "Connection lost") ||
		strings.Contains(m, "This socket has been ended by the other party") ||
		strings.Contains(m, "EPIPE") ||
		strings.Contains(m, "PROTOCOL_CONNECTION_LOST") ||
		// go database/sql + pgx/go-sql-driver connection-closed phrasings.
		strings.Contains(m, "connection closed") ||
		strings.Contains(m, "connection was closed") ||
		strings.Contains(m, "bad connection") ||
		strings.Contains(m, "invalid connection") ||
		strings.Contains(m, "broken pipe") ||
		strings.Contains(m, "connection reset by peer") ||
		strings.Contains(m, "sql: connection is already closed")
}

// ── write=tx guards (mirror v1 `checkWriteAllowed`, DBModel.ts:886) ────────────

// writeOutsideTransaction is the write=tx guard error: a write issued OUTSIDE a [Transaction]
// boundary. Mirrors v1 `WriteOutsideTransactionError` (the TS `WriteOutsideTransactionError` / rust
// `write_outside_transaction`). A [SqlFailure] with Kind = "write_outside_transaction" so the
// runtime surfaces it uniformly.
// @implements TX-9
func writeOutsideTransaction(operation string, model string) *SqlFailure {
	return &SqlFailure{
		Kind:   KindWriteOutsideTransaction,
		Policy: "fail",
		Msg:    fmt.Sprintf("Write operation %q%s requires a transaction. %s", operation, onModel(model), useTransaction),
	}
}

const useTransaction = "Use DBModel.Transaction to wrap write operations."

// writeAfterOwnEnd is [writeOutsideTransaction] for a write issued after the transaction function ended its transaction with
// a COMMIT or a ROLLBACK of its own.
// @implements TX-9
func writeAfterOwnEnd(operation string) *SqlFailure {
	f := writeOutsideTransaction(operation, "")
	f.Msg = strings.TrimSuffix(f.Msg, useTransaction) +
		"The function ended its transaction with a COMMIT or a ROLLBACK of its own: open another one. " + useTransaction
	return f
}

// @implements TX-9
func onModel(model string) string {
	if model == "" {
		return ""
	}
	return " on " + model
}

// writeInReadOnly is the write=tx guard error: a write issued in a READ-ONLY scope. Mirrors v1
// `WriteInReadOnlyContextError` (the TS `WriteInReadOnlyContextError` / rust `write_in_read_only`).
// @implements RW-3
func writeInReadOnly(operation string, model string) *SqlFailure {
	return &SqlFailure{
		Kind:   KindWriteInReadOnlyContext,
		Policy: "fail",
		Msg:    fmt.Sprintf("Write operation %q%s is not allowed in read-only context", operation, onModel(model)),
	}
}

// transactionClosed is raised for a statement issued on a transaction's ctx after the transaction
// function settled (Go twin of the TS `TransactionClosedError`). A [SqlFailure] with
// Kind = "transaction_closed".
// @implements TX-2, TX-3, TX-3-1
func transactionClosed() *SqlFailure {
	return &SqlFailure{
		Kind:   "transaction_closed",
		Policy: "fail",
		Msg: "Query issued after the transaction function settled. " +
			"Await every query started inside DBModel.transaction() before returning.",
	}
}

// transactionRolledBack is the outcome of a transaction the server undid because a statement in it failed, when the
// transaction function went on and returned without an error; on MySQL and SQLite every later statement of the
// transaction fails with it too. A [SqlFailure] with Kind = "transaction_rolled_back" that wraps the statement's
// failure, cause: when that one is retryable (a deadlock), so is the transaction ([isRetryableTxError] reaches it).
// savepoint: a savepoint would have kept the transaction (PostgreSQL).
// @implements TX-13
func transactionRolledBack(cause error, savepoint bool) *SqlFailure {
	advice := "Let that error leave the transaction."
	if savepoint {
		advice = "Let that error leave the transaction, or run the statement in a savepoint."
	}
	return &SqlFailure{Kind: "transaction_rolled_back", Policy: "fail", wrapped: cause,
		Msg: "The transaction was rolled back: a statement in it failed, and nothing was saved. " + advice}
}

// pgCode is the PostgreSQL SQLSTATE of err; "" for an error of another kind.
// @implements TX-13
func pgCode(err error) string {
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		return pg.Code
	}
	return ""
}

// undoneByServer reports that a statement's failure ended the whole transaction open on conn, so that a later
// statement would commit by itself. MySQL does so on a deadlock, and on a lock wait timeout when the server is set to;
// SQLite on ON CONFLICT ROLLBACK, RAISE(ROLLBACK), an interrupted write and some I/O failures. PostgreSQL does not: it
// refuses what follows ([pgInFailedTransaction]). conn: nil for a connection the host supplied (asked only on errno 1213).
// @implements TX-13
func undoneByServer(conn *sql.Conn, err error) bool {
	var my *gomysql.MySQLError
	if errors.As(err, &my) && my.Number == 1213 {
		return true
	}
	if conn == nil {
		return false
	}
	ctx := context.Background()
	if errors.As(err, &my) && my.Number == 1205 {
		var whole int
		e := conn.QueryRowContext(ctx, "SELECT @@innodb_rollback_on_timeout").Scan(&whole)
		return e == nil && whole == 1
	}
	isSqlite := false
	_ = conn.Raw(func(driverConn any) error { _, isSqlite = driverConn.(sqlite.FileControl); return nil })
	if !isSqlite {
		return false
	}
	// The driver does not tell whether a transaction is open. SQLite refuses a BEGIN inside one.
	if _, e := conn.ExecContext(ctx, "BEGIN"); e != nil {
		return false
	}
	_, _ = conn.ExecContext(ctx, "ROLLBACK")
	return true
}

// pgInFailedTransaction reports that a statement of the PostgreSQL transaction open on conn failed and no savepoint
// undid it, so that the server answers its COMMIT with a ROLLBACK and no error. Read from what pgx keeps of the server's
// last answer; false for a connection of another driver, or one the host supplied (nil).
// @implements TX-13
func pgInFailedTransaction(conn *sql.Conn) bool {
	return conn != nil && pgTxStatus(conn) == 'E'
}

// pgTxStatus is what the server last said of a PostgreSQL connection: 'I' for idle, 'T' in a transaction, 'E' in a failed one.
// It is 0 for a connection of another driver.
// @implements TX-13, PERF-1-1
func pgTxStatus(conn *sql.Conn) (status byte) {
	_ = conn.Raw(func(driverConn any) error {
		if c, ok := driverConn.(*stdlib.Conn); ok {
			status = c.Conn().PgConn().TxStatus()
		}
		return nil
	})
	return status
}

// begunByHand reports that the application has a transaction open on conn that it began itself. Nothing is sent. SQLite's driver
// does not tell, and refuses the BEGIN ([refusedInside]); a MySQL connection the application opened itself is asked ([openOnMysql]).
// @implements TX-10-3
func begunByHand(conn *sql.Conn) (open bool) {
	if conn == nil {
		return false
	}
	_ = conn.Raw(func(driverConn any) error {
		switch c := driverConn.(type) {
		case *stdlib.Conn:
			status := c.Conn().PgConn().TxStatus()
			open = status == 'T' || status == 'E'
		case *scpMysqlConn:
			open = c.inTx
		}
		return nil
	})
	return open
}

// openOnMysql asks MySQL whether a transaction is open on conn, where the application opened conn itself: the statement fails while
// one is open, which stays as it is, and otherwise has the next transaction read and write as the session does. A SET TRANSACTION
// READ ONLY of the application, which is of the next transaction only, is gone then; its isolation level is not.
// @implements TX-10-3
func openOnMysql(conn *sql.Conn) bool {
	if conn == nil || conn.Raw(func(driverConn any) error {
		if _, ours := driverConn.(*scpMysqlConn); ours {
			return errors.New("it knows")
		}
		return nil
	}) != nil {
		return false
	}
	_, err := conn.ExecContext(context.Background(), "SET @@transaction_read_only = @@session.transaction_read_only")
	var failure *gomysql.MySQLError
	return errors.As(err, &failure) && failure.Number == 1568 // ER_CANT_CHANGE_TX_CHARACTERISTICS
}

// errBegunByHand refuses a transaction on a connection where the application has one open.
// @implements TX-10-3
var errBegunByHand = errors.New("cannot start a transaction within a transaction: the application has one open on the connection")

// refusedInside reports that SQLite refused a BEGIN inside a transaction, which stays open.
// @implements TX-10-3
func refusedInside(err error) bool {
	return sqliteCodeString(err) != "" && strings.Contains(err.Error(), "within a transaction")
}

// checkWriteAllowed enforces the write=tx guard (mirror v1 `DBModel._checkWriteAllowed`,
// DBModel.ts:886-896, + the TS `checkWriteAllowed` / rust `check_write_allowed`): a write in a
// read-only scope → [writeInReadOnly]; a write with NO active transaction → [writeOutsideTransaction].
// Called at every write ENTRY (create/update/delete/upsert/batch) BEFORE any SQL. The order matches
// v1: read-only is checked FIRST (a read-only scope is the more specific rejection).
//
// `inTransaction` / `readOnly` come from the CALLER's [ExecutionContext] (the explicit-ctx analogue
// of the TS async-local markers): a write inside [Transaction] runs with a tx-scoped ctx
// (inTransaction = true), a bare write with a base ctx (false).
// @implements TX-9, RW-3
func checkWriteAllowed(operation string, model string, inTransaction bool, readOnly bool) error {
	if readOnly {
		return writeInReadOnly(operation, model)
	}
	if !inTransaction {
		return writeOutsideTransaction(operation, model)
	}
	return nil
}

// txFailure is a plain tx-layer [SqlFailure] (unknown dialect / unsupported isolation).
// @implements TX-10-1
func txFailure(message string) *SqlFailure {
	return &SqlFailure{Kind: KindDriverError, Policy: "fail", Msg: message}
}

// SqlOutsideScopeError is the error of a statement issued on an ExecutionContext that has no connection
// scope: a connection is only taken inside a scope. Test it with errors.As.
// @implements REQ-1
type SqlOutsideScopeError struct{}

// @implements REQ-1
func (SqlOutsideScopeError) Error() string {
	return "litedbmodel: SQL outside a request scope — wrap the work in " +
		"`litedbmodel_runtime.Middleware.Run(ctx, func(ctx context.Context) error { … })` (a net/http " +
		"handler needs nothing: call with r.Context())"
}
