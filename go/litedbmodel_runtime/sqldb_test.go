package litedbmodel_runtime

import (
	"database/sql"
	"math"
	"reflect"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// A whole float64 binds as int64 only where int64 holds it; any other binds as the float64 it is.
// @verifies GEN-12, COL-8
func TestDriverValueKeepsAFloatOutsideInt64(t *testing.T) {
	for _, tc := range []struct {
		in   float64
		want any
	}{
		{7, int64(7)},
		{-7, int64(-7)},
		{1.5, 1.5},
		{-math.Exp2(63), int64(math.MinInt64)},
		{math.Nextafter(math.Exp2(63), 0), int64(math.MaxInt64 - 1023)},
		{math.Exp2(63), math.Exp2(63)},
		{1e20, 1e20},
		{-1e20, -1e20},
		{math.Inf(1), math.Inf(1)},
	} {
		if got := driverValue(wire.WireFloat(tc.in)); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("driverValue(%v): got %T %v, want %T %v", tc.in, got, got, tc.want, tc.want)
		}
	}
}

func readCells(t *testing.T, db *sql.DB, query string, args ...any) []string {
	t.Helper()
	rows, err := queryRows(db, query, args)
	if err != nil {
		t.Fatalf("%s: %v", query, err)
	}
	var out []string
	for _, row := range rows {
		for _, f := range row.Entries {
			out = append(out, f.Val.AsString())
		}
	}
	return out
}

// A time cell keeps its sub-second digits, a DATE column reads as its date.
// @verifies GEN-12, COL-8
func TestTimeCellText(t *testing.T) {
	db, err := OpenSqlite(t.TempDir()+"/cells.db", SqliteOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, stmt := range []string{
		"CREATE TABLE cells (at DATETIME, day DATE)",
		"INSERT INTO cells VALUES ('2024-06-01 03:00:00', '2024-06-01')",
		"INSERT INTO cells VALUES ('2024-06-01 03:00:00.120', '2024-06-01 03:00:00')",
	} {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	got := readCells(t, db, "SELECT at, day FROM cells ORDER BY at")
	want := []string{"2024-06-01 03:00:00", "2024-06-01", "2024-06-01 03:00:00.12", "2024-06-01 03:00:00"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %q, want %q", got, want)
	}
}

// A float in a JSON payload is the number it is, inside int64's range and outside it.
// @verifies SQL-2, COL-8
func TestJSONPayloadKeepsAFloatOutsideInt64(t *testing.T) {
	for in, want := range map[float64]string{7: "7", 1.5: "1.5", 1e20: "1e+20", -1e20: "-1e+20"} {
		if got := string(appendJSON(nil, wire.WireFloat(in))); got != want {
			t.Errorf("appendJSON(%v): got %s, want %s", in, got, want)
		}
	}
}

// A read of more rows than one block, or many, holds gives every one of them, in their order.
// @verifies GEN-12
func TestAReadGivesEveryRow(t *testing.T) {
	db, err := OpenSqlite(":memory:", SqliteOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, n := range []int64{0, 1, 255, 256, 257, 14_335, 14_336, 50_000} {
		rows, err := queryRows(db, "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) SELECT i, -i AS j FROM n WHERE i <= ?", []any{n, n})
		if err != nil {
			t.Fatal(err)
		}
		if int64(len(rows)) != n {
			t.Fatalf("%d rows were read as %d", n, len(rows))
		}
		for k, row := range rows {
			if i := int64(k + 1); row.Entries[0].Val.AsInt() != i || row.Entries[1].Val.AsInt() != -i {
				t.Fatalf("row %d of %d reads %v", i, n, row.Entries)
			}
		}
	}
}
