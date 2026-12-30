package litedbmodel_runtime

import (
	"fmt"
	"strconv"
	"strings"
)

// MySQL reads a list compared with a DECIMAL column as a JSON_TABLE of DECIMAL(65,s), where s is the most digits one of its
// values has after the point. The generated code writes [decimalList] in the statement and starts one that has it with
// [decimalMark]; the scales are written when its params are known.
const (
	decimalList = "DECIMAL(65,s)"
	decimalMark = "/*d*/"
)

// scaled is text, the final statement, where marked without the mark and with the scales of its decimal lists written.
// @implements SQL-2, COL-3
func scaled(text string, args []any) string {
	unmarked, marked := strings.CutPrefix(text, decimalMark)
	if !marked {
		return text
	}
	return writeScales(unmarked, args)
}

// writeScales writes the scale of each decimal list outside a quoted string or a comment ([textEnd]), from the values of
// the list the ? before it takes, at the path that follows it: 30 at most, as a column has.
// @implements SQL-2, COL-3
func writeScales(text string, args []any) string {
	var out strings.Builder
	last, params := 0, 0
	for i := 0; i < len(text); {
		at := strings.IndexAny(text[i:], "?'\"`-/$D")
		if at < 0 {
			break
		}
		i += at
		switch {
		case text[i] == '?':
			params++
			i++
		case text[i] != 'D':
			i = textEnd(text, i)
		case params > 0 && strings.HasPrefix(text[i:], decimalList):
			_, path, _ := strings.Cut(text[i+len(decimalList):], "'")
			path, _, _ = strings.Cut(path, "'")
			out.WriteString(text[last:i])
			fmt.Fprintf(&out, "DECIMAL(65,%d)", scaleOf(args[params-1], path))
			i += len(decimalList)
			last = i
		default:
			i++
		}
	}
	out.WriteString(text[last:])
	return out.String()
}

// scaleOf is the most digits after the point of the values at path (`$`, `$[n]` or `$.name` of each element) of list, the
// JSON text of an array: 30 at most. The text is read once, and nothing of it is made.
// @implements SQL-2, COL-3
func scaleOf(list any, path string) int {
	if list == nil { // a list left out matches no row, at any scale
		return 0
	}
	text, ok := list.(string)
	if !ok {
		return 30
	}
	cell, field := -1, ""
	if at, found := strings.CutPrefix(path, "$["); found {
		cell, _ = strconv.Atoi(strings.TrimSuffix(at, "]"))
	} else if name, found := strings.CutPrefix(path, "$."); found {
		field = name
	}
	depth, index, key, scale := 0, 0, "", 0
	wanted := func() bool {
		switch {
		case cell >= 0:
			return depth == 2 && index == cell
		case field != "":
			return depth == 2 && key == field
		default:
			return depth == 1
		}
	}
	for i := 0; i < len(text); {
		switch text[i] {
		case '[', '{':
			if depth++; depth == 2 {
				index = 0
			}
			i++
		case ']', '}':
			depth--
			i++
		case ',':
			if depth == 2 {
				index++
			}
			i++
		case ':', ' ':
			i++
		case '"':
			end := i + 1
			for end < len(text) && text[end] != '"' {
				if text[end] == '\\' {
					end++
				}
				end++
			}
			word := text[i+1 : min(end, len(text))]
			if end+1 < len(text) && text[end+1] == ':' {
				if depth == 2 {
					key = word
				}
			} else if wanted() {
				scale = max(scale, decimalsOf(word))
			}
			i = end + 1
		default:
			end := strings.IndexAny(text[i:], ",]}")
			if end < 0 {
				end = len(text) - i
			}
			if wanted() {
				scale = max(scale, decimalsOf(text[i:i+end]))
			}
			i += end
		}
	}
	return min(scale, 30)
}

// decimalsOf is the digits the number text writes has after the point, the zeros at its end left out.
// @implements SQL-2, COL-3
func decimalsOf(text string) int {
	text = strings.TrimSpace(text)
	mantissa, exponent, _ := strings.Cut(strings.ToLower(text), "e")
	_, fraction, _ := strings.Cut(mantissa, ".")
	digits := 0
	for digits < len(fraction) && fraction[digits] >= '0' && fraction[digits] <= '9' {
		digits++
	}
	shift, _ := strconv.Atoi(exponent)
	return len(strings.TrimRight(fraction[:digits], "0")) - shift
}
