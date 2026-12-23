//! PostgreSQL (tokio-postgres) and MySQL (sqlx), each with a deadpool pool.
//!
//! A driver has no tokio of its own: it runs on the one it is awaited in. MySQL has no `RETURNING`; the statements
//! that emulate it are at the end of this file.

use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::task::Poll;
use std::time::Duration;

use futures_util::{FutureExt as _, TryStreamExt as _};
use sqlx::mysql::{MySqlConnectOptions, MySqlDatabaseError, MySqlQueryResult, MySqlRow};
use sqlx::{Column as _, Connection as _, MySqlConnection, Row as _, TypeInfo as _};
use tokio::runtime::Handle;
use tokio::task::JoinHandle;
use tokio_postgres::types::{FromSql, IsNull, Kind, ToSql};
use tokio_postgres::NoTls;

use crate::connection_routing::{
    ConfigDialect, ResolvedConnectionConfig, DEFAULT_CONNECT_TIMEOUT_MILLIS,
    DEFAULT_IDLE_TIMEOUT_MILLIS,
};
use crate::driver::{intern_wire_key, native_only, BoxFuture, Connection, Driver, Native, RunInfo};
use crate::errors::SqlFailure;
use crate::rt::{Key, Param, Read};
use crate::sql_render::{placeholder_positions, render_placeholders};
use crate::temporal::{self, Zone};
use crate::wire::{WireList, WireRow, WireValue};
use behavior_contracts::Value;

/// The number of connections of a pool made from a connection string or a URL.
pub const DEFAULT_POOL_SIZE: usize = 16;

/// How long such a pool waits for a connection, in seconds. One made from a [`ResolvedConnectionConfig`] waits for that
/// config's `connect_timeout_millis`.
pub const DEFAULT_ACQUIRE_TIMEOUT_SECONDS: u64 = DEFAULT_CONNECT_TIMEOUT_MILLIS / 1000;

/// Overrides [`DEFAULT_ACQUIRE_TIMEOUT_SECONDS`]. A value that is not a positive number is ignored.
pub const ACQUIRE_TIMEOUT_ENV: &str = "LITEDBMODEL_ACQUIRE_TIMEOUT_SECS";

fn acquire_timeout() -> Duration {
    let set = std::env::var(ACQUIRE_TIMEOUT_ENV)
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .filter(|s| *s > 0);
    Duration::from_secs(set.unwrap_or(DEFAULT_ACQUIRE_TIMEOUT_SECONDS))
}
/// 0 is no limit.
fn bound(millis: u64) -> Option<Duration> {
    (millis > 0).then(|| Duration::from_millis(millis))
}

/// The limits of a pool.
struct Limits {
    max: usize,
    min: usize,
    connect_timeout: Option<Duration>,
    idle: Duration,
}
impl Default for Limits {
    fn default() -> Self {
        Limits {
            max: DEFAULT_POOL_SIZE,
            min: 0,
            connect_timeout: Some(acquire_timeout()),
            idle: Duration::from_millis(DEFAULT_IDLE_TIMEOUT_MILLIS),
        }
    }
}
impl Limits {
    fn of(config: &ResolvedConnectionConfig) -> Self {
        Limits {
            max: config.max_pool as usize,
            min: config.min_pool as usize,
            connect_timeout: bound(config.connect_timeout_millis),
            idle: Duration::from_millis(config.idle_timeout_millis),
        }
    }
}

type Pool<M> = deadpool::managed::Pool<M>;

/// The pools of a driver, one per tokio runtime it is used in.
///
/// A connection only moves while the runtime that made it runs: handed to another one, it might never answer. Most
/// programs have one runtime, and so one pool; the limit on connections holds for each.
struct Pools<M: deadpool::managed::Manager>(Mutex<Vec<Local<M>>>);
struct Local<M: deadpool::managed::Manager> {
    runtime: tokio::runtime::Id,
    pool: Pool<M>,
    /// Closes the idle connections. It ends with its runtime, and that is how a pool whose runtime is gone is found.
    sweep: JoinHandle<()>,
}
impl<M: deadpool::managed::Manager + 'static> Pools<M>
where
    M::Type: Send,
    M::Error: std::error::Error + Send + Sync,
{
    fn new() -> Self {
        Pools(Mutex::new(Vec::new()))
    }
    fn locked(&self) -> std::sync::MutexGuard<'_, Vec<Local<M>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
    /// The pool of the running tokio, made when it is first asked for.
    fn current(&self, limits: &Limits, manager: impl FnOnce() -> M) -> Result<Pool<M>, SqlFailure> {
        let tokio = Handle::try_current()
            .map_err(|_| SqlFailure::new("PostgreSQL and MySQL need a tokio runtime: await inside one, or call the functions of litedbmodel_runtime::blocking"))?;
        let mut pools = self.locked();
        pools.retain(|p| !p.sweep.is_finished());
        if let Some(p) = pools.iter().find(|p| p.runtime == tokio.id()) {
            return Ok(p.pool.clone());
        }
        let pool = Pool::<M>::builder(manager())
            .max_size(limits.max)
            .wait_timeout(limits.connect_timeout)
            .create_timeout(limits.connect_timeout)
            .runtime(deadpool::Runtime::Tokio1)
            .build()
            .map_err(|e| SqlFailure::from_driver("connection pool", e))?;
        let sweep = tokio.spawn(close_idle(pool.weak(), limits.idle, limits.min));
        pools.push(Local {
            runtime: tokio.id(),
            pool: pool.clone(),
            sweep,
        });
        Ok(pool)
    }
    fn count(&self, f: impl Fn(deadpool::Status) -> usize) -> usize {
        self.locked().iter().map(|p| f(p.pool.status())).sum()
    }
}
impl<M: deadpool::managed::Manager> Drop for Pools<M> {
    fn drop(&mut self) {
        for p in self.0.get_mut().unwrap_or_else(PoisonError::into_inner) {
            p.sweep.abort();
        }
    }
}
/// Closes the connections that nobody has used for `idle`, except the last `min`.
async fn close_idle<M: deadpool::managed::Manager>(
    pool: deadpool::managed::WeakPool<M>,
    idle: Duration,
    min: usize,
) {
    loop {
        tokio::time::sleep(idle).await;
        let Some(pool) = pool.upgrade() else { return };
        let mut open = pool.status().size;
        drop(pool.retain(|_, m| {
            if m.last_used() < idle || open <= min {
                return true;
            }
            open -= 1;
            false
        }));
    }
}

// ── PostgreSQL: the driver ───────────────────────────────────────────────────

pub struct PostgresDriver {
    config: tokio_postgres::Config,
    limits: Limits,
    pools: Pools<PgManager>,
}
impl PostgresDriver {
    /// `conn` is a libpq connection string or a URL. The server is reached with the first statement. The connections
    /// are not encrypted: with `sslmode=require` every statement fails.
    pub fn connect(conn: &str) -> Result<Self, SqlFailure> {
        let config = conn.parse().map_err(|e: tokio_postgres::Error| {
            SqlFailure::from_driver("postgres conn parse", e)
        })?;
        Ok(PostgresDriver {
            config,
            limits: Limits::default(),
            pools: Pools::new(),
        })
    }
    pub fn connect_with_config(config: &ResolvedConnectionConfig) -> Result<Self, SqlFailure> {
        if config.driver != ConfigDialect::Postgres {
            return Err(SqlFailure::new(format!(
                "postgres factory: config driver is {:?}, expected postgres",
                config.driver
            )));
        }
        let mut pg = tokio_postgres::Config::new();
        match &config.host {
            Some(host) => pg.host(host.as_str()),
            None => pg
                .host_path("/run/postgresql")
                .host_path("/var/run/postgresql")
                .host_path("/tmp"),
        };
        if let Some(port) = config.port {
            pg.port(port);
        }
        if let Some(user) = config.user.clone().or_else(|| std::env::var("USER").ok()) {
            pg.user(user);
        }
        if let Some(password) = &config.password {
            pg.password(password);
        }
        if let Some(database) = &config.database {
            pg.dbname(database.as_str());
        }
        pg.keepalives(true);
        if config.keep_alive {
            pg.keepalives_idle(Duration::from_millis(
                config.keep_alive_initial_delay_millis,
            ));
        }
        Ok(PostgresDriver {
            config: pg,
            limits: Limits::of(config),
            pools: Pools::new(),
        })
    }
    pub(crate) async fn get(&self) -> Result<PgObject, SqlFailure> {
        let pool = self
            .pools
            .current(&self.limits, || PgManager(self.config.clone()))?;
        pool.get()
            .await
            .map_err(|e| SqlFailure::from_driver("postgres pool get", e))
    }
    /// Runs statements that take no values, such as the ones that make a schema.
    pub async fn exec_ddl(&self, statements: &[String]) -> Result<(), SqlFailure> {
        let conn = self.get().await?;
        for sql in statements {
            conn.client
                .batch_execute(sql)
                .await
                .map_err(|e| SqlFailure::from_driver(&format!("postgres ddl {sql:?}"), e))?;
        }
        Ok(())
    }
    pub fn total_connections(&self) -> usize {
        self.pools.count(|s| s.size)
    }
    pub fn idle_connections(&self) -> usize {
        self.pools.count(|s| s.available)
    }
}
impl Driver for PostgresDriver {
    fn dialect(&self) -> &'static str {
        "postgres"
    }
    fn acquire(&self) -> BoxFuture<'_, Result<Box<dyn Connection>, SqlFailure>> {
        native_only("PostgresDriver")
    }
    fn native(&self) -> Option<Native<'_>> {
        Some(Native::Postgres(self))
    }
}

pub(crate) struct PgManager(tokio_postgres::Config);
pub(crate) type PgObject = deadpool::managed::Object<PgManager>;

/// One PostgreSQL connection.
pub(crate) struct PgConn {
    client: tokio_postgres::Client,
    /// The prepared statements, by their text: those with `?` placeholders, and those with `$1` ones.
    statements: [HashMap<String, tokio_postgres::Statement>; 2],
    zone: Arc<Mutex<Zone>>,
    /// Moves the bytes of the connection.
    io: JoinHandle<()>,
}
impl Drop for PgConn {
    fn drop(&mut self) {
        self.io.abort(); // closes the socket now, whatever the server is still sending
    }
}
impl deadpool::managed::Manager for PgManager {
    type Type = Box<PgConn>;
    type Error = tokio_postgres::Error;

    async fn create(&self) -> Result<Box<PgConn>, tokio_postgres::Error> {
        Box::pin(self.connect()).await // apart, so that the future of every statement does not hold the room for it
    }

    async fn recycle(
        &self,
        conn: &mut Box<PgConn>,
        _: &deadpool::managed::Metrics,
    ) -> deadpool::managed::RecycleResult<tokio_postgres::Error> {
        match conn.client.is_closed() {
            true => Err(deadpool::managed::RecycleError::message(
                "connection closed",
            )),
            false => Ok(()),
        }
    }
}
impl PgManager {
    async fn connect(&self) -> Result<Box<PgConn>, tokio_postgres::Error> {
        let (client, mut io) = self.0.connect(NoTls).await?;
        // The server reports the session's time zone when it connects, and again when it changes, before it answers
        // the statement that changed it.
        let mut reported = io.parameter("TimeZone").unwrap_or("UTC").to_string();
        let zone = Arc::new(Mutex::new(Zone::named(&reported)));
        let current = zone.clone();
        let io = tokio::spawn(async move {
            // The failure of the connection reaches the statement that waits for it.
            let _ = std::future::poll_fn(|cx| {
                let done: Poll<Result<(), _>> = io.poll_unpin(cx);
                if let Some(name) = io.parameter("TimeZone").filter(|name| *name != reported) {
                    reported = name.to_string();
                    *current.lock().unwrap_or_else(PoisonError::into_inner) = Zone::named(name);
                }
                done
            })
            .await;
        });
        Ok(Box::new(PgConn {
            client,
            statements: Default::default(),
            zone,
            io,
        }))
    }
}

impl PgConn {
    /// `generated` says that the placeholders of `sql` are `?`.
    async fn statement(
        &mut self,
        sql: &str,
        generated: bool,
    ) -> Result<tokio_postgres::Statement, tokio_postgres::Error> {
        let prepared = &mut self.statements[usize::from(generated)];
        if let Some(statement) = prepared.get(sql) {
            return Ok(statement.clone());
        }
        let statement = match generated {
            true => {
                self.client
                    .prepare(&render_placeholders(sql, "postgres"))
                    .await?
            }
            false => self.client.prepare(sql).await?,
        };
        prepared.insert(sql.to_string(), statement.clone());
        Ok(statement)
    }

    pub(crate) async fn rows(
        &mut self,
        sql: &str,
        params: &[&dyn Param],
        generated: bool,
    ) -> Result<LiveRows, SqlFailure> {
        let receive = async {
            let statement = self.statement(sql, generated).await?;
            let answer = self
                .client
                .query_raw(&statement, params.iter().map(|p| PgBound(*p)))
                .await?;
            let mut rows = PgRows {
                statement,
                zone: self
                    .zone
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .clone(),
                data: Vec::new(),
                cells: Vec::new(),
            };
            futures_util::pin_mut!(answer);
            while let Some(row) = answer.try_next().await? {
                rows.push(&row)?;
            }
            Ok(LiveRows::Postgres(rows))
        };
        receive.await.map_err(|e: tokio_postgres::Error| {
            SqlFailure::from_driver(&format!("postgres query [{}]", sent(sql, generated)), e)
        })
    }

    pub(crate) async fn run(
        &mut self,
        sql: &str,
        params: &[&dyn Param],
        generated: bool,
    ) -> Result<RunInfo, SqlFailure> {
        let execute = async {
            if params.is_empty() && controls_session(sql) {
                return self.client.batch_execute(sql).await.map(|()| 0); // in one round trip
            }
            let statement = self.statement(sql, generated).await?;
            self.client
                .execute_raw(&statement, params.iter().map(|p| PgBound(*p)))
                .await
        };
        let changes = execute.await.map_err(|e| {
            SqlFailure::from_driver(&format!("postgres execute [{}]", sent(sql, generated)), e)
        })?;
        Ok(RunInfo {
            changes: changes as i64,
            last_insert_rowid: 0,
        })
    }
}

/// The text PostgreSQL received, for the message of a failure.
fn sent(sql: &str, generated: bool) -> Cow<'_, str> {
    if generated {
        render_placeholders(sql, "postgres").into()
    } else {
        sql.into()
    }
}

/// BEGIN, COMMIT, ROLLBACK, SET, RESET: MySQL does not take these as prepared statements, and PostgreSQL answers them
/// sooner without.
fn controls_session(sql: &str) -> bool {
    begins_with(
        sql,
        &["BEGIN", "COMMIT", "ROLLBACK", "SET", "RESET", "START"],
    )
}
/// SAVEPOINT and RELEASE SAVEPOINT, which MySQL does not take as prepared statements either. One statement alone: a text
/// that is sent unprepared may hold several, and those stay refused.
fn sets_savepoint(sql: &str) -> bool {
    let sql = sql.trim_end();
    begins_with(sql, &["SAVEPOINT", "RELEASE"])
        && !sql.strip_suffix(';').unwrap_or(sql).contains(';')
}
fn begins_with(sql: &str, words: &[&str]) -> bool {
    let word = sql
        .trim_start()
        .split(|c: char| !c.is_ascii_alphabetic())
        .next()
        .unwrap_or_default();
    words.iter().any(|w| word.eq_ignore_ascii_case(w))
}

// ── PostgreSQL: the rows ─────────────────────────────────────────────────────

/// The rows a statement returned. The connection has been given back by the time they are read.
pub enum LiveRows {
    Postgres(PgRows),
    Mysql(MyRows),
}
impl LiveRows {
    pub(crate) fn into_wire(self) -> Result<Vec<WireValue>, SqlFailure> {
        match self {
            LiveRows::Postgres(rows) => wire_rows(rows.names(), rows.iter(), |row, i| row.wire(i)),
            LiveRows::Mysql(rows) => wire_rows(rows.names(), rows.iter(), |row, i| row.wire(i)),
        }
    }
}
fn wire_rows<'r, R>(
    names: impl Iterator<Item = &'r str>,
    rows: impl Iterator<Item = R>,
    cell: impl Fn(&R, usize) -> Result<Option<WireValue>, SqlFailure>,
) -> Result<Vec<WireValue>, SqlFailure> {
    let names: Vec<&'static str> = names.map(intern_wire_key).collect();
    let row = |row: R| {
        let entries = names.iter().enumerate().map(|(i, name)| {
            Ok((
                Cow::Borrowed(*name),
                cell(&row, i)?.unwrap_or(WireValue::Null),
            ))
        });
        Ok(WireValue::Row(WireRow {
            entries: entries.collect::<Result<_, SqlFailure>>()?,
        }))
    };
    rows.map(row).collect()
}

/// The cells of all rows, one after the other in one buffer.
///
/// A `tokio_postgres::Row` owns an allocation. A list of them is freed on another thread than the one that received
/// it whenever the task has moved in between, and under load each of those frees waits for the lock of the other
/// thread's memory. So a row is copied here as it arrives, and freed at once.
pub struct PgRows {
    statement: tokio_postgres::Statement,
    zone: Zone,
    data: Vec<u8>,
    cells: Vec<PgCell>,
}
#[derive(Clone, Copy)]
struct PgCell {
    at: usize,
    len: i32, // negative: NULL. The server limits a value to 1 GB
}
struct Raw<'a>(&'a [u8]);
impl<'a> FromSql<'a> for Raw<'a> {
    fn from_sql(
        _: &PgType,
        raw: &'a [u8],
    ) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        Ok(Raw(raw))
    }
    fn accepts(_: &PgType) -> bool {
        true
    }
}
impl PgRows {
    fn push(&mut self, row: &tokio_postgres::Row) -> Result<(), tokio_postgres::Error> {
        for i in 0..row.len() {
            let at = self.data.len();
            let len = match row.try_get::<_, Option<Raw>>(i)? {
                Some(Raw(raw)) => {
                    self.data.extend_from_slice(raw);
                    raw.len() as i32
                }
                None => -1,
            };
            self.cells.push(PgCell { at, len });
        }
        Ok(())
    }
    pub(crate) fn names(&self) -> impl Iterator<Item = &str> {
        self.statement.columns().iter().map(|c| c.name())
    }
    pub(crate) fn len(&self) -> usize {
        self.cells.len() / self.statement.columns().len().max(1)
    }
    pub(crate) fn iter(&self) -> impl Iterator<Item = PgRow<'_>> {
        self.cells
            .chunks_exact(self.statement.columns().len().max(1))
            .map(|cells| PgRow {
                rows: self,
                columns: self.statement.columns(),
                cells,
            })
    }
}
#[derive(Clone, Copy)]
pub(crate) struct PgRow<'a> {
    rows: &'a PgRows,
    columns: &'a [tokio_postgres::Column],
    cells: &'a [PgCell],
}
impl PgRow<'_> {
    #[inline(always)]
    pub(crate) fn read<T>(
        &self,
        i: usize,
        read: impl Fn(&PgType, &[u8], &Zone) -> Option<T>,
    ) -> Read<T> {
        let (Some(column), Some(cell)) = (self.columns.get(i), self.cells.get(i)) else {
            return Read::Other;
        };
        if cell.len < 0 {
            return Read::Null;
        }
        let raw = &self.rows.data[cell.at..cell.at + cell.len as usize];
        read(column.type_(), raw, &self.rows.zone).map_or(Read::Other, Read::Value)
    }
    /// The cell as a wire value, whatever its type; `None` when there is no such column.
    pub(crate) fn wire(&self, i: usize) -> Result<Option<WireValue>, SqlFailure> {
        let Some(column) = self.columns.get(i) else {
            return Ok(None);
        };
        match self.read(i, pg_wire) {
            Read::Value(v) => Ok(Some(v)),
            Read::Null => Ok(Some(WireValue::Null)),
            Read::Other => Err(SqlFailure::new(format!(
                "postgres read col {}: error deserializing column {i}",
                column.name(),
            ))),
        }
    }
}

#[inline(always)]
fn from<'a, T: FromSql<'a>>(ty: &PgType, raw: &'a [u8]) -> Option<T> {
    T::from_sql(ty, raw).ok()
}
#[inline(always)]
pub(crate) fn pg_int(ty: &PgType, raw: &[u8], _: &Zone) -> Option<i64> {
    match *ty {
        PgType::INT8 => from(ty, raw),
        PgType::INT4 => from::<i32>(ty, raw).map(i64::from),
        PgType::INT2 => from::<i16>(ty, raw).map(i64::from),
        PgType::OID => from::<u32>(ty, raw).map(i64::from),
        _ => None,
    }
}
#[inline(always)]
pub(crate) fn pg_float(ty: &PgType, raw: &[u8], _: &Zone) -> Option<f64> {
    match *ty {
        PgType::FLOAT8 => from(ty, raw),
        PgType::FLOAT4 => from(ty, raw).map(widen),
        _ => None,
    }
}
/// A 4-byte float as the shortest decimal that names it: 1.1, not 1.100000023841858.
fn widen(f: f32) -> f64 {
    f.to_string().parse().unwrap_or_else(|_| f64::from(f))
}
#[inline(always)]
pub(crate) fn pg_bool(ty: &PgType, raw: &[u8], _: &Zone) -> Option<bool> {
    (*ty == PgType::BOOL).then(|| from(ty, raw)).flatten()
}
#[inline(always)]
pub(crate) fn pg_string(ty: &PgType, raw: &[u8], zone: &Zone) -> Option<String> {
    match *ty {
        PgType::VARCHAR | PgType::TEXT => utf8(raw),
        _ => pg_text(ty, raw, zone),
    }
}
fn utf8(raw: &[u8]) -> Option<String> {
    std::str::from_utf8(raw).ok().map(str::to_string)
}
/// The server's text of a value whose binary form is not its text.
fn pg_text(ty: &PgType, raw: &[u8], zone: &Zone) -> Option<String> {
    let int = |at: usize| {
        raw.get(at..at + 4)
            .map(|b| i32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    };
    let long = || from::<i64>(&PgType::INT8, raw.get(..8)?);
    match *ty {
        PgType::NUMERIC => numeric_text(raw),
        PgType::TIMESTAMP => long().map(temporal::pg_timestamp),
        PgType::TIMESTAMPTZ => long().map(|at| temporal::pg_timestamptz(at, zone)),
        PgType::DATE => int(0).map(temporal::pg_date),
        PgType::TIME => long().map(temporal::pg_time),
        PgType::TIMETZ => Some(temporal::pg_timetz(long()?, int(8)?)),
        PgType::INTERVAL => Some(temporal::pg_interval(long()?, int(8)?, int(12)?)),
        PgType::UUID => uuid_text(raw),
        PgType::MONEY => long().map(money_text),
        PgType::JSON => utf8(raw),
        PgType::JSONB => utf8(raw.strip_prefix(&[1])?), // the version of the format
        _ if matches!(ty.kind(), Kind::Enum(_)) || <String as FromSql>::accepts(ty) => utf8(raw),
        _ => None,
    }
}
/// The elements of a one-dimensional array; `None` when one is NULL, or not of the type.
pub(crate) fn pg_list<T>(
    ty: &PgType,
    raw: &[u8],
    zone: &Zone,
    element: impl Fn(&PgType, &[u8], &Zone) -> Option<T>,
) -> Option<Vec<T>> {
    let Kind::Array(member) = ty.kind() else {
        return None;
    };
    from::<Vec<Option<Raw>>>(ty, raw)?
        .into_iter()
        .map(|e| element(member, e?.0, zone))
        .collect()
}
fn pg_wire(ty: &PgType, raw: &[u8], zone: &Zone) -> Option<WireValue> {
    if let Kind::Array(member) = ty.kind() {
        let items = from::<Vec<Option<Raw>>>(ty, raw)?
            .into_iter()
            .map(|e| e.map_or(Some(WireValue::Null), |e| pg_wire(member, e.0, zone)));
        return Some(WireValue::List(WireList {
            items: items.collect::<Option<_>>()?,
        }));
    }
    (pg_int(ty, raw, zone).map(WireValue::int))
        .or_else(|| pg_float(ty, raw, zone).map(WireValue::float))
        .or_else(|| pg_bool(ty, raw, zone).map(WireValue::Bool))
        .or_else(|| pg_string(ty, raw, zone).map(|s| WireValue::Str(s.into())))
}

/// `numeric`: groups of 4 decimal digits, the first of which has the weight 10000^`weight`.
fn numeric_text(raw: &[u8]) -> Option<String> {
    let short = |i: usize| {
        raw.get(i * 2..i * 2 + 2)
            .map(|b| u16::from_be_bytes([b[0], b[1]]))
    };
    let (count, weight, sign, scale) = (
        i32::from(short(0)?),
        i32::from(short(1)? as i16),
        short(2)?,
        usize::from(short(3)?),
    );
    let mut out = String::with_capacity(count as usize * 4 + scale + 4);
    match sign {
        0x0000 => {}
        0x4000 => out.push('-'),
        0xC000 => return Some("NaN".into()),
        0xD000 => return Some("Infinity".into()),
        0xF000 => return Some("-Infinity".into()),
        _ => return None,
    }
    let group = |i: i32| {
        if (0..count).contains(&i) {
            short(4 + i as usize)
        } else {
            Some(0)
        }
    };
    if weight < 0 {
        out.push('0');
    }
    for i in 0..=weight {
        let digits = group(i)?;
        out += &if i == 0 {
            digits.to_string()
        } else {
            format!("{digits:04}")
        };
    }
    if scale > 0 {
        out.push('.');
        let end = out.len() + scale;
        let mut i = weight + 1;
        while out.len() < end {
            out += &format!("{:04}", group(i)?);
            i += 1;
        }
        out.truncate(end);
    }
    Some(out)
}
fn uuid_text(raw: &[u8]) -> Option<String> {
    let mut out = String::with_capacity(36);
    for (i, byte) in <[u8; 16]>::try_from(raw).ok()?.into_iter().enumerate() {
        if [4, 6, 8, 10].contains(&i) {
            out.push('-');
        }
        for digit in [byte >> 4, byte & 15] {
            out.push(char::from_digit(u32::from(digit), 16)?);
        }
    }
    Some(out)
}
/// `money` in the server's default locale: `-$1,234.50`.
fn money_text(cents: i64) -> String {
    let (units, cents_left) = (cents.unsigned_abs() / 100, cents.unsigned_abs() % 100);
    let digits = units.to_string();
    let mut out = String::from(if cents < 0 { "-$" } else { "$" });
    for (i, digit) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(digit);
    }
    out + &format!(".{cents_left:02}")
}

// ── PostgreSQL: the values of a statement ────────────────────────────────────

pub use tokio_postgres::types::{Format as PgFormat, Type as PgType};
pub type PgOut = tokio_postgres::types::private::BytesMut;
pub type PgWritten = Result<IsNull, Box<dyn std::error::Error + Sync + Send>>;

/// A value, written for the type the server gave its parameter.
///
/// A value of another kind than the parameter's type is sent as text, which the server converts as it would a literal:
/// a text for a `uuid`, a `numeric`, a `jsonb` or a `timestamptz`, read in the session's time zone.
struct PgBound<'a>(&'a dyn Param);
impl std::fmt::Debug for PgBound<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}", self.0.to_value())
    }
}
impl ToSql for PgBound<'_> {
    fn to_sql(&self, ty: &PgType, out: &mut PgOut) -> PgWritten {
        self.0.postgres(ty, out)
    }
    fn accepts(_: &PgType) -> bool {
        true // `to_sql` fails where a value does not fit
    }
    fn encode_format(&self, ty: &PgType) -> PgFormat {
        self.0.postgres_format(ty)
    }
    tokio_postgres::types::to_sql_checked!();
}
/// An element of an array in the binary form.
struct PgElement<'a, T>(&'a T);
impl<T> std::fmt::Debug for PgElement<'_, T> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("array element")
    }
}
impl<T: Param> ToSql for PgElement<'_, T> {
    fn to_sql(&self, ty: &PgType, out: &mut PgOut) -> PgWritten {
        self.0.postgres(ty, out)
    }
    fn accepts(_: &PgType) -> bool {
        true
    }
    tokio_postgres::types::to_sql_checked!();
}

fn binary_if(binary: bool) -> PgFormat {
    if binary {
        PgFormat::Binary
    } else {
        PgFormat::Text
    }
}
pub(crate) fn text_format(ty: &PgType) -> PgFormat {
    binary_if(matches!(*ty, PgType::TEXT | PgType::VARCHAR)) // where the two are the same; only an array tells them apart
}
pub(crate) fn int_format(ty: &PgType) -> PgFormat {
    binary_if(matches!(
        *ty,
        PgType::INT2 | PgType::INT4 | PgType::INT8 | PgType::FLOAT4 | PgType::FLOAT8
    ))
}
pub(crate) fn float_format(ty: &PgType) -> PgFormat {
    int_format(ty)
}
pub(crate) fn bool_format(ty: &PgType) -> PgFormat {
    binary_if(*ty == PgType::BOOL)
}
pub(crate) fn list_format<T: Param>(list: &[T], ty: &PgType) -> PgFormat {
    let Kind::Array(member) = ty.kind() else {
        return PgFormat::Text;
    };
    binary_if(
        list.iter()
            .all(|v| matches!(v.postgres_format(member), PgFormat::Binary)),
    )
}

pub(crate) fn write_text(v: &str, out: &mut PgOut) -> PgWritten {
    out.extend_from_slice(v.as_bytes());
    Ok(IsNull::No)
}
/// An integer that its parameter cannot hold exactly is a failure: rounded, it would name another row.
pub(crate) fn write_int(v: i64, ty: &PgType, out: &mut PgOut) -> PgWritten {
    match *ty {
        PgType::INT8 => v.to_sql(ty, out),
        PgType::INT4 => i32::try_from(v)
            .map_err(|_| inexact(v, ty))?
            .to_sql(ty, out),
        PgType::INT2 => i16::try_from(v)
            .map_err(|_| inexact(v, ty))?
            .to_sql(ty, out),
        PgType::FLOAT8 if (v as f64) as i128 == i128::from(v) => (v as f64).to_sql(ty, out),
        PgType::FLOAT4 if (v as f32) as i128 == i128::from(v) => (v as f32).to_sql(ty, out),
        PgType::FLOAT8 | PgType::FLOAT4 => Err(inexact(v, ty)),
        _ => write_text(&v.to_string(), out),
    }
}
pub(crate) fn write_float(v: f64, ty: &PgType, out: &mut PgOut) -> PgWritten {
    match *ty {
        PgType::FLOAT8 => v.to_sql(ty, out),
        // To the nearest, as the server's own cast; what overflows or vanishes fails, as there.
        PgType::FLOAT4 => {
            let narrow = v as f32;
            if v.is_finite() && (narrow.is_infinite() || (narrow == 0.0 && v != 0.0)) {
                return Err(inexact(v, ty));
            }
            narrow.to_sql(ty, out)
        }
        PgType::INT2 | PgType::INT4 | PgType::INT8 => match i64::try_from(v as i128) {
            Ok(whole) if v.is_finite() && v.fract() == 0.0 => write_int(whole, ty, out),
            _ => Err(inexact(v, ty)),
        },
        _ => write_text(&crate::rt::pg_float_text(v), out),
    }
}
pub(crate) fn write_bool(v: bool, ty: &PgType, out: &mut PgOut) -> PgWritten {
    match *ty {
        PgType::BOOL => v.to_sql(ty, out),
        _ => write_text(if v { "true" } else { "false" }, out),
    }
}
/// An array parameter takes an array, a JSON one (`json_array_elements(?::json)`) the JSON text of the list.
pub(crate) fn write_list<T: Key>(list: &[T], ty: &PgType, out: &mut PgOut) -> PgWritten {
    if !matches!(ty.kind(), Kind::Array(_)) {
        return write_text(&crate::rt::json(list, Key::json), out);
    }
    if matches!(list_format(list, ty), PgFormat::Binary) {
        return list
            .iter()
            .map(PgElement)
            .collect::<Vec<_>>()
            .to_sql(ty, out);
    }
    let mut text = String::from("{");
    for (i, v) in list.iter().enumerate() {
        text.push_str(if i > 0 { "," } else { "" });
        if v.is_null() {
            text.push_str("NULL");
            continue;
        }
        text.push('"');
        for c in v.text().chars() {
            if matches!(c, '"' | '\\') {
                text.push('\\');
            }
            text.push(c);
        }
        text.push('"');
    }
    text.push('}');
    write_text(&text, out)
}
fn inexact(v: impl std::fmt::Display, ty: &PgType) -> Box<dyn std::error::Error + Sync + Send> {
    format!("{v} has no exact form as a {ty} parameter").into()
}

// ── MySQL: the driver ────────────────────────────────────────────────────────

pub struct MysqlDriver {
    options: MySqlConnectOptions,
    limits: Limits,
    pools: Pools<MyManager>,
}
impl MysqlDriver {
    /// Connects to `mysql://user:password@host:3306/database`. It opens one connection, so that the server has been
    /// reached when it returns.
    pub async fn connect(url: &str) -> Result<Self, SqlFailure> {
        let options = url
            .parse()
            .map_err(|e: sqlx::Error| SqlFailure::from_driver("mysql connect", e))?;
        Self::open(options, Limits::default()).await
    }
    pub async fn connect_with_config(
        config: &ResolvedConnectionConfig,
    ) -> Result<Self, SqlFailure> {
        if config.driver != ConfigDialect::Mysql {
            return Err(SqlFailure::new(format!(
                "mysql factory: config driver is {:?}, expected mysql",
                config.driver
            )));
        }
        let mut options = MySqlConnectOptions::new()
            .host(config.host.as_deref().unwrap_or("127.0.0.1"))
            .port(config.port.unwrap_or(3306));
        let given = |s: &Option<String>| s.clone().filter(|s| !s.is_empty());
        if let Some(user) = given(&config.user) {
            options = options.username(&user);
        }
        if let Some(password) = given(&config.password) {
            options = options.password(&password);
        }
        if let Some(database) = given(&config.database) {
            options = options.database(&database);
        }
        let limits = Limits::of(config);
        Self::open(
            options,
            Limits {
                max: limits.max.max(1),
                ..limits
            },
        )
        .await
    }
    async fn open(options: MySqlConnectOptions, limits: Limits) -> Result<Self, SqlFailure> {
        // The session keeps the server's own time zone and sql_mode.
        let options = options
            .timezone(None)
            .pipes_as_concat(false)
            .no_engine_substitution(false);
        let first = limits.min.clamp(1, limits.max);
        let driver = MysqlDriver {
            options,
            limits,
            pools: Pools::new(),
        };
        futures_util::future::try_join_all((0..first).map(|_| driver.get())).await?;
        Ok(driver)
    }
    pub(crate) async fn get(&self) -> Result<MyObject, SqlFailure> {
        let manager = || MyManager {
            options: self.options.clone(),
            connect_timeout: self.limits.connect_timeout,
        };
        self.pools
            .current(&self.limits, manager)?
            .get()
            .await
            .map_err(|e| SqlFailure::from_driver("mysql acquire", e))
    }
    /// Runs statements that take no values, such as the ones that make a schema.
    pub async fn exec_ddl(&self, statements: &[String]) -> Result<(), SqlFailure> {
        let mut conn = self.get().await?;
        for sql in statements {
            conn.control(sql).await?;
        }
        Ok(())
    }
    pub fn total_connections(&self) -> usize {
        self.pools.count(|s| s.size)
    }
    pub fn idle_connections(&self) -> usize {
        self.pools.count(|s| s.available)
    }
}
impl Driver for MysqlDriver {
    fn dialect(&self) -> &'static str {
        "mysql"
    }
    fn acquire(&self) -> BoxFuture<'_, Result<Box<dyn Connection>, SqlFailure>> {
        native_only("MysqlDriver")
    }
    fn native(&self) -> Option<Native<'_>> {
        Some(Native::Mysql(self))
    }
}

/// Opens the MySQL connections. A refused one is tried again, after 10 ms and then ever later, until
/// `connect_timeout`: that is how long a database takes to restart. Any other error ends the attempt.
pub(crate) struct MyManager {
    options: MySqlConnectOptions,
    connect_timeout: Option<Duration>,
}
pub(crate) type MyObject = deadpool::managed::Object<MyManager>;

/// One MySQL connection. sqlx keeps its prepared statements.
pub(crate) struct MyConn {
    raw: MySqlConnection,
    /// A call failed with another error than one the server answered: what the connection is doing is not known.
    broken: bool,
}
impl deadpool::managed::Manager for MyManager {
    type Type = MyConn;
    type Error = sqlx::Error;

    async fn create(&self) -> Result<MyConn, sqlx::Error> {
        Box::pin(self.connect()).await
    }

    async fn recycle(
        &self,
        conn: &mut MyConn,
        _: &deadpool::managed::Metrics,
    ) -> deadpool::managed::RecycleResult<sqlx::Error> {
        match conn.broken {
            true => Err(deadpool::managed::RecycleError::message(
                "a call on this connection failed",
            )),
            false => Ok(()),
        }
    }
}
impl MyManager {
    async fn connect(&self) -> Result<MyConn, sqlx::Error> {
        let longest = self.connect_timeout.map_or(Duration::MAX, |t| t / 5);
        let mut wait = Duration::from_millis(10);
        loop {
            match MySqlConnection::connect_with(&self.options).await {
                Ok(raw) => return Ok(MyConn { raw, broken: false }),
                Err(sqlx::Error::Io(e)) if e.kind() == std::io::ErrorKind::ConnectionRefused => {}
                Err(e) => return Err(e),
            }
            tokio::time::sleep(wait).await;
            wait = wait.saturating_mul(2).min(longest);
        }
    }
}

impl MyConn {
    fn fail(&mut self, what: &str, sql: &str, e: sqlx::Error) -> SqlFailure {
        self.broken |= !matches!(e, sqlx::Error::Database(_));
        SqlFailure::from_driver(&format!("mysql {what} [{sql}]"), e)
    }
    /// A statement without values, not prepared.
    async fn control(&mut self, sql: &str) -> Result<(), SqlFailure> {
        let done = sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
            .execute(&mut self.raw)
            .await;
        done.map(|_| ()).map_err(|e| self.fail("control", sql, e))
    }
    /// Whether a lock wait that timed out rolls back the whole transaction, and not the statement alone.
    pub(crate) async fn rolls_back_on_timeout(&mut self) -> bool {
        let setting = "SELECT CAST(@@innodb_rollback_on_timeout AS SIGNED)";
        let on = sqlx::query_scalar::<_, i64>(setting)
            .fetch_one(&mut self.raw)
            .await;
        on.is_ok_and(|on| on == 1)
    }
    async fn receive(&mut self, sql: &str, params: &[&dyn Param]) -> Result<MyRows, SqlFailure> {
        let text = my_statement(sql, params);
        let receive = async {
            let mut rows = Vec::new();
            let mut answer = params
                .iter()
                .fold(sqlx::query(sqlx::AssertSqlSafe(&*text)), |q, p| p.mysql(q))
                .fetch(&mut self.raw);
            while let Some(row) = answer.try_next().await? {
                rows.push(row);
                tokio::task::coop::consume_budget().await; // sqlx does not yield while rows keep coming
            }
            Ok(MyRows::new(rows))
        };
        receive.await.map_err(|e| self.fail("query", sql, e))
    }
    async fn execute(
        &mut self,
        sql: &str,
        params: &[&dyn Param],
    ) -> Result<MySqlQueryResult, sqlx::Error> {
        let text = my_statement(sql, params);
        params
            .iter()
            .fold(sqlx::query(sqlx::AssertSqlSafe(&*text)), |q, p| p.mysql(q))
            .execute(&mut self.raw)
            .await
    }

    pub(crate) async fn rows(
        &mut self,
        sql: &str,
        params: &[&dyn Param],
        in_transaction: bool,
    ) -> Result<LiveRows, SqlFailure> {
        let Some(emulated) = build_mysql_reselect(sql)? else {
            return self.receive(sql, params).await.map(LiveRows::Mysql);
        };
        // The statements that stand for one RETURNING write are one transaction.
        if in_transaction {
            return Box::pin(self.returning(&emulated, params))
                .await
                .map(LiveRows::Mysql);
        }
        self.control("BEGIN").await?;
        let rows = Box::pin(self.returning(&emulated, params)).await;
        match rows {
            Ok(_) => self.control("COMMIT").await?,
            Err(_) => drop(self.control("ROLLBACK").await), // the failure of the write is the one to report
        }
        rows.map(LiveRows::Mysql)
    }

    pub(crate) async fn run(
        &mut self,
        sql: &str,
        params: &[&dyn Param],
    ) -> Result<RunInfo, SqlFailure> {
        if params.is_empty() && (controls_session(sql) || sets_savepoint(sql)) {
            self.control(sql).await?;
            return Ok(RunInfo {
                changes: 0,
                last_insert_rowid: 0,
            });
        }
        let done = self
            .execute(sql, params)
            .await
            .map_err(|e| self.fail("exec", sql, e))?;
        Ok(RunInfo {
            changes: done.rows_affected() as i64,
            last_insert_rowid: done.last_insert_id() as i64,
        })
    }
}
/// The server keeps, for a prepared statement, the types of its first values: a float first makes it round the decimal
/// text that comes later. So the text, by which sqlx finds a statement again, says which of its values are floats.
fn my_statement<'s>(sql: &'s str, params: &[&dyn Param]) -> Cow<'s, str> {
    let floats: String = params
        .iter()
        .enumerate()
        .filter(|(_, p)| p.is_float())
        .map(|(i, _)| format!(" {i}"))
        .collect();
    if floats.is_empty() {
        return Cow::Borrowed(sql);
    }
    Cow::Owned(format!("{sql} /* floats{floats} */"))
}

// ── MySQL: the rows ──────────────────────────────────────────────────────────

pub type MyQuery<'q> = sqlx::query::Query<'q, sqlx::MySql, sqlx::mysql::MySqlArguments>;

pub struct MyRows {
    rows: Vec<MySqlRow>,
    kinds: Vec<MyKind>,
}
/// How the bytes of a column are read.
#[derive(Clone, Copy, PartialEq)]
enum MyKind {
    Int,
    Unsigned,
    Float,
    Double,
    Text,
    Date,
    /// With the number of digits of the fraction of a second.
    DateTime(usize),
    Time(usize),
    Unsupported,
}
impl MyRows {
    fn new(rows: Vec<MySqlRow>) -> MyRows {
        let kinds = rows.first().map_or_else(Vec::new, |row| {
            row.columns()
                .iter()
                .map(|c| my_kind(c.type_info()))
                .collect()
        });
        MyRows { rows, kinds }
    }
    pub(crate) fn names(&self) -> impl Iterator<Item = &str> {
        self.rows
            .iter()
            .take(1)
            .flat_map(|row| row.columns().iter().map(|c| c.name()))
    }
    pub(crate) fn len(&self) -> usize {
        self.rows.len()
    }
    pub(crate) fn iter(&self) -> impl Iterator<Item = MyRow<'_>> {
        self.rows.iter().map(|row| MyRow {
            row,
            kinds: &self.kinds,
        })
    }
}
fn my_kind(ty: &sqlx::mysql::MySqlTypeInfo) -> MyKind {
    match ty.name() {
        "BOOLEAN" | "TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "BIGINT" => MyKind::Int,
        name if name.ends_with("UNSIGNED") || name == "YEAR" => MyKind::Unsigned,
        "FLOAT" => MyKind::Float,
        "DOUBLE" => MyKind::Double,
        "DECIMAL" | "JSON" => MyKind::Text,
        "DATE" => MyKind::Date,
        "DATETIME" | "TIMESTAMP" => MyKind::DateTime(fraction_digits(ty, "0000-00-00 00:00:00")),
        "TIME" => MyKind::Time(fraction_digits(ty, "-838:59:59")),
        _ if <String as sqlx::Type<sqlx::MySql>>::compatible(ty) => MyKind::Text,
        _ => MyKind::Unsupported, // BLOB, BINARY, BIT, GEOMETRY
    }
}
/// The digits a column declares for the fraction of a second, from its display width: `DATETIME(6)` is 7 wider than
/// `DATETIME`. sqlx keeps the width but shows it only in the `Debug` form; without it the digits read as none.
fn fraction_digits(ty: &sqlx::mysql::MySqlTypeInfo, without: &str) -> usize {
    let shown = format!("{ty:?}");
    let width = shown
        .split_once("max_size: Some(")
        .and_then(|(_, rest)| rest.split_once(')')?.0.parse::<usize>().ok());
    width.unwrap_or(0).saturating_sub(without.len() + 1)
}
#[derive(Clone, Copy)]
pub(crate) struct MyRow<'a> {
    row: &'a MySqlRow,
    kinds: &'a [MyKind],
}
impl<'a> MyRow<'a> {
    #[inline]
    fn read<T>(&self, i: usize, read: impl FnOnce(MyKind, &'a [u8]) -> Option<T>) -> Read<T> {
        let Some(kind) = self.kinds.get(i) else {
            return Read::Other;
        };
        match self.row.try_get_unchecked::<Option<&[u8]>, _>(i) {
            Ok(Some(raw)) => read(*kind, raw).map_or(Read::Other, Read::Value),
            Ok(None) => Read::Null,
            Err(_) => Read::Other,
        }
    }
    #[inline]
    pub(crate) fn int(&self, i: usize) -> Read<i64> {
        self.read(i, my_int)
    }
    #[inline]
    pub(crate) fn float(&self, i: usize) -> Read<f64> {
        self.read(i, my_float)
    }
    #[inline]
    pub(crate) fn string(&self, i: usize) -> Read<String> {
        self.read(i, my_string)
    }
    /// The cell as a wire value, whatever its type; `None` when there is no such column.
    pub(crate) fn wire(&self, i: usize) -> Result<Option<WireValue>, SqlFailure> {
        let cell = self.read(i, |kind, raw| match kind {
            MyKind::Unsigned if my_int(kind, raw).is_none() => {
                Some(WireValue::Str(little_endian(raw).to_string().into()))
            } // above an i64
            MyKind::Int | MyKind::Unsigned => my_int(kind, raw).map(WireValue::int),
            MyKind::Float | MyKind::Double => my_float(kind, raw).map(WireValue::float),
            _ => my_string(kind, raw).map(|s| WireValue::Str(s.into())),
        });
        match cell {
            Read::Value(v) => Ok(Some(v)),
            Read::Null => Ok(Some(WireValue::Null)),
            Read::Other => match self.row.columns().get(i) {
                Some(column) => {
                    let why = match self.row.try_get::<String, _>(i) {
                        Err(e) => e.to_string(),
                        Ok(_) => format!("the type {} is not supported", column.type_info().name()),
                    };
                    let name = column.name();
                    Err(SqlFailure::new(format!("mysql decode col {name}: {why}")))
                }
                None => Ok(None),
            },
        }
    }
}
fn little_endian(raw: &[u8]) -> u64 {
    raw.iter()
        .rev()
        .fold(0, |n, byte| n << 8 | u64::from(*byte))
}
fn my_int(kind: MyKind, raw: &[u8]) -> Option<i64> {
    let n = little_endian(raw);
    match kind {
        MyKind::Int => {
            let unused = 64 - 8 * raw.len().clamp(1, 8);
            Some((n << unused) as i64 >> unused) // extends the sign
        }
        MyKind::Unsigned => i64::try_from(n).ok(),
        _ => None,
    }
}
fn my_float(kind: MyKind, raw: &[u8]) -> Option<f64> {
    match kind {
        MyKind::Float => raw.try_into().ok().map(f32::from_le_bytes).map(widen),
        MyKind::Double => raw.try_into().ok().map(f64::from_le_bytes),
        _ => None,
    }
}
fn my_string(kind: MyKind, raw: &[u8]) -> Option<String> {
    match kind {
        MyKind::Text => utf8(raw),
        MyKind::Date => temporal::my_datetime(raw, true, 0),
        MyKind::DateTime(digits) => temporal::my_datetime(raw, false, digits),
        MyKind::Time(digits) => temporal::my_time(raw, digits),
        _ => None,
    }
}

// ── MySQL: RETURNING ─────────────────────────────────────────────────────────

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
        Some(n) if recovered as i64 != n => Err(SqlFailure::new(format!(
            "scp write(mysql): the write wrote {n} row(s) but its RETURNING recovery found {recovered} — refusing to return rows it cannot attribute to this write ('{write_sql}')"
        ))),
        _ => Ok(()),
    }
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
        return Err(SqlFailure::new(format!(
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
    let json_select = |keys: &[String],
                       what: &str|
     -> Result<(String, Vec<ReselectBind>), SqlFailure> {
        let Some((source, read_of)) = batch_reads(&write_sql, &insert_cols) else {
            return Err(SqlFailure::new(format!(
                "scp write(mysql): cannot parse the JSON_TABLE source of '{write_sql}'"
            )));
        };
        let mut reads: Vec<&str> = Vec::with_capacity(keys.len());
        for k in keys {
            let Some((_, read)) = read_of.iter().find(|(c, _)| c == k) else {
                return Err(SqlFailure::new(format!(
                    "scp write(mysql): {what} column '{k}' has no read expression in '{write_sql}', so its rows cannot be matched the way it wrote them"
                )));
            };
            reads.push(read);
        }
        Ok((
            format!(
                "SELECT {cols} FROM {table} WHERE ({}) IN (SELECT {} FROM {source}){order_by}",
                keys.join(", "),
                reads.join(", ")
            ),
            vec![ReselectBind::JsonParam],
        ))
    };
    // Recover a VALUES INSERT's rows by EVERY key column of EVERY row, each bound from its own param —
    // row r's column c (its INSERT column position) is param r * ncols + c ([`values_rows`]). Keying a
    // multi-row INSERT by its first row alone would drop the rest.
    let keyed_by_insert_params = |keys: &[String],
                                  what: &str|
     -> Result<(String, Vec<ReselectBind>), SqlFailure> {
        let mut positions: Vec<usize> = Vec::new();
        for k in keys {
            let Some(idx) = insert_cols.iter().position(|c| c == k) else {
                return Err(SqlFailure::new(format!(
                    "scp write(mysql): {what} column '{k}' is not among the INSERT columns of '{write_sql}'"
                )));
            };
            positions.push(idx);
        }
        let ncols = insert_cols.len();
        let Some(rows) = values_rows(&write_sql, ncols) else {
            return Err(SqlFailure::new(format!(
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
        ))
    };
    let after = |write_sql: String,
                 (select_sql, binds): (String, Vec<ReselectBind>),
                 written: Option<WrittenRows>| {
        Ok(Some(MysqlReselect {
            write_sql,
            select_sql,
            binds,
            written,
            duplicate_is_skip,
            ..MysqlReselect::default()
        }))
    };
    let upsert = wl.contains("on duplicate key update");
    if duplicate_is_skip && is_batch {
        return Err(SqlFailure::new(format!(
            "scp write(mysql): a batch insert-or-ignore…RETURNING is an INSERT IGNORE, not an ON DUPLICATE KEY UPDATE ('{write_sql}')"
        )));
    }

    // upsert / upsertMany — recover by EVERY column of the CONFLICT key. MySQL does not report which
    // row an ON DUPLICATE KEY UPDATE touched, so the AUTO_INCREMENT range is wrong once a row was updated.
    if is_insert && upsert {
        if conflict_cols.is_empty() {
            return Err(SqlFailure::new(format!(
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
            return Err(SqlFailure::new(format!(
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
            return Err(SqlFailure::new(format!(
                "scp write(mysql): cannot parse the batch JOIN key of '{write_sql}'"
            )));
        };
        let plan = json_select(&keys, "JOIN key")?;
        return after(write_sql, plan, None);
    }

    // update / delete — the rows the write's OWN WHERE predicate names, bound from the write's own
    // params. The DELETE re-selects BEFORE it, since afterwards there is nothing left to describe.
    let Some(wpos) = wl.rfind(" where ") else {
        return Err(SqlFailure::new(format!(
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
        return Err(SqlFailure::new(format!(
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

/// A key that was read, as a value of the next statement.
fn bound_again(key: &WireValue) -> Value {
    match key {
        WireValue::Str(s) => Value::Str(s.to_string()),
        WireValue::Int(i) => Value::Int(*i),
        WireValue::Float(f) => Value::Float(*f),
        WireValue::Bool(b) => Value::Bool(*b),
        // A column holds one value, never a record or a list.
        WireValue::Null | WireValue::Row(_) | WireValue::List(_) => Value::Null,
    }
}
impl MyConn {
    /// The statements that stand for a write with RETURNING, on this connection and in one transaction.
    async fn returning(
        &mut self,
        rs: &MysqlReselect,
        params: &[&dyn Param],
    ) -> Result<MyRows, SqlFailure> {
        let given = |i: usize| {
            params.get(i).copied().ok_or_else(|| {
                SqlFailure::new(format!(
                    "mysql re-select: bind param {i} out of range for [{}]",
                    rs.select_sql
                ))
            })
        };
        let bound = |binds: &[ReselectBind]| -> Result<Vec<&dyn Param>, SqlFailure> {
            binds
                .iter()
                .map(|b| match b {
                    ReselectBind::JsonParam => given(0),
                    ReselectBind::Param(i) => given(*i),
                    _ => Err(SqlFailure::new(
                        "mysql re-select: no row has been inserted yet",
                    )),
                })
                .collect()
        };
        // The rows of a DELETE are gone once it has run: they are read, and locked, before it.
        if rs.before {
            let rows = self.receive(&rs.select_sql, &bound(&rs.binds)?).await?;
            let deleted = self
                .execute(&rs.write_sql, params)
                .await
                .map_err(|e| self.fail("write", &rs.write_sql, e))?;
            check_recovered(
                rows.len(),
                written_row_count(rs.written, deleted.rows_affected() as i64),
                &rs.write_sql,
            )?;
            return Ok(rows);
        }
        // Those of an UPDATE are found by their keys, locked before it: its WHERE may not match them any more after it.
        if !rs.lock_sql.is_empty() {
            let keys = self.receive(&rs.lock_sql, &bound(&rs.lock_binds)?).await?;
            self.execute(&rs.write_sql, params)
                .await
                .map_err(|e| self.fail("write", &rs.write_sql, e))?;
            if keys.len() == 0 {
                return Ok(keys);
            }
            let mut values = Vec::with_capacity(keys.len() * rs.key_cols.len());
            for key in keys.iter() {
                for i in 0..rs.key_cols.len() {
                    values.push(bound_again(&key.wire(i)?.unwrap_or(WireValue::Null)));
                }
            }
            let values: Vec<&dyn Param> = values.iter().map(|v| v as &dyn Param).collect();
            let rows = self
                .receive(&keyed_select_sql(rs, keys.len()), &values)
                .await?;
            check_recovered(rows.len(), Some(keys.len() as i64), &rs.write_sql)?;
            return Ok(rows);
        }
        if !rs.anchor_sql.is_empty() {
            self.receive(&rs.anchor_sql, &[]).await?;
        }
        let done = match self.execute(&rs.write_sql, params).await {
            Ok(done) => done,
            // An insert-or-ignore met the row it leaves alone, and wrote nothing.
            Err(sqlx::Error::Database(e))
                if rs.duplicate_is_skip
                    && e.try_downcast_ref::<MySqlDatabaseError>()
                        .is_some_and(|e| e.number() == MYSQL_ER_DUP_ENTRY) =>
            {
                return Ok(MyRows::new(Vec::new()));
            }
            Err(e) => return Err(self.fail("write", &rs.write_sql, e)),
        };
        let (first, affected) = (done.last_insert_id() as i64, done.rows_affected() as i64);
        let written = written_row_count(rs.written, affected);
        if written == Some(0) {
            return Ok(MyRows::new(Vec::new()));
        }
        let end = first + affected;
        let mut binds: Vec<&dyn Param> = Vec::with_capacity(rs.binds.len());
        for b in &rs.binds {
            binds.push(match b {
                ReselectBind::LastId => &first,
                ReselectBind::HighId => &end,
                ReselectBind::JsonParam => given(0)?,
                ReselectBind::Param(i) => given(*i)?,
            });
        }
        let rows = self.receive(&rs.select_sql, &binds).await?;
        check_recovered(rows.len(), written, &rs.write_sql)?;
        Ok(rows)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
                .map(|b| {
                    if let ReselectBind::Param(i) = b {
                        *i
                    } else {
                        panic!("{text}: not a param bind")
                    }
                })
                .collect();
            assert_eq!(bound, (1..=count).collect::<Vec<_>>(), "{text}");
        }
    }

    /// What is sent for `v` as a parameter of type `ty`: the format and the bytes, `None` for NULL.
    fn sent(v: &dyn Param, ty: &PgType) -> Result<(char, Option<Vec<u8>>), String> {
        let (mut out, bound) = (PgOut::new(), PgBound(v));
        let format = if matches!(bound.encode_format(ty), PgFormat::Binary) {
            'b'
        } else {
            't'
        };
        match bound.to_sql_checked(ty, &mut out) {
            Ok(IsNull::Yes) => Ok((format, None)),
            Ok(IsNull::No) => Ok((format, Some(out.to_vec()))),
            Err(e) => Err(e.to_string()),
        }
    }
    /// The binary form, read back as the server reads it.
    fn binary<T: for<'a> FromSql<'a>>(v: impl Param, ty: PgType) -> T {
        let (format, bytes) = sent(&v, &ty).unwrap();
        assert_eq!(format, 'b');
        T::from_sql(&ty, &bytes.unwrap()).unwrap()
    }
    fn text(v: impl Param, ty: PgType) -> String {
        let (format, bytes) = sent(&v, &ty).unwrap();
        assert_eq!(format, 't', "{ty}");
        String::from_utf8(bytes.unwrap()).unwrap()
    }

    /// #349: a number the parameter's type cannot hold exactly fails. Narrowed, 4294967298 would hit row 2.
    #[test]
    fn a_number_that_does_not_fit_fails() {
        for (n, ty) in [
            (4_294_967_298, PgType::INT4),
            (-2_147_483_649, PgType::INT4),
            (70_000, PgType::INT2),
            ((1 << 53) + 1, PgType::FLOAT8),
            ((1 << 24) + 1, PgType::FLOAT4),
            (i64::MAX, PgType::FLOAT8),
        ] {
            assert!(sent(&n, &ty).is_err(), "{n} as {ty}");
        }
        for (f, ty) in [
            (1.5, PgType::INT8),
            (f64::NAN, PgType::INT4),
            (f64::INFINITY, PgType::INT8),
            (9_223_372_036_854_775_808.0, PgType::INT8),
            (3_000_000_000.0, PgType::INT4),
            (1e300, PgType::FLOAT4),
            (1e-300, PgType::FLOAT4),
        ] {
            assert!(sent(&f, &ty).is_err(), "{f} as {ty}");
        }
        assert!(sent(&vec![4_294_967_297], &PgType::INT4_ARRAY).is_err());
    }

    #[test]
    fn a_number_that_fits_is_that_number() {
        assert_eq!(binary::<i16>(-32_768, PgType::INT2), -32_768);
        assert_eq!(binary::<i32>(2, PgType::INT4), 2);
        assert_eq!(binary::<i64>(i64::MAX, PgType::INT8), i64::MAX);
        assert_eq!(
            binary::<f64>(1 << 53, PgType::FLOAT8),
            9_007_199_254_740_992.0
        );
        assert_eq!(binary::<f32>(-7, PgType::FLOAT4), -7.0);
        assert_eq!(binary::<i64>(1.0, PgType::INT8), 1);
        assert_eq!(binary::<i32>(-3.0, PgType::INT4), -3);
        assert_eq!(binary::<f64>(0.1, PgType::FLOAT8), 0.1);
        assert_eq!(binary::<f32>(0.5, PgType::FLOAT4), 0.5);
        assert!(binary::<f64>(f64::NAN, PgType::FLOAT8).is_nan());
        assert!(binary::<bool>(true, PgType::BOOL));
        assert_eq!(binary::<Vec<i32>>(vec![1, 2], PgType::INT4_ARRAY), [1, 2]);
        assert_eq!(
            binary::<Vec<i64>>(vec![i64::MIN], PgType::INT8_ARRAY),
            [i64::MIN]
        );
        assert_eq!(
            binary::<Vec<i32>>(Vec::<i64>::new(), PgType::INT4_ARRAY),
            Vec::<i32>::new()
        );
        assert_eq!(
            binary::<Vec<String>>(vec!["x".to_string()], PgType::TEXT_ARRAY),
            ["x"]
        );
    }

    /// What has no exact binary form here goes as text, which the server converts as a literal.
    #[test]
    fn other_types_get_the_text() {
        for ty in [
            PgType::NUMERIC,
            PgType::UUID,
            PgType::JSONB,
            PgType::TIMESTAMPTZ,
            PgType::TIME,
            PgType::MONEY,
            PgType::INT4,
        ] {
            assert_eq!(text("a\"b".to_string(), ty), "a\"b");
        }
        assert_eq!(text(i64::MIN, PgType::NUMERIC), "-9223372036854775808");
        assert_eq!(text(12.5, PgType::NUMERIC), "12.5");
        assert_eq!(text(f64::NEG_INFINITY, PgType::NUMERIC), "-Infinity");
        assert_eq!(text(-42, PgType::TEXT), "-42");
        assert_eq!(text(true, PgType::TEXT), "true");
        assert_eq!(
            text(vec![1.25, 2.0], PgType::NUMERIC_ARRAY),
            r#"{"1.25","2"}"#
        );
        assert_eq!(
            text(
                vec!["a\"\\".to_string(), "NULL".to_string()],
                PgType::UUID_ARRAY
            ),
            r#"{"a\"\\","NULL"}"#
        );
        // `json_array_elements(?::json)`: the list is one JSON text, an empty one too.
        assert_eq!(text(vec![1, 2], PgType::JSON), "[1,2]");
        assert_eq!(text([1, 2], PgType::JSON), "[1,2]");
        assert_eq!(text(Vec::<i64>::new(), PgType::JSON), "[]");
        assert_eq!(
            text(
                vec![(1i64, "a".to_string()), (2, "b".to_string())],
                PgType::JSON
            ),
            r#"[[1,"a"],[2,"b"]]"#
        );
        assert_eq!(
            text(vec![(1i64, 2.5, true, "c".to_string())], PgType::JSON),
            r#"[[1,2.5,true,"c"]]"#
        );
    }

    #[test]
    fn a_list_may_hold_nulls() {
        let ids = vec![Some(1i64), None];
        assert_eq!(
            binary::<Vec<Option<i64>>>(ids.clone(), PgType::INT8_ARRAY),
            ids
        );
        assert_eq!(
            sent(&[Some(1i64), None], &PgType::INT8_ARRAY),
            sent(&ids, &PgType::INT8_ARRAY)
        );
        let names = vec![Some("NULL".to_string()), None];
        assert_eq!(
            binary::<Vec<Option<String>>>(names.clone(), PgType::TEXT_ARRAY),
            names
        );
        assert_eq!(
            text(
                vec![Some("1.5".to_string()), None, Some("a\"b".into())],
                PgType::NUMERIC_ARRAY
            ),
            r#"{"1.5",NULL,"a\"b"}"#
        );
        assert_eq!(
            text(vec![Some(true), None], PgType::NUMERIC_ARRAY),
            r#"{"true",NULL}"#
        );
        assert_eq!(
            text([Some("1.5"), None, Some("a\"b")], PgType::NUMERIC_ARRAY),
            r#"{"1.5",NULL,"a\"b"}"#
        );
        assert_eq!(text("live", PgType::JSONB), "live");
    }

    #[test]
    fn a_null_fits_every_type() {
        for ty in [PgType::INT4, PgType::BYTEA, PgType::JSONB] {
            assert_eq!(sent(&None::<i64>, &ty).unwrap().1, None);
            assert_eq!(sent(&Value::Null, &ty).unwrap().1, None);
        }
    }

    #[test]
    fn a_value_of_a_statement_of_your_own_is_sent_as_its_type() {
        assert_eq!(
            sent(&Value::Int(2), &PgType::INT4),
            sent(&2i64, &PgType::INT4)
        );
        assert_eq!(
            sent(&Value::Str("x".into()), &PgType::UUID),
            sent(&"x".to_string(), &PgType::UUID)
        );
        let list = Value::Arr(vec![Value::Int(1), Value::Int(2)]);
        assert_eq!(
            sent(&list, &PgType::INT4_ARRAY),
            sent(&vec![1i64, 2], &PgType::INT4_ARRAY)
        );
        let mixed = Value::Arr(vec![Value::Int(1), Value::Str("b".into())]);
        assert_eq!(
            sent(&mixed, &PgType::TEXT_ARRAY).unwrap().1.unwrap(),
            br#"{"1","b"}"#
        );
        assert_eq!(
            sent(&mixed, &PgType::JSON).unwrap().1.unwrap(),
            br#"[1,"b"]"#
        );
    }

    #[test]
    fn texts_of_the_binary_forms() {
        let numeric = |groups: &[u16], weight: i16, sign: u16, scale: u16| {
            let head = [groups.len() as u16, weight as u16, sign, scale];
            numeric_text(
                &head
                    .iter()
                    .chain(groups)
                    .flat_map(|v| v.to_be_bytes())
                    .collect::<Vec<_>>(),
            )
        };
        assert_eq!(numeric(&[500], 0, 0, 2).unwrap(), "500.00");
        assert_eq!(
            numeric(&[1, 2345, 6700], 1, 0x4000, 2).unwrap(),
            "-12345.67"
        );
        assert_eq!(numeric(&[5], -2, 0, 8).unwrap(), "0.00000005");
        assert_eq!(numeric(&[1], 2, 0, 0).unwrap(), "100000000");
        assert_eq!(numeric(&[], 0, 0xC000, 0).unwrap(), "NaN");
        assert_eq!(numeric_text(&[0, 1]), None);
        assert_eq!(
            uuid_text(&[
                0x6b, 0xa7, 0xb8, 0x10, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0, 0xc0, 0x4f, 0xd4,
                0x30, 0xc8
            ])
            .unwrap(),
            "6ba7b810-9dad-11d1-80b4-00c04fd430c8"
        );
        assert_eq!(
            (money_text(123_450), money_text(-5), money_text(100_000_000)),
            ("$1,234.50".into(), "-$0.05".into(), "$1,000,000.00".into())
        );
        assert_eq!((widen(1.1), widen(16_777_216.0)), (1.1, 16_777_216.0));
    }

    #[test]
    fn mysql_integers_keep_their_sign() {
        assert_eq!(my_int(MyKind::Int, &[0xFF]), Some(-1));
        assert_eq!(my_int(MyKind::Int, &i64::MIN.to_le_bytes()), Some(i64::MIN));
        assert_eq!(my_int(MyKind::Unsigned, &[0xFF]), Some(255));
        assert_eq!(my_int(MyKind::Unsigned, &u64::MAX.to_le_bytes()), None);
    }

    /// The statement names its floats, so that the server does not reuse the types it first saw.
    #[test]
    fn a_mysql_statement_with_a_float_is_another_statement() {
        assert_eq!(
            my_statement("SELECT ?, ?", &[&1i64, &"x".to_string()]),
            "SELECT ?, ?"
        );
        assert_eq!(
            my_statement("SELECT ?, ?", &[&1i64, &1.5]),
            "SELECT ?, ? /* floats 1 */"
        );
    }

    #[test]
    fn the_session_is_controlled_by_its_first_word() {
        for sql in [
            "BEGIN",
            "commit",
            " ROLLBACK",
            "SET x = 1",
            "START TRANSACTION",
            "RESET ALL",
        ] {
            assert!(controls_session(sql), "{sql}");
        }
        for sql in ["SELECT 1", "SETVAL", "INSERT INTO t VALUES (1)", ""] {
            assert!(!controls_session(sql), "{sql}");
        }
        for sql in ["SAVEPOINT s", "savepoint s ;\n", "RELEASE SAVEPOINT s"] {
            assert!(sets_savepoint(sql), "{sql}");
        }
        for sql in [
            "SAVEPOINT s; SELECT 1",
            "SAVEPOINT s;;",
            "ROLLBACK TO SAVEPOINT s",
        ] {
            assert!(!sets_savepoint(sql), "{sql}");
        }
    }
}
