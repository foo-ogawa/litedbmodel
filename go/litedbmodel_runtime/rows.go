package litedbmodel_runtime

import (
	"fmt"
	"slices"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// Rows are the rows a statement read, as a middleware receives them. Handing them on costs nothing: a row is made
// into a map only by [Rows.Maps].
// @implements GEN-13
type Rows struct {
	rows []wire.WireValue
}

// Len is the number of rows.
// @implements GEN-13
func (r Rows) Len() int { return len(r.rows) }

// Maps is each row as column name → value: string, int64, float64, bool, nil, or []any for an array column. Of two
// columns of one name it holds the later one.
// @implements GEN-13
func (r Rows) Maps() []map[string]any {
	out := make([]map[string]any, len(r.rows))
	for i, row := range r.rows {
		out[i] = make(map[string]any, len(row.Entries))
		for _, f := range row.Entries {
			out[i][f.Key] = cellValue(f.Val)
		}
	}
	return out
}

// NewRows makes the rows a middleware returns in place of the statement's own.
// @implements GEN-13
func NewRows(rows []map[string]any) (Rows, error) {
	out := make([]wire.WireValue, len(rows))
	for i, row := range rows {
		fields := make([]wire.WireField, 0, len(row))
		for name, v := range row {
			cell, err := cellOf(v)
			if err != nil {
				return Rows{}, fmt.Errorf("litedbmodel: row %d, column %s: %w", i, name, err)
			}
			fields = append(fields, wire.WireField{Key: name, Val: cell})
		}
		slices.SortFunc(fields, func(a, b wire.WireField) int {
			if a.Key < b.Key {
				return -1
			}
			return 1
		})
		out[i] = wire.WireRowOf(fields)
	}
	return Rows{out}, nil
}

// cellValue is a cell as a plain Go value.
// @implements GEN-13
func cellValue(w wire.WireValue) any {
	if n, ok := w.ReadInt(); ok {
		// ReadInt takes a whole float too.
		if w.IsFloat() {
			return w.AsFloat()
		}
		return n
	}
	if !w.IsList() {
		return driverValue(w)
	}
	items := make([]any, len(w.Items))
	for i, item := range w.Items {
		items[i] = cellValue(item)
	}
	return items
}

// cellOf is a plain Go value as a cell.
// @implements GEN-13
func cellOf(v any) (wire.WireValue, error) {
	switch t := v.(type) {
	case nil, int64, float64, float32, bool, string, []byte:
		return scanCell(v), nil
	case int:
		return wire.WireInt(int64(t)), nil
	case int32:
		return wire.WireInt(int64(t)), nil
	case time.Time:
		return wire.WireStr(timeText(t, columnType{})), nil
	case []any:
		items := make([]wire.WireValue, len(t))
		for i, item := range t {
			cell, err := cellOf(item)
			if err != nil {
				return cell, err
			}
			items[i] = cell
		}
		return wire.WireListOf(items), nil
	}
	return wire.WireValue{}, fmt.Errorf("a %T is not a column value", v)
}
