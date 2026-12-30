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

use crate::value::{Row, Value};

use crate::cell::WireValue;
use crate::connection_routing::{resolve_pool, RoutingConfig, DEFAULT_CONNECTION};
use crate::driver::{Driver, RunInfo};
use crate::errors::SqlFailure;
use std::borrow::Cow;
use std::sync::Arc;

// ── Statement intent & the driver contact (§5) ────────────────────────────────

/// What a statement needs from the connection provider (§3): whether it writes (so it must go to a
/// writer / the tx-owned connection, never a read replica) and an optional named DB (multi-DB
/// routing, Phase B). Phase A resolves only `write` (tx-owned vs. primary) and ignores `db` (single
/// DB); the field is in the contract now so B/C/D extend the resolver — not the seam.
// @implements RW-1, GEN-6
#[derive(Debug, Clone, Default)]
pub struct StatementIntent {
    /// The statement writes (INSERT/UPDATE/DELETE or BEGIN/COMMIT/ROLLBACK) ⇒ writer / tx connection.
    pub write: bool,
    /// Named-DB routing key (multi-DB, Phase B). `None` ⇒ the primary DB.
    pub db: Option<String>,
    /// How the connection reads the statement's rows besides the statement ([`ReadSpec`]): on MySQL, which has no
    /// RETURNING, the plan of the primary keys of the rows a write writes, and the passthrough columns.
    /// `None` ⇒ the statement's own rows, read as the driver reads every statement's.
    pub read: Option<ReadSpec>,
}

// @implements RW-1, GEN-6
impl StatementIntent {
    /// A read intent (`write = false`, primary DB).
    // @implements RW-1
    pub fn read() -> Self {
        StatementIntent {
            write: false,
            db: None,
            read: None,
        }
    }
    /// A write intent (`write = true`, primary DB).
    // @implements RW-1
    pub fn write() -> Self {
        StatementIntent {
            write: true,
            db: None,
            read: None,
        }
    }
}

/// A read of primary keys on MySQL (leaf-transport.ts `_KeyRead`): the statement as it is sent, and its params as
/// the driver binds them.
// @implements CRUD-4-1
#[derive(Debug, Clone)]
pub struct KeyRead {
    pub sql: String,
    pub params: Vec<Value>,
}

/// How a connection reads the rows of one statement besides the statement itself ([`StatementIntent::read`]): on MySQL,
/// which has no RETURNING, the plan that gives the primary keys of the rows a write writes (`returning`), and the
/// passthrough columns, whose bytes MySQL and SQLite read as their base64 text (`binary`; PostgreSQL reads a BYTEA so in
/// every column). A statement may carry both. With `each`, a
/// statement that carries neither hands its rows to it, and yields none. `numbers`: the declared columns, of which PostgreSQL
/// may have a number or a boolean as a `BIT`.
// @implements GEN-12, CRUD-4
#[derive(Debug, Clone, Default)]
pub struct ReadSpec {
    pub returning: Option<WrittenKeys>,
    pub binary: Vec<String>,
    pub each: Option<crate::query::Each>,
    pub numbers: &'static [crate::query::Field],
}

/// What a write on MySQL, which has no RETURNING, yields the primary keys of its rows by (leaf-transport.ts
/// `_WrittenKeys`). The write runs inside a transaction, and the reads on its connection.
///
///  - `before`: read, and the rows locked, first. The rows are the answer; when there is none, the write is not run.
///  - `after`: read after the write. The rows are the answer.
///  - neither: the answer is one row, `{ <id_column>: <insert id> }`, or one of no column when `id_column` is `""`.
// @implements CRUD-4-1
#[derive(Debug, Clone, Default)]
pub struct WrittenKeys {
    /// The column the insert id is the value of, `""` when none is.
    pub id_column: String,
    pub before: Option<KeyRead>,
    pub after: Option<KeyRead>,
    /// Run before the write, `""` when there is none. With it, `after` binds the insert id alone.
    pub anchor_sql: String,
    /// Fail unless the write wrote as many rows as were read.
    pub counted: bool,
    /// A duplicate key (error 1062) is a row that was left out: the answer is empty.
    pub skips_duplicate: bool,
    /// Of a list, read once a duplicate failed the write: the text of a statement over the list, the first param of the
    /// write, or NULL. The rows of that one are its records, in order, that have the key of a row (`found`) or of another
    /// record, by any unique index; `keys` names the keys a record has in common with others. The write and `after` have
    /// three more params: the first and the last record they are of, and a JSON list of the numbers they leave out.
    pub duplicates: Option<KeyRead>,
}

// ── The ONE driver contact point (§5) — a Connection ──────────────────────────

/// The ONE driver contact point (§5): a resolved connection a statement runs on. Outside a tx this
/// is the primary [`Driver`] (each call `prepare`s — for a live pooled driver, one pooled connection
/// per call); inside a tx it is the tx-owned [`TxConnection`] handle. The seam is the ONLY caller;
/// the runtime SQL path never touches a `driver.prepare(...)` directly.
// @implements RW-1
pub trait Connection {
    /// Run a SELECT / RETURNING statement; return the raw [`WireValue`] rows (materialized directly, no
    /// bc [`Value`] detour). Params stay bc [`Value`] (the bind values).
    // @implements RW-1
    fn execute(&self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure>;
    /// [`Connection::execute`] read as [`ReadSpec`] says ([`StatementIntent::read`]);
    /// the drivers of this crate read it; this default reads the statement as [`Connection::execute`] does.
    // @implements GEN-12, CRUD-4
    fn execute_read(
        &self,
        sql: &str,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        let _ = read;
        self.execute(sql, params)
    }
    /// Run a non-returning write / DDL / tx-control statement; return the affected summary.
    // @implements RW-1
    fn run(&self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure>;
}

/// Adapt a raw [`Driver`] to the [`Connection`] seam (the ONE driver contact for the non-tx path).
/// `execute`/`run` are the SAME `driver.prepare(sql).all()/run()` the runtime used directly before
/// the seam — so a ctx built via [`ExecutionContext::for_driver`] is byte-identical to the old raw
/// driver path (the backward-compat wrapper, §6).
// @implements CONF-1
pub struct DriverConnection<'a> {
    driver: &'a dyn Driver,
}

// @implements CONF-1
impl<'a> DriverConnection<'a> {
    // @implements CONF-1
    pub fn new(driver: &'a dyn Driver) -> Self {
        DriverConnection { driver }
    }
}

// @implements CONF-1
impl Connection for DriverConnection<'_> {
    // @implements GEN-12, CRUD-4
    fn execute_read(
        &self,
        sql: &str,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        self.driver.prepare(sql).all_read(params, read)
    }
    // @implements CONF-1
    fn execute(&self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.driver.prepare(sql).all(params)
    }
    // @implements CONF-1
    fn run(&self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        self.driver.prepare(sql).run(params)
    }
}

/// Run `f` on the request scope's held connection of the pool with `key`: taken from the table for the
/// call and put back after it, acquired from the pool on first use (with the pool's `Arc` when the ctx
/// has one, so the driver outlives the connection). A connection error destroys it, so the next call
/// replaces it with a new one. `Ok(None)` ⇒ the driver keeps no connection for a scope
/// ([`Driver::pinned_connection`]); the caller serves the statement through `prepare`.
// @implements REQ-2
fn with_held<T>(
    driver: &dyn Driver,
    owner: Option<&Arc<dyn Driver + Send + Sync>>,
    key: usize,
    f: impl FnOnce(&mut dyn TxConnection) -> Result<T, SqlFailure>,
) -> Result<Option<T>, SqlFailure> {
    use crate::connection_routing::{scope_take, HeldConnection};
    let held = match scope_take(key) {
        Some(c) => c,
        None => match driver.pinned_connection()? {
            // SAFETY: held with the pool's `Arc` for a routed ctx; a driver with a scope key hands out a
            // connection that borrows nothing of it; any other ctx holds it only in a scope that returns it
            // while the ctx borrows the driver (see `HeldConnection::new`).
            Some(conn) => unsafe { HeldConnection::new(conn, owner.cloned()) },
            None => return Ok(None),
        },
    };
    on_held(key, held, f).map(Some)
}

/// Run `f` on `held`, taken from the scope's table, and put it back; a connection error destroys it.
// @implements REQ-2
fn on_held<T>(
    key: usize,
    mut held: crate::connection_routing::HeldConnection,
    f: impl FnOnce(&mut dyn TxConnection) -> Result<T, SqlFailure>,
) -> Result<T, SqlFailure> {
    let result = f(held.connection());
    match &result {
        Err(e) if crate::tx_options::is_connection_error(e) => held.release(true),
        _ => crate::connection_routing::scope_put(key, held),
    }
    result
}

/// A statement's connection inside a request scope: the scope's ONE connection of the pool.
// @implements REQ-2
struct ScopedConnection<'a> {
    driver: &'a dyn Driver,
    owner: Option<&'a Arc<dyn Driver + Send + Sync>>,
    key: usize,
}

// @implements REQ-2
impl Connection for ScopedConnection<'_> {
    // @implements REQ-2, GEN-12, CRUD-4
    fn execute_read(
        &self,
        sql: &str,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        match with_held(self.driver, self.owner, self.key, |c| {
            c.execute_read(sql, params, read)
        })? {
            Some(rows) => Ok(rows),
            None => self.driver.prepare(sql).all_read(params, read),
        }
    }
    // @implements REQ-2
    fn execute(&self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        match with_held(self.driver, self.owner, self.key, |c| {
            c.execute(sql, params)
        })? {
            Some(rows) => Ok(rows),
            None => self.driver.prepare(sql).all(params),
        }
    }
    // @implements REQ-2
    fn run(&self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        match with_held(self.driver, self.owner, self.key, |c| c.run(sql, params))? {
            Some(info) => Ok(info),
            None => self.driver.prepare(sql).run(params),
        }
    }
}

/// A transaction's connection in a request scope: the scope's own connection of the writer pool. The
/// transaction keeps it after COMMIT/ROLLBACK; only a poisoned release destroys it.
// @implements REQ-2, TX-10
struct ScopedTx {
    key: usize,
}

// @implements REQ-2, TX-10
impl ScopedTx {
    /// Run `f` on the transaction's connection. A connection error destroyed it: another one would be outside the
    /// transaction, so every later statement of it fails.
    // @implements REQ-2, TX-10
    fn held<T>(
        &self,
        f: impl FnOnce(&mut dyn TxConnection) -> Result<T, SqlFailure>,
    ) -> Result<T, SqlFailure> {
        let held = crate::connection_routing::scope_take(self.key).ok_or_else(|| SqlFailure {
            wrapped: None,
            kind: "driver_error".into(),
            policy: "fail".into(),
            sqlite_code: None,
            message: "the connection was closed while the transaction was open on it".into(),
        })?;
        on_held(self.key, held, f)
    }
}

// @implements REQ-2, TX-10
impl TxConnection for ScopedTx {
    // @implements REQ-2, GEN-12, CRUD-4
    fn execute_read(
        &mut self,
        sql: &str,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        self.held(|c| c.execute_read(sql, params, read))
    }
    // @implements REQ-2, TX-10
    fn execute(&mut self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.held(|c| c.execute(sql, params))
    }
    // @implements REQ-2, TX-10
    fn run(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        self.held(|c| c.run(sql, params))
    }
    // @implements REQ-2, TX-5
    fn release(self: Box<Self>, poison: bool) -> Result<(), SqlFailure> {
        if poison {
            crate::connection_routing::scope_discard(self.key);
        }
        Ok(())
    }
    // @implements REQ-2, TX-10
    fn commit(mut self: Box<Self>) -> Result<(), SqlFailure> {
        self.run("COMMIT", &[]).map(|_| ())
    }
    // @implements REQ-2, TX-10
    fn rollback(mut self: Box<Self>) -> Result<(), SqlFailure> {
        self.run("ROLLBACK", &[]).map(|_| ())
    }
}

// ── Per-execution transaction ownership (§3) — the PoolTransaction analogue ────

/// An OWNED transaction connection — the rust analogue of v1 `litedbmodel.rs` `PoolTransaction`
/// (`handler.rs`). Acquired by [`Driver::acquire_tx`], it holds ONE connection for the transaction's
/// whole duration: every statement in the tx body of the tx's own database runs on it (`execute`/`run`), INCLUDING the tx's own
/// BEGIN/COMMIT/ROLLBACK + the isolation SET — which the Phase D tx runtime now issues THROUGH the
/// central seam ([`crate::seam::run`]) so a registered middleware observes them (#93 / owner
/// option A, full TS parity). The tx ends by RELEASING the handle via [`TxConnection::release`] (drop
/// the owned connection — back to the pool, or destroyed on poison). No SQL is run in `release`: the
/// COMMIT/ROLLBACK was already issued through the seam.
///
/// [`TxConnection::commit`] / [`TxConnection::rollback`] (which DO run the COMMIT/ROLLBACK SQL then
/// release) serve a caller that holds a [`Driver::begin_tx`] handle itself (it is not a user transaction
/// of the runtime and does not route its bracketing through the seam) — the user
/// transaction boundary uses seam-issued tx-control + `release`.
///
/// Concurrent transactions each hold a DISTINCT handle over a DISTINCT pooled connection, so their
/// writes never cross-talk — the isolation the removed driver-global `writer` slot violated.
// @implements TX-10
pub trait TxConnection {
    /// Run a SELECT / RETURNING statement on the tx's owned connection; return the raw [`WireValue`] rows.
    // @implements TX-10
    fn execute(&mut self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure>;
    /// [`Self::execute`] read as [`ReadSpec`] says ([`StatementIntent::read`]);
    /// the drivers of this crate read it; this default reads the statement as [`Self::execute`] does.
    // @implements TX-10, GEN-12, CRUD-4
    fn execute_read(
        &mut self,
        sql: &str,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        let _ = read;
        self.execute(sql, params)
    }
    /// Run a non-returning write / DDL / tx-control statement on the tx's owned connection. The
    /// seam-issued BEGIN/COMMIT/ROLLBACK/SET resolve HERE (via [`TxConnectionRef`]), so they run on
    /// the SAME owned connection and are middleware-visible.
    // @implements TX-10
    fn run(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure>;
    /// The body ran `sql`, written by hand: the transaction runtime keeps whether it ended the transaction.
    // @implements TX-1, TX-2
    #[doc(hidden)]
    fn ran_by_hand(&mut self, _sql: &str, _failed: bool) {}
    /// RELEASE the owned connection (drop it — back to the pool). `poison` ⇒ the connection is in an
    /// unknown state (a ROLLBACK failed, or the tx errored non-cleanly) and must be DESTROYED, never
    /// returned clean. Runs NO SQL — the COMMIT/ROLLBACK was already seam-issued. Consumes the handle.
    /// (For a pooled driver whose connection Drop needs its runtime context — sqlx — the drop happens
    /// inside that context here.)
    // @implements TX-10, TX-5
    fn release(self: Box<Self>, poison: bool) -> Result<(), SqlFailure>;
    /// COMMIT on the owned connection, then release it. Consumes the handle. For a caller that holds a
    /// [`Driver::begin_tx`] handle itself — the user tx boundary seam-issues COMMIT then
    /// calls [`TxConnection::release`].
    // @implements TX-10
    fn commit(self: Box<Self>) -> Result<(), SqlFailure>;
    /// ROLLBACK on the owned connection, then release it (best-effort). Consumes the handle. For the
    /// same callers as [`TxConnection::commit`].
    // @implements TX-10
    fn rollback(self: Box<Self>) -> Result<(), SqlFailure>;
}

/// The shared, interior-mutable slot holding a tx's OWNED connection for the duration of a tx-scoped
/// ctx. The `Option` lets [`with_transaction`] `take()` the handle back out (to consume it via
/// commit/rollback) after the tx body's borrow ends, without moving the cell itself. It is always
/// `Some` while the tx body runs (a statement resolving `None` here is a runtime invariant bug).
// @implements TX-10
pub type TxSlot<'t> = std::cell::RefCell<Option<Box<dyn TxConnection + 't>>>;

/// A [`Connection`] view over the shared tx slot. The seam resolves this (via `connection_for`) for
/// every statement inside a tx of the tx's own database (an unnamed one, or one naming that database) — so all of THOSE run on the SAME owned
/// connection (one naming another database is rejected instead). Interior mutability
/// (`RefCell`) is needed because `Connection::execute`/`run` take `&self` (the seam is shared over the
/// ctx) while [`TxConnection`] takes `&mut self` (an owned connection is used exclusively — a tx body
/// is not concurrent with itself).
// @implements TX-10
pub struct TxConnectionRef<'s, 't> {
    slot: &'s TxSlot<'t>,
}

// @implements TX-10
impl<'s, 't> TxConnectionRef<'s, 't> {
    // @implements TX-10
    pub fn new(slot: &'s TxSlot<'t>) -> Self {
        TxConnectionRef { slot }
    }

    // @implements TX-10
    fn missing() -> SqlFailure {
        SqlFailure {
            wrapped: None,
            kind: "driver_error".into(),
            policy: "fail".into(),
            sqlite_code: None,
            message: "scp runtime: tx-scoped statement resolved an empty tx connection slot \
                      (the owned connection was already consumed)"
                .into(),
        }
    }
}

// @implements TX-10
impl Connection for TxConnectionRef<'_, '_> {
    // @implements TX-10, GEN-12, CRUD-4
    fn execute_read(
        &self,
        sql: &str,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        match self.slot.borrow_mut().as_mut() {
            Some(tx) => tx.execute_read(sql, params, read),
            None => Err(Self::missing()),
        }
    }
    // @implements TX-10
    fn execute(&self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        match self.slot.borrow_mut().as_mut() {
            Some(tx) => tx.execute(sql, params),
            None => Err(Self::missing()),
        }
    }
    // @implements TX-10
    fn run(&self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        match self.slot.borrow_mut().as_mut() {
            Some(tx) => tx.run(sql, params),
            None => Err(Self::missing()),
        }
    }
}

// ── Middleware chain (§4) — the hook point (empty in Phase A) ──────────────────

/// The terminal of a middleware chain: resolve the connection + execute (the seam's ②③).
// @implements GEN-13
pub type SeamNext<'n, T> = dyn Fn(&str, &[Value]) -> Result<T, SqlFailure> + 'n;

/// One middleware: wrap a statement, delegating to `next` (Phase D supplies the registration API).
/// Generic over the seam result `T` (rows or a run summary) via the two concrete aliases below so ONE
/// registration shape serves both the read and write seams.
// @implements GEN-13
pub trait Middleware<T>: Send + Sync {
    // @implements GEN-13
    fn wrap(&self, sql: &str, params: &[Value], next: &SeamNext<T>) -> Result<T, SqlFailure>;
}

/// The ordered middleware chain a ctx carries (§4). `wrap` folds the middlewares around `next` (the
/// connection-resolve + execute terminal). An EMPTY chain is a pure passthrough — `wrap` returns
/// `next(sql, params)` verbatim, so Phase A behavior is byte-identical. Phase A always constructs an
/// empty chain; the registration API + native middleware entries are Phase D (this is only the hook
/// point). Kept homogeneous per result type (`read`/`write`) so the fold is monomorphic and cheap.
// @implements GEN-13
#[derive(Default)]
pub struct MiddlewareChain {
    read: Vec<Box<dyn Middleware<Vec<WireValue>>>>,
    write: Vec<Box<dyn Middleware<RunInfo>>>,
}

// @implements GEN-13
impl MiddlewareChain {
    /// A new empty chain (Phase A default — pure passthrough).
    // @implements GEN-13
    pub fn new() -> Self {
        MiddlewareChain::default()
    }

    /// Is the chain empty (⇒ `wrap` is a guaranteed passthrough)?
    // @implements GEN-13
    pub fn is_empty(&self) -> bool {
        self.read.is_empty() && self.write.is_empty()
    }

    /// Fold the READ chain around `next`, then invoke it. Empty ⇒ `next(sql, params)` verbatim.
    // @implements GEN-13
    fn wrap_read(
        &self,
        sql: &str,
        params: &[Value],
        next: &SeamNext<Vec<WireValue>>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        wrap_chain(&self.read, sql, params, next)
    }

    /// Fold the WRITE chain around `next`, then invoke it. Empty ⇒ `next(sql, params)` verbatim.
    // @implements GEN-13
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
// @implements GEN-13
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
// @implements RW-1, TX-10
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
    /// The READ-ONLY marker (Phase B / #82 write=tx guard — mirror v1 `with_writer` / the TS
    /// `withReadOnly` ALS marker): a write in a read-only-scoped ctx is REJECTED
    /// ([`crate::tx_options::write_in_read_only`]). The explicit-ctx analogue of the TS async-local
    /// read-only marker; derived via [`ExecutionContext::with_read_only`].
    read_only: bool,
    /// The Phase C (#88) routing config (the registry): present ⇒ `connection_for`'s
    /// steps 2-4 (named-DB → reader/writer split → writer scope) select the pool via
    /// [`resolve_pool`]. Absent (the base [`for_driver`] ctx) ⇒ resolution stays on the single
    /// `driver` above (byte-identical Phase A/B). Borrowed for `'a` (the routing outlives the ctx —
    /// the caller owns it, e.g. from `set_config`).
    routing: Option<&'a RoutingConfig>,
    /// The Phase C (#88) writer-scope marker (mirror v1 `withWriter` / the TS `inWriterScope()`): the
    /// names of the databases (unnamed ⇒ `default`) whose READs route to their WRITER pool
    /// (read-your-writes), and — because `with_writer` ALSO sets `read_only` — a write in it is REJECTED.
    /// Threaded explicitly (the approved rust-idiomatic decision — no task-local). Derived via
    /// [`ExecutionContext::with_writer`].
    writer_scope: Vec<String>,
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
    /// The transactions of the other databases this ctx is in, the innermost last.
    outer: Vec<OuterTransaction<'a, 't>>,
    /// The connection the application gave the transaction of this ctx ([`TransactionOptions::connection`]).
    ///
    /// [`TransactionOptions::connection`]: crate::tx_options::TransactionOptions::connection
    given: Option<AcquiredConnection>,
}

/// A transaction of another database a ctx is in: the name of that (`None`: the default), and its connection.
// @implements GEN-6, TX-10-2
#[derive(Clone)]
struct OuterTransaction<'a, 't> {
    db: Option<String>,
    slot: &'t TxSlot<'a>,
    given: Option<AcquiredConnection>,
}

/// The connection of an open transaction, and the one the application gave it.
type OpenTransaction<'a, 't> = (&'t TxSlot<'a>, Option<AcquiredConnection>);

/// The shared empty (Phase A) middleware chain — a `'static` passthrough so [`for_driver`] can build
/// a ctx without the caller owning a chain. Phase D swaps this for a per-ctx registered chain.
// @implements GEN-13
fn empty_chain() -> &'static MiddlewareChain {
    static EMPTY: std::sync::OnceLock<MiddlewareChain> = std::sync::OnceLock::new();
    EMPTY.get_or_init(MiddlewareChain::new)
}

/// **Backward-compat wrapper (§6).** Wrap a raw [`Driver`] in a thin [`ExecutionContext`]: the
/// primary = the driver, the shared EMPTY middleware chain, no pinned tx connection, a single DB.
/// Existing callers (conformance / livedb / bench / unit that pass a raw driver) keep working
/// **byte-identically** — the seam is a pure passthrough to `driver.prepare(...).all()/run()`. This is
/// the rust analogue of the TS `contextForDriver` (§6).
// @implements CONF-1
pub fn for_driver(driver: &dyn Driver) -> ExecutionContext<'_, '_> {
    ExecutionContext::new(driver, empty_chain())
}

/// **Phase C (#88) routed ctx.** Wrap a [`RoutingConfig`] (the registry) in an
/// [`ExecutionContext`]: `connection_for`'s steps 2-4 (named-DB → reader/writer split → writer scope)
/// select the pool via [`resolve_pool`]. The shared EMPTY middleware chain, no pinned tx connection.
/// The rust analogue of building a TS `PooledAsyncContext` from a `RoutingConfig`.
///
/// A routing built from ONE driver (reader === writer — via
/// [`RoutingConfig::single`](crate::connection_routing::RoutingConfig::single) /
/// [`ConnectionRegistry::single_default`](crate::connection_routing::ConnectionRegistry::single_default))
/// routes every intent to that one driver ⇒ byte-identical to the base [`for_driver`] path.
// @implements CONF-1, RW-1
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
        read_only: false,
        routing: Some(routing),
        writer_scope: Vec::new(),
        connection: None,
        outer: Vec::new(),
        given: None,
    })
}

// @implements CONF-1
impl<'a> ExecutionContext<'a, 'a> {
    /// Wrap a raw [`Driver`] with a caller-supplied [`MiddlewareChain`] (Phase A: pass an empty one;
    /// Phase D: a registered chain). The primary = the driver, no pinned tx connection, a single DB.
    /// Prefer [`for_driver`] when there is no middleware.
    // @implements CONF-1
    pub fn new(driver: &'a dyn Driver, middleware: &'a MiddlewareChain) -> Self {
        ExecutionContext {
            driver,
            middleware,
            pinned: None,
            read_only: false,
            routing: None,
            writer_scope: Vec::new(),
            connection: None,
            outer: Vec::new(),
            given: None,
        }
    }
}

// @implements RW-1
impl<'a, 't> ExecutionContext<'a, 't> {
    /// The middleware chain this ctx carries (§4).
    // @implements GEN-13
    pub fn middleware(&self) -> &MiddlewareChain {
        self.middleware
    }

    /// The primary driver (for the pooled read fan-out, which needs a `Sync` driver reference the
    /// executor threads share — the tx path never fans out, so this is the non-tx provider).
    // @implements RW-1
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
    // @implements GEN-6, TX-10
    pub fn tx_driver(&self) -> Result<&'a dyn Driver, SqlFailure> {
        Ok(match self.tx_pool()? {
            Some(pool) => pool.as_ref(),
            None => self.driver,
        })
    }

    /// The pool [`ExecutionContext::tx_driver`] resolves, when the ctx routes (`None` ⇒ the single driver).
    // @implements GEN-6, TX-10
    fn tx_pool(&self) -> Result<Option<&'a Arc<dyn Driver + Send + Sync>>, SqlFailure> {
        match self.routing {
            Some(routing) => Ok(Some(
                &routing
                    .registry
                    .pair_for(self.connection.as_deref())?
                    .writer,
            )),
            None => Ok(None),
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
    ///
    /// Inside a transaction it is a ctx of the transaction already open on that database, or, when there is none, one
    /// outside any, whose transaction is its own.
    // @implements GEN-6, TX-10-2
    pub fn with_connection_name(&self, name: Option<&str>) -> ExecutionContext<'a, 't> {
        let (mut pinned, mut given) = (self.pinned, self.given.clone());
        let mut outer = self.outer.clone();
        if !same_database(name, self.connection.as_deref()) {
            if let Some(slot) = pinned {
                (pinned, given) = match self.transaction_of(name) {
                    Some((slot, given)) => (Some(slot), given),
                    None => (None, None),
                };
                outer.push(OuterTransaction {
                    db: self.connection.clone(),
                    slot,
                    given: self.given.clone(),
                });
            }
        }
        ExecutionContext {
            driver: self.driver,
            middleware: self.middleware,
            pinned,
            read_only: self.read_only,
            routing: self.routing,
            writer_scope: self.writer_scope.clone(),
            connection: name.map(str::to_string),
            outer,
            given,
        }
    }

    /// The connection of the transaction open on the database `name`, if there is one, and the one the application gave it.
    // @implements GEN-6, TX-10-2
    fn transaction_of(&self, name: Option<&str>) -> Option<OpenTransaction<'a, 't>> {
        if same_database(name, self.connection.as_deref()) {
            return self.pinned.map(|slot| (slot, self.given.clone()));
        }
        (self.outer.iter().rev())
            .find(|open| same_database(name, open.db.as_deref()))
            .map(|open| (open.slot, open.given.clone()))
    }

    /// Is a transaction open on the database `name`?
    // @implements TX-10, GEN-6
    pub(crate) fn has_transaction_of(&self, name: Option<&str>) -> bool {
        self.transaction_of(name).is_some()
    }

    /// Is this a tx-scoped ctx (a pinned connection is present)? This is the explicit-ctx analogue of
    /// the TS async-local "inside a transaction" marker — the write=tx guard reads it, and the public
    /// [`transaction`] boundary reads it for NESTED-tx join detection.
    // @implements TX-9, TX-10-2
    pub fn in_transaction(&self) -> bool {
        self.pinned.is_some()
    }

    /// What tells the transaction of the ctx from another open one, 0 outside a transaction.
    // @implements REL-6
    pub(crate) fn transaction_id(&self) -> usize {
        self.pinned
            .map_or(0, |slot| std::ptr::from_ref(slot).addr())
    }

    /// Is a write of this ctx in a transaction: this one's, or one the application began on the connection it gave?
    // @implements TX-9, CONF-13
    pub(crate) fn writes_in_transaction(&self) -> bool {
        self.in_transaction() || (self.routing.is_none() && self.driver.in_callers_transaction())
    }

    /// `sql`, written by hand for the database `db`, ran on this ctx, or gave `failure`: in a transaction it may have ended it,
    /// and outside one it may have begun one, or ended that.
    // @implements TX-1, TX-2, TX-10-3
    pub(crate) fn ran_by_hand(&self, db: Option<&str>, sql: &str, failure: Option<&SqlFailure>) {
        if let Some(slot) = self.pinned {
            if let Some(connection) = slot.borrow_mut().as_mut() {
                connection.ran_by_hand(sql, failure.is_some());
            }
            return;
        }
        use crate::middleware::{commits_first, transaction_control, without_comments, Control};
        let named = db.map(|name| self.with_connection_name(Some(name)));
        let Ok(driver) = named.as_ref().unwrap_or(self).tx_driver() else {
            return;
        };
        let mysql = driver.dialect() == "mysql";
        let mut open = None;
        for statement in crate::sql_render::statements(sql) {
            let sql = &without_comments(statement);
            match transaction_control(sql).filter(|_| failure.is_none()) {
                Some(Control::Begin) => open = Some(true),
                Some(Control::Commit { chain: false } | Control::Rollback { chain: false }) => {
                    open = Some(false);
                }
                // A deadlock undoes the whole transaction
                _ if mysql
                    && (commits_first(sql)
                        || failure.is_some_and(|e| e.db_code().as_deref() == Some("1213"))) =>
                {
                    open = Some(false);
                }
                _ => {}
            }
        }
        let Some(open) = open else { return };
        crate::connection_routing::scope_begun_by_hand(
            crate::connection_routing::pool_key(driver),
            Some(open),
        );
    }

    /// Is this a READ-ONLY-scoped ctx (Phase B / #82 write=tx guard)? A write here is REJECTED
    /// ([`crate::tx_options::write_in_read_only`]) — the explicit-ctx analogue of the TS `withReadOnly`
    /// / v1 `with_writer` read-only marker. Derived via [`ExecutionContext::with_read_only`].
    // @implements RW-3
    pub fn read_only(&self) -> bool {
        self.read_only
    }

    /// Derive a READ-ONLY-scoped ctx (mirror v1 `with_writer` / the TS `withReadOnly`): reads are
    /// allowed, but ANY write that passes the write=tx check (which the write leaves of generated code do) throws
    /// [`crate::tx_options::write_in_read_only`]. Used for a writer-pinned read scope that must never
    /// accidentally mutate.
    // @implements RW-3
    pub fn with_read_only(&self) -> ExecutionContext<'a, 't> {
        ExecutionContext {
            driver: self.driver,
            middleware: self.middleware,
            pinned: self.pinned,
            read_only: true,
            routing: self.routing,
            writer_scope: self.writer_scope.clone(),
            connection: self.connection.clone(),
            outer: self.outer.clone(),
            given: self.given.clone(),
        }
    }

    /// Derive a WRITER-scoped ctx for the default database (Phase C / #88 — mirror v1 `withWriter` / the TS
    /// `withWriter`): every READ of that database this ctx issues routes to its WRITER pool (read-your-writes
    /// without replication lag); the reads of the other databases keep their own routing. Because it ALSO
    /// enters a read-only scope, ANY write that passes the write=tx check is
    /// REJECTED ([`crate::tx_options::write_in_read_only`]). Nested `with_writer` is idempotent. Inside a
    /// transaction the tx-owned connection already wins in `connection_for`, so a `with_writer` there is a
    /// no-op on routing (matches v1). Threaded EXPLICITLY (the approved rust-idiomatic decision — no
    /// task-local; the TS enters an async-local writer scope).
    // @implements RW-3
    pub fn with_writer(&self) -> ExecutionContext<'a, 't> {
        self.with_writer_of(None)
    }

    /// [`ExecutionContext::with_writer`] for the database named `db` (`None` ⇒ the default).
    // @implements RW-3, MDB-1
    pub(crate) fn with_writer_of(&self, db: Option<&str>) -> ExecutionContext<'a, 't> {
        let mut writer_scope = self.writer_scope.clone();
        if !self.in_writer_scope_of(db) {
            writer_scope.push(db.unwrap_or(DEFAULT_CONNECTION).to_string());
        }
        ExecutionContext {
            driver: self.driver,
            middleware: self.middleware,
            pinned: self.pinned,
            // The writer scope is dual (v1's single `writerContext` is BOTH): writer-routing AND
            // read-only (write-reject). `with_read_only`'s half is set here too.
            read_only: true,
            routing: self.routing,
            writer_scope,
            connection: self.connection.clone(),
            outer: self.outer.clone(),
            given: self.given.clone(),
        }
    }

    /// Is this ctx in a [`with_writer`] scope of the default database (its reads route to the writer,
    /// writes rejected)?
    // @implements RW-3
    pub fn in_writer_scope(&self) -> bool {
        self.in_writer_scope_of(None)
    }

    /// Is this ctx in a writer scope of the database named `db` (`None` ⇒ the default)?
    // @implements RW-3, MDB-1
    pub(crate) fn in_writer_scope_of(&self, db: Option<&str>) -> bool {
        let name = db.unwrap_or(DEFAULT_CONNECTION);
        self.writer_scope.iter().any(|n| n == name)
    }

    /// The routing config this ctx carries (Phase C / #88), if any. Absent ⇒ the base single-driver
    /// path.
    // @implements RW-1, RW-2
    pub fn routing(&self) -> Option<&'a RoutingConfig> {
        self.routing
    }

    /// The dialect of the database a statement runs on: the one it names, else the one the pinned
    /// transaction is on, else the primary one. A name that is not registered is refused by
    /// [`ExecutionContext::connection_for`], not here.
    // @implements SQL-1, GEN-6
    pub(crate) fn dialect(&self, intent: &StatementIntent) -> &'static str {
        let named = intent
            .db
            .as_deref()
            .or_else(|| self.pinned.and(self.connection.as_deref()));
        match (named, self.routing) {
            (Some(name), Some(routing)) => routing
                .registry
                .pair_for(Some(name))
                .map_or_else(|_| self.driver.dialect(), |pair| pair.writer.dialect()),
            _ => self.driver.dialect(),
        }
    }

    /// Resolve WHICH connection a statement runs on (§3). Resolution order:
    ///   1. the tx-owned (pinned) connection, for every statement of the tx's own database (Phase A — only the
    ///      ctx holds the pin; a statement naming a DIFFERENT database is rejected there rather than routed);
    ///   2. else, WITH a routing config (Phase C): [`resolve_pool`] selects the pool
    ///      (named-DB → reader/writer split → with_writer);
    ///   3. else (base ctx, no routing): the single primary driver (byte-identical Phase A/B).
    ///
    /// Fallible because named-DB routing loud-fails on an unregistered name (the resolution happens in
    /// the seam, mirroring the TS `connectionFor` throw).
    // @implements RW-1, GEN-6
    fn connection_for<'s>(
        &'s self,
        intent: &StatementIntent,
    ) -> Result<Box<dyn Connection + 's>, SqlFailure> {
        // STEP 1: the tx pin comes first (per-execution ownership — the concurrent-tx fix), for every
        // statement of the tx's own database. A statement that naming a DIFFERENT database is rejected: it cannot be honored — a
        // transaction is ONE connection on ONE database — so it is LOUD rather than silently executed
        // against the transaction's database (#217). The name the tx opened on is this ctx's own
        // ([`ExecutionContext::with_connection_name`], the same field `tx_driver` reads).
        if let Some(slot) = self.pinned {
            let db = intent.db.as_deref();
            let named = db
                .and_then(|_| self.transaction_of(db))
                .map(|(slot, _)| slot);
            if named.is_none() {
                crate::connection_routing::assert_tx_db_agrees(db, self.connection.as_deref())?;
            }
            return Ok(Box::new(TxConnectionRef::new(named.unwrap_or(slot))));
        }
        // No scope of this ctx's driver set is open: SQL runs only inside a request scope.
        let in_scope =
            crate::connection_routing::scope_use(self.scope_identity(), self.keeps_connections());
        if in_scope == crate::connection_routing::ScopeUse::Outside {
            return Err(crate::tx_options::sql_outside_scope_error());
        }
        // STEPS 2-4: routed resolution (named-DB → reader/writer split → with_writer).
        if let Some(routing) = self.routing {
            let pool = resolve_pool(
                intent,
                routing,
                self.in_writer_scope_of(intent.db.as_deref()),
            )?;
            return Ok(self.pool_connection(pool.as_ref(), Some(pool), in_scope));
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
        Ok(self.pool_connection(self.driver, None, in_scope))
    }

    /// The connection a statement on `pool` runs on: the request scope's one connection of that pool when
    /// the scope keeps this ctx's connections, otherwise (a ctx without pool `Arc`s in an undecided scope,
    /// or a request that has ended) a connection of its own for the statement.
    // @implements REQ-2
    fn pool_connection<'s>(
        &self,
        pool: &'s dyn Driver,
        owner: Option<&'s Arc<dyn Driver + Send + Sync>>,
        in_scope: crate::connection_routing::ScopeUse,
    ) -> Box<dyn Connection + 's> {
        if in_scope == crate::connection_routing::ScopeUse::Held {
            Box::new(ScopedConnection {
                driver: pool,
                owner,
                key: crate::connection_routing::pool_key(pool),
            })
        } else {
            Box::new(DriverConnection::new(pool))
        }
    }

    /// Which driver set this ctx runs on: the routing config when it has one, else its single driver.
    /// Ctxs of one set share a request scope's connections; a ctx of another set does not.
    // @implements REQ-2
    pub(crate) fn scope_identity(&self) -> usize {
        self.routing.map_or_else(
            || crate::connection_routing::pool_key(self.driver),
            |r| std::ptr::from_ref(r) as usize,
        )
    }

    /// Whether a request scope keeps this ctx's connections until the scope ends: a routed ctx (its pools'
    /// `Arc`s keep the drivers alive), or one whose driver has a [`Driver::scope_key`]. Any other ctx's
    /// connections are kept only for the `with_ambient_context` that decided the scope.
    // @implements REQ-2
    pub(crate) fn keeps_connections(&self) -> bool {
        self.routing.is_some() || self.driver.scope_key(crate::driver::sealed::Seal).is_some()
    }

    /// Derive a tx-scoped ctx pinning `slot` (every statement of the tx's own database (an unnamed one, or one naming that database) resolves it while this ctx is used). The
    /// derived ctx shares the primary driver + middleware chain + routing; `connection_for` returns the
    /// pinned tx connection instead of the driver. `'x` is the borrow of the slot (shorter than `'a`,
    /// the driver borrow the tx handle inside the slot holds).
    // @implements TX-10
    pub fn with_tx_connection<'x>(&self, slot: &'x TxSlot<'a>) -> ExecutionContext<'a, 'x>
    where
        't: 'x,
    {
        ExecutionContext {
            driver: self.driver,
            middleware: self.middleware,
            pinned: Some(slot),
            // A tx-scoped ctx INHERITS the read-only marker: a `transaction()` opened inside a
            // read-only scope is still read-only (v1 parity — `with_writer` reads never mutate).
            read_only: self.read_only,
            routing: self.routing,
            writer_scope: self.writer_scope.clone(),
            connection: self.connection.clone(),
            outer: self.outer.clone(),
            given: self.given.clone(),
        }
    }
}

// ── A connection the application acquired ─────────────────────────────────────

/// The writer connection of a database, taken by the application for transactions
/// ([`TransactionOptions::connection`](crate::TransactionOptions::connection)) so that connections are taken in the order of
/// the calls. The request scope keeps it.
// @implements TX-7, TX-7-2, FR-033
#[derive(Debug, Clone)]
pub struct AcquiredConnection(Arc<Acquired>);

#[derive(Debug)]
struct Acquired {
    /// The writer pool it is of.
    pool: usize,
    /// Its [`number`](crate::connection_routing::HeldConnection::number); `None` where the scope keeps none.
    number: Option<u64>,
    released: std::sync::atomic::AtomicBool,
}

impl AcquiredConnection {
    /// Take the writer connection of the database `ctx` names for the request scope.
    // @implements TX-7-2, REQ-2
    pub(crate) fn of(ctx: &ExecutionContext) -> Result<Self, SqlFailure> {
        let pool = crate::connection_routing::pool_key(ctx.tx_driver()?);
        if !ctx.in_transaction() {
            // a transaction holds it already
            acquire_tx_connection(ctx, 0)?.release(false)?;
        }
        let number = crate::connection_routing::scope_held_number(pool);
        Ok(AcquiredConnection(Arc::new(Acquired {
            pool,
            number,
            released: false.into(),
        })))
    }

    /// End the use of the connection: it stays with the request scope.
    // @implements TX-7-2
    pub fn release(&self) {
        self.0
            .released
            .store(true, std::sync::atomic::Ordering::Release);
    }

    /// End the use of the connection after a failure of it, once: it is dropped, and what follows in the scope runs on another
    /// one.
    // @implements TX-7-2
    pub fn discard(&self) {
        if !self
            .0
            .released
            .swap(true, std::sync::atomic::Ordering::AcqRel)
        {
            crate::connection_routing::scope_discard(self.0.pool);
        }
    }

    /// Refuse to run a transaction when the scope has another connection by now, or none: this one broke.
    // @implements TX-7
    fn check_held(&self) -> Result<(), SqlFailure> {
        let held = crate::connection_routing::scope_held_number(self.0.pool);
        if self.0.number.is_some() && self.0.number != held {
            let why = "transaction(): the connection given broke";
            return Err(crate::db_model::driver_error(why.into()));
        }
        Ok(())
    }

    /// Refuse a transaction of `ctx` this is no connection for.
    // @implements TX-7, TX-7-1
    fn check(&self, ctx: &ExecutionContext) -> Result<(), SqlFailure> {
        let refused = |why: &str| {
            crate::db_model::driver_error(format!("transaction(): the connection {why}"))
        };
        if ctx.in_transaction() {
            let same = matches!(&ctx.given, Some(given) if Arc::ptr_eq(&given.0, &self.0));
            return (same.then_some(())).ok_or_else(|| {
                refused("option is a different connection from the enclosing transaction's")
            });
        }
        if self.0.released.load(std::sync::atomic::Ordering::Acquire) {
            return Err(refused("given was released"));
        }
        let pool = crate::connection_routing::pool_key(ctx.tx_driver()?);
        if pool != self.0.pool {
            return Err(refused("given is one of another database"));
        }
        Ok(())
    }
}

/// Do two names (`None`: the default) name one database?
// @implements GEN-6
fn same_database(a: Option<&str>, b: Option<&str>) -> bool {
    a.unwrap_or(DEFAULT_CONNECTION) == b.unwrap_or(DEFAULT_CONNECTION)
}

// ── The central seam (§2) — the ONLY place SQL meets a connection ─────────────

/// The erased read/write result a Phase D SQL-level middleware wraps (design §4 D1). The registered
/// SQL hooks are HOMOGENEOUS over the read (`Vec<Value>`) and write ([`RunInfo`]) seams — the rust
/// analogue of the TS generic-`T`-erased-to-`unknown` hook — so ONE registration serves both. The
/// seam boxes its terminal into a `SeamResult`, folds the ambient hooks over it, then unboxes.
// @implements GEN-13
pub enum SeamResult {
    /// The rows a read returned — [`execute`] terminal.
    Rows(Vec<Row>),
    /// A write result (affected summary) — [`run`] terminal.
    Run(RunInfo),
}

/// The params of a statement as a middleware is given them: those the database is sent. Without a middleware the driver
/// alone writes a list as its text.
// @implements GEN-13, SQL-2
fn given_params<'p>(
    ctx: &ExecutionContext,
    params: &'p [Value],
    intent: &StatementIntent,
) -> Cow<'p, [Value]> {
    let listed = params.iter().any(|p| matches!(p, Value::Arr(_)));
    if !listed || (ctx.middleware.is_empty() && crate::middleware::active_sql_hooks().is_empty()) {
        return Cow::Borrowed(params);
    }
    crate::value_codec::sent_params(params, ctx.dialect(intent))
}

/// Central READ seam: ① middleware chain, ② resolve the connection, ③ execute. Every read (primary
/// read node, relation batch, tx-body SELECT/RETURNING) funnels through here. Phase D folds the
/// AMBIENT (per-scope) SQL hooks ([`crate::middleware::wrap_ambient`]) as the OUTER wrapper around the
/// ctx's own chain — empty ambient registry ⇒ byte-identical passthrough (the conformance/livedb
/// runners register none).
// @implements RW-1, GEN-13, MW-4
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
            .wrap_read(s, p, &|s2, p2| {
                conn.execute_read(s2, p2, intent.read.as_ref())
            })
            .map(|rows| SeamResult::Rows(Row::from_wire(rows)))
    };
    match crate::middleware::wrap_ambient(sql, &given_params(ctx, params, intent), &terminal)? {
        SeamResult::Rows(rows) => Ok(Row::into_wire(rows)),
        SeamResult::Run(_) => Err(seam_result_mismatch("execute expected rows")),
    }
}

/// Central WRITE seam: ① middleware chain, ② resolve the connection, ③ run. Every write and every
/// tx-control statement (BEGIN/COMMIT/ROLLBACK on the non-tx driver path) funnels through here. Phase D
/// folds the AMBIENT SQL hooks as the OUTER wrapper (empty ⇒ byte-identical passthrough).
// @implements RW-1, GEN-13, MW-4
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
    match crate::middleware::wrap_ambient(sql, &given_params(ctx, params, intent), &terminal)? {
        SeamResult::Run(info) => Ok(info),
        SeamResult::Rows(_) => Err(seam_result_mismatch("run expected a run summary")),
    }
}

/// A middleware short-circuited a read seam with a write result (or vice versa) — a middleware-body
/// bug (it returned the wrong `SeamResult` variant without calling `next`). Loud, never silent.
// @implements GEN-13
fn seam_result_mismatch(what: &str) -> SqlFailure {
    SqlFailure {
        wrapped: None,
        kind: "middleware_error".into(),
        policy: "fail".into(),
        sqlite_code: None,
        message: format!(
            "scp middleware: a SQL-level hook returned the wrong result variant ({what})"
        ),
    }
}

// ── The per-execution-ownership transaction (§3) — the concurrent-tx fix ──────

/// The body's decision about how to end the transaction — so a body can legitimately ROLLBACK and
/// STILL return a value (the gate short-circuit: a failed gate rolls back but is NOT an error, it
/// returns `committed:false`). An `Err` from the body always rolls back + re-raises regardless.
// @implements TX-10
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
// @implements TX-10
pub fn with_transaction_decided<'a, R>(
    ctx: &ExecutionContext<'a, '_>,
    body: impl FnOnce(&ExecutionContext) -> Result<TxDecision<R>, SqlFailure>,
) -> Result<R, SqlFailure> {
    with_transaction_decided_isolated(ctx, &[], &[], body)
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
// @implements TX-10, TX-10-1, RW-2
pub fn with_transaction_decided_isolated<'a, R>(
    ctx: &ExecutionContext<'a, '_>,
    before_begin: &[String],
    after_begin: &[String],
    body: impl FnOnce(&ExecutionContext) -> Result<TxDecision<R>, SqlFailure>,
) -> Result<R, SqlFailure> {
    let committed = std::cell::Cell::new(false);
    let begin_failed = std::cell::Cell::new(false);
    with_transaction_attempt(
        ctx,
        before_begin,
        after_begin,
        0,
        &committed,
        &begin_failed,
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
// @implements TX-11
fn acquire_tx_connection<'a>(
    ctx: &ExecutionContext<'a, '_>,
    check_attempts: u32,
) -> Result<Box<dyn TxConnection + 'a>, SqlFailure> {
    use crate::connection_routing::{
        pool_key, scope_discard, scope_mark_writer, scope_use, ScopeUse,
    };
    let driver = ctx.tx_driver()?;
    let owner = ctx.tx_pool()?;
    let key = pool_key(driver);
    let in_scope = scope_use(ctx.scope_identity(), ctx.keeps_connections());
    if in_scope == ScopeUse::Outside {
        return Err(crate::tx_options::sql_outside_scope_error());
    }
    let mut attempt: u32 = 0;
    loop {
        attempt += 1;
        // In a request scope the transaction runs on the scope's own connection of this database's
        // writer pool and leaves it there afterwards; the writer is then the database's connection for
        // the rest of the scope.
        if in_scope == ScopeUse::Held {
            if let Some(given) = &ctx.given {
                given.check_held()?;
            }
            scope_mark_writer(key);
            let probe = |c: &mut dyn TxConnection| {
                if check_attempts > 0 {
                    c.execute("SELECT 1", &[]).map(|_| ())
                } else {
                    Ok(())
                }
            };
            match with_held(driver, owner, key, probe) {
                Ok(Some(())) => return Ok(Box::new(ScopedTx { key })),
                Ok(None) => {} // the driver keeps no connection for a scope: an owned one below.
                Err(e) => {
                    scope_discard(key);
                    if check_attempts == 0 || attempt >= check_attempts {
                        return Err(e);
                    }
                    continue;
                }
            }
        }
        let mut tx: Box<dyn TxConnection + 'a> = driver.acquire_tx()?;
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

/// The statements that begin and end a transaction. They pass the middlewares, and what counts is the answer of the
/// connection, not that of a middleware: a transaction whose BEGIN did not reach it does not begin, and one whose COMMIT
/// did not is rolled back. They are not writes of the user, so the write=tx guard does not apply to them.
// @implements MW-1-1, TX-4
struct TxControl<'c, 'a, 't> {
    ctx: &'c ExecutionContext<'a, 't>,
    guard: &'c TxGuard<'a>,
    watch: &'c TxWatch,
    /// The transaction is open on the connection: neither a COMMIT nor a ROLLBACK ran since its BEGIN.
    open: std::cell::Cell<bool>,
    /// Did a middleware pass the last statement on?
    sent: std::cell::Cell<bool>,
    /// SQLite may have rolled the transaction back with a failure: [`TxControl::undo`] asks it.
    sqlite: bool,
}

// @implements MW-1-1, TX-4
impl TxControl<'_, '_, '_> {
    /// Run `sql` on the connection itself. `opens`: is the transaction open once it ran?
    // @implements TX-4
    fn send(&self, sql: &str, params: &[Value], opens: bool) -> Result<RunInfo, SqlFailure> {
        self.sent.set(true);
        let conn = self.ctx.connection_for(&StatementIntent::write())?;
        let answer = conn.run(sql, params)?;
        if self.open.replace(opens) && !opens {
            self.guard.keep();
        }
        Ok(answer)
    }

    /// Send `sql` through the middlewares: did one pass it on? The failure of the connection is returned, whatever a
    /// middleware made of it.
    // @implements MW-1-1
    fn pass(&self, sql: &str, opens: bool) -> Result<bool, SqlFailure> {
        self.sent.set(false);
        let failure = std::cell::RefCell::new(None);
        let terminal = |s: &str, p: &[Value]| -> Result<SeamResult, SqlFailure> {
            self.ctx
                .middleware
                .wrap_write(s, p, &|s2, p2| {
                    let answer = self.send(s2, p2, opens);
                    *failure.borrow_mut() = answer.as_ref().err().cloned();
                    answer
                })
                .map(SeamResult::Run)
        };
        let answer = crate::middleware::wrap_ambient(sql, &[], &terminal)?;
        match (failure.into_inner(), answer) {
            (Some(e), _) => Err(e),
            (None, SeamResult::Run(_)) => Ok(self.sent.get()),
            (None, SeamResult::Rows(_)) => Err(seam_result_mismatch("run expected a run summary")),
        }
    }

    /// The isolation SET and the BEGIN, in their order: MySQL takes the SET before it, PostgreSQL after.
    // @implements MW-1-1, TX-10
    fn begin(&self, before: &[String], after: &[String]) -> Result<(), SqlFailure> {
        let begin = "BEGIN".to_string();
        for sql in before.iter().chain([&begin]).chain(after) {
            if !self.pass(sql, self.open.get() || *sql == begin)? {
                return Err(not_passed_on(sql));
            }
        }
        Ok(())
    }

    /// ROLLBACK no middleware of the application sees: the logger alone reports it.
    // @implements CONF-3, MW-1-1
    fn rollback_unseen(&self) -> Result<(), SqlFailure> {
        crate::middleware::wrap_logger("ROLLBACK", &[], &|s, p| {
            self.send(s, p, false).map(SeamResult::Run)
        })
        .map(|_| ())
    }

    /// COMMIT. The caller undoes a transaction whose COMMIT failed ([`TxControl::undo`]).
    // @implements MW-1-1, TX-4
    fn commit(&self) -> Result<(), SqlFailure> {
        if self.pass("COMMIT", false)? {
            return Ok(());
        }
        let _ = self.rollback_unseen();
        Err(not_passed_on("COMMIT"))
    }

    /// ROLLBACK, when the transaction is open. One no middleware passes on runs on the connection itself, unseen by the
    /// middlewares of the application.
    // @implements MW-1-1, TX-4, TX-13
    fn rollback(&self) -> Result<(), SqlFailure> {
        if !self.open.get() {
            return Ok(());
        }
        let passed = self.pass("ROLLBACK", false).map(|_| ());
        let ended = if self.sent.get() {
            passed
        } else {
            let unseen = self.rollback_unseen();
            passed.and(unseen)
        };
        if self.watch.undone.get() {
            // The server undid the transaction already: there was nothing to roll back
            self.open.set(false);
            self.guard.keep();
            return Ok(());
        }
        ended
    }

    /// End an UNSUCCESSFUL transaction, whether its body returned `Err` or PANICKED: ROLLBACK, best-effort. One that
    /// failed leaves the connection poisoned (⇒ destroyed on release).
    // @implements TX-10, TX-13
    fn undo(&self) {
        // A failure that left the body is not asked what it did. SQLite is: the ROLLBACK of a transaction it rolled back
        // fails, and the connection, which may hold the database, would be dropped.
        if !self.sqlite {
            self.watch.unasked.borrow_mut().take();
        }
        let _ = self.rollback();
    }
}

/// The failure of a transaction whose `sql` a middleware answered in the place of the database.
// @implements MW-1-1
fn not_passed_on(sql: &str) -> SqlFailure {
    let what = if sql == "COMMIT" {
        "The transaction was rolled back, and nothing was saved"
    } else {
        "The transaction did not begin"
    };
    SqlFailure {
        wrapped: None,
        kind: "driver_error".into(),
        policy: "fail".into(),
        sqlite_code: None,
        message: format!("{what}: a middleware did not pass '{sql}' on to the database."),
    }
}

/// [`with_transaction_decided_isolated`] with the acquisition's probe: `check_attempts > 0` is passed by
/// the [`transaction_decided_on`] retry after a connection error ([`acquire_tx_connection`]). `committed` is set when a
/// failure comes after the COMMIT ran: the retry does not run the body again.
// @implements TX-10, TX-4, MW-1-1
fn with_transaction_attempt<'a, R>(
    ctx: &ExecutionContext<'a, '_>,
    before_begin: &[String],
    after_begin: &[String],
    check_attempts: u32,
    committed: &std::cell::Cell<bool>,
    begin_failed: &std::cell::Cell<bool>,
    body: impl FnOnce(&ExecutionContext) -> Result<TxDecision<R>, SqlFailure>,
) -> Result<R, SqlFailure> {
    // A transaction is a scope by itself: outside one it opens one for its duration, inside one it uses
    // the scope's connection.
    let _scope = crate::connection_routing::enter_scope(
        Some(ctx.scope_identity()),
        !ctx.keeps_connections(),
    );
    // Acquire the tx's OWNED connection WITHOUT issuing BEGIN (#93 / owner option A: the tx-control is
    // seam-issued so a registered middleware observes it). The handle borrows the routing/driver (`'a`);
    // the slot holds it for the body AND for the seam-issued BEGIN/COMMIT/ROLLBACK on the SAME conn.
    let dialect = ctx.tx_driver()?.dialect();
    let tx = acquire_tx_connection(ctx, check_attempts)?;
    // In a transaction the application began, BEGIN would commit it (MySQL) or the COMMIT would (PostgreSQL): nothing is sent.
    if crate::connection_routing::scope_begun_by_hand(
        crate::connection_routing::pool_key(ctx.tx_driver()?),
        None,
    ) {
        tx.release(false)?;
        return Err(SqlFailure::driver(
            "cannot start a transaction within a transaction: the application has one open on the connection",
        ));
    }
    // Every statement of the transaction reaches the connection through the watch, which keeps the failure of a statement
    // and refuses the statements after one that ended the whole transaction on the server.
    let watch = std::rc::Rc::new(TxWatch::default());
    let guard = TxGuard::new(Box::new(WatchedTx {
        inner: tx,
        dialect,
        watch: watch.clone(),
    }));
    let tx_ctx = ctx.with_tx_connection(&guard.slot);

    // The isolation prelude + BEGIN. A failure after the BEGIN ran leaves a transaction to end; without a BEGIN the guard
    // releases+destroys the connection (its state after a failed BEGIN is undefined) while the error surfaces (retryable
    // errors retry above).
    let control = TxControl {
        ctx: &tx_ctx,
        guard: &guard,
        watch: &watch,
        open: std::cell::Cell::new(false),
        sent: std::cell::Cell::new(false),
        sqlite: dialect == "sqlite",
    };
    if let Err(e) = control.begin(before_begin, after_begin) {
        begin_failed.set(!control.open.get());
        control.undo();
        return Err(e);
    }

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
            control.undo();
            std::panic::resume_unwind(payload);
        }
    };
    // PostgreSQL answers the COMMIT of a transaction in which a statement failed with a ROLLBACK and no error: it is asked
    // first, on the connection itself (no middleware sees it), and only after a failure.
    let aborted = !watch.ended_by_own.get()
        && matches!(result, Ok(TxDecision::Commit(_)))
        && dialect == "postgres"
        && watch.failure.borrow().is_some()
        && guard
            .slot
            .borrow_mut()
            .as_mut()
            .is_some_and(|c| c.execute("SELECT 1", &[]).is_err());

    if watch.saved.get() {
        committed.set(true);
    }
    if watch.ended_by_own.get() {
        control.open.set(false);
        guard.keep();
    }
    if watch.lost.get() && matches!(result, Ok(TxDecision::Commit(_))) {
        control.undo();
        return Err(watch.rolled_back(true));
    }
    if watch.ended_by_own.get() {
        return result.map(|decision| match decision {
            TxDecision::Commit(r) | TxDecision::Rollback(r) => r,
        });
    }

    // End the tx. The handle itself is released by the guard, once, on the way out: back to the pool when a
    // COMMIT/ROLLBACK that ran on it left it outside the transaction ([`TxGuard::keep`]), else destroyed.
    match result {
        Ok(TxDecision::Commit(r)) => match control.commit() {
            Ok(()) if aborted => Err(watch.rolled_back(true)),
            Ok(()) => Ok(r),
            Err(e) => {
                // COMMIT failed (e.g. a serialization failure surfaced at COMMIT — the 40001 the retry loop must see):
                // ROLLBACK. A middleware can fail after the COMMIT ran.
                committed.set(committed.get() || !control.open.get());
                control.undo();
                Err(e)
            }
        },
        // A legitimate non-error rollback (a gate short-circuit): ROLLBACK, return the value. Nothing is committed. A
        // ROLLBACK failure IS surfaced.
        Ok(TxDecision::Rollback(r)) => control.rollback().map(|()| r),
        Err(e) => {
            control.undo(); // the ROLLBACK outcome does not mask the ORIGINAL error
            Err(e)
        }
    }
}

/// What the transaction knows of the failures of its statements (shared by [`WatchedTx`] and the transaction runtime).
// @implements TX-13
#[derive(Default)]
struct TxWatch {
    /// The failure of a statement of the transaction; PostgreSQL's 25P02 after it only says an earlier one failed.
    failure: std::cell::RefCell<Option<SqlFailure>>,
    /// The last failure, until the next statement asks what it did: never asked for one that leaves the body.
    unasked: std::cell::RefCell<Option<SqlFailure>>,
    /// The server undid the whole transaction: a further statement would be committed by itself.
    undone: std::cell::Cell<bool>,
    /// The body ended the transaction with a COMMIT or a ROLLBACK of its own: a statement runs outside one.
    ended_by_own: std::cell::Cell<bool>,
    /// What the body wrote was saved before its end: it is not run again.
    saved: std::cell::Cell<bool>,
    /// PostgreSQL answers the COMMIT of the body that is sent now with a ROLLBACK and no error.
    losing: std::cell::Cell<bool>,
    /// It did so.
    lost: std::cell::Cell<bool>,
}

// @implements TX-13
impl TxWatch {
    // @implements TX-13
    fn failed(&self, e: &SqlFailure) {
        let mut failure = self.failure.borrow_mut();
        if failure.is_none() || e.db_code().as_deref() != Some("25P02") {
            *failure = Some(e.clone());
        }
        *self.unasked.borrow_mut() = Some(e.clone());
    }

    /// The failure of a transaction of which nothing was saved: `transaction_rolled_back`, whose message carries that
    /// of the statement's failure, so that the transaction is retried when the failure would be. `savepoint`: a
    /// savepoint would have kept the transaction (PostgreSQL).
    // @implements TX-13
    fn rolled_back(&self, savepoint: bool) -> SqlFailure {
        let failure = self.failure.borrow();
        let cause = failure
            .as_ref()
            .map(|e| e.message.clone())
            .unwrap_or_default();
        // The driver's error of the statement's failure: its number decides whether the transaction is retried.
        let wrapped = failure.as_ref().and_then(|e| e.wrapped.clone());
        let way_out = if savepoint {
            "Let that error leave the transaction, or run the statement in a savepoint."
        } else {
            "Let that error leave the transaction."
        };
        SqlFailure {
            wrapped,
            kind: "transaction_rolled_back".into(),
            policy: "fail".into(),
            sqlite_code: None,
            message: format!(
                "The transaction was rolled back: a statement in it failed, and nothing was saved. {way_out} Caused by: {cause}"
            ),
        }
    }
}

/// The tx's owned connection as the transaction's statements reach it: a failed statement is kept in the [`TxWatch`],
/// and once the server undid the transaction with it, every further statement is refused instead of being sent.
// @implements TX-13
struct WatchedTx<'t> {
    inner: Box<dyn TxConnection + 't>,
    dialect: &'static str,
    watch: std::rc::Rc<TxWatch>,
}

// @implements TX-13
impl WatchedTx<'_> {
    /// Before a statement: ask what the last failure did, then refuse the statement when it ended the transaction.
    // @implements TX-13
    fn check(&mut self, sql: &str) -> Result<(), SqlFailure> {
        // Outside a transaction a write is refused
        if self.watch.ended_by_own.get() {
            let sql = crate::middleware::without_comments(sql);
            if !crate::middleware::is_read_only_statement(&sql)
                && crate::middleware::transaction_control(&sql).is_none()
            {
                let words = crate::middleware::sql_words(&sql);
                let word = words
                    .first()
                    .map_or(String::new(), |(w, _, _)| w.to_uppercase());
                return Err(crate::tx_options::write_after_own_end(&word));
            }
        }
        let unasked = self.watch.unasked.borrow_mut().take();
        if let Some(e) = unasked {
            let ended = self.ended(&e);
            self.watch.undone.set(ended);
        }
        if self.watch.undone.get() {
            return Err(self.watch.rolled_back(false));
        }
        if self.dialect == "postgres" && self.watch.failure.borrow().is_some() {
            let sql = crate::middleware::without_comments(sql);
            let commits = matches!(
                crate::middleware::transaction_control(&sql),
                Some(crate::middleware::Control::Commit { .. })
            );
            let losing = commits && self.inner.execute("SELECT 1", &[]).is_err();
            self.watch.losing.set(losing);
        }
        Ok(())
    }

    /// Did the server end the whole transaction with the failure `e`? MySQL does on a deadlock, and on a lock wait
    /// timeout where the server is set to; SQLite on ON CONFLICT ROLLBACK, RAISE(ROLLBACK) and some I/O failures.
    /// PostgreSQL does not: it refuses what follows. Asked on the connection itself, so no middleware sees it.
    // @implements TX-13
    fn ended(&mut self, e: &SqlFailure) -> bool {
        match self.dialect {
            "mysql" if e.db_code().as_deref() == Some("1213") => true,
            "mysql" if e.db_code().as_deref() == Some("1205") => {
                let rows = self
                    .inner
                    .execute("SELECT @@innodb_rollback_on_timeout AS ends", &[]);
                matches!(rows.as_deref(), Ok([WireValue::Row(row), ..])
                    if matches!(row.entries.first(), Some((_, WireValue::Int(1)))))
            }
            // The driver does not tell whether a transaction is open. SQLite refuses a BEGIN inside one.
            "sqlite" => {
                let outside = self.inner.run("BEGIN", &[]).is_ok();
                if outside {
                    let _ = self.inner.run("ROLLBACK", &[]);
                }
                outside
            }
            _ => false,
        }
    }

    // @implements TX-13
    fn noted<T>(&self, result: Result<T, SqlFailure>) -> Result<T, SqlFailure> {
        if let Err(e) = &result {
            self.watch.failed(e);
        }
        result
    }
}

// @implements TX-13
impl TxConnection for WatchedTx<'_> {
    // @implements TX-10, GEN-12, CRUD-4
    fn execute_read(
        &mut self,
        sql: &str,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        self.check(sql)?;
        let result = self.inner.execute_read(sql, params, read);
        self.noted(result)
    }
    // @implements TX-13
    fn execute(&mut self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.check(sql)?;
        let result = self.inner.execute(sql, params);
        self.noted(result)
    }
    // @implements TX-13
    fn run(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        self.check(sql)?;
        let result = self.inner.run(sql, params);
        self.noted(result)
    }
    // @implements TX-1, TX-2, TX-10-4
    fn ran_by_hand(&mut self, sql: &str, failed: bool) {
        let sql = &crate::middleware::without_comments(sql);
        let control = crate::middleware::transaction_control(sql).filter(|_| !failed);
        if let Some(control) = control {
            use crate::middleware::Control::{Commit, Rollback};
            let ends = matches!(control, Commit { chain: false } | Rollback { chain: false });
            self.watch.ended_by_own.set(ends);
        }
        let commits = matches!(control, Some(crate::middleware::Control::Commit { .. }));
        if commits && self.watch.losing.get() {
            self.watch.lost.set(true);
            return;
        }
        let mysql_commits = self.dialect == "mysql" && crate::middleware::commits_first(sql);
        if commits || mysql_commits {
            self.watch.saved.set(true);
        }
    }
    // @implements TX-13
    fn release(self: Box<Self>, poison: bool) -> Result<(), SqlFailure> {
        self.inner.release(poison)
    }
    // @implements TX-13
    fn commit(self: Box<Self>) -> Result<(), SqlFailure> {
        self.inner.commit()
    }
    // @implements TX-13
    fn rollback(self: Box<Self>) -> Result<(), SqlFailure> {
        self.inner.rollback()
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
// @implements TX-4, TX-5
struct TxGuard<'a> {
    /// The slot the tx-scoped ctx pins ([`ExecutionContext::with_tx_connection`]); `None` once released.
    slot: TxSlot<'a>,
    poison: std::cell::Cell<bool>,
}

// @implements TX-4, TX-5
impl<'a> TxGuard<'a> {
    // @implements TX-4, TX-5
    fn new(tx: Box<dyn TxConnection + 'a>) -> Self {
        TxGuard {
            slot: std::cell::RefCell::new(Some(tx)),
            poison: std::cell::Cell::new(true),
        }
    }

    /// The COMMIT/ROLLBACK completed cleanly ⇒ the connection goes back to the POOL on release
    /// instead of being destroyed.
    // @implements TX-4, TX-5
    fn keep(&self) {
        self.poison.set(false);
    }
}

// @implements TX-4, TX-5
impl Drop for TxGuard<'_> {
    // @implements TX-4, TX-5
    fn drop(&mut self) {
        if let Some(tx) = self.slot.get_mut().take() {
            // `release` runs no SQL — the COMMIT/ROLLBACK was already seam-issued. It drops the owned
            // connection (back to the pool, or destroyed when poisoned) inside the driver's runtime
            // ([`crate::livedb`] `MyTx::release`). In a request scope the connection is the scope's own:
            // a clean release leaves it there, a poisoned one destroys it ([`ScopedTx`]).
            let _ = tx.release(self.poison.get());
        }
    }
}

/// The simple form of [`with_transaction_decided`]: `Ok(r)` ⇒ COMMIT + return `r`; `Err` ⇒ ROLLBACK +
/// re-raise. For a body that never legitimately rolls back with a value.
// @implements TX-10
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
///
/// The ctx does not outlive `body`, so a statement on it neither comes after the end nor is unfinished by then:
///
/// ```
/// # use litedbmodel_runtime::internal::{transaction, TxDialect};
/// # use litedbmodel_runtime::{ExecutionContext, SqlFailure, TransactionOptions};
/// fn work(ctx: &ExecutionContext) -> Result<bool, SqlFailure> {
///     transaction(ctx, TxDialect::Postgres, &TransactionOptions::default(), |tx| Ok(tx.in_transaction()))
/// }
/// ```
///
/// ```compile_fail
/// # use litedbmodel_runtime::internal::{transaction, TxDialect};
/// # use litedbmodel_runtime::{ExecutionContext, SqlFailure, TransactionOptions};
/// fn work(ctx: &ExecutionContext) -> Result<bool, SqlFailure> {
///     let kept = std::cell::Cell::new(None);
///     transaction(ctx, TxDialect::Postgres, &TransactionOptions::default(), |tx| Ok(kept.set(Some(tx))))?;
///     Ok(kept.get().is_some_and(|tx: &ExecutionContext| tx.in_transaction()))
/// }
/// ```
// @implements TX-10, TX-10-2, TX-2, TX-3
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
// @implements TX-10, GEN-6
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
// @implements TX-10, TX-1, TX-11
pub fn transaction_decided<'a, R>(
    ctx: &ExecutionContext<'a, '_>,
    dialect: crate::tx_options::Dialect,
    options: &crate::tx_options::TransactionOptions,
    body: impl Fn(&ExecutionContext) -> Result<TxDecision<R>, SqlFailure>,
) -> Result<R, SqlFailure> {
    transaction_decided_on(ctx, ctx.connection.as_deref(), dialect, options, body)
}

/// The named-connection form of [`transaction_decided`] (Phase C / #88): the tx's owned connection is
/// the WRITER of the named `connection` (or the default). Mirrors the TS `withTransactionAsync`'s
/// `connection?` param. Without a routing config `connection` must be `None` ⇒ byte-identical to
/// [`transaction_decided`].
// @implements TX-10, TX-10-1, TX-10-2, TX-1, TX-11, GEN-6
pub fn transaction_decided_on<'a, R>(
    ctx: &ExecutionContext<'a, '_>,
    connection: Option<&str>,
    dialect: crate::tx_options::Dialect,
    options: &crate::tx_options::TransactionOptions,
    body: impl Fn(&ExecutionContext) -> Result<TxDecision<R>, SqlFailure>,
) -> Result<R, SqlFailure> {
    // The named connection lands on the CTX — the ONE channel the acquire reads
    // ([`ExecutionContext::tx_driver`]), so this public argument and the covered plane's
    // `ctx.with_connection_name(...)` are the SAME mechanism rather than two. python's shape
    // (`transaction(..., connection=...)` → `ExecutionContext._connection` → `begin_tx`).
    let mut ctx = ctx.with_connection_name(connection);
    if let Some(given) = &options.connection {
        given.check(&ctx)?;
        ctx.given = Some(given.clone());
    }
    let ctx = &ctx;
    // NESTED-TX JOIN (mirror v1 `TransactionExecutor::transaction` depth+1): already inside a tx on
    // this database ⇒ join it. No new connection, no BEGIN/COMMIT — the inner body is part of the
    // outer physical transaction. Isolation/retry/rollback_only on a nested call are
    // ignored: the outer owns the envelope. A gate `Rollback` here still returns its value (the caller
    // reports `committed:false`) WITHOUT rolling back the outer — the outer decides its own COMMIT/ROLLBACK.
    if ctx.in_transaction() {
        return match body(ctx)? {
            TxDecision::Commit(r) | TxDecision::Rollback(r) => Ok(r),
        };
    }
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
    let mut replaced = false;
    loop {
        attempt += 1;
        let begin_failed = std::cell::Cell::new(false);
        // Set once the body returned a COMMIT decision (a rollback_only tx has no COMMIT stage).
        let commit_stage = std::cell::Cell::new(false);
        let committed = std::cell::Cell::new(false);
        // ONE attempt on a FRESH owned connection (a retry after a connection error thus RECONNECTS),
        // acquired from the named connection's WRITER pool (Phase C) or the single primary driver.
        let outcome = with_transaction_attempt(
            ctx,
            &before_begin,
            &after_begin,
            check_attempts,
            &committed,
            &begin_failed,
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
                // The connection of the request may have broken while it was not used: nothing was sent before a BEGIN that
                // failed, so it is run once more on another one, whatever the retry options are.
                if begin_failed.get()
                    && !replaced
                    && options.connection.is_none()
                    && crate::tx_options::is_connection_error(&e)
                {
                    replaced = true;
                    check_attempts = options.retry_limit.max(2); // the one that broke may be there still
                    attempt -= 1;
                    continue;
                }
                // A connection error at the COMMIT stage may have reached the server after the COMMIT
                // took effect, so re-running the body could write twice: surface it as is (`kind`
                // unchanged). A serialization failure / deadlock at COMMIT did not commit ⇒ retried (#330).
                let commit_connection_error =
                    commit_stage.get() && crate::tx_options::is_connection_error(&e);
                if attempt < retry_limit
                    && !commit_connection_error
                    && !committed.get()
                    && !(options.connection.is_some() && crate::tx_options::is_connection_error(&e))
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
    use crate::cell::WireRow;
    use crate::driver::{forwarding_tx, PreparedStatement, RunInfo as DrvRunInfo};
    use std::cell::RefCell;
    use std::rc::Rc;

    /// One write as a write leaf issues it: the write=tx check, then [`run`].
    fn run_guarded(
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
        // It takes a BEGIN inside a transaction, by which the runtime would ask SQLite whether one is open.
        fn dialect(&self) -> &'static str {
            "postgres"
        }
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
            wrapped: None,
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

    // @verifies RW-1
    #[test]
    fn seam_execute_funnels_to_driver() {
        crate::connection_routing::request_scope(|| {
            let (d, log) = driver(None);
            let ctx = for_driver(&d);
            let rows = execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(*log.borrow(), vec!["SELECT 1".to_string()]);
        });
    }

    // @verifies RW-1
    #[test]
    fn seam_run_funnels_to_driver() {
        crate::connection_routing::request_scope(|| {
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
        });
    }

    // @verifies GEN-13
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

    // @verifies GEN-13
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

    // @verifies TX-10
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

    // @verifies TX-10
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

    // @verifies TX-10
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

    // @verifies TX-10-2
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

    // @verifies TX-9, TX-9-01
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

    // @verifies RW-3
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

    // @verifies TX-9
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

    // @verifies TX-10-2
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

    // @verifies TX-10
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

    // @verifies TX-10, TX-10-01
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

    // @verifies TX-10-1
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
                    wrapped: None,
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
        // It takes a BEGIN inside a transaction, by which the runtime would ask SQLite whether one is open.
        fn dialect(&self) -> &'static str {
            "postgres"
        }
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

    // @verifies TX-10, TX-1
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
    // @verifies TX-1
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
    // @verifies TX-1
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

    // @verifies TX-14, TX-10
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
