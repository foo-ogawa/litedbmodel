package litedbmodel_runtime

import (
	"math"
	"strings"
	"testing"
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

// Each value is written as JSON.stringify writes it, a whole float as an integer.
func TestJSONRows(t *testing.T) {
	record := func(text, n, f, b string) string {
		one := func(name, v, zero string) string {
			if v == "" {
				return `"` + name + `":` + zero
			}
			return `"` + name + `":` + v
		}
		opt := func(name, v string) string { return one(name, v, "null") }
		return "{" + strings.Join([]string{one("text", text, `""`), opt(`o\"text`, text), one("n", n, "0"), opt("on", n), one("f", f, "0"), opt("of", f), one("b", b, "false"), opt("ob", b)}, ",") + "}"
	}
	records, texts := []jsonRecord{{}}, []string{record("", "", "", "")}
	add := func(r jsonRecord, text string) { records, texts = append(records, r), append(texts, text) }
	for s, want := range map[string]string{
		"plain": `"plain"`, `"quoted" \ /`: `"\"quoted\" \\ /"`, "\n\r\t\b\f\x00\x1f\x7f": `"\n\r\t\b\f\u0000\u001f` + "\x7f\"",
		"日本 🎉 \u2028<&>": "\"日本 🎉 \u2028<&>\"", "bad \xff utf-8": "\"bad \ufffd utf-8\"", `{"a": [1, "x"]}`: `"{\"a\": [1, \"x\"]}"`,
	} {
		add(jsonRecord{text: s, otext: &s}, record(want, "", "", ""))
	}
	for n, want := range map[int64]string{0: "0", -1: "-1", 1<<53 + 1: "9007199254740993", math.MaxInt64: "9223372036854775807", math.MinInt64: "-9223372036854775808"} {
		add(jsonRecord{n: n, on: &n}, record("", want, "", ""))
	}
	for f, want := range map[float64]string{0: "0", 1: "1", -2.5: "-2.5", 0.1: "0.1", 1e21: "1e+21", 1.5e300: "1.5e+300", 5e-324: "5e-324", 1 << 60: "1152921504606846976"} {
		add(jsonRecord{f: f, of: &f}, record("", "", want, ""))
	}
	negative := math.Copysign(0, -1)
	add(jsonRecord{f: negative, of: &negative}, record("", "", "0", ""))
	for b, want := range map[bool]string{true: "true", false: "false"} {
		add(jsonRecord{b: b, ob: &b}, record("", "", "", want))
	}
	for i, r := range records {
		if got, want := JSONRows([]jsonRecord{r}, writeRecord), "["+texts[i]+"]"; got != want {
			t.Errorf("%+v:\n got %s\nwant %s", r, got, want)
		}
	}
	if got, want := JSONRows(records, writeRecord), "["+strings.Join(texts, ",")+"]"; got != want {
		t.Errorf("all:\n got %s\nwant %s", got, want)
	}
	for _, none := range [][]jsonRecord{nil, {}} {
		if got := JSONRows(none, writeRecord); got != "[]" {
			t.Errorf("no records: got %s", got)
		}
	}
	if got := JSONRows([]jsonRecord{{}, {}}, func(*JSONRow, *jsonRecord) {}); got != "[{},{}]" {
		t.Errorf("no fields: got %s", got)
	}
}

// A float for MySQL is a string.
func TestJSONRowsFloatText(t *testing.T) {
	write := func(w *JSONRow, v *float64) {
		w.FloatText("f", *v)
		w.OptFloatText("o", v)
		w.OptFloatText("n", nil)
	}
	// No JSON text holds these, and the statement fails.
	if got, want := JSONRows([]float64{math.NaN(), math.Inf(-1)}, func(w *JSONRow, v *float64) { w.FloatText("f", *v) }), `[{"f":NaN},{"f":-Inf}]`; got != want {
		t.Errorf("got %s, want %s", got, want)
	}
	if got, want := JSONRows([]float64{0.30000000000000004, 2}, write), `[{"f":"0.30000000000000004","o":"0.30000000000000004","n":null},{"f":"2","o":"2","n":null}]`; got != want {
		t.Errorf("got %s, want %s", got, want)
	}
}
