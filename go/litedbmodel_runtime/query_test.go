// The leaves of a read and its relations ([Query], [Distinct]) and the [Reader] of its rows.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"reflect"
	"strings"
	"testing"
	"time"
)

func readerOf(as castKind, v any) *Reader {
	return &Reader{cells: []cell{{v}}, pos: []int{0}, as: []castKind{as}, fields: []Field{{Name: "v"}}}
}

func TestAnIntegerIsReadWithoutLosingAnything(t *testing.T) {
	for _, c := range []struct {
		v     any
		want  int64
		state int
	}{
		{int64(7), 7, Value}, {1.0, 1, Value}, {-0x1p63, math.MinInt64, Value}, {float32(2), 2, Value}, {nil, 0, Null},
		{1.5, 0, WrongType}, {0x1p63, 0, WrongType}, {-0x1p64, 0, WrongType}, {math.NaN(), 0, WrongType}, {math.Inf(1), 0, WrongType}, {math.Inf(-1), 0, WrongType},
		{"7", 7, Value}, {[]byte("-12"), -12, Value}, {"x", 0, WrongType}, {"", 0, WrongType}, {"+7", 0, WrongType}, {"1.0", 0, WrongType}, {"9223372036854775808", 0, WrongType}, {true, 0, WrongType},
	} {
		if n, state := readerOf(castNone, c.v).Int(0); n != c.want || state != c.state {
			t.Errorf("%v: %d %d", c.v, n, state)
		}
	}
}

func TestANumberIsTheValueOfTheDatabase(t *testing.T) {
	for _, c := range []struct {
		v     any
		want  float64
		state int
	}{
		{1.5, 1.5, Value}, {float32(1.1), 1.1, Value}, {int64(3), 3, Value}, {math.Inf(1), math.Inf(1), Value}, {math.Inf(-1), math.Inf(-1), Value},
		{nil, 0, Null}, {"1.5", 0, WrongType},
	} {
		if f, state := readerOf(castNone, c.v).Float(0); f != c.want || state != c.state {
			t.Errorf("%v: %v %d", c.v, f, state)
		}
	}
	if f, state := readerOf(castNone, math.NaN()).Float(0); !math.IsNaN(f) || state != Value {
		t.Errorf("NaN: %v %d", f, state)
	}
}

func TestTheOtherTypesOfACell(t *testing.T) {
	at := time.Date(2026, 1, 2, 3, 4, 5, 600000000, time.UTC)
	for _, c := range []struct {
		as    castKind
		v     any
		want  string
		state int
	}{
		{castNone, "a", "a", Value}, {castNone, []byte("b"), "b", Value}, {castNone, at, "2026-01-02 03:04:05.6", Value}, {castNone, nil, "", Null},
		{castToText, int64(12), "12", Value}, {castToText, 0.5, "0.5", Value}, {castNone, int64(12), "", WrongType}, {castToText, true, "", WrongType},
	} {
		if s, state := readerOf(c.as, c.v).Text(0); s != c.want || state != c.state {
			t.Errorf("%v: %q %d", c.v, s, state)
		}
	}
	for _, c := range []struct {
		as    castKind
		v     any
		want  bool
		state int
	}{
		{castNone, true, true, Value}, {castToBool, int64(1), true, Value}, {castToBool, int64(0), false, Value}, {castToBool, nil, false, Null},
		{castToBool, int64(2), false, WrongType}, {castNone, int64(1), false, WrongType}, {castToBool, "1", false, WrongType},
	} {
		if b, state := readerOf(c.as, c.v).Bool(0); b != c.want || state != c.state {
			t.Errorf("%v: %v %d", c.v, b, state)
		}
	}
	for _, c := range []struct {
		v          any
		kind, text string
	}{{nil, "null", "null"}, {int64(1), "number", "1"}, {1.5, "number", "1.5"}, {true, "boolean", "true"}, {"x", "string", "x"}, {at, "string", "2026-01-02 03:04:05.6"}, {[]any{int64(1), nil}, "array", "[1,null]"}} {
		if kind, text := readerOf(castNone, c.v).Describe(0); kind != c.kind || text != c.text {
			t.Errorf("%v: %s %s", c.v, kind, text)
		}
	}
	if _, state := (&Reader{pos: []int{-1}}).Int(0); state != Missing {
		t.Errorf("a column that is not there: %d", state)
	}
}

type queried struct {
	id    int64
	title string
	state int
}

var queriedFields = []Field{{Name: "id", Kind: "int"}, {Name: "title", Kind: "string", Nullable: true}}

var errQueried = errors.New("not an integer")

func readQueried(r *Reader) (queried, error) {
	id, state := r.Int(0)
	if state != Value {
		return queried{}, errQueried
	}
	title, state := r.Text(1)
	return queried{id, title, state}, nil
}

func TestQueryFindsTheColumnsByName(t *testing.T) {
	_, ctx := openBoundT(t)
	for query, want := range map[string][]queried{
		"SELECT 'a' AS title, 7 AS id, 'x' AS other UNION ALL SELECT NULL, 8, 'y'": {{7, "a", Value}, {8, "", Null}},
		"SELECT 7 AS id":                         {{7, "", Missing}},
		"SELECT 7 AS id, 'a' AS title, 8 AS id":  {{8, "a", Value}},
		"SELECT 7 AS id, 'a' AS title WHERE 1=0": {},
	} {
		got, err := Query(ctx, query, nil, "", "", 0, 0, nil, queriedFields, readQueried)
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("%s: %v %v", query, got, err)
		}
	}
}

func TestQueryChecksTheCapBeforeTheRows(t *testing.T) {
	_, ctx := openBoundT(t)
	guard := &F__ExecOptions{Guard: &F__CapGuard{Limit: 1}}
	const query = "SELECT 'x' AS id UNION ALL SELECT 'y'"
	var limit *LimitExceededError
	if _, err := Query(ctx, query, nil, "", "", 0, 0, guard, queriedFields, readQueried); !errors.As(err, &limit) || limit.Count != 2 {
		t.Errorf("%v", err)
	}
	if _, err := Query(ctx, query, nil, "", "", 0, 0, nil, queriedFields, readQueried); err != errQueried {
		t.Errorf("the failure of a row is not returned as it is: %v", err)
	}
}

func TestQueryBindsWhatTheGeneratedCodeGives(t *testing.T) {
	_, ctx := openBoundT(t)
	name := "a"
	parts := []F__StatementPart{{Lead: " WHERE ", Join: " AND ", Items: []F__PartItem{{Skipped: true, Sql: "id = ?", Params: []any{int64(9)}}, {Sql: "title = ?", Params: []any{name}}}, Tail: " LIMIT ?", TailParams: []any{int64(5)}}}
	got, err := Query(ctx, "SELECT id, title FROM (SELECT ? AS id, 'a' AS title UNION ALL SELECT 2, 'b')", []any{int64(1)}, "", "", 0, 0, &F__ExecOptions{Parts: &parts}, queriedFields, readQueried)
	if err != nil || !reflect.DeepEqual(got, []queried{{1, "a", Value}}) {
		t.Errorf("%v %v", got, err)
	}
	record := BCParamObject{{Name: "id", Value: int64(1)}, {Name: "name", Value: nil}}
	for want, param := range map[string]any{"[1,-2]": []int64{1, -2}, `["a",null]`: []*string{&name, nil}, `[{"id":1,"name":null}]`: []any{record}, "[]": []int64{}} {
		got, err := Query(ctx, "SELECT 1 AS id, ? AS title", []any{param}, "", "", 0, 0, nil, queriedFields, readQueried)
		if err != nil || got[0].title != want {
			t.Errorf("%v: %v %v", param, got, err)
		}
	}
}

func TestAMiddlewareChangesTheRowsOfAQuery(t *testing.T) {
	db, ctx := openBoundT(t)
	_, err := WithMiddlewareScope(ctx, func(ctx context.Context) (struct{}, error) {
		RegisterMiddleware(ctx, &MiddlewareDescriptor{SQLRead: func(sql string, args []any, next SeamNext[Rows]) (Rows, error) {
			rows, err := next(sql, args)
			if err != nil {
				return rows, err
			}
			all := rows.Maps()
			all[0]["title"] = "changed"
			delete(all[1], "title")
			return NewRows(all)
		}})
		ctx = BindLeafTransport(testCtxDBCtx(ctx, db), "sqlite")
		got, err := Query(ctx, "SELECT 7 AS id, 'a' AS title UNION ALL SELECT 8, 'b'", nil, "", "", 0, 0, nil, queriedFields, readQueried)
		if err != nil || !reflect.DeepEqual(got, []queried{{7, "changed", Value}, {8, "", Missing}}) {
			t.Errorf("%v %v", got, err)
		}
		return struct{}{}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func refs[T any](list ...T) []*T {
	out := make([]*T, len(list))
	for i := range list {
		out[i] = &list[i]
	}
	return out
}

func TestDistinctLeavesOutNilAndWhatIsThere(t *testing.T) {
	ctx := context.Background()
	if got, _ := Distinct(ctx, append(refs[int64](2, 1, 2), nil)); !reflect.DeepEqual(got, []int64{2, 1}) {
		t.Errorf("%v", got)
	}
	if got, _ := Distinct(ctx, refs("b", "a", "b")); !reflect.DeepEqual(got, []string{"b", "a"}) {
		t.Errorf("%v", got)
	}
	type two = F__Pair[int64, string]
	if got, _ := Distinct(ctx, refs(two{1, "a"}, two{1, "b"}, two{1, "a"})); !reflect.DeepEqual(got, []two{{1, "a"}, {1, "b"}}) {
		t.Errorf("%v", got)
	}
	type three = F__Pair[int64, F__Pair[string, string]]
	if got, _ := Distinct(ctx, refs(three{1, F__Pair[string, string]{"a", "b c"}}, three{1, F__Pair[string, string]{"a b", "c"}}, three{1, F__Pair[string, string]{"a", "b c"}})); len(got) != 2 {
		t.Errorf("%v", got)
	}
}

func TestTuplesAreWrittenAsTheStatementTakesThem(t *testing.T) {
	ctx := context.Background()
	of := func(got string, _ error) string { return got }
	for want, got := range map[string]string{
		`[[1,2],[9007199254740993,-4]]`:    of(Tuples(ctx, []F__Pair[int64, int64]{{1, 2}, {9007199254740993, -4}})),
		`[["a\"b","2026-01-02 03:04:05"]]`: of(Tuples(ctx, []F__Pair[string, string]{{"a\"b", "2026-01-02 03:04:05"}})),
		`[[true,1.5],[false,2]]`:           of(Tuples(ctx, []F__Pair[bool, float64]{{true, 1.5}, {false, 2}})),
		`[[1,"x",3]]`:                      of(Tuples(ctx, []F__Pair[int64, F__Pair[string, int64]]{{1, F__Pair[string, int64]{"x", 3}}})),
		`[]`:                               of(Tuples[int64, int64](ctx, nil)),
	} {
		if got != want {
			t.Errorf("%s, want %s", got, want)
		}
	}
	two, three := make([]F__Pair[int64, int64], 1000), make([]F__Pair[int64, F__Pair[string, int64]], 1000)
	for name, write := range map[string]func(){"two": func() { _, _ = Tuples(ctx, two) }, "three": func() { _, _ = Tuples(ctx, three) }} {
		if n := testing.AllocsPerRun(10, write); n > 2 {
			t.Errorf("%v allocations for 1000 keys of %s", n, name)
		} else {
			t.Logf("%v allocations for 1000 keys of %s", n, name)
		}
	}
}

// paired is each parent with the children of its key, as [Related] finds them.
func paired[P, C, K any](parents []P, keys []*K, children []C, childKeys []*K) []F__Pair[P, []C] {
	of, cells := childrenByKey(children, childKeys), make([]keyCell, 0, 4)
	out := make([]F__Pair[P, []C], len(parents))
	for i, key := range keys {
		n := int32(-1)
		if key != nil {
			n = of.index.find(keyIDOf(keyCells(key, cells)))
		}
		out[i] = F__Pair[P, []C]{A: parents[i], B: of.of(n)}
	}
	return out
}

func TestEachParentHasTheChildrenOfItsKey(t *testing.T) {
	parents, keys := []string{"p1", "p2", "p3", "p4"}, append(refs[int64](1, 2), nil, refs[int64](1)[0])
	children, childKeys := []string{"a", "b", "c", "d"}, append(refs[int64](1, 9, 1), nil)
	many := paired(parents, keys, children, childKeys)
	if want := []F__Pair[string, []string]{{"p1", []string{"a", "c"}}, {"p2", []string{}}, {"p3", []string{}}, {"p4", []string{"a", "c"}}}; !reflect.DeepEqual(many, want) {
		t.Errorf("%v", many)
	}
	if grown := append(many[0].B, "x"); strings.Join(many[3].B, "") != "ac" || len(grown) != 3 {
		t.Errorf("growing one list changed another: %v", many)
	}
}

func TestTheAllocationsOfARelationDoNotGrowWithItsRows(t *testing.T) {
	of := func(n int) float64 {
		parents, parentKeys, childKeys := make([]string, n), make([]*int64, n), make([]*int64, 10*n)
		keys := make([]int64, 10*n)
		for i := range childKeys {
			keys[i] = int64(i % n)
			childKeys[i] = &keys[i]
		}
		copy(parentKeys, childKeys)
		children := make([]string, 10*n)
		// What the index takes grows with its size, not with the rows: only the keys are the same here.
		return testing.AllocsPerRun(10, func() {
			for i := range childKeys {
				keys[i] = int64(i % 8)
			}
			_ = paired(parents, parentKeys, children, childKeys)
		})
	}
	if few, many := of(100), of(1000); many > few {
		t.Errorf("%v for 1000 children, %v for 10000", few, many)
	}
}

func TestQueryReadsAPostgresArrayAndATimeLiveDB(t *testing.T) {
	db := openPhaseCPG(t)
	ctx := BindLeafTransport(testCtxDB(db), "postgres")
	type row struct {
		tags []string
		nums []*int64
		at   string
		real float64
	}
	fields := []Field{{Name: "tags", Kind: "list"}, {Name: "nums", Kind: "list", Nullable: true}, {Name: "at", Kind: "string"}, {Name: "real", Kind: "float"}}
	got, err := Query(ctx, "SELECT ARRAY['a', 'b,\"c'] AS tags, ARRAY[1, NULL] AS nums, TIMESTAMP '2026-01-02 03:04:05.6' AS at, 1.1::real AS real WHERE 7 = ANY(?::bigint[])", []any{[]int64{7}}, "", "", 0, 0, nil, fields, func(r *Reader) (row, error) {
		var out row
		n, _ := r.List(0)
		for i := range n {
			item := r.At(0, i)
			s, _ := item.Text(0)
			out.tags = append(out.tags, s)
		}
		n, _ = r.List(1)
		for i := range n {
			item := r.At(1, i)
			if v, state := item.Int(0); state == Value {
				out.nums = append(out.nums, &v)
			} else {
				out.nums = append(out.nums, nil)
			}
		}
		if _, state := r.Text(0); state != WrongType {
			t.Errorf("an array read as a text: %d", state)
		}
		if kind, text := r.Describe(0); kind != "array" || text != `["a","b,\"c"]` {
			t.Errorf("%s %s", kind, text)
		}
		out.at, _ = r.Text(2)
		out.real, _ = r.Float(3)
		return out, nil
	})
	if err != nil || len(got) != 1 {
		t.Fatalf("%v %v", got, err)
	}
	if r := got[0]; !reflect.DeepEqual(r.tags, []string{"a", `b,"c`}) || len(r.nums) != 2 || *r.nums[0] != 1 || r.nums[1] != nil || r.at != "2026-01-02 03:04:05.6" || r.real != 1.1 {
		t.Errorf("%+v", r)
	}
}

// @verifies COL-8, FR-011-01
func TestAListIsTheTextOfAJSONList_sqlite(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := BindLeafTransport(testCtxDB(db), "sqlite")
	element := func(r Reader) any {
		if s, state := r.Text(0); state == Value {
			return s
		}
		if n, state := r.Int(0); state == Value {
			return n
		}
		if f, state := r.Float(0); state == Value {
			return f
		}
		if b, state := r.Bool(0); state == Value {
			return b
		}
		return nil
	}
	for text, want := range map[string][]any{
		`["水", "a\"b", null]`:             {"水", `a"b`, nil},
		`[9223372036854775807, -0.25, 3]`: {int64(math.MaxInt64), -0.25, int64(3)},
		`[true, false]`:                   {true, false},
		`[]`:                              {},
		`null`:                            nil,
		`5`:                               nil,
		`{"a": 1}`:                        nil,
		`[1`:                              nil,
		`[1] 2`:                           nil,
		`abc`:                             nil,
	} {
		_, err := Query(ctx, "SELECT ? AS v", []any{text}, "", "", 0, 0, nil, []Field{{Name: "v", Kind: "list"}}, func(r *Reader) (int, error) {
			n, state := r.List(0)
			got := []any{}
			for i := range n {
				got = append(got, element(r.At(0, i)))
			}
			if want == nil {
				if kind, _ := r.Describe(0); state != WrongType || kind != "string" {
					t.Errorf("%s: read as %d %v, a %s", text, state, got, kind)
				}
			} else if state != Value || !reflect.DeepEqual(got, want) {
				t.Errorf("%s: read %d %#v, want %#v", text, state, got, want)
			}
			return 0, nil
		})
		if err != nil {
			t.Errorf("%s: %v", text, err)
		}
	}
}

// @verifies COL-8, FR-011-01
func TestAnElementOfANumericArrayIsANumberLive_postgres(t *testing.T) {
	ctx := BindLeafTransport(testCtxDB(openPhaseCPG(t)), "postgres")
	var got []any
	_, err := Query(ctx, "SELECT '{-0.25,NULL,3,NaN}'::numeric[] AS v, '{x}'::text[] AS t", nil, "", "", 0, 0, nil, []Field{{Name: "v", Kind: "list"}, {Name: "t", Kind: "list"}}, func(r *Reader) (int, error) {
		n, _ := r.List(0)
		for i := range n {
			item := r.At(0, i)
			f, state := item.Float(0)
			got = append(got, fmt.Sprint(f, state))
		}
		_, _ = r.List(1)
		item := r.At(1, 0)
		if _, state := item.Float(0); state != WrongType {
			t.Errorf("a text is read as a number: %d", state)
		}
		return 0, nil
	})
	if want := []any{fmt.Sprint(-0.25, Value), fmt.Sprint(0.0, Null), fmt.Sprint(3.0, Value), fmt.Sprint(math.NaN(), Value)}; err != nil || !reflect.DeepEqual(got, want) {
		t.Errorf("%v %v, want %v", got, err, want)
	}
}
