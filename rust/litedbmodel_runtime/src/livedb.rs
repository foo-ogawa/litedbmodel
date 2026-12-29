//! litedbmodel v2 SCP — live PostgreSQL / MySQL drivers (Rust, WS7g #36; async+pool #40).
//!
//! The SAME [`Driver`](crate::driver::Driver) seam the SQLite conformance uses, now backed by
//! ASYNC connection POOLS — restoring the old `litedbmodel.rs` execution model that the v2
//! migration had regressed to synchronous single-connection `postgres`/`mysql` crates (#40):
//!
//!   - Postgres: `tokio-postgres` + `deadpool-postgres` (`Pool::Postgres(deadpool_postgres::Pool)`
//!     in the old `.rs`). `$N` is the native placeholder and RETURNING is native — nothing to adapt.
//!   - MySQL: `sqlx` connections in a `deadpool` pool, on the tokio runtime. MySQL uses `?` natively;
//!     MySQL 8.0 has NO `RETURNING`, so an `INSERT … RETURNING` is emulated at this seam (strip →
//!     INSERT → re-select the AUTO_INCREMENT PK) — the dialect-behavior-by-convention the WS6 TS
//!     ScpDialect uses.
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
//! the [`ExecutionContext`](crate::exec_context) seam's `with_transaction`. The seam calls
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

use behavior_contracts::Value;
use deadpool_postgres::{Config as PgConfig, Pool as PgPool, Runtime as PgRuntime};
use sqlx::mysql::{MySqlConnectOptions, MySqlRow};
use sqlx::{Column, Connection as _, MySqlConnection, Row, TypeInfo, ValueRef as SqlxValueRef};
use std::borrow::Cow;
use std::sync::Arc;
use std::time::Duration;
use tokio::runtime::Runtime;
use tokio_postgres::types::{Kind, ToSql, Type as PgType};
use tokio_postgres::NoTls;

use crate::connection_routing::{
    ConfigDialect, ResolvedConnectionConfig, DEFAULT_CONNECT_TIMEOUT_MILLIS,
    DEFAULT_IDLE_TIMEOUT_MILLIS,
};
use crate::driver::{Driver, PreparedStatement, RunInfo};
use crate::errors::SqlFailure;
use crate::exec_context::{SessionConnection, TxConnection};
use crate::sql_render::placeholder_positions;
use crate::wire::{WireRow, WireValue};

fn driver_failure(msg: impl Into<String>) -> SqlFailure {
    SqlFailure {
        kind: "driver_error".into(),
        policy: "fail".into(),
        sqlite_code: None,
        message: msg.into(),
    }
}

/// A Postgres tx-path failure that ALWAYS embeds the SQLSTATE code when the driver error carries one
/// (Phase B / #82). tokio-postgres's `Display` for a server error can abbreviate to just `db error`
/// (notably a serialization failure surfaced at COMMIT), which would hide the `40001` / `40P01` the
/// retryable-error classifier ([`crate::tx_options::is_retryable_tx_error`]) keys on. Extracting the
/// SQLSTATE via `as_db_error().code()` and appending it makes the whole-tx retry loop reliable
/// regardless of the Display verbosity — the classification is by the STABLE code, not fragile text.
fn pg_err(context: &str, e: &tokio_postgres::Error) -> SqlFailure {
    let code = e
        .as_db_error()
        .map(|db| format!(" (SQLSTATE {})", db.code().code()))
        .unwrap_or_default();
    driver_failure(format!("{context}: {e}{code}"))
}

/// The plan's default concurrency (spec) — the pool is sized to match so `concurrency` sibling
/// relations can each hold a live connection without starving.
pub const DEFAULT_POOL_SIZE: usize = 16;

/// The acquire budget of the conn-string / URL constructors ([`PostgresDriver::connect`],
/// [`MysqlDriver::connect`]), in seconds: the `connect_timeout_millis` default of the connection
/// config, which is the v1 pg/mysql drivers' `config.timeout || 30`. A pool built from a
/// [`ResolvedConnectionConfig`] takes its budget from that config instead.
pub const DEFAULT_ACQUIRE_TIMEOUT_SECONDS: u64 = DEFAULT_CONNECT_TIMEOUT_MILLIS / 1000;

/// The env var that overrides [`DEFAULT_ACQUIRE_TIMEOUT_SECONDS`] — the run gate's channel, and the
/// only one it has (phase 2 drives `cargo test`, so it cannot pass an argument).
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
fn acquire_timeout() -> Duration {
    let secs = std::env::var(ACQUIRE_TIMEOUT_ENV)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|s| *s > 0)
        .unwrap_or(DEFAULT_ACQUIRE_TIMEOUT_SECONDS);
    Duration::from_secs(secs)
}

/// `connect_timeout_millis` as a bound on getting a connection: `0` is no limit.
fn connect_bound(millis: u64) -> Option<Duration> {
    (millis > 0).then(|| Duration::from_millis(millis))
}

/// How long a sweep of the Postgres pool's [`IdleReaper`] runs the driver's runtime.
const REAPER_SLICE: Duration = Duration::from_millis(10);

/// Closes a pool's connections once they have gone unused for `idle`, on a thread of its own.
///
/// The drivers' runtime is current-thread: it only runs while some caller is inside `block_on`. In a
/// quiet application nothing drives it, so no connection's task would run and an idle connection
/// would stay open on the server until the next query. This thread wakes every `idle` and runs
/// `sweep`, which closes, inside the runtime, what has been idle for `idle` — an idle connection is
/// closed between `idle` and `2 × idle` after its last use. The thread stops when the reaper (the
/// driver that owns it) is dropped.
struct IdleReaper {
    _stop: std::sync::mpsc::Sender<()>,
}

impl IdleReaper {
    fn spawn(idle: Duration, sweep: impl Fn() + Send + 'static) -> Result<Self, SqlFailure> {
        let (stop, stopped) = std::sync::mpsc::channel::<()>();
        std::thread::Builder::new()
            .name("litedbmodel-idle-reaper".into())
            .spawn(move || {
                while let Err(std::sync::mpsc::RecvTimeoutError::Timeout) =
                    stopped.recv_timeout(idle)
                {
                    sweep();
                }
            })
            .map_err(|e| driver_failure(format!("idle reaper thread: {e}")))?;
        Ok(IdleReaper { _stop: stop })
    }
}

// ── Postgres (tokio-postgres + deadpool-postgres) ──────────────────────────────

/// A live Postgres driver: a `deadpool-postgres` pool over `tokio-postgres`, on a shared tokio
/// runtime. Reads check out a pooled connection per call (parallel-safe); a write-tx OWNS one pooled
/// connection for the BEGIN…COMMIT span via [`Driver::begin_tx`] (per-execution ownership §3 — no
/// driver-global writer slot).
pub struct PostgresDriver {
    rt: Arc<Runtime>,
    pool: PgPool,
    _idle_reaper: IdleReaper,
}

/// The pool config [`PostgresDriver::connect`] builds from a libpq-style conn string. The conn
/// string's `sslmode` carries over: the pool connects without a TLS connector, so `sslmode=require`
/// makes every connect fail rather than fall back to an unencrypted session.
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

impl PostgresDriver {
    /// Connect with a libpq-style conn string, e.g.
    /// "host=localhost port=5433 user=testuser password=testpass dbname=testdb".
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
        )
    }

    /// Build the pool both constructors share: `max` connections; getting one — waiting for a free
    /// slot, and opening a new connection — bounded by `connect_timeout` each (`None` ⇒ no limit); and an [`IdleReaper`]
    /// closing connections unused for `idle`. `deadpool` has no idle timeout of its own, so the sweep
    /// `retain`s only the connections whose `last_used` (deadpool's time since the connection was last
    /// CHECKED OUT) is under `idle` — a connection held longer than `idle` is therefore closed at the
    /// first sweep after it is returned.
    fn assemble(
        rt: Runtime,
        mut cfg: PgConfig,
        max: usize,
        connect_timeout: Option<Duration>,
        idle: Duration,
    ) -> Result<Self, SqlFailure> {
        let mut pool_cfg = deadpool_postgres::PoolConfig::new(max);
        pool_cfg.timeouts.wait = connect_timeout;
        pool_cfg.timeouts.create = connect_timeout;
        cfg.pool = Some(pool_cfg);
        let pool = cfg
            .create_pool(Some(PgRuntime::Tokio1), NoTls)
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
        // SIZING (construction knob): max_pool is the SOLE cap. min_pool has no deadpool equivalent.
        Self::assemble(
            rt,
            cfg,
            config.max_pool as usize,
            connect_bound(config.connect_timeout_millis),
            Duration::from_millis(config.idle_timeout_millis),
        )
    }

    pub fn exec_ddl(&self, statements: &[String]) -> Result<(), SqlFailure> {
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
    pub fn total_connections(&self) -> usize {
        self.pool.status().size
    }
}

impl Driver for PostgresDriver {
    fn dialect(&self) -> &'static str {
        "postgres"
    }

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
        Ok(Box::new(PgTx { rt: &self.rt, conn }))
    }

    /// Check out ONE pooled connection WITHOUT issuing BEGIN (#93 seam-routed tx control): the tx
    /// runtime pins THIS connection then seam-issues the SET + `BEGIN` + `COMMIT`/`ROLLBACK` on it, so a
    /// registered middleware observes them. Concurrent `acquire_tx` calls still get DISTINCT pooled
    /// connections ⇒ the concurrent-tx isolation is UNCHANGED (only WHERE the BEGIN text is issued moved
    /// into the seam — the connection ownership is identical to [`Driver::begin_tx`]).
    fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        let conn = self.rt.block_on(async {
            self.pool
                .get()
                .await
                .map_err(|e| driver_failure(format!("postgres pool get (tx): {e}")))
        })?;
        Ok(Box::new(PgTx { rt: &self.rt, conn }))
    }

    /// Acquire ONE pooled connection with the SESSION-config `setup` statements applied (Phase C / #88
    /// `configuredPool`): NOT wrapped in a transaction (a session SET is a connection property; and a
    /// mid-statement `statement_timeout` firing must abort the STATEMENT, not a surrounding tx). Every
    /// statement of one seam call runs on this connection; `finish` runs the RESET statements (unless
    /// poisoned) and drops the connection back to the pool.
    fn session_connection(
        &self,
        setup: &[String],
        reset: &[String],
    ) -> Result<Box<dyn SessionConnection + '_>, SqlFailure> {
        let conn = self.rt.block_on(async {
            let client = self
                .pool
                .get()
                .await
                .map_err(|e| driver_failure(format!("postgres pool get (session): {e}")))?;
            for sql in setup {
                client
                    .batch_execute(sql)
                    .await
                    .map_err(|e| driver_failure(format!("postgres session setup [{sql}]: {e}")))?;
            }
            Ok::<_, SqlFailure>(client)
        })?;
        Ok(Box::new(PgSession {
            rt: &self.rt,
            conn: Some(conn),
            reset: reset.to_vec(),
        }))
    }
}

/// A session-configured PG owned connection (Phase C / #88): the SET statements were applied at
/// acquisition; `finish` runs the RESET statements (clean) or drops the connection (poison), returning
/// it to the pool either way (drop returns it). Reuses [`PgTx`]'s param/row machinery for statements.
struct PgSession<'a> {
    rt: &'a Runtime,
    conn: Option<deadpool_postgres::Object>,
    reset: Vec<String>,
}

impl SessionConnection for PgSession<'_> {
    fn execute(&mut self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        let owned: Vec<PgParam> = params.iter().map(to_pg_param).collect::<Result<_, _>>()?;
        let refs: Vec<&(dyn ToSql + Sync)> =
            owned.iter().map(|p| p as &(dyn ToSql + Sync)).collect();
        let conn = self.conn.as_ref().expect("pg session conn present");
        self.rt.block_on(async move {
            let rows = pg_query_cached(conn, sql, refs.as_slice())
                .await
                .map_err(|e| pg_err(&format!("postgres session query [{sql}]"), &e))?;
            pg_rows_to_wire(&rows)
        })
    }
    fn run(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        let owned: Vec<PgParam> = params.iter().map(to_pg_param).collect::<Result<_, _>>()?;
        let refs: Vec<&(dyn ToSql + Sync)> =
            owned.iter().map(|p| p as &(dyn ToSql + Sync)).collect();
        let conn = self.conn.as_ref().expect("pg session conn present");
        let changes = self.rt.block_on(async move {
            pg_execute_cached(conn, sql, refs.as_slice())
                .await
                .map_err(|e| pg_err(&format!("postgres session execute [{sql}]"), &e))
        })?;
        Ok(RunInfo {
            changes: changes as i64,
            last_insert_rowid: 0,
        })
    }
    fn finish(mut self: Box<Self>, poison: bool) -> Result<(), SqlFailure> {
        let conn = self.conn.take().expect("pg session conn present");
        if poison {
            // A poisoned (possibly aborted-by-timeout) connection: drop it via deadpool's remove-on-
            // drop path — do NOT return it to the pool clean, and do NOT run a reset (which would fail
            // on an aborted connection). deadpool returns a dropped Object to the pool; the failed
            // statement already left the connection in a defined post-error state, so a plain drop is
            // the safe release (matching the TS `release(conn, destroy=true)` intent — pooled state is
            // reset by the server on the next checkout's session statements anyway).
            drop(conn);
            return Ok(());
        }
        let reset = std::mem::take(&mut self.reset);
        self.rt.block_on(async move {
            for sql in &reset {
                conn.batch_execute(sql)
                    .await
                    .map_err(|e| pg_err(&format!("postgres session reset [{sql}]"), &e))?;
            }
            drop(conn); // clean: return to pool
            Ok(())
        })
    }
}

struct PgPrepared<'a> {
    driver: &'a PostgresDriver,
    sql: String,
}

/// An OWNED Postgres transaction connection (§3 per-execution ownership — the rust analogue of v1
/// `PoolTransaction::Postgres`). Holds ONE `deadpool` connection for the tx's whole span; every
/// statement + the final COMMIT/ROLLBACK run on it. Dropping the `conn` returns it to the pool.
struct PgTx<'a> {
    rt: &'a Runtime,
    conn: deadpool_postgres::Object,
}

impl TxConnection for PgTx<'_> {
    fn execute(&mut self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        let owned: Vec<PgParam> = params.iter().map(to_pg_param).collect::<Result<_, _>>()?;
        let refs: Vec<&(dyn ToSql + Sync)> =
            owned.iter().map(|p| p as &(dyn ToSql + Sync)).collect();
        let conn = &self.conn;
        self.rt.block_on(async move {
            let rows = pg_query_cached(conn, sql, refs.as_slice())
                .await
                .map_err(|e| pg_err(&format!("postgres tx query [{sql}]"), &e))?;
            pg_rows_to_wire(&rows)
        })
    }

    fn run(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        let owned: Vec<PgParam> = params.iter().map(to_pg_param).collect::<Result<_, _>>()?;
        let refs: Vec<&(dyn ToSql + Sync)> =
            owned.iter().map(|p| p as &(dyn ToSql + Sync)).collect();
        let conn = &self.conn;
        let changes = self.rt.block_on(async move {
            pg_execute_cached(conn, sql, refs.as_slice())
                .await
                .map_err(|e| pg_err(&format!("postgres tx execute [{sql}]"), &e))
        })?;
        Ok(RunInfo {
            changes: changes as i64,
            last_insert_rowid: 0, // PG has no lastInsertId; the RETURNING path uses execute()'s rows.
        })
    }

    fn release(self: Box<Self>, poison: bool) -> Result<(), SqlFailure> {
        // The COMMIT/ROLLBACK was already seam-issued on this connection. Release = drop the pooled
        // Object (deadpool returns it to the pool). `poison` ⇒ DESTROY it (do not return a
        // possibly-broken connection): deadpool's `Object::take` detaches it so its Drop discards the
        // connection instead of recycling. Dropped inside the runtime for consistency with the async
        // pool machinery.
        let PgTx { rt, conn } = *self;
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

    fn commit(self: Box<Self>) -> Result<(), SqlFailure> {
        let conn = self.conn;
        self.rt.block_on(async move {
            conn.batch_execute("COMMIT")
                .await
                .map_err(|e| pg_err("postgres COMMIT", &e))
        })
    }

    fn rollback(self: Box<Self>) -> Result<(), SqlFailure> {
        let conn = self.conn;
        self.rt.block_on(async move {
            conn.batch_execute("ROLLBACK")
                .await
                .map_err(|e| pg_err("postgres ROLLBACK", &e))
        })
    }
}

/// An owned param that implements `tokio_postgres::types::ToSql` for the shapes render emits: the
/// scalar values, plus a homogeneous ARRAY for a no-cast `= ANY($1)` IN-list / relation-batch
/// `= ANY($1::T[])` (#46 — the authored PG IN-list binds the list as ONE array param, letting PG
/// infer the element type from the column: int / uuid / empty).
#[derive(Debug)]
enum PgParam {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Str(String),
    Array(Vec<PgParam>),
}

impl ToSql for PgParam {
    fn to_sql(
        &self,
        ty: &PgType,
        out: &mut tokio_postgres::types::private::BytesMut,
    ) -> Result<tokio_postgres::types::IsNull, Box<dyn std::error::Error + Sync + Send>> {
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
                // numeric slot fails ("db error"). Encode the exact NUMERIC via rust_decimal.
                PgType::NUMERIC => {
                    let d = rust_decimal::Decimal::try_from(*f).map_err(
                        |e| -> Box<dyn std::error::Error + Sync + Send> {
                            format!("scp pg driver: numeric param {f} not representable: {e}")
                                .into()
                        },
                    )?;
                    d.to_sql(ty, out)
                }
                _ => Err(unbindable(self, ty)),
            },
            // A UUID column/element: PG's binary protocol expects the 16-byte form, and
            // `String::to_sql` only accepts text types — so serialize the canonical hex string to
            // its 16 bytes. This keeps the authored no-cast `= ANY($1)` form (#46 uuid IN-list): PG
            // infers `uuid[]` from the column, and each element binds as a real uuid.
            PgParam::Str(s) if *ty == PgType::UUID => {
                let bytes = uuid_text_to_bytes(s).ok_or_else(
                    || -> Box<dyn std::error::Error + Sync + Send> {
                        format!("scp pg driver: malformed uuid text {s:?}").into()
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
                        format!("scp pg driver: malformed timestamp text {s:?}: {e}").into()
                    })?
                    .to_sql(ty, out)
            }
            PgParam::Str(s) if *ty == PgType::DATE => {
                let d = chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(
                    |e| -> Box<dyn std::error::Error + Sync + Send> {
                        format!("scp pg driver: malformed date text {s:?}: {e}").into()
                    },
                )?;
                d.to_sql(ty, out)
            }
            // The types whose binary form IS the UTF-8 text: the text-like set tokio-postgres's own
            // `&str` accepts (text / varchar / bpchar / name / unknown / citext / ltree…), `json`,
            // and an enum (its label). Not `jsonb`, whose binary form starts with a version byte.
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
    fn accepts(_ty: &PgType) -> bool {
        true
    }
    tokio_postgres::types::to_sql_checked!();
}

/// The bind error for a value `ty` cannot hold exactly, or a (value, type) pair no
/// [`PgParam::to_sql`] arm encodes.
fn unbindable(p: &PgParam, ty: &PgType) -> Box<dyn std::error::Error + Sync + Send> {
    format!("scp pg driver: {p:?} has no exact encoding as a {ty} parameter").into()
}

/// A `uuid` column read as its canonical text. tokio-postgres has no built-in `String`
/// `FromSql` for `uuid` (that needs the `uuid` crate feature), so read the raw 16 bytes and format
/// the canonical `8-4-4-4-12` hex — the SAME uuid-as-text form SQLite/MySQL return, so the assembled
/// row encodes identically across dialects.
struct PgUuidText(String);

impl<'a> tokio_postgres::types::FromSql<'a> for PgUuidText {
    fn from_sql(
        _ty: &PgType,
        raw: &'a [u8],
    ) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        if raw.len() != 16 {
            return Err(format!(
                "scp pg driver: uuid column is {} bytes (expected 16)",
                raw.len()
            )
            .into());
        }
        let h = |b: u8| format!("{b:02x}");
        let hex: String = raw.iter().map(|b| h(*b)).collect();
        // Insert hyphens at the canonical 8-4-4-4-12 boundaries.
        let text = format!(
            "{}-{}-{}-{}-{}",
            &hex[0..8],
            &hex[8..12],
            &hex[12..16],
            &hex[16..20],
            &hex[20..32],
        );
        Ok(PgUuidText(text))
    }

    fn accepts(ty: &PgType) -> bool {
        *ty == PgType::UUID
    }
}

/// Parse a canonical UUID text (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`, hyphens optional) to its 16
/// raw bytes — the wire form PG's binary `uuid` param expects. Returns `None` on a malformed input.
///
/// Reads the input as BYTES, one ASCII hex digit each: any other byte (a sign, a non-hex letter,
/// any byte of a multi-byte character) is malformed. Slicing the `str` at byte offsets panicked
/// when an offset fell inside a character (#350).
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
fn timestamp_text(at: chrono::NaiveDateTime) -> String {
    let text = at.format("%Y-%m-%d %H:%M:%S%.6f").to_string();
    text.trim_end_matches('0').trim_end_matches('.').to_string()
}

/// Decode one Postgres column DIRECTLY into the BC-owned [`WireValue`] (one-pass row assembly — no bc
/// [`Value`] detour), matching the SQLite conformance row encoding. Numbers ride as raw decimal text
/// ([`WireValue::int`]/[`WireValue::float`]); dates/uuid canonicalize to their text form; NULL → [`WireValue::Null`].
fn pg_cell_to_wire(row: &tokio_postgres::Row, idx: usize) -> Result<WireValue, SqlFailure> {
    let col = &row.columns()[idx];
    let ty = col.type_();
    let v = match *ty {
        PgType::INT2 => row
            .try_get::<_, Option<i16>>(idx)
            .map(|o| o.map(|i| WireValue::int(i as i64))),
        PgType::INT4 => row
            .try_get::<_, Option<i32>>(idx)
            .map(|o| o.map(|i| WireValue::int(i as i64))),
        PgType::INT8 => row
            .try_get::<_, Option<i64>>(idx)
            .map(|o| o.map(WireValue::int)),
        PgType::FLOAT4 => row
            .try_get::<_, Option<f32>>(idx)
            .map(|o| o.map(|f| WireValue::float(f as f64))),
        PgType::FLOAT8 => row
            .try_get::<_, Option<f64>>(idx)
            .map(|o| o.map(WireValue::float)),
        PgType::BOOL => row
            .try_get::<_, Option<bool>>(idx)
            .map(|o| o.map(WireValue::Bool)),
        // A `uuid` column: tokio-postgres has no String FromSql for uuid, so read the raw 16 bytes
        // and format the canonical text — matching the SQLite/MySQL uuid-as-text row encoding.
        PgType::UUID => row
            .try_get::<_, Option<PgUuidText>>(idx)
            .map(|o| o.map(|u| WireValue::Str(u.0.into()))),
        // TIMESTAMP/DATE columns: tokio-postgres has no `String` FromSql for a temporal type, so read
        // the native chrono value and canonicalize to the SAME `YYYY-MM-DD HH:MM:SS` text the seed +
        // the SQLite/MySQL read use (the bind path above parses this exact form). date→canonical string
        // is the v2 read contract (a TIMESTAMP column round-trips as its text, never a driver-native type).
        PgType::TIMESTAMP => row
            .try_get::<_, Option<chrono::NaiveDateTime>>(idx)
            .map(|o| o.map(|d| WireValue::Str(timestamp_text(d).into()))),
        PgType::TIMESTAMPTZ => row
            .try_get::<_, Option<chrono::DateTime<chrono::Utc>>>(idx)
            .map(|o| o.map(|d| WireValue::Str(timestamp_text(d.naive_utc()).into()))),
        PgType::DATE => row
            .try_get::<_, Option<chrono::NaiveDate>>(idx)
            .map(|o| o.map(|d| WireValue::Str(d.format("%Y-%m-%d").to_string().into()))),
        _ => row
            .try_get::<_, Option<String>>(idx)
            .map(|o| o.map(|t| WireValue::Str(t.into()))),
    }
    .map_err(|e| driver_failure(format!("postgres read col {}: {e}", col.name())))?;
    Ok(v.unwrap_or(WireValue::Null))
}

fn pg_rows_to_wire(rows: &[tokio_postgres::Row]) -> Result<Vec<WireValue>, SqlFailure> {
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let mut entries: Vec<(std::borrow::Cow<'static, str>, WireValue)> =
            Vec::with_capacity(row.columns().len());
        for (i, col) in row.columns().iter().enumerate() {
            entries.push((col.name().to_string().into(), pg_cell_to_wire(row, i)?));
        }
        out.push(WireValue::Row(WireRow { entries }));
    }
    Ok(out)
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
// cache persisting in the pool), the tx-owned connection ([`PgTx`], one `Object` for the tx span), and
// a session-configured connection ([`PgSession`]). Concurrent transactions each own a DISTINCT `Object`
// ⇒ a DISTINCT statement cache ⇒ the Phase A-F concurrent-tx isolation is untouched.

/// Run a cached-prepared `query` (SELECT / native RETURNING) on a deadpool PG connection: prepare the
/// SQL ONCE (cached on the connection), then execute the reused [`tokio_postgres::Statement`].
async fn pg_query_cached(
    conn: &deadpool_postgres::Object,
    sql: &str,
    refs: &[&(dyn ToSql + Sync)],
) -> Result<Vec<tokio_postgres::Row>, tokio_postgres::Error> {
    let stmt = conn.prepare_cached(sql).await?;
    conn.query(&stmt, refs).await
}

/// Run a cached-prepared `execute` (non-RETURNING write) on a deadpool PG connection: prepare ONCE
/// (cached on the connection), then execute the reused [`tokio_postgres::Statement`].
async fn pg_execute_cached(
    conn: &deadpool_postgres::Object,
    sql: &str,
    refs: &[&(dyn ToSql + Sync)],
) -> Result<u64, tokio_postgres::Error> {
    let stmt = conn.prepare_cached(sql).await?;
    conn.execute(&stmt, refs).await
}

impl PreparedStatement for PgPrepared<'_> {
    fn all(&mut self, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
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
            let rows = pg_query_cached(&client, sql.as_str(), refs.as_slice())
                .await
                .map_err(|e| driver_failure(format!("postgres query [{sql}]: {e}")))?;
            pg_rows_to_wire(&rows)
        })
    }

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
            let changes = pg_execute_cached(&client, sql.as_str(), refs.as_slice())
                .await
                .map_err(|e| driver_failure(format!("postgres execute [{sql}]: {e}")))?;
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
// statement cache is added here — it would be redundant with sqlx's and, worse, a naïve one would
// collide with the RETURNING emulation below (a prepared statement path bypasses the conn-level
// RETURNING interception — the same carve-out the Go fix documented). Checking a connection out and
// returning it send nothing to the server (see [`MyManager`]); a RETURNING write costs the extra round
// trips of its strip→INSERT→re-select emulation.

/// One pooled MySQL connection, and whether a call on it failed in a way that leaves it unusable —
/// [`MyConn::fail`] decides that, for every call. [`MyManager::recycle`] closes a broken connection
/// instead of handing it out again.
struct MyConn {
    raw: MySqlConnection,
    broken: bool,
}

impl MyConn {
    /// The failure of the sqlx call `what` on this connection. Any error but one the server reported
    /// for the statement (`sqlx::Error::Database`) — an I/O or protocol error — leaves the connection
    /// in an unknown state, so it is marked broken.
    fn fail(&mut self, what: &str, e: sqlx::Error) -> SqlFailure {
        if !matches!(e, sqlx::Error::Database(_)) {
            self.broken = true;
        }
        driver_failure(format!("{what}: {e}"))
    }
}

/// Opens and recycles the MySQL pool's connections.
///
/// Opening RETRIES a refused connection — waiting 10ms, doubling, up to a fifth of `connect_timeout` —
/// until the pool's create timeout (`connect_timeout`) expires: a restarting database refuses
/// connections, and the retry absorbs the restart. Any other error ends the attempt.
///
/// Recycling, at checkout, sends nothing to the server — as the Postgres pool's
/// `RecyclingMethod::Fast` does — and refuses only a connection marked broken, which the pool then
/// closes.
struct MyManager {
    options: MySqlConnectOptions,
    connect_timeout: Option<Duration>,
}

impl deadpool::managed::Manager for MyManager {
    type Type = MyConn;
    type Error = sqlx::Error;

    async fn create(&self) -> Result<MyConn, sqlx::Error> {
        let max_backoff = self.connect_timeout.map_or(Duration::MAX, |t| t / 5);
        let mut backoff = Duration::from_millis(10);
        loop {
            match MySqlConnection::connect_with(&self.options).await {
                Ok(raw) => return Ok(MyConn { raw, broken: false }),
                Err(sqlx::Error::Io(e)) if e.kind() == std::io::ErrorKind::ConnectionRefused => {}
                Err(e) => return Err(e),
            }
            tokio::time::sleep(backoff).await;
            backoff = backoff.saturating_mul(2).min(max_backoff);
        }
    }

    async fn recycle(
        &self,
        conn: &mut MyConn,
        _: &deadpool::managed::Metrics,
    ) -> deadpool::managed::RecycleResult<sqlx::Error> {
        if conn.broken {
            return Err(deadpool::managed::RecycleError::message(
                "a call on this connection failed",
            ));
        }
        Ok(())
    }
}

type MyPool = deadpool::managed::Pool<MyManager>;
type MyObject = deadpool::managed::Object<MyManager>;

/// A live MySQL driver: a `deadpool` pool of `sqlx` connections ([`MyManager`]) on a shared tokio
/// runtime. `?` is native; emulates the missing `INSERT … RETURNING`. A write-tx OWNS one pooled
/// connection via [`Driver::begin_tx`] (§3 — no driver-global writer slot).
///
/// sqlx already caches prepared statements per connection (see the module note above) — no additional
/// statement cache is layered here.
pub struct MysqlDriver {
    rt: Arc<Runtime>,
    pool: MyPool,
    _idle_reaper: IdleReaper,
}

impl MysqlDriver {
    /// Connect via a URL, e.g. "mysql://testuser:testpass@127.0.0.1:3307/scp_rust".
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
        Self::assemble(
            rt,
            options,
            DEFAULT_POOL_SIZE,
            0,
            Some(acquire_timeout()),
            Duration::from_millis(DEFAULT_IDLE_TIMEOUT_MILLIS),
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
    fn assemble(
        rt: Runtime,
        options: MySqlConnectOptions,
        max: usize,
        min: usize,
        connect_timeout: Option<Duration>,
        idle: Duration,
    ) -> Result<Self, SqlFailure> {
        let pool = MyPool::builder(MyManager {
            options,
            connect_timeout,
        })
        .max_size(max)
        .wait_timeout(connect_timeout)
        .create_timeout(connect_timeout)
        .runtime(deadpool::Runtime::Tokio1)
        .build()
        .map_err(|e| driver_failure(format!("mysql pool: {e}")))?;
        let opened = min.clamp(1, max);
        rt.block_on(futures_util::future::try_join_all(
            (0..opened).map(|_| pool.get()),
        ))
        .map_err(|e| driver_failure(format!("mysql connect: {e}")))?;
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
                        let _ = conn.raw.close().await;
                    }
                })
            })?
        };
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
        Self::assemble(
            rt,
            options,
            config.max_pool.max(1) as usize, // a pool needs at least one connection
            config.min_pool as usize,
            connect_bound(config.connect_timeout_millis),
            Duration::from_millis(config.idle_timeout_millis),
        )
    }

    pub fn exec_ddl(&self, statements: &[String]) -> Result<(), SqlFailure> {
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
    pub fn total_connections(&self) -> usize {
        self.pool.status().size
    }
}

struct MyPrepared<'a> {
    driver: &'a MysqlDriver,
    sql: String,
}

/// Bind the scalar bc [`Value`] params onto a sqlx MySQL query.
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

/// Decode one MySQL column DIRECTLY into the BC-owned [`WireValue`] (one-pass row assembly — no bc
/// [`Value`] detour). Numbers ride as raw decimal text ([`WireValue::int`]/[`WireValue::float`]); a
/// boolean is read as INTEGER 0/1 (v2 contract); dates canonicalize to text; NULL → [`WireValue::Null`].
fn my_cell_to_wire(row: &MySqlRow, idx: usize) -> Result<WireValue, SqlFailure> {
    let col = row.column(idx);
    let raw = row
        .try_get_raw(idx)
        .map_err(|e| driver_failure(format!("mysql read col {}: {e}", col.name())))?;
    if raw.is_null() {
        return Ok(WireValue::Null);
    }
    let type_name = col.type_info().name().to_ascii_uppercase();
    // Integer families → Int; FLOAT/DOUBLE → Float; DECIMAL → its exact decimal text; everything else →
    // string.
    let v = if type_name.contains("INT") {
        if type_name.contains("UNSIGNED") {
            // An UNSIGNED integer column (e.g. the `ROW_NUMBER() OVER (...) AS _rn` window column MySQL
            // types as BIGINT UNSIGNED in a limited-hasMany relation batch) decodes as u64 in sqlx. The
            // wire int is an i64, so a BIGINT UNSIGNED value of 2^63 or more has no Int to become —
            // casting it would wrap it negative (a different value: a key read that way names no row),
            // so it FAILS LOUDLY instead.
            let u = row
                .try_get::<u64, _>(idx)
                .map_err(|e| driver_failure(format!("mysql decode col {}: {e}", col.name())))?;
            return i64::try_from(u).map(WireValue::int).map_err(|_| {
                driver_failure(format!(
                    "mysql decode col {}: BIGINT UNSIGNED value {u} is outside the int range (an i64)",
                    col.name()
                ))
            });
        }
        row.try_get::<i64, _>(idx).map(WireValue::int)
    } else if type_name.contains("FLOAT") || type_name.contains("DOUBLE") {
        row.try_get::<f64, _>(idx).map(WireValue::float)
    } else if type_name.contains("DECIMAL") {
        // DECIMAL is an EXACT decimal, read as its decimal TEXT (`src/scp/coltype.ts`: decimal →
        // string; PG's NUMERIC reads the same way) — never through an f64, which would round it, and
        // which sqlx-mysql refuses for DECIMAL anyway. MySQL sends DECIMAL as that text on both
        // protocols; sqlx's `String` decoder only declines the column TYPE, so decode it unchecked.
        row.try_get_unchecked::<String, _>(idx)
            .map(|t| WireValue::Str(t.into()))
    } else if type_name.contains("BOOL") {
        // MySQL `TINYINT(1)` surfaces to sqlx as `BOOLEAN`; the v2 read types a boolean column as an
        // INTEGER 0/1 (the resolver maps it to int, matching the sqlite path), so decode bool → int.
        row.try_get::<bool, _>(idx)
            .map(|b| WireValue::int(if b { 1 } else { 0 }))
    } else if type_name.contains("TIMESTAMP") {
        // sqlx maps MySQL TIMESTAMP (tz-aware) to `DateTime<Utc>` (NOT NaiveDateTime). Canonicalize to
        // the SAME `YYYY-MM-DD HH:MM:SS` text the seed + the SQLite/PG read use (date→canonical string is
        // the v2 read contract; conformance uses TEXT so this arm is inert there).
        row.try_get::<chrono::DateTime<chrono::Utc>, _>(idx)
            .map(|d| WireValue::Str(timestamp_text(d.naive_utc()).into()))
    } else if type_name.contains("DATETIME") {
        // MySQL DATETIME (no tz) maps to `NaiveDateTime`.
        row.try_get::<chrono::NaiveDateTime, _>(idx)
            .map(|d| WireValue::Str(timestamp_text(d).into()))
    } else if type_name == "DATE" {
        row.try_get::<chrono::NaiveDate, _>(idx)
            .map(|d| WireValue::Str(d.format("%Y-%m-%d").to_string().into()))
    } else {
        // Fall back to string for text/blob; try i64 first for count(*) style BIGINT aliases.
        row.try_get::<String, _>(idx)
            .map(|t| WireValue::Str(t.into()))
    }
    .map_err(|e| driver_failure(format!("mysql decode col {}: {e}", col.name())))?;
    Ok(v)
}

fn my_rows_to_wire(rows: &[MySqlRow]) -> Result<Vec<WireValue>, SqlFailure> {
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let mut entries: Vec<(std::borrow::Cow<'static, str>, WireValue)> =
            Vec::with_capacity(row.columns().len());
        for (i, col) in row.columns().iter().enumerate() {
            entries.push((col.name().to_string().into(), my_cell_to_wire(row, i)?));
        }
        out.push(WireValue::Row(WireRow { entries }));
    }
    Ok(out)
}

/// A bind source for the MySQL RETURNING re-select — the driver-side SSoT that revives the retired
/// codegen `mysqlWriteReselect` binds vocabulary (MySQL 8 has no native RETURNING). A write that
/// DECLARES a RETURNING clause is honored by re-selecting the written row(s) by their REAL key on the
/// SAME connection (so a re-select inside a tx sees the not-yet-committed write). The native-codegen
/// path AND the mode-2 interpreter path both route a RETURNING write through here, so both return the
/// identical row set — the difference between the two paths is never the returned rows.
#[derive(Clone)]
enum ReselectBind {
    /// `LAST_INSERT_ID()` — the first AUTO_INCREMENT id the INSERT allocated.
    LastId,
    /// `LAST_INSERT_ID() + rows_affected` — the exclusive upper bound of the inserted id range.
    HighId,
    /// The batch JSON payload (`params[0]`) re-bound to the re-select's own `JSON_TABLE(?)`.
    JsonParam,
    /// The write's own bound param at this index — a WHERE-predicate value, or a conflict-key value
    /// pulled from the INSERT column list by position.
    Param(usize),
}

/// How many rows an INSERT wrote — the count its recovered rows must equal (mysql-returning.ts
/// `WrittenRows`).
#[derive(Clone, Copy)]
enum WrittenRows {
    /// The affected count: a plain INSERT / `INSERT IGNORE` never updates a row, so CLIENT_FOUND_ROWS
    /// cannot change it — it IS the number of rows inserted.
    Affected,
}

/// How many rows the write wrote, from its own result (mysql-returning.ts `writtenRowCount`); `None` ⇒
/// not countable.
fn written_row_count(written: Option<WrittenRows>, affected: i64) -> Option<i64> {
    written.map(|WrittenRows::Affected| affected)
}

/// MySQL's duplicate-key error (ER_DUP_ENTRY): the conflict a [`MysqlReselect::duplicate_is_skip`]
/// write skipped (mysql-returning.ts `MYSQL_ER_DUP_ENTRY`).
const MYSQL_ER_DUP_ENTRY: u16 = 1062;

/// Fail closed when the recovered row count differs from the count the write wrote: the SELECT then
/// named rows the write did not write (or missed ones it did).
fn check_recovered(
    recovered: usize,
    written: Option<i64>,
    write_sql: &str,
) -> Result<(), SqlFailure> {
    match written {
        Some(n) if recovered as i64 != n => Err(driver_failure(format!(
            "scp write(mysql): the write wrote {n} row(s) but its RETURNING recovery found {recovered} — refusing to return rows it cannot attribute to this write ('{write_sql}')"
        ))),
        _ => Ok(()),
    }
}

/// The largest integer whose DOUBLE is no other integer's (2^53 is the DOUBLE of 2^53+1 too).
const EXACT_INT: u64 = (1 << 53) - 1;

/// A recovering SELECT, how to bind it, and the keys it reads as text ([`MysqlReselect::text_keys`]).
type ReselectPlan = (String, Vec<ReselectBind>, Vec<String>);

/// Is `text` a plain number a MySQL DECIMAL holds: one sign, ASCII digits, at most one point, no exponent
/// and no blank, 65 digits at most, 30 of them decimals? Only such a text is written into a SQL.
fn is_exact_number(text: &str) -> bool {
    let body = text.strip_prefix(|c| c == '+' || c == '-').unwrap_or(text);
    let (whole, decimals) = body.split_once('.').unwrap_or((body, ""));
    let digits = whole.len() + decimals.len();
    digits > 0
        && digits <= 65
        && decimals.len() <= 30
        && whole
            .bytes()
            .chain(decimals.bytes())
            .all(|b| b.is_ascii_digit())
}

/// The recovering SELECT of a batch write and the values it binds (mysql-returning.ts `narrowedSelect`),
/// `bound` being those of [`MysqlReselect::select_sql`]; `None` ⇒ that SELECT as it is. MySQL compares a
/// key read as text with a DECIMAL or BIGINT column as DOUBLE, which finds other keys too. So a key written
/// as the text of a number is also named either by its number (exact for a numeric column) or by its text
/// against the column's own text (CONCAT: an ENUM or SET, which a number would compare by its index).
/// Numbers are written into the SQL, so the statement binds no more values for them. Keys that are all
/// integers below 2^53 in magnitude need none of this. The records are
/// read from the list the write binds as its JSON payload.
fn narrowed_select(rs: &MysqlReselect, bound: &[Value]) -> Option<(String, Vec<Value>)> {
    if rs.text_keys.is_empty() {
        return None;
    }
    let Some(Value::Arr(records)) = bound.first() else {
        return None;
    };
    // Keys that are all integers below 2^53 in magnitude: the write's own comparison takes them exactly.
    let exact_integer = |record: &Value| match record {
        Value::Obj(fields) => rs.text_keys.iter().all(|key| {
            fields.iter().any(|(k, v)| {
                k == key && matches!(v, Value::Int(i) if i.unsigned_abs() <= EXACT_INT)
            })
        }),
        _ => false,
    };
    if records.iter().all(exact_integer) {
        return None;
    }
    // The values of the `?`s of one list; both lists take them in the same order.
    let mut marked: Vec<Value> = Vec::new();
    let mut by_number: Vec<String> = Vec::with_capacity(records.len());
    let mut by_text: Vec<String> = Vec::with_capacity(records.len());
    let mut one_row: Option<Vec<String>> = None;
    let mut found = false;
    for record in records.iter() {
        let Value::Obj(fields) = record else {
            return None;
        };
        let mut numbers: Vec<String> = Vec::with_capacity(rs.text_keys.len());
        let mut texts: Vec<String> = Vec::with_capacity(rs.text_keys.len());
        for key in &rs.text_keys {
            let (_, value) = fields.iter().find(|(k, _)| k == key)?;
            // The number, and whether the write's own comparison already takes it exactly: an integer a
            // DOUBLE holds as no other's. A whole float is written as an integer, a fraction as its digits in a text.
            let (number, exact_int) = match value {
                Value::Int(i) => (Some(i.to_string()), i.unsigned_abs() <= EXACT_INT),
                Value::Float(f) if f.is_finite() && f.fract() == 0.0 && f.abs() < 1e19 => {
                    let i = *f as i128;
                    (
                        Some(i.to_string()),
                        i.unsigned_abs() <= u128::from(EXACT_INT),
                    )
                }
                Value::Float(f) if f.is_finite() => {
                    let text = format!("{f:?}");
                    (is_exact_number(&text).then_some(text), false)
                }
                Value::Str(s) if is_exact_number(s) => (Some(s.to_string()), false),
                Value::Str(_) | Value::Null | Value::Bool(_) => (None, false),
                _ => return None,
            };
            match number {
                Some(n) => {
                    texts.push(format!("'{n}'"));
                    numbers.push(n);
                    found |= !exact_int;
                }
                None => {
                    texts.push("?".to_string());
                    numbers.push("?".to_string());
                    marked.push(value.clone());
                }
            }
        }
        by_number.push(format!("({})", numbers.join(", ")));
        one_row = Some(numbers);
        by_text.push(format!("({})", texts.join(", ")));
    }
    if !found {
        return None;
    }
    let (head, tail) = rs.select_sql.split_once(" WHERE ")?;
    // One column: the write's own predicate names a text or a date exactly, so only a number column is narrowed.
    // A date must not be: MySQL reads a number of a list as a date only where every item of the list is one.
    if let [k] = rs.text_keys.as_slice() {
        let sql = format!(
            "{head} WHERE (COERCIBILITY({k}) < 5 OR COERCIBILITY(IFNULL({k}, {k})) < 5 OR {k} IN ({})) AND {tail}",
            by_number.join(", ")
        );
        marked.extend_from_slice(bound);
        return Some((sql, marked));
    }
    let concat: Vec<String> = rs
        .text_keys
        .iter()
        .map(|k| format!("CONCAT({k})"))
        .collect();
    // Nor does it in a one-row list of several columns, so one row is compared column by column.
    let numbered = match one_row {
        Some(items) if records.len() == 1 => rs
            .text_keys
            .iter()
            .zip(&items)
            .map(|(k, v)| format!("{k} = {v}"))
            .collect::<Vec<_>>()
            .join(" AND "),
        _ => format!(
            "({}) IN ({})",
            rs.text_keys.join(", "),
            by_number.join(", ")
        ),
    };
    let sql = format!(
        "{head} WHERE (({numbered}) OR ({}) IN ({})) AND {tail}",
        concat.join(", "),
        by_text.join(", ")
    );
    let mut values = marked.clone();
    values.append(&mut marked);
    values.extend_from_slice(bound);
    Some((sql, values))
}

/// The MySQL RETURNING re-select derived from a write's baked SQL + its `/*scp:pk=…;conflict=…*/` hint.
#[derive(Default)]
struct MysqlReselect {
    /// The write to execute (RETURNING clause + hint stripped — byte-clean for the prepared protocol).
    write_sql: String,
    /// `SELECT <returning cols> FROM <table> WHERE <key predicate> [ORDER BY <pk>]` recovering the row(s).
    select_sql: String,
    /// How to bind `select_sql`'s `?` from `(params, last_insert_id, rows_affected)`.
    binds: Vec<ReselectBind>,
    /// How many rows the write wrote ([`written_row_count`]); `None` ⇒ not countable (an upsert /
    /// UPDATE / DELETE).
    written: Option<WrittenRows>,
    /// A consistent read run BEFORE the write in the same transaction (empty ⇒ none): a bulk INSERT's
    /// AUTO_INCREMENT ids are not consecutive, and anchoring the read view first hides the rows other
    /// sessions insert meanwhile from the recovering SELECT (mysql-returning.ts `anchorSql`).
    anchor_sql: String,
    /// An UPDATE's lock-and-key step, run BEFORE the write (empty ⇒ none): `SELECT <pk> … WHERE <where>
    /// … FOR UPDATE` names — and locks — exactly the rows the UPDATE is about to write (bound by
    /// `lock_binds`). Its rows are recovered by THOSE keys: `select_sql` is then the head
    /// `SELECT <cols> FROM <table> WHERE (<pk>) IN ` that [`keyed_select_sql`] completes.
    lock_sql: String,
    lock_binds: Vec<ReselectBind>,
    /// The key columns `lock_sql` reads, in order (the declared PK).
    key_cols: Vec<String>,
    /// A single-row insert-or-ignore (mysql-returning.ts `duplicateIsSkip`): `write_sql` is the PLAIN
    /// INSERT — its no-op `ON DUPLICATE KEY UPDATE c = c` tail removed — so a conflict on ANY unique key
    /// raises the duplicate-key error ([`MYSQL_ER_DUP_ENTRY`]) instead of silently doing nothing. That
    /// error IS the skipped conflict: MySQL rolls back only the statement, and the write returns no rows.
    /// No affected count is read (sqlx opens every connection with CLIENT_FOUND_ROWS) and no lock is
    /// taken, so it holds under every isolation level.
    duplicate_is_skip: bool,
    /// The key columns of a batch re-select that reads them as text (empty ⇒ none): [`narrowed_select`]
    /// adds a condition that compares their numbers exactly.
    text_keys: Vec<String>,
    /// Run the SELECT BEFORE the write instead of after. Only a DELETE needs this: its rows are gone
    /// once it has run, so the pre-image IS the written row set (the rows the DELETE removes).
    before: bool,
}

/// The target table of a write — the identifier after `INSERT INTO` / `UPDATE` / `DELETE FROM`.
fn table_of(write_sql: &str) -> Option<String> {
    let lower = write_sql.to_ascii_lowercase();
    let after = if let Some(p) = lower.find("insert into ") {
        p + "insert into ".len()
    } else if let Some(p) = lower.find("insert ignore into ") {
        p + "insert ignore into ".len()
    } else if let Some(p) = lower.find("delete from ") {
        p + "delete from ".len()
    } else {
        let p = lower.find("update ")?;
        p + "update ".len()
    };
    let ident: String = write_sql[after..]
        .chars()
        .skip_while(|c| c.is_whitespace())
        .take_while(|c| c.is_alphanumeric() || *c == '_')
        .collect();
    if ident.is_empty() {
        None
    } else {
        Some(ident)
    }
}

/// EVERY JOIN key column of an updateMany — the target-side column of each `AND`-joined conjunct of
/// `ON u.k1 = <v.k1> AND u.k2 = <v.k2> SET …` (json-batch.ts `mysqlUpdateManyJson`). A composite key
/// keyed on its first column alone names rows the write never touched. `None` ⇒ unparsable.
fn update_batch_keys(write_sql: &str) -> Option<Vec<String>> {
    let lower = write_sql.to_ascii_lowercase();
    let on = lower.find(" on ")? + " on ".len();
    let seg_end = on + lower[on..].find(" set ")?;
    // e.g. `u.tenant_id = v.tenant_id and u.id = v.id`, split on its (lowercased) ` and `.
    lower[on..seg_end]
        .split(" and ")
        .scan(on, |at, conj| {
            let start = *at;
            *at += conj.len() + " and ".len();
            Some(&write_sql[start..start + conj.len()])
        })
        .map(|conj| {
            let lhs = conj.split('=').next()?.trim(); // `u.id`
            let col = lhs.rsplit('.').next()?.trim(); // `id`
            let ident =
                !col.is_empty() && col.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
            ident.then(|| col.to_string())
        })
        .collect()
}

/// The `conflict=<cols>` field of a `/*scp:pk=…;conflict=col1,col2*/` hint (the upsert conflict-target
/// column list {@link mysqlPkHint} bakes from the write's `onConflict` port). Empty ⇒ not an upsert.
fn parse_conflict_hint(s: &str) -> Vec<String> {
    let start = match s.find(";conflict=") {
        Some(i) => i + ";conflict=".len(),
        None => return Vec::new(),
    };
    let rest = &s[start..];
    // The field runs to the next `;` field (`;action=…`) or the end of the hint.
    let end = rest.find([';', '*']).unwrap_or(rest.len());
    rest[..end]
        .split(',')
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty())
        .collect()
}

/// The hint's `;action=ignore` field (an insert-or-ignore).
fn parse_ignore_hint(s: &str) -> bool {
    s.find(";action=ignore")
        .map(|i| s[i + ";action=ignore".len()..].starts_with([';', '*']))
        .unwrap_or(false)
}

/// Derive the MySQL RETURNING recovery for a write, or `Ok(None)` when the statement declares no
/// RETURNING (the caller runs it unchanged). This is the rust member of the 5-language SSoT —
/// `src/scp/makesql/mysql-returning.ts`, `go/litedbmodel_runtime/livedb.go`,
/// `python/litedbmodel_runtime/driver.py` and `php/src/LiveDb.php` derive the identical
/// write/select/bind triple.
///
/// Fail-closed: a RETURNING write whose key cannot be identified is an ERROR, never a silent empty
/// row set — returning `[]` for a write the caller asked to describe is the defect this exists to
/// remove.
fn build_mysql_reselect(sql: &str) -> Result<Option<MysqlReselect>, SqlFailure> {
    let lower = sql.to_ascii_lowercase();
    let Some(ret_pos) = lower.rfind(" returning ") else {
        return Ok(None);
    };
    let hint_region = &sql[ret_pos..];
    // RETURNING columns (hint stripped) + the byte-clean write (RETURNING + hint removed).
    let cols = strip_pk_hint(&sql[ret_pos + " returning ".len()..])
        .trim()
        .to_string();
    let (pk_cols, auto_inc) = parse_pk_hint(hint_region);
    let conflict_cols = parse_conflict_hint(hint_region);
    let mut write_sql = strip_pk_hint(&sql[..ret_pos]).trim().to_string();
    // An insert-or-ignore is spelled `ON DUPLICATE KEY UPDATE c = c` — it reads like an upsert, but it
    // writes NOTHING on a conflict. It runs as the plain INSERT instead, so the conflict it skips is a
    // duplicate-key error rather than a no-op that reports like an insert (`duplicate_is_skip`).
    let odku = write_sql
        .to_ascii_lowercase()
        .find(" on duplicate key update ");
    let duplicate_is_skip = parse_ignore_hint(hint_region) && odku.is_some();
    if let (true, Some(at)) = (duplicate_is_skip, odku) {
        write_sql = write_sql[..at].trim().to_string();
    }
    let wl = write_sql.to_ascii_lowercase();
    let Some(table) = table_of(&write_sql) else {
        return Err(driver_failure(format!(
            "scp write(mysql): cannot parse the target table of '{write_sql}'"
        )));
    };
    // Re-select ordered by the DECLARED pk so mysql matches pg/sqlite RETURNING order (§10).
    let order_by = if pk_cols.is_empty() {
        String::new()
    } else {
        format!(" ORDER BY {}", pk_cols.join(", "))
    };
    let is_batch = wl.contains("json_table(");
    let insert_cols = parse_insert_cols(&write_sql);
    let is_insert = wl.starts_with("insert");
    // Recover a BATCH write's rows by reading its key TUPLES back out of the SAME JSON payload it
    // bound — every key column, never the first alone (a composite key's first column names other
    // rows too) — through the write's OWN JSON_TABLE source and the write's OWN read expression of
    // each key ([`batch_reads`]), so each key compares EXACTLY as the write compared or wrote it. Any
    // other read can compare differently: a key the write reads as a JSON value (`v.k`) or as a
    // BIGINT, re-read as the JSON_UNQUOTE string, is compared with a BIGINT column as DOUBLE, which
    // past 2^53 matches the neighbouring keys too. A key with no read expression fails closed.
    let json_select = |keys: &[String], what: &str| -> Result<ReselectPlan, SqlFailure> {
        let Some((source, read_of)) = batch_reads(&write_sql, &insert_cols) else {
            return Err(driver_failure(format!(
                "scp write(mysql): cannot parse the JSON_TABLE source of '{write_sql}'"
            )));
        };
        let mut reads: Vec<&str> = Vec::with_capacity(keys.len());
        for k in keys {
            let Some((_, read)) = read_of.iter().find(|(c, _)| c == k) else {
                return Err(driver_failure(format!(
                    "scp write(mysql): {what} column '{k}' has no read expression in '{write_sql}', so its rows cannot be matched the way it wrote them"
                )));
            };
            reads.push(read);
        }
        let text = reads
            .iter()
            .any(|read| read.to_ascii_uppercase().starts_with("JSON_UNQUOTE("));
        Ok((
            format!(
                "SELECT {cols} FROM {table} WHERE ({}) IN (SELECT {} FROM {source}){order_by}",
                keys.join(", "),
                reads.join(", ")
            ),
            vec![ReselectBind::JsonParam],
            if text { keys.to_vec() } else { Vec::new() },
        ))
    };
    // Recover a VALUES INSERT's rows by EVERY key column of EVERY row, each bound from its own param —
    // row r's column c (its INSERT column position) is param r * ncols + c ([`values_rows`]). Keying a
    // multi-row INSERT by its first row alone would drop the rest.
    let keyed_by_insert_params = |keys: &[String],
                                  what: &str|
     -> Result<ReselectPlan, SqlFailure> {
        let mut positions: Vec<usize> = Vec::new();
        for k in keys {
            let Some(idx) = insert_cols.iter().position(|c| c == k) else {
                return Err(driver_failure(format!(
                    "scp write(mysql): {what} column '{k}' is not among the INSERT columns of '{write_sql}'"
                )));
            };
            positions.push(idx);
        }
        let ncols = insert_cols.len();
        let Some(rows) = values_rows(&write_sql, ncols) else {
            return Err(driver_failure(format!(
                "scp write(mysql): the {what} of '{write_sql}' cannot be bound from its params — a VALUES value that is not a bare `?` moves the param of every column after it"
            )));
        };
        let binds: Vec<ReselectBind> = (0..rows)
            .flat_map(|r| {
                positions
                    .iter()
                    .map(move |c| ReselectBind::Param(r * ncols + c))
            })
            .collect();
        let predicate = if rows == 1 {
            keys.iter()
                .map(|k| format!("{k} = ?"))
                .collect::<Vec<_>>()
                .join(" AND ")
        } else {
            let tuple = format!("({})", vec!["?"; keys.len()].join(", "));
            format!(
                "({}) IN ({})",
                keys.join(", "),
                vec![tuple; rows].join(", ")
            )
        };
        Ok((
            format!("SELECT {cols} FROM {table} WHERE {predicate}{order_by}"),
            binds,
            Vec::new(),
        ))
    };
    let after = |write_sql: String,
                 (select_sql, binds, text_keys): ReselectPlan,
                 written: Option<WrittenRows>| {
        Ok(Some(MysqlReselect {
            write_sql,
            select_sql,
            binds,
            written,
            duplicate_is_skip,
            text_keys,
            ..MysqlReselect::default()
        }))
    };
    let upsert = wl.contains("on duplicate key update");
    if duplicate_is_skip && is_batch {
        return Err(driver_failure(format!(
            "scp write(mysql): a batch insert-or-ignore…RETURNING is an INSERT IGNORE, not an ON DUPLICATE KEY UPDATE ('{write_sql}')"
        )));
    }

    // upsert / upsertMany — recover by EVERY column of the CONFLICT key. MySQL does not report which
    // row an ON DUPLICATE KEY UPDATE touched, so the AUTO_INCREMENT range is wrong once a row was updated.
    if is_insert && upsert {
        if conflict_cols.is_empty() {
            return Err(driver_failure(format!(
                "scp write(mysql): an upsert…RETURNING needs its conflict key in the pk hint ('{write_sql}')"
            )));
        }
        let plan = if is_batch {
            json_select(&conflict_cols, "conflict key")?
        } else {
            keyed_by_insert_params(&conflict_cols, "conflict key")?
        };
        return after(write_sql, plan, None);
    }

    // create / createMany / insert-or-ignore — recover by the AUTO_INCREMENT range
    // [LAST_INSERT_ID, +affected), or by the client-supplied PK values pulled from the INSERT params by
    // position (UUID / composite / natural key). Recovered only when it wrote a row, and only as many
    // rows as it wrote ([`written_row_count`]).
    if is_insert {
        if !auto_inc.is_empty() && pk_cols.len() == 1 && pk_cols[0] == auto_inc && is_batch {
            // createMany (a bulk INSERT…SELECT): its ids start at LAST_INSERT_ID but need not be
            // consecutive, so the bare range would name other sessions' rows and miss our own. Every
            // id it allocated is ≥ LAST_INSERT_ID; the anchored read view hides other sessions' rows;
            // the count check fails the rest closed.
            return Ok(Some(MysqlReselect {
                select_sql: format!(
                    "SELECT {cols} FROM {table} WHERE {ai} >= ?{order_by}",
                    ai = auto_inc
                ),
                anchor_sql: format!("SELECT 1 FROM {table} LIMIT 1"),
                write_sql,
                binds: vec![ReselectBind::LastId],
                written: Some(WrittenRows::Affected),
                ..MysqlReselect::default()
            }));
        }
        if !auto_inc.is_empty() && pk_cols.len() == 1 && pk_cols[0] == auto_inc {
            // A single-row / multi-VALUES INSERT reserves its ids up front, so they ARE consecutive.
            return Ok(Some(MysqlReselect {
                write_sql,
                select_sql: format!(
                    "SELECT {cols} FROM {table} WHERE {ai} >= ? AND {ai} < ?{order_by}",
                    ai = auto_inc
                ),
                binds: vec![ReselectBind::LastId, ReselectBind::HighId],
                written: Some(WrittenRows::Affected),
                duplicate_is_skip,
                ..MysqlReselect::default()
            }));
        }
        if pk_cols.is_empty() {
            return Err(driver_failure(format!(
                "scp write(mysql): an INSERT…RETURNING carries no pk hint, so its written rows cannot be identified ('{write_sql}'). The producer must pass the model's declared primary key"
            )));
        }
        // createMany with a CLIENT-supplied key: the statement binds ONE JSON payload, not one param
        // per key, so the key tuples are read back out of that SAME payload (as upsertMany does). A
        // batch `INSERT IGNORE` reads back pre-existing rows too, so its count check fails it closed.
        if is_batch {
            let plan = json_select(&pk_cols, "PK")?;
            return after(write_sql, plan, Some(WrittenRows::Affected));
        }
        let plan = keyed_by_insert_params(&pk_cols, "PK")?;
        return after(write_sql, plan, Some(WrittenRows::Affected));
    }

    // updateMany — recover by EVERY batch JOIN key column, re-selected from the SAME JSON payload the
    // write bound.
    if wl.starts_with("update") && is_batch {
        let Some(keys) = update_batch_keys(&write_sql) else {
            return Err(driver_failure(format!(
                "scp write(mysql): cannot parse the batch JOIN key of '{write_sql}'"
            )));
        };
        let plan = json_select(&keys, "JOIN key")?;
        return after(write_sql, plan, None);
    }

    // update / delete — the rows the write's OWN WHERE predicate names, bound from the write's own
    // params. The DELETE re-selects BEFORE it, since afterwards there is nothing left to describe.
    let Some(wpos) = wl.rfind(" where ") else {
        return Err(driver_failure(format!(
            "scp write(mysql): a write…RETURNING needs a WHERE to recover its rows ('{write_sql}')"
        )));
    };
    let where_sql = write_sql[wpos + " where ".len()..].trim().to_string();
    let binds: Vec<ReselectBind> = placeholder_positions(&write_sql)
        .enumerate()
        .filter(|(_, at)| *at > wpos)
        .map(|(n, _)| ReselectBind::Param(n))
        .collect();
    // The DELETE: its pre-image is a LOCKING read — it reads the latest committed rows (not an older
    // snapshot) and holds them, so no other session can remove them first — and the DELETE must remove
    // exactly those rows: its affected count is checked against the pre-image (`Affected`).
    if wl.starts_with("delete") {
        return Ok(Some(MysqlReselect {
            select_sql: format!(
                "SELECT {cols} FROM {table} WHERE {where_sql}{order_by} FOR UPDATE"
            ),
            write_sql,
            binds,
            written: Some(WrittenRows::Affected),
            before: true,
            ..MysqlReselect::default()
        }));
    }
    // The UPDATE: lock the rows its WHERE names and read their keys BEFORE the write, then recover the
    // written rows (carrying their new values) by those keys — never by the WHERE re-evaluated after it.
    if pk_cols.is_empty() {
        return Err(driver_failure(format!(
            "scp write(mysql): an UPDATE…RETURNING carries no pk hint, so the rows it writes cannot be keyed ('{write_sql}'). The producer must pass the model's declared primary key"
        )));
    }
    let keys = pk_cols.join(", ");
    Ok(Some(MysqlReselect {
        select_sql: format!("SELECT {cols} FROM {table} WHERE ({keys}) IN "),
        lock_sql: format!("SELECT {keys} FROM {table} WHERE {where_sql}{order_by} FOR UPDATE"),
        lock_binds: binds,
        key_cols: pk_cols,
        write_sql,
        ..MysqlReselect::default()
    }))
}

/// An UPDATE's `select_sql` completed for `rows` locked keys (mysql-returning.ts `keyedSelectSql`): one
/// `(?, …)` tuple per row, ordered by the declared PK.
fn keyed_select_sql(rs: &MysqlReselect, rows: usize) -> String {
    let tuple = format!("({})", vec!["?"; rs.key_cols.len()].join(", "));
    format!(
        "{}({}) ORDER BY {}",
        rs.select_sql,
        vec![tuple; rows].join(", "),
        rs.key_cols.join(", ")
    )
}

/// Strip a ` /*scp:pk=…*/` hint comment from a fragment.
fn strip_pk_hint(s: &str) -> String {
    if let (Some(a), Some(rel)) = (s.find("/*scp:pk="), s.find("*/")) {
        // `rel` is the FIRST `*/`; guard it comes after the hint start.
        if rel > a {
            let mut out = String::new();
            out.push_str(s[..a].trim_end());
            out.push_str(&s[rel + 2..]);
            return out;
        }
    }
    s.to_string()
}

/// Parse the PK hint → (pk_columns, auto_inc). Absent ⇒ (empty, empty).
fn parse_pk_hint(s: &str) -> (Vec<String>, String) {
    let start = match s.find("/*scp:pk=") {
        Some(i) => i + "/*scp:pk=".len(),
        None => return (Vec::new(), String::new()),
    };
    let rest = &s[start..];
    let end = match rest.find("*/") {
        Some(i) => i,
        None => return (Vec::new(), String::new()),
    };
    let body = &rest[..end]; // `col1,col2;ai=<col|>[;conflict=<cols>]`
    let mut parts = body.splitn(2, ";ai=");
    let cols_part = parts.next().unwrap_or("");
    // `ai` runs to the next `;` field (e.g. `;conflict=…`), not to the end of the hint.
    let ai = parts
        .next()
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    let pk_cols: Vec<String> = cols_part
        .split(',')
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty())
        .collect();
    (pk_cols, ai)
}

/// How a BATCH write reads its rows out of its ONE JSON payload (mysql-returning.ts `batchReads`): its
/// `JSON_TABLE(?, '$[*]' COLUMNS(…))` source with the alias it gives it, verbatim, and the expression it
/// reads each key-able column with — an updateMany's `ON u.<k> = <expr>`, an INSERT's SELECT list by
/// INSERT column position — as `(column, expression)`. The recovering SELECT reuses both as they are,
/// so it compares every key EXACTLY as the write did: a COLUMNS declaration alone does not say how (a
/// JSON column is read both as unquoted text and as a JSON value). `None` when the write reads no
/// JSON_TABLE. A conjunct / select item that does not parse leaves its column out — the caller fails it
/// closed.
fn batch_reads(write_sql: &str, insert_cols: &[String]) -> Option<(String, Vec<(String, String)>)> {
    let lower = write_sql.to_ascii_lowercase();
    let jt = lower.find("json_table(")?;
    // The JSON_TABLE(…) call: its own parentheses at depth 0, skipping quoted paths.
    let bytes = write_sql.as_bytes();
    let (mut depth, mut quoted, mut end) = (0i32, false, None);
    let mut i = jt + "json_table".len();
    while i < bytes.len() && end.is_none() {
        let ch = bytes[i];
        if quoted {
            quoted = ch != b'\'';
        } else if ch == b'\'' {
            quoted = true;
        } else if ch == b'(' {
            depth += 1;
        } else if ch == b')' {
            depth -= 1;
            if depth == 0 {
                end = Some(i);
            }
        }
        i += 1;
    }
    let end = end?;
    // Its alias: ` AS v` / ` jt`.
    let after = &write_sql[end + 1..];
    if !after.starts_with(char::is_whitespace) {
        return None;
    }
    let mut alias = after.trim_start();
    if alias.len() > 3 && alias[..3].eq_ignore_ascii_case("as ") {
        alias = alias[3..].trim_start();
    }
    let alias: String = alias
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    if alias.is_empty() {
        return None;
    }
    let source = format!("{} AS {alias}", &write_sql[jt..=end]);
    let mut reads: Vec<(String, String)> = Vec::new();
    if lower.starts_with("update") {
        // `ON u.k1 = <expr1> AND u.k2 = <expr2> SET …`, split on its (lowercased) ` and `.
        if let Some(on) = lower.find(" on ").map(|p| p + " on ".len()) {
            if let Some(seg_end) = lower[on..].find(" set ").map(|p| on + p) {
                let mut at = on;
                for conj in lower[on..seg_end].split(" and ") {
                    let original = &write_sql[at..at + conj.len()];
                    at += conj.len() + " and ".len();
                    let Some((lhs, rhs)) = original.split_once('=') else {
                        continue;
                    };
                    let col = lhs.trim().rsplit('.').next().unwrap_or("").trim();
                    if !col.is_empty() && col.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                    {
                        reads.push((col.to_string(), rhs.trim().to_string()));
                    }
                }
            }
        }
        return Some((source, reads));
    }
    // `INSERT INTO t (c1, …) SELECT <e1>, … FROM JSON_TABLE(…)`.
    let close = lower.find(')')?;
    let select = lower[close + 1..].trim_start();
    let from = lower.find(" from json_table(");
    if let (Some(rest), Some(from)) = (select.strip_prefix("select"), from) {
        let start = lower.len() - rest.len();
        if rest.starts_with(char::is_whitespace) && from > start {
            let items = split_top_level(&write_sql[start..from]);
            if items.len() == insert_cols.len() {
                reads = insert_cols.iter().cloned().zip(items).collect();
            }
        }
    }
    Some((source, reads))
}

/// Split a comma list on the commas at its own depth (outside parentheses and quotes); entries trimmed
/// (mysql-returning.ts `splitTopLevel`).
fn split_top_level(list: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let (mut depth, mut quoted, mut start) = (0i32, false, 0usize);
    for (i, ch) in list.bytes().enumerate() {
        if quoted {
            quoted = ch != b'\'';
        } else if ch == b'\'' {
            quoted = true;
        } else if ch == b'(' {
            depth += 1;
        } else if ch == b')' {
            depth -= 1;
        } else if ch == b',' && depth == 0 {
            out.push(list[start..i].trim().to_string());
            start = i + 1;
        }
    }
    out.push(list[start..].trim().to_string());
    out
}

/// How many rows a `VALUES (?, …), (?, …)` INSERT writes when EVERY value is a bare `?` (each tuple then
/// binds its `ncols` params in column order, so row `r`'s column `c` is param `r * ncols + c`), else
/// `None`: a value that is an SQL expression (`NOW()`, a cast) moves every `?` after it, so no column's
/// param position is known (mysql-returning.ts `valuesRows`).
fn values_rows(write_sql: &str, ncols: usize) -> Option<usize> {
    let lower = write_sql.to_ascii_lowercase();
    let close = lower.find(')')?;
    let mut rest = lower[close + 1..]
        .trim_start()
        .strip_prefix("values")?
        .trim_start();
    let mut rows = 0;
    loop {
        rest = rest.strip_prefix('(')?;
        let end = rest.find(')')?;
        let items: Vec<&str> = rest[..end].split(',').map(str::trim).collect();
        if items.len() != ncols || items.iter().any(|i| *i != "?") {
            return None;
        }
        rows += 1;
        rest = rest[end + 1..].trim_start();
        match rest.strip_prefix(',') {
            Some(more) => rest = more.trim_start(),
            None => break,
        }
    }
    (rest.is_empty() || rest.starts_with("on duplicate key update")).then_some(rows)
}

/// Parse the INSERT column list `INSERT [IGNORE] INTO <t> (c1, c2, …)`.
fn parse_insert_cols(insert: &str) -> Vec<String> {
    if let (Some(open), Some(close)) = (insert.find('('), insert.find(')')) {
        if close > open {
            return insert[open + 1..close]
                .split(',')
                .map(|c| c.trim().to_string())
                .filter(|c| !c.is_empty())
                .collect();
        }
    }
    Vec::new()
}

/// Run one `all` (SELECT / RETURNING) on a single MySQL connection — the SHARED body used by BOTH the
/// pooled read path ([`MyPrepared::all`], on a per-call acquired connection) and the tx-owned path
/// ([`MyTx::execute`], on the tx's owned connection). Byte-identical to the pre-seam logic; the ONLY
/// change is that WHICH connection it runs on is decided by the caller (per-execution ownership §3),
/// not a driver-global writer slot. Includes the MySQL RETURNING emulation (strip → INSERT →
/// re-select by the real PK) — all statements of one `all` run on the SAME `conn` so the re-select
/// sees the insert (crucial inside a tx before COMMIT).
///
/// `in_tx` says whether `conn` is inside a transaction: the tx-owned connection ([`MyTx`]) is, a
/// per-call pooled / session connection ([`MyPrepared`] / [`MySession`]) is not. (sqlx keeps the
/// server's `SERVER_STATUS_IN_TRANS` flag crate-private, and the runtime issues BEGIN as raw SQL, so the
/// connection's OWNER is what knows.)
async fn my_all_on_conn(
    conn: &mut MyConn,
    sql: &str,
    params: &[Value],
    in_tx: bool,
) -> Result<Vec<WireValue>, SqlFailure> {
    // MySQL RETURNING emulation (the ONE reselect path — [`build_mysql_reselect`] is the driver SSoT):
    // execute the write, then re-select the written row(s) by their REAL key on THIS connection (so a
    // re-select inside a tx sees the not-yet-committed write). The strip-before-execute
    // `/*scp:pk=…;conflict=…*/` hint (tx.ts mysqlPkHint) supplies the real key. Both the native-codegen
    // path and the mode-2 interpreter path run RETURNING writes through here, so both return the SAME
    // rows. The steps run ATOMICALLY: inside the open transaction, or in their own BEGIN … COMMIT
    // (ROLLBACK when a step — the fail-closed recovery included — fails, so its write does not survive).
    if let Some(rs) = build_mysql_reselect(sql)? {
        if in_tx {
            return my_returning_on_conn(conn, &rs, params).await;
        }
        my_tx_control(conn, "BEGIN").await?;
        let out = my_returning_on_conn(conn, &rs, params).await;
        if out.is_err() {
            // The step's own error is the one to surface; a failed ROLLBACK ends the session anyway.
            let _ = my_tx_control(conn, "ROLLBACK").await;
            return out;
        }
        my_tx_control(conn, "COMMIT").await?;
        return out;
    }

    let q = bind_my(sqlx::query(sqlx::AssertSqlSafe(sql)), params)?;
    let rows = q
        .fetch_all(&mut conn.raw)
        .await
        .map_err(|e| conn.fail(&format!("mysql query [{sql}]"), e))?;
    my_rows_to_wire(&rows)
}

/// One RETURNING emulation's steps on `conn` (the caller makes them atomic).
async fn my_returning_on_conn(
    conn: &mut MyConn,
    rs: &MysqlReselect,
    params: &[Value],
) -> Result<Vec<WireValue>, SqlFailure> {
    // A DELETE's rows are gone once it runs, so its recovering SELECT goes FIRST (still on this
    // connection, inside the same transaction as the delete it describes). Every other write
    // re-selects AFTER, keyed on what the write itself produced (insert id range / conflict key).
    if rs.before {
        let mut sel_params: Vec<Value> = Vec::with_capacity(rs.binds.len());
        for b in &rs.binds {
            sel_params.push(match b {
                ReselectBind::JsonParam => params.first().cloned().unwrap_or(Value::Null),
                ReselectBind::Param(i) => params.get(*i).cloned().unwrap_or(Value::Null),
                // An insert-id bind cannot occur on a pre-image select (no write has run yet).
                ReselectBind::LastId | ReselectBind::HighId => Value::Null,
            });
        }
        let rows = bind_my(
            sqlx::query(sqlx::AssertSqlSafe(rs.select_sql.as_str())),
            &sel_params,
        )?
        .fetch_all(&mut conn.raw)
        .await
        .map_err(|e| conn.fail(&format!("mysql pre-select [{}]", rs.select_sql), e))?;
        let out = my_rows_to_wire(&rows)?;
        let deleted = bind_my(
            sqlx::query(sqlx::AssertSqlSafe(rs.write_sql.as_str())),
            params,
        )?
        .execute(&mut conn.raw)
        .await
        .map_err(|e| conn.fail(&format!("mysql write [{}]", rs.write_sql), e))?;
        // The DELETE must have removed exactly the locked pre-image.
        let written = written_row_count(rs.written, deleted.rows_affected() as i64);
        check_recovered(out.len(), written, &rs.write_sql)?;
        return Ok(out);
    }
    if !rs.lock_sql.is_empty() {
        // UPDATE…RETURNING: recover the written rows by the keys locked BEFORE the write (never by the
        // WHERE re-evaluated after it).
        let lock_params: Vec<Value> = rs
            .lock_binds
            .iter()
            .map(|b| match b {
                ReselectBind::Param(i) => params.get(*i).cloned().unwrap_or(Value::Null),
                // A lock is bound from the WHERE params only (no write has run yet).
                _ => Value::Null,
            })
            .collect();
        let keys = bind_my(
            sqlx::query(sqlx::AssertSqlSafe(rs.lock_sql.as_str())),
            &lock_params,
        )?
        .fetch_all(&mut conn.raw)
        .await
        .map_err(|e| conn.fail(&format!("mysql lock [{}]", rs.lock_sql), e))?;
        bind_my(
            sqlx::query(sqlx::AssertSqlSafe(rs.write_sql.as_str())),
            params,
        )?
        .execute(&mut conn.raw)
        .await
        .map_err(|e| conn.fail(&format!("mysql write [{}]", rs.write_sql), e))?;
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let mut key_values: Vec<Value> = Vec::with_capacity(keys.len() * rs.key_cols.len());
        for key in my_rows_to_wire(&keys)? {
            let WireValue::Row(row) = key else {
                return Err(driver_failure(format!(
                    "mysql lock [{}]: not a row",
                    rs.lock_sql
                )));
            };
            key_values.extend(
                row.entries
                    .iter()
                    .map(|(_, v)| crate::leaves::wire_to_value(v)),
            );
        }
        let select_sql = keyed_select_sql(rs, keys.len());
        let rows = bind_my(
            sqlx::query(sqlx::AssertSqlSafe(select_sql.as_str())),
            &key_values,
        )?
        .fetch_all(&mut conn.raw)
        .await
        .map_err(|e| conn.fail(&format!("mysql re-select [{select_sql}]"), e))?;
        check_recovered(rows.len(), Some(keys.len() as i64), &rs.write_sql)?;
        return my_rows_to_wire(&rows);
    }
    if !rs.anchor_sql.is_empty() {
        sqlx::query(sqlx::AssertSqlSafe(rs.anchor_sql.as_str()))
            .fetch_all(&mut conn.raw)
            .await
            .map_err(|e| conn.fail(&format!("mysql anchor [{}]", rs.anchor_sql), e))?;
    }
    let exec_res = match bind_my(
        sqlx::query(sqlx::AssertSqlSafe(rs.write_sql.as_str())),
        params,
    )?
    .execute(&mut conn.raw)
    .await
    {
        Ok(r) => r,
        // An insert-or-ignore's duplicate key: the conflict it skips — it wrote nothing (only the
        // statement rolled back).
        Err(e)
            if rs.duplicate_is_skip
                && e.as_database_error()
                    .and_then(|d| d.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>())
                    .is_some_and(|m| m.number() == MYSQL_ER_DUP_ENTRY) =>
        {
            return Ok(Vec::new());
        }
        Err(e) => return Err(conn.fail(&format!("mysql write [{}]", rs.write_sql), e)),
    };
    let last_id = exec_res.last_insert_id() as i64;
    let affected = exec_res.rows_affected() as i64;
    // A write that wrote no row (an INSERT IGNORE that hit a conflict) returns nothing.
    let written = written_row_count(rs.written, affected);
    if written == Some(0) {
        return Ok(Vec::new());
    }
    let mut sel_params: Vec<Value> = Vec::with_capacity(rs.binds.len());
    for b in &rs.binds {
        let param_at = |i: usize| {
            params.get(i).cloned().ok_or_else(|| {
                driver_failure(format!(
                    "mysql re-select: bind param {i} out of range for [{}]",
                    rs.select_sql
                ))
            })
        };
        sel_params.push(match b {
            ReselectBind::LastId => Value::Int(last_id),
            // A write that wrote no row is never re-selected (written 0 ⇒ []), so affected ≥ 1.
            ReselectBind::HighId => Value::Int(last_id + affected),
            ReselectBind::JsonParam => param_at(0)?,
            ReselectBind::Param(i) => param_at(*i)?,
        });
    }
    // A narrowed SELECT holds the payload's numbers, so its prepared statement is not kept.
    let (select_sql, sel_params, kept) = match narrowed_select(rs, &sel_params) {
        Some((sql, values)) => (Cow::Owned(sql), values, false),
        None => (Cow::Borrowed(rs.select_sql.as_str()), sel_params, true),
    };
    let rows = bind_my(
        sqlx::query(sqlx::AssertSqlSafe(select_sql.as_ref())),
        &sel_params,
    )?
    .persistent(kept)
    .fetch_all(&mut conn.raw)
    .await
    .map_err(|e| conn.fail(&format!("mysql re-select [{}]", rs.select_sql), e))?;
    check_recovered(rows.len(), written, &rs.write_sql)?;
    my_rows_to_wire(&rows)
}

/// Run a tx-control literal on `conn` (raw_sql: MySQL rejects it in the prepared protocol, error 1295).
async fn my_tx_control(conn: &mut MyConn, sql: &str) -> Result<(), SqlFailure> {
    sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
        .execute(&mut conn.raw)
        .await
        .map(|_| ())
        .map_err(|e| conn.fail(&format!("mysql tx-control [{sql}]"), e))
}

/// Is `sql` a tx-control / SET statement MySQL rejects in the prepared-statement protocol (error
/// 1295) and must run via `raw_sql`? BEGIN / START TRANSACTION / COMMIT / ROLLBACK / SET … (#93: the
/// seam-issued tx-control on the tx-owned connection resolves through `MyTx::run` → here, so it MUST
/// take the `raw_sql` path exactly as the pre-#93 driver-issued BEGIN/COMMIT/ROLLBACK did).
fn my_is_raw_sql_stmt(sql: &str) -> bool {
    let head = sql.trim_start().to_ascii_uppercase();
    head.starts_with("BEGIN")
        || head.starts_with("START TRANSACTION")
        || head.starts_with("COMMIT")
        || head.starts_with("ROLLBACK")
        || head.starts_with("SET ")
        || head.starts_with("SET\t")
}

/// Run one `run` (non-returning write) on a single MySQL connection — the SHARED body for the pooled
/// write path and the tx-owned path (§3). A tx-control / SET literal (seam-issued BEGIN/COMMIT/ROLLBACK
/// on the tx-owned connection, #93) takes the `raw_sql` path — MySQL rejects those in the
/// prepared-statement protocol (error 1295).
async fn my_run_on_conn(
    conn: &mut MyConn,
    sql: &str,
    params: &[Value],
) -> Result<RunInfo, SqlFailure> {
    if my_is_raw_sql_stmt(sql) {
        // BEGIN/COMMIT/ROLLBACK/SET carry no params; run via raw_sql (the pre-#93 driver path). The
        // affected-row summary is irrelevant for tx-control (the tx runtime ignores it).
        debug_assert!(params.is_empty(), "tx-control statement carries no params");
        sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
            .execute(&mut conn.raw)
            .await
            .map_err(|e| conn.fail(&format!("mysql tx-control [{sql}]"), e))?;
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

impl PreparedStatement for MyPrepared<'_> {
    fn all(&mut self, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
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
            my_all_on_conn(&mut conn, &sql, &params, false).await
        })
    }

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

impl Driver for MysqlDriver {
    fn dialect(&self) -> &'static str {
        "mysql"
    }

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
    fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        self.begin_tx_isolated(&[], &[])
    }

    /// MySQL isolation prelude (Phase B / #82): `SET TRANSACTION ISOLATION LEVEL …` scopes ONLY the
    /// NEXT transaction, so it MUST run on the owned connection BEFORE `BEGIN` — hence the override
    /// (the default trait impl runs it after BEGIN, which MySQL would apply to the tx AFTER this one).
    /// `after_begin` is unused for MySQL (isolation always rides `before_begin`); it is run post-BEGIN
    /// for completeness so the contract stays uniform.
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
                sqlx::raw_sql(sqlx::AssertSqlSafe(sql.as_str()))
                    .execute(&mut conn.raw)
                    .await
                    .map_err(|e| conn.fail(&format!("mysql tx prelude [{sql}]"), e))?;
            }
            // BEGIN via raw_sql (MySQL rejects BEGIN/COMMIT/ROLLBACK in the prepared-statement
            // protocol, error 1295).
            sqlx::raw_sql("BEGIN")
                .execute(&mut conn.raw)
                .await
                .map_err(|e| conn.fail("mysql BEGIN", e))?;
            for sql in after_begin {
                sqlx::raw_sql(sqlx::AssertSqlSafe(sql.as_str()))
                    .execute(&mut conn.raw)
                    .await
                    .map_err(|e| conn.fail(&format!("mysql tx post-begin [{sql}]"), e))?;
            }
            Ok::<_, SqlFailure>(conn)
        })?;
        Ok(Box::new(MyTx { rt: &self.rt, conn }))
    }

    /// Check out ONE pooled connection WITHOUT issuing BEGIN or the isolation SET (#93 seam-routed tx
    /// control): the tx runtime pins THIS connection then seam-issues the SET + `BEGIN` + `COMMIT`/
    /// `ROLLBACK` on it (via `MyTx::run` → `my_run_on_conn`'s raw_sql path for tx-control) so a
    /// registered middleware observes them. Concurrent `acquire_tx` calls get DISTINCT connections ⇒ the
    /// concurrent-tx isolation is UNCHANGED. NB the MySQL isolation SET-before-BEGIN order is preserved
    /// because the tx runtime issues `before_begin` (the SET) THEN `BEGIN` through the seam in that order.
    fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        let conn = self.rt.block_on(async {
            self.pool
                .get()
                .await
                .map_err(|e| driver_failure(format!("mysql acquire (tx): {e}")))
        })?;
        Ok(Box::new(MyTx { rt: &self.rt, conn }))
    }

    /// Acquire ONE pooled connection with the SESSION-config `setup` statements applied (Phase C / #88
    /// `configuredPool`): NOT wrapped in a transaction. `finish` runs the RESET statements (clean) or
    /// drops the connection (poison). SET statements run via `raw_sql` (session SETs).
    fn session_connection(
        &self,
        setup: &[String],
        reset: &[String],
    ) -> Result<Box<dyn SessionConnection + '_>, SqlFailure> {
        let conn = self.rt.block_on(async {
            let mut conn = self
                .pool
                .get()
                .await
                .map_err(|e| driver_failure(format!("mysql acquire (session): {e}")))?;
            for sql in setup {
                sqlx::raw_sql(sqlx::AssertSqlSafe(sql.as_str()))
                    .execute(&mut conn.raw)
                    .await
                    .map_err(|e| conn.fail(&format!("mysql session setup [{sql}]"), e))?;
            }
            Ok::<_, SqlFailure>(conn)
        })?;
        Ok(Box::new(MySession {
            rt: &self.rt,
            conn: Some(conn),
            reset: reset.to_vec(),
        }))
    }
}

/// A session-configured MySQL owned connection (Phase C / #88): SET applied at acquisition; `finish`
/// runs RESET (clean) or drops (poison). Reuses [`my_all_on_conn`] / [`my_run_on_conn`] for statements.
struct MySession<'a> {
    rt: &'a Runtime,
    conn: Option<MyObject>,
    reset: Vec<String>,
}

impl SessionConnection for MySession<'_> {
    fn execute(&mut self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        let conn = self.conn.as_mut().expect("mysql session conn present");
        self.rt
            .block_on(async move { my_all_on_conn(conn, sql, params, false).await })
    }
    fn run(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        let conn = self.conn.as_mut().expect("mysql session conn present");
        self.rt
            .block_on(async move { my_run_on_conn(conn, sql, params).await })
    }
    fn finish(mut self: Box<Self>, poison: bool) -> Result<(), SqlFailure> {
        let mut conn = self.conn.take().expect("mysql session conn present");
        let reset = std::mem::take(&mut self.reset);
        self.rt.block_on(async move {
            let mut result = Ok(());
            if !poison {
                for sql in &reset {
                    if let Err(e) = sqlx::raw_sql(sqlx::AssertSqlSafe(sql.as_str()))
                        .execute(&mut conn.raw)
                        .await
                    {
                        result = Err(conn.fail(&format!("mysql session reset [{sql}]"), e));
                        break;
                    }
                }
            }
            drop(conn); // returned to the pool; one a failed call marked broken is closed at checkout.
            result
        })
    }
}

/// An OWNED MySQL transaction connection (§3 per-execution ownership — the rust analogue of v1
/// `PoolTransaction::Mysql`). Holds ONE `deadpool` connection for the tx's whole span; every
/// statement + the final COMMIT/ROLLBACK run on it. Dropping the connection returns it to the pool.
struct MyTx<'a> {
    rt: &'a Runtime,
    conn: MyObject,
}

impl TxConnection for MyTx<'_> {
    fn execute(&mut self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        let conn = &mut self.conn;
        self.rt
            .block_on(async move { my_all_on_conn(conn, sql, params, true).await })
    }

    fn run(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        let conn = &mut self.conn;
        self.rt
            .block_on(async move { my_run_on_conn(conn, sql, params).await })
    }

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

    fn commit(self: Box<Self>) -> Result<(), SqlFailure> {
        let MyTx { rt, mut conn } = *self;
        rt.block_on(async move {
            let r = sqlx::raw_sql("COMMIT")
                .execute(&mut conn.raw)
                .await
                .map_err(|e| conn.fail("mysql COMMIT", e))
                .map(|_| ());
            drop(conn); // returned to the pool
            r
        })
    }

    fn rollback(self: Box<Self>) -> Result<(), SqlFailure> {
        let MyTx { rt, mut conn } = *self;
        rt.block_on(async move {
            let r = sqlx::raw_sql("ROLLBACK")
                .execute(&mut conn.raw)
                .await
                .map_err(|e| conn.fail("mysql ROLLBACK", e))
                .map(|_| ());
            drop(conn); // returned to the pool
            r
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_postgres::types::private::BytesMut;
    use tokio_postgres::types::{FromSql, IsNull};

    /// The MySQL RETURNING recovery binds the placeholders of the write's WHERE, and only those.
    #[test]
    fn mysql_reselect_binds_the_placeholder_vectors() {
        for (text, rendered) in crate::sql_render::tests::placeholder_vectors() {
            let rs = build_mysql_reselect(&format!(
                "UPDATE t SET a = '?', b = ? WHERE {text} RETURNING id /*scp:pk=id;ai=*/"
            ))
            .unwrap()
            .unwrap();
            let count = text.matches('?').count() - rendered.matches('?').count();
            let bound: Vec<usize> = rs
                .lock_binds
                .iter()
                .map(|b| match b {
                    ReselectBind::Param(i) => *i,
                    _ => panic!("{text}: not a param bind"),
                })
                .collect();
            assert_eq!(bound, (1..=count).collect::<Vec<_>>(), "{text}");
        }
    }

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

    /// #349: a value the parameter's type cannot hold EXACTLY fails the bind. It used to be
    /// truncated (`as i32` made id 4294967298 hit row 2) or written in another type's encoding (an
    /// i64 into NUMERIC / FLOAT8, an f64 into BIGINT).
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
        rejected(&PgParam::Str("1".into()), &PgType::INT4);
        rejected(&PgParam::Str("{}".into()), &PgType::JSONB);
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
            uuid_text_to_bytes("0123abcd000040008000000000000001"),
            Some([0x01, 0x23, 0xab, 0xcd, 0, 0, 0x40, 0, 0x80, 0, 0, 0, 0, 0, 0, 0x01])
        );
        assert!(encode(&PgParam::Str(multibyte), &PgType::UUID)
            .unwrap_err()
            .contains("malformed uuid text"));
    }

    /// #349: a value the parameter's type CAN hold binds as exactly that value.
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
        assert!(bound::<bool>(&PgParam::Bool(true), &PgType::BOOL));
        assert_eq!(encode(&PgParam::Null, &PgType::INT4), Ok(None));
        assert_eq!(encode(&PgParam::Null, &PgType::BYTEA), Ok(None));
    }

    /// The text-carried shapes keep binding as before: text-like / json, uuid, timestamp, date, and
    /// the `= ANY($1)` arrays whose elements recurse through the same `to_sql`.
    #[test]
    fn pg_bind_keeps_the_text_and_array_shapes() {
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

#[cfg(test)]
mod reselect_keys {
    use super::{build_mysql_reselect, narrowed_select};
    use behavior_contracts::Value;

    /// The re-select of a batch write is narrowed only where the write's own comparison can name other rows.
    #[test]
    fn narrowed_by_the_kind_of_the_key_values() {
        let rs = build_mysql_reselect("INSERT INTO t (id, name) SELECT JSON_UNQUOTE(jt.id), JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '$[*]' COLUMNS(id JSON PATH '$.id', name JSON PATH '$.name')) jt RETURNING id /*scp:pk=id;ai=*/")
            .expect("plan")
            .expect("returning");
        let s = |v: &str| Value::Str(v.to_string());
        for (ids, narrowed) in [
            (
                vec![Value::Int(1), Value::Int(-3), Value::Int((1 << 53) - 1)],
                false,
            ),
            (vec![Value::Int(1 << 53)], true),
            (vec![Value::Int(1), Value::Float(2.0)], false),
            (vec![Value::Int((1 << 53) + 1)], true),
            (vec![Value::Int(-1_234_567_890_123_456_781)], true),
            (vec![Value::Int(1), s("2")], true),
            (vec![s("12345678901234567.81")], true),
            (vec![Value::Int(1), Value::Float(1.5)], true),
        ] {
            let records = Value::Arr(
                ids.iter()
                    .map(|id| Value::Obj(vec![("id".to_string(), id.clone())]))
                    .collect(),
            );
            assert_eq!(
                narrowed_select(&rs, &[records]).is_some(),
                narrowed,
                "{ids:?}"
            );
        }
    }
}
