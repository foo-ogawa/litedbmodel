// Package wire holds a cell and a row of a statement as the runtime passes them on: to a middleware, which sees them as
// Rows, and to the text of a JSON param.
package wire

type WireValue struct {
	kind    uint8
	str     string
	i64v    int64
	f64v    float64
	bl      bool
	Entries []WireField
	Items   []WireValue
}

type WireField struct {
	Key string
	Val WireValue
}
type WireRow struct {
	entries []WireField
}

const (
	wireNull  uint8 = 0
	wireStr   uint8 = 1
	wireInt   uint8 = 2
	wireFloat uint8 = 6
	wireBool  uint8 = 3
	wireRow   uint8 = 4
	wireList  uint8 = 5
)

func WireStr(s string) WireValue                 { return WireValue{kind: wireStr, str: s} }
func WireInt(n int64) WireValue                  { return WireValue{kind: wireInt, i64v: n} }
func WireFloat(f float64) WireValue              { return WireValue{kind: wireFloat, f64v: f} }
func WireBool(b bool) WireValue                  { return WireValue{kind: wireBool, bl: b} }
func WireNull() WireValue                        { return WireValue{kind: wireNull} }
func WireRowOf(fields []WireField) WireValue     { return WireValue{kind: wireRow, Entries: fields} }
func WireListOf(items []WireValue) WireValue     { return WireValue{kind: wireList, Items: items} }
func WireRowOfFields(fields []WireField) WireRow { return WireRow{entries: fields} }

// IsNull — is this the wire null value?
func (w WireValue) IsNull() bool               { return w.kind == wireNull }
func (w WireValue) AsString() string           { return w.str }
func (w WireValue) AsInt() int64               { return w.i64v }
func (w WireValue) AsFloat() float64           { return w.f64v }
func (w WireValue) AsBool() bool               { return w.bl }
func (w WireValue) IsFloat() bool              { return w.kind == wireFloat }
func (w WireValue) IsRow() bool                { return w.kind == wireRow }
func (w WireValue) IsList() bool               { return w.kind == wireList }
func (w WireValue) ReadBool() (bool, bool)     { return w.bl, w.kind == wireBool }
func (w WireValue) ReadString() (string, bool) { return w.str, w.kind == wireStr }
func (w WireValue) ReadInt() (int64, bool) {
	if w.kind == wireFloat {
		return int64(w.f64v), w.f64v >= -0x1p63 && w.f64v < 0x1p63 && float64(int64(w.f64v)) == w.f64v
	}
	return w.i64v, w.kind == wireInt
}
func (w WireValue) ReadFloat() (float64, bool) {
	if w.kind == wireInt {
		return float64(w.i64v), true
	}
	return w.f64v, w.kind == wireFloat
}
func (r WireRow) Entries() []WireField     { return r.entries }
func (r WireRow) Get(key string) WireValue { v, _ := r.Lookup(key); return v }

// Lookup is the value of key; of two fields of one name the later one.
func (r WireRow) Lookup(key string) (WireValue, bool) {
	for i := len(r.entries) - 1; i >= 0; i-- {
		if r.entries[i].Key == key {
			return r.entries[i].Val, true
		}
	}
	return WireNull(), false
}

// FieldAt is [WireRow.Lookup]. hint is where the row before had the field, -1 before the first row.
func (w *WireValue) FieldAt(key string, hint *int) *WireValue {
	if *hint >= 0 && *hint < len(w.Entries) && w.Entries[*hint].Key == key {
		return &w.Entries[*hint].Val
	}
	for i := len(w.Entries) - 1; i >= 0; i-- {
		if w.Entries[i].Key == key {
			*hint = i
			return &w.Entries[i].Val
		}
	}
	return nil
}
func (w WireValue) Get(key string) WireValue { return WireRowOfFields(w.Entries).Get(key) }
