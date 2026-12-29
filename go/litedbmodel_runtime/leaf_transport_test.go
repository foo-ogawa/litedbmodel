// Unit tests for the statement leaves (#141) on cells: how params are bound, and the connection a statement runs on. The
// live path is exercised end-to-end by the lm_orm_native bench cell.

package litedbmodel_runtime

import (
	"context"
	"reflect"
	"sync"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// leafPayload builds a leaf's arguments as named fields — the vocabulary these tests write their
// statements in. execPayload calls the leaf with those arguments in
// declaration order and hands the result back as one wire list, the shape the tests compare.
func leafPayload(ports ...wire.WireField) wire.WireRow { return wire.WireRowOfFields(ports) }

func execPayload(ctx context.Context, p wire.WireRow) (wire.WireValue, error) {
	var opts *wire.WireRow
	o := p.Get("opts")
	if o.IsNull() {
		return asList(executeSQL(ctx, p.Get("sql").AsString(), p.Get("params").Items, "", "", 0, 0, nil))
	}
	// `leaf` is which statement leaf the test calls, not a field of the record: NULL ⇒ the read, `{returning}` ⇒ a
	// write (one with `returning` yields its rows). The number of rows a write wrote comes back as one `{changes}` row.
	var fields []wire.WireField
	leaf := wire.WireNull()
	for _, f := range o.Entries {
		if f.Key == "leaf" {
			leaf = f.Val
		} else {
			fields = append(fields, f)
		}
	}
	row := wire.WireRowOfFields(fields)
	opts = &row
	sql, params := p.Get("sql").AsString(), p.Get("params").Items
	switch {
	case leaf.IsNull():
		return asList(executeSQL(ctx, sql, params, "", "", 0, 0, opts))
	case leaf.Get("returning").AsBool():
		return asList(writeReturningSQL(ctx, sql, params, nil, "", "", 0, 0, opts))
	}
	n, err := writeSQL(ctx, sql, params, "", "", 0, 0, opts)
	if err != nil {
		return wire.WireValue{}, err
	}
	return wire.WireListOf([]wire.WireValue{wire.WireRowOf([]wire.WireField{{Key: "changes", Val: wire.WireInt(n)}})}), nil
}

func asList(rows []wire.WireValue, err error) (wire.WireValue, error) {
	if err != nil {
		return wire.WireNull(), err
	}
	return wire.WireListOf(rows), nil
}

// port is one payload field; wireStrings builds an {arr:'string'} port (a key-column tuple).
func port(key string, val wire.WireValue) wire.WireField { return wire.WireField{Key: key, Val: val} }

func wireStrings(names ...string) wire.WireValue {
	items := make([]wire.WireValue, len(names))
	for i, n := range names {
		items[i] = wire.WireStr(n)
	}
	return wire.WireListOf(items)
}

// A batch write's opaque `rows` array param (createMany/upsertMany/updateMany) rides as ONE JSON array
// string through leafParam — the `json_each(?)` batch payload the generated batch SQL binds (SAME
// encoding as the key array a relation's batched child fetch binds). Key order is preserved
// (insertion order).
// (#141 slice-2 piece 3 — the go param-encoding half of rust's baked 1-statement batch.)
// @verifies SQL-2
func TestLeafParam_BatchRowsArrayEncoding(t *testing.T) {
	rows := wire.WireListOf([]wire.WireValue{
		wire.WireRowOf([]wire.WireField{
			{Key: "email", Val: wire.WireStr("a@x")},
			{Key: "name", Val: wire.WireStr("A")},
		}),
		wire.WireRowOf([]wire.WireField{
			{Key: "email", Val: wire.WireStr("b@x")},
			{Key: "name", Val: wire.WireStr("B")},
		}),
	})
	got := leafParam(rows, "sqlite")
	want := `[{"email":"a@x","name":"A"},{"email":"b@x","name":"B"}]`
	if s, ok := got.(string); !ok || s != want {
		t.Fatalf("batch rows leafParam = %#v, want JSON %q", got, want)
	}
}

// A scalar param binds directly (NOT JSON-wrapped) — only an array param (batch rows / plucked keys)
// serializes to a JSON string. Guards the leafParam array-vs-scalar branch.
// @verifies SQL-2
func TestLeafParam_ScalarBindsDirect(t *testing.T) {
	if got := leafParam(wire.WireStr("user@x"), "sqlite"); got != "user@x" {
		t.Fatalf("scalar string leafParam = %#v, want the bare value", got)
	}
	// an integral wire number binds as int64 (driverValue binds a whole float as int64).
	if got := leafParam(wire.WireInt(42), "sqlite"); got != int64(42) {
		t.Fatalf("scalar int leafParam = %#v, want int64(42)", got)
	}
}

// MySQL rounds a fraction it reads out of JSON as a number: one goes as its text, and an integer as it is.
// @verifies SQL-2
func TestLeafParam_MysqlListGivesAFractionAsItsText(t *testing.T) {
	list := wire.WireListOf([]wire.WireValue{wire.WireInt(1), wire.WireFloat(1.5), wire.WireFloat(2), wire.WireStr("a"), wire.WireNull()})
	if got, want := leafParam(list, "mysql"), `[1,"1.5",2,"a",null]`; got != want {
		t.Fatalf("leafParam = %v, want %s", got, want)
	}
}

// #207 — the leaf hands the central seam ONE statementIntent, derived from the statement's RUN MODE,
// and [ExecutionContext.connectionFor] resolves the CONNECTION from it ([resolvePool]: write ⇒ the
// writer pool). The branch that selects the SEAM is a DIFFERENT question: a RETURNING write runs on the
// ROW seam ([seamExecute]) and is still a write. Deriving the intent from the branch — which is what this
// transport did — sent `INSERT … RETURNING` to the READ REPLICA.
//
// The conformance/livedb setups run reader === writer (every intent returns the same pool), which is
// why no cross-language leg saw this; the gate therefore SPLITS the pair and records which pool served
// each statement.
//
// It drives the PRODUCTION wiring end to end: the routed ctx goes in through the PUBLIC binder
// ([BindLeafTransport]), which is the only way a consumer installs one, and comes back out as the pool
// [ExecuteSQL] actually acquired. Binding a raw db instead — the shape that wrapped it in
// [contextForDB], whose `routing` is nil — made every routed setup inert in this leg (#214), so both
// halves are load-bearing here: break the binder and the routing observation dies, break the intent
// derivation and the RETURNING write lands on the reader.
// @verifies RW-1-01
func TestExecuteSQL_RunModePicksThePool(t *testing.T) {
	var log []string
	reader := newRecordPool("reader", &log)
	writer := newRecordPool("writer", &log)
	ctx := BindLeafTransport(
		testCtxRouting(routingWithPools(reader, writer), nil),
		"sqlite",
	)

	// A plain READ — the bounded payload that omits the control record entirely → the READER.
	if _, err := execPayload(ctx, sqlPayload(nil, "SELECT id FROM users", false)); err != nil {
		t.Fatalf("read: %v", err)
	}
	// A RETURNING write → the WRITER, even though it runs on the ROW seam.
	var returning, summary wire.WireValue
	if err := WithAmbientTransaction(ctx, func(txCtx context.Context) (err error) {
		returning, err = execPayload(txCtx, leafPayload(
			optsPort(wire.WireNull(), writeModeRow(true), wire.WireNull(), wire.WireNull()),
			port("params", wire.WireListOf(nil)),
			port("sql", wire.WireStr("INSERT INTO users (name) VALUES (?) RETURNING id")),
		))
		if err != nil {
			return err
		}
		// A NON-returning write → the WRITER too (the half that was already right stays right).
		summary, err = execPayload(txCtx, sqlPayload(nil, "INSERT INTO users (name) VALUES (?)", true))
		return err
	}); err != nil {
		t.Fatalf("writes: %v", err)
	}

	if !reflect.DeepEqual(log, []string{"reader", "writer"}) {
		t.Fatalf("leaf routing = %v, want [reader writer] (the writes share the one writer connection)", log)
	}
	// …and the two decisions are INDEPENDENT, not accidentally aligned: the RETURNING write really did
	// take the ROW seam (its rows come back), the non-returning one the number of rows it wrote.
	if !returning.Items[0].Get("changes").IsNull() {
		t.Fatalf("a RETURNING write must return ROWS, not the write summary: %+v", returning)
	}
	if summary.Items[0].Get("changes").IsNull() {
		t.Fatalf("a non-returning write must return the number of rows it wrote: %+v", summary)
	}
}

// #215 — a covered-plane transaction is the runtime's ONE transaction, on the connection the BOUND
// context resolves. [WithAmbientTransaction] took the tx's db as an ARGUMENT and BEGAN on it, so a
// routed covered plane opened its transaction outside its own routing — and it could not do otherwise,
// because a [connPool] hands out owned connections and the tx path only knew how to ask a [txDatabase]. The
// single-pool conformance/livedb setups cannot see any of this: reader IS writer there.
//
// The gate runs a covered tx on a routed ctx over a SPLIT pair and reads back three transcripts —
// WHICH pool each acquire came from, WHAT a registered middleware saw, and where the read AFTER the tx
// landed — all from the PRODUCTION wiring: the ctx goes in through the PUBLIC binder
// ([BindLeafTransport]), the statements through [ExecuteSQL], the boundary through
// [WithAmbientTransaction]. Nothing here re-derives a rule.
// @verifies GEN-3-01, RW-1-01
func TestWithAmbientTransaction_OpensOnTheWriterAndIsSeamVisible(t *testing.T) {
	var pools []string
	reader := newRecordPool("reader", &pools)
	writer := newRecordPool("writer", &pools)
	read := func(ctx context.Context) error {
		_, err := execPayload(ctx, sqlPayload(nil, "SELECT id FROM users", false))
		return err
	}

	var seen []string
	var mu sync.Mutex
	if _, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		RegisterMiddleware(scopeCtx, observeMiddleware(&seen, &mu).Descriptor())
		ctx := BindLeafTransport(testCtxRoutingCtx(scopeCtx, routingWithPools(reader, writer)), "sqlite")

		// Before any transaction: a read is a plain read ⇒ the READER.
		if err := read(ctx); err != nil {
			return struct{}{}, err
		}
		if err := WithAmbientTransaction(ctx, func(txCtx context.Context) error {
			// A READ inside the tx: its intent says READER, but the tx PIN wins — this is the "a read in
			// a transaction sticks to the tx connection" half, and it acquires NO further connection.
			if err := read(txCtx); err != nil {
				return err
			}
			_, err := execPayload(txCtx, sqlPayload(nil, "INSERT INTO users (name) VALUES (?)", true))
			return err
		}); err != nil {
			return struct{}{}, err
		}
		// THIS request used the writer: the SAME plain read that opened this test on
		// the reader now routes to the WRITER (read-your-writes)…
		if err := read(ctx); err != nil {
			return struct{}{}, err
		}
		// …while another request (its own ExecutionContext over the same routing) did not write and keeps
		// reading from the READER.
		return struct{}{}, read(BindLeafTransport(testCtxRoutingCtx(scopeCtx, routingWithPools(reader, writer)), "sqlite"))
	}); err != nil {
		t.Fatalf("covered tx: %v", err)
	}

	// (1) the BEGIN is drawn from the WRITER pool, and (2) it is the tx's ONLY acquire — both body
	// statements, the READ included, ran on that pinned connection. The writer after it is the post-tx
	// read (the request used the writer); the final reader is the other request's read.
	if !reflect.DeepEqual(pools, []string{"reader", "writer", "reader"}) {
		t.Fatalf("pool acquires = %v, want [reader writer reader] (pre-tx read, the scope's ONE writer connection for the tx and the post-tx read, "+
			"another request's read)", pools)
	}
	// (3) the tx-control is SEAM-issued, so a registered middleware observes the whole envelope.
	want := []string{
		"SELECT id FROM users",
		"BEGIN",
		"SELECT id FROM users",
		"INSERT INTO users (name) VALUES (?)",
		"COMMIT",
		"SELECT id FROM users",
		"SELECT id FROM users",
	}
	if !reflect.DeepEqual(seen, want) {
		t.Fatalf("middleware saw %v, want %v", seen, want)
	}
}
