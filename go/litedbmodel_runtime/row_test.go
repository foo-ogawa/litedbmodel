package litedbmodel_runtime

import (
	"errors"
	"fmt"
	"math"
	"reflect"
	"testing"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

// readers are every column reader, as one shape.
var readers = map[string]func(r *Row) (any, error){
	"int":         func(r *Row) (any, error) { return r.Int(0, "M", "f") },
	"int?":        func(r *Row) (any, error) { return deref(r.OptInt(0, "M", "f")) },
	"float":       func(r *Row) (any, error) { return r.Float(0, "M", "f") },
	"float?":      func(r *Row) (any, error) { return deref(r.OptFloat(0, "M", "f")) },
	"text":        func(r *Row) (any, error) { return r.Text(0, "M", "f") },
	"text?":       func(r *Row) (any, error) { return deref(r.OptText(0, "M", "f")) },
	"numberText":  func(r *Row) (any, error) { return r.NumberText(0, "M", "f") },
	"numberText?": func(r *Row) (any, error) { return deref(r.OptNumberText(0, "M", "f")) },
	"bool":        func(r *Row) (any, error) { return r.Bool(0, "M", "f") },
	"bool?":       func(r *Row) (any, error) { return deref(r.OptBool(0, "M", "f")) },
	"flag":        func(r *Row) (any, error) { return r.BoolFromInt(0, "M", "f") },
	"flag?":       func(r *Row) (any, error) { return deref(r.OptBoolFromInt(0, "M", "f")) },
	"ints":        func(r *Row) (any, error) { return r.IntList(0, "M", "f") },
	"ints?":       func(r *Row) (any, error) { return deref(r.OptIntList(0, "M", "f")) },
	"floats":      func(r *Row) (any, error) { return r.FloatList(0, "M", "f") },
	"floats?":     func(r *Row) (any, error) { return deref(r.OptFloatList(0, "M", "f")) },
	"texts":       func(r *Row) (any, error) { return r.TextList(0, "M", "f") },
	"texts?":      func(r *Row) (any, error) { return deref(r.OptTextList(0, "M", "f")) },
	"bools":       func(r *Row) (any, error) { return r.BoolList(0, "M", "f") },
	"bools?":      func(r *Row) (any, error) { return deref(r.OptBoolList(0, "M", "f")) },
}

func deref[T any](p *T, err error) (any, error) {
	if p == nil || err != nil {
		return nil, err
	}
	return *p, nil
}

func TestColumnReaders(t *testing.T) {
	noon := time.Date(2026, 6, 1, 12, 0, 0, 500_000_000, time.UTC)
	for _, c := range []struct {
		cell any
		want map[string]any // every reader that accepts the cell; the ones with a ? too
	}{
		{int64(7), map[string]any{"int": int64(7), "float": 7.0, "flag": true, "numberText": "7"}},
		{int64(0), map[string]any{"int": int64(0), "float": 0.0, "flag": false, "numberText": "0"}},
		{uint64(5), map[string]any{"int": int64(5), "float": 5.0}},
		{uint64(math.MaxUint64), map[string]any{}},
		{float32(1.1), map[string]any{"float": 1.1}},
		{float32(16777216), map[string]any{"int": int64(16777216), "float": 16777216.0}},
		{28.0, map[string]any{"int": int64(28), "float": 28.0, "numberText": "28"}},
		{12.5, map[string]any{"float": 12.5, "numberText": "12.5"}},
		{1e21, map[string]any{"float": 1e21, "numberText": "1e+21"}},
		{"x", map[string]any{"text": "x", "numberText": "x"}},
		{[]byte("12.50"), map[string]any{"text": "12.50", "numberText": "12.50"}},
		{noon, map[string]any{"text": "2026-06-01 12:00:00.5", "numberText": "2026-06-01 12:00:00.5"}},
		{true, map[string]any{"bool": true, "flag": true}},
		{"{}", map[string]any{"text": "{}", "numberText": "{}", "ints": []int64{}, "floats": []float64{}, "texts": []string{}, "bools": []bool{}}},
		{"{1,-2}", map[string]any{"text": "{1,-2}", "numberText": "{1,-2}", "ints": []int64{1, -2}, "floats": []float64{1, -2}, "texts": []string{"1", "-2"}}},
		{"{1.5}", map[string]any{"text": "{1.5}", "numberText": "{1.5}", "floats": []float64{1.5}, "texts": []string{"1.5"}}},
		{"{t,f}", map[string]any{"text": "{t,f}", "numberText": "{t,f}", "texts": []string{"t", "f"}, "bools": []bool{true, false}}},
		{`{"a,b","\"q\\",""}`, map[string]any{"text": `{"a,b","\"q\\",""}`, "numberText": `{"a,b","\"q\\",""}`, "texts": []string{"a,b", `"q\`, ""}}},
		{"{a,NULL}", map[string]any{"text": "{a,NULL}", "numberText": "{a,NULL}"}},
		{`{"NULL"}`, map[string]any{"text": `{"NULL"}`, "numberText": `{"NULL"}`, "texts": []string{"NULL"}}},
		{"{{1},{2}}", map[string]any{"text": "{{1},{2}}", "numberText": "{{1},{2}}"}},
		{`{"a`, map[string]any{"text": `{"a`, "numberText": `{"a`}},
		{`{"a}`, map[string]any{"text": `{"a}`, "numberText": `{"a}`}},
		// what a middleware or a host connection answers
		{wire.WireInt(7), map[string]any{"int": int64(7), "float": 7.0, "flag": true, "numberText": "7"}},
		{wire.WireFloat(0.1), map[string]any{"float": 0.1, "numberText": "0.1"}},
		{wire.WireFloat(1152921504606846976), map[string]any{"int": int64(1152921504606846976), "float": 1152921504606846976.0, "flag": true, "numberText": "1152921504606847000"}},
		{wire.WireInt(1152921504606846976), map[string]any{"int": int64(1152921504606846976), "float": 1152921504606846976.0, "flag": true, "numberText": "1152921504606846976"}},
		{wire.WireListOf(nil), map[string]any{}},
	} {
		for name, read := range readers {
			got, err := read(&Row{cells: []any{c.cell}})
			want, accepted := c.want[name]
			if !accepted && name[len(name)-1] == '?' {
				want, accepted = c.want[name[:len(name)-1]]
			}
			var be *wire.BehaviorError
			switch {
			case accepted && (err != nil || !reflect.DeepEqual(got, want)):
				t.Errorf("%s of %T %v: got %v %v, want %v", name, c.cell, c.cell, got, err, want)
			case !accepted && (!errors.As(err, &be) || be.Code != "TYPE_MISMATCH"):
				t.Errorf("%s of %T %v: got %v %v, want a type mismatch", name, c.cell, c.cell, got, err)
			}
		}
	}
}

func TestColumnReadersOnNullAndAbsent(t *testing.T) {
	for name, read := range readers {
		optional := name[len(name)-1] == '?'
		for cell, code := range map[any]string{nil: "TYPE_MISMATCH", absentCell{}: "MISSING_PROP"} {
			got, err := read(&Row{cells: []any{cell}})
			var be *wire.BehaviorError
			if optional && (got != nil || err != nil) || !optional && (!errors.As(err, &be) || be.Code != code) {
				t.Errorf("%s of %v: got %v %v", name, cell, got, err)
			}
		}
	}
}

// The failure of a reader is the one the generated modules of the wire plane raise.
func TestMismatchFailure(t *testing.T) {
	for _, c := range []struct {
		cell        any
		actual, raw string
	}{
		{"x", "S", "x"}, {[]byte("x"), "S", "x"}, {1.5, "N", "1.5"}, {true, "BOOL", "true"}, {nil, "NULL", "null"},
		{uint64(math.MaxUint64), "S", "18446744073709551615"}, {wire.WireRowOf(nil), "M", "[composite]"}, {wire.WireListOf(nil), "L", "[composite]"},
	} {
		_, err := (&Row{cells: []any{c.cell}}).Int(0, "UserRow", "id")
		want := &wire.BehaviorError{Code: "TYPE_MISMATCH", Message: "node 'UserRow': id: expected int, got " + c.actual,
			Detail: &wire.ErrorDetail{Kind: "typeMismatch", Model: "UserRow", Field: "id", ExpectedType: "int", ActualWireType: c.actual, RawValue: c.raw}}
		if !reflect.DeepEqual(err, error(want)) {
			t.Errorf("%T %v: got %v %+v", c.cell, c.cell, err, err)
		}
	}
	_, err := (&Row{cells: []any{absentCell{}}}).TextList(0, "UserRow", "tags")
	want := &wire.BehaviorError{Code: "MISSING_PROP", Message: "node 'UserRow': tags: required field is absent",
		Detail: &wire.ErrorDetail{Kind: "missingField", Model: "UserRow", Field: "tags", ExpectedType: "arr(string)"}}
	if !reflect.DeepEqual(err, error(want)) {
		t.Errorf("absent: got %+v", err)
	}
}

// An array column fails with the element that is not of its type, or else as a whole.
func TestArrayMismatchFailure(t *testing.T) {
	const ints, texts, bools, floats = "int", "string", "bool", "float"
	list := map[string]string{ints: "ints", texts: "texts", bools: "bools", floats: "floats"}
	for _, c := range []struct {
		cell                  any
		element               string
		expected, actual, raw string // expected "" is the array's own type
	}{
		{"{a,NULL}", texts, "string", "NULL", "null"}, {"{1,NULL,x}", ints, "int", "NULL", "null"}, {"{NULL}", bools, "bool", "NULL", "null"},
		{"{1,x}", ints, "int", "S", "x"}, {`{"1","a,\"b"}`, ints, "int", "S", `a,"b`}, {"{1.5}", ints, "int", "S", "1.5"}, {"{t,true}", bools, "bool", "S", "true"},
		{`{"NULL"}`, floats, "float", "S", "NULL"},
		{"{{1},{2}}", ints, "", "S", "{{1},{2}}"}, {"{{NULL}}", texts, "", "S", "{{NULL}}"}, {`{"a`, texts, "", "S", `{"a`}, {`{"a}`, texts, "", "S", `{"a}`},
		{"a", texts, "", "S", "a"}, {int64(1), ints, "", "N", "1"},
	} {
		for suffix, own := range map[string]string{"": "arr(" + c.element + ")", "?": "opt(arr(" + c.element + "))"} {
			expected := c.expected
			if expected == "" {
				expected = own
			}
			_, err := readers[list[c.element]+suffix](&Row{cells: []any{c.cell}})
			want := &wire.BehaviorError{Code: "TYPE_MISMATCH", Message: "node 'M': f: expected " + expected + ", got " + c.actual,
				Detail: &wire.ErrorDetail{Kind: "typeMismatch", Model: "M", Field: "f", ExpectedType: expected, ActualWireType: c.actual, RawValue: c.raw}}
			if !reflect.DeepEqual(err, error(want)) {
				t.Errorf("%v as %s%s: got %v, want %v", c.cell, c.element, suffix, err, want)
			}
		}
	}
}

// The texts are what JavaScript's String(v) prints.
func TestJSNumberText(t *testing.T) {
	for want, f := range map[string]float64{
		"12.5": 12.50, "28": 28.00, "500": 500, "1e+21": 1e21, "100000000000000000000": 1e20, "0.000001": 1e-6, "1e-7": 1e-7,
		"1.5e-10": 1.5e-10, "1.2345e+30": 1.2345e30, "-0.5": -0.5, "0.1": 0.1, "1e+300": 1e300, "-1e-7": -1e-7,
		"Infinity": math.Inf(1), "-Infinity": math.Inf(-1), "NaN": math.NaN(),
	} {
		if got := jsNumberText(f); got != want {
			t.Errorf("%v: got %q, want %q", f, got, want)
		}
	}
	if got := jsNumberText(math.Copysign(0, -1)); got != "0" {
		t.Errorf("-0: got %q", got)
	}
}

func TestTimeTextBeforeChrist(t *testing.T) {
	at := time.Date(-43, 3, 15, 10, 0, 0, 0, time.UTC)
	if got := (&Row{}).timeText(0, at); got != "0044-03-15 10:00:00 BC" {
		t.Errorf("got %q", got)
	}
}

func TestBindArgs(t *testing.T) {
	whole, half, nothing, text, id, on := 2.0, 1.5, (*float64)(nil), "a", int64(1), true
	for _, c := range []struct{ in, postgres, other any }{
		{"a", "a", "a"}, {int64(1), int64(1), int64(1)}, {nil, nil, nil}, {true, true, true},
		{2.0, int64(2), int64(2)}, {1.5, 1.5, 1.5}, {&whole, int64(2), int64(2)}, {&half, 1.5, 1.5}, {nothing, nil, nil},
		{&text, "a", "a"}, {&id, int64(1), int64(1)}, {&on, true, true}, {(*string)(nil), nil, nil},
		{[]int64{1, 2}, []int64{1, 2}, "[1,2]"}, {[]int64(nil), []int64{}, "[]"},
		{[]string{"a", `"`}, []string{"a", `"`}, `["a","\""]`}, {[]bool{true}, []bool{true}, "[true]"},
		{[]float64{2, 1.5}, []any{int64(2), 1.5}, "[2,1.5]"},
		{&[]int64{1}, []int64{1}, "[1]"}, {&[]string{"a"}, []string{"a"}, `["a"]`}, {&[]bool{true}, []bool{true}, "[true]"},
		{&[]float64{2, 1.5}, []any{int64(2), 1.5}, "[2,1.5]"}, {(*[]int64)(nil), nil, nil}, {(*[]float64)(nil), nil, nil},
		{[]any{int64(1), "x", nil}, []any{int64(1), "x", nil}, `[1,"x",null]`},
		{[]*int64{&id, nil}, []any{int64(1), nil}, "[1,null]"}, {[]*string{&text, nil}, []any{"a", nil}, `["a",null]`},
		{[]*bool{nil, &on}, []any{nil, true}, "[null,true]"}, {[]*float64{&half, &whole, nil}, []any{1.5, int64(2), nil}, "[1.5,2,null]"},
		{[]*int64(nil), []any{}, "[]"}, {[]*string(nil), []any{}, "[]"}, {[]*bool(nil), []any{}, "[]"}, {[]*float64(nil), []any{}, "[]"}, {[]*string{}, []any{}, "[]"},
		{[][]any{{int64(1), "x"}, {2.5, true}}, `[[1,"x"],[2.5,true]]`, `[[1,"x"],[2.5,true]]`},
		{[][]int64{{1, 9007199254740993}, {2, 77}}, `[[1,9007199254740993],[2,77]]`, `[[1,9007199254740993],[2,77]]`},
		{[][]string{{"a", "\"x"}}, `[["a","\"x"]]`, `[["a","\"x"]]`},
		{[][]float64{{2, 2.5}}, `[[2,2.5]]`, `[[2,2.5]]`},
		{[][]bool{{true, false}}, `[[true,false]]`, `[[true,false]]`},
		{[][]int64(nil), `[]`, `[]`},
	} {
		for dialect, want := range map[string]any{"postgres": c.postgres, "mysql": c.other, "sqlite": c.other} {
			args := []any{c.in}
			arrays, err := bindArgs(args, dialect)
			if err != nil || !reflect.DeepEqual(args[0], want) {
				t.Errorf("%s %T %v: got %T %v %v, want %v", dialect, c.in, c.in, args[0], args[0], err, want)
			}
			if array := reflect.ValueOf(want).IsValid() && reflect.TypeOf(want).Kind() == reflect.Slice; arrays != array {
				t.Errorf("%s %T: arrays = %v", dialect, c.in, arrays)
			}
		}
	}
	if _, err := bindArgs([]any{[]any{struct{}{}}}, "mysql"); err == nil {
		t.Error("an element without a JSON form must fail")
	}
}

func TestFailureClasses(t *testing.T) {
	for code, want := range map[string]string{
		"pg 23505": "constraint_violation unique", "mysql 1062": "constraint_violation unique", "sqlite 1555": "constraint_violation unique",
		"pg 23503": "foreign_key_violation foreign_key", "mysql 1452": "foreign_key_violation foreign_key", "sqlite 787": "foreign_key_violation foreign_key",
		"pg 23502": "constraint_violation not_null", "mysql 1048": "constraint_violation not_null",
		"pg 23514": "constraint_violation check", "mysql 3819": "constraint_violation check",
		"pg 40001": "retryable ", "mysql 1213": "retryable ", "sqlite 5": "retryable ", "pg 42601": " ",
	} {
		if got := fmt.Sprintf("%s %s", failureClasses[code].kind, failureClasses[code].constraint); got != want {
			t.Errorf("%s: got %q, want %q", code, got, want)
		}
	}
}
