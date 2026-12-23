package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

// openItems is a SQLite file with three items, and the context the statement functions run on. One connection:
// a statement that does not give it back leaves the next one waiting.
func openItems(t *testing.T) (*sql.DB, context.Context) {
	t.Helper()
	db, err := OpenSqlite(filepath.Join(t.TempDir(), "items.db"), SqliteOptions{MaxOpenConns: 1})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseDBStmtCache(db); _ = db.Close() })
	for _, stmt := range []string{
		"CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, price NUMERIC(10,2), sold BOOLEAN, qty INT CHECK (qty >= 0))",
		"CREATE TABLE part (id INTEGER PRIMARY KEY, item_id INT REFERENCES item(id))",
		"INSERT INTO item VALUES (1, 'a', 12.50, 1, 3), (2, 'b', 28.00, 0, 4), (3, 'c', NULL, NULL, NULL)",
	} {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	return db, BindLeafTransport(ContextForDBCtx(ctx, db), "sqlite")
}

const itemsSQL = "SELECT id, name FROM item ORDER BY id"

var itemCols = []string{"id", "name"}

// names reads the items of a statement as "id name".
func names(ctx context.Context, opts *Options, sql string, args ...any) (out []string, err error) {
	for row, err := range Query(ctx, opts, sql, itemCols, args...) {
		if err != nil {
			return out, err
		}
		id, err := row.Int(0, "Item", "id")
		if err != nil {
			return out, err
		}
		name, err := row.Text(1, "Item", "name")
		if err != nil {
			return out, err
		}
		out = append(out, fmt.Sprint(id, " ", name))
	}
	return out, nil
}

func wantNames(t *testing.T, label string, got []string, err error, want ...string) {
	t.Helper()
	if err != nil || fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("%s: got %q %v, want %q", label, got, err, want)
	}
}

func TestQuery(t *testing.T) {
	_, ctx := openItems(t)
	got, err := names(ctx, nil, itemsSQL)
	wantNames(t, "all", got, err, "1 a", "2 b", "3 c")
	got, err = names(ctx, nil, "SELECT id, name FROM item WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id", []int64{3, 1})
	wantNames(t, "a list", got, err, "1 a", "3 c")
	got, err = names(ctx, nil, itemsSQL+" LIMIT ?", 2.0)
	wantNames(t, "a whole float", got, err, "1 a", "2 b")
	got, err = names(ctx, &Options{ByName: true}, "SELECT name, qty, id, id + 10 AS id FROM item WHERE id = ?", int64(1))
	wantNames(t, "by name", got, err, "1 a")
	if _, err = names(ctx, nil, "SELECT id, name FROM nowhere"); SqlFailureOf(err) == nil {
		t.Errorf("a statement that fails: got %v", err)
	}
	if _, err = names(ctx, &Options{DB: "other"}, itemsSQL); err == nil || !strings.Contains(err.Error(), "'other'") {
		t.Errorf("a named database without a registry: got %v", err)
	}
	if _, err = names(context.Background(), nil, itemsSQL); err == nil || !strings.Contains(err.Error(), "BindLeafTransport") {
		t.Errorf("a context that is not bound: got %v", err)
	}
}

func mustMemory(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func TestQueryReadsSqliteNumbersAndBooleans(t *testing.T) {
	_, ctx := openItems(t)
	var got []string
	for row, err := range Query(ctx, nil, "SELECT price, sold FROM item ORDER BY id", []string{"price", "sold"}) {
		if err != nil {
			t.Fatal(err)
		}
		price, err := deref(row.OptNumberText(0, "Item", "price"))
		if err != nil {
			t.Fatal(err)
		}
		sold, err := deref(row.OptBoolFromInt(1, "Item", "sold"))
		if err != nil {
			t.Fatal(err)
		}
		got = append(got, fmt.Sprint(price, " ", sold))
	}
	if want := []string{"12.5 true", "28 false", "<nil> <nil>"}; !reflect.DeepEqual(got, want) {
		t.Errorf("got %q, want %q", got, want)
	}
}

func TestQueryRowAndQueryOne(t *testing.T) {
	db, ctx := openItems(t)
	const byID = "SELECT id, name FROM item WHERE id >= ? ORDER BY id"
	row, err := QueryRow(ctx, nil, byID, itemCols, int64(3))
	if err != nil || row == nil {
		t.Fatal(row, err)
	}
	if name, err := row.Text(1, "Item", "name"); name != "c" || err != nil {
		t.Errorf("the row after its statement: got %q %v", name, err)
	}
	if _, err := row.Int(1, "Item", "name"); err == nil || !strings.HasPrefix(err.Error(), "TYPE_MISMATCH") {
		t.Errorf("a mismatch after the statement: got %v", err)
	}
	for _, c := range []struct {
		from           int64
		atMost, exact1 string
	}{
		{4, "", "OP_FAILED: expected 1 row, got none (the row may have been written)"},
		{3, "", ""},
		{2, "OP_FAILED: expected at most 1 row, got more", "OP_FAILED: expected 1 row, got more"},
	} {
		row, err := QueryRow(ctx, nil, byID, itemCols, c.from)
		if fmt.Sprint(err) != orNil(c.atMost) || (row != nil) != (c.from == 3) {
			t.Errorf("QueryRow from %d: got %v %v", c.from, row, err)
		}
		row, err = QueryOne(ctx, nil, byID, itemCols, c.from)
		if fmt.Sprint(err) != orNil(c.exact1) || (row != nil) != (c.from == 3) {
			t.Errorf("QueryOne from %d: got %v %v", c.from, row, err)
		}
		var be *wire.BehaviorError
		if c.exact1 != "" && !errors.As(err, &be) {
			t.Errorf("the failure is a %T", err)
		}
	}
	// A date stays the text of its column type after the statement has ended.
	if _, err := db.Exec("CREATE TABLE day (d DATE); INSERT INTO day VALUES ('2026-06-01')"); err != nil {
		t.Fatal(err)
	}
	if row, err = QueryRow(ctx, nil, "SELECT d FROM day", []string{"d"}); err != nil {
		t.Fatal(err)
	}
	if d, err := row.Text(0, "Day", "d"); d != "2026-06-01" || err != nil {
		t.Errorf("a date: got %q %v", d, err)
	}
	// The failure of the statement comes before the number of rows.
	_, err = QueryRow(ctx, nil, "SELECT id, name FROM item WHERE id < 3 OR abs(-9223372036854775807 - 1) = id ORDER BY +id", itemCols)
	if SqlFailureOf(err) == nil {
		t.Errorf("a statement that fails after two rows: got %v", err)
	}
}

func orNil(message string) string {
	if message == "" {
		return "<nil>"
	}
	return message
}

func TestExec(t *testing.T) {
	_, ctx := openItems(t)
	inTx(t, ctx, func(ctx context.Context) {
		info, err := Exec(ctx, nil, "INSERT INTO item (name, qty) VALUES (?, ?)", "d", int64(1))
		if want := (RunInfo{Changes: 1, LastInsertRowid: 4}); err != nil || info != want {
			t.Errorf("got %+v %v, want %+v", info, err, want)
		}
		row, err := QueryOne(ctx, &Options{Write: true}, "INSERT INTO item (name) VALUES (?) RETURNING id, name", itemCols, "e")
		if err != nil {
			t.Fatal(err)
		}
		if id, err := row.Int(0, "Item", "id"); id != 5 || err != nil {
			t.Errorf("RETURNING: got %d %v", id, err)
		}
	})
}

// @verifies FR-402
func TestSqlFailureOfSqlite(t *testing.T) {
	_, ctx := openItems(t)
	for stmt, want := range map[string]string{
		"INSERT INTO item (id, name) VALUES (1, 'z')":   "constraint_violation unique",
		"INSERT INTO item (name) VALUES ('a')":          "constraint_violation unique",
		"INSERT INTO item (name) VALUES (NULL)":         "constraint_violation not_null",
		"INSERT INTO item (name, qty) VALUES ('q', -1)": "constraint_violation check",
		"INSERT INTO part (item_id) VALUES (99)":        "foreign_key_violation foreign_key",
		"INSERT INTO nowhere VALUES (1)":                "driver_error ",
	} {
		err := WithAmbientTransaction(ctx, func(tx context.Context) error { _, err := Exec(tx, nil, stmt); return err })
		if f := SqlFailureOf(fmt.Errorf("wrapped: %w", err)); f == nil || fmt.Sprintf("%s %s", f.Kind, f.Constraint) != want {
			t.Errorf("%s: got %+v, want %s", stmt, f, want)
		}
	}
	for _, err := range []error{nil, errors.New("x"), wrongCount("y")} {
		if f := SqlFailureOf(err); f != nil {
			t.Errorf("%v is not a SQL failure: got %+v", err, f)
		}
	}
}

// The optional conditions of the two entries — the statement functions and the wire plane's [ExecuteSQL] — make one
// statement.
func TestDynamicWhere(t *testing.T) {
	db := mustMemory(t)
	if _, err := db.Exec("CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO item VALUES (1, 'a'), (2, 'b'), (3, 'c')"); err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	var seen []string
	goCtx := middlewareScope()
	RegisterMiddleware(goCtx, &MiddlewareDescriptor{SQLRead: func(sql string, args []any, next SeamNext[[]wire.WireValue]) ([]wire.WireValue, error) {
		seen = append(seen, fmt.Sprint(sql, args))
		return next(sql, args)
	}})
	ctx := BindLeafTransport(ContextForDBCtx(goCtx, db), "sqlite")
	for _, skip := range [][2]bool{{false, false}, {true, false}, {false, true}, {true, true}} {
		seen = nil
		got, err := names(ctx, &Options{Where: &DynamicWhere{
			Predicates: []Predicate{{Skip: skip[0], SQL: "id > ?", Args: []any{int64(1)}}, {Skip: skip[1], SQL: "name <> ?", Args: []any{"c"}}},
			Lead:       "AND", Tail: " ORDER BY id LIMIT ?", TailArgs: []any{int64(9)},
		}}, "SELECT id, name FROM item WHERE id < ?", int64(10))
		if err != nil {
			t.Fatal(err)
		}
		frag := func(skip bool, sql string, arg wire.WireValue) wire.WireValue {
			return wire.WireRowOf([]wire.WireField{{Key: "skipped", Val: wire.WireBool(skip)}, {Key: "sql", Val: wire.WireStr(sql)}, {Key: "params", Val: wire.WireListOf([]wire.WireValue{arg})}})
		}
		plan := planRow([]wire.WireValue{frag(skip[0], "id > ?", wire.WireInt(1)), frag(skip[1], "name <> ?", wire.WireStr("c"))}, "AND", " ORDER BY id LIMIT ?", []wire.WireValue{wire.WireInt(9)})
		out, err := ExecuteSQL(ctx, leafPayload(port("params", wire.WireListOf([]wire.WireValue{wire.WireInt(10)})), port("sql", wire.WireStr("SELECT id, name FROM item WHERE id < ?")),
			optsPort(wire.WireNull(), wire.WireNull(), plan, wire.WireNull())))
		if err != nil {
			t.Fatal(err)
		}
		if len(seen) != 2 || seen[0] != seen[1] || len(got) != out.AsList().Got.Len() {
			t.Errorf("skip %v: %q, rows %q and %d", skip, seen, got, out.AsList().Got.Len())
		}
	}
}

func TestQueryLimit(t *testing.T) {
	_, ctx := openItems(t)
	_, err := names(ctx, &Options{Limit: &RelationCap{Limit: 2, Model: "item", Relation: "items"}}, itemsSQL)
	var exceeded *LimitExceededError
	if want := (LimitExceededError{Limit: 2, Count: 3, Context: LimitContextRelation, Model: "item", Relation: "items"}); !errors.As(err, &exceeded) || *exceeded != want {
		t.Errorf("got %+v", err)
	}
	got, err := names(ctx, &Options{Limit: &RelationCap{Limit: 3}}, itemsSQL)
	wantNames(t, "within the limit", got, err, "1 a", "2 b", "3 c")
	// A limit that is exceeded is reported before a row that does not have its type.
	_, err = names(ctx, &Options{Limit: &RelationCap{Limit: 2}}, "SELECT name AS id, name FROM item")
	if !errors.As(err, &exceeded) || exceeded.Count != 3 {
		t.Errorf("limit and mismatch: got %v", err)
	}
	if _, err = names(ctx, nil, "SELECT name AS id, name FROM item"); err == nil || !strings.HasPrefix(err.Error(), "TYPE_MISMATCH: node 'Item': id") {
		t.Errorf("mismatch: got %v", err)
	}
}

// A middleware answers with its own rows: their columns may be in another order, and there may be more of them.
func TestQueryThroughMiddleware(t *testing.T) {
	db, _ := openItems(t)
	goCtx, cancel := context.WithTimeout(middlewareScope(), 10*time.Second)
	defer cancel()
	ctx := BindLeafTransport(ContextForDBCtx(goCtx, db), "sqlite")
	got, err := names(ctx, nil, itemsSQL)
	wantNames(t, "before", got, err, "1 a", "2 b", "3 c")
	var writes int
	remove := RegisterMiddleware(goCtx, &MiddlewareDescriptor{
		SQLRead: func(sql string, args []any, next SeamNext[[]wire.WireValue]) ([]wire.WireValue, error) {
			rows, err := next(sql, args)
			for i := range rows {
				e := rows[i].Entries
				rows[i] = wire.WireRowOf([]wire.WireField{{Key: "extra", Val: wire.WireInt(0)}, e[1], e[0]})
			}
			return rows, err
		},
		SQLWrite: func(sql string, args []any, next SeamNext[RunInfo]) (RunInfo, error) {
			writes++
			return next(sql, args)
		},
	})
	got, err = names(ctx, nil, itemsSQL)
	wantNames(t, "reordered", got, err, "1 a", "2 b", "3 c")
	if _, err := QueryRow(ctx, nil, itemsSQL, itemCols); fmt.Sprint(err) != "OP_FAILED: expected at most 1 row, got more" {
		t.Errorf("QueryRow: got %v", err)
	}
	inTx(t, ctx, func(ctx context.Context) {
		writes = 0 // without the BEGIN
		if info, err := Exec(ctx, nil, "UPDATE item SET qty = 1"); err != nil || info.Changes != 3 || writes != 1 {
			t.Errorf("Exec: got %+v %v, seen %d", info, err, writes)
		}
		remove()
		if _, err := Exec(ctx, nil, "UPDATE item SET qty = 2"); err != nil || writes != 1 {
			t.Errorf("after it is removed: %v, seen %d", err, writes)
		}
	})
}

// stopHalfway leaves the loop over a statement's rows in every way there is.
var stopHalfway = map[string]func(ctx context.Context, sql string, cols []string) error{
	"break": func(ctx context.Context, sql string, cols []string) error {
		for _, err := range Query(ctx, nil, sql, cols) {
			if err != nil {
				return err
			}
			break
		}
		return nil
	},
	"return": func(ctx context.Context, sql string, cols []string) error {
		for _, err := range Query(ctx, nil, sql, cols) {
			return err
		}
		return errors.New("no row")
	},
	"panic": func(ctx context.Context, sql string, cols []string) (err error) {
		defer func() {
			if r := recover(); r != "stop" {
				err = fmt.Errorf("recovered %v", r)
			}
		}()
		for range Query(ctx, nil, sql, cols) {
			panic("stop")
		}
		return errors.New("no row")
	},
	"mismatch": func(ctx context.Context, sql string, cols []string) error {
		for row, err := range Query(ctx, nil, sql, cols) {
			if err != nil {
				return err
			}
			if _, err := row.Bool(0, "Item", "id"); err == nil {
				return errors.New("no mismatch")
			}
			return nil
		}
		return errors.New("no row")
	},
	"more than one": func(ctx context.Context, sql string, cols []string) error {
		if _, err := QueryRow(ctx, nil, sql, cols); fmt.Sprint(err) != "OP_FAILED: expected at most 1 row, got more" {
			return fmt.Errorf("got %v", err)
		}
		return nil
	},
}

func TestQueryStoppedHalfwayGivesTheConnectionBack(t *testing.T) {
	db, ctx := openItems(t)
	for name, stop := range stopHalfway {
		if err := stop(ctx, itemsSQL, itemCols); err != nil {
			t.Errorf("%s: %v", name, err)
		}
		if n := db.Stats().InUse; n != 0 {
			t.Fatalf("%s: %d connections in use", name, n)
		}
		err := WithAmbientTransaction(ctx, func(tx context.Context) error {
			if err := stop(tx, itemsSQL, itemCols); err != nil {
				return err
			}
			got, err := names(tx, nil, itemsSQL)
			wantNames(t, name+", the next statement", got, err, "1 a", "2 b", "3 c")
			return nil
		})
		if err != nil {
			t.Errorf("%s in a transaction: %v", name, err)
		}
		if n := db.Stats().InUse; n != 0 {
			t.Fatalf("%s in a transaction: %d connections in use", name, n)
		}
	}
}

// A statement of a transaction holds the connection until its rows are closed; one whose context ends while it waits
// fails alone. [Execute] has received its rows when it returns, so its loop may start another statement.
func TestTransactionTakesOneStatementAtATime(t *testing.T) {
	_, ctx := openItems(t)
	var leaked context.Context
	err := WithAmbientTransaction(ctx, func(tx context.Context) error {
		leaked = tx
		for range Query(tx, nil, itemsSQL, itemCols) {
			waiting, cancel := context.WithTimeout(tx, 20*time.Millisecond)
			if _, err := names(waiting, nil, itemsSQL); !errors.Is(err, context.DeadlineExceeded) {
				t.Errorf("a second statement while the rows are open: got %v", err)
			}
			cancel()
			break
		}
		got, err := names(tx, nil, itemsSQL)
		wantNames(t, "after it", got, err, "1 a", "2 b", "3 c")
		exec := tx.Value(leafBindingKey{}).(leafBinding).exec
		rows, err := Execute(exec, itemsSQL, nil, ReadIntent())
		if err != nil {
			return err
		}
		for range rows {
			if _, err := Exec(tx, nil, "UPDATE item SET qty = qty + 1 WHERE id < 3"); err != nil {
				return err
			}
		}
		var wg sync.WaitGroup
		for range 8 {
			wg.Go(func() {
				got, err := names(tx, nil, itemsSQL)
				wantNames(t, "concurrent", got, err, "1 a", "2 b", "3 c")
			})
		}
		wg.Wait()
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := names(leaked, nil, itemsSQL); fmt.Sprint(err) != TransactionClosed().Error() {
		t.Errorf("a read after the transaction: got %v", err)
	}
	if _, err := Exec(leaked, nil, "DELETE FROM item"); fmt.Sprint(err) != TransactionClosed().Error() {
		t.Errorf("a write after the transaction: got %v", err)
	}
}

func TestCloseDBStmtCacheKeepsBoundContextsUsable(t *testing.T) {
	db, ctx := openItems(t)
	for range 3 {
		got, err := names(ctx, nil, itemsSQL)
		wantNames(t, "around the close", got, err, "1 a", "2 b", "3 c")
		CloseDBStmtCache(db)
		dbCachesMu.Lock()
		_, kept := dbCaches[db]
		dbCachesMu.Unlock()
		if kept {
			t.Fatal("the table outlives CloseDBStmtCache")
		}
	}
	if _, err := names(ctx, nil, itemsSQL); err != nil {
		t.Fatal(err)
	}
	if n := len(*cacheForDB(db).stmts.Load()); n != 1 {
		t.Errorf("the statement is prepared again on every call: %d in the new table", n)
	}
}

// A statement keeps its meaning when its table changes under it.
func TestQueryAfterAlterTable(t *testing.T) {
	db, ctx := openItems(t)
	const all = "SELECT * FROM item WHERE id = 1"
	read := func() string {
		row, err := QueryRow(ctx, &Options{ByName: true}, all, itemCols)
		if err != nil {
			return err.Error()
		}
		name, err := row.Text(1, "Item", "name")
		return fmt.Sprint(name, err)
	}
	if got := read(); got != "a<nil>" {
		t.Errorf("before: %s", got)
	}
	for _, stmt := range []string{"ALTER TABLE item DROP COLUMN price", "ALTER TABLE item ADD COLUMN note TEXT"} {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatal(err)
		}
		if got := read(); got != "a<nil>" {
			t.Errorf("after %s: %s", stmt, got)
		}
	}
	if _, err := db.Exec("ALTER TABLE item RENAME COLUMN name TO title"); err != nil {
		t.Fatal(err)
	}
	if got := read(); !strings.Contains(got, "MISSING_PROP") {
		t.Errorf("after the rename: %s", got)
	}
}

// middlewareScope is a context with a middleware registry of its own.
func middlewareScope() (scope context.Context) {
	_, _ = WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		scope = scopeCtx
		return struct{}{}, nil
	})
	return scope
}
