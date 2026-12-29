//! litedbmodel v2 SCP — SQL driver seam (Rust, WS7e).
//!
//! The minimal SQL-driver surface the runtime needs, mirroring the TS `SqliteDb` seam
//! (`prepare(sql).all(...) / .run(...)`) and the audited Python/PHP `Driver` seams. The conformance
//! bar executes against an in-process `rusqlite` connection ([`SqliteDriver`]) — the sanctioned
//! in-proc substitute for a docker integration DB (#34 AC).
//!
//! ## Sync seam, async pools underneath (#40)
//!
//! This [`Driver`] trait is a SYNCHRONOUS FACADE: `prepare(sql).all(...) / .run(...)` return
//! eagerly. The in-proc [`SqliteDriver`] is genuinely synchronous (rusqlite, in-process, no I/O
//! wait). The LIVE PostgreSQL / MySQL drivers ([`crate::livedb`], `livedb` feature) implement this
//! SAME trait but are backed by ASYNC connection POOLS — `tokio-postgres` + `deadpool-postgres`
//! (PG) and `sqlx` (MySQL/SQLite) on a shared tokio runtime, restoring the old `litedbmodel.rs`
//! execution model. Each pooled driver is `Send + Sync` (the pool is `Clone`-cheap and internally
//! synchronized), so the facade's `all()`/`run()` block-on the pooled future while DISTINCT threads
//! checking out DISTINCT pooled connections run REAL parallel DB I/O. That is what lets the plan's
//! `concurrency` (default 16) become concurrent sibling-relation dispatch at the executor layer
//! without changing the generated SQL text or
//! the trait: the seam is dialect- and execution-model-agnostic. The runtime only ever binds
//! already-rendered scalar params (a bc [`Value`] → the driver's native param type).

use crate::value::Value;
use rusqlite::types::{ToSqlOutput, Value as SqlValue, ValueRef};
use rusqlite::Connection;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::cell::{WireRow, WireValue};
use crate::errors::{map_sqlite_error, SqlFailure};
use crate::seam::{ReadSpec, TxConnection};

/// The argument of [`Driver::scope_key`]: a type outside this crate cannot name, so the method can be called and
/// overridden only here.
pub(crate) mod sealed {
    // @implements REQ-2
    pub struct Seal;
}

/// The summary of a non-returning write: affected-row count + last insert rowid.
// @implements API-1, GEN-5
#[derive(Debug, Clone, Copy)]
pub struct RunInfo {
    pub changes: i64,
    pub last_insert_rowid: i64,
}

/// A prepared statement: `all` returns the row list (SELECT/RETURNING) as raw [`WireValue`] rows;
/// `run` a write summary. The read result is materialized DIRECTLY into the BC-owned wire model — one
/// pass, no bc [`Value`] detour — so the leaf transport ([`crate::leaves::execute_sql`]) returns the
/// driver's rows verbatim (no second per-cell conversion). Params stay bc [`Value`] (the bind values).
// @implements CONF-1, GEN-17
pub trait PreparedStatement {
    // @implements CONF-1, GEN-17
    fn all(&mut self, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure>;
    /// [`Self::all`] read as [`ReadSpec`] says ([`crate::seam::StatementIntent::read`]): the drivers of this crate read
    /// it; this default reads the statement as [`Self::all`] does.
    // @implements GEN-12, CRUD-4
    fn all_read(
        &mut self,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        let _ = read;
        self.all(params)
    }
    // @implements CONF-1
    fn run(&mut self, params: &[Value]) -> Result<RunInfo, SqlFailure>;
}

/// The connections of a pool ([`DBModel::pool_status`](crate::DBModel::pool_status)).
// @implements CONF-14
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PoolStatus {
    /// The connections that are open.
    pub open: usize,
    /// Those of them no one uses.
    pub idle: usize,
}

/// The synchronous SQL-driver seam (mirrors the TS `SqliteDb`).
// @implements CONF-1
pub trait Driver {
    /// How many connections the driver has open and how many of them are free; `None` for a driver without a pool.
    // @implements CONF-14
    fn pool_status(&self) -> Option<PoolStatus> {
        None
    }

    // @implements CONF-1
    fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_>;

    /// An owned connection a request scope can keep for its statements and move between threads: a
    /// pooled driver (PG/MySQL) hands one out (no `BEGIN`, like [`Driver::acquire_tx`]), `Ok(None)` for a
    /// driver whose only connection is the driver itself (the in-proc sqlite seam), which a scope serves
    /// through [`Driver::prepare`]. Default `Ok(None)`.
    // @implements REQ-2
    fn pinned_connection(&self) -> Result<Option<Box<dyn TxConnection + Send + '_>>, SqlFailure> {
        Ok(None)
    }
    /// The key a request scope keeps this driver's connection under until the scope ends, when its
    /// [`Driver::pinned_connection`] borrows nothing of the driver and keeps the key's allocation alive (the
    /// pools of this crate); `None` ⇒ a scope keeps the connection only for the call that took it. Only this
    /// crate can call or override it.
    // @implements REQ-2
    #[doc(hidden)]
    fn scope_key(&self, _: sealed::Seal) -> Option<usize> {
        None
    }
    /// The connection's SQL dialect (`"sqlite"` / `"postgres"` / `"mysql"`) — a CONNECTION property,
    /// not a per-op flag. The native-codegen exec seam reads it (via the ctx's driver) to resolve the
    /// dialect placeholder style (`?`→`$N` for postgres, via [`crate::sql_render::render_placeholders`])
    /// AT RUNTIME, after the final SQL is assembled — so the generated modules bake dialect-NEUTRAL `?`
    /// and the ONE runtime exec point does the renumber (no per-op / generation-time split). Defaults to
    /// `"sqlite"` (the in-proc conformance driver); the live PG/MySQL drivers + wrappers override.
    // @implements SQL-1
    fn dialect(&self) -> &'static str {
        "sqlite"
    }

    /// Has the application a transaction open on the connection it gave
    /// ([`UserConnection::in_transaction`](crate::UserConnection::in_transaction))?
    // @implements CONF-13, TX-9
    #[doc(hidden)]
    fn in_callers_transaction(&self) -> bool {
        false
    }

    /// Begin a transaction, returning an OWNED [`TxConnection`] handle (§3 per-execution connection
    /// ownership — the rust analogue of v1 `PoolTransaction`). BEGIN is issued when the handle is
    /// built. A single-connection driver (the in-proc `rusqlite` seam) forwards every tx statement +
    /// the final COMMIT/ROLLBACK to its one connection (`forwarding_tx`). A POOLED live driver
    /// (PG/MySQL) checks out ONE pooled connection and pins it in the handle, so concurrent
    /// transactions each own a DISTINCT connection ⇒ isolated (the old driver-global `writer` slot is
    /// gone). Every implementor MUST issue BEGIN in this method so the returned handle is live.
    // @implements TX-10
    fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure>;

    /// Begin a transaction with an isolation-level prelude (Phase B / #82). `before_begin` statements
    /// run on the newly-acquired OWNED connection BEFORE its `BEGIN` (MySQL `SET TRANSACTION
    /// ISOLATION LEVEL …`, which scopes the very next tx); `after_begin` statements run as the FIRST
    /// statements inside the just-opened tx (Postgres `SET TRANSACTION ISOLATION LEVEL …`, valid as
    /// the leading statement). Both empty ⇒ identical to [`Driver::begin_tx`] (the Phase A path).
    ///
    /// The default implementation composes it from the primitives already every driver has: the
    /// `before_begin` statements ride the (soon-to-own) connection via a throwaway prepared run — but
    /// since a pooled driver has no way to run a statement on a specific not-yet-owned connection, the
    /// robust default acquires the tx first (plain BEGIN), then runs BOTH slots on the OWNED handle.
    /// For MySQL this is WRONG (its SET must precede BEGIN), so [`crate::livedb::MysqlDriver`]
    /// OVERRIDES this to acquire → SET → BEGIN in the right order. The single-connection
    /// `forwarding_tx` and Postgres use the default (PG's isolation SET is valid post-BEGIN).
    // @implements TX-10-1
    fn begin_tx_isolated(
        &self,
        before_begin: &[String],
        after_begin: &[String],
    ) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        // Default: BEGIN (via begin_tx), then run before_begin + after_begin on the OWNED handle.
        // Correct for PG (SET ISOLATION valid as the first in-tx statement) and for the
        // single-connection sqlite seam (which ignores isolation — the caller never passes it there).
        let mut tx = self.begin_tx()?;
        for sql in before_begin.iter().chain(after_begin.iter()) {
            tx.run(sql, &[])?;
        }
        Ok(tx)
    }

    /// Acquire an OWNED tx connection WITHOUT issuing BEGIN (#93 / owner option A). The Phase D tx
    /// runtime pins THIS connection, then issues the isolation SET + `BEGIN` + `COMMIT`/`ROLLBACK`
    /// THROUGH the central seam (`run(txctx, …)`), so a registered middleware observes the tx-control —
    /// full TS parity (TS issues `runAsync(txCtx, 'BEGIN'/'COMMIT'/…)`). The connection is the SAME one
    /// every body statement of the tx's own database (and the seam-issued tx-control) resolves via
    /// `connection_for` — one naming a DIFFERENT database is rejected there instead — so
    /// per-execution ownership + the concurrent-tx isolation are UNCHANGED — only WHERE the BEGIN/COMMIT
    /// text is issued from moved (into the seam), not which connection runs it.
    ///
    /// The default acquires the SAME owned connection [`Driver::begin_tx`] does, but SUPPRESSES the
    /// BEGIN: it wraps a freshly-acquired connection in a handle that runs no BEGIN. A single-connection
    /// driver (sqlite) has nothing to acquire — it returns a bare forwarding handle (no BEGIN). Pooled
    /// live drivers (PG/MySQL) OVERRIDE this to check out one pooled connection with NO BEGIN.
    // @implements TX-10
    fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure>;
}

/// Build the single-connection [`TxConnection`] for a driver that is genuinely ONE connection (the
/// in-proc `rusqlite` seam): issue BEGIN, then forward every statement (and COMMIT/ROLLBACK) to that
/// driver. There is no per-execution ownership to enforce — a tx runs BEGIN…COMMIT on the one
/// connection — but it satisfies the SAME [`TxConnection`] contract the seam threads. Shared by any
/// `Driver::begin_tx` impl over a single-connection driver.
///
/// CRATE-PRIVATE on purpose (#238): applied to a POOLED driver it silently breaks the tx. It owns no
/// connection, so each forwarded statement re-enters `Driver::prepare` and checks out a DIFFERENT
/// pooled connection — BEGIN lands on one that then goes back to the pool holding an open transaction
/// (blocking every later statement) while COMMIT lands on another. A pooled driver must pin ONE
/// connection in its own `begin_tx`/`acquire_tx` instead ([`crate::livedb::MysqlDriver`] /
/// [`crate::livedb::PostgresDriver`] do). Keeping this out of the public surface makes the mistake a
/// compile error rather than a lock-wait timeout.
// @implements TX-10
pub(crate) fn forwarding_tx(driver: &dyn Driver) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
    driver.prepare("BEGIN").run(&[])?;
    Ok(Box::new(ForwardingTx { driver }))
}

/// Build the single-connection [`TxConnection`] WITHOUT issuing BEGIN (#93 seam-routed tx control): the
/// tx runtime seam-issues BEGIN on the forwarded connection. The object-safe default `acquire_tx` for a
/// single-connection [`Driver`] that has no override (it takes `&dyn Driver`, so a concrete impl calls
/// `forwarding_tx_no_begin(self)`).
// @implements TX-10
pub(crate) fn forwarding_tx_no_begin(
    driver: &dyn Driver,
) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
    Ok(Box::new(ForwardingTx { driver }))
}

/// The single-connection [`TxConnection`]: forward every statement (and COMMIT/ROLLBACK) to the
/// driver it borrows. Built via [`forwarding_tx`] (which issues BEGIN first).
// @implements TX-10
pub(crate) struct ForwardingTx<'a> {
    driver: &'a dyn Driver,
}

// @implements TX-10
impl TxConnection for ForwardingTx<'_> {
    // @implements TX-10, GEN-12
    fn execute_read(
        &mut self,
        sql: &str,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        self.driver.prepare(sql).all_read(params, read)
    }
    // @implements TX-10
    fn execute(&mut self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.driver.prepare(sql).all(params)
    }
    // @implements TX-10
    fn run(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        self.driver.prepare(sql).run(params)
    }
    // @implements TX-10
    fn release(self: Box<Self>, _poison: bool) -> Result<(), SqlFailure> {
        // Single-connection sqlite seam: nothing to release (the one connection is the driver itself).
        // The COMMIT/ROLLBACK was already seam-issued; dropping the handle is a no-op.
        Ok(())
    }
    // @implements TX-10
    fn commit(self: Box<Self>) -> Result<(), SqlFailure> {
        self.driver.prepare("COMMIT").run(&[]).map(|_| ())
    }
    // @implements TX-10
    fn rollback(self: Box<Self>) -> Result<(), SqlFailure> {
        self.driver.prepare("ROLLBACK").run(&[]).map(|_| ())
    }
}

/// A rendered bc [`Value`] param as `rusqlite` binds it: a scalar is bound where it stands (a string is not
/// copied), an array as its JSON text.
///
/// Only scalar shapes reach the driver: the write path serializes emit `{obj:…}` payloads to a
/// compact JSON string upstream (`to_driver_param`), and IN-list arrays are flattened during
/// render. An object here is a bug — [`SqlitePrepared::bind`] surfaces it loudly rather than fabricate.
// @implements COL-8, SQL-2
struct Bound<'a>(&'a Value);

// @implements COL-8, SQL-2
impl rusqlite::ToSql for Bound<'_> {
    // @implements COL-8, SQL-2
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(match self.0 {
            Value::Null | Value::Obj(_) => ToSqlOutput::Owned(SqlValue::Null),
            Value::Bool(b) => ToSqlOutput::Owned(SqlValue::Integer(i64::from(*b))),
            Value::Int(i) => ToSqlOutput::Owned(SqlValue::Integer(*i)),
            Value::Float(f) => ToSqlOutput::Owned(SqlValue::Real(*f)),
            Value::Str(s) => ToSqlOutput::Borrowed(ValueRef::Text(s.as_bytes())),
            // A scalar-array IN-list / relation-key param: SQLite has no native array — bind the
            // `json_each(?)` JSON string (the array-bind SSoT; the Postgres driver binds a native array).
            // SQLite's `json_each` coerces JSON booleans natively, so keep `true`/`false`. The render sites
            // pass the raw `Value::Arr` and never branch on dialect.
            Value::Arr(elems) => ToSqlOutput::Owned(SqlValue::Text(
                crate::value_codec::array_param_json(elems, false),
            )),
        })
    }
}

/// Decode a fetched SQLite cell DIRECTLY into the BC-owned [`WireValue`] (one-pass row assembly — no
/// bc [`Value`] detour). The canonicalization is byte-identical to the retired `value_to_wire ∘
/// from_sql_ref`: an `INTEGER`/`REAL` rides as raw decimal text ([`WireValue::int`]/[`WireValue::float`]
/// = `i.to_string()` / `f.to_string()`), `TEXT`/`BLOB` as [`WireValue::Str`], `NULL` as [`WireValue::Null`] — and a
/// `BLOB` value of a passthrough column (`binary`, [`ReadSpec::binary`]) as the base64 text of its bytes
/// ([`crate::cast::base64_text`]).
// @implements COL-8, GEN-12, GEN-17
fn from_sql_ref(r: ValueRef<'_>, binary: impl FnOnce() -> bool) -> WireValue {
    match r {
        ValueRef::Null => WireValue::Null,
        ValueRef::Integer(i) => WireValue::int(i),
        ValueRef::Real(f) => WireValue::float(f),
        ValueRef::Text(bytes) => WireValue::Str(String::from_utf8_lossy(bytes).into_owned().into()),
        ValueRef::Blob(bytes) if binary() => crate::cast::base64_text(bytes),
        ValueRef::Blob(bytes) => WireValue::Str(String::from_utf8_lossy(bytes).into_owned().into()),
    }
}

/// The column names of a result set, each allocated once for the process: a row borrows them. A thread keeps the names it has met, so only a name new to it
/// takes the lock of the process's set.
// @implements GEN-17
pub(crate) fn intern_wire_keys<'a>(names: impl Iterator<Item = &'a str>) -> Vec<&'static str> {
    use std::cell::RefCell;
    use std::collections::HashSet;
    use std::sync::{Mutex, OnceLock};
    static NAMES: OnceLock<Mutex<HashSet<&'static str>>> = OnceLock::new();
    thread_local!(static MET: RefCell<HashSet<&'static str>> = RefCell::default());
    let intern = |name: &str| {
        let mut all = NAMES
            .get_or_init(Mutex::default)
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match all.get(name) {
            Some(known) => *known,
            None => {
                let leaked: &'static str = Box::leak(name.to_string().into_boxed_str());
                all.insert(leaked);
                leaked
            }
        }
    };
    MET.with_borrow_mut(|met| {
        names
            .map(|name| {
                met.get(name).copied().unwrap_or_else(|| {
                    let known = intern(name);
                    met.insert(known);
                    known
                })
            })
            .collect()
    })
}

/// An in-process `rusqlite` driver implementing the [`Driver`] seam.
///
/// This is the runnable conformance seam: it binds `?` placeholders positionally, so a
/// Postgres-tagged bundle's `$N` text is NOT what runs here — the exec/tx vectors run only the
/// SQLite-tagged bundles (the §10 promise: same IR + input → same RESULT regardless of dialect
/// text). PG/MySQL SQL-text conformance is proven on the render axis; live PG/MySQL execution is
/// the coordinated docker pass.
// @implements CONF-1
pub struct SqliteDriver {
    conn: Connection,
    limit: Option<QueryLimit>,
}

/// The `query_timeout` of a connection: its progress handler stops the statement that runs past `deadline`, its rows
/// included. Transaction control has no limit.
// @implements TX-6-1
struct QueryLimit {
    limit: Duration,
    since: Instant,
    /// Nanoseconds after `since`; `u64::MAX` for no limit.
    deadline: Arc<AtomicU64>,
}

#[cfg(feature = "livedb")]
/// The virtual-machine instructions between two looks at the clock: about ten microseconds of work.
// @implements TX-6-1
const SQLITE_PROGRESS_INSTRUCTIONS: i32 = 1000;

// @implements TX-6-1
impl QueryLimit {
    fn start(&self, sql: &str) {
        let verb = sql.split_whitespace().next().unwrap_or_default();
        let control = ["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE"]
            .iter()
            .any(|w| verb.eq_ignore_ascii_case(w));
        let deadline = if control {
            u64::MAX
        } else {
            (self.since.elapsed() + self.limit).as_nanos() as u64
        };
        self.deadline.store(deadline, Ordering::Relaxed);
    }
}

/// How many distinct prepared statements ONE connection keeps compiled ([`SqliteDriver::configured`]).
///
/// A declared-endpoint ORM issues a BOUNDED set of statement texts — one per endpoint, plus the
/// seam-issued tx control — so the whole working set fits in the cache and every statement is parsed
/// ONCE per connection. `rusqlite`'s own default is 16, which a model of even modest size evicts on
/// every pass (the ORM-comparison bench alone declares 20 distinct statements), turning the cache into
/// pure thrash. 128 is the SAME capacity the python leg gets for free from the stdlib `sqlite3`
/// (`cached_statements=128`), so the two in-proc SQLite runtimes compile each statement the same
/// number of times.
///
/// ## One op is SLOWER for it, measured — and the reuse is still right
///
/// Median µs/call, rust native cell, in-memory SQLite, 800 reps
/// (`LM_ONLY_OP=findFirst,findUnique cargo run … -- 800 100`):
///
/// | op         | SQL                                    | plain `prepare` | cached, 128 | cached, cap 0 |
/// |------------|----------------------------------------|-----------------|-------------|---------------|
/// | findUnique | `WHERE email = ? LIMIT 1`              | 3               | **2**       | 7             |
/// | findFirst  | `WHERE name LIKE ? ORDER BY id LIMIT 1`| 6               | **8**       | 14            |
///
/// `findFirst` costs 2µs MORE reused than freshly prepared, and it is the only op that does. The
/// correlation is the predicate: every `=`/`IN` op gets faster, the one `LIKE ?` op gets slower.
/// SQLite's LIKE optimisation rewrites `x LIKE 'prefix%'` into a range scan, and when the pattern is a
/// BOUND PARAMETER that plan is only valid for the value bound — so the statement carries a
/// parameter-dependent plan that a reset-and-rebind has to re-derive, which a fresh
/// `sqlite3_prepare_v2` was doing anyway. Reuse therefore buys nothing there and pays the recheck.
///
/// It is kept because the trade is not close: seven ops are claimably faster (findUnique −67%, upsert
/// −55%, update −50%, nestedFindUnique −47%, delete −47%, nestedUpsert −25%, updateMany −22%, all
/// non-overlapping against a control that moved ≤14%), one is 2µs slower, and the cap-0 column shows
/// what removing the cache actually costs. Not special-cased on the predicate: a second path that
/// inspected the SQL to decide whether to cache would be a fallback branch for 2µs on one op.
// @implements PERF-1, PERF-1-2
const SQLITE_STATEMENT_CACHE_CAPACITY: usize = 128;

// @implements CONF-1, CONF-10
impl SqliteDriver {
    /// The ONE place a `rusqlite` connection this seam owns is configured: foreign keys enforced and
    /// the prepared-statement cache sized. Both constructors funnel through it, so an in-memory and an
    /// on-disk connection can never drift apart on connection-level settings.
    // @implements CONF-10, PERF-1
    fn configured(conn: Connection) -> Result<Self, SqlFailure> {
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .map_err(|e| map_sqlite_error(&e))?;
        conn.set_prepared_statement_cache_capacity(SQLITE_STATEMENT_CACHE_CAPACITY);
        Ok(SqliteDriver { conn, limit: None })
    }

    #[cfg(feature = "livedb")]
    /// [`SqliteDriver::open`] with `query_timeout_millis` (0: none) as the limit of each statement. The wait for a lock is
    /// not longer than the limit.
    // @implements CONF-1, CONF-10, TX-6-1
    pub(crate) fn open_limited(path: &str, query_timeout_millis: u64) -> Result<Self, SqlFailure> {
        let mut driver = Self::open(path)?;
        if query_timeout_millis == 0 {
            return Ok(driver);
        }
        let limit = Duration::from_millis(query_timeout_millis);
        let (since, deadline) = (Instant::now(), Arc::new(AtomicU64::new(u64::MAX)));
        let at = deadline.clone();
        driver
            .conn
            .busy_timeout(limit.min(Duration::from_secs(5)))
            .and_then(|()| {
                driver.conn.progress_handler(
                    SQLITE_PROGRESS_INSTRUCTIONS,
                    Some(move || since.elapsed().as_nanos() as u64 > at.load(Ordering::Relaxed)),
                )
            })
            .map_err(|e| map_sqlite_error(&e))?;
        driver.limit = Some(QueryLimit {
            limit,
            since,
            deadline,
        });
        Ok(driver)
    }

    /// Open an in-memory database with foreign keys enforced and the given schema applied.
    // @implements CONF-1, CONF-10
    pub fn in_memory(schema: &[String]) -> Result<Self, SqlFailure> {
        let driver =
            Self::configured(Connection::open_in_memory().map_err(|e| map_sqlite_error(&e))?)?;
        for stmt in schema {
            driver
                .conn
                .execute_batch(stmt)
                .map_err(|e| map_sqlite_error(&e))?;
        }
        Ok(driver)
    }

    /// Open an on-disk database FILE with foreign keys enforced (the schema is already present — an
    /// already-seeded file). The in-proc conformance seam over a persisted DB (used by the
    /// native-codegen proof cell, which reads/mutates a seeded file to compare byte-for-byte with the
    /// mode-2 oracle over the SAME file).
    // @implements CONF-1, CONF-10
    pub fn open(path: &str) -> Result<Self, SqlFailure> {
        Self::configured(Connection::open(path).map_err(|e| map_sqlite_error(&e))?)
    }
}

// @implements CONF-1
impl Driver for SqliteDriver {
    // @implements CONF-1
    fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_> {
        Box::new(SqlitePrepared {
            conn: &self.conn,
            limit: self.limit.as_ref(),
            sql: sql.to_string(),
        })
    }

    /// The in-proc `rusqlite` seam is a single connection: a tx runs BEGIN…COMMIT/ROLLBACK on it via
    /// the forwarding handle (byte-identical to the pre-seam `prepare("BEGIN").run()` path).
    // @implements TX-10
    fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        forwarding_tx(self)
    }

    /// Acquire the single-connection tx handle WITHOUT BEGIN (#93 seam-routed tx control): the tx
    /// runtime seam-issues BEGIN/COMMIT/ROLLBACK on this one connection — byte-identical SQL to the
    /// pre-#93 forwarding path, only issued from the seam (so a middleware observes it).
    // @implements TX-10
    fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        forwarding_tx_no_begin(self)
    }
}

// @implements CONF-1
struct SqlitePrepared<'a> {
    conn: &'a Connection,
    limit: Option<&'a QueryLimit>,
    sql: String,
}

// @implements CONF-1
impl SqlitePrepared<'_> {
    /// The params in the form `rusqlite` binds them; an object is not a param (see [`Bound`]).
    // @implements COL-8
    fn bind<'p>(params: &'p [Value]) -> Result<impl rusqlite::Params + 'p, SqlFailure> {
        if let Some(v) = params.iter().find(|v| matches!(v, Value::Obj(_))) {
            return Err(SqlFailure {
                wrapped: None,
                kind: "driver_error".into(),
                policy: "fail".into(),
                sqlite_code: None,
                message: format!(
                    "scp driver: a {} reached the param binder (expected a scalar or array)",
                    v.type_name()
                ),
            });
        }
        Ok(rusqlite::params_from_iter(params.iter().map(Bound)))
    }
}

// @implements CONF-1
impl PreparedStatement for SqlitePrepared<'_> {
    // @implements COL-8, GEN-17, SQL-4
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

    // @implements CONF-1, SQL-4
    fn run(&mut self, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        self.write(params)
    }
}

/// The columns of a result. A statement that was kept has those of the table as it was until its first row is asked for, when
/// SQLite prepares it anew.
// @implements SQL-4
fn names_of<'r>(row: &'r rusqlite::Row<'_>) -> impl Iterator<Item = &'r str> {
    let of: &rusqlite::Statement<'_> = row.as_ref();
    of.column_names()
}

// @implements CONF-1, SQL-4
impl SqlitePrepared<'_> {
    /// The rows of the statement, read as `read` says: the BLOB values of its passthrough columns as their base64 text.
    // @implements CONF-1, SQL-4
    fn rows(
        &mut self,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        let binary = read.map_or(&[][..], |r| &r.binary);
        let bound = Self::bind(params)?;
        if let Some(limit) = self.limit {
            limit.start(&self.sql);
        }
        let mut stmt = self
            .conn
            .prepare_cached(&self.sql)
            .map_err(|e| map_sqlite_error(&e))?;
        if let Some(each) = read.and_then(|r| r.each.as_ref()) {
            let mut rows = stmt.query(bound).map_err(|e| map_sqlite_error(&e))?;
            let mut begun = false;
            while let Some(row) = rows.next().map_err(|e| map_sqlite_error(&e))? {
                if !begun {
                    each.begin(names_of(row));
                    begun = true;
                }
                each.row(|i| {
                    let cell = row.get_ref(i).map_err(|e| map_sqlite_error(&e))?;
                    Ok(from_sql_ref(cell, || false))
                })?;
            }
            return Ok(Vec::new());
        }
        // Interned ONCE per statement: the per-cell key is then a borrow, not an allocation.
        let mut col_names = Vec::new();
        let mut rows = stmt.query(bound).map_err(|e| map_sqlite_error(&e))?;
        let mut out: Vec<WireValue> = Vec::new();
        loop {
            match rows.next() {
                Ok(Some(row)) => {
                    if out.is_empty() {
                        col_names = intern_wire_keys(names_of(row));
                    }
                    // Materialize the row DIRECTLY as a `WireValue::Row` (one pass): decode each cell to
                    // wire on read — no intermediate `Value::Obj` that a second per-cell pass re-converts.
                    let mut entries: Vec<(std::borrow::Cow<'static, str>, WireValue)> =
                        Vec::with_capacity(col_names.len());
                    for (i, name) in col_names.iter().enumerate() {
                        let cell = row.get_ref(i).map_err(|e| map_sqlite_error(&e))?;
                        let binary = || binary.iter().any(|c| c == name);
                        entries.push((
                            std::borrow::Cow::Borrowed(*name),
                            from_sql_ref(cell, binary),
                        ));
                    }
                    out.push(WireValue::Row(WireRow { entries }));
                }
                Ok(None) => break,
                Err(e) => return Err(map_sqlite_error(&e)),
            }
        }
        Ok(out)
    }

    // @implements CONF-1, SQL-4
    fn write(&mut self, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        let bound = Self::bind(params)?;
        if let Some(limit) = self.limit {
            limit.start(&self.sql);
        }
        let mut stmt = self
            .conn
            .prepare_cached(&self.sql)
            .map_err(|e| map_sqlite_error(&e))?;
        // SQLite counts the last INSERT, UPDATE or DELETE, whatever ran since: another statement wrote no row.
        let before = self.conn.total_changes();
        let changes = stmt.execute(bound).map_err(|e| map_sqlite_error(&e))?;
        let wrote = self.conn.total_changes() != before;
        Ok(RunInfo {
            changes: if wrote { changes as i64 } else { 0 },
            last_insert_rowid: self.conn.last_insert_rowid(),
        })
    }
}
