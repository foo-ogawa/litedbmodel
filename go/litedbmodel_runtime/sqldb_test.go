package litedbmodel_runtime

import (
	"database/sql"
	"errors"
	"math"
	"reflect"
	"strings"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

// A whole float64 binds as int64 only where int64 holds it; any other binds as the float64 it is.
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
	rows, err := executeOn(asRuntimeStatement(nil), newDBConnection(db), query, args)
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

// A float in a JSON payload is the number it is, inside int64's range and outside it.
func TestJSONPayloadKeepsAFloatOutsideInt64(t *testing.T) {
	for in, want := range map[float64]string{7: "7", 1.5: "1.5", 1e20: "1e+20", -1e20: "-1e+20"} {
		if got := string(appendJSON(nil, wire.WireFloat(in))); got != want {
			t.Errorf("appendJSON(%v): got %s, want %s", in, got, want)
		}
	}
}

// uncountedDB is a SQLDB whose driver cannot tell how many rows a write changed.
type uncountedDB struct{ SQLDB }

type uncountedResult struct{}

var errUncounted = errors.New("no RowsAffected available")

func (uncountedResult) RowsAffected() (int64, error) { return 0, errUncounted }
func (uncountedResult) LastInsertId() (int64, error) {
	return 0, errors.New("no LastInsertId available")
}

func (uncountedDB) Exec(string, ...any) (sql.Result, error) { return uncountedResult{}, nil }

func TestRunReturnsTheFailureToCountTheRows(t *testing.T) {
	if _, err := newDBConnection(uncountedDB{}).Run("UPDATE t SET a = 1", nil); err == nil || !strings.Contains(err.Error(), errUncounted.Error()) {
		t.Fatalf("want the RowsAffected failure, got %v", err)
	}
}
