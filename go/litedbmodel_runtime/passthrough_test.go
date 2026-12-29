package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// passthroughRead reads `columns` of table `tbl` through ExecuteSQL with them as passthrough columns, and the
// datetime column `at` once more as a datetime() column reads it (`plain_at`).
func passthroughRead(t *testing.T, db *sql.DB, dialect, tbl string) []wire.WireValue {
	t.Helper()
	cast := wire.WireRowOf([]wire.WireField{{Key: "passthrough", Val: wire.WireListOf([]wire.WireValue{wire.WireStr("data"), wire.WireStr("label"), wire.WireStr("n"), wire.WireStr("at"), wire.WireStr("none")})}})
	opts := wire.WireRowOfFields([]wire.WireField{{Key: "db", Val: wire.WireNull()}, {Key: "parts", Val: wire.WireNull()}, {Key: "guard", Val: wire.WireNull()}, {Key: "cast", Val: cast}})
	exec := testCtxDBCtx(context.Background(), db)
	defer exec.closeScope()
	rows, err := executeSQL(BindLeafTransport(exec, dialect), "SELECT data, label, n, at, at AS plain_at, none FROM "+tbl+" ORDER BY n", nil, "T.find", " WHERE ", 0, 0, &opts)
	if err != nil {
		t.Fatalf("%s: %v", dialect, err)
	}
	return rows
}

// checkPassthrough expects the rows passthroughRead reads from a table holding (0x00 0x01 0xff, 'abc', 5, a time,
// NULL): the bytes as base64, the text as it is, the integer as its digits, the time as a datetime() column reads
// it, and NULL as NULL.
func checkPassthrough(t *testing.T, dialect string, rows []wire.WireValue) {
	t.Helper()
	if len(rows) != 1 {
		t.Fatalf("%s: rows %v", dialect, rows)
	}
	r := rows[0]
	for column, want := range map[string]string{"data": "AAH/", "label": "abc", "n": "5"} {
		if got, ok := r.Get(column).ReadString(); !ok || got != want {
			t.Errorf("%s: %s = %#v, want %q", dialect, column, r.Get(column), want)
		}
	}
	at, ok := r.Get("at").ReadString()
	if plain, _ := r.Get("plain_at").ReadString(); !ok || at != plain || at == "" {
		t.Errorf("%s: at = %#v, the datetime column reads %q", dialect, r.Get("at"), plain)
	}
	if !r.Get("none").IsNull() {
		t.Errorf("%s: none = %#v, want NULL", dialect, r.Get("none"))
	}
}

// A passthrough column on SQLite: a BLOB as base64, TEXT as it is, an INTEGER as its digits, a time as text, NULL.
// @verifies GEN-12
func TestPassthroughColumnsSqlite(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	for _, s := range []string{
		"CREATE TABLE pt (data BLOB, label TEXT, n INTEGER, at DATETIME, none BLOB)",
		"INSERT INTO pt VALUES (X'0001FF', 'abc', 5, '2024-06-15 10:30:00', NULL)",
	} {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
	checkPassthrough(t, "sqlite", passthroughRead(t, db, "sqlite", "pt"))
}

// On SQLite the value tells: a BLOB stored in a TEXT column is bytes, read as base64; a text is read as it is.
// @verifies GEN-12
func TestPassthroughBlobInATextColumnSqlite(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	for _, s := range []string{
		"CREATE TABLE pt (data TEXT, label TEXT, n INTEGER, at DATETIME, none TEXT)",
		"INSERT INTO pt VALUES (X'6869', 'abc', 5, '2024-06-15 10:30:00', NULL)",
	} {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
	rows := passthroughRead(t, db, "sqlite", "pt")
	if got, _ := rows[0].Get("data").ReadString(); got != "aGk=" {
		t.Errorf("data = %#v, want \"aGk=\"", rows[0].Get("data"))
	}
	if got, _ := rows[0].Get("label").ReadString(); got != "abc" {
		t.Errorf("label = %#v, want \"abc\"", rows[0].Get("label"))
	}
}

// On SQLite the value of each cell tells, row by row: in one TEXT column, a text in the first row stays and a BLOB in
// a later row is read as base64.
// @verifies GEN-12
func TestPassthroughTextThenBlobInOneColumnSqlite(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	for _, s := range []string{
		"CREATE TABLE pt (data TEXT, label TEXT, n INTEGER, at DATETIME, none TEXT)",
		"INSERT INTO pt VALUES ('abc', 'abc', 5, '2024-06-15 10:30:00', NULL)",
		"INSERT INTO pt VALUES (X'6869', 'abc', 6, '2024-06-15 10:30:00', NULL)",
	} {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
	rows := passthroughRead(t, db, "sqlite", "pt")
	first, _ := rows[0].Get("data").ReadString()
	second, _ := rows[1].Get("data").ReadString()
	if first != "abc" || second != "aGk=" {
		t.Errorf("data = %q, %q, want \"abc\", \"aGk=\"", first, second)
	}
}
