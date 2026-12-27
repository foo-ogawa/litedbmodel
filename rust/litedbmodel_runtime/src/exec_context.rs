//! litedbmodel v2 SCP — the **ExecutionContext + central execute/run seam** (Phase A / #76, rust).
//!
//! The rust port of the TS contract-defining artifact `src/scp/exec-context.ts` (#75). It replaces
//! the raw `&dyn Driver` threaded through generated read, write, transaction, and relation executors
//! with an [`ExecutionContext`] that carries:
//!
//!   1. a **connection provider** — [`ExecutionContext::connection_for`]`(intent)` resolves WHICH
//!      connection a statement runs on (the tx-owned connection, else the primary driver; Phase A
//!      wires only the tx-owned + single-DB cases, reader/writer/named-DB are B/C/D on this seam);
//!   2. a **middleware chain** — [`ExecutionContext::middleware`], wrapping every SQL (empty in
//!      Phase A = passthrough; the registration API is Phase D — this is only the hook point);
//!   3. a **pinned tx connection** — a tx-scoped ctx pins ONE owned connection so every statement in
//!      a transaction body of the tx's own database (an unnamed one, or one naming that database) runs on it (per-execution
//!      connection ownership, §3).
//!
//! ## The central seam (§2) — ALL SQL funnels through here
//!
//! ```text
//!   execute(ctx, sql, params) -> Rows      // SELECT / RETURNING reads
//!   run(ctx, sql, params)     -> RunInfo   // INSERT/UPDATE/DELETE, BEGIN/COMMIT/ROLLBACK
//! ```
//!
//! Both do the SAME three things, in order:
//!   ① run the middleware chain (empty ⇒ passthrough, behavior unchanged);
//!   ② resolve the connection via `ctx.connection_for(intent)`;
//!   ③ execute on that connection (the ONLY driver contact point).
//!
//! Every direct `driver.prepare(sql).all()/run()` in the read / tx / relation path is replaced by a
//! call through this seam. A `grep` for `.prepare(` outside the connection adapters
//! ([`DriverConnection`] and the tx handles) comes up empty in the runtime SQL path — that is the AC.
//!
//! ## ONE interface, not sync/async-bifurcated (contract flag)
//!
//! The TS reference bifurcates into `ExecutionContext`/`execute` (better-sqlite3, sync) and
//! `AsyncExecutionContext`/`executeAsync` (pg/mysql2, async) because that split is TS-runtime
//! specific. Per the #76 contract flags the rust port **collapses to ONE interface**: the rust
//! [`Driver`] seam is already a synchronous facade over async pools (each live driver `block_on`s the
//! pooled future internally), so there is exactly ONE [`ExecutionContext`] / one [`execute`] / one
//! [`run`]. There is likewise **no `executeSafeIntegers`** — that is a better-sqlite3 #59 BIGINT
//! toggle; rust/PG/MySQL return BIGINT natively (i64 / string), so the read seam is a plain execute.
//!
//! ## Per-execution connection ownership (§3) — the concurrent-tx fix
//!
//! A transaction acquires ONE connection via [`Driver::begin_tx`] (a [`TxConnection`] owned handle —
//! the rust analogue of v1 `litedbmodel.rs` `PoolTransaction`), pins it into a tx-scoped
//! [`ExecutionContext`], runs its body (every statement of the tx's own database (an unnamed one, or one naming that database) resolves that
//! connection via `connection_for`), COMMITs/ROLLBACKs on the SAME owned connection, and releases it (dropped/back to
//! the pool). Concurrent transactions each own a DISTINCT pooled connection ⇒ isolated. There is NO
//! driver-global single-slot writer (the removed `writer: Mutex<Option<...>>` on the PG/MySQL drivers
//! was exactly the shared-slot model that corrupts concurrent transactions).

use behavior_contracts::Value;

use crate::connection_routing::{resolve_pool, RoutingConfig};
use crate::driver::{Driver, RunInfo};
use crate::errors::SqlFailure;
use crate::wire::WireValue;

// ── Statement intent & the driver contact (§5) ────────────────────────────────

/// What a statement needs from the connection provider (§3): whether it writes (so it must go to a
/// writer / the tx-owned connection, never a read replica) and an optional named DB (multi-DB
/// routing, Phase B). Phase A resolves only `write` (tx-owned vs. primary) and ignores `db` (single
/// DB); the field is in the contract now so B/C/D extend the resolver — not the seam.
#[derive(Debug, Clone, Default)]
pub struct StatementIntent {
    /// The statement writes (INSERT/UPDATE/DELETE or BEGIN/COMMIT/ROLLBACK) ⇒ writer / tx connection.
    pub write: bool,
    /// Named-DB routing key (multi-DB, Phase B). `None` ⇒ the primary DB.
    pub db: Option<String>,
}

impl StatementIntent {
    /// A read intent (`write = false`, primary DB).
    pub fn read() -> Self {
        StatementIntent {
            write: false,
            db: None,
        }
    }
    /// A write intent (`write = true`, primary DB).
    pub fn write() -> Self {
        StatementIntent {
            write: true,
            db: None,
        }
    }
}

// ── The ONE driver contact point (§5) — a Connection ──────────────────────────

/// The ONE driver contact point (§5): a resolved connection a statement runs on. Outside a tx this
/// is the primary [`Driver`] (each call `prepare`s — for a live pooled driver, one pooled connection
/// per call); inside a tx it is the tx-owned [`TxConnection`] handle. The seam is the ONLY caller;
/// the runtime SQL path never touches a `driver.prepare(...)` directly.
pub trait Connection {
    /// Run a SELECT / RETURNING statement; return the raw [`WireValue`] rows (materialized directly, no
    /// bc [`Value`] detour). Params stay bc [`Value`] (the bind values).
    fn execute(&self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure>;
    /// Run a non-returning write / DDL / tx-control statement; return the affected summary.
    fn run(&self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure>;
}

/// Adapt a raw [`Driver`] to the [`Connection`] seam (the ONE driver contact for the non-tx path).
/// `execute`/`run` are the SAME `driver.prepare(sql).all()/run()` the runtime used directly before
/// the seam — so a ctx built via [`ExecutionContext::for_driver`] is byte-identical to the old raw
/// driver path (the backward-compat wrapper, §6).
pub struct DriverConnection<'a> {
    driver: &'a dyn Driver,
}

impl<'a> DriverConnection<'a> {
    pub fn new(driver: &'a dyn Driver) -> Self {
        DriverConnection { driver }
    }
}

impl Connection for DriverConnection<'_> {
    fn execute(&self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.driver.prepare(sql).all(params)
    }
    fn run(&self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        self.driver.prepare(sql).run(params)
    }
}

// ── Per-execution transaction ownership (§3) — the PoolTransaction analogue ────

/// An OWNED transaction connection — the rust analogue of v1 `litedbmodel.rs` `PoolTransaction`
/// (`handler.rs`). Acquired by [`Driver::acquire_tx`], it holds ONE connection for the transaction's
/// whole duration: every statement in the tx body of the tx's own database runs on it (`execute`/`run`), INCLUDING the tx's own
/// BEGIN/COMMIT/ROLLBACK + the isolation SET — which the Phase D tx runtime now issues THROUGH the
/// central seam ([`crate::exec_context::run`]) so a registered middleware observes them (#93 / owner
/// option A, full TS parity). The tx ends by RELEASING the handle via [`TxConnection::release`] (drop
/// the owned connection — back to the pool, or destroyed on poison). No SQL is run in `release`: the
/// COMMIT/ROLLBACK was already issued through the seam.
///
/// [`TxConnection::commit`] / [`TxConnection::rollback`] (which DO run the COMMIT/ROLLBACK SQL then
/// release) are retained ONLY for the [`Driver::session_connection`] default path (a session-config
/// wrapper is not a user transaction and does not route its bracketing through the seam) — the user
/// transaction boundary uses seam-issued tx-control + `release`.
///
/// Concurrent transactions each hold a DISTINCT handle over a DISTINCT pooled connection, so their
/// writes never cross-talk — the isolation the removed driver-global `writer` slot violated.
pub trait TxConnection {
    /// Run a SELECT / RETURNING statement on the tx's owned connection; return the raw [`WireValue`] rows.
    fn execute(&mut self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure>;
    /// Run a non-returning write / DDL / tx-control statement on the tx's owned connection. The
    /// seam-issued BEGIN/COMMIT/ROLLBACK/SET resolve HERE (via [`TxConnectionRef`]), so they run on
    /// the SAME owned connection and are middleware-visible.
    fn run(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure>;
    /// RELEASE the owned connection (drop it — back to the pool). `poison` ⇒ the connection is in an
    /// unknown state (a ROLLBACK failed, or the tx errored non-cleanly) and must be DESTROYED, never
    /// returned clean. Runs NO SQL — the COMMIT/ROLLBACK was already seam-issued. Consumes the handle.
    /// (For a pooled driver whose connection Drop needs its runtime context — sqlx — the drop happens
    /// inside that context here.)
    fn release(self: Box<Self>, poison: bool) -> Result<(), SqlFailure>;
    /// COMMIT on the owned connection, then release it. Consumes the handle. RETAINED for the
    /// [`Driver::session_connection`] default path only — the user tx boundary seam-issues COMMIT then
    /// calls [`TxConnection::release`].
    fn commit(self: Box<Self>) -> Result<(), SqlFailure>;
    /// ROLLBACK on the owned connection, then release it (best-effort). Consumes the handle. RETAINED
    /// for the session path only (see [`TxConnection::commit`]).
    fn rollback(self: Box<Self>) -> Result<(), SqlFailure>;
}

/// An OWNED, session-CONFIGURED connection (Phase C / #88 — the rust analogue of the TS
/// `configuredPool`'s acquired connection). Acquired by [`Driver::session_connection`], it holds ONE
/// pooled connection on which the SESSION-config SET statements (statement_timeout / search_path /
/// charset) were already run at acquisition; every statement of ONE seam call runs on it (execute/run);
/// and it is `finish`ed by running the RESET statements + releasing the connection back to the pool —
/// so a session knob NEVER leaks to the next caller that draws the SAME pooled connection.
///
/// `poison` distinguishes a CLEAN release (run reset then return the connection) from a POISONED one (a
/// statement errored — possibly aborted by a fired statement timeout; SKIP the reset and DROP the
/// connection, exactly as the TS `configuredPool.release(conn, destroy)` does).
pub trait SessionConnection {
    /// Run a SELECT / RETURNING statement on this session-configured owned connection; raw [`WireValue`] rows.
    fn execute(&mut self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure>;
    /// Run a non-returning write / DDL statement on this session-configured owned connection.
    fn run(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure>;
    /// Run the RESET statements (unless `poison`) and release the connection (dropped if `poison`).
    /// Consumes the handle.
    fn finish(self: Box<Self>, poison: bool) -> Result<(), SqlFailure>;
}

/// The shared, interior-mutable slot holding a tx's OWNED connection for the duration of a tx-scoped
/// ctx. The `Option` lets [`with_transaction`] `take()` the handle back out (to consume it via
/// commit/rollback) after the tx body's borrow ends, without moving the cell itself. It is always
/// `Some` while the tx body runs (a statement resolving `None` here is a runtime invariant bug).
pub type TxSlot<'t> = std::cell::RefCell<Option<Box<dyn TxConnection + 't>>>;

/// A [`Connection`] view over the shared tx slot. The seam resolves this (via `connection_for`) for
/// every statement inside a tx of the tx's own database (an unnamed one, or one naming that database) — so all of THOSE run on the SAME owned
/// connection (one naming another database is rejected instead). Interior mutability
/// (`RefCell`) is needed because `Connection::execute`/`run` take `&self` (the seam is shared over the
/// ctx) while [`TxConnection`] takes `&mut self` (an owned connection is used exclusively — a tx body
/// is not concurrent with itself).
pub struct TxConnectionRef<'s, 't> {
    slot: &'s TxSlot<'t>,
}

impl<'s, 't> TxConnectionRef<'s, 't> {
    pub fn new(slot: &'s TxSlot<'t>) -> Self {
        TxConnectionRef { slot }
    }

    fn missing() -> SqlFailure {
        SqlFailure {
            kind: "driver_error".into(),
            policy: "fail".into(),
            sqlite_code: None,
            message: "scp runtime: tx-scoped statement resolved an empty tx connection slot \
                      (the owned connection was already consumed)"
                .into(),
        }
    }
}

impl Connection for TxConnectionRef<'_, '_> {
    fn execute(&self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        match self.slot.borrow_mut().as_mut() {
            Some(tx) => tx.execute(sql, params),
            None => Err(Self::missing()),
        }
    }
    fn run(&self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        match self.slot.borrow_mut().as_mut() {
            Some(tx) => tx.run(sql, params),
            None => Err(Self::missing()),
        }
    }
}

// ── Middleware chain (§4) — the hook point (empty in Phase A) ──────────────────

/// The terminal of a middleware chain: resolve the connection + execute (the seam's ②③).
pub type SeamNext<'n, T> = dyn Fn(&str, &[Value]) -> Result<T, SqlFailure> + 'n;

/// One middleware: wrap a statement, delegating to `next` (Phase D supplies the registration API).
/// Generic over the seam result `T` (rows or a run summary) via the two concrete aliases below so ONE
/// registration shape serves both the read and write seams.
pub trait Middleware<T>: Send + Sync {
    fn wrap(&self, sql: &str, params: &[Value], next: &SeamNext<T>) -> Result<T, SqlFailure>;
}

/// The ordered middleware chain a ctx carries (§4). `wrap` folds the middlewares around `next` (the
/// connection-resolve + execute terminal). An EMPTY chain is a pure passthrough — `wrap` returns
/// `next(sql, params)` verbatim, so Phase A behavior is byte-identical. Phase A always constructs an
/// empty chain; the registration API + native middleware entries are Phase D (this is only the hook
/// point). Kept homogeneous per result type (`read`/`write`) so the fold is monomorphic and cheap.
#[derive(Default)]
pub struct MiddlewareChain {
    read: Vec<Box<dyn Middleware<Vec<WireValue>>>>,
    write: Vec<Box<dyn Middleware<RunInfo>>>,
}

impl MiddlewareChain {
    /// A new empty chain (Phase A default — pure passthrough).
    pub fn new() -> Self {
        MiddlewareChain::default()
    }

    /// Is the chain empty (⇒ `wrap` is a guaranteed passthrough)?
    pub fn is_empty(&self) -> bool {
        self.read.is_empty() && self.write.is_empty()
    }

    /// Fold the READ chain around `next`, then invoke it. Empty ⇒ `next(sql, params)` verbatim.
    fn wrap_read(
        &self,
        sql: &str,
        params: &[Value],
        next: &SeamNext<Vec<WireValue>>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        wrap_chain(&self.read, sql, params, next)
    }

    /// Fold the WRITE chain around `next`, then invoke it. Empty ⇒ `next(sql, params)` verbatim.
    fn wrap_write(
        &self,
        sql: &str,
        params: &[Value],
        next: &SeamNext<RunInfo>,
    ) -> Result<RunInfo, SqlFailure> {
        wrap_chain(&self.write, sql, params, next)
    }
}

/// Fold a homogeneous middleware stack around `next`. Empty ⇒ pure passthrough (`next` verbatim).
fn wrap_chain<T>(
    stack: &[Box<dyn Middleware<T>>],
    sql: &str,
    params: &[Value],
    next: &SeamNext<T>,
) -> Result<T, SqlFailure> {
    if stack.is_empty() {
        return next(sql, params);
    }
    // Fold outermost-first: mw[0] wraps mw[1] wraps ... wraps next.
    fn go<'a, T>(
        stack: &'a [Box<dyn Middleware<T>>],
        sql: &str,
        params: &[Value],
        next: &SeamNext<'a, T>,
    ) -> Result<T, SqlFailure> {
        match stack.split_first() {
            None => next(sql, params),
            Some((head, tail)) => {
                let inner = move |s: &str, p: &[Value]| go(tail, s, p, next);
                head.wrap(sql, params, &inner)
            }
        }
    }
    go(stack, sql, params, next)
}

// ── The ExecutionContext (§2 / §5) — ONE interface ────────────────────────────

/// The execution context threaded (explicitly, by argument — the approved rust-idiomatic decision,
/// not a task-local) through generated read / write / transaction /
/// the relation walker in place of a raw `&dyn Driver`. It carries the connection provider (the
/// primary driver + an optional pinned tx connection), the middleware chain, and derives a tx-scoped
/// ctx via [`ExecutionContext::with_tx_connection`].
///
/// Lifetimes: `'a` borrows the primary driver + the middleware chain; `'t` borrows the pinned tx
/// connection (only present in a tx-scoped ctx). The base ctx has `'t == 'a` and no pin.
pub struct ExecutionContext<'a, 't> {
    /// The primary driver — the non-tx connection provider (each `prepare` = one pooled conn for a
    /// live driver; the SAME in-proc connection for SQLite). Used when NO routing config is present
    /// (the base [`for_driver`] path — byte-identical Phase A/B single-DB resolution).
    driver: &'a dyn Driver,
    /// The middleware chain wrapping every SQL (§4). Empty in Phase A.
    middleware: &'a MiddlewareChain,
    /// The pinned tx connection slot (present ⇒ a tx-scoped ctx; every statement of the tx's own database (an unnamed one, or one naming that database) resolves it).
    /// The slot's tx handle borrows the primary driver (`'a`); `'t` is the (shorter) borrow of the
    /// slot itself — keeping them distinct avoids the invariant-lifetime borrow conflict when
    /// [`with_transaction`] takes the handle back out.
    pinned: Option<&'t TxSlot<'a>>,
    /// The database the transaction of `pinned` opened on.
    pinned_db: Option<String>,
    /// The READ-ONLY marker (Phase B / #82 write=tx guard — mirror v1 `with_writer` / the TS
    /// `withReadOnly` ALS marker): a write in a read-only-scoped ctx is REJECTED
    /// ([`crate::tx_options::write_in_read_only`]). The explicit-ctx analogue of the TS async-local
    /// read-only marker; derived via [`ExecutionContext::with_read_only`].
    read_only: bool,
    /// The Phase C (#88) routing config (registry + writer-sticky): present ⇒ `connection_for`'s
    /// steps 2-4 (named-DB → reader/writer split → writer-sticky) select the pool via
    /// [`resolve_pool`]. Absent (the base [`for_driver`] ctx) ⇒ resolution stays on the single
    /// `driver` above (byte-identical Phase A/B). Borrowed for `'a` (the routing outlives the ctx —
    /// the caller owns it, e.g. from `set_config`).
    routing: Option<&'a RoutingConfig>,
    /// The Phase C (#88) writer-scope marker (mirror v1 `withWriter` / the TS `inWriterScope()`): a
    /// READ in this scope routes to the WRITER pool (read-your-writes), and — because `with_writer`
    /// ALSO sets `read_only` — a write in it is REJECTED. Threaded explicitly (the approved
    /// rust-idiomatic decision — no task-local). Derived via [`ExecutionContext::with_writer`].
    in_writer_scope: bool,
    /// The NAMED DB this ctx's TRANSACTIONS open on (Phase C-2 multi-DB): [`ExecutionContext::tx_driver`]
    /// resolves the WRITER pool of THIS name. `None` ⇒ the default connection; ignored without a routing
    /// config (the base [`for_driver`] path). A STATEMENT names its DB per call
    /// ([`StatementIntent::db`]) — a transaction cannot, because the covered plane's tx boundary
    /// ([`crate::leaves::with_ambient_transaction`]) takes only a body, so the tx's target rides on the
    /// ctx. Derived via [`ExecutionContext::with_connection_name`]; the twin of go
    /// `ExecutionContext.WithConnectionName` and python `ExecutionContext.with_connection_name`, and the
    /// ONE channel the acquire reads — the public `transaction_on(ctx, connection, …)` argument lands
    /// HERE rather than being threaded beside it (python's shape).
    connection: Option<String>,
}

/// The shared empty (Phase A) middleware chain — a `'static` passthrough so [`for_driver`] can build
/// a ctx without the caller owning a chain. Phase D swaps this for a per-ctx registered chain.
fn empty_chain() -> &'static MiddlewareChain {
    static EMPTY: std::sync::OnceLock<MiddlewareChain> = std::sync::OnceLock::new();
    EMPTY.get_or_init(MiddlewareChain::new)
}

/// **Backward-compat wrapper (§6).** Wrap a raw [`Driver`] in a thin [`ExecutionContext`]: the
/// primary = the driver, the shared EMPTY middleware chain, no pinned tx connection, a single DB.
/// Existing callers (conformance / livedb / bench / unit that pass a raw driver) keep working
/// **byte-identically** — the seam is a pure passthrough to `driver.prepare(...).all()/run()`. This is
/// the rust analogue of the TS `contextForDriver` (§6).
pub fn for_driver(driver: &dyn Driver) -> ExecutionContext<'_, '_> {
    ExecutionContext::new(driver, empty_chain())
}

/// **Phase C (#88) routed ctx.** Wrap a [`RoutingConfig`] (registry + writer-sticky) in an
/// [`ExecutionContext`]: `connection_for`'s steps 2-4 (named-DB → reader/writer split → writer-sticky)
/// select the pool via [`resolve_pool`]. The shared EMPTY middleware chain, no pinned tx connection.
/// The rust analogue of building a TS `PooledAsyncContext` from a `RoutingConfig`.
///
/// A routing built from ONE driver (reader === writer, sticky disabled — via
/// [`RoutingConfig::single`](crate::connection_routing::RoutingConfig::single) /
/// [`ConnectionRegistry::single_default`](crate::connection_routing::ConnectionRegistry::single_default))
/// routes every intent to that one driver ⇒ byte-identical to the base [`for_driver`] path.
pub fn for_routing(routing: &RoutingConfig) -> Result<ExecutionContext<'_, '_>, SqlFailure> {
    // The struct needs a base `&dyn Driver`, but with a routing config present the base is NEVER used
    // (`connection_for` returns before the fallback whenever `routing.is_some()`). Point it at the
    // default connection's writer driver (extracted from the registry) so the field is a live,
    // routing-borrowed reference — never a dangling placeholder.
    let base: &dyn Driver = routing.registry.pair_for(None)?.writer.as_ref();
    Ok(ExecutionContext {
        driver: base,
        middleware: empty_chain(),
        pinned: None,
        pinned_db: None,
        read_only: false,
        routing: Some(routing),
        in_writer_scope: false,
        connection: None,
    })
}

impl<'a> ExecutionContext<'a, 'a> {
    /// Wrap a raw [`Driver`] with a caller-supplied [`MiddlewareChain`] (Phase A: pass an empty one;
    /// Phase D: a registered chain). The primary = the driver, no pinned tx connection, a single DB.
    /// Prefer [`for_driver`] when there is no middleware.
    pub fn new(driver: &'a dyn Driver, middleware: &'a MiddlewareChain) -> Self {
        ExecutionContext {
            driver,
            middleware,
            pinned: None,
            pinned_db: None,
            read_only: false,
            routing: None,
            in_writer_scope: false,
            connection: None,
        }
    }
}

impl<'a, 't> ExecutionContext<'a, 't> {
    /// The middleware chain this ctx carries (§4).
    pub fn middleware(&self) -> &MiddlewareChain {
        self.middleware
    }

    /// The primary driver (for the pooled read fan-out, which needs a `Sync` driver reference the
    /// executor threads share — the tx path never fans out, so this is the non-tx provider).
    pub fn driver(&self) -> &'a dyn Driver {
        self.driver
    }

    /// The WRITER driver a transaction runs against (Phase C / #88 named-DB tx routing — mirror the TS
    /// `connectionPoolFor({write:true, db})`). A transaction is a write ⇒ the writer pool of the ctx's
    /// OWN named connection ([`ExecutionContext::with_connection_name`]), or the default when it names
    /// none. WITHOUT a routing config (base ctx) ⇒ the single primary driver (byte-identical Phase A/B).
    /// Loud on an unregistered connection name.
    ///
    /// The name comes off the CTX and nowhere else — the same single channel go's `acquireTxConnection`
    /// and python's `begin_tx` read. It used to be a parameter, which the covered plane's boundary
    /// ([`crate::leaves::with_ambient_transaction`]) had no way to supply: `with_transaction_decided`
    /// passed `None` and every covered transaction opened on the DEFAULT connection's writer (#217, the
    /// rust half of go's #215).
    pub fn tx_driver(&self) -> Result<&'a dyn Driver, SqlFailure> {
        match self.routing {
            Some(routing) => Ok(routing
                .registry
                .pair_for(self.connection.as_deref())?
                .writer
                .as_ref()),
            None => Ok(self.driver),
        }
    }

    /// Derive a ctx whose TRANSACTIONS open on the NAMED connection `name` (Phase C-2 multi-DB):
    /// [`ExecutionContext::tx_driver`] then checks the tx's owned connection out of THAT connection's
    /// WRITER pool, and the pin makes every statement in the body that belongs to that database run on it
    /// (one naming a DIFFERENT database is rejected — a transaction cannot span two). `None` clears the
    /// name (the default connection). The derived ctx shares everything else — driver, middleware, routing, pin,
    /// writer/read-only markers.
    ///
    /// This is the channel a transaction's target rides on, because a transaction has no statement to
    /// carry it: a STATEMENT names its DB in its own [`StatementIntent`], and the covered plane's
    /// boundary [`crate::leaves::with_ambient_transaction`] takes only a body. The go analogue is
    /// `WithConnectionName`, the python one `with_connection_name`.
    pub fn with_connection_name(&self, name: Option<&str>) -> ExecutionContext<'a, 't> {
        ExecutionContext {
            driver: self.driver,
            middleware: self.middleware,
            pinned: self.pinned,
            pinned_db: self.pinned_db.clone(),
            read_only: self.read_only,
            routing: self.routing,
            in_writer_scope: self.in_writer_scope,
            connection: name.map(str::to_string),
        }
    }

    /// Mark writer-stickiness on a committed write/tx (Phase C / #88 read-your-writes): this thread's
    /// subsequent reads within `writer_sticky_duration` route to the writer pool; other threads keep
    /// reading from the reader. A no-op WITHOUT a routing config
    /// (base ctx) or with sticky disabled (single-pool). The tx runtime calls this on a successful,
    /// non-rollback-only COMMIT.
    pub fn mark_sticky(&self) {
        if let Some(routing) = self.routing {
            routing.sticky.mark();
        }
    }

    /// Is this a tx-scoped ctx (a pinned connection is present)? This is the explicit-ctx analogue of
    /// the TS async-local "inside a transaction" marker — the write=tx guard reads it, and the public
    /// [`transaction`] boundary reads it for NESTED-tx join detection.
    pub fn in_transaction(&self) -> bool {
        self.pinned.is_some()
    }

    /// Is this a READ-ONLY-scoped ctx (Phase B / #82 write=tx guard)? A write here is REJECTED
    /// ([`crate::tx_options::write_in_read_only`]) — the explicit-ctx analogue of the TS `withReadOnly`
    /// / v1 `with_writer` read-only marker. Derived via [`ExecutionContext::with_read_only`].
    pub fn read_only(&self) -> bool {
        self.read_only
    }

    /// Derive a READ-ONLY-scoped ctx (mirror v1 `with_writer` / the TS `withReadOnly`): reads are
    /// allowed, but ANY write funneled through the GUARDED write seam ([`run_guarded`]) throws
    /// [`crate::tx_options::write_in_read_only`]. Used for a writer-pinned read scope that must never
    /// accidentally mutate.
    pub fn with_read_only(&self) -> ExecutionContext<'a, 't> {
        ExecutionContext {
            driver: self.driver,
            middleware: self.middleware,
            pinned: self.pinned,
            pinned_db: self.pinned_db.clone(),
            read_only: true,
            routing: self.routing,
            in_writer_scope: self.in_writer_scope,
            connection: self.connection.clone(),
        }
    }

    /// Derive a WRITER-scoped ctx (Phase C / #88 — mirror v1 `withWriter` / the TS `withWriter`): every
    /// READ this ctx issues routes to the WRITER pool (read-your-writes without replication lag), and —
    /// because it ALSO enters a read-only scope — ANY write funneled through the GUARDED write seam
    /// ([`run_guarded`]) is REJECTED ([`crate::tx_options::write_in_read_only`]). Nested `with_writer`
    /// is idempotent. Inside a transaction the tx-owned connection already wins in `connection_for`, so
    /// a `with_writer` there is a no-op on routing (matches v1). Threaded EXPLICITLY (the approved
    /// rust-idiomatic decision — no task-local; the TS enters an async-local writer scope).
    pub fn with_writer(&self) -> ExecutionContext<'a, 't> {
        ExecutionContext {
            driver: self.driver,
            middleware: self.middleware,
            pinned: self.pinned,
            pinned_db: self.pinned_db.clone(),
            // The writer scope is dual (v1's single `writerContext` is BOTH): writer-routing AND
            // read-only (write-reject). `with_read_only`'s half is set here too.
            read_only: true,
            routing: self.routing,
            in_writer_scope: true,
            connection: self.connection.clone(),
        }
    }

    /// Is this ctx in a [`with_writer`] scope (reads route to the writer, writes rejected)?
    pub fn in_writer_scope(&self) -> bool {
        self.in_writer_scope
    }

    /// The routing config this ctx carries (Phase C / #88), if any. Absent ⇒ the base single-driver
    /// path. The tx runtime reads `.sticky` off it to `.mark()` writer-stickiness on a committed write.
    pub fn routing(&self) -> Option<&'a RoutingConfig> {
        self.routing
    }

    /// Resolve WHICH connection a statement runs on (§3). Resolution order:
    ///   1. the tx-owned (pinned) connection, for every statement of the tx's own database (Phase A — only the
    ///      ctx holds the pin; a statement naming a DIFFERENT database is rejected there rather than routed);
    ///   2. else, WITH a routing config (Phase C): [`resolve_pool`] selects the pool
    ///      (named-DB → reader/writer split → writer-sticky/with_writer);
    ///   3. else (base ctx, no routing): the single primary driver (byte-identical Phase A/B).
    ///
    /// Fallible because named-DB routing loud-fails on an unregistered name (the resolution happens in
    /// the seam, mirroring the TS `connectionFor` throw).
    fn connection_for<'s>(
        &'s self,
        intent: &StatementIntent,
    ) -> Result<Box<dyn Connection + 's>, SqlFailure> {
        // STEP 1: the tx pin comes first (per-execution ownership — the concurrent-tx fix), for every
        // statement of the tx's own database. A statement that naming a DIFFERENT database is rejected: it cannot be honored — a
        // transaction is ONE connection on ONE database — so it is LOUD rather than silently executed
        // against the transaction's database (#217). The name the tx opened on is `pinned_db`: a ctx derived
        // inside the transaction may name another one ([`ExecutionContext::with_connection_name`]).
        if let Some(slot) = self.pinned {
            crate::connection_routing::assert_tx_db_agrees(
                intent.db.as_deref(),
                self.pinned_db.as_deref(),
            )?;
            return Ok(Box::new(TxConnectionRef::new(slot)));
        }
        // STEPS 2-4: routed resolution (named-DB → reader/writer split → writer-sticky/with_writer).
        if let Some(routing) = self.routing {
            let pool = resolve_pool(intent, routing, self.in_writer_scope)?;
            return Ok(Box::new(DriverConnection::new(pool.as_ref())));
        }
        // Base ctx, no pin: the single primary driver (byte-identical Phase A/B single-DB path). A
        // statement that NAMES a database has nowhere to go here — there is no registry to resolve it —
        // so it is LOUD, exactly as an unregistered name is on a routed ctx
        // ([`crate::connection_routing::ConnectionRegistry::pair_for`]). Running it on the primary driver
        // instead would execute it against a DIFFERENT database than its model declares, silently (#217).
        crate::connection_routing::assert_routable_named_db(
            intent.db.as_deref(),
            "a single-driver (non-routed) execution context",
        )?;
        Ok(Box::new(DriverConnection::new(self.driver)))
    }

    /// Derive a tx-scoped ctx pinning `slot` (every statement of the tx's own database (an unnamed one, or one naming that database) resolves it while this ctx is used). The
    /// derived ctx shares the primary driver + middleware chain + routing; `connection_for` returns the
    /// pinned tx connection instead of the driver. `'x` is the borrow of the slot (shorter than `'a`,
    /// the driver borrow the tx handle inside the slot holds).
    pub fn with_tx_connection<'x>(&self, slot: &'x TxSlot<'a>) -> ExecutionContext<'a, 'x> {
        ExecutionContext {
            driver: self.driver,
            middleware: self.middleware,
            pinned: Some(slot),
            pinned_db: self.connection.clone(),
            // A tx-scoped ctx INHERITS the read-only marker: a `transaction()` opened inside a
            // read-only scope is still read-only (v1 parity — `with_writer` reads never mutate).
            read_only: self.read_only,
            routing: self.routing,
            in_writer_scope: self.in_writer_scope,
            connection: self.connection.clone(),
        }
    }
}

// ── The central seam (§2) — the ONLY place SQL meets a connection ─────────────

/// The erased read/write result a Phase D SQL-level middleware wraps (design §4 D1). The registered
/// SQL hooks are HOMOGENEOUS over the read (`Vec<Value>`) and write ([`RunInfo`]) seams — the rust
/// analogue of the TS generic-`T`-erased-to-`unknown` hook — so ONE registration serves both. The
/// seam boxes its terminal into a `SeamResult`, folds the ambient hooks over it, then unboxes.
pub enum SeamResult {
    /// A read result (raw [`WireValue`] rows) — [`execute`] terminal.
    Rows(Vec<WireValue>),
    /// A write result (affected summary) — [`run`] terminal.
    Run(RunInfo),
}

/// An opaque, type-erased argument the Phase D METHOD-level hooks pass around (design §4 D2). The
/// method boundary supplies the operation's model + args as `Dyn`s; a hook may inspect (downcast) or
/// pass them through. The rust analogue of the TS `unknown` method-hook args.
pub struct Dyn(Box<dyn std::any::Any + Send>);

impl Dyn {
    /// Wrap a value as an opaque method-hook argument.
    pub fn new<T: std::any::Any + Send>(v: T) -> Self {
        Dyn(Box::new(v))
    }
    /// The unit `Dyn` (a `model`-less method call — the raw `query` path passes this).
    pub fn unit() -> Self {
        Dyn(Box::new(()))
    }
    /// Downcast to a concrete type (the rust analogue of a TS hook reading a known arg shape).
    pub fn downcast_ref<T: std::any::Any>(&self) -> Option<&T> {
        self.0.downcast_ref::<T>()
    }
}

/// Central READ seam: ① middleware chain, ② resolve the connection, ③ execute. Every read (primary
/// read node, relation batch, tx-body SELECT/RETURNING) funnels through here. Phase D folds the
/// AMBIENT (per-scope) SQL hooks ([`crate::middleware::wrap_ambient`]) as the OUTER wrapper around the
/// ctx's own chain — empty ambient registry ⇒ byte-identical passthrough (the conformance/livedb
/// runners register none).
pub fn execute(
    ctx: &ExecutionContext,
    sql: &str,
    params: &[Value],
    intent: &StatementIntent,
) -> Result<Vec<WireValue>, SqlFailure> {
    let conn = ctx.connection_for(intent)?;
    // The seam terminal: the ctx's own (Phase A/B/C) chain wrapping the connection execute.
    let terminal = move |s: &str, p: &[Value]| -> Result<SeamResult, SqlFailure> {
        ctx.middleware
            .wrap_read(s, p, &|s2, p2| conn.execute(s2, p2))
            .map(SeamResult::Rows)
    };
    match crate::middleware::wrap_ambient(sql, params, &terminal)? {
        SeamResult::Rows(rows) => Ok(rows),
        SeamResult::Run(_) => Err(seam_result_mismatch("execute expected rows")),
    }
}

/// Central WRITE seam: ① middleware chain, ② resolve the connection, ③ run. Every write and every
/// tx-control statement (BEGIN/COMMIT/ROLLBACK on the non-tx driver path) funnels through here. Phase D
/// folds the AMBIENT SQL hooks as the OUTER wrapper (empty ⇒ byte-identical passthrough).
pub fn run(
    ctx: &ExecutionContext,
    sql: &str,
    params: &[Value],
    intent: &StatementIntent,
) -> Result<RunInfo, SqlFailure> {
    let conn = ctx.connection_for(intent)?;
    let terminal = move |s: &str, p: &[Value]| -> Result<SeamResult, SqlFailure> {
        ctx.middleware
            .wrap_write(s, p, &|s2, p2| conn.run(s2, p2))
            .map(SeamResult::Run)
    };
    match crate::middleware::wrap_ambient(sql, params, &terminal)? {
        SeamResult::Run(info) => Ok(info),
        SeamResult::Rows(_) => Err(seam_result_mismatch("run expected a run summary")),
    }
}

/// A middleware short-circuited a read seam with a write result (or vice versa) — a middleware-body
/// bug (it returned the wrong `SeamResult` variant without calling `next`). Loud, never silent.
fn seam_result_mismatch(what: &str) -> SqlFailure {
    SqlFailure {
        kind: "middleware_error".into(),
        policy: "fail".into(),
        sqlite_code: None,
        message: format!(
            "scp middleware: a SQL-level hook returned the wrong result variant ({what})"
        ),
    }
}

/// GUARDED write seam (Phase B / #82): enforce the write=tx guard
/// ([`crate::tx_options::check_write_allowed`]) for a DATA-mutating statement, then delegate to
/// [`run`]. A write issued OUTSIDE a transaction throws [`crate::tx_options::write_outside_transaction`];
/// a write in a [`ExecutionContext::with_read_only`] scope throws
/// [`crate::tx_options::write_in_read_only`] (read-only checked FIRST, v1 order). Tx-control statements
/// (BEGIN/COMMIT/ROLLBACK/SET) are NOT guarded — the tx runtime issues them to OPEN the very scope the
/// guard checks. This is the seam a bare model-level write (create/update/delete/upsert/batch) goes
/// through. The guard reads the CALLER's ctx markers (`in_transaction` / `read_only`) — the
/// explicit-ctx analogue of the TS async-local markers.
pub fn run_guarded(
    ctx: &ExecutionContext,
    sql: &str,
    params: &[Value],
    operation: &str,
    model: Option<&str>,
) -> Result<RunInfo, SqlFailure> {
    crate::tx_options::check_write_allowed(
        operation,
        model,
        ctx.in_transaction(),
        ctx.read_only(),
    )?;
    run(ctx, sql, params, &StatementIntent::write())
}

// ── The per-execution-ownership transaction (§3) — the concurrent-tx fix ──────

/// The body's decision about how to end the transaction — so a body can legitimately ROLLBACK and
/// STILL return a value (the gate short-circuit: a failed gate rolls back but is NOT an error, it
/// returns `committed:false`). An `Err` from the body always rolls back + re-raises regardless.
pub enum TxDecision<R> {
    /// COMMIT the owned connection, then return `R`.
    Commit(R),
    /// ROLLBACK the owned connection, then return `R` (a legitimate non-error outcome).
    Rollback(R),
}

/// Run `body` inside a transaction with **per-execution connection ownership** (§3, the concurrent-tx
/// fix). This is the general form: `body` decides COMMIT vs ROLLBACK (see [`TxDecision`]); an `Err`
/// always rolls back and re-raises.
///
///   1. acquire ONE connection via [`Driver::begin_tx`] (the tx's exclusive connection; BEGIN issued
///      on it), the rust analogue of v1 `PoolTransaction`;
///   2. pin it into a tx-scoped [`ExecutionContext`] so EVERY statement `body` issues of the tx's own database
///      resolves THAT connection via `connection_for` — never a fresh pooled one, and a statement
///      naming a DIFFERENT database is rejected instead;
///   3. run `body(&tx_ctx)` → COMMIT / ROLLBACK on the OWNED connection per the returned decision; on
///      any `Err` ROLLBACK (best-effort) and re-raise;
///   4. the owned connection is released — back to the pool, or destroyed when it was never proven
///      clean — from the ONE release point ([`TxGuard`]), on every path out INCLUDING a panicking body.
///
/// Concurrent calls each acquire a DISTINCT connection, so their writes never cross-talk — the
/// isolation the shared-slot model (a driver-global `Mutex<Option<writer>>`) violated. This mirrors
/// the TS `withTransactionAsync` reference (#75).
pub fn with_transaction_decided<'a, R>(
    ctx: &ExecutionContext<'a, '_>,
    body: impl FnOnce(&ExecutionContext) -> Result<TxDecision<R>, SqlFailure>,
) -> Result<R, SqlFailure> {
    with_transaction_decided_isolated(ctx, &[], &[], true, body)
}

/// The isolation-aware form of [`with_transaction_decided`] (Phase B / #82): `before_begin` /
/// `after_begin` are the isolation-prelude statements the driver runs around its `BEGIN`
/// ([`crate::tx_options::isolation_prelude`] — MySQL SET pre-BEGIN, PG SET post-BEGIN). Both empty ⇒
/// identical to [`with_transaction_decided`] (a bare `BEGIN`). This is the ONE mechanism the public
/// [`transaction`] boundary and the write-tx plan executor both drive; the retry loop + nested-join
/// live in [`transaction`], while THIS runs exactly ONE attempt on a freshly-acquired owned
/// connection.
///
/// WHICH database it opens on is the CTX's ([`ExecutionContext::with_connection_name`] →
/// [`ExecutionContext::tx_driver`]), so a named-DB transaction runs its whole BEGIN…COMMIT on ONE pinned
/// writer connection of THAT database: every UNNAMED in-body statement resolves the pin (the Phase A
/// per-execution ownership), one that names THAT database does too, and one naming a DIFFERENT database is
/// rejected ([`crate::connection_routing::assert_tx_db_agrees`]) — a transaction cannot span two databases. WITHOUT a routing config (base ctx) the
/// ctx names none and this is the byte-identical single-driver path. The name used to be a PARAMETER of
/// a second `…_isolated_on` entry point, which the covered plane's boundary had no way to supply — it
/// passed `None`, so every covered transaction opened on the default connection's writer (#217).
///
/// On a successful (non-rollback) COMMIT it `.mark()`s the writer-sticky clock (read-your-writes) —
/// unless `use_writer_after_transaction` is false, the per-transaction opt-out
/// ([`crate::tx_options::TransactionOptions::use_writer_after_transaction`], resolved by
/// [`transaction_decided_on`] and passed down here, where the arming actually happens).
pub fn with_transaction_decided_isolated<'a, R>(
    ctx: &ExecutionContext<'a, '_>,
    before_begin: &[String],
    after_begin: &[String],
    use_writer_after_transaction: bool,
    body: impl FnOnce(&ExecutionContext) -> Result<TxDecision<R>, SqlFailure>,
) -> Result<R, SqlFailure> {
    with_transaction_attempt(
        ctx,
        before_begin,
        after_begin,
        use_writer_after_transaction,
        0,
        body,
    )
}

/// Acquire the tx's OWNED connection from the WRITER pool of the CTX's named connection (Phase C) — or
/// the single primary driver (base ctx). `check_attempts > 0` (a retry after a connection error): the
/// pool may still hold dead connections after a failover or a restart, so each acquired connection is
/// first sent a harmless `SELECT 1` (directly on the connection, not through the middleware); one that
/// fails it is destroyed and another acquired, at most `check_attempts` in all, and the last probe's
/// error is returned when every one failed. The probe only shows the connection is usable, not whether
/// the failed statement ran on the server. `0` ⇒ no probe (a first attempt). Twin of the TS
/// `acquireCheckedConnection`.
fn acquire_tx_connection<'a>(
    ctx: &ExecutionContext<'a, '_>,
    check_attempts: u32,
) -> Result<Box<dyn TxConnection + 'a>, SqlFailure> {
    let mut attempt: u32 = 0;
    loop {
        attempt += 1;
        let mut tx: Box<dyn TxConnection + 'a> = ctx.tx_driver()?.acquire_tx()?;
        if check_attempts == 0 {
            return Ok(tx);
        }
        match tx.execute("SELECT 1", &[]) {
            Ok(_) => return Ok(tx),
            Err(e) => {
                let _ = tx.release(true);
                if attempt >= check_attempts {
                    return Err(e);
                }
            }
        }
    }
}

/// [`with_transaction_decided_isolated`] with the acquisition's probe: `check_attempts > 0` is passed by
/// the [`transaction_decided_on`] retry after a connection error ([`acquire_tx_connection`]).
fn with_transaction_attempt<'a, R>(
    ctx: &ExecutionContext<'a, '_>,
    before_begin: &[String],
    after_begin: &[String],
    use_writer_after_transaction: bool,
    check_attempts: u32,
    body: impl FnOnce(&ExecutionContext) -> Result<TxDecision<R>, SqlFailure>,
) -> Result<R, SqlFailure> {
    // Acquire the tx's OWNED connection WITHOUT issuing BEGIN (#93 / owner option A: the tx-control is
    // seam-issued so a registered middleware observes it). The handle borrows the routing/driver (`'a`);
    // the slot holds it for the body AND for the seam-issued BEGIN/COMMIT/ROLLBACK on the SAME conn.
    let tx: Box<dyn TxConnection + 'a> = acquire_tx_connection(ctx, check_attempts)?;
    let guard = TxGuard::new(tx);
    let tx_ctx = ctx.with_tx_connection(&guard.slot);

    // Issue the isolation prelude + BEGIN THROUGH THE SEAM on the pinned owned connection (full TS
    // parity — TS `runAsync(txCtx, 'BEGIN')`). `run(tx_ctx, …)` resolves the pinned tx connection via
    // `connection_for` (STEP 1, for every statement of the tx's own database) and folds the ambient middleware, so a registered hook observes
    // the runtime BEGIN/SET. Plain `run` — NOT `run_guarded` — so tx-control is EXEMPT from the write=tx
    // guard (BEGIN/COMMIT/ROLLBACK/SET are not user writes; matches TS exec-context.ts:254). MySQL's
    // SET-before-BEGIN order is honored: `before_begin` (SET) is issued BEFORE `BEGIN`, `after_begin`
    // (PG SET) after. A BEGIN/prelude failure means the tx never opened, and the guard then
    // releases+destroys the connection (poisoned — its state after a failed BEGIN is undefined) while
    // the error surfaces (retryable errors retry above).
    let began: Result<(), SqlFailure> = (|| {
        for sql in before_begin {
            run(&tx_ctx, sql, &[], &StatementIntent::write())?;
        }
        run(&tx_ctx, "BEGIN", &[], &StatementIntent::write())?;
        for sql in after_begin {
            run(&tx_ctx, sql, &[], &StatementIntent::write())?;
        }
        Ok(())
    })();
    began?;

    // Run the body on the pinned tx ctx (every statement of the tx's own database (an unnamed one, or one naming that database) resolves the SAME owned connection).
    // A PANICKING body is the same UNSUCCESSFUL end as a returning-`Err` one — python's
    // `except BaseException: ROLLBACK; raise` (#239): roll the transaction back through the seam here,
    // then let the panic resume (the guard releases the connection as the stack unwinds through it).
    // Without this the panic carried the open transaction back to the pool with it. `AssertUnwindSafe`
    // is sound here because the only state a caught panic can leave half-updated is the tx connection,
    // which is precisely what the ROLLBACK and the guard's release settle before the panic resumes.
    let result = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| body(&tx_ctx))) {
        Ok(result) => result,
        Err(payload) => {
            rollback_or_poison(&tx_ctx, &guard);
            std::panic::resume_unwind(payload);
        }
    };

    // End the tx by seam-issuing COMMIT/ROLLBACK on the pinned connection (middleware-visible). The
    // handle itself is released by the guard, once, on the way out — what these arms decide is whether
    // the connection is PROVEN clean ([`TxGuard::keep`]) or stays poisoned (a failed ROLLBACK / a body
    // error whose ROLLBACK failed ⇒ destroyed, never recycled).
    let end: Result<R, SqlFailure> = match result {
        Ok(TxDecision::Commit(r)) => match run(&tx_ctx, "COMMIT", &[], &StatementIntent::write()) {
            Ok(_) => {
                guard.keep();
                // WRITER-STICKY (Phase C / #88 read-your-writes): a committed write marks the sticky
                // clock so subsequent reads within the window route to the writer. No-op w/o routing,
                // and skipped entirely when this tx opted out per-transaction (#134). The GLOBAL
                // setting still wins the other way: `mark()` is a no-op on a disabled clock.
                if use_writer_after_transaction {
                    ctx.mark_sticky();
                }
                Ok(r)
            }
            Err(e) => {
                // COMMIT failed (e.g. a serialization failure surfaced at COMMIT — the 40001 the retry
                // loop must see): best-effort ROLLBACK, destroy the connection, surface the error.
                let _ = run(&tx_ctx, "ROLLBACK", &[], &StatementIntent::write());
                Err(e)
            }
        },
        Ok(TxDecision::Rollback(r)) => {
            // A legitimate non-error rollback (a gate short-circuit): ROLLBACK through the seam, return
            // the value. Committed NOTHING ⇒ does NOT arm stickiness. A ROLLBACK failure IS surfaced.
            match run(&tx_ctx, "ROLLBACK", &[], &StatementIntent::write()) {
                Ok(_) => {
                    guard.keep();
                    Ok(r)
                }
                Err(e) => Err(e),
            }
        }
        Err(e) => {
            // A body error: ROLLBACK (best-effort, through the seam), then surface the ORIGINAL error
            // (the ROLLBACK outcome does not mask it).
            rollback_or_poison(&tx_ctx, &guard);
            Err(e)
        }
    };
    end
}

/// End an UNSUCCESSFUL transaction: ROLLBACK through the seam (best-effort, so a registered middleware
/// still observes it) and record whether it left the connection clean — `keep` on a clean ROLLBACK,
/// still poisoned (⇒ destroyed on release) when the ROLLBACK itself failed. The ONE way a transaction
/// whose body did not succeed ends, whether that body returned `Err` or PANICKED.
fn rollback_or_poison(tx_ctx: &ExecutionContext, guard: &TxGuard<'_>) {
    if run(tx_ctx, "ROLLBACK", &[], &StatementIntent::write()).is_ok() {
        guard.keep();
    }
}

/// The tx's owned connection AND the runtime's SINGLE release point — the rust spelling of the
/// `finally` the other four ports release in (python `exec_context.py` "The SINGLE release point", php
/// `finally` + its EXACTLY-1 leak guard, TS "released EXACTLY once per attempt", go `defer`). The
/// handle is released exactly once, when this guard drops: on the success path, on every `Err` path,
/// AND when `body` PANICS and the stack unwinds past it (#239 — an unwinding body used to drop a bare
/// [`TxSlot`], which runs no ROLLBACK, no `release`, and hands a pooled connection back to the pool
/// still INSIDE an open transaction).
///
/// `poison` starts TRUE (python's `destroy = True`): the connection is only PROVEN clean once a
/// COMMIT/ROLLBACK has completed without failing, which is what [`TxGuard::keep`] records. So an
/// unwound — or otherwise unfinished — transaction DESTROYS its connection instead of recycling it
/// dirty; closing it rolls the open transaction back server-side.
struct TxGuard<'a> {
    /// The slot the tx-scoped ctx pins ([`ExecutionContext::with_tx_connection`]); `None` once released.
    slot: TxSlot<'a>,
    poison: std::cell::Cell<bool>,
}

impl<'a> TxGuard<'a> {
    fn new(tx: Box<dyn TxConnection + 'a>) -> Self {
        TxGuard {
            slot: std::cell::RefCell::new(Some(tx)),
            poison: std::cell::Cell::new(true),
        }
    }

    /// The COMMIT/ROLLBACK completed cleanly ⇒ the connection goes back to the POOL on release
    /// instead of being destroyed.
    fn keep(&self) {
        self.poison.set(false);
    }
}

impl Drop for TxGuard<'_> {
    fn drop(&mut self) {
        if let Some(tx) = self.slot.get_mut().take() {
            // `release` runs no SQL — the COMMIT/ROLLBACK was already seam-issued. It drops the owned
            // connection (back to the pool, or destroyed when poisoned) inside the driver's runtime
            // ([`crate::livedb`] `MyTx::release`).
            let _ = tx.release(self.poison.get());
        }
    }
}

/// The simple form of [`with_transaction_decided`]: `Ok(r)` ⇒ COMMIT + return `r`; `Err` ⇒ ROLLBACK +
/// re-raise. For a body that never legitimately rolls back with a value.
pub fn with_transaction<'a, R>(
    ctx: &ExecutionContext<'a, '_>,
    body: impl FnOnce(&ExecutionContext) -> Result<R, SqlFailure>,
) -> Result<R, SqlFailure> {
    with_transaction_decided(ctx, |tx_ctx| body(tx_ctx).map(TxDecision::Commit))
}

// ── The PUBLIC user-controlled transaction boundary (Phase B-core / #86, rust port) ──

/// **The public user-controlled transaction boundary** (#86, rust port of the TS `transaction`) —
/// the REAL transaction feature v2 was missing. `transaction(ctx, dialect, options, body)` opens ONE
/// boundary the caller wraps around MULTIPLE arbitrary operations so they commit or roll back
/// TOGETHER:
///
/// ```text
///   transaction(&ctx, Dialect::Postgres, &opts, |tx_ctx| {
///       execute_generated_tx_a(tx_ctx)?;  // ← every op inside JOINS
///       execute_generated_tx_b(tx_ctx)?;  //    this ONE boundary:
///       Ok(())                                                        //    one conn, one BEGIN…COMMIT
///   })
/// ```
///
/// ## What it does (v1 `litedbmodel.rs` `transaction_with_options` parity, on the SCP seam)
///
/// It acquires ONE owned connection, issues the isolation-aware `BEGIN`
/// ([`crate::tx_options::isolation_prelude`] — PG SET post-BEGIN, MySQL SET pre-BEGIN), pins that
/// connection into a tx-scoped [`ExecutionContext`], runs `body(tx_ctx)`, then `COMMIT` (or
/// `ROLLBACK` on a body error / `options.rollback_only`), with the #81 retry loop (deadlock /
/// serialization / connection error) wrapped around the WHOLE boundary — a FRESH owned connection per
/// attempt. It drives [`with_transaction_decided_isolated`] per attempt (the ONE mechanism).
///
/// ## The ambient-tx JOIN — how operations participate (the core #86 fix; rust = explicit ctx)
///
/// `body` receives the tx-scoped ctx EXPLICITLY (the approved rust-idiomatic decision — no
/// task-local; the TS pins it in an async-local, rust threads it by argument). Every operation `body`
/// issues receives THAT ctx: a generated write, a read
/// via the read seam. Because that ctx's `in_transaction()` is already true (a connection is pinned),
/// the write's own tx-bracketing DETECTS the ambient tx and JOINS it — running its statements on the
/// pinned owned connection WITHOUT opening its own `BEGIN/COMMIT` (see
/// [`transaction_decided`]'s nested-join). So N operations inside one `transaction()` produce exactly
/// ONE BEGIN + ONE COMMIT on ONE connection. Outside a `transaction()` the ctx's `in_transaction()`
/// is false, so a bare write's guard fires ([`crate::tx_options::write_outside_transaction`]).
///
/// NESTED `transaction()` joins the outer (one physical BEGIN/COMMIT; an inner error rolls back the
/// WHOLE tx). Isolation/retry/rollback_only options on a nested call are IGNORED (the outer owns
/// them) — mirror v1 `TransactionExecutor::transaction` (`handler.rs:801`, `depth+1`, no new BEGIN).
pub fn transaction<'a, R>(
    ctx: &ExecutionContext<'a, '_>,
    dialect: crate::tx_options::Dialect,
    options: &crate::tx_options::TransactionOptions,
    body: impl Fn(&ExecutionContext) -> Result<R, SqlFailure>,
) -> Result<R, SqlFailure> {
    transaction_decided(ctx, dialect, options, |tx_ctx| {
        body(tx_ctx).map(TxDecision::Commit)
    })
}

/// The named-connection form of [`transaction`] (Phase C / #88): the whole BEGIN…COMMIT runs on ONE
/// pinned WRITER connection of the named `connection` (or the default). Mirrors the TS `transaction`'s
/// `connection?` param (`connectionPoolFor({write:true, db})`). Without a routing config `connection`
/// must be `None`.
pub fn transaction_on<'a, R>(
    ctx: &ExecutionContext<'a, '_>,
    connection: Option<&str>,
    dialect: crate::tx_options::Dialect,
    options: &crate::tx_options::TransactionOptions,
    body: impl Fn(&ExecutionContext) -> Result<R, SqlFailure>,
) -> Result<R, SqlFailure> {
    transaction_decided_on(ctx, connection, dialect, options, |tx_ctx| {
        body(tx_ctx).map(TxDecision::Commit)
    })
}

/// The [`TxDecision`]-returning form of [`transaction`] (Phase B / #82): `body` decides COMMIT vs
/// ROLLBACK (a gate short-circuit returns [`TxDecision::Rollback`] with `committed:false` — a
/// legitimate non-error outcome), an `Err` always rolls back + retries/re-raises. This is what the
/// generated write-tx executor drives, so a
/// gate-first plan run inside a user `transaction()` short-circuits correctly while still JOINING.
///
/// Handles the three Phase B concerns the plain [`with_transaction_decided`] does not:
///   1. **nested-join** — if `ctx.in_transaction()` is already true (an outer `transaction()` pinned a
///      connection), run `body` on the OUTER ctx with NO new BEGIN/COMMIT/acquire (the inner body is
///      part of the outer physical tx; an inner error propagates and rolls back the WHOLE tx);
///   2. **rollback_only** — a successful `Commit(r)` is rewritten to `Rollback(r)` (the body result is
///      returned but NO change commits — dry-run/preview);
///   3. **retry** — a retryable failure (deadlock / serialization / connection error, via
///      [`crate::tx_options::is_retryable_tx_error`]) re-runs the WHOLE boundary on a FRESH owned
///      connection, up to `retry_limit`, with exponential backoff `retry_duration_ms · 2^(k-1)`. A
///      non-retryable error re-raises immediately. After a connection error the fresh connection is
///      one that passed a `SELECT 1` probe ([`acquire_tx_connection`]).
pub fn transaction_decided<'a, R>(
    ctx: &ExecutionContext<'a, '_>,
    dialect: crate::tx_options::Dialect,
    options: &crate::tx_options::TransactionOptions,
    body: impl Fn(&ExecutionContext) -> Result<TxDecision<R>, SqlFailure>,
) -> Result<R, SqlFailure> {
    transaction_decided_on(ctx, None, dialect, options, body)
}

/// The named-connection form of [`transaction_decided`] (Phase C / #88): the tx's owned connection is
/// the WRITER of the named `connection` (or the default). Mirrors the TS `withTransactionAsync`'s
/// `connection?` param. Without a routing config `connection` must be `None` ⇒ byte-identical to
/// [`transaction_decided`].
pub fn transaction_decided_on<'a, R>(
    ctx: &ExecutionContext<'a, '_>,
    connection: Option<&str>,
    dialect: crate::tx_options::Dialect,
    options: &crate::tx_options::TransactionOptions,
    body: impl Fn(&ExecutionContext) -> Result<TxDecision<R>, SqlFailure>,
) -> Result<R, SqlFailure> {
    // NESTED-TX JOIN (mirror v1 `TransactionExecutor::transaction` depth+1): already inside a tx on
    // this ctx ⇒ join the outer. No new connection, no BEGIN/COMMIT — the inner body is part of the
    // outer physical transaction. Isolation/retry/rollback_only/connection on a nested call are
    // ignored: the outer owns the envelope. A gate `Rollback` here still returns its value (the caller
    // reports `committed:false`) WITHOUT rolling back the outer — the outer decides its own COMMIT/ROLLBACK.
    // One that names another database is refused.
    if ctx.in_transaction() {
        crate::connection_routing::assert_tx_db_agrees(
            connection.or(ctx.connection.as_deref()),
            ctx.pinned_db.as_deref(),
        )?;
        return match body(ctx)? {
            TxDecision::Commit(r) | TxDecision::Rollback(r) => Ok(r),
        };
    }
    // The named connection lands on the CTX — the ONE channel the acquire reads
    // ([`ExecutionContext::tx_driver`]), so this public argument and the covered plane's
    // `ctx.with_connection_name(...)` are the SAME mechanism rather than two. python's shape
    // (`transaction(..., connection=...)` → `ExecutionContext._connection` → `begin_tx`).
    let ctx = &ctx.with_connection_name(connection);

    // The isolation prelude (PG SET post-BEGIN / MySQL SET pre-BEGIN / SQLite = hard-error on a level).
    let (before_begin, after_begin) =
        crate::tx_options::isolation_prelude(dialect, options.isolation)?;
    let rollback_only = options.rollback_only;
    let retry_limit = if options.retry_on_error {
        options.retry_limit.max(1)
    } else {
        1
    };

    let mut attempt: u32 = 0;
    // Set when the previous attempt failed with a connection error: this attempt then runs only on a
    // connection that passed a probe, at most `retry_limit` tried ([`acquire_tx_connection`]).
    let mut check_attempts: u32 = 0;
    loop {
        attempt += 1;
        // Set once the body returned a COMMIT decision (a rollback_only tx has no COMMIT stage).
        let commit_stage = std::cell::Cell::new(false);
        // ONE attempt on a FRESH owned connection (a retry after a connection error thus RECONNECTS),
        // acquired from the named connection's WRITER pool (Phase C) or the single primary driver.
        let outcome = with_transaction_attempt(
            ctx,
            &before_begin,
            &after_begin,
            options.use_writer_after_transaction,
            check_attempts,
            |tx_ctx| {
                let decided = body(tx_ctx)?;
                commit_stage.set(!rollback_only && matches!(decided, TxDecision::Commit(_)));
                // rollback_only (dry-run): a SUCCESSFUL commit becomes a ROLLBACK, still returning the
                // body result — no committed change. An explicit gate Rollback stays a rollback.
                Ok(if rollback_only {
                    match decided {
                        TxDecision::Commit(r) | TxDecision::Rollback(r) => TxDecision::Rollback(r),
                    }
                } else {
                    decided
                })
            },
        );

        match outcome {
            Ok(r) => return Ok(r),
            Err(e) => {
                // A connection error at the COMMIT stage may have reached the server after the COMMIT
                // took effect, so re-running the body could write twice: surface it as is (`kind`
                // unchanged). A serialization failure / deadlock at COMMIT did not commit ⇒ retried (#330).
                let commit_connection_error =
                    commit_stage.get() && crate::tx_options::is_connection_error(&e);
                if attempt < retry_limit
                    && !commit_connection_error
                    && crate::tx_options::is_retryable_tx_error(&e)
                {
                    check_attempts = if crate::tx_options::is_connection_error(&e) {
                        retry_limit
                    } else {
                        0
                    };
                    // Exponential backoff before RETRYing the whole transaction on a fresh connection.
                    let backoff = options
                        .retry_duration_ms
                        .saturating_mul(1u64 << (attempt - 1));
                    if backoff > 0 {
                        std::thread::sleep(std::time::Duration::from_millis(backoff));
                    }
                    continue;
                }
                return Err(e);
            }
        }
    }
}

// ── Unit tests (no DB) — the seam + middleware passthrough + tx ownership ───────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::driver::{forwarding_tx, PreparedStatement, RunInfo as DrvRunInfo};
    use crate::wire::WireRow;
    use std::cell::RefCell;
    use std::rc::Rc;

    /// A fake driver recording every SQL it prepares (through the seam) into a shared log — proves
    /// the seam funnels SQL to the driver, and lets a tx assert BEGIN/…/COMMIT ordering.
    struct RecordDriver {
        log: Rc<RefCell<Vec<String>>>,
        fail_on: Option<String>, // a SQL that, when prepared+run/all, errors (to drive rollback)
    }

    struct RecStmt {
        log: Rc<RefCell<Vec<String>>>,
        sql: String,
        fail_on: Option<String>,
    }

    impl PreparedStatement for RecStmt {
        fn all(&mut self, _p: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
            self.log.borrow_mut().push(self.sql.clone());
            if self.fail_on.as_deref() == Some(self.sql.as_str()) {
                return Err(fail("boom"));
            }
            Ok(vec![WireValue::Row(WireRow {
                entries: vec![("sql".into(), WireValue::Str(self.sql.clone().into()))],
            })])
        }
        fn run(&mut self, _p: &[Value]) -> Result<DrvRunInfo, SqlFailure> {
            self.log.borrow_mut().push(self.sql.clone());
            if self.fail_on.as_deref() == Some(self.sql.as_str()) {
                return Err(fail("boom"));
            }
            Ok(DrvRunInfo {
                changes: 1,
                last_insert_rowid: 0,
            })
        }
    }

    impl Driver for RecordDriver {
        fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_> {
            Box::new(RecStmt {
                log: self.log.clone(),
                sql: sql.to_string(),
                fail_on: self.fail_on.clone(),
            })
        }
        fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
            forwarding_tx(self)
        }
        fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
            crate::driver::forwarding_tx_no_begin(self)
        }
    }

    fn fail(msg: &str) -> SqlFailure {
        SqlFailure {
            kind: "driver_error".into(),
            policy: "fail".into(),
            sqlite_code: None,
            message: msg.into(),
        }
    }

    fn driver(fail_on: Option<&str>) -> (RecordDriver, Rc<RefCell<Vec<String>>>) {
        let log = Rc::new(RefCell::new(Vec::new()));
        (
            RecordDriver {
                log: log.clone(),
                fail_on: fail_on.map(str::to_string),
            },
            log,
        )
    }

    #[test]
    fn seam_execute_funnels_to_driver() {
        let (d, log) = driver(None);
        let ctx = for_driver(&d);
        let rows = execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(*log.borrow(), vec!["SELECT 1".to_string()]);
    }

    #[test]
    fn seam_run_funnels_to_driver() {
        let (d, log) = driver(None);
        let ctx = for_driver(&d);
        let info = run(
            &ctx,
            "INSERT INTO t VALUES (1)",
            &[],
            &StatementIntent::write(),
        )
        .unwrap();
        assert_eq!(info.changes, 1);
        assert_eq!(*log.borrow(), vec!["INSERT INTO t VALUES (1)".to_string()]);
    }

    #[test]
    fn empty_middleware_is_passthrough() {
        // An empty chain returns the terminal verbatim — the byte-identical Phase A behavior.
        let chain = MiddlewareChain::new();
        assert!(chain.is_empty());
        let r = chain
            .wrap_read("SELECT 1", &[], &|_s, _p| Ok(vec![WireValue::int(42)]))
            .unwrap();
        assert!(matches!(r.as_slice(), [WireValue::Int(42)]));
    }

    #[test]
    fn middleware_wraps_and_delegates() {
        // A middleware that appends a marker row around `next` — proves the fold + delegation.
        struct Mw;
        impl Middleware<Vec<WireValue>> for Mw {
            fn wrap(
                &self,
                sql: &str,
                params: &[Value],
                next: &SeamNext<Vec<WireValue>>,
            ) -> Result<Vec<WireValue>, SqlFailure> {
                let mut rows = next(sql, params)?;
                rows.push(WireValue::Str("mw".into()));
                Ok(rows)
            }
        }
        let mut chain = MiddlewareChain::new();
        chain.read.push(Box::new(Mw));
        assert!(!chain.is_empty());
        let r = chain
            .wrap_read("SELECT 1", &[], &|_s, _p| Ok(vec![WireValue::int(1)]))
            .unwrap();
        assert!(
            matches!(r.as_slice(), [WireValue::Int(1), WireValue::Str(s)] if s == "mw"),
            "middleware should append its marker row after next()"
        );
    }

    #[test]
    fn with_transaction_commits_on_ok() {
        // BEGIN → body statement → COMMIT, all on the same forwarding tx connection.
        let (d, log) = driver(None);
        let ctx = for_driver(&d);
        let out = with_transaction(&ctx, |tx| {
            run(
                tx,
                "INSERT INTO t VALUES (1)",
                &[],
                &StatementIntent::write(),
            )?;
            Ok(7)
        })
        .unwrap();
        assert_eq!(out, 7);
        assert_eq!(
            *log.borrow(),
            vec![
                "BEGIN".to_string(),
                "INSERT INTO t VALUES (1)".to_string(),
                "COMMIT".to_string(),
            ]
        );
    }

    #[test]
    fn with_transaction_rolls_back_on_err() {
        // A body error rolls back: BEGIN → (failing stmt) → ROLLBACK, and the error propagates.
        let (d, log) = driver(Some("BAD"));
        let ctx = for_driver(&d);
        let res: Result<(), SqlFailure> = with_transaction(&ctx, |tx| {
            run(
                tx,
                "INSERT INTO t VALUES (1)",
                &[],
                &StatementIntent::write(),
            )?;
            run(tx, "BAD", &[], &StatementIntent::write())?; // errors
            Ok(())
        });
        assert!(res.is_err());
        assert_eq!(
            *log.borrow(),
            vec![
                "BEGIN".to_string(),
                "INSERT INTO t VALUES (1)".to_string(),
                "BAD".to_string(),
                "ROLLBACK".to_string(),
            ]
        );
    }

    #[test]
    fn with_transaction_decided_rollback_returns_value() {
        // A gate-style non-error rollback: the body returns TxDecision::Rollback(value) → ROLLBACK is
        // issued but the value is returned (no error) — the tx short-circuit semantics.
        let (d, log) = driver(None);
        let ctx = for_driver(&d);
        let out = with_transaction_decided(&ctx, |tx| {
            run(
                tx,
                "INSERT INTO t VALUES (1)",
                &[],
                &StatementIntent::write(),
            )?;
            Ok(TxDecision::Rollback("gated".to_string()))
        })
        .unwrap();
        assert_eq!(out, "gated");
        assert_eq!(
            *log.borrow(),
            vec![
                "BEGIN".to_string(),
                "INSERT INTO t VALUES (1)".to_string(),
                "ROLLBACK".to_string(),
            ]
        );
    }

    #[test]
    fn tx_scoped_ctx_reports_in_transaction() {
        let (d, _log) = driver(None);
        let ctx = for_driver(&d);
        assert!(!ctx.in_transaction());
        with_transaction(&ctx, |tx| {
            assert!(tx.in_transaction());
            Ok(())
        })
        .unwrap();
    }

    // ── Phase B (#82) — the write=tx guard + the public transaction() boundary ─────

    use crate::tx_options::{Dialect, IsolationLevel, TransactionOptions};

    fn opts() -> TransactionOptions {
        TransactionOptions::default()
    }

    #[test]
    fn guard_rejects_write_outside_transaction() {
        let (d, log) = driver(None);
        let ctx = for_driver(&d);
        // A bare write on a base ctx (no active tx) is REJECTED before any SQL.
        let e =
            run_guarded(&ctx, "INSERT INTO t VALUES (1)", &[], "INSERT", Some("t")).unwrap_err();
        assert_eq!(e.kind, "write_outside_transaction");
        assert!(
            log.borrow().is_empty(),
            "no SQL issued before the guard fires"
        );
    }

    #[test]
    fn guard_rejects_write_in_read_only_first() {
        let (d, log) = driver(None);
        let base = for_driver(&d);
        // A read-only-scoped tx ctx: read-only is checked FIRST, even though a tx is active.
        with_transaction(&base, |tx| {
            let ro = tx.with_read_only();
            let e = run_guarded(&ro, "UPDATE t SET x=1", &[], "UPDATE", Some("t")).unwrap_err();
            assert_eq!(e.kind, "write_in_read_only_context");
            Ok(())
        })
        .unwrap();
        // Only BEGIN + COMMIT ran (the guarded write never issued SQL).
        assert_eq!(
            *log.borrow(),
            vec!["BEGIN".to_string(), "COMMIT".to_string()]
        );
    }

    #[test]
    fn guard_allows_write_inside_transaction() {
        let (d, log) = driver(None);
        let base = for_driver(&d);
        with_transaction(&base, |tx| {
            // Inside a tx ⇒ the guard passes and the write runs on the owned connection.
            run_guarded(tx, "INSERT INTO t VALUES (1)", &[], "INSERT", Some("t"))?;
            Ok(())
        })
        .unwrap();
        assert_eq!(
            *log.borrow(),
            vec![
                "BEGIN".to_string(),
                "INSERT INTO t VALUES (1)".to_string(),
                "COMMIT".to_string(),
            ]
        );
    }

    #[test]
    fn transaction_boundary_one_begin_one_commit_for_n_ops() {
        // Two ops inside ONE transaction() boundary ⇒ exactly ONE BEGIN + ONE COMMIT (the ambient
        // JOIN — the second op does NOT open its own BEGIN/COMMIT).
        let (d, log) = driver(None);
        let ctx = for_driver(&d);
        transaction(&ctx, Dialect::Postgres, &opts(), |tx| {
            run(
                tx,
                "INSERT INTO a VALUES (1)",
                &[],
                &StatementIntent::write(),
            )?;
            // A "nested" transaction_decided (as a joined write would do) must NOT open a new BEGIN.
            transaction(tx, Dialect::Postgres, &opts(), |inner| {
                run(
                    inner,
                    "INSERT INTO b VALUES (2)",
                    &[],
                    &StatementIntent::write(),
                )?;
                Ok(())
            })?;
            Ok(())
        })
        .unwrap();
        assert_eq!(
            *log.borrow(),
            vec![
                "BEGIN".to_string(),
                "INSERT INTO a VALUES (1)".to_string(),
                "INSERT INTO b VALUES (2)".to_string(),
                "COMMIT".to_string(),
            ],
            "one BEGIN + one COMMIT; the nested op JOINED (no inner BEGIN/COMMIT)"
        );
    }

    #[test]
    fn transaction_body_error_rolls_back_the_whole_tx() {
        // A failing op inside the boundary ⇒ ONE BEGIN + ONE ROLLBACK, zero COMMIT; the earlier op's
        // statement is part of the same physical tx (rolled back with it).
        let (d, log) = driver(Some("BAD"));
        let ctx = for_driver(&d);
        let res: Result<(), SqlFailure> = transaction(&ctx, Dialect::Postgres, &opts(), |tx| {
            run(
                tx,
                "INSERT INTO a VALUES (1)",
                &[],
                &StatementIntent::write(),
            )?;
            run(tx, "BAD", &[], &StatementIntent::write())?; // errors
            Ok(())
        });
        assert!(res.is_err());
        assert_eq!(
            *log.borrow(),
            vec![
                "BEGIN".to_string(),
                "INSERT INTO a VALUES (1)".to_string(),
                "BAD".to_string(),
                "ROLLBACK".to_string(),
            ]
        );
    }

    #[test]
    fn rollback_only_returns_value_but_does_not_commit() {
        // rollback_only: a successful body ROLLBACKs (dry-run) but still returns its value.
        let (d, log) = driver(None);
        let ctx = for_driver(&d);
        let o = TransactionOptions {
            rollback_only: true,
            ..opts()
        };
        let out = transaction(&ctx, Dialect::Postgres, &o, |tx| {
            run(
                tx,
                "INSERT INTO a VALUES (1)",
                &[],
                &StatementIntent::write(),
            )?;
            Ok(42)
        })
        .unwrap();
        assert_eq!(out, 42);
        assert_eq!(
            *log.borrow(),
            vec![
                "BEGIN".to_string(),
                "INSERT INTO a VALUES (1)".to_string(),
                "ROLLBACK".to_string(),
            ],
            "rollback_only ⇒ ROLLBACK, never COMMIT"
        );
    }

    #[test]
    fn isolation_prelude_pg_sets_after_begin() {
        // PG isolation ⇒ SET TRANSACTION ISOLATION LEVEL runs AS THE FIRST in-tx statement (post-BEGIN,
        // via the default begin_tx_isolated forwarding).
        let (d, log) = driver(None);
        let ctx = for_driver(&d);
        let o = TransactionOptions {
            isolation: Some(IsolationLevel::Serializable),
            ..opts()
        };
        transaction(&ctx, Dialect::Postgres, &o, |tx| {
            run(
                tx,
                "INSERT INTO a VALUES (1)",
                &[],
                &StatementIntent::write(),
            )?;
            Ok(())
        })
        .unwrap();
        assert_eq!(
            *log.borrow(),
            vec![
                "BEGIN".to_string(),
                "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE".to_string(),
                "INSERT INTO a VALUES (1)".to_string(),
                "COMMIT".to_string(),
            ]
        );
    }

    /// A driver that fails the body statement on the FIRST `attempts` attempts (with a retryable
    /// message), then succeeds — proving the whole-tx retry loop re-runs on a fresh connection.
    struct FlakyDriver {
        log: Rc<RefCell<Vec<String>>>,
        remaining_fails: RefCell<u32>,
    }
    struct FlakyStmt {
        log: Rc<RefCell<Vec<String>>>,
        sql: String,
        should_fail: bool,
    }
    impl PreparedStatement for FlakyStmt {
        fn all(&mut self, _p: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
            self.log.borrow_mut().push(self.sql.clone());
            Ok(Vec::new())
        }
        fn run(&mut self, _p: &[Value]) -> Result<DrvRunInfo, SqlFailure> {
            self.log.borrow_mut().push(self.sql.clone());
            if self.should_fail && self.sql == "WORK" {
                return Err(SqlFailure {
                    kind: "driver_error".into(),
                    policy: "fail".into(),
                    sqlite_code: None,
                    message: "could not serialize access due to concurrent update (SQLSTATE 40001)"
                        .into(),
                });
            }
            Ok(DrvRunInfo {
                changes: 1,
                last_insert_rowid: 0,
            })
        }
    }
    impl Driver for FlakyDriver {
        fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_> {
            // Decide fail-or-not per WORK statement, decrementing the remaining-fails budget.
            let should_fail = if sql == "WORK" {
                let mut r = self.remaining_fails.borrow_mut();
                if *r > 0 {
                    *r -= 1;
                    true
                } else {
                    false
                }
            } else {
                false
            };
            Box::new(FlakyStmt {
                log: self.log.clone(),
                sql: sql.to_string(),
                should_fail,
            })
        }
        fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
            forwarding_tx(self)
        }
        fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
            crate::driver::forwarding_tx_no_begin(self)
        }
    }

    #[test]
    fn retry_reruns_whole_tx_on_retryable_error() {
        let log = Rc::new(RefCell::new(Vec::new()));
        let d = FlakyDriver {
            log: log.clone(),
            remaining_fails: RefCell::new(1), // fail once, succeed on attempt 2
        };
        let ctx = for_driver(&d);
        let o = TransactionOptions {
            retry_on_error: true,
            retry_limit: 3,
            retry_duration_ms: 0, // no sleep in the test
            ..opts()
        };
        let out = transaction(&ctx, Dialect::Postgres, &o, |tx| {
            run(tx, "WORK", &[], &StatementIntent::write())?;
            Ok(7)
        })
        .unwrap();
        assert_eq!(out, 7);
        // Attempt 1: BEGIN, WORK(fails), ROLLBACK. Attempt 2: BEGIN, WORK(ok), COMMIT.
        assert_eq!(
            *log.borrow(),
            vec![
                "BEGIN".to_string(),
                "WORK".to_string(),
                "ROLLBACK".to_string(),
                "BEGIN".to_string(),
                "WORK".to_string(),
                "COMMIT".to_string(),
            ]
        );
    }

    /// A driver whose COMMIT fails with `message` the first `commit_fails` times (#330 defect 2).
    struct CommitFailDriver {
        log: Rc<RefCell<Vec<String>>>,
        commit_fails: RefCell<u32>,
        message: &'static str,
    }
    struct CommitFailStmt {
        log: Rc<RefCell<Vec<String>>>,
        sql: String,
        fail: Option<&'static str>,
    }
    impl PreparedStatement for CommitFailStmt {
        fn all(&mut self, _p: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
            self.log.borrow_mut().push(self.sql.clone());
            Ok(Vec::new())
        }
        fn run(&mut self, _p: &[Value]) -> Result<DrvRunInfo, SqlFailure> {
            self.log.borrow_mut().push(self.sql.clone());
            if let Some(m) = self.fail {
                return Err(fail(m));
            }
            Ok(DrvRunInfo {
                changes: 1,
                last_insert_rowid: 0,
            })
        }
    }
    impl Driver for CommitFailDriver {
        fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_> {
            let mut fail = None;
            if sql == "COMMIT" {
                let mut r = self.commit_fails.borrow_mut();
                if *r > 0 {
                    *r -= 1;
                    fail = Some(self.message);
                }
            }
            Box::new(CommitFailStmt {
                log: self.log.clone(),
                sql: sql.to_string(),
                fail,
            })
        }
        fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
            forwarding_tx(self)
        }
        fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
            crate::driver::forwarding_tx_no_begin(self)
        }
    }

    fn run_commit_fail_tx(d: &CommitFailDriver) -> (Result<(), SqlFailure>, usize) {
        let ctx = for_driver(d);
        let o = TransactionOptions {
            retry_on_error: true,
            retry_limit: 3,
            retry_duration_ms: 0,
            ..opts()
        };
        let bodies = std::cell::Cell::new(0usize);
        let res = transaction(&ctx, Dialect::Postgres, &o, |tx| {
            bodies.set(bodies.get() + 1);
            run(tx, "WORK", &[], &StatementIntent::write())?;
            Ok(())
        });
        (res, bodies.get())
    }

    /// A connection error raised BY the COMMIT statement leaves the outcome unknown (the server may
    /// have committed before the response was lost): the body must NOT be re-run (it could write twice).
    #[test]
    fn commit_stage_connection_error_does_not_rerun_body() {
        let d = CommitFailDriver {
            log: Rc::new(RefCell::new(Vec::new())),
            commit_fails: RefCell::new(99),
            message: "connection closed",
        };
        let (res, bodies) = run_commit_fail_tx(&d);
        let err = res.unwrap_err();
        assert!(err.message.contains("connection closed"));
        assert_eq!(
            err.kind, "driver_error",
            "the stable kind must not be rewritten"
        );
        assert_eq!(
            bodies, 1,
            "a COMMIT-stage connection error must not re-run the body"
        );
    }

    /// A serialization failure at COMMIT definitely did not commit ⇒ still retried.
    #[test]
    fn commit_stage_serialization_failure_still_retries() {
        let d = CommitFailDriver {
            log: Rc::new(RefCell::new(Vec::new())),
            commit_fails: RefCell::new(1),
            message: "could not serialize access (SQLSTATE 40001)",
        };
        let (res, bodies) = run_commit_fail_tx(&d);
        assert!(res.is_ok());
        assert_eq!(bodies, 2);
    }

    #[test]
    fn non_retryable_error_does_not_retry() {
        let (d, log) = driver(Some("WORK"));
        let ctx = for_driver(&d);
        let o = TransactionOptions {
            retry_on_error: true,
            retry_limit: 3,
            retry_duration_ms: 0,
            ..opts()
        };
        // The default RecordDriver fails "WORK" with message "boom" (NOT retryable) ⇒ exactly one
        // attempt, then the error surfaces.
        let res: Result<(), SqlFailure> = transaction(&ctx, Dialect::Postgres, &o, |tx| {
            run(tx, "WORK", &[], &StatementIntent::write())?;
            Ok(())
        });
        assert!(res.is_err());
        assert_eq!(
            *log.borrow(),
            vec![
                "BEGIN".to_string(),
                "WORK".to_string(),
                "ROLLBACK".to_string(),
            ],
            "a non-retryable error is NOT retried (single attempt)"
        );
    }
}
