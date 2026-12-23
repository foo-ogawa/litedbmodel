//! Which database a statement goes to: named connections, a reader and a writer for each, the time a request reads
//! from the writer after it has committed, and the settings of a connection.
//!
//! For each statement, in this order ([`resolve_pool`]):
//!
//! 1. inside a transaction, the transaction's connection; a statement that names another database fails
//!    ([`assert_tx_db_agrees`]);
//! 2. the pair of the connection it names, or the default one; an unknown name fails;
//! 3. a write: the writer. A read inside `with_writer`, or soon after its request committed: the writer too;
//! 4. any other read: the reader.

use std::collections::BTreeMap;
use std::sync::Arc;

use crate::driver::{BoxFuture, Driver};
use crate::errors::SqlFailure;
use crate::exec_context::StatementIntent;

// ── The runtime config (C3) — mirrors the TS ConnectionConfig / v1 DBConfig ────

/// The driver dialect a connection targets (mirrors the TS `ConnectionConfig.driver` union). Kept
/// distinct from [`crate::tx_options::Dialect`] so it carries the config-file default (`postgres`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigDialect {
    Postgres,
    Mysql,
    Sqlite,
}

/// The default bound on getting a connection ([`ConnectionConfig::connect_timeout_millis`]): the v1
/// pg/mysql drivers' `config.timeout || 30` seconds.
pub(crate) const DEFAULT_CONNECT_TIMEOUT_MILLIS: u64 = 30_000;

/// The default time an unused pooled connection stays open ([`ConnectionConfig::idle_timeout_millis`]).
pub(crate) const DEFAULT_IDLE_TIMEOUT_MILLIS: u64 = 10_000;

/// Per-connection database config (C3) — the knobs a pool is BUILT with. Mirrors the TS
/// [`ConnectionConfig`] (`connection-routing.ts`) field-for-field: connection target + pool sizing +
/// per-statement/keepalive/session knobs. Every field is optional with a documented default (applied
/// by [`ConnectionConfig::resolve`]); the port MUST expose the SAME field names + defaults. This is a
/// DATA contract — it describes how to BUILD a pool; the actual pool construction lives in the
/// [`PoolFactory`] (the driver adapters), which read a [`ResolvedConnectionConfig`].
#[derive(Debug, Clone, Default)]
pub struct ConnectionConfig {
    /// Driver dialect for this connection. Default `postgres`.
    pub driver: Option<ConfigDialect>,
    /// DB host (server-based dialects).
    pub host: Option<String>,
    /// DB port.
    pub port: Option<u16>,
    /// DB name (or file path for sqlite).
    pub database: Option<String>,
    /// Username.
    pub user: Option<String>,
    /// Password.
    pub password: Option<String>,
    /// Per-statement timeout in MILLISECONDS, applied as a session `statement_timeout` (PG) /
    /// `max_execution_time` (MySQL) so a runaway query is aborted by the SERVER. `0`/absent ⇒ no
    /// timeout. Default 0.
    pub query_timeout: Option<u64>,
    /// Enable TCP keepalive on pooled connections. Default false.
    pub keep_alive: Option<bool>,
    /// ms before the first keepalive probe. Default 10000 (when `keep_alive`).
    pub keep_alive_initial_delay_millis: Option<u64>,
    /// Minimum pooled connections kept warm. Default 0.
    pub min_pool: Option<u32>,
    /// Maximum pooled connections. Default 10.
    pub max_pool: Option<u32>,
    /// Upper bound in MILLISECONDS on getting a connection: opening a new one, and waiting for a free
    /// one when the pool is at `max_pool`. `0` ⇒ no limit. Default 30000.
    pub connect_timeout_millis: Option<u64>,
    /// MILLISECONDS an unused pooled connection stays open before it is closed. Default 10000.
    pub idle_timeout_millis: Option<u64>,
    /// PG `search_path` set on each pooled connection at checkout (schema routing).
    pub search_path: Option<String>,
    /// MySQL connection charset / PG `client_encoding` set on each pooled connection.
    pub charset: Option<String>,
}

impl ConnectionConfig {
    /// Apply the C3 defaults (query_timeout=0, keep_alive=false, min_pool=0, max_pool=10,
    /// keep_alive_initial_delay_millis=10000, connect_timeout_millis=30000, idle_timeout_millis=10000).
    /// Mirrors the TS `resolveConnectionConfig`.
    pub fn resolve(&self) -> ResolvedConnectionConfig {
        ResolvedConnectionConfig {
            driver: self.driver.unwrap_or(ConfigDialect::Postgres),
            host: self.host.clone(),
            port: self.port,
            database: self.database.clone(),
            user: self.user.clone(),
            password: self.password.clone(),
            query_timeout: self.query_timeout.unwrap_or(0),
            keep_alive: self.keep_alive.unwrap_or(false),
            keep_alive_initial_delay_millis: self.keep_alive_initial_delay_millis.unwrap_or(10_000),
            min_pool: self.min_pool.unwrap_or(0),
            max_pool: self.max_pool.unwrap_or(10),
            connect_timeout_millis: self
                .connect_timeout_millis
                .unwrap_or(DEFAULT_CONNECT_TIMEOUT_MILLIS),
            idle_timeout_millis: self
                .idle_timeout_millis
                .unwrap_or(DEFAULT_IDLE_TIMEOUT_MILLIS),
            search_path: self.search_path.clone(),
            charset: self.charset.clone(),
        }
    }
}

/// The resolved (defaults-applied) config the pool builder consumes — no `None` holes on the knobs.
/// Mirrors the TS [`ResolvedConnectionConfig`].
#[derive(Debug, Clone)]
pub struct ResolvedConnectionConfig {
    pub driver: ConfigDialect,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database: Option<String>,
    pub user: Option<String>,
    pub password: Option<String>,
    pub query_timeout: u64,
    pub keep_alive: bool,
    pub keep_alive_initial_delay_millis: u64,
    pub min_pool: u32,
    pub max_pool: u32,
    pub connect_timeout_millis: u64,
    pub idle_timeout_millis: u64,
    pub search_path: Option<String>,
    pub charset: Option<String>,
}

/// The SESSION statements a connection must run at checkout to honor a [`ResolvedConnectionConfig`]
/// (issued once per acquired connection, in order). The per-dialect mapping the port mirrors; pure
/// (no connection contact) so it is testable in isolation:
///
///   - **statement timeout** (`query_timeout > 0`): PG `SET statement_timeout = <ms>`; MySQL
///     `SET SESSION max_execution_time = <ms>` (both server-side, ms).
///   - **search_path**: PG `SET search_path TO <path>`; MySQL has no schema search path ⇒ ignored.
///   - **charset**: MySQL `SET NAMES <charset>`; PG `SET client_encoding TO <charset>`.
///
/// A key with no value emits nothing (⇒ empty for an all-default config ⇒ session untouched,
/// backward-compatible). sqlite has no server session ⇒ empty. Mirrors the TS `sessionStatements`.
pub fn session_statements(config: &ResolvedConnectionConfig) -> Vec<String> {
    let mut out = Vec::new();
    let dialect = config.driver;
    if dialect == ConfigDialect::Sqlite {
        return out;
    }
    if config.query_timeout > 0 {
        out.push(if dialect == ConfigDialect::Postgres {
            format!("SET statement_timeout = {}", config.query_timeout)
        } else {
            format!("SET SESSION max_execution_time = {}", config.query_timeout)
        });
    }
    if let Some(path) = &config.search_path {
        if dialect == ConfigDialect::Postgres {
            out.push(format!("SET search_path TO {path}"));
        }
    }
    if let Some(cs) = &config.charset {
        out.push(if dialect == ConfigDialect::Mysql {
            format!("SET NAMES {cs}")
        } else {
            format!("SET client_encoding TO {cs}")
        });
    }
    out
}

/// The RESET statements that undo [`session_statements`] on release (per dialect), so a session knob
/// set for THIS configured connection does NOT leak to the next caller that draws the SAME underlying
/// pooled connection (the pools do NOT auto-reset session state on release). Only the knobs `config`
/// actually set are reset (an all-default config ⇒ nothing to reset). Mirrors the TS
/// `sessionResetStatements`.
// @implements FR-501
pub fn session_reset_statements(config: &ResolvedConnectionConfig) -> Vec<String> {
    let mut out = Vec::new();
    let dialect = config.driver;
    if dialect == ConfigDialect::Sqlite {
        return out;
    }
    if config.query_timeout > 0 {
        out.push(if dialect == ConfigDialect::Postgres {
            "RESET statement_timeout".to_string()
        } else {
            "SET SESSION max_execution_time = DEFAULT".to_string()
        });
    }
    if config.search_path.is_some() && dialect == ConfigDialect::Postgres {
        out.push("RESET search_path".to_string());
    }
    if config.charset.is_some() {
        out.push(if dialect == ConfigDialect::Mysql {
            "SET NAMES DEFAULT".to_string()
        } else {
            "RESET client_encoding".to_string()
        });
    }
    out
}

// ── Reader/writer pool pair (C1) ───────────────────────────────────────────────

/// A reader/writer pool PAIR for ONE named connection (C1). `reader` serves read-intent statements;
/// `writer` serves write-intent statements, [`with_writer`](crate::exec_context) reads, and
/// writer-sticky reads. When a connection has no separate replica, `reader` and `writer` are the SAME
/// `Arc` — reader/writer routing then always lands on that one driver (the single-pool backward-compat
/// case). A "pool" is a [`Driver`] (each owns its own internal connection pool). Mirrors the TS
/// [`ReaderWriterPools`].
#[derive(Clone)]
pub struct ReaderWriterPools {
    pub reader: Arc<dyn Driver>,
    pub writer: Arc<dyn Driver>,
}

impl std::fmt::Debug for ReaderWriterPools {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // `dyn Driver` is not Debug; report identity (whether reader === writer) for diagnostics.
        f.debug_struct("ReaderWriterPools")
            .field("single_pool", &Arc::ptr_eq(&self.reader, &self.writer))
            .finish()
    }
}

impl ReaderWriterPools {
    /// A pair where reader === writer (single-pool, backward-compat). Mirrors the TS `singlePoolPair`.
    pub fn single(pool: Arc<dyn Driver>) -> Self {
        ReaderWriterPools {
            reader: pool.clone(),
            writer: pool,
        }
    }

    /// A pair from a distinct reader + writer (reader/writer separation). Mirrors `readerWriterPair`.
    pub fn split(reader: Arc<dyn Driver>, writer: Arc<dyn Driver>) -> Self {
        ReaderWriterPools { reader, writer }
    }
}

// ── The connection registry (C2) — name → reader/writer pools ──────────────────

/// The reserved name of the DEFAULT (unnamed) connection. An `intent.db` of `None` uses this.
/// Mirrors the TS `DEFAULT_CONNECTION`.
pub const DEFAULT_CONNECTION: &str = "default";

/// A connection name reduced to its effective identity: unnamed ⇒ [`DEFAULT_CONNECTION`].
pub(crate) fn effective_connection(db: Option<&str>) -> &str {
    db.unwrap_or(DEFAULT_CONNECTION)
}

/// Reject a statement whose named database is NOT the one the active transaction opened on.
///
/// A transaction is ONE connection on ONE database: a statement that names a DIFFERENT database cannot
/// be executed atomically with it, by any amount of routing. So there are exactly two possible behaviors
/// and no third — run it on the transaction's database (silently the WRONG one) or refuse — and the first
/// is the silent default the tx pin used to produce: the pin is resolved BEFORE routing (it must be —
/// per-execution ownership depends on it), so `intent.db` was dropped unread and even an UNREGISTERED
/// name never surfaced (#217).
///
/// `tx_db` is the transaction's own connection name
/// ([`ExecutionContext::with_connection_name`](crate::exec_context::ExecutionContext::with_connection_name)).
/// An UNNAMED statement agrees with any transaction — the ordinary in-body statement, which every
/// named-DB tx gate pins — and one naming the SAME database agrees too. Mirrors the TS `assertTxDbAgrees`.
pub fn assert_tx_db_agrees(db: Option<&str>, tx_db: Option<&str>) -> Result<(), SqlFailure> {
    if db.is_none() {
        return Ok(());
    }
    let (want, open) = (effective_connection(db), effective_connection(tx_db));
    if want == open {
        return Ok(());
    }
    Err(SqlFailure::new(format!(
        "scp connection routing: a statement names connection '{want}', but it is executing \
             inside a transaction opened on '{open}' — a transaction is ONE connection on ONE \
             database, so the two cannot both be honored. Open the transaction on '{want}', or \
             issue the statement outside it."
    )))
}

/// Reject a statement that NAMES a database on a context that holds NO connection registry (the base
/// [`crate::exec_context::for_driver`] path). The companion of [`ConnectionRegistry::pair_for`]'s
/// unknown-name failure, and for the same reason: an unresolvable name must be LOUD, because the
/// alternative is running the statement against whatever single driver the context happens to hold — a
/// DIFFERENT database than the statement's model declares (#217). `None` (the default connection) is the
/// single-driver case itself and passes. Mirrors the TS `assertRoutableNamedDb` / go `namedDBUnroutable`.
pub fn assert_routable_named_db(
    db: Option<&str>,
    context_description: &str,
) -> Result<(), SqlFailure> {
    match db {
        None => Ok(()),
        Some(DEFAULT_CONNECTION) => Ok(()),
        Some(name) => Err(SqlFailure::new(format!(
                "scp connection routing: a statement names connection '{name}', but it is executing on \
                 {context_description} — there is no connection registry to resolve the name against. \
                 Build the context from a RoutingConfig (set_config/ConnectionRegistry), or drop the \
                 connection tag on the model."
            ))),
    }
}

/// The multi-DB connection registry (C2): a map from a connection NAME → its [`ReaderWriterPools`].
/// [`resolve_pool`] selects the pair by `intent.db` (the connection name the bundle/model metadata
/// carries), falling back to [`DEFAULT_CONNECTION`] when unnamed. Selecting a name that was never
/// registered is a LOUD error (a real wiring bug — never a silent default fallback, which would run a
/// query on the wrong DB). Mirrors the TS [`ConnectionRegistry`].
///
/// A single-DB deployment registers exactly one connection under [`DEFAULT_CONNECTION`] with
/// reader === writer ⇒ every intent routes to that one driver ⇒ byte-identical to Phase A/B.
///
/// The map is a `BTreeMap` so `names()` is deterministic (diagnostics / `close`).
#[derive(Clone, Default)]
pub struct ConnectionRegistry {
    connections: BTreeMap<String, ReaderWriterPools>,
}

impl ConnectionRegistry {
    /// Build a registry from an explicit name → pools map. Mirrors the TS `new ConnectionRegistry`.
    pub fn new(connections: BTreeMap<String, ReaderWriterPools>) -> Self {
        ConnectionRegistry { connections }
    }

    /// Build a registry from ONE driver as the default connection (reader === writer) — the
    /// backward-compat path. Mirrors the TS `ConnectionRegistry.singleDefault`.
    pub fn single_default(pool: Arc<dyn Driver>) -> Self {
        let mut connections = BTreeMap::new();
        connections.insert(
            DEFAULT_CONNECTION.to_string(),
            ReaderWriterPools::single(pool),
        );
        ConnectionRegistry { connections }
    }

    /// Start an incremental builder from a default connection's pools. Mirrors `ConnectionRegistry.fromDefault`.
    pub fn from_default(pools: ReaderWriterPools) -> ConnectionRegistryBuilder {
        ConnectionRegistryBuilder::new().add(DEFAULT_CONNECTION, pools)
    }

    /// The reader/writer pair for `name` (or [`DEFAULT_CONNECTION`] when `None`). Loud on a missing
    /// name (mirrors the TS `pairFor`).
    pub fn pair_for(&self, name: Option<&str>) -> Result<&ReaderWriterPools, SqlFailure> {
        let key = effective_connection(name);
        self.connections.get(key).ok_or_else(|| {
            let known = self
                .connections
                .keys()
                .map(|k| format!("'{k}'"))
                .collect::<Vec<_>>()
                .join(", ");
            let known = if known.is_empty() {
                "<none>".to_string()
            } else {
                known
            };
            SqlFailure::new(format!(
                "scp connection routing: no connection registered under name '{key}' \
                     (known: {known}). Register it via setConfig/ConnectionRegistry, or drop the \
                     connection tag on the bundle/model."
            ))
        })
    }

    /// The registered connection names (deterministic order; diagnostics / close). Mirrors `names`.
    pub fn names(&self) -> Vec<&str> {
        self.connections.keys().map(|k| k.as_str()).collect()
    }
}

/// Incremental [`ConnectionRegistry`] builder (name → pools). Mirrors the TS `ConnectionRegistryBuilder`.
#[derive(Default)]
pub struct ConnectionRegistryBuilder {
    connections: BTreeMap<String, ReaderWriterPools>,
}

impl ConnectionRegistryBuilder {
    pub fn new() -> Self {
        ConnectionRegistryBuilder::default()
    }

    /// Register `name` → its reader/writer pools (chainable). Re-adding a name overwrites it.
    pub fn add(mut self, name: &str, pools: ReaderWriterPools) -> Self {
        self.connections.insert(name.to_string(), pools);
        self
    }

    /// Finalize into an immutable [`ConnectionRegistry`]. Loud if empty (must have the default).
    pub fn build(self) -> Result<ConnectionRegistry, SqlFailure> {
        if self.connections.is_empty() {
            return Err(SqlFailure::new(
                "scp connection routing: ConnectionRegistry must have at least the default \
                          connection",
            ));
        }
        Ok(ConnectionRegistry::new(self.connections))
    }
}

// ── Writer-sticky (C1) — injectable clock ──────────────────────────────────────

/// A monotonic-ish clock the writer-sticky uses. The default is wall time; tests inject a fixed /
/// advanceable clock ([`ManualClock`]) so sticky expiry is deterministic (mirror the TS `now` injectable).
pub trait Clock: Send + Sync {
    /// The current time in MILLISECONDS (any epoch; only differences matter).
    fn now_ms(&self) -> u64;
}

/// The default wall-clock (`Instant`-based, monotonic). Used when no clock is injected.
#[derive(Default)]
pub struct SystemClock {
    start: std::sync::OnceLock<std::time::Instant>,
}

impl Clock for SystemClock {
    fn now_ms(&self) -> u64 {
        let start = self.start.get_or_init(std::time::Instant::now);
        start.elapsed().as_millis() as u64
    }
}

/// A test clock the caller advances explicitly (`set`/`advance`) — the rust analogue of the TS
/// `now: () => clock` injectable, letting sticky-expiry be proven deterministically without sleeping.
#[derive(Default)]
pub struct ManualClock {
    ms: std::sync::atomic::AtomicU64,
}

impl ManualClock {
    pub fn new(start_ms: u64) -> Self {
        ManualClock {
            ms: std::sync::atomic::AtomicU64::new(start_ms),
        }
    }
    /// Set the clock to an absolute ms value.
    pub fn set(&self, ms: u64) {
        self.ms.store(ms, std::sync::atomic::Ordering::SeqCst);
    }
    /// Advance the clock by `delta` ms.
    pub fn advance(&self, delta: u64) {
        self.ms
            .fetch_add(delta, std::sync::atomic::Ordering::SeqCst);
    }
}

impl Clock for ManualClock {
    fn now_ms(&self) -> u64 {
        self.ms.load(std::sync::atomic::Ordering::SeqCst)
    }
}

/// When a context last committed: `now_ms` + 1, or 0. The clones of a context share it.
#[derive(Clone, Default)]
pub struct StickyMark(Arc<std::sync::atomic::AtomicU64>);

/// After a transaction commits, the reads of the request that committed go to the writer for `sticky_duration_ms`, so
/// that it sees its own rows in spite of the replica's lag. Other requests keep reading from the reader: they did not
/// write. The request is the [`ExecutionContext`](crate::ExecutionContext) of
/// [`for_routing`](crate::exec_context::for_routing) and its clones.
pub struct WriterStickyClock {
    enabled: bool,
    sticky_duration_ms: u64,
    clock: Arc<dyn Clock>,
}

pub struct StickyOptions {
    /// `false` switches it off for every transaction.
    pub use_writer_after_transaction: bool,
    /// Milliseconds.
    pub writer_sticky_duration: u64,
    pub clock: Arc<dyn Clock>,
}
impl Default for StickyOptions {
    fn default() -> Self {
        StickyOptions {
            use_writer_after_transaction: true,
            writer_sticky_duration: 5000,
            clock: Arc::new(SystemClock::default()),
        }
    }
}

impl WriterStickyClock {
    pub fn new(opts: StickyOptions) -> Self {
        WriterStickyClock {
            enabled: opts.use_writer_after_transaction,
            sticky_duration_ms: opts.writer_sticky_duration,
            clock: opts.clock,
        }
    }
    pub fn disabled() -> Self {
        WriterStickyClock::new(StickyOptions {
            use_writer_after_transaction: false,
            ..StickyOptions::default()
        })
    }
    pub fn mark(&self, mark: &StickyMark) {
        if self.enabled {
            mark.0.store(
                self.clock.now_ms() + 1,
                std::sync::atomic::Ordering::Release,
            );
        }
    }
    pub fn is_sticky(&self, mark: &StickyMark) -> bool {
        let last = mark.0.load(std::sync::atomic::Ordering::Acquire);
        self.enabled
            && last > 0
            && (self.clock.now_ms() + 1).saturating_sub(last) < self.sticky_duration_ms
    }
}

/// The named connections, and the sticky clock.
pub struct RoutingConfig {
    pub registry: ConnectionRegistry,
    pub sticky: WriterStickyClock,
}
impl RoutingConfig {
    /// One database for everything, without a sticky time.
    pub fn single(pool: Arc<dyn Driver>) -> Self {
        RoutingConfig {
            registry: ConnectionRegistry::single_default(pool),
            sticky: WriterStickyClock::disabled(),
        }
    }
}

/// The database of a statement outside a transaction (the module's steps 2 to 4).
// @implements FR-307
pub fn resolve_pool<'r>(
    intent: &StatementIntent,
    routing: &'r RoutingConfig,
    in_writer_scope: bool,
    mark: &StickyMark,
) -> Result<&'r Arc<dyn Driver>, SqlFailure> {
    let pair = routing.registry.pair_for(intent.db.as_deref())?;
    Ok(
        if intent.write || in_writer_scope || routing.sticky.is_sticky(mark) {
            &pair.writer
        } else {
            &pair.reader
        },
    )
}

// ── Building the routing from settings ───────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PoolRole {
    Reader,
    Writer,
}

/// Makes the driver of a connection from its settings: [`pg_pool_factory`], [`mysql_pool_factory`], or one of your
/// own. It is called once per role.
pub type PoolFactory = dyn for<'a> Fn(
        &'a ResolvedConnectionConfig,
        PoolRole,
    ) -> BoxFuture<'a, Result<Arc<dyn Driver>, SqlFailure>>
    + Send
    + Sync;

/// One connection of [`build_routing_config`].
pub struct ConnectionSetup<'f> {
    /// `None` is the default connection.
    pub name: Option<String>,
    pub config: ConnectionConfig,
    pub pool_factory: &'f PoolFactory,
    /// Makes a second pool for the writer. Without it one pool serves both.
    pub separate_writer: bool,
}

/// Builds the drivers of every connection. A setting of the session (`query_timeout`, `search_path`, `charset`) is
/// applied to a connection each time it is borrowed, and undone before it goes back.
pub async fn build_routing_config(
    setups: Vec<ConnectionSetup<'_>>,
    sticky: StickyOptions,
) -> Result<Arc<RoutingConfig>, SqlFailure> {
    if setups.is_empty() {
        return Err(SqlFailure::new(
            "scp setConfig: at least one connection setup is required",
        ));
    }
    let mut connections = BTreeMap::new();
    for s in setups {
        let resolved = s.config.resolve();
        let reader = wrap_configured(
            (s.pool_factory)(&resolved, PoolRole::Reader).await?,
            &resolved,
        );
        let pair = if s.separate_writer {
            ReaderWriterPools::split(
                reader,
                wrap_configured(
                    (s.pool_factory)(&resolved, PoolRole::Writer).await?,
                    &resolved,
                ),
            )
        } else {
            ReaderWriterPools::single(reader)
        };
        connections.insert(s.name.unwrap_or_else(|| DEFAULT_CONNECTION.into()), pair);
    }
    Ok(Arc::new(RoutingConfig {
        registry: ConnectionRegistry::new(connections),
        sticky: WriterStickyClock::new(sticky),
    }))
}
fn wrap_configured(pool: Arc<dyn Driver>, config: &ResolvedConnectionConfig) -> Arc<dyn Driver> {
    if session_statements(config).is_empty() {
        pool
    } else {
        Arc::new(crate::driver::ConfiguredDriver::new(pool, config))
    }
}

#[cfg(feature = "livedb")]
pub fn pg_pool_factory(
    config: &ResolvedConnectionConfig,
    _: PoolRole,
) -> BoxFuture<'_, Result<Arc<dyn Driver>, SqlFailure>> {
    Box::pin(async {
        Ok(
            Arc::new(crate::livedb::PostgresDriver::connect_with_config(config)?)
                as Arc<dyn Driver>,
        )
    })
}
#[cfg(feature = "livedb")]
pub fn mysql_pool_factory(
    config: &ResolvedConnectionConfig,
    _: PoolRole,
) -> BoxFuture<'_, Result<Arc<dyn Driver>, SqlFailure>> {
    Box::pin(async {
        Ok(
            Arc::new(crate::livedb::MysqlDriver::connect_with_config(config).await?)
                as Arc<dyn Driver>,
        )
    })
}

// ── Unit tests (no DB) ───────────────────────────────────────────────────────

/// A driver without a database, which the tests of this crate read the course of a statement from.
#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use crate::driver::{Connection, RunInfo};
    use crate::wire::WireValue;
    use behavior_contracts::Value;
    use std::sync::Mutex;

    /// What the drivers of one test did, in order.
    pub(crate) type SeamLog = Arc<Mutex<Vec<String>>>;

    /// Records each statement as `label:all` (rows) or `label:run`, and `label:checkout` for the connection of a
    /// transaction; one made by [`sql_stub`] records the SQL instead. A statement of `fails` fails, once, with the
    /// message beside it. `WAIT` is never answered, `SLOW` late, and the end of a transaction lets the other tasks run first.
    #[derive(Clone)]
    struct Stub {
        label: &'static str,
        dialect: &'static str,
        log: Option<SeamLog>,
        sql: bool,
        fails: Arc<Mutex<Vec<(String, SqlFailure)>>>,
    }
    impl Stub {
        async fn wait(&self, sql: &str) {
            match sql {
                "WAIT" => std::future::pending().await,
                "SLOW" => tokio::time::sleep(std::time::Duration::from_millis(50)).await,
                "COMMIT" | "ROLLBACK" => {
                    for _ in 0..3 {
                        tokio::task::yield_now().await;
                    }
                }
                _ => {}
            }
        }
        fn serve(&self, sql: &str, seam: &str) -> Result<(), SqlFailure> {
            let note = |line: String| {
                self.log
                    .iter()
                    .for_each(|log| log.lock().unwrap().push(line.clone()))
            };
            match (self.sql, sql) {
                (true, _) => note(sql.to_string()),
                (_, "BEGIN") => [
                    format!("{}:checkout", self.label),
                    format!("{}:run", self.label),
                ]
                .into_iter()
                .for_each(note),
                _ => note(format!("{}:{seam}", self.label)),
            }
            let mut fails = self.fails.lock().unwrap();
            match fails.iter().position(|(s, _)| s == sql) {
                Some(i) => Err(fails.remove(i).1),
                None => Ok(()),
            }
        }
    }
    impl Driver for Stub {
        fn dialect(&self) -> &'static str {
            self.dialect
        }
        fn acquire(&self) -> BoxFuture<'_, Result<Box<dyn Connection>, SqlFailure>> {
            Box::pin(async { Ok(Box::new(self.clone()) as Box<dyn Connection>) })
        }
    }
    impl Connection for Stub {
        fn execute<'a>(
            &'a mut self,
            sql: &'a str,
            _: &'a [Value],
        ) -> BoxFuture<'a, Result<Vec<WireValue>, SqlFailure>> {
            Box::pin(async {
                let done = self.serve(sql, "all");
                self.wait(sql).await;
                done.map(|()| Vec::new())
            })
        }
        fn run<'a>(
            &'a mut self,
            sql: &'a str,
            _: &'a [Value],
        ) -> BoxFuture<'a, Result<RunInfo, SqlFailure>> {
            Box::pin(async {
                let done = self.serve(sql, "run");
                self.wait(sql).await;
                done.map(|()| RunInfo {
                    changes: 1,
                    last_insert_rowid: 0,
                })
            })
        }
        fn discard(self: Box<Self>) {
            if self.sql {
                self.log
                    .iter()
                    .for_each(|log| log.lock().unwrap().push("[closed]".into()));
            }
        }
    }
    fn made(
        label: &'static str,
        log: Option<&SeamLog>,
        sql: bool,
        fails: Vec<(String, SqlFailure)>,
    ) -> Arc<dyn Driver> {
        Arc::new(Stub {
            label,
            dialect: "sqlite",
            log: log.cloned(),
            sql,
            fails: Arc::new(Mutex::new(fails)),
        })
    }
    pub(crate) fn stub(label: &'static str) -> Arc<dyn Driver> {
        made(label, None, false, vec![])
    }
    pub(crate) fn recording_stub(label: &'static str, log: &SeamLog) -> Arc<dyn Driver> {
        made(label, Some(log), false, vec![])
    }
    /// [`sql_stub`] as a PostgreSQL.
    pub(crate) fn postgres_stub(log: &SeamLog, fails: &[(&str, &str)]) -> Arc<dyn Driver> {
        Arc::new(Stub {
            label: "",
            dialect: "postgres",
            log: Some(log.clone()),
            sql: true,
            fails: Arc::new(Mutex::new(
                fails
                    .iter()
                    .map(|(sql, e)| (sql.to_string(), SqlFailure::new(*e)))
                    .collect(),
            )),
        })
    }
    pub(crate) fn sql_stub(log: &SeamLog, fails: &[(&str, &str)]) -> Arc<dyn Driver> {
        made(
            "",
            Some(log),
            true,
            fails
                .iter()
                .map(|(sql, message)| (sql.to_string(), SqlFailure::new(*message)))
                .collect(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::stub;
    use super::*;

    fn label_of(
        d: &Arc<dyn Driver>,
        candidates: &[(&'static str, &Arc<dyn Driver>)],
    ) -> &'static str {
        candidates
            .iter()
            .find(|(_, c)| Arc::ptr_eq(d, c))
            .map(|(l, _)| *l)
            .unwrap_or("?")
    }

    #[test]
    fn resolve_defaults() {
        let a = ConnectionConfig::default().resolve();
        assert_eq!(a.driver, ConfigDialect::Postgres);
        assert_eq!(a.query_timeout, 0);
        assert!(!a.keep_alive);
        assert_eq!(a.min_pool, 0);
        assert_eq!(a.max_pool, 10);
        assert_eq!(a.keep_alive_initial_delay_millis, 10_000);
        assert_eq!(a.connect_timeout_millis, 30_000);
        assert_eq!(a.idle_timeout_millis, 10_000);
        let b = ConnectionConfig {
            connect_timeout_millis: Some(250),
            idle_timeout_millis: Some(400),
            ..Default::default()
        }
        .resolve();
        assert_eq!(
            (b.connect_timeout_millis, b.idle_timeout_millis),
            (250, 400)
        );
    }

    #[test]
    fn session_statements_per_dialect() {
        let pg_timeout = ConnectionConfig {
            driver: Some(ConfigDialect::Postgres),
            query_timeout: Some(250),
            ..Default::default()
        }
        .resolve();
        assert_eq!(
            session_statements(&pg_timeout),
            vec!["SET statement_timeout = 250".to_string()]
        );
        let pg_search = ConnectionConfig {
            driver: Some(ConfigDialect::Postgres),
            search_path: Some("app,public".into()),
            ..Default::default()
        }
        .resolve();
        assert_eq!(
            session_statements(&pg_search),
            vec!["SET search_path TO app,public".to_string()]
        );
        let pg_charset = ConnectionConfig {
            driver: Some(ConfigDialect::Postgres),
            charset: Some("UTF8".into()),
            ..Default::default()
        }
        .resolve();
        assert_eq!(
            session_statements(&pg_charset),
            vec!["SET client_encoding TO UTF8".to_string()]
        );
        let my_timeout = ConnectionConfig {
            driver: Some(ConfigDialect::Mysql),
            query_timeout: Some(250),
            ..Default::default()
        }
        .resolve();
        assert_eq!(
            session_statements(&my_timeout),
            vec!["SET SESSION max_execution_time = 250".to_string()]
        );
        let my_charset = ConnectionConfig {
            driver: Some(ConfigDialect::Mysql),
            charset: Some("utf8mb4".into()),
            ..Default::default()
        }
        .resolve();
        assert_eq!(
            session_statements(&my_charset),
            vec!["SET NAMES utf8mb4".to_string()]
        );
        // MySQL has no search path → ignored.
        let my_search = ConnectionConfig {
            driver: Some(ConfigDialect::Mysql),
            search_path: Some("x".into()),
            ..Default::default()
        }
        .resolve();
        assert!(session_statements(&my_search).is_empty());
        // All-default → EMPTY (backward-compat: session untouched).
        assert!(session_statements(&ConnectionConfig::default().resolve()).is_empty());
    }

    #[test]
    fn session_reset_mirrors_the_set() {
        let cfg = ConnectionConfig {
            driver: Some(ConfigDialect::Postgres),
            query_timeout: Some(250),
            search_path: Some("app".into()),
            charset: Some("UTF8".into()),
            ..Default::default()
        }
        .resolve();
        assert_eq!(
            session_reset_statements(&cfg),
            vec![
                "RESET statement_timeout".to_string(),
                "RESET search_path".to_string(),
                "RESET client_encoding".to_string(),
            ]
        );
        let my = ConnectionConfig {
            driver: Some(ConfigDialect::Mysql),
            query_timeout: Some(250),
            charset: Some("utf8mb4".into()),
            ..Default::default()
        }
        .resolve();
        assert_eq!(
            session_reset_statements(&my),
            vec![
                "SET SESSION max_execution_time = DEFAULT".to_string(),
                "SET NAMES DEFAULT".to_string(),
            ]
        );
        // All-default ⇒ nothing to reset.
        assert!(session_reset_statements(&ConnectionConfig::default().resolve()).is_empty());
    }

    #[test]
    fn unknown_name_is_loud() {
        let reg = ConnectionRegistry::single_default(stub("a"));
        let e = reg.pair_for(Some("ghost")).unwrap_err();
        assert!(e
            .message
            .contains("no connection registered under name 'ghost'"));
        // The default is reachable.
        assert!(reg.pair_for(None).is_ok());
    }

    #[test]
    fn empty_registry_build_is_loud() {
        assert!(ConnectionRegistryBuilder::new().build().is_err());
    }

    #[test]
    fn resolve_pool_reader_writer_split() {
        let mark = StickyMark::default();
        let reader = stub("reader");
        let writer = stub("writer");
        let reg = ConnectionRegistry::from_default(ReaderWriterPools::split(
            reader.clone(),
            writer.clone(),
        ))
        .build()
        .unwrap();
        let routing = RoutingConfig {
            registry: reg,
            sticky: WriterStickyClock::disabled(),
        };
        let cands = [("reader", &reader), ("writer", &writer)];
        // A read → reader; a write → writer.
        let r = resolve_pool(&StatementIntent::read(), &routing, false, &mark).unwrap();
        assert_eq!(label_of(r, &cands), "reader");
        let w = resolve_pool(&StatementIntent::write(), &routing, false, &mark).unwrap();
        assert_eq!(label_of(w, &cands), "writer");
        // A read in a writer scope → writer (read-your-writes).
        let rw = resolve_pool(&StatementIntent::read(), &routing, true, &mark).unwrap();
        assert_eq!(label_of(rw, &cands), "writer");
    }

    #[test]
    fn resolve_pool_single_is_same_arc() {
        let mark = StickyMark::default();
        let pool = stub("solo");
        let routing = RoutingConfig::single(pool.clone());
        // Every branch returns the SAME Arc (backward-compat).
        let r = resolve_pool(&StatementIntent::read(), &routing, false, &mark).unwrap();
        let w = resolve_pool(&StatementIntent::write(), &routing, false, &mark).unwrap();
        assert!(Arc::ptr_eq(r, &pool));
        assert!(Arc::ptr_eq(w, &pool));
    }

    #[test]
    fn writer_sticky_expiry_with_manual_clock() {
        let mark = StickyMark::default();
        let clock = Arc::new(ManualClock::new(1_000_000));
        let sticky = WriterStickyClock::new(StickyOptions {
            use_writer_after_transaction: true,
            writer_sticky_duration: 5000,
            clock: clock.clone(),
        });
        // Not armed → not sticky.
        assert!(!sticky.is_sticky(&mark));
        // A committed write arms it.
        sticky.mark(&mark);
        clock.advance(100);
        assert!(sticky.is_sticky(&mark), "within the 5s window → sticky");
        clock.advance(6000);
        assert!(!sticky.is_sticky(&mark), "past the window → not sticky");
    }

    #[test]
    fn writer_sticky_disabled_never_sticks() {
        let mark = StickyMark::default();
        let sticky = WriterStickyClock::disabled();
        sticky.mark(&mark);
        assert!(!sticky.is_sticky(&mark));
    }

    #[test]
    fn writer_sticky_armed_at_clock_zero_routes_read_to_writer() {
        let mark = StickyMark::default();
        // t=0 REGRESSION (#218): a `mark()` when the clock reads 0 MUST arm stickiness, so the read
        // right after the commit routes to the WRITER (read-your-writes). `SystemClock`
        // (`Instant::elapsed`) returns 0 right after process start, so this is a real production case.
        // The old code stored 0 as "never marked" (a value sentinel) → the commit failed to stick and
        // the read leaked to the reader replica. Revert `last_write_at` to `AtomicU64` + `last == 0`
        // ⇒ both asserts below go RED. Every OTHER sticky test marks at a non-zero clock, so this t=0
        // case was previously unproven.
        let clock = Arc::new(ManualClock::new(0));
        let reader = stub("reader");
        let writer = stub("writer");
        let reg = ConnectionRegistry::from_default(ReaderWriterPools::split(
            reader.clone(),
            writer.clone(),
        ))
        .build()
        .unwrap();
        let routing = RoutingConfig {
            registry: reg,
            sticky: WriterStickyClock::new(StickyOptions {
                use_writer_after_transaction: true,
                writer_sticky_duration: 5000,
                clock: clock.clone(),
            }),
        };
        let cands = [("reader", &reader), ("writer", &writer)];
        // Before any mark → reader (absence, not sticky), even at t=0.
        let pre = resolve_pool(&StatementIntent::read(), &routing, false, &mark).unwrap();
        assert_eq!(label_of(pre, &cands), "reader");
        // A commit at clock t=0 arms the sticky clock.
        routing.sticky.mark(&mark);
        let post = resolve_pool(&StatementIntent::read(), &routing, false, &mark).unwrap();
        assert_eq!(
            label_of(post, &cands),
            "writer",
            "a read right after a t=0 commit must route to the writer (read-your-writes)"
        );
    }

    #[test]
    fn writer_sticky_is_per_request() {
        // Two requests on one routing: A commits, B does not. A's reads, and those of its clones, go to the writer;
        // B's stay on the reader. A mark on one clock does not arm another.
        use crate::exec_context::for_routing;
        let log = test_support::SeamLog::default();
        let (reader, writer) = (
            test_support::recording_stub("reader", &log),
            test_support::recording_stub("writer", &log),
        );
        let registry = ConnectionRegistry::from_default(ReaderWriterPools::split(reader, writer))
            .build()
            .unwrap();
        let routing = Arc::new(RoutingConfig {
            registry,
            sticky: WriterStickyClock::new(StickyOptions::default()),
        });
        let (a, b) = (
            for_routing(routing.clone()).unwrap(),
            for_routing(routing).unwrap(),
        );
        let read = |ctx: &crate::ExecutionContext| {
            crate::blocking::wait(crate::raw_query(ctx, "SELECT 1", &[]))
                .unwrap()
                .unwrap();
            log.lock().unwrap().pop().unwrap()
        };
        assert_eq!(
            (read(&a), read(&b)),
            ("reader:all".to_string(), "reader:all".to_string())
        );
        a.mark_sticky();
        assert_eq!(
            (read(&a), read(&a.clone()), read(&b)),
            (
                "writer:all".to_string(),
                "writer:all".to_string(),
                "reader:all".to_string()
            )
        );
        assert_eq!(
            read(&a.with_read_only()),
            "writer:all",
            "a derived context is the same request"
        );
    }

    #[test]
    fn named_routing_selects_the_pair() {
        let mark = StickyMark::default();
        let a = stub("a");
        let b = stub("b");
        let reg = ConnectionRegistry::from_default(ReaderWriterPools::single(a.clone()))
            .add("B", ReaderWriterPools::single(b.clone()))
            .build()
            .unwrap();
        let routing = RoutingConfig {
            registry: reg,
            sticky: WriterStickyClock::disabled(),
        };
        // Untagged → default (a); tagged "B" → b.
        let untagged = resolve_pool(&StatementIntent::read(), &routing, false, &mark).unwrap();
        assert!(Arc::ptr_eq(untagged, &a));
        let tagged = resolve_pool(
            &StatementIntent {
                write: false,
                db: Some("B".into()),
            },
            &routing,
            false,
            &mark,
        )
        .unwrap();
        assert!(Arc::ptr_eq(tagged, &b));
        // An unknown tag is loud.
        assert!(resolve_pool(
            &StatementIntent {
                write: false,
                db: Some("ghost".into()),
            },
            &routing,
            false,
            &mark,
        )
        .is_err());
    }
}
