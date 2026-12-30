package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"testing"
)

// passthroughTable makes `tbl` on a live database with one row of (bytes 0x00 0x01 0xff, 'abc', 5, a time, NULL).
func passthroughTable(t *testing.T, db *sql.DB, tbl string, ddl, insert string) {
	t.Helper()
	t.Cleanup(func() { _, _ = db.Exec("DROP TABLE IF EXISTS " + tbl) })
	for _, s := range []string{"DROP TABLE IF EXISTS " + tbl, "CREATE TABLE " + tbl + " " + ddl, insert} {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
}

// A passthrough column on live PostgreSQL: BYTEA as base64, TEXT as it is, a BIGINT as its digits, a TIMESTAMP as the
// datetime column reads it, NULL.
// @verifies GEN-12
func TestPassthroughColumnsLivePG(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433)")
	}
	db := openPgIso(t)
	defer db.Close()
	tbl := fmt.Sprintf("scp_go_pt_%d", os.Getpid())
	passthroughTable(t, db, tbl, "(data BYTEA, label TEXT, n BIGINT, at TIMESTAMP, none BYTEA)",
		"INSERT INTO "+tbl+" VALUES (decode('0001ff', 'hex'), 'abc', 5, '2024-06-15 10:30:00', NULL)")
	checkPassthrough(t, "postgres", passthroughRead(t, db, "postgres", tbl))
}

// A PostgreSQL bytea of no declared type is its base64 text, of an array too: of SQL written by hand, on the pool and on a
// connection of its own, and of the typed read.
// @verifies GEN-12-2
func TestByteaOfNoTypeLivePG(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433)")
	}
	db := openPgIso(t)
	defer db.Close()
	const sql = `SELECT '\x6162'::bytea AS a, ''::bytea AS b, ARRAY['\xff'::bytea, NULL] AS v, '{"a": "\\x61"}'::jsonb AS j`
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	for name, on := range map[string]SQLDB{"pool": db, "connection": connSQLDB{conn: conn, ctx: context.Background()}} {
		rows, err := queryRows(on, sql, nil)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		row := rows[0]
		got := fmt.Sprintf("%q %q %q %q %v %q", row.Get("a").AsString(), row.Get("b").AsString(), row.Get("v").Items[0].AsString(),
			row.Get("j").AsString(), row.Get("v").Items[1].IsNull(), len(row.Get("v").Items))
		if want := `"YWI=" "" "/w==" "{\"a\": \"\\\\x61\"}" true '\x02'`; got != want {
			t.Errorf("%s: got %s, want %s", name, got, want)
		}
	}
	var got []string
	err = Middleware.Run(context.Background(), func(c context.Context) (err error) {
		got, err = Query(BindLeafTransport(ContextForDBCtx(c, db), "postgres"), sql, nil, "", "", 0, 0, nil,
			[]Field{{Name: "a", Kind: "string"}, {Name: "b", Kind: "string"}}, func(r *Reader) (string, error) {
				a, _ := r.Text(0)
				b, _ := r.Text(1)
				return a + "," + b, nil
			})
		return err
	})
	if err != nil || len(got) != 1 || got[0] != "YWI=," {
		t.Errorf("typed read: got %q, %v", got, err)
	}
}
