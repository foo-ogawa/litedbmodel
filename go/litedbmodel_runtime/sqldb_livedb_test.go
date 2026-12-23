package litedbmodel_runtime

import (
	"reflect"
	"testing"
	"time"
)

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
	// An instant reads with the offset of the session.
	at := time.Date(2024, 6, 1, 3, 0, 0, 120_000_000, time.FixedZone("", 9*3600))
	if got := readCells(t, db, "SELECT $1::timestamptz", at); !reflect.DeepEqual(got, []string{"2024-05-31 18:00:00.12+00"}) {
		t.Errorf("timestamptz: got %q", got)
	}
}
