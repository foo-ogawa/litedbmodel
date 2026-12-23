//! The functions generated code calls: one statement each, its values as ordinary arguments. Which connection it runs
//! on, the middleware, the form of the placeholders, and the failures of the driver are all handled here.
//!
//! They return two results, one in the other. The outer one, [`Failure`], is the statement's: the generated function
//! adds the name of its step to it. The inner one is a column that does not have its declared type.

use crate::driver::{sqlite_run, values, Rows, RunInfo};
use crate::errors::{LimitExceededError, RowCountError, SqlFailure, LIMIT_CONTEXT_RELATION};
use crate::exec_context::{self, current_context, ExecutionContext, StatementIntent};
#[cfg(feature = "livedb")]
use crate::livedb::{self, LiveRows};
use crate::middleware;
use crate::sql_render::{finalize_sql, PG_ARRAY_CAST_TOKEN};
use crate::tx_options::check_write_allowed;
use crate::value_codec::{js_number_text, write_float, write_json_string, write_value};
use crate::wire::{BehaviorError, ErrorDetail, ErrorKind, WireValue};
use behavior_contracts::Value;
use rusqlite::types::{ToSqlOutput, Value as SqliteValue, ValueRef};
use std::borrow::Cow;
use std::fmt::Write as _;

/// Where a statement goes.
#[derive(Debug, Clone, Copy)]
pub struct Options {
    /// It writes, also when it returns rows (`RETURNING`): it needs a transaction, and runs on the writer.
    pub write: bool,
    /// The named connection; `None` is the default one.
    pub db: Option<&'static str>,
}
pub const READ: Options = Options {
    write: false,
    db: None,
};
pub const WRITE: Options = Options {
    write: true,
    db: None,
};

/// Why a statement failed.
#[derive(Debug, Clone)]
pub enum Failure {
    Sql(SqlFailure),
    RowCount(RowCountError),
    Limit(LimitExceededError),
}
impl Failure {
    fn inner(&self) -> &(dyn std::error::Error + 'static) {
        match self {
            Failure::Sql(e) => e,
            Failure::RowCount(e) => e,
            Failure::Limit(e) => e,
        }
    }
}
impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(self.inner(), f)
    }
}
impl std::error::Error for Failure {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(self.inner())
    }
}
impl From<SqlFailure> for Failure {
    fn from(e: SqlFailure) -> Self {
        Failure::Sql(e)
    }
}

type Outcome<T> = Result<Result<T, BehaviorError>, Failure>;

/// Calls `on_row` for each row. `columns` are the columns in the order the SQL selects them.
// @implements FR-103, CR-001
pub async fn query(
    sql: &str,
    opts: &Options,
    columns: &[&str],
    params: &[&dyn Param],
    on_row: impl FnMut(&mut Row) -> Result<(), BehaviorError> + Send,
) -> Outcome<()> {
    Ok(select::<false, 0>(sql, opts, columns, params, on_row)
        .await?
        .read)
}
/// At most one row.
pub async fn query_opt<T: Send>(
    sql: &str,
    opts: &Options,
    columns: &[&str],
    params: &[&dyn Param],
    read: impl FnMut(&mut Row) -> Result<T, BehaviorError> + Send,
) -> Outcome<Option<T>> {
    let mut found = None;
    let received = select::<false, 0>(sql, opts, columns, params, keep(&mut found, read)).await?;
    received.at_most_one(found)
}
/// Exactly one row.
pub async fn query_one<T: Send>(
    sql: &str,
    opts: &Options,
    columns: &[&str],
    params: &[&dyn Param],
    read: impl FnMut(&mut Row) -> Result<T, BehaviorError> + Send,
) -> Outcome<T> {
    let mut found = None;
    let received = select::<false, 0>(sql, opts, columns, params, keep(&mut found, read)).await?;
    received.exactly_one(found)
}
/// [`query`] for SQL whose columns are not known to come in the order of `columns` (`SELECT *`): each is found by its
/// name, once per statement.
pub async fn query_named<const N: usize>(
    sql: &str,
    opts: &Options,
    columns: &[&str; N],
    params: &[&dyn Param],
    on_row: impl FnMut(&mut Row) -> Result<(), BehaviorError> + Send,
) -> Outcome<()> {
    Ok(select::<true, N>(sql, opts, columns, params, on_row)
        .await?
        .read)
}
/// [`query_opt`], whose columns are found by name.
pub async fn query_opt_named<T: Send, const N: usize>(
    sql: &str,
    opts: &Options,
    columns: &[&str; N],
    params: &[&dyn Param],
    read: impl FnMut(&mut Row) -> Result<T, BehaviorError> + Send,
) -> Outcome<Option<T>> {
    let mut found = None;
    let received = select::<true, N>(sql, opts, columns, params, keep(&mut found, read)).await?;
    received.at_most_one(found)
}
/// [`query_one`], whose columns are found by name.
pub async fn query_one_named<T: Send, const N: usize>(
    sql: &str,
    opts: &Options,
    columns: &[&str; N],
    params: &[&dyn Param],
    read: impl FnMut(&mut Row) -> Result<T, BehaviorError> + Send,
) -> Outcome<T> {
    let mut found = None;
    let received = select::<true, N>(sql, opts, columns, params, keep(&mut found, read)).await?;
    received.exactly_one(found)
}
/// The children of a relation. More than `limit` rows are a failure.
#[allow(clippy::too_many_arguments)]
// @implements FR-803
pub async fn query_relation(
    sql: &str,
    opts: &Options,
    columns: &[&str],
    params: &[&dyn Param],
    limit: usize,
    model: Option<&str>,
    relation: &str,
    on_row: impl FnMut(&mut Row) -> Result<(), BehaviorError> + Send,
) -> Outcome<()> {
    let received = select::<false, 0>(sql, opts, columns, params, on_row).await?;
    LimitExceededError::check(
        limit as i64,
        received.count as i64,
        LIMIT_CONTEXT_RELATION,
        model.map(str::to_string),
        Some(relation.to_string()),
    )
    .map_err(Failure::Limit)?;
    Ok(received.read)
}
/// A write that returns no rows.
pub async fn run(sql: &str, opts: &Options, params: &[&dyn Param]) -> Result<RunInfo, Failure> {
    let ctx = current_context(opts.db)?;
    opts.check(&ctx)?;
    if middleware::any_sql_hook() {
        let values = values(params);
        return Ok(exec_context::run(
            &ctx,
            &finalize_sql(sql, &values, ctx.dialect(&opts.intent())),
            &values,
            &opts.intent(),
        )
        .await?);
    }
    let mut conn = ctx.checkout(&opts.intent()).await?;
    let lease = conn.lease()?;
    lease.still_open()?;
    let info = match lease.sqlite() {
        Some(c) => sqlite_run(c, sql, params).map_err(|e| lease.sqlite_failed(e))?,
        None => {
            lease
                .run(
                    &typed_arrays(sql, params, || ctx.dialect(&opts.intent())),
                    params,
                    true,
                )
                .await?
        }
    };
    conn.finish().await?;
    Ok(info)
}

/// Assembles a statement whose WHERE has optional conditions. `frags` are (left out, SQL, values): one that is left
/// out takes its values with it; `lead` comes before the first of the others, and AND before the rest.
///
/// ```text
/// let (sql, params) = rt::dynamic_where("SELECT id FROM users", &[], &[(name.is_none(), "name = ?", &[&name])], "WHERE", " ORDER BY id", &[]);
/// rt::query(&sql, &rt::READ, &["id"], &params, |row| …).await
/// ```
// @implements FR-708
pub fn dynamic_where<'a>(
    head: &str,
    params: &[&'a dyn Param],
    frags: &[(bool, &str, &[&'a dyn Param])],
    lead: &str,
    tail: &str,
    tail_params: &[&'a dyn Param],
) -> (String, Vec<&'a dyn Param>) {
    let (mut sql, mut all) = (head.to_string(), params.to_vec());
    let mut joint = lead;
    for (_, frag, values) in frags.iter().filter(|(left_out, ..)| !left_out) {
        let _ = write!(sql, " {joint} {frag}");
        all.extend_from_slice(values);
        joint = "AND";
    }
    sql.push_str(tail);
    all.extend_from_slice(tail_params);
    (sql, all)
}

/// The rows of a batch write as one JSON text, `[{"email":"a@x"},…]`, which the statement expands (SQLite, MySQL).
///
/// ```text
/// let rows_json = rt::json_rows(&rows, |w, r| {
///     w.text("email", &r.email);
///     w.opt_text("name", r.name.as_deref());
/// });
/// ```
pub fn json_rows<T>(rows: &[T], write: impl Fn(&mut JsonRow, &T)) -> String {
    let mut w = JsonRow {
        out: String::from("["),
        first: true,
    };
    for (i, row) in rows.iter().enumerate() {
        w.out.push_str(if i > 0 { ",{" } else { "{" });
        w.first = true;
        write(&mut w, row);
        w.out.push('}');
    }
    w.out.push(']');
    w.out
}
/// The writer of one row of [`json_rows`].
pub struct JsonRow {
    out: String,
    first: bool,
}
impl JsonRow {
    fn key(&mut self, name: &str) -> &mut String {
        if !std::mem::take(&mut self.first) {
            self.out.push(',');
        }
        write_json_string(name, &mut self.out);
        self.out.push(':');
        &mut self.out
    }
    pub fn text(&mut self, name: &str, v: &str) {
        write_json_string(v, self.key(name));
    }
    pub fn int(&mut self, name: &str, v: i64) {
        let _ = write!(self.key(name), "{v}"); // writing to a String does not fail
    }
    pub fn float(&mut self, name: &str, v: f64) {
        write_float(v, self.key(name));
    }
    pub fn bool(&mut self, name: &str, v: bool) {
        self.key(name).push_str(if v { "true" } else { "false" });
    }
    pub fn opt_text(&mut self, name: &str, v: Option<&str>) {
        self.opt(name, v, Self::text);
    }
    pub fn opt_int(&mut self, name: &str, v: Option<i64>) {
        self.opt(name, v, Self::int);
    }
    pub fn opt_float(&mut self, name: &str, v: Option<f64>) {
        self.opt(name, v, Self::float);
    }
    pub fn opt_bool(&mut self, name: &str, v: Option<bool>) {
        self.opt(name, v, Self::bool);
    }
    fn opt<V>(&mut self, name: &str, v: Option<V>, write: impl FnOnce(&mut Self, &str, V)) {
        match v {
            Some(v) => write(self, name, v),
            None => self.key(name).push_str("null"),
        }
    }
}

/// How many rows came, and the first that has a wrong type. The rows after it are received all the same, so that a
/// failure of the statement, too many rows, or a wrong number of them is reported first.
struct Received {
    count: usize,
    read: Result<(), BehaviorError>,
}
impl Received {
    // @implements FR-101, FR-104
    fn at_most_one<T>(self, found: Option<T>) -> Outcome<Option<T>> {
        if self.count > 1 {
            return Err(Failure::RowCount(RowCountError(
                "expected at most 1 row, got more",
            )));
        }
        Ok(self.read.map(|()| found))
    }
    // @implements FR-102, FR-104
    fn exactly_one<T>(self, found: Option<T>) -> Outcome<T> {
        match (self.count, self.read, found) {
            (0, ..) => Err(Failure::RowCount(RowCountError(
                "expected 1 row, got none (the row may have been written)",
            ))),
            (1, Err(e), _) => Ok(Err(e)),
            (1, Ok(()), Some(found)) => Ok(Ok(found)),
            _ => Err(Failure::RowCount(RowCountError("expected 1 row, got more"))),
        }
    }
}
fn keep<'a, T>(
    found: &'a mut Option<T>,
    mut read: impl FnMut(&mut Row) -> Result<T, BehaviorError> + 'a,
) -> impl FnMut(&mut Row) -> Result<(), BehaviorError> + 'a {
    move |row| {
        *found = Some(read(row)?);
        Ok(())
    }
}

async fn select<const NAMED: bool, const N: usize>(
    sql: &str,
    opts: &Options,
    columns: &[&str],
    params: &[&dyn Param],
    mut on_row: impl FnMut(&mut Row) -> Result<(), BehaviorError> + Send,
) -> Result<Received, Failure> {
    let ctx = current_context(opts.db)?;
    opts.check(&ctx)?;
    let rows = if middleware::any_sql_hook() {
        let values = values(params);
        Rows::Wire(
            exec_context::execute(
                &ctx,
                &finalize_sql(sql, &values, ctx.dialect(&opts.intent())),
                &values,
                &opts.intent(),
            )
            .await?,
        )
    } else {
        let mut conn = ctx.checkout(&opts.intent()).await?;
        let lease = conn.lease()?;
        lease.still_open()?;
        if let Some(c) = lease.sqlite() {
            return Ok(sqlite_rows::<NAMED, N>(c, sql, columns, params, on_row)
                .map_err(|e| lease.sqlite_failed(e))?);
        }
        let rows = lease
            .rows(
                &typed_arrays(sql, params, || ctx.dialect(&opts.intent())),
                params,
                true,
            )
            .await?;
        conn.finish().await?; // the next statement can have the connection while the rows are read
        rows
    };
    Ok(match rows {
        #[cfg(feature = "livedb")]
        Rows::Live(LiveRows::Postgres(rows)) => {
            let at = positions::<NAMED, N>(columns, || rows.names().collect());
            Received {
                count: rows.len(),
                read: rows.iter().try_for_each(|row| {
                    on_row(&mut Row {
                        cells: Cells::Postgres(row),
                        at: at.as_ref().map(|at| &at[..]),
                    })
                }),
            }
        }
        #[cfg(feature = "livedb")]
        Rows::Live(LiveRows::Mysql(rows)) => {
            let at = positions::<NAMED, N>(columns, || rows.names().collect());
            Received {
                count: rows.len(),
                read: rows.iter().try_for_each(|row| {
                    on_row(&mut Row {
                        cells: Cells::Mysql(row),
                        at: at.as_ref().map(|at| &at[..]),
                    })
                }),
            }
        }
        Rows::Wire(rows) => {
            // The columns of a middleware's row, or of a driver of your own, may come in any order.
            let (count, mut read, mut at) = (rows.len(), Ok(()), vec![0; columns.len()]);
            for row in rows {
                let WireValue::Row(mut row) = row else {
                    return Err(SqlFailure::new(
                        "a middleware or a driver returned a row that is not an object",
                    )
                    .into());
                };
                if read.is_ok() {
                    let cells = columns
                        .iter()
                        .zip(&mut at)
                        .map(|(name, at)| row.take_at(name, at))
                        .collect();
                    read = on_row(&mut Row {
                        cells: Cells::Wire(cells),
                        at: None,
                    });
                }
            }
            Received { count, read }
        }
    })
}
fn sqlite_rows<const NAMED: bool, const N: usize>(
    c: &rusqlite::Connection,
    sql: &str,
    columns: &[&str],
    params: &[&dyn Param],
    mut on_row: impl FnMut(&mut Row) -> Result<(), BehaviorError>,
) -> rusqlite::Result<Received> {
    let mut stmt = c.prepare_cached(sql)?;
    bind(&mut stmt, params)?;
    let at = positions::<NAMED, N>(columns, || stmt.column_names().collect());
    let mut rows = stmt.raw_query();
    let mut received = Received {
        count: 0,
        read: Ok(()),
    };
    while let Some(row) = rows.next()? {
        received.count += 1;
        if received.read.is_ok() {
            received.read = on_row(&mut Row {
                cells: Cells::Sqlite(row),
                at: at.as_ref().map(|at| &at[..]),
            });
        }
    }
    Ok(received)
}
fn positions<'c, const NAMED: bool, const N: usize>(
    columns: &[&str],
    names: impl FnOnce() -> Vec<&'c str>,
) -> Option<[usize; N]> {
    if !NAMED {
        return None;
    }
    let names = names();
    let mut at = [usize::MAX; N];
    for (at, column) in at.iter_mut().zip(columns) {
        *at = names
            .iter()
            .position(|name| name == column)
            .unwrap_or(usize::MAX);
    }
    Some(at)
}
/// The SQL with the type of its PostgreSQL arrays, where only the values tell it.
fn typed_arrays<'s>(
    sql: &'s str,
    params: &[&dyn Param],
    dialect: impl FnOnce() -> &'static str,
) -> Cow<'s, str> {
    if sql.contains(PG_ARRAY_CAST_TOKEN) {
        Cow::Owned(crate::sql_render::resolve_pg_array_casts(
            sql,
            &values(params),
            dialect(),
        ))
    } else {
        Cow::Borrowed(sql)
    }
}
impl Options {
    fn intent(&self) -> StatementIntent {
        StatementIntent {
            write: self.write,
            db: self.db.map(str::to_string),
        }
    }
    fn check(&self, ctx: &ExecutionContext) -> Result<(), SqlFailure> {
        if self.write {
            ctx.check_not_over()?; // else it would be told to call transaction(), which it did
            check_write_allowed(ctx.in_transaction(), ctx.read_only())?;
        }
        Ok(())
    }
}

// ── The current row ──────────────────────────────────────────────────────────

/// The current row. Generated code reads its columns by their position in `columns`; which reader it uses follows from
/// the declared type and the database (`docs/architecture.md` §10.4).
// @implements FR-204
pub struct Row<'r> {
    cells: Cells<'r>,
    /// Where each column is in the result, when that was found by name.
    at: Option<&'r [usize]>,
}
enum Cells<'r> {
    Sqlite(&'r rusqlite::Row<'r>),
    #[cfg(feature = "livedb")]
    Postgres(livedb::PgRow<'r>),
    #[cfg(feature = "livedb")]
    Mysql(livedb::MyRow<'r>),
    Wire(Vec<Option<WireValue>>),
}
/// A cell read as the declared type. `Other` is everything else: another type, an absent column, a cell that came as a
/// wire value. It carries nothing, so that the result of the common case stays small; [`Row::other`] looks again.
pub(crate) enum Read<T> {
    Value(T),
    Null,
    Other,
}
impl<T> Read<T> {
    fn map<U>(self, f: impl FnOnce(T) -> U) -> Read<U> {
        match self {
            Read::Value(v) => Read::Value(f(v)),
            Read::Null => Read::Null,
            Read::Other => Read::Other,
        }
    }
}

/// A reader of a NOT NULL column, and its `opt_` twin, which reads NULL as `None`.
macro_rules! reader {
    ($(#[$doc:meta])* $name:ident, $opt:ident, $read:ident, $else:ident, $type:ty, $expected:literal) => {
        $(#[$doc])*
        #[inline(always)]
        pub fn $name(&mut self, i: usize, model: &str, field: &str) -> Result<$type, BehaviorError> {
            match self.$read(i) {
                Read::Value(v) => Ok(v),
                _ => required(self.other(i), $else, model, field, $expected),
            }
        }
        #[inline(always)]
        pub fn $opt(&mut self, i: usize, model: &str, field: &str) -> Result<Option<$type>, BehaviorError> {
            match self.$read(i) {
                Read::Value(v) => Ok(Some(v)),
                Read::Null => Ok(None),
                Read::Other => optional(self.other(i), $else, model, field, concat!("opt(", $expected, ")")),
            }
        }
    };
}
/// Only PostgreSQL has array columns.
macro_rules! read_list {
    ($name:ident, $type:ty, $element:ident) => {
        fn $name(&self, _i: usize) -> Read<Vec<$type>> {
            #[cfg(feature = "livedb")]
            if let Cells::Postgres(row) = &self.cells {
                return row.read(self.position(_i), |ty, raw, zone| {
                    livedb::pg_list(ty, raw, zone, livedb::$element)
                });
            }
            Read::Other
        }
    };
}
impl Row<'_> {
    reader!(
        /// An integer.
        int,
        opt_int,
        read_int,
        int_of,
        i64,
        "int"
    );
    reader!(
        /// A float.
        float,
        opt_float,
        read_float,
        float_of,
        f64,
        "float"
    );
    reader!(
        /// A text: also a date, a time, a decimal and a JSON column.
        string,
        opt_string,
        read_string,
        string_of,
        String,
        "string"
    );
    reader!(
        /// A text that SQLite may hold as a number: a decimal, or a JSON value that is one.
        number_text,
        opt_number_text,
        read_number_text,
        number_text_of,
        String,
        "string"
    );
    reader!(
        /// A boolean of PostgreSQL.
        bool,
        opt_bool,
        read_bool,
        bool_of,
        bool,
        "bool"
    );
    reader!(
        /// A boolean of MySQL or SQLite, which hold it as an integer: 0 is false, any other is true.
        bool_from_int,
        opt_bool_from_int,
        read_bool_from_int,
        bool_from_int_of,
        bool,
        "bool"
    );
    reader!(
        /// An array of integers.
        int_list,
        opt_int_list,
        read_int_list,
        int_list_of,
        Vec<i64>,
        "arr(int)"
    );
    reader!(
        /// An array of floats.
        float_list,
        opt_float_list,
        read_float_list,
        float_list_of,
        Vec<f64>,
        "arr(float)"
    );
    reader!(
        /// An array of texts, decimals, dates or JSON.
        string_list,
        opt_string_list,
        read_string_list,
        string_list_of,
        Vec<String>,
        "arr(string)"
    );
    reader!(
        /// An array of booleans.
        bool_list,
        opt_bool_list,
        read_bool_list,
        bool_list_of,
        Vec<bool>,
        "arr(bool)"
    );

    read_list!(read_int_list, i64, pg_int);
    read_list!(read_float_list, f64, pg_float);
    read_list!(read_string_list, String, pg_string);
    read_list!(read_bool_list, bool, pg_bool);

    #[inline(always)]
    fn position(&self, i: usize) -> usize {
        self.at.map_or(i, |at| at[i])
    }
    #[inline(always)]
    fn read_int(&self, i: usize) -> Read<i64> {
        match &self.cells {
            Cells::Sqlite(row) => match row.get_ref(self.position(i)) {
                Ok(ValueRef::Integer(v)) => Read::Value(v),
                Ok(ValueRef::Null) => Read::Null,
                _ => Read::Other,
            },
            #[cfg(feature = "livedb")]
            Cells::Postgres(row) => row.read(self.position(i), livedb::pg_int),
            #[cfg(feature = "livedb")]
            Cells::Mysql(row) => row.int(self.position(i)),
            Cells::Wire(_) => Read::Other,
        }
    }
    #[inline(always)]
    fn read_float(&self, i: usize) -> Read<f64> {
        match &self.cells {
            Cells::Sqlite(row) => match row.get_ref(self.position(i)) {
                Ok(ValueRef::Real(v)) => Read::Value(v),
                Ok(ValueRef::Null) => Read::Null,
                _ => Read::Other,
            },
            #[cfg(feature = "livedb")]
            Cells::Postgres(row) => row.read(self.position(i), livedb::pg_float),
            #[cfg(feature = "livedb")]
            Cells::Mysql(row) => row.float(self.position(i)),
            Cells::Wire(_) => Read::Other,
        }
    }
    #[inline(always)]
    fn read_string(&self, i: usize) -> Read<String> {
        match &self.cells {
            Cells::Sqlite(row) => match row.get_ref(self.position(i)) {
                Ok(ValueRef::Text(v)) => match std::str::from_utf8(v) {
                    Ok(v) => Read::Value(v.to_string()),
                    Err(_) => Read::Other,
                },
                Ok(ValueRef::Null) => Read::Null,
                _ => Read::Other,
            },
            #[cfg(feature = "livedb")]
            Cells::Postgres(row) => row.read(self.position(i), livedb::pg_string),
            #[cfg(feature = "livedb")]
            Cells::Mysql(row) => row.string(self.position(i)),
            Cells::Wire(_) => Read::Other,
        }
    }
    fn read_number_text(&self, i: usize) -> Read<String> {
        self.read_string(i) // a number is `other`'s
    }
    #[inline(always)]
    fn read_bool(&self, i: usize) -> Read<bool> {
        match &self.cells {
            #[cfg(feature = "livedb")]
            Cells::Postgres(row) => row.read(self.position(i), livedb::pg_bool),
            _ => {
                let _ = i;
                Read::Other
            }
        }
    }
    #[inline(always)]
    fn read_bool_from_int(&self, i: usize) -> Read<bool> {
        self.read_int(i).map(|v| v != 0)
    }
    /// Reads a cell again, in the form its value can say what type it has. `None` is an absent column.
    #[cold]
    fn other(&mut self, i: usize) -> Result<Option<WireValue>, SqlFailure> {
        let at = self.position(i);
        match &mut self.cells {
            Cells::Sqlite(row) => Ok(row.get_ref(at).ok().map(crate::driver::sqlite_wire)),
            #[cfg(feature = "livedb")]
            Cells::Postgres(row) => row.wire(at),
            #[cfg(feature = "livedb")]
            Cells::Mysql(row) => row.wire(at),
            Cells::Wire(cells) => Ok(cells.get_mut(i).and_then(Option::take)),
        }
    }
}

// A cell that is not the declared type at first sight, converted where the declared type allows it.

fn int_of(v: WireValue) -> Result<i64, WireValue> {
    v.int_or_none().ok_or(v)
}
fn float_of(v: WireValue) -> Result<f64, WireValue> {
    v.float_or_none().ok_or(v)
}
fn string_of(v: WireValue) -> Result<String, WireValue> {
    match v {
        WireValue::Str(s) => Ok(s.into_owned()),
        v => Err(v),
    }
}
fn number_text_of(v: WireValue) -> Result<String, WireValue> {
    match v {
        WireValue::Int(n) => Ok(n.to_string()),
        WireValue::Float(f) => Ok(js_number_text(f)),
        v => string_of(v),
    }
}
fn bool_of(v: WireValue) -> Result<bool, WireValue> {
    match v {
        WireValue::Bool(b) => Ok(b),
        v => Err(v),
    }
}
fn bool_from_int_of(v: WireValue) -> Result<bool, WireValue> {
    bool_of(v).or_else(|v| int_of(v).map(|n| n != 0))
}
fn list_of<T>(
    v: WireValue,
    element: fn(WireValue) -> Result<T, WireValue>,
) -> Result<Vec<T>, WireValue> {
    match v {
        WireValue::List(l) => l.items.into_iter().map(element).collect(),
        v => Err(v),
    }
}
fn int_list_of(v: WireValue) -> Result<Vec<i64>, WireValue> {
    list_of(v, int_of)
}
fn float_list_of(v: WireValue) -> Result<Vec<f64>, WireValue> {
    list_of(v, float_of)
}
fn string_list_of(v: WireValue) -> Result<Vec<String>, WireValue> {
    list_of(v, string_of)
}
fn bool_list_of(v: WireValue) -> Result<Vec<bool>, WireValue> {
    list_of(v, bool_of)
}
#[cold]
fn required<T>(
    cell: Result<Option<WireValue>, SqlFailure>,
    of: fn(WireValue) -> Result<T, WireValue>,
    model: &str,
    field: &str,
    expected: &str,
) -> Result<T, BehaviorError> {
    match cell? {
        Some(v) => of(v).map_err(|v| mismatch(model, field, expected, v)),
        None => Err(missing(model, field, expected)),
    }
}
#[cold]
fn optional<T>(
    cell: Result<Option<WireValue>, SqlFailure>,
    of: fn(WireValue) -> Result<T, WireValue>,
    model: &str,
    field: &str,
    expected: &str,
) -> Result<Option<T>, BehaviorError> {
    match cell? {
        Some(WireValue::Null) | None => Ok(None),
        Some(v) => of(v)
            .map(Some)
            .map_err(|v| mismatch(model, field, expected, v)),
    }
}
fn missing(model: &str, field: &str, expected: &str) -> BehaviorError {
    let message = format!("node '{model}': {field}: required field is absent");
    let detail = ErrorDetail {
        kind: Some(ErrorKind::MissingField),
        model: Some(model.into()),
        field: Some(field.into()),
        expected_type: Some(expected.into()),
        ..Default::default()
    };
    BehaviorError::with_detail("MISSING_PROP", message, detail)
}
fn mismatch(model: &str, field: &str, expected: &str, v: WireValue) -> BehaviorError {
    let (actual, raw) = match v {
        WireValue::Str(s) => ("S", s.into_owned()),
        WireValue::Int(n) => ("N", n.to_string()),
        WireValue::Float(f) => ("N", f.to_string()),
        WireValue::Bool(b) => ("BOOL", b.to_string()),
        WireValue::Null => ("NULL", "null".to_string()),
        WireValue::Row(_) => ("M", "[composite]".to_string()),
        WireValue::List(_) => ("L", "[composite]".to_string()),
    };
    let message = format!("node '{model}': {field}: expected {expected}, got {actual}");
    let detail = ErrorDetail {
        kind: Some(ErrorKind::TypeMismatch),
        model: Some(model.into()),
        field: Some(field.into()),
        expected_type: Some(expected.into()),
        actual_wire_type: Some(actual.into()),
        raw_value: Some(raw),
        ..Default::default()
    };
    BehaviorError::with_detail("TYPE_MISMATCH", message, detail)
}

// ── The values of a statement ────────────────────────────────────────────────

#[cfg(feature = "livedb")]
#[doc(hidden)]
pub use livedb::{MyQuery, PgFormat, PgOut, PgType, PgWritten};

/// A value of a statement: an integer, a float, a boolean, a text, an `Option` of one, a list of them (one array on
/// PostgreSQL, one JSON text elsewhere), or a list of tuples, which is one JSON text everywhere.
pub trait Param: Sync {
    /// The form [`Param::postgres`] writes for a `ty` parameter.
    #[cfg(feature = "livedb")]
    #[doc(hidden)]
    fn postgres_format(&self, ty: &PgType) -> PgFormat;
    #[cfg(feature = "livedb")]
    #[doc(hidden)]
    fn postgres(&self, ty: &PgType, out: &mut PgOut) -> PgWritten;
    #[cfg(feature = "livedb")]
    #[doc(hidden)]
    fn mysql<'q>(&'q self, q: MyQuery<'q>) -> MyQuery<'q>;
    #[doc(hidden)]
    fn sqlite(&self) -> ToSqlOutput<'_>;
    #[doc(hidden)]
    fn is_float(&self) -> bool {
        false
    }
    /// What a middleware sees.
    #[doc(hidden)]
    fn to_value(&self) -> Value;
}
/// A value that can be an element of a list, such as the keys that children are read by.
// @implements FR-202
pub trait Key: Param + Sized {
    #[doc(hidden)]
    fn json(&self, out: &mut String);
    /// MySQL keeps a boolean as 1 or 0, and compares it with the JSON element.
    #[doc(hidden)]
    fn mysql_json(&self, out: &mut String) {
        self.json(out);
    }
    #[doc(hidden)]
    fn is_null(&self) -> bool {
        false
    }
    /// The text PostgreSQL reads as this value.
    #[doc(hidden)]
    fn text(&self) -> Cow<'_, str>;
}

macro_rules! text {
    ($type:ty) => {
        impl Param for $type {
            #[cfg(feature = "livedb")]
            fn postgres_format(&self, ty: &PgType) -> PgFormat {
                livedb::text_format(ty)
            }
            #[cfg(feature = "livedb")]
            fn postgres(&self, _: &PgType, out: &mut PgOut) -> PgWritten {
                livedb::write_text(self, out)
            }
            #[cfg(feature = "livedb")]
            fn mysql<'q>(&'q self, q: MyQuery<'q>) -> MyQuery<'q> {
                q.bind::<&str>(self)
            }
            fn sqlite(&self) -> ToSqlOutput<'_> {
                ToSqlOutput::Borrowed(ValueRef::Text(self.as_bytes()))
            }
            fn to_value(&self) -> Value {
                Value::Str(self.to_string())
            }
        }
    };
}
text!(String);
text!(&str); // a constant of the statement
impl Key for String {
    fn json(&self, out: &mut String) {
        write_json_string(self, out);
    }
    fn text(&self) -> Cow<'_, str> {
        Cow::Borrowed(self)
    }
}

macro_rules! scalar {
    ($type:ty, $value:ident, $format:ident, $write:ident, sqlite $sqlite:expr, mysql $mysql:expr, json $json:expr, text $text:expr $(, $also:item)?) => {
        impl Param for $type {
            #[cfg(feature = "livedb")]
            fn postgres_format(&self, ty: &PgType) -> PgFormat {
                livedb::$format(ty)
            }
            #[cfg(feature = "livedb")]
            fn postgres(&self, ty: &PgType, out: &mut PgOut) -> PgWritten {
                livedb::$write(*self, ty, out)
            }
            #[cfg(feature = "livedb")]
            fn mysql<'q>(&'q self, q: MyQuery<'q>) -> MyQuery<'q> {
                q.bind(($mysql)(*self))
            }
            fn sqlite(&self) -> ToSqlOutput<'_> {
                ToSqlOutput::Owned(($sqlite)(*self))
            }
            fn is_float(&self) -> bool {
                matches!(Value::$value(*self), Value::Float(_))
            }
            fn to_value(&self) -> Value {
                Value::$value(*self)
            }
        }
        impl Key for $type {
            fn json(&self, out: &mut String) {
                ($json)(*self, out);
            }
            fn text(&self) -> Cow<'_, str> {
                Cow::Owned(($text)(*self))
            }
            $($also)?
        }
    };
}
scalar!(i64, Int, int_format, write_int, sqlite SqliteValue::Integer, mysql std::convert::identity::<i64>, json |v: i64, out: &mut String| { let _ = write!(out, "{v}"); }, text |v: i64| v.to_string());
scalar!(f64, Float, float_format, write_float, sqlite SqliteValue::Real, mysql std::convert::identity::<f64>, json write_float_json, text pg_float_text);
scalar!(bool, Bool, bool_format, write_bool, sqlite |v| SqliteValue::Integer(i64::from(v)), mysql i64::from, json |v, out: &mut String| out.push_str(if v { "true" } else { "false" }), text |v: bool| v.to_string(),
fn mysql_json(&self, out: &mut String) {
    out.push(if *self { '1' } else { '0' });
});
fn write_float_json(v: f64, out: &mut String) {
    write_float(v, out);
}
pub(crate) fn pg_float_text(v: f64) -> String {
    match v {
        _ if v.is_nan() => "NaN".into(),
        _ if v.is_infinite() => if v > 0.0 { "Infinity" } else { "-Infinity" }.into(),
        _ => v.to_string(),
    }
}

impl<T: Param> Param for Option<T> {
    #[cfg(feature = "livedb")]
    fn postgres_format(&self, ty: &PgType) -> PgFormat {
        self.as_ref()
            .map_or(PgFormat::Binary, |v| v.postgres_format(ty))
    }
    #[cfg(feature = "livedb")]
    fn postgres(&self, ty: &PgType, out: &mut PgOut) -> PgWritten {
        self.as_ref()
            .map_or(Ok(tokio_postgres::types::IsNull::Yes), |v| {
                v.postgres(ty, out)
            })
    }
    #[cfg(feature = "livedb")]
    fn mysql<'q>(&'q self, q: MyQuery<'q>) -> MyQuery<'q> {
        match self {
            Some(v) => v.mysql(q),
            None => q.bind(None::<String>),
        }
    }
    fn sqlite(&self) -> ToSqlOutput<'_> {
        self.as_ref()
            .map_or(ToSqlOutput::Borrowed(ValueRef::Null), Param::sqlite)
    }
    fn is_float(&self) -> bool {
        self.as_ref().is_some_and(Param::is_float)
    }
    fn to_value(&self) -> Value {
        self.as_ref().map_or(Value::Null, Param::to_value)
    }
}

/// An element that may be NULL: a column of a batch write.
impl<T: Key> Key for Option<T> {
    fn json(&self, out: &mut String) {
        match self {
            Some(v) => v.json(out),
            None => out.push_str("null"),
        }
    }
    fn mysql_json(&self, out: &mut String) {
        match self {
            Some(v) => v.mysql_json(out),
            None => out.push_str("null"),
        }
    }
    fn is_null(&self) -> bool {
        self.is_none()
    }
    fn text(&self) -> Cow<'_, str> {
        self.as_ref().map_or(Cow::Borrowed("NULL"), Key::text)
    }
}
impl<T: Key> Param for Vec<T> {
    #[cfg(feature = "livedb")]
    fn postgres_format(&self, ty: &PgType) -> PgFormat {
        livedb::list_format(self, ty)
    }
    #[cfg(feature = "livedb")]
    fn postgres(&self, ty: &PgType, out: &mut PgOut) -> PgWritten {
        livedb::write_list(self, ty, out)
    }
    #[cfg(feature = "livedb")]
    fn mysql<'q>(&'q self, q: MyQuery<'q>) -> MyQuery<'q> {
        q.bind(json(self, Key::mysql_json))
    }
    fn sqlite(&self) -> ToSqlOutput<'_> {
        ToSqlOutput::Owned(SqliteValue::Text(json(self, Key::json)))
    }
    fn to_value(&self) -> Value {
        Value::Arr(self.iter().map(Param::to_value).collect())
    }
}
pub(crate) fn json<T>(list: &[T], element: impl Fn(&T, &mut String)) -> String {
    let mut out = String::with_capacity(list.len() * 6 + 2);
    out.push('[');
    for (i, v) in list.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        element(v, &mut out);
    }
    out.push(']');
    out
}

/// A list of composite keys whose columns are of one type, `[[1,2],[2,1]]`.
impl<T: Key> Param for Vec<Vec<T>> {
    #[cfg(feature = "livedb")]
    fn postgres_format(&self, ty: &PgType) -> PgFormat {
        livedb::text_format(ty)
    }
    #[cfg(feature = "livedb")]
    fn postgres(&self, _: &PgType, out: &mut PgOut) -> PgWritten {
        livedb::write_text(&json_lists(self), out)
    }
    #[cfg(feature = "livedb")]
    fn mysql<'q>(&'q self, q: MyQuery<'q>) -> MyQuery<'q> {
        q.bind(json_lists(self))
    }
    fn sqlite(&self) -> ToSqlOutput<'_> {
        ToSqlOutput::Owned(SqliteValue::Text(json_lists(self)))
    }
    fn to_value(&self) -> Value {
        Value::Str(json_lists(self))
    }
}
fn json_lists<T: Key>(lists: &[Vec<T>]) -> String {
    json(lists, |list, out| out.push_str(&json(list, Key::json)))
}

/// A list of composite keys whose columns are of several types, `[[1,"a"],[2,"b"]]`.
macro_rules! composite {
    ($($t:ident $i:tt),+) => {
        impl<$($t: Key),+> Param for Vec<($($t,)+)> {
            #[cfg(feature = "livedb")]
            fn postgres_format(&self, ty: &PgType) -> PgFormat {
                livedb::text_format(ty)
            }
            #[cfg(feature = "livedb")]
            fn postgres(&self, _: &PgType, out: &mut PgOut) -> PgWritten {
                livedb::write_text(&json(self, |v, out| composite!(@tuple v, out, $($i)+)), out)
            }
            #[cfg(feature = "livedb")]
            fn mysql<'q>(&'q self, q: MyQuery<'q>) -> MyQuery<'q> {
                q.bind(json(self, |v, out| composite!(@tuple v, out, $($i)+)))
            }
            fn sqlite(&self) -> ToSqlOutput<'_> {
                ToSqlOutput::Owned(SqliteValue::Text(json(self, |v, out| composite!(@tuple v, out, $($i)+))))
            }
            fn to_value(&self) -> Value {
                Value::Str(json(self, |v, out| composite!(@tuple v, out, $($i)+)))
            }
        }
    };
    (@tuple $v:ident, $out:ident, $first:tt $($i:tt)*) => {{
        $out.push('[');
        $v.$first.json($out);
        $($out.push(','); $v.$i.json($out);)*
        $out.push(']');
    }};
}
composite!(A 0, B 1);
composite!(A 0, B 1, C 2);
composite!(A 0, B 1, C 2, D 3);

/// A value whose type is known only at run time: the parameters of a statement of your own.
impl Param for Value {
    #[cfg(feature = "livedb")]
    fn postgres_format(&self, ty: &PgType) -> PgFormat {
        match self {
            Value::Null => PgFormat::Binary,
            Value::Bool(v) => v.postgres_format(ty),
            Value::Int(v) => v.postgres_format(ty),
            Value::Float(v) => v.postgres_format(ty),
            Value::Str(_) | Value::Obj(_) => livedb::text_format(ty),
            Value::Arr(v) => livedb::list_format(v, ty),
        }
    }
    #[cfg(feature = "livedb")]
    fn postgres(&self, ty: &PgType, out: &mut PgOut) -> PgWritten {
        match self {
            Value::Null => Ok(tokio_postgres::types::IsNull::Yes),
            Value::Bool(v) => v.postgres(ty, out),
            Value::Int(v) => v.postgres(ty, out),
            Value::Float(v) => v.postgres(ty, out),
            Value::Str(v) => livedb::write_text(v, out),
            Value::Arr(v) => livedb::write_list(v, ty, out),
            Value::Obj(_) => livedb::write_text(&self.text(), out),
        }
    }
    #[cfg(feature = "livedb")]
    fn mysql<'q>(&'q self, q: MyQuery<'q>) -> MyQuery<'q> {
        match self {
            Value::Null => q.bind(None::<String>),
            Value::Bool(v) => v.mysql(q),
            Value::Int(v) => v.mysql(q),
            Value::Float(v) => v.mysql(q),
            Value::Str(v) => q.bind(v.as_str()),
            Value::Arr(v) => q.bind(json(v, Key::mysql_json)),
            Value::Obj(_) => q.bind(self.text().into_owned()),
        }
    }
    fn sqlite(&self) -> ToSqlOutput<'_> {
        match self {
            Value::Null => ToSqlOutput::Borrowed(ValueRef::Null),
            Value::Bool(v) => v.sqlite(),
            Value::Int(v) => v.sqlite(),
            Value::Float(v) => v.sqlite(),
            Value::Str(v) => v.sqlite(),
            Value::Arr(_) | Value::Obj(_) => {
                ToSqlOutput::Owned(SqliteValue::Text(self.text().into_owned()))
            }
        }
    }
    fn is_float(&self) -> bool {
        matches!(self, Value::Float(_))
    }
    fn to_value(&self) -> Value {
        self.clone()
    }
}
impl Key for Value {
    fn json(&self, out: &mut String) {
        write_value(self, out);
    }
    fn mysql_json(&self, out: &mut String) {
        match self {
            Value::Bool(v) => v.mysql_json(out),
            v => v.json(out),
        }
    }
    fn text(&self) -> Cow<'_, str> {
        match self {
            Value::Str(v) => Cow::Borrowed(v),
            Value::Float(v) => Cow::Owned(pg_float_text(*v)),
            v => {
                let mut out = String::new();
                write_value(v, &mut out);
                Cow::Owned(out)
            }
        }
    }
}

pub(crate) fn bind(stmt: &mut rusqlite::Statement, params: &[&dyn Param]) -> rusqlite::Result<()> {
    if stmt.parameter_count() != params.len() {
        return Err(rusqlite::Error::InvalidParameterCount(
            params.len(),
            stmt.parameter_count(),
        ));
    }
    for (i, p) in params.iter().enumerate() {
        stmt.raw_bind_parameter(i + 1, Bound(p.sqlite()))?;
    }
    Ok(())
}
struct Bound<'a>(ToSqlOutput<'a>);
impl rusqlite::ToSql for Bound<'_> {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(match &self.0 {
            ToSqlOutput::Borrowed(v) => ToSqlOutput::Borrowed(*v),
            ToSqlOutput::Owned(v) => ToSqlOutput::Borrowed(v.into()),
            _ => ToSqlOutput::Borrowed(ValueRef::Null),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The same text, whether the columns of a key are of one type or of several.
    #[test]
    fn the_json_of_composite_keys() {
        let text = |keys: &dyn Param| match keys.to_value() {
            Value::Str(text) => text,
            _ => panic!("a text"),
        };
        assert_eq!(text(&vec![vec![1, 2], vec![-2, 1]]), "[[1,2],[-2,1]]");
        assert_eq!(text(&vec![(1, 2), (-2, 1)]), "[[1,2],[-2,1]]");
        let names = vec![vec!["a\"b".to_string(), "é".to_string()]];
        assert_eq!(text(&names), "[[\"a\\\"b\",\"é\"]]");
        assert_eq!(text(&Vec::<Vec<i64>>::new()), "[]");
    }

    /// The text of a batch, byte for byte: a statement compares and stores parts of it.
    #[test]
    fn the_json_of_a_batch() {
        assert_eq!(json_rows(&[] as &[()], |_, ()| {}), "[]");
        assert_eq!(json_rows(&[()], |_, ()| {}), "[{}]");
        let texts = json_rows(
            &[
                "a\"b\\c/d",
                "\n\r\t\u{8}\u{c}\u{1}\u{1f}\u{7f}",
                "é漢🙂\u{2028}",
            ],
            |w, v| w.text("t\"", v),
        );
        assert_eq!(texts, "[{\"t\\\"\":\"a\\\"b\\\\c/d\"},{\"t\\\"\":\"\\n\\r\\t\\b\\f\\u0001\\u001f\u{7f}\"},{\"t\\\"\":\"é漢🙂\u{2028}\"}]");
        // A number has no exponent, and a whole one no point. The databases read the same number from `1e-7`.
        let floats = [
            1.5,
            2.0,
            -0.0,
            0.1 + 0.2,
            1e-7,
            1e21,
            9_007_199_254_740_993.0,
            -9.3e18,
        ];
        let text = json_rows(&floats, |w, v| w.float("f", *v));
        assert_eq!(
            text,
            r#"[{"f":1.5},{"f":2},{"f":0},{"f":0.30000000000000004},{"f":0.0000001},{"f":1000000000000000000000},{"f":9007199254740992},{"f":-9300000000000000000}]"#
        );
        let row = json_rows(&[()], |w, ()| {
            w.int("i", i64::MIN);
            w.bool("b", false);
            w.opt_text("t", None);
            w.opt_int("oi", Some(1));
            w.opt_float("of", None);
            w.opt_bool("ob", Some(true));
        });
        assert_eq!(
            row,
            r#"[{"i":-9223372036854775808,"b":false,"t":null,"oi":1,"of":null,"ob":true}]"#
        );
        // The list that a statement of your own is given is written the same way.
        assert_eq!(
            json(
                &[
                    Value::Float(-0.0),
                    Value::Float(1e-7),
                    Value::Str("a/b".into())
                ],
                Key::json
            ),
            r#"[0,0.0000001,"a/b"]"#
        );
    }

    #[test]
    fn the_optional_conditions_of_a_statement() {
        let (a, b, limit) = (1i64, Some("x".to_string()), 5i64);
        let sql = |skip_a, skip_b, lead| {
            let (sql, params) = dynamic_where(
                "SELECT 1 FROM t",
                &[],
                &[
                    (skip_a, "a = ?", &[&a]),
                    (skip_b, "(b = ? OR b = ?)", &[&b, &b]),
                ],
                lead,
                " LIMIT ?",
                &[&limit],
            );
            (sql, params.len())
        };
        assert_eq!(
            sql(true, true, "WHERE"),
            ("SELECT 1 FROM t LIMIT ?".into(), 1)
        );
        assert_eq!(
            sql(false, true, "WHERE"),
            ("SELECT 1 FROM t WHERE a = ? LIMIT ?".into(), 2)
        );
        assert_eq!(
            sql(true, false, "AND"),
            ("SELECT 1 FROM t AND (b = ? OR b = ?) LIMIT ?".into(), 3)
        );
        assert_eq!(
            sql(false, false, "WHERE"),
            (
                "SELECT 1 FROM t WHERE a = ? AND (b = ? OR b = ?) LIMIT ?".into(),
                4
            )
        );
    }
}
