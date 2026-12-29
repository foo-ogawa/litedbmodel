//! The leaves a read runs on, for the code bc generates: `query`, `distinct` and `tuples` of
//! `src/scp/leaf-transport.ts`, and the types they share with that code.
//!
//! A read makes the declared struct of each row straight from its cells: a driver hands each row it has to the [`Each`]
//! of the statement's [`ReadSpec`], which reads it with ONE [`Reader`]. Where a middleware is to see the rows, or the
//! driver is the application's own, they are records first, and the same `Reader` reads those.

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::rc::Rc;
use std::slice::ChunksExact;

use crate::cast::{bool_of, number_text, CastColumns};
use crate::cell::{WireRow, WireValue};
use crate::errors::SqlFailure;
use crate::leaves::{self, CapGuard, ExecOptions, MethodSite};
use crate::middleware::{raw_execute_on, RawResult};
use crate::seam::{self, ExecutionContext, ReadSpec};
use crate::sql_render::final_sql;
use crate::tx_options::TransactionOptions;
use crate::value::Value;
use crate::wire::BehaviorError;

// ── what the generated code hands a statement leaf ───────────────────────────────────────────────

/// A value the generated code binds, of any type.
#[derive(Clone, Debug)]
pub struct Param(Value);

macro_rules! param_from {
    ($($ty:ty => $variant:ident),*) => {$(
        impl From<$ty> for Param {
            fn from(v: $ty) -> Self {
                Param(Value::$variant(v))
            }
        }
    )*};
}
param_from!(i64 => Int, f64 => Float, bool => Bool, String => Str);

impl<T> From<Option<T>> for Param
where
    Param: From<T>,
{
    fn from(v: Option<T>) -> Self {
        v.map_or(Param(Value::Null), Param::from)
    }
}

impl<T> From<Vec<T>> for Param
where
    Param: From<T>,
{
    fn from(v: Vec<T>) -> Self {
        Param(Value::Arr(
            v.into_iter().map(|x| Param::from(x).0).collect(),
        ))
    }
}

impl From<Vec<(&'static str, Param)>> for Param {
    fn from(fields: Vec<(&'static str, Param)>) -> Self {
        let fields = fields.into_iter().map(|(k, v)| (k.to_string(), v.0));
        Param(Value::Obj(fields.collect()))
    }
}

/// What a statement carries besides its text and values.
#[derive(Clone, Default)]
pub struct _ExecOptions {
    pub db: Option<String>,
    pub parts: Option<Vec<_StatementPart>>,
    pub guard: Option<_CapGuard>,
    pub cast: Option<_CastColumns>,
}

/// A part of a statement whose items may be left out.
#[allow(non_snake_case)]
#[derive(Clone, Default)]
pub struct _StatementPart {
    pub lead: String,
    pub join: String,
    pub items: Vec<_PartItem>,
    pub tail: String,
    pub tailParams: Vec<Param>,
    pub needed: bool,
}

/// One item of a [`_StatementPart`].
#[derive(Clone, Default)]
pub struct _PartItem {
    pub skipped: bool,
    pub sql: String,
    pub params: Vec<Param>,
}

/// The row cap of a statement.
#[derive(Clone, Default)]
pub struct _CapGuard {
    pub limit: i64,
    pub model: Option<String>,
    pub relation: String,
}

/// The columns whose declared type the database does not have.
#[derive(Clone, Default)]
pub struct _CastColumns {
    pub bool: Option<Vec<String>>,
    pub text: Option<Vec<String>>,
    pub passthrough: Option<Vec<String>>,
}

/// What a write on MySQL yields the primary keys of its rows by.
#[allow(non_snake_case)]
#[derive(Clone, Default)]
pub struct _WrittenKeys {
    pub idColumn: String,
    pub before: Option<_KeyRead>,
    pub after: Option<_KeyRead>,
    pub anchorSql: String,
    pub counted: bool,
    pub skipsDuplicate: bool,
    pub duplicates: Option<_KeyRead>,
}

/// A read of primary keys on MySQL.
#[derive(Clone, Default)]
pub struct _KeyRead {
    pub sql: String,
    pub params: Vec<Param>,
    pub tail: String,
}

/// The options of [`run_in_transaction`].
#[allow(non_snake_case)]
#[derive(Clone, Default)]
pub struct _TransactionOptions {
    pub retryOnError: Option<bool>,
    pub retryLimit: Option<i64>,
    pub retryDuration: Option<i64>,
    pub rollbackOnly: Option<bool>,
}

fn cells_of(params: Vec<Param>) -> Vec<WireValue> {
    params.into_iter().map(|p| p.0.into()).collect()
}

fn record<const N: usize>(fields: [(&'static str, WireValue); N]) -> WireRow {
    WireRow {
        entries: fields.map(|(k, v)| (Cow::Borrowed(k), v)).into(),
    }
}

fn list_of(items: Vec<WireValue>) -> WireValue {
    WireValue::List(crate::cell::WireList { items })
}

/// The part as the statement leaves take it.
fn part_of(part: _StatementPart) -> WireRow {
    let item = |i: _PartItem| {
        WireValue::Row(record([
            ("skipped", WireValue::Bool(i.skipped)),
            ("sql", WireValue::Str(i.sql.into())),
            ("params", list_of(cells_of(i.params))),
        ]))
    };
    record([
        ("lead", WireValue::Str(part.lead.into())),
        ("join", WireValue::Str(part.join.into())),
        ("items", list_of(part.items.into_iter().map(item).collect())),
        ("tail", WireValue::Str(part.tail.into())),
        ("tailParams", list_of(cells_of(part.tailParams))),
        ("needed", WireValue::Bool(part.needed)),
    ])
}

/// The options as the statement leaves take them.
fn options_of(opts: Option<_ExecOptions>) -> ExecOptions {
    let opts = opts.unwrap_or_default();
    ExecOptions {
        db: opts.db,
        parts: opts.parts.map(|p| p.into_iter().map(part_of).collect()),
        guard: opts.guard.map(|g| CapGuard {
            limit: g.limit,
            model: g.model,
            relation: g.relation,
        }),
        cast: opts.cast.map(|c| CastColumns {
            bools: c.bool.unwrap_or_default(),
            texts: c.text.unwrap_or_default(),
            passthroughs: c.passthrough.unwrap_or_default(),
        }),
        fields: &[],
    }
}

/// The keys as the statement leaves take them.
fn keys_of(keys: _WrittenKeys) -> WireRow {
    let read = |r: Option<_KeyRead>| {
        r.map_or(WireValue::Null, |r| {
            WireValue::Row(record([
                ("sql", WireValue::Str(r.sql.into())),
                ("params", list_of(cells_of(r.params))),
                ("tail", WireValue::Str(r.tail.into())),
            ]))
        })
    };
    record([
        ("idColumn", WireValue::Str(keys.idColumn.into())),
        ("before", read(keys.before)),
        ("after", read(keys.after)),
        ("anchorSql", WireValue::Str(keys.anchorSql.into())),
        ("counted", WireValue::Bool(keys.counted)),
        ("skipsDuplicate", WireValue::Bool(keys.skipsDuplicate)),
        ("duplicates", read(keys.duplicates)),
    ])
}

// ── the row of a statement, as the generated code reads it ───────────────────────────────────────

/// A column the generated code reads: its name, and its declared type.
#[derive(Debug)]
pub struct Field {
    pub name: &'static str,
    pub kind: &'static str,
    pub nullable: bool,
    pub optional: bool,
    pub children: &'static [Field],
}

/// Why a [`Reader`] gives no value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    /// The statement has no such column.
    Missing,
    Null,
    /// A value of another type.
    WrongType,
}

#[derive(Clone, Copy, PartialEq)]
enum CastTo {
    None,
    Bool,
    Text,
}

/// The number a NUMERIC of PostgreSQL has as its text.
// @implements COL-8
fn numeric_of(text: &str) -> Option<f64> {
    let digits = text
        .bytes()
        .all(|b| b.is_ascii_digit() || b == b'.' || b == b'-');
    let named = matches!(text, "NaN" | "Infinity" | "-Infinity");
    (digits || named).then(|| text.parse().ok()).flatten()
}

type ReadCell<'a> = &'a dyn Fn(usize) -> Result<WireValue, SqlFailure>;

/// Reads one row, a column by its number in the [`Field`] list.
pub struct Reader<'a>(Source<'a>);

enum Source<'a> {
    Row {
        /// The value of a column of the statement, by its position there.
        cell: ReadCell<'a>,
        /// Where each field is in the row, `usize::MAX` when it is not there.
        pos: &'a [usize],
        casts: &'a [CastTo],
        /// The failure to read a cell: that of the statement.
        failed: &'a RefCell<Option<SqlFailure>>,
    },
    /// An element of a list, its only field.
    Item(RefCell<WireValue>),
}

impl Reader<'_> {
    fn value(&self, i: usize) -> Result<WireValue, State> {
        let value = match &self.0 {
            Source::Row { pos, .. } if pos[i] == usize::MAX => return Err(State::Missing),
            Source::Row {
                cell,
                pos,
                casts,
                failed,
            } => {
                let v = cell(pos[i]).map_err(|e| {
                    failed.borrow_mut().get_or_insert(e);
                    State::WrongType
                })?;
                match casts.get(i) {
                    Some(CastTo::Bool) => bool_of(&v).unwrap_or(v),
                    Some(CastTo::Text) => number_text(&v).unwrap_or(v),
                    _ => v,
                }
            }
            Source::Item(v) => v.replace(WireValue::Null),
        };
        match value {
            WireValue::Null => Err(State::Null),
            v => Ok(v),
        }
    }

    fn typed<T>(
        &self,
        i: usize,
        of: impl FnOnce(WireValue) -> Result<T, WireValue>,
    ) -> Result<T, State> {
        of(self.value(i)?).map_err(|v| {
            if let Source::Item(item) = &self.0 {
                item.replace(v);
            }
            State::WrongType
        })
    }

    /// An integer. A whole number the driver has as a float is one, and so are the digits of one: a sum of PostgreSQL and
    /// MySQL is a decimal.
    pub fn int(&self, i: usize) -> Result<i64, State> {
        self.typed(i, |v| match v {
            WireValue::Int(n) => Ok(n),
            // Both bounds are exactly representable; `as` saturates outside them.
            WireValue::Float(f)
                if f.fract() == 0.0
                    && (-9_223_372_036_854_775_808.0..9_223_372_036_854_775_808.0).contains(&f) =>
            {
                Ok(f as i64)
            }
            WireValue::Str(s) if !s.starts_with('+') => s.parse().map_err(|_| WireValue::Str(s)),
            v => Err(v),
        })
    }

    pub fn float(&self, i: usize) -> Result<f64, State> {
        self.typed(i, |v| match v {
            WireValue::Float(f) => Ok(f),
            WireValue::Int(n) => Ok(n as f64),
            // PostgreSQL gives an element of a NUMERIC array as its text.
            WireValue::Str(s) if self.is_element() => numeric_of(&s).ok_or(WireValue::Str(s)),
            v => Err(v),
        })
    }

    fn is_element(&self) -> bool {
        matches!(self.0, Source::Item(_))
    }

    pub fn boolean(&self, i: usize) -> Result<bool, State> {
        self.typed(i, |v| match v {
            WireValue::Bool(b) => Ok(b),
            v => Err(v),
        })
    }

    pub fn text(&self, i: usize) -> Result<String, State> {
        self.typed(i, |v| match v {
            WireValue::Str(s) => Ok(s.into_owned()),
            v => Err(v),
        })
    }

    /// The elements of a PostgreSQL array, or on SQLite and MySQL, which have none, of the text of a JSON list: each a row of one
    /// field.
    pub fn list(&self, i: usize) -> Result<Vec<Reader<'static>>, State> {
        let items = self.typed(i, |v| match v {
            WireValue::List(l) => Ok(l.items),
            WireValue::Str(s) => crate::value_codec::json_list(&s).ok_or(WireValue::Str(s)),
            v => Err(v),
        })?;
        Ok(items
            .into_iter()
            .map(|v| Reader(Source::Item(RefCell::new(v))))
            .collect())
    }

    /// The type of the value in field `i`, and the value as text, for the failure of a [`State::WrongType`].
    pub fn describe(&self, i: usize) -> (String, String) {
        let (kind, text) = match self.value(i) {
            Ok(WireValue::Int(n)) => ("number", n.to_string()),
            Ok(WireValue::Float(f)) => ("number", f.to_string()),
            Ok(WireValue::Bool(b)) => ("boolean", b.to_string()),
            Ok(WireValue::Str(s)) => ("string", s.into_owned()),
            Ok(v) => {
                let kind = match v {
                    WireValue::List(_) => "array",
                    _ => "object",
                };
                (kind, crate::value_codec::json_document(&v.into()))
            }
            Err(_) => ("null", "null".into()),
        };
        (kind.into(), text)
    }
}

// ── the rows of a statement, read as the driver has them ─────────────────────────────────────────

/// Takes the rows of a statement as the driver reads them ([`ReadSpec::each`]): the statement then yields none.
#[derive(Clone)]
pub struct Each(Rc<dyn EachRow>);

impl std::fmt::Debug for Each {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Each")
    }
}

trait EachRow {
    /// Forget the rows so far.
    fn restart(&self);
    /// The rows that follow have these columns.
    fn columns(&self, names: &mut dyn Iterator<Item = &str>);
    fn row(&self, cell: ReadCell<'_>) -> Result<(), SqlFailure>;
}

impl Each {
    /// The rows that follow have these columns, and replace those of an earlier run of the statement.
    pub(crate) fn begin<'n>(&self, mut names: impl Iterator<Item = &'n str>) {
        self.0.restart();
        self.0.columns(&mut names);
    }

    pub(crate) fn row(
        &self,
        cell: impl Fn(usize) -> Result<WireValue, SqlFailure>,
    ) -> Result<(), SqlFailure> {
        self.0.row(&cell)
    }
}

pub(crate) type ReadRow<T> = fn(&Reader<'_>) -> Result<T, BehaviorError>;

/// The `T`s of the rows of a statement.
struct Collected<T> {
    fields: &'static [Field],
    casts: Vec<CastTo>,
    read: ReadRow<T>,
    so_far: RefCell<SoFar<T>>,
}

struct SoFar<T> {
    pos: Vec<usize>,
    count: usize,
    rows: Vec<T>,
    /// The first row that is not a `T`: the cap of the statement comes before it.
    failed: Option<BehaviorError>,
}

impl<T> SoFar<T> {
    fn new() -> Self {
        SoFar {
            pos: Vec::new(),
            count: 0,
            rows: Vec::new(),
            failed: None,
        }
    }
}

impl<T> EachRow for Collected<T> {
    fn restart(&self) {
        self.so_far.replace(SoFar::new());
    }

    fn columns(&self, names: &mut dyn Iterator<Item = &str>) {
        let mut pos = vec![usize::MAX; self.fields.len()];
        for (at, name) in names.enumerate() {
            // Of two columns of one name the later one is the value.
            for (to, _) in (pos.iter_mut().zip(self.fields)).filter(|(_, f)| f.name == name) {
                *to = at;
            }
        }
        self.so_far.borrow_mut().pos = pos;
    }

    fn row(&self, cell: ReadCell<'_>) -> Result<(), SqlFailure> {
        let so_far = &mut *self.so_far.borrow_mut();
        so_far.count += 1;
        if so_far.failed.is_some() {
            return Ok(());
        }
        let failed = RefCell::new(None);
        let made = (self.read)(&Reader(Source::Row {
            cell,
            pos: &so_far.pos,
            casts: &self.casts,
            failed: &failed,
        }));
        if let Some(e) = failed.into_inner() {
            return Err(e);
        }
        match made {
            Ok(v) => so_far.rows.push(v),
            Err(e) => so_far.failed = Some(e),
        }
        Ok(())
    }
}

// ── the leaves ───────────────────────────────────────────────────────────────────────────────────

/// The `query` leaf, a READ: build the statement from `sql` and `opts.parts`, bind `params`, run it through the central
/// seam on the ambient context, and make a `T` of each row with `read`. `call` / `lead` / `at` / `params_at` are the
/// per-kind middleware's constants. A failure of `read` is returned as it is, after the row cap is checked.
#[allow(clippy::too_many_arguments)]
pub fn query<T: 'static>(
    sql: &str,
    params: Vec<Param>,
    call: &str,
    lead: &str,
    at: i64,
    params_at: i64,
    opts: Option<_ExecOptions>,
    fields: &'static [Field],
    read: ReadRow<T>,
) -> Result<Vec<T>, BehaviorError> {
    let mut opts = options_of(opts);
    opts.fields = fields;
    let guard = opts.guard.take();
    let site = MethodSite {
        call,
        lead,
        at,
        params_at,
    };
    collected(fields, read, opts.cast.as_ref(), guard.as_ref(), |each| {
        leaves::with_context_of(opts.db.as_deref(), |ctx| {
            run_query(ctx, sql, params, opts.clone(), site, each)
        })
    })
}

/// The `T`s of the rows `run` gives an [`Each`].
fn collected<T: 'static>(
    fields: &'static [Field],
    read: ReadRow<T>,
    cast: Option<&CastColumns>,
    guard: Option<&CapGuard>,
    run: impl FnOnce(&Each) -> Result<(), BehaviorError>,
) -> Result<Vec<T>, BehaviorError> {
    let collected = Rc::new(Collected {
        fields,
        casts: cast.map_or_else(Vec::new, |c| casts_of(c, fields)),
        read,
        so_far: RefCell::new(SoFar::new()),
    });
    run(&Each(collected.clone()))?;
    let so_far = collected.so_far.replace(SoFar::new());
    leaves::check_cap(so_far.count, guard)?;
    so_far.failed.map_or(Ok(so_far.rows), Err)
}

fn casts_of(cast: &CastColumns, fields: &[Field]) -> Vec<CastTo> {
    let has = |names: &[String], f: &Field| names.iter().any(|c| c == f.name);
    (fields.iter())
        .map(|f| match () {
            () if has(&cast.texts, f) => CastTo::Text,
            () if has(&cast.bools, f) => CastTo::Bool,
            () => CastTo::None,
        })
        .collect()
}

/// Run the statement of [`query`], its rows to `each`.
fn run_query(
    ctx: &ExecutionContext<'_, '_>,
    sql: &str,
    params: Vec<Param>,
    opts: ExecOptions,
    site: MethodSite,
    each: &Each,
) -> Result<(), BehaviorError> {
    let hooked = crate::middleware::method_hooks_registered();
    let bytes = opts
        .cast
        .as_ref()
        .is_some_and(|c| !c.passthroughs.is_empty());
    if hooked
        || bytes
        || !crate::middleware::active_sql_hooks().is_empty()
        || !ctx.middleware().is_empty()
    {
        let params = cells_of(params);
        let rows = if hooked {
            leaves::method_rows(ctx, sql, params, opts, false, None, site)?
        } else {
            leaves::rows_of(ctx, sql, params, opts, false, None, |s, p, i| {
                seam::execute(ctx, s, p, i)
            })?
        };
        return records(rows, each);
    }
    let mut intent = leaves::statement_intent(false, opts.db);
    intent.read = Some(ReadSpec {
        each: Some(each.clone()),
        numbers: opts.fields,
        ..ReadSpec::default()
    });
    let rows = if opts.parts.is_none() {
        let mut values: Vec<Value> = params.into_iter().map(|p| p.0).collect();
        let sql = final_sql(sql, ctx.dialect(&intent), &mut values);
        seam::execute(ctx, &sql, &values, &intent)
    } else {
        let Some((sql, params)) = leaves::statement(sql, cells_of(params), opts.parts) else {
            return Ok(());
        };
        leaves::prepared(ctx, &sql, params, &intent)
            .and_then(|(sql, values)| seam::execute(ctx, &sql, &values, &intent))
    };
    // A driver of the application's own knows nothing of `each`.
    records(rows.map_err(leaves::sql_failure_to_behavior_error)?, each)
}

/// Rows that are records: those a middleware saw.
fn records(rows: Vec<WireValue>, each: &Each) -> Result<(), BehaviorError> {
    let mut names: Vec<Cow<'static, str>> = Vec::new();
    for row in rows {
        let WireValue::Row(WireRow { entries }) = row else {
            continue;
        };
        let same = names.len() == entries.len() && names.iter().eq(entries.iter().map(|(k, _)| k));
        let (keys, cells): (Vec<_>, Vec<_>) = entries.into_iter().unzip();
        if !same {
            each.0.columns(&mut keys.iter().map(|k| k.as_ref()));
            names = keys;
        }
        let cells = RefCell::new(cells);
        each.row(|i| Ok(cells.borrow()[i].clone()))
            .map_err(leaves::sql_failure_to_behavior_error)?;
    }
    Ok(())
}

/// The `writeSQL` leaf: run the write through the central seam and return the number of rows it wrote.
// @implements TX-9, GEN-15
pub fn write_sql(
    sql: &str,
    params: Vec<Param>,
    call: &str,
    lead: &str,
    at: i64,
    params_at: i64,
    opts: Option<_ExecOptions>,
) -> Result<i64, BehaviorError> {
    let site = MethodSite {
        call,
        lead,
        at,
        params_at,
    };
    leaves::write_rows(sql, cells_of(params), options_of(opts), site)
}

/// The `writeReturning` leaf: run the write through the row seam and make a `T` of each row it wrote with `read`: those of
/// its RETURNING (`keys` is `None`), or, on MySQL, which has no RETURNING, the primary keys `keys` says.
// @implements CRUD-4-1
#[allow(clippy::too_many_arguments)]
pub fn write_returning<T: 'static>(
    sql: &str,
    params: Vec<Param>,
    keys: Option<_WrittenKeys>,
    call: &str,
    lead: &str,
    at: i64,
    params_at: i64,
    opts: Option<_ExecOptions>,
    fields: &'static [Field],
    read: ReadRow<T>,
) -> Result<Vec<T>, BehaviorError> {
    let site = MethodSite {
        call,
        lead,
        at,
        params_at,
    };
    let (params, mut opts) = (cells_of(params), options_of(opts));
    opts.fields = fields;
    let rows = leaves::read_rows(sql, params, opts, true, keys.map(keys_of), site)?;
    collected(fields, read, None, None, |each| records(rows, each))
}

/// The statement of [`crate::DBModel::execute`] on the context `ctx`, on the connection named `db` (`None` ⇒ the default).
// @implements TX-9-1, RAW-2
pub(crate) fn execute_raw(
    ctx: &ExecutionContext<'_, '_>,
    sql: &str,
    params: Vec<WireValue>,
    db: Option<&str>,
) -> Result<RawResult, SqlFailure> {
    let intent = leaves::statement_intent(true, db.map(str::to_string));
    let (sql, values) = leaves::prepared(ctx, sql, params, &intent)?;
    raw_execute_on(ctx, &sql, &values, false, db)
}

/// The `writable` leaf: it fails where a write does, outside a transaction.
// @implements GEN-4, TX-9
pub fn writable(_call: &str, _db: Option<&str>) -> Result<i64, BehaviorError> {
    leaves::with_current_context(|ctx| {
        crate::tx_options::check_write_allowed(
            "WRITE",
            None,
            ctx.writes_in_transaction(),
            ctx.read_only(),
        )
        .map(|()| 0)
        .map_err(leaves::sql_failure_to_behavior_error)
    })
}

/// The `takeLock` leaf: it runs `sql`, which takes the lock a read of SQLite asks for, inside a transaction.
// @implements GEN-4, CRUD-9
pub fn take_lock(sql: &str, db: Option<&str>) -> Result<i64, BehaviorError> {
    leaves::with_context_of(db, |ctx| {
        if !ctx.writes_in_transaction() {
            return Ok(0);
        }
        let intent = leaves::statement_intent(true, db.map(str::to_string));
        seam::run(ctx, sql, &[], &intent)
            .map(|info| info.changes)
            .map_err(leaves::sql_failure_to_behavior_error)
    })
}

/// The `runSQL` leaf (`DBModel.execute` in a declaration): the number of its rows, which it drops.
// @implements TX-9-1
pub fn run_sql(sql: &str, params: Vec<Param>, db: Option<String>) -> Result<i64, BehaviorError> {
    leaves::with_context_of(db.as_deref(), |ctx| {
        execute_raw(ctx, sql, cells_of(params), db.as_deref())
            .map(|r| r.row_count.unwrap_or(0))
            .map_err(leaves::sql_failure_to_behavior_error)
    })
}

/// The `transaction` leaf: `DBModel::transaction` on the connection named `db` (`None` ⇒ the default) with the options that
/// are set. The outer failure is the transaction's own, the inner one that of `body`, as it is.
// @implements GEN-3, TX-10
pub fn run_in_transaction<T>(
    body: impl Fn() -> Result<T, BehaviorError>,
    db: Option<&str>,
    options: Option<_TransactionOptions>,
) -> Result<Result<T, BehaviorError>, BehaviorError> {
    crate::db_model::transaction_nested(db, body, options.unwrap_or_default().resolved())
}

impl _TransactionOptions {
    fn resolved(self) -> TransactionOptions {
        let own = TransactionOptions::default();
        TransactionOptions {
            retry_on_error: self.retryOnError.unwrap_or(own.retry_on_error),
            retry_limit: (self.retryLimit).map_or(own.retry_limit, |n| n.try_into().unwrap_or(0)),
            retry_duration_ms: (self.retryDuration)
                .map_or(own.retry_duration_ms, |n| n.try_into().unwrap_or(0)),
            rollback_only: self.rollbackOnly.unwrap_or(own.rollback_only),
            ..own
        }
    }
}

/// The `first` leaf: the first row, or `None` when there is none.
// @implements GEN-17
pub fn first<'a, T: Clone + 'a>(rows: impl Into<Cow<'a, [T]>>) -> Result<Option<T>, BehaviorError> {
    Ok(match rows.into() {
        Cow::Owned(rows) => rows.into_iter().next(),
        Cow::Borrowed(rows) => rows.first().cloned(),
    })
}

/// The `one` leaf: the first row; with none, a failure.
// @implements GEN-4, GEN-17
pub fn one<'a, T: Clone + 'a>(rows: impl Into<Cow<'a, [T]>>) -> Result<T, BehaviorError> {
    let none = || BehaviorError::new("NO_ROW", "the statement returned no row");
    first(rows)?.ok_or_else(none)
}

/// The `concat` leaf: the rows of every list, one list after another.
// @implements GEN-17
pub fn concat<T>(lists: Vec<Vec<T>>) -> Result<Vec<T>, BehaviorError> {
    let mut lists = lists.into_iter();
    let mut all = lists.next().unwrap_or_default();
    lists.for_each(|l| all.extend(l));
    Ok(all)
}

/// The `batches` leaf: `rows` in runs of `size` (`0` ⇒ one run), each split by `by`, a number for each row, in the order
/// they first appear: the first row of each, and its rows. A negative number splits with its neighbours only.
// @implements CRUD-8, GEN-4
pub fn batches<T: Clone>(
    rows: Vec<T>,
    by: impl AsRef<[i64]>,
    size: i64,
) -> Result<Vec<_Pair<T, Vec<T>>>, BehaviorError> {
    let step = usize::try_from(size).ok().filter(|n| *n > 0);
    let step = step.unwrap_or(rows.len().max(1));
    let mut out: Vec<_Pair<T, Vec<T>>> = Vec::new();
    let mut at: HashMap<i64, usize> = HashMap::new();
    let numbers = by.as_ref();
    for (i, (row, by)) in rows.into_iter().zip(numbers).enumerate() {
        if i % step == 0 || (*by < 0 && *by != numbers[i - 1]) {
            at.clear();
        }
        let n = *at.entry(*by).or_insert(out.len());
        if n == out.len() {
            out.push(_Pair {
                a: row.clone(),
                b: Vec::new(),
            });
        }
        out[n].b.push(row);
    }
    Ok(out)
}

/// The `jsonText` leaf: `value` as the text of a JSON document, without the fields `omit` names (paths, joined with `,`)
/// that are null.
// @implements GEN-12-3, GEN-12-4
pub fn json_text(value: Param, omit: &str) -> Result<String, BehaviorError> {
    let mut document: WireValue = value.0.into();
    if !omit.is_empty() {
        (omit.split(',')).for_each(|path| leaves::omit_null(&mut document, path));
    }
    Ok(crate::value_codec::json_document(&document.into()))
}

/// A parent with its children, or a composite key of two values.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct _Pair<A, B> {
    pub a: A,
    pub b: B,
}

/// One value of a key as a map holds it. An integer and the text of it are one key, and so are an integer and the same
/// whole float: a driver may hand a column over as either.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum KeyCell<'k> {
    Int(i64),
    Text(&'k str),
    FloatBits(u64),
    Bool(bool),
}

#[derive(PartialEq, Eq)]
pub(crate) enum KeyId<'c, 'k> {
    One(KeyCell<'k>),
    Two(KeyCell<'k>, KeyCell<'k>),
    Many(&'c [KeyCell<'k>]),
}

/// Of the values alone: the keys of a list have as many as one another.
impl Hash for KeyId<'_, '_> {
    fn hash<H: Hasher>(&self, state: &mut H) {
        match self {
            KeyId::One(a) => a.hash(state),
            KeyId::Two(a, b) => (a, b).hash(state),
            KeyId::Many(all) => all.iter().for_each(|cell| cell.hash(state)),
        }
    }
}

/// The values of `count` keys at most, one key after another, where a key has three or more. Else it is empty: such a key is
/// taken from `cells`, which each key uses again.
pub(crate) fn many_cells<'k, K: Key + 'k>(
    keys: impl Iterator<Item = &'k K>,
    count: usize,
) -> Vec<KeyCell<'k>> {
    let mut all = Vec::new();
    if K::CELLS > 2 {
        all.reserve_exact(K::CELLS * count);
        keys.for_each(|key| key.cells(&mut all));
    }
    all
}

impl<'c, 'k> KeyId<'c, 'k> {
    /// Of `key`, the next one of the list `many` has the values of ([`many_cells`]).
    pub(crate) fn of<K: Key>(
        key: &'k K,
        cells: &mut Vec<KeyCell<'k>>,
        many: &mut ChunksExact<'c, KeyCell<'k>>,
    ) -> Self {
        if let Some(all) = many.next() {
            return KeyId::Many(all);
        }
        cells.clear();
        key.cells(cells);
        match cells.get(1) {
            Some(b) => KeyId::Two(cells[0], *b),
            None => KeyId::One(cells[0]),
        }
    }
}

/// What a relation is keyed on: a value, or a [`_Pair`] of them, whose second one may be another.
pub trait Key {
    /// How many values it has.
    #[doc(hidden)]
    const CELLS: usize = 1;
    #[doc(hidden)]
    fn cells<'k>(&'k self, to: &mut Vec<KeyCell<'k>>);
    /// The values of the key, as a JSON list has them; of `mysql`, as [`mysql_value`](crate::value_codec::mysql_value) gives them.
    #[doc(hidden)]
    fn write(&self, out: &mut String);
}

impl Key for i64 {
    fn cells<'k>(&'k self, to: &mut Vec<KeyCell<'k>>) {
        to.push(KeyCell::Int(*self));
    }
    fn write(&self, out: &mut String) {
        use std::fmt::Write;
        let _ = write!(out, "{self}");
    }
}

impl Key for String {
    fn cells<'k>(&'k self, to: &mut Vec<KeyCell<'k>>) {
        // Only the text an integer prints as is one: "01" stays the text it is.
        let digits = self.strip_prefix('-').unwrap_or(self);
        let prints =
            self == "0" || (!digits.starts_with('0') && digits.bytes().all(|b| b.is_ascii_digit()));
        to.push(match prints.then(|| self.parse()) {
            Some(Ok(n)) => KeyCell::Int(n),
            _ => KeyCell::Text(self),
        });
    }
    fn write(&self, out: &mut String) {
        crate::value_codec::write_json_string(self, out);
    }
}

impl Key for f64 {
    fn cells<'k>(&'k self, to: &mut Vec<KeyCell<'k>>) {
        let whole = Reader(Source::Item(RefCell::new(WireValue::Float(*self)))).int(0);
        to.push(whole.map_or(KeyCell::FloatBits(self.to_bits()), KeyCell::Int));
    }
    fn write(&self, out: &mut String) {
        let value = Value::Float(*self);
        // A list of the value alone, without its brackets.
        let list = crate::value_codec::array_param_json(&[value], false);
        out.push_str(list.trim_start_matches('[').trim_end_matches(']'));
    }
}

impl Key for bool {
    fn cells<'k>(&'k self, to: &mut Vec<KeyCell<'k>>) {
        to.push(KeyCell::Bool(*self));
    }
    fn write(&self, out: &mut String) {
        out.push_str(if *self { "true" } else { "false" });
    }
}

impl<A: Key, B: Key> Key for _Pair<A, B> {
    const CELLS: usize = A::CELLS + B::CELLS;
    fn cells<'k>(&'k self, to: &mut Vec<KeyCell<'k>>) {
        self.a.cells(to);
        self.b.cells(to);
    }
    fn write(&self, out: &mut String) {
        self.a.write(out);
        out.push(',');
        self.b.write(out);
    }
}

/// The `distinct` leaf: the keys, each once, without `None`, in the order they appear.
pub fn distinct<'k, K: Key + Clone + 'k>(
    keys: impl Into<Cow<'k, [Option<K>]>>,
) -> Result<Vec<K>, BehaviorError> {
    let keys = keys.into();
    let mut seen = HashSet::with_capacity(keys.len());
    let (all, mut cells) = (
        many_cells(keys.iter().flatten(), keys.len()),
        Vec::with_capacity(2),
    );
    let mut many = all.chunks_exact(K::CELLS);
    let first: Vec<bool> = (keys.iter())
        .map(|k| {
            k.as_ref()
                .is_some_and(|k| seen.insert(KeyId::of(k, &mut cells, &mut many)))
        })
        .collect();
    drop((seen, cells));
    drop(all);
    let first = first.into_iter();
    Ok(match keys {
        Cow::Owned(keys) => (keys.into_iter().zip(first))
            .filter_map(|(k, first)| k.filter(|_| first))
            .collect(),
        Cow::Borrowed(keys) => (keys.iter().zip(first))
            .filter_map(|(k, first)| k.as_ref().filter(|_| first).cloned())
            .collect(),
    })
}

/// The `firsts` leaf: the first value of each composite key, the array of a column as PostgreSQL takes them.
pub fn firsts<A: Clone, B>(keys: impl AsRef<[_Pair<A, B>]>) -> Result<Vec<A>, BehaviorError> {
    Ok(keys.as_ref().iter().map(|key| key.a.clone()).collect())
}

/// The `seconds` leaf: the second value of each composite key, a [`_Pair`] of a key of more than two values.
pub fn seconds<A, B: Clone>(keys: impl AsRef<[_Pair<A, B>]>) -> Result<Vec<B>, BehaviorError> {
    Ok(keys.as_ref().iter().map(|key| key.b.clone()).collect())
}

/// The `tuples` leaf: composite keys as a statement takes them, the JSON list of their tuples. A key of more than two
/// values is a [`_Pair`] whose second value is one.
pub fn tuples<A: Key, B: Key>(keys: impl AsRef<[_Pair<A, B>]>) -> Result<String, BehaviorError> {
    Ok(tuples_of(keys.as_ref()))
}

fn tuples_of<A: Key, B: Key>(keys: &[_Pair<A, B>]) -> String {
    let mut out = String::with_capacity(2 + 16 * keys.len());
    out.push('[');
    for (i, key) in keys.iter().enumerate() {
        out.push_str(if i > 0 { ",[" } else { "[" });
        key.write(&mut out);
        out.push(']');
    }
    out.push(']');
    out
}
