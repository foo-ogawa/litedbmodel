// Phase C (#89, go) — LIVE-DB integration tests for connection routing + config on REAL Postgres
// (:5433) + MySQL (:3307). The go mirror of the TS test/integration/ConnectionRouting.test.ts,
// exercising the completion of connectionFor's resolution (design §3 steps 2-4) end-to-end against
// real engines, all on the UNMODIFIED Phase A/B exec-context seam:
//
//	C1 reader/writer separation + the writer of a scope + withWriter (write-reject)
//	C2 multi-DB connection registry + name→connection routing (PG = A, MySQL = B) + tx-pin precedence
//	C3 setConfig — queryTimeout FIRES a server statement timeout; maxPool is the SOLE cap (RED when
//	   deleted); searchPath/charset reset-on-release (no session leak); closeAllPools closes the pools
//
// Every live assertion has a faithful-mutation RED proof (break the routing/timeout/cap ⇒ the
// assertion goes RED), mirroring the TS `MUTATION:` blocks.
//
// GO-SPECIFIC NAMESPACING (parallel-port isolation): all tables live in a go-only PG SCHEMA
// `phase_c_routing_go` and a go-only MySQL table name prefix `phase_c_routing_go_*`, so this leg does
// not collide with the rust/py/php ports running against the SAME docker PG:5433 + MySQL:3307.
//
// Gated behind LITEDBMODEL_TX_ISOLATION=1 (the same gate as the other live tests). Requires:
//
//	docker compose -f docker-compose.test.yml -f docker-compose.livedb.yml up -d postgres mysql
//	LITEDBMODEL_TX_ISOLATION=1 go test ./litedbmodel_runtime/ -run PhaseCRouting -v

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

const (
	goPGSchema   = "phase_c_routing_go" // go-only PG schema (isolates from parallel ports)
	goRouteTable = "phase_c_routing_go_route"
)

func phaseCGated(t *testing.T) {
	t.Helper()
	if os.Getenv("LITEDBMODEL_TX_ISOLATION") != "1" {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433 + MySQL:3307)")
	}
}

func openPhaseCPG(t *testing.T) *sql.DB {
	t.Helper()
	dsn := fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=disable",
		envOr("TEST_DB_USER", "testuser"), envOr("TEST_DB_PASSWORD", "testpass"),
		envOr("TEST_DB_HOST", "localhost"), envOr("TEST_DB_PORT", "5433"), envOr("TEST_DB_NAME", "testdb"))
	db, err := OpenPostgres(dsn)
	if err != nil {
		t.Fatalf("pg connect (docker up? PG:5433): %v", err)
	}
	return db
}

func openPhaseCMysql(t *testing.T) *sql.DB {
	t.Helper()
	dsn := fmt.Sprintf("%s:%s@tcp(%s:%s)/%s",
		envOr("TEST_MYSQL_USER", "testuser"), envOr("TEST_MYSQL_PASSWORD", "testpass"),
		envOr("TEST_MYSQL_HOST", "127.0.0.1"), envOr("TEST_MYSQL_PORT", "3307"), envOr("TEST_MYSQL_DB", "testdb"))
	db, err := OpenMysql(dsn)
	if err != nil {
		t.Fatalf("mysql connect (docker up? MySQL:3307): %v", err)
	}
	return db
}

// setupPhaseCPGSchema creates the go-only PG schema + route table (dropped + recreated each run).
func setupPhaseCPGSchema(t *testing.T, db *sql.DB) {
	t.Helper()
	ctx := context.Background()
	exec := func(q string) {
		if _, err := db.ExecContext(ctx, q); err != nil {
			t.Fatalf("pg setup %q: %v", q, err)
		}
	}
	exec("DROP SCHEMA IF EXISTS " + goPGSchema + " CASCADE")
	exec("CREATE SCHEMA " + goPGSchema)
	exec("CREATE TABLE " + goPGSchema + "." + goRouteTable + " (id INTEGER PRIMARY KEY, val TEXT NOT NULL)")
}

func setupPhaseCMysqlTable(t *testing.T, db *sql.DB) {
	t.Helper()
	ctx := context.Background()
	exec := func(q string) {
		if _, err := db.ExecContext(ctx, q); err != nil {
			t.Fatalf("mysql setup %q: %v", q, err)
		}
	}
	exec("DROP TABLE IF EXISTS " + goRouteTable)
	exec("CREATE TABLE " + goRouteTable + " (id INT PRIMARY KEY, val TEXT NOT NULL)")
}

// ── A recording [connPool] over a REAL *sql.DB (records WHICH pool served each acquire) ──

// livePool wraps a real *sql.DB pool, recording a label per Acquire into a shared log — the go
// analogue of the TS recordingPool. It delegates to a genuine [SQLDBPool] so the SQL actually runs.
type livePool struct {
	label string
	inner *SQLDBPool
	log   *[]string
	mu    *sync.Mutex
}

func newLivePool(label string, db *sql.DB, log *[]string, mu *sync.Mutex) *livePool {
	return &livePool{label: label, inner: NewSQLDBPool(db, defaultConnectTimeoutMillis), log: log, mu: mu}
}

func (p *livePool) Acquire() (poolConn, error) {
	p.mu.Lock()
	*p.log = append(*p.log, p.label)
	p.mu.Unlock()
	return p.inner.Acquire()
}

func (p *livePool) Release(conn poolConn, destroy bool) error {
	return p.inner.Release(conn, destroy)
}

// ════════════════════════════════════════════════════════════════════════════════
// C1 — reader/writer separation + the writer of a scope + withWriter (live PG)
// ════════════════════════════════════════════════════════════════════════════════

// @verifies RW-1-01, FR-036-01
func TestPhaseCRoutingReaderWriterSplitLive_postgres(t *testing.T) {
	phaseCGated(t)
	db := openPhaseCPG(t)
	defer db.Close()
	setupPhaseCPGSchema(t, db)
	tbl := goPGSchema + "." + goRouteTable

	var mu sync.Mutex
	var log []string
	reader := newLivePool("reader", db, &log, &mu)
	writer := newLivePool("writer", db, &log, &mu)
	reg, _ := registryFromDefault(readerWriterPools{Reader: reader, Writer: writer}).Build()
	ctx := testCtxRouting(RoutingConfig{registry: reg}, nil)

	rows, err := seamExecute(ctx, "SELECT 1 AS one", nil, statementIntent{Write: false})
	if err != nil {
		t.Fatal(err)
	}
	if rowInt(t, rows[0], "one") != 1 {
		t.Fatalf("SELECT 1 returned %v", rows[0])
	}
	if _, err := seamRun(ctx, fmt.Sprintf("INSERT INTO %s (id, val) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", tbl), []any{int64(1), "a"}, statementIntent{Write: true}); err != nil {
		t.Fatal(err)
	}
	if !equalStrings(log, []string{"reader", "writer"}) {
		t.Fatalf("split routing = %v, want [reader writer]", log)
	}

	// MUTATION (RED) — PRODUCTION PATH: collapse the split to ONE pool; the SAME read+write through
	// the SAME seam now both land on 'solo' ⇒ ['solo','solo'], NOT ['reader','writer'].
	var mlog []string
	solo := newLivePool("solo", db, &mlog, &mu)
	msreg, _ := registryFromDefault(readerWriterPools{Reader: solo, Writer: solo}).Build()
	mctx := testCtxRouting(RoutingConfig{registry: msreg}, nil)
	_, _ = seamExecute(mctx, "SELECT 1 AS one", nil, statementIntent{Write: false})
	_, _ = seamRun(mctx, fmt.Sprintf("INSERT INTO %s (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING", tbl), []any{int64(1), "a"}, statementIntent{Write: true})
	if !equalStrings(mlog, []string{"solo"}) {
		t.Fatalf("mutation log = %v, want [solo] (one connection serves both statements)", mlog)
	}
}

// @verifies RW-2, FR-018-01
func TestPhaseCRoutingAScopeThatUsedTheWriterReadsFromItToItsEndLive_postgres(t *testing.T) {
	phaseCGated(t)
	db := openPhaseCPG(t)
	defer db.Close()
	setupPhaseCPGSchema(t, db)
	tbl := goPGSchema + "." + goRouteTable

	var mu sync.Mutex
	var log []string
	reader := newLivePool("reader", db, &log, &mu)
	writer := newLivePool("writer", db, &log, &mu)
	reg, _ := registryFromDefault(readerWriterPools{Reader: reader, Writer: writer}).Build()
	ctx := testCtxRouting(RoutingConfig{registry: reg}, nil)
	last := func() string {
		mu.Lock()
		defer mu.Unlock()
		return log[len(log)-1]
	}

	// Read BEFORE any tx → reader.
	_, _ = seamExecute(ctx, "SELECT 1", nil, statementIntent{Write: false})
	if got := last(); got != "reader" {
		t.Fatalf("pre-tx read = %v, want reader", got)
	}
	_, err := Transaction(ctx, "postgres", DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
		_, e := seamRunGuarded(txCtx, fmt.Sprintf("INSERT INTO %s (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING", tbl), []any{int64(2), "b"}, "INSERT", "M")
		return 0, e
	})
	if err != nil {
		t.Fatal(err)
	}
	// The scope used the writer: its reads stay on the writer, also later.
	_, _ = seamExecute(ctx, "SELECT 1", nil, statementIntent{Write: false})
	if got := last(); got != "writer" {
		t.Fatalf("read after the commit = %v, want writer", got)
	}
	time.Sleep(50 * time.Millisecond)
	_, _ = seamExecute(ctx, "SELECT 1", nil, statementIntent{Write: false})
	if got := last(); got != "writer" {
		t.Fatalf("later read of the scope = %v, want writer", got)
	}
	if err := ctx.closeScope(); err != nil {
		t.Fatal(err)
	}

	// The next scope starts on the reader.
	next := testCtxRouting(RoutingConfig{registry: reg}, nil)
	defer next.closeScope()
	_, _ = seamExecute(next, "SELECT 1", nil, statementIntent{Write: false})
	if got := last(); got != "reader" {
		t.Fatalf("first read of the next scope = %v, want reader", got)
	}
}

// @verifies RW-3, FR-036-05
func TestPhaseCRoutingWithWriterLive_postgres(t *testing.T) {
	phaseCGated(t)
	db := openPhaseCPG(t)
	defer db.Close()
	setupPhaseCPGSchema(t, db)

	var mu sync.Mutex
	var log []string
	reader := newLivePool("reader", db, &log, &mu)
	writer := newLivePool("writer", db, &log, &mu)
	reg, _ := registryFromDefault(readerWriterPools{Reader: reader, Writer: writer}).Build()
	ctx := testCtxRouting(RoutingConfig{registry: reg}, nil)

	// A read inside the writer scope → WRITER.
	wctx := ctx.WithWriter()
	rows, err := seamExecute(wctx, "SELECT 1 AS one", nil, statementIntent{Write: false})
	if err != nil {
		t.Fatal(err)
	}
	if rowInt(t, rows[0], "one") != 1 || log[len(log)-1] != "writer" {
		t.Fatalf("withWriter read routed to %v (rows %v), want writer", log[len(log)-1], rows[0])
	}
	// A write inside withWriter is REJECTED (read-only) — v1 parity.
	if _, err := seamRunGuarded(wctx, "INSERT INTO x VALUES (1)", nil, "INSERT", "X"); err == nil {
		t.Fatal("write in withWriter scope must be rejected (read-only)")
	} else if f, ok := err.(*SqlFailure); !ok || f.Kind != "write_in_read_only_context" {
		t.Fatalf("withWriter write rejection = %v, want write_in_read_only_context", err)
	}

	// MUTATION (RED) — the SAME read OUTSIDE the scope → reader.
	var mlog []string
	mreader := newLivePool("reader", db, &mlog, &mu)
	mwriter := newLivePool("writer", db, &mlog, &mu)
	mreg, _ := registryFromDefault(readerWriterPools{Reader: mreader, Writer: mwriter}).Build()
	mctx := testCtxRouting(RoutingConfig{registry: mreg}, nil)
	_, _ = seamExecute(mctx, "SELECT 1 AS one", nil, statementIntent{Write: false}) // no WithWriter()
	if !equalStrings(mlog, []string{"reader"}) {
		t.Fatalf("outside-scope read = %v, want [reader] (withWriter divert was load-bearing)", mlog)
	}
}

// ════════════════════════════════════════════════════════════════════════════════
// C2 — multi-DB name routing (PG = A, MySQL = B) + tx-pin precedence
// ════════════════════════════════════════════════════════════════════════════════

// @verifies GEN-6-01
func TestPhaseCRoutingMultiDBLive(t *testing.T) {
	phaseCGated(t)
	pg := openPhaseCPG(t)
	defer pg.Close()
	my := openPhaseCMysql(t)
	defer my.Close()
	setupPhaseCPGSchema(t, pg)
	setupPhaseCMysqlTable(t, my)
	pgTbl := goPGSchema + "." + goRouteTable

	var mu sync.Mutex
	var log []string
	aPool := newLivePool("A", pg, &log, &mu)
	bPool := newLivePool("B", my, &log, &mu)
	reg := newConnectionRegistry(map[string]readerWriterPools{
		"default": singlePoolPair(aPool),
		"B":       singlePoolPair(bPool),
	})
	ctx := testCtxRouting(RoutingConfig{registry: reg}, nil)

	// Untagged read → default (DB A = PG); "B"-tagged read → DB B = MySQL.
	ra, err := seamExecute(ctx, "SELECT 42 AS n", nil, statementIntent{Write: false})
	if err != nil {
		t.Fatal(err)
	}
	rb, err := seamExecute(ctx, "SELECT 7 AS n", nil, statementIntent{Write: false, DB: "B"})
	if err != nil {
		t.Fatal(err)
	}
	if rowInt(t, ra[0], "n") != 42 || rowInt(t, rb[0], "n") != 7 {
		t.Fatalf("untagged=%v tagged=%v", ra[0], rb[0])
	}
	if !equalStrings(log, []string{"A", "B"}) {
		t.Fatalf("named routing = %v, want [A B]", log)
	}

	// Real cross-DB: write a distinct row into each DB via its tagged pool; read it back only from
	// that DB (the other DB does NOT have it).
	if _, err := seamRun(ctx, fmt.Sprintf("INSERT INTO %s (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING", pgTbl), []any{int64(100), "in-A"}, statementIntent{Write: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := seamRun(ctx, fmt.Sprintf("INSERT INTO %s (id, val) VALUES (?,?) ON DUPLICATE KEY UPDATE val=val", goRouteTable), []any{int64(200), "in-B"}, statementIntent{Write: true, DB: "B"}); err != nil {
		t.Fatal(err)
	}
	inA, _ := seamExecute(ctx, fmt.Sprintf("SELECT val FROM %s WHERE id=$1", pgTbl), []any{int64(100)}, statementIntent{Write: false})
	inB, _ := seamExecute(ctx, fmt.Sprintf("SELECT val FROM %s WHERE id=?", goRouteTable), []any{int64(200)}, statementIntent{Write: false, DB: "B"})
	if rowStr(t, inA[0], "val") != "in-A" || rowStr(t, inB[0], "val") != "in-B" {
		t.Fatalf("cross-DB read A=%v B=%v", inA[0], inB[0])
	}
	missInB, _ := seamExecute(ctx, fmt.Sprintf("SELECT val FROM %s WHERE id=?", goRouteTable), []any{int64(100)}, statementIntent{Write: false, DB: "B"})
	if len(missInB) != 0 {
		t.Fatalf("A-only row must NOT be in B, got %v", missInB)
	}

	// MUTATION (RED): if routing IGNORED intent.DB, the "B"-tagged MySQL query (a `?` placeholder)
	// would be sent to PG (which uses `$N` and REJECTS a bare `?`) → THROW. Model by forcing the
	// "B"-tagged read onto the default pool (A = PG) and confirm it fails.
	forced := testCtxRouting(RoutingConfig{registry: singleDefaultRegistry(aPool)}, nil)
	if _, err := seamExecute(forced, fmt.Sprintf("SELECT val FROM %s WHERE id=?", goRouteTable), []any{int64(200)}, statementIntent{Write: false}); err == nil {
		t.Fatal("a MySQL-placeholder query on the PG default pool must FAIL (routing-ignored mutation)")
	}

	// A missing connection name is a LOUD error (never a silent default fallback).
	if _, err := seamExecute(ctx, "SELECT 1", nil, statementIntent{Write: false, DB: "ghost"}); err == nil || !strings.Contains(err.Error(), "no connection registered under name 'ghost'") {
		t.Fatalf("unknown name must loud-fail, got %v", err)
	}
}

// tx-pin precedence: a named-DB transaction runs its statements of the tx's own database on ONE
// pinned writer connection of that DB — the routing steps 2-4 do NOT re-resolve mid-tx for them
// (Phase B ownership is preserved). Proven by running a
// multi-statement tx on DB B (MySQL) and confirming every statement of the tx's own database (an unnamed one, or one naming that database) hit the
// SAME pinned *sql.Tx (the routing recording pool is NOT touched for such in-tx statements — the pin is
// resolved first in connectionFor; one naming a DIFFERENT database is rejected there).
// @verifies GEN-6-01, RW-1-01, FR-007-05, FR-007-06
func TestPhaseCRoutingTxPinPrecedenceLive_mysql(t *testing.T) {
	phaseCGated(t)
	pg := openPhaseCPG(t)
	defer pg.Close()
	my := openPhaseCMysql(t)
	defer my.Close()
	setupPhaseCPGSchema(t, pg)
	setupPhaseCMysqlTable(t, my)

	var mu sync.Mutex
	var log []string
	aPool := newLivePool("A", pg, &log, &mu)
	bPool := newLivePool("B", my, &log, &mu)
	reg := newConnectionRegistry(map[string]readerWriterPools{"default": singlePoolPair(aPool), "B": singlePoolPair(bPool)})
	ctx := testCtxRouting(RoutingConfig{registry: reg}, nil)

	// Run a tx on DB B (MySQL): the ctx NAMES B ([ExecutionContext.WithConnectionName]), so the tx is
	// opened on B's WRITER pool and pins that ONE connection. Every statement inside resolves the PINNED
	// connection (step 1 wins) — the recording pools are NOT re-acquired mid-tx.
	log = log[:0]
	_, err := Transaction(ctx.WithConnectionName("B"), "mysql", DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
		if _, e := seamRunGuarded(txCtx, fmt.Sprintf("INSERT INTO %s (id, val) VALUES (?,?)", goRouteTable), []any{int64(300), "tx1"}, "INSERT", "M"); e != nil {
			return 0, e
		}
		if _, e := seamRunGuarded(txCtx, fmt.Sprintf("INSERT INTO %s (id, val) VALUES (?,?)", goRouteTable), []any{int64(301), "tx2"}, "INSERT", "M"); e != nil {
			return 0, e
		}
		// A read INSIDE the tx also resolves the pinned conn (NOT the routing reader pool).
		rows, e := seamExecute(txCtx, fmt.Sprintf("SELECT COUNT(*) AS c FROM %s WHERE id IN (300,301)", goRouteTable), nil, statementIntent{Write: false})
		if e != nil {
			return 0, e
		}
		if rowInt(t, rows[0], "c") != 2 {
			t.Fatalf("in-tx count = %v, want 2", rows[0])
		}
		return 0, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	// EXACTLY ONE acquisition, and it came from DB B: the tx's OWN connection, checked out of the named
	// db's WRITER pool (#215 — the ctx, not the caller, answers WHICH db a transaction opens on). The
	// in-tx statements added NOTHING to the log, so every one of them resolved that pin — the
	// tx-pin-precedence proof that Phase C routing did not break Phase B ownership. `[A]` would mean the
	// tx ignored the name (the #215 regression: a `?`-placeholder MySQL statement sent to PG); `[B B B B]`
	// would mean the pin lost and each statement re-acquired.
	if !equalStrings(log, []string{"B"}) {
		t.Fatalf("tx acquisitions = %v, want [B] (ONE acquire on DB B's writer, then the pin serves every in-body statement of that db)", log)
	}
	// Both rows committed on the ONE pinned connection.
	var c int
	if err := my.QueryRow(fmt.Sprintf("SELECT COUNT(*) FROM %s WHERE id IN (300,301)", goRouteTable)).Scan(&c); err != nil || c != 2 {
		t.Fatalf("post-tx count = %d (err %v), want 2", c, err)
	}
}

// ════════════════════════════════════════════════════════════════════════════════
// C3 — setConfig: queryTimeout / maxPool sole-cap / searchPath reset-on-release / closeAllPools
// ════════════════════════════════════════════════════════════════════════════════

// @verifies TX-6-01, FR-040-03
func TestPhaseCConfigQueryTimeoutLive_postgres(t *testing.T) {
	phaseCGated(t)
	db := openPhaseCPG(t)
	defer db.Close()

	// A pool over live PG with a 200ms statement_timeout, sent in the connection startup.
	conf := toConnectionConfig(pgConfOf(t))
	conf.QueryTimeout = intPtr(200)
	built, err := BuildRoutingConfig([]ConnectionSetup{{Config: conf, PoolFactory: PgPoolFactory()}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = built.Close() }()
	ctx := testCtxRouting(built.Routing, nil)

	// pg_sleep(2) (2s) exceeds the 200ms server statement_timeout → the SERVER aborts it.
	_, err = seamExecute(ctx, "SELECT pg_sleep(2)", nil, statementIntent{Write: false})
	if err == nil || !(strings.Contains(strings.ToLower(err.Error()), "statement timeout") || strings.Contains(strings.ToLower(err.Error()), "canceling statement")) {
		t.Fatalf("queryTimeout must fire a server statement timeout, got %v", err)
	}

	// MUTATION (RED): the SAME slow query on an UNCONFIGURED pool (no statement_timeout) does NOT time
	// out at 200ms — it completes — so the timeout is the config's doing.
	plain := testCtxRouting(RoutingConfig{registry: singleDefaultRegistry(NewSQLDBPool(db, defaultConnectTimeoutMillis))}, nil)
	ok, err := seamExecute(plain, "SELECT pg_sleep(0.3) AS done", nil, statementIntent{Write: false}) // 300ms > 200ms; no timeout set ⇒ succeeds
	if err != nil || len(ok) != 1 {
		t.Fatalf("unconfigured 300ms query should succeed, got rows=%d err=%v", len(ok), err)
	}
}

// @verifies TX-6-01, FR-040-03
func TestPhaseCConfigQueryTimeoutLive_mysql(t *testing.T) {
	phaseCGated(t)
	db := openPhaseCMysql(t)
	defer db.Close()

	conf := toConnectionConfig(mysqlConfOf(t))
	conf.QueryTimeout = intPtr(200) // sent when the connection is made (max_execution_time)
	built, err := BuildRoutingConfig([]ConnectionSetup{{Config: conf, PoolFactory: MysqlPoolFactory()}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = built.Close() }()
	ctx := testCtxRouting(built.Routing, nil)

	// A CPU-heavy SELECT (cross-join + SHA2 per row) burns past 200ms; max_execution_time aborts it
	// (max_execution_time does NOT apply to SLEEP(), so a heavy read is required). SELECT-only ⇒ read.
	heavy := `SELECT COUNT(*) AS n FROM
		information_schema.COLLATIONS a,
		information_schema.COLLATIONS b,
		information_schema.COLLATIONS c
		WHERE SHA2(CONCAT(a.ID, b.ID, c.ID, RAND()), 256) > ''`
	_, err = seamExecute(ctx, heavy, nil, statementIntent{Write: false})
	if err == nil {
		t.Fatal("mysql queryTimeout must abort the heavy query (max_execution_time)")
	}
	le := strings.ToLower(err.Error())
	if !(strings.Contains(le, "max_execution_time") || strings.Contains(le, "execution was interrupted") || strings.Contains(le, "3024") || strings.Contains(le, "query execution")) {
		t.Fatalf("mysql abort error = %v, want a max_execution_time abort", err)
	}

	// MUTATION (RED): a smaller heavy query on an UNCONFIGURED pool COMPLETES.
	plain := testCtxRouting(RoutingConfig{registry: singleDefaultRegistry(NewSQLDBPool(db, defaultConnectTimeoutMillis))}, nil)
	small := `SELECT COUNT(*) AS n FROM
		information_schema.COLLATIONS a,
		information_schema.COLLATIONS b
		WHERE SHA2(CONCAT(a.ID, b.ID), 256) > ''`
	ok, err := seamExecute(plain, small, nil, statementIntent{Write: false})
	if err != nil || rowInt(t, ok[0], "n") <= 0 {
		t.Fatalf("unconfigured small heavy query should complete, got rows=%v err=%v", ok, err)
	}
}

// maxPool is the SOLE cap: BuildRoutingConfig CONSTRUCTS the *sql.DB via the factory from the resolved
// config, so SetMaxOpenConns = maxPool at construction. 5 concurrent slow queries against a maxPool=2
// pool ⇒ at most 2 connections live mid-flight. Deleting maxPool (⇒ default 10) lets all 5 open.
// @verifies CONF-8
func TestPhaseCConfigMaxPoolSoleCapLivePG(t *testing.T) {
	phaseCGated(t)
	// Ensure the go schema exists so the connection is valid; queries here are just pg_sleep (no table).
	prep := openPhaseCPG(t)
	prep.Close()

	pgConn := ConnectionConfig{Driver: "postgres",
		Host: envOr("TEST_DB_HOST", "localhost"), Port: int(atoiOr(envOr("TEST_DB_PORT", "5433"), 5433)),
		Database: envOr("TEST_DB_NAME", "testdb"), User: envOr("TEST_DB_USER", "testuser"), Password: envOr("TEST_DB_PASSWORD", "testpass")}

	// Capture the constructed *sql.DB so we can read its live Stats().OpenConnections. The factory's
	// `max` comes ONLY from cfg.MaxPool — there is no other cap.
	var captured *sql.DB
	capturingFactory := func(cfg ResolvedConnectionConfig, role string) (BuiltPool, error) {
		bp, err := PgPoolFactory()(cfg, role)
		if err != nil {
			return BuiltPool{}, err
		}
		captured = bp.Pool.(*SQLDBPool).db
		return bp, nil
	}

	cfg := pgConn
	cfg.MaxPool = intPtr(2)
	cfg.KeepAlive = boolPtr(true)
	cfg.KeepAliveInitialDelayMillis = intPtr(3000)
	built, err := BuildRoutingConfig([]ConnectionSetup{{Config: cfg, PoolFactory: capturingFactory}})
	if err != nil {
		t.Fatal(err)
	}
	ctx := testCtxRouting(built.Routing, nil)
	if captured == nil {
		t.Fatal("factory did not capture the *sql.DB")
	}
	// maxPool reached the *sql.DB at CONSTRUCTION (Stats().MaxOpenConnections).
	if captured.Stats().MaxOpenConnections != 2 {
		t.Fatalf("MaxOpenConnections = %d, want 2 (maxPool applied at construction)", captured.Stats().MaxOpenConnections)
	}

	// Fire 5 concurrent slow queries; the pool CANNOT exceed maxPool=2 mid-flight.
	var wg sync.WaitGroup
	fire := func(c *ExecutionContext, n int) {
		for i := 0; i < n; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				w := c.withScope() // each query is a separate request
				defer w.closeScope()
				_, _ = seamExecute(w, "SELECT pg_sleep(0.25) AS d", nil, statementIntent{Write: false})
			}()
		}
	}
	fire(ctx, 5)
	time.Sleep(120 * time.Millisecond)
	mid := captured.Stats().OpenConnections
	if mid > 2 {
		t.Fatalf("mid-flight OpenConnections = %d, want <= 2 (maxPool cap)", mid)
	}
	wg.Wait()

	// MUTATION (RED): DELETE maxPool (⇒ default 10); the SAME 5 concurrent queries open > 2
	// connections at once. If maxPool were dead surface (always 2), this would ALSO cap at 2 and
	// falsely pass — it does NOT, proving maxPool is the load-bearing sole cap.
	var capturedM *sql.DB
	capturingM := func(cfg ResolvedConnectionConfig, role string) (BuiltPool, error) {
		bp, err := PgPoolFactory()(cfg, role)
		if err != nil {
			return BuiltPool{}, err
		}
		capturedM = bp.Pool.(*SQLDBPool).db
		return bp, nil
	}
	builtM, err := BuildRoutingConfig([]ConnectionSetup{{Config: pgConn /* NO MaxPool ⇒ default 10 */, PoolFactory: capturingM}})
	if err != nil {
		t.Fatal(err)
	}
	mctx := testCtxRouting(builtM.Routing, nil)
	fire(mctx, 5)
	time.Sleep(120 * time.Millisecond)
	midM := capturedM.Stats().OpenConnections
	if midM <= 2 {
		t.Fatalf("uncapped mid-flight OpenConnections = %d, want > 2 (RED if maxPool were 'always 2')", midM)
	}
	wg.Wait()
	_ = builtM.Close()

	// closeAllPools closed the first pool: a query after close fails (proves the close is real).
	if err := built.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	if _, err := seamExecute(ctx, "SELECT 1", nil, statementIntent{Write: false}); err == nil {
		t.Fatal("query after closeAllPools must fail (pool closed)")
	}
}

// phaseCLiveLeg is one live engine: the connection config pointing at the docker service + the
// factory that builds its pool.
type phaseCLiveLeg struct {
	name    string
	config  ConnectionConfig
	factory PoolFactory
}

func phaseCLiveLegs() []phaseCLiveLeg {
	return []phaseCLiveLeg{
		{"postgres", ConnectionConfig{Driver: "postgres",
			Host: envOr("TEST_DB_HOST", "localhost"), Port: int(atoiOr(envOr("TEST_DB_PORT", "5433"), 5433)),
			Database: envOr("TEST_DB_NAME", "testdb"), User: envOr("TEST_DB_USER", "testuser"), Password: envOr("TEST_DB_PASSWORD", "testpass")},
			PgPoolFactory()},
		{"mysql", ConnectionConfig{Driver: "mysql",
			Host: envOr("TEST_MYSQL_HOST", "127.0.0.1"), Port: int(atoiOr(envOr("TEST_MYSQL_PORT", "3307"), 3307)),
			Database: envOr("TEST_MYSQL_DB", "testdb"), User: envOr("TEST_MYSQL_USER", "testuser"), Password: envOr("TEST_MYSQL_PASSWORD", "testpass")},
			MysqlPoolFactory()},
	}
}

// connectTimeoutMillis bounds the WAIT for a free connection: with maxPool=1 and the pool's one
// connection held, a statement fails with context.DeadlineExceeded once it has waited
// connectTimeoutMillis; when the held connection is released inside the bound, the waiting statement
// gets it and succeeds. connectTimeoutMillis=0 is no limit: the statement is still waiting well past
// where a bound would have fired, and gets the connection once it is released.
// @verifies CONF-8
// @verifies FR-041-05, FR-041-06
func TestPhaseCConfigConnectTimeoutBoundsWaitLive(t *testing.T) {
	phaseCGated(t)
	const timeoutMs = 400
	const bound = timeoutMs * time.Millisecond
	type result struct {
		err     error
		elapsed time.Duration
	}
	for _, leg := range phaseCLiveLegs() {
		t.Run(leg.name, func(t *testing.T) {
			// singleConnection builds a routed ctx over a maxPool=1 pool and returns it with the pool.
			singleConnection := func(connectTimeoutMillis int) (*ExecutionContext, connPool) {
				cfg := leg.config
				cfg.MaxPool = intPtr(1)
				cfg.ConnectTimeoutMillis = intPtr(connectTimeoutMillis)
				var pool connPool
				capturing := func(c ResolvedConnectionConfig, role string) (BuiltPool, error) {
					bp, err := leg.factory(c, role)
					pool = bp.Pool
					return bp, err
				}
				built, err := BuildRoutingConfig([]ConnectionSetup{{Config: cfg, PoolFactory: capturing}})
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = built.Close() })
				return testCtxRouting(built.Routing, nil), pool
			}
			// executeAsync runs one statement on ctx and delivers its outcome and duration.
			executeAsync := func(ctx *ExecutionContext) <-chan result {
				done := make(chan result, 1)
				go func() {
					start := time.Now()
					_, err := seamExecute(ctx, "SELECT 1 AS x", nil, statementIntent{Write: false})
					done <- result{err, time.Since(start)}
				}()
				return done
			}
			// awaitResult waits for a statement; one still waiting after limit is RED, not a hung test.
			awaitResult := func(done <-chan result, limit time.Duration, what string) result {
				select {
				case r := <-done:
					return r
				case <-time.After(limit):
					t.Fatalf("%s: statement still waiting for a connection after %v", what, limit)
					return result{}
				}
			}

			ctx, pool := singleConnection(timeoutMs)
			held, err := pool.Acquire() // the pool's only connection
			if err != nil {
				t.Fatal(err)
			}
			r := awaitResult(executeAsync(ctx), bound+5*time.Second, fmt.Sprintf("connectTimeoutMillis=%d", timeoutMs))
			if !errors.Is(r.err, context.DeadlineExceeded) {
				t.Fatalf("statement on an exhausted pool: err = %v, want context.DeadlineExceeded", r.err)
			}
			if r.elapsed < bound || r.elapsed > bound+1500*time.Millisecond {
				t.Fatalf("statement gave up after %v, want within [%v, %v+1.5s]", r.elapsed, bound, bound)
			}

			const freeAfter = 100 * time.Millisecond
			go func() {
				time.Sleep(freeAfter)
				_ = pool.Release(held, false)
			}()
			r = awaitResult(executeAsync(ctx), bound+5*time.Second, "connection freed in time")
			if r.err != nil {
				t.Fatalf("statement after the held connection was freed in time: %v", r.err)
			}
			if r.elapsed < freeAfter || r.elapsed >= bound {
				t.Fatalf("statement took %v, want within [%v, %v) (it waits for the freed connection)", r.elapsed, freeAfter, bound)
			}

			unboundedCtx, unboundedPool := singleConnection(0)
			heldForever, err := unboundedPool.Acquire()
			if err != nil {
				t.Fatal(err)
			}
			waiting := executeAsync(unboundedCtx)
			select {
			case r := <-waiting:
				t.Fatalf("connectTimeoutMillis=0: statement gave up after %v (err: %v), want no limit", r.elapsed, r.err)
			case <-time.After(bound + time.Second):
			}
			_ = unboundedPool.Release(heldForever, false)
			if r := awaitResult(waiting, 5*time.Second, "connectTimeoutMillis=0 after release"); r.err != nil {
				t.Fatalf("connectTimeoutMillis=0: statement after the connection was released: %v", r.err)
			}
		})
	}
}

// idleTimeoutMillis closes UNUSED pooled connections: two released connections stay open in the pool,
// and are closed once idle for idleTimeoutMillis (Stats().MaxIdleTimeClosed). A pool with the default
// (10000) still holds both at that moment, so the closing is the configured timeout's doing — and that
// pool runs with keepAlive (300 ms probe delay), which is TCP keepalive on the socket, not a lifetime:
// two cleaner sweeps later nothing has been closed for its age (Stats().MaxLifetimeClosed == 0).
// @verifies CONF-11, CONF-8
// @verifies FR-041-07
func TestPhaseCConfigIdleTimeoutClosesIdleLive(t *testing.T) {
	phaseCGated(t)
	for _, leg := range phaseCLiveLegs() {
		t.Run(leg.name, func(t *testing.T) {
			build := func(idleTimeoutMillis *int, keepAlive bool) (*SQLDBPool, *sql.DB) {
				cfg := leg.config
				cfg.MaxPool = intPtr(2)
				cfg.IdleTimeoutMillis = idleTimeoutMillis
				cfg.KeepAlive = boolPtr(keepAlive)
				cfg.KeepAliveInitialDelayMillis = intPtr(300)
				bp, err := leg.factory(resolveConnectionConfig(cfg), "reader")
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = bp.Close() })
				pool := bp.Pool.(*SQLDBPool)
				return pool, pool.db
			}
			useTwo := func(pool *SQLDBPool) {
				a, err := pool.Acquire()
				if err != nil {
					t.Fatal(err)
				}
				b, err := pool.Acquire()
				if err != nil {
					t.Fatal(err)
				}
				_ = pool.Release(a, false)
				_ = pool.Release(b, false)
			}
			shortPool, short := build(intPtr(300), false)
			// default idleTimeoutMillis; keepAlive with a 300 ms probe delay must not shorten the lifetime
			longPool, long := build(nil, true)
			useTwo(shortPool)
			useTwo(longPool)
			longReleased := time.Now()
			for name, db := range map[string]*sql.DB{"idleTimeoutMillis=300": short, "default": long} {
				if s := db.Stats(); s.Idle != 2 {
					t.Fatalf("%s: right after release Idle = %d (closed %d), want 2 — a released connection stays open", name, s.Idle, s.MaxIdleClosed)
				}
			}
			deadline := time.Now().Add(5 * time.Second)
			for {
				s := short.Stats()
				if s.Idle == 0 && s.MaxIdleTimeClosed == 2 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("idleTimeoutMillis=300: after 5s Idle = %d, MaxIdleTimeClosed = %d, want 0 / 2", s.Idle, s.MaxIdleTimeClosed)
				}
				time.Sleep(50 * time.Millisecond)
			}
			// database/sql's cleaner sweeps at most once a second; give a lifetime bound two sweeps.
			time.Sleep(time.Until(longReleased.Add(2100 * time.Millisecond)))
			if s := long.Stats(); s.Idle != 2 || s.MaxIdleTimeClosed != 0 || s.MaxLifetimeClosed != 0 {
				t.Fatalf("default idleTimeoutMillis + keepAlive(300ms): Idle = %d, MaxIdleTimeClosed = %d, MaxLifetimeClosed = %d, want 2 / 0 / 0",
					s.Idle, s.MaxIdleTimeClosed, s.MaxLifetimeClosed)
			}
		})
	}
}

// ── small helpers (row extraction) ──────────────────────────────────────────

func rowInt(t *testing.T, w wire.WireValue, key string) int64 {
	t.Helper()
	cell := rowOf(w)[key]
	switch n := cell.(type) {
	case float64:
		return int64(n)
	case int64:
		return n
	case string:
		return atoiOr(n, -1)
	default:
		t.Fatalf("cell %q is not numeric: %T (%v)", key, cell, cell)
		return 0
	}
}

func rowStr(t *testing.T, w wire.WireValue, key string) string {
	t.Helper()
	s, _ := rowOf(w)[key].(string)
	return s
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func atoiOr(s string, def int64) int64 {
	var n int64
	if _, err := fmt.Sscanf(s, "%d", &n); err != nil {
		return def
	}
	return n
}

// confValue runs one SHOW / PRAGMA statement through the configured connection and returns the last
// column of its single row (MySQL `Value`, PG the setting, SQLite the pragma).
func confValue(t *testing.T, ctx context.Context, statement string) string {
	t.Helper()
	out, err := execPayload(ctx, sqlPayload(nil, statement, false))
	if err != nil {
		t.Fatalf("%s: %v", statement, err)
	}
	if len(out.Items) != 1 {
		t.Fatalf("%s: want exactly one row", statement)
	}
	entries := out.Items[0].Entries
	var v any
	if err := json.Unmarshal(appendJSON(nil, entries[len(entries)-1].Val), &v); err != nil {
		t.Fatalf("%s: %v", statement, err)
	}
	return fmt.Sprint(v)
}

func mysqlConfOf(t *testing.T) DBConfig {
	t.Helper()
	var port int
	_, _ = fmt.Sscan(envOr("TEST_MYSQL_PORT", "3307"), &port)
	return DBConfig{Driver: "mysql", Host: envOr("TEST_MYSQL_HOST", "127.0.0.1"), Port: port,
		Database: envOr("TEST_MYSQL_DB", "testdb"), User: envOr("TEST_MYSQL_USER", "testuser"), Password: envOr("TEST_MYSQL_PASSWORD", "testpass")}
}

func withDBModelConfig(t *testing.T, config DBConfig, body func(ctx context.Context)) {
	t.Helper()
	if err := DBModel.SetConfig(config, DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = CloseAllPools() }()
	if err := Middleware.Run(context.Background(), func(ctx context.Context) error { body(ctx); return nil }); err != nil {
		t.Fatal(err)
	}
}

// @verifies REQ-2, TX-1, FR-005-04
func TestStatementsOutsideTheTransactionWaitLive(t *testing.T) {
	phaseCGated(t)
	for _, config := range []DBConfig{pgConfOf(t), mysqlConfOf(t)} {
		t.Run(config.Driver, func(t *testing.T) { statementsOutsideTheTransactionWait(t, config) })
	}
}

// The MySQL session settings of a configured connection are sent once, when the connection is made: the
// session's SET count is the same after any number of statements.
// @verifies CONF-8
func TestMysqlSessionSettingsAreSentOncePerConnectionLive(t *testing.T) {
	phaseCGated(t)
	withDBModelConfig(t, mysqlConfOf(t), func(ctx context.Context) {
		const setCount = "SHOW SESSION STATUS LIKE 'Com_set_option'"
		atConnect := confValue(t, ctx, setCount)
		for i := 0; i < 20; i++ {
			confValue(t, ctx, "SHOW VARIABLES LIKE 'time_zone'")
		}
		if after := confValue(t, ctx, setCount); after != atConnect {
			t.Errorf("SET statements grew from %s to %s over 20 statements", atConnect, after)
		}
		if atConnect != "0" {
			t.Errorf("SET statements sent when the connection was made = %s, want 0 (no query timeout is set)", atConnect)
		}
	})
}

// setCountingPool counts the SET statements the runtime sends on its connections.
type setCountingPool struct {
	inner connPool
	sets  *atomic.Int32
}

type setCountingConn struct {
	poolConn
	sets *atomic.Int32
}

func (p *setCountingPool) Acquire() (poolConn, error) {
	c, err := p.inner.Acquire()
	if err != nil {
		return nil, err
	}
	return &setCountingConn{poolConn: c, sets: p.sets}, nil
}

func (p *setCountingPool) Release(c poolConn, destroy bool) error {
	return p.inner.Release(c.(*setCountingConn).poolConn, destroy)
}

func (c *setCountingConn) note(sql string) {
	if strings.HasPrefix(strings.ToUpper(strings.TrimSpace(sql)), "SET ") {
		c.sets.Add(1)
	}
}

func (c *setCountingConn) Execute(sql string, args []any) ([]wire.WireValue, error) {
	c.note(sql)
	return c.poolConn.Execute(sql, args)
}

func (c *setCountingConn) Run(sql string, args []any) (RunInfo, error) {
	c.note(sql)
	return c.poolConn.Run(sql, args)
}

// A configured query timeout reaches PostgreSQL in the connection startup: no SET statement is sent when a
// connection is taken for a request or for a statement, and the server reports the configured value.
// @verifies CONF-8, TX-6
func TestPostgresQueryTimeoutIsSentAtStartupNotPerRequestLive(t *testing.T) {
	phaseCGated(t)
	var sets atomic.Int32
	factory := func(cfg ResolvedConnectionConfig, role string) (BuiltPool, error) {
		built, err := PgPoolFactory()(cfg, role)
		if err != nil {
			return built, err
		}
		built.Pool = &setCountingPool{inner: built.Pool, sets: &sets}
		return built, nil
	}
	timeout := 5000
	conf := toConnectionConfig(pgConfOf(t))
	conf.QueryTimeout = &timeout
	built, err := BuildRoutingConfig([]ConnectionSetup{{Config: conf, PoolFactory: factory}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = built.Close() }()
	for request := 0; request < 3; request++ {
		err := Middleware.Run(context.Background(), func(goCtx context.Context) error {
			ctx := BindLeafTransport(ContextForRoutingCtx(goCtx, built.Routing), "postgres")
			for i := 0; i < 5; i++ {
				if got := confValue(t, ctx, "SHOW statement_timeout"); got != "5s" {
					t.Errorf("statement_timeout = %q, want 5s", got)
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	if n := sets.Load(); n != 0 {
		t.Errorf("%d SET statements were sent over 3 requests of 5 statements, want 0", n)
	}
}

func pgConfOf(t *testing.T) DBConfig {
	t.Helper()
	var port int
	_, _ = fmt.Sscan(envOr("TEST_DB_PORT", "5433"), &port)
	return DBConfig{Driver: "postgres", Host: envOr("TEST_DB_HOST", "127.0.0.1"), Port: port,
		Database: envOr("TEST_DB_NAME", "testdb"), User: envOr("TEST_DB_USER", "testuser"), Password: envOr("TEST_DB_PASSWORD", "testpass")}
}

// SearchPath given to SetConfig reaches the PostgreSQL connection.
// @verifies CONF-8
func TestSetConfigPassesSearchPathToPostgresLive(t *testing.T) {
	phaseCGated(t)
	config := pgConfOf(t)
	config.SearchPath = goPGSchema
	withDBModelConfig(t, config, func(ctx context.Context) {
		if got := confValue(t, ctx, "SHOW search_path"); got != goPGSchema {
			t.Errorf("search_path = %q, want %q", got, goPGSchema)
		}
		if got := confValue(t, ctx, "SHOW client_encoding"); got != "UTF8" {
			t.Errorf("client_encoding = %q, want UTF8", got)
		}
	})
}

// A search_path of the writer's own config applies to the writer's connections, and the reader keeps its own:
// both are sent when the connection is made.
// @verifies CONF-8
func TestWriterConfigSearchPathAppliesToTheWriterLive(t *testing.T) {
	phaseCGated(t)
	readerConf, writerConf := pgConfOf(t), pgConfOf(t)
	readerConf.SearchPath = goPGSchema
	writerConf.SearchPath = "public"
	if err := DBModel.SetConfig(readerConf, DBConfigOptions{WriterConfig: &writerConf}); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = CloseAllPools() }()
	err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		if got := confValue(t, ctx, "SHOW search_path"); got != goPGSchema {
			t.Errorf("reader search_path = %q, want %q", got, goPGSchema)
		}
		return DBModel.WithWriter(ctx, func(ctx context.Context) error {
			if got := confValue(t, ctx, "SHOW search_path"); got != "public" {
				t.Errorf("writer search_path = %q, want public", got)
			}
			return nil
		})
	})
	if err != nil {
		t.Fatal(err)
	}
}

// A MySQL database opened from a DSN that names a charset keeps it: the default collation does not replace it.
// @verifies CONF-8, CONF-10
func TestMysqlDSNCharsetIsKeptLive(t *testing.T) {
	phaseCGated(t)
	dsn := fmt.Sprintf("%s:%s@tcp(%s:%s)/%s?charset=latin1",
		envOr("TEST_MYSQL_USER", "testuser"), envOr("TEST_MYSQL_PASSWORD", "testpass"),
		envOr("TEST_MYSQL_HOST", "127.0.0.1"), envOr("TEST_MYSQL_PORT", "3307"), envOr("TEST_MYSQL_DB", "testdb"))
	db, err := OpenMysql(dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var name, got string
	if err := db.QueryRow("SHOW VARIABLES LIKE 'character_set_connection'").Scan(&name, &got); err != nil {
		t.Fatal(err)
	}
	if got != "latin1" {
		t.Errorf("character_set_connection = %q, want latin1", got)
	}
}

// A TIMESTAMP is read as the server returns it in the session's time zone (nothing is added or subtracted
// here), and the library leaves the session's time zone at the server's.
// @verifies CONF-10
func TestMysqlTimestampIsReadInTheSessionTimeZoneLive(t *testing.T) {
	phaseCGated(t)
	db := openPhaseCMysql(t)
	defer db.Close()
	const table = "conf_time_zone"
	for _, s := range []string{
		"DROP TABLE IF EXISTS " + table,
		"CREATE TABLE " + table + " (id INT PRIMARY KEY, at TIMESTAMP NOT NULL)",
	} {
		if _, err := db.Exec(s); err != nil {
			t.Fatal(err)
		}
	}
	defer func() { _, _ = db.Exec("DROP TABLE IF EXISTS " + table) }()
	withDBModelConfig(t, mysqlConfOf(t), func(ctx context.Context) {
		// (2) a new connection keeps the server's time zone.
		if got := confValue(t, ctx, "SELECT @@session.time_zone = @@global.time_zone AS same"); got != "1" {
			t.Errorf("session time_zone equals global time_zone = %q, want 1", got)
		}
		// (1) the same connection: write in +00:00, read in +09:00.
		err := DBModel.Transaction(ctx, func(txCtx context.Context) error {
			if _, e := execPayload(txCtx, sqlPayload(nil, "SET time_zone = '+00:00'", false)); e != nil {
				return e
			}
			_, e := execPayload(txCtx, sqlPayload(nil, "INSERT INTO "+table+" (id, at) VALUES (1, '2026-01-02 03:04:05')", true))
			return e
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := execPayload(ctx, sqlPayload(nil, "SET time_zone = '+09:00'", false)); err != nil {
			t.Fatal(err)
		}
		got := confValue(t, ctx, "SELECT at FROM "+table+" WHERE id = 1")
		t.Logf("TIMESTAMP read in +09:00: %q", got)
		if !strings.Contains(got, "2026-01-02") || !strings.Contains(got, "12:04:05") {
			t.Errorf("TIMESTAMP = %q, want 2026-01-02 12:04:05", got)
		}
	})
}

// An UPDATE that writes the value a row already holds reports the rows it matched (1), as the TypeScript
// driver does, not the rows it changed (0).
// @verifies RAW-2-01, FR-022-01
func TestMysqlUpdateReportsMatchedRowsLive_mysql(t *testing.T) {
	phaseCGated(t)
	db := openPhaseCMysql(t)
	defer db.Close()
	const table = "conf_found_rows"
	for _, s := range []string{
		"DROP TABLE IF EXISTS " + table,
		"CREATE TABLE " + table + " (id INT PRIMARY KEY, v VARCHAR(8))",
		"INSERT INTO " + table + " VALUES (1, 'a')",
	} {
		if _, err := db.Exec(s); err != nil {
			t.Fatal(err)
		}
	}
	defer func() { _, _ = db.Exec("DROP TABLE IF EXISTS " + table) }()
	withDBModelConfig(t, mysqlConfOf(t), func(ctx context.Context) {
		err := DBModel.Transaction(ctx, func(txCtx context.Context) error {
			out, err := execPayload(txCtx, sqlPayload(nil, "UPDATE "+table+" SET v = 'a' WHERE id = 1", true))
			if err != nil {
				return err
			}
			if got := out.Items[0].Get("changes").AsInt(); got != 1 {
				t.Errorf("rows reported by an UPDATE to the same value = %d, want 1 (matched)", got)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	})
}

// A request holds one connection of a caller's db of several connections: its statements outside a transaction run
// on that one, also when the caller takes another connection of the db (its own *sql.Tx) in between.
// @verifies REQ-2-01, FR-005-01
func TestCallersPoolStatementsOfARequestRunOnOneConnectionLive(t *testing.T) {
	phaseCGated(t)
	for _, c := range []struct {
		name, idSQL string
		open        func(*testing.T) *sql.DB
	}{
		{"postgres", "SELECT pg_backend_pid() AS id", openPgIso},
		{"mysql", "SELECT CONNECTION_ID() AS id", func(t *testing.T) *sql.DB { return openMysqlReturningDSN(t, "") }},
	} {
		t.Run(c.name, func(t *testing.T) {
			db := c.open(t)
			t.Cleanup(func() { _ = db.Close() })
			db.SetMaxOpenConns(4)
			if err := Middleware.Run(context.Background(), func(goCtx context.Context) error {
				ctx := ContextForDBCtx(goCtx, db)
				first, err := RawQuery(ctx, c.idSQL, nil)
				if err != nil {
					return err
				}
				own, err := db.BeginTx(goCtx, nil)
				if err != nil {
					return err
				}
				defer own.Rollback() //nolint:errcheck
				second, err := RawQuery(ctx, c.idSQL, nil)
				if err != nil {
					return err
				}
				if a, b := cellInt(first[0], "id"), cellInt(second[0], "id"); a != b {
					t.Fatalf("the two statements ran on connections %d and %d, want one", a, b)
				}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
		})
	}
}
