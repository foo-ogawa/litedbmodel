// litedbmodel v2 SCP — the op-INDEPENDENT NATIVE leaf TRANSPORT (#141), Go.
//
// The bc `go-typed-native` covered module (the generated `<Method>()` entry) calls the op-agnostic leaves
// DIRECTLY, with their declared arguments in order: `ExecuteSQL` (a read), `WriteSQL` / `WriteReturningSQL` (a
// write: the number of rows written / the rows it wrote), `RunSQL` (`DBModel.execute`), `PluckKeys` (relation key
// extraction), `GroupChildren` (relation parent grouping) and the value leaves (`First`, `One`, `Concat`,
// `Batches`, `Now`, `DateText`, `LikeText`, `PageCount`). Each result rides back as a BC-OWNED
// `wire.WireValue`, so these leaves are the ONLY boundary between
// the wire plane and the runtime: they read their arguments and delegate the
// relation shaping to the SHARED grouping CORE (grouping.go `dedupeKeys`/`groupByKey`/
// `attachToParent`). There is NO second grouping implementation here — that core is the single source of
// truth, and this file is its only consumer; this file only bridges
// wire ↔ Value at the transport edge and issues SQL through the central [seamExecute]/[seamRun] seam. This is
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
// is what carries the connection ROUTING (reader/writer split, named DB, writer scope), and this is the
// only path a bc typed-native module reaches a connection by, so a routed consumer configuration has to
// arrive HERE. Wrapping the db in [ContextForDBCtx] inside the binder instead — which never sets `routing` —
// left every routed setup inert (#214).

package litedbmodel_runtime

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"
)

// leafBinding is what a Go context carries to the leaf transport: the [ExecutionContext] the statements
// run on and the dialect their placeholders render for.
// @implements RW-1
type leafBinding struct {
	exec    *ExecutionContext
	dialect string
}

// leafBindingKey is the private context key the binding rides under.
// @implements RW-1
type leafBindingKey struct{}

// BindLeafTransport returns a Go context — derived from the one `exec` rides — that carries `exec` (+ the
// dialect for placeholder rendering) to the leaf transport: every bc-generated entry called with it, or
// with any context derived from it, issues its statements on `exec`. Bind once per request, with an
// ExecutionContext built for that request ([ContextForDBCtx] / [ContextForRoutingCtx] over the request's
// context): the ExecutionContext is the request scope, so the writer it used
// is that request's alone. A single-DB consumer passes a [ContextForDBCtx] ctx; a routed one a
// [ContextForRoutingCtx] ctx, and its reader/writer split, named-DB registry and writer scope then resolve
// per statement inside [ExecutionContext.connectionFor] — the leaf issues an INTENT, the ctx picks the
// connection.
// @implements RW-1
func BindLeafTransport(exec *ExecutionContext, dialect string) context.Context {
	return bindLeaf(exec.Context(), leafBinding{exec: exec, dialect: dialect})
}

// dialectOf is the dialect of the database a statement runs on: the one it names (db), else, inside a
// transaction, the one the transaction is on, else the default one. A ctx that carries no dialect of its
// databases renders for the dialect of the binding.
// @implements GEN-6, SQL-1
func (b leafBinding) dialectOf(db string) string {
	if b.exec.routing == nil {
		return b.dialect
	}
	if db == "" && b.exec.pinned != nil {
		db = b.exec.connection
	}
	if db == "" {
		db = defaultConnection
	}
	if d, ok := b.exec.routing.dialects[db]; ok {
		return d
	}
	return b.dialect
}

// on is the binding for a statement of a model of the database named db ("" ⇒ the default one): inside the transaction open
// on that database, outside any when there is none.
// @implements GEN-6, MDB-1
func (b leafBinding) on(db string) leafBinding {
	if b.exec.pinned != nil && b.exec.routing != nil {
		b.exec = b.exec.WithConnectionName(db)
	}
	return b
}

// @implements RW-1
func bindLeaf(goCtx context.Context, b leafBinding) context.Context {
	return context.WithValue(goCtx, leafBindingKey{}, b)
}

// leafBindingOf reads the binding a generated entry's context carries; with none, the ExecutionContext comes
// from the [DBModel.SetConfig] configuration over this context. Neither is LOUD: a statement with no
// ExecutionContext has no connection to run on.
// @implements CONF-1, REQ-1
func leafBindingOf(goCtx context.Context) (leafBinding, error) {
	if b, ok := goCtx.Value(leafBindingKey{}).(leafBinding); ok {
		return b, nil
	}
	if b, ok := dbModelExec(goCtx); ok {
		return b, nil
	}
	return leafBinding{}, fmt.Errorf("litedbmodel: no database configured — call litedbmodel_runtime.DBModel.SetConfig(config, options) at startup")
}

// ── The arguments: the leaf's declared arguments, in declaration order ─────────────────────────────
//
// The generated module calls each leaf with its declared arguments, in order. The `opts` record is a
// *wire.WireRow built from the declaration, so every field is there and has its declared type; nil is the
// plain read that omits it, and a wire NULL is how a nullable field spells its absence. A list is
// BORROWED: the leaf bodies read the caller's own cells and write to none of them.

// capGuard is the row cap a statement carries, together with the identity the raised error reports
// ("" ⇒ "unknown"). `relation` "" is the cap of a `find` (`findHardLimit`). Go twin of the TS `_CapGuard`.
// @implements GEN-10, LIMIT-1
type capGuard struct {
	limit    int
	model    string
	relation string
}

// execOptions is the control record of one statement (the `opts` argument — the TS `_ExecOptions`). The zero
// value — what a nil `opts` reads as — is a plain statement on the default connection.
// @implements GEN-15
type execOptions struct {
	db    string
	parts []wire.WireValue
	guard *capGuard
	cast  wire.WireValue
	// read is how the connection reads the rows besides the statement: the passthrough columns of cast ([readSpec]).
	read *readSpec
}

// ── The statement: `sql` + its parts, assembled by the transport at execution time (leaves.ts) ───────

// statementOf is the statement a leaf runs (leaves.ts `statementOf`): `sql`, then for each part its `lead` and the
// `sql` of its items that are not skipped, joined with its `join` (nothing when none is left), then its `tail`.
// The params follow the text: `params`, then for each part the `params` of its remaining items and its
// `tailParams`. ok is false when a `needed` part has no item left — the statement is not run.
//
// Nothing is LOCATED here: the emitter hands over every boundary it put in the statement, so the transport
// concatenates and never scans. Which items remain is per-CALL, so the final statement is only known here —
// which is also why `?`→`$N` is rendered after this, never at emit time (CLAUDE.md §2).
// @implements GEN-15
func statementOf(sql string, params []wire.WireValue, parts []wire.WireValue) (string, []wire.WireValue, bool) {
	if len(parts) == 0 {
		return sql, params, true
	}
	var text strings.Builder
	text.WriteString(sql)
	bound := append([]wire.WireValue(nil), params...)
	for _, part := range parts {
		kept := 0
		for _, item := range part.Get("items").Items {
			if item.Get("skipped").AsBool() {
				continue
			}
			if kept == 0 {
				text.WriteString(part.Get("lead").AsString())
			} else {
				text.WriteString(part.Get("join").AsString())
			}
			text.WriteString(item.Get("sql").AsString())
			bound = append(bound, item.Get("params").Items...)
			kept++
		}
		if kept == 0 && part.Get("needed").AsBool() {
			return "", nil, false
		}
		text.WriteString(part.Get("tail").AsString())
		bound = append(bound, part.Get("tailParams").Items...)
	}
	return text.String(), bound, true
}

// prepared is the statement as the driver takes it: the params bound per dialect ([leafParam]) and the text
// rendered after the statement is final ([renderPlaceholders]).
// @implements GEN-15, SQL-1, SQL-2
func prepared(sql string, params []wire.WireValue, dialect string) (string, []any) {
	return finalOf(sql, len(params), dialect, func(i int) any { return leafParam(params[i], dialect) }, func(i int) []any { return listArgs(params[i]) })
}

// finalOf is a statement with n params as the driver takes it: its lists laid out ([laidOut]), the scales of a batch written
// ([scaled]), and the text rendered. one is the arg of a param, and list are those of a list a part takes.
// @implements GEN-15, SQL-1, SQL-2
func finalOf(sql string, n int, dialect string, one func(int) any, list func(int) []any) (string, []any) {
	if text, marked := strings.CutPrefix(sql, listMark); marked {
		text, args := laidOut(text, one, list)
		return scaled(text, args), args // of MySQL, which takes a ? as it is
	}
	args := make([]any, n)
	for i := range args {
		args[i] = one(i)
	}
	return renderPlaceholders(scaled(sql, args), dialect), args
}

// listArgs are the values of a list as the driver takes each; none of one that was left out.
// @implements SQL-2
func listArgs(p wire.WireValue) []any {
	args := make([]any, len(p.Items))
	for i, e := range p.Items {
		args[i] = driverValue(e)
	}
	return args
}

// ── The method hooks: a statement of the generated code inside the hooks of its operation ────────

// methodSite is the operation a statement of the generated code belongs to ("User.find"; "" for a
// relation read) and where a condition a method hook adds goes: after the word lead, at byte at of the
// statement, after its first paramsAt params. A statement with parts takes it in its last part, the
// WHERE.
// @implements GEN-13
type methodSite struct {
	call     string
	lead     string
	at       int64
	paramsAt int64
}

// methodStatement runs one statement inside the hooks of its operation: run gets the call (nil for a
// relation read, which belongs to no operation) and the statement with the conditions its hooks added,
// and yields what the leaf returns and its number of rows. none is what the leaf returns when a hook
// does not call next.
// @implements GEN-13
func methodStatement[T any](ctx context.Context, site methodSite, sql string, params, parts []wire.WireValue, dialect string, none T, run func(call *MethodCall, text string, args []any) (T, int, error)) (T, error) {
	if site.call == "" {
		text, args := prepared(sql, params, dialect)
		out, _, err := run(nil, text, args)
		return out, err
	}
	call := methodCallOf(ctx, site.call)
	call.params, call.parts = params, parts
	out := none
	// The rows of the statement are those the leaf returns; a count of written rows has none.
	rows, _ := any(&out).(*[]wire.WireValue)
	call.rowless = rows == nil
	_, err := RunMethod(ctx, call.kind, call.model, func(...any) (any, error) {
		if call.err != nil {
			return 0, call.err
		}
		text, args, err := conditioned(call, site, sql, call.params, parts, dialect)
		if err != nil {
			return 0, err
		}
		r, n, err := run(call, text, args)
		out = r
		if rows != nil {
			call.rows, call.given = *rows, false
		}
		return n, err
	}, call)
	if err == nil {
		err = call.err
	}
	if err == nil && call.given {
		*rows = call.rows
	}
	return out, err
}

// conditioned is the statement as the driver takes it, with the conditions of call at its WHERE,
// joined with AND: in the last part when it has parts, else at site. The params of the conditions bind
// where their text goes, and the text is rendered after that ([renderPlaceholders]).
// @implements GEN-13
func conditioned(call *MethodCall, site methodSite, sql string, params, parts []wire.WireValue, dialect string) (string, []any, error) {
	if len(call.conds) == 0 {
		text, args := prepared(sql, params, dialect)
		return text, args, nil
	}
	at, n, word := int(site.at), int(site.paramsAt), site.lead
	if len(parts) > 0 {
		last := parts[len(parts)-1]
		at = len(sql) - len(last.Get("tail").AsString())
		n = len(params) - len(last.Get("tailParams").Items)
		switch word = last.Get("lead").AsString(); {
		case word != " WHERE " && word != " AND ":
			word = ""
		case slices.ContainsFunc(last.Get("items").Items, func(i wire.WireValue) bool { return !i.Get("skipped").AsBool() }):
			word = last.Get("join").AsString()
		}
	}
	if word == "" || call.kind == MethodCreate || call.kind == MethodCreateMany {
		return "", nil, fmt.Errorf("litedbmodel middleware: %s has no WHERE to add a condition to", site.call)
	}
	added := len(call.args)
	param := func(i int) wire.WireValue {
		if i >= n {
			i -= added
		}
		return params[i]
	}
	one := func(i int) any {
		if i >= n && i < n+added {
			return call.args[i-n]
		}
		return leafParam(param(i), dialect)
	}
	text, args := finalOf(sql[:at]+word+strings.Join(call.conds, " AND ")+sql[at:], len(params)+added, dialect, one, func(i int) []any { return listArgs(param(i)) })
	return text, args, nil
}

// countNone is what a count returns when a hook does not call next: 0.
// @implements GEN-13
func countNone() []wire.WireValue {
	return []wire.WireValue{wire.WireRowOf([]wire.WireField{{Key: "count", Val: wire.WireInt(0)}})}
}

// check fails when a statement read more rows than its cap (nil: it has none).
func (g *capGuard) check(count int) error {
	if g == nil {
		return nil
	}
	context := LimitContextRelation
	if g.relation == "" {
		context = LimitContextFind
	}
	return checkHardLimit(g.limit, count, context, g.model, g.relation)
}

// shaped checks the rows of a statement against its cap and reads them as their declared column types.
// @implements GEN-10, GEN-12
func shaped(rows []wire.WireValue, opts execOptions) ([]wire.WireValue, error) {
	if err := opts.guard.check(len(rows)); err != nil {
		return nil, err
	}
	if !opts.cast.IsNull() {
		castColumns(rows, opts.cast)
	}
	return rows, nil
}

// readRows is the row leaves' shared body: build the statement, render it, and read its rows through the central
// seam on the bound context. keys is what a write on MySQL yields the primary keys of its rows by (nil ⇒ the rows
// of the statement itself).
// @implements GEN-15, TX-9
func readRows(ctx context.Context, bound leafBinding, sql string, params []wire.WireValue, opts execOptions, write bool, keys *wire.WireRow, site methodSite) ([]wire.WireValue, error) {
	bound = bound.on(opts.db)
	if write {
		if err := checkWrite(bound.exec, "WRITE", ""); err != nil {
			return nil, err
		}
	}
	sql, params, ok := statementOf(sql, params, opts.parts)
	if !ok {
		return []wire.WireValue{}, nil
	}
	dialect := bound.dialectOf(opts.db)
	intent := statementIntent{Write: write, DB: opts.db, Read: opts.read, Postgres: bound.dialectOf(opts.db) == "postgres"}
	if keys != nil {
		intent.Read = returningSpec(writtenKeysOf(*keys, opts.parts, dialect), opts.read)
	}
	return boundRows(ctx, bound, sql, params, opts, intent, keys, site)
}

// boundRows is [readRows] of a statement whose parts are in it.
func boundRows(ctx context.Context, bound leafBinding, sql string, params []wire.WireValue, opts execOptions, intent statementIntent, keys *wire.WireRow, site methodSite) ([]wire.WireValue, error) {
	dialect := bound.dialectOf(opts.db)
	if methodHooksRegistered() {
		return methodRows(ctx, bound.exec, site, sql, params, opts, dialect, intent, keys)
	}
	text, args := prepared(sql, params, dialect)
	rows, err := seamExecute(bound.exec, text, args, intent)
	if err != nil {
		return nil, err
	}
	return shaped(rows, opts)
}

// methodRows is [readRows] with a method hook registered: the statement runs inside the hooks of its
// operation ([methodStatement]) and, a read of find, findOne or a relation, inside the [MethodQuery] hooks. On MySQL,
// the read of the keys before the write ends where the write's WHERE does, so the conditions go at its end too
// ([conditioned]).
// @implements GEN-13
func methodRows(ctx context.Context, exec *ExecutionContext, site methodSite, sql string, params []wire.WireValue, opts execOptions, dialect string, intent statementIntent, keys *wire.WireRow) ([]wire.WireValue, error) {
	model, kind, _, _ := splitCall(site.call)
	count := kind == MethodCount
	none := []wire.WireValue{}
	if count {
		none = countNone()
	}
	return methodStatement(ctx, site, sql, params, opts.parts, dialect, none, func(call *MethodCall, text string, args []any) ([]wire.WireValue, int, error) {
		if intent.Write {
			in, keys := intent, keys
			if keys != nil && call != nil && call.records != nil {
				own := keysWithRecords(*keys, *call.records)
				keys = &own
				in.Read = returningSpec(writtenKeysOf(own, opts.parts, dialect), opts.read)
			}
			if spec := in.Read; spec != nil && spec.returning != nil && call != nil && len(call.conds) > 0 && spec.returning.before != nil {
				before, err := keyReadWith(keys.Get("before"), lastPart(opts.parts), func(sql string, params, parts []wire.WireValue) (string, []any, error) {
					return conditioned(call, methodSite{call: site.call, lead: site.lead, at: int64(len(sql)), paramsAt: int64(len(params))}, sql, params, parts, dialect)
				})
				if err != nil {
					return nil, 0, err
				}
				plan := *spec.returning
				plan.before = before
				in.Read = returningSpec(plan, spec)
			}
			r, err := seamExecute(exec, text, args, in)
			if err == nil {
				r, err = shaped(r, opts)
			}
			return r, len(r), err
		}
		query := RunMethod
		if count || kind == MethodFindByID {
			// findById and count run as an execute: no query hook runs around them.
			query = runCore
		}
		out, err := query(ctx, MethodQuery, model, func(a ...any) (any, error) {
			sql, args, err := queryArgs(a)
			if err != nil {
				return nil, err
			}
			r, err := seamExecute(exec, sql, args, intent)
			if err == nil {
				r, err = shaped(r, opts)
			}
			return Rows{r}, err
		}, text, args)
		if err != nil {
			return nil, 0, err
		}
		found, err := coerceRows(out)
		n := len(found.rows)
		if count && n > 0 {
			// The next of a count hook returns the count, as the TypeScript count does.
			n = int(found.rows[0].Get("count").AsInt())
		}
		return found.rows, n, err
	})
}

// writtenKeysOf reads the `keys` record of the `writeReturningSQL` leaf (the TS `_WrittenKeys`; leaves.ts `keysOf`):
// each read is its `sql`, then — for the read before the write — the last part of the write (its WHERE), then its
// `tail`, with its params bound as the write's are ([prepared]).
// @implements CRUD-4-1
func writtenKeysOf(keys wire.WireRow, parts []wire.WireValue, dialect string) mysqlKeys {
	return mysqlKeys{
		idColumn:       keys.Get("idColumn").AsString(),
		before:         keyReadOf(keys.Get("before"), lastPart(parts), dialect),
		after:          keyReadOf(keys.Get("after"), nil, dialect),
		anchorSQL:      keys.Get("anchorSql").AsString(),
		counted:        keys.Get("counted").AsBool(),
		skipsDuplicate: keys.Get("skipsDuplicate").AsBool(),
		duplicates:     keyReadOf(keys.Get("duplicates"), nil, dialect),
	}
}

// lastPart is the last part of a write, its WHERE (nil when it has none).
// @implements GEN-13
func lastPart(parts []wire.WireValue) []wire.WireValue {
	if len(parts) == 0 {
		return nil
	}
	return parts[len(parts)-1:]
}

// keyReadOf reads one `_KeyRead` record (nil for a NULL one). A part left out of the write is left out of the read
// too, so a `needed` part that leaves the write unrun never reaches here.
// @implements CRUD-4-1
func keyReadOf(r wire.WireValue, parts []wire.WireValue, dialect string) *keyRead {
	read, _ := keyReadWith(r, parts, func(sql string, params, _ []wire.WireValue) (string, []any, error) {
		text, args := prepared(sql, params, dialect)
		return text, args, nil
	})
	return read
}

// keyReadWith is [keyReadOf] with the statement made by prepare: its `sql` with the parts, and their params.
// @implements GEN-13
func keyReadWith(r wire.WireValue, parts []wire.WireValue, prepare func(sql string, params, parts []wire.WireValue) (string, []any, error)) (*keyRead, error) {
	if r.IsNull() {
		return nil, nil
	}
	sql, params, _ := statementOf(r.Get("sql").AsString(), r.Get("params").Items, parts)
	text, args, err := prepare(sql, params, parts)
	if err != nil {
		return nil, err
	}
	return &keyRead{sql: text + r.Get("tail").AsString(), args: args}, nil
}

// writeRows is the body of [WriteSQL]: it runs the write through the central run seam and returns the number of rows
// it wrote.
// @implements GEN-15, TX-9
func writeRows(ctx context.Context, bound leafBinding, sql string, params []wire.WireValue, opts execOptions, site methodSite) (int64, error) {
	bound = bound.on(opts.db)
	if err := checkWrite(bound.exec, "WRITE", ""); err != nil {
		return 0, err
	}
	sql, params, ok := statementOf(sql, params, opts.parts)
	if !ok {
		return 0, nil
	}
	dialect := bound.dialectOf(opts.db)
	intent := statementIntent{Write: true, DB: opts.db, Postgres: dialect == "postgres"}
	if methodHooksRegistered() {
		return methodStatement(ctx, site, sql, params, opts.parts, dialect, int64(0), func(_ *MethodCall, text string, args []any) (int64, int, error) {
			info, err := seamRun(bound.exec, text, args, intent)
			return info.Changes, int(info.Changes), err
		})
	}
	text, args := prepared(sql, params, dialect)
	info, err := seamRun(bound.exec, text, args, intent)
	if err != nil {
		return 0, err
	}
	return info.Changes, nil
}

// RunWithWriter is the `withWriter` leaf: [DBModel.WithWriter] of the connection named db (nil ⇒ the default),
// yielding body's value.
// @implements GEN-3, RW-3
func RunWithWriter[T any](ctx context.Context, body func(context.Context) (T, error), db *string) (T, error) {
	name := ""
	if db != nil {
		name = *db
	}
	return withWriter(ctx, name, body)
}

// WithAmbientTransaction runs `body` inside ONE transaction on the ExecutionContext `ctx` is bound to
// ([BindLeafTransport]), handing `body` a context DERIVED from `ctx` and bound to the tx-scoped
// ExecutionContext — so a bc-generated entry called with `txCtx` (which reaches its connection only
// through [ExecuteSQL]) executes every statement of the tx's own database (an unnamed one, or one naming
// that database) ON the transaction. BEGIN → body(txCtx) → COMMIT on ok / ROLLBACK on a body error
// (atomicity). `ctx` itself is not changed: a statement issued with it — or with any other request's
// context — still runs off the transaction, which is what keeps concurrent goroutines apart. This is the
// CONSUMER's tx-boundary responsibility (NOT a bc feature, NOT emitted into the generated runner); it adds
// NO tx engine — it reuses the existing tx combinator ([withTransaction], which owns BEGIN/COMMIT/ROLLBACK
// through the central seam, acquires the tx's owned connection from the ctx's WRITER pool and
// leaves the scope on that writer). WHICH connection the transaction opens on is therefore the same question the
// bound ctx already answers for every statement — taking a `db` here instead let a routed covered plane
// BEGIN outside its own routing (#215). Go twin of the rust `with_ambient_transaction` leaf.
// @implements GEN-3
func WithAmbientTransaction(ctx context.Context, body func(txCtx context.Context) error) error {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return err
	}
	_, err = withTransaction(bound.exec, func(txExec *ExecutionContext) (struct{}, error) {
		return struct{}{}, body(bindLeaf(ctx, leafBinding{exec: txExec, dialect: bound.dialect}))
	})
	return err
}

// ── The value leaves ────────────────────────────────────────────────────────────────────────────────

// Now is the `now` leaf: the current time in UTC, as ISO 8601 text with milliseconds and `Z`.
// @implements GEN-4-1
func Now(_ context.Context) (string, error) {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), nil
}

// DateText is the `dateText` leaf: time (ISO 8601 text) as `localDate` / `utcDate` (`YYYY-MM-DD`) or `localTime`
// (`YYYY-MM-DD HH:MM:SS.mmm`). A time without an offset is local.
// @implements GEN-4-1, COL-7, SEC-4
func DateText(_ context.Context, text string, form string) (string, error) {
	at, err := time.Parse(time.RFC3339Nano, text)
	if err != nil {
		if at, err = time.ParseInLocation("2006-01-02T15:04:05.999999999", text, time.Local); err != nil {
			return "", errors.New("litedbmodel dateText: expected ISO 8601 text, got a string of another form")
		}
	}
	switch form {
	case "utcDate":
		return at.UTC().Format("2006-01-02"), nil
	case "localDate":
		return at.Local().Format("2006-01-02"), nil
	case "localTime":
		return at.Local().Format("2006-01-02 15:04:05.000"), nil
	}
	return "", fmt.Errorf("litedbmodel dateText: unknown form %q", form)
}

// PageCount is the `pageCount` leaf: count, the value of a LIMIT or an OFFSET (clause). A negative one fails, before its
// statement is sent.
// @implements COND-3
func PageCount(_ context.Context, clause string, count int64) (int64, error) {
	if count < 0 {
		return 0, errors.New(clause + " must be a non-negative integer (got number)")
	}
	return count, nil
}

// NumberText is the `numberText` leaf: a number as JavaScript writes it.
// @implements COND-12, GEN-4
func NumberText(_ context.Context, value float64) (string, error) {
	switch {
	case value == 0:
		return "0", nil
	case math.IsNaN(value):
		return "NaN", nil
	case math.IsInf(value, 1):
		return "Infinity", nil
	case math.IsInf(value, -1):
		return "-Infinity", nil
	}
	if size := math.Abs(value); size >= 1e-6 && size < 1e21 {
		return strconv.FormatFloat(value, 'f', -1, 64), nil
	}
	// Go writes an exponent with two digits at least
	return strings.Replace(strconv.FormatFloat(value, 'e', -1, 64), "e-0", "e-", 1), nil
}

// FractionKey is the `fractionKey` leaf: the text of a DECIMAL or a time in a key, as the database compares it: without the
// zeros its column writes at the end of the fraction.
// @implements REL-1
func FractionKey(_ context.Context, text string) (string, error) {
	return withoutZeros(text), nil
}

// FractionKeyOf is [FractionKey] of a column of a row, nil when that is.
// @implements REL-1
func FractionKeyOf(text *string) *string {
	if text == nil {
		return nil
	}
	formed := withoutZeros(*text)
	return &formed
}

func withoutZeros(text string) string {
	point := strings.LastIndexByte(text, '.')
	if point < 0 {
		return text
	}
	end := point + 1
	for end < len(text) && '0' <= text[end] && text[end] <= '9' {
		end++
	}
	kept := end
	for text[kept-1] == '0' {
		kept--
	}
	if kept == point+1 {
		kept = point
	}
	return text[:kept] + text[end:]
}

// HexText is the `hexText` leaf: the bytes of a base64 text, in hex.
// @implements GEN-12-5
func HexText(_ context.Context, text string) (string, error) {
	bytes, err := base64.StdEncoding.Strict().DecodeString(text)
	if err != nil {
		return "", errors.New("litedbmodel hexText: expected base64 text, got a string of another form")
	}
	return hex.EncodeToString(bytes), nil
}

// Numeral is the `numeral` leaf: text, given for a DECIMAL column, as it is. One that writes no number fails: MySQL and SQLite
// would take it for another value.
// @implements COL-4, GEN-11
func Numeral(_ context.Context, text string) (string, error) {
	if !isNumeral(text) {
		return "", errors.New("litedbmodel numeral: expected a text that writes a number, got another text")
	}
	return text, nil
}

// isNumeral is `[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?`.
// @implements COL-4
func isNumeral(text string) bool {
	at := 0
	sign := func() {
		if at < len(text) && (text[at] == '+' || text[at] == '-') {
			at++
		}
	}
	digits := func() bool {
		from := at
		for at < len(text) && text[at] >= '0' && text[at] <= '9' {
			at++
		}
		return at > from
	}
	sign()
	some := digits()
	if at < len(text) && text[at] == '.' {
		at++
		some = digits() || some
	}
	if some && at < len(text) && (text[at] == 'e' || text[at] == 'E') {
		at++
		sign()
		some = digits()
	}
	return some && at == len(text)
}

// LikeText is the `likeText` leaf: `\` before each `%`, `_` and `\`, then `%` before it when front and after it
// when back.
// @implements COND-4
func LikeText(_ context.Context, text string, front bool, back bool) (string, error) {
	var out strings.Builder
	if front {
		out.WriteByte('%')
	}
	for _, c := range text {
		if c == '%' || c == '_' || c == '\\' {
			out.WriteByte('\\')
		}
		out.WriteRune(c)
	}
	if back {
		out.WriteByte('%')
	}
	return out.String(), nil
}

// @implements GEN-12-3, GEN-12-4
func omitNull(value *wire.WireValue, path string) {
	for i := range value.Items {
		omitNull(&value.Items[i], path)
	}
	name, rest, deeper := strings.Cut(path, ".")
	for i := range value.Entries {
		field := &value.Entries[i]
		if field.Key != name {
			continue
		}
		if deeper {
			omitNull(&field.Val, rest)
		} else if field.Val.IsNull() {
			value.Entries = append(value.Entries[:i], value.Entries[i+1:]...)
		}
		return
	}
}

// leafParam converts ONE wire param to a driver-bindable arg: a scalar binds via [driverValue]; a list binds on
// PostgreSQL as a NATIVE array (`= ANY($1)`), and on MySQL/SQLite as ONE JSON array string (the `json_each(?)` /
// `JSON_TABLE(?)` contract), MySQL's numbers as [mysqlValue] gives them.
// @implements SQL-2
func leafParam(p wire.WireValue, dialect string) any {
	if dialect == "mysql" && p.IsList() {
		p, _ = mysqlValue(p, 2)
	}
	if dialect == "sqlite" && p.IsList() {
		return string(appendSQLiteList(nil, p, 2))
	}
	if dialect != "postgres" || !p.IsList() {
		return driverValue(p)
	}
	return listArgs(p)
}

// appendSQLiteList is the JSON of a list param of SQLite, written as [appendJSON] writes it, but for a NaN or an infinity
// of an element, or of a field or cell of one, which [appendJSON] writes as no JSON: an infinity is a number past every
// double, which SQLite reads as one, and NaN is null, as TypeScript writes them. depth is as in [mysqlValue].
// @implements SQL-2, COL-3
func appendSQLiteList(b []byte, w wire.WireValue, depth int) []byte {
	if f, ok := w.ReadFloat(); ok {
		switch {
		case math.IsInf(f, 1):
			return append(b, "9e999"...)
		case math.IsInf(f, -1):
			return append(b, "-9e999"...)
		case math.IsNaN(f):
			return append(b, "null"...)
		}
	}
	if depth == 0 {
		return appendJSON(b, w)
	}
	switch {
	case w.IsList():
		b = append(b, '[')
		for i, e := range w.Items {
			if i > 0 {
				b = append(b, ',')
			}
			b = appendSQLiteList(b, e, depth-1)
		}
		return append(b, ']')
	case w.IsRow():
		b = append(b, '{')
		for i, f := range w.Entries {
			if i > 0 {
				b = append(b, ',')
			}
			b = appendSQLiteList(append(appendJSONString(b, f.Key), ':'), f.Val, depth-1)
		}
		return append(b, '}')
	}
	return appendJSON(b, w)
}

// mysqlValue is a value of a list param as MySQL takes it out of JSON, and whether that is another value: MySQL rounds
// a fraction it reads as a number, so a float goes as its text. depth is how many lists and rows are still looked into —
// the list, and the fields or cells of its elements: one deeper is part of a document. NaN and the infinities, which
// MySQL cannot store, stay numbers, which no JSON text holds, and the statement fails.
// @implements SQL-2, COL-3
func mysqlValue(v wire.WireValue, depth int) (wire.WireValue, bool) {
	// An integer, or a whole float that is written as one ([driverValue]), is read as it is.
	if _, ok := v.ReadInt(); ok {
		return v, false
	}
	if f, ok := v.ReadFloat(); ok {
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return v, false
		}
		return wire.WireStr(strconv.FormatFloat(f, 'g', -1, 64)), true
	}
	if depth == 0 {
		return v, false
	}
	switch {
	case v.IsList():
		var items []wire.WireValue
		for i, e := range v.Items {
			if other, ok := mysqlValue(e, depth-1); ok {
				if items == nil {
					items = slices.Clone(v.Items)
				}
				items[i] = other
			}
		}
		if items != nil {
			return wire.WireListOf(items), true
		}
	case v.IsRow():
		var entries []wire.WireField
		for i, f := range v.Entries {
			if other, ok := mysqlValue(f.Val, depth-1); ok {
				if entries == nil {
					entries = slices.Clone(v.Entries)
				}
				entries[i].Val = other
			}
		}
		if entries != nil {
			return wire.WireRowOf(entries), true
		}
	}
	return v, false
}

// ── Render-layer placeholder resolution ──────────────────────────────
//
// `?` is rewritten to the dialect's placeholder form once the statement is final: its parts are assembled first
// ([statementOf], CLAUDE.md §2).

// isWordByte reports a character that continues an SQL identifier (`\w` or `$`): an `E` or a `$` right
// after one belongs to the identifier and opens nothing.
// @implements SQL-1
func isWordByte(c byte) bool {
	return c == '_' || c == '$' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

// endAfter is the index just past the first `closer` in sql at or after `from`, or -1.
// @implements SQL-1
func endAfter(sql string, from int, closer string) int {
	if at := strings.Index(sql[from:], closer); at >= 0 {
		return from + at + len(closer)
	}
	return -1
}

// escapeStringEnd is the index just past the `'` that closes the escape string (`E'…'`) whose content
// starts at i, or -1: `\` escapes the next character and a doubled quote continues the string (unless nothing
// closes it later, in which case the last doubled quote holds the closing one).
// @implements SQL-1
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
// @implements SQL-1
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
// @implements SQL-1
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
// @implements SQL-1, SQL-1-1
func renderPlaceholders(sql, dialectName string) string {
	if dialectName != "postgres" {
		return sql
	}
	return dollarTexts.of(sql, toDollarPlaceholders)
}

// @implements SQL-1
var dollarTexts textMemo[string]

// @implements SQL-1, SQL-1-2
func toDollarPlaceholders(sql string) string {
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
