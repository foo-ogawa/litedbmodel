//! Middleware: hooks around every SQL statement, hooks around the operations of a model, a logger, and the raw
//! statements that run through them.

use crate::driver::BoxFuture;
use crate::errors::SqlFailure;
use crate::exec_context::{self, Call, ExecutionContext, SeamResult, StatementIntent};
use crate::wire::WireValue;
use behavior_contracts::Value;
use std::any::Any;
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Instant;

/// Wraps every statement, BEGIN and COMMIT included.
///
/// ```text
/// struct Slow;
/// impl SqlHook for Slow {
///     async fn wrap(&self, sql: &str, params: &[Value], next: Next<'_>) -> Result<SeamResult, SqlFailure> {
///         let started = std::time::Instant::now();
///         let out = next.run(sql, params).await;
///         eprintln!("{:?} {sql}", started.elapsed());
///         out
///     }
/// }
/// use_middleware(&create_middleware::<()>(Some(Slow), None::<fn()>));
/// ```
pub trait SqlHook: Send + Sync + 'static {
    fn wrap(
        &self,
        sql: &str,
        params: &[Value],
        next: Next<'_>,
    ) -> impl Future<Output = Result<SeamResult, SqlFailure>> + Send;
}
/// [`SqlHook`] as a trait object, which a trait with an async function cannot be.
pub(crate) trait ErasedHook: Send + Sync {
    fn wrap<'a>(
        &'a self,
        sql: &'a str,
        params: &'a [Value],
        next: Next<'a>,
    ) -> BoxFuture<'a, Result<SeamResult, SqlFailure>>;
}
impl<H: SqlHook> ErasedHook for H {
    fn wrap<'a>(
        &'a self,
        sql: &'a str,
        params: &'a [Value],
        next: Next<'a>,
    ) -> BoxFuture<'a, Result<SeamResult, SqlFailure>> {
        Box::pin(SqlHook::wrap(self, sql, params, next))
    }
}
type Hook = Arc<dyn ErasedHook>;

/// What a hook wraps: the hooks registered after it, then the database. It may be run more than once, or not at all.
/// A transaction whose COMMIT is not run is rolled back, although it returns `Ok`.
#[derive(Clone, Copy)]
// @implements FR-903
pub struct Next<'a> {
    pub(crate) hooks: &'a [Hook],
    pub(crate) ctx: &'a ExecutionContext,
    pub(crate) intent: &'a StatementIntent,
    pub(crate) call: Call,
}
impl Next<'_> {
    pub async fn run(&self, sql: &str, params: &[Value]) -> Result<SeamResult, SqlFailure> {
        match self.hooks.split_first() {
            Some((head, rest)) => {
                head.wrap(
                    sql,
                    params,
                    Next {
                        hooks: rest,
                        ..*self
                    },
                )
                .await
            }
            None => {
                exec_context::on_connection(self.ctx, sql, params, self.intent, self.call).await
            }
        }
    }
}

// ── The registry: one for the process, or the one of the running scope ───────

type State = Arc<dyn Any + Send + Sync>;
type NewState = Arc<dyn Fn() -> State + Send + Sync>;
#[derive(Clone)]
struct Entry {
    token: u64,
    sql: Option<Hook>,
    new_state: Option<NewState>,
}
#[derive(Default)]
struct Registry {
    entries: Vec<Entry>,
    states: Vec<(u64, State)>,
    methods: Vec<(MethodKind, State)>,
}
static GLOBAL: Mutex<Registry> = Mutex::new(Registry {
    entries: Vec::new(),
    states: Vec::new(),
    methods: Vec::new(),
});
/// Whether a SQL hook was ever registered. Until then a statement does not look at the registry.
static ANY_HOOK: AtomicBool = AtomicBool::new(false);
static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);
tokio::task_local! {
    static SCOPE: Arc<Mutex<Registry>>;
}
fn locked(m: &Mutex<Registry>) -> MutexGuard<'_, Registry> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}
/// `f` on the current registry, and whether that is a scope's.
fn current<R>(f: impl FnOnce(&mut Registry, bool) -> R) -> R {
    match SCOPE.try_with(Arc::clone) {
        Ok(scope) => f(&mut locked(&scope), true),
        Err(_) => f(&mut locked(&GLOBAL), false),
    }
}

/// Runs `future` with a registry of its own, which starts with the hooks registered outside.
pub fn with_middleware_scope<F: Future>(future: F) -> impl Future<Output = F::Output> {
    with_middleware_scope_opts(true, future)
}
/// [`with_middleware_scope`], whose registry starts empty unless `inherit`. The states start anew either way.
pub fn with_middleware_scope_opts<F: Future>(
    inherit: bool,
    future: F,
) -> impl Future<Output = F::Output> {
    let entries = if inherit {
        current(|r, _| r.entries.clone())
    } else {
        Vec::new()
    };
    SCOPE.scope(
        Arc::new(Mutex::new(Registry {
            entries,
            ..Default::default()
        })),
        future,
    )
}

/// A middleware, and the state `S` it keeps per scope.
pub struct MiddlewareHandle<S> {
    entry: Entry,
    state: std::marker::PhantomData<fn() -> S>,
}
impl<S: Send + Sync + 'static> MiddlewareHandle<S> {
    /// The state of the running scope. Outside a scope there is none to share: every call makes a new one.
    pub fn state(&self) -> Option<Arc<S>> {
        state_of(self.entry.token)?.downcast().ok()
    }
    pub fn reset_state(&self) {
        current(|r, _| r.states.retain(|(t, _)| *t != self.entry.token));
    }
}
fn state_of(token: u64) -> Option<State> {
    current(|r, scoped| {
        if let Some((_, state)) = r.states.iter().find(|(t, _)| *t == token) {
            return Some(state.clone());
        }
        let state = (r
            .entries
            .iter()
            .find(|e| e.token == token)?
            .new_state
            .as_ref()?)();
        if scoped {
            r.states.push((token, state.clone()));
        }
        Some(state)
    })
}

pub fn create_middleware<S: Send + Sync + 'static>(
    hook: Option<impl SqlHook>,
    new_state: Option<impl Fn() -> S + Send + Sync + 'static>,
) -> MiddlewareHandle<S> {
    let entry = Entry {
        token: NEXT_TOKEN.fetch_add(1, Ordering::Relaxed),
        sql: hook.map(|h| Arc::new(h) as Hook),
        new_state: new_state.map(|f| Arc::new(move || Arc::new(f()) as State) as NewState),
    };
    MiddlewareHandle {
        entry,
        state: std::marker::PhantomData,
    }
}
/// Registers a middleware in the running scope, or else in the process. It takes effect with the next statement.
pub fn use_middleware<S>(mw: &MiddlewareHandle<S>) {
    ANY_HOOK.fetch_or(mw.entry.sql.is_some(), Ordering::Release);
    current(|r, _| r.entries.push(mw.entry.clone()));
}
/// Removes the middleware of the process; those of a scope end with it.
pub fn clear_middlewares() {
    locked(&GLOBAL).entries.clear();
}
pub(crate) fn any_sql_hook() -> bool {
    ANY_HOOK.load(Ordering::Acquire) && current(|r, _| r.entries.iter().any(|e| e.sql.is_some()))
}
pub(crate) fn active_sql_hooks() -> Vec<Hook> {
    if !ANY_HOOK.load(Ordering::Acquire) {
        return Vec::new();
    }
    current(|r, _| r.entries.iter().filter_map(|e| e.sql.clone()).collect())
}

// ── Hooks around the operations of a model ───────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MethodKind {
    Find,
    FindOne,
    FindById,
    Count,
    Create,
    CreateMany,
    Update,
    UpdateMany,
    Delete,
    Query,
}
/// An argument of a hooked operation: a value whose type the hook knows.
pub struct Dyn(Box<dyn Any + Send + Sync>);
impl Dyn {
    pub fn new<T: Any + Send + Sync>(v: T) -> Self {
        Dyn(Box::new(v))
    }
    pub fn unit() -> Self {
        Dyn(Box::new(()))
    }
    pub fn downcast_ref<T: Any>(&self) -> Option<&T> {
        self.0.downcast_ref()
    }
}
/// The operation the hooks wrap.
pub trait MethodCore<R>: Send + Sync {
    fn call<'a>(&'a self, args: &'a [Dyn]) -> BoxFuture<'a, Result<R, SqlFailure>>;
}
/// What a method hook wraps: the hooks registered after it, then the operation.
pub struct MethodNext<'a, R> {
    hooks: &'a [Arc<dyn MethodHook<R>>],
    model: &'a Dyn,
    core: &'a dyn MethodCore<R>,
}
impl<'a, R> MethodNext<'a, R> {
    pub fn run(&self, args: &'a [Dyn]) -> BoxFuture<'a, Result<R, SqlFailure>> {
        match self.hooks.split_first() {
            Some((head, rest)) => head.wrap(
                self.model,
                args,
                MethodNext {
                    hooks: rest,
                    model: self.model,
                    core: self.core,
                },
            ),
            None => self.core.call(args),
        }
    }
}
pub trait MethodHook<R>: Send + Sync {
    fn wrap<'a>(
        &'a self,
        model: &'a Dyn,
        args: &'a [Dyn],
        next: MethodNext<'a, R>,
    ) -> BoxFuture<'a, Result<R, SqlFailure>>;
}
/// Registers a hook around the operations of `kind` that return an `R`.
pub fn register_method_hook<R: 'static>(kind: MethodKind, hook: impl MethodHook<R> + 'static) {
    let hook: Arc<dyn MethodHook<R>> = Arc::new(hook);
    current(|r, _| r.methods.push((kind, Arc::new(hook))));
}
pub async fn run_method<R: 'static>(
    kind: MethodKind,
    model: &Dyn,
    args: &[Dyn],
    core: &dyn MethodCore<R>,
) -> Result<R, SqlFailure> {
    let hooks: Vec<_> = current(|r, _| {
        r.methods
            .iter()
            .filter(|(k, _)| *k == kind)
            .filter_map(|(_, h)| h.downcast_ref::<Arc<dyn MethodHook<R>>>().cloned())
            .collect()
    });
    MethodNext {
        hooks: &hooks,
        model,
        core,
    }
    .run(args)
    .await
}

// ── The logger ───────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct LogEntry {
    pub sql: String,
    pub params: Vec<Value>,
    pub duration_ms: u128,
}
#[derive(Default)]
pub struct LoggerState {
    entries: Mutex<Vec<LogEntry>>,
}
impl LoggerState {
    pub fn entries(&self) -> Vec<LogEntry> {
        self.entries
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
}
struct Logger(u64);
impl SqlHook for Logger {
    async fn wrap(
        &self,
        sql: &str,
        params: &[Value],
        next: Next<'_>,
    ) -> Result<SeamResult, SqlFailure> {
        let started = Instant::now();
        let out = next.run(sql, params).await;
        let entry = LogEntry {
            sql: sql.to_string(),
            params: params.to_vec(),
            duration_ms: started.elapsed().as_millis(),
        };
        if let Some(state) = state_of(self.0).and_then(|s| s.downcast::<LoggerState>().ok()) {
            state
                .entries
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(entry);
        }
        out
    }
}
/// Records every statement of the scope it is used in.
pub fn logger() -> MiddlewareHandle<LoggerState> {
    let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
    let new_state: NewState = Arc::new(|| Arc::new(LoggerState::default()) as State);
    MiddlewareHandle {
        entry: Entry {
            token,
            sql: Some(Arc::new(Logger(token))),
            new_state: Some(new_state),
        },
        state: std::marker::PhantomData,
    }
}

// ── Raw statements ───────────────────────────────────────────────────────────

/// The rows a raw statement returned, or the number of rows it changed.
#[derive(Clone)]
pub struct RawResult {
    pub rows: Vec<WireValue>,
    pub row_count: Option<i64>,
}
/// The words of `sql` — maximal runs of ASCII `[A-Za-z0-9_]`, lowercased, with their byte spans: the
/// `\b`-delimited words the TS `returnsRows` / `isReadOnlyStatement` regexes match on.
fn sql_words(sql: &str) -> Vec<(String, usize, usize)> {
    let b = sql.as_bytes();
    let is_word = |c: u8| c.is_ascii_alphanumeric() || c == b'_';
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if is_word(b[i]) {
            let start = i;
            while i < b.len() && is_word(b[i]) {
                i += 1;
            }
            out.push((sql[start..i].to_ascii_lowercase(), start, i));
        } else {
            i += 1;
        }
    }
    out
}

/// The statement's leading word (TS `^\s*(word)\b`): the first word, when only whitespace precedes it.
fn leading_word<'w>(sql: &str, words: &'w [(String, usize, usize)]) -> Option<&'w str> {
    words
        .first()
        .filter(|(_, start, _)| sql[..*start].chars().all(char::is_whitespace))
        .map(|(w, _, _)| w.as_str())
}

/// Does `phrase` occur as consecutive words separated only by whitespace (TS `\bfor\s+update\b`)?
fn has_phrase(sql: &str, words: &[(String, usize, usize)], phrase: &[&str]) -> bool {
    words.windows(phrase.len()).any(|win| {
        win.iter().zip(phrase).all(|((w, _, _), p)| w == p)
            && win
                .windows(2)
                .all(|pair| sql[pair[0].2..pair[1].1].chars().all(char::is_whitespace))
    })
}

/// Does `sql` return rows (SELECT / …RETURNING / WITH…SELECT / SHOW / PRAGMA / VALUES / EXPLAIN /
/// TABLE)? Mirrors the TS `returnsRows`.
fn returns_rows(sql: &str) -> bool {
    let words = sql_words(sql);
    matches!(
        leading_word(sql, &words),
        Some("select" | "with" | "show" | "pragma" | "values" | "explain" | "table")
    ) || has_phrase(sql, &words, &["returning"])
}

/// Is `sql` certainly read-only — may it go to the reader? Anything not certain takes the write intent:
/// a row lock (FOR UPDATE / FOR NO KEY UPDATE / FOR SHARE / FOR KEY SHARE / LOCK IN SHARE MODE) or an
/// INTO anywhere is a write; a WITH / EXPLAIN statement is read-only only if it carries no insert /
/// update / delete / merge word (a data-modifying CTE writes; EXPLAIN ANALYZE runs the statement); a
/// select / show / pragma / values / table statement is read-only unless it has a RETURNING. Mirrors
/// the TS `isReadOnlyStatement`.
fn is_read_only_statement(sql: &str) -> bool {
    let words = sql_words(sql);
    const LOCK_OR_INTO: [&[&str]; 6] = [
        &["for", "update"],
        &["for", "share"],
        &["for", "no", "key", "update"],
        &["for", "key", "share"],
        &["lock", "in", "share", "mode"],
        &["into"],
    ];
    if LOCK_OR_INTO.iter().any(|p| has_phrase(sql, &words, p)) {
        return false;
    }
    match leading_word(sql, &words) {
        Some("with" | "explain") => !["insert", "update", "delete", "merge"]
            .iter()
            .any(|w| has_phrase(sql, &words, &[*w])),
        Some("select" | "show" | "pragma" | "values" | "table") => {
            !has_phrase(sql, &words, &["returning"])
        }
        _ => false,
    }
}

/// Runs a statement of your own through the middleware. A statement that writes goes to the writer; `write` sends one
/// there that only calls a function which does.
pub async fn raw_execute(
    ctx: &ExecutionContext,
    sql: &str,
    params: &[Value],
    write: bool,
) -> Result<RawResult, SqlFailure> {
    if !returns_rows(sql) {
        let info = exec_context::run(ctx, sql, params, &StatementIntent::write()).await?;
        return Ok(RawResult {
            rows: Vec::new(),
            row_count: Some(info.changes),
        });
    }
    let intent = StatementIntent {
        write: write || !is_read_only_statement(sql),
        db: None,
    };
    let rows = exec_context::execute(ctx, sql, params, &intent).await?;
    Ok(RawResult {
        row_count: Some(rows.len() as i64),
        rows,
    })
}
struct RawQuery<'a>(&'a ExecutionContext, &'a str, &'a [Value]);
impl MethodCore<Vec<WireValue>> for RawQuery<'_> {
    fn call<'a>(&'a self, _: &'a [Dyn]) -> BoxFuture<'a, Result<Vec<WireValue>, SqlFailure>> {
        Box::pin(async {
            raw_execute(self.0, self.1, self.2, false)
                .await
                .map(|r| r.rows)
        })
    }
}
/// The rows of [`raw_execute`]; the [`MethodKind::Query`] hooks wrap it too.
pub async fn raw_query(
    ctx: &ExecutionContext,
    sql: &str,
    params: &[Value],
) -> Result<Vec<WireValue>, SqlFailure> {
    let args = [Dyn::new(sql.to_string()), Dyn::new(params.to_vec())];
    run_method(
        MethodKind::Query,
        &Dyn::unit(),
        &args,
        &RawQuery(ctx, sql, params),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection_routing::test_support::{recording_stub, sql_stub, SeamLog};
    use crate::connection_routing::{
        ConnectionRegistry, ReaderWriterPools, RoutingConfig, WriterStickyClock,
    };
    use crate::exec_context::{execute, for_driver, for_routing, run, transaction};
    use crate::tx_options::{Dialect, TransactionOptions};
    use crate::{rt, with_ambient_context, SqliteDriver};
    use std::sync::atomic::AtomicI64;

    type Log = Arc<Mutex<Vec<String>>>;
    const NO_STATE: Option<fn()> = None;

    fn database() -> ExecutionContext {
        for_driver(Arc::new(
            SqliteDriver::in_memory(&[
                "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)".to_string()
            ])
            .unwrap(),
        ))
    }
    async fn insert(ctx: &ExecutionContext, name: &str) {
        run(
            ctx,
            "INSERT INTO t (name) VALUES (?)",
            &[Value::Str(name.into())],
            &StatementIntent::write(),
        )
        .await
        .unwrap();
    }
    async fn names(ctx: &ExecutionContext) -> Vec<String> {
        let rows = execute(
            ctx,
            "SELECT name FROM t ORDER BY id",
            &[],
            &StatementIntent::read(),
        )
        .await
        .unwrap();
        rows.into_iter()
            .map(|row| match row {
                WireValue::Row(mut r) => match r.take("name") {
                    Some(WireValue::Str(s)) => s.into_owned(),
                    _ => panic!("no text"),
                },
                _ => panic!("no row"),
            })
            .collect()
    }
    fn taken(log: &Log) -> Vec<String> {
        std::mem::take(&mut *log.lock().unwrap())
    }
    /// Notes each statement, with a name.
    struct Observer(&'static str, Log);
    impl SqlHook for Observer {
        async fn wrap(
            &self,
            sql: &str,
            params: &[Value],
            next: Next<'_>,
        ) -> Result<SeamResult, SqlFailure> {
            self.1.lock().unwrap().push(format!("{}{sql}", self.0));
            next.run(sql, params).await
        }
    }
    fn observe(name: &'static str, log: &Log) {
        use_middleware(&create_middleware(
            Some(Observer(name, log.clone())),
            NO_STATE,
        ));
    }

    // ── SQL hooks ──

    #[tokio::test]
    async fn every_statement_passes_the_hooks_of_its_scope() {
        let (ctx, log) = (database(), Log::default());
        with_middleware_scope(async {
            observe("", &log);
            insert(&ctx, "a").await;
            assert_eq!(names(&ctx).await, ["a"]);
        })
        .await;
        insert(&ctx, "b").await;
        assert_eq!(
            taken(&log),
            [
                "INSERT INTO t (name) VALUES (?)",
                "SELECT name FROM t ORDER BY id"
            ]
        );
    }

    #[tokio::test]
    async fn the_statements_of_a_transaction_and_generated_code_pass_them_too() {
        let (ctx, log) = (database(), Log::default());
        with_middleware_scope(async {
            observe("", &log);
            transaction(
                &ctx,
                Dialect::Sqlite,
                &TransactionOptions::default(),
                |_| async {
                    rt::run(
                        "INSERT INTO t (name) VALUES (?)",
                        rt::WRITE,
                        &[&"a".to_string()],
                    )
                    .await
                    .map_err(|e| SqlFailure::new(e.to_string()))?;
                    Ok::<_, SqlFailure>(())
                },
            )
            .await
            .unwrap();
        })
        .await;
        assert_eq!(
            taken(&log),
            ["BEGIN", "INSERT INTO t (name) VALUES (?)", "COMMIT"]
        );
    }

    #[tokio::test]
    async fn a_hook_can_change_answer_and_repeat_a_statement() {
        struct Upper;
        impl SqlHook for Upper {
            async fn wrap(
                &self,
                sql: &str,
                params: &[Value],
                next: Next<'_>,
            ) -> Result<SeamResult, SqlFailure> {
                let params: Vec<Value> = params
                    .iter()
                    .map(|p| {
                        if let Value::Str(s) = p {
                            Value::Str(s.to_uppercase())
                        } else {
                            p.clone()
                        }
                    })
                    .collect();
                next.run(sql, &params).await
            }
        }
        struct Refuse;
        impl SqlHook for Refuse {
            async fn wrap(
                &self,
                sql: &str,
                params: &[Value],
                next: Next<'_>,
            ) -> Result<SeamResult, SqlFailure> {
                if sql.starts_with("INSERT") {
                    Ok(SeamResult::Run(RunInfo {
                        changes: 42,
                        last_insert_rowid: 0,
                    }))
                } else {
                    next.run(sql, params).await
                }
            }
        }
        struct Twice;
        impl SqlHook for Twice {
            async fn wrap(
                &self,
                sql: &str,
                params: &[Value],
                next: Next<'_>,
            ) -> Result<SeamResult, SqlFailure> {
                next.run(sql, params).await?;
                next.run(sql, params).await
            }
        }
        use crate::driver::RunInfo;
        let ctx = database();
        with_middleware_scope(async {
            use_middleware(&create_middleware(Some(Upper), NO_STATE));
            insert(&ctx, "a").await;
        })
        .await;
        with_middleware_scope(async {
            use_middleware(&create_middleware(Some(Refuse), NO_STATE));
            let info = run(
                &ctx,
                "INSERT INTO t (name) VALUES ('b')",
                &[],
                &StatementIntent::write(),
            )
            .await
            .unwrap();
            assert_eq!(info.changes, 42);
            // A result of the wrong kind is a failure.
            assert_eq!(
                execute(
                    &ctx,
                    "INSERT INTO t (name) VALUES ('b') RETURNING id",
                    &[],
                    &StatementIntent::write()
                )
                .await
                .err()
                .unwrap()
                .kind,
                "middleware_error"
            );
        })
        .await;
        assert_eq!(
            names(&ctx).await,
            ["A"],
            "the refused statement did not run"
        );
        with_middleware_scope(async {
            use_middleware(&create_middleware(Some(Twice), NO_STATE));
            insert(&ctx, "c").await;
        })
        .await;
        assert_eq!(names(&ctx).await, ["A", "c", "c"]);
    }

    #[tokio::test]
    async fn the_first_registered_hook_is_the_outermost() {
        let (ctx, log) = (database(), Log::default());
        with_middleware_scope(async {
            observe("outer ", &log);
            observe("inner ", &log);
            names(&ctx).await;
        })
        .await;
        assert_eq!(
            taken(&log),
            [
                "outer SELECT name FROM t ORDER BY id",
                "inner SELECT name FROM t ORDER BY id"
            ]
        );
    }

    #[tokio::test]
    async fn a_hook_registered_in_a_transaction_sees_the_next_statement() {
        let (ctx, log) = (database(), Log::default());
        with_middleware_scope(async {
            transaction(
                &ctx,
                Dialect::Sqlite,
                &TransactionOptions::default(),
                |tx| {
                    let log = &log;
                    async move {
                        insert(&tx, "a").await;
                        observe("", log);
                        names(&tx).await;
                        Ok::<_, SqlFailure>(())
                    }
                },
            )
            .await
            .unwrap();
        })
        .await;
        assert_eq!(taken(&log), ["SELECT name FROM t ORDER BY id", "COMMIT"]);
    }

    // ── Scopes and states ──

    struct Counting;
    impl SqlHook for Counting {
        async fn wrap(
            &self,
            sql: &str,
            params: &[Value],
            next: Next<'_>,
        ) -> Result<SeamResult, SqlFailure> {
            tokio::task::yield_now().await;
            next.run(sql, params).await
        }
    }
    #[tokio::test]
    async fn a_state_belongs_to_one_scope() {
        let mw = create_middleware(Some(Counting), Some(|| AtomicI64::new(0)));
        let count = |by: i64| {
            let mw = &mw;
            with_middleware_scope(async move {
                use_middleware(mw);
                mw.state().unwrap().fetch_add(by, Ordering::Relaxed);
                tokio::task::yield_now().await;
                mw.state().unwrap().fetch_add(by, Ordering::Relaxed)
            })
        };
        assert_eq!(tokio::join!(count(1), count(10)), (1, 10));
        with_middleware_scope(async {
            use_middleware(&mw);
            mw.state().unwrap().store(5, Ordering::Relaxed);
            mw.reset_state();
            assert_eq!(mw.state().unwrap().load(Ordering::Relaxed), 0);
        })
        .await;
    }

    #[tokio::test]
    async fn scopes_that_run_at_the_same_time_do_not_mix() {
        let (ctx, a, b) = (database(), Log::default(), Log::default());
        let scope = |name: &'static str, log: &Log| {
            let (ctx, log) = (ctx.clone(), log.clone());
            tokio::spawn(with_middleware_scope(async move {
                observe("", &log);
                for _ in 0..20 {
                    execute(&ctx, name, &[], &StatementIntent::read())
                        .await
                        .unwrap();
                    tokio::task::yield_now().await;
                }
            }))
        };
        let (x, y) = tokio::join!(scope("SELECT 1", &a), scope("SELECT 2", &b));
        x.unwrap();
        y.unwrap();
        assert_eq!(taken(&a), vec!["SELECT 1"; 20]);
        assert_eq!(taken(&b), vec!["SELECT 2"; 20]);
    }

    #[tokio::test]
    async fn an_inner_scope_starts_with_the_outer_hooks_or_with_none() {
        let (ctx, log) = (database(), Log::default());
        with_middleware_scope(async {
            observe("", &log);
            with_middleware_scope(names(&ctx)).await;
            assert_eq!(taken(&log).len(), 1);
            with_middleware_scope_opts(false, names(&ctx)).await;
            assert_eq!(taken(&log).len(), 0);
            with_middleware_scope(async { observe("inner ", &log) }).await;
            names(&ctx).await;
            assert_eq!(
                taken(&log),
                ["SELECT name FROM t ORDER BY id"],
                "the inner registration ended with its scope"
            );
        })
        .await;
    }

    // ── Method hooks ──

    struct Find;
    impl MethodCore<Vec<i64>> for Find {
        fn call<'a>(&'a self, args: &'a [Dyn]) -> BoxFuture<'a, Result<Vec<i64>, SqlFailure>> {
            Box::pin(async { Ok(vec![*args[0].downcast_ref::<i64>().unwrap()]) })
        }
    }
    /// Adds itself to the result, and notes the model.
    struct Append(i64, Log);
    impl MethodHook<Vec<i64>> for Append {
        fn wrap<'a>(
            &'a self,
            model: &'a Dyn,
            args: &'a [Dyn],
            next: MethodNext<'a, Vec<i64>>,
        ) -> BoxFuture<'a, Result<Vec<i64>, SqlFailure>> {
            Box::pin(async move {
                self.1.lock().unwrap().push(format!(
                    "{} {}",
                    self.0,
                    model.downcast_ref::<&str>().unwrap()
                ));
                let mut out = next.run(args).await?;
                out.push(self.0);
                Ok(out)
            })
        }
    }
    #[tokio::test]
    async fn a_method_hook_wraps_the_operations_of_its_kind() {
        let log = Log::default();
        with_middleware_scope(async {
            register_method_hook(MethodKind::Find, Append(1, log.clone()));
            register_method_hook(MethodKind::Find, Append(2, log.clone()));
            let (model, args) = (Dyn::new("User"), [Dyn::new(7i64)]);
            assert_eq!(
                run_method(MethodKind::Find, &model, &args, &Find)
                    .await
                    .unwrap(),
                [7, 2, 1]
            );
            assert_eq!(taken(&log), ["1 User", "2 User"]);
            assert_eq!(
                run_method(MethodKind::Count, &model, &args, &Find)
                    .await
                    .unwrap(),
                [7]
            );
        })
        .await;
        assert_eq!(
            run_method(MethodKind::Find, &Dyn::unit(), &[Dyn::new(7i64)], &Find)
                .await
                .unwrap(),
            [7]
        );
    }

    // ── The logger and the raw statements ──

    #[tokio::test]
    async fn the_logger_records_each_statement_of_its_scope() {
        let (ctx, log) = (database(), logger());
        with_middleware_scope(async {
            use_middleware(&log);
            insert(&ctx, "a").await;
            let entries = log.state().unwrap().entries();
            assert_eq!(entries.len(), 1);
            assert_eq!(entries[0].sql, "INSERT INTO t (name) VALUES (?)");
            assert!(matches!(entries[0].params.as_slice(), [Value::Str(s)] if s == "a"));
        })
        .await;
        with_middleware_scope(async {
            use_middleware(&log);
            assert!(
                log.state().unwrap().entries().is_empty(),
                "a new scope, a new record"
            );
        })
        .await;
    }

    #[tokio::test]
    async fn a_raw_statement_returns_its_rows_or_its_count() {
        let ctx = database();
        assert_eq!(
            raw_execute(&ctx, "INSERT INTO t (name) VALUES ('a'), ('b')", &[], false)
                .await
                .unwrap()
                .row_count,
            Some(2)
        );
        let r = raw_execute(
            &ctx,
            "INSERT INTO t (name) VALUES ('c') RETURNING id",
            &[],
            false,
        )
        .await
        .unwrap();
        assert_eq!((r.rows.len(), r.row_count), (1, Some(1)));
        assert_eq!(
            raw_query(&ctx, "SELECT id FROM t WHERE id > ?", &[Value::Int(1)])
                .await
                .unwrap()
                .len(),
            2
        );
    }

    #[tokio::test]
    async fn a_raw_statement_that_writes_goes_to_the_writer() {
        let log = SeamLog::default();
        let registry = ConnectionRegistry::from_default(ReaderWriterPools::split(
            recording_stub("R", &log),
            recording_stub("W", &log),
        ))
        .build()
        .unwrap();
        let ctx = for_routing(Arc::new(RoutingConfig {
            registry,
            sticky: WriterStickyClock::disabled(),
        }))
        .unwrap();
        for (sql, write, at) in [
            ("SELECT 1", false, "R:all"),
            ("  select 1", false, "R:all"),
            ("WITH a AS (SELECT 1) SELECT * FROM a", false, "R:all"),
            ("SELECT nextval('s')", true, "W:all"),
            ("SELECT * FROM t FOR UPDATE", false, "W:all"),
            (
                "WITH a AS (INSERT INTO t VALUES (1) RETURNING id) SELECT * FROM a",
                false,
                "W:all",
            ),
            ("INSERT INTO t VALUES (1) RETURNING id", false, "W:all"),
            ("UPDATE t SET a = 1", false, "W:run"),
        ] {
            raw_execute(&ctx, sql, &[], write).await.unwrap();
            assert_eq!(std::mem::take(&mut *log.lock().unwrap()), [at], "{sql}");
        }
    }

    #[tokio::test]
    async fn a_raw_query_passes_the_query_hooks_and_the_sql_hooks() {
        struct Note(Log);
        impl MethodHook<Vec<WireValue>> for Note {
            fn wrap<'a>(
                &'a self,
                _: &'a Dyn,
                args: &'a [Dyn],
                next: MethodNext<'a, Vec<WireValue>>,
            ) -> BoxFuture<'a, Result<Vec<WireValue>, SqlFailure>> {
                self.0.lock().unwrap().push(format!(
                    "query {}",
                    args[0].downcast_ref::<String>().unwrap()
                ));
                next.run(args)
            }
        }
        let (ctx, log) = (
            for_driver(sql_stub(&SeamLog::default(), &[])),
            Log::default(),
        );
        with_middleware_scope(async {
            register_method_hook(MethodKind::Query, Note(log.clone()));
            observe("sql ", &log);
            raw_query(&ctx, "SELECT 1", &[]).await.unwrap();
        })
        .await;
        assert_eq!(taken(&log), ["query SELECT 1", "sql SELECT 1"]);
    }

    /// The columns of a middleware's rows may come in any order, and with others between them.
    #[tokio::test]
    async fn generated_code_finds_the_columns_of_a_middleware_by_name() {
        struct Answer;
        impl SqlHook for Answer {
            async fn wrap(
                &self,
                _: &str,
                _: &[Value],
                _: Next<'_>,
            ) -> Result<SeamResult, SqlFailure> {
                let entries = vec![
                    ("name".into(), WireValue::Str("a".into())),
                    ("more".into(), WireValue::Null),
                    ("id".into(), WireValue::Int(7)),
                ];
                Ok(SeamResult::Rows(vec![WireValue::Row(
                    crate::wire::WireRow { entries },
                )]))
            }
        }
        let ctx = database();
        with_middleware_scope(async {
            use_middleware(&create_middleware(Some(Answer), NO_STATE));
            let mut read = None;
            let query = rt::query_one(
                "SELECT id, name FROM t",
                rt::READ,
                &["id", "name", "gone"],
                &[],
                |row| {
                    read = Some((
                        rt::int(row, 0, "T", "id")?,
                        rt::string(row, 1, "T", "name")?,
                        rt::opt_int(row, 2, "T", "gone")?,
                    ));
                    Ok(())
                },
            );
            with_ambient_context(&ctx, query).await.unwrap().unwrap();
            assert_eq!(read, Some((7, "a".to_string(), None)));
        })
        .await;
    }
}
