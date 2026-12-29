package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// Live PostgreSQL: the text a temporal column reads as is the server's own, and binds back to its row.
// @verifies GEN-12-01, COL-8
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
	// An instant reads as its UTC wall clock and the offset.
	at := time.Date(2024, 6, 1, 3, 0, 0, 120_000_000, time.FixedZone("", 9*3600))
	if got := readCells(t, db, "SELECT $1::timestamptz", at); !reflect.DeepEqual(got, []string{"2024-05-31 18:00:00.12+00"}) {
		t.Errorf("timestamptz: got %q", got)
	}
}

// Live PostgreSQL and MySQL: a TIME column reads, through the read leaf of the generated code as a string field, as a
// text in the form of the database.
// @verifies GEN-12
func TestATimeColumnReadsAsTheDatabasesTextLive(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433 + MySQL:3307)")
	}
	const tbl = "scp_go_time_of_day"
	for _, c := range []struct {
		name   string
		open   func(*testing.T) *sql.DB
		config func(*testing.T) DBConfig
		second string // a TIME of MySQL is a span, which may be negative and pass a day
	}{
		{"postgres", openPgIso, pgConfOf, "23:59:59"},
		{"mysql", openPhaseCMysql, mysqlConfOf, "-26:00:01"},
	} {
		t.Run(c.name, func(t *testing.T) {
			db := c.open(t)
			defer db.Close()
			for _, stmt := range []string{
				"DROP TABLE IF EXISTS " + tbl,
				"CREATE TABLE " + tbl + " (part TIME(2), whole TIME)",
				"INSERT INTO " + tbl + " VALUES ('08:05:00.25', '" + c.second + "')",
			} {
				if _, err := db.Exec(stmt); err != nil {
					t.Fatal(err)
				}
			}
			defer db.Exec("DROP TABLE " + tbl)
			withDBModelConfig(t, c.config(t), func(ctx context.Context) {
				fields := []Field{{Name: "part", Kind: "string"}, {Name: "whole", Kind: "string"}}
				rows, err := Query(ctx, "SELECT part, whole FROM "+tbl, nil, "", "", 0, 0, nil, fields, func(r *Reader) ([2]string, error) {
					var out [2]string
					for i := range out {
						text, state := r.Text(i)
						if state != Value {
							kind, raw := r.Describe(i)
							return out, fmt.Errorf("%s is no string: %s %s", fields[i].Name, kind, raw)
						}
						out[i] = text
					}
					return out, nil
				})
				if want := [][2]string{{"08:05:00.25", c.second}}; err != nil || !reflect.DeepEqual(rows, want) {
					t.Errorf("got %q (%v), want %q", rows, err, want)
				}
			})
		})
	}
}

// Live PostgreSQL: a value depends on its column's type, not only on what the driver scans it as.
// @verifies GEN-12-01, COL-8
func TestTypedCellsLivePg(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433)")
	}
	db := openPgIso(t)
	defer db.Close()
	str, num, list := wire.WireStr, wire.WireInt, wire.WireListOf
	for sql, want := range map[string]wire.WireValue{
		"1.1::real":                  wire.WireFloat(1.1),
		"1.1::float8":                wire.WireFloat(1.1),
		"500.00::numeric(12,2)":      str("500.00"),
		`'{"a": 1.50}'::jsonb`:       str(`{"a": 1.50}`),
		"'{a,b}'::text":              str("{a,b}"),
		"ARRAY[1, NULL, 3]":          list([]wire.WireValue{num(1), wire.WireNull(), num(3)}),
		`ARRAY['a b', 'c"d\', NULL]`: list([]wire.WireValue{str("a b"), str(`c"d\`), wire.WireNull()}),
		"ARRAY[ARRAY[1], ARRAY[2]]":  list([]wire.WireValue{list([]wire.WireValue{num(1)}), list([]wire.WireValue{num(2)})}),
		"ARRAY[true, false]":         list([]wire.WireValue{wire.WireBool(true), wire.WireBool(false)}),
		"'{}'::int[]":                list([]wire.WireValue{}),
	} {
		rows, err := queryRows(db, "SELECT "+sql+" AS v", nil)
		if err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
		if got := rows[0].Entries[0].Val; !reflect.DeepEqual(got, want) {
			t.Errorf("%s = %+v, want %+v", sql, got, want)
		}
	}
}
