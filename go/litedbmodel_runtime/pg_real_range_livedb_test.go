// A number a PostgreSQL REAL cannot hold fails the statement: pgx narrows a float64 to float32 with no check.
//
// Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (PostgreSQL:5433), like the other live go suites.
package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"os"
	"strings"
	"testing"
)

// @verifies(go) GEN-12
func TestPgRealRange(t *testing.T) {
	if os.Getenv("LITEDBMODEL_TX_ISOLATION") != "1" {
		t.Skip("live database test")
	}
	db, err := sql.Open("pgx", fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=disable",
		envOr("TEST_DB_USER", "testuser"), envOr("TEST_DB_PASSWORD", "testpass"),
		envOr("TEST_DB_HOST", "localhost"), envOr("TEST_DB_PORT", "5433"), envOr("TEST_DB_NAME", "testdb")))
	if err != nil {
		t.Fatal(err)
	}
	tbl := fmt.Sprintf("scp_real_range_%d", os.Getpid())
	must := func(q string) {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	must("DROP TABLE IF EXISTS " + tbl)
	must("CREATE TABLE " + tbl + " (id INT PRIMARY KEY, r REAL, rs REAL[], d DOUBLE PRECISION, n NUMERIC)")
	t.Cleanup(func() { _, _ = db.Exec("DROP TABLE IF EXISTS " + tbl) })
	ctx := BindLeafTransport(testCtxDBCtx(context.Background(), db), "postgres")
	write := func(q string, params ...any) error {
		_, err := RunInTransaction(ctx, func(tx context.Context) (int64, error) {
			return WriteSQL(tx, q, params, "Real.write", "", 0, 0, nil)
		}, nil, nil)
		return err
	}
	stored := func() string { return storedRows(t, db, tbl) }

	if err := write("INSERT INTO "+tbl+" (id, r, d, n) VALUES (?, ?, ?, ?)", int64(1), 1.5, 1e39, 1e39); err != nil {
		t.Fatal(err)
	}
	if err := write("INSERT INTO "+tbl+" (id, r, d) VALUES (?, ?, ?)", int64(2), math.Inf(1), 1e-50); err != nil {
		t.Fatal(err)
	}
	if err := write("INSERT INTO "+tbl+" (id, r, rs) VALUES (?, ?, ?)", int64(3), math.NaN(), []float64{math.Inf(-1), float64(math.MaxFloat32)}); err != nil {
		t.Fatal(err)
	}
	kept := stored()
	for _, at := range []string{"1|1.5||1e+39|1000000000000000000000000000000000000000", "2|Infinity||1e-50|", "3|NaN|{-Infinity,3.4028235e+38}||"} {
		if !strings.Contains(kept, at) {
			t.Fatalf("the values a column holds: %s is not in %s", at, kept)
		}
	}

	for name, call := range map[string]func() error{
		"insert":         func() error { return write("INSERT INTO "+tbl+" (id, r) VALUES (?, ?)", int64(4), 1e39) },
		"negative":       func() error { return write("INSERT INTO "+tbl+" (id, r) VALUES (?, ?)", int64(4), -1e39) },
		"rounds to zero": func() error { return write("INSERT INTO "+tbl+" (id, r) VALUES (?, ?)", int64(4), 1e-50) },
		"array":          func() error { return write("INSERT INTO "+tbl+" (id, rs) VALUES (?, ?)", int64(4), []float64{1, 1e39}) },
		"batch": func() error {
			return write("INSERT INTO "+tbl+" (id, r) SELECT * FROM UNNEST(?::int[], ?::real[])", []int64{4, 5}, []float64{1.5, 1e39})
		},
		"update":          func() error { return write("UPDATE "+tbl+" SET r = ? WHERE id = ?", 1e39, int64(1)) },
		"condition":       func() error { return write("DELETE FROM "+tbl+" WHERE r = ?", 1e39) },
		"range condition": func() error { return write("DELETE FROM "+tbl+" WHERE r < ?", 1e39) },
		"condition list":  func() error { return write("DELETE FROM "+tbl+" WHERE r = ANY(?::real[])", []float64{1e39}) },
		"DBModel.Execute": func() error { _, err := executeRaw(ctx, "", "UPDATE "+tbl+" SET r = ?", []any{1e39}); return err },
	} {
		err := call()
		if err == nil || !strings.Contains(err.Error(), "out of range") {
			t.Errorf("%s: want the failure of the database, got %v", name, err)
		}
		if got := stored(); got != kept {
			t.Errorf("%s: rows changed: %s", name, got)
		}
	}
	// A middleware is given the number: only the driver gets its text.
	var seen []any
	if _, err := WithMiddlewareScope(context.Background(), func(scope context.Context) (struct{}, error) {
		RegisterMiddleware(scope, &MiddlewareDescriptor{SQLWrite: func(q string, args []any, next SeamNext[RunInfo]) (RunInfo, error) {
			if strings.HasPrefix(q, "UPDATE") {
				seen = args
			}
			return next(q, args)
		}})
		_, err := RunInTransaction(BindLeafTransport(testCtxDBCtx(scope, db), "postgres"), func(tx context.Context) (int64, error) {
			return WriteSQL(tx, "UPDATE "+tbl+" SET d = ? WHERE id = ?", []any{1e39, int64(1)}, "Real.write", "", 0, 0, nil)
		}, nil, nil)
		return struct{}{}, err
	}); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 2 || seen[0] != float64(1e39) {
		t.Errorf("the args a middleware is given: %#v", seen)
	}
	// A comparison of double precision takes the number.
	if n, err := RunInTransaction(ctx, func(tx context.Context) (int64, error) {
		return WriteSQL(tx, "UPDATE "+tbl+" SET id = id WHERE r < ?::float8", []any{1e39}, "Real.write", "", 0, 0, nil)
	}, nil, nil); err != nil || n != 1 {
		t.Errorf("r < ?::float8: %d rows, %v", n, err)
	}
}

func storedRows(t *testing.T, db *sql.DB, tbl string) string {
	t.Helper()
	rows, err := db.Query("SELECT concat_ws('|', id, coalesce(r::text, ''), coalesce(rs::text, ''), coalesce(d::text, ''), coalesce(n::text, '')) FROM " + tbl + " ORDER BY id")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var row string
		if err := rows.Scan(&row); err != nil {
			t.Fatal(err)
		}
		out = append(out, row)
	}
	return strings.Join(out, ";")
}
