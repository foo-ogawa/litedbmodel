package litedbmodel_runtime

import (
	"database/sql"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

// Row is the current row of a statement. Its cells are in the declared column order and are overwritten by the
// next row, so a value is taken out before the loop goes on. A cell holds what the driver returned; the column
// readers below turn it into the declared type.
type Row struct {
	cells   []any
	targets []any     // the scan target of each column of the result
	rows    *sql.Rows // nil for answered rows, and once the row is closed
	release func(failed bool)
	seam    *answeredRows
	types   []*sql.ColumnType
	count   int // rows received so far
	limit   *RelationCap
	err     error // the scan failure that ended the rows
}

// answeredRows are the rows of a middleware or a host connection: they come all at once, and their columns are found by
// name.
type answeredRows struct {
	rows []wire.WireValue
	cols []string
}

// newRow is the row over what a statement answered. The driver's rows are scanned into the cells in the order of their
// columns.
func newRow(res result, cols []string) *Row {
	n := len(cols)
	if res.rows == nil {
		return &Row{cells: make([]any, n), seam: &answeredRows{rows: res.answered, cols: cols}}
	}
	both := make([]any, 2*n)
	row := &Row{cells: both[:n:n], targets: both[n:], rows: res.rows, release: res.release}
	for i := range row.cells {
		row.targets[i] = &row.cells[i]
	}
	return row
}

// place scans each column of the driver's rows into the cell of the declared column it is named after. Of two with
// one name the first is the row's value, as a lookup by name reads it.
func (r *Row) place(names, cols []string) {
	for i := range r.cells {
		r.cells[i] = absentCell{}
	}
	r.targets = make([]any, len(names))
	for i, name := range names {
		r.targets[i] = new(any)
		if cell := slices.Index(cols, name); cell >= 0 && slices.Index(names, name) == i {
			r.targets[i] = &r.cells[cell]
		}
	}
}

// next moves to the next row; false at the end, which [Row.end] tells a failure from.
func (r *Row) next() bool {
	if r.rows == nil {
		if r.count >= len(r.seam.rows) {
			return false
		}
		for i, name := range r.seam.cols {
			r.cells[i] = cellOf(r.seam.rows[r.count], name)
		}
		r.count++
		return true
	}
	if !r.rows.Next() {
		return false
	}
	if r.err = r.rows.Scan(r.targets...); r.err != nil {
		return false
	}
	r.count++
	return true
}

// drain receives the rows that are left, without reading them.
func (r *Row) drain() {
	if r.rows == nil {
		r.count = len(r.seam.rows)
		return
	}
	for r.rows.Next() {
		r.count++
	}
}

// end is what the statement as a whole failed with, once its last row has been received.
func (r *Row) end() error {
	if r.err != nil {
		return mapSqliteError(r.err)
	}
	if r.rows != nil {
		if err := r.rows.Err(); err != nil {
			return mapSqliteError(err)
		}
	}
	if r.limit != nil {
		return checkHardLimit(int(r.limit.Limit), r.count, LimitContextRelation, r.limit.Model, r.limit.Relation)
	}
	return nil
}

// close gives the connection back. The cells of the current row stay readable.
func (r *Row) close() {
	if r.rows == nil {
		return
	}
	err := r.rows.Close()
	r.release(err != nil || r.err != nil || r.rows.Err() != nil)
	r.rows = nil
}

// keepTimes turns the time cells into text while the result can still say what type a column has.
func (r *Row) keepTimes() {
	for i, cell := range r.cells {
		if t, ok := cell.(time.Time); ok {
			r.cells[i] = r.timeText(i, t)
		}
	}
}

// scanRows receives every row of rows as wire rows.
func scanRows(res result) ([]wire.WireValue, error) {
	names, err := res.rows.Columns()
	row := newRow(res, names)
	defer row.close()
	if err != nil {
		return nil, mapSqliteError(err)
	}
	out := []wire.WireValue{}
	for row.next() {
		fields := make([]wire.WireField, len(names))
		for i, name := range names {
			fields[i] = wire.WireField{Key: name, Val: row.wire(i)}
		}
		out = append(out, wire.WireRowOf(fields))
	}
	return out, row.end()
}

// absentCell is a column the row does not have.
type absentCell struct{}

// cellOf is an answered row's column. A number stays a wire value: only that says whether it is an integer or a
// float.
func cellOf(row wire.WireValue, name string) any {
	cell, ok := wireField(row, name)
	if !ok {
		return absentCell{}
	}
	switch cell.WireType() {
	case "null", "string", "boolean":
		return driverValue(cell)
	}
	return cell
}

// wire is cell i as a wire value.
func (r *Row) wire(i int) wire.WireValue {
	switch t := r.cells[i].(type) {
	case wire.WireValue:
		return t
	case time.Time:
		return wire.WireStr(r.timeText(i, t))
	default:
		return scanCell(t)
	}
}

// scanCell converts one scanned column (database/sql's dynamic type) to its wire cell, matching the
// TS row encoding: an INTEGER column stays an exact int64 (the wire carries int and float as DISTINCT
// kinds, so a column declared `Int` cannot be satisfied by a float), real → float, bool → bool,
// text/[]byte → string, NULL → null. An unsigned integer above int64's range has no int form: its digits.
func scanCell(v any) wire.WireValue {
	switch t := v.(type) {
	case nil:
		return wire.WireNull()
	case int64:
		return wire.WireInt(t)
	case float64:
		return wire.WireFloat(t)
	case bool:
		return wire.WireBool(t)
	case []byte:
		return wire.WireStr(string(t))
	case string:
		return wire.WireStr(t)
	case float32:
		return wire.WireFloat(float4Value(t))
	case uint64:
		if t <= math.MaxInt64 {
			return wire.WireInt(int64(t))
		}
		return wire.WireStr(strconv.FormatUint(t, 10))
	default:
		return wire.WireStr(fmt.Sprintf("%v", t))
	}
}

// float4Value is a 4-byte float as the shortest decimal that names it: 1.1, not 1.100000023841858.
func float4Value(f float32) float64 {
	v, _ := strconv.ParseFloat(strconv.FormatFloat(float64(f), 'g', -1, 32), 64) // the text of a float32 parses
	return v
}

// timeText is the text of a time cell. The PostgreSQL connections of this package return the server's own text
// (postgres.go), so a time comes from the SQLite driver, which reads a DATE / DATETIME / TIMESTAMP column's text as
// one, or from a plain pgx connection: the UTC wall clock `YYYY-MM-DD HH:MM:SS`, with its sub-second digits (at most
// 6, no trailing zero) when it has any, and the offset when the column type has one. A DATE column's cell is its
// date; SQLite types no value, so one that holds a time of day keeps it.
func (r *Row) timeText(i int, t time.Time) string {
	if r.types == nil && r.rows != nil {
		r.types, _ = r.rows.ColumnTypes() // it fails only on closed rows
	}
	columnType := ""
	if r.types != nil {
		columnType = r.types[i].DatabaseTypeName()
	}
	t = t.UTC()
	layout := "2006-01-02 15:04:05.999999"
	switch {
	case columnType == "TIMESTAMPTZ":
		layout += "-07"
	case columnType == "DATE" && t.Equal(t.Truncate(24*time.Hour)):
		layout = "2006-01-02"
	}
	if year := t.Year(); year <= 0 {
		return fmt.Sprintf("%04d", 1-year) + t.Format(layout[len("2006"):]) + " BC"
	}
	return t.Format(layout)
}

// ── column readers: the value when it has the declared type; anything else is [Row.reject]'s ─────────────────
//
// The generated module picks the reader from the dialect and the declared type:
//
//	declared                               PostgreSQL     MySQL         SQLite
//	int                                    Int            Int           Int
//	float                                  Float          Float         Float
//	bool                                   Bool           BoolFromInt   BoolFromInt
//	string                                 Text           Text          Text
//	string (a decimal or JSON column)      Text           Text          NumberText
//	an array                               …List
//
// An Opt reader answers nil for NULL.

// Int reads a NOT NULL integer column.
func (r *Row) Int(i int, model, field string) (int64, error) {
	if v, ok := r.cells[i].(int64); ok {
		return v, nil
	}
	if p := r.wire(i).AsInt(); p.Kind == wireProbeGot {
		return p.Got, nil
	}
	return 0, r.reject(i, model, field, "int")
}

// OptInt reads a nullable integer column.
// @implements FR-204
func (r *Row) OptInt(i int, model, field string) (*int64, error) {
	if v, ok := r.cells[i].(int64); ok {
		value := v // only a value of the declared type is moved to the heap
		return &value, nil
	}
	if r.isNull(i) {
		return nil, nil
	}
	if p := r.wire(i).AsInt(); p.Kind == wireProbeGot {
		return &p.Got, nil
	}
	return nil, r.reject(i, model, field, "opt(int)")
}

// Float reads a NOT NULL float column.
func (r *Row) Float(i int, model, field string) (float64, error) {
	if v, ok := r.cells[i].(float64); ok {
		return v, nil
	}
	if p := r.wire(i).AsFloat(); p.Kind == wireProbeGot {
		return p.Got, nil
	}
	return 0, r.reject(i, model, field, "float")
}

// OptFloat reads a nullable float column.
func (r *Row) OptFloat(i int, model, field string) (*float64, error) {
	if v, ok := r.cells[i].(float64); ok {
		value := v
		return &value, nil
	}
	if r.isNull(i) {
		return nil, nil
	}
	if p := r.wire(i).AsFloat(); p.Kind == wireProbeGot {
		return &p.Got, nil
	}
	return nil, r.reject(i, model, field, "opt(float)")
}

// Text reads a NOT NULL text column.
func (r *Row) Text(i int, model, field string) (string, error) {
	if v, ok := r.text(i); ok {
		return v, nil
	}
	return "", r.reject(i, model, field, "string")
}

// OptText reads a nullable text column.
func (r *Row) OptText(i int, model, field string) (*string, error) {
	if v, ok := r.text(i); ok {
		value := v
		return &value, nil
	}
	if r.isNull(i) {
		return nil, nil
	}
	return nil, r.reject(i, model, field, "opt(string)")
}

func (r *Row) text(i int) (string, bool) {
	switch v := r.cells[i].(type) {
	case string:
		return v, true
	case []byte:
		return string(v), true
	case time.Time:
		return r.timeText(i, v), true
	}
	return "", false
}

// NumberText reads a NOT NULL text column that SQLite may hold as a number: a decimal, or a JSON value that is one.
func (r *Row) NumberText(i int, model, field string) (string, error) {
	if v, ok := r.numberText(i); ok {
		return v, nil
	}
	return "", r.reject(i, model, field, "string")
}

// OptNumberText is [Row.NumberText] of a nullable column.
func (r *Row) OptNumberText(i int, model, field string) (*string, error) {
	if v, ok := r.numberText(i); ok {
		return &v, nil
	}
	if r.isNull(i) {
		return nil, nil
	}
	return nil, r.reject(i, model, field, "opt(string)")
}

func (r *Row) numberText(i int) (string, bool) {
	switch v := r.cells[i].(type) {
	case int64:
		return strconv.FormatInt(v, 10), true
	case float64:
		return jsNumberText(v), true
	case wire.WireValue:
		if v.WireType() != "number" {
			return "", false
		}
		text := v.AsString().Raw // an integer's digits, or a float in Go's shortest form
		if n, err := strconv.ParseInt(text, 10, 64); err == nil {
			return strconv.FormatInt(n, 10), true
		}
		return jsNumberText(v.AsFloat().Got), true
	}
	return r.text(i)
}

// jsNumberText is the text of JavaScript's String(f).
func jsNumberText(f float64) string {
	switch size := math.Abs(f); {
	case math.IsNaN(f):
		return "NaN"
	case math.IsInf(f, 0):
		return strings.TrimPrefix(strconv.FormatFloat(f, 'g', -1, 64), "+") + "inity"
	case f == 0:
		return "0" // -0 too
	case size >= 1e21 || size < 1e-6:
		text := strconv.FormatFloat(f, 'e', -1, 64) // Go pads the exponent to two digits
		return strings.Replace(strings.Replace(text, "e-0", "e-", 1), "e+0", "e+", 1)
	}
	return strconv.FormatFloat(f, 'f', -1, 64)
}

// Bool reads a NOT NULL boolean column.
func (r *Row) Bool(i int, model, field string) (bool, error) {
	if v, ok := r.cells[i].(bool); ok {
		return v, nil
	}
	return false, r.reject(i, model, field, "bool")
}

// OptBool reads a nullable boolean column.
func (r *Row) OptBool(i int, model, field string) (*bool, error) {
	if v, ok := r.cells[i].(bool); ok {
		return &v, nil
	}
	if r.isNull(i) {
		return nil, nil
	}
	return nil, r.reject(i, model, field, "opt(bool)")
}

// BoolFromInt reads a NOT NULL boolean column of a database that holds it as an integer: 0 is false, any other
// is true.
func (r *Row) BoolFromInt(i int, model, field string) (bool, error) {
	if v, ok := r.flag(i); ok {
		return v, nil
	}
	return false, r.reject(i, model, field, "bool")
}

// OptBoolFromInt is [Row.BoolFromInt] of a nullable column.
func (r *Row) OptBoolFromInt(i int, model, field string) (*bool, error) {
	if v, ok := r.flag(i); ok {
		return &v, nil
	}
	if r.isNull(i) {
		return nil, nil
	}
	return nil, r.reject(i, model, field, "opt(bool)")
}

func (r *Row) flag(i int) (bool, bool) {
	switch v := r.cells[i].(type) {
	case int64:
		return v != 0, true
	case bool: // an answered row's
		return v, true
	case wire.WireValue:
		p := v.AsInt()
		return p.Got != 0, p.Kind == wireProbeGot
	}
	return false, false
}

// IntList reads a NOT NULL integer array column of PostgreSQL.
func (r *Row) IntList(i int, model, field string) ([]int64, error) {
	return requiredList(r, i, model, field, "int", parseInt)
}

// OptIntList is [Row.IntList] of a nullable column.
func (r *Row) OptIntList(i int, model, field string) (*[]int64, error) {
	return optList(r, i, model, field, "int", parseInt)
}

// FloatList reads a NOT NULL float array column of PostgreSQL.
func (r *Row) FloatList(i int, model, field string) ([]float64, error) {
	return requiredList(r, i, model, field, "float", parseFloat)
}

// OptFloatList is [Row.FloatList] of a nullable column.
func (r *Row) OptFloatList(i int, model, field string) (*[]float64, error) {
	return optList(r, i, model, field, "float", parseFloat)
}

// TextList reads a NOT NULL array column of PostgreSQL whose elements are text: text, decimals, times, JSON.
func (r *Row) TextList(i int, model, field string) ([]string, error) {
	return requiredList(r, i, model, field, "string", parseText)
}

// OptTextList is [Row.TextList] of a nullable column.
func (r *Row) OptTextList(i int, model, field string) (*[]string, error) {
	return optList(r, i, model, field, "string", parseText)
}

// BoolList reads a NOT NULL boolean array column of PostgreSQL.
func (r *Row) BoolList(i int, model, field string) ([]bool, error) {
	return requiredList(r, i, model, field, "bool", parseBool)
}

// OptBoolList is [Row.BoolList] of a nullable column.
func (r *Row) OptBoolList(i int, model, field string) (*[]bool, error) {
	return optList(r, i, model, field, "bool", parseBool)
}

func parseInt(s string) (int64, bool)     { v, err := strconv.ParseInt(s, 10, 64); return v, err == nil }
func parseFloat(s string) (float64, bool) { v, err := strconv.ParseFloat(s, 64); return v, err == nil }
func parseText(s string) (string, bool)   { return s, true }
func parseBool(s string) (bool, bool)     { return s == "t", s == "t" || s == "f" }

func requiredList[E any](r *Row, i int, model, field, element string, parse func(string) (E, bool)) ([]E, error) {
	list, bad, ok := listOf(r, i, parse)
	if ok {
		return list, nil
	}
	return nil, r.rejectList(i, model, field, "arr("+element+")", element, bad)
}

func optList[E any](r *Row, i int, model, field, element string, parse func(string) (E, bool)) (*[]E, error) {
	list, bad, ok := listOf(r, i, parse)
	if ok {
		return &list, nil
	}
	if r.isNull(i) {
		return nil, nil
	}
	return nil, r.rejectList(i, model, field, "opt(arr("+element+"))", element, bad)
}

// rejectList is the failure of an array column: of the element that is not one, or else of the column.
func (r *Row) rejectList(i int, model, field, expected, element string, bad *wire.WireValue) error {
	if bad == nil {
		return r.reject(i, model, field, expected)
	}
	return r.fail(mismatchOf(*bad, model, field, element))
}

// listOf reads the text of a one-dimensional array, `{a,"b c",…}`. When it cannot, bad is the element that is not of
// the declared type — a NULL one is not — or nil when the column holds no such text.
func listOf[E any](r *Row, i int, parse func(string) (E, bool)) (list []E, bad *wire.WireValue, ok bool) {
	text, ok := r.text(i)
	if !ok || len(text) < 2 || text[0] != '{' || text[len(text)-1] != '}' {
		return nil, nil, false
	}
	text = text[1 : len(text)-1]
	list = []E{}
	for more := text != ""; more; {
		var element string
		if text != "" && text[0] == '"' {
			var b strings.Builder
			at := 1
			for ; at < len(text) && text[at] != '"'; at++ {
				if text[at] == '\\' {
					at++
				}
				if at < len(text) {
					b.WriteByte(text[at])
				}
			}
			if at >= len(text) {
				return nil, nil, false // the element is not closed
			}
			element, text = b.String(), text[at+1:]
			_, text, more = strings.Cut(text, ",")
		} else {
			element, text, more = strings.Cut(text, ",")
			if strings.HasPrefix(element, "{") {
				return nil, nil, false // an array of arrays
			}
			if element == "NULL" {
				null := wire.WireNull()
				return nil, &null, false
			}
		}
		v, ok := parse(element)
		if !ok {
			other := wire.WireStr(element)
			return nil, &other, false
		}
		list = append(list, v)
	}
	return list, nil, true
}

func (r *Row) isNull(i int) bool {
	_, absent := r.cells[i].(absentCell)
	return absent || r.cells[i] == nil
}

// reject is the failure of a row whose column does not have its declared type.
func (r *Row) reject(i int, model, field, expected string) error {
	return r.fail(r.mismatch(i, model, field, expected))
}

// fail gives a row's failure. The rows still to come are received first: a connection that breaks, or a cap that is
// exceeded, is what the statement failed with.
func (r *Row) fail(failure error) error {
	if r.rows != nil || r.seam != nil {
		r.drain()
		if err := r.end(); err != nil {
			return err
		}
	}
	return failure
}

func (r *Row) mismatch(i int, model, field, expected string) error {
	if _, absent := r.cells[i].(absentCell); absent {
		return &wire.BehaviorError{Code: "MISSING_PROP", Message: "node '" + model + "': " + field + ": required field is absent",
			Detail: &wire.ErrorDetail{Kind: "missingField", Model: model, Field: field, ExpectedType: expected}}
	}
	return mismatchOf(r.wire(i), model, field, expected)
}

func mismatchOf(cell wire.WireValue, model, field, expected string) error {
	// A probe for a type the cell does not have reports the type it has.
	actual, raw := cell.AsRow().ActualWireType, cell.AsRow().Raw
	if cell.WireType() == "object" {
		actual, raw = cell.AsList().ActualWireType, cell.AsList().Raw
	}
	return &wire.BehaviorError{Code: "TYPE_MISMATCH", Message: "node '" + model + "': " + field + ": expected " + expected + ", got " + actual,
		Detail: &wire.ErrorDetail{Kind: "typeMismatch", Model: model, Field: field, ExpectedType: expected, ActualWireType: actual, RawValue: raw}}
}
