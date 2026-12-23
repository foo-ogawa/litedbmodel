// litedbmodel v2 SCP — the **ExecutionContext + central Execute/Run seam** (Phase A / #77, go).
//
// The Go port of the TS contract-defining artifact `src/scp/exec-context.ts` (#75), mirroring the
// rust port `rust/litedbmodel_runtime/src/exec_context.rs` (#76). It replaces the raw `db SQLDB`
// threaded through the leaf transport ([Execute] / [Run] / [RunGuarded]) with an [ExecutionContext]
// that carries:
//
//  1. a **connection provider** — [ExecutionContext.ConnectionFor](intent) resolves WHICH connection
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
//	② resolve the connection via ctx.ConnectionFor(intent);
//	③ execute on that connection (the ONLY driver contact point).
//
// Every direct db.Query / db.Exec in the read / tx / relation path is replaced by a call through
// this seam. A grep for `.Query(` / `.Exec(` outside the connection adapters ([dbStmtCache],
// [ownedConnection], which ARE the ONE driver contact) comes up empty in the runtime SQL path — that is the AC.
//
// # ONE interface, not sync/async-bifurcated (contract flag)
//
// The TS reference bifurcates into ExecutionContext/execute (better-sqlite3, sync) and
// AsyncExecutionContext/executeAsync (pg/mysql2, async) because that split is TS-runtime specific.
// Per the #77 contract flags the Go port **collapses to ONE interface**: Go's database/sql surface
// is a single blocking API over a goroutine-safe connection pool (a *sql.DB) — there is exactly ONE
// [ExecutionContext] / one [Execute] / one [Run]. There is likewise **no executeSafeIntegers** —
// that is a better-sqlite3 #59 BIGINT toggle; Go / PG / MySQL return BIGINT natively (int64 / string
// via scanCell), so the read seam is a plain execute.
//
// # Per-execution connection ownership (§3) — the concurrent-tx fix
//
// A transaction checks out ONE OWNED connection via db.Conn() → a *sql.Conn (Go's connection-owning
// primitive that keeps tx-control OBSERVABLE: it binds exactly one pooled connection for the tx's whole
// lifetime, the analogue of v1 `PoolTransaction`), pins it into a tx-scoped [ExecutionContext] threaded
// on a context.Context, then issues its OWN tx-control (SET/BEGIN/COMMIT/ROLLBACK) as REAL SQL THROUGH
// the seam ([Run] on the pinned conn) so a middleware OBSERVES it — full TS parity (Phase D / #94). The
// body's every statement of the tx's own database (an unnamed one, or one naming that database) resolves that *sql.Conn via ConnectionFor; a conn whose
// transaction did not end in a completed COMMIT/ROLLBACK is DESTROYED on release (see [releaseSQLConn]). Concurrent transactions each own a
// DISTINCT *sql.Conn over a DISTINCT pooled connection ⇒ isolated. There is NO driver-global tx slot,
// and no *sql.Tx (whose BEGIN/Commit/Rollback are opaque method calls the seam can't observe); this
// seam makes ownership central + explicit + middleware-visible, and forbids any shared-tx state.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"sync/atomic"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

// ── Statement intent & the driver contact (§5) ────────────────────────────────

// StatementIntent is what a statement needs from the connection provider (§3): whether it writes (so
// it must go to a writer / the tx-owned connection, never a read replica) and an optional named DB
// (multi-DB routing, Phase B). Phase A resolves only Write (tx-owned vs. primary) and ignores DB
// (single DB); the field is in the contract now so B/C/D extend the resolver — not the seam.
type StatementIntent struct {
	// Write is true when the statement writes (INSERT/UPDATE/DELETE or BEGIN/COMMIT/ROLLBACK) ⇒ the
	// writer / tx connection.
	Write bool
	// DB is the named-DB routing key (multi-DB, Phase B). "" ⇒ the primary DB.
	DB string
}

// ReadIntent is a read intent (Write=false, primary DB).
func ReadIntent() StatementIntent { return StatementIntent{Write: false} }

// WriteIntent is a write intent (Write=true, primary DB).
func WriteIntent() StatementIntent { return StatementIntent{Write: true} }

// RunInfo is a non-returning write summary (INSERT/UPDATE/DELETE affected + last insert id), the
// analogue of better-sqlite3's `{changes, lastInsertRowid}`.
type RunInfo struct {
	Changes         int64
	LastInsertRowid int64
}

// ── The ONE driver contact point (§5) — a Connection ──────────────────────────

// Connection is the ONE driver contact point (§5): a resolved connection a statement runs on.
// Outside a tx this wraps the primary SQLDB (a *sql.DB — a pooled connection per call); inside a tx
// it wraps the tx-owned *sql.Conn ([ownedConnection]). The seam is the ONLY caller; the runtime SQL path
// never touches a db.Query / db.Exec directly.
type Connection interface {
	// Execute runs a SELECT / RETURNING statement; returns the raw rows.
	Execute(sql string, args []any) ([]wire.WireValue, error)
	// Run runs a non-returning write / DDL / tx-control statement; returns the affected summary.
	Run(sql string, args []any) (RunInfo, error)
}

// dbConnection is the primary db as a [Connection]: a *sql.DB, whose statements are kept ([dbStmtCache]), or a SQLDB of
// the host's: a *sql.Tx it began, or one of its own, which may have only Query and Exec.
type dbConnection struct {
	db    SQLDB
	stmts *dbStmtCache // nil for a SQLDB of the host's
}

func newDBConnection(db SQLDB) dbConnection {
	if sqlDB, ok := db.(*sql.DB); ok {
		return dbConnection{db: db, stmts: cacheForDB(sqlDB)}
	}
	return dbConnection{db: db}
}

func (c dbConnection) Execute(sql string, args []any) ([]wire.WireValue, error) {
	return executeOn(context.Background(), c, sql, args)
}

func (c dbConnection) Run(sql string, args []any) (RunInfo, error) {
	return c.exec(context.Background(), sql, "", args)
}

func (c dbConnection) query(ctx context.Context, query, dialect string, args []any) (result, error) {
	if c.stmts != nil {
		return c.stmts.query(ctx, query, dialect, args)
	}
	query = renderPlaceholders(query, dialect)
	if db, ok := c.db.(contextDB); ok {
		return rowsOf(db.QueryContext(ctx, query, args...))
	}
	return rowsOf(c.db.Query(query, args...))
}

func (c dbConnection) exec(ctx context.Context, query, dialect string, args []any) (RunInfo, error) {
	if c.stmts != nil {
		return c.stmts.exec(ctx, query, dialect, args)
	}
	query = renderPlaceholders(query, dialect)
	if db, ok := c.db.(contextDB); ok {
		return writeSummary(db.ExecContext(ctx, query, args...))
	}
	return writeSummary(c.db.Exec(query, args...))
}

// ── Middleware chain (§4) — the hook point (empty in Phase A) ──────────────────

// SeamNext is the terminal of a middleware chain: resolve the connection + execute (the seam's ②③).
type SeamNext[T any] func(sql string, args []any) (T, error)

// ReadMiddleware / WriteMiddleware wrap a statement, delegating to `next` (Phase D supplies the
// registration API). Kept homogeneous per result type (rows / a run summary) so the fold is
// monomorphic — ONE registration shape per seam.
type ReadMiddleware func(sql string, args []any, next SeamNext[[]wire.WireValue]) ([]wire.WireValue, error)
type WriteMiddleware func(sql string, args []any, next SeamNext[RunInfo]) (RunInfo, error)

// MiddlewareChain is the ordered middleware chain a ctx carries (§4). wrapRead/wrapWrite fold the
// middlewares around `next` (the connection-resolve + execute terminal). An EMPTY chain is a pure
// passthrough — wrap returns next(sql, args) verbatim, so Phase A behavior is byte-identical.
//
// A chain resolves its middlewares from a [middlewareSource] at EACH wrap (mirror the TS
// MiddlewareStackSource) rather than capturing a fixed slice at construction — so a middleware
// REGISTERED after the ctx was built (the normal register-then-query order), and a per-execution-scope
// registry (concurrent isolation, Phase D), are both honored. A nil source ⇒ a fixed empty chain (the
// Phase A backward-compat passthrough: no registration surface ⇒ nothing to resolve ⇒ byte-identical).
type MiddlewareChain struct {
	// source resolves the CURRENT SQL-level middlewares (read + write), outermost-first, at wrap time.
	// nil ⇒ a guaranteed-empty passthrough chain (Phase A). Set by [ContextForDB] et al. to read the
	// per-scope registry carried on the ctx's Go context.Context (Phase D).
	source middlewareSource
	// registry is what source reads; a statement asks it first whether there is anything to read.
	registry *Registry
}

// middlewareSource resolves the live SQL-level middlewares (read + write slices, index 0 = outermost)
// at each wrap. The Phase D registry-backed source reads the current execution scope's stack.
type middlewareSource func() (read []ReadMiddleware, write []WriteMiddleware)

// NewMiddlewareChain returns a new empty chain (Phase A default — a nil-source pure passthrough).
func NewMiddlewareChain() *MiddlewareChain { return &MiddlewareChain{} }

// newSourcedChain returns a chain whose middlewares are resolved from `source` at each wrap (Phase D).
func newSourcedChain(source middlewareSource) *MiddlewareChain {
	return &MiddlewareChain{source: source}
}

// resolve returns the current read + write middleware slices (index 0 = outermost), or (nil, nil) for
// a nil-source Phase A chain.
func (m *MiddlewareChain) resolve() (read []ReadMiddleware, write []WriteMiddleware) {
	if m.source == nil {
		return nil, nil
	}
	return m.source()
}

// mayHook is false only when no middleware sees the next statement.
func (m *MiddlewareChain) mayHook() bool {
	if m.registry != nil {
		return m.registry.hooked.Load()
	}
	return m.source != nil
}

// IsEmpty reports whether the chain is empty RIGHT NOW (⇒ this wrap is a guaranteed passthrough).
func (m *MiddlewareChain) IsEmpty() bool {
	read, write := m.resolve()
	return len(read) == 0 && len(write) == 0
}

// wrapRead folds the READ chain around `next`, then invokes it. Empty ⇒ next(sql, args) verbatim.
// @implements FR-903
func (m *MiddlewareChain) wrapRead(sql string, args []any, next SeamNext[[]wire.WireValue]) ([]wire.WireValue, error) {
	read, _ := m.resolve()
	if len(read) == 0 {
		return next(sql, args) // fast path: no middleware ⇒ byte-identical passthrough
	}
	fn := next
	for i := len(read) - 1; i >= 0; i-- {
		mw := read[i]
		inner := fn
		fn = func(s string, p []any) ([]wire.WireValue, error) { return mw(s, p, inner) }
	}
	return fn(sql, args)
}

// wrapWrite folds the WRITE chain around `next`, then invokes it. Empty ⇒ next(sql, args) verbatim.
func (m *MiddlewareChain) wrapWrite(sql string, args []any, next SeamNext[RunInfo]) (RunInfo, error) {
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
// the leaf transport and the central Execute/Run/RunGuarded seam in place of a
// raw `db SQLDB`. It carries the connection provider (the primary db + an optional pinned tx
// connection), the middleware chain, and derives a tx-scoped ctx via [ExecutionContext.WithTxConnection].
//
// It also carries a context.Context (Go-idiomatic ctx propagation): the SAME Context flows into the
// derived tx-scoped ctx so a future cancellation / deadline (Phase C) threads through the seam
// without a signature change.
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
	middleware *MiddlewareChain
	// pinned is the tx-owned connection (present ⇒ this is a tx-scoped ctx; every statement
	// of the tx's own database (an unnamed one, or one naming that database) resolves it). nil outside a transaction.
	pinned Connection
	// readOnly is the READ-ONLY marker (Phase B / #83 write=tx guard — mirror v1 `withWriter` / the
	// TS `withReadOnly` ALS marker / rust `read_only`): a write in a read-only-scoped ctx is REJECTED
	// ([WriteInReadOnly]). The explicit-ctx analogue of the TS async-local read-only marker; derived
	// via [ExecutionContext.WithReadOnly].
	readOnly bool
	// routing is the Phase C (#89) connection-routing config (the multi-DB [ConnectionRegistry] + the
	// [WriterStickyClock]). nil ⇒ the Phase A/B single-primary-db path (ConnectionFor returns the
	// primary-db connection, byte-identical). Non-nil ⇒ ConnectionFor completes its resolution steps
	// 2-4 (reader/writer split, writer-sticky, named-DB) via [resolvePool]. Set by [ContextForRouting].
	routing *RoutingConfig
	// writerScope is the Phase C (#89) [WithWriter] marker (the explicit-ctx analogue of the TS
	// withWriter async-local): a READ in a writer scope routes to the WRITER pool (read-your-writes),
	// and — because WithWriter also sets readOnly — any write is rejected. Derived via
	// [ExecutionContext.WithWriter].
	writerScope bool
	// connection is the NAMED DB this ctx's TRANSACTIONS open on (Phase C-2 multi-DB):
	// [ExecutionContext.acquireTxConnection] resolves the WRITER pool of THIS name. "" ⇒ the default
	// connection; ignored when routing is nil (the Phase A/B single-db path). A STATEMENT names its DB
	// per call ([StatementIntent.DB]) — a transaction cannot, because the covered plane's tx boundary
	// ([WithAmbientTransaction]) takes no connection name, so the tx's target rides on the ctx. Derived via
	// [ExecutionContext.WithConnectionName]; twin of python `ExecutionContext._connection` (read by
	// `begin_tx`) and of the `connection` argument rust `transaction_on` / TS `withTransactionAsync` /
	// php `routedTransaction` take.
	connection string
	// sticky is this ctx's REQUEST SCOPE on the [WriterStickyClock]: the time of the latest commit made
	// through this ctx or any ctx derived from it. Every constructor (ContextFor*) starts a fresh one and
	// every derivation shares it, so a commit routes the committing request's later reads to the writer
	// and no other request's. Consulted only when routing carries a sticky clock.
	sticky *StickyScope
}

// sharedEmptyChain is the Phase A middleware chain — a nil-source empty passthrough so a ctx can be
// built without any registration surface. It is used by [ContextForDBWith] when the caller passes a
// nil chain AND a background Go context (no scope to resolve).
var sharedEmptyChain = NewMiddlewareChain()

// registryChainFor builds the Phase D middleware chain for a ctx riding `goCtx`: it resolves the
// current execution scope's registry (carried on `goCtx`, else the process-global default) at EACH
// wrap. When no middleware is registered the resolved slices are empty ⇒ the seam is a byte-identical
// passthrough (the conformance / livedb / bench runners register none). This is the Go analogue of the
// TS `new MiddlewareChain(activeSqlMiddlewares)` — the chain reads the LIVE ambient/scope stack, not a
// snapshot, so a register-then-query order and per-scope isolation both resolve correctly.
func registryChainFor(goCtx context.Context) *MiddlewareChain {
	registry := currentRegistry(goCtx) // a context's registry is fixed
	chain := newSourcedChain(registry.sqlMiddlewares)
	chain.registry = registry
	return chain
}

// ContextForDB is the **backward-compat wrapper (§6)**: wrap a raw SQLDB in a thin [ExecutionContext]
// (primary = db, a background Go context, no pinned tx connection, a single DB). Its middleware chain
// resolves the ambient/scope registry (Phase D) at wrap time — so a middleware registered via
// [RegisterMiddleware] under a [WithMiddlewareScope] intercepts the SQL, and, when NO middleware is
// registered (the conformance / livedb / bench runners), the chain is empty and the seam is a pure
// **byte-identical** passthrough to the driver. Go analogue of the TS contextForDriver.
func ContextForDB(db SQLDB) *ExecutionContext {
	goCtx := context.Background()
	return &ExecutionContext{ctx: asRuntimeStatement(goCtx), db: db, middleware: registryChainFor(goCtx), sticky: &StickyScope{}}
}

// ContextForDBCtx wraps a raw SQLDB riding a caller-supplied context.Context (Phase D: a scoped Go
// context carrying a per-request middleware registry via [WithMiddlewareScope]). The middleware chain
// resolves THAT context's scope registry at wrap time, so a middleware registered inside the scope is
// seen and concurrent scopes stay isolated. Primary = db, no pinned tx connection, a single DB.
func ContextForDBCtx(goCtx context.Context, db SQLDB) *ExecutionContext {
	if goCtx == nil {
		goCtx = context.Background()
	}
	return &ExecutionContext{ctx: asRuntimeStatement(goCtx), db: db, middleware: registryChainFor(goCtx), sticky: &StickyScope{}}
}

// ContextForDBWith wraps a raw SQLDB with a caller-supplied context.Context + an explicit
// [MiddlewareChain]. When `middleware` is nil the chain is sourced from the passed context's scope
// registry (Phase D) — so a scoped Go context resolves its registered middlewares; a background
// context with no registrations stays a byte-identical passthrough. Prefer [ContextForDB] /
// [ContextForDBCtx] unless you hold a hand-built chain.
func ContextForDBWith(ctx context.Context, db SQLDB, middleware *MiddlewareChain) *ExecutionContext {
	if ctx == nil {
		ctx = context.Background()
	}
	if middleware == nil {
		middleware = registryChainFor(ctx)
	}
	return &ExecutionContext{ctx: asRuntimeStatement(ctx), db: db, middleware: middleware, sticky: &StickyScope{}}
}

// ContextForRouting builds a Phase C (#89) routed [ExecutionContext] over a [RoutingConfig] (the
// multi-DB [ConnectionRegistry] + [WriterStickyClock]). Reads/writes resolve their pool via
// [resolvePool] (reader/writer split, writer-sticky, named-DB); no primary db is threaded (the
// routing registry owns the pools). Middleware defaults to the shared empty chain (Phase A
// passthrough) when nil; a background Go context is used. A ctx built from a SINGLE-default registry
// with Reader == Writer + a disabled sticky clock resolves byte-identically to the Phase A/B
// single-pool path. This is the go analogue of the TS `new PooledAsyncContext(routing)`.
func ContextForRouting(routing RoutingConfig, middleware *MiddlewareChain) *ExecutionContext {
	goCtx := context.Background()
	if middleware == nil {
		middleware = registryChainFor(goCtx)
	}
	return &ExecutionContext{ctx: asRuntimeStatement(goCtx), middleware: middleware, routing: &routing, sticky: &StickyScope{}}
}

// ContextForRoutingCtx is [ContextForRouting] riding a caller-supplied (scoped) context.Context, so
// the routed async path resolves the scope's middleware registry at wrap time (Phase D).
func ContextForRoutingCtx(goCtx context.Context, routing RoutingConfig) *ExecutionContext {
	if goCtx == nil {
		goCtx = context.Background()
	}
	return &ExecutionContext{ctx: asRuntimeStatement(goCtx), middleware: registryChainFor(goCtx), routing: &routing, sticky: &StickyScope{}}
}

// Routing returns the Phase C routing config this ctx carries (nil for the Phase A/B primary-db path).
func (c *ExecutionContext) Routing() *RoutingConfig { return c.routing }

// Context returns the Go context.Context this ExecutionContext rides.
func (c *ExecutionContext) Context() context.Context { return c.ctx }

// goContext is the context the ctx's statements run on.
func (c *ExecutionContext) goContext() context.Context {
	if c.ctx == nil {
		return context.Background()
	}
	return c.ctx
}

// Middleware returns the middleware chain this ctx carries (§4).
func (c *ExecutionContext) Middleware() *MiddlewareChain { return c.middleware }

// DB returns the primary db (for the pooled read fan-out, which needs the goroutine-safe *sql.DB the
// concurrent sibling relations share — the tx path never fans out, so this is the non-tx provider).
func (c *ExecutionContext) DB() SQLDB { return c.db }

// InTransaction reports whether this is a tx-scoped ctx (a pinned connection is present). This is
// the explicit-ctx analogue of the TS async-local "inside a transaction" marker — the write=tx guard
// reads it, and the public [Transaction] boundary reads it for NESTED-tx join detection.
func (c *ExecutionContext) InTransaction() bool { return c.pinned != nil }

// ReadOnly reports whether this is a READ-ONLY-scoped ctx (Phase B / #83 write=tx guard). A write
// here is REJECTED ([WriteInReadOnly]) — the explicit-ctx analogue of the TS `withReadOnly` / v1
// `withWriter` read-only marker. Derived via [ExecutionContext.WithReadOnly].
func (c *ExecutionContext) ReadOnly() bool { return c.readOnly }

// checkWrite is the write=tx guard ([CheckWriteAllowed]) of every declared write: those of a generated module and
// [RunGuarded]. It is asked before a middleware sees the write and before a connection is taken for it. A transaction
// is the one this ctx runs in, or the *sql.Tx the application began and gave to [ContextForDB]. One it began in SQL
// (`BEGIN` on a *sql.DB) is not seen: database/sql does not tell, and may run the next statement on another connection.
func (c *ExecutionContext) checkWrite(operation string, model string) error {
	inTransaction := c.pinned != nil
	if !inTransaction {
		_, inTransaction = c.db.(*sql.Tx)
	}
	return CheckWriteAllowed(operation, model, inTransaction, c.readOnly)
}

// WithReadOnly derives a READ-ONLY-scoped ctx (mirror v1 `withWriter` / the TS `withReadOnly` / rust
// `with_read_only`): reads are allowed, but ANY declared write (a generated module's, or [RunGuarded]) is
// rejected with [WriteInReadOnly]. Used for a
// writer-pinned read scope that must never accidentally mutate. Shares the primary db + middleware +
// Go context + pinned tx connection.
func (c *ExecutionContext) WithReadOnly() *ExecutionContext {
	d := *c
	d.readOnly = true
	return &d
}

// WithWriter derives a WRITER-scoped ctx (Phase C / #89 — the go analogue of the TS `withWriter`):
// every READ this ctx issues routes to the WRITER pool (read-your-writes without replication lag),
// and — because it ALSO sets the read-only marker — ANY declared write (a generated module's, or
// [RunGuarded]) is rejected with [WriteInReadOnly] (v1 parity —
// withWriter reads never mutate). Inside a transaction the tx-owned connection already wins in
// ConnectionFor, so WithWriter there is a no-op on routing (matches v1 :2941). Shares the primary db +
// middleware + Go context + pinned tx connection + routing.
// @implements FR-507
func (c *ExecutionContext) WithWriter() *ExecutionContext {
	d := *c
	d.readOnly = true
	d.writerScope = true
	return &d
}

// InWriterScope reports whether this is a [WithWriter]-scoped ctx (reads route to the writer).
func (c *ExecutionContext) InWriterScope() bool { return c.writerScope }

// WithConnectionName derives a ctx whose TRANSACTIONS open on the NAMED connection `name` (Phase C-2
// multi-DB): [ExecutionContext.acquireTxConnection] then checks the tx's owned connection out of THAT
// registry pair's WRITER pool, so the whole BEGIN…COMMIT — and every statement in the body
// of the tx's own database, which resolves the pin — runs on it. A statement naming a DIFFERENT database is rejected ([namedDBDisagreesWithTx]): a transaction cannot span two. "" ⇒ the default
// connection; a no-op shape change on the single-db path (routing nil). Reads/writes OUTSIDE a transaction still name their DB per statement
// ([StatementIntent.DB]) — this answers the one question a statement intent cannot reach, because a
// transaction is opened by the boundary, not by a statement. Shares the primary db + middleware + Go
// context + pinned tx connection + routing + writer/read-only markers. Go analogue of python
// `with_connection_name`; the `connection` argument of rust `transaction_on` / the TS
// `withTransactionAsync` / php `routedTransaction` names the same thing.
func (c *ExecutionContext) WithConnectionName(name string) *ExecutionContext {
	d := *c
	d.connection = name
	return &d
}

// ConnectionFor resolves WHICH connection a statement runs on (§3). Resolution order:
//  1. the tx-owned (pinned) connection, for every statement of the tx's own database (Phase A — only the ctx
//     holds the pin; a statement naming a DIFFERENT database is rejected there rather than routed);
//  2. else, if this ctx carries a Phase C [RoutingConfig], [resolvePool] picks the reader/writer pool
//     of the named connection (steps 2-4) and the returned connection acquires/runs/releases one
//     owned pooled connection per statement (the per-statement ownership the read fan-out uses);
//  3. else (Phase A/B single-primary-db path), the primary db (byte-identical — routing nil).
//
// A resolution failure — an unknown named DB, or a ctx that reaches step 3 with NO primary db (e.g. a
// [ContextForRouting] ctx whose routing was dropped along the way) — is a loud WIRING bug, and it is
// deferred to the acquired connection's Execute/Run: Go's Connection has no error return on
// ConnectionFor, so the error is carried by a [failingConnection] whose Execute/Run surface it — the
// seam propagates it uniformly (mirrors the TS synchronous throw inside connectionFor being surfaced
// through the seam). Handing back a dbConnection over a nil db instead made that wiring bug a SIGSEGV
// inside database/sql, which names no port, no ctx and no reason — and takes the whole test binary with
// it (#216).
func (c *ExecutionContext) ConnectionFor(intent StatementIntent) Connection {
	if c.pinned != nil {
		// A statement that names a DIFFERENT database than the transaction opened on cannot be honored on
		// the pinned connection — a transaction is ONE connection on ONE database — so it is LOUD rather
		// than silently executed against the transaction's database (#217). The name the tx opened on is
		// this ctx's own ([ExecutionContext.WithConnectionName], the same field acquireTxConnection reads).
		if err := namedDBDisagreesWithTx(intent.DB, c.connection); err != nil {
			return failingConnection{err: err}
		}
		return c.pinned
	}
	if c.routing != nil {
		pool, err := resolvePool(intent, c.writerScope, c.sticky, *c.routing)
		if err != nil {
			return failingConnection{err: err}
		}
		return pooledStatementConnection{pool: pool}
	}
	if c.db == nil {
		return failingConnection{err: &SqlFailure{Kind: KindDriverError, Policy: "fail",
			Msg: "scp exec-context: this context has no connection to run a statement on — it carries " +
				"neither a routing config nor a primary db. Build it with ContextForDB/ContextForRouting."}}
	}
	// No pin: a statement that NAMES a database has nowhere to go on a single-primary-db ctx either
	// (there is no registry to resolve the name against), so it is LOUD — exactly as an unregistered name
	// is on a routed ctx ([ConnectionRegistry.PairFor]). Running it on the primary db instead would
	// execute it against a DIFFERENT database than its model declares, silently (#217).
	if err := namedDBUnroutable(intent.DB, "a single-primary-db (non-routed) execution context"); err != nil {
		return failingConnection{err: err}
	}
	return newDBConnection(c.db)
}

// WithTxConnection derives a tx-scoped ctx pinning `conn` (every statement of the tx's own database (an unnamed one, or one naming that database) resolves it while this ctx
// is used). The derived ctx shares the primary db + middleware chain + Go context + routing;
// ConnectionFor returns the pinned tx connection instead of the db. This is the Go analogue of the TS
// withConnection(conn, true) / rust with_tx_connection.
func (c *ExecutionContext) WithTxConnection(conn Connection) *ExecutionContext {
	// A tx-scoped ctx INHERITS the read-only + writer markers + routing: a Transaction() opened inside
	// a read-only scope is still read-only (v1 parity — withWriter reads never mutate).
	d := *c
	d.pinned = conn
	return &d
}

// acquireTxConnection checks out the ONE OWNED connection a TRANSACTION runs on (§3) — the ownership
// step, resolved BY THIS CTX exactly as [ExecutionContext.ConnectionFor] resolves a statement's, and
// returning the release hook that gives it back. Resolution order:
//
//  1. WITH a Phase C [RoutingConfig]: a transaction is a WRITE on the ctx's NAMED db ⇒ [resolvePool]
//     on that intent picks the WRITER pool OF THAT DB ([ExecutionContext.WithConnectionName]; "" ⇒ the
//     default connection), which hands out one owned connection ([Pool.Acquire]); the hook returns it
//     to THAT pool (destroyed when poisoned). Every statement of the body of the tx's own database (an unnamed one, or one naming that database)
//     then resolves the pin (ConnectionFor step 1), so the whole BEGIN…COMMIT runs on that one writer
//     connection; one naming a DIFFERENT database is rejected there rather than routed.
//  2. else (Phase A/B single-primary-db path): the ctx's primary db checks out one *sql.Conn (db.Conn
//     — Go's connection-owning primitive), carrying the tx's prepared-statement cache; the hook closes
//     the cache and returns/destroys the connection ([releaseSQLConn]). Byte-identical to Phase A/B.
//
// The primary db must be tx-capable ([TxDB]; a *sql.DB is both that and a [SQLDB]) — a ctx with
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
func (c *ExecutionContext) acquireTxConnection(checkAttempts int) (Connection, func(poisoned bool), error) {
	for attempt := 1; ; attempt++ {
		conn, release, err := c.checkoutTxConnection()
		if err != nil || checkAttempts == 0 {
			return conn, release, err
		}
		_, probeErr := executeOn(c.goContext(), conn, "SELECT 1", nil)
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
func (c *ExecutionContext) checkoutTxConnection() (Connection, func(poisoned bool), error) {
	if c.routing != nil {
		pool, err := resolvePool(StatementIntent{Write: true, DB: c.connection}, c.writerScope, c.sticky, *c.routing)
		if err != nil {
			return nil, nil, err
		}
		conn, err := pool.Acquire()
		if err != nil {
			return nil, nil, err
		}
		return conn, func(poisoned bool) { _ = pool.Release(conn, poisoned) }, nil
	}
	txDB, ok := c.db.(TxDB)
	if !ok {
		return nil, nil, &SqlFailure{Kind: KindDriverError, Policy: "fail",
			Msg: "scp exec-context: this context cannot open a transaction — it carries no routing " +
				"config and its primary db is not transaction-capable (a *sql.DB is). Build it with " +
				"ContextForDB/ContextForRouting."}
	}
	goCtx := c.goContext()
	conn, err := txDB.Conn(goCtx)
	if err != nil {
		return nil, nil, mapSqliteError(err)
	}
	// The tx carries a per-connection prepared-statement cache (prepare-once, reuse across the tx
	// body); its stmts are bound to THIS *sql.Conn and are closed at release (before the conn returns
	// to the pool).
	stmtCache := newTxStmtCache(txDB, conn)
	return &ownedConnection{conn: conn, cache: stmtCache},
		func(poisoned bool) {
			stmtCache.closeAll()
			_ = releaseSQLConn(conn, poisoned)
		}, nil
}

// pooledStatementConnection is the ConnectionFor result for the Phase C routing path: it acquires ONE
// owned pooled connection, runs the statement, and releases it (acquire → run → release per statement)
// — the go analogue of the TS PooledAsyncContext.connectionFor inline wrapper. This is the read
// fan-out ownership model: each concurrent sibling statement acquires its own connection (bounded by
// the pool's MaxOpenConns cap). A poisoned connection (a statement error) is released as DESTROYED so
// it never re-enters the pool with a fired statement_timeout / aborted session.
type pooledStatementConnection struct {
	pool Pool
}

func (c pooledStatementConnection) Execute(sql string, args []any) ([]wire.WireValue, error) {
	return executeOn(context.Background(), c, sql, args)
}

func (c pooledStatementConnection) Run(sql string, args []any) (RunInfo, error) {
	return c.exec(context.Background(), sql, "", args)
}

func (c pooledStatementConnection) query(ctx context.Context, sql, dialect string, args []any) (result, error) {
	conn, err := c.pool.Acquire()
	if err != nil {
		return result{}, err
	}
	res, err := queryOn(ctx, conn, sql, dialect, args)
	if err != nil || res.rows == nil {
		_ = c.pool.Release(conn, err != nil)
		return res, err
	}
	res.release = func(err error) { _ = c.pool.Release(conn, err != nil) }
	return res, nil
}

func (c pooledStatementConnection) exec(ctx context.Context, sql, dialect string, args []any) (RunInfo, error) {
	conn, err := c.pool.Acquire()
	if err != nil {
		return RunInfo{}, err
	}
	info, err := execOn(ctx, conn, sql, dialect, args)
	_ = c.pool.Release(conn, err != nil)
	return info, err
}

// failingConnection carries a ConnectionFor resolution error (an unknown named DB) to the seam: its
// Execute/Run return the error, so a loud routing failure is surfaced through the SAME central seam
// as any driver error (mirrors the TS synchronous throw in connectionFor).
type failingConnection struct {
	err error
}

func (c failingConnection) Execute(string, []any) ([]wire.WireValue, error) { return nil, c.err }
func (c failingConnection) Run(string, []any) (RunInfo, error)              { return RunInfo{}, c.err }

// ── The central seam (§2) — the ONLY place SQL meets a connection ─────────────

// Execute is the central READ seam: ① middleware chain, ② resolve the connection, ③ execute. Every
// read (primary read node, relation batch, tx-body SELECT/RETURNING) funnels through here.
func Execute(ctx *ExecutionContext, sql string, args []any, intent StatementIntent) ([]wire.WireValue, error) {
	return execute(ctx.goContext(), ctx, sql, args, intent)
}

// execute is [Execute] for a statement whose caller has a context of its own.
func execute(goCtx context.Context, ctx *ExecutionContext, sql string, args []any, intent StatementIntent) ([]wire.WireValue, error) {
	conn := ctx.ConnectionFor(intent)
	return ctx.middleware.wrapRead(sql, args, func(s string, p []any) ([]wire.WireValue, error) {
		return executeOn(goCtx, conn, s, p)
	})
}

// Run is the central WRITE seam: ① middleware chain, ② resolve the connection, ③ run. Every write and
// every tx-control statement (BEGIN/COMMIT/ROLLBACK on the non-tx db path) funnels through here.
func Run(ctx *ExecutionContext, sql string, args []any, intent StatementIntent) (RunInfo, error) {
	return run(ctx.goContext(), ctx, sql, args, intent)
}

// run is [Run] for a statement whose caller has a context of its own.
func run(goCtx context.Context, ctx *ExecutionContext, sql string, args []any, intent StatementIntent) (RunInfo, error) {
	conn := ctx.ConnectionFor(intent)
	return ctx.middleware.wrapWrite(sql, args, func(s string, p []any) (RunInfo, error) {
		return execOn(goCtx, conn, s, "", p)
	})
}

// RunGuarded is the GUARDED write seam (Phase B / #83): enforce the write=tx guard
// ([CheckWriteAllowed]) for a DATA-mutating statement, then delegate to [Run]. A write issued
// OUTSIDE a transaction is rejected with [WriteOutsideTransaction]; a write in a
// [ExecutionContext.WithReadOnly] scope is rejected with [WriteInReadOnly] (read-only checked FIRST,
// v1 order). Tx-control statements (BEGIN/COMMIT/ROLLBACK/SET) are NOT guarded — the tx runtime
// issues them to OPEN the very scope the guard checks.
func RunGuarded(ctx *ExecutionContext, sql string, args []any, operation string, model string) (RunInfo, error) {
	if err := ctx.checkWrite(operation, model); err != nil {
		return RunInfo{}, err
	}
	return Run(ctx, sql, args, WriteIntent())
}

// ── Per-execution transaction ownership (§3) — the concurrent-tx fix ──────────

// settleGuard is the turn a transaction's statements take on its connection, and the end of them. A connection takes
// one statement at a time — a second one while the first one's rows are open fails, or breaks the connection — so a
// statement waits for its turn and holds it until its rows are closed. [settleGuard.settle] takes a turn too: it waits
// for the statement in flight, and every later one is refused with [TransactionClosed].
type settleGuard struct {
	turn       chan struct{} // capacity 1: the statement whose value is in it has the connection
	closed     bool          // read and written while holding the turn
	failure    error         // the last failure of a statement
	undone     bool          // the server undid the transaction on it; both are read and written while holding the turn
	started    atomic.Int64  // statements that began (waiting included) and have not finished
	unfinished atomic.Bool   // a statement had not finished when settle began
}

// begin waits for the statement's turn. A caller whose ctx ends while waiting fails alone: the transaction goes on.
// @implements FR-301
func (g *settleGuard) begin(ctx context.Context) error {
	g.started.Add(1)
	select {
	case g.turn <- struct{}{}:
	case <-ctx.Done():
		g.started.Add(-1)
		return mapSqliteError(ctx.Err())
	}
	if g.closed {
		g.end()
		return TransactionClosed()
	}
	if g.undone {
		err := TransactionRolledBack(g.failure)
		g.end()
		return err
	}
	return nil
}

func (g *settleGuard) end() {
	<-g.turn
	g.started.Add(-1)
}

// settle closes the guard (idempotent), waits for the statement in flight, and reports whether any statement had not
// finished when it began (a query the body did not wait for).
// @implements FR-302
func (g *settleGuard) settle() bool {
	if g.started.Load() > 0 {
		g.unfinished.Store(true)
	}
	g.turn <- struct{}{}
	g.closed = true
	<-g.turn
	return g.unfinished.Load()
}

// settleGuardConnection is the [Connection] the transaction BODY's ctx pins: the owned connection, one statement at a
// time, until the body has returned.
type settleGuardConnection struct {
	settleGuard
	conn    Connection
	sent    bool // the last COMMIT or ROLLBACK reached the connection
	outside bool // the connection is outside the transaction
}

// finish sends the COMMIT or the ROLLBACK through the seam of ctx, which holds the connection itself. A middleware can
// answer it without passing it on; the transaction is then rolled back on the connection, unseen by the middleware.
func (g *settleGuardConnection) finish(ctx *ExecutionContext, sql string) error {
	g.sent = false
	goCtx := ctx.goContext()
	_, err := ctx.middleware.wrapWrite(sql, nil, func(s string, p []any) (RunInfo, error) { return g.send(goCtx, s, p) })
	if !g.sent && (err == nil || sql == "ROLLBACK") { // the caller rolls a failed COMMIT back
		_, _ = g.send(goCtx, "ROLLBACK", nil)
	}
	return err
}

func (g *settleGuardConnection) send(ctx context.Context, sql string, args []any) (RunInfo, error) {
	g.sent = true
	info, err := execOn(ctx, g.conn, sql, "", args)
	if g.undone && driverCode(err) != "" {
		err = nil // SQLite refuses the ROLLBACK of a transaction it has undone
	}
	g.outside = err == nil
	return info, err
}

// note keeps the failure of a statement, and whether the server undid the whole transaction on it. Called while holding
// the turn, with no rows open.
func (g *settleGuardConnection) note(err error) {
	if err == nil || driverCode(err) == "pg 25P02" { // "current transaction is aborted": the failure before it is the cause
		return
	}
	g.failure = err
	g.undone = g.undone || undoneByServer(g.conn, err)
}

func (g *settleGuardConnection) Execute(sql string, args []any) ([]wire.WireValue, error) {
	return executeOn(context.Background(), g, sql, args)
}

func (g *settleGuardConnection) Run(sql string, args []any) (RunInfo, error) {
	return g.exec(context.Background(), sql, "", args)
}

// query holds the turn until the rows are closed.
func (g *settleGuardConnection) query(ctx context.Context, sql, dialect string, args []any) (result, error) {
	if err := g.begin(ctx); err != nil {
		return result{}, err
	}
	res, err := queryOn(ctx, g.conn, sql, dialect, args)
	g.note(err)
	if err != nil || res.rows == nil {
		g.end()
		return res, err
	}
	res.release = func(err error) {
		g.note(err)
		g.end()
	}
	return res, nil
}

func (g *settleGuardConnection) exec(ctx context.Context, sql, dialect string, args []any) (RunInfo, error) {
	if err := g.begin(ctx); err != nil {
		return RunInfo{}, err
	}
	defer g.end()
	info, err := execOn(ctx, g.conn, sql, dialect, args)
	g.note(err)
	return info, err
}

// TxDecision is the body's decision about how to end the transaction — so a body can legitimately
// ROLLBACK and STILL return a value (the gate short-circuit: a failed gate rolls back but is NOT an
// error, it returns committed:false). An error from the body always rolls back + re-raises regardless.
type TxDecision struct {
	// Rollback true ⇒ ROLLBACK the owned connection (a legitimate non-error outcome, e.g. a gate
	// short-circuit); false ⇒ COMMIT.
	Rollback bool
}

// Commit is the COMMIT decision (the tx's owned connection commits, then the body's value returns).
func Commit() TxDecision { return TxDecision{Rollback: false} }

// Rollback is the (non-error) ROLLBACK decision (the tx's owned connection rolls back, then the
// body's value returns — a legitimate gate short-circuit).
func Rollback() TxDecision { return TxDecision{Rollback: true} }

// WithTransactionDecided runs `body` inside a transaction with **per-execution connection ownership**
// (§3, the concurrent-tx fix). This is the general form: `body` decides COMMIT vs ROLLBACK (see
// [TxDecision]); a non-nil error from `body` always rolls back and re-raises.
//
//  1. check out ONE OWNED connection from the CTX ([ExecutionContext.acquireTxConnection] — the routed
//     WRITER pool, or the primary db's *sql.Conn; NO BEGIN yet), the Go analogue of v1 PoolTransaction;
//  2. pin it into a tx-scoped [ExecutionContext] so EVERY statement `body` issues of the tx's own database
//     resolves THAT connection via ConnectionFor — never a fresh pooled one, and a statement
//     naming a DIFFERENT database is rejected instead;
//  3. issue the isolation-aware BEGIN THROUGH the seam ([Run] on the pinned conn) so it is
//     middleware-visible; run body(txCtx) → COMMIT / ROLLBACK THROUGH the seam per the returned
//     decision; on any error ROLLBACK (best-effort) and re-raise;
//  4. release the owned connection back to the pool it came from — or DESTROY it when the transaction
//     did not end in a completed COMMIT/ROLLBACK (a failed BEGIN/ROLLBACK, a panicking body) — see
//     [ExecutionContext.acquireTxConnection] / [releaseSQLConn].
//
// Concurrent calls each own a DISTINCT connection, so their writes never cross-talk — the isolation a
// shared-slot model would violate. This mirrors the TS withTransactionAsync (#75) / rust
// with_transaction_decided (#76). See [WithTransactionDecidedIsolated] for the seam-visible tx-control.
func WithTransactionDecided[R any](ctx *ExecutionContext, body func(txCtx *ExecutionContext) (R, TxDecision, error)) (R, error) {
	return WithTransactionDecidedIsolated(ctx, IsolationNone, "", true, body)
}

// WithTransactionDecidedIsolated is the isolation-aware form of [WithTransactionDecided] (Phase B /
// #83), restructured for Phase D (#94) so the runtime's OWN tx-control is MIDDLEWARE-VISIBLE (full TS
// parity — owner decision option A). It:
//
//  1. checks out ONE OWNED connection FROM THE CTX ([ExecutionContext.acquireTxConnection]: the routed
//     WRITER pool, else the primary db's *sql.Conn; NO BEGIN yet), pins it into a tx-scoped ctx so
//     every statement of the tx's own database (an unnamed one, or one naming that database) resolves THIS connection;
//  2. issues the isolation-aware BEGIN ([BeginStatements]: PG `BEGIN ISOLATION LEVEL …`; MySQL a
//     preceding `SET TRANSACTION ISOLATION LEVEL …` then `BEGIN`) THROUGH the seam ([Run] on the
//     pinned conn) — so a registered SQL-level middleware OBSERVES the BEGIN (+ SET);
//  3. runs body(txCtx);
//  4. issues COMMIT (success) / ROLLBACK (gate short-circuit or body error) THROUGH the seam ([Run] on
//     the pinned conn) — middleware OBSERVES the COMMIT / ROLLBACK too;
//  5. releases the OWNED connection back to the pool only when a COMMIT/ROLLBACK completed — otherwise
//     (a failed BEGIN or ROLLBACK, a panicking body) it is DESTROYED, because it may still be inside the
//     transaction and must not re-enter the pool. A panicking body is rolled back first, then the panic
//     continues.
//
// `dialectName` selects the tx-control SQL + gates the SQLite hard-error (SQLite has no per-tx level —
// mirror [isolationPrelude]). [IsolationNone] ⇒ a bare `BEGIN`, byte-identical to the Phase A tx SQL.
// This is the ONE mechanism the public [Transaction] boundary and the write-tx plan executor both
// drive; the retry loop + nested-join live in [TransactionDecided], while THIS runs exactly ONE attempt
// on a freshly-acquired owned connection — so a retry re-checks-out a fresh conn AND re-issues BEGIN
// through the seam per attempt (a retry after a connection error thus RECONNECTS + re-BEGINs).
//
// tx-control is issued through [Run] (NOT the guarded write seam) so it is EXEMPT from the write=tx
// guard — BEGIN/COMMIT/ROLLBACK/SET are the runtime's own envelope, not user writes.
//
// useWriterAfterTransaction is the per-transaction writer-sticky switch resolved by
// [TransactionDecided] from [TransactionOptions.UseWriterAfterTransaction] and passed down HERE,
// where the arming actually happens: false ⇒ a successful COMMIT does not arm the sticky clock.
func WithTransactionDecidedIsolated[R any](ctx *ExecutionContext, isolation IsolationLevel, dialectName string, useWriterAfterTransaction bool, body func(txCtx *ExecutionContext) (R, TxDecision, error)) (R, error) {
	return withTransactionAttempt(ctx, isolation, dialectName, useWriterAfterTransaction, 0, body)
}

// withTransactionAttempt is [WithTransactionDecidedIsolated] with the checkout's probe: checkAttempts > 0
// is passed by the [TransactionDecided] retry after a connection error ([ExecutionContext.acquireTxConnection]).
// @implements FR-303
// @implements FR-310
func withTransactionAttempt[R any](ctx *ExecutionContext, isolation IsolationLevel, dialectName string, useWriterAfterTransaction bool, checkAttempts int, body func(txCtx *ExecutionContext) (R, TxDecision, error)) (R, error) {
	var zero R
	// Resolve the isolation-aware BEGIN SQL first (fail-closed: SQLite + a level is a hard error) BEFORE
	// acquiring a connection — an unsupported isolation must not check out a conn it can't honor. For
	// IsolationNone this is a bare []string{"BEGIN"} (byte-identical to the Phase A tx envelope).
	begins, err := BeginStatements(dialectName, isolation)
	if err != nil {
		return zero, err
	}

	// Check out the tx's OWNED connection — WHICH one is the CTX's answer (a routed ctx BEGINs on its
	// WRITER pool), NO BEGIN yet.
	conn, release, err := ctx.acquireTxConnection(checkAttempts)
	if err != nil {
		return zero, err
	}
	// Pin the OWNED connection into a tx-scoped ctx: every statement (data + tx-control) the
	// body/runtime issues of the tx's own database (an unnamed one, or one naming that database) resolves THIS connection through the
	// SAME seam — so tx-control is middleware-visible.
	// The body's ctx pins the conn through a settle guard: once the body has returned, a ctx the body
	// leaked (a goroutine it left running) is refused with [TransactionClosed] instead of reaching the
	// connection — in the ROLLBACK/COMMIT window it would run outside the transaction, after the release
	// the connection may already serve another request. The runtime's OWN tx-control uses ctlCtx (the raw
	// pin), still through the seam.
	guard := &settleGuardConnection{settleGuard: settleGuard{turn: make(chan struct{}, 1)}, conn: conn}
	txCtx := ctx.WithTxConnection(guard)
	ctlCtx := ctx.WithTxConnection(conn)
	// A connection is DESTROYED instead of pooled unless a COMMIT/ROLLBACK that COMPLETED on it left it outside the
	// transaction (rust `TxGuard` / python `destroy = True`): every other way out — a failed BEGIN, a failed ROLLBACK,
	// a body that PANICKED — would otherwise hand the pool a connection still inside an open transaction, which the
	// next request on it reads from and (MySQL) commits with its own BEGIN (#347).
	defer func() { release(!guard.outside) }()
	defer guard.settle() // a panicking body settles too (runs before the release above)
	// rollback ends an unsuccessful transaction: ROLLBACK through the seam (middleware-visible). The ONE way a
	// transaction whose body did not succeed ends, whether the body returned an error or panicked.
	rollback := func() error { return guard.finish(ctlCtx, "ROLLBACK") }

	// (2) BEGIN (+ isolation SET) THROUGH the seam on the pinned conn — middleware observes it.
	for _, begin := range begins {
		if _, e := Run(txCtx, begin, nil, WriteIntent()); e != nil {
			return zero, mapSqliteError(e)
		}
	}

	// (3) the transaction body. A body that PANICS never reaches the code after it, so the deferred
	// ROLLBACK below ends its transaction (after the guard has settled) and the panic then continues.
	bodyReturned := false
	defer func() {
		if !bodyReturned {
			guard.settle()
			_ = rollback()
		}
	}()
	result, decision, bodyErr := body(txCtx)
	bodyReturned = true
	// From here on txCtx is closed; tx-control runs on ctlCtx. settle waits for statements still in flight;
	// one the body did not wait for fails the transaction (ROLLBACK, never COMMIT).
	pendingAtSettle := guard.settle()
	if bodyErr != nil || pendingAtSettle {
		// A body error, or a query the body did not wait for, rolls back (best-effort; a failed ROLLBACK
		// leaves the connection inside it ⇒ destroyed on release).
		_ = rollback()
		if !pendingAtSettle {
			return zero, bodyErr // the original failure is surfaced
		}
		// A query still in flight fails the transaction with [TransactionClosed] — even when the body failed
		// (then the body's error is kept as the cause, reachable via errors.Is / errors.As, and the failure is
		// not retried: see [IsRetryableTxError]).
		f := TransactionClosed()
		f.Msg = "A query started inside the transaction had not finished when the transaction function settled. " +
			"Await every query started inside DBModel.transaction() before returning."
		f.wrapped = bodyErr
		return zero, f
	}
	if decision.Rollback {
		// (4a) a legitimate non-error rollback (e.g. a gate short-circuit): ROLLBACK through the seam,
		// return the value. A rollback failure IS surfaced (the connection would be in an unknown state).
		if e := rollback(); e != nil {
			return zero, mapSqliteError(e)
		}
		return result, nil
	}
	if guard.undone {
		guard.outside = true
		return zero, TransactionRolledBack(guard.failure)
	}
	aborted := inFailedTransaction(conn)
	// (4b) COMMIT through the seam — middleware observes it. A failed COMMIT rolls back (best-effort; a
	// failed ROLLBACK leaves the connection inside the transaction).
	if e := guard.finish(ctlCtx, "COMMIT"); e != nil {
		_ = rollback()
		f := mapSqliteError(e)
		// A connection error AT COMMIT leaves the outcome unknown (the server may have committed before
		// the response was lost): the failure is marked so [IsRetryableTxError] refuses it and the retry
		// loop surfaces it instead of re-running the body (which could write twice).
		f.commitOutcomeUnknown = IsConnectionError(f)
		return zero, f
	}
	if aborted {
		return zero, commitRolledBack(guard.failure)
	}
	// Phase C (#89): a SUCCESSFUL commit ARMS writer-sticky (read-your-writes) for the committing ctx's
	// REQUEST SCOPE — that request's subsequent reads within writerStickyDuration route to the WRITER, and
	// no other request's do. No-op when the ctx carries no routing / no sticky clock (the Phase A/B path)
	// or when sticky is disabled (.Mark checks .enabled), and skipped entirely when this tx opted out
	// per-transaction (#134).
	if useWriterAfterTransaction && ctx.routing != nil && ctx.routing.Sticky != nil {
		ctx.routing.Sticky.Mark(ctx.sticky)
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
// @implements FR-503
func releaseSQLConn(conn *sql.Conn, destroy bool) error {
	if destroy {
		_ = conn.Raw(func(any) error { return driver.ErrBadConn }) // returns the ErrBadConn it was handed
		return nil
	}
	return conn.Close()
}

// WithTransaction is the simple form of [WithTransactionDecided]: a nil error ⇒ COMMIT + return the
// value; a non-nil error ⇒ ROLLBACK + re-raise. For a body that never legitimately rolls back with a
// value.
func WithTransaction[R any](ctx *ExecutionContext, body func(txCtx *ExecutionContext) (R, error)) (R, error) {
	return WithTransactionDecided(ctx, func(txCtx *ExecutionContext) (R, TxDecision, error) {
		r, err := body(txCtx)
		return r, Commit(), err
	})
}

// ── The PUBLIC user-controlled transaction boundary (Phase B-core / #86, go port) ──

// Transaction is **the public user-controlled transaction boundary** (#86, go port of the TS
// `transaction` / rust `transaction`) — the REAL transaction feature v2 was missing.
// `Transaction(ctx, dialect, options, body)` opens ONE boundary the caller wraps around MULTIPLE
// arbitrary operations so they commit or roll back TOGETHER:
//
//	Transaction(ctx, "postgres", opts, func(txCtx *ExecutionContext) error {
//	    _, err := RunGuarded(txCtx, aSQL, aArgs, "WRITE", aModel) // ← every op inside JOINS
//	    if err != nil { return err }                             //    this ONE boundary:
//	    _, err = RunGuarded(txCtx, bSQL, bArgs, "WRITE", bModel)  //    one conn, one BEGIN…COMMIT
//	    return err
//	})
//
// # What it does (v1 `DBModel.transaction` :2787 parity, on the SCP seam)
//
// It checks out ONE owned connection FROM THE CTX (the WRITER pool of the db that ctx names — see
// [ExecutionContext.WithConnectionName] for a multi-DB target — else the primary db's
// *sql.Conn), issues the isolation-aware BEGIN as REAL SQL THROUGH
// the seam ([BeginStatements]: PG `BEGIN ISOLATION LEVEL …`; MySQL a preceding `SET TRANSACTION
// ISOLATION LEVEL …` then `BEGIN`), pins that connection into a tx-scoped [ExecutionContext], runs
// `body(txCtx)`, then COMMITs (or ROLLBACKs on a body error / options.RollbackOnly) — also THROUGH the
// seam, so a registered middleware OBSERVES the runtime tx-control — with the #81 retry loop (deadlock
// / serialization / connection error) wrapped around the WHOLE boundary, a FRESH owned *sql.Conn per
// attempt (re-issuing BEGIN through the seam each time). It drives [WithTransactionDecidedIsolated] per
// attempt (the ONE mechanism).
//
// # The ambient-tx JOIN — how operations participate (the core #86 fix; go = explicit ctx)
//
// `body` receives the tx-scoped ctx EXPLICITLY (the go-idiomatic decision — no task-local; the TS
// pins it in an async-local, go/rust thread it by argument). Every operation `body` issues receives
// THAT ctx: a write via the guarded write seam [RunGuarded], a read via the read seam. Because that ctx's
// InTransaction() is already true (a connection is pinned), the write's own tx-bracketing DETECTS
// the ambient tx and JOINS it — running its statements on the pinned owned *sql.Conn WITHOUT opening
// its own BEGIN/COMMIT (see [TransactionDecided]'s nested-join). So N operations inside one
// Transaction() produce exactly ONE BEGIN + ONE COMMIT on ONE connection. Outside a Transaction()
// the ctx's InTransaction() is false, so a bare guarded write is rejected with
// [WriteOutsideTransaction].
//
// NESTED Transaction() joins the outer (one physical BEGIN/COMMIT; an inner error rolls back the
// WHOLE tx). Isolation/retry/RollbackOnly options on a nested call are IGNORED (the outer owns them).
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
//     [IsRetryableTxError]) re-runs the WHOLE boundary on a FRESH owned *sql.Conn (re-issuing BEGIN
//     through the seam), up to RetryLimit, with exponential backoff RetryDurationMs · 2^(k-1). A
//     non-retryable error re-raises immediately. After a connection error the fresh connection is one
//     that passed a `SELECT 1` probe ([ExecutionContext.acquireTxConnection]).
//
// @implements FR-304
func TransactionDecided[R any](ctx *ExecutionContext, dialectName string, options TransactionOptions, body func(txCtx *ExecutionContext) (R, TxDecision, error)) (R, error) {
	var zero R
	// NESTED-TX JOIN (mirror v1 depth+1): already inside a tx on this ctx ⇒ join the outer. No new
	// connection, no BEGIN/COMMIT — the inner body is part of the outer physical transaction.
	// Isolation/retry/RollbackOnly on a nested call are ignored: the outer owns the envelope. A gate
	// Rollback here still returns its value (the caller reports committed:false) WITHOUT rolling back
	// the outer — the outer decides its own COMMIT/ROLLBACK.
	if ctx.InTransaction() {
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

	attempt := 0
	// checkAttempts is set when the previous attempt failed with a connection error: this attempt then runs
	// only on a connection that passed a probe, at most retryLimit tried ([ExecutionContext.acquireTxConnection]).
	checkAttempts := 0
	for {
		attempt++
		// ONE attempt on a FRESH owned *sql.Conn (a retry after a connection error thus RECONNECTS).
		result, err := withTransactionAttempt(ctx, options.Isolation, dialectName, options.useWriterAfterTx(), checkAttempts, func(txCtx *ExecutionContext) (R, TxDecision, error) {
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
		if attempt < retryLimit && IsRetryableTxError(err) {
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
