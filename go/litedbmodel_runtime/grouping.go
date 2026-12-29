// litedbmodel v2 SCP — the relation-grouping CORE (#141), Go port.
//
// The ONE implementation of relation key-identity + dedupe + parent grouping, behaviour-identical to
// the TS SSoT `src/scp/grouping.ts` (and the Rust twin `rust/litedbmodel_runtime/src/grouping.rs`). The
// `PluckKeys` / `GroupChildren` leaves (leaf_transport.go) run it on the wire rows as they are.
//
// Nothing here touches SQL or a driver: it is pure in-memory grouping over already-fetched rows.
// Ordered TUPLE keys are supported (composite keys), matching TS.

package litedbmodel_runtime

import (
	"math"
	"strconv"
	"strings"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// keySep separates the encoded cells of a 3+-column key. It is NUL, the same byte the TS `KEY_SEP` uses,
// and for the same reason: a SPACE (what this was) collides as soon as a text key contains one —
// ("a", "b c") and ("a b", "c") became the same key. The 1- and 2-column keys every relation actually
// uses are carried in [keyID]'s inline cells and never render.
// @implements REL-1
const keySep = "\x00"

// keyCell is ONE key column's value, comparable and allocation-free. A raw-driver consumer groups on the
// native value (`map[int64][]row`, a struct key for a composite one); rendering each cell to a string
// instead cost one allocation per row per level, which is what made a relation op lose to a raw driver.
// A Go string field is a header copy, so a text key costs nothing either.
//
// The layout is deliberately TIGHT — 32 bytes, not one field per kind. Go hashes a map key by its bytes,
// so a wide key costs more to hash than the short string it replaces, and a wider `keyCell` measured
// SLOWER on the 1,100-row level even while it was faster on the 11,100-row one. `num` carries an int
// directly and a float by its bit pattern (a whole float is normalized to the int, so a parent read as 1
// and a child FK read as 1.0 are one key); a bool rides as 0/1 in `num`.
// @implements REL-1
type keyCell struct {
	kind uint8 // 0 null/absent · 1 int · 2 float bits · 3 string · 4 bool
	num  int64
	s    string
}

// keyID is a key tuple usable as a map key. The 1- and 2-column arms are inline; a wider key encodes its
// cells into `more` (rare — no relation is keyed on three columns — and by the same rule as the inline
// arms, so the collapse semantics do not change with arity).
// @implements REL-1
type keyID struct {
	a, b keyCell
	more string
}

// keyIDOf is the key identity of the cells of a key.
func keyIDOf(cells []keyCell) (id keyID) {
	switch len(cells) {
	case 1:
		id.a = cells[0]
	case 2:
		id.a, id.b = cells[0], cells[1]
	default:
		var wide []string
		for _, c := range cells {
			wide = append(wide, strconv.Itoa(int(c.kind)), strconv.FormatInt(c.num, 10), c.s)
		}
		id.more = strings.Join(wide, keySep)
	}
	return id
}

// keyIndex numbers the distinct keys of a row set in first-seen order. A key of one or two integers — what
// a relation is keyed on — is looked up by those integers; every other key by its [keyID].
// @implements REL-1
type keyIndex struct {
	ints  map[[2]int64]int32
	other map[keyID]int32
	last  keyID // the previous key and its number: rows read in key order repeat it
	at    int32
	n     int32
}

// @implements REL-1
func newKeyIndex() *keyIndex { return &keyIndex{ints: map[[2]int64]int32{}, at: -1} }

// intKey is id as its integers, ok=false when a cell of it is not one. A 1-column key leaves the second 0:
// one index only ever holds keys of one width.
// @implements REL-1
func (id *keyID) intKey() ([2]int64, bool) {
	return [2]int64{id.a.num, id.b.num}, id.a.kind == 1 && id.b.kind <= 1 && id.more == ""
}

// find is the number of id, or -1.
// @implements REL-1
func (x *keyIndex) find(id keyID) int32 {
	if k, ok := id.intKey(); ok {
		if n, ok := x.ints[k]; ok {
			return n
		}
	} else if n, ok := x.other[id]; ok {
		return n
	}
	return -1
}

// add is the number of id, giving it the next one when it is new.
// @implements REL-1
func (x *keyIndex) add(id keyID) (n int32, isNew bool) {
	if x.at >= 0 && id == x.last {
		return x.at, false
	}
	if n = x.find(id); n < 0 {
		n, isNew = x.n, true
		x.n++
		if k, ok := id.intKey(); ok {
			x.ints[k] = n
		} else {
			if x.other == nil {
				x.other = map[keyID]int32{}
			}
			x.other[id] = n
		}
	}
	x.last, x.at = id, n
	return n, isNew
}

// keyCellOf projects a scalar wire cell to its comparable key value — no allocation, the shape a
// raw-driver consumer groups on. An integer and the same whole float are ONE key.
// @implements REL-1
func keyCellOf(cell *wire.WireValue) keyCell {
	if n, ok := cell.ReadInt(); ok {
		return keyCell{kind: 1, num: n}
	}
	if f, ok := cell.ReadFloat(); ok {
		// A fraction (±Inf and NaN too) keys by its bits.
		return keyCell{kind: 2, num: int64(math.Float64bits(f))}
	}
	if s, ok := cell.ReadString(); ok {
		return stringKeyCell(s)
	}
	if b, ok := cell.ReadBool(); ok {
		if b {
			return keyCell{kind: 4, num: 1}
		}
		return keyCell{kind: 4}
	}
	return keyCell{}
}

// stringKeyCell collapses a numeric string onto the int it renders as: `1` and `"1"` are ONE key. The
// rendering this replaces collapsed them (both `String(v)` to "1"), and a driver may hand a numeric column
// back as text, so the collapse is load-bearing. Only an EXACT round-trip collapses, so "01" and " 1" stay
// distinct strings.
// @implements REL-1
func stringKeyCell(t string) keyCell {
	if t != "" && (t[0] == '-' || (t[0] >= '0' && t[0] <= '9')) {
		if n, err := strconv.ParseInt(t, 10, 64); err == nil && strconv.FormatInt(n, 10) == t {
			return keyCell{kind: 1, num: n}
		}
	}
	return keyCell{kind: 3, s: t}
}
