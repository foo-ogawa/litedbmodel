package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"strings"
	"sync"
	"testing"

	gomysql "github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

// Live PostgreSQL and MySQL: what a value, a count and a failure look like does not depend on the connection the
// statement runs on, on its arguments, or on the statements before it.

// liveDBs opens the two databases.
func liveDBs(t *testing.T) map[string]*sql.DB {
	t.Helper()
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up)")
	}
	dbs := map[string]*sql.DB{"postgres": openPgIso(t), "mysql": openPhaseCMysql(t)}
	for _, db := range dbs {
		t.Cleanup(func() { CloseDBStmtCache(db); _ = db.Close() })
	}
	return dbs
}

func setUpLive(t *testing.T, db *sql.DB, table string, stmts ...string) {
	t.Helper()
	drop := "DROP TABLE IF EXISTS " + table
	for _, stmt := range append([]string{drop}, stmts...) {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatalf("%s: %v", stmt, err)
		}
	}
	t.Cleanup(func() { _, _ = db.Exec(drop) })
}

// onEveryPath runs f on the primary db, on a routed connection and in a transaction.
func onEveryPath(t *testing.T, db *sql.DB, f func(path string, ctx *ExecutionContext)) {
	t.Helper()
	routed := ContextForRouting(RoutingConfig{Registry: SingleDefaultRegistry(NewSQLDBPool(db, defaultConnectTimeoutMillis))}, nil)
	f("primary", ContextForDB(db))
	f("routed", routed)
	for path, ctx := range map[string]*ExecutionContext{"transaction": ContextForDB(db), "routed transaction": routed} {
		if _, err := WithTransaction(ctx, func(tx *ExecutionContext) (int, error) { f(path, tx); return 0, nil }); err != nil {
			t.Errorf("%s: %v", path, err)
		}
	}
}

// cellText is a cell with its wire type.
func cellText(v wire.WireValue) string {
	p := v.AsList()
	return p.ActualWireType + " " + p.Raw
}

func one(ctx *ExecutionContext, query string, args ...any) string {
	rows, err := Execute(ctx, query, args, ReadIntent())
	if err != nil {
		return err.Error()
	}
	var out []string
	for _, row := range rows {
		for _, f := range row.Entries {
			out = append(out, cellText(f.Val))
		}
	}
	return strings.Join(out, ", ")
}

func TestValuesLive(t *testing.T) {
	const table = "scp_go_values"
	for dialect, db := range liveDBs(t) {
		ph := "?"
		if dialect == "postgres" {
			ph = "$1"
		}
		for _, c := range map[string][]struct{ columnType, literal, want string }{
			"postgres": {
				{"REAL", "1.1", "N 1.1"}, {"REAL", "16777216", "N 1.6777216e+07"}, {"FLOAT8", "1.1", "N 1.1"}, {"REAL", "'NaN'", "N NaN"},
				{"BIGINT", "9223372036854775807", "N 9223372036854775807"}, {"SMALLINT", "-32768", "N -32768"}, {"INT", "-1", "N -1"},
				{"NUMERIC", "500.00", "S 500.00"}, {"BOOLEAN", "true", "BOOL true"}, {"TEXT", "'日本語'", "S 日本語"}, {"TEXT", "NULL", "NULL null"},
				{"TIMESTAMPTZ", "'2026-06-01 04:30:00.5+00'", "S 2026-06-01 04:30:00.5+00"}, {"TIMESTAMP", "'2026-06-01 04:30:00.5'", "S 2026-06-01 04:30:00.5"},
				{"DATE", "'0044-03-15 BC'", "S 0044-03-15 BC"}, {"TIMESTAMP", "'0044-03-15 10:00:00 BC'", "S 0044-03-15 10:00:00 BC"},
				{"DATE", "'infinity'", "S infinity"}, {"TIMESTAMPTZ", "'12026-01-01 00:00:00+00'", "S 12026-01-01 00:00:00+00"},
				{"TIME", "'08:05:00.25'", "S 08:05:00.25"}, {"TIMETZ", "'08:05:00+09'", "S 08:05:00+09"}, {"INTERVAL", "'1 day 2 hours'", "S 1 day 02:00:00"},
				{"JSONB", `'{"a": [1, null]}'`, `S {"a": [1, null]}`}, {"UUID", "'6BA7B810-9DAD-11D1-80B4-00C04FD430C8'", "S 6ba7b810-9dad-11d1-80b4-00c04fd430c8"},
				{"BYTEA", `'\x6162'`, "S ab"}, {"INT[]", "'{1,2}'", "S {1,2}"}, {"OID", "4000000000", "N 4000000000"},
			},
			"mysql": {
				{"FLOAT", "1.1", "N 1.1"}, {"FLOAT", "16777216", "N 1.6777216e+07"}, {"DOUBLE", "1.1", "N 1.1"},
				{"BIGINT UNSIGNED", "5", "N 5"}, {"BIGINT UNSIGNED", "9223372036854775807", "N 9223372036854775807"},
				{"BIGINT UNSIGNED", "18446744073709551615", "S 18446744073709551615"}, {"BIGINT", "-9223372036854775808", "N -9223372036854775808"},
				{"TINYINT(1)", "2", "N 2"}, {"DECIMAL(10,2)", "500", "S 500.00"}, {"TEXT", "'日本語'", "S 日本語"}, {"TEXT", "NULL", "NULL null"},
				{"DATETIME(6)", "'2026-06-01 04:30:00.5'", "S 2026-06-01 04:30:00.500000"}, {"DATETIME(3)", "'2026-06-01 04:30:00'", "S 2026-06-01 04:30:00.000"},
				{"DATE", "'2026-06-01'", "S 2026-06-01"}, {"TIME", "'08:05:00'", "S 08:05:00"}, {"TIME", "'-01:00:00'", "S -01:00:00"}, {"TIME", "'100:05:00'", "S 100:05:00"},
				{"JSON", `'{"a": [1, null]}'`, `S {"a": [1, null]}`}, {"YEAR", "2026", "N 2026"},
			},
		}[dialect] {
			setUpLive(t, db, table, "CREATE TABLE "+table+" (id INT, v "+c.columnType+")", "INSERT INTO "+table+" VALUES (1, "+c.literal+")")
			onEveryPath(t, db, func(path string, ctx *ExecutionContext) {
				for range 2 { // the first and a later run of a statement take different ways to the server
					if got := one(ctx, "SELECT v FROM "+table); got != c.want {
						t.Errorf("%s %s %s, %s, no argument: got %q, want %q", dialect, c.columnType, c.literal, path, got, c.want)
					}
					if got := one(ctx, "SELECT v FROM "+table+" WHERE id = "+ph, int64(1)); got != c.want {
						t.Errorf("%s %s %s, %s, an argument: got %q, want %q", dialect, c.columnType, c.literal, path, got, c.want)
					}
				}
			})
			CloseDBStmtCache(db)
		}
	}
}

// A timestamptz is the server's text, in the time zone of the session.
func TestTimestamptzFollowsTheSessionLive(t *testing.T) {
	db := liveDBs(t)["postgres"]
	if _, err := WithTransaction(ContextForDB(db), func(tx *ExecutionContext) (int, error) {
		if _, err := Run(tx, "SET LOCAL TIME ZONE 'Asia/Tokyo'", nil, WriteIntent()); err != nil {
			return 0, err
		}
		const at = "2026-06-01 13:30:00.5+09"
		if got := one(tx, "SELECT '2026-06-01 04:30:00.5+00'::timestamptz"); got != "S "+at {
			t.Errorf("got %q", got)
		}
		if got := one(tx, "SELECT $1::timestamptz = '2026-06-01 04:30:00.5+00'", at); got != "BOOL true" {
			t.Errorf("read back: got %q", got)
		}
		return 0, nil
	}); err != nil {
		t.Fatal(err)
	}
}

// The host's own statements on the *sql.DB read the driver's values.
func TestHostStatementsKeepTheDriversValuesLive(t *testing.T) {
	db := liveDBs(t)["postgres"]
	var at any
	if err := db.QueryRow("SELECT '2026-06-01 04:30:00+00'::timestamptz").Scan(&at); err != nil || fmt.Sprintf("%T", at) != "time.Time" {
		t.Errorf("got %T %v", at, err)
	}
}

// MySQL fixes a parameter's type when a prepared statement first runs; the value of a later call does not depend on
// it.
func TestMysqlArgumentTypesDoNotStickLive(t *testing.T) {
	const table, long = "scp_go_arg_types", "12345678901234567890.1234567890"
	db := liveDBs(t)["mysql"]
	setUpLive(t, db, table, "CREATE TABLE "+table+" (id INT PRIMARY KEY, d DECIMAL(40,10), b BIGINT, f DOUBLE)")
	onEveryPath(t, db, func(path string, ctx *ExecutionContext) {
		put := func(d, b, f any) string {
			if _, err := Run(ctx, "REPLACE INTO "+table+" VALUES (1, ?, ?, ?)", []any{d, b, f}, WriteIntent()); err != nil {
				return err.Error()
			}
			return one(ctx, "SELECT d, b, f FROM "+table)
		}
		for range 3 {
			for _, c := range []struct {
				d, b, f any
				want    string
			}{
				{1.5, 1.5, 1.5, "S 1.5000000000, N 2, N 1.5"},
				{long, int64(math.MaxInt64), int64(2), "S " + long + ", N 9223372036854775807, N 2"},
				{nil, nil, nil, "NULL null, NULL null, NULL null"},
				{int64(7), "9007199254740993", 2.5, "S 7.0000000000, N 9007199254740993, N 2.5"},
				{long, 1.5, nil, "S " + long + ", N 2, NULL null"},
				{true, true, true, "S 1.0000000000, N 1, N 1"},
			} {
				if got := put(c.d, c.b, c.f); got != c.want {
					t.Errorf("%s: (%v, %v, %v): got %q, want %q", path, c.d, c.b, c.f, got, c.want)
				}
			}
		}
	})
}

// A MySQL connection keeps a bounded number of statements prepared, and closes the others.
func TestMysqlKeepsABoundedNumberOfStatementsLive(t *testing.T) {
	db := liveDBs(t)["mysql"]
	if _, err := WithTransaction(ContextForDB(db), func(tx *ExecutionContext) (int, error) {
		status := func(name string) (n int64) {
			rows, err := Execute(tx, "SHOW SESSION STATUS LIKE 'Com_stmt_"+name+"'", nil, ReadIntent())
			if err != nil || len(rows) != 1 {
				t.Fatal(rows, err)
			}
			_, err = fmt.Sscan(rows[0].Entries[1].Val.AsString().Got, &n)
			if err != nil {
				t.Fatal(err)
			}
			return n
		}
		for i := range 3 * maxKeptStmts {
			if got, want := one(tx, fmt.Sprintf("SELECT %d + ?", i), int64(1)), fmt.Sprintf("N %d", i+1); got != want {
				t.Fatalf("got %q, want %q", got, want)
			}
		}
		prepared := status("prepare")
		if open := prepared - status("close"); open > maxKeptStmts {
			t.Errorf("%d statements are open", open)
		}
		for range 10 {
			one(tx, fmt.Sprintf("SELECT %d + ?", 3*maxKeptStmts-1), int64(1))
			one(tx, "SELECT 1.5E0")
		}
		if again := status("prepare") - prepared; again > 2 {
			t.Errorf("repeating two statements prepared %d", again)
		}
		return 0, nil
	}); err != nil {
		t.Fatal(err)
	}
}

// An UPDATE counts the rows its WHERE matched.
func TestUpdateCountsTheMatchedRowsLive(t *testing.T) {
	const table = "scp_go_counts"
	for dialect, db := range liveDBs(t) {
		setUpLive(t, db, table, "CREATE TABLE "+table+" (id INT PRIMARY KEY, v INT)", "INSERT INTO "+table+" VALUES (1, 5), (2, 5), (3, 6)")
		onEveryPath(t, db, func(path string, ctx *ExecutionContext) {
			if info, err := Run(ctx, "UPDATE "+table+" SET v = 5 WHERE v = 5", nil, WriteIntent()); err != nil || info.Changes != 2 {
				t.Errorf("%s %s: got %+v %v", dialect, path, info, err)
			}
		})
	}
}

func TestSqlFailureOfLive(t *testing.T) {
	const table = "scp_go_failures"
	for dialect, db := range liveDBs(t) {
		if _, err := db.Exec("DROP TABLE IF EXISTS " + table + "_child"); err != nil {
			t.Fatal(err)
		}
		setUpLive(t, db, table, "CREATE TABLE "+table+" (id INT PRIMARY KEY, name VARCHAR(20) UNIQUE, n INT NOT NULL, CONSTRAINT scp_go_positive CHECK (n > 0))",
			"INSERT INTO "+table+" VALUES (1, '1213', 1), (2, '40001', 1)")
		setUpLive(t, db, table+"_child", "CREATE TABLE "+table+"_child (id INT PRIMARY KEY, parent INT, FOREIGN KEY (parent) REFERENCES "+table+"(id))",
			"INSERT INTO "+table+"_child VALUES (1, 1)")
		for stmt, want := range map[string]string{
			"INSERT INTO " + table + " VALUES (1, 'x', 1)":      "constraint_violation unique",
			"INSERT INTO " + table + " VALUES (3, '1213', 1)":   "constraint_violation unique",
			"INSERT INTO " + table + " VALUES (3, 'x', NULL)":   "constraint_violation not_null",
			"INSERT INTO " + table + " (id) VALUES (3)":         "constraint_violation not_null",
			"INSERT INTO " + table + " VALUES (3, 'x', -1)":     "constraint_violation check",
			"INSERT INTO " + table + "_child VALUES (2, 99)":    "foreign_key_violation foreign_key",
			"DELETE FROM " + table + " WHERE id = 1":            "foreign_key_violation foreign_key",
			"INSERT INTO " + table + "_nowhere VALUES (1)":      "driver_error ",
			"INSERT INTO " + table + " VALUES (3, 'x', 'text')": "driver_error ",
		} {
			_, err := Run(ContextForDB(db), stmt, nil, WriteIntent())
			f := SqlFailureOf(fmt.Errorf("wrapped: %w", err))
			if f == nil || fmt.Sprintf("%s %s", f.Kind, f.Constraint) != want {
				t.Errorf("%s: %s: got %+v, want %s", dialect, stmt, f, want)
				continue
			}
			var pg *pgconn.PgError
			var my *gomysql.MySQLError
			if errors.As(f, &pg) != (dialect == "postgres") || errors.As(f, &my) != (dialect == "mysql") {
				t.Errorf("%s: %s: the driver's error is not reachable: %v", dialect, stmt, err)
			}
			if f.Msg != errors.Unwrap(f).Error() {
				t.Errorf("%s: %s: got the message %q, not the driver's", dialect, stmt, f.Msg)
			}
		}
		// A value that reads like a retryable code does not make its failure one.
		for _, name := range []string{"1213", "40001"} {
			runs := 0
			_, err := Transaction(ContextForDB(db), dialect, DefaultTransactionOptions(), func(tx *ExecutionContext) (int, error) {
				runs++
				_, err := Run(tx, "INSERT INTO "+table+" VALUES (4, '"+name+"', 1)", nil, WriteIntent())
				return 0, err
			})
			if err == nil || runs != 1 {
				t.Errorf("%s: a duplicate %s: the body ran %d times: %v", dialect, name, runs, err)
			}
		}
	}
}

// The statements of one transaction run one after another, however many goroutines start them.
func TestConcurrentStatementsOfOneTransactionLive(t *testing.T) {
	for dialect, db := range liveDBs(t) {
		many, want := "SELECT i FROM generate_series(1, 5000) AS i", 5000
		if dialect == "mysql" {
			many, want = "WITH RECURSIVE n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < 900) SELECT i FROM n", 900
		}
		for round := range 20 {
			if _, err := WithTransaction(ContextForDBCtx(context.Background(), db), func(tx *ExecutionContext) (int, error) {
				var wg sync.WaitGroup
				for range 4 {
					wg.Go(func() {
						if rows, err := Execute(tx, many, nil, ReadIntent()); err != nil || len(rows) != want {
							t.Errorf("%s, round %d: %d rows, %v", dialect, round, len(rows), err)
						}
					})
				}
				wg.Wait()
				return 0, nil
			}); err != nil {
				t.Fatalf("%s: %v", dialect, err)
			}
			if t.Failed() {
				break
			}
		}
	}
}
