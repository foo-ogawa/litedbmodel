package litedbmodel_runtime

import (
	"math"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

type jsonRecord struct {
	text  string
	otext *string
	n     int64
	on    *int64
	f     float64
	of    *float64
	b     bool
	ob    *bool
}

func writeRecord(w *JSONRow, r *jsonRecord) {
	w.Text("text", r.text)
	w.OptText(`o"text`, r.otext)
	w.Int("n", r.n)
	w.OptInt("on", r.on)
	w.Float("f", r.f)
	w.OptFloat("of", r.of)
	w.Bool("b", r.b)
	w.OptBool("ob", r.ob)
}

func optional[T any](v *T, of func(T) wire.WireValue) wire.WireValue {
	if v == nil {
		return wire.WireNull()
	}
	return of(*v)
}

// wireOf is the record as the transport receives it.
func (r jsonRecord) wireOf() wire.WireValue {
	return wire.WireRowOf([]wire.WireField{
		{Key: "text", Val: wire.WireStr(r.text)}, {Key: `o"text`, Val: optional(r.otext, wire.WireStr)},
		{Key: "n", Val: wire.WireInt(r.n)}, {Key: "on", Val: optional(r.on, wire.WireInt)},
		{Key: "f", Val: wire.WireFloat(r.f)}, {Key: "of", Val: optional(r.of, wire.WireFloat)},
		{Key: "b", Val: wire.WireBool(r.b)}, {Key: "ob", Val: optional(r.ob, wire.WireBool)},
	})
}

// The text is, byte for byte, the one the transport binds for the same records.
func TestJSONRows(t *testing.T) {
	records := []jsonRecord{{text: ""}}
	for _, s := range []string{"plain", `"quoted" \ /`, "\n\r\t\b\f\x00\x1f\x7f", "日本 🎉 \u2028<&>", "bad \xff utf-8", "12345678901234567890.10", "2026-06-01 04:30:00.5", `{"a": [1, "x"]}`} {
		records = append(records, jsonRecord{text: s, otext: &s})
	}
	for _, n := range []int64{0, -1, 1<<53 + 1, math.MaxInt64, math.MinInt64} {
		records = append(records, jsonRecord{n: n, on: &n})
	}
	for _, f := range []float64{0, math.Copysign(0, -1), 1, -2.5, 0.1, 1e21, 1.5e300, 5e-324, 1 << 60, 9007199254740993} {
		records = append(records, jsonRecord{f: f, of: &f})
	}
	for _, b := range []bool{true, false} {
		records = append(records, jsonRecord{b: b, ob: &b})
	}
	for name, list := range map[string][]jsonRecord{"nil": nil, "empty": {}, "one": records[:1], "all": records} {
		items := make([]wire.WireValue, len(list))
		for i, r := range list {
			items[i] = r.wireOf()
		}
		for _, dialect := range []string{"sqlite", "mysql"} {
			want := leafParam(wire.WireListOf(items), dialect)
			if got := JSONRows(list, writeRecord); any(got) != want {
				t.Errorf("%s, %s:\n got %s\nwant %s", name, dialect, got, want)
			}
		}
	}
	if got := JSONRows([]jsonRecord{}, writeRecord); got != "[]" {
		t.Errorf("no records: got %s", got)
	}
	if got := JSONRows([]jsonRecord{{}, {}}, func(*JSONRow, *jsonRecord) {}); got != "[{},{}]" {
		t.Errorf("no fields: got %s", got)
	}
}
