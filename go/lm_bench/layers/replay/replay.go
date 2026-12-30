// Package replay answers the statements of the layered bench from benchmark/layers/.rows.json: as the leaves the
// generated code calls (layer 1), and as a database/sql driver (layer 2, driver.go).
package replay

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
)

// Statement is a statement of an operation: Text with the placeholders of the generated code, Dollar with PostgreSQL's.
// @implements BENCH-2
type Statement struct {
	Text     string `json:"sql"`
	Dollar   string `json:"-"`
	Columns  []struct{ Name, Type string }
	Rows     [][]any
	Affected int64
}

// @implements BENCH-2
type operation struct {
	Input      Input
	Statements []Statement
}

// Input is what an operation is called with.
// @implements BENCH-2
type Input struct {
	Email, Name, Title string
	Rows               []struct{ Email, Name string }
}

// Ops are the operations, in the order they are reported; nestedCreate is of MySQL, and of layer 2 alone.
// @implements BENCH-2
var Ops = []string{"findUnique", "findAll", "nestedRelations", "compositeRelations", "create", "createMany", "nestedCreate"}

// Sent holds the parameters of the last statement that had any.
// @implements BENCH-2
var Sent any

// operations are those of `.rows.json`; insertID is the insert id of a write on MySQL.
// @implements BENCH-2
var operations, insertID = load()

// leafRows are the cells of the rows of a statement, by its Text; affected, the rows it writes.
// @implements BENCH-2
var leafRows, affected = map[string][][]any{}, map[string]int64{}

// @implements BENCH-2
func load() (map[string]operation, int64) {
	_, self, _, _ := runtime.Caller(0)
	raw, err := os.ReadFile(filepath.Join(filepath.Dir(self), "../../../../benchmark/layers/.rows.json"))
	if err != nil {
		panic(err)
	}
	var doc struct {
		Ops   map[string]operation
		Mysql struct {
			InsertID int64
			Ops      map[string]operation
		}
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		panic(err)
	}
	maps.Copy(doc.Ops, doc.Mysql.Ops)
	for _, op := range doc.Ops {
		for i := range op.Statements {
			op.Statements[i].Dollar = dollar(op.Statements[i].Text)
		}
	}
	return doc.Ops, doc.Mysql.InsertID
}

// @implements BENCH-2
func init() {
	for _, op := range operations {
		for _, s := range op.Statements {
			rows := make([][]any, len(s.Rows))
			for i, row := range s.Rows {
				for _, v := range row {
					if n, ok := v.(float64); ok {
						v = int64(n)
					}
					rows[i] = append(rows[i], v)
				}
			}
			leafRows[s.Text], affected[s.Text] = rows, s.Affected
		}
	}
}

// InputOf is the input of an operation.
// @implements BENCH-2
func InputOf(op string) Input { return operations[op].Input }

// Statements are the statements of an operation, in the order it runs them.
// @implements BENCH-2
func Statements(op string) []Statement { return operations[op].Statements }

// @implements BENCH-2
func dollar(sql string) string {
	for n := 1; strings.Contains(sql, "?"); n++ {
		sql = strings.Replace(sql, "?", "$"+strconv.Itoa(n), 1)
	}
	return sql
}

// Read is the cells of the rows of a statement.
// @implements BENCH-2
func Read(sql string, params []any) ([][]any, error) {
	rows, ok := leafRows[sql]
	if !ok {
		return nil, fmt.Errorf("no answer is held for: %s", sql)
	}
	if len(params) > 0 {
		Sent = params
	}
	return rows, nil
}

// Write is the number of rows a statement writes.
// @implements BENCH-2
func Write(sql string, params []any) (int64, error) {
	n, ok := affected[sql]
	if !ok {
		return 0, fmt.Errorf("no answer is held for: %s", sql)
	}
	Sent = params
	return n, nil
}

// Reader reads the cells of a row by position, as the generated code and the hand-written one do.
// @implements BENCH-2
type Reader struct{ Cells []any }

// @implements BENCH-2
func (r *Reader) Int(i int) (int64, int) { return cellAs[int64](r.Cells[i]) }

// @implements BENCH-2
func (r *Reader) Text(i int) (string, int) { return cellAs[string](r.Cells[i]) }

// @implements BENCH-2
func cellAs[T any](cell any) (T, int) {
	v, ok := cell.(T)
	if ok {
		return v, Value
	} else if cell == nil {
		return v, Null
	}
	return v, WrongType
}

// Describe is the type and the text of the value at i.
// @implements BENCH-2
func (r *Reader) Describe(i int) (string, string) {
	return fmt.Sprintf("%T", r.Cells[i]), fmt.Sprint(r.Cells[i])
}

// The leaves and the types, with the names the generated code has for them: the leaves that run a statement answer from
// memory, the others are the library's.

// @implements BENCH-2
const (
	Value     = rt.Value
	Null      = rt.Null
	Missing   = rt.Missing
	WrongType = rt.WrongType
)

// @implements BENCH-2
type (
	Field            = rt.Field
	F__ExecOptions   = rt.F__ExecOptions
	F__CastColumns   = rt.F__CastColumns
	F__CapGuard      = rt.F__CapGuard
	F__StatementPart = rt.F__StatementPart
	F__PartItem      = rt.F__PartItem
)

// @implements BENCH-2
func Query[T any](_ context.Context, sql string, params []any, _ string, _ string, _ int64, _ int64, _ *F__ExecOptions, _ []Field, read func(*Reader) (T, error)) ([]T, error) {
	rows, err := Read(sql, params)
	if err != nil {
		return nil, err
	}
	out, r := make([]T, 0, len(rows)), &Reader{} // layer 1 is the generated code alone: how a leaf grows its result is layer 2
	for _, r.Cells = range rows {
		v, err := read(r)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}

// @implements BENCH-2
func Writable(context.Context, string, *string) (int64, error) { return 0, nil }

// @implements BENCH-2
func WriteSQL(_ context.Context, sql string, params []any, _ string, _ string, _ int64, _ int64, _ *F__ExecOptions) (int64, error) {
	return Write(sql, params)
}

// @implements BENCH-2
func First[T any](ctx context.Context, rows []T) (*T, error) { return rt.First(ctx, rows) }
