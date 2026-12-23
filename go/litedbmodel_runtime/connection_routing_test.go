// Phase C (#89, go) — UNIT tests for connection routing + config (no live DB).
//
// These pin the PURE routing/config logic (the SAME contract the live tests exercise end-to-end):
//   - SessionStatements / SessionResetStatements per-dialect mapping + defaults (mirrors the TS
//     `sessionStatements maps queryTimeout/searchPath/charset` unit assertions).
//   - resolvePool's reader/writer split + writer-sticky + withWriter + named-DB routing, each with a
//     faithful-mutation RED proof: reader→writer / never-mark-sticky / ignore-intent.DB / drop
//     session-config each go RED when broken.
//   - the WriterStickyClock injectable-clock expiry.
//   - the unknown-name LOUD failure.
//   - configuredPool's reset-on-release (via a fake recording pool).
//
// A fake in-memory [Pool] (recordPool) records a label per Acquire + captures the session/reset
// statements a configuredPool runs, so the routing SELECTION + the session-config effect are provable
// without a real database — the live counterpart (connection_routing_livedb_test.go) proves the SAME
// against real PG/MySQL.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"fmt"
	"net"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

// ── A fake recording pool (the go analogue of the TS recordingPool) ────────────

// recordConn is an in-memory owned connection: Execute returns a fixed row, Run is a no-op; it
// records every statement run on it (so a configuredPool's session/reset statements are observable).
type recordConn struct {
	stmts *[]string
}

func (c *recordConn) Execute(sql string, _ []any) ([]wire.WireValue, error) {
	*c.stmts = append(*c.stmts, sql)
	return []wire.WireValue{wire.WireRowOf([]wire.WireField{{Key: "one", Val: wire.WireFloat(1)}})}, nil
}

func (c *recordConn) Run(sql string, _ []any) (RunInfo, error) {
	*c.stmts = append(*c.stmts, sql)
	return RunInfo{}, nil
}

// recordPool records the label on every Acquire (so a test asserts WHICH pool served each statement)
// and the ordered statement stream (so session/reset statements are observable). It is a genuine
// [Pool] — no real DB.
type recordPool struct {
	label     string
	acquires  *[]string // ordered label stream across all pools sharing this slice
	stmts     []string  // statements run on acquired connections (session/reset + the query)
	acquireN  int
	releaseN  int
	destroyed int
}

func newRecordPool(label string, acquires *[]string) *recordPool {
	return &recordPool{label: label, acquires: acquires}
}

func (p *recordPool) Acquire() (PooledConn, error) {
	p.acquireN++
	*p.acquires = append(*p.acquires, p.label)
	return &recordConn{stmts: &p.stmts}, nil
}

func (p *recordPool) Release(_ PooledConn, destroy bool) error {
	p.releaseN++
	if destroy {
		p.destroyed++
	}
	return nil
}

func intPtr(i int) *int    { return &i }
func boolPtr(b bool) *bool { return &b }

// defaultConnectTimeoutMillis is the C3 default checkout bound, for tests that wrap a raw *sql.DB in a
// [SQLDBPool].
var defaultConnectTimeoutMillis = ResolveConnectionConfig(ConnectionConfig{}).ConnectTimeoutMillis

// ── SessionStatements / SessionResetStatements (C3) ────────────────────────────

func TestSessionStatementsPerDialect(t *testing.T) {
	cases := []struct {
		name string
		cfg  ConnectionConfig
		want []string
	}{
		{"pg queryTimeout", ConnectionConfig{Driver: "postgres", QueryTimeout: intPtr(250)}, []string{"SET statement_timeout = 250"}},
		{"pg searchPath", ConnectionConfig{Driver: "postgres", SearchPath: "app,public"}, []string{"SET search_path TO app,public"}},
		{"pg charset", ConnectionConfig{Driver: "postgres", Charset: "UTF8"}, []string{"SET client_encoding TO UTF8"}},
		{"mysql queryTimeout", ConnectionConfig{Driver: "mysql", QueryTimeout: intPtr(250)}, []string{"SET SESSION max_execution_time = 250"}},
		{"mysql charset", ConnectionConfig{Driver: "mysql", Charset: "utf8mb4"}, []string{"SET NAMES utf8mb4"}},
		{"mysql searchPath ignored", ConnectionConfig{Driver: "mysql", SearchPath: "x"}, []string{}},
		{"all-default empty", ConnectionConfig{}, []string{}},
		{"sqlite empty", ConnectionConfig{Driver: "sqlite", QueryTimeout: intPtr(9), SearchPath: "x", Charset: "y"}, []string{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := SessionStatements(ResolveConnectionConfig(tc.cfg))
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("SessionStatements(%s) = %v, want %v", tc.name, got, tc.want)
			}
		})
	}
}

// @verifies FR-501
func TestSessionResetStatementsPerDialect(t *testing.T) {
	cases := []struct {
		name string
		cfg  ConnectionConfig
		want []string
	}{
		{"pg queryTimeout", ConnectionConfig{Driver: "postgres", QueryTimeout: intPtr(250)}, []string{"RESET statement_timeout"}},
		{"pg searchPath", ConnectionConfig{Driver: "postgres", SearchPath: "app"}, []string{"RESET search_path"}},
		{"pg charset", ConnectionConfig{Driver: "postgres", Charset: "UTF8"}, []string{"RESET client_encoding"}},
		{"mysql queryTimeout", ConnectionConfig{Driver: "mysql", QueryTimeout: intPtr(250)}, []string{"SET SESSION max_execution_time = DEFAULT"}},
		{"mysql charset", ConnectionConfig{Driver: "mysql", Charset: "utf8mb4"}, []string{"SET NAMES DEFAULT"}},
		{"all-default empty", ConnectionConfig{}, []string{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := SessionResetStatements(ResolveConnectionConfig(tc.cfg))
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("SessionResetStatements(%s) = %v, want %v", tc.name, got, tc.want)
			}
		})
	}
}

func TestResolveConnectionConfigDefaults(t *testing.T) {
	r := ResolveConnectionConfig(ConnectionConfig{})
	if r.Driver != "postgres" || r.QueryTimeout != 0 || r.KeepAlive != false || r.MinPool != 0 || r.MaxPool != 10 || r.KeepAliveInitialDelayMillis != 10000 {
		t.Fatalf("defaults wrong: %+v", r)
	}
	if r.ConnectTimeoutMillis != 30000 || r.IdleTimeoutMillis != 10000 {
		t.Fatalf("timeout defaults wrong: connectTimeoutMillis=%d idleTimeoutMillis=%d, want 30000/10000", r.ConnectTimeoutMillis, r.IdleTimeoutMillis)
	}
	// Explicit 0 maxPool is honored (a *int of &0 is not "unset").
	if got := ResolveConnectionConfig(ConnectionConfig{MaxPool: intPtr(0)}).MaxPool; got != 0 {
		t.Fatalf("explicit maxPool=0 not honored: %d", got)
	}
	// Explicit timeouts replace the defaults.
	set := ResolveConnectionConfig(ConnectionConfig{ConnectTimeoutMillis: intPtr(1500), IdleTimeoutMillis: intPtr(250)})
	if set.ConnectTimeoutMillis != 1500 || set.IdleTimeoutMillis != 250 {
		t.Fatalf("explicit timeouts not honored: connectTimeoutMillis=%d idleTimeoutMillis=%d", set.ConnectTimeoutMillis, set.IdleTimeoutMillis)
	}
}

// ConnectTimeoutMillis bounds OPENING a connection: against a server that completes the TCP handshake
// and then never answers (a listener that never accepts — the kernel still queues the connection), the
// factory's construction-time connect fails after the bound instead of hanging. For MySQL this needs
// the checkout context to reach the handshake: go-sql-driver's `timeout` covers only the dial. With
// ConnectTimeoutMillis = 0 (no limit) the same connect is still waiting well past where a bound would
// have fired, and ends only when the server goes away.
func TestPoolFactoryConnectTimeoutBoundsStalledServer(t *testing.T) {
	const timeoutMs = 300
	type result struct {
		err     error
		elapsed time.Duration
	}
	// connectStalled starts the factory against a listener that never answers; close stops the server.
	connectStalled := func(t *testing.T, driver string, factory PoolFactory, connectTimeoutMillis int) (<-chan result, func()) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		cfg := ResolveConnectionConfig(ConnectionConfig{Driver: driver, Host: "127.0.0.1",
			Port: ln.Addr().(*net.TCPAddr).Port, Database: "x", User: "u", Password: "p",
			ConnectTimeoutMillis: intPtr(connectTimeoutMillis)})
		done := make(chan result, 1)
		go func() {
			start := time.Now()
			bp, ferr := factory(cfg, "reader")
			if ferr == nil {
				_ = bp.Close()
			}
			done <- result{ferr, time.Since(start)}
		}()
		return done, func() { _ = ln.Close() }
	}
	for _, tc := range []struct {
		driver  string
		factory PoolFactory
	}{{"postgres", PgPoolFactory()}, {"mysql", MysqlPoolFactory()}} {
		t.Run(tc.driver+"/bounded", func(t *testing.T) {
			done, stop := connectStalled(t, tc.driver, tc.factory, timeoutMs)
			defer stop()
			select {
			case r := <-done:
				if r.err == nil {
					t.Fatal("factory connected to a server that never answers")
				}
				if r.elapsed < timeoutMs*time.Millisecond || r.elapsed > timeoutMs*time.Millisecond+2*time.Second {
					t.Fatalf("connect failed after %v, want within [%dms, %dms+2s] (err: %v)", r.elapsed, timeoutMs, timeoutMs, r.err)
				}
			case <-time.After(10 * time.Second):
				t.Fatalf("factory still connecting after 10s — ConnectTimeoutMillis=%d does not bound the connect", timeoutMs)
			}
		})
		t.Run(tc.driver+"/zero-is-no-limit", func(t *testing.T) {
			done, stop := connectStalled(t, tc.driver, tc.factory, 0)
			select {
			case r := <-done:
				stop()
				t.Fatalf("ConnectTimeoutMillis=0 gave up after %v (err: %v), want no limit", r.elapsed, r.err)
			case <-time.After(timeoutMs*time.Millisecond + time.Second):
			}
			stop() // the server goes away ⇒ the connect ends
			select {
			case r := <-done:
				if r.err == nil {
					t.Fatal("factory connected to a server that went away")
				}
			case <-time.After(10 * time.Second):
				t.Fatal("factory still connecting 10s after the server went away")
			}
		})
	}
}

// KeepAlive lands on the drivers' TCP sockets: the dialer in the pgx config ([pgConnConfig]) and in the
// go-sql-driver config ([mysqlConfig]) — the configs the factories open their *sql.DB with — enables
// SO_KEEPALIVE with the first probe after KeepAliveInitialDelayMillis when KeepAlive is true, and
// leaves the socket without keepalive when it is false (Go's dialer default would enable it).
func TestDriverConfigsDialWithKeepAlive(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	addr := ln.Addr().String()
	type dialFunc func(ctx context.Context, network, addr string) (net.Conn, error)
	dialers := map[string]func(c ResolvedConnectionConfig) dialFunc{
		"postgres": func(c ResolvedConnectionConfig) dialFunc {
			connConfig, err := pgConnConfig(c)
			if err != nil {
				t.Fatal(err)
			}
			return dialFunc(connConfig.DialFunc)
		},
		"mysql": func(c ResolvedConnectionConfig) dialFunc { return mysqlConfig(c).DialFunc },
	}
	for driver, dialerFor := range dialers {
		for _, keepAlive := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s/keepAlive=%v", driver, keepAlive), func(t *testing.T) {
				c := ResolveConnectionConfig(ConnectionConfig{Driver: driver, Host: "127.0.0.1", Port: 1,
					KeepAlive: boolPtr(keepAlive), KeepAliveInitialDelayMillis: intPtr(3000)})
				conn, err := dialerFor(c)(context.Background(), "tcp", addr)
				if err != nil {
					t.Fatal(err)
				}
				defer conn.Close()
				enabled, idle := socketKeepAlive(t, conn.(*net.TCPConn))
				if enabled != keepAlive {
					t.Fatalf("SO_KEEPALIVE = %v, want %v", enabled, keepAlive)
				}
				if keepAlive && idle != 3*time.Second {
					t.Fatalf("keepalive idle before the first probe = %v, want 3s (KeepAliveInitialDelayMillis)", idle)
				}
			})
		}
	}
}

// The pgx config [PgPoolFactory] opens its *sql.DB with ([pgConnConfig]) carries the user, password and
// database exactly as configured, including the characters a URL gives a meaning to.
func TestPgConnConfigKeepsConfiguredValues(t *testing.T) {
	user, password, database := "u@s:e/r", "p/a#s?s%41@:w", "d#b?x"
	c := ResolveConnectionConfig(ConnectionConfig{Driver: "postgres", Host: "127.0.0.1", Port: 5433,
		User: user, Password: password, Database: database})
	connConfig, err := pgConnConfig(c)
	if err != nil {
		t.Fatal(err)
	}
	if connConfig.User != user || connConfig.Password != password || connConfig.Database != database {
		t.Fatalf("user/password/database = %q/%q/%q, want %q/%q/%q",
			connConfig.User, connConfig.Password, connConfig.Database, user, password, database)
	}
	if connConfig.Host != "127.0.0.1" || connConfig.Port != 5433 {
		t.Fatalf("host:port = %s:%d, want 127.0.0.1:5433", connConfig.Host, connConfig.Port)
	}
}

// ── C1: reader/writer split (+ RED: reader→writer) ─────────────────────────────

func routingWithPools(reader, writer Pool, sticky *WriterStickyClock) RoutingConfig {
	reg, _ := RegistryFromDefault(ReaderWriterPools{Reader: reader, Writer: writer}).Build()
	return RoutingConfig{Registry: reg, Sticky: sticky}
}

func TestReaderWriterSplitRouting(t *testing.T) {
	var log []string
	reader := newRecordPool("reader", &log)
	writer := newRecordPool("writer", &log)
	ctx := ContextForRouting(routingWithPools(reader, writer, NewWriterStickyClock(StickyOptions{UseWriterAfterTransaction: boolPtr(false)})), nil)

	if _, err := Execute(ctx, "SELECT 1", nil, ReadIntent()); err != nil {
		t.Fatal(err)
	}
	if _, err := Run(ctx, "INSERT ...", nil, WriteIntent()); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(log, []string{"reader", "writer"}) {
		t.Fatalf("split routing = %v, want [reader writer]", log)
	}

	// MUTATION (RED): collapse the split to ONE pool ⇒ both statements land on 'solo' ⇒ the read is
	// no longer distinguishable from the write. Proves the split is load-bearing.
	var mlog []string
	solo := newRecordPool("solo", &mlog)
	mctx := ContextForRouting(routingWithPools(solo, solo, NewWriterStickyClock(StickyOptions{UseWriterAfterTransaction: boolPtr(false)})), nil)
	_, _ = Execute(mctx, "SELECT 1", nil, ReadIntent())
	_, _ = Run(mctx, "INSERT ...", nil, WriteIntent())
	if !reflect.DeepEqual(mlog, []string{"solo", "solo"}) {
		t.Fatalf("mutation log = %v, want [solo solo]", mlog)
	}
}

// ── C1: writer-sticky via injectable clock (+ RED: never-mark-sticky) ──────────

func TestWriterStickyClockExpiry(t *testing.T) {
	clock := int64(1_000_000)
	sticky := NewWriterStickyClock(StickyOptions{UseWriterAfterTransaction: boolPtr(true), WriterStickyDuration: intPtr(5000), Now: func() int64 { return clock }})
	scope := &StickyScope{}
	if sticky.IsSticky(scope) {
		t.Fatal("sticky before any mark should be false")
	}
	sticky.Mark(scope)
	clock += 100
	if !sticky.IsSticky(scope) {
		t.Fatal("in-window read should be sticky")
	}
	if sticky.IsSticky(&StickyScope{}) {
		t.Fatal("another request's scope must not be sticky after this one's commit")
	}
	clock += 6000
	if sticky.IsSticky(scope) {
		t.Fatal("after-window read should NOT be sticky")
	}

	// MUTATION (RED): a DISABLED sticky clock never sticks even in-window.
	off := NewWriterStickyClock(StickyOptions{UseWriterAfterTransaction: boolPtr(false), Now: func() int64 { return clock }})
	offScope := &StickyScope{}
	off.Mark(offScope)
	if off.IsSticky(offScope) {
		t.Fatal("disabled sticky must never stick (never-mark-sticky RED)")
	}
}

// TestWriterStickyArmedAtClockZero pins #218: a Mark() when the clock reads 0 MUST arm stickiness, so
// the read right after the commit routes to the WRITER (read-your-writes). A time.Now-based clock can
// return 0 (and rust's Instant-based SystemClock does right after process start). The old code stored
// 0 as "never marked" (a value sentinel) → the commit failed to stick and the read leaked to the
// reader replica. Revert lastWriteAtMs to `int64` + `== 0` ⇒ this goes RED. Every OTHER sticky test
// marks at a non-zero clock, so this t=0 case was previously unproven.
func TestWriterStickyArmedAtClockZero(t *testing.T) {
	var log []string
	reader := newRecordPool("reader", &log)
	writer := newRecordPool("writer", &log)
	sticky := NewWriterStickyClock(StickyOptions{UseWriterAfterTransaction: boolPtr(true), WriterStickyDuration: intPtr(5000), Now: func() int64 { return 0 }})
	ctx := ContextForRouting(routingWithPools(reader, writer, sticky), nil)
	if sticky.IsSticky(ctx.sticky) {
		t.Fatal("before any mark, sticky must be false even at t=0 (absence, not the value 0)")
	}
	// A commit at clock t=0 arms the sticky clock.
	sticky.Mark(ctx.sticky)
	_, _ = Execute(ctx, "SELECT 1", nil, ReadIntent())
	if got := log[len(log)-1]; got != "writer" {
		t.Fatalf("read right after a t=0 commit = %v, want writer (read-your-writes)", got)
	}
}

// @verifies FR-307
func TestWriterStickyRoutesReadToWriter(t *testing.T) {
	var log []string
	clock := int64(1_000_000)
	reader := newRecordPool("reader", &log)
	writer := newRecordPool("writer", &log)
	sticky := NewWriterStickyClock(StickyOptions{UseWriterAfterTransaction: boolPtr(true), WriterStickyDuration: intPtr(5000), Now: func() int64 { return clock }})
	ctx := ContextForRouting(routingWithPools(reader, writer, sticky), nil)

	// Before any write → reader.
	_, _ = Execute(ctx, "SELECT 1", nil, ReadIntent())
	if log[len(log)-1] != "reader" {
		t.Fatalf("pre-write read = %v, want reader", log[len(log)-1])
	}
	// Arm the clock (a commit would call this in the real tx path).
	sticky.Mark(ctx.sticky)
	clock += 100
	_, _ = Execute(ctx, "SELECT 1", nil, ReadIntent())
	if log[len(log)-1] != "writer" {
		t.Fatalf("in-window read = %v, want writer (read-your-writes)", log[len(log)-1])
	}
	// The same read from ANOTHER request (its own ctx over the same routing) stays on the reader.
	_, _ = Execute(ContextForRouting(routingWithPools(reader, writer, sticky), nil), "SELECT 1", nil, ReadIntent())
	if log[len(log)-1] != "reader" {
		t.Fatalf("another request's in-window read = %v, want reader (sticky is per request)", log[len(log)-1])
	}
	clock += 6000
	_, _ = Execute(ctx, "SELECT 1", nil, ReadIntent())
	if log[len(log)-1] != "reader" {
		t.Fatalf("after-window read = %v, want reader", log[len(log)-1])
	}
}

// ── C1: withWriter (+ RED: outside-scope read hits reader) ─────────────────────

// @verifies FR-507
func TestWithWriterScope(t *testing.T) {
	var log []string
	reader := newRecordPool("reader", &log)
	writer := newRecordPool("writer", &log)
	ctx := ContextForRouting(routingWithPools(reader, writer, NewWriterStickyClock(StickyOptions{UseWriterAfterTransaction: boolPtr(false)})), nil)

	// A read in the writer scope → writer.
	wctx := ctx.WithWriter()
	_, _ = Execute(wctx, "SELECT 1", nil, ReadIntent())
	if log[len(log)-1] != "writer" {
		t.Fatalf("withWriter read = %v, want writer", log[len(log)-1])
	}
	// A write inside withWriter is REJECTED (read-only) — v1 parity.
	if _, err := RunGuarded(wctx, "INSERT ...", nil, "INSERT", "X"); err == nil {
		t.Fatal("write in withWriter scope must be rejected (read-only)")
	} else if f, ok := err.(*SqlFailure); !ok || f.Kind != "write_in_read_only_context" {
		t.Fatalf("withWriter write rejection = %v, want write_in_read_only_context", err)
	}

	// MUTATION (RED): the SAME read OUTSIDE the withWriter scope → reader (proves withWriter diverts).
	// Fresh pools so the log is unambiguous; the ONLY difference from the green path is the missing
	// WithWriter() derivation.
	var mlog []string
	mreader := newRecordPool("reader", &mlog)
	mwriter := newRecordPool("writer", &mlog)
	mctx := ContextForRouting(routingWithPools(mreader, mwriter, NewWriterStickyClock(StickyOptions{UseWriterAfterTransaction: boolPtr(false)})), nil)
	_, _ = Execute(mctx, "SELECT 1", nil, ReadIntent()) // mctx, NOT mctx.WithWriter()
	if !reflect.DeepEqual(mlog, []string{"reader"}) {
		t.Fatalf("outside-scope read = %v, want [reader] (withWriter divert was load-bearing)", mlog)
	}
}

// ── C2: named-DB routing (+ RED: ignore-intent.DB) ─────────────────────────────

func TestNamedDBRouting(t *testing.T) {
	var log []string
	aPool := newRecordPool("A", &log)
	bPool := newRecordPool("B", &log)
	reg := NewConnectionRegistry(map[string]ReaderWriterPools{
		"default": SinglePoolPair(aPool),
		"B":       SinglePoolPair(bPool),
	})
	ctx := ContextForRouting(RoutingConfig{Registry: reg, Sticky: NewWriterStickyClock(StickyOptions{UseWriterAfterTransaction: boolPtr(false)})}, nil)

	_, _ = Execute(ctx, "SELECT 42", nil, StatementIntent{Write: false})         // untagged → A (default)
	_, _ = Execute(ctx, "SELECT 7", nil, StatementIntent{Write: false, DB: "B"}) // tagged → B
	if !reflect.DeepEqual(log, []string{"A", "B"}) {
		t.Fatalf("named routing = %v, want [A B]", log)
	}

	// MUTATION (RED): if routing IGNORED intent.DB, the "B"-tagged read would land on the default (A)
	// pool — the log would read [A A], not [A B]. Model the mutation by resolving with DB:"" (the
	// "tag ignored" case) and confirm it hits A, not B.
	var mlog []string
	mA := newRecordPool("A", &mlog)
	mB := newRecordPool("B", &mlog)
	mreg := NewConnectionRegistry(map[string]ReaderWriterPools{"default": SinglePoolPair(mA), "B": SinglePoolPair(mB)})
	mctx := ContextForRouting(RoutingConfig{Registry: mreg, Sticky: NewWriterStickyClock(StickyOptions{UseWriterAfterTransaction: boolPtr(false)})}, nil)
	_, _ = Execute(mctx, "SELECT 7", nil, StatementIntent{Write: false}) // DB:"" ⇒ tag ignored ⇒ A
	if !reflect.DeepEqual(mlog, []string{"A"}) {
		t.Fatalf("ignore-tag mutation = %v, want [A] (routing IS reading intent.DB)", mlog)
	}
}

// C2, the TRANSACTION half of named-DB routing (#215): WHICH db a transaction opens on is the ctx's
// answer ([ExecutionContext.WithConnectionName]), not the caller's. A statement carries its db in its
// own [StatementIntent]; a transaction has no statement to carry it — and the covered plane's boundary
// ([WithAmbientTransaction]) takes no connection name — so the name rides on the ctx and
// [ExecutionContext.acquireTxConnection] resolves the WRITER pool of THAT db.
//
// This is the OFFLINE twin of TestPhaseCRoutingTxPinPrecedenceLive: the live one proves it against a
// real PG (A) + MySQL (B) pair, this one proves it in the default `go test ./...`, where no
// environment gate can hide it.
func TestNamedDBTransactionOpensOnThatDBsWriter(t *testing.T) {
	newCtx := func(log *[]string) (*ExecutionContext, *recordPool, *recordPool) {
		a := newRecordPool("A", log)
		b := newRecordPool("B", log)
		reg := NewConnectionRegistry(map[string]ReaderWriterPools{"default": SinglePoolPair(a), "B": SinglePoolPair(b)})
		return ContextForRouting(RoutingConfig{Registry: reg, Sticky: NewWriterStickyClock(StickyOptions{UseWriterAfterTransaction: boolPtr(false)})}, nil), a, b
	}
	// One read inside the boundary, so the transcript also shows the tx PIN winning over routing.
	body := func(txCtx *ExecutionContext) (int, error) {
		_, err := Execute(txCtx, "SELECT 1", nil, StatementIntent{Write: false})
		return 0, err
	}

	var log []string
	ctx, a, b := newCtx(&log)
	if _, err := Transaction(ctx.WithConnectionName("B"), "sqlite", DefaultTransactionOptions(), body); err != nil {
		t.Fatal(err)
	}
	// ONE acquire, from B — and nothing more, because every statement of the body of the tx's own database (an unnamed one, or one naming that database) resolved that pin.
	if !reflect.DeepEqual(log, []string{"B"}) {
		t.Fatalf("named tx acquires = %v, want [B] (the tx opens on the NAMED db's writer)", log)
	}
	// The WHOLE envelope — the seam-issued BEGIN/COMMIT included — ran on B's connection; A saw nothing.
	if !reflect.DeepEqual(b.stmts, []string{"BEGIN", "SELECT 1", "COMMIT"}) {
		t.Fatalf("B ran %v, want [BEGIN SELECT 1 COMMIT] (the whole tx on the named db)", b.stmts)
	}
	if len(a.stmts) != 0 {
		t.Fatalf("the default db ran %v, want nothing (the tx was named B)", a.stmts)
	}

	// UNNAMED (the other side of the same rule): no name ⇒ the DEFAULT connection's writer. A `[B]` here
	// would mean the name leaked from somewhere other than the ctx.
	var dlog []string
	dctx, _, _ := newCtx(&dlog)
	if _, err := Transaction(dctx, "sqlite", DefaultTransactionOptions(), body); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(dlog, []string{"A"}) {
		t.Fatalf("unnamed tx acquires = %v, want [A] (the default connection)", dlog)
	}
}

func TestUnknownNameLoudFailure(t *testing.T) {
	var log []string
	aPool := newRecordPool("A", &log)
	ctx := ContextForRouting(RoutingConfig{Registry: SingleDefaultRegistry(aPool), Sticky: NewWriterStickyClock(StickyOptions{UseWriterAfterTransaction: boolPtr(false)})}, nil)
	_, err := Execute(ctx, "SELECT 1", nil, StatementIntent{Write: false, DB: "ghost"})
	if err == nil {
		t.Fatal("unknown connection name must LOUD-fail, not silently fall back")
	}
	if got := err.Error(); !strings.Contains(got, "no connection registered under name 'ghost'") {
		t.Fatalf("loud-fail message = %q, want the unknown-name error", got)
	}
	if len(log) != 0 {
		t.Fatalf("a loud fail must NOT have acquired any pool, got %v", log)
	}
}

// ── C3: configuredPool reset-on-release (+ RED: drop session-config) ───────────

func TestConfiguredPoolSessionAndReset(t *testing.T) {
	var log []string
	base := newRecordPool("base", &log)
	cfg := ResolveConnectionConfig(ConnectionConfig{Driver: "postgres", QueryTimeout: intPtr(200), SearchPath: "app"})
	cp := ConfiguredPool(base, cfg)

	conn, err := cp.Acquire()
	if err != nil {
		t.Fatal(err)
	}
	// The session statements ran on the acquired connection at checkout, in order.
	if !reflect.DeepEqual(base.stmts, []string{"SET statement_timeout = 200", "SET search_path TO app"}) {
		t.Fatalf("session-on-checkout = %v", base.stmts)
	}
	if err := cp.Release(conn, false); err != nil {
		t.Fatal(err)
	}
	// The reset statements ran on release (so the config does not leak to the next caller).
	want := []string{"SET statement_timeout = 200", "SET search_path TO app", "RESET statement_timeout", "RESET search_path"}
	if !reflect.DeepEqual(base.stmts, want) {
		t.Fatalf("session+reset = %v, want %v", base.stmts, want)
	}

	// A destroyed release SKIPS the reset and drops the connection: it never re-enters the pool, so
	// there is nothing to reset, and a reset on an aborted-by-timeout connection would itself fail (the
	// TS / python configuredPool rule). The inner Release is called with destroy=true.
	base.stmts = nil
	base.destroyed = 0
	conn2, _ := cp.Acquire()
	_ = cp.Release(conn2, true) // destroy
	want2 := []string{"SET statement_timeout = 200", "SET search_path TO app"}
	if !reflect.DeepEqual(base.stmts, want2) {
		t.Fatalf("destroyed release must skip the reset, got %v", base.stmts)
	}
	if base.destroyed != 1 {
		t.Fatalf("destroyed release should drop the connection (inner destroy=true), destroyed=%d", base.destroyed)
	}

	// MUTATION (RED): an ALL-DEFAULT config ⇒ ConfiguredPool is a transparent passthrough (ZERO
	// session/reset statements) ⇒ dropping the session-config leaves the connection untouched.
	var plog []string
	plain := newRecordPool("plain", &plog)
	pass := ConfiguredPool(plain, ResolveConnectionConfig(ConnectionConfig{}))
	if pass != Pool(plain) {
		t.Fatal("all-default ConfiguredPool must be the SAME pool (transparent passthrough)")
	}
	c3, _ := pass.Acquire()
	_ = pass.Release(c3, false)
	if len(plain.stmts) != 0 {
		t.Fatalf("all-default config ran session statements = %v, want none (drop-session-config RED)", plain.stmts)
	}
}

// #347 — [SQLDBPool.Release] with destroy=true DROPS the physical connection instead of pooling it (the
// [Pool] contract). It used to ignore destroy and Close the *sql.Conn back into the *sql.DB pool, so a
// connection released as poisoned was handed to the next Acquire. Session state that lives only on the
// physical connection (a TEMP table) tells the two apart: one pooled connection, so the next Acquire
// gets the SAME connection unless the release dropped it.
// @verifies FR-503
func TestSQLDBPoolReleaseDestroyDropsTheConnection(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "db.sqlite"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	pool := NewSQLDBPool(db, defaultConnectTimeoutMillis)
	markerSurvives := func(destroy bool) bool {
		t.Helper()
		conn, err := pool.Acquire()
		if err != nil {
			t.Fatalf("acquire: %v", err)
		}
		if _, err := conn.Run("CREATE TEMP TABLE IF NOT EXISTS marker (x INTEGER)", nil); err != nil {
			t.Fatalf("marker: %v", err)
		}
		if err := pool.Release(conn, destroy); err != nil {
			t.Fatalf("release: %v", err)
		}
		next, err := pool.Acquire()
		if err != nil {
			t.Fatalf("re-acquire: %v", err)
		}
		defer func() { _ = pool.Release(next, false) }()
		_, err = next.Execute("SELECT x FROM temp.marker", nil)
		return err == nil
	}
	if !markerSurvives(false) {
		t.Fatal("a clean release must return the SAME connection to the pool (the marker survives)")
	}
	if markerSurvives(true) {
		t.Fatal("a destroyed release must drop the connection, but the next Acquire got it back (marker still there)")
	}
}

// ── Backward-compat: a routed single-default ctx is byte-identical to the primary-db path ──

func TestRoutedSingleDefaultBackwardCompat(t *testing.T) {
	var log []string
	solo := newRecordPool("solo", &log)
	// A single-default registry with reader==writer + disabled sticky ⇒ every intent routes to the
	// one pool (the Phase A/B single-pool behavior).
	ctx := ContextForRouting(RoutingConfig{Registry: SingleDefaultRegistry(solo), Sticky: NewWriterStickyClock(StickyOptions{UseWriterAfterTransaction: boolPtr(false)})}, nil)
	_, _ = Execute(ctx, "SELECT 1", nil, ReadIntent())
	_, _ = Run(ctx, "INSERT ...", nil, WriteIntent())
	_, _ = Execute(ctx, "SELECT 1", nil, ReadIntent())
	if !reflect.DeepEqual(log, []string{"solo", "solo", "solo"}) {
		t.Fatalf("single-default routing = %v, want all 'solo' (reader===writer)", log)
	}
	// A ctx with NO routing (ContextForDB) never consults the registry at all — InTransaction/
	// routing nil ⇒ the primary-db path.
	if ContextForDB(nil).Routing() != nil {
		t.Fatal("ContextForDB must carry NO routing (byte-identical Phase A path)")
	}
}
