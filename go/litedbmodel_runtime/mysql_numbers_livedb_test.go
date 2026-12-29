// MySQL takes the records of a batch write and the values of a list as ONE JSON text. A value is stored, and found, as
// it was written: each statement below is one the TS generator makes, run through the leaf a generated module calls.
//
// Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (MySQL:3307), like the other live go suites.
package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"os"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// openMysqlNumbers opens the shipped MySQL driver on a table of fractions and wide integers.
func openMysqlNumbers(t *testing.T) (*sql.DB, string) {
	t.Helper()
	db := openMysqlReturningDSN(t, "")
	tbl := fmt.Sprintf("scp_numbers_go_%d", os.Getpid())
	t.Cleanup(func() { _, _ = db.Exec("DROP TABLE IF EXISTS " + tbl) })
	for _, ddl := range []string{"DROP TABLE IF EXISTS " + tbl, "CREATE TABLE " + tbl + " (id INT PRIMARY KEY, d DOUBLE)"} {
		if _, err := db.Exec(ddl); err != nil {
			t.Fatal(err)
		}
	}
	return db, tbl
}

// MySQL rounds the second when it reads it out of JSON as a number.
var mysqlFractions = []float64{0.1 + 0.2, 123456789012345.67, 1.0 / 3, -1.5, 1e-7, 1e25}

func mysqlNumberRecords(values []float64) wire.WireValue {
	records := make([]wire.WireValue, len(values))
	for i, v := range values {
		records[i] = wire.WireRowOf([]wire.WireField{{Key: "id", Val: wire.WireInt(int64(i))}, {Key: "d", Val: wire.WireFloat(v)}})
	}
	return wire.WireListOf(records)
}

func mysqlNumberInsert(tbl string) string {
	return "INSERT INTO " + tbl + " (id, d) SELECT jt.id, jt.d FROM JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', d DOUBLE PATH '$.d')) jt"
}

// @verifies SQL-2
func TestMysqlABatchAndAListKeepEveryDigit(t *testing.T) {
	db, tbl := openMysqlNumbers(t)
	ctx := BindLeafTransport(ContextForDBCtx(context.Background(), db), "mysql")
	list := make([]wire.WireValue, len(mysqlFractions))
	for i, v := range mysqlFractions {
		list[i] = wire.WireFloat(v)
	}
	records := mysqlNumberRecords(mysqlFractions)
	if err := WithAmbientTransaction(ctx, func(txCtx context.Context) error {
		_, err := writeSQL(txCtx, mysqlNumberInsert(tbl), []wire.WireValue{records}, "", "", 0, 0, nil)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if _, ok := records.Items[1].Entries[1].Val.ReadFloat(); !ok {
		t.Fatal("the caller's records changed")
	}
	rows, err := db.Query("SELECT d FROM " + tbl + " ORDER BY id")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for i := 0; rows.Next(); i++ {
		var d float64
		if err := rows.Scan(&d); err != nil {
			t.Fatal(err)
		}
		if d != mysqlFractions[i] {
			t.Errorf("row %d: %v, want %v", i, d, mysqlFractions[i])
		}
	}
	var found []wire.WireValue
	err = WithAmbientTransaction(ctx, func(txCtx context.Context) (err error) {
		found, err = executeSQL(txCtx, "SELECT id FROM "+tbl+" WHERE d IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DOUBLE PATH '$')) jt)", []wire.WireValue{wire.WireListOf(list)}, "", "", 0, 0, nil)
		return err
	})
	if err != nil || len(found) != len(mysqlFractions) {
		t.Fatalf("found %d of %d rows by their fractions, %v", len(found), len(mysqlFractions), err)
	}
}

// @verifies SQL-2
func TestMysqlABatchWithNanOrAnInfinityFails(t *testing.T) {
	db, tbl := openMysqlNumbers(t)
	ctx := BindLeafTransport(ContextForDBCtx(context.Background(), db), "mysql")
	for _, v := range []float64{math.NaN(), math.Inf(1), math.Inf(-1)} {
		err := WithAmbientTransaction(ctx, func(txCtx context.Context) error {
			_, err := writeSQL(txCtx, mysqlNumberInsert(tbl), []wire.WireValue{mysqlNumberRecords([]float64{1.5, v})}, "", "", 0, 0, nil)
			return err
		})
		if err == nil {
			t.Errorf("a batch with %v succeeded", v)
		}
	}
	var n int
	if err := db.QueryRow("SELECT COUNT(*) FROM " + tbl).Scan(&n); err != nil || n != 0 {
		t.Fatalf("%d rows, %v", n, err)
	}
}
