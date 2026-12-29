// Phase B (#83, go) — LIVE-DB integration tests for the public Transaction() boundary + the
// tx-completeness primitives on REAL Postgres (:5433) + MySQL (:3307). The go mirror of rust's
// tests/tx_boundary.rs + the tx_isolation live proof. These exercise the UNMODIFIED production path
// (Transaction → TransactionDecided → WithTransactionDecidedIsolated on an OWNED *sql.Tx, each op
// JOINing via the guarded write seam RunGuarded) against real engines:
//
//	(1) MULTI-OP ATOMICITY — Transaction(func(){ opA-insert; opB-insert }) → both commit; a recording
//	    driver asserts EXACTLY ONE BeginTx / ONE COMMIT / ONE *sql.Tx for the whole boundary. opB
//	    PK-collides → opA's row ALSO rolled back (ONE BeginTx + ONE ROLLBACK, zero COMMIT), verified
//	    by reading DB rows. (The teeth: TestBoundaryJoinMutationRED documents the disable-join RED.)
//	(2) GUARD — write OUTSIDE Transaction() → WriteOutsideTransactionError; read-only → WriteInReadOnly;
//	    inside → succeeds. All on the live path.
//	(3) ISOLATION — REPEATABLE READ holds the snapshot vs READ COMMITTED sees the concurrent commit
//	    (behavioral, both dialects).
//	(4) RETRY — REAL contention: PG SERIALIZABLE write-skew → 40001; MySQL deadlock → 1213; the loser
//	    retries and both commit; a non-retryable error does NOT retry.
//	(5) NESTED — one BeginTx/COMMIT; an inner error rolls back the whole tx.
//
// Gated behind LITEDBMODEL_TX_ISOLATION=1 (same gate as tx_isolation_test.go). Requires the
// dockerized PG (:5433) + MySQL (:3307):
//
//	docker compose -f docker-compose.test.yml -f docker-compose.livedb.yml up -d postgres mysql
//	LITEDBMODEL_TX_ISOLATION=1 go test ./litedbmodel_runtime/ -run TxBoundary -v

package litedbmodel_runtime

import (
	"database/sql"
	"database/sql/driver"
	"fmt"
	"os"
	"sort"
	"sync"
	"testing"

	bc "github.com/foo-ogawa/behavior-contracts/go"
	pgxstd "github.com/jackc/pgx/v5/stdlib"
)

// ── Recording wrappers for the LIVE drivers (count BeginTx / Commit / Rollback) ──

// liveRecDriver wraps a base live driver, recording tx lifecycle into a shared sink (keyed by DSN).
type liveRecDriver struct{ base driver.Driver }

var liveRecSinks sync.Map // dsn -> *recSink

func liveRecSinkFor(dsn string) *recSink {
	v, _ := liveRecSinks.LoadOrStore(dsn, &recSink{})
	return v.(*recSink)
}

func (d liveRecDriver) Open(name string) (driver.Conn, error) {
	c, err := d.base.Open(name)
	if err != nil {
		return nil, err
	}
	return &recConn{base: c, sink: liveRecSinkFor(name)}, nil
}

var registerLiveRecOnce sync.Once

func registerLiveRecDrivers() {
	registerLiveRecOnce.Do(func() {
		// pgx-rec wraps the pgx stdlib driver; mysql-scp-rec wraps the RETURNING-emulating driver.
		sql.Register("pgx-rec", liveRecDriver{base: &pgxstd.Driver{}})
		registerMysqlScp()
		sql.Register("mysql-scp-rec", liveRecDriver{base: scpMysqlDriver{}})
	})
}

func openPgRec(t *testing.T) (*sql.DB, *recSink) {
	t.Helper()
	registerLiveRecDrivers()
	dsn := fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=disable",
		envOr("TEST_DB_USER", "testuser"), envOr("TEST_DB_PASSWORD", "testpass"),
		envOr("TEST_DB_HOST", "localhost"), envOr("TEST_DB_PORT", "5433"), envOr("TEST_DB_NAME", "testdb"))
	db, err := sql.Open("pgx-rec", dsn)
	if err != nil {
		t.Fatalf("pg connect: %v", err)
	}
	db.SetMaxOpenConns(DefaultPoolSize)
	if err := db.Ping(); err != nil {
		t.Fatalf("pg ping: %v", err)
	}
	return db, liveRecSinkFor(dsn)
}

func openMysqlRec(t *testing.T) (*sql.DB, *recSink) {
	t.Helper()
	registerLiveRecDrivers()
	dsn := fmt.Sprintf("%s:%s@tcp(%s:%s)/%s",
		envOr("TEST_MYSQL_USER", "testuser"), envOr("TEST_MYSQL_PASSWORD", "testpass"),
		envOr("TEST_MYSQL_HOST", "127.0.0.1"), envOr("TEST_MYSQL_PORT", "3307"), envOr("TEST_MYSQL_DB", "testdb"))
	db, err := sql.Open("mysql-scp-rec", dsn)
	if err != nil {
		t.Fatalf("mysql connect: %v", err)
	}
	db.SetMaxOpenConns(DefaultPoolSize)
	if err := db.Ping(); err != nil {
		t.Fatalf("mysql ping: %v", err)
	}
	return db, liveRecSinkFor(dsn)
}

// ── Shared live-DB fixtures (the isoTbl table + env / reset / read helpers) ─────
//
// Relocated here from the deleted tx_isolation_test.go: this file and the sibling live suites
// (connection_routing_livedb, middleware_livedb) share them through the package test scope.

const isoTbl = "scp_tx_iso"

func txIsoEnabled() bool { return os.Getenv("LITEDBMODEL_TX_ISOLATION") == "1" }

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

// openPgIso opens a plain live-PG *sql.DB from the TEST_DB_* env (the non-recording connector the
// live suites share for setup + assertions).
func openPgIso(t *testing.T) *sql.DB {
	t.Helper()
	dsn := fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=disable",
		envOr("TEST_DB_USER", "testuser"), envOr("TEST_DB_PASSWORD", "testpass"),
		envOr("TEST_DB_HOST", "localhost"), envOr("TEST_DB_PORT", "5433"), envOr("TEST_DB_NAME", "testdb"))
	db, err := OpenPostgres(dsn)
	if err != nil {
		t.Fatalf("pg connect: %v", err)
	}
	return db
}

// resetIso drops + recreates the isoTbl table (id PK, worker, seq) at the dialect's integer type.
func resetIso(t *testing.T, db *sql.DB, intType string) {
	t.Helper()
	if _, err := db.Exec("DROP TABLE IF EXISTS " + isoTbl); err != nil {
		t.Fatalf("drop: %v", err)
	}
	ddl := fmt.Sprintf("CREATE TABLE %s (id %s PRIMARY KEY, worker %s NOT NULL, seq %s NOT NULL)", isoTbl, intType, intType, intType)
	if _, err := db.Exec(ddl); err != nil {
		t.Fatalf("create: %v", err)
	}
}

// readIsoRows reads (id, worker) rows sorted by id (worker != 999, filtering any pre-seed).
func readIsoRows(t *testing.T, db SQLDB) [][2]int64 {
	t.Helper()
	rows, err := queryRows(db, fmt.Sprintf("SELECT id, worker FROM %s WHERE worker <> 999", isoTbl), nil)
	if err != nil {
		t.Fatalf("read rows: %v", err)
	}
	out := make([][2]int64, 0, len(rows))
	for _, r := range rows {
		obj, ok := wireToValue(r).(*bc.Obj)
		if !ok {
			continue
		}
		out = append(out, [2]int64{cellInt(obj, "id"), cellInt(obj, "worker")})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i][0] != out[j][0] {
			return out[i][0] < out[j][0]
		}
		return out[i][1] < out[j][1]
	})
	return out
}

// cellInt coerces a scanned column (float64 per scanCell, or int64 / string from PG/MySQL) to int64.
func cellInt(o *bc.Obj, k string) int64 {
	v, _ := o.Get(k)
	switch t := v.(type) {
	case int64:
		return t
	case float64:
		return int64(t)
	case string:
		var n int64
		fmt.Sscan(t, &n)
		return n
	default:
		return -1
	}
}

// ── (1) MULTI-OP ATOMICITY through the REAL Transaction() boundary ─────────────

// insertRowSQL is the single-row INSERT into isoTbl with dialect-correct placeholders (pg $N, else ?).
func insertRowSQL(dialect string) string {
	if dialect == "postgres" {
		return fmt.Sprintf("INSERT INTO %s (id, worker, seq) VALUES ($1, $2, $3)", isoTbl)
	}
	return fmt.Sprintf("INSERT INTO %s (id, worker, seq) VALUES (?, ?, ?)", isoTbl)
}

// boundaryInsert runs ONE guarded INSERT through the PRODUCTION guarded write seam ([RunGuarded]),
// JOINing the ambient tx (the guard passes inside a Transaction()) — the same seam a user-facing write
// rides. The insert runs on the outer Transaction()'s owned connection (no new BEGIN), so N of them in
// one boundary are ONE physical transaction (one BEGIN, one COMMIT, one owned conn).
func boundaryInsert(t *testing.T, txCtx *ExecutionContext, dialect string, id, worker, seq int64) error {
	t.Helper()
	_, err := RunGuarded(txCtx, insertRowSQL(dialect), []any{id, worker, seq}, "WRITE", isoTbl)
	return err
}

// multiOpAtomicityCommit — two ops inside ONE Transaction() boundary both commit; the recording
// driver proves EXACTLY ONE BeginTx + ONE COMMIT on ONE *sql.Tx (the ambient JOIN — opB opens no
// second BEGIN).
func multiOpAtomicityCommit(t *testing.T, db *sql.DB, sink *recSink, dialect string) {
	sink.reset()

	ctx := ContextForDB(db)
	_, err := Transaction(ctx, dialect, DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
		if err := boundaryInsert(t, txCtx, dialect, 100, 1, 0); err != nil { // opA
			return 0, err
		}
		if err := boundaryInsert(t, txCtx, dialect, 101, 1, 1); err != nil { // opB — JOINs opA
			return 0, err
		}
		return 0, nil
	})
	if err != nil {
		t.Fatalf("%s multi-op commit boundary: %v", dialect, err)
	}
	// Phase D (#94): tx-control is seam-issued SQL, so the ambient JOIN's "ONE BEGIN + ONE COMMIT for N
	// ops on ONE owned conn" is observable in the recorded log (opB opens no second BEGIN).
	begins, commits, rolls := sink.txControlCounts()
	if begins != 1 || commits != 1 || rolls != 0 {
		t.Errorf("%s: N ops in one boundary must be ONE BEGIN + ONE COMMIT on ONE owned conn: begins=%d commits=%d rolls=%d", dialect, begins, commits, rolls)
	}
	got := readIsoRows(t, db)
	want := [][2]int64{{100, 1}, {101, 1}}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("%s: both ops committed together\n got=%v\nwant=%v", dialect, got, want)
	}
}

// multiOpAtomicityRollback — opB collides on a pre-seeded PK → opA's row is ALSO rolled back (ONE
// BeginTx + ONE ROLLBACK, zero COMMIT), verified by reading rows.
func multiOpAtomicityRollback(t *testing.T, db *sql.DB, sink *recSink, dialect string) {
	if _, err := db.Exec(fmt.Sprintf("INSERT INTO %s (id, worker, seq) VALUES (201, 999, 9)", isoTbl)); err != nil {
		t.Fatalf("preseed 201: %v", err)
	}
	sink.reset()

	ctx := ContextForDB(db)
	_, err := Transaction(ctx, dialect, DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
		if err := boundaryInsert(t, txCtx, dialect, 200, 2, 0); err != nil { // opA — valid
			return 0, err
		}
		if err := boundaryInsert(t, txCtx, dialect, 201, 2, 1); err != nil { // opB — PK collision
			return 0, err
		}
		return 0, nil
	})
	if err == nil {
		t.Fatalf("%s: opB's PK collision must fail the whole boundary", dialect)
	}
	// Phase D (#94): ONE BEGIN + ONE ROLLBACK + zero COMMIT, observable in the seam-issued tx-control log.
	begins, commits, rolls := sink.txControlCounts()
	if begins != 1 || commits != 0 || rolls != 1 {
		t.Errorf("%s: opB failure ⇒ ONE BEGIN + ONE ROLLBACK + zero COMMIT: begins=%d commits=%d rolls=%d", dialect, begins, commits, rolls)
	}
	got := readIsoRows(t, db) // id=201 pre-seed (worker 999) filtered out
	if len(got) != 0 {
		t.Errorf("%s: opA (id=200) must ALSO roll back when opB fails, got rows=%v", dialect, got)
	}
}

// ── (2) write=tx GUARD on the live path ────────────────────────────────────────

func guardLive(t *testing.T, db *sql.DB, dialect string) {
	ctx := ContextForDB(db)
	// Outside any Transaction() → WriteOutsideTransactionError, no row written.
	_, err := RunGuarded(ctx, insertRowSQL(dialect), []any{int64(300), int64(3), int64(0)}, "WRITE", isoTbl)
	if f, ok := err.(*SqlFailure); !ok || f.Kind != "write_outside_transaction" {
		t.Errorf("%s: bare write must be WriteOutsideTransactionError, got %v", dialect, err)
	}
	// Read-only-scoped write inside a Transaction() → WriteInReadOnly (read-only first).
	_, _ = Transaction(ctx, dialect, DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
		ro := txCtx.WithReadOnly()
		_, e := RunGuarded(ro, insertRowSQL(dialect), []any{int64(301), int64(3), int64(0)}, "WRITE", isoTbl)
		if f, ok := e.(*SqlFailure); !ok || f.Kind != "write_in_read_only_context" {
			t.Errorf("%s: read-only write must be WriteInReadOnly, got %v", dialect, e)
		}
		return 0, nil
	})
	// Inside a Transaction() → succeeds.
	_, err = Transaction(ctx, dialect, DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
		return 0, boundaryInsert(t, txCtx, dialect, 302, 3, 0)
	})
	if err != nil {
		t.Errorf("%s: guarded write inside a Transaction() must succeed: %v", dialect, err)
	}
	got := readIsoRows(t, db)
	if fmt.Sprint(got) != fmt.Sprint([][2]int64{{302, 3}}) {
		t.Errorf("%s: only the in-boundary write (id=302) persisted, got=%v", dialect, got)
	}
}

// ── (3) ISOLATION — REPEATABLE READ snapshot vs READ COMMITTED (behavioral) ────

// isolationBehavior proves REPEATABLE READ holds the snapshot (a re-read inside the tx does NOT see a
// concurrent commit) while READ COMMITTED does. Uses the raw seam inside a Transaction() at each
// level, with a concurrent committed UPDATE between the two reads.
func isolationBehavior(t *testing.T, db *sql.DB, dialect string) {
	reset := func() {
		if _, err := db.Exec(fmt.Sprintf("DELETE FROM %s", isoTbl)); err != nil {
			t.Fatalf("clear: %v", err)
		}
		if _, err := db.Exec(fmt.Sprintf("INSERT INTO %s (id, worker, seq) VALUES (1, 500, 10)", isoTbl)); err != nil {
			t.Fatalf("seed iso row: %v", err)
		}
	}
	readSeqDirect := func(txCtx *ExecutionContext) int64 {
		rows, err := Execute(txCtx, fmt.Sprintf("SELECT seq FROM %s WHERE id = 1", isoTbl), nil, ReadIntent())
		if err != nil {
			t.Fatalf("%s read seq: %v", dialect, err)
		}
		if len(rows) == 0 {
			return -1
		}
		o, ok := wireToValue(rows[0]).(*bc.Obj)
		if !ok {
			return -1
		}
		return cellInt(o, "seq")
	}

	// REPEATABLE READ: the two in-tx reads MUST match despite the concurrent commit.
	reset()
	o := DefaultTransactionOptions()
	o.Isolation = IsolationRepeatableRead
	ctx := ContextForDB(db)
	_, err := Transaction(ctx, dialect, o, func(txCtx *ExecutionContext) (int, error) {
		first := readSeqDirect(txCtx)
		// A concurrent committed UPDATE (its own connection) between the two reads.
		if _, e := db.Exec(fmt.Sprintf("UPDATE %s SET seq = 99 WHERE id = 1", isoTbl)); e != nil {
			t.Fatalf("concurrent update: %v", e)
		}
		second := readSeqDirect(txCtx)
		if first != second {
			t.Errorf("%s REPEATABLE READ: snapshot must hold, first=%d second=%d", dialect, first, second)
		}
		return 0, nil
	})
	if err != nil {
		t.Fatalf("%s RR tx: %v", dialect, err)
	}

	// READ COMMITTED: the second in-tx read MUST see the concurrent commit.
	reset()
	o2 := DefaultTransactionOptions()
	o2.Isolation = IsolationReadCommitted
	_, err = Transaction(ctx, dialect, o2, func(txCtx *ExecutionContext) (int, error) {
		first := readSeqDirect(txCtx)
		if _, e := db.Exec(fmt.Sprintf("UPDATE %s SET seq = 77 WHERE id = 1", isoTbl)); e != nil {
			t.Fatalf("concurrent update: %v", e)
		}
		second := readSeqDirect(txCtx)
		if first == second {
			t.Errorf("%s READ COMMITTED: second read must see the concurrent commit, first=%d second=%d", dialect, first, second)
		}
		return 0, nil
	})
	if err != nil {
		t.Fatalf("%s RC tx: %v", dialect, err)
	}
}

// ── (4) RETRY under REAL contention ────────────────────────────────────────────

// retryPgWriteSkew — two concurrent SERIALIZABLE txs each read the sum then write their own row;
// PG raises 40001 on the loser. With retryOnError the loser re-runs the WHOLE boundary and BOTH
// eventually commit. Proven behaviorally (both rows present) + the retry actually fired (>2 BeginTx).
// `typedOnly` disables the message-substring fallback in IsRetryableTxError so the run PROVES the
// typed-code path (errors.As on the concrete *pgconn.PgError, reachable via SqlFailure.Unwrap())
// classifies the live 40001 on its own — the regression guard the audit demanded.
func retryPgWriteSkew(t *testing.T, db *sql.DB, sink *recSink, typedOnly bool) {
	if typedOnly {
		disableRetryStringFallback = true
		defer func() { disableRetryStringFallback = false }()
	}
	if _, err := db.Exec(fmt.Sprintf("DELETE FROM %s", isoTbl)); err != nil {
		t.Fatalf("clear: %v", err)
	}
	if _, err := db.Exec(fmt.Sprintf("INSERT INTO %s (id, worker, seq) VALUES (1, 500, 10), (2, 500, 20)", isoTbl)); err != nil {
		t.Fatalf("seed: %v", err)
	}
	sink.reset()

	ctx := ContextForDB(db)
	o := DefaultTransactionOptions()
	o.Isolation = IsolationSerializable
	o.RetryDurationMs = 5

	// Neither writes until BOTH have read: one that commits before the other begins leaves nothing to serialize.
	var bothRead sync.WaitGroup
	bothRead.Add(2)
	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			var first sync.Once
			defer first.Do(bothRead.Done)
			_, e := Transaction(ctx, "postgres", o, func(txCtx *ExecutionContext) (int, error) {
				// Read the sum of both rows (the write-skew read set).
				rows, err := Execute(txCtx, fmt.Sprintf("SELECT COALESCE(SUM(seq),0) AS s FROM %s", isoTbl), nil, ReadIntent())
				if err != nil {
					return 0, err
				}
				_ = rows
				first.Do(bothRead.Done)
				bothRead.Wait()
				// Write our own row based on the read set → write-skew (PG placeholder = $1).
				_, err = Run(txCtx, fmt.Sprintf("UPDATE %s SET seq = seq + 1 WHERE id = $1", isoTbl), []any{int64(i + 1)}, WriteIntent())
				return 0, err
			})
			errs[i] = e
		}(i)
	}
	wg.Wait()
	for i, e := range errs {
		if e != nil {
			t.Errorf("PG retry: worker %d must eventually commit (retry should have absorbed 40001), got %v", i, e)
		}
	}
	// Phase D (#94): each attempt re-issues BEGIN through the seam, so the retry firing shows as >2
	// BEGIN in the recorded tx-control log (2 workers × ≥1 attempt, ≥1 of them retried).
	begins, _, _ := sink.txControlCounts()
	if begins <= 2 {
		t.Errorf("PG retry: the retry must have fired (>2 BEGIN for 2 workers), got begins=%d", begins)
	}
	t.Logf("PG write-skew retry (typedOnly=%v): both committed after %d BEGIN (retry absorbed 40001)", typedOnly, begins)
}

// retryMysqlDeadlock — two concurrent txs update two rows in OPPOSITE order → InnoDB deadlock (1213);
// the loser retries and BOTH commit. `typedOnly` disables the string fallback so the run PROVES the
// typed-code path (errors.As on the concrete *mysql.MySQLError via SqlFailure.Unwrap()) classifies
// the live 1213 on its own.
func retryMysqlDeadlock(t *testing.T, db *sql.DB, sink *recSink, typedOnly bool) {
	if typedOnly {
		disableRetryStringFallback = true
		defer func() { disableRetryStringFallback = false }()
	}
	if _, err := db.Exec(fmt.Sprintf("DELETE FROM %s", isoTbl)); err != nil {
		t.Fatalf("clear: %v", err)
	}
	if _, err := db.Exec(fmt.Sprintf("INSERT INTO %s (id, worker, seq) VALUES (1, 500, 10), (2, 500, 20)", isoTbl)); err != nil {
		t.Fatalf("seed: %v", err)
	}
	sink.reset()

	ctx := ContextForDB(db)
	o := DefaultTransactionOptions()
	o.RetryDurationMs = 5

	// Run the deadlock scenario, repeating up to N rounds until a retry actually fires (a deadlock
	// raced). A two-party barrier (firstDone) ensures BOTH workers hold their first row-lock before
	// either grabs the second → InnoDB detects the cycle and raises 1213 on the loser. When typedOnly,
	// a genuine deadlock MUST race so the typed classifier is truly exercised.
	deadlockFired := false
	for round := 0; round < 25 && !deadlockFired; round++ {
		sink.reset()

		var firstDone sync.WaitGroup
		firstDone.Add(2)
		release := make(chan struct{})
		var releaseOnce sync.Once
		var wg sync.WaitGroup
		errs := make([]error, 2)
		for i := 0; i < 2; i++ {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				first, second := int64(1), int64(2)
				if i == 1 {
					first, second = 2, 1 // opposite lock order → deadlock
				}
				done := false
				_, e := Transaction(ctx, "mysql", o, func(txCtx *ExecutionContext) (int, error) {
					if _, err := Run(txCtx, fmt.Sprintf("UPDATE %s SET seq = seq + 1 WHERE id = ?", isoTbl), []any{first}, WriteIntent()); err != nil {
						return 0, err
					}
					// Signal "first lock held" exactly once per worker; wait until BOTH have.
					if !done {
						done = true
						firstDone.Done()
						firstDone.Wait()
						releaseOnce.Do(func() { close(release) })
						<-release
					}
					_, err := Run(txCtx, fmt.Sprintf("UPDATE %s SET seq = seq + 1 WHERE id = ?", isoTbl), []any{second}, WriteIntent())
					return 0, err
				})
				errs[i] = e
			}(i)
		}
		wg.Wait()
		for i, e := range errs {
			if e != nil {
				t.Errorf("MySQL retry: worker %d must eventually commit (retry should have absorbed 1213), got %v", i, e)
			}
		}
		// Phase D (#94): a fired retry re-issues BEGIN through the seam ⇒ >2 BEGIN in the tx-control log.
		begins, _, _ := sink.txControlCounts()
		if begins > 2 {
			deadlockFired = true
			t.Logf("MySQL deadlock retry (typedOnly=%v): both committed after %d BEGIN (retry absorbed 1213)", typedOnly, begins)
		}
	}
	if typedOnly && !deadlockFired {
		t.Errorf("MySQL typed-path proof inconclusive: no deadlock raced in 25 rounds (cannot confirm the typed 1213 classifier fired)")
	}
	if !deadlockFired {
		t.Logf("MySQL deadlock retry: no deadlock raced (both committed serially); typed path unexercised this run")
	}
}

// nonRetryableDoesNotRetry — a unique-collision (non-retryable) inside a boundary fails on the FIRST
// attempt (no retry), even with retryOnError=true.
func nonRetryableDoesNotRetry(t *testing.T, db *sql.DB, sink *recSink, dialect string) {
	if _, err := db.Exec(fmt.Sprintf("DELETE FROM %s", isoTbl)); err != nil {
		t.Fatalf("clear: %v", err)
	}
	if _, err := db.Exec(fmt.Sprintf("INSERT INTO %s (id, worker, seq) VALUES (400, 999, 9)", isoTbl)); err != nil {
		t.Fatalf("preseed: %v", err)
	}
	sink.reset()
	ctx := ContextForDB(db)
	o := DefaultTransactionOptions() // retry ON
	o.RetryDurationMs = 5
	_, err := Transaction(ctx, dialect, o, func(txCtx *ExecutionContext) (int, error) {
		return 0, boundaryInsert(t, txCtx, dialect, 400, 4, 0) // PK collision — non-retryable
	})
	if err == nil {
		t.Fatalf("%s: a unique collision must fail the boundary", dialect)
	}
	// Phase D (#94): no retry ⇒ exactly ONE BEGIN issued through the seam (single attempt).
	begins, _, _ := sink.txControlCounts()
	if begins != 1 {
		t.Errorf("%s: a non-retryable error must NOT retry (1 BEGIN), got %d", dialect, begins)
	}
}

// ── (5) NESTED transaction ─────────────────────────────────────────────────────

func nestedOneBeginCommit(t *testing.T, db *sql.DB, sink *recSink, dialect string) {
	if _, err := db.Exec(fmt.Sprintf("DELETE FROM %s", isoTbl)); err != nil {
		t.Fatalf("clear: %v", err)
	}
	sink.reset()
	ctx := ContextForDB(db)
	_, err := Transaction(ctx, dialect, DefaultTransactionOptions(), func(outer *ExecutionContext) (int, error) {
		if err := boundaryInsert(t, outer, dialect, 500, 5, 0); err != nil {
			return 0, err
		}
		// A nested Transaction() JOINs the outer — no new BEGIN/COMMIT.
		return Transaction(outer, dialect, DefaultTransactionOptions(), func(inner *ExecutionContext) (int, error) {
			return 0, boundaryInsert(t, inner, dialect, 501, 5, 1)
		})
	})
	if err != nil {
		t.Fatalf("%s nested commit: %v", dialect, err)
	}
	// Phase D (#94): the nested JOIN opens no second BEGIN ⇒ ONE BEGIN + ONE COMMIT in the tx-control log.
	begins, commits, rolls := sink.txControlCounts()
	if begins != 1 || commits != 1 || rolls != 0 {
		t.Errorf("%s nested: ONE BEGIN + ONE COMMIT on ONE owned conn: begins=%d commits=%d rolls=%d", dialect, begins, commits, rolls)
	}
	// An inner error rolls back the WHOLE tx.
	sink.reset()
	if _, e := db.Exec(fmt.Sprintf("DELETE FROM %s", isoTbl)); e != nil {
		t.Fatalf("clear: %v", e)
	}
	if _, e := db.Exec(fmt.Sprintf("INSERT INTO %s (id, worker, seq) VALUES (601, 999, 9)", isoTbl)); e != nil {
		t.Fatalf("preseed 601: %v", e)
	}
	_, err = Transaction(ctx, dialect, DefaultTransactionOptions(), func(outer *ExecutionContext) (int, error) {
		if err := boundaryInsert(t, outer, dialect, 600, 6, 0); err != nil {
			return 0, err
		}
		return Transaction(outer, dialect, DefaultTransactionOptions(), func(inner *ExecutionContext) (int, error) {
			return 0, boundaryInsert(t, inner, dialect, 601, 6, 1) // inner PK collision
		})
	})
	if err == nil {
		t.Fatalf("%s nested inner error must fail the whole tx", dialect)
	}
	got := readIsoRows(t, db) // 601 pre-seed filtered
	if len(got) != 0 {
		t.Errorf("%s nested: an inner error rolls back the WHOLE tx (id=600 absent), got=%v", dialect, got)
	}
	_, commits2, rolls2 := sink.txControlCounts()
	if commits2 != 0 || rolls2 != 1 {
		t.Errorf("%s nested inner error ⇒ ONE ROLLBACK zero COMMIT: commits=%d rolls=%d", dialect, commits2, rolls2)
	}
}

// ── Entry points ───────────────────────────────────────────────────────────────

func TestTxBoundaryPostgres(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up)")
	}
	db, sink := openPgRec(t)
	defer db.Close()
	resetIso(t, db, "INTEGER")
	multiOpAtomicityCommit(t, db, sink, "postgres")
	resetIso(t, db, "INTEGER")
	multiOpAtomicityRollback(t, db, sink, "postgres")
	resetIso(t, db, "INTEGER")
	guardLive(t, db, "postgres")
	resetIso(t, db, "INTEGER")
	isolationBehavior(t, db, "postgres")
	resetIso(t, db, "INTEGER")
	retryPgWriteSkew(t, db, sink, false)
	resetIso(t, db, "INTEGER")
	// REGRESSION (audit #83): the TYPED-code path alone (string fallback disabled) must classify the
	// live 40001 — proving errors.As reaches the concrete *pgconn.PgError through SqlFailure.Unwrap().
	retryPgWriteSkew(t, db, sink, true)
	resetIso(t, db, "INTEGER")
	nonRetryableDoesNotRetry(t, db, sink, "postgres")
	resetIso(t, db, "INTEGER")
	nestedOneBeginCommit(t, db, sink, "postgres")
	t.Log("PG TX-BOUNDARY PROOF: multi-op atomicity (1 BeginTx/COMMIT/*sql.Tx + A-rolls-back-when-B-fails) + guard + isolation + real-contention retry (40001, typed-path load-bearing) + nested — all green")
}

func TestTxBoundaryMysql(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up)")
	}
	db, sink := openMysqlRec(t)
	defer db.Close()
	resetIso(t, db, "INT")
	multiOpAtomicityCommit(t, db, sink, "mysql")
	resetIso(t, db, "INT")
	multiOpAtomicityRollback(t, db, sink, "mysql")
	resetIso(t, db, "INT")
	guardLive(t, db, "mysql")
	resetIso(t, db, "INT")
	isolationBehavior(t, db, "mysql")
	resetIso(t, db, "INT")
	retryMysqlDeadlock(t, db, sink, false)
	resetIso(t, db, "INT")
	// REGRESSION (audit #83): the TYPED-code path alone (string fallback disabled) must classify the
	// live 1213 — proving errors.As reaches the concrete *mysql.MySQLError through SqlFailure.Unwrap().
	retryMysqlDeadlock(t, db, sink, true)
	resetIso(t, db, "INT")
	nonRetryableDoesNotRetry(t, db, sink, "mysql")
	resetIso(t, db, "INT")
	nestedOneBeginCommit(t, db, sink, "mysql")
	t.Log("MYSQL TX-BOUNDARY PROOF: multi-op atomicity (1 BeginTx/COMMIT/*sql.Tx + A-rolls-back-when-B-fails) + guard + isolation + real-contention retry (1213, typed-path load-bearing) + nested — all green")
}
