package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"testing"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// The statement leaves' parts and caps, RunSQL, and the value leaves, on in-memory SQLite — the Go port of the same
// cases in `test/scp/leaves.test.ts`.

func usersDB(t *testing.T) (*sql.DB, context.Context) {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	db.SetMaxOpenConns(1)
	for _, s := range []string{
		"CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, age INTEGER, status TEXT)",
		"INSERT INTO users VALUES (7, 'a', 1, 'live'), (8, 'b', 2, 'live'), (9, 'c', 3, 'gone')",
	} {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
	t.Cleanup(func() { db.Close() })
	return db, BindLeafTransport(testCtxDB(db), "sqlite")
}

func item(skipped bool, sql string, param wire.WireValue) wire.WireValue {
	return wire.WireRowOf([]wire.WireField{{Key: "skipped", Val: wire.WireBool(skipped)}, {Key: "sql", Val: wire.WireStr(sql)}, {Key: "params", Val: wire.WireListOf([]wire.WireValue{param})}})
}

func part(lead, join string, items []wire.WireValue, tail string, tailParams []wire.WireValue, needed bool) wire.WireValue {
	return wire.WireRowOf([]wire.WireField{
		{Key: "lead", Val: wire.WireStr(lead)}, {Key: "join", Val: wire.WireStr(join)}, {Key: "items", Val: wire.WireListOf(items)},
		{Key: "tail", Val: wire.WireStr(tail)}, {Key: "tailParams", Val: wire.WireListOf(tailParams)}, {Key: "needed", Val: wire.WireBool(needed)},
	})
}

func record(parts []wire.WireValue, guard wire.WireValue) *wire.WireRow {
	ps := wire.WireNull()
	if parts != nil {
		ps = wire.WireListOf(parts)
	}
	row := wire.WireRowOfFields([]wire.WireField{{Key: "db", Val: wire.WireNull()}, {Key: "parts", Val: ps}, {Key: "guard", Val: guard}, {Key: "cast", Val: wire.WireNull()}})
	return &row
}

// @verifies GEN-15-01
func TestStatementPartsJoinInTextOrderAndBindParamsInTheOrderOfThatText(t *testing.T) {
	_, ctx := usersDB(t)
	set := part(" SET ", ", ", []wire.WireValue{item(false, "name = ?", wire.WireStr("n")), item(true, "status = ?", wire.WireNull()), item(false, "age = ?", wire.WireInt(5))}, " WHERE id >= ?", []wire.WireValue{wire.WireInt(8)}, true)
	live := part(" AND ", " AND ", []wire.WireValue{item(false, "status = ?", wire.WireStr("live"))}, "", nil, false)
	var written int64
	err := WithAmbientTransaction(ctx, func(txCtx context.Context) (err error) {
		written, err = writeSQL(txCtx, "UPDATE users", nil, "User.update", " AND ", 12, 0, record([]wire.WireValue{set, live}, wire.WireNull()))
		return err
	})
	if err != nil || written != 1 {
		t.Fatalf("written = %d (%v), want 1", written, err)
	}
	rows, err := executeSQL(ctx, "SELECT id FROM users WHERE name = 'n' AND age = 5 AND id = 8", nil, "", "", 0, 0, nil)
	if err != nil || len(rows) != 1 {
		t.Fatalf("updated rows = %v (%v), want 1", rows, err)
	}
}

// @verifies GEN-15-01
func TestStatementANeededPartWithNoItemLeftRunsNothing(t *testing.T) {
	_, ctx := usersDB(t)
	none := func() *wire.WireRow {
		return record([]wire.WireValue{part(" SET ", ", ", []wire.WireValue{item(true, "name = ?", wire.WireNull())}, "", nil, true)}, wire.WireNull())
	}
	err := WithAmbientTransaction(ctx, func(txCtx context.Context) error {
		n, err := writeSQL(txCtx, "UPDATE users", nil, "", "", 0, 0, none())
		if err != nil || n != 0 {
			t.Fatalf("WriteSQL = %d (%v), want 0", n, err)
		}
		rows, err := writeReturningSQL(txCtx, "UPDATE users", nil, nil, "", "", 0, 0, none())
		if err != nil || len(rows) != 0 {
			t.Fatalf("WriteReturningSQL = %v (%v), want none", rows, err)
		}
		rows, err = executeSQL(txCtx, "SELECT id FROM users", nil, "", "", 0, 0, none())
		if err != nil || len(rows) != 0 {
			t.Fatalf("ExecuteSQL = %v (%v), want none", rows, err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// @verifies GEN-10-01, LIMIT-1
func TestStatementAFindOverItsCapFailsWithTheFindError(t *testing.T) {
	_, ctx := usersDB(t)
	cap := func(limit int64) *wire.WireRow {
		return record(nil, wire.WireRowOf([]wire.WireField{{Key: "limit", Val: wire.WireInt(limit)}, {Key: "model", Val: wire.WireStr("users")}, {Key: "relation", Val: wire.WireStr("")}}))
	}
	_, err := executeSQL(ctx, "SELECT id FROM users", nil, "User.find", " WHERE ", 20, 0, cap(2))
	var le *LimitExceededError
	if !errors.As(err, &le) || le.Context != LimitContextFind || le.Limit != 2 || le.Model != "users" {
		t.Fatalf("err = %v, want the find cap of 2 on users", err)
	}
	// The text of the public version (leaf_transport_test.go@a93f47ca lines 342-344)
	if want := "Query limit exceeded: find() on users returned more than 2 records, but limit is 2. " +
		"This usually indicates a missing WHERE clause or an N+1 query pattern. Set a higher limit or use pagination."; le.Error() != want {
		t.Fatalf("message = %q, want %q", le.Error(), want)
	}
	if rows, err := executeSQL(ctx, "SELECT id FROM users", nil, "", "", 0, 0, cap(3)); err != nil || len(rows) != 3 {
		t.Fatalf("within the cap: %v (%v)", rows, err)
	}
}

// @verifies TX-9-1
func TestStatementRunSQLWritesOutsideATransactionAndReturnsTheNumberOfRows(t *testing.T) {
	_, ctx := usersDB(t)
	if n, err := RunSQL(ctx, "UPDATE users SET age = age + ?", []any{int64(10)}, nil); err != nil || n != 3 {
		t.Fatalf("RunSQL update = %d (%v), want 3", n, err)
	}
	if n, err := RunSQL(ctx, "SELECT id FROM users", nil, nil); err != nil || n != 3 {
		t.Fatalf("RunSQL select = %d (%v), want 3", n, err)
	}
}

// @verifies GEN-17, GEN-4
func TestValueLeavesFirstOneConcat(t *testing.T) {
	ctx := context.Background()
	if v, _ := First[int64](ctx, nil); v != nil {
		t.Fatalf("First(none) = %v, want nil", v)
	}
	if v, _ := First(ctx, []int64{1, 2}); *v != 1 {
		t.Fatalf("First = %v", *v)
	}
	if _, err := One[int64](ctx, nil); err == nil {
		t.Fatal("One(none) must fail")
	}
	if v, err := One(ctx, []int64{1}); err != nil || v != 1 {
		t.Fatalf("One = %v (%v)", v, err)
	}
	only := []int64{1}
	if got, _ := Concat(ctx, [][]int64{only}); len(got) != 1 || &got[0] != &only[0] {
		t.Fatalf("Concat(one list) must return that list")
	}
	if got, _ := Concat[int64](ctx, nil); got == nil || len(got) != 0 {
		t.Fatalf("Concat(none) = %v", got)
	}
	if got, _ := Concat(ctx, [][]int64{{1}, {}, {2}}); !slices.Equal(got, []int64{1, 2}) {
		t.Fatalf("Concat = %v", got)
	}
}

// @verifies CRUD-8, GEN-4
func TestValueLeavesBatchesCutRunsThenSplitEachInFirstSeenOrder(t *testing.T) {
	ctx := context.Background()
	got, _ := Batches(ctx, []string{"a", "b", "c", "d"}, []int64{0, 1, 0, 0}, 2)
	if want := `[{a [a]} {b [b]} {c [c d]}]`; fmt.Sprint(got) != want {
		t.Fatalf("Batches = %v, want %s", got, want)
	}
	got, _ = Batches(ctx, []string{"a", "b", "c", "d"}, []int64{0, 1, 0, 0}, 0)
	if want := `[{a [a c d]} {b [b]}]`; fmt.Sprint(got) != want {
		t.Fatalf("Batches of one run = %v, want %s", got, want)
	}
	// A negative number splits with its neighbours only.
	got, _ = Batches(ctx, []string{"a", "b", "c", "d"}, []int64{-1, -2, -1, -1}, 0)
	if want := `[{a [a]} {b [b]} {c [c d]}]`; fmt.Sprint(got) != want {
		t.Fatalf("Batches of negative numbers = %v, want %s", got, want)
	}
	if got, _ = Batches[string](ctx, nil, nil, 2); got == nil || len(got) != 0 {
		t.Fatalf("Batches of no row = %v", got)
	}
}

// @verifies GEN-4-1, COL-7, COL-7-01
func TestValueLeavesNowAndTheThreeDateTextForms(t *testing.T) {
	ctx := context.Background()
	if n, _ := Now(ctx); !regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$`).MatchString(n) {
		t.Fatalf("Now = %q", n)
	}
	// The local forms are of the time zone the code runs in: one zone ahead of UTC and one behind it, each with a time
	// whose local date is not its UTC date.
	saved := time.Local
	t.Cleanup(func() { time.Local = saved })
	for _, c := range []struct{ zone, text, utcDate, localDate, localTime string }{
		{"Asia/Tokyo", "2026-01-02T23:04:05.678Z", "2026-01-02", "2026-01-03", "2026-01-03 08:04:05.678"},
		{"America/Los_Angeles", "2026-01-02T03:04:05.678Z", "2026-01-02", "2026-01-01", "2026-01-01 19:04:05.678"},
	} {
		zone, err := time.LoadLocation(c.zone)
		if err != nil {
			t.Fatalf("LoadLocation(%s): %v", c.zone, err)
		}
		time.Local = zone
		for form, want := range map[string]string{"utcDate": c.utcDate, "localDate": c.localDate, "localTime": c.localTime} {
			if got, err := DateText(ctx, c.text, form); err != nil || got != want {
				t.Fatalf("%s: DateText(%s) = %q (%v), want %q", c.zone, form, got, err, want)
			}
		}
	}
	if _, err := DateText(ctx, "2026-01-02T23:04:05.678Z", "week"); err == nil {
		t.Fatal("an unknown form must fail")
	}
}

// @verifies COND-3
func TestValueLeavesPageCountRefusesANegativeOne(t *testing.T) {
	ctx := context.Background()
	for _, count := range []int64{0, 1 << 53} {
		if got, err := PageCount(ctx, "LIMIT", count); err != nil || got != count {
			t.Fatalf("PageCount(%d) = %d, %v", count, got, err)
		}
	}
	for _, clause := range []string{"LIMIT", "OFFSET"} {
		if _, err := PageCount(ctx, clause, -1); err == nil || err.Error() != clause+" must be a non-negative integer (got number)" {
			t.Fatalf("PageCount(%s, -1): %v", clause, err)
		}
	}
}

// @verifies COND-4
func TestValueLeavesLikeTextEscapesAndAddsTheWildcards(t *testing.T) {
	ctx := context.Background()
	for _, c := range []struct {
		text        string
		front, back bool
		want        string
	}{{`50%_a\b`, true, false, `%50\%\_a\\b`}, {"x", false, true, "x%"}, {"x", false, false, "x"}} {
		if got, _ := LikeText(ctx, c.text, c.front, c.back); got != c.want {
			t.Fatalf("LikeText(%q) = %q, want %q", c.text, got, c.want)
		}
	}
}

// @verifies GEN-12-3, GEN-12-4
func TestValueLeavesJsonTextLeavesOutTheFieldsNamedWhereTheyAreNull(t *testing.T) {
	card := func() BCParamObject {
		place := BCParamObject{{Name: "city", Value: "x"}, {Name: "zip", Value: nil}}
		return BCParamObject{{Name: "title", Value: "a"}, {Name: "phone", Value: nil}, {Name: "note", Value: nil}, {Name: "place", Value: place}, {Name: "on", Value: true}}
	}
	empty := BCParamObject{{Name: "place", Value: nil}}
	for _, c := range []struct {
		value      any
		omit, want string
	}{
		{card(), "phone,place,place.zip", `{"title":"a","note":null,"place":{"city":"x"},"on":true}`},
		{[]any{card(), empty}, "place,place.zip,phone,note", `[{"title":"a","place":{"city":"x"},"on":true},{}]`},
		{empty, "", `{"place":null}`},
		{`a "b"`, "", `"a \"b\""`},
	} {
		if got, err := JsonText(context.Background(), c.value, c.omit); err != nil || got != c.want {
			t.Errorf("JsonText(%q) = %s, %v, want %s", c.omit, got, err, c.want)
		}
	}
}

// A text for a DECIMAL column that writes no number fails, and one that does stays as it is.
// @verifies COL-4-02
func TestNumeralTakesATextThatWritesANumber(t *testing.T) {
	for _, text := range []string{"0", "-1", "+1.50", "1.", ".5", "1e3", "-1.5E-7", "123456789012345678901234567890.5"} {
		if got, err := Numeral(context.Background(), text); err != nil || got != text {
			t.Errorf("%q: got %q, %v", text, got, err)
		}
	}
	for _, text := range []string{"", " 1", "1 ", "1\n", "a", ".", "-", "e3", "1e", "1e+", "1.2.3", "1,5", "+-1", "0x10", "NaN", "Infinity", "١"} {
		if got, err := Numeral(context.Background(), text); err == nil {
			t.Errorf("%q: got %q", text, got)
		}
	}
}
