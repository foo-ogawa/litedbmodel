// litedbmodel v2 SCP — the op-INDEPENDENT NATIVE leaf TRANSPORT (#141), Go.
//
// The bc `go-typed-native` covered module (the generated `<Method>()` entry) calls ONE op-agnostic leaf
// transport DIRECTLY at each covered node: `ExecuteSQL` (a SQL node), `PluckKeys` (relation key
// extraction), `GroupChildren` (relation parent grouping). Each takes ONE generic `wire.WireRow`
// payload (the node's ports as named fields) and each node's result rides back as a BC-OWNED
// `wire.WireValue`, so these three transports are the ONLY boundary between
// the wire plane and the runtime: they convert `wire.WireValue` ↔ bc `Value`/`*Obj` and delegate the
// relation shaping to the SHARED grouping CORE (grouping.go `dedupeKeyTuplesG`/`groupByKeyG`/
// `attachG`). There is NO second grouping implementation here — that core is the single source of
// truth, and this file is its only consumer; this file only bridges
// wire ↔ Value at the transport edge and issues SQL through the central [Execute]/[Run] seam. This is
// the Go twin of the rust `execute_sql`/`pluck_keys`/`group_children` leaf (same op-agnostic wire
// contract), NOT the py/php native-record method leaf.
//
// CONNECTION: the covered module passes its caller's `context.Context` to every transport call (bc's
// transport contract carries no db handle), and the [ExecutionContext] a statement runs on rides IN that
// context: the consumer binds it with [BindLeafTransport] and calls the generated entries with the
// returned context. Go has no goroutine-local storage, so the call's context is the only thing that
// tells concurrent requests apart — each request binds its own ExecutionContext, and a transaction
// ([WithAmbientTransaction]) hands its body a DERIVED context bound to the tx-scoped ExecutionContext,
// leaving every other request's context untouched. It is the CONTEXT that is bound, not a raw db: the ctx
// is what carries the connection ROUTING (reader/writer split, named DB, writer-sticky), and this is the
// only path a bc typed-native module reaches a connection by, so a routed consumer configuration has to
// arrive HERE. Wrapping the db in [ContextForDB] inside the binder instead — which never sets `routing` —
// left every routed setup inert (#214).

package litedbmodel_runtime

import (
	"context"
	"fmt"
	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
	"math"
	"strconv"
	"strings"

	bc "github.com/foo-ogawa/behavior-contracts/go"
)

// wireProbeGot mirrors the BC-OWNED wire package's probe-result Kind for "present and matching" (the
// wire package keeps its probe-kind consts unexported; 0 = got is the stable public contract the
// generated de-box also compares against).
const wireProbeGot uint8 = 0

// leafBinding is what a Go context carries to the leaf transport: the [ExecutionContext] the statements
// run on and the dialect their placeholders render for.
type leafBinding struct {
	exec    *ExecutionContext
	dialect string
}

// leafBindingKey is the private context key the binding rides under.
type leafBindingKey struct{}

// BindLeafTransport returns a Go context — derived from the one `exec` rides — that carries `exec` (+ the
// dialect for placeholder rendering) to the leaf transport: every bc-generated entry called with it, or
// with any context derived from it, issues its statements on `exec`. Bind once per request, with an
// ExecutionContext built for that request ([ContextForDBCtx] / [ContextForRoutingCtx] over the request's
// context): the ExecutionContext is the request scope, so its writer-sticky stamp ([WriterStickyClock])
// is that request's alone. A single-DB consumer passes a [ContextForDB] ctx; a routed one a
// [ContextForRouting] ctx, and its reader/writer split, named-DB registry and writer-sticky then resolve
// per statement inside [ExecutionContext.ConnectionFor] — the leaf issues an INTENT, the ctx picks the
// connection.
func BindLeafTransport(exec *ExecutionContext, dialect string) context.Context {
	return bindLeaf(exec.Context(), leafBinding{exec: exec, dialect: dialect})
}

func bindLeaf(goCtx context.Context, b leafBinding) context.Context {
	return context.WithValue(goCtx, leafBindingKey{}, b)
}

// leafBindingOf reads the binding a generated entry's context carries. Absent is LOUD: a statement with
// no ExecutionContext has no connection to run on, and there is nothing else to fall back to.
func leafBindingOf(goCtx context.Context) (leafBinding, error) {
	if b, ok := goCtx.Value(leafBindingKey{}).(leafBinding); ok {
		return b, nil
	}
	return leafBinding{}, fmt.Errorf("leaf transport: the context carries no execution context (call the generated entry with a context returned by BindLeafTransport, or derived from one)")
}

// ── Port unbox — the generic-wire payload → the leaf's declared ports ───────────────────────────────
//
// A leaf transport takes ONE generic wire.WireRow payload whose fields ARE the node's ports (the
// covered runner assembles it by name), so divergent port SETS across leaves are just different field
// lists behind ONE signature <Leaf>(payload wire.WireRow) (wire.WireValue, error). Unbox is
// FAIL-CLOSED: an absent or wrong-variant port is a loud error, never a silent default — a port that
// is not there is an ABI break, not a data case.
//
// A list port is BORROWED: the leaf bodies read the payload's own cells and write to none of them, so no
// cell is converted or copied on its way through a leaf.

// wireProbeAbsent mirrors the BC-OWNED wire package's probe Kind for "no attribute for this field"
// (the wire package keeps its probe-kind consts unexported; 2 = absent is the stable contract).
const wireProbeAbsent uint8 = 2

// portErr is the fail-closed port failure: an ABSENT port names the port, a present-but-wrong one also
// names the DECLARED wire kind and the producer's actual tag.
func portErr(name, expected string, kind uint8, actual string) error {
	if kind == wireProbeAbsent {
		return fmt.Errorf("leaf transport: port %q is absent from the payload", name)
	}
	return fmt.Errorf("leaf transport: port %q expected a wire %s, got %s", name, expected, actual)
}

// portBool reads a bool port (the control record's write / returning, or group's single).
func portBool(payload wire.WireRow, name string) (bool, error) {
	p := payload.ProbeBool(name)
	if p.Kind != wireProbeGot {
		return false, portErr(name, "bool", p.Kind, p.ActualWireType)
	}
	return p.Got, nil
}

// portString reads a string port (sql / into).
func portString(payload wire.WireRow, name string) (string, error) {
	p := payload.ProbeString(name)
	if p.Kind != wireProbeGot {
		return "", portErr(name, "string", p.Kind, p.ActualWireType)
	}
	return p.Got, nil
}

// portList reads a list port (params / rows / parents / children) — the payload's own cells, read-only.
func portList(payload wire.WireRow, name string) ([]wire.WireValue, error) {
	p := payload.ProbeList(name)
	if p.Kind != wireProbeGot {
		return nil, portErr(name, "list", p.Kind, p.ActualWireType)
	}
	return p.Got.Items(), nil
}

// portStrings reads an {arr:'string'} port — the ordered key-column TUPLE (col / pk / fk). Every
// element must be a wire string (a column NAME), so it reads straight off the string probe: no cell
// materialization is involved.
func portStrings(payload wire.WireRow, name string) ([]string, error) {
	p := payload.ProbeList(name)
	if p.Kind != wireProbeGot {
		return nil, portErr(name, "list", p.Kind, p.ActualWireType)
	}
	out := make([]string, p.Got.Len())
	for i := range out {
		e := p.Got.ElemString(i)
		if e.Kind != wireProbeGot {
			return nil, portErr(name, "string element", e.Kind, e.ActualWireType)
		}
		out[i] = e.Got
	}
	return out, nil
}

// optRowField reads a NULLABLE STRUCT field of a struct that IS present. A wire NULL is the declared
// ABSENCE (no cap / no plan / a read); an ABSENT KEY is an ABI BREAK, and the two must not collapse:
// bc types a port by the literal wired into it and REJECTS a partial struct, so a generated module
// ALWAYS spells every field (`null` is how absence is spelled). A key that is not there did not come
// from one, and reading it as null would silently drop a relation cap, erase a SKIP predicate, or run a
// write as a read (#205).
func optRowField(row wire.WireRow, name string) (wire.WireRow, bool, error) {
	p := row.ProbeRow(name)
	switch p.Kind {
	case wireProbeGot:
		return p.Got, true, nil
	case wireProbeNull:
		return wire.WireRow{}, false, nil
	default:
		return wire.WireRow{}, false, portErr(name, "row", p.Kind, p.ActualWireType)
	}
}

// relationGuard is the unboxed `guard` port: the relation runaway cap the emitter baked onto a guarded
// relation child fetch, together with the identity the raised error reports (Go twin of the litedbmodel
// `RelationGuard` record). On the WIRE `model`'s key is always spelled — bc types a port by the literal
// wired into it and rejects a partial struct — so "no model" rides as a wire null ("" ⇒ "unknown" in the
// error), and the key itself is read fail-closed rather than defaulted when absent.
type relationGuard struct {
	limit    int
	model    string
	relation string
}

// portRelationGuard reads the `guard` field of the control record. A wire NULL ⇒ nil ⇒ the statement is
// uncapped and NO check runs; an ABSENT KEY is LOUD ([optRowField]), because a guard read as "no cap" is
// the runaway the cap exists to stop. PRESENT but malformed is equally loud, never a silently dropped
// guard — a guard that fails to unbox is a runaway that would otherwise sail through.
func portRelationGuard(opts wire.WireRow) (*relationGuard, error) {
	row, present, err := optRowField(opts, "guard")
	if err != nil {
		return nil, err
	}
	if !present {
		return nil, nil
	}
	n := row.ProbeInt("limit")
	if n.Kind != wireProbeGot {
		return nil, portErr("guard.limit", "int", n.Kind, n.ActualWireType)
	}
	limit := int(n.Got)
	rel := row.ProbeString("relation")
	if rel.Kind != wireProbeGot {
		return nil, portErr("guard.relation", "string", rel.Kind, rel.ActualWireType)
	}
	g := &relationGuard{limit: limit, relation: rel.Got}
	// `model` is a NULLABLE field, so a wire null is its declared absence ("" ⇒ "unknown" in the error)
	// — but the KEY must be there, exactly like every other field of a struct the generator wrote.
	switch model := row.ProbeString("model"); model.Kind {
	case wireProbeGot:
		g.model = model.Got
	case wireProbeNull:
	default:
		return nil, portErr("guard.model", "string", model.Kind, model.ActualWireType)
	}
	return g, nil
}

// dynamicWhereFrag is one unboxed dynamic-WHERE fragment: its SQL text, its bound params (wire), and the
// per-call SKIP flag. The homogeneous fragment vocabulary the leaf assembles at run (CLAUDE.md §2: SQL
// text + params + a SKIP flag) — a skipped fragment is PRESENT with `skipped` true, never a null
// element. Go twin of the TS `DynamicWhereFrag`.
type dynamicWhereFrag struct {
	skipped bool
	sql     string
	params  []wire.WireValue
}

// dynamicWherePlan is the unboxed `whereDynamic` plan: the fragments plus the three facts that FINISH
// the statement. `lead` is the connector the first surviving fragment joins the head with ("AND" when
// the head already ends in a static WHERE, "WHERE" when it does not); `tail` is the text that follows
// the WHERE region (` ORDER BY …` / the page / the row lock, "" when the statement ends there) and
// `tailParams` its own bound values. They come from the emitter's SELECT builder, which is what put the
// WHERE in the statement — so assembly is a CONCATENATION and no scan of the base SQL is involved. Go
// twin of the TS `DynamicWherePlan`.
type dynamicWherePlan struct {
	frags      []dynamicWhereFrag
	lead       string
	tail       string
	tailParams []wire.WireValue
}

// portDynamicWhere reads the `whereDynamic` field of the control record — a wire row
// `{frags, lead, tail, tailParams}`. A wire NULL ⇒ nil ⇒ no dynamic WHERE (the statement passes through
// unchanged): only a read that declares an OPTIONAL predicate carries a plan (CLAUDE.md §2). An ABSENT
// KEY is LOUD ([optRowField]), because a plan read as "no plan" erases the call's SKIP predicates.
// PRESENT but wrong-variant, or a malformed fragment, is equally loud — and so is a missing `lead` /
// `tail` / `tailParams`: defaulting `lead` opens a second WHERE (or continues an absent one), and
// defaulting the tail DROPS the statement's ORDER BY and page while still returning rows.
func portDynamicWhere(opts wire.WireRow) (*dynamicWherePlan, error) {
	row, present, err := optRowField(opts, "whereDynamic")
	if err != nil {
		return nil, err
	}
	if !present {
		return nil, nil
	}
	fl := row.ProbeList("frags")
	if fl.Kind != wireProbeGot {
		return nil, portErr("whereDynamic.frags", "list", fl.Kind, fl.ActualWireType)
	}
	frags := make([]dynamicWhereFrag, fl.Got.Len())
	for i := range frags {
		row := fl.Got.ElemRow(i)
		if row.Kind != wireProbeGot {
			return nil, portErr("whereDynamic.frags element", "row", row.Kind, row.ActualWireType)
		}
		skipped := row.Got.ProbeBool("skipped")
		if skipped.Kind != wireProbeGot {
			return nil, portErr("whereDynamic.frags.skipped", "bool", skipped.Kind, skipped.ActualWireType)
		}
		sql := row.Got.ProbeString("sql")
		if sql.Kind != wireProbeGot {
			return nil, portErr("whereDynamic.frags.sql", "string", sql.Kind, sql.ActualWireType)
		}
		fp := row.Got.ProbeList("params")
		if fp.Kind != wireProbeGot {
			return nil, portErr("whereDynamic.frags.params", "list", fp.Kind, fp.ActualWireType)
		}
		frags[i] = dynamicWhereFrag{skipped: skipped.Got, sql: sql.Got, params: fp.Got.Items()}
	}
	lead := row.ProbeString("lead")
	if lead.Kind != wireProbeGot {
		return nil, portErr("whereDynamic.lead", "string", lead.Kind, lead.ActualWireType)
	}
	tail := row.ProbeString("tail")
	if tail.Kind != wireProbeGot {
		return nil, portErr("whereDynamic.tail", "string", tail.Kind, tail.ActualWireType)
	}
	tp := row.ProbeList("tailParams")
	if tp.Kind != wireProbeGot {
		return nil, portErr("whereDynamic.tailParams", "list", tp.Kind, tp.ActualWireType)
	}
	return &dynamicWherePlan{frags: frags, lead: lead.Got, tail: tail.Got, tailParams: tp.Got.Items()}, nil
}

// execOptions is the UNBOXED control record of one statement (the `opts` port — the TS `ExecOptions`):
// how to run it plus the two optional control structs. Everything the transport branches on besides the
// statement itself lives here, so a new fact is a new FIELD and no call site's arguments shift (#193).
type execOptions struct {
	// db is the NAMED connection (database) the statement runs on — "" ⇒ the DEFAULT connection. Baked
	// at emit from the statement's model (the litedbmodel `connectionOf`), or, for a relation child
	// fetch, from the compiled op's TARGET model. It reaches the router as [StatementIntent.DB].
	db        string
	write     *writeMode
	wherePlan *dynamicWherePlan
	guard     *relationGuard
}

// writeMode is the unboxed `write` field: nil ⇒ the statement is a READ, non-nil ⇒ a write carrying its
// OWN `returning`. ONE field with three values, so "returns rows but is not a write" is not a state
// this transport can be handed (#206) — there is nothing to reject at run time because it cannot exist.
type writeMode struct {
	returning bool
}

// portWriteMode reads the `write` field of the control record. A wire NULL ⇒ nil ⇒ a READ; an ABSENT KEY
// is LOUD ([optRowField]), and PRESENT but malformed is equally loud — a write read as a read runs an
// INSERT on the read seam.
func portWriteMode(opts wire.WireRow) (*writeMode, error) {
	row, present, err := optRowField(opts, "write")
	if err != nil {
		return nil, err
	}
	if !present {
		return nil, nil
	}
	returning, err := portBool(row, "returning")
	if err != nil {
		return nil, err
	}
	return &writeMode{returning: returning}, nil
}

// portExecOptions reads the OPTIONAL `opts` control record. ABSENT (or null) ⇒ the ZERO record — a plain
// READ with no dynamic WHERE and no cap, which is the ONE statement shape that omits the port (its
// payload is `sql` + `params` and nothing else). PRESENT ⇒ every field is read FAIL-CLOSED: the record
// is what says whether the statement writes, so a missing field is an ABI break, never a default.
func portExecOptions(payload wire.WireRow) (execOptions, error) {
	p := payload.ProbeRow("opts")
	if p.Kind == wireProbeAbsent || p.Kind == wireProbeNull {
		return execOptions{}, nil
	}
	if p.Kind != wireProbeGot {
		return execOptions{}, portErr("opts", "row", p.Kind, p.ActualWireType)
	}
	db, err := portNamedDB(p.Got)
	if err != nil {
		return execOptions{}, err
	}
	write, err := portWriteMode(p.Got)
	if err != nil {
		return execOptions{}, err
	}
	plan, err := portDynamicWhere(p.Got)
	if err != nil {
		return execOptions{}, err
	}
	guard, err := portRelationGuard(p.Got)
	if err != nil {
		return execOptions{}, err
	}
	return execOptions{db: db, write: write, wherePlan: plan, guard: guard}, nil
}

// portNamedDB reads the `db` field of the control record — the NAMED connection the statement runs on.
// A wire NULL ⇒ "" ⇒ the DEFAULT connection; an ABSENT KEY is LOUD, exactly like every other field of a
// struct the generator wrote, because a name read as "no name" runs the statement against a DIFFERENT
// database than its model declares (#217). It is the only control field that is a bare nullable STRING
// rather than a struct, so it reads off the string probe instead of [optRowField].
func portNamedDB(opts wire.WireRow) (string, error) {
	switch db := opts.ProbeString("db"); db.Kind {
	case wireProbeGot:
		return db.Got, nil
	case wireProbeNull:
		return "", nil
	default:
		return "", portErr("db", "string", db.Kind, db.ActualWireType)
	}
}

// ── the DYNAMIC (SKIP) WHERE: assembled by the transport, at execution time (leaves.ts) ─────────────

// assembleDynamicWhere assembles the effective (sql, params) from the dynamic-WHERE plan: DROP the
// skipped fragments, join the survivors with " AND ", and CONCATENATE the three pieces already in hand —
// the statement's HEAD (which ends at its WHERE region), the assembled clause, and the plan's tail. The
// params follow the same order: the head's, the survivors', the tail's.
//
// Nothing is LOCATED here. The emitter's SELECT builder is what puts the WHERE in the statement, so it
// hands the boundary over on the plan (`lead` says whether the head already ends in a WHERE, `tail` /
// `tailParams` are what follows it) instead of leaving five transports to rediscover it by scanning: a
// scan took a NESTED statement's tail keyword for the outer statement's (#198), counted a QUOTED `?` the
// placeholder render skips (#202), and produced a byte offset that is not the same number in five
// languages. Port of leaves.ts `assembleDynamicWhere`; a plan whose fragments are all skipped leaves the
// emitted statement exactly as it was compiled (head + tail, no clause).
func assembleDynamicWhere(head string, headParams []wire.WireValue, plan *dynamicWherePlan) (string, []wire.WireValue) {
	clause := ""
	params := make([]wire.WireValue, 0, len(headParams)+len(plan.tailParams))
	params = append(params, headParams...)
	for _, f := range plan.frags {
		if f.skipped {
			continue
		}
		if clause == "" {
			clause = " " + plan.lead + " "
		} else {
			clause += " AND "
		}
		clause += f.sql
		params = append(params, f.params...)
	}
	return head + clause + plan.tail, append(params, plan.tailParams...)
}

// ExecuteSQL runs ONE SQL node and returns its rows as a wire list of wire rows (empty list for a
// non-RETURNING write). The DYNAMIC (SKIP) WHERE is assembled FIRST when a plan is present
// (assembleDynamicWhere): the final statement shape is only known here, so the placeholder render
// (finalizeSQL) must follow it (CLAUDE.md §2). Params ride as wire values: a scalar binds directly
// ([driverValue]); a wire LIST param binds as ONE JSON array string (the `json_each(?)` batch-key
// contract — SAME rendering as the runtime relation bindKeys). `opts.guard` is the RELATION runaway cap
// of a guarded relation child fetch (absent ⇒ uncapped): the raw rows are asserted against it HERE (the
// shared checkHardLimit SSoT) because past [GroupChildren] the graph is already nested. The whole
// control surface is ONE optional record, so ports ride in the payload as {opts?, params, sql} — a
// bounded read carries `sql` and `params` alone.
func ExecuteSQL(ctx context.Context, payload wire.WireRow) (wire.WireValue, error) {
	params, err := portList(payload, "params")
	if err != nil {
		return wire.WireNull(), err
	}
	sql, err := portString(payload, "sql")
	if err != nil {
		return wire.WireNull(), err
	}
	opts, err := portExecOptions(payload)
	if err != nil {
		return wire.WireNull(), err
	}
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return wire.WireNull(), err
	}
	// Assemble the DYNAMIC (SKIP) WHERE FIRST when a plan is present: the final statement shape is only
	// known here, so the placeholder render (finalizeSQL, below) must follow it (CLAUDE.md §2). With a
	// plan the `sql` port is the statement's HEAD and the plan carries what finishes it; an ABSENT plan
	// (wherePlan nil) means `sql`/`params` are the WHOLE statement and pass through untouched.
	if opts.wherePlan != nil {
		sql, params = assembleDynamicWhere(sql, params, opts.wherePlan)
	}
	args := make([]any, len(params))
	for i, p := range params {
		args[i] = leafParam(p, bound.dialect)
	}
	text := finalizeSQL(sql, params, bound.dialect)
	// The seam INTENT the statement's RUN MODE reduces to: a write mode PRESENT ⇒ a WRITE (the writer /
	// tx connection), absent ⇒ a READ. Derived ONCE, BEFORE the branch, because the branch selects the
	// SEAM (`returning` ⇒ the row seam) while the intent selects the CONNECTION: a RETURNING write runs
	// on [Execute] and still belongs on the WRITER. Reading `returning` as the intent sent
	// `INSERT … RETURNING` to the READ REPLICA (#207). Same rule in all five languages (TS `prepareSql`).
	// The NAMED database rides on the SAME intent, because [resolvePool] resolves both together: it picks
	// the named connection's reader/writer PAIR first, then the write/sticky split within it. "" ⇒ the
	// default connection, i.e. the intent every single-DB statement has always carried.
	intent := StatementIntent{Write: opts.write != nil, DB: opts.db}
	if opts.write != nil && !opts.write.returning {
		info, err := Run(bound.exec, text, args, intent)
		if err != nil {
			return wire.WireNull(), err
		}
		// The affected-write summary row — a uniform one-row `[{changes,lastInsertRowid}]` list (the
		// TS `writeSummary` / rust `execute_sql` shape), so every leaf output is a List of Rows.
		summary := wire.WireRowOf([]wire.WireField{
			{Key: "changes", Val: wire.WireInt(info.Changes)},
			{Key: "lastInsertRowid", Val: wire.WireInt(info.LastInsertRowid)},
		})
		return wire.WireListOf([]wire.WireValue{summary}), nil
	}
	rows, err := Execute(bound.exec, text, args, intent)
	if err != nil {
		return wire.WireNull(), err
	}
	// The RELATION runaway guard, on the RAW child rows — the only point they are visible (past
	// GroupChildren the graph is already nested) and the reason the cap rides on this transport at all.
	// The comparison + error assembly are the shared [checkHardLimit] SSoT, so this path cannot drift
	// from the TS reference.
	if opts.guard != nil {
		if err := checkHardLimit(opts.guard.limit, len(rows), LimitContextRelation, opts.guard.model, opts.guard.relation); err != nil {
			return wire.WireNull(), err
		}
	}
	return wire.WireListOf(rows), nil
}

// WithAmbientTransaction runs `body` inside ONE transaction on the ExecutionContext `ctx` is bound to
// ([BindLeafTransport]), handing `body` a context DERIVED from `ctx` and bound to the tx-scoped
// ExecutionContext — so a bc-generated entry called with `txCtx` (which reaches its connection only
// through [ExecuteSQL]) executes every statement of the tx's own database (an unnamed one, or one naming
// that database) ON the transaction. BEGIN → body(txCtx) → COMMIT on ok / ROLLBACK on a body error
// (atomicity). `ctx` itself is not changed: a statement issued with it — or with any other request's
// context — still runs off the transaction, which is what keeps concurrent goroutines apart. This is the
// CONSUMER's tx-boundary responsibility (NOT a bc feature, NOT emitted into the generated runner); it adds
// NO tx engine — it reuses the existing tx combinator ([WithTransaction], which owns BEGIN/COMMIT/ROLLBACK
// through the central seam, acquires the tx's owned connection from the ctx's WRITER pool and arms
// writer-sticky on COMMIT). WHICH connection the transaction opens on is therefore the same question the
// bound ctx already answers for every statement — taking a `db` here instead let a routed covered plane
// BEGIN outside its own routing (#215). Go twin of the rust `with_ambient_transaction` leaf.
func WithAmbientTransaction(ctx context.Context, body func(txCtx context.Context) error) error {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return err
	}
	_, err = WithTransaction(bound.exec, func(txExec *ExecutionContext) (struct{}, error) {
		return struct{}{}, body(bindLeaf(ctx, leafBinding{exec: txExec, dialect: bound.dialect}))
	})
	return err
}

// PluckKeys extracts the deduped, non-null key array from `rows` over the ordered key-column TUPLE
// `col` — the batch key set the relation child fetch binds (`WHERE fk IN (SELECT value FROM
// json_each(?))` single-key, or the `$[i]` per-ordinal EXISTS form for a composite tuple). Dedupe runs
// on the WIRE rows DIRECTLY via the shared grouping CORE ([dedupeKeyTuplesG] over [wireOps]) — the SAME
// algorithm, run directly on wire rows ([wireOps]); there is NO wire↔Value round-trip on the hot
// read path. A single-key `col` emits a FLAT scalar key array (the deduped cell itself); a composite
// `col` emits an array-of-tuples (each a wire list) — the SAME shape the child SQL's json_each param
// expects. Go twin of the rust `pluck_keys` leaf. Ports ride in the payload as {col, rows}.
func PluckKeys(_ context.Context, payload wire.WireRow) (wire.WireValue, error) {
	col, err := portStrings(payload, "col")
	if err != nil {
		return wire.WireNull(), err
	}
	rows, err := portList(payload, "rows")
	if err != nil {
		return wire.WireNull(), err
	}
	tuples := dedupeKeyTuplesG(wireOps, rows, col) // dedupe DIRECTLY on wire rows — no wire↔Value round-trip
	keys := make([]wire.WireValue, len(tuples))
	for i, t := range tuples {
		if len(col) == 1 {
			keys[i] = t[0] // single key → the flat scalar wire cell itself (json_each scalar `value`)
			continue
		}
		keys[i] = wire.WireListOf(t) // composite → the tuple's wire cells as an array-of-tuples element
	}
	return wire.WireListOf(keys), nil
}

// GroupChildren distributes the flat `children` onto `parents` by matching the child `fk` tuple to the
// parent `pk` tuple, nesting the result under `into`: single==true (belongsTo/hasOne) nests the one
// matching child (or nil); otherwise (hasMany) nests the child list ([] when none). Grouping runs on
// the WIRE rows DIRECTLY via the shared grouping CORE ([groupByKeyG]/[attachG] over [wireOps]) — the
// SAME algorithm, run directly on wire rows ([wireOps]); NO wire↔Value round-trip. `pk`/`fk` are the
// ordered key-column TUPLES, so a composite relation nests by the WHOLE tuple identity (no
// scalar-collapse cartesian). The parent-key columns are resolved ONCE (all parents share column
// order). Each parent is shallow-copied before the own-key set (matching the TS `{...par, [into]: …}`
// spread — the input is not mutated; nested children are referenced, not deep-cloned). Go twin of the
// rust `group_children` leaf. Ports ride in the payload as {children, fk, into, parents, pk, single}.
func GroupChildren(_ context.Context, payload wire.WireRow) (wire.WireValue, error) {
	children, err := portList(payload, "children")
	if err != nil {
		return wire.WireNull(), err
	}
	fk, err := portStrings(payload, "fk")
	if err != nil {
		return wire.WireNull(), err
	}
	into, err := portString(payload, "into")
	if err != nil {
		return wire.WireNull(), err
	}
	parents, err := portList(payload, "parents")
	if err != nil {
		return wire.WireNull(), err
	}
	pk, err := portStrings(payload, "pk")
	if err != nil {
		return wire.WireNull(), err
	}
	single, err := portBool(payload, "single")
	if err != nil {
		return wire.WireNull(), err
	}
	byKey := groupByKeyG(wireOps, children, fk)       // group DIRECTLY on wire children — no wire↔Value round-trip
	pkIdx := resolveKeyIndicesG(wireOps, parents, pk) // parent key columns resolved ONCE (all parents share order)
	out := make([]wire.WireValue, len(parents))
	// Every output row is its parent's fields plus the nesting key, cut from ONE allocation. The capacity of a
	// row ends at the row, so growing one cannot reach the next.
	n := 0
	for _, p := range parents {
		n += len(p.AsRow().Got.Entries()) + 1
	}
	fields := make([]wire.WireField, 0, n)
	for i, p := range parents {
		if !wireIsRecord(p) {
			// Records are objects by contract (SQL rows); a non-object passes through untouched.
			out[i] = p
			continue
		}
		nested := attachG(wireOps, p, pk, pkIdx, byKey, single)
		start := len(fields)
		fields = setField(append(fields, p.AsRow().Got.Entries()...), start, into, nested)
		out[i] = wire.WireRowOf(fields[start:len(fields):len(fields)])
	}
	return wire.WireListOf(out), nil
}

// setField sets key on the row that starts at fields[start:]: an existing key keeps its position, a new one
// is appended.
func setField(fields []wire.WireField, start int, key string, v wire.WireValue) []wire.WireField {
	for i := start; i < len(fields); i++ {
		if fields[i].Key == key {
			fields[i].Val = v
			return fields
		}
	}
	return append(fields, wire.WireField{Key: key, Val: v})
}

// ── The wire.WireValue instantiation of the shared grouping CORE (grouping.go) ──────────────────────
//
// The native leaf path groups over `wire.WireValue` rows DIRECTLY (the type the generated module
// speaks) — the ONE instantiation of [recordOps]. The SAME generic algorithm runs; only
// the row/cell accessors differ, so there is ONE dedupe/group/attach implementation (SSoT).

// wireProbeNull mirrors the BC-OWNED wire package's probe Kind for "present as the producer's null
// variant" (the wire package keeps its probe-kind consts unexported; 3 = null is the stable contract).
const wireProbeNull uint8 = 3

// wireOps is the [recordOps] over wire rows: a record is a `wire.WireValue` of kind Row (its ordered
// (key,value) entries exported as `.Entries`), a cell is a `wire.WireValue`.
var wireOps = recordOps[wire.WireValue]{
	isRecord:  wireIsRecord,
	numCols:   func(v wire.WireValue) int { return len(v.Entries) },
	colNameAt: func(v wire.WireValue, i int) string { return v.Entries[i].Key },
	cellAt:    func(v wire.WireValue, i int) wire.WireValue { return v.Entries[i].Val },
	field:     wireField,
	isNull:    func(cell wire.WireValue) bool { return cell.AsInt().Kind == wireProbeNull },
	keyCellOf: wireKeyCell,
	makeList:  func(children []wire.WireValue) wire.WireValue { return wire.WireListOf(children) },
	nul:       wire.WireNull(),
}

// wireIsRecord reports whether w is a wire Row (the only classifier that returns "got" for a row).
func wireIsRecord(w wire.WireValue) bool { return w.AsRow().Kind == wireProbeGot }

// wireField is the linear by-name cell lookup (the row-shape-differs fallback): ok=false if the column
// is ABSENT (a PRESENT null cell is returned and dropped later by isNull).
func wireField(w wire.WireValue, name string) (wire.WireValue, bool) {
	for i := range w.Entries {
		if w.Entries[i].Key == name {
			return w.Entries[i].Val, true
		}
	}
	return wire.WireValue{}, false
}

// wireKeyCell projects a scalar wire cell to its comparable key value — no allocation, the shape a
// raw-driver consumer groups on. An integer and the same whole float are ONE key.
func wireKeyCell(cell wire.WireValue) keyCell {
	if p := cell.AsInt(); p.Kind == wireProbeGot {
		return keyCell{kind: 1, num: p.Got}
	}
	if p := cell.AsFloat(); p.Kind == wireProbeGot {
		// A whole float inside int64's range folds onto the integer key; any other (±Inf and NaN too) keys
		// by its bits.
		if n, ok := wholeInt64(p.Got); ok {
			return keyCell{kind: 1, num: n}
		}
		return keyCell{kind: 2, num: int64(math.Float64bits(p.Got))}
	}
	if p := cell.AsString(); p.Kind == wireProbeGot {
		return stringKeyCell(p.Got)
	}
	if p := cell.AsBool(); p.Kind == wireProbeGot {
		if p.Got {
			return keyCell{kind: 4, num: 1}
		}
		return keyCell{kind: 4}
	}
	return keyCell{}
}

// leafParam converts ONE wire param to a driver-bindable arg, by the SAME rule as TS
// `leaves.encodeParams`: a scalar binds via [driverValue]; a TUPLE SET (a composite relation key set —
// a list whose elements are themselves lists) binds as ONE JSON array-of-tuples string on EVERY
// dialect, because PostgreSQL expands it server-side with json_array_elements (#159); any other list
// is a list of scalar cells, which PostgreSQL binds as a NATIVE array (`= ANY($1)`) and MySQL/SQLite
// as ONE JSON array string (the `json_each(?)` / `JSON_TABLE(?)` contract).
func leafParam(p wire.WireValue, dialect string) any {
	if dialect != "postgres" || p.WireType() != "array" {
		return driverValue(p)
	}
	items := p.AsList().Got.Items()
	if isTupleSet(items) {
		return driverValue(p)
	}
	out := make([]any, len(items))
	for i, e := range items {
		out[i] = driverValue(e)
	}
	return out
}

// isTupleSet reports whether a bound array is a composite key set (its elements are key TUPLES). Every
// other array param is a list of SCALAR cells, because no column class de-boxes to a nested list.
func isTupleSet(items []wire.WireValue) bool {
	return len(items) > 0 && items[0].WireType() == "array"
}

// wireToValue lifts ONE wire value to the bc Value the raw API ([RawExecute]) hands its caller. Of two
// columns with one name the first is the row's value, as a lookup by name reads it.
func wireToValue(w wire.WireValue) bc.Value {
	switch w.WireType() {
	case "object":
		o := bc.NewObj()
		for _, e := range w.AsRow().Got.Entries() {
			if _, present := o.Vals[e.Key]; !present {
				o.Set(e.Key, wireToValue(e.Val))
			}
		}
		return o
	case "array":
		items := w.AsList().Got.Items()
		out := make([]bc.Value, len(items))
		for i, e := range items {
			out[i] = wireToValue(e)
		}
		return out
	}
	return driverValue(w)
}

// ── Render-layer placeholder resolution (spec §8) ──────────────────────────────
//
// The final render-layer steps that can only run once a statement's SQL text AND its bound params
// are final: resolve each deferred PG array-cast token from the array param that fills it, then
// rewrite `?` → the dialect placeholder form. The leaf transport ([ExecuteSQL]) is the SOLE caller —
// the DYNAMIC (SKIP) WHERE is assembled FIRST (assembleDynamicWhere), so this placeholder render must
// follow it (CLAUDE.md §2: `?`→`$N` after the final SQL is known).

// pgArrayCastToken is the DEFERRED PG array-cast placeholder: emitted in the STATIC SQL where the
// `= ANY(?::<T>[])` element type is unknown at symbolic compile (a schema-less `whereIn`). Resolved
// at render from the BOUND array via inferPgArrayType — the same render-layer step as `?`→`$N`.
const pgArrayCastToken = "@@PG_ARRAY_CAST@@"

// inferPgArrayType is the PG array type of a list bind, inferred from its cells: the statement declares no
// type for this list. An integer is 64-bit on this plane, so whole numbers are `bigint[]`, which PG compares
// with and assigns to a narrower integer column. One fraction makes the list `numeric[]`: as an integer
// element it would bind as another number.
func inferPgArrayType(items []wire.WireValue) string {
	if len(items) == 0 {
		return "text[]"
	}
	switch items[0].WireType() {
	case "boolean":
		return "boolean[]"
	case "number":
		for _, e := range items {
			if e.WireType() == "number" && e.AsInt().Kind != wireProbeGot {
				return "numeric[]"
			}
		}
		return "bigint[]"
	}
	return "text[]"
}

// resolvePgArrayCasts resolves the deferred cast tokens left to right, each from the array param that
// fills it: the list binds and the tokens are in the same order. SQL with no token is unchanged.
// An EMPTY list tells no type, and a guessed text[] does not compare with a non-text column, so `= ANY(?)` is
// left uncast: PostgreSQL then types the param from the column.
func resolvePgArrayCasts(sql string, params []wire.WireValue) string {
	for _, p := range params {
		at := strings.Index(sql, pgArrayCastToken)
		if at < 0 {
			break
		}
		if p.WireType() != "array" {
			continue
		}
		items := p.AsList().Got.Items()
		head, after := sql[:at], sql[at+len(pgArrayCastToken):]
		if uncast, ok := strings.CutSuffix(head, "::"); ok && len(items) == 0 && strings.HasSuffix(uncast, "ANY(?") {
			sql = uncast + after
		} else {
			sql = head + inferPgArrayType(items) + after
		}
	}
	return sql
}

// isWordByte reports a character that continues an SQL identifier (`\w` or `$`): an `E` or a `$` right
// after one belongs to the identifier and opens nothing.
func isWordByte(c byte) bool {
	return c == '_' || c == '$' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

// endAfter is the index just past the first `closer` in sql at or after `from`, or -1.
func endAfter(sql string, from int, closer string) int {
	if at := strings.Index(sql[from:], closer); at >= 0 {
		return from + at + len(closer)
	}
	return -1
}

// escapeStringEnd is the index just past the `'` that closes the escape string (`E'…'`) whose content
// starts at i, or -1: `\` escapes the next character and a doubled quote continues the string (unless nothing
// closes it later, in which case the last doubled quote holds the closing one).
func escapeStringEnd(sql string, i int) int {
	end := -1
	for i < len(sql) {
		switch {
		case sql[i] == '\\':
			i += 2
		case sql[i] != '\'':
			i++
		case strings.HasPrefix(sql[i+1:], "'"):
			end = i + 1
			i += 2
		default:
			return i + 1
		}
	}
	return end
}

// textEnd is the index just past the text the character at i opens: a string, an escape string (`E'…'`), a
// quoted name (in double quotes or backticks), a line or block comment or a dollar-quoted string
// (`$tag$ … $tag$`). An opener that is never closed is an ordinary character: the scan resumes after it.
func textEnd(sql string, i int) int {
	end := -1
	switch c := sql[i]; c {
	case '\'', '"', '`':
		if c == '\'' && i > 0 && sql[i-1]|0x20 == 'e' && (i == 1 || !isWordByte(sql[i-2])) {
			end = escapeStringEnd(sql, i+1)
		}
		if end < 0 {
			end = endAfter(sql, i+1, sql[i:i+1])
		}
	case '-':
		if strings.HasPrefix(sql[i:], "--") {
			if end = strings.IndexByte(sql[i:], '\n'); end >= 0 {
				return i + end
			}
			return len(sql)
		}
	case '/':
		if strings.HasPrefix(sql[i:], "/*") {
			end = endAfter(sql, i+2, "*/")
		}
	case '$':
		if i > 0 && isWordByte(sql[i-1]) {
			break
		}
		tag := i + 1
		for tag < len(sql) && sql[tag] != '$' && isWordByte(sql[tag]) {
			tag++
		}
		if tag < len(sql) && sql[tag] == '$' && !(sql[i+1] >= '0' && sql[i+1] <= '9') {
			end = endAfter(sql, tag+1, sql[i:tag+1])
		}
	}
	if end < 0 {
		return i + 1
	}
	return end
}

// nextPlaceholder is the index of the first placeholder `?` of sql at or after `from` (0, or just past the
// previous placeholder), or -1 — the ONE reading of which `?` is a placeholder and which is text ([textEnd]).
// Port of the TS replacePlaceholders; conformance/vectors/placeholders.tsv holds what the runtimes agree on.
func nextPlaceholder(sql string, from int) int {
	for i := from; ; {
		at := strings.IndexAny(sql[i:], "?'\"`-/$")
		if at < 0 {
			return -1
		}
		i += at
		if sql[i] == '?' {
			return i
		}
		i = textEnd(sql, i)
	}
}

// renderPlaceholders rewrites each placeholder ([nextPlaceholder]) → the dialect placeholder form: PG
// `$N`, MySQL/SQLite keep `?`.
func renderPlaceholders(sql, dialectName string) string {
	if dialectName != "postgres" {
		return sql
	}
	var out strings.Builder
	start := 0
	for n, at := 1, nextPlaceholder(sql, 0); at >= 0; n, at = n+1, nextPlaceholder(sql, start) {
		out.WriteString(sql[start:at])
		out.WriteByte('$')
		out.WriteString(strconv.Itoa(n))
		start = at + 1
	}
	out.WriteString(sql[start:])
	return out.String()
}

// finalizeSQL runs the render-layer steps that can only happen once a statement's SQL text AND its
// bound params are final (spec §8): resolve each deferred PG array-cast token from the array param
// that fills it, then rewrite `?` → `$N`.
func finalizeSQL(sql string, params []wire.WireValue, dialectName string) string {
	if dialectName == "postgres" {
		sql = resolvePgArrayCasts(sql, params)
	}
	return renderPlaceholders(sql, dialectName)
}
