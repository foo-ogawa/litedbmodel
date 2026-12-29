package litedbmodel_runtime

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// ── What a method hook reads and sets of a statement: the values it writes, the rows it gave ────

// methodValues is the part of a [MethodCall] that is the statement's own.
// @implements GEN-13
type methodValues struct {
	// places is where the values of the columns are, as the emitter wrote them (`places` of src/scp/emit/emitter.ts).
	places string
	// params are those of the whole statement, and parts what it may leave out ([statementOf]).
	params, parts []wire.WireValue
	// records is the list of the records of a batch, once a hook set a value of them.
	records *wire.WireValue
	rows    []wire.WireValue
	// given: a hook gave the rows. rowless: the statement gives none a hook could replace.
	given, rowless bool
	// err is the first thing a hook set that cannot be. It fails the operation.
	err error
}

// Values are the values the write gives a column: one for a create or an update, and one for each record of a createMany or
// an updateMany. ok is false when the statement has no value of it: it does not write the column, or writes SQL to it.
// @implements GEN-13
func (c *MethodCall) Values(column string) (values []any, ok bool) {
	at, ok := c.placeOf(column)
	if !ok {
		return nil, false
	}
	cells := c.cellsAt(at.param, column)
	values = make([]any, len(cells))
	for i, cell := range cells {
		if at.inHex && !cell.IsNull() {
			bytes, _ := hex.DecodeString(cell.AsString()) // a hex the generated code or Set wrote
			cell = wire.WireStr(base64.StdEncoding.EncodeToString(bytes))
		}
		values[i] = cellValue(cell)
	}
	return values, true
}

// Set gives a column other values, before next: one for every record, or as many as there are records. A value is what
// [MethodCall.Where] binds: a time and a JSON document are text, and bytes are base64. The operation fails, with nothing sent,
// when the statement
// does not write the column or the value cannot be another one: SQL, a key of an updateMany, a column some records leave
// out, or a value MySQL gives the primary keys back by.
// @implements GEN-13
func (c *MethodCall) Set(column string, values ...any) {
	if err := c.set(column, values); err != nil && c.err == nil {
		c.err = fmt.Errorf("litedbmodel middleware: %s.%s cannot set %s: %w", c.model, c.kind, column, err)
	}
}

// @implements GEN-13
func (c *MethodCall) set(column string, values []any) error {
	place, ok := c.placeOf(column)
	if !ok {
		return fmt.Errorf("the statement has no value of the column")
	}
	if !place.settable {
		return fmt.Errorf("the value is a key of the statement, or some records leave it out")
	}
	at := place.param
	cells := slices.Clone(c.cellsAt(at, column))
	if len(values) != 1 && len(values) != len(cells) {
		return fmt.Errorf("%d values for %d records", len(values), len(cells))
	}
	for i := range cells {
		cell, err := cellOf(values[i%len(values)])
		if err != nil {
			return err
		}
		if place.inHex && !cell.IsNull() {
			text, isText := cell.ReadString()
			if !isText {
				return fmt.Errorf("bytes are given as a base64 text, not a %T", values[i%len(values)])
			}
			text, err := HexText(context.Background(), text)
			if err != nil {
				return err
			}
			cell = wire.WireStr(text)
		}
		cells[i] = cell
	}
	c.params = slices.Clone(c.params)
	switch {
	case at < 0:
		records := c.recordsWith(column, cells)
		c.records = &records
		c.params = withRecords(c.params, records)
	case c.isBatch():
		c.params[at] = wire.WireListOf(cells)
	default:
		c.params[at] = cells[0]
	}
	return nil
}

// Rows are the rows the statement gave, after next: those of a read, the primary keys of a write with returning, and for a
// count one row with the column count.
// @implements GEN-13
func (c *MethodCall) Rows() Rows { return Rows{c.rows} }

// SetRows gives the caller rows ([NewRows]) in place of the statement's own, after next or without it. The operation fails when
// its caller gets no rows of the statement: a write without returning, and a create on MySQL that gives back a key it was given.
// @implements GEN-13
func (c *MethodCall) SetRows(rows Rows) {
	if (c.rowless || strings.HasSuffix(c.places, "!")) && c.err == nil {
		c.err = fmt.Errorf("litedbmodel middleware: %s.%s gives back no rows of its statement to replace", c.model, c.kind)
	}
	c.rows, c.given = rows.rows, true
}

// isBatch reports whether a param is the list of a column's values, one for each record.
// @implements GEN-13
func (c *MethodCall) isBatch() bool { return c.kind == MethodCreateMany || c.kind == MethodUpdateMany }

// valuePlace is where the value of a column is.
// @implements GEN-13
type valuePlace struct {
	// param is the index of its param, or -1 for a field of the records.
	param int
	// settable: a hook can set it. inHex: the statement takes bytes in hex, which are base64 to the hook.
	settable, inHex bool
}

// placeOf is where the value of a column is.
// @implements GEN-13
func (c *MethodCall) placeOf(column string) (at valuePlace, ok bool) {
	for rest := c.places; rest != ""; {
		var place string
		place, rest, _ = strings.Cut(rest, ",")
		i := strings.IndexAny(place, "=!")
		if i <= 0 || place[:i] != column {
			continue
		}
		number, inHex := strings.CutSuffix(place[i+1:], "x")
		at = valuePlace{param: -1, settable: place[i] == '=', inHex: inHex}
		if number == "@" {
			return at, slices.ContainsFunc(c.params, isRecords)
		}
		n, err := strconv.Atoi(number)
		at.param = c.paramAt(n)
		return at, err == nil && at.param >= 0
	}
	return at, false
}

// paramAt is the index in params of the param numbered n through the whole statement, -1 when this call leaves it out.
// @implements GEN-13
func (c *MethodCall) paramAt(n int) int {
	type run struct {
		params  int
		skipped bool
	}
	runs := []run{{params: len(c.params)}}
	for _, part := range c.parts {
		for _, item := range part.Get("items").Items {
			runs = append(runs, run{len(item.Get("params").Items), item.Get("skipped").AsBool()})
		}
		runs = append(runs, run{params: len(part.Get("tailParams").Items)})
	}
	for _, r := range runs[1:] {
		if !r.skipped {
			runs[0].params -= r.params
		}
	}
	at := 0
	for _, r := range runs {
		if n < r.params {
			if r.skipped {
				return -1
			}
			return at + n
		}
		n -= r.params
		if !r.skipped {
			at += r.params
		}
	}
	return -1
}

// cellsAt are the values at the param of a [valuePlace], one for each record.
// @implements GEN-13
func (c *MethodCall) cellsAt(at int, column string) []wire.WireValue {
	switch {
	case at < 0:
		records := c.params[slices.IndexFunc(c.params, isRecords)].Items
		cells := make([]wire.WireValue, len(records))
		for i, r := range records {
			cells[i] = r.Get(column)
		}
		return cells
	case c.isBatch():
		return c.params[at].Items
	}
	return c.params[at : at+1]
}

// recordsWith are the records with other values in a column. The rows are the caller's, and stay as they are.
// @implements GEN-13
func (c *MethodCall) recordsWith(column string, cells []wire.WireValue) wire.WireValue {
	records := slices.Clone(c.params[slices.IndexFunc(c.params, isRecords)].Items)
	for i, r := range records {
		fields := slices.Clone(r.Entries)
		for f := range fields {
			if fields[f].Key == column {
				fields[f].Val = cells[i]
			}
		}
		records[i] = wire.WireRowOf(fields)
	}
	return wire.WireListOf(records)
}

// isRecords reports whether a param is the list of the records of a batch: no other param is a list of rows.
// @implements GEN-13
func isRecords(p wire.WireValue) bool { return p.IsList() && len(p.Items) > 0 && p.Items[0].IsRow() }

// withRecords is params with records for the list of them.
// @implements GEN-13
func withRecords(params []wire.WireValue, records wire.WireValue) []wire.WireValue {
	out := slices.Clone(params)
	for i, p := range out {
		if isRecords(p) {
			out[i] = records
		}
	}
	return out
}

// keysWithRecords is the `keys` record of a write on MySQL ([writtenKeysOf]) whose reads take records for the list of them.
// @implements GEN-13, CRUD-4-1
func keysWithRecords(keys wire.WireRow, records wire.WireValue) wire.WireRow {
	fields := slices.Clone(keys.Entries())
	for i, f := range fields {
		if !f.Val.IsRow() {
			continue
		}
		read := slices.Clone(f.Val.Entries)
		for k := range read {
			if read[k].Key == "params" {
				read[k].Val = wire.WireListOf(withRecords(read[k].Val.Items, records))
			}
		}
		fields[i].Val = wire.WireRowOf(read)
	}
	return wire.WireRowOfFields(fields)
}
