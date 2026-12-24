package litedbmodel_runtime

import (
	"context"
	"fmt"
	"reflect"
	"sync"
	"testing"
	"time"
)

// liveNumbers is a statement of n rows of one integer column.
func liveNumbers(dialect string, n int) string {
	if dialect == "postgres" {
		return fmt.Sprintf("SELECT i AS id FROM generate_series(1, %d) AS i", n)
	}
	return fmt.Sprintf("WITH RECURSIVE n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < %d) SELECT i AS id FROM n", n)
}

func TestQueryReadsDeclaredTypesLive(t *testing.T) {
	const table = "scp_go_typed"
	dbs := liveDBs(t)
	setUpLive(t, dbs["postgres"], table,
		"CREATE TABLE "+table+" (ok BOOLEAN, texts TEXT[], ints BIGINT[], halves FLOAT8[], flags BOOLEAN[], prices NUMERIC[], times TIMESTAMPTZ[], tags TEXT[])",
		`INSERT INTO `+table+` VALUES (true, '{a,"b c","q\"\\",""}', '{1,9223372036854775807}', '{1.5,NaN}', '{t,f}', '{500.00}', '{2026-06-01 04:30:00.5+00}', '{x,NULL}')`)
	setUpLive(t, dbs["mysql"], table, "CREATE TABLE "+table+" (ok BOOLEAN, no TINYINT(1), nothing BOOLEAN)", "INSERT INTO "+table+" VALUES (true, 0, NULL)")
	cols := []string{"ok", "texts", "ints", "halves", "flags", "prices", "times", "tags"}
	onEveryPath(t, dbs["postgres"], func(path string, exec *ExecutionContext) {
		row, err := QueryRow(BindLeafTransport(exec, "postgres"), nil, "SELECT ok, texts, ints, halves, flags, prices, times, tags FROM "+table, cols)
		if err != nil {
			t.Fatal(path, err)
		}
		ok, err0 := Bool(row, 0, "T", "ok")
		texts, err1 := TextList(row, 1, "T", "texts")
		ints, err2 := OptIntList(row, 2, "T", "ints")
		halves, err3 := FloatList(row, 3, "T", "halves")
		flags, err4 := BoolList(row, 4, "T", "flags")
		prices, err5 := TextList(row, 5, "T", "prices")
		times, err6 := TextList(row, 6, "T", "times")
		got := fmt.Sprintf("%v %q %v %v %v %q %q %v", ok, texts, *ints, halves, flags, prices, times, []error{err0, err1, err2, err3, err4, err5, err6})
		if want := `true ["a" "b c" "q\"\\" ""] [1 9223372036854775807] [1.5 NaN] [true false] ["500.00"] ["2026-06-01 04:30:00.5+00"] [<nil> <nil> <nil> <nil> <nil> <nil> <nil>]`; got != want {
			t.Errorf("%s: got  %s\nwant %s", path, got, want)
		}
		if _, err := TextList(row, 7, "T", "tags"); err == nil || err.Error() != "TYPE_MISMATCH: node 'T': tags: expected arr(string), got string" {
			t.Errorf("%s: a list with a NULL element fails as the column, not as the element: got %v", path, err)
		}
	})
	onEveryPath(t, dbs["mysql"], func(path string, exec *ExecutionContext) {
		row, err := QueryRow(BindLeafTransport(exec, "mysql"), nil, "SELECT ok, no, nothing FROM "+table, []string{"ok", "no", "nothing"})
		if err != nil {
			t.Fatal(path, err)
		}
		ok, err0 := BoolFromInt(row, 0, "T", "ok")
		no, err1 := OptBoolFromInt(row, 1, "T", "no")
		nothing, err2 := OptBoolFromInt(row, 2, "T", "nothing")
		if !ok || no == nil || *no || nothing != nil || err0 != nil || err1 != nil || err2 != nil {
			t.Errorf("%s: got %v %v %v %v %v %v", path, ok, no, nothing, err0, err1, err2)
		}
	})
}

// A list of keys finds its rows, whatever type the column has and however the statement spells the cast.
func TestQueryListArgumentsLive(t *testing.T) {
	const table = "scp_go_lists"
	for dialect, db := range liveDBs(t) {
		setUpLive(t, db, table, "CREATE TABLE "+table+" (id INT, name VARCHAR(10), price DECIMAL(10,2))", "INSERT INTO "+table+" VALUES (1, 'a', 1.5), (2, 'b', 2), (3, 'c', 3)")
		in := map[string]func(column string) string{
			"postgres": func(column string) string { return column + " = ANY(?::" + pgArrayCastToken + ")" },
			"mysql": func(column string) string {
				return column + " IN (SELECT v COLLATE utf8mb4_0900_ai_ci FROM JSON_TABLE(?, '$[*]' COLUMNS(v VARCHAR(20) PATH '$')) AS keys_)"
			},
		}[dialect]
		ctx := BindLeafTransport(ContextForDB(db), dialect)
		for _, c := range []struct {
			column string
			list   any
			want   int64
		}{
			{"id", []int64{1, 3, 9}, 4}, {"name", []string{"b", "c"}, 5}, {"price", []float64{1.5, 2}, 3}, {"price", []float64{2, 3}, 5},
			{"id", []int64{}, 0}, {"id", []int64(nil), 0}, {"id", []any{int64(2)}, 2},
		} {
			if _, total, err := sum(ctx, "SELECT id FROM "+table+" WHERE "+in(c.column), c.list); err != nil || total != c.want {
				t.Errorf("%s: %s in %v: got %d %v, want %d", dialect, c.column, c.list, total, err, c.want)
			}
		}
	}
}

func sum(ctx context.Context, sql string, args ...any) (rows, total int64, err error) {
	for row, err := range Query(ctx, nil, sql, []string{"id"}, args...) {
		if err != nil {
			return rows, total, err
		}
		id, err := Int(row, 0, "N", "id")
		if err != nil {
			return rows, total, err
		}
		rows, total = rows+1, total+id
	}
	return rows, total, nil
}

// Two statements that a generated module starts together, in and out of a transaction, on a pool of one connection
// and of more.
func TestParallelStatementsLive(t *testing.T) {
	const n = 900
	for dialect, db := range liveDBs(t) {
		numbers := liveNumbers(dialect, n)
		stage := func(ctx context.Context) {
			var wg sync.WaitGroup
			for range 2 {
				wg.Go(func() {
					if rows, total, err := sum(ctx, numbers); err != nil || rows != n || total != n*(n+1)/2 {
						t.Errorf("%s: got %d rows, sum %d, %v", dialect, rows, total, err)
					}
				})
			}
			wg.Wait()
		}
		for _, conns := range []int{1, 4} {
			db.SetMaxOpenConns(conns)
			goCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			ctx := BindLeafTransport(ContextForDBCtx(goCtx, db), dialect)
			for range 50 {
				stage(ctx)
				if err := WithAmbientTransaction(ctx, func(tx context.Context) error { stage(tx); return nil }); err != nil {
					t.Fatalf("%s, %d connections: %v", dialect, conns, err)
				}
				if t.Failed() {
					break
				}
			}
			cancel()
			if used := db.Stats().InUse; used != 0 {
				t.Errorf("%s: %d connections in use", dialect, used)
			}
		}
	}
}

func TestQueryStoppedHalfwayLive(t *testing.T) {
	const n = 900
	for dialect, db := range liveDBs(t) {
		db.SetMaxOpenConns(1)
		numbers := liveNumbers(dialect, n)
		onEveryPath(t, db, func(path string, exec *ExecutionContext) {
			ctx, cancel := context.WithTimeout(BindLeafTransport(exec, dialect), 30*time.Second)
			defer cancel()
			for name, stop := range stopHalfway {
				if err := stop(ctx, numbers, []string{"id"}); err != nil {
					t.Errorf("%s, %s, %s: %v", dialect, path, name, err)
				}
				if rows, _, err := sum(ctx, numbers); err != nil || rows != n {
					t.Errorf("%s, %s, after %s: %d rows, %v", dialect, path, name, rows, err)
				}
			}
		})
	}
}

// The rows of a write are the same through the statement functions and through [Execute].
func TestQueryReturningLive(t *testing.T) {
	const table = "scp_go_returning"
	for dialect, db := range liveDBs(t) {
		id := map[string]string{"postgres": "SERIAL PRIMARY KEY", "mysql": "INT AUTO_INCREMENT PRIMARY KEY"}[dialect]
		hint := map[string]string{"mysql": " /*scp:pk=id;ai=id*/"}[dialect] // the key the emulation reads the row back by
		setUpLive(t, db, table, "CREATE TABLE "+table+" (id "+id+", name VARCHAR(10))")
		onEveryPath(t, db, func(path string, exec *ExecutionContext) {
			ctx := BindLeafTransport(exec, dialect)
			for range 3 {
				var row *Row
				write := func(ctx context.Context) {
					var err error
					if row, err = QueryOne(ctx, &Options{Write: true}, "INSERT INTO "+table+" (name) VALUES (?) RETURNING id, name"+hint, []string{"id", "name"}, path[:3]); err != nil {
						t.Fatal(dialect, path, err)
					}
				}
				if path == hostsTransaction { // a write runs in it as it is
					write(ctx)
				} else {
					inTx(t, ctx, write)
				}
				id, err := Int(row, 0, "T", "id")
				if err != nil {
					t.Fatal(err)
				}
				got, err := QueryRow(ctx, nil, "SELECT id, name FROM "+table+" WHERE id = ?", []string{"id", "name"}, id)
				if err != nil || got == nil {
					t.Fatal(dialect, path, got, err)
				}
				want, _ := Text(row, 1, "T", "name")
				if name, err := Text(got, 1, "T", "name"); err != nil || !reflect.DeepEqual(name, want) || name != path[:3] {
					t.Errorf("%s, %s: got %q, returned %q, %v", dialect, path, name, want, err)
				}
			}
		})
	}
}
