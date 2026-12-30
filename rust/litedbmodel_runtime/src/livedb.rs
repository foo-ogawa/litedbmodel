//! litedbmodel v2 SCP — live PostgreSQL / MySQL drivers (Rust, WS7g #36; async+pool #40).
//!
//! The SAME [`Driver`](crate::driver::Driver) seam the SQLite conformance uses, now backed by
//! ASYNC connection POOLS — restoring the old `litedbmodel.rs` execution model that the v2
//! migration had regressed to synchronous single-connection `postgres`/`mysql` crates (#40):
//!
//!   - Postgres: `tokio-postgres` + `deadpool-postgres` (`Pool::Postgres(deadpool_postgres::Pool)`
//!     in the old `.rs`). `$N` is the native placeholder and RETURNING is native — nothing to adapt.
//!   - MySQL: `sqlx` connections in a `deadpool` pool, on the tokio runtime. MySQL uses `?` natively;
//!     MySQL 8.0 has NO `RETURNING`: a write that returns the primary keys of its rows carries what gives
//!     them ([`WrittenKeys`], made where the statement is), and this seam runs that.
//!
//! ## Why the sync [`Driver`] facade over an async pool
//!
//! The runtime's [`Driver`] trait is a synchronous facade (`prepare(sql).all()/.run()`). Each live
//! driver owns a current-thread tokio [`Runtime`] and `block_on`s the pooled future. Because a
//! pool is `Clone`-cheap and internally synchronized, the driver is `Send + Sync`: DISTINCT threads
//! calling `all()` concurrently each check out a DISTINCT pooled connection, so the plan's
//! `concurrency` (default 16) becomes REAL parallel DB I/O when the executor dispatches independent
//! sibling relations in parallel through pooled driver connections.
//!
//! ## Write-tx OWNS ONE pooled connection (per-execution ownership, #76 §3)
//!
//! Transaction execution brackets the generated write chain via
//! the [`ExecutionContext`](crate::seam) seam's `with_transaction`. The seam calls
//! [`Driver::begin_tx`], which checks out ONE pooled connection, issues `BEGIN` on it, and returns an
//! OWNED [`TxConnection`] handle (the rust analogue of v1 `litedbmodel.rs` `PoolTransaction`). Every
//! statement in the tx body of the tx's own database resolves THAT owned connection (tx-DAG topological order, gate-first
//! short-circuit); the handle's `commit`/`rollback` runs `COMMIT`/`ROLLBACK` on it and releases it.
//!
//! There is NO driver-global single-slot writer any more — the removed `writer: Mutex<Option<...>>`
//! was exactly the shared slot that corrupted CONCURRENT transactions (two txs racing on one slot).
//! With per-execution ownership, concurrent `begin_tx` calls each check out a DISTINCT pooled
//! connection ⇒ isolated. Reads still check out a pooled connection per call (parallel-safe); writes
//! are NEVER parallelized (one owned connection, serial tx-DAG).

use crate::value::Value;
use deadpool_postgres::{Config as PgConfig, Pool as PgPool, Runtime as PgRuntime};
use rustls_pki_types::{pem::PemObject, CertificateDer};
use sqlx::mysql::{MySqlConnectOptions, MySqlRow, MySqlSslMode};
use sqlx::{Column, Connection as _, MySqlConnection, Row, TypeInfo, ValueRef as SqlxValueRef};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use tokio::runtime::Runtime;
use tokio_postgres::tls::{MakeTlsConnect, TlsConnect};
use tokio_postgres::types::{Kind, ToSql, Type as PgType};
use tokio_postgres::{NoTls, Socket};

use crate::cell::{WireList, WireRow, WireValue};
use crate::connection_routing::{
    ConfigDialect, MysqlOptions, ResolvedConnectionConfig, DEFAULT_CONNECT_TIMEOUT_MILLIS,
    DEFAULT_IDLE_TIMEOUT_MILLIS,
};
use crate::driver::{intern_wire_keys, Driver, PreparedStatement, RunInfo, SqliteDriver};
use crate::errors::SqlFailure;
use crate::mysql_returning::{returned, tx_effect, MysqlConnection};
use crate::postgres_tls::PgTls;
use crate::seam::{ReadSpec, TxConnection};

// @implements TX-14
fn driver_failure(msg: impl Into<String>) -> SqlFailure {
    SqlFailure::driver(msg)
}

/// A Postgres failure whose message carries the SQLSTATE when the driver error has one: tokio-postgres's `Display`
/// for a server error can abbreviate to just `db error` (notably a serialization failure surfaced at COMMIT). Its kind,
/// and whether a transaction may run again, are read from the number ([`SqlFailure::of_driver`]).
// @implements TX-14, TX-8-1
fn pg_err(context: &str, e: tokio_postgres::Error) -> SqlFailure {
    let code = e
        .as_db_error()
        .map(|db| format!(" (SQLSTATE {})", db.code().code()))
        .unwrap_or_default();
    SqlFailure::of_driver(format!("{context}: {e}{code}"), e)
}

/// The plan's default concurrency (spec) — the pool is sized to match so `concurrency` sibling
/// relations can each hold a live connection without starving.
// @implements CONF-8
pub const DEFAULT_POOL_SIZE: usize = 16;

/// The acquire budget of the conn-string / URL constructors ([`PostgresDriver::connect`],
/// [`MysqlDriver::connect`]), in seconds: the `connect_timeout_millis` default of the connection
/// config, which is the v1 pg/mysql drivers' `config.timeout || 30`. A pool built from a
/// [`ResolvedConnectionConfig`] takes its budget from that config instead.
// @implements CONF-8, CONF-12
pub const DEFAULT_ACQUIRE_TIMEOUT_SECONDS: u64 = DEFAULT_CONNECT_TIMEOUT_MILLIS / 1000;

/// The env var that overrides [`DEFAULT_ACQUIRE_TIMEOUT_SECONDS`] — the run gate's channel, and the
/// only one it has (phase 2 drives `cargo test`, so it cannot pass an argument).
// @implements CONF-12
pub const ACQUIRE_TIMEOUT_ENV: &str = "LITEDBMODEL_ACQUIRE_TIMEOUT_SECS";

/// How long an acquire of the conn-string / URL constructors may take before it fails.
///
/// Production keeps the full 30s budget: the MySQL pool RETRIES a refused connection until this
/// expires ([`MyManager`]), which is what absorbs a database restart, so shortening it in production
/// would trade that away.
///
/// The run gate's phase 2 is the one caller that wants it short. It points every leg at a port that
/// REFUSES every connection (`127.0.0.1:1`) to prove a test really dials a server — and against a hard
/// refusal the MySQL retry loop is pure waiting, ~30s per MySQL-touching suite. Postgres surfaces the
/// refusal in ~1.5s rather than retrying, so the override changes little there.
///
/// An unparseable or zero value falls back to the default rather than being honoured — a typo in the
/// override must not silently install a 0s budget that fails every acquire on a live database.
// @implements CONF-12
fn acquire_timeout() -> Duration {
    let secs = std::env::var(ACQUIRE_TIMEOUT_ENV)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|s| *s > 0)
        .unwrap_or(DEFAULT_ACQUIRE_TIMEOUT_SECONDS);
    Duration::from_secs(secs)
}

/// `connect_timeout_millis` as a bound on getting a connection: `0` is no limit.
// @implements CONF-8
fn connect_bound(millis: u64) -> Option<Duration> {
    (millis > 0).then(|| Duration::from_millis(millis))
}

/// The [`Driver::scope_key`] of a pool of this module: the address of its runtime, which every connection the
/// pool hands out keeps (an `Arc`), so the address is not reused while a request scope holds one.
// @implements REQ-2
fn runtime_key(rt: &Arc<Runtime>) -> usize {
    Arc::as_ptr(rt) as usize
}

/// How long a sweep of the Postgres pool's [`IdleReaper`] runs the driver's runtime.
// @implements CONF-11
const REAPER_SLICE: Duration = Duration::from_millis(10);

/// Closes a pool's connections once they have gone unused for `idle`, on a thread of its own.
///
/// The drivers' runtime is current-thread: it only runs while some caller is inside `block_on`. In a
/// quiet application nothing drives it, so no connection's task would run and an idle connection
/// would stay open on the server until the next query. This thread wakes every `idle` and runs
/// `sweep`, which closes, inside the runtime, what has been idle for `idle` — an idle connection is
/// closed between `idle` and `2 × idle` after its last use. When the reaper (the driver that owns it) is
/// dropped, the thread stops, and the drop waits for it: the thread holds the pool, whose connections close only
/// once it has let go.
// @implements CONF-11, CONF-4
struct IdleReaper {
    running: Option<(std::sync::mpsc::Sender<()>, std::thread::JoinHandle<()>)>,
}

// @implements CONF-4, CONF-4-01
impl Drop for IdleReaper {
    // @implements CONF-4
    fn drop(&mut self) {
        if let Some((stop, thread)) = self.running.take() {
            drop(stop);
            // A sweep that panicked has already let go of the pool.
            let _ = thread.join();
        }
    }
}

// @implements CONF-11
impl IdleReaper {
    // @implements CONF-11
    fn spawn(idle: Duration, sweep: impl Fn() + Send + 'static) -> Result<Self, SqlFailure> {
        let (stop, stopped) = std::sync::mpsc::channel::<()>();
        let thread = std::thread::Builder::new()
            .name("litedbmodel-idle-reaper".into())
            .spawn(move || {
                while let Err(std::sync::mpsc::RecvTimeoutError::Timeout) =
                    stopped.recv_timeout(idle)
                {
                    sweep();
                }
            })
            .map_err(|e| driver_failure(format!("idle reaper thread: {e}")))?;
        Ok(IdleReaper {
            running: Some((stop, thread)),
        })
    }
}

/// The size and the time bounds of a [`managed_pool`].
// @implements CONF-8
struct PoolSizing {
    /// Connections at most.
    max: usize,
    /// Connections kept open by the idle sweep; also opened before the pool is returned (at least one).
    min: usize,
    /// The bound on waiting for a free slot, and on opening a connection (`None` ⇒ no limit).
    connect_timeout: Option<Duration>,
    /// How long a connection stays unused before the idle sweep closes it.
    idle: Duration,
}

/// A `deadpool` pool of the connections `manager` opens, on the current-thread runtime `rt`, as the MySQL
/// and SQLite drivers share it: sized and bounded by `sizing`, with `sizing.min` connections (and at least
/// one) opened before it returns, so a pool that returns has reached its database, and an [`IdleReaper`]
/// closing (`close`) a connection unused for `sizing.idle` while more than `sizing.min` are open. The sweep
/// goes by deadpool's `last_used` (the time since the connection was last CHECKED OUT), so a connection
/// held longer than `idle` is closed at the first sweep after it is returned.
// @implements CONF-8
fn managed_pool<M>(
    what: &str,
    rt: Runtime,
    manager: M,
    sizing: PoolSizing,
    close: impl Fn(M::Type) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>
        + Send
        + 'static,
) -> Result<(Arc<Runtime>, deadpool::managed::Pool<M>, IdleReaper), SqlFailure>
where
    M: deadpool::managed::Manager + 'static,
    M::Error: std::fmt::Display,
{
    let PoolSizing {
        max,
        min,
        connect_timeout,
        idle,
    } = sizing;
    let pool = deadpool::managed::Pool::builder(manager)
        .max_size(max)
        .wait_timeout(connect_timeout)
        .create_timeout(connect_timeout)
        .runtime(deadpool::Runtime::Tokio1)
        .build()
        .map_err(|e| driver_failure(format!("{what} pool: {e}")))?;
    let opened = min.clamp(1, max);
    rt.block_on(futures_util::future::try_join_all(
        (0..opened).map(|_| pool.get()),
    ))
    .map_err(|e| driver_failure(format!("{what} connect: {e}")))?;
    let rt = Arc::new(rt);
    let idle_reaper = {
        let (rt, pool) = (rt.clone(), pool.clone());
        IdleReaper::spawn(idle, move || {
            rt.block_on(async {
                let mut open = pool.status().size;
                let unused = pool.retain(|_, metrics| {
                    if metrics.last_used() < idle || open <= min {
                        return true;
                    }
                    open -= 1;
                    false
                });
                for conn in unused.removed {
                    close(conn).await;
                }
            })
        })?
    };
    Ok((rt, pool, idle_reaper))
}

// ── Postgres (tokio-postgres + deadpool-postgres) ──────────────────────────────

/// A live Postgres driver: a `deadpool-postgres` pool over `tokio-postgres`, on a shared tokio
/// runtime. Reads check out a pooled connection per call (parallel-safe); a write-tx OWNS one pooled
/// connection for the BEGIN…COMMIT span via [`Driver::begin_tx`] (per-execution ownership §3 — no
/// driver-global writer slot).
// @implements CONF-1
pub struct PostgresDriver {
    rt: Arc<Runtime>,
    pool: PgPool,
    _idle_reaper: IdleReaper,
}

/// The pool config [`PostgresDriver::connect`] builds from a libpq-style conn string. The conn
/// string's `sslmode` carries over: the pool connects without a TLS connector, so `sslmode=require`
/// makes every connect fail rather than fall back to an unencrypted session.
// @implements CONF-5, CONF-5-1
fn pg_pool_config(conn: &str) -> Result<PgConfig, SqlFailure> {
    let pg_conf: tokio_postgres::Config = conn
        .parse()
        .map_err(|e| driver_failure(format!("postgres conn parse: {e}")))?;
    let mut cfg = PgConfig::new();
    cfg.host = pg_conf.get_hosts().first().map(|h| match h {
        tokio_postgres::config::Host::Tcp(s) => s.clone(),
        #[cfg(unix)]
        tokio_postgres::config::Host::Unix(p) => p.to_string_lossy().into_owned(),
    });
    cfg.port = pg_conf.get_ports().first().copied();
    cfg.user = pg_conf.get_user().map(str::to_string);
    cfg.password = pg_conf
        .get_password()
        .map(|p| String::from_utf8_lossy(p).into_owned());
    cfg.dbname = pg_conf.get_dbname().map(str::to_string);
    cfg.options = pg_conf.get_options().map(str::to_string);
    cfg.ssl_mode = Some(match pg_conf.get_ssl_mode() {
        tokio_postgres::config::SslMode::Disable => deadpool_postgres::SslMode::Disable,
        tokio_postgres::config::SslMode::Prefer => deadpool_postgres::SslMode::Prefer,
        // `Require`, and any stricter mode a later tokio-postgres adds: never an unencrypted session.
        _ => deadpool_postgres::SslMode::Require,
    });
    Ok(cfg)
}

/// A server setting sent in the connection's startup (`-c name=value`), as the TypeScript pg pool sends them: once
/// per connection, with no SET / RESET around a statement. Every whitespace character and every `\` in the value is
/// escaped with a `\` (the TypeScript `[\s\\]`).
/// A setting the conn string already names wins.
// @implements CONF-8
fn pg_startup_option(cfg: &mut PgConfig, name: &str, value: &str) {
    let escaped = value.chars().fold(String::new(), |mut out, c| {
        if c == '\\' || c.is_whitespace() {
            out.push('\\');
        }
        out.push(c);
        out
    });
    let value = escaped;
    let option = format!("-c {name}={value}");
    cfg.options = Some(match cfg.options.take() {
        Some(named) if named.contains(&format!("{name}=")) => named,
        Some(other) => format!("{other} {option}"),
        None => option,
    });
}

/// The server-side statement timeout, in milliseconds, as a startup setting (`0` ⇒ none).
// @implements CONF-8, TX-6
fn pg_statement_timeout(cfg: &mut PgConfig, millis: u64) {
    if millis > 0 {
        pg_startup_option(cfg, "statement_timeout", &millis.to_string());
    }
}

// @implements CONF-1
impl PostgresDriver {
    /// Connect with a libpq-style conn string, e.g.
    /// "host=localhost port=5433 user=testuser password=testpass dbname=testdb".
    // @implements CONF-1, CONF-5-1
    pub fn connect(conn: &str) -> Result<Self, SqlFailure> {
        // A CURRENT-THREAD tokio runtime (#76 approved — lighter `block_on`, v1rs-aligned). The
        // `Driver` facade `block_on`s each pooled future on the caller thread; the read fan-out
        // (`dispatch_read_nodes_parallel`) runs on OS worker threads, EACH with this same driver
        // reference `block_on`ing its own pooled connection — so concurrency comes from the pool +
        // worker threads, not from a multi-thread runtime. deadpool-postgres drives its own
        // connections on `Runtime::Tokio1` tasks, which a current-thread runtime services fine.
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| driver_failure(format!("postgres runtime: {e}")))?;

        let cfg = pg_pool_config(conn)?;
        Self::assemble(
            rt,
            cfg,
            DEFAULT_POOL_SIZE,
            Some(acquire_timeout()),
            Duration::from_millis(DEFAULT_IDLE_TIMEOUT_MILLIS),
            NoTls,
        )
    }

    /// Build the pool both constructors share: `max` connections; getting one — waiting for a free
    /// slot, and opening a new connection — bounded by `connect_timeout` each (`None` ⇒ no limit); and an [`IdleReaper`]
    /// closing connections unused for `idle`. `deadpool` has no idle timeout of its own, so the sweep
    /// `retain`s only the connections whose `last_used` (deadpool's time since the connection was last
    /// CHECKED OUT) is under `idle` — a connection held longer than `idle` is therefore closed at the
    /// first sweep after it is returned.
    // @implements CONF-8, CONF-11, CONF-5
    fn assemble<T>(
        rt: Runtime,
        mut cfg: PgConfig,
        max: usize,
        connect_timeout: Option<Duration>,
        idle: Duration,
        tls: T,
    ) -> Result<Self, SqlFailure>
    where
        T: MakeTlsConnect<Socket> + Clone + Sync + Send + 'static,
        T::Stream: Sync + Send,
        T::TlsConnect: Sync + Send,
        <T::TlsConnect as TlsConnect<Socket>>::Future: Send,
    {
        let mut pool_cfg = deadpool_postgres::PoolConfig::new(max);
        pool_cfg.timeouts.wait = connect_timeout;
        pool_cfg.timeouts.create = connect_timeout;
        cfg.pool = Some(pool_cfg);
        // The task that reads a connection runs only inside `block_on`. Before one is used again, two turns of the runtime
        // have the tasks read what the servers sent, the end of a connection included, and the pool drops a closed one.
        let read = deadpool_postgres::Hook::async_fn(|_, _| {
            Box::pin(async {
                tokio::task::yield_now().await;
                tokio::task::yield_now().await;
                Ok(())
            })
        });
        let pool = cfg
            .builder(tls)
            .map_err(|e| driver_failure(format!("postgres pool: {e}")))?
            .runtime(PgRuntime::Tokio1)
            .pre_recycle(read)
            .build()
            .map_err(|e| driver_failure(format!("postgres pool: {e}")))?;
        let rt = Arc::new(rt);
        let idle_reaper = {
            let (rt, pool) = (rt.clone(), pool.clone());
            IdleReaper::spawn(idle, move || {
                rt.block_on(async {
                    drop(pool.retain(|_, metrics| metrics.last_used() < idle));
                    // The dropped clients' connection tasks close their sockets when next polled.
                    tokio::time::sleep(REAPER_SLICE).await;
                })
            })?
        };
        Ok(PostgresDriver {
            rt,
            pool,
            _idle_reaper: idle_reaper,
        })
    }

    /// Connect from a resolved Phase C [`ResolvedConnectionConfig`] — the [`PoolFactory`] path (#88):
    /// the pool SIZING (`max_pool` → `deadpool` pool size) is applied AT CONSTRUCTION so the config is
    /// the SOLE source of the pool cap (a pre-built pool can no longer accept `maxPool`). Connection
    /// params (host/port/database/user/password) flow from the config.
    ///
    /// ## Honest per-driver deviations (documented, not silently dropped)
    ///   - **`min_pool`**: `deadpool-postgres` has no idle-floor / minimum-warm-connections knob (unlike
    ///     `pg.Pool`'s `min`). It is a NO-OP here — the SIZING CAP that matters (`max_pool` →
    ///     `PoolConfig::new(max)`) is honored. (The TS mysql2 factory documents the same for its own
    ///     `minPool`.)
    ///   - **`keep_alive` / `keep_alive_initial_delay_millis`**: `tokio-postgres`'s `Config` exposes TCP
    ///     keepalive via `keepalives(bool)` + `keepalives_idle(Duration)`. These ARE applied here at
    ///     construction (below), so keepAlive is a real construction knob, not dropped.
    // @implements CONF-8, CONF-11
    pub fn connect_with_config(config: &ResolvedConnectionConfig) -> Result<Self, SqlFailure> {
        if config.driver != ConfigDialect::Postgres {
            return Err(driver_failure(format!(
                "postgres factory: config driver is {:?}, expected postgres",
                config.driver
            )));
        }
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| driver_failure(format!("postgres runtime: {e}")))?;

        let mut cfg = PgConfig::new();
        cfg.host = config.host.clone();
        cfg.port = config.port;
        cfg.user = config.user.clone();
        cfg.password = config.password.clone();
        cfg.dbname = config.database.clone();
        // keepAlive (construction knob): tokio-postgres TCP keepalive on each pooled connection.
        if config.keep_alive {
            cfg.keepalives = Some(true);
            cfg.keepalives_idle = Some(std::time::Duration::from_millis(
                config.keep_alive_initial_delay_millis,
            ));
        }
        pg_statement_timeout(&mut cfg, config.query_timeout);
        if let Some(path) = &config.search_path {
            pg_startup_option(&mut cfg, "search_path", path);
        }
        // tokio-postgres speaks UTF8: it is accepted as the connection charset and sends nothing; no other is.
        if let Some(charset) = config.charset.as_deref() {
            if !charset.eq_ignore_ascii_case("utf8") {
                return Err(driver_failure(format!(
                    "postgres factory: charset {charset:?} is not supported (the connection is UTF8)"
                )));
            }
        }
        // SIZING (construction knob): max_pool is the SOLE cap. min_pool has no deadpool equivalent.
        let max = config.max_pool as usize;
        let connect_timeout = connect_bound(config.connect_timeout_millis);
        let idle = Duration::from_millis(config.idle_timeout_millis);
        let Some(ssl) = config.postgres.as_ref().and_then(|p| p.ssl.as_ref()) else {
            return Self::assemble(rt, cfg, max, connect_timeout, idle, NoTls);
        };
        // TLS only: `Prefer`, the default, would go on in plain text with a server without TLS.
        cfg.ssl_mode = Some(deadpool_postgres::SslMode::Require);
        let tls = PgTls::new(ssl).ok_or_else(|| {
            driver_failure(
                "postgres factory: the TLS material cannot be loaded (`ssl.ca`, `ssl.cert` and `ssl.key` \
                 are PEM, and the key is the certificate's)",
            )
        })?;
        Self::assemble(rt, cfg, max, connect_timeout, idle, tls)
    }

    // @implements CI-1
    fn run_ddl(&self, statements: &[String]) -> Result<(), SqlFailure> {
        self.rt.block_on(async {
            let client = self
                .pool
                .get()
                .await
                .map_err(|e| driver_failure(format!("postgres pool get: {e}")))?;
            for stmt in statements {
                client
                    .batch_execute(stmt)
                    .await
                    .map_err(|e| driver_failure(format!("postgres ddl {stmt:?}: {e}")))?;
            }
            Ok(())
        })
    }

    /// The live pool's current total connection count (deadpool `status().size`) — for the maxPool
    /// sole-cap live proof (mid-flight `total_connections() <= max_pool`).
    // @implements CONF-8
    pub fn total_connections(&self) -> usize {
        self.pool.status().size
    }
}

// @implements CONF-1
impl Driver for PostgresDriver {
    // @implements CONF-14
    fn pool_status(&self) -> Option<crate::driver::PoolStatus> {
        let status = self.pool.status();
        Some(crate::driver::PoolStatus {
            open: status.size,
            idle: status.available,
        })
    }

    // @implements SQL-1
    fn dialect(&self) -> &'static str {
        "postgres"
    }

    // @implements CONF-1
    fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_> {
        Box::new(PgPrepared {
            driver: self,
            sql: sql.to_string(),
        })
    }

    /// Begin a transaction OWNING one pooled connection (§3): check out a `deadpool` connection, BEGIN
    /// on it, and hand back a [`PgTx`] that runs every tx statement + COMMIT/ROLLBACK on THAT
    /// connection, releasing it on completion. Concurrent `begin_tx` calls get DISTINCT connections ⇒
    /// isolated (the old driver-global `writer` slot is gone).
    // @implements TX-10
    fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        let conn = self.rt.block_on(async {
            let client = self
                .pool
                .get()
                .await
                .map_err(|e| driver_failure(format!("postgres pool get (tx): {e}")))?;
            client
                .batch_execute("BEGIN")
                .await
                .map_err(|e| driver_failure(format!("postgres BEGIN: {e}")))?;
            Ok::<_, SqlFailure>(client)
        })?;
        Ok(Box::new(PgTx {
            rt: self.rt.clone(),
            conn,
            open: false,
        }))
    }

    /// Check out ONE pooled connection WITHOUT issuing BEGIN (#93 seam-routed tx control): the tx
    /// runtime pins THIS connection then seam-issues the SET + `BEGIN` + `COMMIT`/`ROLLBACK` on it, so a
    /// registered middleware observes them. Concurrent `acquire_tx` calls still get DISTINCT pooled
    /// connections ⇒ the concurrent-tx isolation is UNCHANGED (only WHERE the BEGIN text is issued moved
    /// into the seam — the connection ownership is identical to [`Driver::begin_tx`]).
    // @implements REQ-2
    fn pinned_connection(&self) -> Result<Option<Box<dyn TxConnection + Send + '_>>, SqlFailure> {
        let conn = self.rt.block_on(async {
            self.pool
                .get()
                .await
                .map_err(|e| driver_failure(format!("postgres pool get (tx): {e}")))
        })?;
        Ok(Some(Box::new(PgTx {
            rt: self.rt.clone(),
            conn,
            open: false,
        })))
    }

    // @implements TX-10
    fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        Ok(self
            .pinned_connection()?
            .expect("a pooled driver hands out a pinned connection"))
    }

    // @implements REQ-2
    fn scope_key(&self, _: crate::driver::sealed::Seal) -> Option<usize> {
        Some(runtime_key(&self.rt))
    }
}

// @implements CONF-1
struct PgPrepared<'a> {
    driver: &'a PostgresDriver,
    sql: String,
}

/// An OWNED Postgres transaction connection (§3 per-execution ownership — the rust analogue of v1
/// `PoolTransaction::Postgres`). Holds ONE `deadpool` connection for the tx's whole span; every
/// statement + the final COMMIT/ROLLBACK run on it. Dropping the `conn` returns it to the pool.
// @implements TX-10
struct PgTx {
    rt: Arc<Runtime>,
    conn: deadpool_postgres::Object,
    /// Is a transaction open on `conn`?
    open: bool,
}

// @implements TX-10
impl PgTx {
    /// The rows of a statement on the transaction's connection, read as `read` says ([`pg_rows`]).
    // @implements TX-10
    fn rows(
        &mut self,
        sql: &str,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        let owned: Vec<PgParam> = params.iter().map(to_pg_param).collect::<Result<_, _>>()?;
        let refs: Vec<&(dyn ToSql + Sync)> =
            owned.iter().map(|p| p as &(dyn ToSql + Sync)).collect();
        let (conn, open) = (&self.conn, self.open);
        self.rt.block_on(async move {
            let rows = pg_query_cached(conn, sql, refs.as_slice(), open)
                .await
                .map_err(|e| pg_err(&format!("postgres tx query [{sql}]"), e))?;
            let money = pg_money(conn, &rows, open).await?;
            pg_rows(&rows, read, &money)
        })
    }
}

// @implements TX-10
impl TxConnection for PgTx {
    // @implements TX-10
    fn execute(&mut self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.rows(sql, params, None)
    }

    // @implements TX-10, GEN-12, CRUD-4
    fn execute_read(
        &mut self,
        sql: &str,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        self.rows(sql, params, read)
    }

    // @implements TX-10
    fn run(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        let owned: Vec<PgParam> = params.iter().map(to_pg_param).collect::<Result<_, _>>()?;
        let refs: Vec<&(dyn ToSql + Sync)> =
            owned.iter().map(|p| p as &(dyn ToSql + Sync)).collect();
        let (conn, open) = (&self.conn, self.open);
        let changes = self.rt.block_on(async move {
            if is_unprepared_stmt(sql) {
                // The tx-control the seam issues carries no params (the simple query protocol takes none).
                debug_assert!(refs.is_empty(), "tx-control statement carries no params");
                return conn
                    .batch_execute(sql)
                    .await
                    .map(|()| 0)
                    .map_err(|e| pg_err(&format!("postgres tx-control [{sql}]"), e));
            }
            pg_execute_cached(conn, sql, refs.as_slice(), open)
                .await
                .map_err(|e| pg_err(&format!("postgres tx execute [{sql}]"), e))
        })?;
        if is_unprepared_stmt(sql) {
            self.open = tx_effect(sql).unwrap_or(self.open);
        }
        Ok(RunInfo {
            changes: changes as i64,
            last_insert_rowid: 0, // PG has no lastInsertId; the RETURNING path uses execute()'s rows.
        })
    }

    // @implements TX-10, TX-5
    fn release(self: Box<Self>, poison: bool) -> Result<(), SqlFailure> {
        // The COMMIT/ROLLBACK was already seam-issued on this connection. Release = drop the pooled
        // Object (deadpool returns it to the pool). `poison` ⇒ DESTROY it (do not return a
        // possibly-broken connection): deadpool's `Object::take` detaches it so its Drop discards the
        // connection instead of recycling. Dropped inside the runtime for consistency with the async
        // pool machinery.
        let PgTx { rt, conn, .. } = *self;
        rt.block_on(async move {
            if poison {
                let inner = deadpool_postgres::Object::take(conn);
                drop(inner); // detached from the pool ⇒ destroyed, never recycled.
            } else {
                drop(conn); // returned to the pool clean.
            }
        });
        Ok(())
    }

    // @implements TX-10
    fn commit(self: Box<Self>) -> Result<(), SqlFailure> {
        let conn = self.conn;
        self.rt.block_on(async move {
            conn.batch_execute("COMMIT")
                .await
                .map_err(|e| pg_err("postgres COMMIT", e))
        })
    }

    // @implements TX-10
    fn rollback(self: Box<Self>) -> Result<(), SqlFailure> {
        let conn = self.conn;
        self.rt.block_on(async move {
            conn.batch_execute("ROLLBACK")
                .await
                .map_err(|e| pg_err("postgres ROLLBACK", e))
        })
    }
}

/// An owned param that implements `tokio_postgres::types::ToSql` for the shapes render emits: the
/// scalar values, plus a homogeneous ARRAY for a no-cast `= ANY($1)` IN-list / relation-batch
/// `= ANY($1::T[])` (#46 — the authored PG IN-list binds the list as ONE array param, letting PG
/// infer the element type from the column: int / uuid / empty).
// @implements COL-8, SQL-2, REL-1-1
#[derive(Debug)]
enum PgParam {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Str(String),
    Array(Vec<PgParam>),
}

// @implements COL-8, SQL-2, SEC-4
impl ToSql for PgParam {
    // A `money` is written as the text the server reads by its locale, so it goes as a text.
    // @implements COL-8
    fn encode_format(&self, ty: &PgType) -> tokio_postgres::types::Format {
        match *ty {
            PgType::MONEY | PgType::MONEY_ARRAY => tokio_postgres::types::Format::Text,
            _ => tokio_postgres::types::Format::Binary,
        }
    }

    // @implements COL-8, SQL-2
    fn to_sql(
        &self,
        ty: &PgType,
        out: &mut tokio_postgres::types::private::BytesMut,
    ) -> Result<tokio_postgres::types::IsNull, Box<dyn std::error::Error + Sync + Send>> {
        match (self, ty) {
            (PgParam::Str(s), &PgType::MONEY) => {
                out.extend_from_slice(s.as_bytes());
                return Ok(tokio_postgres::types::IsNull::No);
            }
            (PgParam::Array(elems), &PgType::MONEY_ARRAY) => {
                let element = |p: &PgParam| match p {
                    PgParam::Null => Ok("NULL".to_string()),
                    PgParam::Str(s) => Ok(format!(
                        "\"{}\"",
                        s.replace('\\', "\\\\").replace('"', "\\\"")
                    )),
                    other => Err(unbindable(other, &PgType::MONEY)),
                };
                let elements = elems.iter().map(element).collect::<Result<Vec<_>, _>>()?;
                out.extend_from_slice(format!("{{{}}}", elements.join(",")).as_bytes());
                return Ok(tokio_postgres::types::IsNull::No);
            }
            _ => {}
        }
        // Every arm writes the binary form of `ty` itself, holding EXACTLY the bound value; a value
        // `ty` cannot hold, or a (value, type) pair no arm encodes, fails the bind (#349). Writing a
        // narrowed value or another type's bytes instead makes the server read a different value —
        // `as i32` turned id 4294967298 into row 2, raw i64 bytes in a NUMERIC slot read as 0.00.
        match self {
            PgParam::Null => Ok(tokio_postgres::types::IsNull::Yes),
            PgParam::Bool(b) if *ty == PgType::BOOL => b.to_sql(ty, out),
            // Serialize the integer in the type PG inferred for the param: bc has one i64 int, but
            // PG's binary protocol requires the exact width (int2/int4/int8) — and a value outside
            // that width is an error, as the server's own cast reports "integer out of range".
            PgParam::Int(i) => match *ty {
                PgType::INT2 => i16::try_from(*i)
                    .map_err(|_| unbindable(self, ty))?
                    .to_sql(ty, out),
                PgType::INT4 => i32::try_from(*i)
                    .map_err(|_| unbindable(self, ty))?
                    .to_sql(ty, out),
                PgType::INT8 => i.to_sql(ty, out),
                PgType::NUMERIC => rust_decimal::Decimal::from(*i).to_sql(ty, out),
                // A float target holds the integer only when the float is that integer exactly.
                PgType::FLOAT4 if (*i as f32) as i128 == i128::from(*i) => {
                    (*i as f32).to_sql(ty, out)
                }
                PgType::FLOAT8 if (*i as f64) as i128 == i128::from(*i) => {
                    (*i as f64).to_sql(ty, out)
                }
                // A text target (e.g. text created_at) — bind the decimal text so the server
                // coerces it exactly as it would a literal.
                _ if <&str as ToSql>::accepts(ty) => i.to_string().to_sql(ty, out),
                _ => Err(unbindable(self, ty)),
            },
            PgParam::Float(f) => match *ty {
                PgType::FLOAT8 => f.to_sql(ty, out),
                // float8 → float4 rounds to the nearest float4, as PG's own cast does; like that
                // cast, a finite value that overflows to infinity or underflows to zero fails.
                PgType::FLOAT4 => {
                    let narrowed = *f as f32;
                    if f.is_finite() && (narrowed.is_infinite() || (narrowed == 0.0 && *f != 0.0)) {
                        return Err(unbindable(self, ty));
                    }
                    narrowed.to_sql(ty, out)
                }
                // An integer target holds the float only when it is finite, integral and in range;
                // the width check is the Int arm's (`*f as i128` is exact for an integral |f| <
                // 2^127 and saturates beyond, which `i64::try_from` then rejects).
                PgType::INT2 | PgType::INT4 | PgType::INT8 if f.is_finite() && f.fract() == 0.0 => {
                    let n = i64::try_from(*f as i128).map_err(|_| unbindable(self, ty))?;
                    PgParam::Int(n).to_sql(ty, out)
                }
                // A `numeric` target (`= ANY($1)` over a NUMERIC/DECIMAL column, #46 item 4): PG
                // infers `numeric[]` and expects each element in NUMERIC binary — a bare f64 into a
                // numeric slot fails ("db error"). It goes as its text, which has every digit of it.
                PgType::NUMERIC if !f.is_infinite() => PgParam::Str(f.to_string()).to_sql(ty, out),
                _ => Err(unbindable(self, ty)),
            },
            // A UUID column/element: PG's binary protocol expects the 16-byte form, and
            // `String::to_sql` only accepts text types — so serialize the canonical hex string to
            // its 16 bytes. This keeps the authored no-cast `= ANY($1)` form (#46 uuid IN-list): PG
            // infers `uuid[]` from the column, and each element binds as a real uuid.
            PgParam::Str(s) if *ty == PgType::UUID => {
                let bytes = uuid_text_to_bytes(s).ok_or_else(
                    || -> Box<dyn std::error::Error + Sync + Send> {
                        "scp pg driver: malformed uuid text".into()
                    },
                )?;
                out.extend_from_slice(&bytes);
                Ok(tokio_postgres::types::IsNull::No)
            }
            // A timestamp/date target (`= ANY($1)` over a TIMESTAMP/DATE column, #46 item 4): PG
            // infers `timestamp[]` and expects TIMESTAMP binary — `String::to_sql` only accepts text
            // types and fails. Parse the text ([`parse_timestamp`]) and bind the native temporal
            // (tokio-postgres with-chrono-0_4 encodes the binary form).
            PgParam::Str(s) if matches!(*ty, PgType::TIMESTAMP | PgType::TIMESTAMPTZ) => {
                parse_timestamp(s, *ty == PgType::TIMESTAMPTZ)
                    .map_err(|e| -> Box<dyn std::error::Error + Sync + Send> {
                        format!("scp pg driver: malformed timestamp text: {e}").into()
                    })?
                    .to_sql(ty, out)
            }
            PgParam::Str(s) if *ty == PgType::DATE => {
                let d = chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(
                    |e| -> Box<dyn std::error::Error + Sync + Send> {
                        format!("scp pg driver: malformed date text: {e}").into()
                    },
                )?;
                d.to_sql(ty, out)
            }
            PgParam::Str(s) if *ty == PgType::TIME => {
                chrono::NaiveTime::parse_from_str(s, "%H:%M:%S%.f")
                    .or_else(|_| chrono::NaiveTime::parse_from_str(s, "%H:%M"))
                    .map_err(|e| -> Box<dyn std::error::Error + Sync + Send> {
                        format!("scp pg driver: malformed time text: {e}").into()
                    })?
                    .to_sql(ty, out)
            }
            PgParam::Str(s) if *ty == PgType::NUMERIC => {
                let bytes = numeric_bytes(s).ok_or_else(|| unbindable(self, ty))?;
                out.extend_from_slice(&bytes);
                Ok(tokio_postgres::types::IsNull::No)
            }
            // The text of a number or a boolean, where the statement casts the param (`?::bigint`): read as the
            // server reads it.
            PgParam::Str(s) if matches!(*ty, PgType::INT2 | PgType::INT4 | PgType::INT8) => {
                let n = s.trim().parse().map_err(|_| unbindable(self, ty))?;
                PgParam::Int(n).to_sql(ty, out)
            }
            PgParam::Str(s) if matches!(*ty, PgType::FLOAT4 | PgType::FLOAT8) => {
                let n = s.trim().parse().map_err(|_| unbindable(self, ty))?;
                PgParam::Float(n).to_sql(ty, out)
            }
            PgParam::Str(s) if *ty == PgType::BOOL => {
                match s.trim().to_ascii_lowercase().as_str() {
                    "t" | "true" | "y" | "yes" | "on" | "1" => true.to_sql(ty, out),
                    "f" | "false" | "n" | "no" | "off" | "0" => false.to_sql(ty, out),
                    _ => Err(unbindable(self, ty)),
                }
            }
            // A `jsonb`'s binary form is the version byte (1) and the text.
            PgParam::Str(s) if *ty == PgType::JSONB => {
                out.extend_from_slice(&[1]);
                out.extend_from_slice(s.as_bytes());
                Ok(tokio_postgres::types::IsNull::No)
            }
            // The types whose binary form IS the UTF-8 text: the text-like set tokio-postgres's own
            // `&str` accepts (text / varchar / bpchar / name / unknown / citext / ltree…), `json`,
            // and an enum (its label).
            PgParam::Str(s)
                if <&str as ToSql>::accepts(ty)
                    || *ty == PgType::JSON
                    || matches!(ty.kind(), Kind::Enum(_)) =>
            {
                s.to_sql(ty, out)
            }
            // A `= ANY($1)` / `= ANY($1::T[])` array param: `ty` is the ARRAY type PG inferred from
            // the column (e.g. `_int4`, `_uuid`, `_text`). Delegate to tokio-postgres's slice array
            // serialization, which reads `ty.kind() == Array(member)` and serializes each element in
            // the width the column's element type expects (the same width-aware path the scalars use
            // above, since each element is itself a `PgParam` whose `to_sql` sees the member type).
            // Only for an array `ty`: the slice serializer panics on any other.
            PgParam::Array(elems) if matches!(ty.kind(), Kind::Array(_)) => elems
                .as_slice()
                .to_sql(ty, out)
                .map(|_| tokio_postgres::types::IsNull::No),
            _ => Err(unbindable(self, ty)),
        }
    }
    // Every type is accepted because a NULL binds to any of them. Whether a non-NULL value has an
    // exact encoding as `ty` depends on the value, so `to_sql` decides it and fails the bind when not.
    // @implements COL-8
    fn accepts(_ty: &PgType) -> bool {
        true
    }
    tokio_postgres::types::to_sql_checked!();
}

/// The bind error for a value `ty` cannot hold exactly, or a (value, type) pair no
/// [`PgParam::to_sql`] arm encodes.
// @implements COL-8, SEC-4
fn unbindable(p: &PgParam, ty: &PgType) -> Box<dyn std::error::Error + Sync + Send> {
    let kind = match p {
        PgParam::Null => "null",
        PgParam::Bool(_) => "bool",
        PgParam::Int(_) => "int",
        PgParam::Float(_) => "float",
        PgParam::Str(_) => "string",
        PgParam::Array(_) => "arr",
    };
    format!("scp pg driver: this {kind} has no exact encoding as a {ty} parameter").into()
}

/// Parse a canonical UUID text (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`, hyphens optional) to its 16
/// raw bytes — the wire form PG's binary `uuid` param expects. Returns `None` on a malformed input.
///
/// Reads the input as BYTES, one ASCII hex digit each: any other byte (a sign, a non-hex letter,
/// any byte of a multi-byte character) is malformed. Slicing the `str` at byte offsets panicked
/// when an offset fell inside a character (#350).
// @implements COL-8
fn uuid_text_to_bytes(s: &str) -> Option<[u8; 16]> {
    let mut digits = s
        .bytes()
        .filter(|b| *b != b'-')
        .map(|b| char::from(b).to_digit(16));
    let mut bytes = [0u8; 16];
    for b in bytes.iter_mut() {
        let hi = digits.next()??;
        let lo = digits.next()??;
        *b = (hi * 16 + lo) as u8;
    }
    if digits.next().is_some() {
        return None;
    }
    Some(bytes)
}

// @implements COL-8, SQL-2
fn to_pg_param(v: &Value) -> Result<PgParam, SqlFailure> {
    match v {
        Value::Null => Ok(PgParam::Null),
        Value::Bool(b) => Ok(PgParam::Bool(*b)),
        Value::Int(i) => Ok(PgParam::Int(*i)),
        Value::Float(f) => Ok(PgParam::Float(*f)),
        Value::Str(s) => Ok(PgParam::Str(s.clone())),
        // A no-cast `= ANY($1)` IN-list / relation-batch `= ANY($1::T[])` binds the list as ONE
        // array param (#46) — recurse to build the homogeneous element vector.
        Value::Arr(elems) => Ok(PgParam::Array(
            elems
                .iter()
                .map(to_pg_param)
                .collect::<Result<Vec<_>, _>>()?,
        )),
        other => Err(driver_failure(format!(
            "scp pg driver: a {} reached the param binder (expected a scalar or array)",
            other.type_name()
        ))),
    }
}

/// Read `YYYY-MM-DD[( |T)HH:MM:SS[.ffffff][offset]]`, the offset `Z`, `±HH`, `±HHMM` or `±HH:MM`. As in
/// PostgreSQL, a text with an offset is an instant to a TIMESTAMPTZ (`zoned`), here its UTC wall clock, and to
/// a TIMESTAMP the wall clock it shows. A text without one is taken as it is.
// @implements COL-8, GEN-4-1
fn parse_timestamp(text: &str, zoned: bool) -> chrono::ParseResult<chrono::NaiveDateTime> {
    use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime};
    let text = text.replacen('T', " ", 1);
    if let Ok(at) = DateTime::parse_from_str(&text, "%Y-%m-%d %H:%M:%S%.f%#z") {
        return Ok(if zoned {
            at.naive_utc()
        } else {
            at.naive_local()
        });
    }
    NaiveDateTime::parse_from_str(&text, "%Y-%m-%d %H:%M:%S%.f").or_else(|_| {
        NaiveDate::parse_from_str(&text, "%Y-%m-%d").map(|d| d.and_time(NaiveTime::MIN))
    })
}

/// The canonical text of a timestamp cell, as PostgreSQL prints it: `YYYY-MM-DD HH:MM:SS`, with its
/// sub-second digits (at most 6, no trailing zero) when it has any.
// @implements COL-8, GEN-12
fn timestamp_text(at: chrono::NaiveDateTime) -> String {
    let text = at.format("%Y-%m-%d %H:%M:%S%.6f").to_string();
    text.trim_end_matches('0').trim_end_matches('.').to_string()
}

/// A cell's bytes as PostgreSQL sent them (its binary format), of any type.
// @implements GEN-12, GEN-12-2
#[derive(Debug)]
struct PgCell<'a>(&'a [u8]);

// @implements GEN-12, GEN-12-2
impl<'a> tokio_postgres::types::FromSql<'a> for PgCell<'a> {
    // @implements GEN-12, GEN-12-2
    fn from_sql(_ty: &PgType, raw: &'a [u8]) -> Result<Self, PgCellError> {
        Ok(PgCell(raw))
    }

    // @implements GEN-12, GEN-12-2
    fn accepts(_ty: &PgType) -> bool {
        true
    }
}

// @implements GEN-12, GEN-12-2
type PgCellError = Box<dyn std::error::Error + Sync + Send>;

/// Decode one Postgres column DIRECTLY into the BC-owned [`WireValue`] (one-pass row assembly — no bc
/// [`Value`] detour); NULL → [`WireValue::Null`].
// @implements GEN-12, COL-8, GEN-17
fn pg_cell_to_wire(row: &tokio_postgres::Row, idx: usize) -> Result<WireValue, SqlFailure> {
    let col = &row.columns()[idx];
    let failed = |e: String| driver_failure(format!("postgres read col {}: {e}", col.name()));
    match row.try_get::<_, Option<PgCell>>(idx) {
        Ok(Some(PgCell(raw))) => pg_value(col.type_(), raw).map_err(|e| failed(e.to_string())),
        Ok(None) => Ok(WireValue::Null),
        Err(e) => Err(failed(e.to_string())),
    }
}

/// The value of a non-NULL cell, or of an array's element: bool / int / float as themselves, an array as a list, a
/// bytea as the base64 text of its bytes, and every other type as the text PostgreSQL prints for it
/// (`src/scp/coltype.ts`).
// @implements GEN-12, GEN-12-2
fn pg_value(ty: &PgType, raw: &[u8]) -> Result<WireValue, PgCellError> {
    use tokio_postgres::types::{FromSql, Kind};
    let text = |s: String| Ok(WireValue::Str(s.into()));
    match *ty {
        PgType::INT2 => Ok(WireValue::int(i16::from_sql(ty, raw)?.into())),
        PgType::INT4 => Ok(WireValue::int(i32::from_sql(ty, raw)?.into())),
        PgType::INT8 => Ok(WireValue::int(i64::from_sql(ty, raw)?)),
        PgType::FLOAT4 => Ok(WireValue::float(shortest_f32(f32::from_sql(ty, raw)?))),
        PgType::FLOAT8 => Ok(WireValue::float(f64::from_sql(ty, raw)?)),
        PgType::BOOL => Ok(WireValue::Bool(bool::from_sql(ty, raw)?)),
        PgType::NUMERIC => text(numeric_text(raw)?),
        PgType::UUID => text(uuid_text(raw)?),
        PgType::TIMESTAMP => text(timestamp_text(chrono::NaiveDateTime::from_sql(ty, raw)?)),
        PgType::TIMESTAMPTZ => {
            let at = chrono::DateTime::<chrono::Utc>::from_sql(ty, raw)?;
            text(timestamp_text(at.naive_utc()) + "+00")
        }
        PgType::DATE => text(
            chrono::NaiveDate::from_sql(ty, raw)?
                .format("%Y-%m-%d")
                .to_string(),
        ),
        PgType::TIME => {
            let at = chrono::NaiveTime::from_sql(ty, raw)?
                .format("%H:%M:%S%.6f")
                .to_string();
            text(at.trim_end_matches('0').trim_end_matches('.').to_string())
        }
        PgType::JSON => text(std::str::from_utf8(raw)?.to_string()),
        // A version byte (1) precedes the text.
        PgType::JSONB => match raw.split_first() {
            Some((1, json)) => text(std::str::from_utf8(json)?.to_string()),
            _ => Err("unknown jsonb version".into()),
        },
        PgType::BYTEA => Ok(crate::cast::base64_text(raw)),
        PgType::INET | PgType::CIDR => text(inet_text(raw)?),
        PgType::MACADDR | PgType::MACADDR8 => text(mac_text(raw)),
        PgType::BIT | PgType::VARBIT => text(bit_text(raw)?),
        PgType::INTERVAL => text(interval_text(raw)?),
        // An extension's type has no constant: its name is what says which it is.
        _ if ty.name() == "hstore" => text(hstore_text(raw)?),
        _ => match ty.kind() {
            Kind::Array(element) => pg_array(element, raw),
            Kind::Range(bound) => text(range_text(bound, raw)?),
            Kind::Enum(_) => text(std::str::from_utf8(raw)?.to_string()),
            _ if <String as FromSql>::accepts(ty) => text(String::from_sql(ty, raw)?),
            _ => Err(format!("a {ty} column has no declared type to read it as").into()),
        },
    }
}

/// An `inet` or a `cidr` as PostgreSQL prints it: the address, and `/bits` for a `cidr` or when the mask is not the
/// whole address. The cell is the family, the bits, whether it is a `cidr`, the length and the address.
// @implements GEN-12, GEN-12-2
fn inet_text(mut raw: &[u8]) -> Result<String, PgCellError> {
    let raw = &mut raw;
    let [_family, bits, cidr, length] = take(raw)?;
    let address: std::net::IpAddr = match length {
        4 => take::<4>(raw)?.into(),
        16 => take::<16>(raw)?.into(),
        _ => return Err(format!("an inet address of {length} bytes").into()),
    };
    // PostgreSQL writes `::a.b.c.d` for 96 zero bits before a seventh group that is not zero; `Ipv6Addr` writes hex.
    let text = match address {
        std::net::IpAddr::V6(v6) if matches!(v6.segments(), [0, 0, 0, 0, 0, 0, g, _] if g != 0) => {
            let [.., a, b, c, d] = v6.octets();
            format!("::{}", std::net::Ipv4Addr::new(a, b, c, d))
        }
        _ => address.to_string(),
    };
    Ok(if cidr == 0 && bits == length * 8 {
        text
    } else {
        format!("{text}/{bits}")
    })
}

/// A `macaddr` or a `macaddr8` as PostgreSQL prints it: each byte in two hex digits, joined with `:`.
// @implements GEN-12, GEN-12-2
fn mac_text(raw: &[u8]) -> String {
    raw.iter()
        .map(|b| format!("{b:02x}"))
        .collect::<Vec<_>>()
        .join(":")
}

/// A `bit` or a `bit varying` as PostgreSQL prints it. The cell is the number of bits, then the bytes that hold them,
/// the first bit the highest of the first byte.
// @implements GEN-12, GEN-12-2
fn bit_text(mut raw: &[u8]) -> Result<String, PgCellError> {
    let length = usize::try_from(i32::from_be_bytes(take(&mut raw)?))?;
    if raw.len() < length.div_ceil(8) {
        return Err("a truncated bit string".into());
    }
    Ok((0..length)
        .map(|i| {
            if raw[i / 8] & (0x80 >> (i % 8)) == 0 {
                '0'
            } else {
                '1'
            }
        })
        .collect())
}

/// An `hstore` as PostgreSQL prints it: `"key"=>"value"` or `"key"=>NULL`, joined with `, `. The cell is the number of
/// pairs, then each key and value behind its length, -1 the length of a NULL.
// @implements GEN-12, GEN-12-2
fn hstore_text(mut raw: &[u8]) -> Result<String, PgCellError> {
    let raw = &mut raw;
    let quoted = |raw: &mut &[u8]| -> Result<Option<String>, PgCellError> {
        let Ok(size) = usize::try_from(i32::from_be_bytes(take(raw)?)) else {
            return Ok(None);
        };
        let (cell, rest) = raw.split_at_checked(size).ok_or("a truncated hstore")?;
        *raw = rest;
        let text = std::str::from_utf8(cell)?.replace('\\', "\\\\");
        Ok(Some(format!("\"{}\"", text.replace('"', "\\\""))))
    };
    let pairs = usize::try_from(i32::from_be_bytes(take(raw)?))?;
    let mut parts = Vec::new();
    for _ in 0..pairs {
        let key = quoted(raw)?.ok_or("an hstore key that is NULL")?;
        let value = quoted(raw)?.unwrap_or_else(|| "NULL".to_string());
        parts.push(format!("{key}=>{value}"));
    }
    Ok(parts.join(", "))
}

/// An `interval` as PostgreSQL prints it (`IntervalStyle` `postgres`). The cell is the microseconds, the days and the
/// months; a part that follows a negative one says its `+`.
// @implements GEN-12, GEN-12-2
fn interval_text(mut raw: &[u8]) -> Result<String, PgCellError> {
    let raw = &mut raw;
    let micros = i64::from_be_bytes(take(raw)?);
    let days = i32::from_be_bytes(take(raw)?);
    let months = i32::from_be_bytes(take(raw)?);
    let mut parts = Vec::new();
    let mut negative = false;
    for (value, unit) in [(months / 12, "year"), (months % 12, "mon"), (days, "day")] {
        if value != 0 {
            let sign = if negative && value > 0 { "+" } else { "" };
            let plural = if value == 1 { "" } else { "s" };
            parts.push(format!("{sign}{value} {unit}{plural}"));
            negative = value < 0;
        }
    }
    if parts.is_empty() || micros != 0 {
        let sign = match (micros < 0, negative) {
            (true, _) => "-",
            (false, true) => "+",
            _ => "",
        };
        let all = micros.unsigned_abs();
        let (seconds, fraction) = (all / 1_000_000, all % 1_000_000);
        let mut time = format!(
            "{sign}{:02}:{:02}:{:02}",
            seconds / 3600,
            seconds / 60 % 60,
            seconds % 60
        );
        if fraction != 0 {
            time.push_str(format!(".{fraction:06}").trim_end_matches('0'));
        }
        parts.push(time);
    }
    Ok(parts.join(" "))
}

/// A range as PostgreSQL prints it: `empty`, or its bounds between `[` / `(` and `]` / `)`, a bound that is not there
/// as nothing. The cell is a flag byte, then each bound's length and bytes.
// @implements GEN-12, GEN-12-2
fn range_text(element: &PgType, mut raw: &[u8]) -> Result<String, PgCellError> {
    const EMPTY: u8 = 0x01;
    const LOWER_INCLUDED: u8 = 0x02;
    const UPPER_INCLUDED: u8 = 0x04;
    const NO_LOWER: u8 = 0x08;
    const NO_UPPER: u8 = 0x10;
    let raw = &mut raw;
    let [flags] = take(raw)?;
    if flags & EMPTY != 0 {
        return Ok("empty".to_string());
    }
    let mut bound = |absent: u8| -> Result<String, PgCellError> {
        if flags & absent != 0 {
            return Ok(String::new());
        }
        let size = usize::try_from(i32::from_be_bytes(take(raw)?))?;
        let (cell, rest) = raw.split_at_checked(size).ok_or("a truncated range")?;
        *raw = rest;
        let value = match pg_value(element, cell)? {
            WireValue::Str(s) => s.into_owned(),
            WireValue::Int(n) => n.to_string(),
            _ => return Err(format!("a range of {element}").into()),
        };
        // A bound with a space or a character of the range's own form is quoted.
        Ok(
            if value.is_empty() || value.contains([' ', '"', '\\', ',', '(', ')', '[', ']']) {
                format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\"\""))
            } else {
                value
            },
        )
    };
    let (lower, upper) = (bound(NO_LOWER)?, bound(NO_UPPER)?);
    let open = if flags & LOWER_INCLUDED != 0 {
        '['
    } else {
        '('
    };
    let close = if flags & UPPER_INCLUDED != 0 {
        ']'
    } else {
        ')'
    };
    Ok(format!("{open}{lower},{upper}{close}"))
}

/// The f64 of the shortest decimal that is this f32 — the number PostgreSQL prints.
// @implements GEN-12
fn shortest_f32(f: f32) -> f64 {
    f.to_string().parse().unwrap_or(f64::from(f))
}

/// Take `N` bytes off the front of `raw`.
// @implements GEN-12
fn take<const N: usize>(raw: &mut &[u8]) -> Result<[u8; N], PgCellError> {
    let (head, rest) = raw.split_first_chunk::<N>().ok_or("a truncated cell")?;
    *raw = rest;
    Ok(*head)
}

/// An array cell: the number of dimensions, a flag, the element type, each dimension's length and lower bound,
/// then each element's length (-1 ⇒ NULL) and bytes. More than one dimension reads as nested lists.
// @implements GEN-12
fn pg_array(element: &PgType, mut raw: &[u8]) -> Result<WireValue, PgCellError> {
    let raw = &mut raw;
    let dimensions = i32::from_be_bytes(take(raw)?);
    take::<8>(raw)?;
    let mut lengths = Vec::new();
    for _ in 0..dimensions {
        lengths.push(i32::from_be_bytes(take(raw)?));
        take::<4>(raw)?;
    }
    fn list(element: &PgType, lengths: &[i32], raw: &mut &[u8]) -> Result<WireValue, PgCellError> {
        let Some((length, inner)) = lengths.split_first() else {
            let Ok(size) = usize::try_from(i32::from_be_bytes(take(raw)?)) else {
                return Ok(WireValue::Null);
            };
            let (cell, rest) = raw.split_at_checked(size).ok_or("a truncated array")?;
            *raw = rest;
            return pg_value(element, cell);
        };
        let items = (0..*length)
            .map(|_| list(element, inner, raw))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(WireValue::List(WireList { items }))
    }
    if lengths.is_empty() {
        return Ok(WireValue::List(WireList { items: vec![] }));
    }
    list(element, &lengths, raw)
}

/// A `numeric` cell as PostgreSQL prints it, every digit of its scale kept: the number of base-10000 digits, the
/// weight of the first one, the sign and the display scale, then the digits.
// @implements GEN-12
fn numeric_text(mut raw: &[u8]) -> Result<String, PgCellError> {
    let raw = &mut raw;
    let count = i16::from_be_bytes(take(raw)?);
    let weight = i32::from(i16::from_be_bytes(take(raw)?));
    let sign = u16::from_be_bytes(take(raw)?);
    let scale = usize::from(u16::from_be_bytes(take(raw)?));
    match sign {
        0xC000 => return Ok("NaN".into()),
        0xD000 => return Ok("Infinity".into()),
        0xF000 => return Ok("-Infinity".into()),
        _ => {}
    }
    let digits = (0..count)
        .map(|_| take(raw).map(i16::from_be_bytes))
        .collect::<Result<Vec<_>, _>>()?;
    let digit = |at: i32| {
        usize::try_from(at)
            .ok()
            .and_then(|i| digits.get(i))
            .copied()
            .unwrap_or(0)
    };
    let mut text = String::from(if sign == 0x4000 { "-" } else { "" });
    text += &digit(if weight < 0 { -1 } else { 0 }).to_string();
    for at in 1..=weight {
        text += &format!("{:04}", digit(at));
    }
    if scale > 0 {
        text.push('.');
        let whole = text.len();
        let mut at = weight + 1;
        while text.len() < whole + scale {
            text += &format!("{:04}", digit(at));
            at += 1;
        }
        text.truncate(whole + scale);
    }
    Ok(text)
}

/// The `numeric` binary form of a decimal text ([`numeric_text`] reads it back): every digit and the scale the text
/// writes. `None` ⇒ not a plain decimal.
// @implements COL-8
fn numeric_bytes(text: &str) -> Option<Vec<u8>> {
    let (sign, digits) = match text.strip_prefix('-') {
        Some(rest) => (0x4000_u16, rest),
        None => (0, text.strip_prefix('+').unwrap_or(text)),
    };
    if text == "NaN" {
        return Some(
            [0, 0, 0xC000, 0]
                .iter()
                .flat_map(|n: &u16| n.to_be_bytes())
                .collect(),
        );
    }
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, ""));
    if whole.len() + fraction.len() == 0
        || !(whole.bytes().chain(fraction.bytes())).all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let groups = whole.len().div_ceil(4);
    let padded = format!(
        "{whole:0>w$}{fraction:0<f$}",
        w = groups * 4,
        f = fraction.len().div_ceil(4) * 4
    );
    let cells: Vec<u16> = padded
        .as_bytes()
        .chunks(4)
        .map(|c| c.iter().fold(0, |n, b| n * 10 + u16::from(b - b'0')))
        .collect();
    let first = cells.iter().position(|n| *n != 0).unwrap_or(cells.len());
    let last = cells.iter().rposition(|n| *n != 0).map_or(first, |i| i + 1);
    let kept = &cells[first..last];
    let weight = i16::try_from(groups).ok()? - 1 - i16::try_from(first).ok()?;
    let (weight, sign) = if kept.is_empty() {
        (0, 0)
    } else {
        (weight, sign)
    };
    let mut out = Vec::with_capacity(8 + kept.len() * 2);
    out.extend(u16::try_from(kept.len()).ok()?.to_be_bytes());
    out.extend(weight.to_be_bytes());
    out.extend(sign.to_be_bytes());
    out.extend(u16::try_from(fraction.len()).ok()?.to_be_bytes());
    out.extend(kept.iter().flat_map(|n| n.to_be_bytes()));
    Some(out)
}

/// A `uuid` cell's 16 bytes as the canonical `8-4-4-4-12` hex.
// @implements GEN-12
fn uuid_text(raw: &[u8]) -> Result<String, PgCellError> {
    if raw.len() != 16 {
        return Err(format!("a uuid of {} bytes (expected 16)", raw.len()).into());
    }
    let mut out = String::with_capacity(36);
    for (i, b) in raw.iter().enumerate() {
        if matches!(i, 4 | 6 | 8 | 10) {
            out.push('-');
        }
        for digit in [b >> 4, b & 15] {
            out.push(char::from(b"0123456789abcdef"[usize::from(digit)]));
        }
    }
    Ok(out)
}

/// A cell sent back as it came: the amount of a `money`, which only the server writes as a text of its locale.
impl ToSql for PgCell<'_> {
    fn to_sql(
        &self,
        _ty: &PgType,
        out: &mut tokio_postgres::types::private::BytesMut,
    ) -> Result<tokio_postgres::types::IsNull, PgCellError> {
        out.extend_from_slice(self.0);
        Ok(tokio_postgres::types::IsNull::No)
    }
    fn accepts(ty: &PgType) -> bool {
        *ty == PgType::MONEY
    }
    tokio_postgres::types::to_sql_checked!();
}

/// The `money` columns of the rows, each with its texts. The text of an amount is of the locale of the server, so the
/// server writes it: one statement more for a read with such a column, and nothing for any other.
// @implements GEN-12
async fn pg_money(
    conn: &deadpool_postgres::Object,
    rows: &[tokio_postgres::Row],
    open: bool,
) -> Result<Vec<(usize, Vec<Option<String>>)>, SqlFailure> {
    let Some(first) = rows.first() else {
        return Ok(Vec::new());
    };
    let failed = |e: tokio_postgres::Error| pg_err("postgres read money", e);
    let mut texts = Vec::new();
    for (i, column) in first.columns().iter().enumerate() {
        if *column.type_() != PgType::MONEY {
            continue;
        }
        let amounts = rows
            .iter()
            .map(|row| row.try_get::<_, Option<PgCell>>(i))
            .collect::<Result<Vec<_>, _>>()
            .map_err(failed)?;
        let sql = "SELECT unnest($1::money[])::text";
        let written = pg_query_cached(conn, sql, &[&amounts], open)
            .await
            .map_err(failed)?;
        texts.push((i, written.iter().map(|row| row.get(0)).collect()));
    }
    Ok(texts)
}

/// The columns of bits that `fields` declares a number, a boolean or a list of them, by position, with the declared kind.
// @implements COL-8
fn bit_numbers(
    columns: &[tokio_postgres::Column],
    fields: &'static [crate::query::Field],
) -> Vec<(usize, &'static str)> {
    let is_bits = |c: &tokio_postgres::Column| {
        [
            PgType::BIT,
            PgType::VARBIT,
            PgType::BIT_ARRAY,
            PgType::VARBIT_ARRAY,
        ]
        .contains(c.type_())
    };
    let number = |kind: &str| matches!(kind, "int" | "bool");
    (columns.iter().enumerate())
        .filter(|(_, c)| is_bits(c))
        .filter_map(|(i, c)| {
            let field = fields.iter().find(|f| f.name == c.name())?;
            let kind = match field.children {
                [element] if number(element.kind) => "list",
                _ if number(field.kind) && *c.type_() == PgType::BIT => field.kind,
                _ if number(field.kind) => "list",
                _ => return None,
            };
            Some((i, kind))
        })
        .collect()
}

/// The number, or the boolean, of the digits of a `BIT`. A `VARBIT` and an array of bits (`list`) are no number.
// @implements COL-8
fn bits_number(value: WireValue, kind: &str) -> Result<WireValue, &'static str> {
    let WireValue::Str(digits) = &value else {
        return if matches!(value, WireValue::Null) {
            Ok(value)
        } else {
            Err("an array of bits is no list of numbers")
        };
    };
    if kind == "list" {
        return Err("a VARBIT is no number");
    }
    let n = i64::from_str_radix(digits, 2)
        .map_err(|_| "a BIT value is outside the int range (an i64)")?;
    Ok(match (kind, n) {
        ("bool", 0 | 1) => WireValue::Bool(n == 1),
        _ => WireValue::Int(n),
    })
}

/// The rows a statement read ([`pg_cell_to_wire`]), handed to `read.each` where it has one. `money`: [`pg_money`].
// @implements GEN-12, GEN-17
fn pg_rows(
    rows: &[tokio_postgres::Row],
    read: Option<&ReadSpec>,
    money: &[(usize, Vec<Option<String>>)],
) -> Result<Vec<WireValue>, SqlFailure> {
    let Some(first) = rows.first() else {
        return Ok(Vec::new());
    };
    let bits = bit_numbers(first.columns(), read.map_or(&[][..], |r| r.numbers));
    let cell = |at: usize, i: usize| {
        if let Some((_, texts)) = money.iter().find(|(column, _)| *column == i) {
            return Ok(texts[at]
                .clone()
                .map_or(WireValue::Null, |text| WireValue::Str(text.into())));
        }
        let value = pg_cell_to_wire(&rows[at], i)?;
        match bits.iter().find(|(column, _)| *column == i) {
            Some((_, kind)) => bits_number(value, kind).map_err(|e| {
                driver_failure(format!(
                    "postgres read col {}: {e}",
                    first.columns()[i].name()
                ))
            }),
            None => Ok(value),
        }
    };
    if let Some(each) = read.and_then(|r| r.each.as_ref()) {
        each.begin(first.columns().iter().map(|c| c.name()));
        for at in 0..rows.len() {
            each.row(|i| cell(at, i))?;
        }
        return Ok(Vec::new());
    }
    let names = intern_wire_keys(first.columns().iter().map(|c| c.name()));
    (0..rows.len())
        .map(|at| wire_row(&names, |i| cell(at, i)))
        .collect()
}

/// One row of a result set, its cells read by position.
// @implements GEN-12, GEN-17
fn wire_row(
    names: &[&'static str],
    cell: impl Fn(usize) -> Result<WireValue, SqlFailure>,
) -> Result<WireValue, SqlFailure> {
    let mut entries: Vec<(std::borrow::Cow<'static, str>, WireValue)> =
        Vec::with_capacity(names.len());
    for (i, name) in names.iter().enumerate() {
        entries.push(((*name).into(), cell(i)?));
    }
    Ok(WireValue::Row(WireRow { entries }))
}

// ── Prepared-statement caching (perf, mirrors the Go stmt-cache fix) ─────────────
//
// tokio-postgres PREPAREs a fresh unnamed server-side statement on EVERY `client.query(&str, …)` /
// `client.execute(&str, …)` call (an extra Parse round-trip per op, the dominant cost the crosslang
// bench flagged — Rust pg/mysql ~2× the other langs). A pre-`prepare()`d [`tokio_postgres::Statement`]
// reused across calls skips the re-Parse. deadpool-postgres already ships the exact per-connection
// cache we need: [`deadpool_postgres::Client::prepare_cached`] keeps a `StatementCache` keyed by SQL
// (+ inferred param types) that LIVES ON THE POOLED CONNECTION — so it survives checkout/release and is
// automatically per-connection (a `Statement` is bound to the backend it was Parsed on; deadpool's
// cache is attached to each `Object` and returns to the pool with it).
//
// Correctness: the SAME SQL text is Parsed and the SAME params are Bound — the rows returned are
// BYTE-IDENTICAL to the un-prepared path (conformance/livedb unchanged). No RETURNING carve-out is
// needed for Postgres: PG has NATIVE RETURNING, so a RETURNING insert/update runs its exact SQL through
// the prepared path just like a plain SELECT (unlike MySQL, whose RETURNING is emulated at a layer a
// prepared statement would bypass — see the MySQL section). Tx-control (BEGIN/COMMIT/ROLLBACK) and the
// session SET/RESET statements go through `batch_execute` (simple query protocol), NOT this cached
// query/execute path, so they are untouched — matching the Go fix's tx-control exclusion.
//
// Scoping: works uniformly for the non-tx pooled read/write path (a per-call-checked-out `Object`, its
// cache persisting in the pool) and the tx-owned connection ([`PgTx`], one `Object` for the tx span).
// Concurrent transactions each own a DISTINCT `Object`
// ⇒ a DISTINCT statement cache ⇒ the Phase A-F concurrent-tx isolation is untouched.

/// `refs` with the types `stmt` has for them, where the statement `sql` it is of is to be sent whole. The server refuses a
/// prepared one when, since a change to the table, its result has other columns, and in a transaction (`open`) the refusal
/// aborts all of it: there a statement of the columns the table has (a `*` other than that of `count(*)`) is sent so.
// @implements PERF-1-1, PERF-1-2
fn pg_whole<'a>(
    stmt: &tokio_postgres::Statement,
    sql: &str,
    refs: &[&'a (dyn ToSql + Sync)],
    open: bool,
) -> Option<Vec<(&'a (dyn ToSql + Sync), PgType)>> {
    let star = || (sql.match_indices('*')).any(|(at, _)| !sql[..at].ends_with('('));
    (open && refs.len() == stmt.params().len() && star()).then(|| {
        (refs.iter().copied())
            .zip(stmt.params().iter().cloned())
            .collect()
    })
}

/// Is `failure` one a prepared statement may have since a change to the table: `0A000`, a failure of the statement
/// itself, class `42`, or a value that the type its parameter had does not hold? Such a statement is no longer kept. Does
/// it run once more? One whose value was not sent does; of the others, a read outside a transaction: a write may have
/// saved a part of what it did (a `CALL`).
// @implements PERF-1-1, SQL-4
fn pg_refused(
    conn: &deadpool_postgres::Object,
    sql: &str,
    open: bool,
    failure: &tokio_postgres::Error,
) -> bool {
    let code = failure
        .code()
        .map_or("", tokio_postgres::error::SqlState::code);
    // What `to_sql` gives is the one failure of a statement that is neither the server's nor the connection's.
    let unsent = failure.code().is_none()
        && std::error::Error::source(failure).is_some_and(|e| !e.is::<std::io::Error>());
    let refused = unsent || code == "0A000" || code.starts_with("42");
    if refused {
        conn.statement_cache.remove(sql, &[]);
    }
    unsent || refused && !open && crate::middleware::is_read_only_statement(sql)
}

/// Run a cached-prepared `query` (SELECT / native RETURNING) on a deadpool PG connection: prepare the
/// SQL ONCE (cached on the connection), then execute the reused [`tokio_postgres::Statement`].
// @implements PERF-1, PERF-1-2
async fn pg_query_cached(
    conn: &deadpool_postgres::Object,
    sql: &str,
    refs: &[&(dyn ToSql + Sync)],
    open: bool,
) -> Result<Vec<tokio_postgres::Row>, tokio_postgres::Error> {
    let stmt = conn.prepare_cached(sql).await?;
    let result = match pg_whole(&stmt, sql, refs, open) {
        Some(params) => conn.query_typed(sql, &params).await,
        None => conn.query(&stmt, refs).await,
    };
    match result {
        Err(e) if pg_refused(conn, sql, open, &e) => {
            conn.query(&conn.prepare_cached(sql).await?, refs).await
        }
        result => result,
    }
}

/// Run a cached-prepared `execute` (non-RETURNING write) on a deadpool PG connection: prepare ONCE
/// (cached on the connection), then execute the reused [`tokio_postgres::Statement`].
// @implements PERF-1, PERF-1-2
async fn pg_execute_cached(
    conn: &deadpool_postgres::Object,
    sql: &str,
    refs: &[&(dyn ToSql + Sync)],
    open: bool,
) -> Result<u64, tokio_postgres::Error> {
    let stmt = conn.prepare_cached(sql).await?;
    let result = match pg_whole(&stmt, sql, refs, open) {
        Some(params) => conn.execute_typed(sql, &params).await,
        None => conn.execute(&stmt, refs).await,
    };
    match result {
        Err(e) if pg_refused(conn, sql, open, &e) => {
            (conn.execute(&conn.prepare_cached(sql).await?, refs)).await
        }
        result => result,
    }
}

// @implements CONF-1
impl PgPrepared<'_> {
    /// The rows of the statement on a pooled connection, read as `read` says ([`pg_rows`]).
    // @implements CONF-1
    fn rows(
        &mut self,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        // Pooled read: check out a connection per call (parallel-safe). In-tx statements NEVER reach
        // here — the seam resolves the tx-owned `PgTx` connection for those. So there is no pinned
        // writer slot to consult (the driver-global slot was removed §3).
        let owned: Vec<PgParam> = params.iter().map(to_pg_param).collect::<Result<_, _>>()?;
        let refs: Vec<&(dyn ToSql + Sync)> =
            owned.iter().map(|p| p as &(dyn ToSql + Sync)).collect();
        let sql = self.sql.clone();
        let driver = self.driver;
        driver.rt.block_on(async move {
            let client = driver
                .pool
                .get()
                .await
                .map_err(|e| driver_failure(format!("postgres pool get: {e}")))?;
            let rows = pg_query_cached(&client, sql.as_str(), refs.as_slice(), false)
                .await
                .map_err(|e| pg_err(&format!("postgres query [{sql}]"), e))?;
            let money = pg_money(&client, &rows, false).await?;
            pg_rows(&rows, read, &money)
        })
    }
}

// @implements CONF-1
impl PreparedStatement for PgPrepared<'_> {
    // @implements CONF-1
    fn all(&mut self, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.rows(params, None)
    }

    // @implements GEN-12, CRUD-4
    fn all_read(
        &mut self,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        self.rows(params, read)
    }

    // @implements CONF-1
    fn run(&mut self, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        // Pooled write (a non-tx write, e.g. DDL through the seam's non-tx path). Tx-control literals
        // (BEGIN/COMMIT/ROLLBACK) no longer flow through here — they are issued by `begin_tx` /
        // `PgTx::commit` / `PgTx::rollback` on the OWNED connection (§3). In-tx writes go via `PgTx`.
        let owned: Vec<PgParam> = params.iter().map(to_pg_param).collect::<Result<_, _>>()?;
        let refs: Vec<&(dyn ToSql + Sync)> =
            owned.iter().map(|p| p as &(dyn ToSql + Sync)).collect();
        let sql = self.sql.clone();
        let driver = self.driver;
        driver.rt.block_on(async move {
            let client = driver
                .pool
                .get()
                .await
                .map_err(|e| driver_failure(format!("postgres pool get: {e}")))?;
            let changes = pg_execute_cached(&client, sql.as_str(), refs.as_slice(), false)
                .await
                .map_err(|e| pg_err(&format!("postgres execute [{sql}]"), e))?;
            Ok(RunInfo {
                changes: changes as i64,
                last_insert_rowid: 0, // PG has no lastInsertId; the RETURNING path uses `all`.
            })
        })
    }
}

// ── MySQL (sqlx connections in a deadpool pool) ────────────────────────────────
//
// Prepared-statement caching (the perf fix the Go leg needed) is ALREADY built into this path: sqlx
// prepares each unique SQL ONCE per connection and reuses the handle. `sqlx::query(sql)` defaults to
// `persistent = true`, and `MySqlConnectOptions::statement_cache_capacity` defaults to 100 (cache ON),
// so sqlx's MySQL executor takes the `get_or_prepare_statement` branch — it sends only a
// `StatementExecute` for a repeat, NOT `Parse`+`Execute`+`StmtClose` (the un-cached branch). The cache
// lives on the pooled `MySqlConnection` and SURVIVES checkout and return, so both the per-call
// checked-out read/write path and the tx-owned connection reuse prepared statements automatically.
// This was CONFIRMED by measurement: applying the Postgres prepared-statement fix (`prepare_cached`,
// ~2.1× on pg writes+reads) left the MySQL p50 UNCHANGED (create 1.184 → 1.202ms, median-of-medians
// 1.268 → 1.258ms), i.e. MySQL was never paying a redundant per-call Parse. So NO hand-rolled
// statement cache is added here — it would be redundant with sqlx's. Checking a connection out and
// returning it send nothing to the server (see [`MyManager`]); a write that returns the keys of its
// rows costs the round trips of its reads ([`returned`]).

/// One pooled MySQL connection, and whether a call on it failed in a way that leaves it unusable —
/// [`MyConn::fail`] decides that, for every call. [`MyManager::recycle`] closes a broken connection
/// instead of handing it out again.
// @implements TX-8
struct MyConn {
    raw: MySqlConnection,
    opener: Arc<MyOpener>,
    broken: bool,
    /// Set where the next statement is the first since the connection was taken from the pool ([`MyConn::resends`]): was it
    /// not used for a second before that, or not since another one broke?
    unused: Option<bool>,
    /// A transaction is open on it: set and cleared by the transaction-control statements run on it ([`my_tx_control`]).
    in_tx: bool,
}

// @implements TX-8
impl MyConn {
    /// The failure of the sqlx call `what` on this connection. Any error but one the server reported
    /// for the statement (`sqlx::Error::Database`) — an I/O or protocol error — leaves the connection
    /// in an unknown state, so it is marked broken; so is one the server says it closed.
    // @implements TX-8, SEC-2
    fn fail(&mut self, what: &str, e: sqlx::Error) -> SqlFailure {
        let of_statement = matches!(e, sqlx::Error::Database(_));
        let failure = SqlFailure::of_driver(format!("{what}: {e}"), e);
        if !of_statement || crate::tx_options::is_connection_error(&failure) {
            self.broken = true;
            *self.opener.broke() = Some(Instant::now());
        }
        failure
    }

    /// Is `sql`, about to run, to be sent once more on another connection when this one turns out broken? The server may
    /// have closed it while nobody used it, which the first statement since it was taken tells. That is so for a read that
    /// can be sent again. For any other one MySQL is asked first when the connection was not used for a second, or not since
    /// another one of the pool broke (the server may have ended them all), and another connection opened here.
    // @implements TX-8, TX-16
    async fn resends(&mut self, sql: &str) -> Result<bool, SqlFailure> {
        let Some(ask) = self.unused.take() else {
            return Ok(false);
        };
        let resends = crate::middleware::is_resendable_on_mysql(sql);
        if !resends && ask {
            self.asked().await?;
        }
        Ok(resends)
    }

    /// Ask MySQL whether the connection is there, and open another one when it is not.
    // @implements TX-8, TX-16
    async fn asked(&mut self) -> Result<(), SqlFailure> {
        if let Err(e) = self.raw.ping().await {
            self.fail("mysql ping", e);
            self.reopen().await?;
        }
        Ok(())
    }

    /// Put a new connection in the place of the one that broke, within the time the pool has for one.
    // @implements TX-8, TX-16
    async fn reopen(&mut self) -> Result<(), SqlFailure> {
        self.broken = true;
        let opening = self.opener.open();
        let opened = match self.opener.connect_timeout {
            Some(limit) => tokio::time::timeout(limit, opening).await.map_err(|_| {
                driver_failure("mysql acquire: Timeout occurred while creating a new object")
            })?,
            None => opening.await,
        };
        self.raw = opened.map_err(|e| SqlFailure::of_driver(format!("mysql acquire: {e}"), e))?;
        self.broken = false;
        Ok(())
    }
}

/// Opens and recycles the MySQL pool's connections.
///
/// Opening RETRIES a refused connection — waiting 10ms, doubling, up to a fifth of `connect_timeout` —
/// until the pool's create timeout (`connect_timeout`) expires: a restarting database refuses
/// connections, and the retry absorbs the restart. Any other error ends the attempt.
///
/// Recycling, at checkout, refuses a connection marked broken, which the pool then closes. sqlx does not
/// show the socket, so whether the server closed one is known at its first statement ([`MyConn::resends`]).
// @implements CONF-8, TX-8
struct MyManager(Arc<MyOpener>);

/// What a connection of the pool is opened with.
// @implements CONF-8
struct MyOpener {
    options: MySqlConnectOptions,
    connect_timeout: Option<Duration>,
    /// Statements a new connection runs once, right after it opens (a session setting the server has no
    /// connect option for).
    init: Vec<String>,
    /// When a connection of the pool last broke.
    broke: Mutex<Option<Instant>>,
}

// @implements CONF-8
impl MyOpener {
    // @implements TX-8, TX-16
    fn broke(&self) -> MutexGuard<'_, Option<Instant>> {
        self.broke.lock().unwrap_or_else(PoisonError::into_inner)
    }

    // @implements CONF-8
    async fn open(&self) -> Result<MySqlConnection, sqlx::Error> {
        let max_backoff = self.connect_timeout.map_or(Duration::MAX, |t| t / 5);
        let mut backoff = Duration::from_millis(10);
        loop {
            match MySqlConnection::connect_with(&self.options).await {
                Ok(mut raw) => {
                    for stmt in &self.init {
                        sqlx::query(sqlx::AssertSqlSafe(stmt.as_str()))
                            .execute(&mut raw)
                            .await?;
                    }
                    return Ok(raw);
                }
                Err(sqlx::Error::Io(e)) if e.kind() == std::io::ErrorKind::ConnectionRefused => {}
                Err(e) => return Err(without_tls_material(e)),
            }
            tokio::time::sleep(backoff).await;
            backoff = backoff.saturating_mul(2).min(max_backoff);
        }
    }
}

// @implements CONF-8
impl deadpool::managed::Manager for MyManager {
    type Type = MyConn;
    type Error = sqlx::Error;

    // @implements CONF-8
    async fn create(&self) -> Result<MyConn, sqlx::Error> {
        Ok(MyConn {
            raw: self.0.open().await?,
            opener: self.0.clone(),
            broken: false,
            unused: None,
            in_tx: false,
        })
    }

    // @implements CONF-8, TX-8
    async fn recycle(
        &self,
        conn: &mut MyConn,
        metrics: &deadpool::managed::Metrics,
    ) -> deadpool::managed::RecycleResult<sqlx::Error> {
        if conn.broken {
            return Err(deadpool::managed::RecycleError::message(
                "a call on this connection failed",
            ));
        }
        let unused = metrics.last_used();
        let since = self.0.broke().map(|at| at.elapsed());
        conn.unused = Some(unused >= Duration::from_secs(1) || since.is_some_and(|t| t < unused));
        Ok(())
    }
}

/// The failure of a connection. One of loading the TLS material — `MysqlSsl`, or the files a URL names —
/// has a fixed text, which holds nothing of them; the others keep theirs.
// @implements CONF-2
fn without_tls_material(error: sqlx::Error) -> sqlx::Error {
    // What sqlx says under these two kinds beside the loading: its own texts.
    const OWN: [&str; 2] = [
        "server does not support TLS",
        "user auth key and certs must be given together",
    ];
    match &error {
        sqlx::Error::Tls(cause) | sqlx::Error::Configuration(cause)
            if !OWN.contains(&cause.to_string().as_str()) =>
        {
            sqlx::Error::Tls(
                "the TLS material cannot be loaded (`ssl.ca`, `ssl.cert` and `ssl.key` are PEM, and the key is the certificate's)"
                    .into(),
            )
        }
        _ => error,
    }
}

// @implements CONF-8
type MyPool = deadpool::managed::Pool<MyManager>;
// @implements CONF-8
type MyObject = deadpool::managed::Object<MyManager>;

/// A live MySQL driver: a `deadpool` pool of `sqlx` connections ([`MyManager`]) on a shared tokio
/// runtime. `?` is native; a write that returns the keys of its rows runs [`returned`]. A write-tx
/// OWNS one pooled connection via [`Driver::begin_tx`] (§3 — no driver-global writer slot).
///
/// sqlx already caches prepared statements per connection (see the module note above) — no additional
/// statement cache is layered here.
// @implements CONF-1
pub struct MysqlDriver {
    rt: Arc<Runtime>,
    pool: MyPool,
    _idle_reaper: IdleReaper,
}

/// `options` with the TLS of `mysql`. Without `ssl` the connection is plain: sqlx would otherwise prefer TLS,
/// without checking the certificate.
// @implements CONF-2, CONF-2-1
fn secure_mysql(
    options: MySqlConnectOptions,
    mysql: Option<&MysqlOptions>,
) -> Result<MySqlConnectOptions, SqlFailure> {
    let none = MysqlOptions::default();
    let mysql = mysql.unwrap_or(&none);
    if mysql.server_public_key.is_some() {
        return Err(driver_failure(
            "mysql factory: sqlx cannot be given the server's public key (`server_public_key`)",
        ));
    }
    let Some(ssl) = &mysql.ssl else {
        if mysql.allow_public_key_retrieval == Some(false) {
            return Err(driver_failure(
                "mysql factory: sqlx asks the server for its public key on a connection without TLS; \
                 `allow_public_key_retrieval: Some(false)` needs `ssl`",
            ));
        }
        return Ok(options.ssl_mode(MySqlSslMode::Disabled));
    };
    let mode = match (ssl.reject_unauthorized, ssl.verify_identity, &ssl.ca) {
        (Some(false), _, _) => MySqlSslMode::Required,
        (_, Some(false), None) => MySqlSslMode::VerifyCa,
        (_, Some(false), Some(_)) => {
            return Err(driver_failure(
                "mysql factory: sqlx cannot hold a certificate to `ssl.ca` alone without checking its \
                 name; `verify_identity: Some(false)` with `ca` needs `reject_unauthorized: Some(false)`",
            ))
        }
        _ => MySqlSslMode::VerifyIdentity,
    };
    let mut options = options.ssl_mode(mode);
    if let Some(ca) = &ssl.ca {
        // sqlx trusts the system's roots alone when it finds no certificate, and quotes a `ca` it cannot read.
        let read: Result<Vec<CertificateDer>, _> = CertificateDer::pem_slice_iter(ca).collect();
        if read.map_or(true, |certificates| certificates.is_empty()) {
            return Err(driver_failure(
                "mysql factory: `ssl.ca` is not PEM certificates",
            ));
        }
        options = options.ssl_ca_from_pem(ca.clone());
    }
    if let Some(cert) = &ssl.cert {
        options = options.ssl_client_cert_from_pem(cert);
    }
    if let Some(key) = &ssl.key {
        options = options.ssl_client_key_from_pem(key);
    }
    Ok(options)
}

/// The session a MySQL connection opens with, for every way a pool is built (a config, a URL): the server's own,
/// as the TypeScript driver (mysql2) opens it. The time zone is the server's (sqlx would set it to +00:00, which
/// reads a TIMESTAMP in UTC whatever the server's zone is). sqlx opens every connection with CLIENT_FOUND_ROWS and
/// CLIENT_IGNORE_SPACE, so an UPDATE or an INSERT … ON DUPLICATE KEY UPDATE already counts the rows it matched.
// @implements CONF-8, CONF-10
fn mysql_session_options(options: MySqlConnectOptions) -> MySqlConnectOptions {
    options.timezone(None)
}

// @implements CONF-1
impl MysqlDriver {
    /// Connect via a URL, e.g. "mysql://testuser:testpass@127.0.0.1:3307/scp_rust". The connection is plain
    /// unless the URL's `ssl-mode` asks for TLS (`required`, `verify_identity`).
    // @implements CONF-1, CONF-10
    pub fn connect(url: &str) -> Result<Self, SqlFailure> {
        // CURRENT-THREAD tokio runtime (#76 approved — lighter block_on, v1rs-aligned). The read
        // fan-out runs on OS worker threads, each block_on-ing its own pooled connection.
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| driver_failure(format!("mysql runtime: {e}")))?;
        let options = url
            .parse::<MySqlConnectOptions>()
            .map_err(|e| driver_failure(format!("mysql connect: {e}")))?;
        let options = match options.get_ssl_mode() {
            // sqlx's default, which would turn TLS on without checking the certificate.
            MySqlSslMode::Preferred => options.ssl_mode(MySqlSslMode::Disabled),
            // As `verify_identity: Some(false)` with a `ca`: sqlx trusts the system's roots beside `ssl-ca`.
            MySqlSslMode::VerifyCa => {
                return Err(driver_failure(
                    "mysql connect: `ssl-mode=verify_ca` cannot be held to `ssl-ca` alone; use verify_identity",
                ))
            }
            _ => options,
        };
        let options = mysql_session_options(options);
        Self::assemble(
            rt,
            options,
            DEFAULT_POOL_SIZE,
            0,
            Some(acquire_timeout()),
            Duration::from_millis(DEFAULT_IDLE_TIMEOUT_MILLIS),
            Vec::new(),
        )
    }

    /// Build the pool both constructors share: `max` connections; getting one — waiting for a free
    /// slot, and opening a new connection — bounded by `connect_timeout` each (`None` ⇒ no limit); and
    /// an [`IdleReaper`] closing connections unused for `idle` while more than `min` are open. As in the
    /// Postgres pool, the sweep goes by deadpool's `last_used` (the time since the connection was last
    /// CHECKED OUT), so a connection held longer than `idle` is closed at the first sweep after it is
    /// returned.
    ///
    /// `min` connections, and at least one, are opened before this returns, so a constructor that
    /// returns has reached the server.
    // @implements CONF-8, CONF-10
    fn assemble(
        rt: Runtime,
        options: MySqlConnectOptions,
        max: usize,
        min: usize,
        connect_timeout: Option<Duration>,
        idle: Duration,
        init: Vec<String>,
    ) -> Result<Self, SqlFailure> {
        let (rt, pool, idle_reaper) = managed_pool(
            "mysql",
            rt,
            MyManager(Arc::new(MyOpener {
                options,
                connect_timeout,
                init,
                broke: Mutex::default(),
            })),
            PoolSizing {
                max,
                min,
                connect_timeout,
                idle,
            },
            |conn: MyConn| Box::pin(async move { drop(conn.raw.close().await) }),
        )?;
        Ok(MysqlDriver {
            rt,
            pool,
            _idle_reaper: idle_reaper,
        })
    }

    /// Connect from a resolved Phase C [`ResolvedConnectionConfig`] — the [`PoolFactory`] path (#88):
    /// the pool SIZING (`max_pool` → `deadpool` pool size) is applied AT CONSTRUCTION so the config is
    /// the SOLE source of the pool cap. Connection params flow from the config, each set on the
    /// connect options as it is — never through a URL, where `/ # ? % @ :` in a value would mean
    /// something else.
    ///
    /// ## Honest per-driver deviations (documented, not silently dropped)
    ///   - **`min_pool`**: applied — unlike the TS mysql2 factory, which has none: `min_pool`
    ///     connections are opened at construction and the idle sweep keeps that many open. Noted because
    ///     the parity target (the TS reference) documents mysql2's lack.
    ///   - **`keep_alive` / `keep_alive_initial_delay_millis`**: `sqlx`'s `MySqlConnectOptions` has no
    ///     TCP keepalive-probe knob. `keep_alive` is therefore a NO-OP for the MySQL factory
    ///     (documented; not leaked as a bogus option). The SIZING CAP that matters (`max_pool`) is
    ///     honored.
    // @implements CONF-8
    pub fn connect_with_config(config: &ResolvedConnectionConfig) -> Result<Self, SqlFailure> {
        if config.driver != ConfigDialect::Mysql {
            return Err(driver_failure(format!(
                "mysql factory: config driver is {:?}, expected mysql",
                config.driver
            )));
        }
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| driver_failure(format!("mysql runtime: {e}")))?;
        let mut options = MySqlConnectOptions::new()
            .host(config.host.as_deref().unwrap_or("127.0.0.1"))
            .port(config.port.unwrap_or(3306));
        if let Some(user) = config.user.as_deref().filter(|u| !u.is_empty()) {
            options = options.username(user);
        }
        if let Some(password) = config.password.as_deref().filter(|p| !p.is_empty()) {
            options = options.password(password);
        }
        if let Some(database) = config.database.as_deref().filter(|d| !d.is_empty()) {
            options = options.database(database);
        }
        if let Some(charset) = config.charset.as_deref() {
            options = options.charset(charset);
        }
        let options = secure_mysql(options, config.mysql.as_ref())?;
        let options = mysql_session_options(options);
        Self::assemble(
            rt,
            options,
            config.max_pool.max(1) as usize, // a pool needs at least one connection
            config.min_pool as usize,
            connect_bound(config.connect_timeout_millis),
            Duration::from_millis(config.idle_timeout_millis),
            // The server-side statement limit is set once, when a connection opens, as the TypeScript pool does.
            (config.query_timeout > 0)
                .then(|| format!("SET SESSION max_execution_time = {}", config.query_timeout))
                .into_iter()
                .collect(),
        )
    }

    // @implements CI-1
    fn run_ddl(&self, statements: &[String]) -> Result<(), SqlFailure> {
        self.rt.block_on(async {
            let mut conn = self
                .pool
                .get()
                .await
                .map_err(|e| driver_failure(format!("mysql acquire: {e}")))?;
            for stmt in statements {
                sqlx::query(sqlx::AssertSqlSafe(stmt.as_str()))
                    .execute(&mut conn.raw)
                    .await
                    .map_err(|e| conn.fail(&format!("mysql ddl {stmt:?}"), e))?;
            }
            Ok(())
        })
    }

    /// The live pool's current total connection count (deadpool `status().size`) — for the maxPool
    /// sole-cap live proof.
    // @implements CONF-8
    pub fn total_connections(&self) -> usize {
        self.pool.status().size
    }
}

// @implements CONF-1
struct MyPrepared<'a> {
    driver: &'a MysqlDriver,
    sql: String,
}

/// Bind the scalar bc [`Value`] params onto a sqlx MySQL query.
// @implements COL-8, SQL-2
fn bind_my<'q>(
    mut q: sqlx::query::Query<'q, sqlx::MySql, sqlx::mysql::MySqlArguments>,
    params: &[Value],
) -> Result<sqlx::query::Query<'q, sqlx::MySql, sqlx::mysql::MySqlArguments>, SqlFailure> {
    for v in params {
        q = match v {
            Value::Null => q.bind(Option::<String>::None),
            Value::Bool(b) => q.bind(if *b { 1_i64 } else { 0_i64 }),
            Value::Int(i) => q.bind(*i),
            Value::Float(f) => q.bind(*f),
            Value::Str(s) => q.bind(s.clone()),
            // A scalar-array IN-list / relation-key param: MySQL has no native array — bind the
            // `json_each(?)` / `JSON_TABLE(?)` JSON string (the array-bind SSoT; the Postgres driver
            // binds a native array). Bool → 1/0 (TINYINT(1) coercion). The render sites pass the raw
            // `Value::Arr` and never branch on dialect.
            Value::Arr(elems) => q.bind(crate::value_codec::array_param_json(elems, true)),
            other => {
                return Err(driver_failure(format!(
                    "scp mysql driver: a {} reached the param binder (expected a scalar or array)",
                    other.type_name()
                )))
            }
        };
    }
    Ok(q)
}

/// How a MySQL column is read, decided once per result set.
// @implements GEN-12, COL-8
#[derive(Clone, Copy)]
enum MyRead {
    Int,
    /// An unsigned integer, or a BIT: the integer it holds.
    Unsigned,
    Float,
    Double,
    /// A value MySQL sends as its text, of a type sqlx's `String` declines: a DECIMAL is exact, so it is never read
    /// through an f64 (`src/scp/coltype.ts`), and a JSON document is its text.
    SentAsText,
    Bool,
    /// A TIMESTAMP, with the fractional-second digits its column declares.
    Timestamp(usize),
    /// A DATETIME, with the fractional-second digits its column declares.
    DateTime(usize),
    Date,
    Time,
    /// A BLOB or a BINARY of a passthrough column (`binary`, [`ReadSpec::binary`]): its bytes, as their base64 text
    /// ([`crate::cast::base64_text`]).
    Bytes,
    Text,
}

// @implements GEN-12, COL-8
fn my_read(col: &sqlx::mysql::MySqlColumn, binary: &[String]) -> Result<MyRead, SqlFailure> {
    Ok(match col.type_info().name() {
        "FLOAT" => MyRead::Float,
        "DOUBLE" => MyRead::Double,
        "DECIMAL" | "JSON" => MyRead::SentAsText,
        "BOOLEAN" => MyRead::Bool,
        "TIMESTAMP" => MyRead::Timestamp(mysql_fraction_digits(col)?),
        "DATETIME" => MyRead::DateTime(mysql_fraction_digits(col)?),
        "DATE" => MyRead::Date,
        "BLOB" | "TINYBLOB" | "MEDIUMBLOB" | "LONGBLOB" | "BINARY" | "VARBINARY"
            if binary.iter().any(|c| c == col.name()) =>
        {
            MyRead::Bytes
        }
        "TIME" => MyRead::Time,
        "BIT" => MyRead::Unsigned,
        t if t.contains("INT") && t.contains("UNSIGNED") => MyRead::Unsigned,
        t if t.contains("INT") => MyRead::Int,
        _ => MyRead::Text,
    })
}

/// The text of a MySQL DATETIME / TIMESTAMP cell: `YYYY-MM-DD HH:MM:SS` and, for a column declared with `digits`
/// fractional-second digits (`DATETIME(3)`), exactly those digits, trailing zeros included — the text the server
/// writes, which the TypeScript driver returns (`dateStrings`).
// @implements GEN-12, COL-8
fn mysql_timestamp_text(at: chrono::NaiveDateTime, digits: usize) -> String {
    use chrono::Timelike;
    let mut text = at.format("%Y-%m-%d %H:%M:%S").to_string();
    if digits > 0 {
        text.push('.');
        text.push_str(&format!("{:06}", at.nanosecond() / 1000)[..digits]);
    }
    text
}

/// How many fractional-second digits a DATETIME / TIMESTAMP column declares. The protocol sends the column's
/// display length (19 for `DATETIME`, 20 + n for `DATETIME(n)`), which sqlx keeps as `max_size` of the column's type
/// information and exposes nowhere but its `Debug` form (neither the length nor the declared digits have an
/// accessor). That of a column of a CTE is in bytes of utf8mb4, the character set of the connection: four times as many.
/// A column whose length is not one of these fails the read.
// @implements GEN-12, COL-8
fn mysql_fraction_digits(col: &sqlx::mysql::MySqlColumn) -> Result<usize, SqlFailure> {
    let info = format!("{:?}", col.type_info());
    info.split("max_size: Some(")
        .nth(1)
        .and_then(|rest| rest.split(')').next())
        .and_then(|n| n.parse::<usize>().ok())
        .map(|len| {
            if len > 26 && len % 4 == 0 {
                len / 4
            } else {
                len
            }
        })
        .and_then(|len| match len {
            19 => Some(0),
            21..=26 => Some(len - 20),
            _ => None,
        })
        .ok_or_else(|| {
            driver_failure(format!(
                "mysql decode col {}: the fractional-second digits of the {} column are unknown",
                col.name(),
                col.type_info().name()
            ))
        })
}

/// Decode one MySQL cell into its [`WireValue`]: a date or time as its canonical text, a `TINYINT(1)` as the integer
/// it is stored as, NULL as [`WireValue::Null`].
// @implements GEN-12, COL-8
fn my_cell_to_wire(row: &MySqlRow, idx: usize, read: MyRead) -> Result<WireValue, SqlFailure> {
    let name = || row.column(idx).name();
    let raw = row
        .try_get_raw(idx)
        .map_err(|e| driver_failure(format!("mysql read col {}: {e}", name())))?;
    if raw.is_null() {
        return Ok(WireValue::Null);
    }
    let text = |t: String| WireValue::Str(t.into());
    match read {
        MyRead::Int => row.try_get::<i64, _>(idx).map(WireValue::int),
        MyRead::Unsigned => {
            // The wire int is an i64: a BIGINT UNSIGNED or a BIT of 2^63 or more has no Int to become, and casting it
            // would make a different value, so it fails.
            let u = row
                .try_get::<u64, _>(idx)
                .map_err(|e| driver_failure(format!("mysql decode col {}: {e}", name())))?;
            return i64::try_from(u).map(WireValue::int).map_err(|_| {
                driver_failure(format!(
                    "mysql decode col {}: a {} value is outside the int range (an i64)",
                    name(),
                    row.column(idx).type_info().name()
                ))
            });
        }
        MyRead::Float => row
            .try_get::<f32, _>(idx)
            .map(|f| WireValue::float(shortest_f32(f))),
        MyRead::Double => row.try_get::<f64, _>(idx).map(WireValue::float),
        MyRead::SentAsText => row.try_get_unchecked::<String, _>(idx).map(text),
        MyRead::Bool => row
            .try_get::<bool, _>(idx)
            .map(|b| WireValue::int(i64::from(b))),
        // sqlx reads a TIMESTAMP as `DateTime<Utc>`, a DATETIME as `NaiveDateTime`.
        MyRead::Timestamp(digits) => row
            .try_get::<chrono::DateTime<chrono::Utc>, _>(idx)
            .map(|d| text(mysql_timestamp_text(d.naive_utc(), digits))),
        MyRead::DateTime(digits) => row
            .try_get::<chrono::NaiveDateTime, _>(idx)
            .map(|d| text(mysql_timestamp_text(d, digits))),
        MyRead::Time => row
            .try_get::<sqlx::mysql::types::MySqlTime, _>(idx)
            .map(|t| text(time_text(t))),
        MyRead::Date => row
            .try_get::<chrono::NaiveDate, _>(idx)
            .map(|d| text(d.format("%Y-%m-%d").to_string())),
        MyRead::Bytes => row
            .try_get::<Vec<u8>, _>(idx)
            .map(|b| crate::cast::base64_text(&b)),
        MyRead::Text => row.try_get::<String, _>(idx).map(text),
    }
    .map_err(|e| driver_failure(format!("mysql decode col {}: {e}", name())))
}

/// The text of a MySQL TIME (a span of up to 838 hours, either sign), with the sub-second digits it has.
// @implements GEN-12
fn time_text(t: sqlx::mysql::types::MySqlTime) -> String {
    let sign = if t.sign().is_negative() { "-" } else { "" };
    let (h, m, s) = (t.hours(), t.minutes(), t.seconds());
    let text = format!("{sign}{h:02}:{m:02}:{s:02}.{:06}", t.microseconds());
    text.trim_end_matches('0').trim_end_matches('.').to_string()
}

/// How each column of a result set is read.
fn my_reads(row: &MySqlRow, binary: &[String]) -> Result<Vec<MyRead>, SqlFailure> {
    (row.columns().iter())
        .map(|col| my_read(col, binary))
        .collect()
}

// @implements GEN-12, GEN-17
fn my_rows_to_wire(rows: &[MySqlRow], binary: &[String]) -> Result<Vec<WireValue>, SqlFailure> {
    let Some(first) = rows.first() else {
        return Ok(Vec::new());
    };
    let names = intern_wire_keys(first.columns().iter().map(|c| c.name()));
    let reads = my_reads(first, binary)?;
    rows.iter()
        .map(|row| wire_row(&names, |i| my_cell_to_wire(row, i, reads[i])))
        .collect()
}

/// Run one `all` (SELECT / RETURNING) on a single MySQL connection — the SHARED body of the pooled path
/// ([`MyPrepared::all`]) and the tx-owned path ([`MyTx::execute`]); the caller
/// decides WHICH connection (per-execution ownership §3). What needs a RETURNING goes through [`returned`].
// @implements CRUD-4
async fn my_all_on_conn(
    conn: &mut MyConn,
    sql: &str,
    params: &[Value],
    read: Option<&ReadSpec>,
) -> Result<Vec<WireValue>, SqlFailure> {
    let resends = conn.resends(sql).await?;
    match my_all_once(conn, sql, params, read).await {
        Err(_) if resends && conn.broken => {
            conn.reopen().await?;
            my_all_once(conn, sql, params, read).await
        }
        result => result,
    }
}

// @implements CRUD-4
async fn my_all_once(
    conn: &mut MyConn,
    sql: &str,
    params: &[Value],
    read: Option<&ReadSpec>,
) -> Result<Vec<WireValue>, SqlFailure> {
    if let Some(rows) = returned(conn, sql, params, read).await {
        return rows;
    }
    let q = bind_my(sqlx::query(sqlx::AssertSqlSafe(sql)), params)?;
    let rows = q
        .fetch_all(&mut conn.raw)
        .await
        .map_err(|e| conn.fail(&format!("mysql query [{sql}]"), e))?;
    if let (Some(each), Some(first)) = (read.and_then(|r| r.each.as_ref()), rows.first()) {
        let reads = my_reads(first, &[])?;
        each.begin(first.columns().iter().map(|c| c.name()));
        for row in &rows {
            each.row(|i| my_cell_to_wire(row, i, reads[i]))?;
        }
        return Ok(Vec::new());
    }
    my_rows_to_wire(&rows, read.map_or(&[][..], |r| &r.binary))
}

// @implements CRUD-4-1
impl MysqlConnection for MyConn {
    // @implements RAW-2-1
    fn in_transaction(&self) -> bool {
        self.in_tx
    }

    // @implements RAW-2-1
    async fn control(&mut self, sql: &str) -> Result<(), SqlFailure> {
        my_tx_control(self, sql).await
    }

    // @implements CRUD-4-1
    async fn read(
        &mut self,
        sql: &str,
        params: &[Value],
        binary: &[String],
    ) -> Result<Vec<WireValue>, SqlFailure> {
        let rows = bind_my(sqlx::query(sqlx::AssertSqlSafe(sql)), params)?
            .fetch_all(&mut self.raw)
            .await
            .map_err(|e| self.fail(&format!("mysql key read [{sql}]"), e))?;
        my_rows_to_wire(&rows, binary)
    }

    // @implements CRUD-4-1
    async fn write(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        let wrote = bind_my(sqlx::query(sqlx::AssertSqlSafe(sql)), params)?
            .execute(&mut self.raw)
            .await
            .map_err(|e| self.fail(&format!("mysql write [{sql}]"), e))?;
        Ok(RunInfo {
            changes: wrote.rows_affected() as i64,
            last_insert_rowid: wrote.last_insert_id() as i64,
        })
    }
}

/// Is `sql` a tx-control / SET statement, sent unprepared on both live drivers? BEGIN / START TRANSACTION /
/// COMMIT / ROLLBACK / SET …, and SAVEPOINT / RELEASE SAVEPOINT. MySQL rejects these in the
/// prepared-statement protocol (error 1295), so they take `raw_sql`; PostgreSQL runs them with
/// `batch_execute`, so they leave no prepared statement on the connection. The seam-issued tx-control on
/// a held connection resolves through `MyTx::run` / `PgTx::run` → here. A savepoint goes that way only as
/// one statement: a text sent unprepared may hold several, and those stay refused.
// @implements TX-10, RAW-2-2
fn is_unprepared_stmt(sql: &str) -> bool {
    let head = sql.trim_start().to_ascii_uppercase();
    head.starts_with("BEGIN")
        || head.starts_with("START TRANSACTION")
        || head.starts_with("COMMIT")
        || head.starts_with("ROLLBACK")
        || head.starts_with("SET ")
        || head.starts_with("SET\t")
        || ((head.starts_with("SAVEPOINT") || head.starts_with("RELEASE"))
            && !head.trim_end().trim_end_matches(';').contains(';'))
}

/// Run a statement [`is_unprepared_stmt`] names on `conn`, unprepared, and keep [`MyConn::in_tx`] as
/// [`tx_effect`] says: a transaction it opens is open once it succeeds; one it ends is ended also when it fails,
/// as nothing runs in that transaction after its end.
// @implements TX-10
async fn my_tx_control(conn: &mut MyConn, sql: &str) -> Result<(), SqlFailure> {
    let ran = sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
        .execute(&mut conn.raw)
        .await
        .map_err(|e| conn.fail(&format!("mysql tx-control [{sql}]"), e));
    match tx_effect(sql) {
        Some(false) => conn.in_tx = false,
        Some(true) if ran.is_ok() => conn.in_tx = true,
        _ => {}
    }
    ran.map(|_| ())
}

/// Run one `run` (non-returning write) on a single MySQL connection — the SHARED body for the pooled
/// write path and the tx-owned path (§3). A tx-control / SET literal (seam-issued BEGIN/COMMIT/ROLLBACK
/// on the tx-owned connection, #93) takes the `raw_sql` path — MySQL rejects those in the
/// prepared-statement protocol (error 1295).
// @implements CONF-1, TX-10
async fn my_run_on_conn(
    conn: &mut MyConn,
    sql: &str,
    params: &[Value],
) -> Result<RunInfo, SqlFailure> {
    // A BEGIN, or the isolation level before it, that a broken connection fails has done nothing.
    let begins = tx_effect(sql) == Some(true) || sql.starts_with("SET TRANSACTION");
    let first = conn.unused.take();
    if first == Some(true) && !begins {
        conn.asked().await?;
    }
    match my_run_once(conn, sql, params).await {
        Err(_) if first.is_some() && begins && conn.broken => {
            conn.reopen().await?;
            my_run_once(conn, sql, params).await
        }
        result => result,
    }
}

// @implements CONF-1, TX-10
async fn my_run_once(
    conn: &mut MyConn,
    sql: &str,
    params: &[Value],
) -> Result<RunInfo, SqlFailure> {
    if is_unprepared_stmt(sql) {
        // BEGIN/COMMIT/ROLLBACK/SET carry no params; run via raw_sql (the pre-#93 driver path). The
        // affected-row summary is irrelevant for tx-control (the tx runtime ignores it).
        debug_assert!(params.is_empty(), "tx-control statement carries no params");
        my_tx_control(conn, sql).await?;
        return Ok(RunInfo {
            changes: 0,
            last_insert_rowid: 0,
        });
    }
    let q = bind_my(sqlx::query(sqlx::AssertSqlSafe(sql)), params)?;
    let res = q
        .execute(&mut conn.raw)
        .await
        .map_err(|e| conn.fail(&format!("mysql exec [{sql}]"), e))?;
    Ok(RunInfo {
        changes: res.rows_affected() as i64,
        last_insert_rowid: res.last_insert_id() as i64,
    })
}

// @implements CONF-1
impl PreparedStatement for MyPrepared<'_> {
    // @implements CONF-1
    fn all(&mut self, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.all_read(params, None)
    }

    // @implements GEN-12, CRUD-4
    fn all_read(
        &mut self,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        // Pooled read: check out a connection per call (parallel-safe). In-tx statements never reach
        // here — the seam resolves the tx-owned `MyTx` connection for those.
        let sql = self.sql.clone();
        let driver = self.driver;
        let params = params.to_vec();
        driver.rt.block_on(async move {
            let mut conn = driver
                .pool
                .get()
                .await
                .map_err(|e| driver_failure(format!("mysql acquire: {e}")))?;
            my_all_on_conn(&mut conn, &sql, &params, read).await
        })
    }

    // @implements CONF-1
    fn run(&mut self, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        // Pooled write. Tx-control literals (BEGIN/COMMIT/ROLLBACK) no longer flow through here — they
        // are issued by `begin_tx` / `MyTx::commit` / `MyTx::rollback` on the OWNED connection (§3).
        let sql = self.sql.clone();
        let driver = self.driver;
        let params = params.to_vec();
        driver.rt.block_on(async move {
            let mut conn = driver
                .pool
                .get()
                .await
                .map_err(|e| driver_failure(format!("mysql acquire: {e}")))?;
            my_run_on_conn(&mut conn, &sql, &params).await
        })
    }
}

// @implements CONF-1
impl Driver for MysqlDriver {
    // @implements CONF-14
    fn pool_status(&self) -> Option<crate::driver::PoolStatus> {
        let status = self.pool.status();
        Some(crate::driver::PoolStatus {
            open: status.size,
            idle: status.available,
        })
    }

    // @implements SQL-1
    fn dialect(&self) -> &'static str {
        "mysql"
    }

    // @implements CONF-1
    fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_> {
        Box::new(MyPrepared {
            driver: self,
            sql: sql.to_string(),
        })
    }

    /// Begin a transaction OWNING one pooled connection (§3): check out a connection, `BEGIN` on
    /// it (via `raw_sql` — MySQL rejects BEGIN/COMMIT/ROLLBACK in the prepared-statement protocol,
    /// error 1295), and hand back a [`MyTx`] that runs every tx statement + COMMIT/ROLLBACK on THAT
    /// owned connection. Concurrent `begin_tx` calls get DISTINCT connections ⇒ isolated.
    // @implements TX-10
    fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        self.begin_tx_isolated(&[], &[])
    }

    /// MySQL isolation prelude (Phase B / #82): `SET TRANSACTION ISOLATION LEVEL …` scopes ONLY the
    /// NEXT transaction, so it MUST run on the owned connection BEFORE `BEGIN` — hence the override
    /// (the default trait impl runs it after BEGIN, which MySQL would apply to the tx AFTER this one).
    /// `after_begin` is unused for MySQL (isolation always rides `before_begin`); it is run post-BEGIN
    /// for completeness so the contract stays uniform.
    // @implements TX-10-1
    fn begin_tx_isolated(
        &self,
        before_begin: &[String],
        after_begin: &[String],
    ) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        let conn = self.rt.block_on(async {
            let mut conn = self
                .pool
                .get()
                .await
                .map_err(|e| driver_failure(format!("mysql acquire (tx): {e}")))?;
            // Isolation SET (if any) BEFORE BEGIN — it scopes the immediately-following transaction.
            for sql in before_begin {
                my_run_on_conn(&mut conn, sql, &[]).await?;
            }
            my_run_on_conn(&mut conn, "BEGIN", &[]).await?;
            for sql in after_begin {
                my_run_on_conn(&mut conn, sql, &[]).await?;
            }
            Ok::<_, SqlFailure>(conn)
        })?;
        Ok(Box::new(MyTx {
            rt: self.rt.clone(),
            conn,
        }))
    }

    /// Check out ONE pooled connection WITHOUT issuing BEGIN or the isolation SET (#93 seam-routed tx
    /// control): the tx runtime pins THIS connection then seam-issues the SET + `BEGIN` + `COMMIT`/
    /// `ROLLBACK` on it (via `MyTx::run` → `my_run_on_conn`'s raw_sql path for tx-control) so a
    /// registered middleware observes them. Concurrent `acquire_tx` calls get DISTINCT connections ⇒ the
    /// concurrent-tx isolation is UNCHANGED. NB the MySQL isolation SET-before-BEGIN order is preserved
    /// because the tx runtime issues `before_begin` (the SET) THEN `BEGIN` through the seam in that order.
    // @implements REQ-2
    fn pinned_connection(&self) -> Result<Option<Box<dyn TxConnection + Send + '_>>, SqlFailure> {
        let conn = self.rt.block_on(async {
            self.pool
                .get()
                .await
                .map_err(|e| driver_failure(format!("mysql acquire (tx): {e}")))
        })?;
        Ok(Some(Box::new(MyTx {
            rt: self.rt.clone(),
            conn,
        })))
    }

    // @implements TX-10
    fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        Ok(self
            .pinned_connection()?
            .expect("a pooled driver hands out a pinned connection"))
    }

    // @implements REQ-2
    fn scope_key(&self, _: crate::driver::sealed::Seal) -> Option<usize> {
        Some(runtime_key(&self.rt))
    }
}

/// An OWNED MySQL transaction connection (§3 per-execution ownership — the rust analogue of v1
/// `PoolTransaction::Mysql`). Holds ONE `deadpool` connection for the tx's whole span; every
/// statement + the final COMMIT/ROLLBACK run on it. Dropping the connection returns it to the pool.
// @implements TX-10
struct MyTx {
    rt: Arc<Runtime>,
    conn: MyObject,
}

// @implements TX-10
impl TxConnection for MyTx {
    // @implements TX-10
    fn execute(&mut self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.execute_read(sql, params, None)
    }
    // @implements TX-10, GEN-12, CRUD-4
    fn execute_read(
        &mut self,
        sql: &str,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        let conn = &mut self.conn;
        self.rt
            .block_on(async move { my_all_on_conn(conn, sql, params, read).await })
    }

    // @implements TX-10
    fn run(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        let conn = &mut self.conn;
        self.rt
            .block_on(async move { my_run_on_conn(conn, sql, params).await })
    }

    // @implements TX-10
    fn release(self: Box<Self>, poison: bool) -> Result<(), SqlFailure> {
        // The COMMIT/ROLLBACK was already seam-issued on this connection. Release = drop the pooled
        // Object (deadpool returns it to the pool). `poison` ⇒ DESTROY it (do not return a
        // possibly-broken connection): deadpool's `Object::take` detaches it so its Drop closes the
        // connection instead of recycling. Dropped inside the runtime, as the Postgres `PgTx` does.
        let MyTx { rt, conn } = *self;
        rt.block_on(async move {
            if poison {
                drop(MyObject::take(conn)); // detached from the pool ⇒ closed, never recycled.
            } else {
                drop(conn); // returned to the pool clean.
            }
        });
        Ok(())
    }

    // @implements TX-10
    fn commit(self: Box<Self>) -> Result<(), SqlFailure> {
        let MyTx { rt, mut conn } = *self;
        rt.block_on(async move {
            let r = my_tx_control(&mut conn, "COMMIT").await;
            drop(conn); // returned to the pool
            r
        })
    }

    // @implements TX-10
    fn rollback(self: Box<Self>) -> Result<(), SqlFailure> {
        let MyTx { rt, mut conn } = *self;
        rt.block_on(async move {
            let r = my_tx_control(&mut conn, "ROLLBACK").await;
            drop(conn); // returned to the pool
            r
        })
    }
}

/// Run schema statements on a live driver's pool, outside the seam: how this repository's own tests prepare a
/// database. Reached through `litedbmodel_runtime::internal`.
// @implements CI-1
pub trait ExecDdl {
    // @implements CI-1
    fn exec_ddl(&self, statements: &[String]) -> Result<(), SqlFailure>;
}

// @implements CI-1
impl ExecDdl for PostgresDriver {
    // @implements CI-1
    fn exec_ddl(&self, statements: &[String]) -> Result<(), SqlFailure> {
        self.run_ddl(statements)
    }
}

// @implements CI-1
impl ExecDdl for MysqlDriver {
    // @implements CI-1
    fn exec_ddl(&self, statements: &[String]) -> Result<(), SqlFailure> {
        self.run_ddl(statements)
    }
}

// ── SQLite (rusqlite connections in a deadpool pool) ───────────────────────────

/// Opens the SQLite pool's connections: each a [`SqliteDriver`] over the database file (foreign keys on and
/// the statement cache sized, as every connection this runtime opens). Recycling sends nothing.
// @implements TX-12, REQ-2
struct SqManager {
    database: String,
    query_timeout: u64,
}

// @implements TX-12, REQ-2
impl deadpool::managed::Manager for SqManager {
    type Type = SqliteDriver;
    type Error = SqlFailure;

    // @implements TX-12, REQ-2
    async fn create(&self) -> Result<SqliteDriver, SqlFailure> {
        SqliteDriver::open_limited(&self.database, self.query_timeout)
    }

    // @implements TX-12, REQ-2
    async fn recycle(
        &self,
        _: &mut SqliteDriver,
        _: &deadpool::managed::Metrics,
    ) -> deadpool::managed::RecycleResult<SqlFailure> {
        Ok(())
    }
}

// @implements TX-12, REQ-2
type SqPool = deadpool::managed::Pool<SqManager>;
// @implements TX-12, REQ-2
type SqObject = deadpool::managed::Object<SqManager>;

/// The SQLite driver of [`crate::DBModel::set_config`]: a pool of connections to one database
/// ([`managed_pool`]), each statement and transaction on a connection of its own, which a request scope
/// keeps as it keeps one of a server database. Two scopes that write to the file at the same time wait for
/// one another as SQLite's lock makes them (the connection's busy timeout). An in-memory database
/// (`:memory:`, or `""`) lives in its connection, so its pool is that ONE connection, never closed for
/// idleness: a scope waits for the scope holding it, at most the connect timeout.
// @implements TX-12, REQ-2
pub(crate) struct SqlitePool {
    rt: Arc<Runtime>,
    pool: SqPool,
    _idle_reaper: IdleReaper,
}

// @implements TX-12, REQ-2
impl SqlitePool {
    // @implements TX-12, REQ-2
    pub(crate) fn connect_with_config(
        config: &ResolvedConnectionConfig,
    ) -> Result<Self, SqlFailure> {
        if config.driver != ConfigDialect::Sqlite {
            return Err(driver_failure(format!(
                "sqlite factory: config driver is {:?}, expected sqlite",
                config.driver
            )));
        }
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| driver_failure(format!("sqlite runtime: {e}")))?;
        let database = config.database.clone().unwrap_or_default();
        let in_memory = database.is_empty() || database == ":memory:";
        let (max, min) = if in_memory {
            (1, 1)
        } else {
            (config.max_pool.max(1) as usize, config.min_pool as usize)
        };
        let (rt, pool, idle_reaper) = managed_pool(
            "sqlite",
            rt,
            SqManager {
                database,
                query_timeout: config.query_timeout,
            },
            PoolSizing {
                max,
                min,
                connect_timeout: connect_bound(config.connect_timeout_millis),
                idle: Duration::from_millis(config.idle_timeout_millis),
            },
            |conn: SqliteDriver| Box::pin(async move { drop(conn) }),
        )?;
        Ok(SqlitePool {
            rt,
            pool,
            _idle_reaper: idle_reaper,
        })
    }

    // @implements TX-12, REQ-2
    fn get(&self) -> Result<SqObject, SqlFailure> {
        self.rt.block_on(async {
            self.pool
                .get()
                .await
                .map_err(|e| driver_failure(format!("sqlite acquire: {e}")))
        })
    }
}

// @implements TX-12, REQ-2
impl Driver for SqlitePool {
    // @implements CONF-14
    fn pool_status(&self) -> Option<crate::driver::PoolStatus> {
        let status = self.pool.status();
        Some(crate::driver::PoolStatus {
            open: status.size,
            idle: status.available,
        })
    }

    // @implements TX-12, REQ-2
    fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_> {
        Box::new(SqPrepared {
            pool: self,
            sql: sql.to_string(),
        })
    }

    // @implements TX-12, REQ-2
    fn pinned_connection(&self) -> Result<Option<Box<dyn TxConnection + Send + '_>>, SqlFailure> {
        Ok(Some(Box::new(SqTx {
            _rt: self.rt.clone(),
            conn: self.get()?,
        })))
    }

    // @implements REQ-2
    fn scope_key(&self, _: crate::driver::sealed::Seal) -> Option<usize> {
        Some(runtime_key(&self.rt))
    }

    // @implements TX-12, REQ-2
    fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        let mut tx = self.acquire_tx()?;
        tx.run("BEGIN", &[])?;
        Ok(tx)
    }

    // @implements TX-12, REQ-2
    fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        Ok(Box::new(SqTx {
            _rt: self.rt.clone(),
            conn: self.get()?,
        }))
    }
}

/// A statement of the SQLite pool outside a request scope: on a connection of its own.
// @implements TX-12, REQ-2
struct SqPrepared<'a> {
    pool: &'a SqlitePool,
    sql: String,
}

// @implements TX-12, REQ-2
impl PreparedStatement for SqPrepared<'_> {
    // @implements TX-12, REQ-2
    fn all(&mut self, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.pool.get()?.prepare(&self.sql).all(params)
    }
    // @implements GEN-12, CRUD-4
    fn all_read(
        &mut self,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        self.pool.get()?.prepare(&self.sql).all_read(params, read)
    }
    // @implements TX-12, REQ-2
    fn run(&mut self, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        self.pool.get()?.prepare(&self.sql).run(params)
    }
}

/// One connection of the SQLite pool, owned (a request scope's, or a transaction's): every statement and
/// the COMMIT/ROLLBACK run on it; dropping it returns it to the pool. `_rt` is the pool's runtime, whose
/// allocation is the pool's [`Driver::scope_key`]: kept while the connection is.
// @implements TX-12, REQ-2
struct SqTx {
    _rt: Arc<Runtime>,
    conn: SqObject,
}

// @implements TX-12, REQ-2
impl TxConnection for SqTx {
    // @implements TX-12, REQ-2
    fn execute(&mut self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.conn.prepare(sql).all(params)
    }
    // @implements TX-10, GEN-12, CRUD-4
    fn execute_read(
        &mut self,
        sql: &str,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        self.conn.prepare(sql).all_read(params, read)
    }
    // @implements TX-12, REQ-2
    fn run(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        self.conn.prepare(sql).run(params)
    }
    // @implements TX-12, REQ-2
    fn release(self: Box<Self>, poison: bool) -> Result<(), SqlFailure> {
        if poison {
            drop(SqObject::take(self.conn)); // detached from the pool ⇒ closed, never recycled.
        }
        Ok(())
    }
    // @implements TX-12, REQ-2
    fn commit(mut self: Box<Self>) -> Result<(), SqlFailure> {
        self.run("COMMIT", &[]).map(|_| ())
    }
    // @implements TX-12, REQ-2
    fn rollback(mut self: Box<Self>) -> Result<(), SqlFailure> {
        self.run("ROLLBACK", &[]).map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    // The pool of an in-memory SQLite database is its one connection: what one checkout wrote is there at the
    // next, and a second checkout while the first is held waits, at most the connect timeout.
    // @verifies TX-12
    #[test]
    fn an_in_memory_sqlite_pool_is_one_connection() {
        use super::*;
        use crate::connection_routing::ConnectionConfig;
        let config = ConnectionConfig {
            driver: Some(ConfigDialect::Sqlite),
            database: Some(":memory:".into()),
            connect_timeout_millis: Some(200),
            ..Default::default()
        }
        .resolve();
        let pool = SqlitePool::connect_with_config(&config).unwrap();
        let mut first = pool.pinned_connection().unwrap().unwrap();
        first
            .run("CREATE TABLE t (id INTEGER PRIMARY KEY)", &[])
            .unwrap();
        first.run("INSERT INTO t (id) VALUES (1)", &[]).unwrap();
        let waited = pool.pinned_connection().err().map(|e| e.message);
        assert!(
            waited.is_some_and(|m| m.contains("sqlite acquire")),
            "the one connection is held"
        );
        first.release(false).unwrap();
        let rows = pool.prepare("SELECT id FROM t").all(&[]).unwrap();
        assert_eq!(rows.len(), 1, "the next checkout is the same database");
        assert_eq!(pool.pool.status().max_size, 1);
    }

    // A request scope keeps the connection of a pool given to `for_driver` until the scope ends; when that
    // driver is dropped inside the scope and another is opened, the new driver's statements reach the new
    // database (the scope's key of a pool is not reused while it holds the old connection).
    // @verifies REQ-2
    #[test]
    fn a_new_driver_inside_a_scope_reads_its_own_database() {
        use super::*;
        use crate::connection_routing::ConnectionConfig;
        use crate::seam::{execute, for_driver, StatementIntent};
        let open = |v: &str| {
            let config = ConnectionConfig {
                driver: Some(ConfigDialect::Sqlite),
                database: Some(":memory:".into()),
                connect_timeout_millis: Some(200),
                ..Default::default()
            }
            .resolve();
            let pool = SqlitePool::connect_with_config(&config).unwrap();
            let mut c = pool.pinned_connection().unwrap().unwrap();
            c.run("CREATE TABLE t (v TEXT)", &[]).unwrap();
            c.run(&format!("INSERT INTO t (v) VALUES ('{v}')"), &[])
                .unwrap();
            c.release(false).unwrap();
            pool
        };
        let holds = |driver: &SqlitePool, v: &str| {
            let ctx = for_driver(driver);
            crate::leaves::with_ambient_context(&ctx, || {
                let sql = format!("SELECT v FROM t WHERE v = '{v}'");
                execute(&ctx, &sql, &[], &StatementIntent::read()).map(|rows| rows.len())
            })
            .unwrap()
        };
        crate::middleware::with_middleware_scope(|| {
            let a = open("a");
            assert_eq!(holds(&a, "a"), 1);
            assert_eq!(
                a.pool.status().available,
                0,
                "the scope keeps a's connection"
            );
            assert_eq!(
                holds(&a, "a"),
                1,
                "the next call uses the connection the scope keeps"
            );
            drop(a);
            let b = open("b");
            assert_eq!(holds(&b, "b"), 1, "b's statement reaches b's database");
        });
    }

    // A whitespace character (a tab, a newline) and a `\` in a startup setting are escaped with a `\`.
    // @verifies CONF-8
    #[test]
    fn a_startup_setting_escapes_whitespace_and_backslash() {
        let mut cfg = PgConfig::new();
        pg_startup_option(&mut cfg, "search_path", "a b\tc\nd\\e");
        assert_eq!(
            cfg.options.as_deref(),
            Some("-c search_path=a\\ b\\\tc\\\nd\\\\e")
        );
    }

    // A COMMIT / ROLLBACK ends the transaction of its connection only in the forms that end it: one AND CHAIN
    // opens the next, one to a savepoint (with or without WORK and SAVEPOINT) leaves it open.
    // @verifies TX-10
    #[test]
    fn a_transaction_control_statement_says_whether_a_transaction_is_open() {
        for (sql, open) in [
            ("BEGIN", Some(true)),
            ("start transaction read only", Some(true)),
            ("COMMIT", Some(false)),
            ("commit work;", Some(false)),
            ("ROLLBACK", Some(false)),
            ("ROLLBACK WORK AND NO CHAIN", Some(false)),
            ("COMMIT AND CHAIN", Some(true)),
            ("ROLLBACK AND CHAIN", Some(true)),
            ("ROLLBACK TO x", None),
            ("ROLLBACK TO SAVEPOINT x", None),
            ("ROLLBACK WORK TO x", None),
            ("ROLLBACK WORK TO SAVEPOINT x", None),
            ("COMMIT RELEASE", None),
            ("SAVEPOINT x", None),
            ("SET NAMES utf8mb4", None),
        ] {
            assert_eq!(tx_effect(sql), open, "{sql}");
        }
    }

    use super::*;
    use tokio_postgres::types::private::BytesMut;
    use tokio_postgres::types::{FromSql, IsNull};

    // @verifies CONF-5-1, CONF-5
    #[test]
    fn pg_pool_config_keeps_the_conn_string_sslmode() {
        let base = "host=localhost port=5433 user=u password=p dbname=d";
        let mode = |extra: &str| pg_pool_config(&format!("{base}{extra}")).unwrap().ssl_mode;
        assert_eq!(
            mode(" sslmode=require"),
            Some(deadpool_postgres::SslMode::Require)
        );
        assert_eq!(
            mode(" sslmode=disable"),
            Some(deadpool_postgres::SslMode::Disable)
        );
        assert_eq!(
            mode(" sslmode=prefer"),
            Some(deadpool_postgres::SslMode::Prefer)
        );
        // libpq's default when the conn string names none.
        assert_eq!(mode(""), Some(deadpool_postgres::SslMode::Prefer));
    }

    /// Encode `p` for a parameter of type `ty` through `to_sql_checked` — the entry tokio-postgres
    /// calls when it builds the Bind message — returning the wire bytes, `None` for a NULL.
    fn encode(p: &PgParam, ty: &PgType) -> Result<Option<Vec<u8>>, String> {
        let mut buf = BytesMut::new();
        match p.to_sql_checked(ty, &mut buf) {
            Ok(IsNull::Yes) => Ok(None),
            Ok(IsNull::No) => Ok(Some(buf.to_vec())),
            Err(e) => Err(e.to_string()),
        }
    }

    /// What the SERVER reads back from those bytes: decode them as the parameter's own type with
    /// tokio-postgres's `FromSql`, the same binary format PG parses.
    fn bound<T: for<'a> FromSql<'a>>(p: &PgParam, ty: &PgType) -> T {
        let raw = encode(p, ty)
            .unwrap_or_else(|e| panic!("{p:?} as {ty} must bind: {e}"))
            .unwrap_or_else(|| panic!("{p:?} as {ty} bound NULL"));
        T::from_sql(ty, &raw).unwrap_or_else(|e| panic!("{p:?} as {ty} is not valid {ty}: {e}"))
    }

    fn rejected(p: &PgParam, ty: &PgType) {
        if let Ok(raw) = encode(p, ty) {
            panic!("{p:?} as {ty} must fail, but bound {raw:?}");
        }
    }

    /// A value the type of its parameter cannot hold fails with the type.
    // @verifies SEC-4
    #[test]
    fn a_conversion_failure_names_the_type() {
        let text = |t: &str| PgParam::Str(t.to_string());
        for (p, ty, want) in [
            (text("MARK-7391"), PgType::UUID, "malformed uuid text"),
            (
                text("MARK-7391"),
                PgType::TIMESTAMP,
                "malformed timestamp text",
            ),
            (text("MARK-7391"), PgType::DATE, "malformed date text"),
            (text("MARK-7391"), PgType::TIME, "malformed time text"),
            (
                text("MARK-7391"),
                PgType::NUMERIC,
                "this string has no exact encoding as a numeric parameter",
            ),
            (
                PgParam::Float(f64::INFINITY),
                PgType::NUMERIC,
                "this float has no exact encoding as a numeric parameter",
            ),
            (
                PgParam::Int(739_173_917_391),
                PgType::INT4,
                "this int has no exact encoding as a int4 parameter",
            ),
            (
                PgParam::Array(vec![text("MARK-7391")]),
                PgType::INT4,
                "this arr has no exact encoding as a int4 parameter",
            ),
        ] {
            let failure = encode(&p, &ty).unwrap_err();
            assert!(failure.contains(want), "{failure}");
            assert!(
                !failure.contains("MARK") && !failure.contains("7391"),
                "{failure}"
            );
        }
    }

    /// #349: a value the parameter's type cannot hold EXACTLY fails the bind. It used to be
    /// truncated (`as i32` made id 4294967298 hit row 2) or written in another type's encoding (an
    /// i64 into NUMERIC / FLOAT8, an f64 into BIGINT).
    // @verifies COL-8
    #[test]
    fn pg_bind_fails_instead_of_truncating_or_reinterpreting() {
        rejected(&PgParam::Int(4_294_967_298), &PgType::INT4);
        rejected(&PgParam::Int(-2_147_483_649), &PgType::INT4);
        rejected(&PgParam::Int(70_000), &PgType::INT2);
        rejected(&PgParam::Int((1 << 53) + 1), &PgType::FLOAT8);
        rejected(&PgParam::Int((1 << 24) + 1), &PgType::FLOAT4);
        rejected(&PgParam::Int(i64::MAX), &PgType::FLOAT8);
        rejected(&PgParam::Float(1.5), &PgType::INT8);
        rejected(&PgParam::Float(f64::NAN), &PgType::INT4);
        rejected(&PgParam::Float(f64::INFINITY), &PgType::INT8);
        rejected(&PgParam::Float(9_223_372_036_854_775_808.0), &PgType::INT8);
        rejected(&PgParam::Float(3_000_000_000.0), &PgType::INT4);
        rejected(&PgParam::Float(1e300), &PgType::FLOAT4);
        rejected(&PgParam::Float(1e-300), &PgType::FLOAT4);
        // A type no arm encodes: an error, never another type's bytes (or a panic).
        rejected(&PgParam::Bool(true), &PgType::INT4);
        rejected(&PgParam::Str("1.5".into()), &PgType::INT4);
        rejected(&PgParam::Str("4294967298".into()), &PgType::INT4);
        rejected(&PgParam::Str("x".into()), &PgType::FLOAT8);
        rejected(&PgParam::Str("2".into()), &PgType::BOOL);
        rejected(&PgParam::Float(1.0), &PgType::TEXT);
        rejected(&PgParam::Int(1), &PgType::BYTEA);
        rejected(&PgParam::Array(vec![PgParam::Int(1)]), &PgType::INT4);
        rejected(
            &PgParam::Array(vec![PgParam::Int(4_294_967_297)]),
            &PgType::INT4_ARRAY,
        );
    }

    /// #350: malformed uuid text — non-ASCII included — is `None` (so the bind fails with
    /// "malformed uuid text"), never a panic. A 32-BYTE string of multi-byte characters used to put a
    /// byte-offset slice inside a character and panic mid-Bind, poisoning the pooled connection.
    // @verifies COL-8
    #[test]
    fn uuid_text_to_bytes_rejects_malformed_text_without_panicking() {
        let multibyte = format!("a{}a", "é".repeat(15));
        assert_eq!(multibyte.len(), 32);
        assert_eq!(uuid_text_to_bytes(&multibyte), None);
        assert_eq!(uuid_text_to_bytes(&"é".repeat(16)), None);
        assert_eq!(uuid_text_to_bytes(&format!("{}é", "0".repeat(30))), None);
        // A sign is not a hex digit (`from_str_radix` accepted "+f").
        assert_eq!(uuid_text_to_bytes(&format!("+f{}", "0".repeat(30))), None);
        assert_eq!(uuid_text_to_bytes(&"0".repeat(31)), None);
        assert_eq!(uuid_text_to_bytes(&"0".repeat(33)), None);
        assert_eq!(uuid_text_to_bytes(&format!("{}g", "0".repeat(31))), None);
        assert_eq!(
            uuid_text_to_bytes("0123ABCD-0000-4000-8000-00000000beef"),
            Some([0x01, 0x23, 0xab, 0xcd, 0, 0, 0x40, 0, 0x80, 0, 0, 0, 0, 0, 0xbe, 0xef])
        );
        assert_eq!(
            uuid_text(&uuid_text_to_bytes("0123ABCD-0000-4000-8000-00000000beef").unwrap())
                .unwrap(),
            "0123abcd-0000-4000-8000-00000000beef"
        );
        assert_eq!(
            uuid_text_to_bytes("0123abcd000040008000000000000001"),
            Some([0x01, 0x23, 0xab, 0xcd, 0, 0, 0x40, 0, 0x80, 0, 0, 0, 0, 0, 0, 0x01])
        );
        assert!(encode(&PgParam::Str(multibyte), &PgType::UUID)
            .unwrap_err()
            .contains("malformed uuid text"));
    }

    /// #349: a value the parameter's type CAN hold binds as exactly that value.
    // @verifies COL-8
    #[test]
    fn pg_bind_converts_exactly_to_the_parameter_type() {
        assert_eq!(bound::<i16>(&PgParam::Int(-32_768), &PgType::INT2), -32_768);
        assert_eq!(bound::<i32>(&PgParam::Int(2), &PgType::INT4), 2);
        assert_eq!(
            bound::<i64>(&PgParam::Int(i64::MAX), &PgType::INT8),
            i64::MAX
        );
        assert_eq!(
            bound::<rust_decimal::Decimal>(&PgParam::Int(500), &PgType::NUMERIC),
            rust_decimal::Decimal::from(500)
        );
        assert_eq!(
            bound::<rust_decimal::Decimal>(&PgParam::Int(i64::MIN), &PgType::NUMERIC),
            rust_decimal::Decimal::from(i64::MIN)
        );
        assert_eq!(bound::<f64>(&PgParam::Int(5), &PgType::FLOAT8), 5.0);
        assert_eq!(
            bound::<f64>(&PgParam::Int(1 << 53), &PgType::FLOAT8),
            9_007_199_254_740_992.0
        );
        assert_eq!(bound::<f32>(&PgParam::Int(-7), &PgType::FLOAT4), -7.0);
        assert_eq!(bound::<String>(&PgParam::Int(-42), &PgType::TEXT), "-42");
        assert_eq!(bound::<i64>(&PgParam::Float(1.0), &PgType::INT8), 1);
        assert_eq!(bound::<i32>(&PgParam::Float(-3.0), &PgType::INT4), -3);
        assert_eq!(bound::<i16>(&PgParam::Float(0.0), &PgType::INT2), 0);
        assert_eq!(bound::<f64>(&PgParam::Float(0.1), &PgType::FLOAT8), 0.1);
        assert_eq!(bound::<f32>(&PgParam::Float(0.5), &PgType::FLOAT4), 0.5);
        assert!(bound::<f64>(&PgParam::Float(f64::NAN), &PgType::FLOAT8).is_nan());
        assert_eq!(
            bound::<rust_decimal::Decimal>(&PgParam::Float(12.5), &PgType::NUMERIC),
            rust_decimal::Decimal::new(125, 1)
        );
        assert_eq!(
            bound::<rust_decimal::Decimal>(&PgParam::Float(90.28571428571429), &PgType::NUMERIC),
            rust_decimal::Decimal::new(9_028_571_428_571_429, 14)
        );
        assert!(bound::<bool>(&PgParam::Bool(true), &PgType::BOOL));
        assert_eq!(encode(&PgParam::Null, &PgType::INT4), Ok(None));
        assert_eq!(encode(&PgParam::Null, &PgType::BYTEA), Ok(None));
    }

    /// The text-carried shapes keep binding as before: text-like / json, uuid, timestamp, date, and
    /// the `= ANY($1)` arrays whose elements recurse through the same `to_sql`.
    // @verifies COL-8, SQL-2
    #[test]
    fn pg_bind_keeps_the_text_and_array_shapes() {
        assert_eq!(
            bound::<i64>(&PgParam::Str(" 9007199254740993".into()), &PgType::INT8),
            9_007_199_254_740_993
        );
        assert_eq!(
            bound::<f64>(&PgParam::Str("1.5".into()), &PgType::FLOAT8),
            1.5
        );
        assert!(bound::<bool>(&PgParam::Str("true".into()), &PgType::BOOL));
        for ty in [
            PgType::TEXT,
            PgType::VARCHAR,
            PgType::BPCHAR,
            PgType::NAME,
            PgType::JSON,
        ] {
            assert_eq!(
                bound::<String>(&PgParam::Str("{\"a\":1}".into()), &ty),
                "{\"a\":1}"
            );
        }
        let mood = PgType::new(
            "mood".into(),
            90_001,
            Kind::Enum(vec!["ok".into()]),
            "public".into(),
        );
        assert_eq!(
            encode(&PgParam::Str("ok".into()), &mood),
            Ok(Some(b"ok".to_vec()))
        );
        assert_eq!(
            encode(
                &PgParam::Str("0123abcd-0000-4000-8000-00000000beef".into()),
                &PgType::UUID
            ),
            Ok(Some(vec![
                0x01, 0x23, 0xab, 0xcd, 0, 0, 0x40, 0, 0x80, 0, 0, 0, 0, 0, 0xbe, 0xef
            ]))
        );
        assert_eq!(
            bound::<chrono::NaiveDateTime>(
                &PgParam::Str("2024-01-02 03:04:05".into()),
                &PgType::TIMESTAMP
            )
            .to_string(),
            "2024-01-02 03:04:05"
        );
        assert_eq!(
            bound::<chrono::NaiveDateTime>(
                &PgParam::Str("2024-01-02 03:04:05.0607".into()),
                &PgType::TIMESTAMP
            )
            .to_string(),
            "2024-01-02 03:04:05.060700"
        );
        assert_eq!(
            bound::<chrono::NaiveDate>(&PgParam::Str("2024-01-02".into()), &PgType::DATE)
                .to_string(),
            "2024-01-02"
        );
        assert_eq!(
            bound::<Vec<i32>>(
                &PgParam::Array(vec![PgParam::Int(1), PgParam::Int(2)]),
                &PgType::INT4_ARRAY
            ),
            vec![1, 2]
        );
        assert_eq!(
            bound::<Vec<i64>>(
                &PgParam::Array(vec![PgParam::Int(i64::MIN)]),
                &PgType::INT8_ARRAY
            ),
            vec![i64::MIN]
        );
        assert_eq!(
            bound::<Vec<String>>(
                &PgParam::Array(vec![PgParam::Str("x".into())]),
                &PgType::TEXT_ARRAY
            ),
            vec!["x".to_string()]
        );
        assert_eq!(
            bound::<Vec<rust_decimal::Decimal>>(
                &PgParam::Array(vec![PgParam::Float(1.25)]),
                &PgType::NUMERIC_ARRAY
            ),
            vec![rust_decimal::Decimal::new(125, 2)]
        );
        assert_eq!(
            bound::<Vec<i32>>(&PgParam::Array(vec![]), &PgType::INT4_ARRAY),
            Vec::<i32>::new()
        );
    }
}
