// A list a generated write sends to MySQL: every number of it is stored as it is. MySQL reads a fraction out of a JSON number
// to about 16 digits, so the leaf sends its digits as a text. The statements are the TS compiler's own mysql output.
//
// Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (MySQL:3307), like the other live go suites.
package litedbmodel_runtime

import (
	"fmt"
	"math"
	"os"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

func TestMysqlListKeepsEveryNumberLive(t *testing.T) {
	db := openMysqlReturningDSN(t, "")
	tbl := fmt.Sprintf("scp_numbers_go_%d", os.Getpid())
	exec := func(sql string) {
		t.Helper()
		if _, err := db.Exec(sql); err != nil {
			t.Fatal(err)
		}
	}
	exec("DROP TABLE IF EXISTS " + tbl)
	exec("CREATE TABLE " + tbl + " (id INT PRIMARY KEY, d DOUBLE)")
	t.Cleanup(func() { _, _ = db.Exec("DROP TABLE IF EXISTS " + tbl) })

	values := make([]float64, 0, 2006)
	for i := 1; i <= 2000; i++ {
		values = append(values, math.Mod(float64(i)*0.6180339887498949, 1))
	}
	values = append(values, 3, 1e20, 1e300, 1e-30, 5e-324, -0.1)
	rows, cells := make([]wire.WireValue, len(values)), make([]wire.WireValue, len(values))
	for i, d := range values {
		cells[i] = wire.WireFloat(d)
		rows[i] = wire.WireRowOf([]wire.WireField{{Key: "d", Val: cells[i]}, {Key: "id", Val: wire.WireInt(int64(i))}})
	}
	ctx := BindLeafTransport(ContextForDB(db), "mysql")
	run := func(list []wire.WireValue, sql string, write bool) []wire.WireValue {
		t.Helper()
		out, err := ExecuteSQL(ctx, sqlPayload([]wire.WireValue{wire.WireListOf(list)}, sql, write))
		if err != nil {
			t.Fatal(err)
		}
		return out.AsList().Got.Items()
	}
	saved := func(after string) {
		t.Helper()
		found, err := db.Query("SELECT id, d FROM " + tbl)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = found.Close() }()
		n := 0
		for ; found.Next(); n++ {
			var id int
			var d float64
			if err := found.Scan(&id, &d); err != nil {
				t.Fatal(err)
			}
			if d != values[id] {
				t.Fatalf("%s: got %v, want %v", after, d, values[id])
			}
		}
		if n != len(values) {
			t.Fatalf("%s: %d rows, want %d", after, n, len(values))
		}
	}
	run(rows, "INSERT INTO "+tbl+" (d, id) SELECT JSON_UNQUOTE(jt.d), JSON_UNQUOTE(jt.id) FROM JSON_TABLE(?, '$[*]' COLUMNS(d JSON PATH '$.d', id JSON PATH '$.id')) jt", true)
	saved("insert")
	exec("UPDATE " + tbl + " SET d = 0")
	run(rows, "UPDATE "+tbl+" AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', d DOUBLE PATH '$.d')) AS v ON u.id = v.id SET u.d = v.d", true)
	saved("update")
	if got := run(cells, "SELECT id FROM "+tbl+" WHERE d IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DOUBLE PATH '$')) jt)", false); len(got) != len(values) {
		t.Fatalf("read by a list: %d rows, want %d", len(got), len(values))
	}
}
