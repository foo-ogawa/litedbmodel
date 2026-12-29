// Phase C (#89, go) — UNIT tests for connection routing + config (no live DB).
//
// These pin the PURE routing/config logic (the SAME contract the live tests exercise end-to-end):
//   - resolvePool's reader/writer split + withWriter + named-DB routing, each with a
//     faithful-mutation RED proof: reader→writer / ignore-intent.DB each go RED when broken.
//   - the unknown-name LOUD failure.
//
// A fake in-memory [connPool] (recordPool) records a label per Acquire and every statement run on its
// connections, so the routing SELECTION is provable without a real database — the live counterpart
// (connection_routing_livedb_test.go) proves the SAME against real PG/MySQL. The session values of a
// connection (charset, queryTimeout) are set when the driver makes it, not by the pool.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// ── A fake recording pool (the go analogue of the TS recordingPool) ────────────

// recordConn is an in-memory owned connection: Execute returns a fixed row, Run is a no-op; it
// records every statement run on it.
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
// and the ordered statement stream. It is a genuine
// [connPool] — no real DB.
type recordPool struct {
	label     string
	acquires  *[]string // ordered label stream across all pools sharing this slice
	stmts     []string  // statements run on acquired connections
	acquireN  int
	releaseN  int
	destroyed int
}

func newRecordPool(label string, acquires *[]string) *recordPool {
	return &recordPool{label: label, acquires: acquires}
}

func (p *recordPool) Acquire() (poolConn, error) {
	p.acquireN++
	*p.acquires = append(*p.acquires, p.label)
	return &recordConn{stmts: &p.stmts}, nil
}

func (p *recordPool) Release(_ poolConn, destroy bool) error {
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
var defaultConnectTimeoutMillis = resolveConnectionConfig(ConnectionConfig{}).ConnectTimeoutMillis

// @verifies CONF-8, CONF-11
func TestResolveConnectionConfigDefaults(t *testing.T) {
	r := resolveConnectionConfig(ConnectionConfig{})
	if r.Driver != "postgres" || r.QueryTimeout != 0 || r.KeepAlive != false || r.MinPool != 0 || r.MaxPool != 10 || r.KeepAliveInitialDelayMillis != 10000 {
		t.Fatalf("defaults wrong: %+v", r)
	}
	if r.ConnectTimeoutMillis != 30000 || r.IdleTimeoutMillis != 10000 {
		t.Fatalf("timeout defaults wrong: connectTimeoutMillis=%d idleTimeoutMillis=%d, want 30000/10000", r.ConnectTimeoutMillis, r.IdleTimeoutMillis)
	}
	// Explicit 0 maxPool is honored (a *int of &0 is not "unset").
	if got := resolveConnectionConfig(ConnectionConfig{MaxPool: intPtr(0)}).MaxPool; got != 0 {
		t.Fatalf("explicit maxPool=0 not honored: %d", got)
	}
	// Explicit timeouts replace the defaults.
	set := resolveConnectionConfig(ConnectionConfig{ConnectTimeoutMillis: intPtr(1500), IdleTimeoutMillis: intPtr(250)})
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
// @verifies CONF-8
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
		cfg := resolveConnectionConfig(ConnectionConfig{Driver: driver, Host: "127.0.0.1",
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
// @verifies CONF-8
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
				c := resolveConnectionConfig(ConnectionConfig{Driver: driver, Host: "127.0.0.1", Port: 1,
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
// @verifies CONF-1
func TestPgConnConfigKeepsConfiguredValues(t *testing.T) {
	user, password, database := "u@s:e/r", "p/a#s?s%41@:w", "d#b?x"
	c := resolveConnectionConfig(ConnectionConfig{Driver: "postgres", Host: "127.0.0.1", Port: 5433,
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

// The pgx config follows PGSSLMODE: without it there is no TLS; with `require`, there is no way to the server
// without TLS.
// @verifies CONF-5
func TestPgConnConfigFollowsPGSSLMODE(t *testing.T) {
	c := resolveConnectionConfig(ConnectionConfig{Driver: "postgres", Host: "127.0.0.1", Port: 5433,
		User: "u", Password: "p", Database: "d"})
	t.Setenv("PGSSLMODE", "")
	connConfig, err := pgConnConfig(c)
	if err != nil {
		t.Fatal(err)
	}
	if connConfig.TLSConfig != nil || len(connConfig.Fallbacks) != 0 {
		t.Fatalf("TLS or a fallback without PGSSLMODE (DSN %s)", pgDSN(c))
	}
	t.Setenv("PGSSLMODE", "require")
	connConfig, err = pgConnConfig(c)
	if err != nil {
		t.Fatal(err)
	}
	if connConfig.TLSConfig == nil {
		t.Fatalf("no TLS with PGSSLMODE=require (DSN %s)", pgDSN(c))
	}
	for _, fallback := range connConfig.Fallbacks {
		if fallback.TLSConfig == nil {
			t.Fatalf("a fallback without TLS with PGSSLMODE=require: %s:%d", fallback.Host, fallback.Port)
		}
	}
}

// ── C1: reader/writer split (+ RED: reader→writer) ─────────────────────────────

func routingWithPools(reader, writer connPool) RoutingConfig {
	reg, _ := registryFromDefault(readerWriterPools{Reader: reader, Writer: writer}).Build()
	return RoutingConfig{registry: reg}
}

// @verifies RW-1-01
func TestReaderWriterSplitRouting(t *testing.T) {
	var log []string
	reader := newRecordPool("reader", &log)
	writer := newRecordPool("writer", &log)
	ctx := testCtxRouting(routingWithPools(reader, writer), nil)

	if _, err := seamExecute(ctx, "SELECT 1", nil, readIntent()); err != nil {
		t.Fatal(err)
	}
	if _, err := seamRun(ctx, "INSERT ...", nil, writeIntent()); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(log, []string{"reader", "writer"}) {
		t.Fatalf("split routing = %v, want [reader writer]", log)
	}

	// MUTATION (RED): collapse the split to ONE pool ⇒ both statements land on 'solo' ⇒ the read is
	// no longer distinguishable from the write. Proves the split is load-bearing.
	var mlog []string
	solo := newRecordPool("solo", &mlog)
	mctx := testCtxRouting(routingWithPools(solo, solo), nil)
	_, _ = seamExecute(mctx, "SELECT 1", nil, readIntent())
	_, _ = seamRun(mctx, "INSERT ...", nil, writeIntent())
	if !reflect.DeepEqual(mlog, []string{"solo"}) {
		t.Fatalf("mutation log = %v, want [solo] (one connection serves both statements)", mlog)
	}
}

// ── C1: withWriter (+ RED: outside-scope read hits reader) ─────────────────────

// @verifies RW-3, RW-3-01
func TestWithWriterScope(t *testing.T) {
	var log []string
	reader := newRecordPool("reader", &log)
	writer := newRecordPool("writer", &log)
	ctx := testCtxRouting(routingWithPools(reader, writer), nil)

	// A read in the writer scope → writer.
	wctx := ctx.WithWriter()
	_, _ = seamExecute(wctx, "SELECT 1", nil, readIntent())
	if log[len(log)-1] != "writer" {
		t.Fatalf("withWriter read = %v, want writer", log[len(log)-1])
	}
	// A write inside withWriter is REJECTED (read-only) — v1 parity.
	if _, err := seamRunGuarded(wctx, "INSERT ...", nil, "INSERT", "X"); err == nil {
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
	mctx := testCtxRouting(routingWithPools(mreader, mwriter), nil)
	_, _ = seamExecute(mctx, "SELECT 1", nil, readIntent()) // mctx, NOT mctx.WithWriter()
	if !reflect.DeepEqual(mlog, []string{"reader"}) {
		t.Fatalf("outside-scope read = %v, want [reader] (withWriter divert was load-bearing)", mlog)
	}
}

// @verifies RW-3, MDB-1
func TestWithWriterOfOneDatabaseLeavesTheReadsOfAnotherOnItsReader(t *testing.T) {
	var log []string
	reg := newConnectionRegistry(map[string]readerWriterPools{
		defaultConnection: readerWriterPair(newRecordPool("A-reader", &log), newRecordPool("A-writer", &log)),
		"B":               readerWriterPair(newRecordPool("B-reader", &log), newRecordPool("B-writer", &log)),
	})
	reads := func(ctx *ExecutionContext) []string {
		log = nil
		_, _ = seamExecute(ctx, "SELECT 1", nil, readIntent())
		_, _ = seamExecute(ctx, "SELECT 1", nil, statementIntent{DB: "B"})
		return log
	}
	// No db: the default database only.
	if got := reads(testCtxRouting(RoutingConfig{registry: reg}, nil).WithWriter()); !reflect.DeepEqual(got, []string{"A-writer", "B-reader"}) {
		t.Fatalf("WithWriter() reads = %v, want [A-writer B-reader]", got)
	}
	if got := reads(testCtxRouting(RoutingConfig{registry: reg}, nil).withWriterOf("B")); !reflect.DeepEqual(got, []string{"A-reader", "B-writer"}) {
		t.Fatalf("withWriterOf(B) reads = %v, want [A-reader B-writer]", got)
	}
}

// ── C2: named-DB routing (+ RED: ignore-intent.DB) ─────────────────────────────

// @verifies GEN-6-01
func TestNamedDBRouting(t *testing.T) {
	var log []string
	aPool := newRecordPool("A", &log)
	bPool := newRecordPool("B", &log)
	reg := newConnectionRegistry(map[string]readerWriterPools{
		"default": singlePoolPair(aPool),
		"B":       singlePoolPair(bPool),
	})
	ctx := testCtxRouting(RoutingConfig{registry: reg}, nil)

	_, _ = seamExecute(ctx, "SELECT 42", nil, statementIntent{Write: false})         // untagged → A (default)
	_, _ = seamExecute(ctx, "SELECT 7", nil, statementIntent{Write: false, DB: "B"}) // tagged → B
	if !reflect.DeepEqual(log, []string{"A", "B"}) {
		t.Fatalf("named routing = %v, want [A B]", log)
	}

	// MUTATION (RED): if routing IGNORED intent.DB, the "B"-tagged read would land on the default (A)
	// pool — the log would read [A A], not [A B]. Model the mutation by resolving with DB:"" (the
	// "tag ignored" case) and confirm it hits A, not B.
	var mlog []string
	mA := newRecordPool("A", &mlog)
	mB := newRecordPool("B", &mlog)
	mreg := newConnectionRegistry(map[string]readerWriterPools{"default": singlePoolPair(mA), "B": singlePoolPair(mB)})
	mctx := testCtxRouting(RoutingConfig{registry: mreg}, nil)
	_, _ = seamExecute(mctx, "SELECT 7", nil, statementIntent{Write: false}) // DB:"" ⇒ tag ignored ⇒ A
	if !reflect.DeepEqual(mlog, []string{"A"}) {
		t.Fatalf("ignore-tag mutation = %v, want [A] (routing IS reading intent.DB)", mlog)
	}
}

// C2, the TRANSACTION half of named-DB routing (#215): WHICH db a transaction opens on is the ctx's
// answer ([ExecutionContext.WithConnectionName]), not the caller's. A statement carries its db in its
// own [statementIntent]; a transaction has no statement to carry it — and the covered plane's boundary
// ([WithAmbientTransaction]) takes no connection name — so the name rides on the ctx and
// [ExecutionContext.acquireTxConnection] resolves the WRITER pool of THAT db.
//
// This is the OFFLINE twin of TestPhaseCRoutingTxPinPrecedenceLive_mysql: the live one proves it against a
// real PG (A) + MySQL (B) pair, this one proves it in the default `go test ./...`, where no
// environment gate can hide it.
// @verifies GEN-6-01
func TestNamedDBTransactionOpensOnThatDBsWriter(t *testing.T) {
	newCtx := func(log *[]string) (*ExecutionContext, *recordPool, *recordPool) {
		a := newRecordPool("A", log)
		b := newRecordPool("B", log)
		reg := newConnectionRegistry(map[string]readerWriterPools{"default": singlePoolPair(a), "B": singlePoolPair(b)})
		return testCtxRouting(RoutingConfig{registry: reg}, nil), a, b
	}
	// One read inside the boundary, so the transcript also shows the tx PIN winning over routing.
	body := func(txCtx *ExecutionContext) (int, error) {
		_, err := seamExecute(txCtx, "SELECT 1", nil, statementIntent{Write: false})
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

// @verifies GEN-6, GEN-6-1
func TestUnknownNameLoudFailure(t *testing.T) {
	var log []string
	aPool := newRecordPool("A", &log)
	ctx := testCtxRouting(RoutingConfig{registry: singleDefaultRegistry(aPool)}, nil)
	_, err := seamExecute(ctx, "SELECT 1", nil, statementIntent{Write: false, DB: "ghost"})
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

// #347 — [SQLDBPool.Release] with destroy=true DROPS the physical connection instead of pooling it (the
// [connPool] contract). It used to ignore destroy and Close the *sql.Conn back into the *sql.DB pool, so a
// connection released as poisoned was handed to the next Acquire. Session state that lives only on the
// physical connection (a TEMP table) tells the two apart: one pooled connection, so the next Acquire
// gets the SAME connection unless the release dropped it.
// @verifies TX-4-01, FR-040-01
func TestSQLDBPoolReleaseDestroyDropsTheConnection_sqlite(t *testing.T) {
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

// @verifies RW-1-01
func TestRoutedSingleDefaultBackwardCompat(t *testing.T) {
	var log []string
	solo := newRecordPool("solo", &log)
	// A single-default registry with reader==writer ⇒ every intent routes to the
	// one pool (the Phase A/B single-pool behavior).
	ctx := testCtxRouting(RoutingConfig{registry: singleDefaultRegistry(solo)}, nil)
	_, _ = seamExecute(ctx, "SELECT 1", nil, readIntent())
	_, _ = seamRun(ctx, "INSERT ...", nil, writeIntent())
	_, _ = seamExecute(ctx, "SELECT 1", nil, readIntent())
	if !reflect.DeepEqual(log, []string{"solo"}) {
		t.Fatalf("single-default routing = %v, want [solo] (reader===writer, one connection)", log)
	}
	// A ctx with NO routing (contextForDB) never consults the registry at all — InTransaction/
	// routing nil ⇒ the primary-db path.
	if testCtxDB(nil).routing != nil {
		t.Fatal("ContextForDB must carry NO routing (byte-identical Phase A path)")
	}
}

// ── Connection scope (WithRequestScope): one connection per pool, the writer once used, returned by Close ──

// countingConnPool records acquires and releases on its connections.
type countingConnPool struct {
	acquired  int
	released  int
	destroyed int
	log       *[]string
}

func (p *countingConnPool) Acquire() (poolConn, error) {
	p.acquired++
	return &recordConn{stmts: p.log}, nil
}

func (p *countingConnPool) Release(_ poolConn, destroy bool) error {
	p.released++
	if destroy {
		p.destroyed++
	}
	return nil
}

// @verifies RW-2
func TestConnectionScopeUsesOneConnectionPerPoolAndWriterAfterWrite(t *testing.T) {
	var rlog, wlog []string
	reader := &countingConnPool{log: &rlog}
	writer := &countingConnPool{log: &wlog}
	root := contextForRouting(routingWithPools(reader, writer), nil)
	ctx := root.withScope()

	for i := 0; i < 3; i++ {
		if _, err := seamExecute(ctx, "SELECT 1", nil, readIntent()); err != nil {
			t.Fatal(err)
		}
	}
	if reader.acquired != 1 || writer.acquired != 0 {
		t.Fatalf("reads: reader acquired %d, writer acquired %d, want 1 and 0", reader.acquired, writer.acquired)
	}
	// A transaction takes the ONE writer connection; later reads of the scope stay on it.
	if _, err := withTransaction(ctx, func(tx *ExecutionContext) (int, error) { return 0, nil }); err != nil {
		t.Fatal(err)
	}
	if _, err := seamExecute(ctx, "SELECT 2", nil, readIntent()); err != nil {
		t.Fatal(err)
	}
	if _, err := withTransaction(ctx, func(tx *ExecutionContext) (int, error) { return 0, nil }); err != nil {
		t.Fatal(err)
	}
	if reader.acquired != 1 || writer.acquired != 1 {
		t.Fatalf("after writes: reader acquired %d, writer acquired %d, want 1 and 1", reader.acquired, writer.acquired)
	}
	if len(rlog) != 3 || !reflect.DeepEqual(wlog[:3], []string{"BEGIN", "COMMIT", "SELECT 2"}) {
		t.Fatalf("statements: reader=%v writer=%v", rlog, wlog)
	}
	if reader.released != 0 || writer.released != 0 {
		t.Fatalf("connections returned before Close: reader %d, writer %d", reader.released, writer.released)
	}
	if err := ctx.closeScope(); err != nil {
		t.Fatal(err)
	}
	if err := ctx.closeScope(); err != nil {
		t.Fatal(err)
	}
	if reader.released != 1 || writer.released != 1 || reader.destroyed+writer.destroyed != 0 {
		t.Fatalf("after Close: reader released %d, writer released %d, destroyed %d, want 1, 1, 0",
			reader.released, writer.released, reader.destroyed+writer.destroyed)
	}
	// After Close a statement takes a connection of its own, from the writer the scope had used.
	_, _ = seamExecute(ctx, "SELECT 3", nil, readIntent())
	if writer.acquired != 2 || writer.released != 2 {
		t.Fatalf("a statement after Close: writer acquired %d released %d, want 2 and 2", writer.acquired, writer.released)
	}
}

// Outside a transaction a raw write goes to the writer, and the scope's reads after it go to the writer too.
// @verifies TX-9-1
func TestAReadAfterARawWriteOutsideATransactionGoesToTheWriter(t *testing.T) {
	var log []string
	reader := newRecordPool("reader", &log)
	writer := newRecordPool("writer", &log)
	ctx := testCtxRouting(routingWithPools(reader, writer), nil)

	for _, sql := range []string{"SELECT name FROM t", "UPDATE t SET name = 'a'", "SELECT name FROM t"} {
		if _, err := RawExecute(ctx, sql, nil, RawExecuteOptions{}); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	if want := []string{"SELECT name FROM t"}; !reflect.DeepEqual(reader.stmts, want) {
		t.Fatalf("reader ran %v, want %v", reader.stmts, want)
	}
	if want := []string{"UPDATE t SET name = 'a'", "SELECT name FROM t"}; !reflect.DeepEqual(writer.stmts, want) {
		t.Fatalf("writer ran %v, want %v", writer.stmts, want)
	}
}

// Outside a transaction a DDL statement goes to the writer, and the scope's reads after it go to the writer too.
// @verifies TX-9-1
func TestADDLStatementOutsideATransactionGoesToTheWriter(t *testing.T) {
	var log []string
	reader := newRecordPool("reader", &log)
	writer := newRecordPool("writer", &log)
	ctx := testCtxRouting(routingWithPools(reader, writer), nil)

	for _, sql := range []string{"SELECT name FROM t", "CREATE TABLE u (id INTEGER)", "SELECT name FROM t"} {
		if _, err := RawExecute(ctx, sql, nil, RawExecuteOptions{}); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	if want := []string{"SELECT name FROM t"}; !reflect.DeepEqual(reader.stmts, want) {
		t.Fatalf("reader ran %v, want %v", reader.stmts, want)
	}
	if want := []string{"CREATE TABLE u (id INTEGER)", "SELECT name FROM t"}; !reflect.DeepEqual(writer.stmts, want) {
		t.Fatalf("writer ran %v, want %v", writer.stmts, want)
	}
}

// SQL on a context that begun no connection scope fails with SqlOutsideScopeError and takes no connection.
// @verifies REQ-1-01
func TestSqlOutsideScopeIsAnError(t *testing.T) {
	var log []string
	reader := &countingConnPool{log: &log}
	writer := &countingConnPool{log: &log}
	ctx := contextForRouting(routingWithPools(reader, writer), nil)
	_, err := seamExecute(ctx, "SELECT 1", nil, readIntent())
	var outside SqlOutsideScopeError
	if !errors.As(err, &outside) {
		t.Fatalf("a read outside a scope: %v, want SqlOutsideScopeError", err)
	}
	if !strings.Contains(err.Error(), "Middleware.Run") {
		t.Fatalf("the message must name the line to add: %v", err)
	}
	if reader.acquired+writer.acquired != 0 {
		t.Fatalf("a connection was taken outside a scope")
	}
	// A transaction is a scope of its own.
	if _, err := withTransaction(ctx, func(tx *ExecutionContext) (int, error) { return 0, nil }); err != nil {
		t.Fatalf("a transaction outside a scope: %v", err)
	}
	if writer.acquired != 1 || writer.released != 1 {
		t.Fatalf("the transaction scope: writer acquired %d released %d, want 1 and 1", writer.acquired, writer.released)
	}
}

// statementsOutsideTheTransactionWait: a statement of the request outside its transaction (its ctx is not the one the
// transaction gives) waits for the end, and is no part of it. config has a Timeout of one second.
func statementsOutsideTheTransactionWait(t *testing.T, config DBConfig) {
	t.Helper()
	one := 1
	config.Timeout = &one
	withDBModelConfig(t, config, func(ctx context.Context) {
		run := func(ctx context.Context, sql string) error {
			_, err := RunSQL(ctx, sql, nil, nil)
			return err
		}
		must := func(sql string) {
			t.Helper()
			if err := run(ctx, sql); err != nil {
				t.Fatalf("%s: %v", sql, err)
			}
		}
		count := func(ctx context.Context) int64 {
			rows, err := executeSQL(ctx, "SELECT COUNT(*) AS n FROM go_outside_tx", nil, "", "", 0, 0, nil)
			if err != nil {
				t.Error(err)
				return -1
			}
			return rowInt(t, rows[0], "n")
		}
		must("DROP TABLE IF EXISTS go_outside_tx")
		must("CREATE TABLE go_outside_tx (id INT PRIMARY KEY)")
		defer must("DROP TABLE go_outside_tx")

		boom := errors.New("roll back")
		read, written := make(chan int64, 1), make(chan error, 1)
		err := WithAmbientTransaction(ctx, func(txCtx context.Context) error {
			if err := run(txCtx, "INSERT INTO go_outside_tx VALUES (1)"); err != nil {
				return err
			}
			go func() { read <- count(ctx) }()
			time.Sleep(30 * time.Millisecond) // the read waits before the write does
			go func() { written <- run(ctx, "INSERT INTO go_outside_tx VALUES (2)") }()
			time.Sleep(30 * time.Millisecond)
			if len(read)+len(written) != 0 {
				t.Error("a statement outside the transaction ran before its end")
			}
			if got := count(txCtx); got != 1 {
				t.Errorf("the transaction sees %d rows, want its own", got)
			}
			return boom
		})
		if !errors.Is(err, boom) {
			t.Fatalf("transaction error = %v, want the body's error", err)
		}
		if got := <-read; got != 0 {
			t.Errorf("the read outside the transaction saw %d rows that were never committed", got)
		}
		if err := <-written; err != nil {
			t.Errorf("the write outside the transaction: %v", err)
		}
		if got := count(ctx); got != 1 {
			t.Errorf("after ROLLBACK %d rows, want the one written outside the transaction", got)
		}

		// In the function itself the wait has no end to come to: it is given up, and the failure says what to pass.
		err = WithAmbientTransaction(ctx, func(txCtx context.Context) error {
			const says = "takes the ctx its function is given"
			started := time.Now()
			if err := run(ctx, "INSERT INTO go_outside_tx VALUES (3)"); err == nil || !strings.Contains(err.Error(), says) {
				t.Errorf("a statement with the outer ctx: %v, want the wait to be given up", err)
			}
			if waited := time.Since(started); waited < time.Second {
				t.Errorf("the wait was given up after %v, want the Timeout", waited)
			}
			soon, cancel := context.WithTimeout(ctx, 20*time.Millisecond)
			defer cancel()
			if err := run(soon, "INSERT INTO go_outside_tx VALUES (4)"); !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), says) {
				t.Errorf("a statement whose ctx ends: %v, want the wait to end with it", err)
			}
			return run(txCtx, "INSERT INTO go_outside_tx VALUES (5)")
		})
		if err != nil {
			t.Fatal(err)
		}
		if got := count(ctx); got != 2 {
			t.Errorf("%d rows, want 2: the transaction goes on after the failures", got)
		}
	})
}

// A db the caller gives has no setting of the wait: it is the default.
// @verifies REQ-2, CONF-8
func TestTheWaitOfADbTheCallerGivesIsTheDefault(t *testing.T) {
	db := seedSeed(t)
	defer db.Close()
	ctx := contextForDB(db).withScope()
	defer ctx.closeScope()
	e, ok, err := ctx.scope.acquire(connSource{ctx: ctx}, true)
	if !ok || err != nil {
		t.Fatal(ok, err)
	}
	defer ctx.scope.endTx(e, false)
	if e.wait != 30*time.Second {
		t.Fatalf("wait = %v, want 30s", e.wait)
	}
}

// @verifies REQ-2, TX-1, FR-005-04
func TestStatementsOutsideTheTransactionWait_sqlite(t *testing.T) {
	statementsOutsideTheTransactionWait(t, DBConfig{Driver: "sqlite", Database: filepath.Join(t.TempDir(), "tx.db")})
}

// ── The README's first example: DBModel.SetConfig at startup, generated functions called with r.Context() ──

// dbModelHTTPFixture configures the process with DBModel.SetConfig over a sqlite file and returns the
// number of connections in use.
func dbModelHTTPFixture(t *testing.T) func() int {
	t.Helper()
	path := filepath.Join(t.TempDir(), "http.db")
	seed, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)`, `INSERT INTO t VALUES (1, 'a')`} {
		if _, err := seed.Exec(s); err != nil {
			t.Fatal(err)
		}
	}
	_ = seed.Close()
	if err := DBModel.SetConfig(DBConfig{Driver: "sqlite", Database: path}, DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = CloseAllPools() })
	return func() int {
		dbModelMu.RLock()
		defer dbModelMu.RUnlock()
		pair, _ := dbModelCur.routing.registry.PairFor("")
		return pair.Reader.(*SQLDBPool).db.Stats().InUse
	}
}

func countRows(ctx context.Context) (int, error) {
	out, err := execPayload(ctx, sqlPayload(nil, "SELECT COUNT(*) AS n FROM t", false))
	if err != nil {
		return 0, err
	}
	return int(out.Items[0].Get("n").AsInt()), nil
}

func insertRow(ctx context.Context, id int64) error {
	_, err := execPayload(ctx, sqlPayload([]wire.WireValue{wire.WireInt(id)}, "INSERT INTO t (id, v) VALUES (?, 'x')", true))
	return err
}

func waitInUse(t *testing.T, inUse func() int, want int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for inUse() != want {
		if time.Now().After(deadline) {
			t.Fatalf("connections in use = %d, want %d", inUse(), want)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// One request: reads (also from goroutines) and a transaction all run on the same one connection, and it
// returns once the response has been served. The handler only calls the functions with r.Context().
// @verifies REQ-2-01, FR-006-01, FR-005-01
func TestHTTPRequestUsesOneConnectionAndReturnsItAfterTheResponse_sqlite(t *testing.T) {
	inUse := dbModelHTTPFixture(t)
	maxInUse := 0
	var mu sync.Mutex
	note := func() {
		mu.Lock()
		if n := inUse(); n > maxInUse {
			maxInUse = n
		}
		mu.Unlock()
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := countRows(r.Context()); err != nil {
			t.Error(err)
		}
		var wg sync.WaitGroup
		for i := 0; i < 8; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if _, err := countRows(r.Context()); err != nil {
					t.Error(err)
				}
				note()
			}()
		}
		wg.Wait()
		err := DBModel.Transaction(r.Context(), func(txCtx context.Context) error {
			note()
			return insertRow(txCtx, 2)
		})
		if err != nil {
			t.Error(err)
		}
		note()
		fmt.Fprint(w, "ok")
	}))
	defer srv.Close()
	resp, err := http.Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if maxInUse != 1 {
		t.Fatalf("one request used up to %d connections, want 1", maxInUse)
	}
	waitInUse(t, inUse, 0)
}

// Two requests at once run on two connections; one request's ROLLBACK does not touch the other.
// @verifies REQ-2-01, FR-006-03
func TestHTTPConcurrentRequestsUseSeparateConnections_sqlite(t *testing.T) {
	inUse := dbModelHTTPFixture(t)
	aWrote, bRead := make(chan struct{}), make(chan struct{})
	var bSawTwoConnections atomic.Bool
	boom := errors.New("roll back")
	mux := http.NewServeMux()
	mux.HandleFunc("/a", func(w http.ResponseWriter, r *http.Request) {
		err := DBModel.Transaction(r.Context(), func(txCtx context.Context) error {
			if e := insertRow(txCtx, 2); e != nil {
				return e
			}
			close(aWrote)
			select {
			case <-bRead:
			case <-time.After(3 * time.Second):
			}
			return boom
		})
		if !errors.Is(err, boom) {
			t.Errorf("request a: %v", err)
		}
	})
	mux.HandleFunc("/b", func(w http.ResponseWriter, r *http.Request) {
		<-aWrote
		err := DBModel.Transaction(r.Context(), func(txCtx context.Context) error {
			n, e := countRows(txCtx)
			if e != nil {
				return e
			}
			if n != 1 {
				t.Errorf("request b saw %d rows while a's write was uncommitted, want 1", n)
			}
			bSawTwoConnections.Store(inUse() == 2)
			close(bRead)
			return nil
		})
		if err != nil {
			t.Errorf("request b: %v", err)
		}
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	var wg sync.WaitGroup
	for _, p := range []string{"/a", "/b"} {
		wg.Add(1)
		go func(p string) {
			defer wg.Done()
			if resp, err := http.Get(srv.URL + p); err == nil {
				_ = resp.Body.Close()
			}
		}(p)
	}
	wg.Wait()
	if !bSawTwoConnections.Load() {
		t.Fatal("the two requests did not run on two connections at once")
	}
	waitInUse(t, inUse, 0)
	if n, err := withBatchScope(countRows); err != nil || n != 1 {
		t.Fatalf("a's ROLLBACK must undo only a's write: %d rows (err %v), want 1", n, err)
	}
}

// withBatchScope runs fn inside a Middleware.Run scope.
func withBatchScope(fn func(ctx context.Context) (int, error)) (n int, err error) {
	err = Middleware.Run(context.Background(), func(ctx context.Context) error {
		n, err = fn(ctx)
		return err
	})
	return n, err
}

// The client goes away in the middle of a transaction: the transaction and the statements after it still
// run to the end, and the connection returns afterwards.
// @verifies REQ-2-01, FR-005-05
func TestHTTPClientDisconnectMidRequestStillReturnsTheConnection_sqlite(t *testing.T) {
	inUse := dbModelHTTPFixture(t)
	started := make(chan struct{})
	result := make(chan error, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		err := DBModel.Transaction(r.Context(), func(txCtx context.Context) error {
			if e := insertRow(txCtx, 3); e != nil {
				return e
			}
			close(started)
			<-r.Context().Done()
			return insertRow(txCtx, 4)
		})
		if err == nil {
			_, err = countRows(r.Context())
		}
		result <- err
	}))
	defer srv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	done := make(chan struct{})
	go func() {
		defer close(done)
		if resp, err := http.DefaultClient.Do(req); err == nil {
			_ = resp.Body.Close()
		}
	}()
	<-started
	cancel()
	<-done
	select {
	case err := <-result:
		if err != nil {
			t.Fatalf("work after the client left: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the handler did not finish")
	}
	waitInUse(t, inUse, 0)
	if n, err := withBatchScope(countRows); err != nil || n != 3 {
		t.Fatalf("the transaction was carried through: %d rows (err %v), want 3", n, err)
	}
}

// Batch and worker code has no request: Middleware.Run gives the whole call one scope.
// @verifies REQ-1, FR-006-02
func TestMiddlewareRunScopesBatchWork_sqlite(t *testing.T) {
	inUse := dbModelHTTPFixture(t)
	err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		for i := 0; i < 3; i++ {
			if _, err := countRows(ctx); err != nil {
				return err
			}
		}
		if n := inUse(); n != 1 {
			t.Errorf("connections in use inside Run = %d, want 1", n)
		}
		return DBModel.WithWriter(ctx, func(ctx context.Context) error {
			_, e := countRows(ctx)
			return e
		})
	})
	if err != nil {
		t.Fatal(err)
	}
	if n := inUse(); n != 0 {
		t.Fatalf("connections in use after Run = %d, want 0", n)
	}
	if _, err := countRows(context.Background()); !errors.As(err, new(SqlOutsideScopeError)) {
		t.Fatalf("a call outside Run: %v, want SqlOutsideScopeError", err)
	}
}

// Middleware.Run inside a scope that holds connections runs on the same ones, and they go back only when the outer
// scope ends. docs/architecture.md@87c4c954 lines 530-531.
// @verifies REQ-4
func TestMiddlewareRunInsideAScopeUsesItsConnectionUntilTheOuterEnd(t *testing.T) {
	inUse := dbModelHTTPFixture(t)
	read := func(ctx context.Context) error {
		_, err := countRows(ctx)
		return err
	}
	err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		if err := read(ctx); err != nil {
			return err
		}
		if err := Middleware.Run(ctx, func(ctx context.Context) error {
			if err := read(ctx); err != nil {
				return err
			}
			if n := inUse(); n != 1 {
				t.Errorf("connections in use inside the inner Run = %d, want the outer one's 1", n)
			}
			return nil
		}); err != nil {
			return err
		}
		if n := inUse(); n != 1 {
			t.Errorf("connections in use after the inner Run = %d, want 1 until the outer end", n)
		}
		return read(ctx)
	})
	if err != nil {
		t.Fatal(err)
	}
	if n := inUse(); n != 0 {
		t.Fatalf("connections in use after the outer Run = %d, want 0", n)
	}
}

// ── Test helpers: every ExecutionContext a test builds begins a connection scope ──

func testCtxDB(db SQLDB) *ExecutionContext { return contextForDB(db).withScope() }

func testCtxDBCtx(c context.Context, db SQLDB) *ExecutionContext {
	return ContextForDBCtx(c, db).withScope()
}

func testCtxDBWith(c context.Context, db SQLDB, m *middlewareChain) *ExecutionContext {
	return contextForDBWith(c, db, m).withScope()
}

func testCtxRouting(r RoutingConfig, m *middlewareChain) *ExecutionContext {
	return contextForRouting(r, m).withScope()
}

func testCtxRoutingCtx(c context.Context, r RoutingConfig) *ExecutionContext {
	return ContextForRoutingCtx(c, r).withScope()
}

// A transaction that rolled back because of a failed SQL leaves the scope's connection in place; only a
// connection failure or a failed ROLLBACK drops it.
// @verifies REQ-2
func TestConnectionScopeKeepsTheConnectionAfterARolledBackTransaction(t *testing.T) {
	var log []string
	writer := &countingConnPool{log: &log}
	ctx := testCtxRouting(routingWithPools(writer, writer), nil)
	for i := 0; i < 2; i++ {
		_, err := withTransaction(ctx, func(tx *ExecutionContext) (int, error) { return 0, errors.New("unique violation") })
		if err == nil {
			t.Fatal("the body's error must surface")
		}
	}
	if writer.acquired != 1 || writer.released != 0 || writer.destroyed != 0 {
		t.Fatalf("acquired %d released %d destroyed %d, want 1, 0, 0 (the same connection serves both)", writer.acquired, writer.released, writer.destroyed)
	}
}

// failingTxConn fails the BEGIN.
type failingTxConn struct {
	failBegin bool
}

func (c *failingTxConn) Execute(sql string, _ []any) ([]wire.WireValue, error) {
	return nil, nil
}

func (c *failingTxConn) Run(sql string, _ []any) (RunInfo, error) {
	if c.failBegin && sql == "BEGIN" {
		return RunInfo{}, errors.New("begin failed")
	}
	return RunInfo{}, nil
}

type singleConnPool struct {
	conn      poolConn
	acquired  int
	destroyed int
}

func (p *singleConnPool) Acquire() (poolConn, error) { p.acquired++; return p.conn, nil }
func (p *singleConnPool) Release(_ poolConn, destroy bool) error {
	if destroy {
		p.destroyed++
	}
	return nil
}

// A BEGIN that fails leaves the connection in an unknown state: the scope drops it.
// @verifies TX-4-01, TX-15
func TestConnectionScopeDropsTheConnectionAfterAFailedBegin(t *testing.T) {
	// (b) a failed BEGIN
	pool := &singleConnPool{conn: &failingTxConn{failBegin: true}}
	ctx := testCtxRouting(routingWithPools(pool, pool), nil)
	if _, err := withTransaction(ctx, func(tx *ExecutionContext) (int, error) { return 0, nil }); err == nil {
		t.Fatal("a failed BEGIN must fail the transaction")
	}
	if pool.destroyed != 1 {
		t.Fatalf("after a failed BEGIN: destroyed %d, want 1", pool.destroyed)
	}
}

// ── DBModel.SetConfig / CreateDBBase ──

func sqliteFileWithRows(t *testing.T, rows ...string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "db.sqlite")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)`); err != nil {
		t.Fatal(err)
	}
	for i, v := range rows {
		if _, err := db.Exec(`INSERT INTO t VALUES (?, ?)`, i+1, v); err != nil {
			t.Fatal(err)
		}
	}
	return path
}

func resetDBModel(t *testing.T) {
	t.Helper()
	t.Cleanup(func() {
		_ = CloseAllPools()
		setLogger(nil)
	})
}

// namedStatement is a statement of a model whose `connection` is db.
func namedStatement(db, sqlText string, write bool) wire.WireRow {
	writeMode := wire.WireNull()
	if write {
		writeMode = writeModeRow(false)
	}
	return leafPayload(port("params", wire.WireListOf(nil)), port("sql", wire.WireStr(sqlText)),
		optsPort(wire.WireStr(db), writeMode, wire.WireNull(), wire.WireNull()))
}

func namedCount(t *testing.T, ctx context.Context, db string) int {
	t.Helper()
	out, err := execPayload(ctx, namedStatement(db, "SELECT COUNT(*) AS n FROM t", false))
	if err != nil {
		t.Fatalf("%s: %v", db, err)
	}
	return int(out.Items[0].Get("n").AsInt())
}

// @verifies CONF-8
func TestSetConfigAcceptsAFieldTheDriverHasNoUseFor(t *testing.T) {
	resetDBModel(t)
	// A field that only tunes the connection or the pool is accepted where the driver has no use for it.
	one, ten := 1, 10
	yes := true
	tuned := DBConfig{Driver: "sqlite", Database: ":memory:", MinPool: &one, Host: "db", Port: 1, User: "u", Password: "p",
		QueryTimeout: &ten, KeepAlive: &yes, KeepAliveInitialDelayMillis: &ten, IdleTimeoutMillis: &ten, SearchPath: "app"}
	if err := DBModel.SetConfig(tuned, DBConfigOptions{}); err != nil {
		t.Errorf("tuning fields are accepted: %v", err)
	}
}

// postgres.ssl on another database fails SetConfig and CreateDBBase, on the reader and on the writer.
func TestGoPostgresSSLOnMysqlOrSqliteFails(t *testing.T) {
	resetDBModel(t)
	for _, driver := range []string{"mysql", "sqlite"} {
		plain := DBConfig{Driver: driver, Host: "127.0.0.1", Port: 1, Database: ":memory:"}
		tls := plain
		tls.Postgres = &PostgresOptions{SSL: &PostgresSSL{}}
		want := "litedbmodel: Postgres settings (TLS) apply to PostgreSQL only (driver " + driver + ")"
		for _, c := range []struct {
			reader  DBConfig
			options DBConfigOptions
		}{{tls, DBConfigOptions{}}, {plain, DBConfigOptions{WriterConfig: &tls}}} {
			setErr := DBModel.SetConfig(c.reader, c.options)
			c.options.Connection = "other"
			_, baseErr := DBModel.CreateDBBase(c.reader, c.options)
			for _, err := range []error{setErr, baseErr} {
				var failure *SqlFailure
				if !errors.As(err, &failure) || failure.Kind != KindDriverError || failure.Msg != want {
					t.Errorf("%s: got %v, want %q", driver, err, want)
				}
			}
		}
	}
}

// A *slog.Logger is passed as the logger and receives the SQL the library runs.
// @verifies CONF-3-01, CONF-3-1
func TestSetConfigAcceptsASlogLogger(t *testing.T) {
	resetDBModel(t)
	var out strings.Builder
	logger := slog.New(slog.NewTextHandler(&out, &slog.HandlerOptions{Level: slog.LevelDebug}))
	path := sqliteFileWithRows(t, "a")
	if err := DBModel.SetConfig(DBConfig{Driver: "sqlite", Database: path}, DBConfigOptions{Logger: logger}); err != nil {
		t.Fatal(err)
	}
	err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		_, e := execPayload(ctx, namedStatement("", "SELECT COUNT(*) AS n FROM t", false))
		return e
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "SQL: SELECT COUNT(*) AS n FROM t") || !strings.Contains(out.String(), "Query completed in") {
		t.Errorf("the logger did not receive the statement: %q", out.String())
	}
	// A second SetConfig without a logger removes it.
	out.Reset()
	if err := DBModel.SetConfig(DBConfig{Driver: "sqlite", Database: path}, DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	_ = Middleware.Run(context.Background(), func(ctx context.Context) error {
		_, e := execPayload(ctx, namedStatement("", "SELECT 1", false))
		return e
	})
	if out.Len() != 0 {
		t.Errorf("a replaced logger must not be called: %q", out.String())
	}
}

// A second SetConfig keeps nothing of the first: the writer of the first call is gone.
// @verifies CONF-1-1
func TestSecondSetConfigReplacesTheWriterOfTheFirst(t *testing.T) {
	resetDBModel(t)
	reader, writer, second := sqliteFileWithRows(t), sqliteFileWithRows(t), sqliteFileWithRows(t)
	if err := DBModel.SetConfig(DBConfig{Driver: "sqlite", Database: reader}, DBConfigOptions{WriterConfig: &DBConfig{Driver: "sqlite", Database: writer}}); err != nil {
		t.Fatal(err)
	}
	if err := DBModel.SetConfig(DBConfig{Driver: "sqlite", Database: second}, DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		return DBModel.Transaction(ctx, func(txCtx context.Context) error {
			_, e := execPayload(txCtx, namedStatement("", "INSERT INTO t (id, v) VALUES (1, 'x')", true))
			return e
		})
	})
	if err != nil {
		t.Fatal(err)
	}
	count := func(path string) int {
		db, _ := sql.Open("sqlite", path)
		defer db.Close()
		var n int
		_ = db.QueryRow("SELECT COUNT(*) FROM t").Scan(&n)
		return n
	}
	if count(second) != 1 || count(writer) != 0 {
		t.Fatalf("the write must land in the second SetConfig's database: second=%d, first writer=%d", count(second), count(writer))
	}
}

// Two databases do not mix: a statement, a transaction and a rollback each stay in the database named.
// @verifies MDB-1-01, GEN-6, FR-037-01, FR-037-03
func TestCreateDBBaseKeepsTwoDatabasesApart_sqlite(t *testing.T) {
	resetDBModel(t)
	defaultFile, otherFile := sqliteFileWithRows(t, "a", "b"), sqliteFileWithRows(t, "x")
	if err := DBModel.SetConfig(DBConfig{Driver: "sqlite", Database: defaultFile}, DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	other, err := DBModel.CreateDBBase(DBConfig{Driver: "sqlite", Database: otherFile}, DBConfigOptions{Connection: "other"})
	if err != nil {
		t.Fatal(err)
	}
	boom := errors.New("roll back")
	err = Middleware.Run(context.Background(), func(ctx context.Context) error {
		if got := namedCount(t, ctx, ""); got != 2 {
			t.Errorf("default database holds %d rows, want 2", got)
		}
		if got := namedCount(t, ctx, "other"); got != 1 {
			t.Errorf("other database holds %d rows, want 1", got)
		}
		// A committed write to the other database does not reach the default one.
		if e := other.Transaction(ctx, func(txCtx context.Context) error {
			_, e := execPayload(txCtx, namedStatement("other", "INSERT INTO t (id, v) VALUES (2, 'y')", true))
			return e
		}); e != nil {
			return e
		}
		// A rolled back transaction of the default database leaves the other one alone.
		if e := DBModel.Transaction(ctx, func(txCtx context.Context) error {
			if _, e := execPayload(txCtx, namedStatement("", "INSERT INTO t (id, v) VALUES (3, 'z')", true)); e != nil {
				return e
			}
			return boom
		}); !errors.Is(e, boom) {
			t.Errorf("transaction error = %v", e)
		}
		if got, want := namedCount(t, ctx, ""), 2; got != want {
			t.Errorf("default database holds %d rows after its rollback, want %d", got, want)
		}
		if got := namedCount(t, ctx, "other"); got != 2 {
			t.Errorf("other database holds %d rows, want 2", got)
		}
		// A name nobody registered fails at the first statement, naming the registered ones.
		_, e := execPayload(ctx, namedStatement("ghost", "SELECT 1", false))
		if e == nil || !strings.Contains(e.Error(), "'ghost'") || !strings.Contains(e.Error(), "'default'") || !strings.Contains(e.Error(), "'other'") {
			t.Errorf("an unregistered name must fail listing the registered ones: %v", e)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := DBModel.CreateDBBase(DBConfig{Driver: "sqlite", Database: otherFile}, DBConfigOptions{}); err == nil {
		t.Error("CreateDBBase without a Connection name must fail")
	}
}

// The middleware is shared by all bases: its method hooks and its SQL hook run around the statements of a model of a
// database made by CreateDBBase.
// @verifies MDB-1
func TestMiddlewareRunsOnAModelOfADatabaseOfCreateDBBase(t *testing.T) {
	resetDBModel(t)
	defaultFile, otherFile := sqliteFileWithRows(t, "a"), sqliteFileWithRows(t, "x")
	if err := DBModel.SetConfig(DBConfig{Driver: "sqlite", Database: defaultFile}, DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	other, err := DBModel.CreateDBBase(DBConfig{Driver: "sqlite", Database: otherFile}, DBConfigOptions{Connection: "other"})
	if err != nil {
		t.Fatal(err)
	}
	var statements, operations []string
	record := func(_ any, next MethodNext, args ...any) (any, error) {
		call := args[0].(*MethodCall)
		operations = append(operations, call.Model()+"."+string(call.Kind()))
		return next(args...)
	}
	_, err = WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		RegisterMiddleware(scopeCtx, NewMiddleware(MiddlewareConfig{
			Execute: func(_ any, next ExecNext, sql string, args []any) (any, error) {
				statements = append(statements, sql)
				return next(sql, args)
			},
			Methods: map[MethodKind]MethodFn{MethodFind: record, MethodCreate: record},
		}).Descriptor())
		return struct{}{}, Middleware.Run(scopeCtx, func(ctx context.Context) error {
			// What the generated code of a model of the database "other" passes.
			db := "other"
			opts := &F__ExecOptions{Db: &db}
			const read = "SELECT v FROM t"
			rows, err := Query(ctx, read, nil, "Other.find", " WHERE ", int64(len(read)), 0, opts, []Field{{Name: "v", Kind: "string"}},
				func(r *Reader) (string, error) {
					v, _ := r.Text(0)
					return v, nil
				})
			if err != nil || !equalStrs(rows, []string{"x"}) {
				t.Fatalf("a read of the other database: %v %v", rows, err)
			}
			return other.Transaction(ctx, func(txCtx context.Context) error {
				_, err := WriteSQL(txCtx, "INSERT INTO t (id, v) VALUES (2, 'y')", nil, "Other.create", "", 0, 0, opts)
				return err
			})
		})
	})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"Other.find", "Other.create"}; !equalStrs(operations, want) {
		t.Errorf("method hooks ran %v, want %v", operations, want)
	}
	if want := []string{"SELECT v FROM t", "BEGIN", "INSERT INTO t (id, v) VALUES (2, 'y')", "COMMIT"}; !equalStrs(statements, want) {
		t.Errorf("the SQL hook saw %v, want %v", statements, want)
	}
}

// A connection a request's scope cannot give back is reported to the logger.
// @verifies CONF-3-01, CONF-3-1
func TestRequestScopeReleaseFailureReachesTheLogger(t *testing.T) {
	resetDBModel(t)
	var out strings.Builder
	setLogger(slog.New(slog.NewTextHandler(&out, nil)))
	logReleaseFailure(errors.New("close failed"))
	if !strings.Contains(out.String(), "Failed to release the acquired connection") || !strings.Contains(out.String(), "close failed") {
		t.Errorf("the release failure was not logged: %q", out.String())
	}
}

// A WriterConfig that names no driver is built with the driver of the reader.
// @verifies CONF-1
func TestWriterConfigWithoutDriverUsesTheReadersDriver(t *testing.T) {
	resetDBModel(t)
	reader, writer := sqliteFileWithRows(t), sqliteFileWithRows(t)
	if err := DBModel.SetConfig(DBConfig{Driver: "sqlite", Database: reader}, DBConfigOptions{WriterConfig: &DBConfig{Database: writer}}); err != nil {
		t.Fatal(err)
	}
	err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		return DBModel.Transaction(ctx, func(txCtx context.Context) error {
			_, e := execPayload(txCtx, namedStatement("", "INSERT INTO t (id, v) VALUES (1, 'x')", true))
			return e
		})
	})
	if err != nil {
		t.Fatal(err)
	}
	db, _ := sql.Open("sqlite", writer)
	defer db.Close()
	var n int
	_ = db.QueryRow("SELECT COUNT(*) FROM t").Scan(&n)
	if n != 1 {
		t.Fatalf("the write must land in the writer built with the reader's driver: %d rows", n)
	}
}

// FR-018: a request that used the writer keeps it until it ends, and the next one does not inherit it.
// @verifies FR-018-01, REQ-3
func TestTheFirstReadOfTheScopeAfterOneThatWroteGoesToTheReader_sqlite(t *testing.T) {
	resetDBModel(t)
	reader, writer := sqliteFileWithRows(t), sqliteFileWithRows(t)
	if err := DBModel.SetConfig(DBConfig{Driver: "sqlite", Database: reader}, DBConfigOptions{WriterConfig: &DBConfig{Driver: "sqlite", Database: writer}}); err != nil {
		t.Fatal(err)
	}
	err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		if e := DBModel.Transaction(ctx, func(txCtx context.Context) error {
			_, e := execPayload(txCtx, namedStatement("", "INSERT INTO t (id, v) VALUES (1, 'x')", true))
			return e
		}); e != nil {
			return e
		}
		if n := namedCount(t, ctx, ""); n != 1 {
			t.Errorf("the read after the write sees %d rows, want the writer's 1", n)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	err = Middleware.Run(context.Background(), func(ctx context.Context) error {
		if n := namedCount(t, ctx, ""); n != 0 {
			t.Errorf("the first read of the next scope sees %d rows, want the reader's 0", n)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// WithWriter outside any request scope is a scope of its own: its reads take the writer's one connection, which goes
// back when it returns. README.md@a93f47ca line 1478 (called without Middleware.run), line 1449 (inside it: the writer).
// @verifies REQ-1
func TestWithWriterOutsideAScopeReadsTheWriterAndReturnsItsConnection(t *testing.T) {
	resetDBModel(t)
	reader, writer := sqliteFileWithRows(t), sqliteFileWithRows(t, "a")
	if err := DBModel.SetConfig(DBConfig{Driver: "sqlite", Database: reader}, DBConfigOptions{WriterConfig: &DBConfig{Driver: "sqlite", Database: writer}}); err != nil {
		t.Fatal(err)
	}
	inUse := func() [2]int {
		dbModelMu.RLock()
		defer dbModelMu.RUnlock()
		pair, _ := dbModelCur.routing.registry.PairFor("")
		return [2]int{pair.Reader.(*SQLDBPool).db.Stats().InUse, pair.Writer.(*SQLDBPool).db.Stats().InUse}
	}
	err := DBModel.WithWriter(context.Background(), func(ctx context.Context) error {
		for i := 0; i < 2; i++ {
			n, err := countRows(ctx)
			if err != nil {
				return err
			}
			if n != 1 {
				t.Errorf("a read inside WithWriter sees %d rows, want the writer's 1", n)
			}
		}
		if got := inUse(); got != [2]int{0, 1} {
			t.Errorf("connections in use inside WithWriter (reader, writer) = %v, want [0 1]", got)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := inUse(); got != [2]int{0, 0} {
		t.Fatalf("connections in use after WithWriter (reader, writer) = %v, want [0 0]", got)
	}
}

// DBConfig.Timeout (seconds) is the wait for a connection: absent ⇒ 30 s, 0 ⇒ no limit.
// @verifies CONF-8
func TestTimeoutOfDBConfigAndConnectTimeoutMillis(t *testing.T) {
	zero, five := 0, 5
	for name, c := range map[string]struct {
		timeout *int
		want    int
	}{"0": {&zero, 0}, "absent": {nil, 30000}, "5": {&five, 5000}} {
		if got := resolveConnectionConfig(toConnectionConfig(DBConfig{Timeout: c.timeout})).ConnectTimeoutMillis; got != c.want {
			t.Errorf("Timeout %s: wait = %d ms, want %d", name, got, c.want)
		}
	}
	if got := resolveConnectionConfig(ConnectionConfig{ConnectTimeoutMillis: &zero}).ConnectTimeoutMillis; got != 0 {
		t.Errorf("ConnectTimeoutMillis 0: wait = %d ms, want 0 (no limit)", got)
	}
	// A max of 0: 10 connections, and no limit (database/sql's 0) for MySQL.
	for driver, want := range map[string]int{"": 10, "postgres": 10, "mysql": 0} {
		if got := resolveConnectionConfig(toConnectionConfig(DBConfig{Driver: driver, Max: &zero})).MaxPool; got != want {
			t.Errorf("Max 0 with driver %q: MaxPool = %d, want %d", driver, got, want)
		}
	}
}

// panicOnce is a pool of a driver that panics where the first row is read, and gives one row to the later statements.
type panicOnce struct {
	opened, closed, asked int
}

func (p *panicOnce) Connect(context.Context) (driver.Conn, error) {
	p.opened++
	return panicOnceConn{p}, nil
}
func (p *panicOnce) Driver() driver.Driver { return nil }

type panicOnceConn struct{ *panicOnce }

func (panicOnceConn) Prepare(string) (driver.Stmt, error) { return nil, driver.ErrSkip }
func (panicOnceConn) Begin() (driver.Tx, error)           { return nil, driver.ErrSkip }
func (c panicOnceConn) Close() error                      { c.closed++; return nil }
func (c panicOnceConn) QueryContext(context.Context, string, []driver.NamedValue) (driver.Rows, error) {
	c.asked++
	return &oneTime{first: c.asked == 1}, nil
}

type oneTime struct{ first, read bool }

func (*oneTime) Columns() []string { return []string{"at"} }
func (*oneTime) Close() error      { return nil }
func (r *oneTime) Next(to []driver.Value) error {
	if r.read {
		return io.EOF
	}
	r.read, to[0] = true, time.Unix(0, 0).UTC()
	return nil
}
func (r *oneTime) ColumnTypeDatabaseTypeName(int) string {
	if r.first {
		panic("the type")
	}
	return "TIMESTAMP"
}

// A statement that panics while its rows are read leaves the scope able to end, and its connection does not go back to the
// pool.
// @verifies REQ-2
func TestAPanickingStatementEndsItsScope(t *testing.T) {
	pool := &panicOnce{}
	db := sql.OpenDB(pool)
	defer db.Close()
	ended := make(chan any, 1)
	go func() {
		defer func() { ended <- recover() }()
		_ = Middleware.Run(context.Background(), func(ctx context.Context) error {
			_, err := seamExecute(ContextForDBCtx(ctx, db), "SELECT at", nil, readIntent())
			return err
		})
	}()
	select {
	case got := <-ended:
		if got != "the type" {
			t.Fatalf("the panic reads %v", got)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the scope does not end")
	}
	if pool.closed != 1 {
		t.Errorf("%d connections were closed", pool.closed)
	}
	if rows, err := queryRows(db, "SELECT at", nil); err != nil || len(rows) != 1 || pool.opened != 2 {
		t.Errorf("the next statement reads %v (%v) on connection %d", rows, err, pool.opened)
	}
}
