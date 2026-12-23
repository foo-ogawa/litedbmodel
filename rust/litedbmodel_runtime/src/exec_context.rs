//! The context a statement runs in, and the transactions.
//!
//! An [`ExecutionContext`] says which database a statement goes to and which transaction it belongs to. Generated code
//! finds its context in the task it runs in ([`with_ambient_context`]); [`transaction`] replaces it for its body.

use crate::connection_routing::{
    assert_routable_named_db, assert_tx_db_agrees, effective_connection, resolve_pool,
    RoutingConfig, StickyMark,
};
use crate::driver::{Driver, Lease, RunInfo};
use crate::errors::SqlFailure;
use crate::middleware::{self, Next};
use crate::rt::Param;
use crate::tx_options::{self, Dialect, TransactionOptions};
use crate::wire::WireValue;
use behavior_contracts::Value;
use std::error::Error;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::{Mutex, MutexGuard};

/// Where a statement goes: whether it writes, and the named connection it asks for.
#[derive(Debug, Clone, Default)]
pub struct StatementIntent {
    pub write: bool,
    pub db: Option<String>,
}
impl StatementIntent {
    pub fn read() -> Self {
        StatementIntent::default()
    }
    pub fn write() -> Self {
        StatementIntent {
            write: true,
            db: None,
        }
    }
}

/// Which database, and which transaction. A clone is the same context, and costs two reference counts.
#[derive(Clone)]
pub struct ExecutionContext {
    inner: Arc<Inner>,
    tx: Option<Arc<TxSlot>>,
}
#[derive(Clone)]
struct Inner {
    driver: Arc<dyn Driver>,
    routing: Option<Arc<RoutingConfig>>,
    read_only: bool,
    in_writer_scope: bool,
    connection: Option<Arc<str>>,
    sticky: StickyMark,
}
/// An open transaction: its connection, whose lock makes its statements run one at a time, and the database it is on.
struct TxSlot {
    lease: Mutex<Option<Lease>>,
    ended: AtomicBool,
    driver: Arc<dyn Driver>,
    connection: Option<Arc<str>>,
    /// The one around it, on another database.
    outer: Option<Arc<TxSlot>>,
}

impl TxSlot {
    /// Waits for the statement that runs. Mostly there is none, and nothing to wait for.
    async fn lock(&self) -> MutexGuard<'_, Option<Lease>> {
        match self.lease.try_lock() {
            Ok(free) => free,
            Err(_) => self.lease.lock().await,
        }
    }
    /// Runs the COMMIT or the ROLLBACK on the connection that is held. A statement that waits for it is refused then, not run
    /// after the end.
    async fn end(
        &self,
        held: &mut Option<Lease>,
        sql: &str,
        commit: bool,
    ) -> Result<(), SqlFailure> {
        self.ended.store(true, Ordering::SeqCst);
        match held {
            Some(lease) => lease.end(sql, commit).await,
            None => Err(over()),
        }
    }
}

/// The connection of a transaction, for one statement.
pub(crate) struct Held<'a> {
    slot: &'a TxSlot,
    lease: Option<MutexGuard<'a, Option<Lease>>>, // None only while it is dropped
}
impl Drop for Held<'_> {
    fn drop(&mut self) {
        self.lease = None;
        // The transaction was given up while this statement ran: nobody else is left to close its connection. This is looked at
        // after the lock is released, and `Scope` tries the lock after it has set `ended`, so that one of the two does it.
        if self.slot.ended.load(Ordering::SeqCst) {
            if let Ok(mut lease) = self.slot.lease.try_lock() {
                drop(lease.take_if(|lease| !lease.is_free()));
            }
        }
    }
}

/// A context on one driver.
pub fn for_driver(driver: Arc<dyn Driver>) -> ExecutionContext {
    let inner = Inner {
        driver,
        routing: None,
        read_only: false,
        in_writer_scope: false,
        connection: None,
        sticky: StickyMark::default(),
    };
    ExecutionContext {
        inner: Arc::new(inner),
        tx: None,
    }
}
/// A context on the readers and writers of `routing`. **Make one per request**: after a transaction commits, the reads
/// of its context and of its clones go to the writer for a while, and only theirs.
pub fn for_routing(routing: Arc<RoutingConfig>) -> Result<ExecutionContext, SqlFailure> {
    let driver = routing.registry.pair_for(None)?.writer.clone();
    Ok(for_driver(driver).with(|c| c.routing = Some(routing)))
}

const SINGLE_DRIVER: &str = "a single-driver (non-routed) execution context";

impl ExecutionContext {
    fn with(&self, change: impl FnOnce(&mut Inner)) -> Self {
        let mut inner = Inner::clone(&self.inner);
        change(&mut inner);
        ExecutionContext {
            inner: Arc::new(inner),
            tx: self.tx.clone(),
        }
    }
    pub fn driver(&self) -> &dyn Driver {
        &*self.inner.driver
    }
    pub fn routing(&self) -> Option<&RoutingConfig> {
        self.inner.routing.as_deref()
    }
    pub fn in_transaction(&self) -> bool {
        let open = |tx: &Arc<TxSlot>| !tx.ended.load(Ordering::Acquire);
        self.tx.as_ref().is_some_and(open)
    }
    /// Fails when the transaction of this context has ended.
    pub(crate) fn check_not_over(&self) -> Result<(), SqlFailure> {
        match &self.tx {
            Some(tx) if tx.ended.load(Ordering::Acquire) => Err(over()),
            _ => Ok(()),
        }
    }
    pub fn read_only(&self) -> bool {
        self.inner.read_only
    }
    pub fn in_writer_scope(&self) -> bool {
        self.inner.in_writer_scope
    }
    /// The named connection a transaction of this context runs on; `None` is the default one.
    pub fn with_connection_name(&self, name: Option<&str>) -> Self {
        self.with(|c| c.connection = name.map(Arc::from))
    }
    /// The same context, in which generated writes fail.
    pub fn with_read_only(&self) -> Self {
        self.with(|c| c.read_only = true)
    }
    /// The same context, whose reads go to the writer, and in which generated writes fail.
    // @implements FR-507
    pub fn with_writer(&self) -> Self {
        self.with(|c| (c.read_only, c.in_writer_scope) = (true, true))
    }
    /// Sends the reads of this context to the writer for the configured time, as a commit does.
    pub fn mark_sticky(&self) {
        if let Some(routing) = &self.inner.routing {
            routing.sticky.mark(&self.inner.sticky);
        }
    }

    fn pool(&self, intent: &StatementIntent) -> Result<&dyn Driver, SqlFailure> {
        match &self.inner.routing {
            Some(routing) => Ok(&**resolve_pool(
                intent,
                routing,
                self.inner.in_writer_scope,
                &self.inner.sticky,
            )?),
            None => {
                assert_routable_named_db(intent.db.as_deref(), SINGLE_DRIVER)?;
                Ok(&*self.inner.driver)
            }
        }
    }
    /// The database that the writes of `connection` go to, and its transactions run on.
    fn writer(&self, connection: Option<&str>) -> Result<&Arc<dyn Driver>, SqlFailure> {
        match &self.inner.routing {
            Some(routing) => Ok(&routing.registry.pair_for(connection)?.writer),
            None => Ok(&self.inner.driver),
        }
    }
    /// This context, inside the transaction that the running task has open on the database `connection`, if there is one:
    /// a function that holds a context of its own takes part in the transaction of its caller.
    fn joined(&self, connection: Option<&str>) -> ExecutionContext {
        let here = |open: &&Arc<TxSlot>| {
            self.names(connection, open)
                && self
                    .writer(connection)
                    .is_ok_and(|driver| std::ptr::addr_eq(&**driver, &*open.driver))
        };
        let open = || {
            let find = |open: &Arc<TxSlot>| {
                std::iter::successors(Some(open), |open| open.outer.as_ref())
                    .find(here)
                    .cloned()
            };
            OPEN.try_with(find).ok().flatten()
        };
        ExecutionContext {
            inner: self.inner.clone(),
            tx: self.tx.clone().or_else(open),
        }
    }
    /// This context where a transaction of it begins. The transaction that the context comes with is the one it joins, except
    /// that a context of another name belongs to another database.
    fn where_it_begins(&self) -> ExecutionContext {
        let connection = self.inner.connection.as_deref();
        match &self.tx {
            Some(tx) if !self.names(connection, tx) => ExecutionContext {
                inner: self.inner.clone(),
                tx: None,
            }
            .joined(connection),
            _ => self.joined(connection),
        }
    }
    /// Whether `connection` is the name of the database `open` runs on. On a single driver every name is that of the one
    /// database.
    fn names(&self, connection: Option<&str>, open: &TxSlot) -> bool {
        self.inner.routing.is_none()
            || effective_connection(connection) == effective_connection(open.connection.as_deref())
    }
    /// The dialect of the database a statement goes to.
    pub(crate) fn dialect(&self, intent: &StatementIntent) -> &'static str {
        match &self.tx {
            Some(tx) => tx.driver.dialect(),
            None => self.pool(intent).unwrap_or(&*self.inner.driver).dialect(),
        }
    }
    /// The connection of one statement. Inside a transaction it waits until the statement before it is done.
    pub(crate) async fn checkout(
        &self,
        intent: &StatementIntent,
    ) -> Result<Checkout<'_>, SqlFailure> {
        let Some(tx) = &self.tx else {
            return Ok(Checkout::Own(Lease::open(self.pool(intent)?).await?));
        };
        assert_tx_db_agrees(intent.db.as_deref(), tx.connection.as_deref())?;
        let held = Held {
            slot: tx,
            lease: Some(tx.lock().await),
        };
        if tx.ended.load(Ordering::Acquire) {
            return Err(over());
        }
        Ok(Checkout::Tx(held))
    }
}
fn over() -> SqlFailure {
    SqlFailure { kind: "transaction_closed".into(), ..SqlFailure::new("Query issued after the transaction function settled. Await every query started inside transaction() before returning.") }
}

pub(crate) enum Checkout<'a> {
    Own(Lease),
    Tx(Held<'a>),
}
impl Checkout<'_> {
    pub(crate) fn lease(&mut self) -> Result<&mut Lease, SqlFailure> {
        match self {
            Checkout::Own(lease) => Ok(lease),
            Checkout::Tx(held) => held
                .lease
                .as_mut()
                .and_then(|lease| lease.as_mut())
                .ok_or_else(over),
        }
    }
    async fn end(&mut self, sql: &str, commit: bool) -> Result<(), SqlFailure> {
        match self {
            Checkout::Tx(Held {
                slot,
                lease: Some(lease),
            }) => slot.end(lease, sql, commit).await,
            _ => Err(over()),
        }
    }
    /// Gives the connection back after the statement has succeeded; the one of a transaction stays with it.
    pub(crate) async fn finish(self) -> Result<(), SqlFailure> {
        match self {
            Checkout::Own(lease) => lease.finish().await,
            Checkout::Tx(_) => Ok(()),
        }
    }
}

// ── Statements of your own ───────────────────────────────────────────────────

/// What a SQL middleware sees as a statement's result.
pub enum SeamResult {
    Rows(Vec<WireValue>),
    Run(RunInfo),
}

/// What a statement is run for.
#[derive(Clone, Copy)]
pub(crate) enum Call {
    Rows,
    Run,
    /// The COMMIT, or the ROLLBACK, of the transaction.
    End {
        commit: bool,
    },
}

/// Runs a statement that returns rows.
pub async fn execute(
    ctx: &ExecutionContext,
    sql: &str,
    params: &[Value],
    intent: &StatementIntent,
) -> Result<Vec<WireValue>, SqlFailure> {
    match through_middleware(ctx, sql, params, intent, Call::Rows).await? {
        SeamResult::Rows(rows) => Ok(rows),
        SeamResult::Run(_) => Err(wrong_result("rows")),
    }
}
/// Runs a statement that returns none.
pub async fn run(
    ctx: &ExecutionContext,
    sql: &str,
    params: &[Value],
    intent: &StatementIntent,
) -> Result<RunInfo, SqlFailure> {
    match through_middleware(ctx, sql, params, intent, Call::Run).await? {
        SeamResult::Run(info) => Ok(info),
        SeamResult::Rows(_) => Err(wrong_result("a run summary")),
    }
}
async fn through_middleware(
    ctx: &ExecutionContext,
    sql: &str,
    params: &[Value],
    intent: &StatementIntent,
    call: Call,
) -> Result<SeamResult, SqlFailure> {
    let ctx = &ctx.joined(intent.db.as_deref());
    let hooks = middleware::active_sql_hooks();
    Next {
        hooks: &hooks,
        ctx,
        intent,
        call,
    }
    .run(sql, params)
    .await
}
/// The innermost step of the middleware: the database.
pub(crate) async fn on_connection(
    ctx: &ExecutionContext,
    sql: &str,
    params: &[Value],
    intent: &StatementIntent,
    call: Call,
) -> Result<SeamResult, SqlFailure> {
    let params: Vec<&dyn Param> = params.iter().map(|p| p as &dyn Param).collect();
    let mut conn = ctx.checkout(intent).await?;
    let out = match call {
        Call::Rows => SeamResult::Rows(conn.lease()?.rows(sql, &params, false).await?.into_wire()?),
        Call::Run => SeamResult::Run(conn.lease()?.run(sql, &params, false).await?),
        Call::End { commit } => {
            conn.end(sql, commit).await?;
            SeamResult::Run(RunInfo {
                changes: 0,
                last_insert_rowid: 0,
            })
        }
    };
    conn.finish().await?;
    Ok(out)
}
fn wrong_result(expected: &str) -> SqlFailure {
    SqlFailure { kind: "middleware_error".into(), ..SqlFailure::new(format!("a SQL middleware returned another kind of result than the statement's: expected {expected}")) }
}

// ── The context of the running task ──────────────────────────────────────────

tokio::task_local! {
    static AMBIENT: ExecutionContext;
    /// The transaction the task has open. Unlike `AMBIENT` it stays when the task goes on with another context.
    static OPEN: Arc<TxSlot>;
}
/// Runs `future` with `ctx` as the context of the generated code in it, also of the parts that run concurrently. A
/// task started with `tokio::spawn` does not inherit it.
pub fn with_ambient_context<F: Future>(
    ctx: &ExecutionContext,
    future: F,
) -> impl Future<Output = F::Output> + use<F> {
    AMBIENT.scope(ctx.clone(), future)
}
/// The context of the generated code, for a statement on the database `connection`.
pub(crate) fn current_context(connection: Option<&str>) -> Result<ExecutionContext, SqlFailure> {
    AMBIENT.try_with(|ctx| ctx.joined(connection)).map_err(|_| {
        SqlFailure::new("no execution context: call generated functions inside with_ambient_context, transaction or blocking::run (a task started with tokio::spawn does not inherit it)")
    })
}

// ── Transactions ─────────────────────────────────────────────────────────────

/// The error of a transaction's body: any type that a [`SqlFailure`] converts into, and that lends itself as an
/// `Error`. [`SqlFailure`], [`crate::BehaviorError`], `Box<dyn Error + Send + Sync>` and `anyhow::Error` are such types.
/// One of your own needs three conversions:
///
/// ```text
/// use litedbmodel_runtime::{BehaviorError, SqlFailure};
/// use std::{error::Error, fmt};
///
/// #[derive(Debug)]
/// enum AppError { EmailTaken, Database(Box<dyn Error + Send + Sync>) }
///
/// impl From<SqlFailure> for AppError { // the failures of the transaction itself
///     fn from(e: SqlFailure) -> Self { AppError::Database(e.into()) }
/// }
/// impl From<BehaviorError> for AppError { // those of generated functions, for `?`
///     fn from(e: BehaviorError) -> Self { AppError::Database(e.into()) }
/// }
/// impl AsRef<dyn Error + Send + Sync> for AppError {
///     fn as_ref(&self) -> &(dyn Error + Send + Sync + 'static) { self }
/// }
///
/// impl fmt::Display for AppError {
///     fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
///         f.write_str(match self { AppError::EmailTaken => "the address is taken", AppError::Database(_) => "database error" })
///     }
/// }
/// impl Error for AppError {
///     fn source(&self) -> Option<&(dyn Error + 'static)> {
///         match self { AppError::EmailTaken => None, AppError::Database(e) => Some(&**e) }
///     }
/// }
/// ```
///
/// `source()` has to lead to the original error: that error decides whether the transaction is retried, and is the one
/// [`crate::sql_failure_of`] finds. An error that hides it is never retried. `#[error(transparent)]` of `thiserror`
/// skips the wrapped error itself, so that `sql_failure_of` does not find a `SqlFailure` wrapped in it; use
/// `#[error("…")]` with `#[from]` or `#[source]` where you need its kind.
pub trait TxError: From<SqlFailure> + AsRef<dyn Error + Send + Sync> {}
impl<E: From<SqlFailure> + AsRef<dyn Error + Send + Sync>> TxError for E {}

impl AsRef<dyn Error + Send + Sync> for SqlFailure {
    fn as_ref(&self) -> &(dyn Error + Send + Sync + 'static) {
        self
    }
}
impl AsRef<dyn Error + Send + Sync> for crate::BehaviorError {
    fn as_ref(&self) -> &(dyn Error + Send + Sync + 'static) {
        self
    }
}
impl From<SqlFailure> for crate::BehaviorError {
    fn from(e: SqlFailure) -> Self {
        let mut error = crate::BehaviorError::new("SQL_FAILURE", e.message.clone());
        error.cause = Some(Arc::new(e));
        error
    }
}

/// How the body of [`transaction_decided`] ends its transaction.
pub enum TxDecision<R> {
    Commit(R),
    Rollback(R),
}

/// Runs `body` in one transaction: `Ok` commits, `Err` rolls back.
///
/// ```text
/// let id = transaction(&ctx, dialect, &TransactionOptions::default(), |_| async {
///     createUser(email.clone(), name.clone()).await?;
///     Ok(findUser(email.clone()).await?.map(|u| u.id))
/// }).await?;
/// ```
///
/// Generated code in `body` joins the transaction by itself; the argument is its context, for statements of your own.
/// When the task already has a transaction open on this database, `body` joins it, whichever context it is called with.
/// A deadlock, a serialization failure or a broken connection runs
/// `body` again from the start, on a fresh connection. When the future is dropped before it is done, or `body`
/// panics, the connection is closed, and the server rolls back.
// @implements FR-304
pub async fn transaction<R, E: TxError, Fut: Future<Output = Result<R, E>>>(
    ctx: &ExecutionContext,
    dialect: Dialect,
    options: &TransactionOptions,
    body: impl Fn(ExecutionContext) -> Fut,
) -> Result<R, E> {
    transaction_decided(ctx, dialect, options, |tx| {
        let out = body(tx);
        async { out.await.map(TxDecision::Commit) }
    })
    .await
}

/// [`transaction`], whose body also decides whether an `Ok` commits.
// @implements FR-303, FR-405
pub async fn transaction_decided<R, E: TxError, Fut: Future<Output = Result<TxDecision<R>, E>>>(
    ctx: &ExecutionContext,
    dialect: Dialect,
    options: &TransactionOptions,
    body: impl Fn(ExecutionContext) -> Fut,
) -> Result<R, E> {
    let ctx = &ctx.where_it_begins();
    if ctx.in_transaction() {
        let (TxDecision::Commit(r) | TxDecision::Rollback(r)) =
            with_ambient_context(ctx, body(ctx.clone())).await?;
        return Ok(r);
    }
    let prelude = tx_options::isolation_prelude(dialect, options.isolation)?;
    let attempts = if options.retry_on_error {
        options.retry_limit.max(1)
    } else {
        1
    };
    let mut probes = 0; // after a broken connection, only one that has answered `SELECT 1` is used
    let mut attempt = 0;
    loop {
        attempt += 1;
        let mut committing = false;
        let e = match attempt_once(ctx, &prelude, options, probes, &mut committing, &body).await {
            Ok(r) => return Ok(r),
            Err(e) => e,
        };
        let broken = tx_options::is_connection_error(e.as_ref());
        // Whether a COMMIT whose answer never came took effect is not known: running the body again could write twice.
        if attempt >= attempts
            || (committing && broken)
            || !tx_options::is_retryable_tx_error(e.as_ref())
        {
            return Err(e);
        }
        probes = if broken { attempts } else { 0 };
        pause(options.retry_duration_ms.saturating_mul(1 << (attempt - 1))).await;
    }
}
/// Sleeps without tokio's clock, which a SQLite-only build does not have. It happens only between two attempts.
async fn pause(millis: u64) {
    let sleep = move || std::thread::sleep(std::time::Duration::from_millis(millis));
    match tokio::runtime::Handle::try_current() {
        Ok(tokio) => drop(tokio.spawn_blocking(sleep).await),
        Err(_) => sleep(),
    }
}

/// Ends the transaction when it is dropped, however that happens, and drops the connection if it is still there.
struct Scope(Arc<TxSlot>);
impl Drop for Scope {
    fn drop(&mut self) {
        self.0.ended.store(true, Ordering::SeqCst);
        if let Ok(mut lease) = self.0.lease.try_lock() {
            lease.take();
        } // else a statement on another task still runs: it closes the connection when it is over ([`Held`])
    }
}

async fn attempt_once<R, E: TxError, Fut: Future<Output = Result<TxDecision<R>, E>>>(
    ctx: &ExecutionContext,
    (before_begin, after_begin): &(Vec<String>, Vec<String>),
    options: &TransactionOptions,
    probes: u32,
    committing: &mut bool,
    body: &impl Fn(ExecutionContext) -> Fut,
) -> Result<R, E> {
    let driver = ctx.writer(ctx.inner.connection.as_deref())?;
    let mut lease = open_probed(&**driver, probes).await?;
    lease.pin();
    let begin = || {
        let before = before_begin.iter().map(String::as_str);
        before
            .chain(["BEGIN"])
            .chain(after_begin.iter().map(String::as_str))
    };
    // What a middleware watches goes the way of every statement; else BEGIN runs while nobody shares the connection yet,
    // and COMMIT under the lock that takes it back.
    let watched = middleware::any_sql_hook();
    if !watched {
        for sql in begin() {
            lease.control(sql).await?;
        }
    }
    let slot = Arc::new(TxSlot {
        lease: Mutex::new(Some(lease)),
        ended: AtomicBool::new(false),
        driver: driver.clone(),
        connection: ctx.inner.connection.clone(),
        outer: OPEN.try_with(Arc::clone).ok(),
    });
    let scope = Scope(slot.clone());
    let tx = ExecutionContext {
        inner: ctx.inner.clone(),
        tx: Some(slot.clone()),
    };
    if watched {
        for sql in begin() {
            run(&tx, sql, &[], &StatementIntent::write()).await?;
        }
    }
    let decided = OPEN
        .scope(
            slot,
            with_ambient_context(&tx, async { body(tx.clone()).await }),
        )
        .await;
    let (sql, out) = match decided {
        Ok(TxDecision::Commit(r)) if !options.rollback_only => ("COMMIT", Ok(r)),
        Ok(TxDecision::Commit(r) | TxDecision::Rollback(r)) => ("ROLLBACK", Ok(r)),
        Err(e) => ("ROLLBACK", Err(e)),
    };
    *committing = sql == "COMMIT";
    let mut ended = Ok(());
    let watched = middleware::any_sql_hook();
    if watched {
        let call = Call::End {
            commit: *committing,
        };
        ended = through_middleware(&tx, sql, &[], &StatementIntent::write(), call)
            .await
            .map(|_| ());
    }
    let slot = &scope.0;
    let mut held = slot.lock().await;
    if !watched {
        ended = slot.end(&mut held, sql, *committing).await;
    }
    // Also when a middleware did not run the statement.
    slot.ended.store(true, Ordering::SeqCst);
    // Only a connection whose transaction is known to be over goes back; else the server ends it with the connection. A
    // failure to put its session settings back closes it, and changes nothing about the transaction.
    let lease = held.take().filter(Lease::is_free);
    drop(held);
    if let Some(lease) = lease {
        let _ = lease.finish().await;
    }
    if ended.is_ok() && *committing && options.use_writer_after_transaction {
        ctx.mark_sticky();
    }
    let out = out?; // the failure of the body comes before the one of its ROLLBACK
    ended?;
    Ok(out)
}
async fn open_probed(driver: &dyn Driver, probes: u32) -> Result<Lease, SqlFailure> {
    let mut tried = 0;
    loop {
        tried += 1;
        let mut lease = Lease::open(driver).await?;
        if probes == 0 {
            return Ok(lease);
        }
        lease.pin(); // one that does not answer is closed
        match lease.rows("SELECT 1", &[], false).await {
            Ok(_) => return Ok(lease),
            Err(e) if tried >= probes => return Err(e),
            Err(_) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection_routing::test_support::{
        postgres_stub, recording_stub, sql_stub, SeamLog,
    };
    use crate::connection_routing::{
        ConnectionConfig, ConnectionRegistry, ManualClock, ReaderWriterPools, StickyOptions,
        WriterStickyClock,
    };
    use crate::driver::ConfiguredDriver;
    use crate::rt;
    use crate::tx_options::IsolationLevel;
    use std::sync::atomic::AtomicU32;

    const SQLITE: Dialect = Dialect::Sqlite;
    static OPTIONS: TransactionOptions = TransactionOptions {
        isolation: None,
        retry_on_error: true,
        retry_limit: 3,
        retry_duration_ms: 0,
        rollback_only: false,
        use_writer_after_transaction: true,
    };
    fn take(log: &SeamLog) -> Vec<String> {
        std::mem::take(&mut *log.lock().unwrap())
    }
    async fn write(ctx: &ExecutionContext, sql: &str) -> Result<(), SqlFailure> {
        run(ctx, sql, &[], &StatementIntent::write())
            .await
            .map(|_| ())
    }
    fn stubbed(fails: &[(&str, &str)]) -> (ExecutionContext, SeamLog) {
        let log = SeamLog::default();
        (for_driver(sql_stub(&log, fails)), log)
    }

    #[tokio::test]
    async fn a_statement_reaches_the_driver() {
        let (ctx, log) = stubbed(&[]);
        execute(&ctx, "SELECT 1", &[], &StatementIntent::read())
            .await
            .unwrap();
        assert_eq!(
            run(&ctx, "INSERT 1", &[], &StatementIntent::write())
                .await
                .unwrap()
                .changes,
            1
        );
        assert_eq!(take(&log), ["SELECT 1", "INSERT 1"]);
    }

    #[tokio::test]
    async fn ok_commits_and_err_rolls_back() {
        let (ctx, log) = stubbed(&[("BAD", "no")]);
        assert!(!ctx.in_transaction());
        let out = transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
            assert!(tx.in_transaction());
            write(&tx, "INSERT 1").await?;
            Ok::<_, SqlFailure>(7)
        });
        assert_eq!(out.await.unwrap(), 7);
        assert_eq!(take(&log), ["BEGIN", "INSERT 1", "COMMIT"]);
        let failed = transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
            write(&tx, "INSERT 1").await?;
            write(&tx, "BAD").await
        });
        assert_eq!(failed.await.unwrap_err().message, "no");
        assert_eq!(take(&log), ["BEGIN", "INSERT 1", "BAD", "ROLLBACK"]);
    }

    #[tokio::test]
    async fn a_body_may_roll_back_and_return_a_value() {
        let (ctx, log) = stubbed(&[]);
        let out = transaction_decided(&ctx, SQLITE, &OPTIONS, |tx| async move {
            write(&tx, "INSERT 1").await?;
            Ok::<_, SqlFailure>(TxDecision::Rollback("gated"))
        });
        assert_eq!(out.await.unwrap(), "gated");
        assert_eq!(take(&log), ["BEGIN", "INSERT 1", "ROLLBACK"]);
        let dry = TransactionOptions {
            rollback_only: true,
            ..OPTIONS
        };
        assert_eq!(
            transaction(&ctx, SQLITE, &dry, |tx| async move {
                write(&tx, "INSERT 1").await.map(|()| 1)
            })
            .await
            .unwrap(),
            1
        );
        assert_eq!(take(&log), ["BEGIN", "INSERT 1", "ROLLBACK"]);
    }

    #[tokio::test]
    async fn an_inner_transaction_joins_the_outer_one() {
        let (ctx, log) = stubbed(&[]);
        let nested = transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
            write(&tx, "INSERT a").await?;
            transaction(
                &tx,
                SQLITE,
                &TransactionOptions::default(),
                |inner| async move { write(&inner, "INSERT b").await },
            )
            .await
        });
        nested.await.unwrap();
        assert_eq!(take(&log), ["BEGIN", "INSERT a", "INSERT b", "COMMIT"]);
    }

    #[tokio::test]
    async fn the_isolation_level_is_set_where_each_database_takes_it() {
        let (ctx, log) = stubbed(&[]);
        let level = TransactionOptions {
            isolation: Some(IsolationLevel::Serializable),
            ..OPTIONS
        };
        let nothing = |_| async { Ok::<_, SqlFailure>(()) };
        transaction(&ctx, Dialect::Postgres, &level, nothing)
            .await
            .unwrap();
        assert_eq!(
            take(&log),
            [
                "BEGIN",
                "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
                "COMMIT"
            ]
        );
        transaction(&ctx, Dialect::Mysql, &level, nothing)
            .await
            .unwrap();
        assert_eq!(
            take(&log),
            [
                "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
                "BEGIN",
                "COMMIT"
            ]
        );
        assert!(transaction(&ctx, SQLITE, &level, nothing).await.is_err());
        assert!(take(&log).is_empty());
    }

    // ── A generated write needs a transaction ──

    #[tokio::test]
    async fn a_generated_write_needs_a_transaction() {
        let (ctx, log) = stubbed(&[]);
        let kind = |r: Result<RunInfo, rt::Failure>| {
            r.map(|_| ())
                .map_err(|e| crate::sql_failure_of(&e).unwrap().kind.clone())
        };
        let insert = || rt::run("INSERT 1", &rt::WRITE, &[]);
        assert_eq!(
            kind(with_ambient_context(&ctx, insert()).await),
            Err("write_outside_transaction".into())
        );
        let returning = rt::query(
            "INSERT 1 RETURNING id",
            &rt::WRITE,
            &["id"],
            &[],
            |_| Ok(()),
        );
        assert!(with_ambient_context(&ctx, returning).await.is_err());
        assert_eq!(
            kind(with_ambient_context(&ctx.with_read_only(), insert()).await),
            Err("write_in_read_only_context".into())
        );
        assert!(take(&log).is_empty(), "nothing reached the database");
        transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
            assert_eq!(
                kind(with_ambient_context(&tx.with_read_only(), insert()).await),
                Err("write_in_read_only_context".into())
            );
            assert_eq!(kind(insert().await), Ok(()));
            Ok::<_, SqlFailure>(())
        })
        .await
        .unwrap();
        assert_eq!(take(&log), ["BEGIN", "INSERT 1", "COMMIT"]);
    }

    #[tokio::test]
    async fn a_context_is_of_no_use_after_its_transaction() {
        let (ctx, log) = stubbed(&[]);
        let leaked = transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
            Ok::<_, SqlFailure>(tx)
        })
        .await
        .unwrap();
        take(&log);
        assert!(write(&leaked, "INSERT 1")
            .await
            .unwrap_err()
            .message
            .contains("after the transaction function settled"));
        // The same for generated code, whatever the statement is.
        for options in [rt::READ, rt::WRITE] {
            for leaked in [leaked.clone(), leaked.with_read_only()] {
                let query = rt::query("INSERT 1", &options, &["a"], &[], |_| Ok(()));
                let e = with_ambient_context(&leaked, query).await.err().unwrap();
                assert_eq!(
                    crate::sql_failure_of(&e).unwrap().kind,
                    "transaction_closed"
                );
            }
        }
        assert!(!leaked.in_transaction());
        assert!(take(&log).is_empty());
    }

    // ── Trying again ──

    #[tokio::test]
    async fn a_deadlock_runs_the_body_again() {
        let (ctx, log) = stubbed(&[("UPDATE", "deadlock detected")]);
        let runs = AtomicU32::new(0);
        let r = transaction(&ctx, SQLITE, &OPTIONS, |tx| {
            runs.fetch_add(1, Ordering::Relaxed);
            async move { write(&tx, "UPDATE").await }
        });
        r.await.unwrap();
        assert_eq!(runs.load(Ordering::Relaxed), 2);
        assert_eq!(
            take(&log),
            ["BEGIN", "UPDATE", "ROLLBACK", "BEGIN", "UPDATE", "COMMIT"]
        );
    }

    #[tokio::test]
    async fn a_broken_connection_is_replaced_by_one_that_answers() {
        let (ctx, log) = stubbed(&[
            ("UPDATE", "connection closed"),
            ("ROLLBACK", "connection closed"),
            ("SELECT 1", "connection closed"),
        ]);
        transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
            write(&tx, "UPDATE").await
        })
        .await
        .unwrap();
        assert_eq!(
            take(&log),
            [
                "BEGIN", "UPDATE", "ROLLBACK", "[closed]", "SELECT 1", "[closed]", "SELECT 1",
                "BEGIN", "UPDATE", "COMMIT"
            ]
        );
    }

    #[tokio::test]
    async fn a_commit_without_an_answer_is_not_tried_again() {
        let (ctx, log) = stubbed(&[("COMMIT", "connection closed")]);
        assert!(transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
            write(&tx, "INSERT").await
        })
        .await
        .is_err());
        assert_eq!(take(&log), ["BEGIN", "INSERT", "COMMIT", "[closed]"]);
        // A COMMIT that the server refused did not take effect.
        let (ctx, log) = stubbed(&[("COMMIT", "could not serialize access")]);
        transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
            write(&tx, "INSERT").await
        })
        .await
        .unwrap();
        assert_eq!(
            take(&log),
            ["BEGIN", "INSERT", "COMMIT", "[closed]", "BEGIN", "INSERT", "COMMIT"]
        );
    }

    #[tokio::test]
    async fn other_failures_and_the_limit_end_it() {
        let (ctx, log) = stubbed(&[("INSERT", "duplicate key")]);
        assert!(transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
            write(&tx, "INSERT").await
        })
        .await
        .is_err());
        assert_eq!(take(&log), ["BEGIN", "INSERT", "ROLLBACK"]);
        let always = [("UPDATE", "deadlock detected"); 9];
        let (ctx, log) = stubbed(&always);
        assert!(transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
            write(&tx, "UPDATE").await
        })
        .await
        .is_err());
        assert_eq!(take(&log).iter().filter(|s| *s == "UPDATE").count(), 3);
        let once = TransactionOptions {
            retry_on_error: false,
            ..OPTIONS
        };
        assert!(transaction(&ctx, SQLITE, &once, |tx| async move {
            write(&tx, "UPDATE").await
        })
        .await
        .is_err());
        assert_eq!(take(&log).iter().filter(|s| *s == "UPDATE").count(), 1);
    }

    #[tokio::test]
    async fn a_failing_rollback_does_not_hide_the_failure_of_the_body() {
        let (ctx, log) = stubbed(&[("BAD", "the body's"), ("ROLLBACK", "the rollback's")]);
        let e = transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
            write(&tx, "BAD").await
        })
        .await
        .unwrap_err();
        assert_eq!(e.message, "the body's");
        assert_eq!(take(&log), ["BEGIN", "BAD", "ROLLBACK", "[closed]"]);
    }

    #[tokio::test]
    async fn an_error_type_of_the_application_ends_a_transaction() {
        let (ctx, log) = stubbed(&[]);
        type Boxed = Box<dyn Error + Send + Sync>;
        let r: Result<(), Boxed> = transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
            write(&tx, "INSERT").await?;
            Err("the application's".into())
        })
        .await;
        assert_eq!(r.unwrap_err().to_string(), "the application's");
        assert_eq!(take(&log), ["BEGIN", "INSERT", "ROLLBACK"]);
    }

    // ── Giving up half way ──

    #[tokio::test]
    async fn a_dropped_transaction_closes_its_connection() {
        let (ctx, log) = stubbed(&[]);
        let body = |tx: ExecutionContext| async move {
            write(&tx, "INSERT").await?;
            std::future::pending::<Result<(), SqlFailure>>().await
        };
        let started = tokio::time::timeout(
            std::time::Duration::from_millis(5),
            transaction(&ctx, SQLITE, &OPTIONS, body),
        )
        .await;
        assert!(started.is_err());
        assert_eq!(take(&log), ["BEGIN", "INSERT", "[closed]"]);
        let panics = tokio::spawn(async move {
            transaction(&ctx, SQLITE, &OPTIONS, |_| async {
                if true {
                    panic!("body")
                }
                Ok::<_, SqlFailure>(())
            })
            .await
        });
        assert!(panics.await.is_err());
        assert_eq!(take(&log), ["BEGIN", "[closed]"]);
    }

    #[tokio::test]
    async fn the_statements_of_one_transaction_run_one_at_a_time() {
        let (ctx, log) = stubbed(&[]);
        let both = transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
            tokio::try_join!(write(&tx, "A"), write(&tx, "B")).map(|_| ())
        });
        both.await.unwrap();
        assert_eq!(take(&log), ["BEGIN", "A", "B", "COMMIT"]);
    }

    // ── One statement of a transaction fails, or is given up, and the body goes on ──

    const LOST: &str = "transaction_rolled_back";

    #[tokio::test]
    async fn a_failure_the_body_keeps_to_itself() {
        let caught = |tx: ExecutionContext| async move {
            write(&tx, "INSERT 1").await?;
            assert!(write(&tx, "BAD").await.is_err());
            Ok::<_, SqlFailure>(())
        };
        // One statement was undone, and the rest is kept.
        let (ctx, log) = stubbed(&[("BAD", "duplicate key")]);
        transaction(&ctx, SQLITE, &OPTIONS, caught).await.unwrap();
        assert_eq!(take(&log), ["BEGIN", "INSERT 1", "BAD", "COMMIT"]);

        // PostgreSQL undoes everything, and answers the COMMIT as if it had not.
        let postgres = Dialect::Postgres;
        let aborted = [("BAD", "duplicate key"), ("SELECT 1", "aborted")];
        let ctx = for_driver(postgres_stub(&log, &aborted));
        let e = transaction(&ctx, postgres, &OPTIONS, caught)
            .await
            .unwrap_err();
        assert_eq!(e.kind, LOST);
        assert_eq!(e.source().unwrap().to_string(), "aborted");
        assert_eq!(
            take(&log),
            ["BEGIN", "INSERT 1", "BAD", "SELECT 1", "COMMIT"],
            "the connection goes back, and the body does not run again"
        );
        // Unless the body went back to a savepoint: then the connection still takes statements.
        let ctx = for_driver(postgres_stub(&log, &[("BAD", "duplicate key")]));
        transaction(&ctx, postgres, &OPTIONS, caught).await.unwrap();
        assert_eq!(
            take(&log),
            ["BEGIN", "INSERT 1", "BAD", "SELECT 1", "COMMIT"]
        );
        // Without a failure nothing is asked.
        let ctx = for_driver(postgres_stub(&log, &[]));
        transaction(&ctx, postgres, &OPTIONS, |tx| async move {
            write(&tx, "INSERT 1").await
        })
        .await
        .unwrap();
        assert_eq!(take(&log), ["BEGIN", "INSERT 1", "COMMIT"]);
    }

    #[tokio::test]
    async fn a_transaction_that_sqlite_rolled_back() {
        type Outcome = Result<(), SqlFailure>;
        async fn insert(tx: ExecutionContext, generated: bool, sql: &str) -> Outcome {
            if !generated {
                return write(&tx, sql).await;
            }
            let done = rt::run(sql, &rt::WRITE, &[]).await.map(|_| ());
            done.map_err(|e| crate::sql_failure_of(&e).unwrap().clone())
        }
        for generated in [false, true] {
            let ctx = for_driver(Arc::new(crate::SqliteDriver::in_memory(&[]).unwrap()));
            write(&ctx, "CREATE TABLE t (a UNIQUE)").await.unwrap();
            let rows = || async {
                let intent = StatementIntent::read();
                let all = execute(&ctx, "SELECT a FROM t", &[], &intent);
                all.await.unwrap().len()
            };
            let lost = |e: SqlFailure| {
                assert_eq!(e.kind, LOST);
                let cause = e.source().unwrap().downcast_ref::<SqlFailure>().unwrap();
                assert_eq!(cause.constraint, Some(crate::ConstraintKind::Unique));
            };
            let out = transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
                insert(tx.clone(), generated, "INSERT INTO t VALUES (1)").await?;
                let twice = "INSERT OR ROLLBACK INTO t VALUES (1)";
                assert!(insert(tx.clone(), generated, twice).await.is_err());
                let next = insert(tx, generated, "INSERT INTO t VALUES (2)").await;
                lost(next.unwrap_err()); // it would have been committed alone
                Ok::<_, SqlFailure>(())
            });
            lost(out.await.unwrap_err());
            assert_eq!(rows().await, 0);
            // The body passes the failure on: the same, and it is that failure which comes out.
            let out = transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
                insert(tx.clone(), generated, "INSERT INTO t VALUES (1)").await?;
                insert(tx, generated, "INSERT OR ROLLBACK INTO t VALUES (1)").await
            });
            assert_eq!(out.await.unwrap_err().kind, "constraint_violation");
            assert_eq!(rows().await, 0);
            // A failure that undoes its statement alone may be caught; and the connection is as good as before.
            transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
                insert(tx.clone(), generated, "INSERT INTO t VALUES (1)").await?;
                let twice = insert(tx, generated, "INSERT INTO t VALUES (1)").await;
                assert!(twice.is_err());
                Ok::<_, SqlFailure>(())
            })
            .await
            .unwrap();
            assert_eq!(rows().await, 1);
        }
    }

    #[tokio::test]
    async fn a_statement_that_is_given_up() {
        let (ctx, log) = stubbed(&[]);
        let soon = std::time::Duration::from_millis(5);
        let given_up = |tx: ExecutionContext| async move {
            assert!(tokio::time::timeout(soon, write(&tx, "WAIT"))
                .await
                .is_err());
        };
        // What the connection answers next is not known: nothing more is sent on it.
        let e = transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
            given_up(tx.clone()).await;
            write(&tx, "INSERT").await
        });
        assert_eq!(e.await.unwrap_err().kind, LOST);
        assert_eq!(take(&log), ["BEGIN", "WAIT", "[closed]"]);
        let e = transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
            given_up(tx).await;
            Ok::<_, SqlFailure>(())
        });
        assert_eq!(e.await.unwrap_err().kind, LOST);
        assert_eq!(take(&log), ["BEGIN", "WAIT", "[closed]"]);
        // One that was to be rolled back is.
        transaction_decided(&ctx, SQLITE, &OPTIONS, |tx| async move {
            given_up(tx).await;
            Ok::<_, SqlFailure>(TxDecision::Rollback(()))
        })
        .await
        .unwrap();
        assert_eq!(take(&log), ["BEGIN", "WAIT", "[closed]"]);
    }

    /// The whole transaction is given up while another task still runs a statement of it, and keeps the context.
    #[tokio::test]
    async fn a_transaction_that_is_given_up_beside_a_statement() {
        let (ctx, log) = stubbed(&[]);
        let task = std::sync::Mutex::new(None);
        let whole = transaction(&ctx, SQLITE, &OPTIONS, |tx| {
            *task.lock().unwrap() = Some(tokio::spawn(async move {
                write(&tx, "SLOW").await.unwrap();
                tx
            }));
            std::future::pending::<Result<(), SqlFailure>>()
        });
        let soon = std::time::Duration::from_millis(5);
        assert!(tokio::time::timeout(soon, whole).await.is_err());
        let task = task.lock().unwrap().take().unwrap();
        let kept = task.await.unwrap();
        assert_eq!(
            take(&log),
            ["BEGIN", "SLOW", "[closed]"],
            "while the context is kept"
        );
        assert_eq!(
            write(&kept, "LATE").await.unwrap_err().kind,
            "transaction_closed"
        );
        assert!(take(&log).is_empty());
    }

    struct Pass;
    impl middleware::SqlHook for Pass {
        async fn wrap(
            &self,
            sql: &str,
            params: &[Value],
            next: Next<'_>,
        ) -> Result<SeamResult, SqlFailure> {
            let out = next.run(sql, params).await;
            tokio::task::yield_now().await; // as one that writes a log does
            out
        }
    }
    struct NoCommit;
    impl middleware::SqlHook for NoCommit {
        async fn wrap(
            &self,
            sql: &str,
            params: &[Value],
            next: Next<'_>,
        ) -> Result<SeamResult, SqlFailure> {
            match sql {
                "COMMIT" => Ok(SeamResult::Run(RunInfo {
                    changes: 0,
                    last_insert_rowid: 0,
                })),
                _ => next.run(sql, params).await,
            }
        }
    }

    /// A task that the body has started writes while the COMMIT runs: neither inside the transaction nor after it.
    #[tokio::test]
    async fn nothing_runs_after_the_end() {
        for (hooked, refused) in [(false, false), (false, true), (true, false), (true, true)] {
            let fails: &[(&str, &str)] = if refused {
                &[("COMMIT", "deferred")]
            } else {
                &[]
            };
            let (ctx, log) = stubbed(fails);
            let late = std::sync::Mutex::new(None);
            let run = async {
                if hooked {
                    middleware::use_middleware(&middleware::create_middleware(
                        Some(Pass),
                        None::<fn()>,
                    ));
                }
                transaction(&ctx, SQLITE, &OPTIONS, |tx| {
                    let log = log.clone();
                    let task = tokio::spawn(async move {
                        while !log.lock().unwrap().iter().any(|sql| sql == "COMMIT") {
                            tokio::task::yield_now().await;
                        }
                        write(&tx, "LATE").await
                    });
                    *late.lock().unwrap() = Some(task);
                    async { Ok::<_, SqlFailure>(()) }
                })
                .await
            };
            let out = middleware::with_middleware_scope(run).await;
            assert_eq!(out.is_err(), refused, "{hooked}");
            let task = late.lock().unwrap().take().unwrap();
            assert_eq!(
                task.await.unwrap().unwrap_err().kind,
                "transaction_closed",
                "{hooked} {refused}"
            );
            let end: &[&str] = if refused {
                &["BEGIN", "COMMIT", "[closed]"]
            } else {
                &["BEGIN", "COMMIT"]
            };
            assert_eq!(take(&log), end, "{hooked} {refused}");
        }
    }

    #[tokio::test]
    async fn a_middleware_that_does_not_run_the_commit() {
        let (ctx, log) = stubbed(&[]);
        middleware::with_middleware_scope(async {
            middleware::use_middleware(&middleware::create_middleware(
                Some(NoCommit),
                None::<fn()>,
            ));
            transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
                write(&tx, "INSERT").await
            })
            .await
        })
        .await
        .unwrap();
        assert_eq!(
            take(&log),
            ["BEGIN", "INSERT", "[closed]"],
            "nobody gets the connection with the transaction open"
        );
    }

    // ── A failure of the body's own ──

    #[tokio::test]
    async fn a_failure_that_is_not_of_the_database_is_not_tried_again() {
        let begins = |log: &SeamLog| take(log).iter().filter(|sql| *sql == "BEGIN").count();
        let (ctx, log) = stubbed(&[]);
        for own in [
            || anyhow::Error::from(std::io::Error::from(std::io::ErrorKind::NotFound)),
            || anyhow::anyhow!("the mail server: connection closed"),
        ] {
            let out = transaction(
                &ctx,
                SQLITE,
                &OPTIONS,
                |_| async move { Err::<(), _>(own()) },
            );
            assert!(out.await.is_err());
            assert_eq!(begins(&log), 1);
        }
        // The same behind a statement is a broken connection.
        let runs = AtomicU32::new(0);
        transaction(&ctx, SQLITE, &OPTIONS, |_| {
            let first = runs.fetch_add(1, Ordering::Relaxed) == 0;
            async move {
                match first {
                    true => {
                        let reset = std::io::Error::from(std::io::ErrorKind::ConnectionReset);
                        Err(anyhow::Error::new(SqlFailure::from_driver("", reset)).context("x"))
                    }
                    false => Ok(()),
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(begins(&log), 2);
    }

    // ── A transaction on another database, from within one ──

    #[tokio::test]
    async fn the_name_of_the_context_decides_where_an_inner_transaction_runs() {
        let log = SeamLog::default();
        let single = |label| ReaderWriterPools::single(recording_stub(label, &log));
        let registry = ConnectionRegistry::from_default(single("A"))
            .add("b", single("B"))
            .build()
            .unwrap();
        let ctx = for_routing(Arc::new(RoutingConfig {
            registry,
            sticky: WriterStickyClock::disabled(),
        }))
        .unwrap();
        transaction(&ctx, SQLITE, &OPTIONS, |tx| async move {
            let b = tx.with_connection_name(Some("b"));
            transaction(&b, SQLITE, &OPTIONS, |inner| async move {
                write(&inner, "INSERT").await?;
                // Back on the first one, whose transaction is still open.
                let a = inner.with_connection_name(None);
                transaction(&a, SQLITE, &OPTIONS, |a| async move {
                    write(&a, "INSERT").await
                })
                .await
            })
            .await?;
            transaction(&tx, SQLITE, &OPTIONS, |same| async move {
                write(&same, "INSERT").await
            })
            .await
        })
        .await
        .unwrap();
        assert_eq!(
            take(&log),
            [
                "A:checkout",
                "A:run",
                "B:checkout",
                "B:run",
                "B:run",
                "A:run",
                "B:run",
                "A:run",
                "A:run"
            ]
        );
        // With one database there is no other to go to: a second transaction would wait for this one for ever.
        let one = for_driver(Arc::new(crate::SqliteDriver::in_memory(&[]).unwrap()));
        let inner = transaction(&one, SQLITE, &OPTIONS, |tx| async move {
            let named = tx.with_connection_name(Some("b"));
            transaction(&named, SQLITE, &OPTIONS, |tx| async move {
                write(&tx, "CREATE TABLE t (a)").await
            })
            .await
        });
        tokio::time::timeout(std::time::Duration::from_secs(5), inner)
            .await
            .expect("it waits for itself")
            .unwrap();
    }

    // ── Routing and session settings ──

    #[tokio::test]
    async fn statements_are_routed() {
        let log = SeamLog::default();
        let pair =
            |r, w| ReaderWriterPools::split(recording_stub(r, &log), recording_stub(w, &log));
        let clock = Arc::new(ManualClock::new(0));
        let registry = ConnectionRegistry::from_default(pair("R", "W"))
            .add("log", pair("LR", "LW"))
            .build()
            .unwrap();
        let routing = Arc::new(RoutingConfig {
            registry,
            sticky: WriterStickyClock::new(StickyOptions {
                clock: clock.clone(),
                ..Default::default()
            }),
        });
        let ctx = for_routing(routing.clone()).unwrap();
        let read = |ctx: &ExecutionContext| {
            let ctx = ctx.clone();
            async move {
                execute(&ctx, "SELECT", &[], &StatementIntent::read())
                    .await
                    .map(|_| ())
            }
        };
        read(&ctx).await.unwrap();
        write(&ctx, "INSERT").await.unwrap();
        read(&ctx.with_writer()).await.unwrap();
        execute(
            &ctx,
            "SELECT",
            &[],
            &StatementIntent {
                write: false,
                db: Some("log".into()),
            },
        )
        .await
        .unwrap();
        assert_eq!(take(&log), ["R:all", "W:run", "W:all", "LR:all"]);
        transaction(&ctx, SQLITE, &OPTIONS, |tx| async move { read(&tx).await })
            .await
            .unwrap();
        assert_eq!(take(&log), ["W:checkout", "W:run", "W:all", "W:run"]);
        // After the commit its request reads from the writer, for a while; another one does not.
        read(&ctx).await.unwrap();
        read(&for_routing(routing).unwrap()).await.unwrap();
        clock.advance(5000);
        read(&ctx).await.unwrap();
        assert_eq!(take(&log), ["W:all", "R:all", "R:all"]);
        transaction(
            &ctx.with_connection_name(Some("log")),
            SQLITE,
            &OPTIONS,
            |tx| async move { read(&tx).await },
        )
        .await
        .unwrap();
        assert_eq!(take(&log), ["LW:checkout", "LW:run", "LW:all", "LW:run"]);
        // A generated statement takes the same way.
        let unmarked = TransactionOptions {
            use_writer_after_transaction: false,
            ..OPTIONS
        };
        let generated = transaction(&ctx, SQLITE, &unmarked, |_| async {
            rt::run("DELETE", &rt::WRITE, &[])
                .await
                .map(|_| ())
                .map_err(|e| SqlFailure::new(e.to_string()))
        });
        generated.await.unwrap();
        clock.advance(5000);
        let select = rt::query(
            "SELECT",
            &rt::Options {
                write: false,
                db: Some("log"),
            },
            &["a"],
            &[],
            |_| Ok(()),
        );
        with_ambient_context(&ctx, select).await.unwrap().unwrap();
        assert_eq!(
            take(&log),
            ["W:checkout", "W:run", "W:run", "W:run", "LR:all"]
        );
    }

    /// A statement that names a database runs on that one, or fails: never on another.
    #[tokio::test]
    async fn a_statement_that_names_a_database() {
        let log = SeamLog::default();
        let single = |label| ReaderWriterPools::single(recording_stub(label, &log));
        let registry = ConnectionRegistry::from_default(ReaderWriterPools::split(
            recording_stub("R", &log),
            recording_stub("W", &log),
        ))
        .add("b", single("B"))
        .build()
        .unwrap();
        let ctx = for_routing(Arc::new(RoutingConfig {
            registry,
            sticky: WriterStickyClock::disabled(),
        }))
        .unwrap();
        async fn read(ctx: &ExecutionContext, db: Option<&'static str>) -> Result<(), String> {
            let options = rt::Options { write: false, db };
            let rows = rt::query("SELECT", &options, &["a"], &[], |_| Ok(()));
            let done = with_ambient_context(ctx, rows).await;
            done.map(|_| ()).map_err(|e| e.to_string())
        }
        let says = |out: Result<(), String>, what: &str| {
            let text = out.unwrap_err();
            assert!(text.contains(what), "{text}");
        };
        let named = ctx.with_connection_name(Some("b"));
        transaction(&named, SQLITE, &OPTIONS, |tx| async move {
            for tx in [tx.with_read_only(), tx.with_writer(), tx] {
                read(&tx, Some("b")).await.unwrap();
                read(&tx, None).await.unwrap();
                says(
                    read(&tx, Some("default")).await,
                    "transaction opened on 'b'",
                );
                says(read(&tx, Some("nobody")).await, "names connection 'nobody'");
            }
            Ok::<_, SqlFailure>(())
        })
        .await
        .unwrap();
        let all = ["B:all"; 6];
        let whole = [&["B:checkout", "B:run"][..], &all, &["B:run"]].concat();
        assert_eq!(take(&log), whole);

        // A write that returns rows is a write: it runs on the writer.
        transaction(&ctx, SQLITE, &OPTIONS, |_| async {
            let insert = rt::query("INSERT … RETURNING a", &rt::WRITE, &["a"], &[], |_| Ok(()));
            insert
                .await
                .map(|_| ())
                .map_err(|_| SqlFailure::new("insert"))
        })
        .await
        .unwrap();
        assert_eq!(take(&log), ["W:checkout", "W:run", "W:all", "W:run"]);

        // One database, which has no other name.
        let (one, log) = stubbed(&[]);
        says(read(&one, Some("b")).await, "names connection 'b'");
        transaction(&one, SQLITE, &OPTIONS, |tx| async move {
            says(read(&tx, Some("b")).await, "names connection 'b'");
            Ok::<_, SqlFailure>(())
        })
        .await
        .unwrap();
        assert_eq!(take(&log), ["BEGIN", "COMMIT"]);
    }

    #[tokio::test]
    async fn session_settings_are_undone_or_the_connection_is_closed() {
        let log = SeamLog::default();
        let config = ConnectionConfig {
            query_timeout: Some(5),
            ..Default::default()
        }
        .resolve();
        let ctx = for_driver(Arc::new(ConfiguredDriver::new(
            sql_stub(&log, &[("BAD", "no")]),
            &config,
        )));
        write(&ctx, "A").await.unwrap();
        assert_eq!(
            take(&log),
            ["SET statement_timeout = 5", "A", "RESET statement_timeout"]
        );
        assert!(write(&ctx, "BAD").await.is_err());
        assert_eq!(take(&log), ["SET statement_timeout = 5", "BAD", "[closed]"]);
        transaction(
            &ctx,
            SQLITE,
            &OPTIONS,
            |tx| async move { write(&tx, "A").await },
        )
        .await
        .unwrap();
        assert_eq!(
            take(&log),
            [
                "SET statement_timeout = 5",
                "BEGIN",
                "A",
                "COMMIT",
                "RESET statement_timeout"
            ]
        );
    }

    #[tokio::test]
    async fn generated_code_without_a_context_says_what_to_do() {
        let e = rt::run("INSERT", &rt::WRITE, &[]).await.unwrap_err();
        assert!(e.to_string().contains("with_ambient_context"));
        let (ctx, _) = stubbed(&[]);
        let spawned = with_ambient_context(&ctx, async {
            tokio::spawn(rt::query("SELECT", &rt::READ, &[], &[], |_| Ok(())))
                .await
                .unwrap()
        });
        assert!(
            spawned.await.is_err(),
            "a spawned task does not inherit the context"
        );
    }

    #[test]
    fn everything_can_move_between_threads() {
        fn send<T: Send>(_: T) {}
        let (ctx, _) = stubbed(&[]);
        let name = String::new();
        send(ctx.clone());
        send(with_ambient_context(
            &ctx,
            rt::query_opt("SELECT", &rt::READ, &[], &[&name], |_| Ok(())),
        ));
        send(transaction(&ctx, SQLITE, &OPTIONS, |_| async {
            rt::run("INSERT", &rt::WRITE, &[&name])
                .await
                .map_err(|e| SqlFailure::new(e.to_string()))?;
            Ok::<_, SqlFailure>(())
        }));
    }

    /// An error of an application, whose text says nothing of the one it wraps.
    #[derive(Debug)]
    struct Wrapped(SqlFailure);
    impl std::fmt::Display for Wrapped {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("the order could not be placed")
        }
    }
    impl Error for Wrapped {
        fn source(&self) -> Option<&(dyn Error + 'static)> {
            Some(&self.0)
        }
    }
    impl From<SqlFailure> for Wrapped {
        fn from(e: SqlFailure) -> Self {
            Wrapped(e)
        }
    }
    impl AsRef<dyn Error + Send + Sync> for Wrapped {
        fn as_ref(&self) -> &(dyn Error + Send + Sync + 'static) {
            self
        }
    }

    #[tokio::test]
    async fn a_wrapped_failure_is_retried_like_the_bare_one() {
        async fn retried<E: TxError>(text: &str, wrap: impl Fn(SqlFailure) -> E) {
            let (ctx, log) = stubbed(&[("W", text)]);
            let out = transaction(&ctx, SQLITE, &OPTIONS, |tx| {
                let wrap = &wrap;
                async move { write(&tx, "W").await.map_err(wrap) }
            });
            assert!(out.await.is_ok(), "{text}");
            let begins = take(&log).iter().filter(|sql| *sql == "BEGIN").count();
            assert_eq!(begins, 2, "{}: {text}", std::any::type_name::<E>());
        }
        for text in ["connection closed", "deadlock detected"] {
            retried(text, |e| e).await;
            retried(text, |e| anyhow::Error::new(e).context("placing the order")).await;
            retried(text, Wrapped).await;
        }
    }

    // ── A context that its caller's transaction does not come with ──

    #[tokio::test]
    async fn the_contexts_of_the_same_database_join_the_open_transaction() {
        let (ctx, log) = stubbed(&[]);
        let out = transaction(&ctx, SQLITE, &OPTIONS, |_| async {
            // A function that holds `ctx`, and knows nothing of its caller's transaction.
            transaction(&ctx, SQLITE, &OPTIONS, |_| async {
                rt::run("INSERT 1", &rt::WRITE, &[])
                    .await
                    .map(|_| ())
                    .map_err(|_| SqlFailure::new("1"))
            })
            .await?;
            with_ambient_context(&ctx, rt::run("INSERT 2", &rt::WRITE, &[]))
                .await
                .map_err(|_| SqlFailure::new("2"))?;
            write(&ctx, "INSERT 3").await?;
            // One that is started as a task of its own is not part of it.
            tokio::spawn({
                let ctx = ctx.clone();
                async move { write(&ctx, "LOG").await }
            })
            .await
            .unwrap()?;
            Err::<(), _>(SqlFailure::new("undo"))
        });
        assert_eq!(out.await.unwrap_err().message, "undo");
        assert_eq!(
            take(&log),
            ["BEGIN", "INSERT 1", "INSERT 2", "INSERT 3", "LOG", "ROLLBACK"]
        );
        write(&ctx, "after").await.unwrap();
        assert_eq!(take(&log), ["after"]);
        // A narrower scope stays one.
        let refused = transaction(&ctx, SQLITE, &OPTIONS, |_| async {
            with_ambient_context(&ctx.with_read_only(), rt::run("INSERT", &rt::WRITE, &[]))
                .await
                .map(|_| ())
                .map_err(|e| crate::sql_failure_of(&e).unwrap().clone())
        });
        assert_eq!(
            refused.await.unwrap_err().kind,
            "write_in_read_only_context"
        );
    }

    #[tokio::test]
    async fn another_database_has_a_transaction_of_its_own() {
        let ((a, a_log), (b, b_log)) = (stubbed(&[]), stubbed(&[]));
        let out = transaction(&a, SQLITE, &OPTIONS, |_| async {
            transaction(&b, SQLITE, &OPTIONS, |_| async {
                write(&a, "A").await?; // the outer one is still open
                write(&b, "B").await
            })
            .await?;
            Err::<(), _>(SqlFailure::new("undo"))
        });
        assert!(out.await.is_err());
        assert_eq!(take(&a_log), ["BEGIN", "A", "ROLLBACK"]);
        assert_eq!(take(&b_log), ["BEGIN", "B", "COMMIT"]);
        // So does another named connection of one routing; a context made for the same routing joins.
        let log = SeamLog::default();
        let pools = |name: &'static str| ReaderWriterPools::single(recording_stub(name, &log));
        let registry = ConnectionRegistry::from_default(pools("main"))
            .add("log", pools("log"))
            .build()
            .unwrap();
        let routing = Arc::new(RoutingConfig {
            registry,
            sticky: WriterStickyClock::disabled(),
        });
        let of = |name| {
            for_routing(routing.clone())
                .unwrap()
                .with_connection_name(name)
        };
        transaction(&of(None), SQLITE, &OPTIONS, |_| async {
            transaction(&of(Some("log")), SQLITE, &OPTIONS, |_| async {
                rt::run("INSERT", &rt::WRITE, &[])
                    .await
                    .map(|_| ())
                    .map_err(|_| SqlFailure::new("log"))
            })
            .await?;
            transaction(&of(None), SQLITE, &OPTIONS, |_| async {
                rt::run("INSERT", &rt::WRITE, &[])
                    .await
                    .map(|_| ())
                    .map_err(|_| SqlFailure::new("main"))
            })
            .await
        })
        .await
        .unwrap();
        assert_eq!(
            take(&log),
            [
                "main:checkout",
                "main:run",
                "log:checkout",
                "log:run",
                "log:run",
                "log:run",
                "main:run",
                "main:run"
            ]
        );
    }
}
