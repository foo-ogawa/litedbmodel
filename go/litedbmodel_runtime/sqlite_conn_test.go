package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"modernc.org/sqlite"
)

// countedDB is a SQLite database the runtime opened, and what its connections did: the times a statement was compiled, by
// its SQL text, and how many of the prepared ones are open.
type countedDB struct {
	*sql.DB
	compiled map[string]int
	open     int
}

type countedConnector struct {
	sqliteConnector
	modernc driver.Driver
}

func (c countedConnector) Driver() driver.Driver { return c.modernc }

type countedDriver struct {
	driver.Driver
	db *countedDB
}

func (d countedDriver) Open(name string) (driver.Conn, error) {
	conn, err := d.Driver.Open(name)
	if err != nil {
		return nil, err
	}
	return &countedConn{sqliteConn: conn.(sqliteConn), sqliteFeatures: conn.(sqliteFeatures), db: d.db}, nil
}

type countedConn struct {
	sqliteConn
	sqliteFeatures
	db *countedDB
}

func (c *countedConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	c.db.compiled[query]++
	return c.sqliteConn.QueryContext(ctx, query, args)
}

func (c *countedConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	c.db.compiled[query]++
	return c.sqliteConn.ExecContext(ctx, query, args)
}

func (c *countedConn) PrepareContext(ctx context.Context, query string) (driver.Stmt, error) {
	c.db.compiled[query]++
	st, err := c.sqliteConn.PrepareContext(ctx, query)
	if err != nil {
		return nil, err
	}
	c.db.open++
	return &countedStmt{sqliteStmt: st.(sqliteStmt), db: c.db}, nil
}

type countedStmt struct {
	sqliteStmt
	db *countedDB
}

func (s *countedStmt) Close() error {
	s.db.open--
	return s.sqliteStmt.Close()
}

// openCounted opens a database with one connection, which has the table t (id, v) with the rows of values.
func openCounted(t *testing.T, limit time.Duration, values ...string) *countedDB {
	t.Helper()
	plain, err := sql.Open("sqlite", "")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = plain.Close() }()
	modernc := plain.Driver()
	db := &countedDB{compiled: map[string]int{}}
	path := filepath.Join(t.TempDir(), "counted.db")
	db.DB = sql.OpenDB(countedConnector{sqliteConnector{dsn: path, driver: countedDriver{modernc, db}, limit: limit}, modernc})
	t.Cleanup(func() { _ = db.Close() })
	db.SetMaxOpenConns(1)
	if _, err := db.Exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)"); err != nil {
		t.Fatal(err)
	}
	for i, v := range values {
		if _, err := db.Exec("INSERT INTO t (id, v) VALUES (?, ?)", i+1, v); err != nil {
			t.Fatal(err)
		}
	}
	return db
}

// @verifies PERF-1
func TestASqliteConnectionCompilesAStatementOnce(t *testing.T) {
	db := openCounted(t, 0, "a", "b")
	db.SetMaxOpenConns(2) // not the one connection a statement outside a transaction gives back at once
	const read, write, returning = "SELECT v FROM t WHERE id = ?", "UPDATE t SET v = v WHERE id = ?", "UPDATE t SET v = v WHERE id = ? RETURNING id, v"
	run := func(ctx *ExecutionContext) error {
		for id, want := range []string{"a", "b"} {
			rows, err := seamExecute(ctx, read, []any{int64(id + 1)}, readIntent())
			if err != nil {
				return err
			}
			if len(rows) != 1 || rowOf(rows[0])["v"] != want {
				return fmt.Errorf("row %d is %v, want %q", id+1, rows, want)
			}
		}
		return nil
	}
	for range 3 {
		if err := Middleware.Run(context.Background(), func(ctx context.Context) error {
			exec := ContextForDBCtx(ctx, db.DB)
			if err := run(exec); err != nil {
				return err
			}
			_, err := Transaction(exec, "sqlite", DefaultTransactionOptions(), func(tx *ExecutionContext) (int, error) {
				if _, err := seamRun(tx, write, []any{int64(1)}, writeIntent()); err != nil {
					return 0, err
				}
				for id, want := range []string{"a", "b"} {
					rows, err := seamExecute(tx, returning, []any{int64(id + 1)}, writeIntent())
					if err != nil {
						return 0, err
					}
					if len(rows) != 1 || rowOf(rows[0])["v"] != want {
						return 0, fmt.Errorf("the write returns %v, want %q", rows, want)
					}
				}
				return 0, run(tx)
			})
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	for _, query := range []string{read, write, returning} {
		if n := db.compiled[query]; n != 1 {
			t.Errorf("%s was compiled %d times, want 1", query, n)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	if db.open != 0 {
		t.Errorf("%d statements are open after their connection is closed", db.open)
	}
}

// A statement whose result is open is not run again: the second run has a statement of its own, closed with its result.
// @verifies PERF-1
func TestASqliteStatementInUseIsNotRunAgain(t *testing.T) {
	ctx := context.Background()
	db := openCounted(t, 0, "a", "b", "c")
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	const query = "SELECT id FROM t WHERE id > ? ORDER BY id"
	open := func(after int) *sql.Rows {
		t.Helper()
		rows, err := conn.QueryContext(ctx, query, after)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = rows.Close() }) // before that of the connection, which waits for it
		return rows
	}
	next := func(rows *sql.Rows, want int) {
		t.Helper()
		var id int
		if !rows.Next() {
			t.Fatalf("no row, want %d: %v", want, rows.Err())
		}
		if err := rows.Scan(&id); err != nil || id != want {
			t.Fatalf("id %d (%v), want %d", id, err, want)
		}
	}
	held := db.open
	outer := open(0)
	next(outer, 1)
	inner := open(1)
	next(inner, 2)
	next(outer, 2)
	if err := inner.Close(); err != nil {
		t.Fatal(err)
	}
	next(outer, 3)
	if err := outer.Close(); err != nil {
		t.Fatal(err)
	}
	if n := db.open - held; n != 1 {
		t.Errorf("%d statements are kept, want 1", n)
	}
	again := open(2)
	next(again, 3)
	if err := again.Close(); err != nil {
		t.Fatal(err)
	}
	if n := db.compiled[query]; n != 2 {
		t.Errorf("compiled %d times, want 2", n)
	}
}

// @verifies PERF-1
func TestAKeptSqliteStatementReadsTheColumnsTheTableHas(t *testing.T) {
	db := openCounted(t, 0, "a")
	columns := func(query string) string {
		t.Helper()
		rows, err := db.Query(query)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		names, err := rows.Columns()
		if err != nil {
			t.Fatal(err)
		}
		return strings.Join(names, ",")
	}
	for _, step := range []struct{ change, want string }{
		{"", "id,v"}, {"ALTER TABLE t ADD COLUMN w TEXT", "id,v,w"}, {"ALTER TABLE t DROP COLUMN v", "id,w"},
	} {
		if step.change != "" {
			if _, err := db.Exec(step.change); err != nil {
				t.Fatal(err)
			}
		}
		for _, query := range []string{"SELECT * FROM t", "UPDATE t SET id = id RETURNING *"} {
			if got := columns(query); got != step.want {
				t.Errorf("after %q the columns of %s are %s, want %s", step.change, query, got, step.want)
			}
		}
	}
}

// @verifies PERF-1
func TestAKeptSqliteStatementRunsAfterItFailed(t *testing.T) {
	db := openCounted(t, 0, "a")
	const insert, count = "INSERT INTO t (id, v) VALUES (?, ?)", "SELECT count(*) FROM t"
	if _, err := db.Exec(insert, 1, "x"); err == nil {
		t.Fatal("a second row 1 was written")
	}
	if _, err := db.Exec(insert, 2, "b"); err != nil {
		t.Fatal(err)
	}
	const returning = "INSERT INTO t (id, v) VALUES (?, ?) RETURNING id"
	var id int
	if err := db.QueryRow(returning, 1, "x").Scan(&id); err == nil {
		t.Fatal("a second row 1 was written")
	}
	if err := db.QueryRow(returning, 3, "c").Scan(&id); err != nil || id != 3 {
		t.Fatalf("id %d (%v), want 3", id, err)
	}
	if err := db.QueryRow(returning, 3, "x").Scan(&id); err == nil {
		t.Fatal("a second row 3 was written")
	}
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	var n int
	if err := db.QueryRowContext(canceled, count).Scan(&n); err == nil {
		t.Fatal("a canceled read returned")
	}
	if err := db.QueryRow(count).Scan(&n); err != nil || n != 3 {
		t.Fatalf("%d rows (%v), want 3", n, err)
	}
}

// @verifies PERF-1
func TestASqliteConnectionKeepsAtMostMaxConnStmts(t *testing.T) {
	db := openCounted(t, 0, "a")
	for i := range maxConnStmts + 10 {
		var v string
		if err := db.QueryRow(fmt.Sprintf("SELECT v FROM t WHERE id = ? /* %d */", i), 1).Scan(&v); err != nil {
			t.Fatal(err)
		}
	}
	if db.open != maxConnStmts {
		t.Errorf("%d statements are kept, want %d", db.open, maxConnStmts)
	}
}

// A statement that may act while it is compiled, one that begins or ends a transaction, and several in one text are not kept.
// @verifies PERF-1
func TestASqliteConnectionKeepsReadsAndWritesOnly(t *testing.T) {
	db := openCounted(t, 0)
	held := db.open
	for _, query := range []string{"PRAGMA foreign_keys = ON", "BEGIN", "COMMIT", "CREATE TABLE u (id INT)", "DELETE FROM u; DELETE FROM u"} {
		if _, err := db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	if db.open != held {
		t.Errorf("%d statements more are kept, want none", db.open-held)
	}
}

// Each run of a kept statement has the whole queryTimeout.
// @verifies PERF-1, TX-6-1
func TestAKeptSqliteStatementHasItsLimitAnew(t *testing.T) {
	const limit = 200 * time.Millisecond
	db := openCounted(t, limit, "a")
	const count = "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ?) SELECT count(*) FROM c"
	run := func(rows int) error {
		var n int
		return db.QueryRow(count, rows).Scan(&n)
	}
	for range 2 {
		if err := run(10); err != nil {
			t.Fatal(err)
		}
		if err := run(1_000_000_000); err == nil || !strings.Contains(err.Error(), "queryTimeout") {
			t.Fatalf("a read past the limit: %v", err)
		}
		time.Sleep(limit)
	}
	if n := db.compiled[count]; n != 1 {
		t.Errorf("compiled %d times, want 1", n)
	}
}

// What an application asks a connection for by Raw is there.
// @verifies PERF-1
func TestASqliteConnectionHasTheFeaturesOfItsDriver(t *testing.T) {
	db, err := OpenSqlite(filepath.Join(t.TempDir(), "raw.db"), SqliteOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.Raw(func(driverConn any) error {
		if _, ok := driverConn.(sqlite.HookRegisterer); !ok {
			t.Error("no hooks")
		}
		_, err := driverConn.(interface{ Serialize() ([]byte, error) }).Serialize()
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

// Without a write-ahead log a reader keeps writers out until its statement is reset, which a kept one is without being closed.
// @verifies PERF-1
func TestAKeptSqliteStatementLeavesNoLock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "locked.db")
	open := func() *sql.DB {
		t.Helper()
		db, err := OpenSqlite(path, SqliteOptions{JournalMode: "DELETE", BusyTimeoutMillis: 1, MaxOpenConns: 1})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = db.Close() })
		return db
	}
	reader, writer := open(), open()
	for _, stmt := range []string{"CREATE TABLE t (id INTEGER PRIMARY KEY)", "INSERT INTO t (id) VALUES (1), (2)"} {
		if _, err := writer.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	for id := 3; id < 5; id++ { // the statement is compiled, then the kept one is run
		rows, err := reader.Query("SELECT id FROM t ORDER BY id")
		if err != nil {
			t.Fatal(err)
		}
		if !rows.Next() {
			t.Fatal("no row")
		}
		if _, err := writer.Exec("INSERT INTO t (id) VALUES (?)", id); err == nil {
			t.Fatal("a row was written beside an open read")
		}
		if err := rows.Close(); err != nil {
			t.Fatal(err)
		}
		if _, err := writer.Exec("INSERT INTO t (id) VALUES (?)", id); err != nil {
			t.Fatalf("after the read was closed: %v", err)
		}
	}
}
