package litedbmodel_runtime

import (
	"strconv"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// castColumns reads `cast`'s columns of `rows` as their declared type, in place (the TS `_CastColumns`): MySQL and
// SQLite store a BOOLEAN as 0 / 1, SQLite a DECIMAL as an integer or a float.
// @implements GEN-12, COL-8
func castColumns(rows []wire.WireValue, cast wire.WireValue) {
	for _, column := range cast.Get("bool").Items {
		castColumn(rows, column.AsString(), castBool)
	}
	for _, column := range cast.Get("text").Items {
		castColumn(rows, column.AsString(), castText)
	}
}

// castColumn replaces the cells of one column. Of two columns of one name the later one is the value.
// @implements GEN-12, COL-8
func castColumn(rows []wire.WireValue, column string, to func(wire.WireValue) wire.WireValue) {
	at := -1
	for r := range rows {
		cells := rows[r].Entries
		if at < 0 || at >= len(cells) || cells[at].Key != column {
			at = len(cells) - 1
			for at >= 0 && cells[at].Key != column {
				at--
			}
			if at < 0 {
				continue
			}
		}
		cells[at].Val = to(cells[at].Val)
	}
}

// @implements GEN-12, COL-8
func castBool(v wire.WireValue) wire.WireValue {
	switch isNumber, n := numberOf(v); {
	case isNumber && n == 0:
		return wire.WireBool(false)
	case isNumber && n == 1:
		return wire.WireBool(true)
	}
	return v
}

// @implements GEN-12, COL-8
func castText(v wire.WireValue) wire.WireValue {
	if n := v.AsInt(); n != 0 {
		return wire.WireStr(strconv.FormatInt(n, 10))
	}
	if isNumber, f := numberOf(v); isNumber {
		return wire.WireStr(strconv.FormatFloat(f, 'f', -1, 64))
	}
	return v
}

// numberOf is a number cell's value.
// @implements GEN-12, COL-8
func numberOf(v wire.WireValue) (bool, float64) {
	f, ok := v.ReadFloat()
	return ok, f
}

// passthroughText is one cell of a passthrough column (the TS `_CastColumns.passthrough`) as text, once the connection
// read a value of bytes as its base64 text ([readSpec.scan]): an integer as its digits, a PostgreSQL boolean as t / f;
// a text (a time as a datetime column has it, the base64 of bytes) and NULL stay.
// @implements GEN-12
func passthroughText(v wire.WireValue) wire.WireValue {
	switch b, isBool := v.ReadBool(); {
	case isBool && b:
		return wire.WireStr("t")
	case isBool:
		return wire.WireStr("f")
	}
	return castText(v)
}
