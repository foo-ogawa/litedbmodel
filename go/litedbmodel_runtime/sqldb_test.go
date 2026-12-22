package litedbmodel_runtime

import (
	"database/sql"
	"math"
	"reflect"
	"testing"
	"time"
)

// A whole float64 binds as int64 only where int64 holds it; any other binds as the float64 it is.
func TestToDriverParamKeepsAFloatOutsideInt64(t *testing.T) {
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
		if got := toDriverParam(tc.in); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("toDriverParam(%v): got %T %v, want %T %v", tc.in, got, got, tc.want, tc.want)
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
			out = append(out, f.Val.AsString().Got)
		}
	}
	return out
}

// A time cell keeps its sub-second digits, a DATE column reads as its date.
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

// Live PostgreSQL: the text a temporal column reads as is the server's own, and binds back to its row.
func TestTimeCellTextRoundTripsLivePg(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433)")
	}
	db := openPgIso(t)
	defer db.Close()
	const tbl = "scp_go_time_cells"
	for _, stmt := range []string{
		"DROP TABLE IF EXISTS " + tbl,
		"CREATE TABLE " + tbl + " (id INT PRIMARY KEY, at TIMESTAMP(6), day DATE)",
		"INSERT INTO " + tbl + " VALUES (1, '2024-06-01 03:00:00', '2024-06-01'), (2, '2024-06-01 03:00:00.123456', '1999-12-31'), (3, '2024-06-01 03:00:00.5', '2024-02-29')",
	} {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	defer db.Exec("DROP TABLE " + tbl)
	got := readCells(t, db, "SELECT at, day FROM "+tbl+" ORDER BY id")
	want := readCells(t, db, "SELECT at::text, day::text FROM "+tbl+" ORDER BY id")
	if len(want) != 6 || !reflect.DeepEqual(got, want) {
		t.Fatalf("got %q, want %q", got, want)
	}
	for i := 0; i < len(got); i += 2 {
		if back := readCells(t, db, "SELECT at FROM "+tbl+" WHERE at = $1 AND day = $2", got[i], got[i+1]); !reflect.DeepEqual(back, got[i:i+1]) {
			t.Errorf("reading back by %q: got %q", got[i:i+2], back)
		}
	}
	// An instant reads as its UTC wall clock.
	at := time.Date(2024, 6, 1, 3, 0, 0, 120_000_000, time.FixedZone("", 9*3600))
	if got := readCells(t, db, "SELECT $1::timestamptz", at); !reflect.DeepEqual(got, []string{"2024-05-31 18:00:00.12"}) {
		t.Errorf("timestamptz: got %q", got)
	}
}

// A float in a JSON payload is the number it is, inside int64's range and outside it.
func TestJSONPayloadKeepsAFloatOutsideInt64(t *testing.T) {
	for in, want := range map[float64]string{7: "7", 1.5: "1.5", 1e20: "1e+20", -1e20: "-1e+20"} {
		if got := jsStringify(in); got != want {
			t.Errorf("jsStringify(%v): got %s, want %s", in, got, want)
		}
	}
}
