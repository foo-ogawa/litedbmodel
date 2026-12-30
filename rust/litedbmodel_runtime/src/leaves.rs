//! What a statement leaf runs: its parts, its params, its method hook and the central seam ([`crate::seam`]), and the
//! context it runs on. The leaves the generated code calls, with their types, are in [`crate::query`]; here are the ones that
//! need none (`run_with_writer`, `now`, `date_text`, `like_text`, `page_count`).
//!
//! ## Ambient execution context — the leaves are free functions, the CONTEXT is scoped
//!
//! The covered runner (the generated `<method>()` entry) takes NO context argument — it calls the leaf
//! transport symbols as free functions with the leaf's declared arguments in declaration order (the
//! `opts` record as named fields). `execute_sql` resolves the [`ExecutionContext`] from a thread-scoped ambient set by
//! [`with_ambient_context`] (the consumer brackets each op call). The ambient is the CONTEXT, not a
//! bare [`Driver`](crate::driver::Driver): the ctx is what carries the connection ROUTING (reader/writer split, named DB,
//! writer scope), so this — the only path a bc typed-native module reaches a connection by — is where
//! a routed consumer configuration has to arrive. Synthesizing the ctx inside the leaf instead
//! (`seam::for_driver`, whose `routing` is `None`) left every routed setup inert (#214). This
//! is the rust analogue of the TS `LeafContext.exec` bc injects at `bindBehaviors` time (C4 — never on
//! the IR).

use std::borrow::Cow;
use std::cell::{Cell, RefCell};

use crate::value::{Row, Value};

use crate::cast::{cast_columns, CastColumns};
use crate::cell::{WireList, WireRow, WireValue};
use crate::errors::{LimitExceededError, SqlFailure};
use crate::middleware::{
    method_hooks_registered, query_args, run_method, split_call, Dyn, MethodCall, MethodKind,
};
use crate::seam::{
    self, ExecutionContext, KeyRead, ReadSpec, StatementIntent, TxDecision, WrittenKeys,
};
use crate::sql_render::{final_sql, FinalSql};
use crate::tx_options::check_write_allowed;
use crate::wire::BehaviorError;

// ── Ambient execution context (thread-scoped) ────────────────────────────────────────────────────

/// A type-erased pointer to the ambient [`ExecutionContext`]. Set only for the duration of a
/// [`with_ambient_context`] scope (which brackets the whole covered-op call), then restored — so the
/// pointer never outlives the borrow it was made from.
// @implements REQ-1
#[derive(Clone, Copy)]
struct CtxPtr(*const ExecutionContext<'static, 'static>);

// @implements REQ-1
thread_local! {
    static AMBIENT_CTX: Cell<Option<CtxPtr>> = const { Cell::new(None) };
}

/// Run `f` with `ctx` installed as the thread's ambient [`ExecutionContext`] (the covered runner's
/// `execute_sql` transport resolves it). The previous ambient is restored on return / unwind, so
/// scopes nest. The call is also the request's connection scope: per pool, the first SQL takes one
/// connection and every later SQL of the call runs on it; a transaction runs on (and COMMITs on, without
/// returning it) the writer connection of its database, and once a database's writer was used (a
/// transaction, a writer-scope read, a write) its later reads run on that writer too, to the end of the
/// scope; the next scope starts on the reader. A nested call
/// joins the outer scope; the outermost end returns every connection to its pool. SQL outside any
/// scope is an error ([`crate::tx_options::sql_outside_scope_error`]); a ctx that holds its driver only by borrow
/// ([`seam::for_driver`]) keeps no connection for a scope another call decided. The consumer brackets each covered-op call with this (the context argument the
/// op-agnostic leaves no longer take explicitly) — and because it is the CONTEXT that is installed, a
/// routed one ([`seam::for_routing`]) carries its reader/writer split, named-DB registry and
/// writer scope all the way into the leaf's `connection_for` resolution.
// @implements REQ-1, RW-1
pub fn with_ambient_context<R>(ctx: &ExecutionContext, f: impl FnOnce() -> R) -> R {
    // SAFETY: the raw pointer is installed ONLY for the span of `f` and cleared before this function
    // returns (the `Restore` guard runs on normal return AND on unwind), so it can never be
    // dereferenced after `ctx`'s borrow ends. The lifetimes are erased to `'static` to store it in
    // the thread-local; every read (`current_context`) reborrows it with a shorter, call-scoped
    // lifetime bounded by this frame.
    let erased = std::ptr::from_ref(ctx).cast::<ExecutionContext<'static, 'static>>();
    let prev = AMBIENT_CTX.with(|c| c.replace(Some(CtxPtr(erased))));

    struct Restore(Option<CtxPtr>);
    impl Drop for Restore {
        fn drop(&mut self) {
            AMBIENT_CTX.with(|c| c.set(self.0));
        }
    }
    let _restore = Restore(prev);
    // The request scope: the connections of this call are held per pool and returned when the
    // outermost scope of this driver set ends (on return or unwind).
    let _scope = crate::connection_routing::enter_scope(
        Some(ctx.scope_identity()),
        !ctx.keeps_connections(),
    );
    f()
}

/// The ambient [`ExecutionContext`] installed by [`with_ambient_context`], if any. The returned reference
/// is bounded by the caller's frame (SAFETY note on [`with_ambient_context`]).
// @implements REQ-1
fn ambient_context() -> Option<&'static ExecutionContext<'static, 'static>> {
    AMBIENT_CTX.with(|c| c.get()).map(|p| unsafe { &*p.0 })
}

/// Is a transaction on the database `db` (`None`: the default one) open in the context of the call?
// @implements TX-10, GEN-6
pub(crate) fn in_transaction_of(db: Option<&str>) -> bool {
    ambient_context().is_some_and(|ctx| ctx.has_transaction_of(db))
}

/// The transaction the caller is in, 0 outside one.
// @implements REL-6
pub(crate) fn current_transaction() -> usize {
    ambient_context().map_or(0, ExecutionContext::transaction_id)
}

/// [`with_current_context`] for a statement of a model of the database `db` (`None`: the default one): inside the transaction
/// open on that database, outside any when there is none.
// @implements GEN-6, MDB-1
pub(crate) fn with_context_of<R>(
    db: Option<&str>,
    f: impl FnOnce(&ExecutionContext<'_, '_>) -> Result<R, BehaviorError>,
) -> Result<R, BehaviorError> {
    with_current_context(|ctx| {
        if ctx.in_transaction() && ctx.routing().is_some() {
            return f(&ctx.with_connection_name(db));
        }
        f(ctx)
    })
}

/// Run `f` on the context of the call: the one a `with_ambient_context` / `DBModel::transaction` installed,
/// else the process's configuration ([`crate::db_model::DBModel::set_config`]).
// @implements CONF-1, REQ-1
pub(crate) fn with_current_context<R>(
    f: impl FnOnce(&ExecutionContext<'_, '_>) -> Result<R, BehaviorError>,
) -> Result<R, BehaviorError> {
    if let Some(ctx) = ambient_context() {
        return f(ctx);
    }
    let configured = crate::db_model::configured().map_err(sql_failure_to_behavior_error)?;
    let ctx = seam::for_routing(configured.routing()).map_err(sql_failure_to_behavior_error)?;
    f(&ctx)
}

// ── Transaction scope for the covered plane (the CONSUMER's tx-boundary responsibility) ────────────
//
// The DB transaction boundary (BEGIN/COMMIT/ROLLBACK + atomicity) is litedbmodel's job, NOT a bc
// feature and NOT emitted into the generated runner — the covered runner just runs its body statements
// via `execute_sql` and returns `Result`. THIS wrapper brackets that runner in the runtime's ONE
// transaction ([`seam::with_transaction_decided`]) and swaps the ambient for the tx-scoped ctx
// that boundary derives — no second tx engine, no parallel exec path. Statement execution stays the
// ONE seam ([`execute_sql`] → [`seam`]); this only decides WHERE the body runs.

/// Run `body` inside a transaction on `ctx`, with the tx-scoped ctx installed as the ambient so a
/// covered runner's `execute_sql` executes ON the transaction: `Ok` ⇒ COMMIT, `Err` ⇒ ROLLBACK + the
/// body error re-raised (the atomicity guarantee). This is the covered plane's tx boundary — the
/// runtime owns it (the generated runner emits NO BEGIN/COMMIT).
///
/// The transaction itself is the CENTRAL one ([`seam::with_transaction_decided`], the same
/// mechanism the public [`seam::transaction`] boundary drives), so the covered plane gets what
/// running its own BEGIN/COMMIT never did: the owned connection is acquired from the ctx's WRITER pool
/// ([`ExecutionContext::tx_driver`] → `acquire_tx`), the tx-control is issued THROUGH the seam (a
/// registered middleware OBSERVES the BEGIN/COMMIT/ROLLBACK), the connection is released — destroyed
/// when poisoned — and the scope that ran the covered tx
/// reads from the writer after it (read-your-writes). Duplicating any of that here is what #215 removed.
///
/// The body's failure is a [`BehaviorError`] and the boundary transports [`SqlFailure`], so a body
/// error rides out as the boundary's non-error [`TxDecision::Rollback`] value: the ROLLBACK is
/// seam-issued exactly as an `Err` would issue it and nothing commits. The ORIGINAL error is what
/// surfaces — ALWAYS, and that is why it is also held HERE: the boundary DISCARDS a `Rollback` value
/// when the seam-issued ROLLBACK itself fails (right for the gate short-circuit that arm was written
/// for, where that failure is the only error there is), which would otherwise let a broken connection
/// MASK the failure the covered plane must re-raise. go returns `bodyErr` whatever its ROLLBACK did
/// (`exec_context.go:676-683`) and the TS rethrows the caught `error` (`exec-context.ts:594-601`); the
/// covered plane says the same thing in all three. A failure of the tx-control itself (BEGIN / COMMIT /
/// ROLLBACK) with NO body error arrives as a `SqlFailure` and is mapped to the leaf transport's one
/// error channel.
// @implements GEN-3, TX-10
pub fn with_ambient_transaction<R>(
    ctx: &ExecutionContext,
    body: impl FnOnce() -> Result<R, BehaviorError>,
) -> Result<R, BehaviorError> {
    let mut rolled_back_for: Option<BehaviorError> = None;
    let outcome = seam::with_transaction_decided(ctx, |tx_ctx| {
        // The tx-scoped ctx is the ambient: `connection_for` resolves its pinned owned connection
        // (STEP 1) for every statement the body issues through `execute_sql` that belongs to the tx's own
        // database — one naming a DIFFERENT database is rejected rather than run on the pin.
        Ok(match with_ambient_context(tx_ctx, body) {
            Ok(r) => TxDecision::Commit(Ok(r)),
            Err(e) => {
                rolled_back_for = Some(e.clone());
                TxDecision::Rollback(Err(e))
            }
        })
    });
    match outcome {
        Ok(body_result) => body_result,
        // The tx-control failed. If it was the ROLLBACK of a FAILED body, the body's error is the truth.
        Err(e) => Err(rolled_back_for.unwrap_or_else(|| sql_failure_to_behavior_error(e))),
    }
}

/// Adapt a transport-level SQL failure to the shared [`BehaviorError`] the covered runner transports.
/// A SQL failure carries no de-box Error Value (that is the type-mismatch classifier's job), so
/// `detail` is `None`; the SQL failure itself is the `cause`.
// @implements API-1
pub(crate) const SQL_FAILURE: &str = "SQL_FAILURE";

// @implements API-1
pub(crate) fn sql_failure_to_behavior_error(e: crate::errors::SqlFailure) -> BehaviorError {
    let mut failure = BehaviorError::new(SQL_FAILURE, e.message.clone());
    failure.cause = Some(std::sync::Arc::new(e));
    failure
}

// ── The `opts` record: the statement's control fields, by name ──────────────────────────────────────
//
// The generated module calls each leaf with its declared arguments, in order, and builds the `opts` record
// from its declaration, so every field of it is there and has its declared type. A wire `Null` is how a
// nullable field spells its absence. The leaf OWNS its arguments, so the large `rows` / `parents` /
// `children` lists transfer with NO clone, and a field is MOVED out of the record.

/// Move the field `name` out of a record.
// @implements GEN-15
fn arg(payload: &mut WireRow, name: &str) -> WireValue {
    payload
        .take(name)
        .expect("the generated module spells every declared field")
}

// @implements GEN-15
fn text(v: WireValue) -> std::borrow::Cow<'static, str> {
    match v {
        WireValue::Str(s) => s,
        _ => unreachable!("declared a string"),
    }
}

// @implements GEN-15
fn string(v: WireValue) -> String {
    text(v).into_owned()
}

// @implements GEN-15
fn opt_string(v: WireValue) -> Option<String> {
    (v != WireValue::Null).then(|| string(v))
}

// @implements GEN-15
fn boolean(v: WireValue) -> bool {
    v == WireValue::Bool(true)
}

// @implements GEN-15
fn list(v: WireValue) -> Vec<WireValue> {
    match v {
        WireValue::List(l) => l.items,
        _ => unreachable!("declared a list"),
    }
}

// @implements GEN-15
fn opt_row(v: WireValue) -> Option<WireRow> {
    match v {
        WireValue::Row(r) => Some(r),
        _ => None,
    }
}

/// An ordered key-column TUPLE (`col` / `pk` / `fk`).
// @implements GEN-15
fn strings(v: WireValue) -> Vec<String> {
    list(v).into_iter().map(string).collect()
}

// @implements GEN-15
fn opt_strings(v: WireValue) -> Vec<String> {
    match v {
        WireValue::Null => Vec::new(),
        v => strings(v),
    }
}

/// The row cap a statement carries, plus the identity the raised error reports (`None` ⇒ "unknown"). `relation`
/// `""` is the cap of a `find` (`findHardLimit`). Rust twin of the TS `CapGuard`.
#[derive(Clone)]
// @implements LIMIT-1, GEN-10
pub(crate) struct CapGuard {
    pub(crate) limit: i64,
    pub(crate) model: Option<String>,
    pub(crate) relation: String,
}

// @implements LIMIT-1, GEN-10
fn cap_guard(mut row: WireRow) -> CapGuard {
    CapGuard {
        limit: match arg(&mut row, "limit") {
            WireValue::Int(n) => n,
            _ => unreachable!("declared an int"),
        },
        model: opt_string(arg(&mut row, "model")),
        relation: string(arg(&mut row, "relation")),
    }
}

/// The control record of one statement (the `opts` argument — the TS `ExecOptions`). The default — what a
/// NULL `opts` reads as — is a plain statement on the default connection.
// @implements GEN-6
#[derive(Default, Clone)]
pub(crate) struct ExecOptions {
    /// The NAMED connection (database) the statement runs on — `None` ⇒ the DEFAULT connection. It reaches
    /// the router as [`StatementIntent::db`].
    pub(crate) db: Option<String>,
    /// The parts of the statement that may be left out, in text order (the TS `StatementPart`).
    pub(crate) parts: Option<Vec<WireRow>>,
    pub(crate) guard: Option<CapGuard>,
    /// The columns to read as their declared type.
    pub(crate) cast: Option<CastColumns>,
    /// The declared columns of the rows, where the generated code reads them ([`ReadSpec::numbers`]).
    pub(crate) fields: &'static [crate::query::Field],
}

// @implements GEN-15, GEN-13
fn exec_options(mut row: WireRow) -> ExecOptions {
    ExecOptions {
        db: opt_string(arg(&mut row, "db")),
        parts: match arg(&mut row, "parts") {
            WireValue::Null => None,
            v => Some(list(v).into_iter().filter_map(opt_row).collect()),
        },
        guard: opt_row(arg(&mut row, "guard")).map(cap_guard),
        cast: opt_row(arg(&mut row, "cast")).map(|mut c| CastColumns {
            bools: c.take("bool").map(opt_strings).unwrap_or_default(),
            texts: c.take("text").map(opt_strings).unwrap_or_default(),
            passthroughs: c.take("passthrough").map(opt_strings).unwrap_or_default(),
        }),
        fields: &[],
    }
}

// ── the statement: `sql` + its parts, assembled by the transport at execution time (leaves.ts) ────────

/// The statement a leaf runs (leaves.ts `statementOf`): `sql`, then for each part its `lead` and the `sql` of
/// its items that are not skipped, joined with its `join` (nothing when none is left), then its `tail`. The
/// params follow the text: `params`, then for each part the `params` of its remaining items and its
/// `tailParams`. `None` when a `needed` part has no item left — the statement is not run.
///
/// Nothing is LOCATED here: the emitter hands over every boundary it put in the statement, so the transport
/// concatenates and never scans. Which items remain is per-CALL, so the final statement is only known here —
/// which is also why `?`→`$N` is rendered after this, never at emit time (CLAUDE.md §2).
// @implements GEN-15
pub(crate) fn statement<'s>(
    sql: &'s str,
    params: Vec<WireValue>,
    parts: Option<Vec<WireRow>>,
) -> Option<(Cow<'s, str>, Vec<WireValue>)> {
    let Some(parts) = parts else {
        return Some((Cow::Borrowed(sql), params));
    };
    let (mut out, mut bound) = (sql.to_string(), params);
    for mut part in parts {
        let kept: Vec<WireRow> = list(arg(&mut part, "items"))
            .into_iter()
            .filter_map(|v| {
                let mut item = opt_row(v)?;
                (!boolean(arg(&mut item, "skipped"))).then_some(item)
            })
            .collect();
        if kept.is_empty() && boolean(arg(&mut part, "needed")) {
            return None;
        }
        if !kept.is_empty() {
            out.push_str(&text(arg(&mut part, "lead")));
            let join = string(arg(&mut part, "join"));
            for (i, mut item) in kept.into_iter().enumerate() {
                if i > 0 {
                    out.push_str(&join);
                }
                out.push_str(&text(arg(&mut item, "sql")));
                bound.extend(list(arg(&mut item, "params")));
            }
        }
        out.push_str(&text(arg(&mut part, "tail")));
        bound.extend(list(arg(&mut part, "tailParams")));
    }
    Some((Cow::Owned(out), bound))
}

/// The statement rendered for the database it runs on (the database it names, or for an unnamed statement inside a
/// transaction, the one the transaction is on), and its params as the driver binds them: PostgreSQL binds a list
/// natively (`= ANY($1)`) and the MySQL / SQLite binders JSON-encode it, MySQL's numbers as
/// [`mysql_value`](crate::value_codec::mysql_value) gives them.
// @implements GEN-15, SQL-1, SQL-2
pub(crate) fn prepared<'s>(
    ctx: &ExecutionContext<'_, '_>,
    sql: &'s str,
    params: Vec<WireValue>,
    intent: &StatementIntent,
) -> Result<(FinalSql<'s>, Vec<Value>), SqlFailure> {
    let mut values: Vec<Value> = params.into_iter().map(Value::from).collect();
    let dialect = ctx.dialect(intent);
    let rendered = final_sql(sql, dialect, &mut values);
    if dialect == "mysql" {
        for v in &mut values {
            if let Value::Arr(items) = v {
                (items.iter_mut()).for_each(|e| crate::value_codec::mysql_value(e, 1));
            }
        }
    }
    Ok((rendered, values))
}

/// The seam INTENT: a write goes to the writer / the tx connection, a read may go to a reader; `db` names the
/// connection (`None` ⇒ the default).
// @implements RW-1, GEN-6, CRUD-4
pub(crate) fn statement_intent(write: bool, db: Option<String>) -> StatementIntent {
    StatementIntent {
        write,
        db,
        read: None,
    }
}

/// Does the `keys` record read before the write ([`WrittenKeys::before`])?
// @implements CRUD-4-1
fn reads_before(keys: &WireRow) -> bool {
    keys.entries
        .iter()
        .any(|(name, v)| name == "before" && *v != WireValue::Null)
}

/// The `keys` record of a write on MySQL as the connection runs it (leaves.ts `keysOf`): each read built and bound
/// as the write is. The read before the write has the write's WHERE, its last part (`last`).
// @implements CRUD-4-1, CRUD-3
fn written_keys(
    ctx: &ExecutionContext<'_, '_>,
    mut keys: WireRow,
    last: Option<WireRow>,
    intent: &StatementIntent,
) -> Result<WrittenKeys, SqlFailure> {
    let read = |v: WireValue, last: Option<WireRow>| -> Result<Option<KeyRead>, SqlFailure> {
        let Some(mut r) = opt_row(v) else {
            return Ok(None);
        };
        let (sql, tail) = (text(arg(&mut r, "sql")), text(arg(&mut r, "tail")));
        let (sql, params) = statement(&sql, list(arg(&mut r, "params")), last.map(|p| vec![p]))
            .expect("the write ran with this part");
        let mut full = sql.into_owned();
        full.push_str(&tail);
        let (rendered, params) = prepared(ctx, &full, params, intent)?;
        let changed = matches!(rendered, FinalSql::Rendered(_)).then(|| rendered.to_string());
        drop(rendered);
        Ok(Some(KeyRead {
            sql: changed.unwrap_or(full),
            params,
        }))
    };
    Ok(WrittenKeys {
        id_column: string(arg(&mut keys, "idColumn")),
        before: read(arg(&mut keys, "before"), last)?,
        after: read(arg(&mut keys, "after"), None)?,
        anchor_sql: string(arg(&mut keys, "anchorSql")),
        counted: boolean(arg(&mut keys, "counted")),
        skips_duplicate: boolean(arg(&mut keys, "skipsDuplicate")),
        duplicates: read(arg(&mut keys, "duplicates"), None)?,
    })
}

/// Fails when a statement read more rows than its cap (`None`: it has none). The cap surfaces
/// as a `BehaviorError` because that is the leaf transport's ONE error channel, under its own stable code.
pub(crate) fn check_cap(count: usize, guard: Option<&CapGuard>) -> Result<(), BehaviorError> {
    let Some(g) = guard else { return Ok(()) };
    let count = count as i64;
    if count <= g.limit {
        return Ok(());
    }
    let relation = (!g.relation.is_empty()).then(|| g.relation.clone());
    let exceeded = LimitExceededError::new(g.limit, count, g.model.clone(), relation);
    let mut error = BehaviorError::new("LIMIT_EXCEEDED", exceeded.message.clone());
    error.cause = Some(std::sync::Arc::new(exceeded));
    Err(error)
}

/// The rows of a statement, checked against its cap and read as their declared column types.
// @implements GEN-10, COL-8
fn shaped(
    mut rows: Vec<WireValue>,
    guard: Option<CapGuard>,
    cast: Option<&CastColumns>,
) -> Result<Vec<WireValue>, BehaviorError> {
    check_cap(rows.len(), guard.as_ref())?;
    if let Some(cast) = cast {
        cast_columns(&mut rows, cast);
    }
    Ok(rows)
}

/// The rows leaves' shared body: build the statement, render it, and read its rows through the central
/// [`seam::execute`] seam on the AMBIENT context. `keys` is the `keys` record of a write on MySQL
/// ([`WrittenKeys`]).
// @implements GEN-15, RW-1
pub(crate) fn read_rows(
    sql: &str,
    params: Vec<WireValue>,
    opts: ExecOptions,
    write: bool,
    keys: Option<WireRow>,
    site: MethodSite,
) -> Result<Vec<WireValue>, BehaviorError> {
    let db = opts.db.clone();
    with_context_of(db.as_deref(), |ctx| {
        if write {
            check_write_allowed("WRITE", None, ctx.writes_in_transaction(), ctx.read_only())
                .map_err(sql_failure_to_behavior_error)?;
        }
        if method_hooks_registered() {
            return method_rows(ctx, sql, params, opts, write, keys, site);
        }
        rows_of(ctx, sql, params, opts, write, keys, |s, p, i| {
            seam::execute(ctx, s, p, i)
        })
    })
}

/// The rows of a statement: build it, render it, and run it with `run` (the read seam, or the method hooks
/// around it), then check them against the cap and read them as their declared column types.
// @implements GEN-13
pub(crate) fn rows_of(
    ctx: &ExecutionContext<'_, '_>,
    sql: &str,
    params: Vec<WireValue>,
    opts: ExecOptions,
    write: bool,
    keys: Option<WireRow>,
    run: impl FnOnce(&str, &[Value], &StatementIntent) -> Result<Vec<WireValue>, SqlFailure>,
) -> Result<Vec<WireValue>, BehaviorError> {
    let last = match (&keys, &opts.parts) {
        (Some(k), Some(parts)) if reads_before(k) => parts.last().cloned(),
        _ => None,
    };
    let Some((sql, params)) = statement(sql, params, opts.parts) else {
        return Ok(Vec::new());
    };
    let mut intent = statement_intent(write, opts.db);
    // The spec of the read: the plan of the keys of a MySQL write's rows, and the passthrough columns, whose bytes the
    // driver reads as their base64 text. A statement with neither has none.
    let returning = keys
        .map(|k| written_keys(ctx, k, last, &intent))
        .transpose()
        .map_err(sql_failure_to_behavior_error)?;
    let binary = opts
        .cast
        .as_ref()
        .map_or_else(Vec::new, |c| c.passthroughs.clone());
    let read = returning.is_some() || !binary.is_empty() || !opts.fields.is_empty();
    intent.read = read.then_some(ReadSpec {
        returning,
        binary,
        each: None,
        numbers: opts.fields,
    });
    let (rendered, value_params) =
        prepared(ctx, &sql, params, &intent).map_err(sql_failure_to_behavior_error)?;
    let rows = run(&rendered, &value_params, &intent).map_err(sql_failure_to_behavior_error)?;
    shaped(rows, opts.guard, opts.cast.as_ref())
}

/// [`read_rows`] with a method hook registered: the statement runs inside the hooks of its operation
/// ([`in_method`]).
// @implements GEN-13
pub(crate) fn method_rows(
    ctx: &ExecutionContext<'_, '_>,
    sql: &str,
    params: Vec<WireValue>,
    mut opts: ExecOptions,
    write: bool,
    keys: Option<WireRow>,
    site: MethodSite,
) -> Result<Vec<WireValue>, BehaviorError> {
    let (model, kind, ..) = split_call(site.call);
    let kind = MethodKind::of(kind);
    let count = kind == Some(MethodKind::Count);
    let none = || {
        if count {
            vec![WireValue::Row(WireRow {
                entries: vec![("count".into(), WireValue::Int(0))],
            })]
        } else {
            Vec::new()
        }
    };
    // The next of a count hook returns the count, as the TypeScript count does.
    let rows = |r: &Vec<WireValue>| match r.first() {
        Some(WireValue::Row(row)) if count => row
            .entries
            .iter()
            .find_map(|(k, v)| match v {
                WireValue::Int(n) if k == "count" => Some(*n as usize),
                _ => None,
            })
            .unwrap_or(0),
        _ => r.len(),
    };
    // A read of find, findOne or a relation runs inside the `query` hooks (result type `Vec<Row>`, as
    // [`crate::middleware::raw_query`]'s), with the statement as built; what they return is its rows. findById and
    // count run as an execute: no query hook runs around them.
    let executes = count || kind == Some(MethodKind::FindById);
    let run = |s: &str, p: &[Value], i: &StatementIntent| {
        if write || executes {
            return seam::execute(ctx, s, p, i);
        }
        let args = [Dyn::new(s.to_string()), Dyn::new(p.to_vec())];
        run_method::<Vec<Row>>(
            MethodKind::Query,
            Dyn::new(model.to_string()),
            |a| {
                let (sql, params) = query_args(a)?;
                seam::execute(ctx, sql, params, i).map(Row::from_wire)
            },
            &args,
        )
        .map(Row::into_wire)
    };
    let statement = (params, opts.parts.take());
    in_method(
        site,
        statement,
        none,
        rows,
        Some(|r| r),
        |call, params, parts| {
            let (mut opts, mut keys) = (opts.clone(), keys.clone());
            opts.parts = parts;
            if let (Some(call), Some(keys)) = (call, keys.as_mut()) {
                call.statement().borrow().set_keys(keys);
            }
            let (sql, params) =
                conditioned(call, site, sql, params, &mut opts.parts, keys.as_mut())?;
            rows_of(ctx, &sql, params, opts, write, keys, run)
        },
    )
}

/// The `executeSQL` leaf, a READ (leaves.ts `executeSQL`): build the statement from `sql` and `opts.parts`,
/// bind `params`, run it through the central seam on the AMBIENT context and return its rows. An array param (a
/// relation key set) rides as [`Value::Arr`], which the driver encodes per dialect. `call` / `lead` / `at` /
/// `params_at` are the per-kind middleware's constants ([`MethodSite`]).
// @implements GEN-15, GEN-13
pub fn execute_sql(
    sql: &str,
    params: Vec<WireValue>,
    call: &str,
    lead: &str,
    at: i64,
    params_at: i64,
    opts: Option<WireRow>,
) -> Result<Vec<WireValue>, BehaviorError> {
    read_rows(
        sql,
        params,
        opts.map(exec_options).unwrap_or_default(),
        false,
        None,
        MethodSite {
            call,
            lead,
            at,
            params_at,
        },
    )
}

/// The `writeSQL` leaf: run the write through the central [`seam::run`] seam and return the number of
/// rows it wrote.
// @implements GEN-15, TX-9
pub(crate) fn write_rows(
    sql: &str,
    params: Vec<WireValue>,
    mut opts: ExecOptions,
    site: MethodSite,
) -> Result<i64, BehaviorError> {
    let db = opts.db.clone();
    with_context_of(db.as_deref(), |ctx| {
        check_write_allowed("WRITE", None, ctx.writes_in_transaction(), ctx.read_only())
            .map_err(sql_failure_to_behavior_error)?;
        if method_hooks_registered() {
            let statement = (params, opts.parts.take());
            return in_method(
                site,
                statement,
                || 0,
                |n| *n as usize,
                None,
                |call, params, parts| {
                    let mut opts = opts.clone();
                    opts.parts = parts;
                    let (sql, params) =
                        conditioned(call, site, sql, params, &mut opts.parts, None)?;
                    changes_of(ctx, &sql, params, opts)
                },
            );
        }
        changes_of(ctx, sql, params, opts)
    })
}

/// [`write_rows`] with its options as a record.
pub fn write_sql(
    sql: &str,
    params: Vec<WireValue>,
    call: &str,
    lead: &str,
    at: i64,
    params_at: i64,
    opts: Option<WireRow>,
) -> Result<i64, BehaviorError> {
    let site = MethodSite {
        call,
        lead,
        at,
        params_at,
    };
    write_rows(
        sql,
        params,
        opts.map(exec_options).unwrap_or_default(),
        site,
    )
}

/// The number of rows a write wrote: build it, render it, and run it through the central run seam.
// @implements GEN-13
fn changes_of(
    ctx: &ExecutionContext<'_, '_>,
    sql: &str,
    params: Vec<WireValue>,
    opts: ExecOptions,
) -> Result<i64, BehaviorError> {
    let Some((sql, params)) = statement(sql, params, opts.parts) else {
        return Ok(0);
    };
    let intent = statement_intent(true, opts.db);
    let (rendered, value_params) =
        prepared(ctx, &sql, params, &intent).map_err(sql_failure_to_behavior_error)?;
    let info =
        seam::run(ctx, &rendered, &value_params, &intent).map_err(sql_failure_to_behavior_error)?;
    Ok(info.changes)
}

/// The `writeReturningSQL` leaf: run the write through the row seam and return the rows it wrote — those of its
/// RETURNING (`keys` is `None`), or what `keys` says on MySQL, which has no RETURNING ([`WrittenKeys`]).
// @implements CRUD-4-1
#[allow(clippy::too_many_arguments)]
pub fn write_returning_sql(
    sql: &str,
    params: Vec<WireValue>,
    keys: Option<WireRow>,
    call: &str,
    lead: &str,
    at: i64,
    params_at: i64,
    opts: Option<WireRow>,
) -> Result<Vec<WireValue>, BehaviorError> {
    read_rows(
        sql,
        params,
        opts.map(exec_options).unwrap_or_default(),
        true,
        keys,
        MethodSite {
            call,
            lead,
            at,
            params_at,
        },
    )
}

// ── The method hooks: a statement of the generated code inside the hooks of its operation ───────────

/// The operation a statement of the generated code belongs to (`"User.find"`; `""` for a relation read) and where
/// a condition a method hook adds goes: after the word `lead`, at byte `at` of the statement, after its first
/// `params_at` params. A statement with parts takes it in its last part, the WHERE.
// @implements GEN-13
#[derive(Clone, Copy)]
pub(crate) struct MethodSite<'s> {
    pub(crate) call: &'s str,
    pub(crate) lead: &'s str,
    pub(crate) at: i64,
    pub(crate) params_at: i64,
}

/// Run `statement` inside the hooks of the operation of `site` ([`run_method`] with result type `usize`): the
/// hooks get the model's name and one argument, the [`MethodCall`], and `statement` gets that call (`None` for a relation read,
/// which belongs to no operation) and the params and the parts with the values they set. `own` is the rows of a `T` that has
/// them, which a hook reads and replaces. `rows` counts what it
/// yields, and `none` is what the leaf returns when a hook does not call next.
// @implements GEN-13
fn in_method<T>(
    site: MethodSite,
    (params, parts): (Vec<WireValue>, Option<Vec<WireRow>>),
    none: impl Fn() -> T,
    rows: impl Fn(&T) -> usize,
    own: Option<fn(&mut T) -> &mut Vec<WireValue>>,
    statement: impl Fn(
        Option<&MethodCall>,
        Vec<WireValue>,
        Option<Vec<WireRow>>,
    ) -> Result<T, BehaviorError>,
) -> Result<T, BehaviorError> {
    let Some(call) = MethodCall::of_call(site.call) else {
        return statement(None, params, parts);
    };
    let (kind, model) = (call.kind(), Dyn::new(call.model().to_string()));
    call.statement()
        .borrow_mut()
        .begin(params, parts, own.is_none());
    let args = [Dyn::new(call)];
    let call: &MethodCall = args[0].downcast_ref().expect("made above");
    let out = RefCell::new(None);
    let hooked = run_method::<usize>(
        kind,
        model,
        |_| {
            if let Some(why) = call.statement().borrow().failed() {
                return Err(middleware_failure(why));
            }
            let (params, parts) = call.statement().borrow().statement();
            let mut r = statement(Some(call), params, parts);
            let n = r.as_ref().map_or(0, &rows);
            if let (Ok(r), Some(own)) = (&mut r, own) {
                let rows = std::mem::take(own(r));
                call.statement().borrow_mut().gave(rows);
            }
            let failed = r
                .as_ref()
                .err()
                .map(|e| middleware_failure(e.message.clone()));
            *out.borrow_mut() = Some(r);
            failed.map_or(Ok(n), Err)
        },
        &args,
    );
    let (mut found, ran) = match (hooked, out.into_inner()) {
        (Err(_), Some(Err(e))) => return Err(e),
        (Err(e), _) => return Err(sql_failure_to_behavior_error(e)),
        (Ok(_), Some(Ok(v))) => (v, true),
        (Ok(_), _) => (none(), false),
    };
    let mut set = call.statement().borrow_mut();
    if let Some(why) = set.failed() {
        return Err(sql_failure_to_behavior_error(middleware_failure(why)));
    }
    if let (Some(own), Some(rows)) = (own, set.take_rows(ran)) {
        *own(&mut found) = rows;
    }
    Ok(found)
}

// @implements GEN-13
fn middleware_failure(message: String) -> SqlFailure {
    SqlFailure {
        wrapped: None,
        kind: "middleware_error".into(),
        policy: "fail".into(),
        sqlite_code: None,
        message,
    }
}

/// The statement with the conditions of `call` at its WHERE, joined with AND: one item more in its last part
/// when it has parts, else at `site`. Their params bind where their text goes. On MySQL, the read of the keys
/// before the write (`keys`) ends where the write's WHERE does, so it takes them at its end; with parts, it
/// reads the write's last part, the one they are in.
// @implements GEN-13
fn conditioned(
    call: Option<&MethodCall>,
    site: MethodSite,
    sql: &str,
    mut params: Vec<WireValue>,
    parts: &mut Option<Vec<WireRow>>,
    keys: Option<&mut WireRow>,
) -> Result<(String, Vec<WireValue>), BehaviorError> {
    let Some((call, (cond, cond_params))) = call.and_then(|c| Some((c, c.conditions()?))) else {
        return Ok((sql.to_string(), params));
    };
    let no_where = || {
        sql_failure_to_behavior_error(middleware_failure(format!(
            "litedbmodel middleware: {} has no WHERE to add a condition to",
            site.call
        )))
    };
    if matches!(call.kind(), MethodKind::Create | MethodKind::CreateMany) {
        return Err(no_where());
    }
    let cond_params: Vec<WireValue> = cond_params.into_iter().map(WireValue::from).collect();
    match parts.as_mut().and_then(|p| p.last_mut()) {
        Some(last) => {
            let where_part = last.entries.iter().any(|(k, v)| {
                k == "lead" && matches!(v, WireValue::Str(l) if l == " WHERE " || l == " AND ")
            });
            if !where_part {
                return Err(no_where());
            }
            let item = WireValue::Row(WireRow {
                entries: vec![
                    ("skipped".into(), WireValue::Bool(false)),
                    ("sql".into(), WireValue::Str(cond.into())),
                    (
                        "params".into(),
                        WireValue::List(WireList { items: cond_params }),
                    ),
                ],
            });
            match last.entries.iter_mut().find(|(k, _)| k == "items") {
                Some((_, WireValue::List(items))) => items.items.push(item),
                _ => unreachable!("declared a list"),
            }
            Ok((sql.to_string(), params))
        }
        None if site.lead.is_empty() => Err(no_where()),
        None => {
            let place = |sql: &str, params: &mut Vec<WireValue>, at: usize, n: usize| {
                params.splice(n..n, cond_params.iter().cloned());
                format!("{}{}{cond}{}", &sql[..at], site.lead, &sql[at..])
            };
            let before = keys
                .and_then(|k| field_mut(k, "before"))
                .and_then(|v| match v {
                    WireValue::Row(r) => Some(r),
                    _ => None,
                });
            if let Some(before) = before {
                let (WireValue::Str(text), WireValue::List(read)) =
                    (arg(before, "sql"), arg(before, "params"))
                else {
                    unreachable!("declared a string and a list")
                };
                let mut read = read.items;
                let (at, n) = (text.len(), read.len());
                let text = place(&text, &mut read, at, n);
                before
                    .entries
                    .push(("sql".into(), WireValue::Str(text.into())));
                before
                    .entries
                    .push(("params".into(), WireValue::List(WireList { items: read })));
            }
            let (at, n) = (site.at as usize, site.params_at as usize);
            let sql = place(sql, &mut params, at, n);
            Ok((sql, params))
        }
    }
}

/// The field `name` of a record, to change in place.
// @implements GEN-12-3, GEN-12-4
pub(crate) fn field_mut<'r>(row: &'r mut WireRow, name: &str) -> Option<&'r mut WireValue> {
    row.entries
        .iter_mut()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v)
}

// ── run_in_transaction / run_with_writer — the leaves that take the body as a function ─────────────
//
// Each yields `Ok(the body's last result)` — the body's failure unchanged inside it — and `Err` only for
// a failure of the transaction itself (BEGIN, COMMIT, the connection).

/// The `withWriter` leaf: [`crate::DBModel::with_writer`] for the database named `db` (`None` ⇒ the default).
// @implements GEN-3, RW-3
pub fn run_with_writer<T>(
    body: impl Fn() -> Result<T, BehaviorError>,
    db: Option<&str>,
) -> Result<Result<T, BehaviorError>, BehaviorError> {
    crate::db_model::with_writer_on(db, body)
}

// ── the value leaves ──────────────────────────────────────────────────────────────────────────────

/// The `now` leaf: the current time in UTC, as ISO 8601 text with milliseconds and `Z`.
// @implements GEN-4-1
pub fn now() -> Result<String, BehaviorError> {
    Ok(chrono::Utc::now()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string())
}

/// The `dateText` leaf: `time` (ISO 8601 text) as `localDate` / `utcDate` (`YYYY-MM-DD`) or `localTime`
/// (`YYYY-MM-DD HH:MM:SS.mmm`). A time without an offset is local.
// @implements GEN-4-1, SEC-4
pub fn date_text(time: &str, form: &str) -> Result<String, BehaviorError> {
    use chrono::{DateTime, Local, NaiveDateTime, TimeZone, Utc};
    let bad = |what: &str| BehaviorError::new("BAD_TIME", format!("litedbmodel dateText: {what}"));
    let at: DateTime<Utc> = match DateTime::parse_from_rfc3339(time) {
        Ok(t) => t.with_timezone(&Utc),
        Err(_) => {
            let naive = NaiveDateTime::parse_from_str(time, "%Y-%m-%dT%H:%M:%S%.f")
                .map_err(|_| bad("expected ISO 8601 text, got a string of another form"))?;
            Local
                .from_local_datetime(&naive)
                .earliest()
                .ok_or_else(|| bad("not a local time"))?
                .with_timezone(&Utc)
        }
    };
    match form {
        "utcDate" => Ok(at.format("%Y-%m-%d").to_string()),
        "localDate" => Ok(at.with_timezone(&Local).format("%Y-%m-%d").to_string()),
        "localTime" => Ok(at
            .with_timezone(&Local)
            .format("%Y-%m-%d %H:%M:%S%.3f")
            .to_string()),
        _ => Err(bad(&format!("unknown form {form:?}"))),
    }
}

/// The `pageCount` leaf: `count`, the value of a `LIMIT` or an `OFFSET` (`clause`). A negative one fails, before its
/// statement is sent.
// @implements COND-3
pub fn page_count(clause: &str, count: i64) -> Result<i64, BehaviorError> {
    if count < 0 {
        return Err(BehaviorError::new(
            "BAD_PAGE",
            format!("{clause} must be a non-negative integer (got number)"),
        ));
    }
    Ok(count)
}

/// The `numberText` leaf: a number as JavaScript writes it.
// @implements COND-12, GEN-4
pub fn number_text(value: f64) -> Result<String, BehaviorError> {
    let size = value.abs();
    Ok(if value == 0.0 {
        "0".to_string()
    } else if !value.is_finite() {
        value.to_string().replace("inf", "Infinity")
    } else {
        // Of two texts of the fewest digits that are as near to it, JavaScript has the one that ends in an even digit, and
        // `{:e}` the greater one. With the number of digits given, Rust has the even one too.
        let mut text = format!("{value:e}");
        let digits = text.split('e').next().map_or(0, str::len) - usize::from(value < 0.0);
        let even = format!("{value:.*e}", digits.saturating_sub(2));
        if even.parse() == Ok(value) {
            text = even;
        }
        if !(1e-6..1e21).contains(&size) {
            text.replace('e', if size < 1.0 { "e" } else { "e+" })
        } else {
            plain(&text)
        }
    })
}

/// `text`, as `{:e}` writes it, without the exponent.
// @implements COND-12, GEN-4
fn plain(text: &str) -> String {
    let (mantissa, exponent) = text.split_once('e').unwrap_or((text, "0"));
    let exponent: i32 = exponent.parse().unwrap_or(0);
    let (sign, digits) = match mantissa.strip_prefix('-') {
        Some(rest) => ("-", rest.replace('.', "")),
        None => ("", mantissa.replace('.', "")),
    };
    let point = exponent + 1; // where the decimal point goes in `digits`
    if point <= 0 {
        let zeros = "0".repeat(point.unsigned_abs() as usize);
        return format!("{sign}0.{zeros}{digits}");
    }
    let point = point as usize;
    if digits.len() <= point {
        format!("{sign}{digits:0<point$}")
    } else {
        format!("{sign}{}.{}", &digits[..point], &digits[point..])
    }
}

/// The `fractionKey` leaf: the text of a DECIMAL or a time in a key, as the database compares it: without the zeros its
/// column writes at the end of the fraction.
// @implements REL-1
pub fn fraction_key(text: &str) -> Result<String, BehaviorError> {
    Ok(fraction_key_of(text))
}

/// [`fraction_key`] of a column of a row.
// @implements REL-1
pub fn fraction_key_of(text: &str) -> String {
    let Some(point) = text.rfind('.') else {
        return text.to_string();
    };
    let digits = text[point + 1..]
        .bytes()
        .take_while(u8::is_ascii_digit)
        .count();
    let (fraction, rest) = text[point + 1..].split_at(digits);
    let kept = fraction.trim_end_matches('0');
    let point = if kept.is_empty() { "" } else { "." };
    [
        &text[..text.len() - digits - rest.len() - 1],
        point,
        kept,
        rest,
    ]
    .concat()
}

/// The `numeral` leaf: `text`, given for a DECIMAL column, as it is. One that writes no number fails: MySQL and SQLite would
/// take it for another value.
// @implements COL-4, GEN-11
pub fn numeral(text: &str) -> Result<String, BehaviorError> {
    if is_numeral(text) {
        return Ok(text.to_string());
    }
    Err(BehaviorError::new(
        "BAD_NUMERAL",
        "litedbmodel numeral: expected a text that writes a number, got another text",
    ))
}

/// `[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?`
// @implements COL-4
fn is_numeral(text: &str) -> bool {
    let unsigned = |t: &'_ str| t.strip_prefix(['+', '-']).unwrap_or(t).to_string();
    let digits = |t: &str| t.bytes().all(|b| b.is_ascii_digit());
    let rest = unsigned(text);
    let (number, exponent) = match rest.split_once(['e', 'E']) {
        Some((number, exponent)) => (number, Some(unsigned(exponent))),
        None => (rest.as_str(), None),
    };
    let (whole, fraction) = number.split_once('.').unwrap_or((number, ""));
    digits(whole)
        && digits(fraction)
        && !(whole.is_empty() && fraction.is_empty())
        && exponent.is_none_or(|e| !e.is_empty() && digits(&e))
}

/// The `hexText` leaf: the bytes of a base64 text, in hex.
// @implements GEN-12-5
pub fn hex_text(base64: &str) -> Result<String, BehaviorError> {
    use std::fmt::Write as _;
    let bytes = crate::cast::bytes_of_base64(base64).ok_or_else(|| {
        BehaviorError::new(
            "BAD_BYTES",
            "litedbmodel hexText: expected base64 text, got a string of another form",
        )
    })?;
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(out, "{b:02x}");
    }
    Ok(out)
}

/// The `likeText` leaf: `\` before each `%`, `_` and `\`, then `%` before it when `front` and after it when `back`.
// @implements COND-4
pub fn like_text(text: &str, front: bool, back: bool) -> Result<String, BehaviorError> {
    let mut out = String::with_capacity(text.len() + 2);
    if front {
        out.push('%');
    }
    for c in text.chars() {
        if matches!(c, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    if back {
        out.push('%');
    }
    Ok(out)
}

// @implements GEN-12-3, GEN-12-4
pub(crate) fn omit_null(value: &mut WireValue, path: &str) {
    match value {
        WireValue::List(list) => list.items.iter_mut().for_each(|item| omit_null(item, path)),
        WireValue::Row(row) => {
            let (name, rest) = path
                .split_once('.')
                .map_or((path, None), |(name, rest)| (name, Some(rest)));
            let Some(at) = row.entries.iter().position(|(key, _)| key == name) else {
                return;
            };
            match rest {
                Some(rest) => omit_null(&mut row.entries[at].1, rest),
                None if row.entries[at].1 == WireValue::Null => drop(row.entries.remove(at)),
                None => {}
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // The tests drive concrete drivers (`SqliteDriver`) directly, so they need the trait in scope;
    // the transport itself only ever holds a `dyn Driver` behind the ctx (#215 removed its last
    // `impl Driver`).
    use crate::cell::WireList;
    use crate::driver::Driver;

    // The tests write a leaf call's arguments as named fields (`payload`); these call the leaves with
    // them in declaration order and hand the result back as one wire list, the shape the tests compare.
    fn exec_payload(mut p: WireRow) -> Result<WireValue, BehaviorError> {
        let sql = text(arg(&mut p, "sql"));
        let params = list(arg(&mut p, "params"));
        let Some(mut record) = p.take("opts").and_then(opt_row) else {
            return execute_sql(&sql, params, "", "", 0, 0, None).map(wlist);
        };
        // `leaf` is which statement leaf the test calls, not a field of the record: `Null` ⇒ the read,
        // `{returning}` ⇒ a write (one with `returning` yields its rows). The number of rows a write wrote is
        // handed back as one `{changes}` row, the shape the tests compare.
        let returning = record
            .take("leaf")
            .and_then(opt_row)
            .map(|mut w| boolean(arg(&mut w, "returning")));
        match returning {
            None => execute_sql(&sql, params, "", "", 0, 0, Some(record)).map(wlist),
            Some(true) => {
                write_returning_sql(&sql, params, None, "", "", 0, 0, Some(record)).map(wlist)
            }
            Some(false) => write_sql(&sql, params, "", "", 0, 0, Some(record))
                .map(|n| wlist(vec![wrow(&[("changes", WireValue::int(n))])])),
        }
    }
    // The ports of ONE leaf call, named — the shape every payload in these tests is assembled as.
    type Ports<'a> = Vec<(&'a str, WireValue)>;

    fn wrow(pairs: &[(&str, WireValue)]) -> WireValue {
        WireValue::Row(WireRow {
            entries: pairs
                .iter()
                .map(|(k, v)| (k.to_string().into(), v.clone()))
                .collect(),
        })
    }
    fn items(w: &WireValue) -> Vec<WireValue> {
        match w {
            WireValue::List(l) => l.items.clone(),
            _ => panic!("not a list"),
        }
    }
    // The generic-wire PAYLOAD a covered runner hands a leaf: the node's ports as named fields.
    fn payload(ports: Ports<'_>) -> WireRow {
        WireRow {
            entries: ports
                .into_iter()
                .map(|(k, v)| (k.to_string().into(), v))
                .collect(),
        }
    }
    fn wlist(items: Vec<WireValue>) -> WireValue {
        WireValue::List(WireList { items })
    }
    // The `opts` control record port — the `ExecOptions` record the covered runner assembles — and `leaf`, which
    // statement leaf the test calls ([`exec_payload`]). `WireValue::Null` ⇒ the record's null field. A plain
    // READ omits the port.
    fn opts(
        db: WireValue,
        leaf: WireValue,
        parts: WireValue,
        guard: WireValue,
    ) -> (&'static str, WireValue) {
        (
            "opts",
            wrow(&[
                ("db", db),
                ("guard", guard),
                ("parts", parts),
                ("cast", WireValue::Null),
                ("leaf", leaf),
            ]),
        )
    }
    // A write leaf, and whether it yields rows. A READ passes `WireValue::Null` instead.
    fn write_mode(returning: bool) -> WireValue {
        wrow(&[("returning", WireValue::Bool(returning))])
    }
    //    (NO rows persist). Proves the tx boundary the covered runner relies on is genuinely atomic. ──
    // @verifies TX-10
    #[test]
    fn tx_commits_on_ok_and_rolls_back_on_err() {
        use crate::driver::SqliteDriver;
        let d = SqliteDriver::in_memory(&[
            "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)".to_string()
        ])
        .unwrap();
        let ins = |id: i64, v: &str| -> Result<(), BehaviorError> {
            exec_payload(payload(vec![
                opts(
                    WireValue::Null,
                    write_mode(false),
                    WireValue::Null,
                    WireValue::Null,
                ),
                (
                    "params",
                    wlist(vec![
                        WireValue::int(id),
                        WireValue::Str(v.to_string().into()),
                    ]),
                ),
                (
                    "sql",
                    WireValue::Str("INSERT INTO t (id, v) VALUES (?, ?)".into()),
                ),
            ]))
            .map(|_| ())
        };
        let row_count = |d: &SqliteDriver| -> i64 {
            let rows = d.prepare("SELECT COUNT(*) AS c FROM t").all(&[]).unwrap();
            // The driver materializes rows DIRECTLY as `WireValue::Row`; the COUNT cell is a `Num` (raw
            // decimal text). Match the wire shape (WireValue derives no Debug — assert structurally).
            match &rows[0] {
                WireValue::Row(r) => match r.entries.iter().find(|(k, _)| k == "c").map(|(_, v)| v)
                {
                    Some(WireValue::Int(n)) => *n,
                    _ => panic!("unexpected count cell"),
                },
                _ => panic!("unexpected count row"),
            }
        };

        // Ok body: two inserts on the tx connection → COMMIT → both rows persist.
        with_ambient_transaction(&seam::for_driver(&d), || {
            ins(1, "a")?;
            ins(2, "b")?;
            Ok(())
        })
        .unwrap();
        assert_eq!(
            row_count(&d),
            2,
            "a committed tx must persist all its writes"
        );

        // Err body: insert row 3 then fail mid-tx → ROLLBACK → row 3 must NOT persist (still 2 rows).
        let outcome: Result<(), BehaviorError> =
            with_ambient_transaction(&seam::for_driver(&d), || {
                ins(3, "c")?; // this write is issued inside the tx…
                Err(BehaviorError::new("BOOM", "mid-tx failure")) // …then the body errors → rollback
            });
        assert!(outcome.is_err(), "the body error must propagate");
        assert_eq!(
            row_count(&d),
            2,
            "a rolled-back tx must leave NO rows committed (row 3 gone)"
        );
    }

    // The RELATION runaway guard (#160), on the RAW child rows of a guarded relation child fetch: over
    // the cap ⇒ a LOUD failure carrying the byte-identical `LimitExceededError` message and the EXACT
    // batch count; within the cap ⇒ the rows, unchanged; NO guard port ⇒ never checked (the
    // byte-unchanged uncapped path). The rust leg of "the same behaviour in all five languages" — the
    // twin of the go `TestExecuteSQL_RelationGuardOnRawChildRows` and the TS conformance guard vectors,
    // proven against a real in-memory sqlite rather than by inspection.
    // @verifies LIMIT-1, GEN-10, LIMIT-1-01, GEN-10-01, FR-031-01
    #[test]
    fn relation_guard_trips_on_the_raw_child_rows_sqlite() {
        use crate::driver::SqliteDriver;
        let d = SqliteDriver::in_memory(&[
            "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)".to_string(),
            "INSERT INTO t (id, v) VALUES (1,'a'), (2,'b'), (3,'c')".to_string(),
        ])
        .unwrap();
        let read = |guard: Option<WireValue>| -> Result<WireValue, BehaviorError> {
            // The runaway cap rides as the `guard` FIELD of the control record; an UNCAPPED read
            // carries no record at all (the emitter omits the port entirely).
            let mut ports = vec![
                ("params", wlist(vec![])),
                (
                    "sql",
                    WireValue::Str("SELECT id, v FROM t ORDER BY id".into()),
                ),
            ];
            if let Some(g) = guard {
                ports.push(opts(WireValue::Null, WireValue::Null, WireValue::Null, g));
            }
            with_ambient_context(&seam::for_driver(&d), || {
                exec_payload(payload(ports.clone()))
            })
        };
        let cap = |limit: i64| {
            wrow(&[
                ("limit", WireValue::int(limit)),
                ("model", WireValue::Str("t".into())),
                ("relation", WireValue::Str("things".into())),
            ])
        };

        // 3 rows > cap 2 ⇒ the transport fails before the rows are handed on.
        let e = match read(Some(cap(2))) {
            Err(e) => e,
            Ok(_) => panic!("a relation batch over its cap must fail"),
        };
        assert_eq!(e.code, "LIMIT_EXCEEDED");
        assert_eq!(
            e.message,
            "Query limit exceeded: relation 'things' on t returned 3 records, but limit is 2. \
             This usually indicates a missing WHERE clause or an N+1 query pattern. Set a higher \
             limit or use pagination."
        );

        // 3 rows ≤ cap 3 ⇒ no failure, and the rows come back untouched.
        match read(Some(cap(3))) {
            Ok(out) => assert_eq!(
                items(&out).len(),
                3,
                "a batch within its cap returns its rows"
            ),
            Err(e) => panic!("a batch within its cap must pass: {}", e.message),
        }

        // No guard port at all ⇒ never checked (the uncapped statement is byte-unchanged).
        assert!(read(None).is_ok(), "an uncapped read must not be guarded");
    }

    // The parts of a statement, assembled by execute_sql (leaves.ts statementOf), proven
    // end-to-end against a real in-memory sqlite: a surviving fragment joins the HEAD with the plan's
    // `lead` (` WHERE …` here) and the plan's ` ORDER BY` tail is appended after it, its params bind
    // BEFORE the tail params, and a `skipped` fragment is DROPPED (its param never binds). The rust leg
    // of the five-language SKIP-WHERE parity.
    // @verifies GEN-15
    #[test]
    fn dynamic_where_assembles_and_drops_skipped() {
        use crate::driver::SqliteDriver;
        let d = SqliteDriver::in_memory(&[
            "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)".to_string(),
            "INSERT INTO t (id, v) VALUES (1,'a'), (2,'b'), (3,'c')".to_string(),
        ])
        .unwrap();
        let frag = |skipped: bool, sql: &str, p: WireValue| {
            wrow(&[
                ("skipped", WireValue::Bool(skipped)),
                ("sql", WireValue::Str(sql.to_string().into())),
                ("params", wlist(vec![p])),
            ])
        };
        // frag 0 survives (`id > 1`); frag 1 is skipped (`v = 'zzz'`) — its param must NEVER bind. The
        // plan carries what finishes the statement: no static WHERE in the head ⇒ `lead: "WHERE"` (the
        // survivor OPENS one), and the ` ORDER BY id` tail. The transport concatenates head + clause +
        // tail — it never scans for the boundary.
        let plan = wrow(&[
            (
                "items",
                wlist(vec![
                    frag(false, "id > ?", WireValue::int(1)),
                    frag(true, "v = ?", WireValue::Str("zzz".into())),
                ]),
            ),
            ("lead", WireValue::Str(" WHERE ".into())),
            ("join", WireValue::Str(" AND ".into())),
            ("needed", WireValue::Bool(false)),
            ("tail", WireValue::Str(" ORDER BY id".into())),
            ("tailParams", wlist(vec![])),
        ]);
        let out = with_ambient_context(&seam::for_driver(&d), || {
            exec_payload(payload(vec![
                opts(
                    WireValue::Null,
                    WireValue::Null,
                    wlist(vec![plan]),
                    WireValue::Null,
                ),
                ("params", wlist(vec![])),
                ("sql", WireValue::Str("SELECT id FROM t".into())),
            ]))
        })
        .unwrap();
        // WHERE id > 1 → ids {2,3}; the skipped `v = ?` fragment was dropped (else a bind-count error
        // or 0 rows). Proves splice position, skip-drop, and the single surviving param binding.
        assert_eq!(items(&out).len(), 2);
    }

    // #192 — a MIXED read as the emitter now lowers it (CLAUDE.md §2): the BOUNDED predicate is the
    // statement's own static WHERE and the page count binds after it, so the surviving fragment has to
    // CONTINUE that WHERE with ` AND ` (a second ` WHERE ` is a syntax error) and its param has to bind
    // BETWEEN the bounded value and the count (any other order binds `id > 'c'` / `v = 1` and returns
    // nothing). Proven end-to-end against a real sqlite: only the correct assembly yields row 3.
    // @verifies GEN-15
    #[test]
    fn dynamic_where_continues_a_bounded_where() {
        use crate::driver::SqliteDriver;
        let d = SqliteDriver::in_memory(&[
            "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)".to_string(),
            "INSERT INTO t (id, v) VALUES (1,'a'), (2,'b'), (3,'c')".to_string(),
        ])
        .unwrap();
        // With a plan the `sql` port is the statement's HEAD (up to its WHERE region) and the plan
        // carries what finishes it: `lead: "AND"` (the head ends in a static WHERE), the
        // ` ORDER BY id LIMIT ?` tail and the tail's own bound count.
        let plan = wrow(&[
            (
                "items",
                wlist(vec![wrow(&[
                    ("skipped", WireValue::Bool(false)),
                    ("sql", WireValue::Str("v = ?".into())),
                    ("params", wlist(vec![WireValue::Str("c".into())])),
                ])]),
            ),
            ("lead", WireValue::Str(" AND ".into())),
            ("join", WireValue::Str(" AND ".into())),
            ("needed", WireValue::Bool(false)),
            ("tail", WireValue::Str(" ORDER BY id LIMIT ?".into())),
            ("tailParams", wlist(vec![WireValue::int(2)])),
        ]);
        let out = with_ambient_context(&seam::for_driver(&d), || {
            exec_payload(payload(vec![
                opts(
                    WireValue::Null,
                    WireValue::Null,
                    wlist(vec![plan]),
                    WireValue::Null,
                ),
                ("params", wlist(vec![WireValue::int(1)])),
                (
                    "sql",
                    WireValue::Str("SELECT id FROM t WHERE id > ?".into()),
                ),
            ]))
        })
        .unwrap();
        let rows = items(&out);
        assert_eq!(rows.len(), 1, "id > 1 AND v = 'c' selects exactly one row");
        match &rows[0] {
            WireValue::Row(r) => match r.entries.iter().find(|(k, _)| k == "id").map(|(_, v)| v) {
                Some(WireValue::Int(n)) => assert_eq!(*n, 3),
                _ => panic!("unexpected id cell"),
            },
            _ => panic!("unexpected row"),
        }
    }

    // #217 R1 — INSIDE a transaction, a statement's named database must AGREE with the one the
    // transaction opened on, or be LOUD. The pin is resolved BEFORE routing (per-execution ownership
    // depends on it), so `intent.db` used to be dropped unread: a `db:"B"` statement inside a tx on the
    // DEFAULT connection ran on the DEFAULT one, silently, and an UNREGISTERED name never surfaced at all.
    // A transaction is ONE connection on ONE database, so the two cannot both be honored.
    //
    // The whole matrix is asserted, the NORMAL cases included: an unnamed in-body statement, and one
    // naming the tx's OWN database, must NOT become loud. The rust leg; twins in TS / go / python / php.
    // A writer scope of one database leaves the reads of another database on that database's reader.
    // @verifies RW-3, MDB-1
    #[test]
    fn with_writer_of_one_database_leaves_the_reads_of_another_on_its_reader() {
        use crate::connection_routing::test_support::{recording_stub, SeamLog};
        use crate::connection_routing::{ConnectionRegistry, ReaderWriterPools, RoutingConfig};
        use std::sync::{Arc, Mutex};

        let log: SeamLog = Arc::new(Mutex::new(Vec::new()));
        let routing = RoutingConfig {
            registry: ConnectionRegistry::from_default(ReaderWriterPools::split(
                recording_stub("A-reader", &log),
                recording_stub("A-writer", &log),
            ))
            .add(
                "B",
                ReaderWriterPools::split(
                    recording_stub("B-reader", &log),
                    recording_stub("B-writer", &log),
                ),
            )
            .build()
            .unwrap(),
        };
        let base = seam::for_routing(&routing).unwrap();
        let reads = |ctx: &ExecutionContext| {
            log.lock().unwrap().clear();
            with_ambient_context(ctx, || {
                seam::execute(ctx, "SELECT 1", &[], &seam::StatementIntent::read()).unwrap();
                let named = seam::StatementIntent {
                    db: Some("B".into()),
                    ..seam::StatementIntent::read()
                };
                seam::execute(ctx, "SELECT 1", &[], &named).unwrap();
            });
            log.lock().unwrap().clone()
        };
        // No db: the default database only.
        assert_eq!(reads(&base.with_writer()), ["A-writer:all", "B-reader:all"]);
        assert_eq!(
            reads(&base.with_writer_of(Some("B"))),
            ["A-reader:all", "B-writer:all"]
        );
    }

    // @verifies GEN-6, GEN-6-1
    #[test]
    fn inside_a_transaction_a_statement_runs_on_its_own_database() {
        use crate::connection_routing::test_support::{failing_stub, recording_stub, SeamLog};
        use crate::connection_routing::{ConnectionRegistry, ReaderWriterPools, RoutingConfig};
        use std::sync::{Arc, Mutex};

        // The DEFAULT connection's driver REFUSES this statement (the stand-in for "that table is not
        // here"), B's serves it — so a silently mis-routed statement is told apart from a LOUD refusal.
        const SQL: &str = "SELECT id, name FROM named_users ORDER BY id";
        let log: SeamLog = Arc::new(Mutex::new(Vec::new()));
        let routing = RoutingConfig {
            registry: ConnectionRegistry::from_default(ReaderWriterPools::single(failing_stub(
                "A", &log, SQL,
            )))
            .add("B", ReaderWriterPools::single(recording_stub("B", &log)))
            .build()
            .unwrap(),
        };
        let base = seam::for_routing(&routing).unwrap();
        let read = |db: WireValue| {
            exec_payload(payload(vec![
                ("params", wlist(vec![])),
                ("sql", WireValue::Str(SQL.into())),
                opts(db, WireValue::Null, WireValue::Null, WireValue::Null),
            ]))
        };
        let err_of = |r: Result<WireValue, BehaviorError>, what: &str| -> String {
            match r {
                Err(e) => e.message,
                Ok(_) => panic!("{what} must FAIL"),
            }
        };

        // A transaction on the DEFAULT connection (the ctx names none).
        with_ambient_transaction(&base, || {
            // A statement naming ANOTHER database runs on that one, outside the transaction.
            read(WireValue::Str("B".into())).map(|_| ())?;
            // An UNREGISTERED name is refused.
            let g = err_of(
                read(WireValue::Str("ghost".into())),
                r#"db "ghost" inside a tx"#,
            );
            assert!(g.contains("under name 'ghost'"), "{g}");
            Ok(())
        })
        .unwrap();

        // A transaction on "B": the statement naming "B" runs on the pin, and one of the default database, named or not, on
        // that, whose driver refuses it.
        log.lock().unwrap().clear();
        let on_b = base.with_connection_name(Some("B"));
        with_ambient_transaction(&on_b, || {
            read(WireValue::Str("B".into())).map(|_| ())?;
            for db in [WireValue::Null, WireValue::Str("default".into())] {
                err_of(read(db), "a statement of the default database in a B tx");
            }
            Ok(())
        })
        .unwrap();
        let mut seen = log.lock().unwrap().clone();
        let of_default = seen.iter().filter(|e| e.starts_with("A:")).count();
        assert!(of_default >= 2, "{seen:?}");
        seen.retain(|e| e.starts_with("B:"));
        assert_eq!(
            seen,
            vec![
                "B:checkout".to_string(), // the tx's ONE connection
                "B:run".to_string(),      // BEGIN
                "B:all".to_string(),      // db="B" — served by the pin
                "B:run".to_string(),      // COMMIT
            ],
            "the statement of B ran on its ONE checkout: {seen:?}"
        );
    }

    // A statement's placeholders are the ones of the database it runs on, inside a transaction of it as outside.
    // @verifies SQL-1, GEN-6
    #[test]
    fn a_named_database_is_sent_the_placeholders_of_its_dialect() {
        use crate::connection_routing::{ConnectionRegistry, ReaderWriterPools, RoutingConfig};
        use crate::driver::{PreparedStatement, RunInfo};
        use crate::seam::TxConnection;
        use std::sync::{Arc, Mutex};

        type Sent = Arc<Mutex<Vec<String>>>;
        struct NoRows;
        impl PreparedStatement for NoRows {
            fn all(&mut self, _p: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
                Ok(Vec::new())
            }
            fn run(&mut self, _p: &[Value]) -> Result<RunInfo, SqlFailure> {
                Ok(RunInfo {
                    changes: 0,
                    last_insert_rowid: 0,
                })
            }
        }
        /// A driver of one dialect that keeps the text of every statement it is sent.
        struct Keeps(&'static str, Sent);
        impl Driver for Keeps {
            fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_> {
                self.1.lock().unwrap().push(sql.to_string());
                Box::new(NoRows)
            }
            fn dialect(&self) -> &'static str {
                self.0
            }
            fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
                crate::driver::forwarding_tx(self)
            }
            fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
                crate::driver::forwarding_tx_no_begin(self)
            }
        }

        let sent: Sent = Arc::default();
        let routing = RoutingConfig {
            registry: ConnectionRegistry::from_default(ReaderWriterPools::single(Arc::new(Keeps(
                "mysql",
                Sent::default(),
            ))))
            .add(
                "B",
                ReaderWriterPools::single(Arc::new(Keeps("postgres", Arc::clone(&sent)))),
            )
            .build()
            .unwrap(),
        };
        let base = seam::for_routing(&routing).unwrap();
        let read = |db: WireValue| {
            exec_payload(payload(vec![
                ("params", wlist(vec![WireValue::int(1)])),
                (
                    "sql",
                    WireValue::Str("SELECT id FROM t WHERE id = ?".into()),
                ),
                opts(db, WireValue::Null, WireValue::Null, WireValue::Null),
            ]))
            .map(|_| ())
        };

        with_ambient_context(&base, || read(WireValue::Str("B".into()))).unwrap();
        assert_eq!(*sent.lock().unwrap(), ["SELECT id FROM t WHERE id = $1"]);

        sent.lock().unwrap().clear();
        let on_b = base.with_connection_name(Some("B"));
        with_ambient_transaction(&on_b, || read(WireValue::Str("B".into()))).unwrap();
        let seen = sent.lock().unwrap().clone();
        assert!(
            seen.contains(&"SELECT id FROM t WHERE id = $1".to_string()),
            "{seen:?}"
        );
    }

    // #217 R2 — a NON-ROUTED ctx rejects a named statement IDENTICALLY inside a transaction and outside
    // it. The guard used to sit BEFORE the pin on the TS/php planes and AFTER it here, so "a named
    // statement in a non-routed tx" threw in two languages and ran silently in three.
    // @verifies GEN-6, GEN-6-1
    #[test]
    fn named_db_on_a_non_routed_context_is_loud_inside_a_transaction_too() {
        use crate::driver::SqliteDriver;
        let d = SqliteDriver::in_memory(&["CREATE TABLE t (id INTEGER PRIMARY KEY)".to_string()])
            .unwrap();
        let ctx = seam::for_driver(&d);
        let stmt = |db: WireValue| {
            exec_payload(payload(vec![
                ("params", wlist(vec![])),
                ("sql", WireValue::Str("SELECT id FROM t".into())),
                opts(db, WireValue::Null, WireValue::Null, WireValue::Null),
            ]))
        };
        let loud = |r: Result<WireValue, BehaviorError>, what: &str| match r {
            Err(e) => assert!(
                e.message.contains("names connection 'analytics'"),
                "{what}: {}",
                e.message
            ),
            Ok(_) => panic!("{what} must be LOUD"),
        };
        with_ambient_context(&ctx, || {
            loud(stmt(WireValue::Str("analytics".into())), "outside a tx")
        });
        with_ambient_transaction(&ctx, || {
            loud(
                stmt(WireValue::Str("analytics".into())),
                "inside a tx (must match the outside outcome)",
            );
            // …and the ordinary unnamed statement still runs on the pin.
            stmt(WireValue::Null).map(|_| ())
        })
        .unwrap();
    }

    // #217 (2nd remand) — the READ-ONLY / WRITER DERIVATION of a tx-scoped ctx must carry the
    // transaction's connection NAME. Such a derivation keeps the PIN, so dropping the name leaves a ctx
    // that still resolves the transaction's connection while claiming to be on another database: a
    // statement naming the tx's OWN database gets a FALSE LOUD, and one naming the other database RUNS on
    // the pinned connection. php was the language that dropped it; rust carries it in `with_read_only` /
    // `with_writer` — this pins that, because the R1 gates only used the ctx the tx boundary hands the
    // body DIRECTLY. Driven through the central seam, which is where `connection_for` is called.
    // @verifies GEN-6, RW-3
    #[test]
    fn named_db_agreement_survives_the_read_only_and_writer_derivations() {
        use crate::connection_routing::test_support::{recording_stub, SeamLog};
        use crate::connection_routing::{ConnectionRegistry, ReaderWriterPools, RoutingConfig};
        use crate::seam::{execute, StatementIntent, TxDecision};
        use std::sync::{Arc, Mutex};

        let log: SeamLog = Arc::new(Mutex::new(Vec::new()));
        let routing = RoutingConfig {
            registry: ConnectionRegistry::from_default(ReaderWriterPools::single(recording_stub(
                "A", &log,
            )))
            .add("B", ReaderWriterPools::single(recording_stub("B", &log)))
            .build()
            .unwrap(),
        };
        let base = seam::for_routing(&routing).unwrap();
        let on_b = base.with_connection_name(Some("B"));
        seam::with_transaction_decided(&on_b, |tx_ctx| {
            let ro = tx_ctx.with_read_only();
            let wr = tx_ctx.with_writer();
            let both = ro.with_writer();
            for (what, ctx) in [
                ("the tx ctx itself", tx_ctx),
                ("with_read_only()", &ro),
                ("with_writer()", &wr),
                ("with_read_only().with_writer()", &both),
            ] {
                // NO FALSE LOUD: the tx's OWN database still runs on the pinned connection, and so does an
                // UNNAMED statement (the ordinary in-body one).
                for intent in [
                    StatementIntent {
                        write: false,
                        db: Some("B".to_string()),
                        read: None,
                    },
                    StatementIntent::read(),
                ] {
                    assert!(
                        execute(ctx, "SELECT 1", &[], &intent).is_ok(),
                        "{what}: a statement of the tx's own db must NOT be rejected"
                    );
                }
                // …and a DIFFERENT database is still LOUD (it would otherwise run on B's pinned conn).
                let e = match execute(
                    ctx,
                    "SELECT 1",
                    &[],
                    &StatementIntent {
                        write: false,
                        db: Some("default".to_string()),
                        read: None,
                    },
                ) {
                    Err(e) => e,
                    Ok(_) => panic!("{what}: a different db must stay rejected"),
                };
                assert!(
                    e.message.contains("transaction opened on 'B'"),
                    "{what}: {}",
                    e.message
                );
            }
            Ok(TxDecision::Commit(()))
        })
        .unwrap();
        // Every statement of the whole transaction — the seam-issued BEGIN/COMMIT included — ran on B, and
        // NOTHING on the default: the derivations did not divert an in-body statement to another
        // connection. (`recording_stub` logs one entry per statement it serves, so this is the transcript.)
        //
        // This is the ONE assertion here, and a `.filter(ends_with(":checkout")).count() == 1` next to it
        // was deleted rather than kept: in rust it cannot fail. `ConnectionRegistry` holds
        // `Arc<dyn Driver>`, not pools (`connection_routing.rs` `ReaderWriterPools`), `resolve_pool`
        // returns a BORROW of the very same `Arc`, and `ReaderWriterPools::single` puts one allocation in
        // both roles — so an in-body statement that resolved by ROUTING instead of by the pin would reach
        // the SAME stub and log the SAME `B:all`, via `prepare()`, which is not a checkout
        // (`:checkout` comes only from the stub's `acquire_tx`/`begin_tx` hook). The count is 1 whether the
        // pin holds or not; an assertion that cannot go red is not a gate. What DOES fire is this
        // transcript, when the tx opens on the wrong driver (`["A:checkout", "A:run", …]`), and — measured —
        // the in-body "a different db must stay rejected" assertions above, which fail the moment the
        // disagreement guard stops rejecting.
        let seen = log.lock().unwrap().clone();
        assert!(
            seen.iter().all(|e| e.starts_with("B:")) && !seen.is_empty(),
            "the whole tx must run on B: {seen:?}"
        );
    }

    // #217 (the TRANSACTION half, the rust twin of go's #215) — WHICH database a COVERED transaction
    // opens on is the CTX's answer. A statement names its db in its own `StatementIntent`; a transaction
    // has no statement to carry one, and this boundary takes only a body — so the name rides on the ctx
    // (`with_connection_name`) and the ONE acquire point reads it (`tx_driver`). It used to be a
    // PARAMETER of a second `…_isolated_on` entry point that `with_transaction_decided` called with
    // `None`, so EVERY covered transaction opened on the DEFAULT connection's writer however the ctx was
    // built — rust alone, since go (`WithConnectionName`), python (`with_connection_name`), TS
    // (`withTransactionAsync(…, connection?)`) and php (`routedTransaction(…, ?string)`) all name it.
    //
    // The transcript is the proof: the whole BEGIN…COMMIT envelope, the body's statement included, runs
    // on the NAMED connection and the default sees NOTHING.
    // @verifies GEN-6, GEN-3
    #[test]
    fn a_covered_transaction_opens_on_the_db_the_ctx_names() {
        use crate::connection_routing::test_support::{recording_stub, SeamLog};
        use crate::connection_routing::{ConnectionRegistry, ReaderWriterPools, RoutingConfig};
        use std::sync::{Arc, Mutex};

        let transcript = |name: Option<&str>| -> Vec<String> {
            let log: SeamLog = Arc::new(Mutex::new(Vec::new()));
            let routing = RoutingConfig {
                registry: ConnectionRegistry::from_default(ReaderWriterPools::single(
                    recording_stub("A", &log),
                ))
                .add("B", ReaderWriterPools::single(recording_stub("B", &log)))
                .build()
                .unwrap(),
            };
            let base = seam::for_routing(&routing).unwrap();
            let ctx = base.with_connection_name(name);
            with_ambient_transaction(&ctx, || {
                exec_payload(payload(vec![
                    ("params", wlist(vec![])),
                    ("sql", WireValue::Str("SELECT 1".into())),
                    opts(
                        name.map_or(WireValue::Null, |n| WireValue::Str(n.to_string().into())),
                        WireValue::Null,
                        WireValue::Null,
                        WireValue::Null,
                    ),
                ]))
                .map(|_| ())
            })
            .unwrap();
            let seen = log.lock().unwrap().clone();
            seen
        };

        // NAMED ⇒ the whole envelope on B; the default connection is never touched.
        let named = transcript(Some("B"));
        assert!(
            named.iter().all(|e| e.starts_with("B:")),
            "a named covered tx must run entirely on that db: {named:?}"
        );
        assert_eq!(
            named,
            vec![
                "B:checkout".to_string(), // the tx takes ONE connection out of B — and only one
                "B:run".to_string(),      // BEGIN, seam-issued
                "B:all".to_string(),      // the body's statement
                "B:run".to_string(),      // COMMIT, seam-issued
            ],
            "ONE checkout on B, then BEGIN + the body statement + COMMIT on it: {named:?}"
        );
        // UNNAMED (the other side of the same rule) ⇒ the DEFAULT connection. A `B:` here would mean the
        // name leaked from somewhere other than the ctx.
        let unnamed = transcript(None);
        assert!(
            unnamed.iter().all(|e| e.starts_with("A:")),
            "an unnamed covered tx must run on the default connection: {unnamed:?}"
        );
    }

    // #217 — the statement's own NAMED DATABASE reaches the router. The `db` field of the control
    // record is the ONLY thing that decides WHICH registered connection serves the statement; a single-DB
    // setup cannot tell a honored name from a dropped one, which is exactly why the defect survived the
    // single-DB conformance and livedb suites.
    //
    // The two connections are made DISJOINT the way two real databases are: the DEFAULT connection's
    // driver REFUSES this statement (a `failing_stub` — the stand-in for "that table does not exist
    // here"), `B`'s serves it. So the negative control is IN PLACE rather than reasoned about: with the
    // name dropped to a wire null (the pre-#217 lowering) the SAME statement lands on the default and
    // fails, which is what a cross-DB relation did against its parent's database.
    //
    // The rust leg of "the same behaviour in all five languages": the twin of the TS `leaves.test.ts`
    // #217 tests, the go `TestExecuteSQL_NamedDBRoutesTheStatement`, the python
    // `test_named_db_routes_the_statement` and the php `NamedDbRoutingTest`.
    // @verifies GEN-6, GEN-6-01, GEN-6-1
    #[test]
    fn named_db_routes_the_statement() {
        use crate::connection_routing::test_support::{failing_stub, recording_stub, SeamLog};
        use crate::connection_routing::{ConnectionRegistry, ReaderWriterPools, RoutingConfig};
        use std::sync::{Arc, Mutex};

        const SQL: &str = "SELECT id, name FROM named_users ORDER BY id";
        let log: SeamLog = Arc::new(Mutex::new(Vec::new()));
        let routing = RoutingConfig {
            registry: ConnectionRegistry::from_default(ReaderWriterPools::single(failing_stub(
                "A", &log, SQL,
            )))
            .add("B", ReaderWriterPools::single(recording_stub("B", &log)))
            .build()
            .unwrap(),
        };
        let ctx = seam::for_routing(&routing).unwrap();
        let read = |db: WireValue| {
            with_ambient_context(&ctx, || {
                exec_payload(payload(vec![
                    ("params", wlist(vec![])),
                    ("sql", WireValue::Str(SQL.into())),
                    opts(db, WireValue::Null, WireValue::Null, WireValue::Null),
                ]))
            })
        };

        // NAMED ⇒ B served it (and B alone — the default would have refused).
        assert!(
            read(WireValue::Str("B".into())).is_ok(),
            "a `db: \"B\"` statement must be served by the B connection"
        );
        assert_eq!(*log.lock().unwrap(), vec!["B:all".to_string()]);

        // NEGATIVE CONTROL — the name DROPPED (a wire null, the pre-#217 lowering) sends the SAME
        // statement to the DEFAULT connection, which cannot serve it.
        let e = match read(WireValue::Null) {
            Err(e) => e,
            Ok(_) => {
                panic!("a `db: null` statement must land on the DEFAULT connection and fail there")
            }
        };
        assert!(
            e.message.contains("refuses"),
            "the dropped name must reach the DEFAULT connection: {}",
            e.message
        );
        assert_eq!(
            *log.lock().unwrap(),
            vec!["B:all".to_string(), "A:all".to_string()],
            "the log must show the second statement served by A, not B"
        );

        // An UNREGISTERED name is LOUD, never a silent fall back to the default.
        let g = match read(WireValue::Str("ghost".into())) {
            Err(e) => e,
            Ok(_) => panic!("an unregistered connection name must be LOUD"),
        };
        assert!(
            g.message
                .contains("no connection registered under name 'ghost'"),
            "unknown-name failure = {}",
            g.message
        );
    }

    // A named statement on a NON-ROUTED ctx (the base `for_driver` path) has no registry to resolve the
    // name against, so it must be LOUD. Running it on the single driver anyway is the silent
    // wrong-database execution named-DB lowering exists to prevent.
    // @verifies GEN-6, GEN-6-1
    #[test]
    fn named_db_on_a_non_routed_context_is_loud() {
        use crate::driver::SqliteDriver;
        let d = SqliteDriver::in_memory(&["CREATE TABLE t (id INTEGER PRIMARY KEY)".to_string()])
            .unwrap();
        let ctx = seam::for_driver(&d);
        let read = |db: WireValue| {
            with_ambient_context(&ctx, || {
                exec_payload(payload(vec![
                    ("params", wlist(vec![])),
                    ("sql", WireValue::Str("SELECT id FROM t".into())),
                    opts(db, WireValue::Null, WireValue::Null, WireValue::Null),
                ]))
            })
        };
        let e = match read(WireValue::Str("analytics".into())) {
            Err(e) => e,
            Ok(_) => panic!("a named statement on a non-routed ctx must be LOUD"),
        };
        assert!(
            e.message
                .contains("a statement names connection 'analytics'"),
            "non-routed named failure = {}",
            e.message
        );
        // The DEFAULT connection is the single-driver case itself and still runs.
        assert!(read(WireValue::Null).is_ok());
    }

    // #207 — the leaf hands the central seam ONE `StatementIntent`, derived from the statement's RUN
    // MODE, and `connection_for` resolves the CONNECTION from it (`resolve_pool`: write ⇒ the writer
    // pool). The branch that selects the SEAM is a DIFFERENT question: a RETURNING write runs on the ROW
    // seam (`seam::execute`) and is still a write. Deriving the intent from the branch — which is
    // what this transport did — sent `INSERT … RETURNING` to the READ REPLICA. The conformance/livedb
    // setups run reader === writer, which is why no cross-language leg saw it.
    //
    // The gate drives the PRODUCTION function: a routed ctx over a SPLIT reader/writer pair is installed
    // as the ambient the way a consumer installs one (`with_ambient_context`, reachable since #214), and
    // each pool records the statements it served. What comes back is where `execute_sql` actually sent
    // them — not where a re-derivation of the rule says it should have. Composing `statement_intent` with
    // `resolve_pool` in the test instead proved only that those two agree with each other: it stayed
    // green with `execute_sql`'s intent handoff reverted to the #207 shape, which is no gate at all.
    // @verifies RW-1, RW-1-01
    #[test]
    fn the_run_mode_not_the_seam_branch_picks_the_pool() {
        use crate::connection_routing::test_support::{recording_stub, SeamLog};
        use crate::connection_routing::{ConnectionRegistry, ReaderWriterPools, RoutingConfig};
        use std::sync::{Arc, Mutex};

        let log: SeamLog = Arc::new(Mutex::new(Vec::new()));
        let routing = RoutingConfig {
            registry: ConnectionRegistry::from_default(ReaderWriterPools {
                reader: recording_stub("reader", &log),
                writer: recording_stub("writer", &log),
            })
            .build()
            .unwrap(),
        };
        let ctx = seam::for_routing(&routing).unwrap();
        let issue = |write: Option<bool>, sql: &str| {
            // A READ carries NO control record at all (the emitter omits the port); a write carries the
            // run mode, whose `returning` picks the SEAM.
            let mut ports = vec![
                ("params", wlist(vec![])),
                ("sql", WireValue::Str(sql.to_string().into())),
            ];
            if let Some(returning) = write {
                ports.push(opts(
                    WireValue::Null,
                    wrow(&[("returning", WireValue::Bool(returning))]),
                    WireValue::Null,
                    WireValue::Null,
                ));
            }
            with_ambient_context(&ctx, || match write {
                None => exec_payload(payload(ports)),
                Some(_) => with_ambient_transaction(&ctx, || exec_payload(payload(ports))),
            })
            .unwrap();
        };
        issue(None, "SELECT id FROM users");
        issue(
            Some(true),
            "INSERT INTO users (name) VALUES (?) RETURNING id",
        );
        issue(Some(false), "INSERT INTO users (name) VALUES (?)");
        // A READ → the READER; BOTH write modes → the WRITER. The RETURNING one is the #207 case: with
        // the intent taken from the seam BRANCH it landed on the reader. And the trailing seam name
        // shows the two decisions are INDEPENDENT rather than accidentally aligned — the RETURNING write
        // is on the WRITER *and* on the ROW seam (`all`), the plain write on the WRITE seam (`run`).
        assert_eq!(
            log.lock().unwrap().as_slice(),
            [
                "reader:all", // a transaction each: checkout, BEGIN, the write, COMMIT
                "writer:checkout",
                "writer:run",
                "writer:all",
                "writer:run",
                "writer:checkout",
                "writer:run",
                "writer:run",
                "writer:run",
            ],
        );

        // The shape that pairs with those seams, end-to-end on a real sqlite: a RETURNING write returns
        // its ROWS, a non-returning one the number of rows it wrote.
        use crate::driver::SqliteDriver;
        let d = SqliteDriver::in_memory(&[
            "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)".to_string(),
        ])
        .unwrap();
        let insert = |returning: bool, sql: &str| {
            let ports = vec![
                opts(
                    WireValue::Null,
                    wrow(&[("returning", WireValue::Bool(returning))]),
                    WireValue::Null,
                    WireValue::Null,
                ),
                ("params", wlist(vec![WireValue::Str("A".into())])),
                ("sql", WireValue::Str(sql.to_string().into())),
            ];
            let ctx = seam::for_driver(&d);
            with_ambient_context(&ctx, || {
                with_ambient_transaction(&ctx, || exec_payload(payload(ports)))
            })
            .unwrap()
        };
        let returning = insert(true, "INSERT INTO users (name) VALUES (?) RETURNING id");
        match &items(&returning)[0] {
            WireValue::Row(r) => assert!(
                r.entries.iter().any(|(k, _)| k == "id"),
                "a RETURNING write must return ROWS, not the write summary"
            ),
            _ => panic!("the RETURNING write's result element is not a row"),
        }
        let summary = insert(false, "INSERT INTO users (name) VALUES (?)");
        match &items(&summary)[0] {
            WireValue::Row(r) => assert!(
                r.entries.iter().any(|(k, _)| k == "changes"),
                "a non-returning write must return the number of rows it wrote"
            ),
            _ => panic!("the write summary element is not a row"),
        }
    }

    // A write runs only inside an open transaction of the context it is bound to: outside one it fails before any SQL
    // is issued, whatever it returns.
    // @verifies TX-9, TX-9-01, FR-008-03
    #[test]
    fn a_write_requires_a_transaction_of_its_own_context_sqlite() {
        use crate::driver::SqliteDriver;
        let open =
            || SqliteDriver::in_memory(&["CREATE TABLE t (id INTEGER)".to_string()]).unwrap();
        let (d, other) = (open(), open());
        let (ctx, other_ctx) = (seam::for_driver(&d), seam::for_driver(&other));
        let read_only = ctx.with_writer();
        for (returning, sql) in [
            (false, "INSERT INTO t (id) VALUES (1)"),
            (true, "INSERT INTO t (id) VALUES (1) RETURNING id"),
        ] {
            let write = || {
                exec_payload(payload(vec![
                    opts(
                        WireValue::Null,
                        write_mode(returning),
                        WireValue::Null,
                        WireValue::Null,
                    ),
                    ("params", wlist(vec![])),
                    ("sql", WireValue::Str(sql.into())),
                ]))
            };
            let kind = |r: Result<WireValue, BehaviorError>| r.unwrap_err().message;
            let outside = "Write operation \"WRITE\" requires a transaction";
            assert!(kind(with_ambient_context(&ctx, write)).contains(outside));
            let elsewhere = || with_ambient_context(&ctx, write);
            assert!(kind(with_ambient_transaction(&other_ctx, elsewhere)).contains(outside));
            assert!(kind(with_ambient_context(&read_only, write)).contains("read-only context"));
        }
        let rows = d.prepare("SELECT id FROM t").all(&[]).unwrap();
        assert!(rows.is_empty());
    }

    // #215 — a covered-plane transaction is the runtime's ONE transaction. `with_ambient_transaction`
    // ran its own BEGIN/COMMIT on a driver it fetched itself, which looked equivalent and was not: the
    // central boundary ALSO seam-issues its tx-control (so a middleware sees it). That did not
    //
    // happen, and the single-pool conformance/livedb setups cannot tell — reader IS writer there.
    //
    // The gate runs a covered tx on a routed ctx over a SPLIT pair and reads back three transcripts:
    // WHICH pool each statement went to, WHAT a registered middleware saw, and where the read AFTER the
    // tx landed. All three come from the PRODUCTION functions (`with_ambient_transaction` +
    // `execute_sql` through `with_ambient_context`) — nothing here re-derives a rule.
    // @verifies GEN-3, RW-1, RW-2
    #[test]
    fn a_covered_transaction_runs_through_the_central_boundary() {
        use crate::connection_routing::test_support::{recording_stub, SeamLog};
        use crate::connection_routing::{ConnectionRegistry, ReaderWriterPools, RoutingConfig};
        use crate::middleware::{
            create_middleware, use_middleware, with_middleware_scope, SqlHookFn, SqlNext,
        };
        use std::sync::{Arc, Mutex};

        let pools: SeamLog = Arc::new(Mutex::new(Vec::new()));
        let routing = RoutingConfig {
            registry: ConnectionRegistry::from_default(ReaderWriterPools {
                reader: recording_stub("reader", &pools),
                writer: recording_stub("writer", &pools),
            })
            .build()
            .unwrap(),
        };
        let ctx = seam::for_routing(&routing).unwrap();
        let read = || {
            with_ambient_context(&ctx, || {
                exec_payload(payload(vec![
                    ("params", wlist(vec![])),
                    ("sql", WireValue::Str("SELECT id FROM users".into())),
                ]))
            })
        };

        // Before any transaction: a read is a plain read ⇒ the READER.
        read().unwrap();
        assert_eq!(pools.lock().unwrap().as_slice(), ["reader:all"]);

        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let observed = Arc::clone(&seen);
        with_middleware_scope(|| {
            let mw = create_middleware::<(), _, fn() -> ()>(
                Some(SqlHookFn(
                    move |sql: &str, params: &[Value], next: &SqlNext| {
                        observed.lock().unwrap().push(sql.to_string());
                        next(sql, params)
                    },
                )),
                None,
            );
            use_middleware(&mw);
            with_ambient_transaction(&ctx, || {
                // A READ inside the tx: its intent says READER, but the tx PIN wins — this is the
                // "a read in a transaction sticks to the tx connection" half.
                exec_payload(payload(vec![
                    ("params", wlist(vec![])),
                    ("sql", WireValue::Str("SELECT id FROM users".into())),
                ]))?;
                exec_payload(payload(vec![
                    opts(
                        WireValue::Null,
                        write_mode(false),
                        WireValue::Null,
                        WireValue::Null,
                    ),
                    ("params", wlist(vec![])),
                    (
                        "sql",
                        WireValue::Str("INSERT INTO users (name) VALUES (?)".into()),
                    ),
                ]))
                .map(|_| ())
            })
            .unwrap();
        });

        // (1) the BEGIN is drawn from the WRITER pool, and (2) BOTH body statements — the READ included
        // — ran on that same tx connection, never on the reader.
        assert_eq!(
            pools.lock().unwrap().as_slice(),
            [
                "reader:all",      // the pre-tx read
                "writer:checkout", // the tx's ONE connection, taken out of the WRITER pool
                "writer:run",      // BEGIN, on that connection
                "writer:all",      // the body's READ — the tx pin wins over its read intent
                "writer:run",      // the body's write
                "writer:run",      // COMMIT, on the same pinned connection
            ]
        );
        // (3) the tx-control is SEAM-issued, so a registered middleware observes the whole envelope.
        assert_eq!(
            seen.lock().unwrap().as_slice(),
            [
                "BEGIN",
                "SELECT id FROM users",
                "INSERT INTO users (name) VALUES (?)",
                "COMMIT",
            ]
        );

        // (4) the read of the next scope (`read` is a scope of its own; the transaction was one by itself)
        // starts on the reader again.
        pools.lock().unwrap().clear();
        read().unwrap();
        assert_eq!(pools.lock().unwrap().as_slice(), ["reader:all"]);
    }

    use crate::driver::PreparedStatement;
    use crate::errors::SqlFailure;
    use crate::seam::TxConnection;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// A pooled driver's connection, as far as a scope is concerned: statements go to the driver.
    struct Fwd(Arc<dyn Driver + Send + Sync>);
    impl TxConnection for Fwd {
        fn execute(&mut self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
            self.0.prepare(sql).all(params)
        }
        fn run(
            &mut self,
            sql: &str,
            params: &[Value],
        ) -> Result<crate::driver::RunInfo, SqlFailure> {
            self.0.prepare(sql).run(params)
        }
        fn release(self: Box<Self>, _poison: bool) -> Result<(), SqlFailure> {
            Ok(())
        }
        fn commit(self: Box<Self>) -> Result<(), SqlFailure> {
            self.0.prepare("COMMIT").run(&[]).map(|_| ())
        }
        fn rollback(self: Box<Self>) -> Result<(), SqlFailure> {
            self.0.prepare("ROLLBACK").run(&[]).map(|_| ())
        }
    }

    /// A driver that keeps a connection for a scope ([`Driver::pinned_connection`]) and counts how many
    /// it handed out.
    struct Pinning {
        inner: Arc<dyn Driver + Send + Sync>,
        handed_out: Arc<AtomicUsize>,
    }
    impl Driver for Pinning {
        fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_> {
            self.inner.prepare(sql)
        }
        fn pinned_connection(
            &self,
        ) -> Result<Option<Box<dyn TxConnection + Send + '_>>, SqlFailure> {
            self.handed_out.fetch_add(1, Ordering::SeqCst);
            Ok(Some(Box::new(Fwd(Arc::clone(&self.inner)))))
        }
        fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
            self.inner.begin_tx()
        }
        fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
            crate::driver::forwarding_tx_no_begin(self)
        }
    }

    fn read_on(ctx: &ExecutionContext) -> Result<(), crate::errors::SqlFailure> {
        seam::execute(ctx, "SELECT 1", &[], &seam::StatementIntent::read()).map(|_| ())
    }

    // SQL runs only inside a scope: outside one it is an error that names the line to add.
    // @verifies REQ-1, REQ-1-01
    #[test]
    fn sql_outside_a_scope_is_an_error() {
        use crate::connection_routing::test_support::{recording_stub, SeamLog};
        use std::sync::Mutex;

        let log: SeamLog = Arc::new(Mutex::new(Vec::new()));
        let d = recording_stub("A", &log);
        let ctx = seam::for_driver(d.as_ref());
        let e = read_on(&ctx).unwrap_err();
        assert_eq!(e.kind, "sql_outside_scope");
        assert!(e.message.contains("Middleware::run"), "{}", e.message);
        assert!(log.lock().unwrap().is_empty(), "no SQL reached the driver");
        // The same statement in a scope runs.
        with_ambient_context(&ctx, || read_on(&ctx)).unwrap();
        assert_eq!(log.lock().unwrap().as_slice(), ["A:all"]);
    }

    // A ctx that holds its driver only by borrow keeps no connection in a scope another ctx decided: its
    // statements take a connection of their own, and are not an error (they are inside the request).
    // @verifies REQ-2
    #[test]
    fn a_borrowed_driver_ctx_inside_another_ctxs_scope_takes_its_own_connection() {
        use crate::connection_routing::test_support::{recording_stub, SeamLog};
        use std::sync::Mutex;

        let log: SeamLog = Arc::new(Mutex::new(Vec::new()));
        let n_b = Arc::new(AtomicUsize::new(0));
        let a = recording_stub("A", &log);
        let b = Pinning {
            inner: recording_stub("B", &log),
            handed_out: n_b.clone(),
        };
        let (ctx_a, ctx_b) = (seam::for_driver(a.as_ref()), seam::for_driver(&b));
        with_ambient_context(&ctx_a, || {
            read_on(&ctx_a).unwrap();
            read_on(&ctx_b).unwrap();
            read_on(&ctx_b).unwrap();
        });
        assert_eq!(log.lock().unwrap().as_slice(), ["A:all", "B:all", "B:all"]);
        assert_eq!(
            n_b.load(Ordering::SeqCst),
            0,
            "B's driver is borrowed by ctx_b only"
        );
    }

    // A ctx that holds its driver only by borrow (no routing, so no pool `Arc`) keeps a connection only
    // for the `with_ambient_context` that decided the scope, even inside a longer `with_middleware_scope`.
    // @verifies REQ-2
    #[test]
    fn a_borrowed_driver_ctx_returns_its_connection_when_its_call_ends() {
        use crate::connection_routing::test_support::{recording_stub, SeamLog};
        use std::sync::Mutex;

        let log: SeamLog = Arc::new(Mutex::new(Vec::new()));
        let n = Arc::new(AtomicUsize::new(0));
        let a = Pinning {
            inner: recording_stub("A", &log),
            handed_out: n.clone(),
        };
        let ctx = seam::for_driver(&a);
        crate::middleware::with_middleware_scope(|| {
            with_ambient_context(&ctx, || {
                read_on(&ctx).unwrap();
                read_on(&ctx).unwrap();
            });
            assert_eq!(n.load(Ordering::SeqCst), 1, "kept within the call");
            with_ambient_context(&ctx, || read_on(&ctx)).unwrap();
        });
        assert_eq!(n.load(Ordering::SeqCst), 2, "returned when the call ended");
    }

    // A statement the scope's ctx issues from inside a transaction body (the same thread) runs on the
    // transaction's connection instead of taking another one.
    // @verifies REQ-2
    #[test]
    fn a_scope_statement_inside_a_transaction_joins_it() {
        use crate::connection_routing::test_support::{recording_stub, SeamLog};
        use std::sync::Mutex;

        let log: SeamLog = Arc::new(Mutex::new(Vec::new()));
        let n = Arc::new(AtomicUsize::new(0));
        let a = Pinning {
            inner: recording_stub("A", &log),
            handed_out: n.clone(),
        };
        let ctx = seam::for_driver(&a);
        with_ambient_context(&ctx, || {
            seam::with_transaction(&ctx, |_tx| {
                seam::run(
                    &ctx,
                    "INSERT INTO t VALUES (1)",
                    &[],
                    &seam::StatementIntent::write(),
                )?;
                Ok(())
            })
            .unwrap();
        });
        assert_eq!(
            n.load(Ordering::SeqCst),
            1,
            "the transaction's one connection"
        );
        assert_eq!(log.lock().unwrap().as_slice(), ["A:run", "A:run", "A:run"]);
    }

    // A transaction is a scope by itself: outside one it runs, on one connection of its own.
    // @verifies REQ-1
    #[test]
    fn a_transaction_outside_a_scope_is_a_scope() {
        use crate::connection_routing::test_support::{recording_stub, SeamLog};
        use std::sync::Mutex;

        let log: SeamLog = Arc::new(Mutex::new(Vec::new()));
        let n = Arc::new(AtomicUsize::new(0));
        let a = Pinning {
            inner: recording_stub("A", &log),
            handed_out: n.clone(),
        };
        let ctx = seam::for_driver(&a);
        seam::with_transaction(&ctx, |tx| {
            seam::run(
                tx,
                "INSERT INTO t VALUES (1)",
                &[],
                &seam::StatementIntent::write(),
            )?;
            Ok(())
        })
        .unwrap();
        assert_eq!(n.load(Ordering::SeqCst), 1);
        assert_eq!(log.lock().unwrap().as_slice(), ["A:run", "A:run", "A:run"]);
        // Its scope is over: a statement outside it is an error again.
        assert_eq!(read_on(&ctx).unwrap_err().kind, "sql_outside_scope");
    }

    // A transaction whose BEGIN fails never opened: the scope's connection is destroyed, and the next
    // statement takes a new one. A SQL failure inside a transaction that then rolls back cleanly keeps it.
    // @verifies TX-4, TX-4-01
    #[test]
    fn a_failed_begin_destroys_the_scopes_connection_but_a_rolled_back_failure_keeps_it() {
        use crate::connection_routing::test_support::{failing_stub, recording_stub, SeamLog};
        use std::sync::Mutex;

        let log: SeamLog = Arc::new(Mutex::new(Vec::new()));
        let n = Arc::new(AtomicUsize::new(0));
        let begin_fails = Pinning {
            inner: failing_stub("A", &log, "BEGIN"),
            handed_out: n.clone(),
        };
        let ctx = seam::for_driver(&begin_fails);
        with_ambient_context(&ctx, || {
            read_on(&ctx).unwrap();
            assert_eq!(n.load(Ordering::SeqCst), 1);
            assert!(seam::with_transaction(&ctx, |_| Ok(())).is_err());
            read_on(&ctx).unwrap();
        });
        assert_eq!(
            n.load(Ordering::SeqCst),
            2,
            "the connection a failed BEGIN touched is not reused"
        );

        let n = Arc::new(AtomicUsize::new(0));
        let sound = Pinning {
            inner: recording_stub("B", &log),
            handed_out: n.clone(),
        };
        let ctx = seam::for_driver(&sound);
        with_ambient_context(&ctx, || {
            let failed: Result<(), _> = seam::with_transaction(&ctx, |_| {
                Err(crate::errors::SqlFailure {
                    wrapped: None,
                    kind: "constraint_violation".into(),
                    policy: "fail".into(),
                    sqlite_code: None,
                    message: "duplicate key".into(),
                })
            });
            assert!(failed.is_err());
            read_on(&ctx).unwrap();
        });
        assert_eq!(
            n.load(Ordering::SeqCst),
            1,
            "a rolled back SQL failure keeps the connection"
        );
    }

    // A body error surfaces UNMASKED even when the seam-issued ROLLBACK ALSO fails. The covered plane
    // transports a body failure as the boundary's `TxDecision::Rollback` value, and the boundary drops
    // that value when its ROLLBACK errors (correct for the gate short-circuit that arm serves — there
    // the ROLLBACK failure IS the only error), so without the leaf holding the body error a broken
    // connection would rewrite the caller's failure into a driver message. go returns `bodyErr`
    // whatever its ROLLBACK did (`exec_context.go:676-683`) and the TS rethrows the caught error
    // (`exec-context.ts:594-601`) — all three say the same thing here.
    // @verifies TX-10
    #[test]
    fn a_failing_rollback_does_not_mask_the_body_error() {
        use crate::connection_routing::test_support::{failing_stub, SeamLog};
        use std::sync::{Arc, Mutex};

        let log: SeamLog = Arc::new(Mutex::new(Vec::new()));
        let driver = failing_stub("solo", &log, "ROLLBACK");
        let ctx = seam::for_driver(driver.as_ref());

        let outcome: Result<(), BehaviorError> =
            with_ambient_transaction(&ctx, || Err(BehaviorError::new("BOOM", "mid-tx failure")));
        let err = outcome.expect_err("a body error must propagate");
        assert_eq!(err.code, "BOOM", "the leaf surfaced {:?}", err.message);
        assert_eq!(err.message, "mid-tx failure");
        // The ROLLBACK really was attempted (and really did fail) — the transcript, not a claim.
        assert_eq!(
            log.lock().unwrap().as_slice(),
            ["solo:checkout", "solo:run", "solo:run"]
        );
    }

    // ── the statement's parts, the find cap, run_sql, and the value leaves ──────────────────────────────

    fn s(v: &str) -> WireValue {
        WireValue::Str(v.to_string().into())
    }
    fn item(skipped: bool, sql: &str, param: WireValue) -> WireValue {
        wrow(&[
            ("skipped", WireValue::Bool(skipped)),
            ("sql", s(sql)),
            ("params", wlist(vec![param])),
        ])
    }
    fn part(
        lead: &str,
        join: &str,
        items: Vec<WireValue>,
        tail: &str,
        tail_params: Vec<WireValue>,
        needed: bool,
    ) -> WireValue {
        wrow(&[
            ("lead", s(lead)),
            ("join", s(join)),
            ("items", wlist(items)),
            ("tail", s(tail)),
            ("tailParams", wlist(tail_params)),
            ("needed", WireValue::Bool(needed)),
        ])
    }
    fn record(parts: WireValue, guard: WireValue) -> Option<WireRow> {
        opt_row(wrow(&[
            ("db", WireValue::Null),
            ("parts", parts),
            ("guard", guard),
            ("cast", WireValue::Null),
        ]))
    }
    fn users() -> crate::driver::SqliteDriver {
        crate::driver::SqliteDriver::in_memory(&[
            "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, age INTEGER, status TEXT)".to_string(),
            "INSERT INTO users VALUES (7, 'a', 1, 'live'), (8, 'b', 2, 'live'), (9, 'c', 3, 'gone')".to_string(),
        ])
        .unwrap()
    }

    // @verifies GEN-15
    #[test]
    fn parts_join_in_text_order_and_bind_params_in_the_order_of_that_text() {
        let d = users();
        let ctx = seam::for_driver(&d);
        let set = part(
            " SET ",
            ", ",
            vec![
                item(false, "name = ?", s("n")),
                item(true, "status = ?", WireValue::Null),
                item(false, "age = ?", WireValue::int(5)),
            ],
            " WHERE id >= ?",
            vec![WireValue::int(8)],
            true,
        );
        let live = part(
            " AND ",
            " AND ",
            vec![item(false, "status = ?", s("live"))],
            "",
            vec![],
            false,
        );
        let written = with_ambient_context(&ctx, || {
            with_ambient_transaction(&ctx, || {
                write_sql(
                    "UPDATE users",
                    vec![],
                    "User.update",
                    " AND ",
                    12,
                    0,
                    record(wlist(vec![set, live]), WireValue::Null),
                )
            })
        })
        .unwrap();
        assert_eq!(written, 1);
        let rows = d
            .prepare("SELECT id FROM users WHERE name = 'n' AND age = 5")
            .all(&[])
            .unwrap();
        assert_eq!(rows.len(), 1);
    }

    // @verifies GEN-15
    #[test]
    fn a_needed_part_with_no_item_left_runs_nothing() {
        let d = users();
        let ctx = seam::for_driver(&d);
        let none = || {
            record(
                wlist(vec![part(
                    " SET ",
                    ", ",
                    vec![item(true, "name = ?", WireValue::Null)],
                    "",
                    vec![],
                    true,
                )]),
                WireValue::Null,
            )
        };
        // A read before the write (MySQL) is not run either.
        let keys = opt_row(wrow(&[
            ("idColumn", s("")),
            (
                "before",
                wrow(&[
                    ("sql", s("SELECT id FROM users")),
                    ("params", wlist(vec![])),
                    ("tail", s(" ORDER BY id FOR UPDATE")),
                ]),
            ),
            ("after", WireValue::Null),
            ("anchorSql", s("")),
            ("counted", WireValue::Bool(false)),
            ("skipsDuplicate", WireValue::Bool(false)),
            ("duplicates", WireValue::Null),
        ]));
        let got = with_ambient_context(&ctx, || {
            with_ambient_transaction(&ctx, || {
                Ok((
                    write_sql("UPDATE users", vec![], "", "", 0, 0, none())?,
                    write_returning_sql("UPDATE users", vec![], keys, "", "", 0, 0, none())?,
                    execute_sql("SELECT id FROM users", vec![], "", "", 0, 0, none())?,
                ))
            })
        })
        .unwrap();
        assert_eq!(got, (0, vec![], vec![]));
    }

    // @verifies LIMIT-1, GEN-10, LIMIT-1-01, GEN-10-01
    #[test]
    fn a_find_over_its_cap_fails_with_the_find_error() {
        let d = users();
        let ctx = seam::for_driver(&d);
        let cap = |limit: i64| {
            record(
                WireValue::Null,
                wrow(&[
                    ("limit", WireValue::int(limit)),
                    ("model", s("users")),
                    ("relation", s("")),
                ]),
            )
        };
        let err = with_ambient_context(&ctx, || {
            execute_sql(
                "SELECT id FROM users",
                vec![],
                "User.find",
                " WHERE ",
                20,
                0,
                cap(2),
            )
        })
        .unwrap_err();
        assert_eq!(err.code, "LIMIT_EXCEEDED");
        assert!(
            err.message
                .contains("find() on users returned more than 2 records"),
            "{}",
            err.message
        );
        let rows = with_ambient_context(&ctx, || {
            execute_sql("SELECT id FROM users", vec![], "", "", 0, 0, cap(3))
        })
        .unwrap();
        assert_eq!(rows.len(), 3);
    }

    // @verifies GEN-4-1, COL-7, COL-7-01, SEC-4
    #[test]
    fn a_time_that_is_no_iso_8601_text_fails_without_it() {
        let failure = date_text("MARK-7391", "utcDate").unwrap_err();
        assert!(
            failure
                .message
                .contains("expected ISO 8601 text, got a string of another form"),
            "{failure:?}"
        );
        assert!(!format!("{failure} {failure:?}").contains("MARK"));
    }

    // The local forms are of the time zone the code runs in, which is `TZ`, the process's, read by every thread: this test
    // runs itself again in a process of its own for each zone, one ahead of UTC and one behind it, each with a time whose
    // local date is not its UTC date.
    // @verifies GEN-4-1, COL-7, COL-7-01
    #[test]
    fn now_and_the_three_date_text_forms() {
        const ZONE: &str = "DATE_TEXT_TEST_ZONE";
        let zones = [
            (
                "Asia/Tokyo",
                "2026-01-02T23:04:05.678Z",
                ["2026-01-02", "2026-01-03", "2026-01-03 08:04:05.678"],
            ),
            (
                "America/Los_Angeles",
                "2026-01-02T03:04:05.678Z",
                ["2026-01-02", "2026-01-01", "2026-01-01 19:04:05.678"],
            ),
        ];
        if let Ok(inner) = std::env::var(ZONE) {
            let (zone, t, want) = zones.into_iter().find(|(z, ..)| *z == inner).unwrap();
            let got = ["utcDate", "localDate", "localTime"].map(|f| date_text(t, f).unwrap());
            assert_eq!(got, want, "{zone}");
            return;
        }
        let n = now().unwrap();
        assert_eq!(
            (n.len(), &n[10..11], &n[19..20], &n[23..]),
            (24, "T", ".", "Z"),
            "{n}"
        );
        assert!(date_text("2026-01-02T23:04:05.678Z", "week").is_err());
        for (zone, ..) in zones {
            let run = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "leaves::tests::now_and_the_three_date_text_forms",
                ])
                .env("TZ", zone)
                .env(ZONE, zone)
                .output()
                .unwrap();
            let out = String::from_utf8_lossy(&run.stdout);
            assert!(
                run.status.success() && out.contains("test result: ok. 1 passed"),
                "{zone}: {out}"
            );
        }
    }

    // @verifies COND-3
    #[test]
    fn page_count_refuses_a_negative_one() {
        assert_eq!(page_count("LIMIT", 0).unwrap(), 0);
        assert_eq!(page_count("OFFSET", 1 << 53).unwrap(), 1 << 53);
        for clause in ["LIMIT", "OFFSET"] {
            assert_eq!(
                page_count(clause, -1).unwrap_err().message,
                format!("{clause} must be a non-negative integer (got number)")
            );
        }
    }

    // @verifies COND-4
    #[test]
    fn like_text_escapes_and_adds_the_wildcards() {
        assert_eq!(
            like_text("50%_a\\b", true, false).unwrap(),
            "%50\\%\\_a\\\\b"
        );
        assert_eq!(like_text("x", false, true).unwrap(), "x%");
        assert_eq!(like_text("x", false, false).unwrap(), "x");
    }

    // A text for a DECIMAL column that writes no number fails, and one that does stays as it is.
    // @verifies COL-4-02
    #[test]
    fn numeral_takes_a_text_that_writes_a_number() {
        let long = "123456789012345678901234567890.5";
        for text in ["0", "-1", "+1.50", "1.", ".5", "1e3", "-1.5E-7", long] {
            assert_eq!(numeral(text).unwrap(), text);
        }
        for text in [
            "", " 1", "1 ", "1\n", "a", ".", "-", "e3", "1e", "1e+", "1.2.3", "1,5", "+-1", "0x10",
            "NaN", "Infinity", "\u{0661}",
        ] {
            assert_eq!(numeral(text).unwrap_err().code, "BAD_NUMERAL", "{text:?}");
        }
    }
}
