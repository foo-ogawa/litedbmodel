package litedbmodel_runtime

import (
	"database/sql"
	"testing"
)

// On SQLite a BLOB of a column whose type is written BYTEA is read as its bytes, as before.
// @verifies GEN-12-2
func TestByteaNamedColumnOfSqlite(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	for _, s := range []string{"CREATE TABLE b (v BYTEA)", "INSERT INTO b VALUES (x'6162')"} {
		if _, err := db.Exec(s); err != nil {
			t.Fatal(err)
		}
	}
	rows, err := queryRows(db, "SELECT v FROM b", nil)
	if err != nil || rows[0].Get("v").AsString() != "ab" {
		t.Errorf("got %v, %v", rows, err)
	}
}
