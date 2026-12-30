// A PostgreSQL BIT(1) column declared boolean, and a BIT(n) column declared an integer, are read as the value the bits hold;
// one declared a text is its digits.
//
// Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (PG:5433), like the other live go suites.
package litedbmodel_runtime

import (
	"context"
	"fmt"
	"math"
	"os"
	"reflect"
	"strings"
	"testing"
)

// @verifies COL-8
func TestPostgresBitColumnsAreReadAsTheValuesTheyHold(t *testing.T) {
	db := openPgIso(t)
	tbl := fmt.Sprintf("scp_pgbit_go_%d", os.Getpid())
	t.Cleanup(func() { _, _ = db.Exec("DROP TABLE IF EXISTS " + tbl) })
	for _, statement := range []string{
		"DROP TABLE IF EXISTS " + tbl,
		"CREATE TABLE " + tbl + " (id INT PRIMARY KEY, flag BIT(1), bits BIT(3), wide BIT(64), loose VARBIT, list BIT(2)[], total NUMERIC)",
		"INSERT INTO " + tbl + " VALUES (1, B'1', B'101', 9223372036854775807::bit(64), B'101', ARRAY[B'11'], 101), (2, B'0', B'000', 0::bit(64), B'', NULL, 0), (3, NULL, NULL, NULL, NULL, NULL, NULL)",
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	check := func(t *testing.T, ctx context.Context) {
		read := func(columns, where string) ([]bitRow, error) {
			return Query(ctx, "SELECT "+columns+" FROM "+tbl+where+" ORDER BY id", nil, "", "", 0, 0, nil, bitFields, readBitRow)
		}
		if got, err := read("id, flag, bits, wide", ""); err != nil || !reflect.DeepEqual(got, seededBits) {
			t.Errorf("%v %v", got, err)
		}
		// The digits of a NUMERIC are those of a decimal.
		if got, err := read("id, flag, total AS bits, wide", " WHERE id = 1"); err != nil || !reflect.DeepEqual(got, []bitRow{{int64(1), true, int64(101), int64(math.MaxInt64)}}) {
			t.Errorf("%v %v", got, err)
		}
		if got, err := read("id, flag, loose AS bits, wide", " WHERE id = 1"); err == nil && got[0].bits != "wrong string" {
			t.Errorf("a VARBIT is read as the number %v", got)
		}
		if got, err := read("id, flag, bits, B'"+strings.Repeat("1", 64)+"'::bit(64) AS wide", " WHERE id = 1"); err == nil || !strings.Contains(err.Error(), "outside the int range") {
			t.Errorf("%v %v", got, err)
		}
		texts, err := Query(ctx, "SELECT bits, list FROM "+tbl+" WHERE id = 1", nil, "", "", 0, 0, nil, []Field{{Name: "bits", Kind: "string"}, {Name: "list", Kind: "list", Children: []Field{{Kind: "string"}}}}, func(r *Reader) ([2]string, error) {
			text, _ := r.Text(0)
			_, _ = r.List(1)
			element := r.At(1, 0)
			item, _ := element.Text(0)
			return [2]string{text, item}, nil
		})
		if err != nil || !reflect.DeepEqual(texts, [][2]string{{"101", "11"}}) {
			t.Errorf("%v %v", texts, err)
		}
		states, err := Query(ctx, "SELECT id, list FROM "+tbl+" WHERE id = 1", nil, "", "", 0, 0, nil, []Field{{Name: "id", Kind: "int"}, {Name: "list", Kind: "list", Children: []Field{{Kind: "int"}}}}, func(r *Reader) (int, error) {
			_, _ = r.List(1)
			element := r.At(1, 0)
			_, state := element.Int(0)
			return state, nil
		})
		if err == nil && states[0] != WrongType {
			t.Errorf("an array of bits is read as numbers: %v", states)
		}
	}
	t.Run("driver rows", func(t *testing.T) {
		check(t, BindLeafTransport(testCtxDBCtx(context.Background(), db), "postgres"))
	})
	t.Run("middleware rows", func(t *testing.T) {
		if _, err := WithMiddlewareScope(context.Background(), func(ctx context.Context) (struct{}, error) {
			RegisterMiddleware(ctx, &MiddlewareDescriptor{SQLRead: func(sql string, args []any, next SeamNext[Rows]) (Rows, error) { return next(sql, args) }})
			check(t, BindLeafTransport(testCtxDBCtx(ctx, db), "postgres"))
			return struct{}{}, nil
		}); err != nil {
			t.Fatal(err)
		}
	})
}

type bitRow struct{ id, flag, bits, wide any }

var bitFields = []Field{
	{Name: "id", Kind: "int"}, {Name: "flag", Kind: "bool", Nullable: true},
	{Name: "bits", Kind: "int", Nullable: true}, {Name: "wide", Kind: "int", Nullable: true},
}
var seededBits = []bitRow{
	{int64(1), true, int64(5), int64(math.MaxInt64)},
	{int64(2), false, int64(0), int64(0)}, {id: int64(3)},
}

func readBitRow(r *Reader) (bitRow, error) {
	field := func(index int) any {
		var value any
		var state int
		if index == 1 {
			value, state = r.Bool(index)
		} else {
			value, state = r.Int(index)
		}
		if state == Null {
			return nil
		}
		if state != Value {
			kind, _ := r.Describe(index)
			return "wrong " + kind
		}
		return value
	}
	return bitRow{field(0), field(1), field(2), field(3)}, nil
}
