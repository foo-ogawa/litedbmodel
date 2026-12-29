// Phase B (#83, go) — UNIT tests for the tx-completeness primitives + the public Transaction()
// boundary. The go mirror of rust's tests inside exec_context.rs (`transaction_boundary_*`,
// `guard_*`, `retry_*`, `rollback_only_*`, `isolation_prelude_*`) and tx_options.rs's contract-shape
// tests. No live DB — a RECORDING sql/driver wraps in-proc SQLite (:memory:) and records every
// statement it prepares/execs + counts driver-level BeginTx / Commit / Rollback, so a Transaction()
// boundary's "exactly ONE BeginTx + ONE Commit on ONE *sql.Tx" claim is asserted at the DRIVER layer
// (the real proof the ambient JOIN opens no second physical tx). The live PG/MySQL multi-op
// atomicity + guard + isolation + real-contention retry proof lives in tx_boundary_livedb_test.go.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	gomysql "github.com/go-sql-driver/mysql"
	pgconn "github.com/jackc/pgx/v5/pgconn"
	sqlited "modernc.org/sqlite"
)

// ── The recording driver: wraps modernc SQLite, records SQL + counts tx lifecycle ──

// recSink is the shared recorder every wrapped connection writes to (SQL log + tx-lifecycle counts).
type recSink struct {
	mu       sync.Mutex
	log      []string // every statement prepared/exec'd/queried, in order (incl. SET/BEGIN? — see note)
	beginTx  int      // driver-level BeginTx calls
	commits  int      // driver-level Commit calls
	rolls    int      // driver-level Rollback calls
	distinct map[driver.Tx]struct{}
	// execHook, when set, runs for every statement exec'd on a wrapped connection (after it is recorded);
	// a non-nil return is surfaced as that statement's driver error (fault injection for tx-control).
	execHook func(query string) error
}

func (s *recSink) push(sql string) {
	s.mu.Lock()
	s.log = append(s.log, sql)
	s.mu.Unlock()
}
func (s *recSink) begin(tx driver.Tx) {
	s.mu.Lock()
	s.beginTx++
	if s.distinct == nil {
		s.distinct = map[driver.Tx]struct{}{}
	}
	s.distinct[tx] = struct{}{}
	s.mu.Unlock()
}
func (s *recSink) snapshot() (log []string, beginTx, commits, rolls, distinct int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.log...), s.beginTx, s.commits, s.rolls, len(s.distinct)
}

// reset clears the recorded log + the (legacy) driver-level counters — so a test can measure ONE
// boundary in isolation. Phase D (#94) assertions read txControlCounts (the seam-visible SQL log).
func (s *recSink) reset() {
	s.mu.Lock()
	s.log = nil
	s.beginTx, s.commits, s.rolls, s.distinct = 0, 0, 0, nil
	s.mu.Unlock()
}

// txControlCounts counts the runtime's OWN tx-control SQL as it appears in the recorded statement log
// (Phase D / #94 — the tx runtime now issues BEGIN/COMMIT/ROLLBACK as REAL SQL strings THROUGH the seam
// on the owned *sql.Conn, so the driver-level BeginTx/Commit/Rollback counters are 0; the tx-control is
// OBSERVABLE as log entries — the very property that makes it middleware-visible). A leading BEGIN (any
// `BEGIN…` incl. `BEGIN ISOLATION LEVEL …`) counts as a begin.
func (s *recSink) txControlCounts() (begins, commits, rolls int) {
	log, _, _, _, _ := s.snapshot()
	for _, stmt := range log {
		u := strings.ToUpper(strings.TrimSpace(stmt))
		switch {
		case strings.HasPrefix(u, "BEGIN"):
			begins++
		case u == "COMMIT":
			commits++
		case u == "ROLLBACK":
			rolls++
		}
	}
	return begins, commits, rolls
}

// recDriver wraps a base sql/driver, recording into a per-DSN sink (looked up by DSN).
type recDriver struct{ base driver.Driver }

var recSinks sync.Map // dsn -> *recSink

func recSinkFor(dsn string) *recSink {
	v, _ := recSinks.LoadOrStore(dsn, &recSink{})
	return v.(*recSink)
}

var registerRecOnce sync.Once

func registerRecDriver() {
	registerRecOnce.Do(func() {
		sql.Register("sqlite-rec", recDriver{base: &sqlited.Driver{}})
	})
}

func (d recDriver) Open(name string) (driver.Conn, error) {
	c, err := d.base.Open(name)
	if err != nil {
		return nil, err
	}
	return &recConn{base: c, sink: recSinkFor(name)}, nil
}

type recConn struct {
	base driver.Conn
	sink *recSink
}

func (c *recConn) Prepare(query string) (driver.Stmt, error) {
	c.sink.push(query)
	st, err := c.base.Prepare(query)
	if err != nil {
		return nil, err
	}
	return st, nil
}
func (c *recConn) Close() error { return c.base.Close() }

func (c *recConn) Begin() (driver.Tx, error) { //nolint:staticcheck
	tx, err := c.base.Begin() //nolint:staticcheck
	if err != nil {
		return nil, err
	}
	c.sink.begin(tx)
	return &recTx{base: tx, sink: c.sink}, nil
}

func (c *recConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	var tx driver.Tx
	var err error
	if b, ok := c.base.(driver.ConnBeginTx); ok {
		tx, err = b.BeginTx(ctx, opts)
	} else {
		tx, err = c.base.Begin() //nolint:staticcheck
	}
	if err != nil {
		return nil, err
	}
	c.sink.begin(tx)
	return &recTx{base: tx, sink: c.sink}, nil
}

// PrepareContext / Query / Exec forwarding (SQLite driver implements the context variants).
func (c *recConn) PrepareContext(ctx context.Context, query string) (driver.Stmt, error) {
	c.sink.push(query)
	if pc, ok := c.base.(driver.ConnPrepareContext); ok {
		return pc.PrepareContext(ctx, query)
	}
	return c.base.Prepare(query)
}

// ExecContext / QueryContext forward to the base driver's context Execer/Queryer when it implements
// them (Phase D / #94): this is REQUIRED so an arg-less statement — notably the runtime's OWN
// BEGIN/COMMIT/ROLLBACK/SET tx-control, now issued as REAL SQL THROUGH the seam — takes the base
// driver's TEXT protocol instead of database/sql's Prepare-fallback. MySQL rejects BEGIN/COMMIT/SET
// through the prepared-statement protocol (Error 1295), so without this forward a wrapped MySQL conn
// would fail every tx-control. The SQL is recorded first (so txControlCounts observes it). If the base
// lacks the context Execer/Queryer, returning ErrSkip lets database/sql fall back to Prepare.
func (c *recConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	c.sink.push(query)
	c.sink.mu.Lock()
	hook := c.sink.execHook
	c.sink.mu.Unlock()
	if hook != nil {
		if err := hook(query); err != nil {
			return nil, err
		}
	}
	if ec, ok := c.base.(driver.ExecerContext); ok {
		return ec.ExecContext(ctx, query, args)
	}
	return nil, driver.ErrSkip
}

func (c *recConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	c.sink.push(query)
	if qc, ok := c.base.(driver.QueryerContext); ok {
		return qc.QueryContext(ctx, query, args)
	}
	return nil, driver.ErrSkip
}

type recTx struct {
	base driver.Tx
	sink *recSink
}

func (t *recTx) Commit() error {
	t.sink.mu.Lock()
	t.sink.commits++
	t.sink.mu.Unlock()
	return t.base.Commit()
}
func (t *recTx) Rollback() error {
	t.sink.mu.Lock()
	t.sink.rolls++
	t.sink.mu.Unlock()
	return t.base.Rollback()
}

var _ io.Closer = (*recConn)(nil)

// openRec opens a recording SQLite :memory: DB (a unique DSN per test → its own sink) seeded with the
// `t` table. SQLite :memory: is per-connection, so cap the pool to ONE connection (all tx + reads on
// the same in-memory DB).
func openRec(t *testing.T, dsn string) (*sql.DB, *recSink) {
	t.Helper()
	registerRecDriver()
	db, err := sql.Open("sqlite-rec", dsn)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	db.SetMaxOpenConns(1)
	for _, s := range []string{
		`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)`,
		`INSERT INTO t VALUES (1, 'a')`,
	} {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}
	return db, recSinkFor(dsn)
}

// ── tx_options.go contract-shape unit tests (mirror tx_options.rs tests) ───────

// @verifies TX-10
func TestDefaultsMatchThePhaseBContract(t *testing.T) {
	o := DefaultTransactionOptions()
	if !o.RetryOnError || o.RetryLimit != 3 || o.RetryDurationMs != 200 || o.RollbackOnly || o.Isolation != IsolationNone {
		t.Fatalf("defaults mismatch: %+v", o)
	}
}

// @verifies TX-10-1
func TestBeginStatementsPerDialect(t *testing.T) {
	cases := []struct {
		dialect string
		iso     IsolationLevel
		want    []string
	}{
		{"postgres", IsolationNone, []string{"BEGIN"}},
		{"postgres", IsolationSerializable, []string{"BEGIN ISOLATION LEVEL SERIALIZABLE"}},
		{"mysql", IsolationRepeatableRead, []string{"SET TRANSACTION ISOLATION LEVEL REPEATABLE READ", "BEGIN"}},
		{"mysql", IsolationNone, []string{"BEGIN"}},
	}
	for _, c := range cases {
		got, err := beginStatements(c.dialect, c.iso)
		if err != nil {
			t.Fatalf("%s/%d: %v", c.dialect, c.iso, err)
		}
		if fmt.Sprint(got) != fmt.Sprint(c.want) {
			t.Errorf("%s/%d: got %v want %v", c.dialect, c.iso, got, c.want)
		}
	}
}

// @verifies TX-10-1
func TestSqliteIsolationIsAHardError(t *testing.T) {
	if _, err := beginStatements("sqlite", IsolationSerializable); err == nil {
		t.Errorf("sqlite + isolation must be a hard error")
	}
	got, err := beginStatements("sqlite", IsolationNone)
	if err != nil || fmt.Sprint(got) != fmt.Sprint([]string{"BEGIN"}) {
		t.Errorf("sqlite bare BEGIN: got %v err %v", got, err)
	}
}

// @verifies TX-14
func TestRetryableClassification(t *testing.T) {
	// Typed PG serialization / deadlock codes (via errors.As on *pgconn.PgError).
	if !isRetryableTxError(&pgconn.PgError{Code: "40001", Message: "serialize"}) {
		t.Errorf("PG 40001 must be retryable")
	}
	if !isRetryableTxError(&pgconn.PgError{Code: "40P01", Message: "deadlock"}) {
		t.Errorf("PG 40P01 must be retryable")
	}
	// Typed MySQL deadlock / lock-wait errno (via *mysql.MySQLError).
	if !isRetryableTxError(&gomysql.MySQLError{Number: 1213, Message: "Deadlock found"}) {
		t.Errorf("MySQL 1213 must be retryable")
	}
	if !isRetryableTxError(&gomysql.MySQLError{Number: 1205, Message: "Lock wait timeout"}) {
		t.Errorf("MySQL 1205 must be retryable")
	}
	// String fallback (a re-surfaced SqlFailure without a number, read by its phrasing).
	if !isRetryableTxError(&SqlFailure{Kind: KindDriverError, Policy: "fail", Msg: "could not serialize access due to concurrent update (SQLSTATE 40001)"}) {
		t.Errorf("SQLSTATE-40001 message must be retryable")
	}
	// Connection error → retryable.
	if !isRetryableTxError(errors.New("Connection terminated unexpectedly")) {
		t.Errorf("connection error must be retryable")
	}
	// A data conflict is NOT retryable.
	if isRetryableTxError(&pgconn.PgError{Code: "23505", Message: "duplicate key"}) {
		t.Errorf("PG 23505 (unique) must NOT be retryable")
	}
	if isRetryableTxError(errors.New("some unrelated driver error")) {
		t.Errorf("unrelated error must NOT be retryable")
	}
}

// The typed-code path must be REACHABLE through a mapped SqlFailure (mapSqliteError wraps the concrete
// driver error; SqlFailure.Unwrap() re-exposes it) — the regression guard against the errors.As block
// silently rotting into dead code. With the string fallback DISABLED, a mapped *pgconn.PgError /
// *mysql.MySQLError must STILL classify as retryable purely via errors.As on the wrapped error.
// @verifies TX-14
func TestTypedRetryablePathReachableThroughMappedFailure(t *testing.T) {
	// mapSqliteError treats a non-SQLite error as a live-DB error and wraps it (wrapped: err).
	pgMapped := mapSqliteError(&pgconn.PgError{Code: "40001", Message: "could not serialize"})
	myMapped := mapSqliteError(&gomysql.MySQLError{Number: 1213, Message: "Deadlock found"})

	// errors.As must traverse the mapped SqlFailure → its wrapped concrete driver error.
	var pg *pgconn.PgError
	if !errors.As(error(pgMapped), &pg) || pg.Code != "40001" {
		t.Fatalf("mapped PG failure must expose the concrete *pgconn.PgError via Unwrap(): got %v", pg)
	}
	var my *gomysql.MySQLError
	if !errors.As(error(myMapped), &my) || my.Number != 1213 {
		t.Fatalf("mapped MySQL failure must expose the concrete *mysql.MySQLError via Unwrap(): got %v", my)
	}

	// A mapped failure is decided by its number: 40001 / 1213 are retryable, and a 1062 / 23505 is
	// NOT, even when its text reads like a deadlock (the text is not read for a numbered failure).
	if !isRetryableTxError(error(pgMapped)) {
		t.Errorf("mapped PG 40001 must be retryable by its number")
	}
	if !isRetryableTxError(error(myMapped)) {
		t.Errorf("mapped MySQL 1213 must be retryable by its number")
	}
	if isRetryableTxError(error(mapSqliteError(&pgconn.PgError{Code: "23505", Message: "unique (deadlock detected)"}))) {
		t.Errorf("mapped PG 23505 (unique) must NOT be retryable")
	}
	dup := mapSqliteError(&gomysql.MySQLError{Number: 1062, Message: "Duplicate entry 'Deadlock found 1213' for key 'users.email'"})
	if isRetryableTxError(error(dup)) {
		t.Errorf("mapped MySQL 1062 must NOT be retryable, whatever its text")
	}
	if !IsConnectionError(mapSqliteError(&gomysql.MySQLError{Number: 4031, Message: "The client was disconnected by the server because of inactivity."})) {
		t.Errorf("MySQL 4031 must be a connection error")
	}
	if IsConnectionError(error(mapSqliteError(&gomysql.MySQLError{Number: 1062, Message: "Duplicate entry 'connection closed'"}))) {
		t.Errorf("mapped MySQL 1062 must NOT be a connection error, whatever its text")
	}
}

// The kind of a PostgreSQL / MySQL failure comes from its number, and its message is the driver's.
// @verifies TX-14
func TestMapSqliteErrorKindsLiveDbFailuresByNumber(t *testing.T) {
	cases := []struct {
		err  error
		kind SqlFailureKind
	}{
		{&pgconn.PgError{Code: "23505", Message: "duplicate key value violates unique constraint \"u\""}, KindConstraintViolation},
		{&pgconn.PgError{Code: "23503", Message: "insert or update violates foreign key constraint"}, KindForeignKeyViolation},
		{&pgconn.PgError{Code: "40001", Message: "could not serialize access"}, KindRetryable},
		{&pgconn.PgError{Code: "42P01", Message: "relation does not exist"}, KindDriverError},
		{&gomysql.MySQLError{Number: 1062, Message: "Duplicate entry '1' for key 'PRIMARY'"}, KindConstraintViolation},
		{&gomysql.MySQLError{Number: 1452, Message: "Cannot add or update a child row"}, KindForeignKeyViolation},
		{&gomysql.MySQLError{Number: 1213, Message: "Deadlock found"}, KindRetryable},
	}
	for _, c := range cases {
		f := mapSqliteError(c.err)
		if f.Kind != c.kind {
			t.Errorf("%v: kind = %q, want %q", c.err, f.Kind, c.kind)
		}
		if want := c.err.Error(); f.Msg != want {
			t.Errorf("message = %q, want %q", f.Msg, want)
		}
	}
}

// A failure without a number is decided by the phrasing of its text, never by the digits in it.
// @verifies TX-14
func TestFailureWithoutANumberIsNotRetriedForTheDigitsInItsText(t *testing.T) {
	for _, m := range []string{
		"Duplicate entry '1213' for key 'users.code'",
		"Duplicate entry '1205' for key 'users.code'",
		"value 40001 is out of range",
		"no row with code 40P01",
	} {
		if isRetryableTxError(errors.New(m)) {
			t.Errorf("%q must NOT be retryable", m)
		}
	}
}

// @verifies TX-9-01, RW-3
func TestGuardOrderReadOnlyFirst(t *testing.T) {
	// Read-only is rejected FIRST (more specific), even with no active tx.
	e := checkWriteAllowed("INSERT", "users", false, true)
	if f, ok := e.(*SqlFailure); !ok || f.Kind != "write_in_read_only_context" {
		t.Errorf("read-only must be rejected first: %v", e)
	}
	// No active tx (not read-only) → outside-transaction.
	e = checkWriteAllowed("INSERT", "users", false, false)
	if f, ok := e.(*SqlFailure); !ok || f.Kind != "write_outside_transaction" {
		t.Errorf("no tx must be outside-transaction: %v", e)
	}
	// Inside a tx (not read-only) → allowed.
	if e := checkWriteAllowed("INSERT", "users", true, false); e != nil {
		t.Errorf("inside a tx must be allowed: %v", e)
	}
}

// ── The public Transaction() boundary — driver-level proofs ────────────────────

// N ops inside ONE Transaction() boundary ⇒ exactly ONE BeginTx + ONE Commit on ONE *sql.Tx (the
// ambient JOIN — the second op does NOT open its own BEGIN/COMMIT).
// @verifies GEN-3-01, TX-10-2, FR-007-01
func TestTransactionBoundaryOneBeginOneCommitForNOps_sqlite(t *testing.T) {
	db, sink := openRec(t, "file:txb1?mode=memory&cache=shared")
	defer db.Close()
	ctx := testCtxDB(db)
	defer ctx.closeScope()
	_, err := Transaction(ctx, "sqlite", DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
		if _, err := seamRunGuarded(txCtx, "INSERT INTO t (id, v) VALUES (?, ?)", []any{int64(2), "b"}, "INSERT", "t"); err != nil {
			return 0, err
		}
		// A "nested" Transaction (as a joined write would do) must NOT open a new BeginTx.
		return Transaction(txCtx, "sqlite", DefaultTransactionOptions(), func(inner *ExecutionContext) (int, error) {
			if _, err := seamRunGuarded(inner, "INSERT INTO t (id, v) VALUES (?, ?)", []any{int64(3), "c"}, "INSERT", "t"); err != nil {
				return 0, err
			}
			return 9, nil
		})
	})
	if err != nil {
		t.Fatalf("boundary: %v", err)
	}
	// Phase D (#94): tx-control is seam-issued SQL — the nested Transaction JOINs (no new BEGIN/COMMIT),
	// so N ops in one boundary produce exactly ONE BEGIN + ONE COMMIT (observable in the log).
	begins, commits, rolls := sink.txControlCounts()
	if begins != 1 || commits != 1 || rolls != 0 {
		t.Errorf("N ops in one boundary must be ONE BEGIN + ONE COMMIT on ONE owned conn: begins=%d commits=%d rolls=%d", begins, commits, rolls)
	}
	// Both rows committed together.
	rows, _ := seamExecute(ctx, "SELECT id FROM t WHERE id IN (2,3)", nil, readIntent())
	if len(rows) != 2 {
		t.Errorf("both ops committed together, want 2 rows got %d", len(rows))
	}
}

// A failing op inside the boundary ⇒ ONE BeginTx + ONE Rollback, zero Commit; the earlier op's row is
// part of the SAME physical tx (rolled back with it) — opA rolls back when opB fails.
// @verifies GEN-3-01, FR-007-01
func TestTransactionBodyErrorRollsBackTheWholeTx_sqlite(t *testing.T) {
	db, sink := openRec(t, "file:txb2?mode=memory&cache=shared")
	defer db.Close()
	ctx := testCtxDB(db)
	defer ctx.closeScope()
	_, err := Transaction(ctx, "sqlite", DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
		if _, err := seamRunGuarded(txCtx, "INSERT INTO t (id, v) VALUES (?, ?)", []any{int64(2), "b"}, "INSERT", "t"); err != nil {
			return 0, err
		}
		// opB collides on the PK (id=1 pre-seeded) → whole-tx error.
		if _, err := seamRunGuarded(txCtx, "INSERT INTO t (id, v) VALUES (?, ?)", []any{int64(1), "dup"}, "INSERT", "t"); err != nil {
			return 0, err
		}
		return 0, nil
	})
	if err == nil {
		t.Fatalf("expected opB's PK collision to propagate")
	}
	// Phase D (#94): ONE BEGIN + ONE ROLLBACK + zero COMMIT (tx-control seam-visible in the log).
	begins, commits, rolls := sink.txControlCounts()
	if begins != 1 || commits != 0 || rolls != 1 {
		t.Errorf("body error ⇒ ONE BEGIN + ONE ROLLBACK + zero COMMIT: begins=%d commits=%d rolls=%d", begins, commits, rolls)
	}
	// opA (id=2) must be rolled back with the whole tx.
	rows, _ := seamExecute(ctx, "SELECT id FROM t WHERE id = ?", []any{int64(2)}, readIntent())
	if len(rows) != 0 {
		t.Errorf("opA (id=2) must be rolled back when opB fails, got %d rows", len(rows))
	}
}

// #347 — a PANICKING body ends the transaction like a body error does: ROLLBACK through the seam, then
// the panic continues. The tx combinator used to release the owned connection with its BEGIN still
// open, so the next request on that pooled connection read the panicked request's uncommitted write
// (and on MySQL its own BEGIN then committed it). Both acquisition paths are covered: the primary db's
// *sql.Conn and a routed [SQLDBPool]. One pooled connection, so "the next request" is that connection.
// @verifies TX-4, TX-15
func TestTransactionPanickingBodyRollsBackBeforeTheConnectionIsReused(t *testing.T) {
	for _, leg := range []struct {
		name string
		ctx  func(db *sql.DB) *ExecutionContext
	}{
		{"primary-db", func(db *sql.DB) *ExecutionContext { return testCtxDB(db) }},
		{"routed", func(db *sql.DB) *ExecutionContext {
			return testCtxRouting(RoutingConfig{registry: singleDefaultRegistry(NewSQLDBPool(db, defaultConnectTimeoutMillis))}, nil)
		}},
	} {
		t.Run(leg.name, func(t *testing.T) {
			db, sink := openRec(t, "file:txpanic_"+strings.ReplaceAll(leg.name, "-", "_")+"?mode=memory&cache=shared")
			defer db.Close()
			ctx := leg.ctx(db)
			func() {
				defer func() {
					if r := recover(); r != "body panicked" {
						t.Fatalf("the body's panic must propagate unchanged, recovered %v", r)
					}
				}()
				_, _ = Transaction(ctx, "sqlite", DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
					if _, err := seamRunGuarded(txCtx, "INSERT INTO t (id, v) VALUES (?, ?)", []any{int64(2), "b"}, "INSERT", "t"); err != nil {
						return 0, err
					}
					panic("body panicked")
				})
			}()
			if begins, commits, rolls := sink.txControlCounts(); begins != 1 || commits != 0 || rolls != 1 {
				t.Errorf("panicking body ⇒ ONE BEGIN + ONE ROLLBACK + zero COMMIT: begins=%d commits=%d rolls=%d", begins, commits, rolls)
			}
			// The next request on the (only) pooled connection must not see the aborted write …
			rows, err := seamExecute(ctx, "SELECT id FROM t WHERE id = ?", []any{int64(2)}, readIntent())
			if err != nil || len(rows) != 0 {
				t.Fatalf("after a panicking body the next read saw rows=%d err=%v, want 0 rows (the write rolled back)", len(rows), err)
			}
			// … and can open its own transaction on it.
			if _, err := Transaction(ctx, "sqlite", DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) { return 0, nil }); err != nil {
				t.Fatalf("the next transaction on the connection failed: %v", err)
			}
		})
	}
}

// rollbackOnly: a successful body ROLLBACKs (dry-run) but still returns its value; no Commit.
// @verifies TX-10-01, FR-007-03
func TestTransactionRollbackOnlyReturnsValueButDoesNotCommit_sqlite(t *testing.T) {
	db, sink := openRec(t, "file:txb3?mode=memory&cache=shared")
	defer db.Close()
	ctx := testCtxDB(db)
	defer ctx.closeScope()
	o := DefaultTransactionOptions()
	o.RollbackOnly = true
	out, err := Transaction(ctx, "sqlite", o, func(txCtx *ExecutionContext) (int, error) {
		if _, err := seamRunGuarded(txCtx, "INSERT INTO t (id, v) VALUES (?, ?)", []any{int64(2), "b"}, "INSERT", "t"); err != nil {
			return 0, err
		}
		return 42, nil
	})
	if err != nil || out != 42 {
		t.Fatalf("rollbackOnly: out=%d err=%v", out, err)
	}
	// Phase D (#94): tx-control is issued THROUGH the seam as SQL, so it appears in the recorded log
	// (middleware-visible) — assert the tx-control SQL, not the (now-0) driver.Tx counters.
	begins, commits, rolls := sink.txControlCounts()
	if begins != 1 || commits != 0 || rolls != 1 {
		t.Errorf("rollbackOnly ⇒ BEGIN + ROLLBACK, never COMMIT: begins=%d commits=%d rolls=%d", begins, commits, rolls)
	}
	rows, _ := seamExecute(ctx, "SELECT id FROM t WHERE id = ?", []any{int64(2)}, readIntent())
	if len(rows) != 0 {
		t.Errorf("rollbackOnly: no change committed, got %d rows", len(rows))
	}
}

// The write=tx guard through the seam: a bare guarded write outside a Transaction() is rejected; a
// read-only-scoped write is rejected read-only-first; inside a Transaction() it succeeds.
// @verifies TX-9-01, RW-3
func TestGuardWriteOutsideVsReadOnlyVsInside(t *testing.T) {
	db, _ := openRec(t, "file:txb4?mode=memory&cache=shared")
	defer db.Close()
	ctx := testCtxDB(db)
	defer ctx.closeScope()
	// Outside any boundary → writeOutsideTransaction, no SQL issued.
	e := func() error {
		_, err := seamRunGuarded(ctx, "INSERT INTO t (id,v) VALUES (5,'x')", nil, "INSERT", "t")
		return err
	}()
	if f, ok := e.(*SqlFailure); !ok || f.Kind != "write_outside_transaction" {
		t.Errorf("bare write must be WriteOutsideTransaction: %v", e)
	}
	// Read-only-scoped write inside a tx → writeInReadOnly (read-only checked first).
	_, _ = withTransaction(ctx, func(txCtx *ExecutionContext) (int, error) {
		ro := txCtx.WithReadOnly()
		e := func() error {
			_, err := seamRunGuarded(ro, "UPDATE t SET v='y' WHERE id=1", nil, "UPDATE", "t")
			return err
		}()
		if f, ok := e.(*SqlFailure); !ok || f.Kind != "write_in_read_only_context" {
			t.Errorf("read-only write must be WriteInReadOnly: %v", e)
		}
		return 0, nil
	})
	// Inside a Transaction() boundary → succeeds.
	_, err := Transaction(ctx, "sqlite", DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
		_, err := seamRunGuarded(txCtx, "INSERT INTO t (id,v) VALUES (6,'z')", nil, "INSERT", "t")
		return 0, err
	})
	if err != nil {
		t.Errorf("guarded write inside a Transaction() must succeed: %v", err)
	}
}

// The retry loop re-runs the WHOLE tx on a retryable error (fresh *sql.Tx per attempt); a
// non-retryable error does NOT retry. Driven by a body that fails N times with a retryable error.
// @verifies TX-10-01
func TestRetryRerunsWholeTxOnRetryableError(t *testing.T) {
	db, sink := openRec(t, "file:txb5?mode=memory&cache=shared")
	defer db.Close()
	ctx := testCtxDB(db)
	defer ctx.closeScope()
	o := DefaultTransactionOptions()
	o.RetryDurationMs = 0 // no sleep in the test
	fails := 1            // fail once, succeed on attempt 2
	out, err := Transaction(ctx, "sqlite", o, func(txCtx *ExecutionContext) (int, error) {
		if _, err := seamRunGuarded(txCtx, "INSERT INTO t (id,v) VALUES (7,'w')", nil, "INSERT", "t"); err != nil {
			return 0, err
		}
		if fails > 0 {
			fails--
			// A synthetic retryable (serialization) failure — the loop must ROLLBACK + retry.
			return 0, &pgconn.PgError{Code: "40001", Message: "could not serialize access"}
		}
		return 5, nil
	})
	if err != nil || out != 5 {
		t.Fatalf("retry: out=%d err=%v", out, err)
	}
	// Phase D (#94): each attempt re-issues BEGIN through the seam on a FRESH owned conn.
	// Attempt 1: BEGIN, insert, ROLLBACK. Attempt 2: BEGIN, insert, COMMIT — 2 BEGIN + 1 COMMIT + 1 ROLLBACK.
	begins, commits, rolls := sink.txControlCounts()
	if begins != 2 || commits != 1 || rolls != 1 {
		t.Errorf("retry ⇒ 2 BEGIN + 1 COMMIT + 1 ROLLBACK: begins=%d commits=%d rolls=%d", begins, commits, rolls)
	}
}

// @verifies TX-10-01, TX-14
func TestNonRetryableErrorDoesNotRetry(t *testing.T) {
	db, sink := openRec(t, "file:txb6?mode=memory&cache=shared")
	defer db.Close()
	ctx := testCtxDB(db)
	defer ctx.closeScope()
	o := DefaultTransactionOptions()
	o.RetryDurationMs = 0
	calls := 0
	_, err := Transaction(ctx, "sqlite", o, func(txCtx *ExecutionContext) (int, error) {
		calls++
		return 0, errors.New("some non-retryable driver error")
	})
	if err == nil {
		t.Fatalf("expected the non-retryable error to surface")
	}
	if calls != 1 {
		t.Errorf("a non-retryable error must NOT retry, body called %d times", calls)
	}
	// Phase D (#94): a single attempt ⇒ 1 BEGIN + 1 ROLLBACK, no COMMIT (tx-control seam-visible).
	begins, commits, rolls := sink.txControlCounts()
	if begins != 1 || commits != 0 || rolls != 1 {
		t.Errorf("non-retryable ⇒ single attempt (1 BEGIN + 1 ROLLBACK): begins=%d commits=%d rolls=%d", begins, commits, rolls)
	}
}

// ── #330 defect 2: a COMMIT-stage connection error must NOT re-run the body ────

// A connection error raised BY the COMMIT statement leaves the outcome unknown (the server may have
// committed before the response was lost), so re-running the body could write twice: the error is
// surfaced as-is and the body runs exactly once.
// @verifies TX-1, TX-8, FR-032-01, FR-032-03
func TestCommitStageConnectionErrorDoesNotRerunBody_sqlite(t *testing.T) {
	db, sink := openRec(t, "file:txb7?mode=memory&cache=shared")
	defer db.Close()
	sink.mu.Lock()
	sink.execHook = func(q string) error {
		if q == "COMMIT" {
			return errors.New("read tcp: connection reset by peer")
		}
		return nil
	}
	sink.mu.Unlock()
	ctx := testCtxDB(db)
	defer ctx.closeScope()
	o := DefaultTransactionOptions()
	o.RetryDurationMs = 0
	calls := 0
	_, err := Transaction(ctx, "sqlite", o, func(txCtx *ExecutionContext) (int, error) {
		calls++
		_, e := seamRunGuarded(txCtx, "INSERT INTO t (id,v) VALUES (20,'x')", nil, "INSERT", "t")
		return 0, e
	})
	if err == nil || !strings.Contains(err.Error(), "connection reset by peer") {
		t.Fatalf("the COMMIT connection error must surface as-is: %v", err)
	}
	if calls != 1 {
		t.Errorf("a COMMIT-stage connection error must NOT re-run the body, body ran %d times", calls)
	}
}

// A serialization failure / deadlock raised at COMMIT is still retried (the commit definitely did
// not happen), unlike a connection error.
// @verifies TX-1
func TestCommitStageSerializationFailureStillRetries(t *testing.T) {
	db, sink := openRec(t, "file:txb8?mode=memory&cache=shared")
	defer db.Close()
	failed := false
	sink.mu.Lock()
	sink.execHook = func(q string) error {
		if q == "COMMIT" && !failed {
			failed = true
			return &pgconn.PgError{Code: "40001", Message: "could not serialize access"}
		}
		return nil
	}
	sink.mu.Unlock()
	ctx := testCtxDB(db)
	defer ctx.closeScope()
	o := DefaultTransactionOptions()
	o.RetryDurationMs = 0
	calls := 0
	_, err := Transaction(ctx, "sqlite", o, func(txCtx *ExecutionContext) (int, error) {
		calls++
		_, e := seamRunGuarded(txCtx, "INSERT INTO t (id,v) VALUES (21,'x')", nil, "INSERT", "t")
		return 0, e
	})
	if err != nil || calls != 2 {
		t.Fatalf("a COMMIT-stage serialization failure must retry once: calls=%d err=%v", calls, err)
	}
}

// ── #330 defect 3: a ctx taken out of the body cannot query after the body settled ────

// A goroutine the body leaves running (or a ctx it stashes) must not reach the connection once the
// body has returned — neither in the ROLLBACK window (between the body returning and the connection
// being released: it would run as an autocommit outside the rolled-back transaction) nor after the
// release (the connection may already serve another request). Both get [transactionClosed].
// @verifies TX-3, TX-3-1
func TestQueryAfterBodySettledIsRejected(t *testing.T) {
	db, sink := openRec(t, "file:txb9?mode=memory&cache=shared")
	defer db.Close()
	ctx := testCtxDB(db)
	defer ctx.closeScope()
	o := DefaultTransactionOptions()
	o.RetryDurationMs = 0
	var leaked *ExecutionContext
	windowResult := make(chan error, 1)
	sink.mu.Lock()
	sink.execHook = func(q string) error {
		if q != "ROLLBACK" {
			return nil
		}
		// Fired while the runtime ROLLBACKs: a leaked ctx queries NOW (the window).
		go func() {
			_, e := seamRun(leaked, "INSERT INTO t (id,v) VALUES (30,'leak')", nil, writeIntent())
			windowResult <- e
		}()
		select {
		case <-time.After(300 * time.Millisecond):
		case e := <-windowResult:
			windowResult <- e
		}
		return nil
	}
	sink.mu.Unlock()
	_, err := Transaction(ctx, "sqlite", o, func(txCtx *ExecutionContext) (int, error) {
		leaked = txCtx
		return 0, errors.New("body fails")
	})
	if err == nil {
		t.Fatalf("body error must surface")
	}
	var werr error
	select {
	case werr = <-windowResult:
	case <-time.After(2 * time.Second):
		t.Fatalf("the ROLLBACK-window query neither failed nor finished")
	}
	var sf *SqlFailure
	if !errors.As(werr, &sf) || sf.Kind != "transaction_closed" {
		t.Errorf("a query in the ROLLBACK window must be rejected with transaction_closed: %v", werr)
	}
	// After the connection was released: also rejected, and nothing leaked into the table.
	_, aerr := seamRun(leaked, "INSERT INTO t (id,v) VALUES (31,'late')", nil, writeIntent())
	if !errors.As(aerr, &sf) || sf.Kind != "transaction_closed" {
		t.Errorf("a query after release must be rejected with transaction_closed: %v", aerr)
	}
	if !strings.Contains(aerr.Error(), "Query issued after the transaction function settled") {
		t.Errorf("unexpected message: %v", aerr)
	}
	var n int
	_ = ctx.closeScope()
	if e := db.QueryRow("SELECT COUNT(*) FROM t WHERE id >= 30").Scan(&n); e != nil || n != 0 {
		t.Errorf("no leaked write may reach the table: n=%d err=%v", n, e)
	}
}

// ── #330 defect 3 (pending at settle): a query the body did not wait for fails the transaction ────

// A statement the body sent from a goroutine and did not wait for is still in flight when the body
// returns successfully: the transaction waits for it, ROLLBACKs (no COMMIT), and fails with
// [transactionClosed] — not retried, and neither that statement's write nor the awaited one persists.
// @verifies TX-2-01, TX-2-1, FR-039-01
func TestPendingQueryAtSettleFailsAndRollsBack_sqlite(t *testing.T) {
	db, sink := openRec(t, "file:txb10?mode=memory&cache=shared")
	defer db.Close()
	sink.reset()
	ctx := testCtxDB(db)
	defer ctx.closeScope()
	o := DefaultTransactionOptions()
	o.RetryDurationMs = 0
	started := make(chan struct{})
	release := make(chan struct{})
	sink.mu.Lock()
	sink.execHook = func(q string) error {
		if strings.Contains(q, "VALUES (41,") {
			close(started)
			<-release // still in flight until the transaction function has returned and settle waits
		}
		return nil
	}
	sink.mu.Unlock()
	calls := 0
	_, err := Transaction(ctx, "sqlite", o, func(txCtx *ExecutionContext) (int, error) {
		calls++
		if _, e := seamRunGuarded(txCtx, "INSERT INTO t (id,v) VALUES (40,'awaited')", nil, "INSERT", "t"); e != nil {
			return 0, e
		}
		go func() {
			_, _ = seamRun(txCtx, "INSERT INTO t (id,v) VALUES (41,'pending')", nil, writeIntent())
		}()
		<-started
		time.AfterFunc(100*time.Millisecond, func() { close(release) })
		return 1, nil // the body succeeds without waiting for the goroutine's query
	})
	var sf *SqlFailure
	if !errors.As(err, &sf) || sf.Kind != "transaction_closed" {
		t.Fatalf("a query pending at settle must fail the transaction with transaction_closed: %v", err)
	}
	if !strings.Contains(err.Error(), "had not finished when the transaction function settled") {
		t.Errorf("unexpected message: %v", err)
	}
	if isRetryableTxError(err) || calls != 1 {
		t.Errorf("transaction_closed must not be retried: retryable=%v body calls=%d", isRetryableTxError(err), calls)
	}
	_, commits, rolls := sink.txControlCounts()
	if commits != 0 || rolls != 1 {
		t.Errorf("must ROLLBACK and never COMMIT: commits=%d rolls=%d", commits, rolls)
	}
	var n int
	_ = ctx.closeScope()
	if e := db.QueryRow("SELECT COUNT(*) FROM t WHERE id >= 40").Scan(&n); e != nil || n != 0 {
		t.Errorf("no write of the transaction may persist: n=%d err=%v", n, e)
	}
}

// A body that FAILS (here with a retryable serialization failure) while a goroutine's query is still in
// flight fails the transaction with [transactionClosed], not the body's error: the body error stays
// reachable as the cause (errors.Is / errors.As), the failure is not retried, and nothing is COMMITted.
// @verifies TX-2-01, TX-2-1
func TestPendingQueryAtSettleWithBodyErrorIsTransactionClosed(t *testing.T) {
	db, sink := openRec(t, "file:txb12?mode=memory&cache=shared")
	defer db.Close()
	sink.reset()
	ctx := testCtxDB(db)
	defer ctx.closeScope()
	o := DefaultTransactionOptions()
	o.RetryDurationMs = 0
	started := make(chan struct{})
	release := make(chan struct{})
	sink.mu.Lock()
	sink.execHook = func(q string) error {
		if strings.Contains(q, "VALUES (61,") {
			close(started)
			<-release
		}
		return nil
	}
	sink.mu.Unlock()
	pgErr := &pgconn.PgError{Code: "40001", Message: "could not serialize access"}
	bodyErr := fmt.Errorf("body failed: %w", pgErr)
	calls := 0
	_, err := Transaction(ctx, "sqlite", o, func(txCtx *ExecutionContext) (int, error) {
		calls++
		go func() {
			_, _ = seamRun(txCtx, "INSERT INTO t (id,v) VALUES (61,'pending')", nil, writeIntent())
		}()
		<-started
		time.AfterFunc(100*time.Millisecond, func() { close(release) })
		return 0, bodyErr
	})
	var sf *SqlFailure
	if !errors.As(err, &sf) || sf.Kind != "transaction_closed" {
		t.Fatalf("a failing body with a pending query must fail with transaction_closed: %v", err)
	}
	if !strings.Contains(err.Error(), "had not finished when the transaction function settled") {
		t.Errorf("unexpected message: %v", err)
	}
	if !errors.Is(err, bodyErr) {
		t.Errorf("the body error must be reachable with errors.Is: %v", err)
	}
	var pg *pgconn.PgError
	if !errors.As(err, &pg) || pg != pgErr {
		t.Errorf("the body error must be reachable with errors.As: %v", err)
	}
	if isRetryableTxError(err) || calls != 1 {
		t.Errorf("transaction_closed must not be retried: retryable=%v body calls=%d", isRetryableTxError(err), calls)
	}
	_, commits, rolls := sink.txControlCounts()
	if commits != 0 || rolls != 1 {
		t.Errorf("must ROLLBACK and never COMMIT: commits=%d rolls=%d", commits, rolls)
	}
	var n int
	_ = ctx.closeScope()
	if e := db.QueryRow("SELECT COUNT(*) FROM t WHERE id >= 60").Scan(&n); e != nil || n != 0 {
		t.Errorf("no write may persist: n=%d err=%v", n, e)
	}
}

// A body that waits for every query it started (here: a goroutine joined before returning) commits as
// before.
// @verifies TX-2
func TestAwaitedQueriesAtSettleStillCommit(t *testing.T) {
	db, sink := openRec(t, "file:txb11?mode=memory&cache=shared")
	defer db.Close()
	sink.reset()
	ctx := testCtxDB(db)
	defer ctx.closeScope()
	o := DefaultTransactionOptions()
	o.RetryDurationMs = 0
	_, err := Transaction(ctx, "sqlite", o, func(txCtx *ExecutionContext) (int, error) {
		done := make(chan error, 1)
		go func() {
			_, e := seamRun(txCtx, "INSERT INTO t (id,v) VALUES (50,'g')", nil, writeIntent())
			done <- e
		}()
		if e := <-done; e != nil {
			return 0, e
		}
		_, e := seamRunGuarded(txCtx, "INSERT INTO t (id,v) VALUES (51,'b')", nil, "INSERT", "t")
		return 0, e
	})
	if err != nil {
		t.Fatalf("a body that awaited everything must commit: %v", err)
	}
	_, commits, _ := sink.txControlCounts()
	var n int
	_ = ctx.closeScope()
	if e := db.QueryRow("SELECT COUNT(*) FROM t WHERE id >= 50").Scan(&n); e != nil || n != 2 || commits != 1 {
		t.Errorf("both writes must be committed: n=%d commits=%d err=%v", n, commits, e)
	}
}

// #348 — the settle guard admits statements on ONE txCtx concurrently (a shared RLock), so the tx's
// prepared-statement cache they all go through must be safe for concurrent use. Its maps had no lock
// (its comment assumed a transaction's statements run one at a time), and concurrent statements on one
// txCtx aborted the whole process with `fatal error: concurrent map read and map write` (-race reports
// the same race on every run). Each goroutine runs its OWN statement twice — the first sighting writes
// the seen-set, the repeat prepares and writes the stmt map — while the others do the same.
// @verifies PERF-1
func TestConcurrentStatementsOnOneTxCtxShareTheStmtCacheSafely(t *testing.T) {
	db, _ := openRec(t, "file:txb12?mode=memory&cache=shared")
	defer db.Close()
	const workers, rounds = 16, 50
	_, err := Transaction(testCtxDB(db), "sqlite", DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
		var wg sync.WaitGroup
		errs := make(chan error, workers)
		for w := 0; w < workers; w++ {
			wg.Add(1)
			go func(w int) {
				defer wg.Done()
				for r := 0; r < rounds; r++ {
					q := fmt.Sprintf("SELECT id FROM t WHERE id = ? AND %d = %d", w*rounds+r, w*rounds+r)
					for i := 0; i < 2; i++ {
						if _, e := seamExecute(txCtx, q, []any{int64(1)}, readIntent()); e != nil {
							errs <- e
							return
						}
					}
				}
			}(w)
		}
		wg.Wait()
		close(errs)
		return 0, <-errs
	})
	if err != nil {
		t.Fatalf("concurrent statements on one txCtx: %v", err)
	}
}

// Wherever the application or its middleware panics, the scope and the transaction end: the panic goes on to the caller, the
// next statement gets the connection, and nothing the transaction wrote is there.
// @verifies REQ-2, TX-15
func TestAPanicEndsTheScopeAndTheTransaction(t *testing.T) {
	db, err := OpenSqlite(t.TempDir()+"/panic.db", SqliteOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err := db.Exec("CREATE TABLE t (n INTEGER)"); err != nil {
		t.Fatal(err)
	}
	type work = func(ctx context.Context) error
	bind := func(ctx context.Context) context.Context {
		return BindLeafTransport(ContextForDBCtx(ctx, db), "sqlite")
	}
	exec := func(ctx context.Context) *ExecutionContext {
		bound, err := leafBindingOf(ctx)
		if err != nil {
			panic(err)
		}
		return bound.exec
	}
	read := func(ctx context.Context) error {
		_, err := seamExecute(exec(ctx), "SELECT COUNT(*) AS n FROM t", nil, readIntent())
		return err
	}
	write := func(ctx context.Context) error {
		_, err := seamRun(exec(ctx), "INSERT INTO t VALUES (1)", nil, writeIntent())
		return err
	}
	hook := func(before bool) *MiddlewareDescriptor {
		return NewMiddleware(MiddlewareConfig{Execute: func(_ any, next ExecNext, sql string, args []any) (any, error) {
			if !before {
				_, _ = next(sql, args)
			}
			panic("here")
		}}).Descriptor()
	}
	panics := map[string]work{
		"in the body": func(context.Context) error { panic("here") },
		"in a middleware, before the statement": func(ctx context.Context) error {
			RegisterMiddleware(ctx, hook(true))
			return read(ctx)
		},
		"in a middleware, after the statement": func(ctx context.Context) error {
			RegisterMiddleware(ctx, hook(false))
			return read(ctx)
		},
	}
	for where, panicking := range panics {
		for _, inTx := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s, transaction %v", where, inTx), func(t *testing.T) {
				first := read
				if inTx {
					first = write
				}
				body := func(ctx context.Context) error {
					if err := first(ctx); err != nil {
						return err
					}
					return panicking(ctx)
				}
				ended := make(chan any, 1)
				go func() {
					defer func() { ended <- recover() }()
					_, err := WithMiddlewareScope(context.Background(), func(ctx context.Context) (struct{}, error) {
						return struct{}{}, Middleware.Run(ctx, func(ctx context.Context) error {
							if inTx {
								return WithAmbientTransaction(bind(ctx), body)
							}
							return body(bind(ctx))
						})
					})
					t.Errorf("the call returned %v", err)
				}()
				select {
				case got := <-ended:
					if got != "here" {
						t.Fatalf("the panic reads %v", got)
					}
				case <-time.After(10 * time.Second):
					t.Fatal("the scope does not end")
				}
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				var n int
				if err := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM t").Scan(&n); err != nil || n != 0 {
					t.Fatalf("the next statement reads %d rows (%v)", n, err)
				}
			})
		}
	}
}
