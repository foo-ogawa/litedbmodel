//! Where the connections come from, and one borrowed connection.
//!
//! A [`Driver`] hands out connections and knows nothing of statements or transactions. A [`Lease`] is one borrowed
//! connection: it runs one statement at a time, and decides, when it is dropped, whether the connection goes back to
//! its pool.

use crate::connection_routing::{
    session_reset_statements, session_statements, ResolvedConnectionConfig,
};
use crate::errors::SqlFailure;
#[cfg(feature = "livedb")]
use crate::livedb::{LiveRows, MyObject, MysqlDriver, PgObject, PostgresDriver};
use crate::rt::Param;
use crate::wire::{WireRow, WireValue};
use behavior_contracts::Value;
use rusqlite::types::ValueRef;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use tokio::sync::{Mutex, OwnedMutexGuard};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// What a statement that returns no rows did. `last_insert_rowid` is 0 on PostgreSQL, which has none.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunInfo {
    pub changes: i64,
    pub last_insert_rowid: i64,
}

/// A source of connections. Implement it, with [`Connection`], to run generated code on a client of your own.
pub trait Driver: Send + Sync {
    /// `postgres`, `mysql` or `sqlite`.
    fn dialect(&self) -> &'static str {
        "sqlite"
    }
    /// Borrows one connection, for one statement or one transaction.
    fn acquire(&self) -> BoxFuture<'_, Result<Box<dyn Connection>, SqlFailure>>;
    /// The drivers of this crate are used through this instead of [`Driver::acquire`]: their rows are read in the form
    /// the database client returns.
    #[doc(hidden)]
    fn native(&self) -> Option<Native<'_>> {
        None
    }
}

/// One borrowed connection. Dropping it gives it back; [`Connection::discard`] closes it instead.
pub trait Connection: Send {
    fn execute<'a>(
        &'a mut self,
        sql: &'a str,
        params: &'a [Value],
    ) -> BoxFuture<'a, Result<Vec<WireValue>, SqlFailure>>;
    fn run<'a>(
        &'a mut self,
        sql: &'a str,
        params: &'a [Value],
    ) -> BoxFuture<'a, Result<RunInfo, SqlFailure>>;
    /// The connection was given up half way: a statement may still run on it, or a transaction be open.
    fn discard(self: Box<Self>);
}

#[doc(hidden)]
pub enum Native<'a> {
    Sqlite(&'a SqliteDriver),
    #[cfg(feature = "livedb")]
    Postgres(&'a PostgresDriver),
    #[cfg(feature = "livedb")]
    Mysql(&'a MysqlDriver),
    Configured(&'a ConfiguredDriver),
}

// ── One borrowed connection ──────────────────────────────────────────────────

enum Conn {
    Sqlite(OwnedMutexGuard<rusqlite::Connection>),
    #[cfg(feature = "livedb")]
    Postgres(PgObject),
    #[cfg(feature = "livedb")]
    Mysql(MyObject),
    Custom(Box<dyn Connection>),
}

/// A borrowed connection, and whether it may go back.
///
/// A future can be dropped at any `.await`. A connection dropped while a statement runs (`busy`), inside a transaction
/// (`pinned`), or before its session settings are put back (`session`) is closed: nobody else gets it in that state,
/// and the server rolls back what was open on it.
pub(crate) struct Lease {
    conn: Option<Conn>, // None only while it is dropped
    busy: bool,
    pinned: bool,
    session: Option<Arc<Session>>,
}

/// The rows of a statement, in the form its client returned them.
pub(crate) enum Rows {
    #[cfg(feature = "livedb")]
    Live(LiveRows),
    Wire(Vec<WireValue>),
}
impl Rows {
    pub(crate) fn into_wire(self) -> Result<Vec<WireValue>, SqlFailure> {
        match self {
            #[cfg(feature = "livedb")]
            Rows::Live(rows) => rows.into_wire(),
            Rows::Wire(rows) => Ok(rows),
        }
    }
}

/// The statements that set a connection up when it is borrowed, and those that undo them before it goes back.
struct Session {
    setup: Vec<String>,
    reset: Vec<String>,
}

impl Lease {
    pub(crate) async fn open(driver: &dyn Driver) -> Result<Lease, SqlFailure> {
        let (mut driver, mut native, mut session) = (driver, driver.native(), None);
        if let Some(Native::Configured(c)) = native {
            (driver, native, session) = (&*c.inner, c.inner.native(), Some(&c.session));
        }
        let conn = match native {
            Some(Native::Sqlite(d)) => Conn::Sqlite(match d.conn.clone().try_lock_owned() {
                Ok(free) => free,
                Err(_) => d.conn.clone().lock_owned().await,
            }),
            #[cfg(feature = "livedb")]
            Some(Native::Postgres(d)) => Conn::Postgres(d.get().await?),
            #[cfg(feature = "livedb")]
            Some(Native::Mysql(d)) => Conn::Mysql(d.get().await?),
            _ => Conn::Custom(driver.acquire().await?),
        };
        let mut lease = Lease {
            conn: Some(conn),
            busy: false,
            pinned: false,
            session: session.cloned(),
        };
        for sql in session.iter().flat_map(|s| &s.setup) {
            lease.run(sql, &[], false).await?;
        }
        Ok(lease)
    }

    /// Marks the connection as inside a transaction, or, once COMMIT or ROLLBACK has succeeded, as outside again.
    pub(crate) fn pin(&mut self, pinned: bool) {
        self.pinned = pinned;
    }

    /// Gives the connection back after its last statement has succeeded.
    pub(crate) async fn finish(mut self) -> Result<(), SqlFailure> {
        if let Some(session) = self.session.clone() {
            for sql in &session.reset {
                self.run(sql, &[], false).await?;
            }
            self.session = None;
        }
        Ok(())
    }

    pub(crate) fn sqlite(&self) -> Option<&rusqlite::Connection> {
        match &self.conn {
            Some(Conn::Sqlite(c)) => Some(c),
            _ => None,
        }
    }

    /// Runs a BEGIN, COMMIT or ROLLBACK.
    pub(crate) async fn control(&mut self, sql: &str) -> Result<(), SqlFailure> {
        match self.sqlite() {
            Some(c) => c
                .prepare_cached(sql)
                .and_then(|mut stmt| stmt.raw_execute())
                .map(|_| ())
                .map_err(|e| SqlFailure::from_driver("", e)),
            None => self.run(sql, &[], false).await.map(|_| ()),
        }
    }

    #[cfg_attr(not(feature = "livedb"), allow(unused_variables))]
    /// Runs a statement that returns rows. The placeholders of a `generated` one are `?` on every database.
    pub(crate) async fn rows(
        &mut self,
        sql: &str,
        params: &[&dyn Param],
        generated: bool,
    ) -> Result<Rows, SqlFailure> {
        self.busy = true;
        let rows = match self.conn.as_mut() {
            // On SQLite and MySQL `?` is the native form.
            Some(Conn::Sqlite(c)) => sqlite_all(c, sql, params)
                .map(Rows::Wire)
                .map_err(|e| SqlFailure::from_driver("", e)),
            #[cfg(feature = "livedb")]
            Some(Conn::Postgres(c)) => c.rows(sql, params, generated).await.map(Rows::Live),
            #[cfg(feature = "livedb")]
            Some(Conn::Mysql(c)) => c.rows(sql, params, self.pinned).await.map(Rows::Live),
            Some(Conn::Custom(c)) => c.execute(sql, &values(params)).await.map(Rows::Wire),
            None => Err(SqlFailure::new("the connection has been released")),
        };
        self.busy = false; // the whole answer has arrived; after an error the connection takes the next statement too
        rows
    }

    #[cfg_attr(not(feature = "livedb"), allow(unused_variables))]
    /// Runs a statement that returns none; see [`Lease::rows`].
    pub(crate) async fn run(
        &mut self,
        sql: &str,
        params: &[&dyn Param],
        generated: bool,
    ) -> Result<RunInfo, SqlFailure> {
        self.busy = true;
        let info = match self.conn.as_mut() {
            Some(Conn::Sqlite(c)) => {
                sqlite_run(c, sql, params).map_err(|e| SqlFailure::from_driver("", e))
            }
            #[cfg(feature = "livedb")]
            Some(Conn::Postgres(c)) => c.run(sql, params, generated).await,
            #[cfg(feature = "livedb")]
            Some(Conn::Mysql(c)) => c.run(sql, params).await,
            Some(Conn::Custom(c)) => c.run(sql, &values(params)).await,
            None => Err(SqlFailure::new("the connection has been released")),
        };
        self.busy = false;
        info
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let clean = !self.busy && !self.pinned && self.session.is_none();
        match self.conn.take() {
            // Closing an in-memory database would lose it: only the transaction is undone.
            Some(Conn::Sqlite(c)) if self.pinned => drop(c.execute_batch("ROLLBACK")),
            #[cfg(feature = "livedb")]
            Some(Conn::Postgres(c)) if !clean => drop(PgObject::take(c)), // taken out of the pool, then closed
            #[cfg(feature = "livedb")]
            Some(Conn::Mysql(c)) if !clean => drop(MyObject::take(c)),
            Some(Conn::Custom(c)) if !clean => c.discard(),
            other => drop(other),
        }
    }
}

pub(crate) fn values(params: &[&dyn Param]) -> Vec<Value> {
    params.iter().map(|p| p.to_value()).collect()
}

// ── Session settings (statement_timeout, search_path, charset) ───────────────

/// A driver that sets every connection up when it is borrowed, and undoes that before it goes back.
pub struct ConfiguredDriver {
    inner: Arc<dyn Driver>,
    session: Arc<Session>,
}
impl ConfiguredDriver {
    pub fn new(inner: Arc<dyn Driver>, config: &ResolvedConnectionConfig) -> Self {
        let session = Session {
            setup: session_statements(config),
            reset: session_reset_statements(config),
        };
        ConfiguredDriver {
            inner,
            session: Arc::new(session),
        }
    }
    /// The statements a borrowed connection runs first.
    pub fn session(&self) -> &[String] {
        &self.session.setup
    }
}
impl Driver for ConfiguredDriver {
    fn dialect(&self) -> &'static str {
        self.inner.dialect()
    }
    fn acquire(&self) -> BoxFuture<'_, Result<Box<dyn Connection>, SqlFailure>> {
        self.inner.acquire()
    }
    fn native(&self) -> Option<Native<'_>> {
        Some(Native::Configured(self))
    }
}

// ── SQLite ───────────────────────────────────────────────────────────────────

/// One SQLite connection. A statement runs in the calling task, on its thread: other tasks of that thread wait for it.
pub struct SqliteDriver {
    conn: Arc<Mutex<rusqlite::Connection>>,
}
const SQLITE_STATEMENTS: usize = 128;
impl SqliteDriver {
    pub fn open(path: &str) -> Result<Self, SqlFailure> {
        rusqlite::Connection::open(path)
            .and_then(Self::configured)
            .map_err(|e| SqlFailure::from_driver("", e))
    }
    /// A database in memory, after the statements of `schema`.
    pub fn in_memory(schema: &[String]) -> Result<Self, SqlFailure> {
        let open = || {
            let conn = rusqlite::Connection::open_in_memory()?;
            schema.iter().try_for_each(|sql| conn.execute_batch(sql))?;
            Self::configured(conn)
        };
        open().map_err(|e| SqlFailure::from_driver("", e))
    }
    fn configured(conn: rusqlite::Connection) -> rusqlite::Result<Self> {
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        conn.set_prepared_statement_cache_capacity(SQLITE_STATEMENTS);
        Ok(SqliteDriver {
            conn: Arc::new(Mutex::new(conn)),
        })
    }
}
impl Driver for SqliteDriver {
    fn acquire(&self) -> BoxFuture<'_, Result<Box<dyn Connection>, SqlFailure>> {
        native_only("SqliteDriver")
    }
    fn native(&self) -> Option<Native<'_>> {
        Some(Native::Sqlite(self))
    }
}
pub(crate) fn native_only(
    driver: &'static str,
) -> BoxFuture<'static, Result<Box<dyn Connection>, SqlFailure>> {
    Box::pin(async move {
        Err(SqlFailure::new(format!(
            "{driver} lends its connections to this crate only"
        )))
    })
}

pub(crate) fn sqlite_wire(cell: ValueRef<'_>) -> WireValue {
    match cell {
        ValueRef::Null => WireValue::Null,
        ValueRef::Integer(i) => WireValue::int(i),
        ValueRef::Real(f) => WireValue::float(f),
        ValueRef::Text(b) | ValueRef::Blob(b) => {
            WireValue::Str(String::from_utf8_lossy(b).into_owned().into())
        }
    }
}
fn sqlite_all(
    c: &rusqlite::Connection,
    sql: &str,
    params: &[&dyn Param],
) -> rusqlite::Result<Vec<WireValue>> {
    let mut stmt = c.prepare_cached(sql)?;
    crate::rt::bind(&mut stmt, params)?;
    let names: Vec<&'static str> = stmt.column_names().map(intern_wire_key).collect();
    let mut rows = stmt.raw_query();
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let cells = names
            .iter()
            .enumerate()
            .map(|(i, name)| Ok(((*name).into(), sqlite_wire(row.get_ref(i)?))));
        out.push(WireValue::Row(WireRow {
            entries: cells.collect::<rusqlite::Result<_>>()?,
        }));
    }
    Ok(out)
}
pub(crate) fn sqlite_run(
    c: &rusqlite::Connection,
    sql: &str,
    params: &[&dyn Param],
) -> rusqlite::Result<RunInfo> {
    let mut stmt = c.prepare_cached(sql)?;
    crate::rt::bind(&mut stmt, params)?;
    let changes = stmt.raw_execute()?;
    Ok(RunInfo {
        changes: changes as i64,
        last_insert_rowid: c.last_insert_rowid(),
    })
}

/// The process-wide copy of a column name. A program reads a bounded set of columns, so each name is stored once and
/// every row borrows it.
pub(crate) fn intern_wire_key(name: &str) -> &'static str {
    use std::collections::HashSet;
    static NAMES: std::sync::Mutex<Option<HashSet<&'static str>>> = std::sync::Mutex::new(None);
    let mut names = NAMES.lock().unwrap_or_else(|e| e.into_inner());
    let names = names.get_or_insert_with(HashSet::new);
    if let Some(name) = names.get(name) {
        return name;
    }
    let name: &'static str = Box::leak(name.to_string().into_boxed_str());
    names.insert(name);
    name
}
