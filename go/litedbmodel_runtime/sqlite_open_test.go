package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"
)

// pragmaValue reads one PRAGMA on one connection.
func pragmaValue(t *testing.T, c *sql.Conn, name string) string {
	t.Helper()
	var v string
	if err := c.QueryRowContext(context.Background(), "PRAGMA "+name).Scan(&v); err != nil {
		t.Fatalf("PRAGMA %s: %v", name, err)
	}
	return strings.ToLower(v)
}

// twoConns checks out two connections of db at the same time (so they are distinct).
func twoConns(t *testing.T, db *sql.DB) []*sql.Conn {
	t.Helper()
	var conns []*sql.Conn
	for i := 0; i < 2; i++ {
		c, err := db.Conn(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		conns = append(conns, c)
	}
	return conns
}

// @verifies CONF-10-01, TX-12
func TestOpenSqlitePragmasOnEveryConnection_sqlite(t *testing.T) {
	off := false
	cases := []struct {
		name string
		opts SqliteOptions
		want map[string]string
	}{
		{"defaults", SqliteOptions{MaxOpenConns: 4},
			map[string]string{"journal_mode": "wal", "synchronous": "2", "busy_timeout": "5000", "foreign_keys": "1"}},
		{"specified", SqliteOptions{JournalMode: "truncate", Synchronous: "normal", BusyTimeoutMillis: 1234, ForeignKeys: &off, MaxOpenConns: 4},
			map[string]string{"journal_mode": "truncate", "synchronous": "1", "busy_timeout": "1234", "foreign_keys": "0"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db, err := OpenSqlite(filepath.Join(t.TempDir(), "t.db"), tc.opts)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			for i, c := range twoConns(t, db) {
				for pragma, want := range tc.want {
					if got := pragmaValue(t, c, pragma); got != want {
						t.Errorf("conn %d: PRAGMA %s = %q, want %q", i, pragma, got, want)
					}
				}
			}
		})
	}
}

// Negative control: a plain sql.Open (no _pragma) does not give WAL / busy_timeout.
// @verifies CONF-10
func TestOpenSqliteNegativeControl(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "plain.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(2)
	for i, c := range twoConns(t, db) {
		if got := pragmaValue(t, c, "journal_mode"); got == "wal" {
			t.Errorf("conn %d: plain open has journal_mode wal", i)
		}
		if got := pragmaValue(t, c, "busy_timeout"); got == "5000" {
			t.Errorf("conn %d: plain open has busy_timeout 5000", i)
		}
	}
}

// @verifies CONF-10
func TestOpenSqliteRejectsInvalid(t *testing.T) {
	dir := t.TempDir()
	for name, tc := range map[string]struct {
		path string
		opts SqliteOptions
	}{
		"empty path":    {"", SqliteOptions{}},
		"query in path": {filepath.Join(dir, "a?b.db"), SqliteOptions{}},
		"journal":       {filepath.Join(dir, "a.db"), SqliteOptions{JournalMode: "wal); drop"}},
		"synchronous":   {filepath.Join(dir, "a.db"), SqliteOptions{Synchronous: "x"}},
		"busy":          {filepath.Join(dir, "a.db"), SqliteOptions{BusyTimeoutMillis: -1}},
	} {
		if db, err := OpenSqlite(tc.path, tc.opts); err == nil {
			_ = db.Close()
			t.Errorf("%s: want error", name)
		}
	}
}

// Two transactions of two scopes on one database: the second waits for the first, and fails when the first holds the database
// longer than the busy_timeout of its connection. CHANGELOG.md@a93f47ca lines 199-200 (busy_timeout on every connection), and
// go/litedbmodel_runtime/sqlite_open.go@a93f47ca lines 73-77 (5000 when not set).
// @verifies TX-12-01
func TestASecondSqliteTransactionWaitsForTheFirstUpToTheBusyTimeout(t *testing.T) {
	insert := func(db *sql.DB, v string, then func()) error {
		ctx := testCtxDB(db)
		defer ctx.closeScope()
		options := DefaultTransactionOptions()
		options.RetryOnError = false
		_, err := Transaction(ctx, "sqlite", options, func(txCtx *ExecutionContext) (int, error) {
			_, err := seamRunGuarded(txCtx, "INSERT INTO t (v) VALUES ('"+v+"')", nil, "INSERT", "t")
			if err == nil {
				then()
			}
			return 0, err
		})
		return err
	}
	for _, c := range []struct {
		name    string
		timeout int
		fails   bool
	}{{"within the default", 0, false}, {"beyond the setting", 100, true}} {
		t.Run(c.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "overlap.db")
			open := func(timeout int) *sql.DB {
				db, err := OpenSqlite(path, SqliteOptions{BusyTimeoutMillis: timeout})
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = db.Close() })
				return db
			}
			first, second := open(0), open(c.timeout)
			if _, err := first.Exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)"); err != nil {
				t.Fatal(err)
			}
			written, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
			go func() {
				done <- insert(first, "a", func() {
					close(written)
					<-release
				})
			}()
			<-written
			if c.fails {
				err := insert(second, "b", func() {})
				close(release)
				if err == nil || !strings.Contains(err.Error(), "locked") {
					t.Errorf("the second transaction: err = %v, want the database locked", err)
				}
			} else {
				time.AfterFunc(300*time.Millisecond, func() { close(release) })
				if err := insert(second, "b", func() {}); err != nil {
					t.Errorf("the second transaction: %v", err)
				}
			}
			if err := <-done; err != nil {
				t.Fatalf("the first transaction: %v", err)
			}
			var rows string
			if err := first.QueryRow("SELECT group_concat(v) FROM (SELECT v FROM t ORDER BY id)").Scan(&rows); err != nil {
				t.Fatal(err)
			}
			if want := map[bool]string{false: "a,b", true: "a"}[c.fails]; rows != want {
				t.Errorf("rows %q, want %q", rows, want)
			}
		})
	}
}

// A statement the runtime prepared on a connection of a database the application opened is not compiled again when it runs: it runs under a limit on
// the length of a SQL text that would refuse to compile it.
// @verifies PERF-1
func TestAPreparedSqliteStatementIsNotCompiledAgain(t *testing.T) {
	ctx := context.Background()
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "prepared.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	cache := newTxStmtCache(conn)
	defer cache.closeAll()

	const query = "SELECT ? AS v"
	cache.stmtFor(ctx, query) // the first sight: the statement is prepared when it repeats
	statement := cache.stmtFor(ctx, query)
	var v int
	if err := statement.QueryRowContext(ctx, 1).Scan(&v); err != nil {
		t.Fatal(err)
	}
	if _, err := sqlite.Limit(conn, sqlite3.SQLITE_LIMIT_SQL_LENGTH, 1); err != nil {
		t.Fatal(err)
	}
	if err := statement.QueryRowContext(ctx, 2).Scan(&v); err != nil || v != 2 {
		t.Fatalf("the statement was compiled again: %d, %v", v, err)
	}
}
