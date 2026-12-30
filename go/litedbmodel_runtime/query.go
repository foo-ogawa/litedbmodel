// The leaves a read runs on, for the code bc generates: `query`, `distinct` and `tuples` of
// src/scp/leaf-transport.ts, and the types they share with that code.
//
// A read makes the declared struct of each row straight from the cells the driver gives: [Query] hands the read
// function of the generated code ONE [Reader], moved from row to row. Where a middleware is to see the rows, they are
// [Rows] first, and the same Reader reads those.

package litedbmodel_runtime

import (
	"bytes"
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// ── what the generated code hands a statement leaf ───────────────────────────────────────────────

// F__ExecOptions is what a statement carries besides its text and values (the declaration's `_ExecOptions`).
type F__ExecOptions struct {
	Db    *string
	Parts *[]F__StatementPart
	Guard *F__CapGuard
	Cast  *F__CastColumns
}

// reading is o for rows read by fields: on MySQL and PostgreSQL the connection is told the numbers and booleans among them,
// which may be BIT columns ([numberCell]).
// @implements COL-8
func (o execOptions) reading(fields []Field, bound leafBinding) execOptions {
	dialect := bound.dialectOf(o.db)
	if dialect == "sqlite" || !slices.ContainsFunc(fields, func(f Field) bool { return f.Kind == "int" || f.Kind == "bool" }) {
		return o
	}
	spec := readSpec{mysql: dialect == "mysql"}
	if o.read != nil {
		spec = *o.read
	}
	spec.numbers = fields
	o.read = &spec
	return o
}

// F__StatementPart is a part of a statement whose items may be left out (`_StatementPart`).
type F__StatementPart struct {
	Lead       string
	Join       string
	Items      []F__PartItem
	Tail       string
	TailParams []any
	Needed     bool
}

// F__PartItem is one item of a [F__StatementPart] (`_PartItem`).
type F__PartItem struct {
	Skipped bool
	Sql     string
	Params  []any
}

// F__CapGuard is the row cap of a statement (`_CapGuard`).
type F__CapGuard struct {
	Limit    int64
	Model    *string
	Relation string
}

// F__CastColumns are the columns whose declared type the database does not have (`_CastColumns`).
type F__CastColumns struct {
	Bool        *[]string
	Text        *[]string
	Passthrough *[]string
}

// F__WrittenKeys is what a write on MySQL yields the primary keys of its rows by (`_WrittenKeys`).
type F__WrittenKeys struct {
	IdColumn       string
	Before         *F__KeyRead
	After          *F__KeyRead
	AnchorSql      string
	Counted        bool
	SkipsDuplicate bool
	Duplicates     *F__KeyRead
}

// F__KeyRead is a read of primary keys on MySQL (`_KeyRead`).
type F__KeyRead struct {
	Sql    string
	Params []any
	Tail   string
}

// F__TransactionOptions are the options of [RunInTransaction] (`_TransactionOptions`).
type F__TransactionOptions struct {
	RetryOnError  *bool
	RetryLimit    *int64
	RetryDuration *int64
	RollbackOnly  *bool
}

// BCParamObject is an object given as a value, its fields in order.
type BCParamObject []struct {
	Name  string
	Value any
}

// options is declared as the leaves read it, for a statement on the database of bound.
func (declared *F__ExecOptions) options(bound leafBinding) execOptions {
	if declared == nil {
		return execOptions{}
	}
	var o execOptions
	if declared.Db != nil {
		o.db = *declared.Db
	}
	if declared.Parts != nil {
		for _, p := range *declared.Parts {
			items := make([]wire.WireValue, len(p.Items))
			for i, item := range p.Items {
				items[i] = wire.WireRowOf([]wire.WireField{
					{Key: "skipped", Val: wire.WireBool(item.Skipped)}, {Key: "sql", Val: wire.WireStr(item.Sql)}, {Key: "params", Val: wire.WireListOf(cellsOf(item.Params))},
				})
			}
			o.parts = append(o.parts, wire.WireRowOf([]wire.WireField{
				{Key: "lead", Val: wire.WireStr(p.Lead)}, {Key: "join", Val: wire.WireStr(p.Join)}, {Key: "items", Val: wire.WireListOf(items)},
				{Key: "tail", Val: wire.WireStr(p.Tail)}, {Key: "tailParams", Val: wire.WireListOf(cellsOf(p.TailParams))}, {Key: "needed", Val: wire.WireBool(p.Needed)},
			}))
		}
	}
	if g := declared.Guard; g != nil {
		o.guard = &capGuard{limit: int(g.Limit), relation: g.Relation}
		if g.Model != nil {
			o.guard.model = *g.Model
		}
	}
	if c := declared.Cast; c != nil {
		names := func(list *[]string) wire.WireValue {
			if list == nil {
				return wire.WireNull()
			}
			return listCell(*list, wire.WireStr)
		}
		o.cast = wire.WireRowOf([]wire.WireField{{Key: "bool", Val: names(c.Bool)}, {Key: "text", Val: names(c.Text)}, {Key: "passthrough", Val: names(c.Passthrough)}})
		o.read = passthroughSpec(o.cast, bound, o.db)
	}
	return o
}

// row is keys as the write reads it (nil: the rows of the statement itself).
func (keys *F__WrittenKeys) row() *wire.WireRow {
	if keys == nil {
		return nil
	}
	read := func(r *F__KeyRead) wire.WireValue {
		if r == nil {
			return wire.WireNull()
		}
		return wire.WireRowOf([]wire.WireField{{Key: "sql", Val: wire.WireStr(r.Sql)}, {Key: "params", Val: wire.WireListOf(cellsOf(r.Params))}, {Key: "tail", Val: wire.WireStr(r.Tail)}})
	}
	row := wire.WireRowOfFields([]wire.WireField{
		{Key: "idColumn", Val: wire.WireStr(keys.IdColumn)}, {Key: "before", Val: read(keys.Before)}, {Key: "after", Val: read(keys.After)}, {Key: "anchorSql", Val: wire.WireStr(keys.AnchorSql)},
		{Key: "counted", Val: wire.WireBool(keys.Counted)}, {Key: "skipsDuplicate", Val: wire.WireBool(keys.SkipsDuplicate)}, {Key: "duplicates", Val: read(keys.Duplicates)},
	})
	return &row
}

func (options *F__TransactionOptions) resolved() TransactionOptions {
	o := DefaultTransactionOptions()
	if options == nil {
		return o
	}
	if v := options.RetryOnError; v != nil {
		o.RetryOnError = *v
	}
	if v := options.RetryLimit; v != nil {
		o.RetryLimit = int(*v)
	}
	if v := options.RetryDuration; v != nil {
		o.RetryDurationMs = int(*v)
	}
	if v := options.RollbackOnly; v != nil {
		o.RollbackOnly = *v
	}
	return o
}

// cellsOf are the values the generated code binds, as the statement leaves take them.
func cellsOf(params []any) []wire.WireValue {
	out := make([]wire.WireValue, len(params))
	for i, p := range params {
		out[i] = paramCell(p)
	}
	return out
}

func paramCell(p any) wire.WireValue {
	switch v := p.(type) {
	case []int64:
		return listCell(v, wire.WireInt)
	case []float64:
		return listCell(v, wire.WireFloat)
	case []string:
		return listCell(v, wire.WireStr)
	case []bool:
		return listCell(v, wire.WireBool)
	case []*int64:
		return listCell(v, orNullCell(wire.WireInt))
	case []*float64:
		return listCell(v, orNullCell(wire.WireFloat))
	case []*string:
		return listCell(v, orNullCell(wire.WireStr))
	case []*bool:
		return listCell(v, orNullCell(wire.WireBool))
	case []any:
		return listCell(v, paramCell)
	case BCParamObject:
		fields := make([]wire.WireField, len(v))
		for i, f := range v {
			fields[i] = wire.WireField{Key: f.Name, Val: paramCell(f.Value)}
		}
		return wire.WireRowOf(fields)
	}
	return scanCell(p)
}

func listCell[T any](list []T, cell func(T) wire.WireValue) wire.WireValue {
	out := make([]wire.WireValue, len(list))
	for i, v := range list {
		out[i] = cell(v)
	}
	return wire.WireListOf(out)
}

func orNullCell[T any](cell func(T) wire.WireValue) func(*T) wire.WireValue {
	return func(v *T) wire.WireValue {
		if v == nil {
			return wire.WireNull()
		}
		return cell(*v)
	}
}

// ── the row of a statement, as the generated code reads it ───────────────────────────────────────

// Field is a column the generated code reads: its name, and its declared type.
type Field struct {
	Name, Kind         string
	Nullable, Optional bool
	Children           []Field
}

// What a [Reader] finds in a column.
const (
	Value     = iota // a value of the type asked for
	Null             // NULL
	Missing          // the statement has no such column
	WrongType        // a value of another type
)

// Reader reads one row, a column by its number in the [Field] list. It is valid until the next row is read.
type Reader struct {
	cells []cell
	// pos is where each field is in cells, -1 when it is not there.
	pos []int
	// as is how the cells of a field are read when the database has no value of its declared type (nil: none is).
	as []castKind
	// types are the types of the columns, asked of rows once a cell needs its own.
	types  []columnType
	rows   *sql.Rows
	fields []Field
	lists  [][]cell
	err    error
	// bytea: the statement runs on PostgreSQL, whose bytes of a BYTEA are read as their base64 text.
	bytea bool
}

type castKind uint8

const (
	castNone castKind = iota
	castToBool
	castToText
	castElement // an element of a list: a NUMERIC of PostgreSQL is its text
)

// cell is the scan target of a column: the value the driver has, which is the driver's own until the next row.
type cell struct{ v any }

func (c *cell) Scan(src any) error {
	c.v = src
	return nil
}

func (r *Reader) at(i int) (any, int) {
	at := r.pos[i]
	if at < 0 {
		return nil, Missing
	}
	if v := r.cells[at].v; v != nil {
		return v, Value
	}
	return nil, Null
}

// typeOf is the type of the column of field i ([needsType]).
func (r *Reader) typeOf(i int) columnType {
	if r.types == nil && r.rows != nil && r.err == nil {
		r.types, r.err = columnTypes(r.rows)
	}
	if r.types == nil {
		return columnType{}
	}
	return r.types[r.pos[i]]
}

func (r *Reader) castOf(i int) castKind {
	if r.as == nil {
		return castNone
	}
	return r.as[i]
}

// Int reads an integer. A whole number the driver has as a float is one, and so are the digits of one: a sum of PostgreSQL
// and MySQL is a decimal.
func (r *Reader) Int(i int) (int64, int) {
	v, state := r.at(i)
	if state != Value {
		return 0, state
	}
	switch n := v.(type) {
	case int64:
		return n, Value
	case float64:
		if n, ok := wire.WireFloat(n).ReadInt(); ok {
			return n, Value
		}
	case float32:
		if n, ok := wire.WireFloat(float64(n)).ReadInt(); ok {
			return n, Value
		}
	case []byte:
		if r.typeOf(i).name == "BIT" {
			return r.bit(i, n)
		}
		return integerOf(string(n))
	case string:
		if isBits(r.typeOf(i).name) {
			return r.bits(i, n)
		}
		return integerOf(n)
	}
	return 0, WrongType
}

// integerOf is the integer whose digits text is.
// @implements COL-9
func integerOf(text string) (int64, int) {
	n, err := strconv.ParseInt(text, 10, 64)
	if err != nil || text[0] == '+' {
		return 0, WrongType
	}
	return n, Value
}

// bit reads the cell of field i, of a BIT column, as the integer it holds, and has the cell hold that.
// @implements COL-8
func (r *Reader) bit(i int, raw []byte) (int64, int) {
	n, err := bitValue(raw)
	if err != nil {
		r.err = fmt.Errorf("column %s: %w", r.fields[i].Name, err)
		return 0, WrongType
	}
	r.cells[r.pos[i]].v = n
	return n, Value
}

// bits is [Reader.bit] of the digits PostgreSQL gives a BIT as; a VARBIT is no number.
// @implements COL-8
func (r *Reader) bits(i int, digits string) (int64, int) {
	if r.typeOf(i).name != "BIT" {
		return 0, WrongType
	}
	n, err := bitsValue(digits)
	if err != nil {
		r.err = fmt.Errorf("column %s: %w", r.fields[i].Name, err)
		return 0, WrongType
	}
	r.cells[r.pos[i]].v = n
	return n, Value
}

// Float reads a number.
func (r *Reader) Float(i int) (float64, int) {
	v, state := r.at(i)
	if state != Value {
		return 0, state
	}
	switch n := v.(type) {
	case float64:
		if r.typeOf(i).name == "FLOAT4" {
			return shortestFloat32(n), Value
		}
		return n, Value
	case float32:
		return shortestFloat32(float64(n)), Value
	case int64:
		return float64(n), Value
	case string:
		if f, err := strconv.ParseFloat(n, 64); err == nil && r.castOf(i) == castElement && isNumeric(n) {
			return f, Value
		}
	}
	return 0, WrongType
}

// isNumeric is whether text is a NUMERIC as PostgreSQL writes one.
// @implements COL-8
func isNumeric(text string) bool {
	return strings.Trim(text, "-.0123456789") == "" || text == "NaN" || strings.TrimPrefix(text, "-") == "Infinity"
}

// Bool reads a boolean, which MySQL and SQLite have as 0 / 1.
func (r *Reader) Bool(i int) (bool, int) {
	v, state := r.at(i)
	if state != Value {
		return false, state
	}
	switch b := v.(type) {
	case bool:
		return b, Value
	case []byte:
		if r.typeOf(i).name == "BIT" {
			n, state := r.bit(i, b)
			if state != Value {
				return false, state
			}
			v = n
		}
	case string:
		if isBits(r.typeOf(i).name) {
			n, state := r.bits(i, b)
			if state == Value && n&^1 != 0 {
				state = WrongType
			}
			return n == 1, state
		}
	}
	if r.castOf(i) == castToBool {
		if b, ok := castBool(scanCell(v)).ReadBool(); ok {
			return b, Value
		}
	}
	return false, WrongType
}

// Text reads a text: a time as the database prints it.
func (r *Reader) Text(i int) (string, int) {
	v, state := r.at(i)
	if state != Value {
		return "", state
	}
	switch t := v.(type) {
	case string:
		if strings.HasPrefix(t, "{") && strings.HasPrefix(r.typeOf(i).name, "_") {
			return "", WrongType
		}
		return t, Value
	case bitText:
		return string(t), Value
	case []byte:
		if r.bytea && r.typeOf(i).name == "BYTEA" {
			return base64.StdEncoding.EncodeToString(t), Value
		}
		return string(t), Value
	case time.Time:
		return timeText(t, r.typeOf(i)), Value
	case int64, float64, float32:
		if r.castOf(i) == castToText {
			return castText(scanCell(v)).AsString(), Value
		}
		return "", WrongType
	case bool, []any, map[string]any:
		return "", WrongType
	}
	return scanCell(v).AsString(), Value
}

// jsonList is the JSON list v is the text of, its numbers int64 or float64.
// @implements COL-8
func jsonList(v any) ([]any, bool) {
	var text []byte
	switch t := v.(type) {
	case string:
		text = []byte(t)
	case []byte:
		text = t
	}
	var items []any
	from := json.NewDecoder(bytes.NewReader(text))
	from.UseNumber()
	if len(text) == 0 || !json.Valid(text) || from.Decode(&items) != nil || items == nil {
		return nil, false
	}
	for i, item := range items {
		n, isNumber := item.(json.Number)
		if !isNumber {
			continue
		}
		if whole, err := n.Int64(); err == nil {
			items[i] = whole
		} else if f, err := n.Float64(); err == nil {
			items[i] = f
		} else {
			return nil, false
		}
	}
	return items, true
}

// List reads a PostgreSQL array, or on SQLite and MySQL, which have none, the text of a JSON list: its length. [Reader.At]
// reads its elements.
func (r *Reader) List(i int) (int, int) {
	v, state := r.at(i)
	if state != Value {
		return 0, state
	}
	items, ok := v.([]any)
	text, isText := v.(string)
	if element, isArray := strings.CutPrefix(r.typeOf(i).name, "_"); isText && isArray {
		list, err := pgArray(text, element)
		if err != nil {
			r.err = fmt.Errorf("column %s: %w", r.fields[i].Name, err)
			return 0, WrongType
		}
		items, ok = cellValue(list).([]any), true
	} else if !ok {
		items, ok = jsonList(v)
	}
	if !ok {
		return 0, WrongType
	}
	if r.lists == nil {
		r.lists = make([][]cell, len(r.pos))
	}
	list, bits := make([]cell, len(items)), isBits(strings.TrimPrefix(r.typeOf(i).name, "_"))
	for k, item := range items {
		if text, isText := item.(string); isText && bits {
			item = bitText(text)
		}
		list[k].v = item
	}
	r.lists[i] = list
	return len(list), Value
}

// bitText is an element of a PostgreSQL array of bits: a text, and no number ([Reader.Int]).
type bitText string

var (
	firstCell    = []int{0}
	elementCasts = []castKind{castElement}
)

// At is element key of the list [Reader.List] read last in field i: its only field.
func (r *Reader) At(i int, key int) Reader {
	return Reader{cells: r.lists[i][key : key+1], pos: firstCell, as: elementCasts}
}

// Describe is the type of the value in field i, and the value as text, for the failure of a [WrongType].
func (r *Reader) Describe(i int) (kind string, text string) {
	v, _ := r.at(i)
	switch t := v.(type) {
	case nil:
		return "null", "null"
	case int64:
		return "number", strconv.FormatInt(t, 10)
	case float64:
		return "number", strconv.FormatFloat(t, 'g', -1, 64)
	case float32:
		return "number", strconv.FormatFloat(float64(t), 'g', -1, 32)
	case bool:
		return "boolean", strconv.FormatBool(t)
	case time.Time:
		return "string", timeText(t, r.typeOf(i))
	case string:
		if element, isArray := strings.CutPrefix(r.typeOf(i).name, "_"); isArray {
			if list, err := pgArray(t, element); err == nil {
				return "array", string(appendJSON(nil, list))
			}
		}
		return "string", t
	case []any:
		b, _ := json.Marshal(t)
		return "array", string(b)
	case map[string]any:
		b, _ := json.Marshal(t)
		return "object", string(b)
	}
	return "string", scanCell(v).AsString()
}

// ── the leaves ───────────────────────────────────────────────────────────────────────────────────

// Query is the `query` leaf, a READ: it builds the statement from sql and the parts of declared, binds params, runs it
// through the central seam on the bound context, and makes a T of each row with read. call / lead / at / paramsAt are
// the per-kind middleware's constants. A failure of read is returned as it is, after the row cap is checked.
func Query[T any](ctx context.Context, sql string, params []any, call string, lead string, at int64, paramsAt int64, declared *F__ExecOptions, fields []Field, read func(*Reader) (T, error)) ([]T, error) {
	out := []T{}
	err := queryEach(ctx, sql, params, methodSite{call, lead, at, paramsAt}, declared, fields, func(r *Reader) error {
		v, err := read(r)
		if err != nil {
			return err
		}
		out = append(out, v)
		return nil
	}, func() { out = out[:0] })
	if err != nil {
		return nil, err
	}
	return out, nil
}

// queryEach is [Query] with each row given to row. restart is called before the first row of a run of the statement.
func queryEach(ctx context.Context, query string, params []any, site methodSite, declared *F__ExecOptions, fields []Field, row func(*Reader) error, restart func()) error {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return err
	}
	opts := declared.options(bound)
	bound = bound.on(opts.db)
	if seen, _ := bound.exec.middleware.resolve(); len(seen) > 0 || methodHooksRegistered() || opts.read != nil {
		rows, err := readRows(ctx, bound, query, cellsOf(params), opts.reading(fields, bound), false, nil, site)
		if err != nil {
			return err
		}
		return eachRecord(rows, fields, row)
	}
	dialect := bound.dialectOf(opts.db)
	reader := Reader{fields: fields, pos: make([]int, len(fields)), as: castsOf(declared, fields), bytea: dialect == "postgres"}
	var args []any
	if len(opts.parts) == 0 {
		query, args = finalOf(query, len(params), dialect, func(i int) any { return directArg(params[i], dialect) }, func(i int) []any { return directList(params[i]) })
	} else {
		sql, cells, ok := statementOf(query, cellsOf(params), opts.parts)
		if !ok {
			return nil
		}
		query, args = prepared(sql, cells, dialect)
	}
	count, failed := 0, error(nil)
	_, err = seamExecute(bound.exec, query, args, statementIntent{DB: opts.db, Postgres: dialect == "postgres", Read: &readSpec{each: func(rows *sql.Rows) error {
		restart()
		count, failed = 0, nil
		if err := reader.over(rows, fields); err != nil {
			return err
		}
		targets := make([]any, len(reader.cells))
		for i := range targets {
			targets[i] = &reader.cells[i]
		}
		for rows.Next() {
			count++
			if failed != nil {
				continue // the cap comes before the failure of a row
			}
			if err := rows.Scan(targets...); err != nil {
				return mapSqliteError(err)
			}
			failed = reader.read(row)
		}
		if err := rows.Err(); err != nil {
			return mapSqliteError(err)
		}
		return nil
	}}})
	if err != nil {
		return err
	}
	if err := opts.guard.check(count); err != nil {
		return err
	}
	return failed
}

// eachRecord gives row each of rows, those of a statement whose rows are not read as the driver has them: a middleware sees
// them, they are those of a write, or they have a passthrough column.
func eachRecord(rows []wire.WireValue, fields []Field, row func(*Reader) error) error {
	reader := Reader{fields: fields, pos: make([]int, len(fields)), cells: make([]cell, len(fields))}
	hints := slices.Repeat([]int{-1}, len(fields))
	for i := range rows {
		for f, field := range fields {
			reader.pos[f] = -1
			if v := rows[i].FieldAt(field.Name, &hints[f]); v != nil {
				reader.pos[f], reader.cells[f].v = f, cellValue(*v)
			}
		}
		if err := reader.read(row); err != nil {
			return err
		}
	}
	return nil
}

// over sets the reader on the rows of a statement. Of two columns of one name the later one is the value.
func (r *Reader) over(rows *sql.Rows, fields []Field) error {
	columns, err := rows.Columns()
	if err != nil {
		return mapSqliteError(err)
	}
	r.rows, r.types, r.cells = rows, nil, make([]cell, len(columns))
	for i, f := range fields {
		r.pos[i] = len(columns) - 1
		for r.pos[i] >= 0 && columns[r.pos[i]] != f.Name {
			r.pos[i]--
		}
	}
	return nil
}

func (r *Reader) read(row func(*Reader) error) error {
	err := row(r)
	if r.err != nil {
		return r.err
	}
	return err
}

func castsOf(declared *F__ExecOptions, fields []Field) []castKind {
	if declared == nil || declared.Cast == nil {
		return nil
	}
	as := make([]castKind, len(fields))
	for i, f := range fields {
		if names := declared.Cast.Bool; names != nil && slices.Contains(*names, f.Name) {
			as[i] = castToBool
		}
		if names := declared.Cast.Text; names != nil && slices.Contains(*names, f.Name) {
			as[i] = castToText
		}
	}
	return as
}

// directArg is p as the driver takes it ([leafParam]), a value and a list of integers without a cell between.
func directArg(p any, dialect string) any {
	switch v := p.(type) {
	case nil, int64, string, bool:
		return p
	case []int64:
		if dialect == "postgres" {
			return v
		}
		text := append(make([]byte, 0, 2+8*len(v)), '[')
		for k, n := range v {
			if k > 0 {
				text = append(text, ',')
			}
			text = strconv.AppendInt(text, n, 10)
		}
		return string(append(text, ']'))
	}
	return leafParam(paramCell(p), dialect)
}

// directList is [listArgs] of p, a list of integers or of texts without a cell between.
// @implements SQL-2
func directList(p any) []any {
	switch v := p.(type) {
	case []int64:
		return anyOf(v)
	case []string:
		return anyOf(v)
	}
	return listArgs(paramCell(p))
}

// @implements SQL-2
func anyOf[T any](values []T) []any {
	out := make([]any, len(values))
	for i, v := range values {
		out[i] = v
	}
	return out
}

// WriteSQL is the `writeSQL` leaf: it runs the write through the central run seam and returns the number of rows it wrote.
// @implements TX-9, GEN-15
func WriteSQL(ctx context.Context, sql string, params []any, call string, lead string, at int64, paramsAt int64, declared *F__ExecOptions) (int64, error) {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return 0, err
	}
	return writeRows(ctx, bound, sql, cellsOf(params), declared.options(bound), methodSite{call, lead, at, paramsAt})
}

// WriteReturning is the `writeReturning` leaf: it runs the write through the row seam and makes a T of each row it wrote with
// read: those of its RETURNING (keys nil), or, on MySQL, which has no RETURNING, the primary keys keys says.
// @implements CRUD-4-1
func WriteReturning[T any](ctx context.Context, sql string, params []any, keys *F__WrittenKeys, call string, lead string, at int64, paramsAt int64, declared *F__ExecOptions, fields []Field, read func(*Reader) (T, error)) ([]T, error) {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := readRows(ctx, bound, sql, cellsOf(params), declared.options(bound).reading(fields, bound), true, keys.row(), methodSite{call, lead, at, paramsAt})
	if err != nil {
		return nil, err
	}
	out := make([]T, 0, len(rows))
	if err := eachRecord(rows, fields, func(r *Reader) error {
		v, err := read(r)
		out = append(out, v)
		return err
	}); err != nil {
		return nil, err
	}
	return out, nil
}

// boundRaw is what runs a statement written by hand on the connection named db, with its text and params as that takes them.
// @implements TX-9-1, RAW-2
func boundRaw(ctx context.Context, db, sql string, params []any) (leafBinding, string, []any, error) {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return leafBinding{}, "", nil, err
	}
	bound = bound.on(db)
	dialect := bound.dialectOf(db)
	text, args := prepared(sql, cellsOf(params), dialect)
	if dialect == "postgres" {
		for i, p := range params {
			args[i] = withPgBytes(args[i], p)
		}
	}
	return bound, text, args, nil
}

// withPgBytes is arg, what p is bound as, with the bytes of p as [pgBytes].
// @implements SQL-2
func withPgBytes(arg, p any) any {
	switch v := p.(type) {
	case []byte:
		return pgBytes(v)
	case []any:
		if list, ok := arg.([]any); ok {
			for i := range v {
				list[i] = withPgBytes(list[i], v[i])
			}
		}
	}
	return arg
}

// pgBytes is a param given as bytes, to PostgreSQL. A bytea takes the bytes (pgx asks for them by BytesValue): out of their
// text it reads a backslash as an escape. A column of any other type takes the text.
// @implements SQL-2
type pgBytes string

func (b pgBytes) BytesValue() ([]byte, error)  { return []byte(b), nil }
func (b pgBytes) Value() (driver.Value, error) { return string(b), nil }

// executeRaw is the statement of [DBModel.Execute], through [RawExecute], on the connection named db ("" ⇒ the default).
// @implements TX-9-1, RAW-2
func executeRaw(ctx context.Context, db, sql string, params []any) (RawResult, error) {
	bound, text, args, err := boundRaw(ctx, db, sql, params)
	if err != nil {
		return RawResult{}, err
	}
	res, err := RawExecute(bound.exec, text, args, RawExecuteOptions{DB: db, postgres: bound.dialectOf(db) == "postgres"})
	if err == nil && bound.dialectOf(db) == "sqlite" {
		// SQLite counts the last INSERT, UPDATE or DELETE, whatever ran since: these write no row.
		switch leadingVerb(text) {
		case "create", "drop", "alter", "reindex", "vacuum", "analyze", "pragma", "attach", "detach":
			res.RowCount = int64(len(res.Rows))
		}
	}
	return res, err
}

// Writable is the `writable` leaf: it fails where a write does, outside a transaction.
// @implements GEN-4, TX-9
func Writable(ctx context.Context, _ string, _ *string) (int64, error) {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return 0, err
	}
	return 0, checkWrite(bound.exec, "WRITE", "")
}

// TakeLock is the `takeLock` leaf: it runs sql, which takes the lock a read of SQLite asks for, inside a transaction.
// @implements GEN-4, CRUD-9
func TakeLock(ctx context.Context, sql string, db *string) (int64, error) {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return 0, err
	}
	name := ""
	if db != nil {
		name = *db
	}
	if bound = bound.on(name); !writesInTransaction(bound.exec) {
		return 0, nil
	}
	info, err := seamRun(bound.exec, sql, nil, statementIntent{Write: true, DB: name})
	return info.Changes, err
}

// RunSQL is the `runSQL` leaf (`DBModel.execute` in a declaration) on the connection named db (nil ⇒ the default): the
// number of its rows, which it drops.
// @implements TX-9-1
func RunSQL(ctx context.Context, sql string, params []any, db *string) (int64, error) {
	name := ""
	if db != nil {
		name = *db
	}
	res, err := executeRaw(ctx, name, sql, params)
	return res.RowCount, err
}

// RunInTransaction is the `transaction` leaf: [DBModel.TransactionOn] on the connection named db (nil ⇒ the
// default connection) with the options that are set, yielding body's value. A failure of body is returned
// as it is.
// @implements GEN-3, TX-10
func RunInTransaction[T any](ctx context.Context, body func(context.Context) (T, error), db *string, options *F__TransactionOptions) (T, error) {
	name := ""
	if db != nil {
		name = *db
	}
	return transactionOn(ctx, name, options.resolved(), body)
}

// First is the `first` leaf: the first row, or nil when there is none.
// @implements GEN-17
func First[T any](_ context.Context, rows []T) (*T, error) {
	if len(rows) == 0 {
		return nil, nil
	}
	return &rows[0], nil
}

// One is the `one` leaf: the first row; with none, an error.
// @implements GEN-4, GEN-17
func One[T any](_ context.Context, rows []T) (T, error) {
	if len(rows) == 0 {
		var none T
		return none, errors.New("litedbmodel: the statement returned no row")
	}
	return rows[0], nil
}

// Concat is the `concat` leaf: the rows of every list, one list after another; ONE list is returned as it is (no
// copy), none is empty.
// @implements GEN-17
func Concat[T any](_ context.Context, lists [][]T) ([]T, error) {
	if len(lists) == 1 {
		return lists[0], nil
	}
	return append([]T{}, slices.Concat(lists...)...), nil
}

// Batches is the `batches` leaf: rows in runs of size (0 ⇒ one run), each split by by, a number for each row, in the order
// they first appear: the first row of each, and its rows. A negative number splits with its neighbours only.
// @implements CRUD-8, GEN-4
func Batches[T any](_ context.Context, rows []T, by []int64, size int64) ([]F__Pair[T, []T], error) {
	step := int(size)
	if step <= 0 {
		step = max(len(rows), 1)
	}
	out := []F__Pair[T, []T]{}
	for from := 0; from < len(rows); from += step {
		at := map[int64]int{}
		for i := from; i < min(from+step, len(rows)); i++ {
			if by[i] < 0 && i > from && by[i] != by[i-1] {
				clear(at)
			}
			n, known := at[by[i]]
			if !known {
				n = len(out)
				at[by[i]] = n
				out = append(out, F__Pair[T, []T]{A: rows[i]})
			}
			out[n].B = append(out[n].B, rows[i])
		}
	}
	return out, nil
}

// JsonText is the `jsonText` leaf: value as the text of a JSON document, without the fields of omit (paths, joined
// with `,`) that are null.
// @implements GEN-12-3, GEN-12-4
func JsonText(_ context.Context, value any, omit string) (string, error) {
	document := paramCell(value)
	if omit != "" {
		for path := range strings.SplitSeq(omit, ",") {
			omitNull(&document, path)
		}
	}
	return string(appendJSON(nil, document)), nil
}

// F__Pair is a parent with its children, or a composite key of two values.
type F__Pair[A, B any] struct {
	A A
	B B
}

func (p *F__Pair[A, B]) keyCells(to []keyCell) []keyCell {
	return keyCells(&p.B, keyCells(&p.A, to))
}

func (p *F__Pair[A, B]) appendTuple(text []byte) []byte {
	return appendKey(append(appendKey(text, &p.A), ','), &p.B)
}

// appendKey adds the values of a key, given by its address as in [keyCells], as a JSON list has them.
func appendKey(text []byte, key any) []byte {
	switch k := key.(type) {
	case *int64:
		return strconv.AppendInt(text, *k, 10)
	case *string:
		return appendJSONString(text, *k)
	case *float64:
		return appendJSON(text, wire.WireFloat(*k))
	case *bool:
		return strconv.AppendBool(text, *k)
	case interface{ appendTuple([]byte) []byte }:
		return k.appendTuple(text)
	}
	panic(fmt.Sprintf("litedbmodel: a %T is not a relation key", key))
}

// Tuples is the `tuples` leaf: composite keys as a statement takes them, the JSON list of their tuples. A key of more
// than two values is a [F__Pair] whose second value is one.
func Tuples[A, B any](_ context.Context, keys []F__Pair[A, B]) (string, error) {
	return tuplesOf(keys), nil
}

func tuplesOf[A, B any](keys []F__Pair[A, B]) string {
	text := append(make([]byte, 0, 2+16*len(keys)), '[')
	for i := range keys {
		if i > 0 {
			text = append(text, ',')
		}
		text = append(keys[i].appendTuple(append(text, '[')), ']')
	}
	return string(append(text, ']'))
}

// Firsts is the `firsts` leaf: the first value of each composite key, the array of a column as PostgreSQL takes them.
func Firsts[A, B any](_ context.Context, keys []F__Pair[A, B]) ([]A, error) {
	values := make([]A, len(keys))
	for i := range keys {
		values[i] = keys[i].A
	}
	return values, nil
}

// Seconds is the `seconds` leaf: the second value of each composite key, a [F__Pair] of a key of more than two values.
func Seconds[A, B any](_ context.Context, keys []F__Pair[A, B]) ([]B, error) {
	values := make([]B, len(keys))
	for i := range keys {
		values[i] = keys[i].B
	}
	return values, nil
}

// keyCells adds the cells of a key, given by its address: taking a value of it instead would allocate one per row.
func keyCells(key any, to []keyCell) []keyCell {
	switch k := key.(type) {
	case *int64:
		return append(to, keyCell{kind: 1, num: *k})
	case *string:
		return append(to, stringKeyCell(*k))
	case *float64:
		v := wire.WireFloat(*k)
		return append(to, keyCellOf(&v))
	case *bool:
		v := wire.WireBool(*k)
		return append(to, keyCellOf(&v))
	case interface{ keyCells([]keyCell) []keyCell }:
		return k.keyCells(to)
	}
	panic(fmt.Sprintf("litedbmodel: a %T is not a relation key", key))
}

// numbered gives each of keys the number of its identity in index, -1 for nil. A new one gets the next number.
func numbered[K any](keys []*K, index *keyIndex) []int32 {
	numbers := make([]int32, len(keys))
	cells := make([]keyCell, 0, 4)
	for i, key := range keys {
		numbers[i] = -1
		if key == nil {
			continue
		}
		cells = keyCells(key, cells[:0])
		numbers[i], _ = index.add(keyIDOf(cells))
	}
	return numbers
}

// Distinct is the `distinct` leaf: the keys, each once, without nil, in the order they appear.
func Distinct[K any](_ context.Context, keys []*K) ([]K, error) {
	index := newKeyIndex()
	numbers := numbered(keys, index)
	out := make([]K, 0, index.n)
	for i, n := range numbers {
		if int(n) == len(out) {
			out = append(out, *keys[i])
		}
	}
	return out, nil
}
