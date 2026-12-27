// DB-backed unit tests for the native leaf transport (#141): the tx-scope wrapper (WithAmbientTransaction)
// and the single-write summary shape. These exercise ExecuteSQL against a real in-proc sqlite so the
// transport's live SQL path + tx boundary are proven independently of the bc-generated bench cell (the
// full bench is blocked on bc#174). Go twins of the rust `leaves.rs` tests.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"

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
	return db, BindLeafTransport(ContextForDB(db), "sqlite")
}

// optsPort builds the `opts` control record port — the ExecOptions record the covered runner assembles:
// how to run the statement plus its two optional control structs (wire.WireNull() ⇒ the record's null
// field, which is how ABSENCE is spelled now that nothing is positional). `write` is the WriteMode ROW
// (or null for a read), so a read cannot claim a `returning` of its own (#206).
func optsPort(db, write, whereDynamic, guard wire.WireValue) wire.WireField {
	return port("opts", wire.WireRowOf([]wire.WireField{
		{Key: "db", Val: db},
		{Key: "guard", Val: guard},
		{Key: "whereDynamic", Val: whereDynamic},
		{Key: "write", Val: write},
	}))
}

// writeMode builds the `write` field's WriteMode row — a write, and whether it yields rows.
func writeModeRow(returning bool) wire.WireValue {
	return wire.WireRowOf([]wire.WireField{{Key: "returning", Val: wire.WireBool(returning)}})
}

// planRow builds a `whereDynamic` plan wire row from its frags and the three facts that finish the
// statement (`lead` / `tail` / `tailParams`), so a test states exactly the shape the emitter now wires.
func planRow(frags []wire.WireValue, lead, tail string, tailParams []wire.WireValue) wire.WireValue {
	return wire.WireRowOf([]wire.WireField{
		{Key: "frags", Val: wire.WireListOf(frags)},
		{Key: "lead", Val: wire.WireStr(lead)},
		{Key: "tail", Val: wire.WireStr(tail)},
		{Key: "tailParams", Val: wire.WireListOf(tailParams)},
	})
}

// planPort builds an `opts` record whose `whereDynamic` carries ONE fragment (the #209 cases). The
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
	return ExecuteSQL(ctx, sqlPayload([]wire.WireValue{wire.WireInt(id), wire.WireStr(v)}, "INSERT INTO t (id, v) VALUES (?, ?)", true))
}

// countT reads COUNT(*) via ExecuteSQL (the covered read path) and returns the single numeric cell.
func countT(t *testing.T, ctx context.Context) string {
	t.Helper()
	out, err := ExecuteSQL(ctx, sqlPayload(nil, "SELECT COUNT(*) AS c FROM t", false))
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	lp := out.AsList()
	if lp.Kind != wireProbeGot || lp.Got.Len() != 1 {
		t.Fatalf("count: want 1 row, got kind=%d len=%d", lp.Kind, lp.Got.Len())
	}
	row := lp.Got.ElemRow(0)
	np := row.Got.ProbeInt("c")
	if np.Kind != wireProbeGot {
		t.Fatalf("count cell not an int (kind=%d)", np.Kind)
	}
	return strconv.FormatInt(np.Got, 10)
}

// A non-RETURNING write returns the uniform one-row [{changes,lastInsertRowid}] summary (rust
// execute_sql parity) — NOT an empty list. (#141 slice-2 piece 2.)
func TestExecuteSQL_WriteSummaryShape(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()

	out, err := insT(ctx, 7, "a")
	if err != nil {
		t.Fatalf("insert: %v", err)
	}
	lp := out.AsList()
	if lp.Kind != wireProbeGot || lp.Got.Len() != 1 {
		t.Fatalf("write summary: want a 1-row list, got kind=%d len=%d", lp.Kind, lp.Got.Len())
	}
	row := lp.Got.ElemRow(0)
	if row.Kind != wireProbeGot {
		t.Fatalf("write summary elem is not a row (kind=%d)", row.Kind)
	}
	if ch := row.Got.ProbeInt("changes"); ch.Kind != wireProbeGot || ch.Got != 1 {
		t.Fatalf("changes = %+v, want 1", ch)
	}
	if li := row.Got.ProbeInt("lastInsertRowid"); li.Kind != wireProbeGot || li.Got != 7 {
		t.Fatalf("lastInsertRowid = %+v, want 7 (the inserted PK)", li)
	}
}

// WithAmbientTransaction atomicity (#142 / slice-2 piece 1): ok body COMMITs (all writes persist);
// a mid-tx body error ROLLBACKs (no rows persist). Mirror of rust's
// tx_commits_on_ok_and_rolls_back_on_err. Proves the covered tx runner's boundary is genuinely atomic.
func TestWithAmbientTransaction_CommitsOnOkRollsBackOnErr(t *testing.T) {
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
// non-tx ExecutionContext, so a plain ExecuteSQL write with it AFTER the tx runs on the bound (non-tx)
// connection and persists.
func TestWithAmbientTransaction_LeavesTheCallerContextUnchanged(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()

	if err := WithAmbientTransaction(ctx, func(txCtx context.Context) error { _, e := insT(txCtx, 1, "a"); return e }); err != nil {
		t.Fatalf("tx: %v", err)
	}
	if _, err := insT(ctx, 2, "b"); err != nil { // the caller's context — outside any tx
		t.Fatalf("post-tx write: %v", err)
	}
	if got := countT(t, ctx); got != "2" {
		t.Fatalf("row count = %s, want 2 (tx write + post-tx write)", got)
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
// cap ⇒ a *LimitExceededError with the relation-context fields and the EXACT batch count; within the
// cap ⇒ the rows, unchanged. This is the go leg of "the same behaviour in all five languages" — the
// twin of the rust `relation_guard_trips_on_the_raw_child_rows` and of the TS conformance guard
// vectors, proven against a real in-proc sqlite rather than by inspection.
func TestExecuteSQL_RelationGuardOnRawChildRows(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()
	for i, v := range []string{"a", "b", "c"} {
		if _, err := insT(ctx, int64(i+1), v); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}

	// 3 rows > cap 2 ⇒ the transport raises before the rows are handed on.
	_, err := ExecuteSQL(ctx, guardPayload("SELECT id, v FROM t ORDER BY id", 2, "t", "things"))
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
	out, err := ExecuteSQL(ctx, guardPayload("SELECT id, v FROM t ORDER BY id", 3, "t", "things"))
	if err != nil {
		t.Fatalf("a batch within its cap must pass: %v", err)
	}
	if lp := out.AsList(); lp.Kind != wireProbeGot || lp.Got.Len() != 3 {
		t.Fatalf("want the 3 rows back, got kind=%d len=%d", lp.Kind, lp.Got.Len())
	}

	// An UNCAPPED statement (no guard port at all) is never checked — the byte-unchanged path.
	if _, err := ExecuteSQL(ctx, sqlPayload(nil, "SELECT id, v FROM t ORDER BY id", false)); err != nil {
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
func TestExecuteSQL_DynamicWhereContinuesBoundedWhere(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()
	for i, v := range []string{"a", "b", "c"} {
		if _, err := insT(ctx, int64(i+1), v); err != nil {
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
	out, err := ExecuteSQL(ctx, leafPayload(
		optsPort(wire.WireNull(), wire.WireNull(),
			planRow([]wire.WireValue{frag}, "AND", " ORDER BY id LIMIT ?", []wire.WireValue{wire.WireInt(2)}), wire.WireNull()),
		port("params", wire.WireListOf([]wire.WireValue{wire.WireInt(1)})),
		port("sql", wire.WireStr("SELECT id FROM t WHERE id > ?")),
	))
	if err != nil {
		t.Fatalf("dynamic read: %v", err)
	}
	lp := out.AsList()
	if lp.Kind != wireProbeGot || lp.Got.Len() != 1 {
		t.Fatalf("id > 1 AND v = 'c' selects exactly one row, got kind=%d len=%d", lp.Kind, lp.Got.Len())
	}
	if id := lp.Got.ElemRow(0).Got.ProbeInt("id"); id.Kind != wireProbeGot || id.Got != 3 {
		t.Fatalf("id = %+v, want 3", id)
	}
}

// #346 — a wire int param binds as EXACTLY the int64 the caller passed. The transport used to widen it to
// float64 (the old JS-number convention) before binding, so an id above 2^53 was rounded to its neighbour
// and `WHERE id = ?` read — and UPDATE wrote — a DIFFERENT row. Every id in the suite sat below 2^53, so
// the rounding never showed. Proven against a real sqlite on the three param shapes the transport binds:
// a scalar, a list element (the `json_each(?)` JSON array), a row field (the batch-rows JSON), plus the
// PostgreSQL native-array element.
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
		lp := out.AsList()
		if lp.Kind != wireProbeGot || lp.Got.Len() != 1 {
			t.Fatalf("%s: want exactly the target row, got kind=%d len=%d", what, lp.Kind, lp.Got.Len())
		}
		if v := lp.Got.ElemRow(0).Got.ProbeString("v"); v.Got != "target" {
			t.Fatalf("%s: read row %q, want \"target\"", what, v.Got)
		}
	}

	// scalar
	out, err := ExecuteSQL(ctx, sqlPayload([]wire.WireValue{wire.WireInt(target)}, "SELECT v FROM t WHERE id = ?", false))
	only("scalar id", out, err)
	// list element (MySQL/SQLite bind a scalar list as ONE JSON array string)
	ids := wire.WireListOf([]wire.WireValue{wire.WireInt(target)})
	out, err = ExecuteSQL(ctx, sqlPayload([]wire.WireValue{ids}, "SELECT v FROM t WHERE id IN (SELECT value FROM json_each(?))", false))
	only("list id", out, err)
	// a write by id touches the requested row, not its neighbour
	if _, err := ExecuteSQL(ctx, sqlPayload([]wire.WireValue{wire.WireStr("updated"), wire.WireInt(target)}, "UPDATE t SET v = ? WHERE id = ?", true)); err != nil {
		t.Fatalf("update: %v", err)
	}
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

// #205 — a field ABSENT from a PRESENT struct, or present as the WRONG VARIANT, is an ABI BREAK, never
// an absent VALUE. bc types a port by the literal wired into it and REJECTS a partial struct, so a
// generated module always spells every field of every struct it wires, with the type the port declares
// (`null` is how absence is spelled). Neither shape came from one, and reading it anyway would silently
// drop a relation cap, erase a SKIP predicate, or run a write as a read. The five languages must agree;
// this is the go leg.
func TestExecuteSQL_MissingOrMistypedFieldOfAPresentStructIsLoud(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()
	for i, v := range []string{"a", "b", "c"} {
		if _, err := insT(ctx, int64(i+1), v); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}

	sqlPort := port("sql", wire.WireStr("SELECT id, v FROM t ORDER BY id"))
	paramsPort := port("params", wire.WireListOf(nil))
	cap2 := wire.WireRowOf([]wire.WireField{
		{Key: "limit", Val: wire.WireInt(2)},
		{Key: "model", Val: wire.WireStr("t")},
		{Key: "relation", Val: wire.WireStr("things")},
	})

	// Each case breaks exactly ONE declared field of a struct that is present — by DROPPING it first…
	for _, tc := range []struct {
		name    string
		payload wire.WireRow
		want    string
	}{
		{"payload without sql", leafPayload(paramsPort), `port "sql" is absent`},
		{"payload without params", leafPayload(sqlPort), `port "params" is absent`},
		{"record without db", leafPayload(sqlPort, paramsPort, port("opts", wire.WireRowOf([]wire.WireField{
			{Key: "guard", Val: wire.WireNull()}, {Key: "whereDynamic", Val: wire.WireNull()},
			{Key: "write", Val: wire.WireNull()},
		}))), `port "db" is absent`},
		{"record without write", leafPayload(sqlPort, paramsPort, port("opts", wire.WireRowOf([]wire.WireField{
			{Key: "db", Val: wire.WireNull()},
			{Key: "guard", Val: wire.WireNull()}, {Key: "whereDynamic", Val: wire.WireNull()},
		}))), `port "write" is absent`},
		{"record without whereDynamic", leafPayload(sqlPort, paramsPort, port("opts", wire.WireRowOf([]wire.WireField{
			{Key: "db", Val: wire.WireNull()},
			{Key: "guard", Val: wire.WireNull()}, {Key: "write", Val: wire.WireNull()},
		}))), `port "whereDynamic" is absent`},
		{"record without guard", leafPayload(sqlPort, paramsPort, port("opts", wire.WireRowOf([]wire.WireField{
			{Key: "db", Val: wire.WireNull()},
			{Key: "whereDynamic", Val: wire.WireNull()}, {Key: "write", Val: wire.WireNull()},
		}))), `port "guard" is absent`},
		{"write mode without returning", leafPayload(sqlPort, paramsPort,
			optsPort(wire.WireNull(), wire.WireRowOf(nil), wire.WireNull(), wire.WireNull())), `port "returning" is absent`},
		{"guard without model", leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireNull(), wire.WireNull(),
			wire.WireRowOf([]wire.WireField{{Key: "limit", Val: wire.WireInt(2)}, {Key: "relation", Val: wire.WireStr("things")}}))),
			`port "guard.model" is absent`},
		// An absent `guard.limit` / `guard.relation` reports ABSENT, not "expected an int, got NULL":
		// #205/#210's whole point is that a wire null and a missing key are different failures, and a
		// reader that names the wrong one sends the next reader looking for a null that was never there.
		{"guard without limit", leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireNull(), wire.WireNull(),
			wire.WireRowOf([]wire.WireField{{Key: "model", Val: wire.WireStr("t")}, {Key: "relation", Val: wire.WireStr("things")}}))),
			`port "guard.limit" is absent`},
		{"guard without relation", leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireNull(), wire.WireNull(),
			wire.WireRowOf([]wire.WireField{{Key: "limit", Val: wire.WireInt(2)}, {Key: "model", Val: wire.WireStr("t")}}))),
			`port "guard.relation" is absent`},
		// …and the PLAN and its FRAGMENTS, one level further down (#209).
		{"plan without frags", leafPayload(sqlPort, paramsPort,
			optsPort(wire.WireNull(), wire.WireNull(), wire.WireRowOf(nil), wire.WireNull())), `port "whereDynamic.frags" is absent`},
		// The plan's OWN three fields (#198/#202): without `lead` the clause cannot know whether it OPENS
		// a WHERE or CONTINUES one, and without `tail`/`tailParams` the statement loses its ORDER BY and
		// page — a different, unbounded row set that still looks like a successful read.
		{"plan without lead", leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireNull(),
			wire.WireRowOf([]wire.WireField{{Key: "frags", Val: wire.WireListOf(nil)},
				{Key: "tail", Val: wire.WireStr("")}, {Key: "tailParams", Val: wire.WireListOf(nil)}}), wire.WireNull())),
			`port "whereDynamic.lead" is absent`},
		{"plan without tail", leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireNull(),
			wire.WireRowOf([]wire.WireField{{Key: "frags", Val: wire.WireListOf(nil)},
				{Key: "lead", Val: wire.WireStr("WHERE")}, {Key: "tailParams", Val: wire.WireListOf(nil)}}), wire.WireNull())),
			`port "whereDynamic.tail" is absent`},
		{"plan without tailParams", leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireNull(),
			wire.WireRowOf([]wire.WireField{{Key: "frags", Val: wire.WireListOf(nil)},
				{Key: "lead", Val: wire.WireStr("WHERE")}, {Key: "tail", Val: wire.WireStr("")}}), wire.WireNull())),
			`port "whereDynamic.tailParams" is absent`},
		{"plan lead not a string", leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireNull(),
			wire.WireRowOf([]wire.WireField{{Key: "frags", Val: wire.WireListOf(nil)}, {Key: "lead", Val: wire.WireInt(42)},
				{Key: "tail", Val: wire.WireStr("")}, {Key: "tailParams", Val: wire.WireListOf(nil)}}), wire.WireNull())),
			`port "whereDynamic.lead" expected a wire string`},
		{"plan tailParams not a list", leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireNull(),
			wire.WireRowOf([]wire.WireField{{Key: "frags", Val: wire.WireListOf(nil)}, {Key: "lead", Val: wire.WireStr("WHERE")},
				{Key: "tail", Val: wire.WireStr("")}, {Key: "tailParams", Val: wire.WireStr("z")}}), wire.WireNull())),
			`port "whereDynamic.tailParams" expected a wire list`},
		{"fragment without skipped", leafPayload(sqlPort, paramsPort, planPort(wire.WireRowOf([]wire.WireField{
			{Key: "sql", Val: wire.WireStr("v = ?")}, {Key: "params", Val: wire.WireListOf([]wire.WireValue{wire.WireStr("zzz")})},
		}))), `whereDynamic.frags.skipped`},
		{"fragment without sql", leafPayload(sqlPort, paramsPort, planPort(wire.WireRowOf([]wire.WireField{
			{Key: "skipped", Val: wire.WireBool(false)}, {Key: "params", Val: wire.WireListOf([]wire.WireValue{wire.WireStr("zzz")})},
		}))), `whereDynamic.frags.sql`},
		{"fragment without params", leafPayload(sqlPort, paramsPort, planPort(wire.WireRowOf([]wire.WireField{
			{Key: "skipped", Val: wire.WireBool(false)}, {Key: "sql", Val: wire.WireStr("v = ?")},
		}))), `whereDynamic.frags.params`},
		// A SKIPPED fragment is unboxed too — it is spelled in full like any other.
		{"skipped fragment without sql", leafPayload(sqlPort, paramsPort, planPort(wire.WireRowOf([]wire.WireField{
			{Key: "skipped", Val: wire.WireBool(true)}, {Key: "params", Val: wire.WireListOf(nil)},
		}))), `whereDynamic.frags.sql`},
		// …and then by giving it the WRONG VARIANT, which is the same ABI break in every one of those
		// positions: bc emits the literal the port's type says, so nothing else can arrive from a
		// generated module, and reading it anyway is how a `returning` that is not a bool would run an
		// INSERT on the READ seam and a `skipped` that is not a bool would apply a predicate the call
		// SKIPPED — the #209 failure modes, reached by another route.
		{"payload sql not a string", leafPayload(paramsPort, port("sql", wire.WireInt(42))),
			`port "sql" expected a wire string`},
		{"payload params not a list", leafPayload(sqlPort, port("params", wire.WireStr("x"))),
			`port "params" expected a wire list`},
		{"opts not a row", leafPayload(sqlPort, paramsPort, port("opts", wire.WireStr("nope"))),
			`port "opts" expected a wire row`},
		{"write not a row", leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireStr("nope"), wire.WireNull(), wire.WireNull())),
			`port "write" expected a wire row`},
		{"returning not a bool", leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(),
			wire.WireRowOf([]wire.WireField{{Key: "returning", Val: wire.WireStr("nope")}}), wire.WireNull(), wire.WireNull())),
			`port "returning" expected a wire bool`},
		{"whereDynamic not a row", leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireNull(), wire.WireStr("nope"), wire.WireNull())),
			`port "whereDynamic" expected a wire row`},
		{"frags not a list", leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireNull(),
			wire.WireRowOf([]wire.WireField{{Key: "frags", Val: wire.WireStr("nope")}}), wire.WireNull())),
			`port "whereDynamic.frags" expected a wire list`},
		{"fragment not a row", leafPayload(sqlPort, paramsPort, planPort(wire.WireStr("nope"))),
			`port "whereDynamic.frags element" expected a wire row`},
		{"fragment skipped not a bool", leafPayload(sqlPort, paramsPort, planPort(wire.WireRowOf([]wire.WireField{
			{Key: "skipped", Val: wire.WireStr("no")}, {Key: "sql", Val: wire.WireStr("v = ?")},
			{Key: "params", Val: wire.WireListOf(nil)},
		}))), `port "whereDynamic.frags.skipped" expected a wire bool`},
		{"fragment sql not a string", leafPayload(sqlPort, paramsPort, planPort(wire.WireRowOf([]wire.WireField{
			{Key: "skipped", Val: wire.WireBool(false)}, {Key: "sql", Val: wire.WireInt(42)},
			{Key: "params", Val: wire.WireListOf(nil)},
		}))), `port "whereDynamic.frags.sql" expected a wire string`},
		{"fragment params not a list", leafPayload(sqlPort, paramsPort, planPort(wire.WireRowOf([]wire.WireField{
			{Key: "skipped", Val: wire.WireBool(false)}, {Key: "sql", Val: wire.WireStr("v = ?")},
			{Key: "params", Val: wire.WireStr("z")},
		}))), `port "whereDynamic.frags.params" expected a wire list`},
		{"guard not a row", leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireNull(), wire.WireNull(), wire.WireStr("nope"))),
			`port "guard" expected a wire row`},
		{"guard limit not an int", leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireNull(), wire.WireNull(),
			wire.WireRowOf([]wire.WireField{
				{Key: "limit", Val: wire.WireStr("nope")}, {Key: "model", Val: wire.WireStr("t")},
				{Key: "relation", Val: wire.WireStr("things")},
			}))), `port "guard.limit" expected a wire int`},
		{"guard model not a string", leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireNull(), wire.WireNull(),
			wire.WireRowOf([]wire.WireField{
				{Key: "limit", Val: wire.WireInt(2)}, {Key: "model", Val: wire.WireInt(42)},
				{Key: "relation", Val: wire.WireStr("things")},
			}))), `port "guard.model" expected a wire string`},
		{"guard relation not a string", leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireNull(), wire.WireNull(),
			wire.WireRowOf([]wire.WireField{
				{Key: "limit", Val: wire.WireInt(2)}, {Key: "model", Val: wire.WireStr("t")},
				{Key: "relation", Val: wire.WireInt(42)},
			}))), `port "guard.relation" expected a wire string`},
	} {
		_, err := ExecuteSQL(ctx, tc.payload)
		if err == nil {
			t.Fatalf("%s: must be loud, got no error", tc.name)
		}
		if !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("%s: error %q does not name the broken field (want %q)", tc.name, err.Error(), tc.want)
		}
	}

	// The LEGAL absences stay silent: an omitted record is a plain read, and a null FIELD is how an
	// absent write mode / plan / cap is spelled. Neither may be turned into a failure by the above.
	if _, err := ExecuteSQL(ctx, leafPayload(sqlPort, paramsPort)); err != nil {
		t.Fatalf("an omitted control record is a plain read, got %v", err)
	}
	if _, err := ExecuteSQL(ctx, leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireNull(), wire.WireNull(), wire.WireNull()))); err != nil {
		t.Fatalf("an all-null control record is a plain read, got %v", err)
	}
	// …and a cap that IS spelled still trips (the fail-closed reads did not disarm it).
	if _, err := ExecuteSQL(ctx, leafPayload(sqlPort, paramsPort, optsPort(wire.WireNull(), wire.WireNull(), wire.WireNull(), cap2))); err == nil {
		t.Fatal("a relation batch over its cap must still raise")
	}
}

// relationThroughLeaves runs a relation THE ONLY WAY PRODUCTION REACHES ONE — through the three leaves
// the codegen path calls (`src/scp/leaf-transport.ts:184,187,190`): `executeSQL` for the parent read,
// `pluck` to dedupe the parent keys, `executeSQL` again for the BATCHED child fetch (the statement a
// cross-DB relation names its own database on), then `group` to nest the children onto their parents.
// There is no fourth entry point; the generated module has nothing else to call. `childDB` is the child
// fetch's `db` control field — a wire null is the DEFAULT connection.
//
// Every statement here crosses the same central seam the walker does, so a registered middleware
// observes both of them; and the leaf transport must be BOUND by the caller (that is what decides which
// context, and therefore which connection registry, the statements resolve against).
func relationThroughLeaves(ctx context.Context, parentSQL, childSQL, pk, fk, into string, childDB wire.WireValue) (wire.WireValue, error) {
	noOpts := func() wire.WireField {
		return optsPort(wire.WireNull(), wire.WireNull(), wire.WireNull(), wire.WireNull())
	}
	parents, err := ExecuteSQL(ctx, leafPayload(
		port("sql", wire.WireStr(parentSQL)), port("params", wire.WireListOf(nil)), noOpts()))
	if err != nil {
		return wire.WireNull(), err
	}
	keys, err := PluckKeys(ctx, leafPayload(port("col", wireStrings(pk)), port("rows", parents)))
	if err != nil {
		return wire.WireNull(), err
	}
	// ONE param: the deduped key set. The leaf owns its dialect encoding (a JSON array on sqlite/MySQL,
	// a native array on PG) — the same shaping the batched child SELECT is compiled against.
	children, err := ExecuteSQL(ctx, leafPayload(
		port("sql", wire.WireStr(childSQL)),
		port("params", wire.WireListOf([]wire.WireValue{keys})),
		optsPort(childDB, wire.WireNull(), wire.WireNull(), wire.WireNull())))
	if err != nil {
		return wire.WireNull(), err
	}
	return GroupChildren(ctx, leafPayload(
		port("children", children),
		port("fk", wireStrings(fk)),
		port("into", wire.WireStr(into)),
		port("parents", parents),
		port("pk", wireStrings(pk)),
		port("single", wire.WireBool(false)),
	))
}

// childrenUnder returns how many children the grouped output nested on parent index `i` under `into`.
func childrenUnder(t *testing.T, grouped wire.WireValue, i int, into string) int {
	t.Helper()
	lp := grouped.AsList()
	if lp.Kind != wireProbeGot || lp.Got.Len() <= i {
		t.Fatalf("grouped output is not a list of at least %d parents: %+v", i+1, grouped)
	}
	row := lp.Got.ElemRow(i)
	if row.Kind != wireProbeGot {
		t.Fatalf("parent %d is not a row", i)
	}
	kids := row.Got.ProbeList(into)
	if kids.Kind != wireProbeGot {
		t.Fatalf("parent %d carries no %q list", i, into)
	}
	return kids.Got.Len()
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

func (p *countingPool) Acquire() (PooledConn, error) {
	*p.log = append(*p.log, p.label)
	return p.inner.Acquire()
}

func (p *countingPool) Release(conn PooledConn, destroy bool) error {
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
	reg := NewConnectionRegistry(map[string]ReaderWriterPools{
		DefaultConnection: SinglePoolPair(&countingPool{inner: NewSQLDBPool(a, defaultConnectTimeoutMillis), label: "A", log: log}),
		"B":               SinglePoolPair(&countingPool{inner: NewSQLDBPool(b, defaultConnectTimeoutMillis), label: "B", log: log}),
	})
	ctx := ContextForRouting(RoutingConfig{
		Registry: reg,
		Sticky:   NewWriterStickyClock(StickyOptions{UseWriterAfterTransaction: boolPtr(false)}),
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
func TestExecuteSQL_NamedDBRoutesTheStatement(t *testing.T) {
	exec, _, done := namedDBPools(t)
	defer done()
	ctx := BindLeafTransport(exec, "sqlite")

	read := func(db wire.WireValue) (wire.WireValue, error) {
		return ExecuteSQL(ctx, leafPayload(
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
	if l := got.AsList(); l.Kind != wireProbeGot || l.Got.Len() != 2 {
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
// (`test/scp/emitter.test.ts` gates the lowering); here the leaf carries it to ConnectionFor and the ONE
// [ConnectionRegistry] resolves it. The tables are DISJOINT, so a mis-routed half sees no table at all.
func TestRelationThroughLeaves_NamedDBRoutesTheChildFetch(t *testing.T) {
	exec, _, done := namedDBPools(t)
	defer done()
	ctx := BindLeafTransport(exec, "sqlite")

	const parentSQL = "SELECT id FROM only_in_a ORDER BY id"
	const childSQL = "SELECT id, name FROM named_users WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id"

	// NAMED ⇒ B served the child fetch, and the nested rows prove it: `named_users` exists in NO other
	// registered database, and `only_in_a` exists ONLY on the default one.
	grouped, err := relationThroughLeaves(ctx, parentSQL, childSQL, "id", "id", "kids", wire.WireStr("B"))
	if err != nil {
		t.Fatalf(`child fetch on "B": %v`, err)
	}
	if n := childrenUnder(t, grouped, 0, "kids"); n != 1 {
		t.Fatalf(`child fetch on "B" nested %d children on parent 1, want 1`, n)
	}

	// NEGATIVE CONTROL — the SAME relation with the child fetch's name DROPPED (a wire null, which is
	// exactly the pre-#217 lowering) sends it to the DEFAULT connection, where `named_users` does not
	// exist. Measured, not reasoned: this is the wrong-database execution the name prevents.
	if _, err := relationThroughLeaves(ctx, parentSQL, childSQL, "id", "id", "kids", wire.WireNull()); err == nil {
		t.Fatal("a dropped name must hit the DEFAULT connection, where named_users does not exist — got no error")
	} else if !strings.Contains(err.Error(), "named_users") {
		t.Fatalf("dropped-name error = %v, want a missing-table failure naming named_users", err)
	}

	// An UNREGISTERED name is LOUD, never a silent fall back to the parent's database.
	if _, err := relationThroughLeaves(ctx, parentSQL, childSQL, "id", "id", "kids", wire.WireStr("ghost")); err == nil ||
		!strings.Contains(err.Error(), "no connection registered under name 'ghost'") {
		t.Fatalf(`child fetch on "ghost" error = %v, want the loud unregistered-name failure`, err)
	}
}

// A named statement on a NON-ROUTED ctx (the single-primary-db [ContextForDB] path) has no registry to
// resolve the name against, so it must be LOUD. Running it on the primary db anyway is the silent
// wrong-database execution named-DB lowering exists to prevent — and a single-DB deployment is exactly
// where it would go unnoticed.
func TestExecuteSQL_NamedDBOnANonRoutedContextIsLoud(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()
	_, err := ExecuteSQL(ctx, leafPayload(
		port("sql", wire.WireStr("SELECT id FROM t")),
		port("params", wire.WireListOf(nil)),
		optsPort(wire.WireStr("analytics"), wire.WireNull(), wire.WireNull(), wire.WireNull()),
	))
	if err == nil || !strings.Contains(err.Error(), "a statement names connection 'analytics'") {
		t.Fatalf("non-routed named statement error = %v, want the loud no-registry failure", err)
	}
	// The DEFAULT connection is the single-db case itself and still runs.
	if _, err := ExecuteSQL(ctx, leafPayload(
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
func TestExecuteSQL_NamedDBInsideATransactionMustAgree(t *testing.T) {
	exec, log, done := namedDBPools(t)
	defer done()

	read := func(ctx context.Context, db wire.WireValue) (wire.WireValue, error) {
		return ExecuteSQL(ctx, leafPayload(
			port("sql", wire.WireStr("SELECT id, name FROM named_users ORDER BY id")),
			port("params", wire.WireListOf(nil)),
			optsPort(db, wire.WireNull(), wire.WireNull(), wire.WireNull()),
		))
	}
	// The DEFAULT db has no `named_users`, so a read that reaches it fails on the TABLE — which is how a
	// silently-mis-routed statement is told apart from a LOUD refusal.
	countOnA := func(ctx context.Context, db wire.WireValue) (wire.WireValue, error) {
		return ExecuteSQL(ctx, leafPayload(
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
		// A statement naming ANOTHER database is LOUD. Before this it returned B's rows' worth of nothing:
		// it ran on the tx's own (DEFAULT) connection, silently.
		if _, err := read(txCtx, wire.WireStr("B")); err == nil ||
			!strings.Contains(err.Error(), "transaction opened on 'default'") {
			t.Fatalf(`db "B" inside a default tx = %v, want the LOUD disagreement`, err)
		}
		// An UNREGISTERED name is loud too (the pin used to swallow it whole).
		if _, err := read(txCtx, wire.WireStr("ghost")); err == nil ||
			!strings.Contains(err.Error(), "names connection 'ghost'") {
			t.Fatalf(`db "ghost" inside a tx = %v, want LOUD`, err)
		}
		return nil
	}); err != nil {
		t.Fatalf("default tx: %v", err)
	}

	// A transaction on "B": the statement naming "B" AGREES and runs on the pin — the rows are
	// unforgeable (named_users exists in NO other registered db) — and "default" now disagrees.
	if err := WithAmbientTransaction(BindLeafTransport(exec.WithConnectionName("B"), "sqlite"), func(txCtx context.Context) error {
		got, err := read(txCtx, wire.WireStr("B"))
		if err != nil {
			t.Fatalf(`db "B" inside a tx on B must run: %v`, err)
		}
		if l := got.AsList(); l.Kind != wireProbeGot || l.Got.Len() != 2 {
			t.Fatalf(`db "B" inside a tx on B returned %v, want B's 2 rows`, got)
		}
		if _, err := read(txCtx, wire.WireNull()); err != nil {
			t.Fatalf("an unnamed in-body statement must run on the pin: %v", err)
		}
		if _, err := countOnA(txCtx, wire.WireStr("default")); err == nil ||
			!strings.Contains(err.Error(), "transaction opened on 'B'") {
			t.Fatalf(`db "default" inside a tx on B = %v, want the LOUD disagreement`, err)
		}
		return nil
	}); err != nil {
		t.Fatalf("named tx: %v", err)
	}
	// The transcript, READ rather than discarded (the php, rust and python twins assert theirs too): ONE
	// checkout per transaction, each on its own database, and the REJECTED statements reached no pool.
	if !reflect.DeepEqual(*log, []string{"A", "B"}) {
		t.Fatalf("tx checkouts = %v, want [A B] (ONE per tx, each on its own db)", *log)
	}
}

// #217 R2 — a NON-ROUTED ctx rejects a named statement IDENTICALLY inside a transaction and outside it.
// The guard used to sit BEFORE the pin on the TS/php planes and AFTER it here, so "a named statement in a
// non-routed tx" threw in two languages and ran silently in three.
func TestExecuteSQL_NamedDBOnANonRoutedContextIsLoudInsideATransactionToo(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()
	named := func(ctx context.Context) error {
		_, err := ExecuteSQL(ctx, leafPayload(
			port("sql", wire.WireStr("SELECT id FROM t")),
			port("params", wire.WireListOf(nil)),
			optsPort(wire.WireStr("analytics"), wire.WireNull(), wire.WireNull(), wire.WireNull()),
		))
		return err
	}
	unnamed := func(ctx context.Context) error {
		_, err := ExecuteSQL(ctx, leafPayload(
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
// Driven through the central seam ([Execute]), which is where ConnectionFor is called.
func TestNamedDBAgreementSurvivesTheReadOnlyAndWriterDerivations(t *testing.T) {
	ctx, log, done := namedDBPools(t)
	defer done()
	const sql = "SELECT id, name FROM named_users ORDER BY id"

	_, err := WithTransaction(ctx.WithConnectionName("B"), func(txCtx *ExecutionContext) (struct{}, error) {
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
			rows, err := Execute(d.ctx, sql, nil, StatementIntent{DB: "B"})
			if err != nil {
				t.Fatalf("%s: the tx's own db must NOT be falsely rejected: %v", d.what, err)
			}
			if len(rows) != 2 {
				t.Fatalf("%s: got %d rows, want B's 2", d.what, len(rows))
			}
			// An UNNAMED statement runs too (the ordinary in-body statement).
			if _, err := Execute(d.ctx, sql, nil, ReadIntent()); err != nil {
				t.Fatalf("%s: an unnamed in-body statement must run: %v", d.what, err)
			}
			// …and a DIFFERENT database is still LOUD (it would otherwise run on B's pinned conn).
			if _, err := Execute(d.ctx, sql, nil, StatementIntent{DB: DefaultConnection}); err == nil ||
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

// A nested Transaction joins the one that is open when it names the same database or none, and is refused when it names
// another. The twin of the tests in the other four languages.
func TestNestedTransactionNamesTheDatabaseOfTheOuterOne(t *testing.T) {
	for _, c := range []struct {
		outer   string
		derive  bool
		inner   string
		refused bool
	}{
		{"", false, "", false}, {"", true, "", false}, {"", true, "default", false}, {"", true, "B", true},
		{"B", false, "", false}, {"B", true, "B", false}, {"B", true, "", false}, {"B", true, "default", true},
	} {
		t.Run("nested "+c.inner+" in "+c.outer, func(t *testing.T) {
			ctx, log, done := namedDBPools(t)
			defer done()
			ran := false
			_, err := Transaction(ctx.WithConnectionName(c.outer), "sqlite", DefaultTransactionOptions(), func(tx *ExecutionContext) (int, error) {
				if c.derive {
					tx = tx.WithConnectionName(c.inner)
				}
				return Transaction(tx, "sqlite", DefaultTransactionOptions(), func(in *ExecutionContext) (int, error) {
					ran = true
					table, name := "only_in_a", c.outer
					if c.outer == "B" {
						table = "named_users"
					}
					for _, db := range []string{"", name} { // both run on the database of the transaction
						if _, err := Execute(in, "SELECT id FROM "+table, nil, StatementIntent{DB: db}); err != nil {
							return 0, err
						}
					}
					return 0, nil
				})
			})
			if refused := err != nil && strings.Contains(err.Error(), "transaction opened on"); refused != c.refused || ran == c.refused || (err != nil) != c.refused {
				t.Errorf("err = %v, ran = %v, want refused = %v", err, ran, c.refused)
			}
			if len(*log) != 1 {
				t.Errorf("connections taken: %v, want one", *log)
			}
		})
	}
}
