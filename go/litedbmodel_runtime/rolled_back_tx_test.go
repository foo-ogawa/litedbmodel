package litedbmodel_runtime

import (
	"bytes"
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"net"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
)

// A transaction whose function goes on after a statement failed is saved whole, or fails and saves nothing.

const transactionRolledBack = SqlFailureKind("transaction_rolled_back")

const noRetryLimit = 1

func guardUpdate(ctx context.Context, id int64, name string) error {
	_, err := Exec(ctx, nil, "UPDATE "+guardTable+" SET name = ? WHERE id = ?", name, id)
	return err
}

// goOn runs body in a transaction of up to attempts attempts, with a context bound to it.
func goOn(goCtx context.Context, db *sql.DB, dialect string, attempts int, body func(ctx context.Context, attempt int) error) error {
	options := DefaultTransactionOptions()
	options.RetryLimit, options.RetryDurationMs = attempts, 1
	n := 0
	_, err := Transaction(ContextForDBCtx(goCtx, db), dialect, options, func(tx *ExecutionContext) (int, error) {
		n++
		return 0, body(BindLeafTransport(tx, dialect), n)
	})
	return err
}

func TestGoingOnAfterAConstraintFailure(t *testing.T) {
	for dialect, db := range guardDBs(t) {
		for _, hooked := range []bool{false, true} {
			seedGuard(t, db)
			goCtx, seen := context.Background(), func() []string { return nil }
			if hooked {
				goCtx, seen = observed()
			}
			calls := 0
			err := goOn(goCtx, db, dialect, 3, func(ctx context.Context, _ int) error {
				calls++
				if err := guardInsert(ctx, 3, "c"); err != nil {
					return err
				}
				if err := guardInsert(ctx, 1, "again"); !isKind(err, KindConstraintViolation) {
					t.Errorf("%s: the second insert: %v", dialect, err)
				}
				return nil
			})
			rows := guardRows(t, db)
			if dialect != "postgres" {
				if err != nil || rows != "1a 2b 3c" {
					t.Errorf("%s: %v, the rows are %s", dialect, err, rows)
				}
				continue
			}
			var failed *SqlFailure
			if !isKind(err, transactionRolledBack) || !errors.Is(err, pgx.ErrTxCommitRollback) || !errors.As(err, &failed) || driverCode(err) != "pg 23505" || rows != "1a 2b" || calls != 1 {
				t.Errorf("%s: %v, the rows are %s after %d calls", dialect, err, rows, calls)
			}
			if got := seen(); hooked && !slices.Equal(got, []string{"BEGIN", "INSERT", "INSERT", "COMMIT"}) {
				t.Errorf("%s: ran %v", dialect, got)
			}
			if err := goOn(goCtx, db, dialect, 1, func(ctx context.Context, _ int) error { return guardInsert(ctx, 4, "d") }); err != nil {
				t.Errorf("%s: the next transaction: %v", dialect, err)
			}
		}
		wantIdleOutsideATransaction(t, dialect, "a failed statement", db)
	}
}

func TestGoingOnAfterASavepointLive(t *testing.T) {
	for dialect, db := range liveDBs(t) {
		setUpLive(t, db, guardTable, "CREATE TABLE "+guardTable+" (id INT PRIMARY KEY, name VARCHAR(20))")
		seedGuard(t, db)
		_, err := WithTransaction(ContextForDB(db), func(tx *ExecutionContext) (int, error) {
			ctx := BindLeafTransport(tx, dialect)
			run := func(sql string) error { _, err := Run(tx, sql, nil, WriteIntent()); return err }
			if err := errors.Join(guardInsert(ctx, 3, "c"), run("SAVEPOINT s")); err != nil {
				return 0, err
			}
			if err := guardInsert(ctx, 1, "again"); err == nil {
				t.Errorf("%s: the second insert succeeded", dialect)
			}
			return 0, errors.Join(run("ROLLBACK TO SAVEPOINT s"), guardInsert(ctx, 4, "d"))
		})
		if rows := guardRows(t, db); err != nil || rows != "1a 2b 3c 4d" {
			t.Errorf("%s: %v, the rows are %s", dialect, err, rows)
		}
	}
}

// deadlock makes the statement ctx's transaction runs next the victim of one: ctx holds row 1 and asks for row 2, another
// transaction the other way round, with more rows written. The returned function ends the other one.
func deadlock(t *testing.T, ctx context.Context, db *sql.DB) (victim func() error, end func()) {
	t.Helper()
	other, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for i := range 30 {
		if _, err := other.Exec(fmt.Sprintf("INSERT INTO %s (id, name) VALUES (%d, 'other')", guardTable, 100+i)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := other.Exec("UPDATE " + guardTable + " SET name = 'other' WHERE id = 2"); err != nil {
		t.Fatal(err)
	}
	if err := guardUpdate(ctx, 1, "victim"); err != nil {
		t.Fatal(err)
	}
	waiting := make(chan struct{})
	go func() {
		defer close(waiting)
		_, _ = other.Exec("UPDATE " + guardTable + " SET name = 'other' WHERE id = 1")
	}()
	time.Sleep(300 * time.Millisecond) // it waits for row 1
	return func() error { return guardUpdate(ctx, 2, "victim") }, func() { <-waiting; _ = other.Rollback() }
}

func TestGoingOnAfterADeadlockLive(t *testing.T) {
	db := liveDBs(t)["mysql"]
	setUpLive(t, db, guardTable, "CREATE TABLE "+guardTable+" (id INT PRIMARY KEY, name VARCHAR(20))")
	later := map[string]func(ctx context.Context) error{
		"a write": func(ctx context.Context) error { return guardInsert(ctx, 4, "d") },
		"a read":  func(ctx context.Context) error { _, err := guardRead(ctx); return err },
		"a RETURNING": func(ctx context.Context) error {
			_, err := QueryOne(ctx, &Options{Write: true}, "INSERT INTO "+guardTable+" (id, name) VALUES (?, ?)"+returning("mysql"), guardCols, int64(4), "d")
			return err
		},
	}
	for name, next := range later {
		for _, hooked := range []bool{false, true} {
			for _, attempts := range []int{noRetryLimit, 3} {
				seedGuard(t, db)
				goCtx := context.Background()
				if hooked {
					goCtx, _ = observed()
				}
				calls := 0
				err := goOn(goCtx, db, "mysql", attempts, func(ctx context.Context, attempt int) error {
					calls++
					if err := guardInsert(ctx, 3, "c"); err != nil {
						return err
					}
					if attempt > 1 {
						return next(ctx)
					}
					victim, end := deadlock(t, ctx, db)
					defer end()
					if err := victim(); driverCode(err) != "mysql 1213" {
						t.Fatalf("no deadlock: %v", err)
					}
					if err := next(ctx); !isKind(err, KindRetryable) {
						t.Errorf("%s after the deadlock: %v", name, err)
					}
					return nil
				})
				rows := guardRows(t, db)
				switch {
				case attempts == noRetryLimit:
					if !isKind(err, KindRetryable) || rows != "1a 2b" {
						t.Errorf("%s, no retry: %v, the rows are %s", name, err, rows)
					}
				case err != nil || calls != 2 || rows != map[bool]string{true: "1a 2b 3c", false: "1a 2b 3c 4d"}[name == "a read"]:
					t.Errorf("%s, retried: %v after %d calls, the rows are %s", name, err, calls, rows)
				}
			}
		}
	}
	wantIdleOutsideATransaction(t, "mysql", "a deadlock", db)
}

// A statement that waits for the connection while the one before it is the victim is not sent.
func TestSideBySideWithADeadlockLive(t *testing.T) {
	db := liveDBs(t)["mysql"]
	setUpLive(t, db, guardTable, "CREATE TABLE "+guardTable+" (id INT PRIMARY KEY, name VARCHAR(20))")
	for _, attempts := range []int{noRetryLimit, 3} {
		for _, swallowed := range []bool{false, true} {
			seedGuard(t, db)
			err := goOn(context.Background(), db, "mysql", attempts, func(ctx context.Context, attempt int) error {
				victim := func() error { return guardUpdate(ctx, 2, "victim") }
				if attempt == 1 {
					var end func()
					victim, end = deadlock(t, ctx, db)
					defer end()
				}
				var wg sync.WaitGroup
				errs := make([]error, 6)
				wg.Go(func() { errs[0] = victim() })
				time.Sleep(time.Millisecond)
				for i := 1; i < len(errs); i++ {
					wg.Go(func() { errs[i] = guardInsert(ctx, int64(10+i), "n") })
				}
				wg.Wait()
				if swallowed {
					return nil
				}
				return errs[0]
			})
			rows := guardRows(t, db)
			if attempts == noRetryLimit && (!isKind(err, KindRetryable) || rows != "1a 2b") {
				t.Errorf("no retry, swallowed %v: %v, the rows are %s", swallowed, err, rows)
			}
			if attempts > 1 && (err != nil || rows != "1a 2victim 11n 12n 13n 14n 15n") {
				t.Errorf("retried, swallowed %v: %v, the rows are %s", swallowed, err, rows)
			}
		}
	}
}

// By default MySQL undoes only the statement on a lock wait timeout, and the transaction goes on.
func TestGoingOnAfterALockWaitTimeoutLive(t *testing.T) {
	db := liveDBs(t)["mysql"]
	setUpLive(t, db, guardTable, "CREATE TABLE "+guardTable+" (id INT PRIMARY KEY, name VARCHAR(20))")
	seedGuard(t, db)
	other, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := other.Exec("UPDATE " + guardTable + " SET name = 'other' WHERE id = 2"); err != nil {
		t.Fatal(err)
	}
	_, err = WithTransaction(ContextForDB(db), func(tx *ExecutionContext) (int, error) {
		ctx := BindLeafTransport(tx, "mysql")
		if _, err := Run(tx, "SET SESSION innodb_lock_wait_timeout = 1", nil, WriteIntent()); err != nil {
			return 0, err
		}
		defer func() { _, _ = Run(tx, "SET SESSION innodb_lock_wait_timeout = DEFAULT", nil, WriteIntent()) }()
		if err := guardInsert(ctx, 3, "c"); err != nil {
			return 0, err
		}
		if err := guardUpdate(ctx, 2, "late"); driverCode(err) != "mysql 1205" {
			t.Errorf("no timeout: %v", err)
		}
		return 0, guardInsert(ctx, 4, "d")
	})
	_ = other.Rollback()
	if rows := guardRows(t, db); err != nil || rows != "1a 2b 3c 4d" {
		t.Errorf("%v, the rows are %s", err, rows)
	}
}

func TestGoingOnAfterSqliteUndidTheTransaction(t *testing.T) {
	db := openGuardSqlite(t)
	if _, err := db.Exec("CREATE TRIGGER no_x BEFORE INSERT ON " + guardTable + " WHEN NEW.name = 'x' BEGIN SELECT RAISE(ROLLBACK, 'no x'); END"); err != nil {
		t.Fatal(err)
	}
	for name, stmt := range map[string]string{
		"ON CONFLICT ROLLBACK": "INSERT OR ROLLBACK INTO " + guardTable + " (id, name) VALUES (1, 'again')",
		"RAISE(ROLLBACK)":      "INSERT INTO " + guardTable + " (id, name) VALUES (9, 'x')",
	} {
		seedGuard(t, db)
		err := goOn(context.Background(), db, "sqlite", 3, func(ctx context.Context, _ int) error {
			if err := guardInsert(ctx, 3, "c"); err != nil {
				return err
			}
			if _, err := Exec(ctx, nil, stmt); err == nil {
				t.Errorf("%s: no failure", name)
			}
			if err := guardInsert(ctx, 4, "d"); !isKind(err, transactionRolledBack) {
				t.Errorf("%s: the next write: %v", name, err)
			}
			return nil
		})
		if rows := guardRows(t, db); !isKind(err, transactionRolledBack) || rows != "1a 2b" {
			t.Errorf("%s: %v, the rows are %s", name, err, rows)
		}
		if err := goOn(context.Background(), db, "sqlite", 1, func(ctx context.Context, _ int) error { return guardInsert(ctx, 5, "e") }); err != nil {
			t.Errorf("%s: the next transaction: %v", name, err)
		}
	}
}

// A transaction in which nothing fails sends what it sent: BEGIN, its statements, COMMIT.
func TestATransactionSendsNothingMoreLive(t *testing.T) {
	db := liveDBs(t)["mysql"]
	setUpLive(t, db, guardTable, "CREATE TABLE "+guardTable+" (id INT PRIMARY KEY, name VARCHAR(20))")
	db.SetMaxOpenConns(1)
	sent := func() (n int) {
		var name string
		if err := db.QueryRow("SHOW SESSION STATUS LIKE 'Questions'").Scan(&name, &n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	run := func() {
		if err := goOn(context.Background(), db, "mysql", 1, func(ctx context.Context, _ int) error { return guardUpdate(ctx, 1, "n") }); err != nil {
			t.Fatal(err)
		}
	}
	run()
	before := sent()
	run()
	if n := sent() - before; n != 4 { // the three, and the SHOW itself
		t.Errorf("the server was asked %d times", n)
	}
}

// What SQLite undid does not cost the connection, which an in-memory database lives on, however the function ends.
func TestAnInMemoryDatabaseOutlivesWhatSqliteUndid(t *testing.T) {
	db, err := OpenSqlite(":memory:", SqliteOptions{MaxOpenConns: 1})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseDBStmtCache(db); _ = db.Close() })
	if _, err := db.Exec("CREATE TABLE " + guardTable + " (id INTEGER PRIMARY KEY, name TEXT)"); err != nil {
		t.Fatal(err)
	}
	other := errors.New("other")
	undo := func(ctx context.Context) error {
		_, err := Exec(ctx, nil, "INSERT OR ROLLBACK INTO "+guardTable+" (id, name) VALUES (1, 'again')")
		return err
	}
	for name, body := range map[string]func(ctx context.Context) (TxDecision, error){
		"no error":      func(ctx context.Context) (TxDecision, error) { _ = undo(ctx); return Commit(), nil },
		"the failure":   func(ctx context.Context) (TxDecision, error) { return Commit(), undo(ctx) },
		"another error": func(ctx context.Context) (TxDecision, error) { _ = undo(ctx); return Commit(), other },
		"a rollback":    func(ctx context.Context) (TxDecision, error) { _ = undo(ctx); return Rollback(), nil },
	} {
		seedGuard(t, db)
		_, err := WithTransactionDecided(ContextForDB(db), func(tx *ExecutionContext) (int, TxDecision, error) {
			decision, err := body(BindLeafTransport(tx, "sqlite"))
			return 0, decision, err
		})
		if (err == nil) != (name == "a rollback") || (name == "another error") != errors.Is(err, other) || (name == "no error") != isKind(err, transactionRolledBack) {
			t.Errorf("%s: %v", name, err)
		}
		if rows := guardRows(t, db); rows != "1a 2b" {
			t.Errorf("%s: the rows are %s", name, rows)
		}
	}
}

// The failure of a statement whose rows are being read is the same failure.
func TestGoingOnAfterRowsThatFail(t *testing.T) {
	db := openGuardSqlite(t)
	if _, err := db.Exec("CREATE TRIGGER no_x BEFORE UPDATE ON " + guardTable + " WHEN NEW.id = 2 BEGIN SELECT RAISE(ROLLBACK, 'no 2'); END"); err != nil {
		t.Fatal(err)
	}
	for name, reading := range map[string]func(ctx context.Context) error{
		"row by row": func(ctx context.Context) error {
			for _, err := range Query(ctx, &Options{Write: true}, "UPDATE "+guardTable+" SET name = 'n' RETURNING id, name", guardCols) {
				if err != nil {
					return err
				}
			}
			return nil
		},
		"a read that fails on its second row": func(ctx context.Context) error {
			for _, err := range Query(ctx, nil, "SELECT id, abs(-9223372036854775807 - (id = 2)) AS name FROM "+guardTable+" ORDER BY id", guardCols) {
				if err != nil {
					return err
				}
			}
			return nil
		},
	} {
		undone := name == "row by row"
		seedGuard(t, db)
		err := goOn(context.Background(), db, "sqlite", 1, func(ctx context.Context, _ int) error {
			if err := guardInsert(ctx, 3, "c"); err != nil {
				return err
			}
			if err := reading(ctx); err == nil {
				t.Errorf("%s: no failure", name)
			}
			if err := guardInsert(ctx, 4, "d"); (err != nil) != undone {
				t.Errorf("%s: the next write: %v", name, err)
			}
			return nil
		})
		if rows := guardRows(t, db); undone != (err != nil) || rows != map[bool]string{true: "1a 2b", false: "1a 2b 3c 4d"}[undone] {
			t.Errorf("%s: %v, the rows are %s", name, err, rows)
		}
	}
}

// writeCounter counts what a PostgreSQL connection sends to the server.
type writeCounter struct {
	net.Conn
	n *atomic.Int64
}

func (c writeCounter) Write(b []byte) (int, error) {
	if !bytes.Contains(b, []byte("-- ping")) { // pgx asks it of an idle connection
		c.n.Add(1)
	}
	return c.Conn.Write(b)
}

func TestAPostgresTransactionSendsNothingMoreLive(t *testing.T) {
	setUpLive(t, liveDBs(t)["postgres"], guardTable, "CREATE TABLE "+guardTable+" (id INT PRIMARY KEY, name VARCHAR(20))")
	config, err := pgx.ParseConfig(fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=disable", envOr("TEST_DB_USER", "testuser"), envOr("TEST_DB_PASSWORD", "testpass"),
		envOr("TEST_DB_HOST", "localhost"), envOr("TEST_DB_PORT", "5433"), envOr("TEST_DB_NAME", "testdb")))
	if err != nil {
		t.Fatal(err)
	}
	var sent atomic.Int64
	dial := config.DialFunc
	config.DialFunc = func(ctx context.Context, network, addr string) (net.Conn, error) {
		conn, err := dial(ctx, network, addr)
		return writeCounter{conn, &sent}, err
	}
	for name, connector := range map[string]driver.Connector{"OpenPostgres": pgConnector{stdlib.GetConnector(*config)}, "pgx": stdlib.GetConnector(*config)} {
		db := sql.OpenDB(connector)
		db.SetMaxOpenConns(1)
		run := func(more ...func(ctx context.Context)) (int64, error) {
			before := sent.Load()
			err := goOn(context.Background(), db, "postgres", 1, func(ctx context.Context, _ int) error {
				for _, f := range more {
					f(ctx)
				}
				return guardUpdate(ctx, 1, "n")
			})
			return sent.Load() - before, err
		}
		if _, err := run(); err != nil { // prepares the statement
			t.Fatal(name, err)
		}
		if n, err := run(); n != 3 || err != nil {
			t.Errorf("%s: %d messages, want BEGIN, the UPDATE and COMMIT: %v", name, n, err)
		}
		if _, err := run(func(ctx context.Context) { _ = guardInsert(ctx, 1, "a"); _ = guardInsert(ctx, 1, "a") }); err == nil {
			t.Errorf("%s: a transaction whose statement failed succeeded", name)
		}
		CloseDBStmtCache(db)
		_ = db.Close()
	}
}

// 5 writes beside the statement a deadlock ends, in a body that returns every error it is given.
func TestSideBySideRowsAreWrittenOnceLive(t *testing.T) {
	const table = "scp_go_side"
	db := liveDBs(t)["mysql"]
	setUpLive(t, db, table)
	for _, limit := range []int{1, 3} {
		for _, stmt := range []string{"DROP TABLE IF EXISTS " + table, "CREATE TABLE " + table + " (id INT PRIMARY KEY AUTO_INCREMENT, n INT)", "INSERT INTO " + table + " VALUES (1, 0), (2, 0)"} {
			if _, err := db.Exec(stmt); err != nil {
				t.Fatal(err)
			}
		}
		options := DefaultTransactionOptions()
		options.RetryLimit = limit
		calls := 0
		_, err := Transaction(ContextForDB(db), "mysql", options, func(tx *ExecutionContext) (int, error) {
			calls++
			run := func(sql string) error { _, err := Run(tx, fmt.Sprintf(sql, table), nil, WriteIntent()); return err }
			if err := run("UPDATE %s SET n = 2 WHERE id = 1"); err != nil {
				return 0, err
			}
			if calls == 1 {
				other, err := db.Begin()
				if err != nil {
					return 0, err
				}
				for range 30 {
					_, _ = other.Exec("INSERT INTO " + table + " (n) VALUES (9)")
				}
				_, _ = other.Exec("UPDATE " + table + " SET n = 1 WHERE id = 2")
				done := make(chan struct{})
				go func() { defer close(done); _, _ = other.Exec("UPDATE " + table + " SET n = 1 WHERE id = 1") }()
				time.Sleep(300 * time.Millisecond)
				defer func() { <-done; _ = other.Rollback() }()
			}
			var wg sync.WaitGroup
			errs := make([]error, 6)
			wg.Go(func() { errs[0] = run("UPDATE %s SET n = 2 WHERE id = 2") })
			time.Sleep(time.Millisecond)
			for i := 1; i < len(errs); i++ {
				wg.Go(func() { errs[i] = run("INSERT INTO %s (n) VALUES (5)") })
			}
			wg.Wait()
			for _, err := range errs {
				if err != nil {
					return 0, err
				}
			}
			return 0, nil
		})
		var n int
		if err := db.QueryRow("SELECT COUNT(*) FROM " + table + " WHERE n = 5").Scan(&n); err != nil {
			t.Fatal(err)
		}
		want := map[int]int{1: 0, 3: 5}[limit]
		if n != want || (err != nil) != (limit == 1) {
			t.Errorf("limit %d: %d rows, want %d: %v", limit, n, want, err)
		}
	}
}
