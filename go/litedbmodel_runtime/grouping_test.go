// Unit tests for the key identity of a relation (grouping.go, #141) — the Go twin of the Rust tests in
// `rust/litedbmodel_runtime/src/query.rs` and the TS SSoT `src/scp/grouping.ts`.

package litedbmodel_runtime

import (
	"context"
	"math"
	"reflect"
	"testing"
)

// different is how many keys these are.
func different[K any](keys ...K) int {
	out, _ := Distinct(context.Background(), refs(keys...))
	return len(out)
}

// @verifies REL-1
func TestAWholeFloatIsTheIntegerAndOnlyInItsRange(t *testing.T) {
	cell := func(f float64) keyCell { return keyCells(&f, nil)[0] }
	if one := (keyCell{kind: 1, num: 1}); cell(1) != one {
		t.Errorf("1.0 is %+v", cell(1))
	}
	if cell(-9007199254740992) != (keyCell{kind: 1, num: -9007199254740992}) {
		t.Error("-2^53 as float and as int must be one key")
	}
	// `int64(f)` out of range is implementation defined in Go, and a round-trip does not catch the boundary
	// (float64(MaxInt64) rounds up to 2^63).
	largest := int64(math.MaxInt64)
	if cell(0x1p63) == keyCells(&largest, nil)[0] {
		t.Error("2^63 shares a key with MaxInt64")
	}
	if n := different(1e30, 1e31, 1.5, 1e30); n != 3 {
		t.Errorf("%d keys, want 3", n)
	}
}

// The text of an integer is that integer in any key, and only in the form it prints as.
// @verifies REL-1
func TestATextKey(t *testing.T) {
	if n := different("1", "01", " 1", "-", "1"); n != 4 {
		t.Errorf("%d keys, want 4", n)
	}
	text, number := "7", int64(7)
	if !reflect.DeepEqual(keyCells(&text, nil), keyCells(&number, nil)) {
		t.Error("\"7\" and 7 are different keys")
	}
}

// The separator of a key of three values must not be a byte a text key can contain, and the kinds stay apart in it.
// @verifies REL-1
func TestAKeyOfThreeValues(t *testing.T) {
	type three = F__Pair[string, F__Pair[string, string]]
	of := func(a, b, c string) three { return three{a, F__Pair[string, string]{b, c}} }
	if n := different(of("a", "b c", "d"), of("a b", "c", "d"), of("a", "b", "c d")); n != 3 {
		t.Errorf("%d keys, want 3", n)
	}
	if keyIDOf(keyCells(&F__Pair[bool, F__Pair[int64, int64]]{true, F__Pair[int64, int64]{0, 0}}, nil)) == keyIDOf(keyCells(&F__Pair[string, F__Pair[int64, int64]]{"true", F__Pair[int64, int64]{0, 0}}, nil)) {
		t.Error("true and \"true\" are one key")
	}
}
