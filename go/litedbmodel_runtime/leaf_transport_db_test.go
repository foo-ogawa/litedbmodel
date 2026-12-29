// DB-backed unit tests for the native leaf transport (#141): the tx-scope wrapper (WithAmbientTransaction)
// and the single-write summary shape. These exercise ExecuteSQL against a real in-proc sqlite so the
// transport's live SQL path + tx boundary are proven independently of the bc-generated bench cell (the
// full bench is blocked on bc#174). Go twins of the rust `leaves.rs` tests.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"

	_ "modernc.org/sqlite" // pure-go sqlite driver (registered as "sqlite")
)

// openBoundT opens a fresh in-memory sqlite (one pooled connection so schema + tx + reads share the same
// DB), creates table t, and binds the leaf transport to it. Returns the db and the bound context.
func openBoundT(t *testing.T) (*sql.DB, context.Context) {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	if _, err := db.Exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)"); err != nil {
		t.Fatalf("ddl: %v", err)
	}
	return db, BindLeafTransport(testCtxDB(db), "sqlite")
}

// optsPort builds the `opts` control record port — the ExecOptions record the covered runner assembles — and
// `leaf`, which statement leaf the test calls ([execPayload]). wire.WireNull() ⇒ the record's null field.
func optsPort(db, leaf, parts, guard wire.WireValue) wire.WireField {
	return port("opts", wire.WireRowOf([]wire.WireField{
		{Key: "db", Val: db},
		{Key: "guard", Val: guard},
		{Key: "parts", Val: parts},
		{Key: "cast", Val: wire.WireNull()},
		{Key: "leaf", Val: leaf},
	}))
}

// writeModeRow names a write leaf for [optsPort], and whether it yields rows.
func writeModeRow(returning bool) wire.WireValue {
	return wire.WireRowOf([]wire.WireField{{Key: "returning", Val: wire.WireBool(returning)}})
}

// planRow builds the `parts` list of ONE WHERE part as the SELECT builder lowers it: its items, the word the first
// remaining item joins with (`lead`: "AND" / "WHERE"), and what finishes the statement (`tail` / `tailParams`).
func planRow(frags []wire.WireValue, lead, tail string, tailParams []wire.WireValue) wire.WireValue {
	return wire.WireListOf([]wire.WireValue{wire.WireRowOf([]wire.WireField{
		{Key: "lead", Val: wire.WireStr(" " + lead + " ")},
		{Key: "join", Val: wire.WireStr(" AND ")},
		{Key: "items", Val: wire.WireListOf(frags)},
		{Key: "tail", Val: wire.WireStr(tail)},
		{Key: "tailParams", Val: wire.WireListOf(tailParams)},
		{Key: "needed", Val: wire.WireBool(false)},
	})})
}

// planPort builds an `opts` record whose WHERE part carries ONE item (the #209 cases). The
// plan's own three fields are spelled valid so the fragment-field cases reach the FRAGMENT check.
func planPort(frag wire.WireValue) wire.WireField {
	return optsPort(wire.WireNull(), wire.WireNull(), planRow([]wire.WireValue{frag}, "WHERE", "", nil), wire.WireNull())
}

// sqlPayload builds the executeSQL node payload (the ports the covered runner assembles by name). A
// plain READ omits the control record entirely — exactly what the emitter generates for one — so this
// covers both the absent-record default and the present-record path.
func sqlPayload(params []wire.WireValue, sql string, write bool) wire.WireRow {
	ports := []wire.WireField{port("params", wire.WireListOf(params)), port("sql", wire.WireStr(sql))}
	if write {
		ports = append(ports, optsPort(wire.WireNull(), writeModeRow(false), wire.WireNull(), wire.WireNull()))
	}
	return leafPayload(ports...)
}

// insT issues one INSERT through ExecuteSQL (the covered write path). Returns the leaf result wire.
func insT(ctx context.Context, id int64, v string) (wire.WireValue, error) {
	return execPayload(ctx, sqlPayload([]wire.WireValue{wire.WireInt(id), wire.WireStr(v)}, "INSERT INTO t (id, v) VALUES (?, ?)", true))
}

// countT reads COUNT(*) via ExecuteSQL (the covered read path) and returns the single numeric cell.
func countT(t *testing.T, ctx context.Context) string {
	t.Helper()
	out, err := execPayload(ctx, sqlPayload(nil, "SELECT COUNT(*) AS c FROM t", false))
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	lp := out.Items
	if len(lp) != 1 {
		t.Fatalf("count: want 1 row, got %d", len(lp))
	}
	return strconv.FormatInt(lp[0].Get("c").AsInt(), 10)
}

// A non-RETURNING write returns the number of rows it wrote.
// @verifies GEN-15
func TestExecuteSQL_WriteSummaryShape(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()

	var out wire.WireValue
	if err := WithAmbientTransaction(ctx, func(txCtx context.Context) (err error) { out, err = insT(txCtx, 7, "a"); return err }); err != nil {
		t.Fatalf("insert: %v", err)
	}
	lp := out.Items
	if len(lp) != 1 {
		t.Fatalf("write summary: want a 1-row list, got %d", len(lp))
	}
	if ch := lp[0].Get("changes").AsInt(); ch != 1 {
		t.Fatalf("changes = %d, want 1", ch)
	}
}

// WithAmbientTransaction atomicity (#142 / slice-2 piece 1): ok body COMMITs (all writes persist);
// a mid-tx body error ROLLBACKs (no rows persist). Mirror of rust's
// tx_commits_on_ok_and_rolls_back_on_err. Proves the covered tx runner's boundary is genuinely atomic.
// @verifies GEN-3-01, FR-007-02
func TestWithAmbientTransaction_CommitsOnOkRollsBackOnErr_sqlite(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()

	// Ok body: two inserts on the tx-owned connection → COMMIT → both rows persist.
	if err := WithAmbientTransaction(ctx, func(txCtx context.Context) error {
		if _, e := insT(txCtx, 1, "a"); e != nil {
			return e
		}
		_, e := insT(txCtx, 2, "b")
		return e
	}); err != nil {
		t.Fatalf("committed tx returned error: %v", err)
	}
	if got := countT(t, ctx); got != "2" {
		t.Fatalf("after commit: row count = %s, want 2 (all writes persisted)", got)
	}

	// Err body: insert row 3 then fail mid-tx → ROLLBACK → row 3 must NOT persist (still 2 rows).
	boom := errors.New("mid-tx failure")
	err := WithAmbientTransaction(ctx, func(txCtx context.Context) error {
		if _, e := insT(txCtx, 3, "c"); e != nil { // issued inside the tx…
			return e
		}
		return boom // …then the body errors → rollback
	})
	if !errors.Is(err, boom) {
		t.Fatalf("rolled-back tx must propagate the body error, got %v", err)
	}
	if got := countT(t, ctx); got != "2" {
		t.Fatalf("after rollback: row count = %s, want 2 (row 3 must be gone)", got)
	}
}

// The transaction binds only the context it hands its body: the caller's context still carries the
// non-tx ExecutionContext, so a read with it runs, and a write with it is one outside a transaction.
// @verifies GEN-3, TX-9-01
func TestWithAmbientTransaction_LeavesTheCallerContextUnchanged(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()

	if err := WithAmbientTransaction(ctx, func(txCtx context.Context) error { _, e := insT(txCtx, 1, "a"); return e }); err != nil {
		t.Fatalf("tx: %v", err)
	}
	if _, err := insT(ctx, 2, "b"); kindOf(err) != KindWriteOutsideTransaction { // the caller's context — outside any tx
		t.Fatalf("post-tx write: %v", err)
	}
	if got := countT(t, ctx); got != "1" {
		t.Fatalf("row count = %s, want 1 (the tx write)", got)
	}
}

func kindOf(err error) SqlFailureKind {
	var f *SqlFailure
	if errors.As(err, &f) {
		return f.Kind
	}
	return ""
}

// A write runs only inside an open transaction of the ExecutionContext it is bound to: outside one it fails before any
// SQL is issued, whatever it returns.
// @verifies TX-9-01, FR-008-03
func TestExecuteSQL_WriteRequiresATransactionOfItsOwnContext_sqlite(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()
	other, otherCtx := openBoundT(t)
	defer other.Close()
	var seen []string
	t.Cleanup(RegisterMiddleware(context.Background(), NewMiddleware(MiddlewareConfig{
		Execute: func(_ any, next ExecNext, sql string, args []any) (any, error) {
			seen = append(seen, sql)
			return next(sql, args)
		},
	}).Descriptor()))
	returning := func(ctx context.Context) error {
		_, err := execPayload(ctx, leafPayload(
			optsPort(wire.WireNull(), writeModeRow(true), wire.WireNull(), wire.WireNull()),
			port("params", wire.WireListOf(nil)),
			port("sql", wire.WireStr("INSERT INTO t (id, v) VALUES (9, 'x') RETURNING id")),
		))
		return err
	}
	plain := func(ctx context.Context) error { _, err := insT(ctx, 9, "x"); return err }
	for name, write := range map[string]func(context.Context) error{"plain": plain, "returning": returning} {
		seen = nil
		if err := write(ctx); kindOf(err) != KindWriteOutsideTransaction {
			t.Errorf("%s, outside: %v", name, err)
		}
		if err := WithAmbientTransaction(otherCtx, func(context.Context) error { seen = nil; return write(ctx) }); kindOf(err) != KindWriteOutsideTransaction {
			t.Errorf("%s, in the transaction of another context: %v", name, err)
		}
		if err := DBModel.WithWriter(ctx, write); kindOf(err) != KindWriteInReadOnlyContext {
			t.Errorf("%s, in WithWriter: %v", name, err)
		}
		if len(seen) > 0 && seen[0] != "ROLLBACK" {
			t.Errorf("%s: SQL was issued: %v", name, seen)
		}
	}
	if got := countT(t, ctx); got != "0" {
		t.Fatalf("row count = %s, want 0", got)
	}
}

// The caller's own *sql.Tx is a transaction.
// @verifies TX-9
func TestExecuteSQL_WriteRunsInTheCallersOwnTx(t *testing.T) {
	db, _ := openBoundT(t)
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		_, err := insT(BindLeafTransport(ContextForDBCtx(ctx, tx), "sqlite"), 1, "a")
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := db.QueryRow("SELECT count(*) FROM t").Scan(&n); err != nil || n != 0 {
		t.Fatalf("n = %d, err = %v: the rollback must take the write", n, err)
	}
}

// A request that read from the caller's db can begin the caller's own *sql.Tx on that db afterwards, also when the
// db has one connection.
// @verifies REQ-2
func TestExecuteSQL_CallersOwnTxAfterAReadOfTheRequest(t *testing.T) {
	db, _ := openBoundT(t)
	defer db.Close()
	if err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		if got := countT(t, BindLeafTransport(ContextForDBCtx(ctx, db), "sqlite")); got != "0" {
			t.Fatalf("row count = %s, want 0", got)
		}
		waiting, stop := context.WithTimeout(ctx, 2*time.Second)
		defer stop()
		tx, err := db.BeginTx(waiting, nil)
		if err != nil {
			return err
		}
		if _, err := insT(BindLeafTransport(ContextForDBCtx(ctx, tx), "sqlite"), 1, "a"); err != nil {
			_ = tx.Rollback()
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
		if got := countT(t, BindLeafTransport(ContextForDBCtx(ctx, db), "sqlite")); got != "1" {
			t.Fatalf("row count = %s, want 1", got)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

// guardPayload builds a READ executeSQL payload whose control record carries the relation `guard` — the
// runaway cap the emitter bakes onto a guarded relation child fetch (`{limit, model, relation}`).
func guardPayload(sql string, limit int64, model, relation string) wire.WireRow {
	return leafPayload(
		optsPort(wire.WireNull(), wire.WireNull(), wire.WireNull(), wire.WireRowOf([]wire.WireField{
			{Key: "limit", Val: wire.WireInt(limit)},
			{Key: "model", Val: wire.WireStr(model)},
			{Key: "relation", Val: wire.WireStr(relation)},
		})),
		port("params", wire.WireListOf(nil)),
		port("sql", wire.WireStr(sql)),
	)
}

// The RELATION runaway guard (#160), on the RAW child rows of a guarded relation child fetch: over the
// cap ⇒ a *LimitExceededError with the relation-context fields and the count of the rows read; within the
// cap ⇒ the rows, unchanged. This is the go leg of "the same behaviour in all five languages" — the
// twin of the rust `relation_guard_trips_on_the_raw_child_rows_sqlite` and of the TS conformance guard
// vectors, proven against a real in-proc sqlite rather than by inspection.
// @verifies GEN-10-01, LIMIT-1
func TestExecuteSQL_RelationGuardOnRawChildRows(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()
	for i, v := range []string{"a", "b", "c"} {
		if _, err := db.Exec("INSERT INTO t (id, v) VALUES (?, ?)", i+1, v); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}

	// 3 rows > cap 2 ⇒ the transport raises before the rows are handed on.
	_, err := execPayload(ctx, guardPayload("SELECT id, v FROM t ORDER BY id", 2, "t", "things"))
	if err == nil {
		t.Fatal("a relation batch over its cap must raise")
	}
	var lim *LimitExceededError
	if !errors.As(err, &lim) {
		t.Fatalf("want *LimitExceededError, got %T (%v)", err, err)
	}
	if lim.Context != LimitContextRelation || lim.Limit != 2 || lim.Count != 3 || lim.Model != "t" || lim.Relation != "things" {
		t.Fatalf("unexpected guard fields: %+v", lim)
	}
	want := "Query limit exceeded: relation 'things' on t returned 3 records, but limit is 2. " +
		"This usually indicates a missing WHERE clause or an N+1 query pattern. " +
		"Set a higher limit or use pagination."
	if lim.Error() != want {
		t.Fatalf("message =\n%q\nwant\n%q", lim.Error(), want)
	}

	// 3 rows ≤ cap 3 ⇒ no raise, and the rows come back untouched.
	out, err := execPayload(ctx, guardPayload("SELECT id, v FROM t ORDER BY id", 3, "t", "things"))
	if err != nil {
		t.Fatalf("a batch within its cap must pass: %v", err)
	}
	if len(out.Items) != 3 {
		t.Fatalf("want the 3 rows back, got %d", len(out.Items))
	}

	// An UNCAPPED statement (no guard port at all) is never checked — the byte-unchanged path.
	if _, err := execPayload(ctx, sqlPayload(nil, "SELECT id, v FROM t ORDER BY id", false)); err != nil {
		t.Fatalf("an uncapped read must not be guarded: %v", err)
	}
}

// #192 — a MIXED read as the emitter now lowers it (CLAUDE.md §2): the BOUNDED predicate is the
// statement's own static WHERE and the page count binds after it, so the surviving fragment has to
// CONTINUE that WHERE with " AND " (a second " WHERE " is a syntax error) and its param has to bind
// BETWEEN the bounded value and the count (any other order binds `id > 'c'` / `v = 1` and returns
// nothing). Proven end-to-end against a real sqlite: only the correct assembly yields row 3. The go leg
// of the five-language parity (rust `dynamic_where_continues_a_bounded_where`, python
// `test_dynamic_where_continues_a_bounded_where`, php `DynamicWhereTest`, TS `leaves.test.ts`).
// @verifies GEN-15-01, FR-013-01
func TestExecuteSQL_DynamicWhereContinuesBoundedWhere_sqlite(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()
	for i, v := range []string{"a", "b", "c"} {
		if _, err := db.Exec("INSERT INTO t (id, v) VALUES (?, ?)", i+1, v); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}

	frag := wire.WireRowOf([]wire.WireField{
		{Key: "skipped", Val: wire.WireBool(false)},
		{Key: "sql", Val: wire.WireStr("v = ?")},
		{Key: "params", Val: wire.WireListOf([]wire.WireValue{wire.WireStr("c")})},
	})
	// With a plan the `sql` port is the statement's HEAD (up to its WHERE region) and the plan carries
	// what finishes it: `lead: "AND"` (the head ends in a static WHERE), the ` ORDER BY … LIMIT ?` tail
	// and the tail's own bound count. The transport concatenates — it never scans for the boundary.
	out, err := execPayload(ctx, leafPayload(
		optsPort(wire.WireNull(), wire.WireNull(),
			planRow([]wire.WireValue{frag}, "AND", " ORDER BY id LIMIT ?", []wire.WireValue{wire.WireInt(2)}), wire.WireNull()),
		port("params", wire.WireListOf([]wire.WireValue{wire.WireInt(1)})),
		port("sql", wire.WireStr("SELECT id FROM t WHERE id > ?")),
	))
	if err != nil {
		t.Fatalf("dynamic read: %v", err)
	}
	lp := out.Items
	if len(lp) != 1 {
		t.Fatalf("id > 1 AND v = 'c' selects exactly one row, got %d", len(lp))
	}
	if id := lp[0].Get("id").AsInt(); id != 3 {
		t.Fatalf("id = %d, want 3", id)
	}
}

// #346 — a wire int param binds as EXACTLY the int64 the caller passed. The transport used to widen it to
// float64 (the old JS-number convention) before binding, so an id above 2^53 was rounded to its neighbour
// and `WHERE id = ?` read — and UPDATE wrote — a DIFFERENT row. Every id in the suite sat below 2^53, so
// the rounding never showed. Proven against a real sqlite on the three param shapes the transport binds:
// a scalar, a list element (the `json_each(?)` JSON array), a row field (the batch-rows JSON), plus the
// PostgreSQL native-array element.
// @verifies GEN-12-01, COL-8
func TestExecuteSQL_Int64ParamAbove2Pow53IsExact(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()
	const neighbour, target int64 = 9007199254740992, 9007199254740993 // 2^53 and 2^53+1
	if _, err := db.Exec("INSERT INTO t (id, v) VALUES (?, 'neighbour'), (?, 'target')", neighbour, target); err != nil {
		t.Fatalf("seed: %v", err)
	}
	only := func(what string, out wire.WireValue, err error) {
		t.Helper()
		if err != nil {
			t.Fatalf("%s: %v", what, err)
		}
		if len(out.Items) != 1 {
			t.Fatalf("%s: want exactly the target row, got %d", what, len(out.Items))
		}
		if v := out.Items[0].Get("v").AsString(); v != "target" {
			t.Fatalf("%s: read row %q, want \"target\"", what, v)
		}
	}

	// scalar
	out, err := execPayload(ctx, sqlPayload([]wire.WireValue{wire.WireInt(target)}, "SELECT v FROM t WHERE id = ?", false))
	only("scalar id", out, err)
	// list element (MySQL/SQLite bind a scalar list as ONE JSON array string)
	ids := wire.WireListOf([]wire.WireValue{wire.WireInt(target)})
	out, err = execPayload(ctx, sqlPayload([]wire.WireValue{ids}, "SELECT v FROM t WHERE id IN (SELECT value FROM json_each(?))", false))
	only("list id", out, err)
	// a write by id touches the requested row, not its neighbour
	if err := WithAmbientTransaction(ctx, func(txCtx context.Context) error {
		_, err := execPayload(txCtx, sqlPayload([]wire.WireValue{wire.WireStr("updated"), wire.WireInt(target)}, "UPDATE t SET v = ? WHERE id = ?", true))
		return err
	}); err != nil {
		t.Fatalf("update: %v", err)
	}
	closeBound(t, ctx)
	var nv, tv string
	if err := db.QueryRow("SELECT (SELECT v FROM t WHERE id = ?), (SELECT v FROM t WHERE id = ?)", neighbour, target).Scan(&nv, &tv); err != nil {
		t.Fatalf("readback: %v", err)
	}
	if nv != "neighbour" || tv != "updated" {
		t.Fatalf("UPDATE by id %d: neighbour=%q target=%q, want neighbour untouched and target updated", target, nv, tv)
	}

	// row field (batch rows JSON) and the PostgreSQL native-array element
	row := wire.WireListOf([]wire.WireValue{wire.WireRowOf([]wire.WireField{{Key: "id", Val: wire.WireInt(target)}})})
	if got, want := leafParam(row, "sqlite"), `[{"id":9007199254740993}]`; got != want {
		t.Fatalf("row-field leafParam = %#v, want %q", got, want)
	}
	if got := leafParam(ids, "postgres"); !reflect.DeepEqual(got, []any{target}) {
		t.Fatalf("postgres array leafParam = %#v, want []any{int64(%d)}", got, target)
	}
}

// relationThroughLeaves runs a relation THE ONLY WAY PRODUCTION REACHES ONE — through the leaves the generated code calls
// (`src/scp/leaf-transport.ts`): `query` for the parents, `distinct` for their keys, `query` again for the BATCHED child
// fetch (the statement a cross-DB relation names its own database on), then the children of the key of each parent.
// childDB is the child fetch's `db` control field: nil is the DEFAULT connection. It yields the keys, a parent's and
// those of its children.
//
// Every statement here crosses the same central seam, so a registered middleware observes both of them; and the leaf
// transport must be BOUND by the caller (that is what decides which context, and therefore which connection registry, the
// statements resolve against).
func relationThroughLeaves(ctx context.Context, parentSQL, childSQL, pk, fk string, childDB *string) ([]F__Pair[int64, []int64], error) {
	read := func(r *Reader) (int64, error) {
		if key, state := r.Int(0); state == Value {
			return key, nil
		}
		return 0, errors.New("not a key")
	}
	parents, err := Query(ctx, parentSQL, nil, "", "", 0, 0, nil, []Field{{Name: pk}}, read)
	if err != nil {
		return nil, err
	}
	keys, err := Distinct(ctx, refs(parents...))
	if err != nil {
		return nil, err
	}
	// ONE param: the key set. The leaf owns its dialect encoding (a JSON array on sqlite/MySQL, a native array on PG).
	children, err := Query(ctx, childSQL, []any{keys}, "", "", 0, 0, &F__ExecOptions{Db: childDB}, []Field{{Name: fk}}, read)
	if err != nil {
		return nil, err
	}
	return paired(parents, refs(parents...), children, refs(children...)), nil
}

// ── #217 named-DB: the statement's own connection reaches the router, or is LOUD ─────────────────

// namedDBPools opens TWO in-proc sqlite databases and registers them as the `default` and `B`
// connections. `B` alone holds the table, so a statement that lands on the WRONG connection does not
// return the wrong rows — it cannot see a table at all. A single-DB fixture cannot tell a honored
// connection name from a dropped one, which is exactly why the defect survived the single-DB
// conformance and livedb suites (#217).
// countingPool wraps the PRODUCTION [SQLDBPool] and records its label on every Acquire, so a test can
// assert HOW MANY connections a transaction checked out (and from which db) while the statements still run
// against a real sqlite database. Wiring a log and never reading it is a gate that looks like one and
// checks nothing, so `namedDBPools` hands the transcript back.
type countingPool struct {
	inner *SQLDBPool
	label string
	log   *[]string
}

func (p *countingPool) Acquire() (poolConn, error) {
	*p.log = append(*p.log, p.label)
	return p.inner.Acquire()
}

func (p *countingPool) Release(conn poolConn, destroy bool) error {
	return p.inner.Release(conn, destroy)
}

func namedDBPools(t *testing.T) (*ExecutionContext, *[]string, func()) {
	t.Helper()
	// A FILE, not `:memory:`, and a cap of TWO: with `:memory:` every checkout is its own database and a
	// cap of one makes a SECOND checkout block forever instead of returning. That is what made the
	// "ONE checkout for the whole tx" assertion below un-testable — the faithful mutation (an in-body
	// statement bypassing the pin) HUNG rather than failing, so the assertion could not be shown to be
	// load-bearing. On a file with room for two, a second checkout succeeds and the count catches it.
	open := func(seed ...string) *sql.DB {
		db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "db.sqlite"))
		if err != nil {
			t.Fatalf("open: %v", err)
		}
		db.SetMaxOpenConns(2)
		db.SetMaxIdleConns(2)
		for _, s := range seed {
			if _, err := db.Exec(s); err != nil {
				t.Fatalf("seed %q: %v", s, err)
			}
		}
		return db
	}
	// DB "A" (the default connection) holds an UNRELATED table; DB "B" holds `named_users`. `only_in_a`
	// is also the PARENT page of the cross-DB relation gate below — its rows live on A, their children
	// only on B, so the two halves of a relation genuinely straddle two databases.
	a := open("CREATE TABLE only_in_a (id INTEGER PRIMARY KEY)", "INSERT INTO only_in_a VALUES (1),(2)")
	b := open("CREATE TABLE named_users (id INTEGER PRIMARY KEY, name TEXT)",
		"INSERT INTO named_users VALUES (1,'Ada'),(2,'Bob')")
	log := &[]string{}
	reg := newConnectionRegistry(map[string]readerWriterPools{
		defaultConnection: singlePoolPair(&countingPool{inner: NewSQLDBPool(a, defaultConnectTimeoutMillis), label: "A", log: log}),
		"B":               singlePoolPair(&countingPool{inner: NewSQLDBPool(b, defaultConnectTimeoutMillis), label: "B", log: log}),
	})
	ctx := testCtxRouting(RoutingConfig{
		registry: reg,
	}, nil)
	return ctx, log, func() {
		_ = a.Close()
		_ = b.Close()
	}
}

// The go leg of "the same behaviour in all five languages": the `db` field of the control record is the
// ONLY thing that decides which registered connection serves the statement. The twin of the TS
// `leaves.test.ts` #217 tests, the rust `named_db_routes_the_statement`, the python
// `test_named_db_routes_the_statement` and the php `NamedDbRoutingTest`.
// @verifies GEN-6-01
func TestExecuteSQL_NamedDBRoutesTheStatement(t *testing.T) {
	exec, _, done := namedDBPools(t)
	defer done()
	ctx := BindLeafTransport(exec, "sqlite")

	read := func(db wire.WireValue) (wire.WireValue, error) {
		return execPayload(ctx, leafPayload(
			port("sql", wire.WireStr("SELECT id, name FROM named_users ORDER BY id")),
			port("params", wire.WireListOf(nil)),
			optsPort(db, wire.WireNull(), wire.WireNull(), wire.WireNull()),
		))
	}

	// NAMED ⇒ B served it. The rows are unforgeable: `named_users` exists in NO other registered db.
	got, err := read(wire.WireStr("B"))
	if err != nil {
		t.Fatalf(`db "B": %v`, err)
	}
	if len(got.Items) != 2 {
		t.Fatalf(`db "B" returned %v, want the 2 rows of the named db`, got)
	}

	// NEGATIVE CONTROL — the name DROPPED (a wire null, which is exactly the pre-#217 lowering) sends the
	// SAME statement to the DEFAULT connection, where the table does not exist. Measured, not reasoned:
	// this is the failure a cross-DB relation produced before the emitter lowered the name.
	if _, err := read(wire.WireNull()); err == nil {
		t.Fatal("db null must hit the DEFAULT connection, where named_users does not exist — got no error")
	} else if !strings.Contains(err.Error(), "named_users") {
		t.Fatalf("db null error = %v, want a missing-table failure naming named_users", err)
	}

	// An UNREGISTERED name is LOUD, never a silent fall back to the default.
	if _, err := read(wire.WireStr("ghost")); err == nil || !strings.Contains(err.Error(), "no connection registered under name 'ghost'") {
		t.Fatalf(`db "ghost" error = %v, want the loud unregistered-name failure`, err)
	}
}

// A CROSS-DB RELATION through the production path: the parent page reads from the DEFAULT connection and
// the batched child fetch names the TARGET model's database, so the two statements of one relation land
// on DIFFERENT servers. The emitter bakes that name into the child fetch's `db` control field
// (`test/scp/emitter.test.ts` gates the lowering); here the leaf carries it to connectionFor and the ONE
// [connectionRegistry] resolves it. The tables are DISJOINT, so a mis-routed half sees no table at all.
// @verifies GEN-6-01, FR-037-02
func TestRelationThroughLeaves_NamedDBRoutesTheChildFetch_sqlite(t *testing.T) {
	exec, _, done := namedDBPools(t)
	defer done()
	ctx := BindLeafTransport(exec, "sqlite")

	const parentSQL = "SELECT id FROM only_in_a ORDER BY id"
	const childSQL = "SELECT id, name FROM named_users WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id"

	// NAMED ⇒ B served the child fetch, and the nested rows prove it: `named_users` exists in NO other
	// registered database, and `only_in_a` exists ONLY on the default one.
	grouped, err := relationThroughLeaves(ctx, parentSQL, childSQL, "id", "id", &[]string{"B"}[0])
	if err != nil {
		t.Fatalf(`child fetch on "B": %v`, err)
	}
	if n := len(grouped[0].B); n != 1 {
		t.Fatalf(`child fetch on "B" nested %d children on parent 1, want 1`, n)
	}

	// NEGATIVE CONTROL — the SAME relation with the child fetch's name DROPPED (a wire null, which is
	// exactly the pre-#217 lowering) sends it to the DEFAULT connection, where `named_users` does not
	// exist. Measured, not reasoned: this is the wrong-database execution the name prevents.
	if _, err := relationThroughLeaves(ctx, parentSQL, childSQL, "id", "id", nil); err == nil {
		t.Fatal("a dropped name must hit the DEFAULT connection, where named_users does not exist — got no error")
	} else if !strings.Contains(err.Error(), "named_users") {
		t.Fatalf("dropped-name error = %v, want a missing-table failure naming named_users", err)
	}

	// An UNREGISTERED name is LOUD, never a silent fall back to the parent's database.
	if _, err := relationThroughLeaves(ctx, parentSQL, childSQL, "id", "id", &[]string{"ghost"}[0]); err == nil ||
		!strings.Contains(err.Error(), "no connection registered under name 'ghost'") {
		t.Fatalf(`child fetch on "ghost" error = %v, want the loud unregistered-name failure`, err)
	}
}

// A named statement on a NON-ROUTED ctx (the single-primary-db [contextForDB] path) has no registry to
// resolve the name against, so it must be LOUD. Running it on the primary db anyway is the silent
// wrong-database execution named-DB lowering exists to prevent — and a single-DB deployment is exactly
// where it would go unnoticed.
// @verifies GEN-6, GEN-6-1
func TestExecuteSQL_NamedDBOnANonRoutedContextIsLoud(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()
	_, err := execPayload(ctx, leafPayload(
		port("sql", wire.WireStr("SELECT id FROM t")),
		port("params", wire.WireListOf(nil)),
		optsPort(wire.WireStr("analytics"), wire.WireNull(), wire.WireNull(), wire.WireNull()),
	))
	if err == nil || !strings.Contains(err.Error(), "a statement names connection 'analytics'") {
		t.Fatalf("non-routed named statement error = %v, want the loud no-registry failure", err)
	}
	// The DEFAULT connection is the single-db case itself and still runs.
	if _, err := execPayload(ctx, leafPayload(
		port("sql", wire.WireStr("SELECT id FROM t")),
		port("params", wire.WireListOf(nil)),
		optsPort(wire.WireNull(), wire.WireNull(), wire.WireNull(), wire.WireNull()),
	)); err != nil {
		t.Fatalf("unnamed statement on the single-db ctx: %v", err)
	}
}

// #217 R1 — INSIDE a transaction, a statement's named database must AGREE with the one the transaction
// opened on, or be LOUD. The pin is resolved BEFORE routing (per-execution ownership depends on it), so
// intent.DB used to be dropped unread: a `db:"B"` statement inside a tx on the DEFAULT connection ran on
// the DEFAULT one, silently, and an UNREGISTERED name never surfaced at all. A transaction is ONE
// connection on ONE database, so the two cannot both be honored.
//
// The whole matrix is asserted, the NORMAL cases included: an unnamed in-body statement, and one naming
// the tx's OWN database, must NOT become loud. The go leg; twins in TS / rust / python / php.
// @verifies GEN-6, GEN-6-1
func TestExecuteSQL_InsideATransactionAStatementRunsOnItsOwnDatabase(t *testing.T) {
	exec, log, done := namedDBPools(t)
	defer done()

	read := func(ctx context.Context, db wire.WireValue) (wire.WireValue, error) {
		return execPayload(ctx, leafPayload(
			port("sql", wire.WireStr("SELECT id, name FROM named_users ORDER BY id")),
			port("params", wire.WireListOf(nil)),
			optsPort(db, wire.WireNull(), wire.WireNull(), wire.WireNull()),
		))
	}
	// The DEFAULT db has no `named_users`, so a read that reaches it fails on the TABLE — which is how a
	// silently-mis-routed statement is told apart from a LOUD refusal.
	countOnA := func(ctx context.Context, db wire.WireValue) (wire.WireValue, error) {
		return execPayload(ctx, leafPayload(
			port("sql", wire.WireStr("SELECT count(*) AS n FROM only_in_a")),
			port("params", wire.WireListOf(nil)),
			optsPort(db, wire.WireNull(), wire.WireNull(), wire.WireNull()),
		))
	}

	// A transaction on the DEFAULT connection (the ctx names none).
	if err := WithAmbientTransaction(BindLeafTransport(exec, "sqlite"), func(txCtx context.Context) error {
		// ORDINARY in-body statement (unnamed) → the pin. It must NOT be loud.
		if _, err := countOnA(txCtx, wire.WireNull()); err != nil {
			t.Fatalf("an unnamed in-body statement must run on the pin: %v", err)
		}
		// A statement naming ANOTHER database runs on that one, outside the transaction.
		if got, err := read(txCtx, wire.WireStr("B")); err != nil || len(got.Items) != 2 {
			t.Fatalf(`db "B" inside a default tx = %v %v, want B's 2 rows`, got, err)
		}
		// An UNREGISTERED name is loud too (the pin used to swallow it whole).
		if _, err := read(txCtx, wire.WireStr("ghost")); err == nil ||
			!strings.Contains(err.Error(), "under name 'ghost'") {
			t.Fatalf(`db "ghost" inside a tx = %v, want LOUD`, err)
		}
		return nil
	}); err != nil {
		t.Fatalf("default tx: %v", err)
	}

	// A transaction on "B": the statement naming "B" runs on the pin — the rows are unforgeable (named_users exists in
	// NO other registered db) — and one of the default database, named or not, on that.
	if err := WithAmbientTransaction(BindLeafTransport(exec.WithConnectionName("B"), "sqlite"), func(txCtx context.Context) error {
		got, err := read(txCtx, wire.WireStr("B"))
		if err != nil {
			t.Fatalf(`db "B" inside a tx on B must run: %v`, err)
		}
		if len(got.Items) != 2 {
			t.Fatalf(`db "B" inside a tx on B returned %v, want B's 2 rows`, got)
		}
		for _, db := range []wire.WireValue{wire.WireNull(), wire.WireStr("default")} {
			if _, err := countOnA(txCtx, db); err != nil {
				t.Fatalf("a statement of the default database inside a tx on B: %v", err)
			}
		}
		return nil
	}); err != nil {
		t.Fatalf("named tx: %v", err)
	}
	// The scope keeps one connection of each database, which its transactions and the statements outside them share.
	if !reflect.DeepEqual(*log, []string{"A", "B"}) {
		t.Fatalf("checkouts = %v, want [A B]", *log)
	}
}

// #217 R2 — a NON-ROUTED ctx rejects a named statement IDENTICALLY inside a transaction and outside it.
// The guard used to sit BEFORE the pin on the TS/php planes and AFTER it here, so "a named statement in a
// non-routed tx" threw in two languages and ran silently in three.
// @verifies GEN-6, GEN-6-1
func TestExecuteSQL_NamedDBOnANonRoutedContextIsLoudInsideATransactionToo(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()
	named := func(ctx context.Context) error {
		_, err := execPayload(ctx, leafPayload(
			port("sql", wire.WireStr("SELECT id FROM t")),
			port("params", wire.WireListOf(nil)),
			optsPort(wire.WireStr("analytics"), wire.WireNull(), wire.WireNull(), wire.WireNull()),
		))
		return err
	}
	unnamed := func(ctx context.Context) error {
		_, err := execPayload(ctx, leafPayload(
			port("sql", wire.WireStr("SELECT id FROM t")),
			port("params", wire.WireListOf(nil)),
			optsPort(wire.WireNull(), wire.WireNull(), wire.WireNull(), wire.WireNull()),
		))
		return err
	}
	if err := named(ctx); err == nil || !strings.Contains(err.Error(), "names connection 'analytics'") {
		t.Fatalf("outside a tx = %v, want LOUD", err)
	}
	if err := WithAmbientTransaction(ctx, func(txCtx context.Context) error {
		if err := named(txCtx); err == nil || !strings.Contains(err.Error(), "names connection 'analytics'") {
			t.Fatalf("inside a tx = %v, want the SAME loud outcome as outside it", err)
		}
		// …and the ordinary unnamed statement still runs on the pin.
		return unnamed(txCtx)
	}); err != nil {
		t.Fatalf("tx: %v", err)
	}
}

// #217 (2nd remand) — the READ-ONLY / WRITER DERIVATION of a tx-scoped ctx must carry the transaction's
// connection NAME. Such a derivation keeps the PIN, so dropping the name leaves a ctx that still resolves
// the transaction's connection while claiming to be on another database: a statement naming the tx's OWN
// database gets a FALSE LOUD, and one naming the other database RUNS on the pinned connection. php was
// the language that dropped it; go carries it at [ExecutionContext.WithReadOnly] / [WithWriter] — this
// pins that, because the R1 gates only used the ctx the tx boundary hands the body DIRECTLY.
//
// Driven through the central seam ([seamExecute]), which is where connectionFor is called.
// @verifies GEN-6, RW-3
func TestNamedDBAgreementSurvivesTheReadOnlyAndWriterDerivations(t *testing.T) {
	ctx, log, done := namedDBPools(t)
	defer done()
	const sql = "SELECT id, name FROM named_users ORDER BY id"

	_, err := withTransaction(ctx.WithConnectionName("B"), func(txCtx *ExecutionContext) (struct{}, error) {
		for _, d := range []struct {
			what string
			ctx  *ExecutionContext
		}{
			{"the tx ctx itself", txCtx},
			{"WithReadOnly()", txCtx.WithReadOnly()},
			{"WithWriter()", txCtx.WithWriter()},
			{"WithReadOnly().WithWriter()", txCtx.WithReadOnly().WithWriter()},
		} {
			// NO FALSE LOUD: the tx's OWN database still runs, on the pinned connection. The rows are
			// unforgeable — named_users exists in NO other registered db.
			rows, err := seamExecute(d.ctx, sql, nil, statementIntent{DB: "B"})
			if err != nil {
				t.Fatalf("%s: the tx's own db must NOT be falsely rejected: %v", d.what, err)
			}
			if len(rows) != 2 {
				t.Fatalf("%s: got %d rows, want B's 2", d.what, len(rows))
			}
			// An UNNAMED statement runs too (the ordinary in-body statement).
			if _, err := seamExecute(d.ctx, sql, nil, readIntent()); err != nil {
				t.Fatalf("%s: an unnamed in-body statement must run: %v", d.what, err)
			}
			// …and a DIFFERENT database is still LOUD (it would otherwise run on B's pinned conn).
			if _, err := seamExecute(d.ctx, sql, nil, statementIntent{DB: defaultConnection}); err == nil ||
				!strings.Contains(err.Error(), "transaction opened on 'B'") {
				t.Fatalf("%s: a different db must stay rejected, got %v", d.what, err)
			}
		}
		return struct{}{}, nil
	})
	if err != nil {
		t.Fatalf("named tx: %v", err)
	}
	// ONE checkout for the whole transaction, on B: the derivations did not turn an in-body statement into
	// a second connection, and nothing was taken from the default.
	if !reflect.DeepEqual(*log, []string{"B"}) {
		t.Fatalf("tx checkouts = %v, want [B] (ONE, on B)", *log)
	}
}

// closeBound ends the connection scope of the bound context, so the test can use the db directly.
func closeBound(t *testing.T, ctx context.Context) {
	t.Helper()
	b, err := leafBindingOf(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := b.exec.closeScope(); err != nil {
		t.Fatalf("close: %v", err)
	}
}

// A statement that failed runs again with other values: outside a transaction, and in one, whose connection keeps a
// statement prepared once it repeats.
// @verifies PERF-1, SQL-4
func TestAStatementThatFailedRunsAgain(t *testing.T) {
	db, ctx := openBoundT(t)
	defer func() { _ = db.Close() }()
	insert := func(c context.Context, id int64) error {
		_, err := RunSQL(c, "INSERT INTO t (id) VALUES (?)", []any{id}, nil)
		return err
	}
	scenario := func(c context.Context, from int64) error {
		for _, id := range []int64{from, from + 1} {
			if err := insert(c, id); err != nil {
				return err
			}
		}
		if insert(c, from+1) == nil {
			return errors.New("expected a duplicate key")
		}
		return insert(c, from+2)
	}
	if err := scenario(ctx, 1); err != nil {
		t.Fatalf("outside a transaction: %v", err)
	}
	if err := WithAmbientTransaction(ctx, func(txCtx context.Context) error { return scenario(txCtx, 11) }); err != nil {
		t.Fatalf("in a transaction: %v", err)
	}
	// Read through the binding: its scope holds the pool's one connection.
	bound, err := leafBindingOf(ctx)
	if err != nil {
		t.Fatal(err)
	}
	read, err := RawExecute(bound.exec, "SELECT id FROM t", nil, RawExecuteOptions{})
	if err != nil || len(read.Rows) != 6 {
		t.Fatalf("rows = %d (%v), want 6", len(read.Rows), err)
	}
}

// A read middleware that returns the rows it holds, the same rows each time: two reads with a relation, at the
// same time, both get the right graph, and the held rows do not change.
// @verifies REL-1, MW-4
func TestGroupChildrenKeepsTheRowsAMiddlewareHolds(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	for _, s := range []string{
		"CREATE TABLE u (id INTEGER PRIMARY KEY)", "CREATE TABLE p (id INTEGER PRIMARY KEY, author_id INTEGER)",
		"INSERT INTO u VALUES (1), (2)", "INSERT INTO p VALUES (10, 1), (11, 1), (12, 2)",
	} {
		if _, err := db.Exec(s); err != nil {
			t.Fatal(err)
		}
	}
	var mu sync.Mutex
	held := map[string]Rows{}
	defer RegisterMiddleware(context.Background(), &MiddlewareDescriptor{SQLRead: func(sql string, args []any, next SeamNext[Rows]) (Rows, error) {
		mu.Lock()
		defer mu.Unlock()
		if rows, ok := held[sql]; ok {
			return rows, nil
		}
		rows, err := next(sql, args)
		held[sql] = rows
		return rows, err
	}})()
	read := func() (string, error) {
		var graph string
		err := Middleware.Run(context.Background(), func(goCtx context.Context) error {
			ctx := BindLeafTransport(ContextForDBCtx(goCtx, db), "sqlite")
			type post struct{ id, author int64 }
			ints := func(r *Reader) (post, error) {
				id, _ := r.Int(0)
				author, _ := r.Int(1)
				return post{id, author}, nil
			}
			fields := []Field{{Name: "id"}, {Name: "author_id"}}
			users, err := Query(ctx, "SELECT id FROM u ORDER BY id", nil, "", "", 0, 0, nil, fields, ints)
			if err != nil {
				return err
			}
			posts, err := Query(ctx, "SELECT id, author_id FROM p ORDER BY id DESC", nil, "", "", 0, 0, nil, fields, ints)
			if err != nil {
				return err
			}
			var keys, authors []*int64
			for i := range users {
				keys = append(keys, &users[i].id)
			}
			for i := range posts {
				authors = append(authors, &posts[i].author)
			}
			out := paired(users, keys, posts, authors)
			for i := range out {
				slices.Reverse(out[i].B) // what a caller does with its own graph
			}
			graph = fmt.Sprint(out)
			return nil
		})
		return graph, err
	}
	const want = `[{{1 0} [{10 1} {11 1}]} {{2 0} [{12 2}]}]`
	if got, err := read(); err != nil || got != want {
		t.Fatalf("first read: %s (%v), want %s", got, err, want)
	}
	snapshot := func() string {
		mu.Lock()
		defer mu.Unlock()
		return string(appendJSON(nil, wire.WireListOf(held["SELECT id FROM u ORDER BY id"].rows))) +
			string(appendJSON(nil, wire.WireListOf(held["SELECT id, author_id FROM p ORDER BY id DESC"].rows)))
	}
	var wg sync.WaitGroup
	got, errs := make([]string, 2), make([]error, 2)
	for i := range got {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got[i], errs[i] = read()
		}()
	}
	wg.Wait()
	for i := range got {
		if errs[i] != nil || got[i] != want {
			t.Errorf("read %d: %s (%v), want %s", i, got[i], errs[i], want)
		}
	}
	const pristine = `[{"id":1},{"id":2}][{"id":12,"author_id":2},{"id":11,"author_id":1},{"id":10,"author_id":1}]`
	if after := snapshot(); after != pristine {
		t.Errorf("the held rows changed:\n got %s\nwant %s", after, pristine)
	}
}
