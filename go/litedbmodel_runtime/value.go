// litedbmodel v2 SCP — native numeric formatting for the runtime exec path (Go).
//
// The runtime is NATIVE-ONLY (#8): it carries NO `encoding/json`. The bigint-safe conformance value
// codec (`DecodeConformanceValue`/`EncodeConformanceJSON` — the only place a `json.Number` type is
// inspected) is RUNNER-side, in package `github.com/foo-ogawa/litedbmodel/go/v2/conformance`. This file
// keeps only the JSON-library-free numeric formatter the exec path needs (IN-list JSON param + emit
// payload rendering via `jsStringify`, relation key identity) — no encoding/json.

package litedbmodel_runtime

import (
	"math"
	"strconv"
)

// wholeInt64 is f as an int64 when it is a whole number inside int64's range. The range is tested
// DIRECTLY, never by round-tripping through `int64(f)`: that conversion is implementation-defined out of
// range, and the implementations disagree — arm64's `fcvtzs` SATURATES to MaxInt64, whose float64 rounds
// back up to 2^63, so `f == float64(int64(f))` holds for f = 2^63 there, while x86-64's `cvttsd2si` yields
// MinInt64 (#262). Both bounds are exactly representable as a float64; the upper one is EXCLUSIVE because
// `float64(MaxInt64)` rounds up to 2^63. The range test also excludes ±Inf and NaN. Same rule, same
// constants as rust `grouping.rs` and php `Grouping.php`.
func wholeInt64(f float64) (int64, bool) {
	const i64MinF = -9223372036854775808.0 // MinInt64, exact
	const i64SupF = 9223372036854775808.0  // 2^63, the first float64 past MaxInt64
	if f == math.Trunc(f) && f >= i64MinF && f < i64SupF {
		return int64(f), true
	}
	return 0, false
}

// encodeFloat renders a float64 as JSON matching JS: a whole value prints as an integer (no `.0`),
// any other value prints its shortest round-trip form. (better-sqlite3 integer columns and
// plain-number inputs are whole-valued floats here → plain integers, matching the corpus.)
func encodeFloat(f float64) string {
	if n, ok := wholeInt64(f); ok {
		return strconv.FormatInt(n, 10)
	}
	return strconv.FormatFloat(f, 'g', -1, 64)
}
