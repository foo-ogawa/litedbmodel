// litedbmodel v2 SCP — the **ExecutionContext + central seamExecute/seamRun seam** (Phase A / #77, go).
//
// The Go port of the TS contract-defining artifact `src/scp/exec-context.ts` (#75), mirroring the
// rust port `rust/litedbmodel_runtime/src/exec_context.rs` (#76). It replaces the raw `db SQLDB`
// threaded through the leaf transport ([seamExecute] / [seamRun]) with an [ExecutionContext]
// that carries:
//
//  1. a **connection provider** — [ExecutionContext.connectionFor](intent) resolves WHICH connection
//     a statement runs on (the tx-owned connection, else the primary db; Phase A wires only the
//     tx-owned + single-DB cases, reader/writer/named-DB are B/C/D on this seam);
//  2. a **middleware chain** — [ExecutionContext.Middleware], wrapping every SQL (empty in Phase A =
//     passthrough; the registration API is Phase D — this is only the hook point);
//  3. a **pinned tx connection** — a tx-scoped ctx pins ONE owned connection so every statement in a
//     transaction body of the tx's own database (an unnamed one, or one naming that database) runs on it (per-execution connection
//     ownership, §3).
//
// # The central seam (§2) — ALL SQL funnels through here
//
//	Execute(ctx, sql, params, intent) -> []wire.WireValue  // SELECT / RETURNING reads
//	Run(ctx, sql, params, intent)     -> RunInfo      // INSERT/UPDATE/DELETE, BEGIN/COMMIT/ROLLBACK
//
// Both do the SAME three things, in order:
//
//	① run the middleware chain (empty ⇒ passthrough, behavior unchanged);
//	② resolve the connection via ctx.connectionFor(intent);
//	③ execute on that connection (the ONLY driver contact point).
//
// Every direct db.Query / db.Exec in the read / tx / relation path is replaced by a call through
// this seam. A grep for `.Query(` / `.Exec(` outside the connection adapters (queryRows / execWrite,
// which ARE the ONE driver contact) comes up empty in the runtime SQL path — that is the AC.
//
// # ONE interface, not sync/async-bifurcated (contract flag)
//
// The TS reference bifurcates into ExecutionContext/execute (better-sqlite3, sync) and
// AsyncExecutionContext/executeAsync (pg/mysql2, async) because that split is TS-runtime specific.
// Per the #77 contract flags the Go port **collapses to ONE interface**: Go's database/sql surface
// is a single blocking API over a goroutine-safe connection pool (a *sql.DB) — there is exactly ONE
// [ExecutionContext] / one [seamExecute] / one [seamRun]. There is likewise **no executeSafeIntegers** —
// that is a better-sqlite3 #59 BIGINT toggle; Go / PG / MySQL return BIGINT natively (int64 / string
// via scanCell), so the read seam is a plain execute.
//
// # Per-execution connection ownership (§3) — the concurrent-tx fix
//
// A transaction checks out ONE OWNED connection via db.Conn() → a *sql.Conn (Go's connection-owning
// primitive that keeps tx-control OBSERVABLE: it binds exactly one pooled connection for the tx's whole
// lifetime, the analogue of v1 `PoolTransaction`), pins it into a tx-scoped [ExecutionContext] threaded
// on a context.Context, then issues its OWN tx-control (SET/BEGIN/COMMIT/ROLLBACK) as REAL SQL THROUGH
// the seam ([seamRun] on the pinned conn) so a middleware OBSERVES it — full TS parity (Phase D / #94). The
// body's every statement of the tx's own database (an unnamed one, or one naming that database) resolves that *sql.Conn via connectionFor; a conn whose
// transaction did not end in a completed COMMIT/ROLLBACK is DESTROYED on release (see [releaseSQLConn]). Concurrent transactions each own a
// DISTINCT *sql.Conn over a DISTINCT pooled connection ⇒ isolated. There is NO driver-global tx slot,
// and no *sql.Tx (whose BEGIN/Commit/Rollback are opaque method calls the seam can't observe); this
// seam makes ownership central + explicit + middleware-visible, and forbids any shared-tx state.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// ── Statement intent & the driver contact (§5) ────────────────────────────────

// statementIntent is what a statement needs from the connection provider (§3): whether it writes (so
// it must go to a writer / the tx-owned connection, never a read replica) and an optional named DB
// (multi-DB routing, Phase B). Phase A resolves only Write (tx-owned vs. primary) and ignores DB
// (single DB); the field is in the contract now so B/C/D extend the resolver — not the seam.
// @implements RW-1
type statementIntent struct {
	// Write is true when the statement writes (INSERT/UPDATE/DELETE or BEGIN/COMMIT/ROLLBACK) ⇒ the
	// writer / tx connection.
	Write bool
	// DB is the named-DB routing key (multi-DB, Phase B). "" ⇒ the primary DB.
	DB string
	// Read is how the connection reads the statement's rows besides the statement ([readSpec]): on MySQL, which has no
	// RETURNING, the plan of the primary keys of the rows a write writes, and the passthrough columns. nil ⇒ none.
	Read *readSpec
	// Postgres says the statement runs on PostgreSQL, whose args [pgArgs] binds.
	Postgres bool
}

// RunInfo is a non-returning write summary (INSERT/UPDATE/DELETE affected + last insert id), the
// analogue of better-sqlite3's `{changes, lastInsertRowid}`.
// @implements CRUD-4, RAW-2
type RunInfo struct {
	Changes         int64
	LastInsertRowid int64
}

// ── The ONE driver contact point (§5) — a Connection ──────────────────────────

// Connection is the ONE driver contact point (§5): a resolved connection a statement runs on.
// Outside a tx this wraps the primary SQLDB (a *sql.DB — a pooled connection per call); inside a tx
// it wraps the tx-owned *sql.Conn (via connSQLDB). The seam is the ONLY caller; the runtime SQL path
// never touches a db.Query / db.Exec directly.
// @implements RW-1
type stmtConn interface {
	// Execute runs a SELECT / RETURNING statement; returns the raw rows.
	Execute(sql string, args []any) ([]wire.WireValue, error)
	// Run runs a non-returning write / DDL / tx-control statement; returns the affected summary.
	Run(sql string, args []any) (RunInfo, error)
}

// dbConnection adapts a raw SQLDB (the primary db — a *sql.DB, the NON-tx path; the tx path pins a
// *sql.Conn via connSQLDB instead) to the [stmtConn] seam. seamExecute/seamRun are the SAME queryRows /
// execWrite the runtime used directly before the seam — so a ctx built via [ContextForDBCtx] is
// byte-identical to the old raw-db path (the
// backward-compat wrapper, §6). It is the ONE place a db.Query / db.Exec is issued.
// @implements RW-1
type dbConnection struct {
	db SQLDB
}

// @implements RW-1
func (c dbConnection) Execute(sql string, args []any) ([]wire.WireValue, error) {
	return queryRows(c.db, sql, args)
}

// @implements RW-1
func (c dbConnection) Run(sql string, args []any) (RunInfo, error) {
	changes, lastInsert, err := execWrite(c.db, sql, args)
	if err != nil {
		return RunInfo{}, err
	}
	return RunInfo{Changes: changes, LastInsertRowid: lastInsert}, nil
}

// ── Middleware chain (§4) — the hook point (empty in Phase A) ──────────────────

// SeamNext is the terminal of a middleware chain: resolve the connection + execute (the seam's ②③).
// @implements GEN-13
type SeamNext[T any] func(sql string, args []any) (T, error)

// ReadMiddleware / WriteMiddleware wrap a statement, delegating to `next` (Phase D supplies the
// registration API). Kept homogeneous per result type (rows / a run summary) so the fold is
// monomorphic — ONE registration shape per seam.
// @implements GEN-13
type ReadMiddleware func(sql string, args []any, next SeamNext[Rows]) (Rows, error)

// @implements GEN-13
type WriteMiddleware func(sql string, args []any, next SeamNext[RunInfo]) (RunInfo, error)

// middlewareChain is the ordered middleware chain a ctx carries (§4). wrapRead/wrapWrite fold the
// middlewares around `next` (the connection-resolve + execute terminal). An EMPTY chain is a pure
// passthrough — wrap returns next(sql, args) verbatim, so Phase A behavior is byte-identical.
//
// A chain resolves its middlewares from a [middlewareSource] at EACH wrap (mirror the TS
// MiddlewareStackSource) rather than capturing a fixed slice at construction — so a middleware
// REGISTERED after the ctx was built (the normal register-then-query order), and a per-execution-scope
// registry (concurrent isolation, Phase D), are both honored. A nil source ⇒ a fixed empty chain (the
// Phase A backward-compat passthrough: no registration surface ⇒ nothing to resolve ⇒ byte-identical).
// @implements GEN-13
type middlewareChain struct {
	// source resolves the CURRENT SQL-level middlewares (read + write), outermost-first, at wrap time.
	// nil ⇒ a guaranteed-empty passthrough chain (Phase A). Set by [ContextForDBCtx] et al. to read the
	// per-scope registry carried on the ctx's Go context.Context (Phase D).
	source middlewareSource
}

// middlewareSource resolves the live SQL-level middlewares (read + write slices, index 0 = outermost)
// at each wrap. The Phase D registry-backed source reads the current execution scope's stack.
// @implements GEN-13
type middlewareSource func() (read []ReadMiddleware, write []WriteMiddleware)

// newMiddlewareChain returns a new empty chain (Phase A default — a nil-source pure passthrough).
// @implements GEN-13
func newMiddlewareChain() *middlewareChain { return &middlewareChain{} }

// newSourcedChain returns a chain whose middlewares are resolved from `source` at each wrap (Phase D).
// @implements GEN-13
func newSourcedChain(source middlewareSource) *middlewareChain {
	return &middlewareChain{source: source}
}

// resolve returns the current read + write middleware slices (index 0 = outermost), or (nil, nil) for
// a nil-source Phase A chain.
// @implements GEN-13
func (m *middlewareChain) resolve() (read []ReadMiddleware, write []WriteMiddleware) {
	if m.source == nil {
		return nil, nil
	}
	return m.source()
}

// wrapRead folds the READ chain around `next`, then invokes it. Empty ⇒ next(sql, args) verbatim.
// @implements GEN-13
func (m *middlewareChain) wrapRead(sql string, args []any, next SeamNext[[]wire.WireValue]) ([]wire.WireValue, error) {
	read, _ := m.resolve()
	if len(read) == 0 {
		return next(sql, args) // fast path: no middleware ⇒ byte-identical passthrough
	}
	fn := func(s string, p []any) (Rows, error) {
		rows, err := next(s, p)
		return Rows{rows}, err
	}
	for i := len(read) - 1; i >= 0; i-- {
		mw := read[i]
		inner := fn
		fn = func(s string, p []any) (Rows, error) { return mw(s, p, inner) }
	}
	out, err := fn(sql, args)
	return out.rows, err
}

// wrapWrite folds the WRITE chain around `next`, then invokes it. Empty ⇒ next(sql, args) verbatim.
// @implements GEN-13
func (m *middlewareChain) wrapWrite(sql string, args []any, next SeamNext[RunInfo]) (RunInfo, error) {
	_, write := m.resolve()
	if len(write) == 0 {
		return next(sql, args) // fast path: no middleware ⇒ byte-identical passthrough
	}
	fn := next
	for i := len(write) - 1; i >= 0; i-- {
		mw := write[i]
		inner := fn
		fn = func(s string, p []any) (RunInfo, error) { return mw(s, p, inner) }
	}
	return fn(sql, args)
}

// ── The ExecutionContext (§2 / §5) — ONE interface ────────────────────────────

// ExecutionContext is threaded (via context.Context, the Go-idiomatic decision — §3 table) through
// the leaf transport and the central seamExecute/seamRun seam in place of a
// raw `db SQLDB`. It carries the connection provider (the primary db + an optional pinned tx
// connection), the middleware chain, and derives a tx-scoped ctx via [ExecutionContext.withTxConnection].
//
// It also carries a context.Context (Go-idiomatic ctx propagation): the SAME Context flows into the
// derived tx-scoped ctx so a future cancellation / deadline (Phase C) threads through the seam
// without a signature change.
// @implements REQ-1, RW-1
type ExecutionContext struct {
	// ctx is the Go context.Context this execution rides (cancellation / deadline / values). Phase A
	// carries it verbatim; the seam does not yet consult it (database/sql's non-Context Query/Exec
	// stay byte-identical to the pre-seam path), but it is threaded so B/C/D add ctx-aware execution
	// on this SAME field without re-plumbing every caller.
	ctx context.Context //nolint:containedctx // the SCP ExecutionContext deliberately carries the Go ctx (§3 propagation)
	// db is the primary connection provider (the non-tx path) — a *sql.DB (each Query/Exec = one
	// pooled conn) or an in-proc SQLite handle.
	db SQLDB
	// middleware is the chain wrapping every SQL (§4). Empty in Phase A.
	middleware *middlewareChain
	// pinned is the tx-owned connection (present ⇒ this is a tx-scoped ctx; every statement
	// of the tx's own database (an unnamed one, or one naming that database) resolves it). nil outside a transaction.
	pinned stmtConn
	// readOnly is the READ-ONLY marker (Phase B / #83 write=tx guard — mirror v1 `withWriter` / the
	// TS `withReadOnly` ALS marker / rust `read_only`): a write in a read-only-scoped ctx is REJECTED
	// ([writeInReadOnly]). The explicit-ctx analogue of the TS async-local read-only marker; derived
	// via [ExecutionContext.WithReadOnly].
	readOnly bool
	// routing is the Phase C (#89) connection-routing config (the multi-DB [connectionRegistry]).
	// nil ⇒ the Phase A/B single-primary-db path (connectionFor returns the
	// primary-db connection, byte-identical). Non-nil ⇒ connectionFor completes its resolution steps
	// 2-4 (reader/writer split, writer scope, named-DB) via [resolvePool]. Set by [ContextForRoutingCtx].
	routing *RoutingConfig
	// writerScope is the Phase C (#89) [WithWriter] marker (the explicit-ctx analogue of the TS
	// withWriter async-local): the names of the databases ([effectiveConnection]) whose READs route to
	// their WRITER pool (read-your-writes), and — because WithWriter also sets readOnly — any write is
	// rejected. Derived via [ExecutionContext.WithWriter]; a derivation never modifies its parent's list.
	writerScope []string
	// connection is the NAMED DB this ctx's TRANSACTIONS open on (Phase C-2 multi-DB):
	// [ExecutionContext.acquireTxConnection] resolves the WRITER pool of THIS name. "" ⇒ the default
	// connection; ignored when routing is nil (the Phase A/B single-db path). A STATEMENT names its DB
	// per call ([statementIntent.DB]) — a transaction cannot, because the covered plane's tx boundary
	// ([WithAmbientTransaction]) takes no connection name, so the tx's target rides on the ctx. Derived via
	// [ExecutionContext.WithConnectionName]; twin of python `ExecutionContext._connection` (read by
	// `begin_tx`) and of the `connection` argument rust `transaction_on` / TS `withTransactionAsync` /
	// php `routedTransaction` take.
	connection string
	// outer is the ctx of a transaction of another database this one was derived in: its statements still reach it by name.
	outer *ExecutionContext
	// given is the connection the application gave the transaction of this ctx ([TransactionOptions].Connection).
	given *AcquiredConnection
	// scope is the connection scope this ctx runs in (see [Middleware.Run] and the request scope of a net/http
	// request): the table of owned connections (one per pool) the scope's statements and transactions run on.
	// nil ⇒ no scope: SQL fails with [SqlOutsideScopeError]. Every derivation shares it.
	scope *connScope
}

// withScope derives a ctx that begins a connection scope of its own (a transaction outside any scope, and
// the tests, use it); closeScope ends it. Inside a scope a statement takes the scope's one connection of its
// pool (opened by the first statement that needs it); once a database has used its writer pool the scope
// stays on that writer connection until it ends; statements on a connection run one at a time; a transaction
// holds the connection from BEGIN to COMMIT/ROLLBACK, and a statement the scope issues meanwhile outside it, or a
// second transaction, waits for the end. Derived ctxs share it.
// @implements REQ-2, REQ-3
func (c *ExecutionContext) withScope() *ExecutionContext {
	d := *c
	d.scope = newConnScope()
	return &d
}

// closeScope ends the connection scope: every connection it holds returns to its pool (a broken one is
// destroyed). It acts on the scope shared by this ctx and every ctx derived from it, and is safe to call
// more than once. A statement issued after it takes a connection per statement.
// @implements REQ-2
func (c *ExecutionContext) closeScope() error {
	if c.scope == nil {
		return nil
	}
	return c.scope.close()
}

// registryChainFor builds the Phase D middleware chain for a ctx riding `goCtx`: it resolves the
// current execution scope's registry (carried on `goCtx`, else the process-global default) at EACH
// wrap. When no middleware is registered the resolved slices are empty ⇒ the seam is a byte-identical
// passthrough (the conformance / livedb / bench runners register none). This is the Go analogue of the
// TS `new middlewareChain(activeSqlMiddlewares)` — the chain reads the LIVE ambient/scope stack, not a
// snapshot, so a register-then-query order and per-scope isolation both resolve correctly.
// @implements GEN-13
func registryChainFor(goCtx context.Context) *middlewareChain {
	return newSourcedChain(func() ([]ReadMiddleware, []WriteMiddleware) {
		return currentRegistry(goCtx).sqlMiddlewares()
	})
}

// ContextForDBCtx wraps a raw SQLDB riding a caller-supplied context.Context (Phase D: a scoped Go
// context carrying a per-request middleware registry via [WithMiddlewareScope]). The middleware chain
// resolves THAT context's scope registry at wrap time, so a middleware registered inside the scope is
// seen and concurrent scopes stay isolated. Primary = db, no pinned tx connection, a single DB.
// A context of a net/http request (it carries http.ServerContextKey) also begins the connection scope of that
// request, ended with the request's context; inside [Middleware.Run] it joins the scope Run began.
// @implements REQ-1, GEN-13, CONF-13
func ContextForDBCtx(goCtx context.Context, db SQLDB) *ExecutionContext {
	if goCtx == nil {
		goCtx = context.Background()
	}
	return &ExecutionContext{ctx: goCtx, db: db, middleware: registryChainFor(goCtx), scope: requestScopeFor(goCtx)}
}

// ContextForRoutingCtx is a ctx of the databases of routing on a caller-supplied (scoped) context.Context, so
// the routed async path resolves the scope's middleware registry at wrap time (Phase D).
// @implements RW-1, GEN-13
func ContextForRoutingCtx(goCtx context.Context, routing RoutingConfig) *ExecutionContext {
	if goCtx == nil {
		goCtx = context.Background()
	}
	return &ExecutionContext{ctx: goCtx, middleware: registryChainFor(goCtx), routing: &routing, scope: requestScopeFor(goCtx)}
}

// Context returns the Go context.Context this ExecutionContext rides.
// @implements REQ-1
func (c *ExecutionContext) Context() context.Context { return c.ctx }

// InTransaction reports whether this is a tx-scoped ctx (a pinned connection is present). This is
// the explicit-ctx analogue of the TS async-local "inside a transaction" marker — the write=tx guard
// reads it, and the public [Transaction] boundary reads it for NESTED-tx join detection.
// @implements TX-9, TX-10-2
func (c *ExecutionContext) InTransaction() bool { return c.pinned != nil }

// ranByHand: sql, written by hand for the database db, ran on this ctx, or failed. In a transaction it may have ended it, and
// outside one it may have begun one, or ended that.
// @implements TX-1, TX-2, TX-10-3
func (c *ExecutionContext) ranByHand(db, sql string, failed bool) {
	if guard, ok := c.pinned.(*settleGuardConnection); ok {
		guard.ranByHand(sql, failed)
		return
	}
	effect := txControlEffect(commentRe.ReplaceAllString(sql, " "))
	if on, ok := c.connectionFor(statementIntent{Write: true, DB: db}).(scopedStatementConnection); ok && effect != 0 && !failed && c.scope != nil {
		c.scope.begun(on.src.key(), effect > 0)
	}
}

// ReadOnly reports whether this is a READ-ONLY-scoped ctx (Phase B / #83 write=tx guard). A write
// here is REJECTED ([writeInReadOnly]) — the explicit-ctx analogue of the TS `withReadOnly` / v1
// `withWriter` read-only marker. Derived via [ExecutionContext.WithReadOnly].
// @implements RW-3
func (c *ExecutionContext) ReadOnly() bool { return c.readOnly }

// WithReadOnly derives a READ-ONLY-scoped ctx (mirror v1 `withWriter` / the TS `withReadOnly` / rust
// `with_read_only`): reads are allowed, but ANY write that passes the write check ([checkWrite], which the
// write leaves of generated code do) is rejected with [writeInReadOnly]. Used for a
// writer-pinned read scope that must never accidentally mutate. Shares the primary db + middleware +
// Go context + pinned tx connection.
// @implements RW-3
func (c *ExecutionContext) WithReadOnly() *ExecutionContext {
	d := *c
	d.readOnly = true
	return &d
}

// WithWriter derives a WRITER-scoped ctx for the default database (Phase C / #89 — the go analogue of the
// TS `withWriter`): every READ of that database this ctx issues routes to its WRITER pool (read-your-writes
// without replication lag); the reads of the other databases keep their own routing. Because it ALSO sets
// the read-only marker, ANY write that passes the write check ([checkWrite]) is rejected
// with [writeInReadOnly] (v1 parity — withWriter reads never mutate). Inside a transaction the tx-owned
// connection already wins in connectionFor, so WithWriter there is a no-op on routing (matches v1 :2941).
// Shares the primary db + middleware + Go context + pinned tx connection + routing.
// @implements RW-3
func (c *ExecutionContext) WithWriter() *ExecutionContext {
	return c.withWriterOf("")
}

// withWriterOf is [ExecutionContext.WithWriter] for the database named db ("" ⇒ the default).
// @implements RW-3, MDB-1
func (c *ExecutionContext) withWriterOf(db string) *ExecutionContext {
	d := *c
	d.readOnly = true
	if !c.inWriterScope(db) {
		d.writerScope = append(append(make([]string, 0, len(c.writerScope)+1), c.writerScope...), effectiveConnection(db))
	}
	return &d
}

// inWriterScope reports whether the reads of the database named db ("" ⇒ the default) go to its writer
// ([ExecutionContext.WithWriter]).
// @implements RW-3, MDB-1
func (c *ExecutionContext) inWriterScope(db string) bool {
	name := effectiveConnection(db)
	for _, n := range c.writerScope {
		if n == name {
			return true
		}
	}
	return false
}

// WithConnectionName derives a ctx whose TRANSACTIONS open on the NAMED connection `name` (Phase C-2
// multi-DB): [ExecutionContext.acquireTxConnection] then checks the tx's owned connection out of THAT
// registry pair's WRITER pool, so the whole BEGIN…COMMIT — and every statement in the body
// of the tx's own database, which resolves the pin — runs on it. A statement naming a DIFFERENT database is rejected ([namedDBDisagreesWithTx]): a transaction cannot span two. "" ⇒ the default
// connection; a no-op shape change on the single-db path (routing nil). Reads/writes OUTSIDE a transaction still name their DB per statement
// ([statementIntent.DB]) — this answers the one question a statement intent cannot reach, because a
// transaction is opened by the boundary, not by a statement. Shares the primary db + middleware + Go
// context + pinned tx connection + routing + writer/read-only markers. Go analogue of python
// `with_connection_name`; the `connection` argument of rust `transaction_on` / the TS
// `withTransactionAsync` / php `routedTransaction` names the same thing.
//
// Inside a transaction it is the ctx of the transaction already open on that database, or, when there is none, one
// outside any, whose Transaction opens its own.
// @implements GEN-6, TX-10-2
func (c *ExecutionContext) WithConnectionName(name string) *ExecutionContext {
	d := *c
	if c.pinned != nil && effectiveConnection(name) != effectiveConnection(c.connection) {
		if open := c.transactionOf(name); open != nil {
			d = *open
		} else {
			d.pinned, d.given = nil, nil
		}
		d.outer = c
	}
	d.connection = name
	return &d
}

// transactionOf is the ctx of the transaction open on the database named name, nil when there is none.
// @implements GEN-6, TX-10-2
func (c *ExecutionContext) transactionOf(name string) *ExecutionContext {
	for ; c != nil; c = c.outer {
		if c.pinned != nil && effectiveConnection(c.connection) == effectiveConnection(name) {
			return c
		}
	}
	return nil
}

// connectionFor resolves WHICH connection a statement runs on (§3). Resolution order:
//  1. the tx-owned (pinned) connection, for every statement of the tx's own database (Phase A — only the ctx
//     holds the pin; a statement naming a DIFFERENT database is rejected there rather than routed);
//  2. else, if this ctx carries a Phase C [RoutingConfig], [resolvePool] picks the reader/writer pool
//     of the named connection (steps 2-4) and the returned connection acquires/runs/releases one
//     owned pooled connection per statement (the per-statement ownership the read fan-out uses);
//  3. else (Phase A/B single-primary-db path), the primary db (byte-identical — routing nil).
//
// A resolution failure — an unknown named DB, or a ctx that reaches step 3 with NO primary db (e.g. a
// [ContextForRoutingCtx] ctx whose routing was dropped along the way) — is a loud WIRING bug, and it is
// deferred to the acquired connection's seamExecute/seamRun: Go's Connection has no error return on
// connectionFor, so the error is carried by a [failingConnection] whose seamExecute/seamRun surface it — the
// seam propagates it uniformly (mirrors the TS synchronous throw inside connectionFor being surfaced
// through the seam). Handing back a dbConnection over a nil db instead made that wiring bug a SIGSEGV
// inside queryRows, which names no port, no ctx and no reason — and takes the whole test binary with
// it (#216).
// @implements RW-1, REQ-3, GEN-6, GEN-6-1
func (c *ExecutionContext) connectionFor(intent statementIntent) stmtConn {
	if c.pinned != nil {
		// A statement that names a DIFFERENT database than the transaction opened on cannot be honored on
		// the pinned connection — a transaction is ONE connection on ONE database — so it is LOUD rather
		// than silently executed against the transaction's database (#217). The name the tx opened on is
		// this ctx's own ([ExecutionContext.WithConnectionName], the same field acquireTxConnection reads).
		if intent.DB != "" {
			if open := c.transactionOf(intent.DB); open != nil {
				return open.pinned
			}
			return failingConnection{err: namedDBDisagreesWithTx(intent.DB, c.connection)}
		}
		return c.pinned
	}
	if c.routing != nil {
		// A database that has used a writer pool in this scope reads from it until the scope ends.
		pool, err := resolvePool(intent, c.inWriterScope(intent.DB) || c.scope.usedWriter(intent.DB), *c.routing)
		if err != nil {
			return failingConnection{err: err}
		}
		// Once the decision lands on the database's writer (a write, a writer scope), the scope
		// stays on it until the scope ends.
		if pair, perr := c.routing.registry.PairFor(intent.DB); perr == nil && pool == pair.Writer {
			c.scope.markWriter(intent.DB)
		}
		if c.scope == nil {
			return failingConnection{err: SqlOutsideScopeError{}}
		}
		return scopedStatementConnection{connSource{ctx: c, pool: pool}}
	}
	if c.db == nil {
		return failingConnection{err: &SqlFailure{Kind: KindDriverError, Policy: "fail",
			Msg: "scp exec-context: this context has no connection to run a statement on — it carries " +
				"neither a routing config nor a primary db. Build it with ContextForDB/ContextForRouting."}}
	}
	// No pin: a statement that NAMES a database has nowhere to go on a single-primary-db ctx either
	// (there is no registry to resolve the name against), so it is LOUD — exactly as an unregistered name
	// is on a routed ctx ([connectionRegistry.PairFor]). Running it on the primary db instead would
	// execute it against a DIFFERENT database than its model declares, silently (#217).
	if err := namedDBUnroutable(intent.DB, "a single-primary-db (non-routed) execution context"); err != nil {
		return failingConnection{err: err}
	}
	// A db that holds no connection (not a txDatabase) is only marked by the scope: it still has to run in one.
	if c.scope == nil {
		return failingConnection{err: SqlOutsideScopeError{}}
	}
	if _, ok := c.db.(txDatabase); ok {
		return scopedStatementConnection{connSource{ctx: c}}
	}
	if tx, ok := c.db.(*sql.Tx); ok {
		return dbConnection{db: callerTxSQLDB{tx: tx, ctx: c.scopeContext()}}
	}
	return dbConnection{db: c.db}
}

// goContext is the Go context this ctx rides (Background when it carries none).
// @implements REQ-1
func (c *ExecutionContext) goContext() context.Context {
	if c.ctx == nil {
		return context.Background()
	}
	return c.ctx
}

// scopeContext is the Go context the scope's connections run under. A statement or transaction in flight
// when the request ends is carried through, so it does not follow the request context's cancellation.
// @implements REQ-2
func (c *ExecutionContext) scopeContext() context.Context {
	if c.scope == nil {
		return c.goContext()
	}
	return context.WithoutCancel(c.goContext())
}

// connSource is where the connection of a statement or transaction of ctx comes from: pool, or (nil) the
// ctx's primary db.
// @implements REQ-2
type connSource struct {
	ctx  *ExecutionContext
	pool connPool
}

// key is the source's entry in the scope's table: the pool, or the primary db.
// @implements REQ-2
func (s connSource) key() any {
	if s.pool != nil {
		return s.pool
	}
	return s.ctx.db
}

// wait bounds how long a statement waits for the scope's connection (0 ⇒ no limit). A db the caller gives has no setting
// of it, and takes the default.
// @implements REQ-2, CONF-8
func (s connSource) wait() time.Duration {
	if s.pool != nil {
		return poolAcquireWait(s.pool)
	}
	return connectWaitMillis * time.Millisecond
}

// open checks one owned connection out of the source; release returns it (destroy ⇒ drop it).
// @implements REQ-2
func (s connSource) open() (conn stmtConn, release func(destroy bool) error, err error) {
	if s.pool != nil {
		if conn, err = s.pool.Acquire(); err != nil {
			return nil, nil, err
		}
		return conn, func(destroy bool) error { return s.pool.Release(conn, destroy) }, nil
	}
	return openPrimaryConn(s.ctx.db.(txDatabase), s.ctx.scopeContext())
}

// perStatement serves a statement issued after the scope was closed: a connection of its own.
// @implements REQ-2
func (s connSource) perStatement() stmtConn {
	if s.pool != nil {
		return pooledStatementConnection{pool: s.pool}
	}
	return dbConnection{db: s.ctx.db}
}

// openPrimaryConn checks one *sql.Conn out of the primary db, carrying the prepared-statement cache of
// its statements; release closes the cache and returns (or, destroy, drops) the connection.
// @implements REQ-2, PERF-1
func openPrimaryConn(txDB txDatabase, goCtx context.Context) (stmtConn, func(bool) error, error) {
	conn, err := txDB.Conn(goCtx)
	if err != nil {
		return nil, nil, mapSqliteError(err)
	}
	var stmtCache *txStmtCache
	if !keepsStatements(txDB, conn) {
		stmtCache = newTxStmtCache(conn)
	}
	return txConnection{sqldb: connSQLDB{conn: conn, ctx: goCtx, cache: stmtCache, notPG: notPostgres(txDB)}},
		func(destroy bool) error {
			stmtCache.closeAll()
			return releaseSQLConn(conn, destroy)
		}, nil
}

// withTxConnection derives a tx-scoped ctx pinning `conn` (every statement of the tx's own database (an unnamed one, or one naming that database) resolves it while this ctx
// is used). The derived ctx shares the primary db + middleware chain + Go context + routing;
// connectionFor returns the pinned tx connection instead of the db. This is the Go analogue of the TS
// withConnection(conn, true) / rust with_tx_connection.
// @implements RW-1, TX-10-2
func (c *ExecutionContext) withTxConnection(conn stmtConn) *ExecutionContext {
	// A tx-scoped ctx INHERITS the read-only + writer markers + routing: a Transaction() opened inside
	// a read-only scope is still read-only (v1 parity — withWriter reads never mutate).
	d := *c
	d.pinned = conn
	return &d
}

// acquireTxConnection checks out the ONE OWNED connection a TRANSACTION runs on (§3) — the ownership
// step, resolved BY THIS CTX exactly as [ExecutionContext.connectionFor] resolves a statement's, and
// returning the release hook that gives it back. Resolution order:
//
//  1. WITH a Phase C [RoutingConfig]: a transaction is a WRITE on the ctx's NAMED db ⇒ [resolvePool]
//     on that intent picks the WRITER pool OF THAT DB ([ExecutionContext.WithConnectionName]; "" ⇒ the
//     default connection), which hands out one owned connection ([Pool.Acquire]); the hook returns it
//     to THAT pool (destroyed when poisoned). Every statement of the body of the tx's own database (an unnamed one, or one naming that database)
//     then resolves the pin (connectionFor step 1), so the whole BEGIN…COMMIT runs on that one writer
//     connection; one naming a DIFFERENT database is rejected there rather than routed.
//  2. else (Phase A/B single-primary-db path): the ctx's primary db checks out one *sql.Conn (db.Conn
//     — Go's connection-owning primitive), carrying the tx's prepared-statement cache; the hook closes
//     the cache and returns/destroys the connection ([releaseSQLConn]). Byte-identical to Phase A/B.
//
// The primary db must be tx-capable ([txDatabase]; a *sql.DB is both that and a [SQLDB]) — a ctx with
// neither routing nor a tx-capable db cannot open a transaction and says so LOUDLY. Taking the tx's db
// as a caller PARAMETER is what let a routed ctx BEGIN outside its own routing (#215): for a
// transaction exactly as for a statement, the ctx is the single answer to WHICH connection. Twin of
// rust `ctx.tx_driver(connection)?.acquire_tx()` / python `ExecutionContext.begin_tx` (reading
// `_connection`) / the php `routedTransaction` writer pin.
//
// checkAttempts > 0 (a retry after a connection error): the pool may still hold dead connections after a
// failover or a restart, so each checked-out connection is first sent a harmless `SELECT 1` (directly on
// the connection, not through the middleware); one that fails it is destroyed and another checked out, at
// most checkAttempts in all, and the last probe's error is returned when every one failed. The probe only
// shows the connection is usable, not whether the failed statement ran on the server. 0 ⇒ no probe (a
// first attempt). Twin of the TS `acquireCheckedConnection`.
// @implements TX-11
func (c *ExecutionContext) acquireTxConnection(checkAttempts int) (stmtConn, func(poisoned bool), error) {
	if c.given != nil {
		c.scope.markWriter(c.connection)
		return c.given.checkout(c)
	}
	for attempt := 1; ; attempt++ {
		conn, release, err := c.checkoutTxConnection()
		if err != nil || checkAttempts == 0 {
			return conn, release, err
		}
		_, probeErr := conn.Execute("SELECT 1", nil)
		if probeErr == nil {
			return conn, release, nil
		}
		release(true)
		if attempt >= checkAttempts {
			return nil, nil, mapSqliteError(probeErr)
		}
	}
}

// checkoutTxConnection is one checkout of [ExecutionContext.acquireTxConnection], resolved as described
// there.
// @implements TX-11
func (c *ExecutionContext) checkoutTxConnection() (stmtConn, func(poisoned bool), error) {
	var pool connPool
	if c.routing != nil {
		p, err := resolvePool(statementIntent{Write: true, DB: c.connection}, false, *c.routing)
		if err != nil {
			return nil, nil, err
		}
		pool = p
		c.scope.markWriter(c.connection)
	} else if _, ok := c.db.(txDatabase); !ok {
		return nil, nil, &SqlFailure{Kind: KindDriverError, Policy: "fail",
			Msg: "scp exec-context: this context cannot open a transaction — it carries no routing " +
				"config and its primary db is not transaction-capable (a *sql.DB is). Build it with " +
				"ContextForDB/ContextForRouting."}
	}
	src := connSource{ctx: c, pool: pool}
	if s := c.scope; s != nil {
		// The scope's one connection of this pool: the transaction owns it from BEGIN to COMMIT/ROLLBACK (a second
		// transaction, or a statement of the scope outside the transaction, waits), and it stays in the table
		// afterwards unless the transaction left it unusable.
		e, ok, err := s.acquire(src, true)
		if err != nil {
			return nil, nil, err
		}
		if ok {
			return scopedTxConnection{e: e, ctx: c}, func(poisoned bool) { s.endTx(e, poisoned) }, nil
		}
	}
	// No scope (or it is closed): one connection for this transaction, returned when it ends.
	conn, release, err := src.open()
	if err != nil {
		return nil, nil, err
	}
	return conn, func(poisoned bool) { _ = release(poisoned) }, nil
}

// scopedTxConnection is the scope's connection as a transaction that owns its gate runs on it: each
// statement takes the entry's statement lock, so the statements reach the connection one at a time.
// @implements REQ-2
type scopedTxConnection struct {
	e   *scopedConn
	ctx *ExecutionContext
}

// lock takes the entry's statement lock.
// @implements REQ-2, CONF-8
func (c scopedTxConnection) lock() error {
	select {
	case c.e.lock <- struct{}{}: // free: no context is made to wait with
		return nil
	default:
	}
	return c.e.take(c.ctx.scopeContext(), c.e.lock)
}

// @implements REQ-2
func (c scopedTxConnection) Execute(sql string, args []any) ([]wire.WireValue, error) {
	if err := c.lock(); err != nil {
		return nil, err
	}
	defer c.e.unlock()
	return c.e.conn.Execute(sql, args)
}

// @implements REQ-2
func (c scopedTxConnection) Run(sql string, args []any) (RunInfo, error) {
	if err := c.lock(); err != nil {
		return RunInfo{}, err
	}
	defer c.e.unlock()
	return c.e.conn.Run(sql, args)
}

// pooledStatementConnection is the connectionFor result for the Phase C routing path: it acquires ONE
// owned pooled connection, runs the statement, and releases it (acquire → run → release per statement)
// — the go analogue of the TS PooledAsyncContext.connectionFor inline wrapper. This is the read
// fan-out ownership model: each concurrent sibling statement acquires its own connection (bounded by
// the pool's MaxOpenConns cap). A poisoned connection (a statement error) is released as DESTROYED so
// it never re-enters the pool with a fired statement_timeout / aborted session.
// @implements RW-1, TX-5
type pooledStatementConnection struct {
	pool connPool
}

// @implements RW-1, TX-5
func (c pooledStatementConnection) Execute(sql string, args []any) ([]wire.WireValue, error) {
	conn, err := c.pool.Acquire()
	if err != nil {
		return nil, err
	}
	rows, execErr := conn.Execute(sql, args)
	_ = c.pool.Release(conn, execErr != nil)
	return rows, execErr
}

// @implements RW-1, TX-5
func (c pooledStatementConnection) Run(sql string, args []any) (RunInfo, error) {
	conn, err := c.pool.Acquire()
	if err != nil {
		return RunInfo{}, err
	}
	info, runErr := conn.Run(sql, args)
	_ = c.pool.Release(conn, runErr != nil)
	return info, runErr
}

// failingConnection carries a connectionFor resolution error (an unknown named DB) to the seam: its
// seamExecute/seamRun return the error, so a loud routing failure is surfaced through the SAME central seam
// as any driver error (mirrors the TS synchronous throw in connectionFor).
// @implements GEN-6, GEN-6-1
type failingConnection struct {
	err error
}

// @implements GEN-6
func (c failingConnection) Execute(string, []any) ([]wire.WireValue, error) { return nil, c.err }

// @implements GEN-6
func (c failingConnection) Run(string, []any) (RunInfo, error) { return RunInfo{}, c.err }

// ── The central seam (§2) — the ONLY place SQL meets a connection ─────────────

// seamExecute is the central READ seam: ① middleware chain, ② resolve the connection, ③ execute. Every
// read (primary read node, relation batch, tx-body SELECT/RETURNING) funnels through here.
// @implements GEN-13, RW-1, MW-4
func seamExecute(ctx *ExecutionContext, sql string, args []any, intent statementIntent) ([]wire.WireValue, error) {
	conn := ctx.connectionFor(intent)
	return ctx.middleware.wrapRead(sql, args, func(s string, p []any) ([]wire.WireValue, error) {
		if intent.Postgres {
			p = pgArgs(p)
		}
		if intent.Read != nil {
			return conn.Execute(s, append(p[:len(p):len(p)], intent.Read))
		}
		return conn.Execute(s, p)
	})
}

// seamRun is the central WRITE seam: ① middleware chain, ② resolve the connection, ③ run. Every write and
// every tx-control statement (BEGIN/COMMIT/ROLLBACK on the non-tx db path) funnels through here.
// @implements GEN-13, RW-1, MW-4
func seamRun(ctx *ExecutionContext, sql string, args []any, intent statementIntent) (RunInfo, error) {
	conn := ctx.connectionFor(intent)
	return ctx.middleware.wrapWrite(sql, args, func(s string, p []any) (RunInfo, error) {
		if intent.Postgres {
			p = pgArgs(p)
		}
		return conn.Run(s, p)
	})
}

// writesInTransaction reports whether a write of `ctx` runs inside an open transaction: one of the connections the
// statement itself would run on, so a transaction of another configuration does not count. A *sql.Tx the caller gave
// ([ContextForDBCtx]) does.
// @implements TX-9
func writesInTransaction(ctx *ExecutionContext) bool {
	_, callerTx := ctx.db.(*sql.Tx)
	return ctx.InTransaction() || callerTx
}

// checkWrite enforces the write=tx guard ([checkWriteAllowed]): a write runs only inside an open transaction
// ([writesInTransaction]). Called at every write ENTRY before any SQL is issued.
// @implements TX-9
func checkWrite(ctx *ExecutionContext, operation string, model string) error {
	return checkWriteAllowed(operation, model, writesInTransaction(ctx), ctx.ReadOnly())
}

// ── Per-execution transaction ownership (§3) — the concurrent-tx fix ──────────

// txConnection is the OWNED transaction connection — the Go analogue of v1 `PoolTransaction`. It wraps
// ONE *sql.Conn (Go's connection-owning primitive that keeps tx-control as OBSERVABLE SQL: db.Conn()
// checks out exactly one pooled connection held for the whole transaction; the runtime issues its OWN
// BEGIN/COMMIT/ROLLBACK/SET on it as REAL SQL strings THROUGH the seam — middleware-visible — unlike a
// *sql.Tx whose BEGIN/Commit/Rollback are opaque method calls). Because the *sql.Conn satisfies SQLDB
// (via connSQLDB) every statement in the tx body of the tx's own database (an unnamed one, or one naming that database) — data writes AND
// tx-control — runs on it through the SAME queryRows / execWrite as the non-tx path, but pinned so
// connectionFor returns THIS connection. Concurrent transactions each own a DISTINCT *sql.Conn over a DISTINCT pooled connection,
// so their writes never cross-talk (the isolation the shared-slot model would violate).
// @implements RW-1
type txConnection struct {
	sqldb connSQLDB
}

// @implements RW-1
func (c txConnection) Execute(sql string, args []any) ([]wire.WireValue, error) {
	return queryRows(c.sqldb, sql, args)
}

// @implements RW-1
func (c txConnection) Run(sql string, args []any) (RunInfo, error) {
	changes, lastInsert, err := execWrite(c.sqldb, sql, args)
	if err != nil {
		return RunInfo{}, err
	}
	return RunInfo{Changes: changes, LastInsertRowid: lastInsert}, nil
}

// settleGuardConnection is the [stmtConn] the transaction BODY's ctx pins: it forwards to the owned
// connection until [settleGuardConnection.settle], then refuses every statement with
// [transactionClosed]. settle takes the write lock, so it waits for statements already in flight
// (read-locked) and no statement can slip in after it returns; it reports whether any statement was
// still unfinished when it began. Once a statement's failure ended the whole transaction on the server
// ([undoneByServer]), every later statement is refused with [transactionRolledBack] instead of being
// sent, since it would commit by itself.
// @implements TX-2, TX-3, TX-13
type settleGuardConnection struct {
	mu         sync.RWMutex
	closed     bool
	conn       stmtConn
	settling   atomic.Bool // set by settle before it waits for the write lock
	unfinished atomic.Bool // a statement was still executing when settle began
	noted      sync.Mutex  // guards failure and undone
	failure    error       // the last failure of a statement
	undone     bool        // the server undid the transaction on that failure
	endedByOwn bool        // the body ended the transaction with a COMMIT or a ROLLBACK of its own
	saved      bool        // what the body wrote was saved before its end: it is not run again
	losing     bool        // PostgreSQL answers the COMMIT of the body that is sent now with a ROLLBACK and no error
	lost       bool        // it did so
	mysql      bool
}

var (
	// controlRe is the statements of transaction control an application may write by hand. One with toRe is of a savepoint,
	// and `COMMIT AND CHAIN` (chainsRe) begins the next transaction.
	controlRe = regexp.MustCompile(`(?i)^\s*(?:(commit|end)|(rollback|abort)|begin|start\s+transaction)\b`)
	toRe      = regexp.MustCompile(`(?i)\bto\b`)
	chainsRe  = regexp.MustCompile(`(?i)\band\s+chain\b`)
	// commentRe is a comment: what is asked of a statement is its first words.
	commentRe = regexp.MustCompile(`--.*|#.*|/\*(?s:.*?)\*/`)
	wordRe    = regexp.MustCompile(`\w+`)
	// commitsFirstRe is the statements before which MySQL commits by itself.
	commitsFirstRe = regexp.MustCompile(`(?i)^\s*(?:create|alter|drop|truncate|rename|grant|revoke|lock|begin|start|analyze|optimize|repair|check|flush|reset|cache|install|uninstall)\b`)
	temporaryRe    = regexp.MustCompile(`(?i)^\s*\w+\s+temporary\b`)
)

// noteLosing notes, before sql is sent, whether it is a COMMIT that saves nothing.
// @implements TX-13
func (g *settleGuardConnection) noteLosing(sql string) {
	g.noted.Lock()
	defer g.noted.Unlock()
	if g.failure == nil {
		return
	}
	control := controlRe.FindStringSubmatch(commentRe.ReplaceAllString(sql, " "))
	g.losing = control != nil && control[1] != "" && pgInFailedTransaction(sqlConnOf(g.conn))
}

// ranByHand: the body ran sql, written by hand. MySQL saves what was written before some statements before it runs them, so also
// of one that failed. Does it end the transaction, begin another one, or save what was written
// before?
// @implements TX-1, TX-9, TX-10-4
func (g *settleGuardConnection) ranByHand(sql string, failed bool) {
	sql = commentRe.ReplaceAllString(sql, " ")
	control := controlRe.FindStringSubmatch(sql)
	if control != nil && toRe.MatchString(sql) {
		return
	}
	commitsFirst := g.mysql && commitsFirstRe.MatchString(sql) && !temporaryRe.MatchString(sql)
	if control == nil && !commitsFirst {
		return
	}
	g.noted.Lock()
	defer g.noted.Unlock()
	if control != nil && !failed {
		g.endedByOwn = control[1]+control[2] != "" && !chainsRe.MatchString(sql)
		g.saved = g.saved || control[1] != "" && !g.losing
		g.lost = g.lost || control[1] != "" && g.losing
	}
	g.saved = g.saved || commitsFirst
}

// ended reports whether the body ended the transaction itself, whether it saved what it wrote, and whether a COMMIT of it
// saved nothing.
// @implements TX-1, TX-2, TX-13
func (g *settleGuardConnection) ended() (byOwn, saved, lost bool) {
	g.noted.Lock()
	defer g.noted.Unlock()
	return g.endedByOwn, g.saved, g.lost
}

// @implements TX-3, TX-13
func (g *settleGuardConnection) Execute(sql string, args []any) ([]wire.WireValue, error) {
	g.mu.RLock()
	defer g.mu.RUnlock()
	if g.closed {
		return nil, transactionClosed()
	}
	if err := g.refusal(sql); err != nil {
		return nil, err
	}
	g.noteLosing(sql)
	defer g.noteFinished()
	rows, err := g.conn.Execute(sql, args)
	g.note(err)
	return rows, err
}

// @implements TX-3, TX-13
func (g *settleGuardConnection) Run(sql string, args []any) (RunInfo, error) {
	g.mu.RLock()
	defer g.mu.RUnlock()
	if g.closed {
		return RunInfo{}, transactionClosed()
	}
	if err := g.refusal(sql); err != nil {
		return RunInfo{}, err
	}
	g.noteLosing(sql)
	defer g.noteFinished()
	info, err := g.conn.Run(sql, args)
	g.note(err)
	return info, err
}

// refusal is the failure a statement is refused with once the server undid the transaction, and a write once the body ended
// the transaction itself; nil before.
// @implements TX-9, TX-13
func (g *settleGuardConnection) refusal(sql string) error {
	g.noted.Lock()
	defer g.noted.Unlock()
	if g.endedByOwn {
		if sql = commentRe.ReplaceAllString(sql, " "); !isReadOnlyStatement(sql) && !controlRe.MatchString(sql) {
			return writeAfterOwnEnd(strings.ToUpper(wordRe.FindString(sql)))
		}
	}
	if g.undone {
		return transactionRolledBack(g.failure, false)
	}
	return nil
}

// note keeps the failure of a statement, and whether the server undid the whole transaction on it. Only a
// failure asks the connection.
// @implements TX-13
func (g *settleGuardConnection) note(err error) {
	if err == nil || pgCode(err) == "25P02" { // "current transaction is aborted": the failure before it is the cause
		return
	}
	g.noted.Lock()
	defer g.noted.Unlock()
	if g.undone {
		return
	}
	g.failure = err
	g.undone = undoneByServer(sqlConnOf(g.conn), err)
}

// rolledBack reports whether the server undid the transaction, and the last failure of a statement.
// @implements TX-13
func (g *settleGuardConnection) rolledBack() (bool, error) {
	g.noted.Lock()
	defer g.noted.Unlock()
	return g.undone, g.failure
}

// sqlConnOf is the *sql.Conn under a transaction's owned connection; nil for a connection the host supplied.
// @implements TX-13
func sqlConnOf(conn stmtConn) *sql.Conn {
	switch c := conn.(type) {
	case txConnection:
		return c.sqldb.conn
	case scopedTxConnection:
		return sqlConnOf(c.e.conn)
	case *sqlConnPooled:
		return c.conn
	}
	return nil
}

// noteFinished runs when a statement completes: finishing after settle began means it was unfinished
// at settle.
// @implements TX-2
func (g *settleGuardConnection) noteFinished() {
	if g.settling.Load() {
		g.unfinished.Store(true)
	}
}

// settle closes the guard (idempotent), waits for statements in flight, and reports whether any of them
// had not finished when it began (a query the body did not wait for).
// @implements TX-2
func (g *settleGuardConnection) settle() bool {
	g.settling.Store(true)
	g.mu.Lock()
	g.closed = true
	g.mu.Unlock()
	return g.unfinished.Load()
}

// txControl sends the statements that begin and end a transaction. They pass the middlewares, and what counts is the answer
// of the connection, not that of a middleware: a transaction whose BEGIN did not reach it does not begin, and one whose
// COMMIT did not is rolled back.
// @implements MW-1-1, TX-4
type txControl struct {
	ctx   *ExecutionContext
	conn  stmtConn
	guard *settleGuardConnection
	begun bool // the BEGIN ran
	open  bool // the transaction is open on the connection: neither a COMMIT nor a ROLLBACK ran since its BEGIN
}

// send runs sql on the connection itself.
// @implements TX-13
func (c *txControl) send(sql string, args []any) (RunInfo, error) {
	info, err := c.conn.Run(sql, args)
	if undone, _ := c.guard.rolledBack(); undone && sqliteCodeString(err) != "" {
		err = nil // SQLite refuses the ROLLBACK of a transaction it has undone; the connection is outside one
	}
	return info, err
}

// pass sends sql through the middlewares, and opens says whether the transaction is open once it ran. sent: a middleware
// passed it on. The failure of the connection is returned, whatever a middleware made of it.
// @implements MW-1-1
func (c *txControl) pass(sql string, opens bool) (sent bool, err error) {
	var failure error
	_, err = c.ctx.middleware.wrapWrite(sql, nil, func(s string, args []any) (RunInfo, error) {
		info, e := c.send(s, args)
		sent, failure = true, e
		if e == nil {
			c.open = opens
		}
		return info, e
	})
	if err == nil {
		err = failure
	}
	return sent, err
}

// @implements MW-1-1, TX-10
func (c *txControl) begin(statements []string) error {
	for i, sql := range statements {
		last := i == len(statements)-1
		sent, err := c.pass(sql, last)
		c.begun = c.open
		if err != nil {
			return mapSqliteError(err)
		}
		if !sent {
			return notPassedOn(sql)
		}
	}
	return nil
}

// rollback ends the transaction. When no middleware passes the ROLLBACK on, it runs on the connection itself, unseen by
// the middlewares of the application.
// @implements MW-1-1, TX-4
func (c *txControl) rollback() error {
	if !c.open {
		return nil
	}
	sent, err := c.pass("ROLLBACK", false)
	if !sent {
		if e := c.rollbackUnseen(); err == nil {
			err = e
		}
	}
	return err
}

// @implements MW-1-1
func (c *txControl) rollbackUnseen() error {
	_, err := wrapLoggerAlone("ROLLBACK", c.send)
	c.open = err != nil
	return err
}

// notPassedOn is the failure of a transaction whose sql a middleware answered in the place of the database.
// @implements MW-1-1
func notPassedOn(sql string) *SqlFailure {
	what := "The transaction did not begin"
	if sql == "COMMIT" {
		what = "The transaction was rolled back, and nothing was saved"
	}
	return &SqlFailure{Kind: KindDriverError, Policy: "fail", Msg: what + ": a middleware did not pass '" + sql + "' on to the database."}
}

// TxDecision is the body's decision about how to end the transaction — so a body can legitimately
// ROLLBACK and STILL return a value (the gate short-circuit: a failed gate rolls back but is NOT an
// error, it returns committed:false). An error from the body always rolls back + re-raises regardless.
// @implements TX-10
type TxDecision struct {
	// Rollback true ⇒ ROLLBACK the owned connection (a legitimate non-error outcome, e.g. a gate
	// short-circuit); false ⇒ COMMIT.
	Rollback bool
}

// Commit is the COMMIT decision (the tx's owned connection commits, then the body's value returns).
// @implements TX-10
func Commit() TxDecision { return TxDecision{Rollback: false} }

// Rollback is the (non-error) ROLLBACK decision (the tx's owned connection rolls back, then the
// body's value returns — a legitimate gate short-circuit).
// @implements TX-10
func Rollback() TxDecision { return TxDecision{Rollback: true} }

// WithTransactionDecided runs `body` inside a transaction with **per-execution connection ownership**
// (§3, the concurrent-tx fix). This is the general form: `body` decides COMMIT vs ROLLBACK (see
// [TxDecision]); a non-nil error from `body` always rolls back and re-raises.
//
//  1. check out ONE OWNED connection from the CTX ([ExecutionContext.acquireTxConnection] — the routed
//     WRITER pool, or the primary db's *sql.Conn; NO BEGIN yet), the Go analogue of v1 PoolTransaction;
//  2. pin it into a tx-scoped [ExecutionContext] so EVERY statement `body` issues of the tx's own database
//     resolves THAT connection via connectionFor — never a fresh pooled one, and a statement
//     naming a DIFFERENT database is rejected instead;
//  3. issue the isolation-aware BEGIN THROUGH the seam ([seamRun] on the pinned conn) so it is
//     middleware-visible; run body(txCtx) → COMMIT / ROLLBACK THROUGH the seam per the returned
//     decision; on any error ROLLBACK (best-effort) and re-raise;
//  4. release the owned connection back to the pool it came from — or DESTROY it when the transaction
//     did not end in a completed COMMIT/ROLLBACK (a failed BEGIN/ROLLBACK, a panicking body) — see
//     [ExecutionContext.acquireTxConnection] / [releaseSQLConn].
//
// Concurrent calls each own a DISTINCT connection, so their writes never cross-talk — the isolation a
// shared-slot model would violate. This mirrors the TS withTransactionAsync (#75) / rust
// with_transaction_decided (#76). See [withTransactionDecidedIsolated] for the seam-visible tx-control.
// @implements GEN-3
func WithTransactionDecided[R any](ctx *ExecutionContext, body func(txCtx *ExecutionContext) (R, TxDecision, error)) (R, error) {
	return withTransactionDecidedIsolated(ctx, IsolationNone, "", body)
}

// withTransactionDecidedIsolated is the isolation-aware form of [WithTransactionDecided] (Phase B /
// #83), restructured for Phase D (#94) so the runtime's OWN tx-control is MIDDLEWARE-VISIBLE (full TS
// parity — owner decision option A). It:
//
//  1. checks out ONE OWNED connection FROM THE CTX ([ExecutionContext.acquireTxConnection]: the routed
//     WRITER pool, else the primary db's *sql.Conn; NO BEGIN yet), pins it into a tx-scoped ctx so
//     every statement of the tx's own database (an unnamed one, or one naming that database) resolves THIS connection;
//  2. issues the isolation-aware BEGIN ([beginStatements]: PG `BEGIN ISOLATION LEVEL …`; MySQL a
//     preceding `SET TRANSACTION ISOLATION LEVEL …` then `BEGIN`) THROUGH the seam ([seamRun] on the
//     pinned conn) — so a registered SQL-level middleware OBSERVES the BEGIN (+ SET);
//  3. runs body(txCtx);
//  4. issues COMMIT (success) / ROLLBACK (gate short-circuit or body error) THROUGH the seam ([seamRun] on
//     the pinned conn) — middleware OBSERVES the COMMIT / ROLLBACK too;
//  5. releases the OWNED connection back to the pool only when a COMMIT/ROLLBACK completed — otherwise
//     (a failed BEGIN or ROLLBACK, a panicking body) it is DESTROYED, because it may still be inside the
//     transaction and must not re-enter the pool. A panicking body is rolled back first, then the panic
//     continues.
//
// `dialectName` selects the tx-control SQL + gates the SQLite hard-error (SQLite has no per-tx level —
// [beginStatements]). [IsolationNone] ⇒ a bare `BEGIN`, byte-identical to the Phase A tx SQL.
// This is the ONE mechanism the public [Transaction] boundary and the write-tx plan executor both
// drive; the retry loop + nested-join live in [TransactionDecided], while THIS runs exactly ONE attempt
// on a freshly-acquired owned connection — so a retry re-checks-out a fresh conn AND re-issues BEGIN
// through the seam per attempt (a retry after a connection error thus RECONNECTS + re-BEGINs).
//
// tx-control is issued through [seamRun] with no [checkWrite] before it, so it is EXEMPT from the write=tx
// guard — BEGIN/COMMIT/ROLLBACK/SET are the runtime's own envelope, not user writes.
// @implements GEN-3, TX-10-1, RW-2
func withTransactionDecidedIsolated[R any](ctx *ExecutionContext, isolation IsolationLevel, dialectName string, body func(txCtx *ExecutionContext) (R, TxDecision, error)) (R, error) {
	return withTransactionAttempt(ctx, isolation, dialectName, 0, new(bool), new(bool), body)
}

// withTransactionAttempt is [withTransactionDecidedIsolated] with the checkout's probe: checkAttempts > 0
// is passed by the [TransactionDecided] retry after a connection error ([ExecutionContext.acquireTxConnection]). saved is
// set when the body saved what it wrote with a statement of its own: the retry does not run it again.
// @implements GEN-3, TX-1, TX-2, TX-4, TX-13, RW-2, TX-15, MW-1-1, TX-2-1
func withTransactionAttempt[R any](ctx *ExecutionContext, isolation IsolationLevel, dialectName string, checkAttempts int, beginFailed, saved *bool, body func(txCtx *ExecutionContext) (R, TxDecision, error)) (R, error) {
	// A transaction outside a connection scope is a scope of its own: one connection from BEGIN to the end.
	if ctx.scope == nil {
		ctx = ctx.withScope()
		defer ctx.closeScope()
	}
	var zero R
	// Resolve the isolation-aware BEGIN SQL first (fail-closed: SQLite + a level is a hard error) BEFORE
	// acquiring a connection — an unsupported isolation must not check out a conn it can't honor. For
	// IsolationNone this is a bare []string{"BEGIN"} (byte-identical to the Phase A tx envelope).
	begins, err := beginStatements(dialectName, isolation)
	if err != nil {
		return zero, err
	}

	// Check out the tx's OWNED connection — WHICH one is the CTX's answer (a routed ctx BEGINs on its
	// WRITER pool), NO BEGIN yet.
	conn, release, err := ctx.acquireTxConnection(checkAttempts)
	if err != nil {
		return zero, err
	}
	// In a transaction the application began, BEGIN would commit it (MySQL) or the COMMIT would (PostgreSQL).
	if raw := sqlConnOf(conn); begunByHand(raw) || (ctx.given != nil && dialectName == "mysql" && openOnMysql(raw)) {
		release(false)
		return zero, errBegunByHand
	}
	// Pin the OWNED connection into a tx-scoped ctx: every statement (data + tx-control) the
	// body/runtime issues of the tx's own database (an unnamed one, or one naming that database) resolves THIS connection through the
	// SAME seam — so tx-control is middleware-visible.
	// The body's ctx pins the conn through a settle guard: once the body has returned, a ctx the body
	// leaked (a goroutine it left running) is refused with [transactionClosed] instead of reaching the
	// connection — in the ROLLBACK/COMMIT window it would run outside the transaction, after the release
	// the connection may already serve another request. The runtime's OWN tx-control runs on
	// the connection itself ([txControl]).
	guard := &settleGuardConnection{conn: conn, mysql: dialectName == "mysql"}
	txCtx := ctx.withTxConnection(guard)
	control := &txControl{ctx: ctx, conn: conn, guard: guard}
	// A connection in an unknown state is DESTROYED instead of pooled: only a COMMIT/ROLLBACK that COMPLETED on it
	// leaves it outside the transaction (rust `TxGuard` / python `destroy = True`). Every other way out — a failed
	// BEGIN, a failed ROLLBACK, a body that PANICKED — would otherwise hand the pool a connection still inside an open
	// transaction, which the next request on it reads from and (MySQL) commits with its own BEGIN (#347).
	stays := false
	defer func() { release(!stays && (control.open || !control.begun)) }()
	defer guard.settle() // a panicking body settles too (runs before the release above)

	// (2) BEGIN (+ isolation SET), which the middlewares observe. One that fails after the BEGIN ran leaves a
	// transaction to end.
	if e := control.begin(begins); e != nil {
		*beginFailed = !control.begun
		stays = refusedInside(e)
		_ = control.rollback()
		return zero, e
	}

	// (3) the transaction body. A body that PANICS never reaches the code after it, so the deferred
	// ROLLBACK below ends its transaction (after the guard has settled) and the panic then continues.
	bodyReturned := false
	defer func() {
		if !bodyReturned {
			guard.settle()
			_ = control.rollback()
		}
	}()
	result, decision, bodyErr := body(txCtx)
	bodyReturned = true
	// From here on txCtx is closed; the end of the transaction runs on conn. settle waits for statements still in flight;
	// one the body did not wait for fails the transaction (ROLLBACK, never COMMIT).
	pendingAtSettle := guard.settle()
	endedByOwn, bodySaved, lost := guard.ended()
	*saved = bodySaved
	if endedByOwn {
		control.open = false
	}
	if bodyErr == nil && !pendingAtSettle {
		if lost && !decision.Rollback {
			_ = control.rollback()
			_, failure := guard.rolledBack()
			return zero, transactionRolledBack(failure, true)
		}
		if endedByOwn {
			return result, nil
		}
	}
	if bodyErr != nil || pendingAtSettle {
		// A body error, or a query the body did not wait for, rolls back (best-effort; a failed ROLLBACK
		// leaves the transaction open ⇒ the connection is destroyed on release).
		_ = control.rollback()
		if !pendingAtSettle {
			return zero, bodyErr // the original failure is surfaced
		}
		// A query still in flight fails the transaction with [transactionClosed] — even when the body failed
		// (then the body's error is kept as the cause, reachable via errors.Is / errors.As, and the failure is
		// not retried: see [isRetryableTxError]).
		f := transactionClosed()
		f.Msg = "A query started inside the transaction had not finished when the transaction function settled. " +
			"Await every query started inside DBModel.transaction() before returning."
		f.wrapped = bodyErr
		return zero, f
	}
	if decision.Rollback {
		// (4a) a legitimate non-error rollback (e.g. a gate short-circuit): ROLLBACK through the seam,
		// return the value. A rollback failure IS surfaced (the connection would be in an unknown state).
		if e := control.rollback(); e != nil {
			return zero, mapSqliteError(e)
		}
		return result, nil
	}
	// A transaction the server undid saved nothing: it ends with a ROLLBACK (which keeps the connection) and fails.
	if undone, failure := guard.rolledBack(); undone {
		_ = control.rollback()
		return zero, transactionRolledBack(failure, false)
	}
	// PostgreSQL answers the COMMIT of a transaction in which a statement failed with a ROLLBACK and no error.
	_, failure := guard.rolledBack()
	aborted := failure != nil && pgInFailedTransaction(sqlConnOf(conn))
	// (4b) COMMIT, which the middlewares observe. A failed COMMIT rolls back (best-effort; a failed ROLLBACK leaves the
	// transaction open).
	sent, e := control.pass("COMMIT", false)
	if e == nil && !sent {
		_ = control.rollbackUnseen()
		return zero, notPassedOn("COMMIT")
	}
	if e != nil {
		committed := !control.open
		_ = control.rollback()
		f := mapSqliteError(e)
		// A connection error AT COMMIT leaves the outcome unknown (the server may have committed before
		// the response was lost): the failure is marked so [isRetryableTxError] refuses it and the retry
		// loop surfaces it instead of re-running the body (which could write twice). So is the failure of a
		// middleware after the COMMIT ran.
		f.commitOutcomeUnknown = committed || IsConnectionError(f)
		return zero, f
	}
	if aborted {
		return zero, transactionRolledBack(failure, true)
	}
	return result, nil
}

// releaseSQLConn returns a checked-out *sql.Conn to the *sql.DB pool, or DESTROYS it when destroy is
// set (a connection in an unknown state: a transaction that did not complete its COMMIT/ROLLBACK, a
// statement error on a routed checkout). A bad-conn Raw makes database/sql discard the underlying
// driver connection instead of pooling it (the Go analogue of the TS `pool.release(conn, destroy)`),
// and closes the *sql.Conn with it — there is nothing left to Close. The ONE release for both
// checkouts: the primary db's tx connection ([ExecutionContext.acquireTxConnection]) and a routed
// [SQLDBPool.Release].
// @implements TX-4, TX-5
func releaseSQLConn(conn *sql.Conn, destroy bool) error {
	if destroy {
		_ = conn.Raw(func(any) error { return driver.ErrBadConn }) // returns the ErrBadConn it was handed
		return nil
	}
	return conn.Close()
}

// withTransaction is the simple form of [WithTransactionDecided]: a nil error ⇒ COMMIT + return the
// value; a non-nil error ⇒ ROLLBACK + re-raise. For a body that never legitimately rolls back with a
// value.
// @implements GEN-3
func withTransaction[R any](ctx *ExecutionContext, body func(txCtx *ExecutionContext) (R, error)) (R, error) {
	return WithTransactionDecided(ctx, func(txCtx *ExecutionContext) (R, TxDecision, error) {
		r, err := body(txCtx)
		return r, Commit(), err
	})
}

// ── The PUBLIC user-controlled transaction boundary (Phase B-core / #86, go port) ──

// Transaction is **the public user-controlled transaction boundary** (#86, go port of the TS
// `transaction` / rust `transaction`) — the REAL transaction feature v2 was missing.
// `Transaction(ctx, dialect, options, body)` opens ONE boundary the caller wraps around MULTIPLE
// arbitrary operations so they commit or roll back TOGETHER. An application opens it on the configured
// database with [DBModel.Transaction] and calls the generated methods inside:
//
//	// a transaction is a connection scope of its own
//	err = litedbmodel_runtime.DBModel.Transaction(ctx, func(ctx context.Context) error {
//		user, err := repo.FindUnique(ctx, "ann@example.com")
//		if err != nil {
//			return err
//		}
//		_, err = repo.Update(ctx, user.Id, "Anne")
//		return err
//	})
//
// # What it does (v1 `DBModel.transaction` :2787 parity, on the SCP seam)
//
// It checks out ONE owned connection FROM THE CTX (the WRITER pool of the db that ctx names — see
// [ExecutionContext.WithConnectionName] for a multi-DB target — else the primary db's
// *sql.Conn), issues the isolation-aware BEGIN as REAL SQL THROUGH
// the seam ([beginStatements]: PG `BEGIN ISOLATION LEVEL …`; MySQL a preceding `SET TRANSACTION
// ISOLATION LEVEL …` then `BEGIN`), pins that connection into a tx-scoped [ExecutionContext], runs
// `body(txCtx)`, then COMMITs (or ROLLBACKs on a body error / options.RollbackOnly) — also THROUGH the
// seam, so a registered middleware OBSERVES the runtime tx-control — with the #81 retry loop (deadlock
// / serialization / connection error) wrapped around the WHOLE boundary, a FRESH owned *sql.Conn per
// attempt (re-issuing BEGIN through the seam each time). It drives [withTransactionDecidedIsolated] per
// attempt (the ONE mechanism).
//
// # The ambient-tx JOIN — how operations participate (the core #86 fix; go = explicit ctx)
//
// `body` receives the tx-scoped ctx EXPLICITLY (the go-idiomatic decision — no task-local; the TS
// pins it in an async-local, go/rust thread it by argument). Every operation `body` issues receives
// THAT ctx: a write via the write seam (after [checkWrite]), a read via the read seam. Because that ctx's
// InTransaction() is already true (a connection is pinned), the write's own tx-bracketing DETECTS
// the ambient tx and JOINS it — running its statements on the pinned owned *sql.Conn WITHOUT opening
// its own BEGIN/COMMIT (see [TransactionDecided]'s nested-join). So N operations inside one
// Transaction() produce exactly ONE BEGIN + ONE COMMIT on ONE connection. Outside a Transaction()
// the ctx's InTransaction() is false, so [checkWrite] rejects a bare write with
// [writeOutsideTransaction].
//
// NESTED Transaction() joins the outer (one physical BEGIN/COMMIT; an inner error rolls back the
// WHOLE tx). Isolation/retry/RollbackOnly options on a nested call are IGNORED (the outer owns them).
// @implements GEN-3, TX-10, TX-10-2
func Transaction[R any](ctx *ExecutionContext, dialectName string, options TransactionOptions, body func(txCtx *ExecutionContext) (R, error)) (R, error) {
	return TransactionDecided(ctx, dialectName, options, func(txCtx *ExecutionContext) (R, TxDecision, error) {
		r, err := body(txCtx)
		return r, Commit(), err
	})
}

// TransactionDecided is the [TxDecision]-returning form of [Transaction] (Phase B / #83): `body`
// decides COMMIT vs ROLLBACK (a gate short-circuit returns a [Rollback] decision with committed:false
// — a legitimate non-error outcome), an error always rolls back + retries/re-raises. A gate-first body
// (one that returns a [Rollback] decision on a failed gate) short-circuits correctly while still
// JOINING a user Transaction().
//
// Handles the three Phase B concerns the plain [WithTransactionDecided] does not:
//  1. nested-join — if ctx.InTransaction() is already true (an outer Transaction() pinned a
//     connection), run `body` on the OUTER ctx with NO new BEGIN/COMMIT/acquire (the inner body is
//     part of the outer physical tx; an inner error propagates and rolls back the WHOLE tx);
//  2. RollbackOnly — a successful Commit(r) is rewritten to Rollback(r) (the body result is returned
//     but NO change commits — dry-run/preview);
//  3. retry — a retryable failure (deadlock / serialization / connection error, via
//     [isRetryableTxError]) re-runs the WHOLE boundary on a FRESH owned *sql.Conn (re-issuing BEGIN
//     through the seam), up to RetryLimit, with exponential backoff RetryDurationMs · 2^(k-1). A
//     non-retryable error re-raises immediately. After a connection error the fresh connection is one
//     that passed a `SELECT 1` probe ([ExecutionContext.acquireTxConnection]).
//
// @implements TX-10, TX-10-2, TX-1, TX-11
func TransactionDecided[R any](ctx *ExecutionContext, dialectName string, options TransactionOptions, body func(txCtx *ExecutionContext) (R, TxDecision, error)) (R, error) {
	var zero R
	// NESTED-TX JOIN (mirror v1 depth+1): already inside a tx on this ctx ⇒ join the outer. No new
	// connection, no BEGIN/COMMIT — the inner body is part of the outer physical transaction.
	// Isolation/retry/RollbackOnly on a nested call are ignored: the outer owns the envelope. A gate
	// Rollback here still returns its value (the caller reports committed:false) WITHOUT rolling back
	// the outer — the outer decides its own COMMIT/ROLLBACK.
	if ctx.InTransaction() {
		if options.Connection != nil && options.Connection != ctx.given {
			return zero, errOtherConnection
		}
		r, _, err := body(ctx)
		if err != nil {
			return zero, err
		}
		return r, nil
	}

	// A zero RetryLimit (e.g. a hand-built options value) floors to 1 — always at least one attempt.
	retryLimit := 1
	if options.RetryOnError {
		retryLimit = options.RetryLimit
		if retryLimit < 1 {
			retryLimit = 1
		}
	}
	rollbackOnly := options.RollbackOnly
	if options.Connection != nil {
		given := *ctx
		given.given = options.Connection
		ctx = &given
	}

	attempt := 0
	// checkAttempts is set when the previous attempt failed with a connection error: this attempt then runs
	// only on a connection that passed a probe, at most retryLimit tried ([ExecutionContext.acquireTxConnection]).
	checkAttempts := 0
	replaced := false
	for {
		attempt++
		beginFailed := false
		// ONE attempt on a FRESH owned *sql.Conn (a retry after a connection error thus RECONNECTS).
		saved := false
		result, err := withTransactionAttempt(ctx, options.Isolation, dialectName, checkAttempts, &beginFailed, &saved, func(txCtx *ExecutionContext) (R, TxDecision, error) {
			r, decision, bErr := body(txCtx)
			if bErr != nil {
				return zero, Commit(), bErr
			}
			// RollbackOnly (dry-run): a SUCCESSFUL commit becomes a ROLLBACK, still returning the body
			// result — no committed change. An explicit gate Rollback stays a rollback.
			if rollbackOnly {
				return r, Rollback(), nil
			}
			return r, decision, nil
		})
		if err == nil {
			return result, nil
		}
		// The connection of the request may have broken while it was not used: nothing was sent before a BEGIN that failed, so
		// it is run once more on another one, whatever the retry options are.
		if beginFailed && !replaced && options.Connection == nil && IsConnectionError(err) {
			replaced = true
			checkAttempts = max(options.RetryLimit, 2) // the one that broke may be there still
			attempt--
			continue
		}
		if attempt < retryLimit && !saved && isRetryableTxError(err) && (options.Connection == nil || !IsConnectionError(err)) {
			checkAttempts = 0
			if IsConnectionError(err) {
				checkAttempts = retryLimit
			}
			// Exponential backoff before RETRYing the whole transaction on a fresh connection.
			backoff := time.Duration(options.RetryDurationMs) * time.Millisecond * time.Duration(int64(1)<<(attempt-1))
			if backoff > 0 {
				time.Sleep(backoff)
			}
			continue
		}
		return zero, err
	}
}
