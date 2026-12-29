package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

const (
	insertT     = "INSERT INTO t (id, name) VALUES (?, ?)"
	insertManyT = "INSERT INTO t (id, name) SELECT json_extract(value, '$.id'), json_extract(value, '$.name') FROM json_each(?)"
)

// recordOf is a record of a batch, as the generated code passes it.
func recordOf(id int64, name string) wire.WireValue {
	return wire.WireRowOf([]wire.WireField{{Key: "id", Val: wire.WireInt(id)}, {Key: "name", Val: wire.WireStr(name)}})
}

// namesOf are the names in t, in the order of the ids.
func namesOf(t *testing.T, db *sql.DB) string {
	t.Helper()
	var names string
	if err := db.QueryRow("SELECT coalesce(group_concat(name), '') FROM (SELECT name FROM t ORDER BY id)").Scan(&names); err != nil {
		t.Fatal(err)
	}
	return names
}

// hookOf is a method hook that does set before next.
func hookOf(set func(call *MethodCall)) MethodFn {
	return func(_ any, next MethodNext, args ...any) (any, error) {
		set(args[0].(*MethodCall))
		return next(args...)
	}
}

// written runs one write in a transaction with a hook of kind, and returns its failure and the names in t after it.
func written(t *testing.T, kind MethodKind, hook MethodFn, statement string, params []wire.WireValue, call string, declared *wire.WireRow) (names string, sent []string, failure error) {
	t.Helper()
	db := mwDB(t)
	defer db.Close()
	seen := methodScope(t, db, func(ctx context.Context) error {
		return WithAmbientTransaction(ctx, func(txCtx context.Context) error {
			_, failure = writeSQL(txCtx, statement, params, call, "", 0, 0, declared)
			return nil // the transaction commits whatever it wrote
		})
	}, MiddlewareConfig{Methods: map[MethodKind]MethodFn{kind: hook}})
	return namesOf(t, db), seen, failure
}

// A hook reads the values a create and a createMany write, and those it sets are the ones stored: one for every record, or
// one for each.
// @verifies GEN-13
func TestAMethodHookSetsTheValuesAWriteStores(t *testing.T) {
	one := []wire.WireValue{wire.WireInt(1), wire.WireStr("a")}
	many := []wire.WireValue{wire.WireListOf([]wire.WireValue{recordOf(1, "a"), recordOf(2, "b")})}
	for _, c := range []struct {
		title     string
		kind      MethodKind
		statement string
		params    []wire.WireValue
		call      string
		set       func(*MethodCall)
		want      string
	}{
		{"create", MethodCreate, insertT, one, "T.create:id,name;id=0,name=1", func(c *MethodCall) { c.Set("name", "x") }, "x"},
		{"createMany, one value", MethodCreateMany, insertManyT, many, "T.createMany:id,name;id=@,name=@", func(c *MethodCall) { c.Set("name", "x") }, "x,x"},
		{"createMany, one for each", MethodCreateMany, insertManyT, many, "T.createMany:id,name;id=@,name=@", func(c *MethodCall) {
			values, _ := c.Values("name")
			for i, v := range values {
				values[i] = v.(string) + "!"
			}
			c.Set("name", values...)
		}, "a!,b!"},
	} {
		names, _, err := written(t, c.kind, hookOf(c.set), c.statement, c.params, c.call, nil)
		if err != nil || names != c.want {
			t.Errorf("%s: %q, %v, want %q", c.title, names, err, c.want)
		}
	}
	if got := many[0].Items[0].Get("name").AsString(); got != "a" {
		t.Errorf("the records of the caller were changed: %q", got)
	}
}

// What a hook cannot set fails the operation, and nothing is sent, also when the hook does not call next.
// @verifies GEN-13
func TestWhatAMethodHookCannotSetFailsTheWrite(t *testing.T) {
	records := []wire.WireValue{wire.WireListOf([]wire.WireValue{recordOf(1, "a"), recordOf(2, "b"), recordOf(3, "c")})}
	one := []wire.WireValue{wire.WireInt(1), wire.WireStr("a")}
	for _, c := range []struct {
		title, call, statement string
		kind                   MethodKind
		params                 []wire.WireValue
		set                    func(*MethodCall)
		want                   string
	}{
		{"a column the statement does not write", "T.create:id,name,tenant_id;id=0,name=1", insertT, MethodCreate, one, func(c *MethodCall) { c.Set("tenant_id", 7) }, "cannot set tenant_id: the statement has no value of the column"},
		{"a value that is read only", "T.create:id,name;id!0,name=1", insertT, MethodCreate, one, func(c *MethodCall) { c.Set("id", 7) }, "cannot set id: the value is a key"},
		{"another number of values", "T.createMany:id,name;id=@,name=@", insertManyT, MethodCreateMany, records, func(c *MethodCall) { c.Set("name", "x", "y") }, "cannot set name: 2 values for 3 records"},
		{"the rows of a write that gives none", "T.create:id,name;id=0,name=1", insertT, MethodCreate, one, func(c *MethodCall) { c.SetRows(Rows{}) }, "gives back no rows"},
	} {
		for _, passed := range []bool{true, false} {
			hook := hookOf(c.set)
			if !passed {
				hook = func(_ any, _ MethodNext, args ...any) (any, error) { c.set(args[0].(*MethodCall)); return nil, nil }
			}
			names, sent, err := written(t, c.kind, hook, c.statement, c.params, c.call, nil)
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Errorf("%s (next called: %v): %v, want %q", c.title, passed, err, c.want)
			}
			if names != "" || containsSub(sent, "INSERT") {
				t.Errorf("%s (next called: %v): stored %q, sent %v", c.title, passed, names, sent)
			}
		}
	}
}

// partOf is a part of a statement: items of one param each, or skipped.
func partOf(lead, tail string, tailParams []wire.WireValue, items ...wire.WireValue) wire.WireValue {
	return wire.WireRowOf([]wire.WireField{
		{Key: "lead", Val: wire.WireStr(lead)}, {Key: "join", Val: wire.WireStr(", ")}, {Key: "items", Val: wire.WireListOf(items)},
		{Key: "tail", Val: wire.WireStr(tail)}, {Key: "tailParams", Val: wire.WireListOf(tailParams)}, {Key: "needed", Val: wire.WireBool(false)},
	})
}

func itemOf(skipped bool, text string, params ...wire.WireValue) wire.WireValue {
	return wire.WireRowOf([]wire.WireField{{Key: "skipped", Val: wire.WireBool(skipped)}, {Key: "sql", Val: wire.WireStr(text)}, {Key: "params", Val: wire.WireListOf(params)}})
}

// The places are counted through the parts of the statement, with what the call leaves out. A column it leaves out has no
// value to read or set.
// @verifies GEN-13, GEN-13-1
func TestAMethodHookSetsAValueInAPartOfTheStatement(t *testing.T) {
	declared := func(skipped bool) *wire.WireRow {
		row := wire.WireRowOfFields([]wire.WireField{{Key: "db", Val: wire.WireNull()}, {Key: "guard", Val: wire.WireNull()}, {Key: "cast", Val: wire.WireNull()}, {Key: "parts", Val: wire.WireListOf([]wire.WireValue{
			partOf("", ") VALUES (", nil, itemOf(skipped, "id"), itemOf(false, "name")),
			partOf("", ")", nil, itemOf(skipped, "?", wire.WireInt(5)), itemOf(false, "?", wire.WireStr("a"))),
		})}})
		return &row
	}
	for _, skipped := range []bool{false, true} {
		var id []any
		var has bool
		names, _, err := written(t, MethodCreate, hookOf(func(c *MethodCall) {
			id, has = c.Values("id")
			c.Set("name", "x")
		}), "INSERT INTO t (", nil, "T.create:id,name;id=0,name=1", declared(skipped))
		if err != nil || names != "x" || has == skipped || (!skipped && !reflect.DeepEqual(id, []any{int64(5)})) {
			t.Errorf("skipped %v: stored %q, id %v (%v), %v", skipped, names, id, has, err)
		}
	}
}

// On PostgreSQL a param of a batch is the list of a column's values. On MySQL the reads of the keys take the records too.
// @verifies GEN-13, CRUD-4-1
func TestAMethodHookSetsTheValuesOfABatchInEachDialect(t *testing.T) {
	list := func(items ...wire.WireValue) wire.WireValue { return wire.WireListOf(items) }
	call := methodCallOf(context.Background(), "T.updateMany:id,name;id!0,name=1")
	call.params = []wire.WireValue{list(wire.WireInt(1), wire.WireInt(2)), list(wire.WireStr("a"), wire.WireStr("b"))}
	call.Set("name", "x", nil)
	if values, ok := call.Values("name"); call.err != nil || !ok || !reflect.DeepEqual(values, []any{"x", nil}) {
		t.Errorf("an updateMany of PostgreSQL: %v (%v), %v", values, ok, call.err)
	}

	records := list(recordOf(1, "a"))
	call = methodCallOf(context.Background(), "T.createMany:id,name;id=@,name=@")
	call.params = []wire.WireValue{records, wire.WireInt(0)}
	call.Set("id", 9)
	keys := keysWithRecords(wire.WireRowOfFields([]wire.WireField{
		{Key: "before", Val: wire.WireNull()},
		{Key: "after", Val: wire.WireRowOf([]wire.WireField{{Key: "params", Val: list(records, wire.WireInt(0))}})},
	}), *call.records)
	params := keys.Get("after").Get("params").Items
	if got := params[0].Items[0].Get("id").AsInt(); got != 9 || params[1].AsInt() != 0 {
		t.Errorf("the read of the keys has id %d and %v", got, params[1])
	}
}

// A hook reads the rows of a find after next, and those it gives are what the caller gets; without next too. A count is a row.
// @verifies GEN-13
func TestAMethodHookReplacesTheRowsOfARead(t *testing.T) {
	rowsOf := func(rows ...map[string]any) Rows {
		made, err := NewRows(rows)
		if err != nil {
			t.Fatal(err)
		}
		return made
	}
	db := mwDB(t)
	defer db.Close()
	seedT(t, db, "a", "b")
	read := func(hook MethodFn, kind MethodKind) (names []string, count int64, sent []string) {
		sent = methodScope(t, db, func(ctx context.Context) error {
			if kind == MethodCount {
				rows, err := executeSQL(ctx, "SELECT COUNT(*) as count FROM t", nil, "T.count", " WHERE ", 31, 0, nil)
				if err == nil {
					count = rows[0].Get("count").AsInt()
				}
				return err
			}
			rows, err := selectT(ctx)
			for _, r := range rows {
				names = append(names, r.Get("name").AsString())
			}
			return err
		}, MiddlewareConfig{Methods: map[MethodKind]MethodFn{kind: hook}})
		return names, count, sent
	}

	masked, _, _ := read(func(_ any, next MethodNext, args ...any) (any, error) {
		n, err := next(args...)
		call := args[0].(*MethodCall)
		rows := call.Rows().Maps()
		for _, r := range rows {
			r["name"] = fmt.Sprintf("%v*", r["name"])
		}
		call.SetRows(rowsOf(rows...))
		return n, err
	}, MethodFind)
	if !slices.Equal(masked, []string{"a*", "b*"}) {
		t.Errorf("masked rows: %v", masked)
	}
	kept, _, sent := read(func(_ any, _ MethodNext, args ...any) (any, error) {
		args[0].(*MethodCall).SetRows(rowsOf(map[string]any{"id": int64(9), "name": "kept"}))
		return nil, nil
	}, MethodFind)
	if !slices.Equal(kept, []string{"kept"}) || len(sent) != 0 {
		t.Errorf("rows given without next: %v, sent %v", kept, sent)
	}
	_, count, _ := read(func(_ any, next MethodNext, args ...any) (any, error) {
		n, err := next(args...)
		args[0].(*MethodCall).SetRows(rowsOf(map[string]any{"count": int64(40)}))
		return n, err
	}, MethodCount)
	if count != 40 {
		t.Errorf("count: %d", count)
	}
}

// The rows a query hook returns are those of the read, of a generated method and of RawQuery alike: next yields them.
// @verifies GEN-13, RAW-2
func TestTheRowsAQueryHookReturnsAreTheResult(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	seedT(t, db, "a", "b")
	var found []wire.WireValue
	var raw []map[string]any
	methodScope(t, db, func(ctx context.Context) error {
		var err error
		if found, err = selectT(ctx); err != nil {
			return err
		}
		bound, err := leafBindingOf(ctx)
		if err == nil {
			raw, err = RawQuery(bound.exec, "SELECT id, name FROM t ORDER BY id", nil)
		}
		return err
	}, MiddlewareConfig{Methods: map[MethodKind]MethodFn{MethodQuery: func(_ any, next MethodNext, args ...any) (any, error) {
		out, err := next(args...)
		if err != nil {
			return nil, err
		}
		return NewRows(out.(Rows).Maps()[1:])
	}}})
	if len(found) != 1 || found[0].Get("name").AsString() != "b" || len(raw) != 1 || raw[0]["name"] != "b" {
		t.Errorf("rows: %v / %v", found, raw)
	}
}

// A middleware is taken off by the function its registration returned, or with all of them; the other hooks go on. A scope that
// starts without the middlewares of the process has only its own.
// @verifies GEN-13, MW-2, FR-034-06
func TestAMiddlewareIsTakenOffAloneOrWithAll_sqlite(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	defer ClearMiddlewares()
	var ran []string
	named := func(name string) *MiddlewareDescriptor {
		return NewMiddleware(MiddlewareConfig{Execute: func(_ any, next ExecNext, sql string, args []any) (any, error) {
			ran = append(ran, name)
			return next(sql, args)
		}}).Descriptor()
	}
	read := func(ctx context.Context) string {
		ran = nil
		exec := testCtxDBCtx(ctx, db)
		defer exec.closeScope()
		if _, err := RawQuery(exec, "SELECT 1", nil); err != nil {
			t.Fatal(err)
		}
		return strings.Join(ran, ",")
	}
	ctx := context.Background()
	offA := RegisterMiddleware(ctx, named("a"))
	RegisterMiddleware(ctx, named("b"))
	if got := read(ctx); got != "a,b" {
		t.Fatalf("both: %q", got)
	}
	empty, err := WithEmptyMiddlewareScope(ctx, func(scope context.Context) (string, error) {
		none := read(scope)
		RegisterMiddleware(scope, named("own"))
		return none + "|" + read(scope), nil
	})
	if err != nil || empty != "|own" {
		t.Errorf("a scope without the middlewares of the process: %q, %v", empty, err)
	}
	offA()
	if got := read(ctx); got != "b" {
		t.Errorf("without a: %q", got)
	}
	ClearMiddlewares()
	if got := read(ctx); got != "" {
		t.Errorf("without all: %q", got)
	}
}
