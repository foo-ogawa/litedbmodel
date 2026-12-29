package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"math"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// Rows written together through one list param with an infinity, as a generated createMany binds them on SQLite, are
// stored: the JSON of the list is the one SQLite reads.
// @verifies SQL-2, COL-3
func TestAnInfinityInAListIsWrittenSQLite(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec("CREATE TABLE t (id INT PRIMARY KEY, f REAL)"); err != nil {
		t.Fatal(err)
	}
	row := func(id int64, f float64) wire.WireValue {
		return wire.WireRowOf([]wire.WireField{{Key: "id", Val: wire.WireInt(id)}, {Key: "f", Val: wire.WireFloat(f)}})
	}
	exec := testCtxDBCtx(context.Background(), db)
	defer exec.closeScope() //nolint:errcheck
	insert := "INSERT INTO t (id, f) SELECT json_extract(value, '$.id'), json_extract(value, '$.f') FROM json_each(?)"
	rows := wire.WireListOf([]wire.WireValue{row(1, math.Inf(1)), row(2, math.Inf(-1)), row(3, math.NaN())})
	_, err = RunInTransaction(BindLeafTransport(exec, "sqlite"), func(c context.Context) (int64, error) {
		n, err := writeSQL(c, insert, []wire.WireValue{rows}, "", "", 0, 0, nil)
		if err != nil {
			return 0, opFailed(err)
		}
		return n, nil
	}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	var got string
	if err := db.QueryRow("SELECT group_concat(coalesce(f = 9e999, 'null') || coalesce(f = -9e999, ''), ',') FROM (SELECT f FROM t ORDER BY id)").Scan(&got); err != nil || got != "10,01,null" {
		t.Fatalf("got %q, err=%v", got, err)
	}
}
