package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"reflect"
	"slices"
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

// hostsTransaction is the path of a transaction the host began.
const hostsTransaction = "host's transaction"

// onEveryPath runs f on the primary db, on a routed connection and in a transaction, also one the host began.
func onEveryPath(t *testing.T, db *sql.DB, f func(path string, ctx *ExecutionContext)) {
	t.Helper()
	routed := ContextForRouting(RoutingConfig{Registry: SingleDefaultRegistry(NewSQLDBPool(db, defaultConnectTimeoutMillis))}, nil)
	f("primary", ContextForDB(db))
	f("routed", routed)
	begun, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	f(hostsTransaction, ContextForDB(begun))
	_ = begun.Rollback()
	for path, ctx := range map[string]*ExecutionContext{"transaction": ContextForDB(db), "routed transaction": routed} {
		if _, err := WithTransaction(ctx, func(tx *ExecutionContext) (int, error) { f(path, tx); return 0, nil }); err != nil {
			t.Errorf("%s: %v", path, err)
		}
	}
}

// cellText is a cell with its wire type.
func cellText(v wire.WireValue) string {
	return v.Kind() + " " + v.WireRaw()
}

func one(ctx *ExecutionContext, query string, args ...any) string {
	rows, err := Execute(ctx, query, args, ReadIntent())
	if err != nil {
		return err.Error()
	}
	var out []string
	for _, row := range rows {
		for _, f := range row.Fields() {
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
				{"REAL", "1.1", "float 1.1"}, {"REAL", "16777216", "float 16777216"}, {"FLOAT8", "1.1", "float 1.1"}, {"REAL", "'NaN'", "float null"},
				{"BIGINT", "9223372036854775807", "int 9223372036854775807"}, {"SMALLINT", "-32768", "int -32768"}, {"INT", "-1", "int -1"},
				{"NUMERIC", "500.00", "string 500.00"}, {"BOOLEAN", "true", "boolean true"}, {"TEXT", "'日本語'", "string 日本語"}, {"TEXT", "NULL", "null null"},
				{"TIMESTAMPTZ", "'2026-06-01 04:30:00.5+00'", "string 2026-06-01 04:30:00.5+00"}, {"TIMESTAMP", "'2026-06-01 04:30:00.5'", "string 2026-06-01 04:30:00.5"},
				{"DATE", "'0044-03-15 BC'", "string 0044-03-15 BC"}, {"TIMESTAMP", "'0044-03-15 10:00:00 BC'", "string 0044-03-15 10:00:00 BC"},
				{"DATE", "'infinity'", "string infinity"}, {"TIMESTAMPTZ", "'12026-01-01 00:00:00+00'", "string 12026-01-01 00:00:00+00"},
				{"TIME", "'08:05:00.25'", "string 08:05:00.25"}, {"TIMETZ", "'08:05:00+09'", "string 08:05:00+09"}, {"INTERVAL", "'1 day 2 hours'", "string 1 day 02:00:00"},
				{"JSONB", `'{"a": [1, null]}'`, `string {"a": [1, null]}`}, {"UUID", "'6BA7B810-9DAD-11D1-80B4-00C04FD430C8'", "string 6ba7b810-9dad-11d1-80b4-00c04fd430c8"},
				{"BYTEA", `'\x6162'`, "string ab"}, {"INT[]", "'{1,2}'", "string {1,2}"}, {"OID", "4000000000", "int 4000000000"},
			},
			"mysql": {
				{"FLOAT", "1.1", "float 1.1"}, {"FLOAT", "16777216", "float 16777216"}, {"DOUBLE", "1.1", "float 1.1"},
				{"BIGINT UNSIGNED", "5", "int 5"}, {"BIGINT UNSIGNED", "9223372036854775807", "int 9223372036854775807"},
				{"BIGINT UNSIGNED", "18446744073709551615", "string 18446744073709551615"}, {"BIGINT", "-9223372036854775808", "int -9223372036854775808"},
				{"TINYINT(1)", "2", "int 2"}, {"DECIMAL(10,2)", "500", "string 500.00"}, {"TEXT", "'日本語'", "string 日本語"}, {"TEXT", "NULL", "null null"},
				{"DATETIME(6)", "'2026-06-01 04:30:00.5'", "string 2026-06-01 04:30:00.500000"}, {"DATETIME(3)", "'2026-06-01 04:30:00'", "string 2026-06-01 04:30:00.000"},
				{"DATE", "'2026-06-01'", "string 2026-06-01"}, {"TIME", "'08:05:00'", "string 08:05:00"}, {"TIME", "'-01:00:00'", "string -01:00:00"}, {"TIME", "'100:05:00'", "string 100:05:00"},
				{"JSON", `'{"a": [1, null]}'`, `string {"a": [1, null]}`}, {"YEAR", "2026", "int 2026"},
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

// The context reaches a statement of a transaction the host began.
func TestTheContextReachesTheHostsTransactionLive(t *testing.T) {
	for dialect, db := range liveDBs(t) {
		tx, err := db.Begin()
		if err != nil {
			t.Fatal(err)
		}
		cancelled, cancel := context.WithCancel(context.Background())
		cancel()
		ctx := ContextForDBCtx(cancelled, tx)
		if _, err := Execute(ctx, "SELECT 1", nil, ReadIntent()); !errors.Is(err, context.Canceled) {
			t.Errorf("%s, a read: got %v", dialect, err)
		}
		if _, err := Run(ctx, "SELECT 1", nil, WriteIntent()); !errors.Is(err, context.Canceled) {
			t.Errorf("%s, a write: got %v", dialect, err)
		}
		_ = tx.Rollback()
	}
}

// A list that is nil is an empty one: a batch writes no rows, a key set names none.
func TestANilListIsAnEmptyOneLive(t *testing.T) {
	const table = "scp_go_nil_lists"
	dbs := liveDBs(t)
	memory, err := OpenSqlite(":memory:", SqliteOptions{MaxOpenConns: 1})
	if err != nil {
		t.Fatal(err)
	}
	defer memory.Close()
	dbs["sqlite"] = memory
	id, name, at := int64(3), "c", "2026-06-01 04:30:00"
	type row struct {
		id       *int64
		name, at *string
	}
	write := func(w *JSONRow, r *row) { w.OptInt("id", r.id); w.OptText("name", r.name); w.OptText("at", r.at) }
	fromJSON := map[string]string{
		"mysql":  "JSON_TABLE(?, '$[*]' COLUMNS(id INT PATH '$.id', name VARCHAR(9) PATH '$.name', at VARCHAR(30) PATH '$.at')) AS v",
		"sqlite": "(SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.name') AS name, json_extract(value, '$.at') AS at FROM json_each(?)) AS v",
	}
	keys := map[string]string{"postgres": "= ANY(?)", "mysql": "IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v INT PATH '$')) AS k)", "sqlite": "IN (SELECT value FROM json_each(?))"}
	for dialect, db := range dbs {
		setUpLive(t, db, table, "CREATE TABLE "+table+" (id INT, name VARCHAR(9), at TIMESTAMP NULL)")
		create := func(ctx context.Context, rows []row, ids []*int64, names, ats []*string) (wire.WriteSummary, error) {
			if dialect == "postgres" {
				return Exec(ctx, nil, "INSERT INTO "+table+" (at, id, name) SELECT v.at, v.id, v.name FROM UNNEST(COALESCE(?, ARRAY[(NULL::"+table+").at]), ?::bigint[], ?::text[]) AS v(at, id, name)", ats, ids, names)
			}
			return Exec(ctx, nil, "INSERT INTO "+table+" (at, id, name) SELECT v.at, v.id, v.name FROM "+fromJSON[dialect], JSONRows(rows, write))
		}
		update := func(ctx context.Context, rows []row, ids []*int64, ats []*string) (wire.WriteSummary, error) {
			switch dialect {
			case "postgres":
				return Exec(ctx, nil, "UPDATE "+table+" AS t SET at = v.at FROM UNNEST(?::bigint[], COALESCE(?, ARRAY[(NULL::"+table+").at])) AS v(id, at) WHERE t.id = v.id", ids, ats)
			case "mysql":
				return Exec(ctx, nil, "UPDATE "+table+" AS t JOIN "+fromJSON[dialect]+" ON t.id = v.id SET t.at = v.at", JSONRows(rows, write))
			}
			return Exec(ctx, nil, "UPDATE "+table+" AS t SET at = v.at FROM "+fromJSON[dialect]+" WHERE t.id = v.id", JSONRows(rows, write))
		}
		inTx(t, BindLeafTransport(ContextForDB(db), dialect), func(ctx context.Context) {
			for _, s := range []string{"(1, 'a')", "(2, NULL)", "(NULL, 'b')"} {
				if _, err := Exec(ctx, nil, "INSERT INTO "+table+" (id, name) VALUES "+s); err != nil {
					t.Fatal(err)
				}
			}
			for _, c := range []struct {
				list             string
				rows             []row
				ids              []*int64
				names, ats       []*string
				keys             []int64
				want, wantDelete int64
			}{
				{list: "nil"},
				{list: "empty", rows: []row{}, ids: []*int64{}, names: []*string{}, ats: []*string{}, keys: []int64{}},
				{list: "one", rows: []row{{&id, &name, &at}}, ids: []*int64{&id}, names: []*string{&name}, ats: []*string{&at}, keys: []int64{3}, want: 1},
			} {
				count := func(what string, info wire.WriteSummary, err error) {
					if err != nil || info.Changes != c.want {
						t.Errorf("%s, %s, %s list: %d rows %v, want %d", dialect, what, c.list, info.Changes, err, c.want)
					}
				}
				info, err := create(ctx, c.rows, c.ids, c.names, c.ats)
				count("create", info, err)
				c.rows = slices.Clone(c.rows)
				later := "2026-06-02 04:30:00"
				for i := range c.rows {
					c.rows[i].at = &later
				}
				if len(c.ats) > 0 {
					c.ats = []*string{&later}
				}
				info, err = update(ctx, c.rows, c.ids, c.ats)
				count("update", info, err)
				found, err := texts(ctx, nil, "SELECT name AS v FROM "+table+" WHERE id "+keys[dialect], c.keys)
				count("read", wire.WriteSummary{Changes: int64(len(found))}, err)
				info, err = Exec(ctx, nil, "DELETE FROM "+table+" WHERE id "+keys[dialect], c.keys)
				count("delete", info, err)
			}
			if all, err := texts(ctx, nil, "SELECT COALESCE(name, '-') AS v FROM "+table+" ORDER BY COALESCE(id, 9)"); err != nil || !slices.Equal(all, []string{"a", "-", "b"}) {
				t.Errorf("%s: left %q %v", dialect, all, err)
			}
		})
	}
}

// A middleware sees the values of a list, also of a column that may be NULL.
func TestMiddlewareSeesTheValuesOfAListLive(t *testing.T) {
	db := liveDBs(t)["postgres"]
	goCtx, value := middlewareScope(), "a"
	var seen []any
	RegisterMiddleware(goCtx, &MiddlewareDescriptor{SQLRead: func(sql string, args []any, next SeamNext[[]wire.WireValue]) ([]wire.WireValue, error) {
		seen = args
		return next(sql, args)
	}})
	got, err := texts(BindLeafTransport(ContextForDBCtx(goCtx, db), "postgres"), nil, "SELECT COALESCE(v, '-') AS v FROM UNNEST(?::text[]) AS u(v)", []*string{&value, nil})
	if want := []any{[]any{"a", nil}}; err != nil || !slices.Equal(got, []string{"a", "-"}) || !reflect.DeepEqual(seen, want) {
		t.Errorf("got %q %v, seen %v, want %v", got, err, seen, want)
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
		if got := one(tx, "SELECT '2026-06-01 04:30:00.5+00'::timestamptz"); got != "string "+at {
			t.Errorf("got %q", got)
		}
		if got := one(tx, "SELECT $1::timestamptz = '2026-06-01 04:30:00.5+00'", at); got != "boolean true" {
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
				{1.5, 1.5, 1.5, "string 1.5000000000, int 2, float 1.5"},
				{long, int64(math.MaxInt64), int64(2), "string " + long + ", int 9223372036854775807, float 2"},
				{nil, nil, nil, "null null, null null, null null"},
				{int64(7), "9007199254740993", 2.5, "string 7.0000000000, int 9007199254740993, float 2.5"},
				{long, 1.5, nil, "string " + long + ", int 2, null null"},
				{true, true, true, "string 1.0000000000, int 1, float 1"},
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
			_, err = fmt.Sscan(*rows[0].Fields()[1].Val.StringOrNil(), &n)
			if err != nil {
				t.Fatal(err)
			}
			return n
		}
		for i := range 3 * maxKeptStmts {
			if got, want := one(tx, fmt.Sprintf("SELECT %d + ?", i), int64(1)), fmt.Sprintf("int %d", i+1); got != want {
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
