//! The application's entry points: [`DBModel::set_config`] once at startup, then the generated
//! functions as plain calls, [`DBModel::transaction`] and [`DBModel::with_writer`] where needed, and
//! [`DBModel::create_db_base`] for a second database.
//! The names and items follow the TypeScript `DBModel.setConfig` / `transaction` / `withWriter` /
//! `createDBBase`.
//!
//! These are thin: they build the routing ([`crate::connection_routing::build_routing_config`]) and the
//! [`ExecutionContext`] ([`for_routing`]) the runtime already has, and call its transaction
//! ([`transaction_decided_on`]) and scope ([`with_ambient_context`]) functions. The process-wide
//! configuration lives behind an `Arc`, so a call holds the pools it runs on for as long as it runs,
//! also when a later `set_config` replaces them.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, RwLock};

use crate::cell::WireValue;
use crate::connection_routing::{
    build_routing_config, ConfigDialect, ConnectionConfig, ConnectionRegistry, ConnectionSetup,
    MysqlOptions, PoolFactory, PostgresOptions, ReaderWriterPools, RoutingConfig,
};
use crate::errors::{SqlError, SqlFailure};
use crate::leaves::{
    sql_failure_to_behavior_error, with_ambient_context, with_context_of, with_current_context,
};
use crate::middleware::{
    create_middleware, in_query_hooks, remove_global_middleware, use_middleware_globally,
    RawResult, SqlHookFn,
};
use crate::query::execute_raw;
use crate::seam::{transaction_decided_on, SeamResult, StatementIntent, TxDecision};
use crate::tx_options::{Dialect, TransactionOptions};
use crate::value::{Row, Value};
use crate::wire::BehaviorError;

/// One database connection's settings (the TypeScript `DBConfig`).
// @implements CONF-1, CONF-8, CONF-11, TX-6
#[derive(Debug, Clone, Default)]
pub struct DBConfig {
    /// `Postgres` (default) or `Mysql`.
    pub driver: Option<ConfigDialect>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database: String,
    pub user: Option<String>,
    pub password: Option<String>,
    /// Maximum pool size.
    pub max: Option<u32>,
    /// Seconds allowed for getting a connection (default 30): the one bound on both opening a connection
    /// and waiting for a free one.
    pub timeout: Option<u64>,
    /// Milliseconds an unused pooled connection stays open (default 10000).
    pub idle_timeout_millis: Option<u64>,
    /// Query timeout in seconds.
    pub query_timeout: Option<u64>,
    pub keep_alive: Option<bool>,
    pub keep_alive_initial_delay_millis: Option<u64>,
    /// TLS and public key settings of a MySQL connection.
    pub mysql: Option<MysqlOptions>,
    /// TLS settings of a PostgreSQL connection. On another database, `postgres.ssl` fails `set_config`.
    pub postgres: Option<PostgresOptions>,
    /// Connections kept open at least (MySQL; the PostgreSQL pool has no such floor).
    pub min_pool: Option<u32>,
    /// PostgreSQL `search_path` of every connection (ignored by the other drivers).
    pub search_path: Option<String>,
}

/// Receives the library's log messages; pass one as [`DBConfigOptions::logger`] (the TypeScript `LogReceiver`).
/// The statements the runtime runs are logged at `debug` (`SQL: <statement>` with its parameters, then
/// `Query completed in <n>ms, rows: <n>`), a failed one at `error`.
// @implements CONF-3-1
pub trait LogReceiver: Send + Sync {
    // @implements CONF-3-1
    fn debug(&self, message: &str, args: &[&dyn std::fmt::Debug]);
    // @implements CONF-3-1
    fn info(&self, message: &str, args: &[&dyn std::fmt::Debug]);
    // @implements CONF-3-1
    fn warn(&self, message: &str, args: &[&dyn std::fmt::Debug]);
    // @implements CONF-3-1
    fn error(&self, message: &str, args: &[&dyn std::fmt::Debug]);
}

/// What [`DBModel::set_config`] and [`DBModel::create_db_base`] take besides the connection (the TypeScript
/// `DBConfigOptions`).
// @implements CONF-1
#[derive(Clone, Default)]
pub struct DBConfigOptions {
    /// The name of the database [`DBModel::create_db_base`] registers: the name a model's `connection` and a
    /// statement carry. [`DBModel::set_config`] configures the default database.
    pub connection: Option<String>,
    /// A separate writer database: reads go to `DBConfig`, writes to this one. A field this one leaves out (`None`,
    /// an empty `database`) is `DBConfig`'s.
    pub writer_config: Option<DBConfig>,
    /// Receives the library's log messages. The process has one: [`DBModel::set_config`] takes it.
    pub logger: Option<Arc<dyn LogReceiver>>,
}

// @implements CONF-3
impl std::fmt::Debug for DBConfigOptions {
    // @implements CONF-3
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DBConfigOptions")
            .field("connection", &self.connection)
            .field("writer_config", &self.writer_config)
            .field("logger", &self.logger.as_ref().map(|_| "…"))
            .finish()
    }
}

/// The process-wide configuration [`DBModel::set_config`] installs, with the databases
/// [`DBModel::create_db_base`] added to it.
// @implements CONF-1, CONF-1-1
pub(crate) struct Configured {
    routing: RoutingConfig,
}

// @implements CONF-1
impl Configured {
    // @implements CONF-1
    pub(crate) fn routing(&self) -> &RoutingConfig {
        &self.routing
    }
}

// @implements CONF-1, CONF-1-1
static CONFIG: RwLock<Option<Arc<Configured>>> = RwLock::new(None);

/// The logger of the process, replaced by every [`DBModel::set_config`].
// @implements CONF-3
static LOGGER: RwLock<Option<Arc<dyn LogReceiver>>> = RwLock::new(None);

// @implements CONF-1
pub(crate) fn driver_error(message: String) -> SqlFailure {
    SqlFailure {
        wrapped: None,
        kind: "driver_error".into(),
        policy: "fail".into(),
        sqlite_code: None,
        message,
    }
}

/// The configuration of the process, or the failure that names the line to write.
// @implements CONF-1
pub(crate) fn configured() -> Result<Arc<Configured>, SqlFailure> {
    CONFIG
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .ok_or_else(|| {
            driver_error(
                "litedbmodel: no database configured — call \
                 DBModel::set_config(DBConfig { database: …, ..Default::default() }, \
                 DBConfigOptions::default()) once at startup"
                    .into(),
            )
        })
}
// The pool reserves a slot for each connection, so no limit is MySQL's highest `max_connections`.
const MYSQL_NO_LIMIT: u32 = 100_000;

// @implements CONF-8, CONF-11, TX-6
fn connection_config(config: &DBConfig) -> ConnectionConfig {
    ConnectionConfig {
        driver: config.driver,
        host: config.host.clone(),
        port: config.port,
        database: Some(config.database.clone()),
        user: config.user.clone(),
        password: config.password.clone(),
        // Absent or 0 is no statement timeout.
        query_timeout: config.query_timeout.filter(|s| *s > 0).map(|s| s * 1000),
        keep_alive: config.keep_alive,
        keep_alive_initial_delay_millis: config.keep_alive_initial_delay_millis,
        min_pool: config.min_pool,
        // A max of 0 is 10 connections for PostgreSQL, and no limit for MySQL.
        max_pool: match config.max {
            Some(0) if config.driver == Some(ConfigDialect::Mysql) => Some(MYSQL_NO_LIMIT),
            Some(0) => None,
            max => max,
        },
        // The wait for a connection: absent is the default (30 s), 0 is no limit.
        connect_timeout_millis: config.timeout.map(|s| s * 1000),
        idle_timeout_millis: config.idle_timeout_millis,
        search_path: config.search_path.clone(),
        charset: None,
        mysql: config.mysql.clone(),
        postgres: config.postgres.clone(),
    }
}

/// The pool factory of `driver` (the live drivers; behind the `livedb` feature).
// @implements CONF-1
fn pool_factory(driver: ConfigDialect) -> Result<Box<PoolFactory<'static>>, SqlFailure> {
    match driver {
        #[cfg(feature = "livedb")]
        ConfigDialect::Postgres => Ok(Box::new(crate::connection_routing::pg_pool_factory())),
        #[cfg(feature = "livedb")]
        ConfigDialect::Mysql => Ok(Box::new(crate::connection_routing::mysql_pool_factory())),
        #[cfg(feature = "livedb")]
        ConfigDialect::Sqlite => Ok(Box::new(crate::connection_routing::sqlite_pool_factory())),
        #[allow(unreachable_patterns)]
        other => Err(driver_error(format!(
            "litedbmodel: DBModel::set_config has no pooled driver for {other:?} in this build \
             (postgres, mysql and sqlite need the `livedb` feature)"
        ))),
    }
}

/// The writer's config: each field `writer` leaves out (`None`, an empty `database`, a `query_timeout` of 0) is `config`'s.
// @implements CONF-8
fn writer_config_of(config: &DBConfig, writer: &DBConfig) -> DBConfig {
    let (c, w) = (config.clone(), writer.clone());
    DBConfig {
        driver: w.driver.or(c.driver),
        host: w.host.or(c.host),
        port: w.port.or(c.port),
        database: if w.database.is_empty() {
            c.database
        } else {
            w.database
        },
        user: w.user.or(c.user),
        password: w.password.or(c.password),
        max: w.max.or(c.max),
        timeout: w.timeout.or(c.timeout),
        idle_timeout_millis: w.idle_timeout_millis.or(c.idle_timeout_millis),
        query_timeout: w.query_timeout.filter(|s| *s > 0).or(c.query_timeout),
        keep_alive: w.keep_alive.or(c.keep_alive),
        keep_alive_initial_delay_millis: w
            .keep_alive_initial_delay_millis
            .or(c.keep_alive_initial_delay_millis),
        mysql: w.mysql.or(c.mysql),
        postgres: w.postgres.or(c.postgres),
        min_pool: w.min_pool.or(c.min_pool),
        search_path: w.search_path.or(c.search_path),
    }
}

/// The pools of one database: its reader, and the writer of `writer_config` when it names one, built from
/// [`writer_config_of`] the two.
// @implements CONF-1
fn build_pools(
    config: &DBConfig,
    options: &DBConfigOptions,
) -> Result<ReaderWriterPools, SqlFailure> {
    let driver = config.driver.unwrap_or(ConfigDialect::Postgres);
    // The settings that depend on the driver are read after it is settled; a writer that names none is of it.
    let config = &DBConfig {
        driver: Some(driver),
        ..config.clone()
    };
    let writer = options
        .writer_config
        .as_ref()
        .map(|w| writer_config_of(config, w));
    if let Some(w) = &writer {
        if w.driver != Some(driver) {
            return Err(driver_error(
                "litedbmodel: writer_config.driver must be the driver of the database it writes for".into(),
            ));
        }
    }
    let factory = pool_factory(driver)?;
    // The writer is a setup of its own, so that `build_routing_config` looks at both before it opens either.
    // The names are those of this routing alone: the database's own name is the caller's.
    let setups = std::iter::once((None, config))
        .chain(writer.as_ref().map(|w| (Some("writer"), w)))
        .map(|(name, config)| ConnectionSetup {
            name: name.map(str::to_string),
            config: connection_config(config),
            pool_factory: &*factory,
            separate_writer: false,
        })
        .collect();
    let routing = build_routing_config(setups)?.into_routing();
    let reader = routing.registry.pair_for(None)?.reader.clone();
    Ok(match &writer {
        Some(_) => ReaderWriterPools::split(
            reader,
            routing.registry.pair_for(Some("writer"))?.reader.clone(),
        ),
        None => ReaderWriterPools::single(reader),
    })
}

/// The routing of a process: the registered databases.
// @implements CONF-1
fn routing_of(pairs: BTreeMap<String, ReaderWriterPools>) -> RoutingConfig {
    RoutingConfig {
        registry: ConnectionRegistry::new(pairs),
    }
}

/// The token of the process-global SQL hook that logs, while a logger is named.
// @implements CONF-3
static LOGGING_HOOK: Mutex<Option<u64>> = Mutex::new(None);

/// Name the logger of the process (`None` ⇒ none): the one the last [`DBModel::set_config`] named. The hook that
/// logs the statements the runtime runs is on the process-global registry only while a logger is named, so that
/// no statement reads the logger when there is none.
// @implements CONF-3
fn set_logger(logger: Option<Arc<dyn LogReceiver>>) {
    let mut state = LOGGING_HOOK.lock().unwrap_or_else(|e| e.into_inner());
    let named = logger.is_some();
    *LOGGER.write().unwrap_or_else(|e| e.into_inner()) = logger;
    match (named, *state) {
        (true, None) => {
            let hook = SqlHookFn(
                |sql: &str, params: &[crate::value::Value], next: &crate::middleware::SqlNext| {
                    let Some(logger) = LOGGER.read().unwrap_or_else(|e| e.into_inner()).clone()
                    else {
                        return next(sql, params);
                    };
                    let args: Vec<&dyn std::fmt::Debug> =
                        params.iter().map(|p| p as &dyn std::fmt::Debug).collect();
                    logger.debug(&format!("SQL: {sql}"), &args);
                    let started = std::time::Instant::now();
                    let result = next(sql, params);
                    match &result {
                        Ok(SeamResult::Rows(rows)) => logger.debug(
                            &format!(
                                "Query completed in {}ms, rows: {}",
                                started.elapsed().as_millis(),
                                rows.len()
                            ),
                            &[],
                        ),
                        Ok(SeamResult::Run(info)) => logger.debug(
                            &format!(
                                "Query completed in {}ms, rows: 0, affected: {}",
                                started.elapsed().as_millis(),
                                info.changes
                            ),
                            &[],
                        ),
                        Err(e) => logger.error(&format!("Query failed: {sql}"), &[&e.message]),
                    }
                    result
                },
            );
            *state = Some(use_middleware_globally(&create_middleware::<
                (),
                _,
                fn() -> (),
            >(Some(hook), None)));
        }
        (false, Some(token)) => {
            remove_global_middleware(token);
            *state = None;
        }
        _ => {}
    }
}

/// The class the application calls (the TypeScript `DBModel`).
///
/// The generated functions, [`DBModel::transaction`] and [`DBModel::with_writer`] run on the configuration
/// of [`DBModel::set_config`]. SQL runs inside a request scope ([`crate::middleware::Middleware::run`], or a
/// web server's `LiteDBModelLayer`); a transaction or a `with_writer` called outside one is a scope of its
/// own.
// @implements API-1
pub struct DBModel;

// @implements API-1
impl DBModel {
    /// Configure the database once, at startup. Applies to the whole process; a second call replaces the
    /// first: the default database's pools, its writer database and the logger are replaced, nothing of them
    /// stays; the databases [`DBModel::create_db_base`] registered stay (calls already running keep the pools
    /// they started on). The dialect comes from `driver`.
    // @implements CONF-1, CONF-1-1, RW-1
    pub fn set_config(config: DBConfig, options: DBConfigOptions) -> Result<(), SqlFailure> {
        let mut pairs = BTreeMap::from([(
            crate::connection_routing::DEFAULT_CONNECTION.to_string(),
            build_pools(&config, &options)?,
        )]);
        let mut current = CONFIG.write().unwrap_or_else(|e| e.into_inner());
        // The databases `create_db_base` registered stay: `set_config` replaces the default database's settings,
        // its writer and the logger, not the other databases of the process.
        if let Some(existing) = current.as_ref() {
            for known in existing.routing.registry.names() {
                if known != crate::connection_routing::DEFAULT_CONNECTION {
                    pairs.insert(
                        known.to_string(),
                        existing.routing.registry.pair_for(Some(known))?.clone(),
                    );
                }
            }
        }
        set_logger(options.logger.clone());
        *current = Some(Arc::new(Configured {
            routing: routing_of(pairs),
        }));
        Ok(())
    }

    /// A second database, registered under `options.connection`: the name a model's `connection` and the
    /// statements of its generated functions carry. [`DBModel::set_config`] comes first (it configures the
    /// default database and the process); the returned [`DBBase`] runs transactions on the named database.
    // @implements MDB-1, GEN-6
    pub fn create_db_base(
        config: DBConfig,
        options: DBConfigOptions,
    ) -> Result<DBBase, SqlFailure> {
        let Some(name) = options.connection.clone().filter(|n| !n.is_empty()) else {
            return Err(driver_error(
                "litedbmodel: create_db_base names its database with `options.connection`".into(),
            ));
        };
        if name == crate::connection_routing::DEFAULT_CONNECTION {
            return Err(driver_error(
                "litedbmodel: the default database is configured by DBModel::set_config".into(),
            ));
        }
        let mut current = CONFIG.write().unwrap_or_else(|e| e.into_inner());
        let Some(existing) = current.clone() else {
            drop(current);
            return Err(configured().err().expect("not configured"));
        };
        let added = build_pools(&config, &options)?;
        let mut pairs: BTreeMap<String, ReaderWriterPools> = BTreeMap::new();
        for known in existing.routing.registry.names() {
            pairs.insert(
                known.to_string(),
                existing.routing.registry.pair_for(Some(known))?.clone(),
            );
        }
        pairs.insert(name.clone(), added);
        *current = Some(Arc::new(Configured {
            routing: routing_of(pairs),
        }));
        Ok(DBBase { connection: name })
    }

    /// Run `f` in a transaction: COMMIT when it returns `Ok`, ROLLBACK when it returns `Err`. The
    /// generated functions called inside run on the transaction's connection. `f` runs again after a
    /// deadlock, a serialization failure or a lost connection, as `options` allow.
    // @implements TX-10
    pub fn transaction<R>(
        f: impl Fn() -> Result<R, BehaviorError>,
        options: TransactionOptions,
    ) -> Result<R, BehaviorError> {
        Self::transaction_on(None, f, options)
    }

    /// [`DBModel::transaction`] on the connection named `db` (`None` ⇒ the default connection). Inside
    /// a transaction of that database it joins the transaction. When `f` fails, its failure of the last attempt is
    /// returned as it is.
    // @implements TX-10, TX-10-2, GEN-6
    pub fn transaction_on<R>(
        db: Option<&str>,
        f: impl Fn() -> Result<R, BehaviorError>,
        options: TransactionOptions,
    ) -> Result<R, BehaviorError> {
        transaction_nested(db, f, options)?
    }

    /// Take the writer connection of the default database for the request scope, so that connections are taken in the order of
    /// the calls. Give it to a transaction as [`TransactionOptions::connection`], and end its use with
    /// [`AcquiredConnection::release`](crate::AcquiredConnection::release).
    // @implements TX-7-2, REQ-2
    pub fn acquire_connection() -> Result<crate::AcquiredConnection, BehaviorError> {
        acquire_connection_of(None)
    }

    /// How many connections the pool of the reads of the default database has open, and how many of them are free. Its writes
    /// share the pool unless a writer is configured. `None` for a driver without a pool.
    // @implements CONF-14
    pub fn pool_status() -> Result<Option<crate::PoolStatus>, BehaviorError> {
        pool_status_of(None)
    }

    /// Run a statement written by hand on the default database, and return its rows and its row count. Its values are written
    /// `?`, or `$1` on PostgreSQL. In a transaction it is part of it; outside one it runs as well, a write too. A statement
    /// that may write goes to the writer.
    // @implements RAW-2, TX-9-1
    pub fn execute(sql: &str, params: &[Value]) -> Result<RawResult, BehaviorError> {
        execute_on(None, sql, params)
    }

    /// The rows of [`DBModel::execute`], run inside the [`MethodKind::Query`](crate::MethodKind::Query) hooks.
    // @implements RAW-1
    pub fn query(sql: &str, params: &[Value]) -> Result<Vec<Row>, BehaviorError> {
        query_on(None, sql, params)
    }

    /// Is this code in a [`DBModel::transaction`] of the default database? A transaction the application began on its driver
    /// does not count, nor does one of another database. It never fails: outside a request, and before
    /// [`DBModel::set_config`], it is `false`.
    // @implements TX-10
    pub fn in_transaction() -> bool {
        crate::leaves::in_transaction_of(None)
    }

    /// Run `f` with the reads of the default database going to its writer (read-your-writes, no replica
    /// lag); the reads of the other databases keep their own routing. Writes inside are rejected.
    // @implements RW-3
    pub fn with_writer<R>(f: impl FnOnce() -> R) -> Result<R, BehaviorError> {
        with_writer_on(None, f)
    }
}

// @implements CONF-14
fn pool_status_of(db: Option<&str>) -> Result<Option<crate::PoolStatus>, BehaviorError> {
    with_current_context(|ctx| match ctx.routing() {
        None => Ok(ctx.driver().pool_status()),
        Some(routing) => routing
            .registry
            .pair_for(db)
            .map(|pair| pair.reader.pool_status())
            .map_err(sql_failure_to_behavior_error),
    })
}

// @implements TX-7-2, MDB-1
fn acquire_connection_of(db: Option<&str>) -> Result<crate::AcquiredConnection, BehaviorError> {
    with_current_context(|ctx| {
        crate::AcquiredConnection::of(&ctx.with_connection_name(db))
            .map_err(sql_failure_to_behavior_error)
    })
}

/// [`DBModel::execute`] on the database named `db` (`None` ⇒ the default).
// @implements RAW-2, MDB-1
fn execute_on(db: Option<&str>, sql: &str, params: &[Value]) -> Result<RawResult, BehaviorError> {
    with_context_of(db, |ctx| {
        let cells = params.iter().cloned().map(WireValue::from).collect();
        execute_raw(ctx, sql, cells, db).map_err(sql_failure_to_behavior_error)
    })
}

/// [`DBModel::query`] on the database named `db` (`None` ⇒ the default).
// @implements RAW-1, MDB-1
fn query_on(db: Option<&str>, sql: &str, params: &[Value]) -> Result<Vec<Row>, BehaviorError> {
    with_context_of(db, |ctx| {
        in_query_hooks(sql, params, |sql, params| {
            let cells = params.iter().cloned().map(WireValue::from).collect();
            execute_raw(ctx, sql, cells, db)
        })
        .map_err(sql_failure_to_behavior_error)
    })
}

/// [`DBModel::with_writer`] for the database named `db` (`None` ⇒ the default).
// @implements RW-3, MDB-1
pub(crate) fn with_writer_on<R>(
    db: Option<&str>,
    f: impl FnOnce() -> R,
) -> Result<R, BehaviorError> {
    with_current_context(|ctx| Ok(with_ambient_context(&ctx.with_writer_of(db), f)))
}

/// Close the pools of every database of [`DBModel::set_config`] and [`DBModel::create_db_base`] and forget the
/// configuration: a statement after it fails with "no database configured" until `set_config` configures again.
/// A call that is running, and a request scope that holds a connection, keep that connection until they end. The
/// logger stays. The pools of a `build_routing_config` are closed by their own handle.
// @implements CONF-4, CONF-4-01
pub fn close_all_pools() {
    // Dropped after the lock is released: closing a pool waits for its thread.
    let _closed = CONFIG.write().unwrap_or_else(|e| e.into_inner()).take();
}

/// A database [`DBModel::create_db_base`] registered (the class the TypeScript `createDBBase` returns): its
/// transactions and writer reads. Its generated functions name it by the same `connection`.
// @implements MDB-1, GEN-6
#[derive(Debug, Clone)]
pub struct DBBase {
    connection: String,
}

// @implements MDB-1, GEN-6
impl DBBase {
    /// [`DBModel::acquire_connection`] for this database.
    // @implements TX-7-2, MDB-1
    pub fn acquire_connection(&self) -> Result<crate::AcquiredConnection, BehaviorError> {
        acquire_connection_of(Some(&self.connection))
    }

    /// [`DBModel::pool_status`] of this database.
    // @implements CONF-14, MDB-1
    pub fn pool_status(&self) -> Result<Option<crate::PoolStatus>, BehaviorError> {
        pool_status_of(Some(&self.connection))
    }

    /// The name the database is registered under.
    // @implements MDB-1, GEN-6
    pub fn connection(&self) -> &str {
        &self.connection
    }

    /// [`DBModel::transaction`] on this database.
    // @implements MDB-1, GEN-6
    pub fn transaction<R>(
        &self,
        f: impl Fn() -> Result<R, BehaviorError>,
        options: TransactionOptions,
    ) -> Result<R, BehaviorError> {
        DBModel::transaction_on(Some(&self.connection), f, options)
    }

    /// [`DBModel::execute`] on this database.
    // @implements MDB-1, RAW-2
    pub fn execute(&self, sql: &str, params: &[Value]) -> Result<RawResult, BehaviorError> {
        execute_on(Some(&self.connection), sql, params)
    }

    /// [`DBModel::query`] on this database.
    // @implements MDB-1, RAW-1
    pub fn query(&self, sql: &str, params: &[Value]) -> Result<Vec<Row>, BehaviorError> {
        query_on(Some(&self.connection), sql, params)
    }

    /// [`DBModel::in_transaction`] of this database.
    // @implements MDB-1, TX-10
    pub fn in_transaction(&self) -> bool {
        crate::leaves::in_transaction_of(Some(&self.connection))
    }

    /// [`DBModel::with_writer`] for this database's reads.
    // @implements MDB-1, GEN-6
    pub fn with_writer<R>(&self, f: impl FnOnce() -> R) -> Result<R, BehaviorError> {
        with_writer_on(Some(&self.connection), f)
    }
}

/// [`DBModel::transaction_on`] with the two failures apart: `Ok(the result of f's last attempt)` — `f`'s
/// failure as it is inside it — and `Err` only for a failure of the transaction itself (BEGIN, COMMIT,
/// ROLLBACK after a value, the connection).
// @implements TX-10, TX-10-2
pub(crate) fn transaction_nested<R>(
    db: Option<&str>,
    f: impl Fn() -> Result<R, BehaviorError>,
    options: TransactionOptions,
) -> Result<Result<R, BehaviorError>, BehaviorError> {
    with_current_context(|ctx| {
        let ctx = &ctx.with_connection_name(db);
        let intent = StatementIntent {
            db: db.map(str::to_string),
            ..StatementIntent::write()
        };
        let dialect =
            Dialect::parse(ctx.dialect(&intent)).map_err(sql_failure_to_behavior_error)?;
        // The failure of `f` in the attempt that ran last.
        let failed: std::cell::RefCell<Option<BehaviorError>> = std::cell::RefCell::new(None);
        let outcome = transaction_decided_on(ctx, db, dialect, &options, |tx_ctx| {
            *failed.borrow_mut() = None;
            match with_ambient_context(tx_ctx, &f) {
                Ok(r) => Ok(TxDecision::Commit(Ok(r))),
                Err(e) => {
                    let sql = e.sql_failure().cloned();
                    *failed.borrow_mut() = Some(e.clone());
                    match sql {
                        // A SQL failure goes back to the transaction so that it can retry it.
                        Some(sql) => Err(sql),
                        None => Ok(TxDecision::Rollback(Err(e))),
                    }
                }
            }
        });
        Ok(match outcome {
            Ok(result) => result,
            Err(e) => match failed.into_inner() {
                Some(failure) => Err(failure),
                None => return Err(sql_failure_to_behavior_error(e)),
            },
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // Before `set_config` nothing runs: the failure names the line to write.
    // @verifies CONF-1
    #[test]
    fn calls_before_set_config_name_the_line_to_write() {
        let e = DBModel::transaction(|| Ok(()), TransactionOptions::default()).unwrap_err();
        assert!(e.message.contains("DBModel::set_config"), "{}", e.message);
        let e = DBModel::with_writer(|| ()).unwrap_err();
        assert!(e.message.contains("DBModel::set_config"), "{}", e.message);
    }
}

#[cfg(test)]
mod settings_tests {
    use super::*;

    // `timeout` (seconds) is the wait for a connection: absent ⇒ 30 s, 0 ⇒ no limit.
    // @verifies CONF-8
    #[test]
    fn the_timeout_of_set_config_and_connect_timeout_millis() {
        let wait = |timeout: Option<u64>| {
            connection_config(&DBConfig {
                timeout,
                ..DBConfig::default()
            })
            .resolve()
            .connect_timeout_millis
        };
        assert_eq!(
            (wait(Some(0)), wait(None), wait(Some(5))),
            (0, 30_000, 5_000)
        );
        let unlimited = crate::connection_routing::ConnectionConfig {
            connect_timeout_millis: Some(0),
            ..Default::default()
        };
        assert_eq!(unlimited.resolve().connect_timeout_millis, 0);
    }

    // A `max` of 0: 10 connections for PostgreSQL, no limit for MySQL.
    // @verifies CONF-8
    #[test]
    fn a_max_of_0_is_10_connections_or_no_limit() {
        let size = |driver: Option<ConfigDialect>| {
            connection_config(&DBConfig {
                driver,
                max: Some(0),
                ..DBConfig::default()
            })
            .resolve()
            .max_pool
        };
        assert_eq!(
            (
                size(None),
                size(Some(ConfigDialect::Postgres)),
                size(Some(ConfigDialect::Mysql))
            ),
            (10, 10, MYSQL_NO_LIMIT)
        );
    }

    fn refused(config: DBConfig, options: DBConfigOptions) -> String {
        DBModel::set_config(config, options)
            .expect_err("a writer of another driver is refused")
            .message
    }

    // A writer of another driver than its database fails set_config.
    // @verifies CONF-1
    #[test]
    fn a_writer_of_another_driver_fails() {
        let mysql = DBConfig {
            driver: Some(ConfigDialect::Mysql),
            database: "d".into(),
            ..DBConfig::default()
        };
        let m = refused(
            mysql,
            DBConfigOptions {
                writer_config: Some(DBConfig {
                    driver: Some(ConfigDialect::Postgres),
                    database: "d".into(),
                    ..DBConfig::default()
                }),
                ..DBConfigOptions::default()
            },
        );
        assert!(m.contains("writer_config.driver"), "{m}");
    }

    // MySQL's TLS settings on another database fail set_config, on the reader and on the writer; on MySQL, and
    // without them on another database, set_config goes on to open the database. Nothing opens here: nothing
    // listens on port 1, and the SQLite file has no directory. The PostgreSQL pool connects at its first statement.
    // @verifies CONF-1
    #[cfg(feature = "livedb")]
    #[test]
    fn mysql_settings_on_another_database_fail() {
        use ConfigDialect::{Mysql, Postgres, Sqlite};
        let config = |driver, mysql: bool| DBConfig {
            driver: Some(driver),
            host: Some("127.0.0.1".into()),
            port: Some(1),
            database: "/nonexistent/db".into(),
            timeout: Some(1),
            mysql: mysql.then(MysqlOptions::default),
            ..DBConfig::default()
        };
        let failed = |driver, reader: bool, writer: Option<bool>| {
            let options = DBConfigOptions {
                writer_config: writer.map(|mysql| config(driver, mysql)),
                ..DBConfigOptions::default()
            };
            DBModel::set_config(config(driver, reader), options)
                .expect_err(&format!("{driver:?} {reader} {writer:?}: nothing opens"))
        };
        for (driver, name) in [(Postgres, "postgres"), (Sqlite, "sqlite")] {
            for (reader, writer) in [(true, None), (false, Some(true))] {
                let e = failed(driver, reader, writer);
                assert_eq!((&*e.kind, &*e.policy), ("driver_error", "fail"));
                assert_eq!(
                    e.message,
                    format!("litedbmodel: Mysql settings (TLS, public key) apply to MySQL only (driver {name})")
                );
            }
        }
        for (driver, mysql) in [(Mysql, true), (Sqlite, false)] {
            let m = failed(driver, mysql, Some(mysql)).message;
            assert!(!m.contains("apply to MySQL only"), "{m}");
        }
    }

    // A second database needs a name, and not the default one's.
    // @verifies MDB-1, GEN-6
    #[test]
    fn create_db_base_needs_a_name_of_its_own() {
        let config = DBConfig {
            database: "d".into(),
            ..DBConfig::default()
        };
        let e = DBModel::create_db_base(config.clone(), DBConfigOptions::default()).unwrap_err();
        assert!(e.message.contains("options.connection"), "{}", e.message);
        let e = DBModel::create_db_base(
            config,
            DBConfigOptions {
                connection: Some("default".into()),
                ..DBConfigOptions::default()
            },
        )
        .unwrap_err();
        assert!(e.message.contains("set_config"), "{}", e.message);
    }

    // `postgres.ssl` on another database fails set_config, on the reader and on the writer. create_db_base reads a
    // configuration with the same function (`build_pools`); it needs a configured process, which these tests of the
    // library do not set up.
    #[cfg(feature = "livedb")]
    #[test]
    fn rust_postgres_ssl_on_mysql_or_sqlite_fails() {
        use crate::connection_routing::PostgresSsl;
        use ConfigDialect::{Mysql, Sqlite};
        for (driver, name) in [(Mysql, "mysql"), (Sqlite, "sqlite")] {
            let plain = DBConfig {
                driver: Some(driver),
                host: Some("127.0.0.1".into()),
                port: Some(1),
                database: "/nonexistent/db".into(),
                ..DBConfig::default()
            };
            let tls = DBConfig {
                postgres: Some(PostgresOptions {
                    ssl: Some(PostgresSsl::default()),
                }),
                ..plain.clone()
            };
            for (reader, writer) in [(&tls, None), (&plain, Some(&tls))] {
                let options = DBConfigOptions {
                    writer_config: writer.cloned(),
                    ..DBConfigOptions::default()
                };
                let e = DBModel::set_config(reader.clone(), options).expect_err("nothing opens");
                assert_eq!((&*e.kind, &*e.policy), ("driver_error", "fail"));
                assert_eq!(
                    e.message,
                    format!("litedbmodel: Postgres settings (TLS) apply to PostgreSQL only (driver {name})")
                );
            }
        }
    }
}

#[cfg(test)]
mod logger_tests {
    use super::*;

    struct Silent;
    impl LogReceiver for Silent {
        fn debug(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
        fn info(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
        fn warn(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
        fn error(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
    }

    // The statement hook is on the registry while a logger is named, and off it when the next
    // `set_config` names none, so that no statement reads the logger then.
    // @verifies CONF-3
    #[test]
    fn the_hook_is_on_the_registry_only_while_a_logger_is_named() {
        let hooked = || LOGGING_HOOK.lock().unwrap().is_some();
        set_logger(Some(Arc::new(Silent)));
        assert!(hooked());
        set_logger(Some(Arc::new(Silent)));
        assert!(hooked(), "a second logger replaces the first, one hook");
        set_logger(None);
        assert!(!hooked());
    }
}
