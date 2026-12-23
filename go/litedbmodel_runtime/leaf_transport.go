// What a context carries to the statements of generated code, and the last steps of a statement's text.
//
// Go has no goroutine-local storage, so the [ExecutionContext] a statement runs on rides in the call's
// context.Context: the caller binds it with [BindLeafTransport] and calls the generated entries with the returned
// context. Each request binds its own, and a transaction ([WithAmbientTransaction]) hands its body a DERIVED context,
// leaving every other request's untouched. It is the ExecutionContext that is bound, not a raw db, because it is what
// carries the connection ROUTING (reader/writer split, named DB, writer-sticky).

package litedbmodel_runtime

import (
	"context"
	"fmt"
	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
	"reflect"
	"strconv"
	"strings"

	bc "github.com/foo-ogawa/behavior-contracts/go"
)

// wireProbeGot mirrors the BC-OWNED wire package's probe-result Kind for "present and matching" (the
// wire package keeps its probe-kind consts unexported; 0 = got is the stable public contract the
// generated de-box also compares against).
const wireProbeGot uint8 = 0

// leafBinding is what a Go context carries to a generated entry: the [ExecutionContext] its statements
// run on and the dialect their placeholders render for.
type leafBinding struct {
	exec    *ExecutionContext
	dialect string
	// conn is the connection the statements run on when it is the same for all of them ([fixedConnection]).
	conn Connection
}

// leafBindingKey is the private context key the binding rides under.
type leafBindingKey struct{}

// BindLeafTransport returns a Go context — derived from the one `exec` rides — that carries `exec` (+ the
// dialect for placeholder rendering): every bc-generated entry called with it, or
// with any context derived from it, issues its statements on `exec`. Bind once per request, with an
// ExecutionContext built for that request ([ContextForDBCtx] / [ContextForRoutingCtx] over the request's
// context): the ExecutionContext is the request scope, so its writer-sticky stamp ([WriterStickyClock])
// is that request's alone. A single-DB consumer passes a [ContextForDB] ctx; a routed one a
// [ContextForRouting] ctx, and its reader/writer split, named-DB registry and writer-sticky then resolve
// per statement inside [ExecutionContext.ConnectionFor] — a statement has an INTENT, the ctx picks the
// connection.
func BindLeafTransport(exec *ExecutionContext, dialect string) context.Context {
	return bindLeaf(exec.Context(), leafBinding{exec: exec, dialect: dialect})
}

func bindLeaf(goCtx context.Context, b leafBinding) context.Context {
	b.conn = fixedConnection(b.exec)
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

// WithAmbientTransaction runs `body` inside ONE transaction on the ExecutionContext `ctx` is bound to
// ([BindLeafTransport]), handing `body` a context DERIVED from `ctx` and bound to the tx-scoped
// ExecutionContext — so a bc-generated entry called with `txCtx` (which reaches its connection only
// through its context) executes every statement of the tx's own database (an unnamed one, or one naming
// that database) ON the transaction. BEGIN → body(txCtx) → COMMIT on ok / ROLLBACK on a body error
// (atomicity). `ctx` itself is not changed: a statement issued with it — or with any other request's
// context — still runs off the transaction, which is what keeps concurrent goroutines apart. This is the
// CONSUMER's tx-boundary responsibility (NOT a bc feature, NOT emitted into the generated runner); it adds
// NO tx engine — it reuses the existing tx combinator ([WithTransaction], which owns BEGIN/COMMIT/ROLLBACK
// through the central seam, acquires the tx's owned connection from the ctx's WRITER pool and arms
// writer-sticky on COMMIT). WHICH connection the transaction opens on is therefore the same question the
// bound ctx already answers for every statement — taking a `db` here instead let a routed covered plane
// BEGIN outside its own routing (#215). Go twin of the rust `with_ambient_transaction` leaf.
//
// Called with a context that is already in a transaction, it joins that one, as [Transaction] does: `body` gets the same
// context, and what it writes is committed or rolled back with the outer transaction.
func WithAmbientTransaction(ctx context.Context, body func(txCtx context.Context) error) error {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return err
	}
	if bound.exec.InTransaction() {
		return body(ctx)
	}
	_, err = WithTransaction(bound.exec, func(txExec *ExecutionContext) (struct{}, error) {
		return struct{}{}, body(bindLeaf(ctx, leafBinding{exec: txExec, dialect: bound.dialect}))
	})
	return err
}

// wireField is a column of a row by its name.
func wireField(w wire.WireValue, name string) (wire.WireValue, bool) {
	for i := range w.Entries {
		if w.Entries[i].Key == name {
			return w.Entries[i].Val, true
		}
	}
	return wire.WireValue{}, false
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
// rewrite `?` → the dialect placeholder form.
// The DYNAMIC (SKIP) WHERE is assembled FIRST ([DynamicWhere]), so this placeholder render must
// follow it (CLAUDE.md §2: `?`→`$N` after the final SQL is known).

// pgArrayCastToken is the DEFERRED PG array-cast placeholder: emitted in the STATIC SQL where the
// `= ANY(?::<T>[])` element type is unknown at symbolic compile (a schema-less `whereIn`). Resolved
// at render from the BOUND array via inferPgArrayType — the same render-layer step as `?`→`$N`.
const pgArrayCastToken = "@@PG_ARRAY_CAST@@"

// pgArrayType is the PostgreSQL array type of a bound list, inferred from its elements: the statement declares no
// type for this list. An integer is 64-bit on this plane, so whole numbers are `bigint[]`, which PG compares
// with and assigns to a narrower integer column. One fraction makes the list `numeric[]`: as an integer
// element it would bind as another number. "" is not a list.
func pgArrayType(arg any) string {
	switch t := arg.(type) {
	case []int64:
		return "bigint[]"
	case []string:
		return "text[]"
	case []bool:
		return "boolean[]"
	case []any:
		if len(t) == 0 {
			return "text[]"
		}
		switch t[0].(type) {
		case bool:
			return "boolean[]"
		case int64, float64:
			for _, e := range t {
				if _, fraction := e.(float64); fraction {
					return "numeric[]"
				}
			}
			return "bigint[]"
		}
		return "text[]"
	}
	return ""
}

// resolvePgArrayCasts resolves the deferred cast tokens left to right, each from the list that fills it: the lists
// and the tokens are in the same order. SQL with no token is unchanged.
// An EMPTY list tells no type, and a guessed text[] does not compare with a non-text column, so `= ANY(?)` is
// left uncast: PostgreSQL then types the param from the column.
func resolvePgArrayCasts(sql string, args []any) string {
	for _, arg := range args {
		at := strings.Index(sql, pgArrayCastToken)
		if at < 0 {
			break
		}
		arrayType := pgArrayType(arg)
		if arrayType == "" {
			continue
		}
		head, after := sql[:at], sql[at+len(pgArrayCastToken):]
		if uncast, ok := strings.CutSuffix(head, "::"); ok && reflect.ValueOf(arg).Len() == 0 && strings.HasSuffix(uncast, "ANY(?") {
			sql = uncast + after
		} else {
			sql = head + arrayType + after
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
// @implements FR-703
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
