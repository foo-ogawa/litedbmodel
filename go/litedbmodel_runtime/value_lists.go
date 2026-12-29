package litedbmodel_runtime

import (
	"slices"
	"strconv"
	"strings"
)

// MySQL takes a list as one ? for each of its values. The generated code writes the part of a statement that is said once for
// each value between [listStart] and [listEnd], where each ? takes a list, and starts such a statement with [listMark].
const (
	listMark  = "/*v*/"
	listStart = "/*[*/"
	listEnd   = "/*]*/"
	// valueNumber is, in such a part, the number of the value from 1.
	valueNumber = "/*n*/"
	// nullsLeftOut is, in such a part, that the nulls of its list are left out, unless it has nothing else.
	nullsLeftOut = "/*0*/"
	// hasNull is the part that is NULL where its list has a null, and FALSE where it has none.
	hasNull = "/*1*/?"
	// timesOfDay is, in such a part, that its list is NULL where it is not one of several values with a time of no day (10:11:12);
	// and noTimesOfDay the part that is FALSE where its list is such a one, and TRUE where it is none.
	timesOfDay   = "/*3*/"
	noTimesOfDay = "/*3*/?"
	// decimalPlace is what stands for a value compared with a DECIMAL column; its scale is written for each value.
	decimalPlace  = "CAST(? AS DECIMAL(65,s))"
	decimalCommon = "CAST(? AS DECIMAL(65,30))"
	// noDecimal is a number no DECIMAL column holds: one more digit after the point than a column has.
	noDecimal = "0.0000000000000000000000000000001"
	timePlace = " AS DATETIME(6))"
	// ofDayStart and ofDayEnd are around those of a list for a column of times, where each is a time of no day: the column is one
	// of these.
	ofDayStart = "SELECT v FROM JSON_TABLE(JSON_ARRAY("
	ofDayEnd   = "), '$[*]' COLUMNS(v TIME(6) PATH '$')) _lm_times"
	// timesStart and timesEnd are around the values of a list with a time of no day (10:11:12). A prepared statement compares the
	// params of an IN with a TIME column as texts of six decimals, which are none of its texts.
	timesStart = "SELECT JSON_UNQUOTE(v) FROM JSON_TABLE(JSON_ARRAY("
	timesEnd   = "), '$[*]' COLUMNS(v JSON PATH '$')) _lm_times"
)

// laidOut is text, a statement of the generated code after its [listMark], with each part written as many times as its lists
// are long, and their values as its args, in the order of the text. one is the arg of a param, and list are those of one a part
// takes. The lists of one part are of one length: a list for each column of a key. An empty list, and one that was left out, is
// one NULL, which no row is equal to. One time alone is written twice: with an index MySQL finds by `= ?` the rows of a time with
// fewer decimals.
// @implements SQL-2, COND-10, COND-14
func laidOut(text string, one func(int) any, list func(int) []any) (string, []any) {
	var out strings.Builder
	var bound []any
	n := 0
	for i, piece := range strings.Split(text, listStart) {
		if i > 0 {
			part, rest, _ := strings.Cut(piece, listEnd)
			lists := make([][]any, strings.Count(part, "?"))
			for c := range lists {
				lists[c] = list(n + c)
			}
			n += len(lists)
			holds := !strings.Contains(part, timesOfDay) || areTimesOfDay(lists[0])
			switch part {
			case hasNull:
				out.WriteString(map[bool]string{true: "NULL", false: "FALSE"}[len(lists[0]) == 0 || slices.Contains(lists[0], nil)])
			case noTimesOfDay:
				out.WriteString(map[bool]string{true: "FALSE", false: "TRUE"}[holds])
			default:
				part = strings.ReplaceAll(part, timesOfDay, "")
				if !holds {
					lists[0] = nil
				}
				if all := strings.ReplaceAll(part, nullsLeftOut, ""); all != part {
					part, lists[0] = all, withoutNulls(lists[0])
				}
				bound = writePart(&out, bound, part, lists)
			}
			piece = rest
		}
		out.WriteString(piece)
		for at := nextPlaceholder(piece, 0); at >= 0; at = nextPlaceholder(piece, at+1) {
			bound = append(bound, one(n))
			n++
		}
	}
	return out.String(), bound
}

// writePart writes part once for each value of lists, and is bound with them.
// @implements SQL-2, COND-10, COND-14
func writePart(out *strings.Builder, bound []any, part string, lists [][]any) []any {
	if part == "CAST(?"+timePlace && slices.ContainsFunc(lists[0], isTimeOfDay) && !slices.ContainsFunc(lists[0], func(v any) bool { return v != nil && !isTimeOfDay(v) }) {
		part = "?"
		out.WriteString(ofDayStart)
		defer out.WriteString(ofDayEnd)
	} else if part == "?" && areTimesOfDay(lists[0]) {
		out.WriteString(timesStart)
		defer out.WriteString(timesEnd)
	}
	length, rows := len(lists[0]), max(len(lists[0]), 1)
	numbered := strings.Contains(part, valueNumber)
	if length == 1 && !numbered && strings.Contains(part, timePlace) {
		rows = 2
	}
	decimals := strings.Contains(part, decimalPlace)
	for r := range rows {
		if r > 0 {
			out.WriteString(", ")
		}
		row := part
		if numbered {
			row = strings.Replace(part, valueNumber, strconv.Itoa(r+1), 1)
		}
		if !decimals {
			out.WriteString(row)
		}
		for _, list := range lists {
			var v any
			if length > 0 {
				v = list[r%length]
			}
			if decimals {
				at := strings.IndexByte(row, '?')
				if at >= len("CAST(") && strings.HasPrefix(row[at-len("CAST("):], decimalPlace) {
					out.WriteString(row[:at-len("CAST(")])
					place := placeOfDecimal(v)
					out.WriteString(place)
					row = row[at-len("CAST(")+len(decimalPlace):]
					if !strings.Contains(place, "?") {
						continue
					}
				} else {
					out.WriteString(row[:at+1])
					row = row[at+1:]
				}
			}
			bound = append(bound, v)
		}
		if decimals {
			out.WriteString(row)
		}
	}
	return bound
}

// withoutNulls is list without its nulls.
// @implements SQL-2, COND-10
func withoutNulls(list []any) []any {
	if !slices.Contains(list, nil) {
		return list
	}
	return slices.DeleteFunc(slices.Clone(list), func(v any) bool { return v == nil })
}

// areTimesOfDay is whether list has several values, and a time of no day is one.
// @implements SQL-2, COND-10
func areTimesOfDay(list []any) bool { return len(list) > 1 && slices.ContainsFunc(list, isTimeOfDay) }

// isTimeOfDay is whether v is a text that starts as a time of no day does: digits, a colon and a digit.
// @implements SQL-2, COND-10
func isTimeOfDay(v any) bool {
	text, _ := v.(string)
	hours, rest, _ := strings.Cut(strings.TrimPrefix(strings.TrimSpace(text), "-"), ":")
	return rest != "" && hours != "" && strings.Trim(hours+rest[:1], "0123456789") == ""
}

// placeOfDecimal is what stands for v, a value compared with a DECIMAL column: none of its digits is written in the statement.
// @implements SQL-2, COL-3
func placeOfDecimal(v any) string {
	text, ok := v.(string)
	if !ok {
		return decimalCommon
	}
	whole, fraction, ok := digitsOf(text)
	switch {
	case !ok:
		// Of a text that is no number it is not known whether a number is one.
		return "NULL"
	case whole <= 35 && fraction <= 30:
		return decimalCommon
	case fraction > 30 || whole+fraction > 65:
		return noDecimal
	}
	return "CAST(? AS DECIMAL(65," + strconv.Itoa(fraction) + "))"
}

// digitsOf is how many digits the number text writes has before the point and after it, the zeros at its ends left out; false
// where it is no number.
// @implements SQL-2, COL-3
func digitsOf(text string) (whole, fraction int, ok bool) {
	digits := func(s string) bool { return strings.Trim(s, "0123456789") == "" }
	mantissa, moved := strings.TrimSpace(text), 0
	if at := strings.IndexAny(mantissa, "eE"); at >= 0 {
		exponent := mantissa[at+1:]
		mantissa = mantissa[:at]
		size := exponent
		if exponent != "" && (exponent[0] == '-' || exponent[0] == '+') {
			size = exponent[1:]
		}
		if size == "" || !digits(size) {
			return 0, 0, false
		}
		var err error
		if moved, err = strconv.Atoi(size); err != nil {
			moved = 1 << 20 // more digits than a column has
		}
		if exponent[0] == '-' {
			moved = -moved
		}
	}
	if mantissa != "" && (mantissa[0] == '-' || mantissa[0] == '+') {
		mantissa = mantissa[1:]
	}
	before, after, _ := strings.Cut(mantissa, ".")
	if before+after == "" || !digits(before) || !digits(after) {
		return 0, 0, false
	}
	return max(0, len(strings.TrimLeft(before, "0"))+moved), max(0, len(strings.TrimRight(after, "0"))-moved), true
}
