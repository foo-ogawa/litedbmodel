//! litedbmodel v2 SCP — the **connection routing + config contract** (Phase C / #88, rust port).
//!
//! The rust mirror of the TS API REFERENCE `src/scp/connection-routing.ts` (#87). It builds ON the
//! Phase A [`ExecutionContext`](crate::seam) seam + the Phase A/B owned-connection tx runtime;
//! it does NOT re-implement the seam — it supplies the pieces
//! [`ExecutionContext::connection_for`](crate::seam) uses to complete its resolution
//! (design §3 steps 2-4). Phase A wired only step 1 (the tx pin) + the single-driver case; Phase C
//! adds the registry / reader-writer split / writer scope / named-DB routing / session config.
//!
//! ## The rust "pool" = a [`Driver`]
//!
//! The TS reference's pool abstraction is `AsyncConnectionPool` (`acquire`/`release`). In the rust
//! runtime the [`Driver`] trait IS the pool: each live [`Driver`](crate::driver::Driver)
//! ([`PostgresDriver`](crate::livedb::PostgresDriver) / [`MysqlDriver`](crate::livedb::MysqlDriver))
//! owns its OWN internal async connection pool (`deadpool-postgres` / `deadpool` of `sqlx`
//! connections), and the synchronous `prepare(sql).all()/run()` facade checks out one pooled
//! connection per call. So a
//! [`ReaderWriterPools`] here is a pair of `Arc<dyn Driver + Sync>` and a [`ConnectionRegistry`] is a
//! `name → ReaderWriterPools` map. `Arc` (not a bare `&`) because a registry OWNS its drivers (the
//! `buildRoutingConfig` factory constructs them) and a single-pool pair shares the SAME `Arc` for
//! reader and writer (`Arc::ptr_eq` ⇒ byte-identical single-pool routing).
//!
//! ## The `connection_for(intent)` resolution order (design §3, v1 `DBModel.ts:313` parity)
//!
//!   1. **active tx connection** — inside a transaction, the tx-owned connection — a statement naming a
//!      DIFFERENT database than the tx opened on is REJECTED there rather than routed
//!      ([`assert_tx_db_agrees`]) (Phase A, resolved in [`ExecutionContext`](crate::seam) BEFORE
//!      this module, since only the ctx holds the tx pin).
//!   2. **writer scope** — inside a [`with_writer`](crate::seam) of the database, or in a request
//!      scope that already used the database's writer (to its end), a READ goes to the WRITER pool
//!      (read-your-writes).
//!   3. **read = reader / write = writer** — otherwise a read → reader pool, a write → writer pool
//!      (single-pool config ⇒ reader === writer).
//!   4. **named-DB routing** — the pair is selected FIRST by `intent.db` (the connection NAME the
//!      bundle/model metadata carries; decorator-free, Phase F wires decorators later), falling back
//!      to [`DEFAULT_CONNECTION`] when unnamed; an unregistered name is a LOUD error.
//!
//! ## Backward-compat (the hard constraint)
//!
//! Single DB, reader === writer (one driver), empty config, unnamed connection ⇒ BYTE-IDENTICAL to
//! the Phase A/B single-pool behavior. The existing [`for_driver`](crate::seam::for_driver)
//! base ctx carries NO routing config and resolves straight to its one driver — nothing here runs on
//! that path. A [`ConnectionRegistry::single_default`] built from ONE driver routes every intent to
//! that one driver, and the writer scope only ever diverts to a pool that is the SAME `Arc` —
//! so nothing observable changes.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use crate::driver::Driver;
use crate::errors::SqlFailure;
use crate::seam::{StatementIntent, TxConnection};

// ── The runtime config (C3) — mirrors the TS ConnectionConfig / v1 DBConfig ────

/// The driver dialect a connection targets (mirrors the TS `ConnectionConfig.driver` union). Kept
/// distinct from [`crate::tx_options::Dialect`] so it carries the config-file default (`postgres`).
// @implements CONF-1
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigDialect {
    Postgres,
    Mysql,
    Sqlite,
}

/// The default bound on getting a connection ([`ConnectionConfig::connect_timeout_millis`]): the v1
/// pg/mysql drivers' `config.timeout || 30` seconds.
// @implements CONF-8
pub(crate) const DEFAULT_CONNECT_TIMEOUT_MILLIS: u64 = 30_000;
/// The default time an unused pooled connection stays open ([`ConnectionConfig::idle_timeout_millis`]).
// @implements CONF-11
pub(crate) const DEFAULT_IDLE_TIMEOUT_MILLIS: u64 = 10_000;

/// Per-connection database config (C3) — the knobs a pool is BUILT with. Mirrors the TS
/// [`ConnectionConfig`] (`connection-routing.ts`) field-for-field: connection target + pool sizing +
/// per-statement/keepalive/session knobs. Every field is optional with a documented default (applied
/// by [`ConnectionConfig::resolve`]); the port MUST expose the SAME field names + defaults. This is a
/// DATA contract — it describes how to BUILD a pool; the actual pool construction lives in the
/// [`PoolFactory`] (the driver adapters), which read a [`ResolvedConnectionConfig`].
// @implements CONF-1, CONF-8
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
    /// TLS and public key settings of a MySQL connection. On another driver it makes
    /// `build_routing_config` fail.
    pub mysql: Option<MysqlOptions>,
    /// TLS settings of a PostgreSQL connection. On another driver, `postgres.ssl` makes `build_routing_config` fail.
    pub postgres: Option<PostgresOptions>,
}

/// The PostgreSQL-only connection settings (the TypeScript `DBConfig.postgres`).
// @implements CONF-5
#[derive(Debug, Clone, Default)]
pub struct PostgresOptions {
    /// Connect over TLS only; a server without TLS fails the connection. `None` ⇒ no TLS.
    pub ssl: Option<PostgresSsl>,
}

/// The TLS of a PostgreSQL connection, with the fields of [`MysqlSsl`]. `ca`, `cert` and `key` are PEM.
// @implements CONF-5
#[derive(Clone, Default)]
pub struct PostgresSsl {
    /// Signs the server's certificate, and nothing else does. `None` ⇒ the system's roots.
    pub ca: Option<Vec<u8>>,
    /// The client's certificate.
    pub cert: Option<Vec<u8>>,
    /// The private key of `cert`.
    pub key: Option<Vec<u8>>,
    /// Checks the server's certificate. `None` ⇒ `true`. `Some(false)` checks nothing.
    pub reject_unauthorized: Option<bool>,
    /// Checks that the certificate names the configured host. `None` ⇒ `true`.
    pub verify_identity: Option<bool>,
}

/// Leaves the private key out.
// @implements CONF-5
impl std::fmt::Debug for PostgresSsl {
    // @implements CONF-5
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PostgresSsl")
            .field("ca", &self.ca.is_some())
            .field("cert", &self.cert.is_some())
            .field("key", &self.key.is_some())
            .field("reject_unauthorized", &self.reject_unauthorized)
            .field("verify_identity", &self.verify_identity)
            .finish()
    }
}

/// The MySQL-only connection security settings (the TypeScript `DBConfig.mysql2`).
// @implements CONF-2
#[derive(Debug, Clone, Default)]
pub struct MysqlOptions {
    /// Connect over TLS; a server without TLS fails the connection. `None` ⇒ no TLS.
    pub ssl: Option<MysqlSsl>,
    /// The server's trusted RSA public key (PEM). The MySQL driver (sqlx) cannot be given one, so setting it
    /// fails the pool.
    pub server_public_key: Option<Vec<u8>>,
    /// Lets the driver ask the server for its public key on a connection without TLS. sqlx does so whenever it
    /// needs the key and cannot be told not to: `None` and `Some(true)` are that, and `Some(false)` fails the
    /// pool unless `ssl` keeps it from asking.
    pub allow_public_key_retrieval: Option<bool>,
}

/// The TLS of a MySQL connection (the TypeScript `mysql2.ssl`). `ca`, `cert` and `key` are PEM.
// @implements CONF-2
#[derive(Clone, Default)]
pub struct MysqlSsl {
    /// Signs the server's certificate. `None` ⇒ the system's roots. sqlx trusts the system's roots beside `ca`:
    /// a certificate one of them signed for the host is accepted too.
    pub ca: Option<Vec<u8>>,
    /// The client's certificate.
    pub cert: Option<Vec<u8>>,
    /// The private key of `cert`.
    pub key: Option<Vec<u8>>,
    /// Checks the server's certificate. `None` ⇒ `true`. `Some(false)` checks nothing.
    pub reject_unauthorized: Option<bool>,
    /// Checks that the certificate names the configured host. `None` ⇒ `true`. sqlx cannot hold a certificate
    /// to `ca` alone, so `Some(false)` with `ca` fails the pool: without the name check, a certificate the
    /// system's roots signed for any host would be accepted.
    pub verify_identity: Option<bool>,
}

/// Leaves the private key out.
// @implements CONF-2
impl std::fmt::Debug for MysqlSsl {
    // @implements CONF-2
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MysqlSsl")
            .field("ca", &self.ca.is_some())
            .field("cert", &self.cert.is_some())
            .field("key", &self.key.is_some())
            .field("reject_unauthorized", &self.reject_unauthorized)
            .field("verify_identity", &self.verify_identity)
            .finish()
    }
}

// @implements CONF-8, CONF-11, TX-6
impl ConnectionConfig {
    /// Apply the C3 defaults (query_timeout=0, keep_alive=false, min_pool=0, max_pool=10,
    /// keep_alive_initial_delay_millis=10000, connect_timeout_millis=30000, idle_timeout_millis=10000).
    /// Mirrors the TS `resolveConnectionConfig`.
    // @implements CONF-8, CONF-11, TX-6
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
            mysql: self.mysql.clone(),
            postgres: self.postgres.clone(),
        }
    }
}

/// The resolved (defaults-applied) config the pool builder consumes — no `None` holes on the knobs.
/// Mirrors the TS [`ResolvedConnectionConfig`].
// @implements CONF-8, CONF-11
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
    pub mysql: Option<MysqlOptions>,
    pub postgres: Option<PostgresOptions>,
}

// ── Reader/writer pool pair (C1) ───────────────────────────────────────────────

/// A reader/writer pool PAIR for ONE named connection (C1). `reader` serves read-intent statements;
/// `writer` serves write-intent statements, [`with_writer`](crate::seam) reads, and
/// the reads after the scope used the writer. When a connection has no separate replica, `reader` and `writer` are the SAME
/// `Arc` — reader/writer routing then always lands on that one driver (the single-pool backward-compat
/// case). A "pool" is a [`Driver`] (each owns its own internal connection pool). Mirrors the TS
/// [`ReaderWriterPools`].
// @implements RW-1
#[derive(Clone)]
pub struct ReaderWriterPools {
    pub reader: Arc<dyn Driver + Send + Sync>,
    pub writer: Arc<dyn Driver + Send + Sync>,
}

// @implements RW-1
impl std::fmt::Debug for ReaderWriterPools {
    // @implements RW-1
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // `dyn Driver` is not Debug; report identity (whether reader === writer) for diagnostics.
        f.debug_struct("ReaderWriterPools")
            .field("single_pool", &Arc::ptr_eq(&self.reader, &self.writer))
            .finish()
    }
}

// @implements RW-1
impl ReaderWriterPools {
    /// A pair where reader === writer (single-pool, backward-compat). Mirrors the TS `singlePoolPair`.
    // @implements RW-1
    pub fn single(pool: Arc<dyn Driver + Send + Sync>) -> Self {
        ReaderWriterPools {
            reader: pool.clone(),
            writer: pool,
        }
    }

    /// A pair from a distinct reader + writer (reader/writer separation). Mirrors `readerWriterPair`.
    // @implements RW-1
    pub fn split(
        reader: Arc<dyn Driver + Send + Sync>,
        writer: Arc<dyn Driver + Send + Sync>,
    ) -> Self {
        ReaderWriterPools { reader, writer }
    }
}

// ── The connection registry (C2) — name → reader/writer pools ──────────────────

/// The reserved name of the DEFAULT (unnamed) connection. An `intent.db` of `None` uses this.
/// Mirrors the TS `DEFAULT_CONNECTION`.
// @implements GEN-6
pub const DEFAULT_CONNECTION: &str = "default";

/// A connection name reduced to its effective identity: unnamed ⇒ [`DEFAULT_CONNECTION`].
// @implements GEN-6
fn effective_connection(db: Option<&str>) -> &str {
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
/// ([`ExecutionContext::with_connection_name`](crate::seam::ExecutionContext::with_connection_name)).
/// An UNNAMED statement agrees with any transaction — the ordinary in-body statement, which every
/// named-DB tx gate pins — and one naming the SAME database agrees too. Mirrors the TS `assertTxDbAgrees`.
// @implements GEN-6, GEN-6-1
pub fn assert_tx_db_agrees(db: Option<&str>, tx_db: Option<&str>) -> Result<(), SqlFailure> {
    if db.is_none() {
        return Ok(());
    }
    let (want, open) = (effective_connection(db), effective_connection(tx_db));
    if want == open {
        return Ok(());
    }
    Err(SqlFailure {
        wrapped: None,
        kind: "driver_error".into(),
        policy: "fail".into(),
        sqlite_code: None,
        message: format!(
            "scp connection routing: a statement names connection '{want}', but it is executing \
             inside a transaction opened on '{open}' — a transaction is ONE connection on ONE \
             database, so the two cannot both be honored. Open the transaction on '{want}', or \
             issue the statement outside it."
        ),
    })
}

/// Reject a statement that NAMES a database on a context that holds NO connection registry (the base
/// [`crate::seam::for_driver`] path). The companion of [`ConnectionRegistry::pair_for`]'s
/// unknown-name failure, and for the same reason: an unresolvable name must be LOUD, because the
/// alternative is running the statement against whatever single driver the context happens to hold — a
/// DIFFERENT database than the statement's model declares (#217). `None` (the default connection) is the
/// single-driver case itself and passes. Mirrors the TS `assertRoutableNamedDb` / go `namedDBUnroutable`.
// @implements GEN-6, GEN-6-1
pub fn assert_routable_named_db(
    db: Option<&str>,
    context_description: &str,
) -> Result<(), SqlFailure> {
    match db {
        None => Ok(()),
        Some(DEFAULT_CONNECTION) => Ok(()),
        Some(name) => Err(SqlFailure {
            wrapped: None,
            kind: "driver_error".into(),
            policy: "fail".into(),
            sqlite_code: None,
            message: format!(
                "scp connection routing: a statement names connection '{name}', but it is executing on \
                 {context_description} — there is no connection registry to resolve the name against. \
                 Build the context from a RoutingConfig (set_config/ConnectionRegistry), or drop the \
                 connection tag on the model."
            ),
        }),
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
// @implements GEN-6, RW-1
#[derive(Clone, Default)]
pub struct ConnectionRegistry {
    connections: BTreeMap<String, ReaderWriterPools>,
}

// @implements GEN-6, RW-1
impl ConnectionRegistry {
    /// Build a registry from an explicit name → pools map. Mirrors the TS `new ConnectionRegistry`.
    // @implements GEN-6, RW-1
    pub fn new(connections: BTreeMap<String, ReaderWriterPools>) -> Self {
        ConnectionRegistry { connections }
    }

    /// Build a registry from ONE driver as the default connection (reader === writer) — the
    /// backward-compat path. Mirrors the TS `ConnectionRegistry.singleDefault`.
    // @implements GEN-6, RW-1
    pub fn single_default(pool: Arc<dyn Driver + Send + Sync>) -> Self {
        let mut connections = BTreeMap::new();
        connections.insert(
            DEFAULT_CONNECTION.to_string(),
            ReaderWriterPools::single(pool),
        );
        ConnectionRegistry { connections }
    }

    /// Start an incremental builder from a default connection's pools. Mirrors `ConnectionRegistry.fromDefault`.
    // @implements GEN-6, RW-1
    pub fn from_default(pools: ReaderWriterPools) -> ConnectionRegistryBuilder {
        ConnectionRegistryBuilder::new().add(DEFAULT_CONNECTION, pools)
    }

    /// The reader/writer pair for `name` (or [`DEFAULT_CONNECTION`] when `None`). Loud on a missing
    /// name (mirrors the TS `pairFor`).
    // @implements GEN-6, RW-1, GEN-6-1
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
            SqlFailure {
                wrapped: None,
                kind: "driver_error".into(),
                policy: "fail".into(),
                sqlite_code: None,
                message: format!(
                    "scp connection routing: no connection registered under name '{key}' \
                     (known: {known}). Register it via setConfig/ConnectionRegistry, or drop the \
                     connection tag on the bundle/model."
                ),
            }
        })
    }

    /// The registered connection names (deterministic order; diagnostics / close). Mirrors `names`.
    // @implements GEN-6
    pub fn names(&self) -> Vec<&str> {
        self.connections.keys().map(|k| k.as_str()).collect()
    }
}

/// Incremental [`ConnectionRegistry`] builder (name → pools). Mirrors the TS `ConnectionRegistryBuilder`.
// @implements GEN-6, RW-1
#[derive(Default)]
pub struct ConnectionRegistryBuilder {
    connections: BTreeMap<String, ReaderWriterPools>,
}

// @implements GEN-6, RW-1
impl ConnectionRegistryBuilder {
    // @implements GEN-6, RW-1
    pub fn new() -> Self {
        ConnectionRegistryBuilder::default()
    }

    /// Register `name` → its reader/writer pools (chainable). Re-adding a name overwrites it.
    // @implements GEN-6, RW-1
    pub fn add(mut self, name: &str, pools: ReaderWriterPools) -> Self {
        self.connections.insert(name.to_string(), pools);
        self
    }

    /// Finalize into an immutable [`ConnectionRegistry`]. Loud if empty (must have the default).
    // @implements GEN-6, RW-1
    pub fn build(self) -> Result<ConnectionRegistry, SqlFailure> {
        if self.connections.is_empty() {
            return Err(SqlFailure {
                wrapped: None,
                kind: "driver_error".into(),
                policy: "fail".into(),
                sqlite_code: None,
                message:
                    "scp connection routing: ConnectionRegistry must have at least the default \
                          connection"
                        .into(),
            });
        }
        Ok(ConnectionRegistry::new(self.connections))
    }
}

// ── The request scope's connection table ─────────────────────────────────────────

/// The pool key of a [`Driver`]: its [`Driver::scope_key`], else its data address. One pool ⇒ one key, so a
/// reader and a writer that are the same pool share one held connection.
// @implements REQ-2
pub(crate) fn pool_key(driver: &dyn Driver) -> usize {
    driver
        .scope_key(crate::driver::sealed::Seal)
        .unwrap_or_else(|| (driver as *const dyn Driver).cast::<()>() as usize)
}

/// A connection held by a scope, with the pool that keeps its driver alive.
///
/// The driver borrow of the connection is erased to `'static`. `owner` is the pool's `Arc` when the
/// connection came from a routed pool: the held connection is released first, and only then the `Arc`
/// is dropped, so the driver lives as long as the connection does. A driver with a [`Driver::scope_key`]
/// hands out connections that borrow nothing of it, held without an `Arc` until the scope ends. Any other
/// ctx with a single `&dyn Driver` has no `Arc`; its connections are returned before the
/// [`with_ambient_context`] that decided the scope's identity ends ([`enter_scope`]), while that ctx's
/// borrow of the driver is alive.
///
/// [`with_ambient_context`]: crate::leaves::with_ambient_context
// @implements REQ-2
pub(crate) struct HeldConnection {
    /// Which connection this is: no two of a process have the same number.
    pub(crate) number: u64,
    /// The application has a transaction open on it that it began itself.
    begun_by_hand: bool,
    conn: Box<dyn TxConnection + Send + 'static>,
    owner: Option<Arc<dyn Driver + Send + Sync>>,
}

// @implements REQ-2
impl HeldConnection {
    /// Hold `conn`, acquired from the driver that `owner` keeps alive (or from a ctx's borrowed driver
    /// when `owner` is `None`).
    ///
    /// # Safety
    /// With `owner` set, the driver outlives the connection (the `Arc` is dropped after the release).
    /// With `owner` `None`, either the driver has a [`Driver::scope_key`] (its connection borrows nothing of it),
    /// or the caller holds it only in a scope whose end, or whose deciding
    /// `with_ambient_context`'s end, returns it while the ctx still borrows the driver: only a ctx whose
    /// [`crate::seam::ExecutionContext::scope_identity`] equals the innermost scope's identity
    /// puts connections in the table ([`scope_use`]), and [`enter_scope`] returns the connections of
    /// a borrowed-driver ctx when the call that decided that identity ends.
    // @implements REQ-2
    pub(crate) unsafe fn new<'a>(
        conn: Box<dyn TxConnection + Send + 'a>,
        owner: Option<Arc<dyn Driver + Send + Sync>>,
    ) -> Self {
        static NUMBER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        HeldConnection {
            number: NUMBER.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            begun_by_hand: false,
            conn: std::mem::transmute::<
                Box<dyn TxConnection + Send + 'a>,
                Box<dyn TxConnection + Send + 'static>,
            >(conn),
            owner,
        }
    }

    // @implements REQ-2
    pub(crate) fn connection(&mut self) -> &mut dyn TxConnection {
        self.conn.as_mut()
    }

    /// Return the connection to its pool (destroy it when `poison`), then let go of the driver.
    // @implements REQ-2
    pub(crate) fn release(self, poison: bool) {
        let HeldConnection {
            mut conn,
            owner,
            begun_by_hand,
            ..
        } = self;
        // A transaction the application began on a connection of a pool and left open must not be the next request's. SQLite
        // fails the ROLLBACK of one that has ended by itself.
        let left = begun_by_hand && !poison && owner.is_some();
        let poison = poison
            || left
                && conn
                    .run("ROLLBACK", &[])
                    .is_err_and(|e| !e.message.contains("no transaction is active"));
        let _ = conn.release(poison);
        drop(owner);
    }
}

/// What a scope keeps: the driver set it belongs to, the connections by pool, and the pools whose
/// WRITER has been used. A request moves it between the threads that serve it (it is `Send`).
// @implements REQ-2, REQ-3
#[derive(Default)]
pub(crate) struct ScopeTable {
    /// Which driver set the scope belongs to ([`crate::seam::ExecutionContext::scope_identity`]).
    /// `None` until the first ctx that can keep connections uses the scope.
    identity: Option<usize>,
    conns: HashMap<usize, HeldConnection>,
    /// Writer pools used in this scope: every later read of that database runs on its writer.
    writer_used: std::collections::HashSet<usize>,
}

// @implements REQ-2
impl ScopeTable {
    /// Return every held connection to its pool.
    // @implements REQ-2
    pub(crate) fn release_all(self) {
        for (_, conn) in self.conns {
            conn.release(false);
        }
    }
}

/// One scope on this thread: its table and how the calls into it nest.
// @implements REQ-2, REQ-4
struct ScopeFrame {
    table: ScopeTable,
    /// Nesting depth of [`enter_scope`] calls that joined this frame.
    depth: usize,
    /// Set when a ctx without pool `Arc`s decided the identity: the depth below which that ctx's
    /// `with_ambient_context` has ended and its connections are returned.
    borrowed_until: Option<usize>,
}

// @implements REQ-1, REQ-2, REQ-4
thread_local! {
    /// The current thread's scopes, innermost last. A scope's frame lives on the thread that runs
    /// inside it; a request's table moves to the thread of each call ([`RequestScope::run`]).
    static SCOPES: std::cell::RefCell<Vec<ScopeFrame>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Guard of a request scope. On drop, the outermost scope returns every held connection to its pool
/// (also on unwind); the end of the call that decided a borrowed-driver ctx's scope returns that ctx's.
// @implements REQ-1, REQ-2
pub(crate) struct ConnectionScope(());

/// Enter a request scope. `borrowed` says the ctx holds its driver only by borrow (no routing, so no pool
/// `Arc`, and the driver has no [`Driver::scope_key`]): such a ctx keeps connections only in a scope decided
/// by its own `identity` (its driver), and the call that decided it returns them when it ends, even inside
/// a longer scope. Any other ctx joins whatever scope is open and its connections are held until the scope
/// ends. `None` is a scope opened without a ctx ([`crate::middleware::with_middleware_scope`]): it joins
/// an existing scope, else opens an undecided one. The outermost end returns every held connection.
// @implements REQ-1, REQ-4
pub(crate) fn enter_scope(identity: Option<usize>, borrowed: bool) -> ConnectionScope {
    SCOPES.with(|s| {
        let mut s = s.borrow_mut();
        match (s.last_mut(), identity) {
            (Some(top), None) => top.depth += 1,
            (Some(top), Some(_)) if !borrowed => top.depth += 1,
            (Some(top), Some(id))
                if top.table.identity.is_none() || top.table.identity == Some(id) =>
            {
                if top.table.identity.is_none() {
                    top.table.identity = Some(id);
                    top.borrowed_until = Some(top.depth + 1);
                }
                top.depth += 1;
            }
            _ => s.push(ScopeFrame {
                table: ScopeTable {
                    identity: if borrowed { identity } else { None },
                    ..ScopeTable::default()
                },
                depth: 1,
                borrowed_until: None,
            }),
        }
    });
    ConnectionScope(())
}

// @implements REQ-2, REQ-4
impl Drop for ConnectionScope {
    // @implements REQ-2, REQ-4
    fn drop(&mut self) {
        let returned = SCOPES.with(|s| {
            let mut s = s.borrow_mut();
            let top = s.last_mut()?;
            top.depth -= 1;
            if top.depth == 0 {
                return s.pop().map(|f| f.table);
            }
            if top.borrowed_until.is_some_and(|until| top.depth < until) {
                // The ctx that decided this scope ended: its borrowed driver is not kept any further, so
                // the connections taken from it go back and the scope is undecided again.
                top.borrowed_until = None;
                top.table.identity = None;
                let borrowed: Vec<usize> = top
                    .table
                    .conns
                    .iter()
                    .filter(|(_, c)| c.owner.is_none())
                    .map(|(k, _)| *k)
                    .collect();
                let mut returned = ScopeTable::default();
                for k in borrowed {
                    if let Some(c) = top.table.conns.remove(&k) {
                        returned.conns.insert(k, c);
                    }
                }
                return Some(returned);
            }
            None
        });
        if let Some(table) = returned {
            table.release_all();
        }
    }
}

/// Run `f` inside a connection scope that no ctx has decided yet (the connection part of
/// [`crate::middleware::with_middleware_scope`]).
#[cfg(test)]
pub(crate) fn request_scope<R>(f: impl FnOnce() -> R) -> R {
    let _scope = enter_scope(None, false);
    f()
}

/// How a statement of a ctx relates to the scopes of this thread.
// @implements REQ-1
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ScopeUse {
    /// No scope is open: the statement is an error.
    Outside,
    /// The scope keeps this ctx's connections.
    Held,
    /// A scope is open but keeps no connection for this ctx (it holds its driver only by borrow and
    /// no `with_ambient_context` of it decided the scope): the statement
    /// takes a connection of its own.
    PerStatement,
}

/// Which way a statement of the ctx goes. A ctx with pool `Arc`s (`owned`) always uses the open scope;
/// one without uses it only when its own `with_ambient_context` decided it (`identity` is its driver).
// @implements REQ-1
pub(crate) fn scope_use(identity: usize, owned: bool) -> ScopeUse {
    SCOPES.with(|s| {
        let s = s.borrow();
        let Some(top) = s.last() else {
            return ScopeUse::Outside;
        };
        if owned || top.table.identity == Some(identity) {
            ScopeUse::Held
        } else {
            ScopeUse::PerStatement
        }
    })
}

/// Is a request scope open on this thread?
// @implements REQ-1
pub(crate) fn scope_active() -> bool {
    SCOPES.with(|s| !s.borrow().is_empty())
}

/// Take the scope's held connection of pool `key`, if any (it is put back with [`scope_put`]).
// @implements REQ-2
pub(crate) fn scope_take(key: usize) -> Option<HeldConnection> {
    SCOPES.with(|s| s.borrow_mut().last_mut()?.table.conns.remove(&key))
}

/// Hand a connection back to the scope's table. When the table already holds one for the pool, or no
/// scope is active, it is returned to its pool instead.
// @implements REQ-2
pub(crate) fn scope_put(key: usize, conn: HeldConnection) {
    let rejected = SCOPES.with(|s| match s.borrow_mut().last_mut() {
        Some(top) if !top.table.conns.contains_key(&key) => {
            top.table.conns.insert(key, conn);
            None
        }
        _ => Some(conn),
    });
    if let Some(conn) = rejected {
        conn.release(false);
    }
}

/// The number of the scope's held connection of pool `key`.
// @implements TX-7
pub(crate) fn scope_held_number(key: usize) -> Option<u64> {
    SCOPES.with(|s| {
        s.borrow()
            .last()?
            .table
            .conns
            .get(&key)
            .map(|held| held.number)
    })
}

/// Has the application a transaction open that it began itself on the scope's held connection of pool `key`? `now`: it has from
/// here on, or no longer.
// @implements TX-10-3
pub(crate) fn scope_begun_by_hand(key: usize, now: Option<bool>) -> bool {
    SCOPES.with(|s| {
        let mut scopes = s.borrow_mut();
        let Some(held) = (scopes.last_mut()).and_then(|scope| scope.table.conns.get_mut(&key))
        else {
            return false;
        };
        held.begun_by_hand = now.unwrap_or(held.begun_by_hand);
        held.begun_by_hand
    })
}

/// Destroy the scope's held connection of pool `key` (it is not usable any more).
// @implements REQ-2
pub(crate) fn scope_discard(key: usize) {
    if let Some(conn) = scope_take(key) {
        conn.release(true);
    }
}

/// Record that the writer pool `key` was used in this scope.
// @implements REQ-3, RW-2
pub(crate) fn scope_mark_writer(key: usize) {
    SCOPES.with(|s| {
        if let Some(top) = s.borrow_mut().last_mut() {
            top.table.writer_used.insert(key);
        }
    });
}

// @implements REQ-3, RW-2
fn scope_writer_used(key: usize) -> bool {
    SCOPES.with(|s| {
        s.borrow()
            .last()
            .is_some_and(|top| top.table.writer_used.contains(&key))
    })
}

// @implements REQ-1, REQ-2
#[cfg(feature = "web")]
/// The table of one web request, kept between the calls that serve it. At most one call holds it at a
/// time ([`RequestScope::run`]); the others wait.
pub(crate) struct RequestScope {
    state: std::sync::Mutex<RequestState>,
    returned: std::sync::Condvar,
    wait: std::time::Duration,
}

// @implements REQ-1, REQ-2
#[cfg(feature = "web")]
struct RequestState {
    /// The table, unless a call holds it.
    table: Option<ScopeTable>,
    ended: bool,
    /// The writer pools the request used, kept once it has ended: a call that runs after the end takes
    /// its connections from the writer of a database the request wrote to.
    writers_used: std::collections::HashSet<usize>,
}

// @implements REQ-2
#[cfg(feature = "web")]
/// The table did not come back within the wait: another call of the same request holds it.
#[derive(Debug)]
pub(crate) struct ScopeBusy;

// @implements REQ-1, REQ-2
#[cfg(feature = "web")]
impl RequestScope {
    /// A request scope whose calls wait up to `wait` for each other (the pool's bound on getting a
    /// connection).
    // @implements REQ-1, REQ-2
    pub(crate) fn new(wait: std::time::Duration) -> Self {
        RequestScope {
            state: std::sync::Mutex::new(RequestState {
                table: Some(ScopeTable::default()),
                ended: false,
                writers_used: std::collections::HashSet::new(),
            }),
            returned: std::sync::Condvar::new(),
            wait,
        }
    }

    // @implements REQ-2
    fn lock(&self) -> std::sync::MutexGuard<'_, RequestState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Run `f` on this thread with the request's table as the innermost scope: a ctx used inside joins
    /// it, and the table goes back to the request when `f` ends. A call that finds the table in use
    /// waits for it. After the request has ended a call runs on a table of its own (the writer pools the
    /// request used stay in use), which is released when the call ends.
    // @implements REQ-1, REQ-2
    pub(crate) fn run<R>(&self, f: impl FnOnce() -> R) -> Result<R, ScopeBusy> {
        let table = {
            let mut state = self.lock();
            let deadline = std::time::Instant::now() + self.wait;
            loop {
                if let Some(t) = state.table.take() {
                    break t;
                }
                if state.ended {
                    break ScopeTable {
                        writer_used: state.writers_used.clone(),
                        ..ScopeTable::default()
                    };
                }
                let now = std::time::Instant::now();
                if now >= deadline {
                    return Err(ScopeBusy);
                }
                state = self
                    .returned
                    .wait_timeout(state, deadline - now)
                    .unwrap_or_else(|e| e.into_inner())
                    .0;
            }
        };
        SCOPES.with(|s| {
            s.borrow_mut().push(ScopeFrame {
                table,
                depth: 1,
                borrowed_until: None,
            });
        });
        struct Leave<'a>(&'a RequestScope);
        impl Drop for Leave<'_> {
            fn drop(&mut self) {
                let table = SCOPES.with(|s| s.borrow_mut().pop().map(|f| f.table));
                let Some(table) = table else { return };
                let mut state = self.0.lock();
                if state.ended {
                    state.writers_used.extend(table.writer_used.iter().copied());
                    drop(state);
                    table.release_all();
                } else {
                    state.table = Some(table);
                    drop(state);
                    self.0.returned.notify_one();
                }
            }
        }
        let _leave = Leave(self);
        Ok(f())
    }

    /// The request is over. Returns the table when no call holds it (the caller releases it); a call
    /// that holds it releases it when it ends.
    // @implements REQ-2
    pub(crate) fn end(&self) -> Option<ScopeTable> {
        let mut state = self.lock();
        state.ended = true;
        let table = state.table.take();
        if let Some(t) = &table {
            state.writers_used.extend(t.writer_used.iter().copied());
        }
        drop(state);
        self.returned.notify_all();
        table
    }
}

// ── The routing config a PooledContext carries (C1+C2+C3) ──────────────────────

/// The routing configuration a routed [`ExecutionContext`](crate::seam) carries to complete
/// its `connection_for(intent)` resolution (steps 2-4): the multi-DB [`ConnectionRegistry`]. Absent (the
/// base [`for_driver`](crate::seam::for_driver) ctx) ⇒ the ctx resolves straight to its single
/// driver — the byte-identical Phase A/B path. Mirrors the TS [`RoutingConfig`].
// @implements RW-1, RW-2, GEN-6
pub struct RoutingConfig {
    pub registry: ConnectionRegistry,
}

// @implements RW-1
impl RoutingConfig {
    /// Build a routing config over a single driver (default-only registry, reader === writer) — the
    /// explicit single-pool form (byte-identical routing to the base ctx). Useful for a ctx that wants the
    /// registry surface without reader/writer separation.
    // @implements RW-1
    pub fn single(pool: Arc<dyn Driver + Send + Sync>) -> Self {
        RoutingConfig {
            registry: ConnectionRegistry::single_default(pool),
        }
    }
}

// ── The core resolution (steps 2-4) — the ONE routing function the ports mirror ─

/// Resolve WHICH pool (a [`Driver`]) serves a statement given its [`StatementIntent`] and the routing
/// config + the `in_writer_scope` flag (a writer scope of the statement's database) — the completion of `connection_for`'s steps 2-4 (step 1, the
/// tx-pin, is handled by the ctx BEFORE calling this). The order (mirror the TS `resolvePool`):
///
///   1. **named-DB** (`intent.db`) selects the [`ReaderWriterPools`] pair (loud on unknown name).
///   2. within that pair: a WRITE ⇒ the writer pool.
///   3. a READ in a writer scope of that database OR in a request scope that used its writer ⇒ the writer
///      pool (read-your-writes).
///   4. otherwise a READ ⇒ the reader pool.
///
/// Single-pool (reader === writer) ⇒ every branch returns the SAME `Arc` (backward-compat). Returns a
/// borrowed `&Arc<dyn Driver>` from the registry so the caller (the ctx seam) can build a
/// [`DriverConnection`](crate::seam::DriverConnection) over it without cloning per statement.
///
/// `in_writer_scope` is threaded EXPLICITLY (the approved rust-idiomatic decision — no task-local; the
/// TS reads an async-local `inWriterScope()`). The ctx carries it as a field derived by
/// [`ExecutionContext::with_writer`](crate::seam).
// @implements RW-1, RW-2, RW-3, REQ-3, GEN-6
pub fn resolve_pool<'r>(
    intent: &StatementIntent,
    routing: &'r RoutingConfig,
    in_writer_scope: bool,
) -> Result<&'r Arc<dyn Driver + Send + Sync>, SqlFailure> {
    let pair = routing.registry.pair_for(intent.db.as_deref())?;
    let writer_key = pool_key(pair.writer.as_ref());
    // A request scope of this routing config remembers the databases whose writer it used: from then on
    // the scope reads them from the writer, however the destination was decided.
    let in_scope = scope_active();
    let to_writer = |pool: &'r Arc<dyn Driver + Send + Sync>| {
        if in_scope {
            scope_mark_writer(writer_key);
        }
        Ok(pool)
    };
    if intent.write {
        return to_writer(&pair.writer); // writes always to the writer
    }
    if in_writer_scope || (in_scope && scope_writer_used(writer_key)) {
        return to_writer(&pair.writer); // read-your-writes
    }
    Ok(&pair.reader) // plain read → reader
}

// ── setConfig / PoolFactory / closeAllPools (C3 public surface) ────────────────

/// A built pool: the [`Driver`] (owning its internal connection pool) as an `Arc` (shared reader ===
/// writer, or a distinct writer), plus the SIZING config it was built with (so the caller can wrap it
/// for its settings). Mirrors the TS
/// factory return `{ pool, close }` — in rust the "close" is dropping the `Arc` (a live driver's pool
/// closes on drop), so a separate closer is not returned; [`RoutingHandle::close`] drops all drivers.
// @implements CONF-8
pub struct BuiltPool {
    /// The constructed driver (its pool sized/keepAlive-applied AT CONSTRUCTION — the sole cap source).
    pub pool: Arc<dyn Driver + Send + Sync>,
}

/// The role a pool is being built for (reader vs writer replica split). Mirrors the TS factory `role`.
// @implements RW-1
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PoolRole {
    Reader,
    Writer,
}

/// A driver's pool FACTORY (Phase C / #88 — the rust analogue of the TS `PoolFactory`): BUILD a pool
/// from a [`ResolvedConnectionConfig`] + a [`PoolRole`], returning the constructed [`Driver`]. This is
/// where the CONSTRUCTION knobs — pool sizing (`min_pool`/`max_pool`) + `keep_alive` — reach the real
/// driver (`PostgresDriver::connect_with_config` / `MysqlDriver::connect_with_config`), because those
/// are pool-CONSTRUCTION options a pre-built pool can no longer accept. [`build_routing_config`] OWNS
/// the call to this factory with the RESOLVED config, so the configured sizing is the SOLE source of
/// the pool's cap — there is no second raw pool-construction path. `role` lets a factory build a
/// distinct replica pool for the reader vs. the writer (e.g. a different host) while sharing the sizing
/// config; a factory that returns the SAME driver for both roles collapses to single-pool.
///
/// The module stays driver-AGNOSTIC: the factory is supplied by the caller (this module constructs no
/// live driver — `pg_pool_factory` / `mysql_pool_factory` live behind the `livedb` feature). `Fn` (not
/// `FnMut`) + `Send + Sync` so a builder can call it once per role.
// @implements CONF-1, CONF-8
pub type PoolFactory<'f> =
    dyn Fn(&ResolvedConnectionConfig, PoolRole) -> Result<BuiltPool, SqlFailure> + 'f;

/// One connection's inputs to [`build_routing_config`] (Phase C / #88 — the rust analogue of the TS
/// `ConnectionSetup`): its NAME (default when absent), its [`ConnectionConfig`], a [`PoolFactory`] that
/// `build_routing_config` CALLS with the resolved config to construct the pool(s) — so sizing/keepAlive
/// are applied at construction and the config is the sole cap source — and whether to build a distinct
/// writer pool (reader/writer replica split).
// @implements CONF-1, GEN-6, RW-1
pub struct ConnectionSetup<'f> {
    /// The connection name (default connection when `None`).
    pub name: Option<String>,
    /// The connection config (connection params + sizing + keepAlive + session knobs).
    pub config: ConnectionConfig,
    /// The driver pool factory (called by `build_routing_config` with the resolved config).
    pub pool_factory: &'f PoolFactory<'f>,
    /// Build a distinct writer pool via the factory (replica split). Default false ⇒ reader === writer.
    pub separate_writer: bool,
}

/// A handle owning the constructed [`RoutingConfig`] + all its pools, with an explicit
/// [`RoutingHandle::close`] that drops every pool (closing each driver's internal connection pool). The
/// rust analogue of the TS `{ routing, close }`. Because a live driver's pool closes on `Drop`, `close`
/// simply drops the routing (and thus all `Arc`s). Deref to the [`RoutingConfig`] for building a ctx.
// @implements CONF-1-1
pub struct RoutingHandle {
    routing: RoutingConfig,
}

// @implements CONF-1-1
impl RoutingHandle {
    /// The [`RoutingConfig`] to build a routed ctx from
    /// ([`for_routing`](crate::seam::for_routing)).
    // @implements CONF-1
    pub fn routing(&self) -> &RoutingConfig {
        &self.routing
    }

    /// The routing a handle owns, taken out of it (the pools stay alive through its `Arc`s).
    // @implements CONF-1
    pub(crate) fn into_routing(self) -> RoutingConfig {
        self.routing
    }

    /// Close every constructed pool (drops all driver `Arc`s ⇒ each internal pool closes). Consumes the
    /// handle. Mirrors the TS `closeAllPools`. After close, a ctx built from this routing must not be
    /// used (its drivers are gone).
    // @implements CONF-1-1
    pub fn close(self) {
        drop(self.routing);
    }
}

/// The C3 `setConfig`: build a [`RoutingConfig`] (the registry) from one or more
/// [`ConnectionSetup`]s, CONSTRUCTING each pool via its [`PoolFactory`] with the RESOLVED config — so
/// `min_pool`/`max_pool`/`keep_alive` are applied AT CONSTRUCTION (the config is the SOLE source of the
/// cap): the query timeout, the search path and the charset travel in each connection's own startup.
/// Mirrors the TS `buildRoutingConfig`.
///
/// The setup named `default` (or the first unnamed) is the default connection. Returns a
/// [`RoutingHandle`] owning the routing + all pools (`close()` drops them).
// @implements CONF-1, CONF-1-1, RW-1, GEN-6
pub fn build_routing_config(setups: Vec<ConnectionSetup<'_>>) -> Result<RoutingHandle, SqlFailure> {
    if setups.is_empty() {
        return Err(SqlFailure {
            wrapped: None,
            kind: "driver_error".into(),
            policy: "fail".into(),
            sqlite_code: None,
            message: "scp setConfig: at least one connection setup is required".into(),
        });
    }
    // A TLS setting must not be dropped without notice: every setup is looked at before a pool is built.
    for s in &setups {
        let driver = s.config.driver.unwrap_or(ConfigDialect::Postgres);
        if driver != ConfigDialect::Mysql && s.config.mysql.is_some() {
            return Err(SqlFailure {
                wrapped: None,
                kind: "driver_error".into(),
                policy: "fail".into(),
                sqlite_code: None,
                message: format!(
                    "litedbmodel: Mysql settings (TLS, public key) apply to MySQL only (driver {})",
                    format!("{driver:?}").to_lowercase()
                ),
            });
        }
        if driver != ConfigDialect::Postgres
            && s.config.postgres.as_ref().is_some_and(|p| p.ssl.is_some())
        {
            return Err(SqlFailure {
                wrapped: None,
                kind: "driver_error".into(),
                policy: "fail".into(),
                sqlite_code: None,
                message: format!(
                    "litedbmodel: Postgres settings (TLS) apply to PostgreSQL only (driver {})",
                    format!("{driver:?}").to_lowercase()
                ),
            });
        }
    }
    let mut builder = ConnectionRegistryBuilder::new();
    for s in setups {
        let resolved = s.config.resolve();
        // CONSTRUCT the reader pool from the resolved config (sizing/keepAlive land at construction).
        let reader_built = (s.pool_factory)(&resolved, PoolRole::Reader)?;
        let reader = reader_built.pool;
        let pair = if s.separate_writer {
            let writer_built = (s.pool_factory)(&resolved, PoolRole::Writer)?;
            let writer = writer_built.pool;
            ReaderWriterPools::split(reader, writer)
        } else {
            ReaderWriterPools::single(reader) // reader === writer (one constructed pool)
        };
        builder = builder.add(s.name.as_deref().unwrap_or(DEFAULT_CONNECTION), pair);
    }
    let routing = RoutingConfig {
        registry: builder.build()?,
    };
    Ok(RoutingHandle { routing })
}

/// A [`PoolFactory`] for the live PostgreSQL driver (Phase C / #88): constructs a [`PostgresDriver`]
/// from a [`ResolvedConnectionConfig`] via `connect_with_config`, applying the pool SIZING (`max_pool`)
/// and keepAlive AT CONSTRUCTION — the config is the sole cap source. `role` is accepted for the
/// reader/writer replica split (the caller may vary host per role via the config it passes); behind
/// the `livedb` feature (needs the live driver crates).
// @implements CONF-1, CONF-8
#[cfg(feature = "livedb")]
pub fn pg_pool_factory(
) -> impl Fn(&ResolvedConnectionConfig, PoolRole) -> Result<BuiltPool, SqlFailure> {
    |config: &ResolvedConnectionConfig, _role: PoolRole| {
        let driver = crate::livedb::PostgresDriver::connect_with_config(config)?;
        Ok(BuiltPool {
            pool: Arc::new(driver),
        })
    }
}

/// A [`PoolFactory`] for the live MySQL driver (Phase C / #88): constructs a [`MysqlDriver`] from a
/// [`ResolvedConnectionConfig`] via `connect_with_config`, applying the pool SIZING (`max_pool` /
/// `min_pool`) AT CONSTRUCTION. Behind the `livedb` feature.
// @implements CONF-1, CONF-8
#[cfg(feature = "livedb")]
pub fn mysql_pool_factory(
) -> impl Fn(&ResolvedConnectionConfig, PoolRole) -> Result<BuiltPool, SqlFailure> {
    |config: &ResolvedConnectionConfig, _role: PoolRole| {
        let driver = crate::livedb::MysqlDriver::connect_with_config(config)?;
        Ok(BuiltPool {
            pool: Arc::new(driver),
        })
    }
}

/// A [`PoolFactory`] for SQLite: a pool of connections to the database file of the config
/// ([`crate::livedb::SqlitePool`]; an in-memory database is a pool of its one connection). Behind the
/// `livedb` feature, as the pools of the server databases.
// @implements TX-12, CONF-8
#[cfg(feature = "livedb")]
pub(crate) fn sqlite_pool_factory(
) -> impl Fn(&ResolvedConnectionConfig, PoolRole) -> Result<BuiltPool, SqlFailure> {
    |config: &ResolvedConnectionConfig, _role: PoolRole| {
        let driver = crate::livedb::SqlitePool::connect_with_config(config)?;
        Ok(BuiltPool {
            pool: Arc::new(driver),
        })
    }
}

// ── Unit tests (no DB) — the pure routing / config surface ─────────────────────

/// The no-DB pool stand-in the routing tests resolve against, shared with the leaf-transport tests
/// (`crate::leaves`) so there is ONE stub driver in the crate rather than a copy per test module.
#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use crate::cell::WireValue;
    use crate::driver::{PreparedStatement, RunInfo};
    use crate::seam::TxConnection;
    use crate::value::Value;
    use std::sync::Mutex;

    /// The ordered `"<pool>:<seam>"` stream the pools of ONE routing config append to: which pool
    /// served each statement and which driver seam (`all` = rows, `run` = the write summary) it took.
    /// It is how a test observes WHERE a statement went with no DB in the picture.
    pub(crate) type SeamLog = Arc<Mutex<Vec<String>>>;

    /// A stub driver. For the routing tests its only use is `Arc`-identity (they assert WHICH driver a
    /// resolution returns via `Arc::ptr_eq`) and it is built without a log; built WITH one
    /// ([`recording_stub`]) it records every statement it serves, which is what lets a test drive the
    /// real leaf transport and read back the pool that answered.
    struct StubDriver {
        label: &'static str,
        log: Option<SeamLog>,
        /// The SQL this driver REFUSES to serve (a loud [`SqlFailure`] from both seams) — how a test
        /// makes one specific statement, e.g. the runtime's own `ROLLBACK`, fail.
        fail_on: Option<&'static str>,
    }
    struct StubStmt {
        label: &'static str,
        log: Option<SeamLog>,
        sql: String,
        fail_on: Option<&'static str>,
    }
    impl StubStmt {
        fn record(&self, seam: &str) -> Result<(), SqlFailure> {
            if let Some(log) = &self.log {
                log.lock().unwrap().push(format!("{}:{}", self.label, seam));
            }
            if self.fail_on == Some(self.sql.as_str()) {
                return Err(SqlFailure {
                    wrapped: None,
                    kind: "driver_error".into(),
                    policy: "fail".into(),
                    sqlite_code: None,
                    message: format!("stub driver refuses `{}`", self.sql),
                });
            }
            Ok(())
        }
    }
    impl PreparedStatement for StubStmt {
        fn all(&mut self, _p: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
            self.record("all")?;
            Ok(Vec::new())
        }
        fn run(&mut self, _p: &[Value]) -> Result<RunInfo, SqlFailure> {
            self.record("run")?;
            Ok(RunInfo {
                changes: 0,
                last_insert_rowid: 0,
            })
        }
    }
    impl Driver for StubDriver {
        fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_> {
            Box::new(StubStmt {
                label: self.label,
                log: self.log.clone(),
                sql: sql.to_string(),
                fail_on: self.fail_on,
            })
        }
        fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
            self.record_checkout();
            crate::driver::forwarding_tx(self)
        }
        fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
            self.record_checkout();
            crate::driver::forwarding_tx_no_begin(self)
        }
    }

    impl StubDriver {
        /// Append `"<label>:checkout"` when a transaction takes a connection OUT of this driver. rust's
        /// checkout IS `acquire_tx`/`begin_tx` (the registry holds drivers, not pools), and it had no
        /// hook — so "ONE checkout for the whole tx" could be wired but never READ. Recorded on the same
        /// [`SeamLog`] as the statements, because which driver served a statement and how many
        /// connections it handed out are the same question about the same driver.
        fn record_checkout(&self) {
            if let Some(log) = &self.log {
                log.lock().unwrap().push(format!("{}:checkout", self.label));
            }
        }
    }
    pub(crate) fn stub(label: &'static str) -> Arc<dyn Driver + Send + Sync> {
        Arc::new(StubDriver {
            label,
            log: None,
            fail_on: None,
        })
    }
    /// A [`stub`] that appends `"<label>:<seam>"` to `log` for every statement it serves.
    pub(crate) fn recording_stub(
        label: &'static str,
        log: &SeamLog,
    ) -> Arc<dyn Driver + Send + Sync> {
        Arc::new(StubDriver {
            label,
            log: Some(Arc::clone(log)),
            fail_on: None,
        })
    }
    /// A [`recording_stub`] that FAILS `fail_on` — a broken connection, modelled: it still records the
    /// statement, then refuses it. Lets a test drive the runtime's error paths (a failing `ROLLBACK`,
    /// `COMMIT` or `BEGIN`) through the production seam with no DB in the picture.
    pub(crate) fn failing_stub(
        label: &'static str,
        log: &SeamLog,
        fail_on: &'static str,
    ) -> Arc<dyn Driver + Send + Sync> {
        Arc::new(StubDriver {
            label,
            log: Some(Arc::clone(log)),
            fail_on: Some(fail_on),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::stub;
    use super::*;

    fn label_of(
        d: &Arc<dyn Driver + Send + Sync>,
        candidates: &[(&'static str, &Arc<dyn Driver + Send + Sync>)],
    ) -> &'static str {
        candidates
            .iter()
            .find(|(_, c)| Arc::ptr_eq(d, c))
            .map(|(l, _)| *l)
            .unwrap_or("?")
    }

    // @verifies CONF-8, CONF-11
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

    // @verifies GEN-6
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

    // @verifies GEN-6
    #[test]
    fn empty_registry_build_is_loud() {
        assert!(ConnectionRegistryBuilder::new().build().is_err());
    }

    // @verifies RW-1, RW-1-01
    #[test]
    fn resolve_pool_reader_writer_split() {
        let reader = stub("reader");
        let writer = stub("writer");
        let reg = ConnectionRegistry::from_default(ReaderWriterPools::split(
            reader.clone(),
            writer.clone(),
        ))
        .build()
        .unwrap();
        let routing = RoutingConfig { registry: reg };
        let cands = [("reader", &reader), ("writer", &writer)];
        // A read → reader; a write → writer.
        let r = resolve_pool(&StatementIntent::read(), &routing, false).unwrap();
        assert_eq!(label_of(r, &cands), "reader");
        let w = resolve_pool(&StatementIntent::write(), &routing, false).unwrap();
        assert_eq!(label_of(w, &cands), "writer");
        // A read in a writer scope → writer (read-your-writes).
        let rw = resolve_pool(&StatementIntent::read(), &routing, true).unwrap();
        assert_eq!(label_of(rw, &cands), "writer");
    }

    // @verifies RW-1
    #[test]
    fn resolve_pool_single_is_same_arc() {
        let pool = stub("solo");
        let routing = RoutingConfig::single(pool.clone());
        // Every branch returns the SAME Arc (backward-compat).
        let r = resolve_pool(&StatementIntent::read(), &routing, false).unwrap();
        let w = resolve_pool(&StatementIntent::write(), &routing, false).unwrap();
        assert!(Arc::ptr_eq(r, &pool));
        assert!(Arc::ptr_eq(w, &pool));
    }

    // @verifies RW-2
    #[test]
    fn named_routing_selects_the_pair() {
        let a = stub("a");
        let b = stub("b");
        let reg = ConnectionRegistry::from_default(ReaderWriterPools::single(a.clone()))
            .add("B", ReaderWriterPools::single(b.clone()))
            .build()
            .unwrap();
        let routing = RoutingConfig { registry: reg };
        // Untagged → default (a); tagged "B" → b.
        let untagged = resolve_pool(&StatementIntent::read(), &routing, false).unwrap();
        assert!(Arc::ptr_eq(untagged, &a));
        let tagged = resolve_pool(
            &StatementIntent {
                write: false,
                db: Some("B".into()),
                read: None,
            },
            &routing,
            false,
        )
        .unwrap();
        assert!(Arc::ptr_eq(tagged, &b));
        // An unknown tag is loud.
        assert!(resolve_pool(
            &StatementIntent {
                write: false,
                db: Some("ghost".into()),
                read: None,
            },
            &routing,
            false,
        )
        .is_err());
    }
}
