// A MySQL BIT(1) column declared boolean, and a BIT(n) column declared an integer, hold the value that is read and
// written.
//
// Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (MySQL:3307), like the other live go suites.
package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

func openMysqlBits(t *testing.T) (*sql.DB, string) {
	t.Helper()
	db := openMysqlReturningDSN(t, "")
	tbl := fmt.Sprintf("scp_bit_go_%d", os.Getpid())
	t.Cleanup(func() { _, _ = db.Exec("DROP TABLE IF EXISTS " + tbl) })
	for _, statement := range []string{
		"DROP TABLE IF EXISTS " + tbl,
		"CREATE TABLE " + tbl + " (id INT PRIMARY KEY, flag BIT(1), bits BIT(8), wide BIT(64), code VARBINARY(1))",
		fmt.Sprintf("INSERT INTO %s VALUES (1, b'1', 5, %d, x'01'), (2, b'0', 0, 0, NULL), (3, NULL, NULL, NULL, NULL)", tbl, int64(math.MaxInt64)),
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	return db, tbl
}

// bitRow is a row as the declared types have it: nil is NULL, and a wrong type is the description of the value.
type bitRow struct{ id, flag, bits, wide any }

var bitFields = []Field{{Name: "id", Kind: "int"}, {Name: "flag", Kind: "bool", Nullable: true}, {Name: "bits", Kind: "int", Nullable: true}, {Name: "wide", Kind: "int", Nullable: true}}

var bitCasts = &F__ExecOptions{Cast: &F__CastColumns{Bool: &[]string{"flag"}}}

func readBitRow(r *Reader) (bitRow, error) {
	cell := func(i int, v any, state int) any {
		switch state {
		case Value:
			return v
		case Null:
			return nil
		}
		kind, _ := r.Describe(i)
		return "wrong " + kind
	}
	id, s0 := r.Int(0)
	flag, s1 := r.Bool(1)
	bits, s2 := r.Int(2)
	wide, s3 := r.Int(3)
	return bitRow{cell(0, id, s0), cell(1, flag, s1), cell(2, bits, s2), cell(3, wide, s3)}, nil
}

var seededBits = []bitRow{{int64(1), true, int64(5), int64(math.MaxInt64)}, {int64(2), false, int64(0), int64(0)}, {int64(3), nil, nil, nil}}

// bitPaths runs check on the two ways rows are read: as the driver has them, and as rows a middleware sees.
func bitPaths(t *testing.T, db *sql.DB, check func(t *testing.T, ctx context.Context)) {
	t.Run("driver rows", func(t *testing.T) {
		check(t, BindLeafTransport(testCtxDBCtx(context.Background(), db), "mysql"))
	})
	t.Run("middleware rows", func(t *testing.T) {
		if _, err := WithMiddlewareScope(context.Background(), func(ctx context.Context) (struct{}, error) {
			RegisterMiddleware(ctx, &MiddlewareDescriptor{SQLRead: func(sql string, args []any, next SeamNext[Rows]) (Rows, error) {
				return next(sql, args)
			}})
			check(t, BindLeafTransport(testCtxDBCtx(ctx, db), "mysql"))
			return struct{}{}, nil
		}); err != nil {
			t.Fatal(err)
		}
	})
}

// @verifies COL-8
func TestMysqlBitColumnsAreReadAsTheValuesTheyHold(t *testing.T) {
	db, tbl := openMysqlBits(t)
	bitPaths(t, db, func(t *testing.T, ctx context.Context) {
		got, err := Query(ctx, "SELECT id, flag, bits, wide FROM "+tbl+" ORDER BY id", nil, "", "", 0, 0, bitCasts, bitFields, readBitRow)
		if err != nil || !reflect.DeepEqual(got, seededBits) {
			t.Errorf("%v %v", got, err)
		}
		// A column of bytes that is not BIT is no integer.
		got, err = Query(ctx, "SELECT id, NULL AS flag, code AS bits, NULL AS wide FROM "+tbl+" WHERE id = 1", nil, "", "", 0, 0, bitCasts, bitFields, readBitRow)
		if err != nil || !reflect.DeepEqual(got, []bitRow{{int64(1), nil, "wrong string", nil}}) {
			t.Errorf("%v %v", got, err)
		}
	})
}

// @verifies COL-8
func TestMysqlBitColumnPastTheIntRangeFails(t *testing.T) {
	db, tbl := openMysqlBits(t)
	if _, err := db.Exec("UPDATE " + tbl + " SET wide = b'" + "1111111111111111111111111111111111111111111111111111111111111111" + "' WHERE id = 1"); err != nil {
		t.Fatal(err)
	}
	bitPaths(t, db, func(t *testing.T, ctx context.Context) {
		got, err := Query(ctx, "SELECT id, flag, bits, wide FROM "+tbl+" WHERE id = 1", nil, "", "", 0, 0, bitCasts, bitFields, readBitRow)
		// The failure does not hold the value.
		if err == nil || !strings.Contains(err.Error(), "outside the int range") {
			t.Errorf("%v %v", got, err)
		}
	})
}

// @verifies COL-8
func TestMysqlBitColumnsAreWrittenAsTheValuesGiven(t *testing.T) {
	db, tbl := openMysqlBits(t)
	ctx := BindLeafTransport(ContextForDBCtx(context.Background(), db), "mysql")
	if err := WithAmbientTransaction(ctx, func(tx context.Context) error {
		_, err := writeSQL(tx, "INSERT INTO "+tbl+" (id, flag, bits, wide) VALUES (?, ?, ?, ?)", []wire.WireValue{wire.WireInt(4), wire.WireBool(true), wire.WireInt(7), wire.WireInt(math.MaxInt64)}, "", "", 0, 0, nil)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	var flag, bits, wide int64
	if err := db.QueryRow("SELECT flag + 0, bits + 0, CAST(wide + 0 AS SIGNED) FROM "+tbl+" WHERE id = 4").Scan(&flag, &bits, &wide); err != nil {
		t.Fatal(err)
	}
	if flag != 1 || bits != 7 || wide != math.MaxInt64 {
		t.Errorf("%d %d %d", flag, bits, wide)
	}
}
