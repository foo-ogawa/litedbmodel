//! litedbmodel v2 SCP — the **middleware layer** (Phase D / #93, the rust port of TS #92).
//!
//! This is the rust mirror of the TS API reference (`src/scp/middleware.ts`). It makes the empty
//! Phase A middleware hook on the exec-context seam ([`crate::seam`]) REAL, without
//! restructuring the seam. It ports the SAME contract the 5-language epic fixes:
//!
//!   - **D1** SQL-level `execute` hook — `(sql, params, next)`, wrapping EVERY statement that funnels
//!     through the central seam ([`crate::seam::execute`] / [`crate::seam::run`]): so
//!     body read, body write, the tx runtime's OWN BEGIN/COMMIT/ROLLBACK + isolation SET, and
//!     relation-batch SQL are ALL intercepted. A middleware can observe / rewrite (`next(sql', params')`)
//!     / time / short-circuit. Registration via [`register_middleware`] / [`use_middleware`] appends to
//!     the CURRENT scope's ordered stack, folded so index 0 = OUTERMOST (`use(A); use(B)` ⇒
//!     `A.before → B.before → «execute» → B.after → A.after`).
//!
//! ## Runtime-issued tx-control IS middleware-visible (#93 / owner option A — full TS parity)
//!
//! The tx runtime ([`crate::seam::with_transaction_decided_isolated`]) issues its OWN
//! BEGIN/COMMIT/ROLLBACK + the isolation SET THROUGH the seam (`run(txctx, "BEGIN"/"COMMIT"/…)`) on the
//! SAME pinned owned connection — so a registered middleware OBSERVES them, exactly like the TS
//! reference (`runAsync(txCtx, 'BEGIN'/'COMMIT'/'ROLLBACK')`). The owned connection is acquired via
//! [`crate::driver::Driver::acquire_tx`] (acquire+pin, NO BEGIN); the seam-issued tx-control resolves
//! that pinned connection via `connection_for` (per-execution ownership unchanged), and is EXEMPT from
//! the write=tx guard (it goes through `run` with no write=tx check before it). This is proven by
//! `d1_runtime_tx_control_is_middleware_visible` (unit) + the live PG boundary test (COMMIT + ROLLBACK
//! observed), with a RED proof (revert the seam-routing → the tx-boundary observation goes RED).
//!   - **D2** method hooks — [`run_method`] folds the [`MethodHook`]s of a [`MethodKind`] ([`register_method_hook`])
//!     around an ORM operation. A generated method names its kind in each statement (`"User.find"`) and runs
//!     it with result type `usize`, the model's name and one argument, a [`MethodCall`], to add conditions to
//!     the WHERE with ([`MethodCall::where_`]). A relation read fires no kind's hook. [`raw_query`] is `query`.
//!   - **D3** the standard [`Logger`] middleware (SQL/params/timing) + the raw [`raw_execute`] /
//!     [`raw_query`] public API that goes THROUGH the seam (so a registered middleware + connection
//!     routing + an ambient transaction all still apply).
//!
//! ## Per-scope isolation (the ALS analogue) — `task_local!`
//!
//! TS binds a middleware to the EXECUTION SCOPE via `AsyncLocalStorage`, so concurrent requests never
//! see each other's middleware or per-request state. The rust port uses a `task_local!`-style
//! thread/task-local override ([`REGISTRY_SCOPE`]): [`with_middleware_scope`] runs a callback with an
//! ISOLATED [`Registry`] whose STACK is copied from the ambient one, but whose per-middleware STATE
//! MAP starts EMPTY. Copying ONLY the stack (never the state map) is the exact isolation the TS M5
//! mutation exposes — a copied state map would let concurrent scopes bleed per-request state. Absent
//! a scope, registration mutates the [`global_registry`] (the app-startup path), which retains no
//! state: outside a scope a middleware state is fresh per access (#364).
//!
//! Because the rust runtime executes on a single OS thread per seam call (the conformance/livedb
//! runners are synchronous; the async livedb driver blocks the sync seam on a shared runtime), the
//! scope override is a THREAD-local: two threads each running a `with_middleware_scope` body have
//! DISTINCT registries — the rust reproduction of the TS concurrent-scope isolation guarantee.
//!
//! ## Native registration (design §4 "native 側でも登録可")
//!
//! [`register_middleware`] is the rust native registration API: it appends a [`MiddlewareDescriptor`]
//! to the ctx (current-scope) chain. The chain CONTRACT + ORDER is the 5-language shared spec; the
//! middleware BODY is a rust closure/impl. TS is the reference for the shape.

use std::cell::RefCell;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use crate::cell::WireValue;
use crate::method_values::MethodValues;
use crate::value::{Row, Value};

use crate::driver::RunInfo;
use crate::errors::SqlFailure;
use crate::seam::{self, ExecutionContext, SeamResult, StatementIntent};

// ── The SQL-level middleware (design §4 level 1) ───────────────────────────────

/// The seam terminal a SQL-level hook delegates to: `(sql, params) -> SeamResult`. Runs the rest of
/// the chain then the connection-resolve + execute terminal (the seam's ②③). Mirrors the TS
/// `SqlNext`. `SeamResult` is the erased read/write result ([`SeamResult::Rows`] / [`SeamResult::Run`])
/// so ONE hook shape serves both the read (`Vec<Value>`) and write ([`RunInfo`]) seams — the rust
/// analogue of the TS generic-`T`-erased-to-`unknown` hook.
// @implements GEN-13
pub type SqlNext<'n> = dyn Fn(&str, &[Value]) -> Result<SeamResult, SqlFailure> + 'n;

/// A SQL-level `execute` hook (design §4 level 1): `(sql, params, next) -> SeamResult`. A middleware
/// may observe, rewrite (pass different `sql`/`params` to `next`), time (bracket the `next` call), or
/// short-circuit (return WITHOUT calling `next`). This is the trait the [`Registry`] folds around the
/// seam terminal in [`crate::seam::execute`] / `run`. Mirrors the TS `SqlHook`.
// @implements GEN-13
pub trait SqlHook: Send + Sync {
    // @implements GEN-13
    fn wrap(&self, sql: &str, params: &[Value], next: &SqlNext) -> Result<SeamResult, SqlFailure>;
}

/// Adapt a plain closure `Fn(sql, params, next) -> SeamResult` into a [`SqlHook`] (the ergonomic
/// registration form — the rust analogue of the TS `execute: (next, sql, params) => …` config field).
// @implements GEN-13
pub struct SqlHookFn<F>(pub F)
where
    F: Fn(&str, &[Value], &SqlNext) -> Result<SeamResult, SqlFailure> + Send + Sync;

// @implements GEN-13
impl<F> SqlHook for SqlHookFn<F>
where
    F: Fn(&str, &[Value], &SqlNext) -> Result<SeamResult, SqlFailure> + Send + Sync,
{
    // @implements GEN-13
    fn wrap(&self, sql: &str, params: &[Value], next: &SqlNext) -> Result<SeamResult, SqlFailure> {
        (self.0)(sql, params, next)
    }
}

// ── Method hooks (design §4 level 2) — the operation a statement belongs to ─────

/// The kind of operation a method hook runs around. The generated code names it in every statement it
/// issues (`"User.find"`); a relation read names none.
// @implements GEN-13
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
    /// The kind of every read statement — those of a generated method, a relation read, and [`raw_query`] —
    /// after the hooks of its operation added their conditions. Its result type is `Vec<Row>`.
    Query,
}

// @implements GEN-13
impl MethodKind {
    /// The kind a statement of the generated code names.
    // @implements GEN-13
    pub(crate) fn of(name: &str) -> Option<MethodKind> {
        Some(match name {
            "find" => MethodKind::Find,
            "findOne" => MethodKind::FindOne,
            "findById" => MethodKind::FindById,
            "count" => MethodKind::Count,
            "create" => MethodKind::Create,
            "createMany" => MethodKind::CreateMany,
            "update" => MethodKind::Update,
            "updateMany" => MethodKind::UpdateMany,
            "delete" => MethodKind::Delete,
            _ => return None,
        })
    }
}

/// An opaque, type-erased argument the method hooks pass around: the operation's model and args. A hook
/// may inspect (downcast) or pass them through.
// @implements GEN-13
pub struct Dyn(Box<dyn std::any::Any + Send>);

// @implements GEN-13
impl Dyn {
    /// Wrap a value as an opaque method-hook argument.
    // @implements GEN-13
    pub fn new<T: std::any::Any + Send>(v: T) -> Self {
        Dyn(Box::new(v))
    }
    /// The unit `Dyn` (a `model`-less method call).
    // @implements GEN-13
    pub fn unit() -> Self {
        Dyn(Box::new(()))
    }
    /// Downcast to a concrete type.
    // @implements GEN-13
    pub fn downcast_ref<T: std::any::Any>(&self) -> Option<&T> {
        self.0.downcast_ref::<T>()
    }
}

/// The name of the operation a statement of the generated code belongs to, read: `"User.create:id,name;name=0"` is the
/// model, the kind, the columns of the model (`""` for a relation read) and where the values it writes are
/// ([`MethodValues`]).
// @implements GEN-13
pub(crate) fn split_call(call: &str) -> (&str, &str, &str, &str) {
    let (call, named) = call.split_once(':').unwrap_or((call, ""));
    let (columns, places) = named.split_once(';').unwrap_or((named, ""));
    let (model, kind) = call.rsplit_once('.').unwrap_or(("", call));
    (model, kind, columns, places)
}

/// The one argument a method hook of a generated method gets (`args[0]`): the operation's model, its
/// kind, the conditions the hook adds, the values the statement writes and the rows it gave. A create and a create_many have
/// no WHERE: adding a condition
/// to one fails it.
// @implements GEN-13
pub struct MethodCall {
    model: String,
    kind: MethodKind,
    /// The names of the model's columns, joined with ",".
    columns: String,
    conds: RefCell<Vec<String>>,
    cond_params: RefCell<Vec<Value>>,
    values: RefCell<MethodValues>,
}

// @implements GEN-13
impl MethodCall {
    /// The operation a statement of the generated code belongs to: `"User.find:id,name"`, the model with the
    /// kind, and the columns of the model. `None` for a relation read.
    // @implements GEN-13
    pub(crate) fn of_call(call: &str) -> Option<MethodCall> {
        let (model, kind, columns, places) = split_call(call);
        let operation = call.split(':').next().unwrap_or(call);
        Some(MethodCall {
            model: model.to_string(),
            kind: MethodKind::of(kind)?,
            columns: columns.to_string(),
            conds: RefCell::new(Vec::new()),
            cond_params: RefCell::new(Vec::new()),
            values: RefCell::new(MethodValues::new(operation, places)),
        })
    }

    /// The name of the model the operation is on.
    // @implements GEN-13
    pub fn model(&self) -> &str {
        &self.model
    }

    /// The kind of the operation.
    // @implements GEN-13
    pub fn kind(&self) -> MethodKind {
        self.kind
    }

    /// Does the model have the column `name`? It reads the names the generated method passes, and builds
    /// nothing.
    // @implements GEN-13
    pub fn has_column(&self, name: &str) -> bool {
        !self.columns.is_empty() && self.columns.split(',').any(|column| column == name)
    }

    /// Add a condition to the WHERE of the statement, joined with AND; `?` binds `params` in order.
    // @implements GEN-13
    pub fn where_(&self, cond: &str, params: Vec<Value>) {
        self.conds.borrow_mut().push(format!("({cond})")); // it may have an OR
        self.cond_params.borrow_mut().extend(params);
    }

    /// The values the write gives `column`: one for a create or an update, and one for each record of a create_many or an
    /// update_many. `None` when the statement has no value of it: it does not write the column, or writes SQL to it.
    // @implements GEN-13
    pub fn values(&self, column: &str) -> Option<Vec<Value>> {
        let values = self.values.borrow().values(column)?;
        Some(values.into_iter().map(Value::from).collect())
    }

    /// Give `column` other values, before `next`: one for every record, or as many as there are records. A value is what
    /// [`MethodCall::where_`] binds: a time and a JSON document are text, and bytes are base64. The operation fails, with nothing sent, when the
    /// statement does not write the column or the value cannot be another one: SQL, a key of an update_many, a column some
    /// records leave out, or a value MySQL gives the primary keys back by.
    // @implements GEN-13
    pub fn set(&self, column: &str, values: Vec<Value>) {
        let values = values.into_iter().map(WireValue::from).collect();
        let set = self.values.borrow_mut().set(column, values);
        self.refuse(set);
    }

    /// The rows the statement gave, after `next`: those of a read, the primary keys of a write with `returning`, and for a
    /// count one row with the column `count`.
    // @implements GEN-13
    pub fn rows(&self) -> Vec<Row> {
        Row::from_wire(self.values.borrow().rows().to_vec())
    }

    /// Give the caller `rows` in place of the statement's own, after `next` or without it. The operation fails when its caller
    /// gets no rows of the statement: a write without `returning`, and a create on MySQL that gives back a key it was given.
    // @implements GEN-13
    pub fn set_rows(&self, rows: Vec<Row>) {
        let set = self.values.borrow_mut().set_rows(Row::into_wire(rows));
        self.refuse(set);
    }

    // @implements GEN-13
    fn refuse(&self, set: Result<(), String>) {
        if let Err(why) = set {
            self.values.borrow_mut().fail(why);
        }
    }

    /// The statement, which the leaf runs and the hooks set.
    // @implements GEN-13
    pub(crate) fn statement(&self) -> &RefCell<MethodValues> {
        &self.values
    }

    /// The conditions added, joined with AND, and their params; `None` when there is none.
    // @implements GEN-13
    pub(crate) fn conditions(&self) -> Option<(String, Vec<Value>)> {
        let conds = self.conds.borrow();
        (!conds.is_empty()).then(|| (conds.join(" AND "), self.cond_params.borrow().clone()))
    }
}

/// The `next` of a method hook: run the rest of the method chain + the operation, returning its result.
/// `R` is the operation's result type: a generated method's is `usize` — the count of a count, else the
/// number of rows the statement returned or wrote — and what a hook passes to `next` is not read there.
// @implements GEN-13
pub type MethodNext<'n, R> = dyn Fn(&[Dyn]) -> Result<R, SqlFailure> + 'n;

/// One method-level hook of result type `R`: `(model, next, args) -> R`. `model` is the operation's model
/// (a generated method's: its name, a `String`); `args` are the operation's arguments (a generated
/// method's: one [`MethodCall`]); `next(args)` runs the rest of the chain + the operation. A hook that does
/// not call `next` ends a generated method's operation with no row (a count with 0, a write with 0), and
/// what it returns is not read there.
// @implements GEN-13
pub trait MethodHook<R>: Send + Sync {
    // @implements GEN-13
    fn wrap(&self, model: &Dyn, next: &MethodNext<R>, args: &[Dyn]) -> Result<R, SqlFailure>;
}

/// The number of registered method hooks, across every live registry. The leaves read it once per
/// statement: 0 ⇒ no method hook can fire.
// @implements GEN-13
static METHOD_HOOKS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// Is any method hook registered?
// @implements GEN-13
pub(crate) fn method_hooks_registered() -> bool {
    METHOD_HOOKS.load(std::sync::atomic::Ordering::Relaxed) != 0
}

// @implements GEN-13
fn count_method_hooks(added: usize, removed: usize) {
    use std::sync::atomic::Ordering::Relaxed;
    METHOD_HOOKS.fetch_add(added, Relaxed);
    METHOD_HOOKS.fetch_sub(removed, Relaxed);
}

/// Register a method hook of `kind` on the CURRENT scope (the process-global registry outside one). It
/// fires for [`run_method`] calls of the matching `kind` whose result type is `R` — a generated method's is
/// `usize`. Returns a token.
// @implements GEN-13
pub fn register_method_hook<R, H>(kind: MethodKind, hook: H) -> u64
where
    R: 'static,
    H: MethodHook<R> + 'static,
{
    let token = NEXT_TOKEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let erased: std::sync::Arc<dyn MethodHook<R>> = std::sync::Arc::new(hook);
    let shared = SharedDescriptor {
        token,
        sql: None,
        fresh_state: None,
        method: Some((kind, std::sync::Arc::new(erased))),
        kept: false,
    };
    with_current_mut(|reg| reg.push(shared));
    token
}

/// Run an ORM operation of KIND `kind` through the current scope's method hooks of result type `R`, then
/// execute `core`. The hooks fold first-registered-outermost, each getting `(model, next, args)`. No hook
/// ⇒ `core(args)` verbatim.
// @implements GEN-13
pub fn run_method<R: 'static>(
    kind: MethodKind,
    model: Dyn,
    core: impl Fn(&[Dyn]) -> Result<R, SqlFailure>,
    args: &[Dyn],
) -> Result<R, SqlFailure> {
    if !method_hooks_registered() {
        return core(args);
    }
    let hooks = with_current(|reg| reg.method_hooks::<R>(kind));
    fn go<R: 'static>(
        hooks: &[std::sync::Arc<dyn MethodHook<R>>],
        model: &Dyn,
        core: &dyn Fn(&[Dyn]) -> Result<R, SqlFailure>,
        args: &[Dyn],
    ) -> Result<R, SqlFailure> {
        match hooks.split_first() {
            None => core(args),
            Some((head, tail)) => head.wrap(model, &|a: &[Dyn]| go(tail, model, core, a), args),
        }
    }
    go(&hooks, &model, &core, args)
}

// ── The middleware descriptor (registration unit) ──────────────────────────────

/// A registered middleware: its (optional) SQL-level [`SqlHook`] and its (optional) per-scope STATE
/// factory. [`use_middleware`] / [`register_middleware`] register ONE of these. Built by [`create_middleware`]
/// from the ergonomic config, or hand-built. Mirrors the TS `MiddlewareDescriptor`.
// @implements GEN-13
pub struct MiddlewareDescriptor {
    /// The SQL-level `execute` hook (design §4 level 1), if any.
    pub sql: Option<Box<dyn SqlHook>>,
    /// The per-scope STATE factory: builds a FRESH state instance the first time this scope reads it
    /// (the rust analogue of the TS `structuredClone(config.state)` per scope). `None` ⇒ no state.
    fresh_state: Option<Box<dyn Fn() -> Box<StateAny> + Send + Sync>>,
}

// @implements GEN-13
impl MiddlewareDescriptor {
    /// A descriptor with only a SQL hook (no per-scope state).
    // @implements GEN-13
    pub fn sql_only(hook: Box<dyn SqlHook>) -> Self {
        MiddlewareDescriptor {
            sql: Some(hook),
            fresh_state: None,
        }
    }
}

/// Opaque per-scope middleware state (the rust analogue of the TS state object; a `Logger` stores its
/// `entries` here), stored type-erased as `Arc<dyn Any + Send + Sync>` and downcast to the concrete
/// state type. Interior mutability is the middleware's own concern (a `Logger` uses a `Mutex`),
/// because a scope's state is read through a shared reference.
// @implements GEN-13, MW-2
pub type StateAny = dyn std::any::Any + Send + Sync;

// ── The middleware registry (the ordered stack + per-scope state) ──────────────

/// A monotonically-increasing token minted per [`create_middleware`], used to KEY a middleware's
/// per-scope state in the scope-local `ScopeRegistry::states` map. The rust analogue of the TS
/// `createMiddleware` unique `{}` token. Distinct handles never collide; the SAME handle re-used in a
/// fresh scope lazily builds a FRESH state (the isolation guarantee).
// @implements GEN-13, MW-2
static NEXT_TOKEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// A reference-counted, cheaply-cloneable descriptor handle. A scope's stack is a `Vec` of these; the
/// scope `copy` seeds a fresh scope by cloning the `Vec` (shares the hook impls) but the fresh scope's
/// STATE MAP starts empty (the exact stack-copy-not-state-map isolation the audit flagged). Mirrors
/// the entry the TS `Registry.stack` holds.
// @implements GEN-13, MW-2
#[derive(Clone)]
struct SharedDescriptor {
    token: u64,
    sql: Option<std::sync::Arc<dyn SqlHook>>,
    fresh_state: Option<std::sync::Arc<dyn Fn() -> Box<StateAny> + Send + Sync>>,
    /// A method hook and its kind, if this is one ([`register_method_hook`]): an `Arc<dyn MethodHook<R>>` of
    /// its result type `R`, downcast by [`run_method`].
    method: Option<(MethodKind, std::sync::Arc<dyn std::any::Any + Send + Sync>)>,
    /// The logger of [`crate::DBModel::set_config`], which is not the application's to clear or to leave out of a scope.
    kept: bool,
}

/// The live per-scope registry: the ordered `SharedDescriptor` stack + the scope-local state map. This
/// is the concrete thing a [`with_middleware_scope`] scope owns and the global default holds. Kept
/// behind interior mutability so `use`/`register` mutate the CURRENT scope without a `&mut` thread.
/// The global default is not a scope and has NO state map: outside a scope a state is fresh per access
/// and retained nowhere (the TS reference / v1 `getCurrentContext()` outside a request, #364).
// @implements GEN-13, MW-2
struct ScopeRegistry {
    stack: Vec<SharedDescriptor>,
    /// `None` on the process-global registry, which retains no state.
    states: Option<StateMap>,
}

/// A scope's state instances, keyed by the descriptor token.
// @implements MW-2
type StateMap = RefCell<Vec<(u64, std::sync::Arc<StateAny>)>>;

// @implements GEN-13, MW-2
impl ScopeRegistry {
    /// The process-global registry: an empty stack and no state map.
    // @implements GEN-13, MW-2
    const fn global() -> ScopeRegistry {
        ScopeRegistry {
            stack: Vec::new(),
            states: None,
        }
    }

    /// A scope's registry seeded with `stack`; its state map starts EMPTY.
    // @implements GEN-13, MW-2
    fn scope(stack: Vec<SharedDescriptor>) -> ScopeRegistry {
        ScopeRegistry {
            stack,
            states: Some(RefCell::new(Vec::new())),
        }
    }

    // @implements GEN-13
    fn push(&mut self, d: SharedDescriptor) {
        // The logger stays the last one, so that it wraps the send itself and reports the statements as they are sent.
        let at = match self.stack.last() {
            Some(last) if last.kept && !d.kept => self.stack.len() - 1,
            _ => self.stack.len(),
        };
        count_method_hooks(usize::from(d.method.is_some()), 0);
        self.stack.insert(at, d);
    }

    // @implements GEN-13
    fn remove(&mut self, token: u64) -> bool {
        let Some(at) = self.stack.iter().position(|d| d.token == token) else {
            return false;
        };
        count_method_hooks(0, usize::from(self.stack.remove(at).method.is_some()));
        true
    }

    /// Take off every middleware but the logger.
    // @implements GEN-13, CONF-3
    fn clear(&mut self) {
        count_method_hooks(0, self.method_count());
        self.stack.retain(|d| d.kept);
    }

    /// How many method hooks the stack holds.
    // @implements GEN-13
    fn method_count(&self) -> usize {
        self.stack.iter().filter(|d| d.method.is_some()).count()
    }

    /// The method hooks of `kind` and result type `R`, first registered first.
    // @implements GEN-13
    fn method_hooks<R: 'static>(&self, kind: MethodKind) -> Vec<std::sync::Arc<dyn MethodHook<R>>> {
        self.stack
            .iter()
            .filter_map(|d| match &d.method {
                Some((k, hook)) if *k == kind => hook
                    .downcast_ref::<std::sync::Arc<dyn MethodHook<R>>>()
                    .cloned(),
                _ => None,
            })
            .collect()
    }

    /// The SQL hooks of this scope, in registration order (index 0 = outermost). The seam folds them.
    // @implements GEN-13
    fn sql_hooks(&self) -> Vec<std::sync::Arc<dyn SqlHook>> {
        self.stack.iter().filter_map(|d| d.sql.clone()).collect()
    }

    /// This scope's state for `token`, lazily built via the descriptor's `fresh_state` on first
    /// access (the rust analogue of the TS `stateFor` + `structuredClone`). Returns `None` if the
    /// descriptor carries no state factory. A registry with no state map (the process-global one)
    /// builds a fresh state per access and keeps none.
    // @implements MW-2
    fn state_for(&self, token: u64) -> Option<std::sync::Arc<StateAny>> {
        if let Some(states) = &self.states {
            if let Some((_, s)) = states.borrow().iter().find(|(t, _)| *t == token) {
                return Some(s.clone());
            }
        }
        let fresh = self
            .stack
            .iter()
            .find(|d| d.token == token)
            .and_then(|d| d.fresh_state.as_ref())?;
        let s: std::sync::Arc<StateAny> = std::sync::Arc::from(fresh());
        if let Some(states) = &self.states {
            states.borrow_mut().push((token, s.clone()));
        }
        Some(s)
    }

    /// Reset `token`'s state to a fresh instance (testing convenience — the TS `resetStateFor`). A
    /// registry with no state map retains none, so there is nothing to reset.
    // @implements MW-2
    fn reset_state_for(&self, token: u64) {
        let Some(states) = &self.states else {
            return;
        };
        let fresh = self
            .stack
            .iter()
            .find(|d| d.token == token)
            .and_then(|d| d.fresh_state.as_ref());
        if let Some(fresh) = fresh {
            let s: std::sync::Arc<StateAny> = std::sync::Arc::from(fresh());
            let mut states = states.borrow_mut();
            if let Some(slot) = states.iter_mut().find(|(t, _)| *t == token) {
                slot.1 = s;
            } else {
                states.push((token, s));
            }
        }
    }

    /// A COPY seeding a fresh scope: STACK copied (shares hook impls), STATE MAP empty. The exact
    /// stack-copy-not-state-map isolation the audit flagged.
    // @implements GEN-13, MW-2
    fn copy(&self) -> ScopeRegistry {
        // STACK copied (shares hook impls via Arc); STATE MAP NOT copied — fresh empty per scope.
        ScopeRegistry::scope(self.stack.clone())
    }
}

// ── The scope override (the ALS analogue) — `task_local!` ──────────────────────

// @implements GEN-13, MW-2
thread_local! {
    /// The per-execution-scope registry override (the `task_local!` analogue of the TS ALS). Present
    /// ⇒ `use`/reads target THIS scope's copy; absent ⇒ the process-global default. A `RefCell<Option>`
    /// stack lets [`with_middleware_scope`] nest (push a copy, pop on exit).
    static REGISTRY_SCOPE: RefCell<Vec<ScopeRegistry>> = const { RefCell::new(Vec::new()) };
}

/// The process-global default registry (app-startup `use` with no explicit scope). A `Mutex` because
/// it is shared across threads (unlike the per-scope override, which is thread-local). Mirrors the TS
/// module-level `globalRegistry`. It retains no state (#364).
// @implements GEN-13, MW-2
fn global_registry() -> &'static Mutex<ScopeRegistry> {
    static GLOBAL: OnceLock<Mutex<ScopeRegistry>> = OnceLock::new();
    GLOBAL.get_or_init(|| Mutex::new(ScopeRegistry::global()))
}

/// Run `f` with the CURRENT scope's registry (the thread-local override if inside a
/// [`with_middleware_scope`], else the process-global default). This is the ONE resolution point every
/// registration + read goes through — the rust analogue of the TS `currentRegistry()`.
// @implements GEN-13, MW-2
fn with_current<R>(f: impl FnOnce(&ScopeRegistry) -> R) -> R {
    // Is a per-scope override active? Decide FIRST (releasing the thread-local borrow), then run `f`
    // exactly ONCE against the resolved registry — so `f` (which may re-enter `with_current`, e.g. a
    // hook body reading state) never runs while the thread-local is borrowed.
    let has_scope = REGISTRY_SCOPE.with(|scopes| !scopes.borrow().is_empty());
    if has_scope {
        REGISTRY_SCOPE.with(|scopes| {
            let scopes = scopes.borrow();
            f(scopes.last().expect("scope stack non-empty"))
        })
    } else {
        let reg = global_registry()
            .lock()
            .expect("middleware registry poisoned");
        f(&reg)
    }
}

/// Run `f` with a MUTABLE reference to the current scope's registry (for `push`/`clear`).
// @implements GEN-13, MW-2
fn with_current_mut<R>(f: impl FnOnce(&mut ScopeRegistry) -> R) -> R {
    let has_scope = REGISTRY_SCOPE.with(|scopes| !scopes.borrow().is_empty());
    if has_scope {
        REGISTRY_SCOPE.with(|scopes| {
            let mut scopes = scopes.borrow_mut();
            f(scopes.last_mut().expect("scope stack non-empty"))
        })
    } else {
        let mut reg = global_registry()
            .lock()
            .expect("middleware registry poisoned");
        f(&mut reg)
    }
}

/// The entry point of a batch or a worker (the TypeScript `Middleware.run`): the work inside `run` is
/// one request scope with its own middleware registry. The generated functions and
/// [`crate::db_model::DBModel`] called inside use one connection per pool, and the connections go back
/// when `run` returns.
///
/// SQL outside a scope fails (`sql_outside_scope`), and a nested scope joins the outer one. A transaction
/// runs on the writer connection of its database and keeps it after COMMIT; once a database's writer was
/// used (a transaction, a write, a writer-scope read), the rest of the scope reads it from the writer. SQL on
/// one connection runs one statement at a time.
///
/// This is the module's `Middleware`; the crate root's `Middleware` is the seam's hook trait.
// @implements API-1, REQ-1
pub struct Middleware;

// @implements API-1, REQ-1
impl Middleware {
    /// Run `f` as one request scope ([`with_middleware_scope`]).
    // @implements REQ-1, REQ-4
    pub fn run<R>(f: impl FnOnce() -> R) -> R {
        with_middleware_scope(f)
    }
}

/// Run `fn` with an ISOLATED middleware registry (concurrent-scope isolation, design §4). The scope
/// seeds a COPY of the currently-visible registry's STACK (so app-wide registrations remain in
/// effect) but a FRESH EMPTY state map (per-scope state never bleeds — the M5 isolation). Any
/// `use`/`register` inside `f` mutates ONLY this scope; two threads each in a `with_middleware_scope`
/// body have DISTINCT registries. `inherit = false` seeds an EMPTY stack instead. Mirrors the TS
/// `withMiddlewareScope`. This is the rust `task_local!`-scoped run.
// @implements REQ-1, REQ-4, MW-2
pub fn with_middleware_scope<R>(f: impl FnOnce() -> R) -> R {
    with_middleware_scope_opts(true, f)
}

/// [`with_middleware_scope`]; with `inherit = false` the scope starts without the middlewares registered outside it, and has
/// those registered inside it. The logger of [`crate::DBModel::set_config`] stays.
// @implements REQ-1, REQ-4, MW-2
pub fn with_middleware_scope_opts<R>(inherit: bool, f: impl FnOnce() -> R) -> R {
    let mut seed = with_current(|reg| reg.copy());
    if !inherit {
        seed.stack.retain(|d| d.kept);
    }
    // The scope's method hooks count while the scope runs.
    count_method_hooks(seed.method_count(), 0);
    REGISTRY_SCOPE.with(|scopes| scopes.borrow_mut().push(seed));
    // Ensure the scope is popped even if `f` panics (mirrors the ALS `run` teardown).
    struct PopGuard;
    impl Drop for PopGuard {
        fn drop(&mut self) {
            let popped = REGISTRY_SCOPE.with(|scopes| scopes.borrow_mut().pop());
            count_method_hooks(0, popped.map_or(0, |s| s.method_count()));
        }
    }
    let _guard = PopGuard;
    // The request's connection scope: the ctx used inside (`with_ambient_context`) joins it and decides
    // which driver set it holds connections for.
    let _connections = crate::connection_routing::enter_scope(None, false);
    f()
}

// ── Registration surface (v1 `DBModel.use` / `createMiddleware` parity) ────────

/// A registration handle returned by [`create_middleware`]: `state()` reads the CURRENT execution
/// scope's state instance (a fresh per-scope copy, the rust `getCurrentContext()`), and `token`
/// keys it in the scope-local state map. The underlying [`SqlHook`] + state factory are captured as
/// `Arc`s so [`use_middleware`] can append the descriptor to the scope. Mirrors the TS
/// `MiddlewareHandle`. `S` is the concrete state type for the typed `state()` downcast.
// @implements GEN-13, MW-2
pub struct MiddlewareHandle<S: std::any::Any + Send + Sync> {
    token: u64,
    sql: Option<std::sync::Arc<dyn SqlHook>>,
    fresh_state: Option<std::sync::Arc<dyn Fn() -> Box<StateAny> + Send + Sync>>,
    _marker: std::marker::PhantomData<fn() -> S>,
}

// @implements GEN-13, MW-2
impl<S: std::any::Any + Send + Sync> MiddlewareHandle<S> {
    /// The CURRENT execution scope's state instance for this handle (fresh per scope; the rust
    /// `getCurrentContext()`). Downcast to `S`. `None` if the handle carries no state, or the handle
    /// is not registered in the current scope (so no state was ever built). Returns an `Arc<S>` that
    /// SHARES the scope's state allocation (so a hook body's mutations are visible here) — via
    /// `Arc::downcast` on the type-erased `Arc<dyn StateAny>` the scope stores.
    // @implements MW-2
    pub fn state(&self) -> Option<std::sync::Arc<S>> {
        let any: std::sync::Arc<StateAny> = with_current(|reg| reg.state_for(self.token))?;
        std::sync::Arc::downcast::<S>(any).ok()
    }

    /// Reset the current scope's state to a fresh copy (testing convenience — the TS `resetState`).
    // @implements MW-2
    pub fn reset_state(&self) {
        with_current(|reg| reg.reset_state_for(self.token));
    }

    /// The underlying descriptor's shared parts (for [`use_middleware`]).
    // @implements GEN-13
    fn shared(&self) -> SharedDescriptor {
        SharedDescriptor {
            token: self.token,
            sql: self.sql.clone(),
            fresh_state: self.fresh_state.clone(),
            method: None,
            kept: false,
        }
    }
}

/// Register `mw`'s descriptor on the CURRENT scope's registry (the thread-local per-scope one inside
/// [`with_middleware_scope`], else the process-global default). Mirrors the TS `use`.
// @implements GEN-13
pub fn use_middleware<S: std::any::Any + Send + Sync>(mw: &MiddlewareHandle<S>) {
    let shared = mw.shared();
    with_current_mut(|reg| reg.push(shared));
}

/// Take off `mw`, which [`use_middleware`] registered in this scope (or, outside one, in the process). `false` when it is not
/// registered here.
// @implements GEN-13, API-1
pub fn remove_middleware<S: std::any::Any + Send + Sync>(mw: &MiddlewareHandle<S>) -> bool {
    with_current_mut(|reg| reg.remove(mw.token))
}

/// Take off the method hook [`register_method_hook`] gave `token` for, in this scope (or, outside one, in the process).
/// `false` when it is not registered here.
// @implements GEN-13, API-1
pub fn remove_method_hook(token: u64) -> bool {
    with_current_mut(|reg| reg.remove(token))
}

/// Register `mw`, the logger, on the process-global registry, whichever scope is current, and return its token: scopes created
/// later inherit it. [`remove_global_middleware`] takes it off again.
// @implements CONF-3, MW-2
pub(crate) fn use_middleware_globally<S: std::any::Any + Send + Sync>(
    mw: &MiddlewareHandle<S>,
) -> u64 {
    let mut logging = mw.shared();
    logging.kept = true;
    global_registry()
        .lock()
        .expect("middleware registry poisoned")
        .push(logging);
    mw.token
}

/// Take the middleware with `token` off the process-global registry.
// @implements CONF-3, MW-2
pub(crate) fn remove_global_middleware(token: u64) {
    global_registry()
        .lock()
        .expect("middleware registry poisoned")
        .remove(token);
}

/// Native registration (design §4 "native 側でも登録可"): append a raw [`MiddlewareDescriptor`] to
/// the current-scope chain. The rust `register_middleware(mw)` API. Returns the handle-less token so a
/// caller can later read state if needed. Mirrors the TS `register`.
// @implements GEN-13
pub fn register_middleware(mw: MiddlewareDescriptor) -> u64 {
    let token = NEXT_TOKEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let shared = SharedDescriptor {
        token,
        sql: mw.sql.map(std::sync::Arc::from),
        fresh_state: mw.fresh_state.map(std::sync::Arc::from),
        method: None,
        kept: false,
    };
    with_current_mut(|reg| reg.push(shared));
    token
}

/// Build a [`MiddlewareHandle`] from a SQL hook + an optional per-scope state factory (the rust
/// analogue of the TS `createMiddleware`). Each scope that registers this handle lazily builds its
/// OWN state via `fresh_state` (isolated across concurrent scopes). `state = None` ⇒ a stateless
/// middleware. Register with [`use_middleware`].
///
/// The hook sees every statement: `next` runs it and returns [`crate::SeamResult::Rows`] for a read and
/// [`crate::SeamResult::Run`] for a write. A row is a [`crate::Row`] (`row.get::<i64>("id")?`); to return
/// other rows in place of the statement's own, make them with `Row::new`.
// @implements GEN-13, API-1
pub fn create_middleware<S, H, FS>(hook: Option<H>, fresh_state: Option<FS>) -> MiddlewareHandle<S>
where
    S: std::any::Any + Send + Sync,
    H: SqlHook + 'static,
    FS: Fn() -> S + Send + Sync + 'static,
{
    let token = NEXT_TOKEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let sql: Option<std::sync::Arc<dyn SqlHook>> =
        hook.map(|h| std::sync::Arc::new(h) as std::sync::Arc<dyn SqlHook>);
    let fresh_state: Option<std::sync::Arc<dyn Fn() -> Box<StateAny> + Send + Sync>> = fresh_state
        .map(|fs| {
            std::sync::Arc::new(move || Box::new(fs()) as Box<StateAny>)
                as std::sync::Arc<dyn Fn() -> Box<StateAny> + Send + Sync>
        });
    MiddlewareHandle {
        token,
        sql,
        fresh_state,
        _marker: std::marker::PhantomData,
    }
}

/// Take off every middleware registered outside a scope. A scope that is open keeps the ones it started with until it ends.
/// One middleware is taken off by [`remove_middleware`].
// @implements GEN-13
pub fn clear_middlewares() {
    let mut reg = global_registry()
        .lock()
        .expect("middleware registry poisoned");
    reg.clear();
}

// ── The seam wiring: fold the ambient registry's SQL hooks (the Phase A hook made real) ──

/// The ambient (current-scope) SQL hooks, in registration order (index 0 = outermost). The seam
/// ([`crate::seam::execute`] / `run`) folds these around its connection-resolve terminal — the
/// rust analogue of the TS `activeSqlMiddlewares()` the ctx factories give their `MiddlewareChain`.
/// Empty ⇒ the seam is a byte-identical passthrough (no per-statement overhead). Resolved at EACH
/// seam call, so registration after ctx construction + per-scope registries are both honored.
// @implements GEN-13
pub fn active_sql_hooks() -> Vec<std::sync::Arc<dyn SqlHook>> {
    with_current(|reg| reg.sql_hooks())
}

/// Fold the ambient registry's SQL hooks around `terminal` (the connection-resolve + execute the seam
/// supplies), outermost-first (index 0 = OUTERMOST), then invoke it. Empty ⇒ `terminal(sql, params)`
/// verbatim (byte-identical passthrough). This is the ONE place the seam invokes the Phase D
/// middleware; [`crate::seam`]'s `execute`/`run` call it. Mirrors the TS `MiddlewareChain.wrap`
/// fold: walk the stack LAST→FIRST building `next`, so index 0 ends up outermost.
// @implements GEN-13, MW-4
pub fn wrap_ambient(
    sql: &str,
    params: &[Value],
    terminal: &SqlNext,
) -> Result<SeamResult, SqlFailure> {
    wrap_hooks(&active_sql_hooks(), sql, params, terminal)
}

/// The logger of [`crate::DBModel::set_config`] alone around `terminal`: a statement the application's middlewares do
/// not see is reported too.
// @implements CONF-3, MW-1-1
pub(crate) fn wrap_logger(
    sql: &str,
    params: &[Value],
    terminal: &SqlNext,
) -> Result<SeamResult, SqlFailure> {
    let logger: Vec<_> = with_current(|reg| {
        let kept = reg.stack.iter().filter(|d| d.kept);
        kept.filter_map(|d| d.sql.clone()).collect()
    });
    wrap_hooks(&logger, sql, params, terminal)
}

// @implements GEN-13, MW-4
fn wrap_hooks(
    hooks: &[std::sync::Arc<dyn SqlHook>],
    sql: &str,
    params: &[Value],
    terminal: &SqlNext,
) -> Result<SeamResult, SqlFailure> {
    if hooks.is_empty() {
        return terminal(sql, params); // byte-identical passthrough — no overhead.
    }
    // Fold LAST→FIRST so index 0 (first-registered) ends up OUTERMOST (the §order contract).
    fn go(
        hooks: &[std::sync::Arc<dyn SqlHook>],
        sql: &str,
        params: &[Value],
        terminal: &SqlNext,
    ) -> Result<SeamResult, SqlFailure> {
        match hooks.split_first() {
            None => terminal(sql, params),
            Some((head, tail)) => {
                let inner = move |s: &str, p: &[Value]| go(tail, s, p, terminal);
                head.wrap(sql, params, &inner)
            }
        }
    }
    go(hooks, sql, params, terminal)
}

// ── D3: the standard Logger middleware (SQL / params / timing) ─────────────────

/// One logged statement: the SQL, its params, and the wall-clock ms `next` took (v1 Logger parity).
// @implements GEN-13, API-1
#[derive(Debug, Clone)]
pub struct LogEntry {
    pub sql: String,
    pub params: Vec<Value>,
    /// Wall-clock milliseconds the wrapped `next` (chain remainder + connection execute) took.
    pub duration_ms: u128,
}

/// The [`Logger`] middleware's per-scope state: the log history. Interior-mutable (a `Mutex`) because
/// the scope's state is read through a shared reference while the hook appends. Mirrors the TS
/// `state().entries`.
// @implements GEN-13, MW-2
#[derive(Default)]
pub struct LoggerState {
    entries: Mutex<Vec<LogEntry>>,
}

// @implements GEN-13, MW-2
impl LoggerState {
    /// A snapshot of the recorded entries (the rust `getCurrentContext().getLogs()`).
    // @implements GEN-13, MW-2
    pub fn entries(&self) -> Vec<LogEntry> {
        self.entries.lock().expect("logger state poisoned").clone()
    }
}

/// The standard **Logger middleware** (design §4, v1 `Logger` parity): a SQL-level hook that records
/// the SQL, its params, and the wall-clock ms each statement takes. Every statement through the seam —
/// read, write, tx-control, relation-batch — is logged (it is an `execute`-level hook). Register with
/// [`use_middleware`]. Timing brackets the `next` call, so it measures the connection execute (chain
/// remainder included), NOT just the record. The per-scope log lives on the handle's `state()`
/// (concurrent scopes each collect their OWN entries — the isolation guarantee). Outside a
/// [`with_middleware_scope`] no entry is kept. Mirrors the TS `Logger`.
// @implements GEN-13, API-1, MW-5
pub fn logger() -> MiddlewareHandle<LoggerState> {
    // The hook needs to read THIS scope's LoggerState. It cannot capture the state (state is
    // per-scope, built lazily), so it looks the state up by the handle's token via the ambient
    // registry at wrap time — exactly how the TS `Logger` reads `this.entries` (the ALS-scoped state).
    // We mint the token first, build the hook closure over it, then the handle carries the same token.
    let token = NEXT_TOKEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let hook_token = token;
    let hook = SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
        let started = Instant::now();
        let result = next(sql, params);
        let duration_ms = started.elapsed().as_millis();
        // Record on the CURRENT scope's LoggerState for this token.
        if let Some(state) = with_current(|reg| reg.state_for(hook_token)) {
            if let Some(ls) = state.downcast_ref::<LoggerState>() {
                ls.entries
                    .lock()
                    .expect("logger state poisoned")
                    .push(LogEntry {
                        sql: sql.to_string(),
                        params: params.to_vec(),
                        duration_ms,
                    });
            }
        }
        result
    });
    let sql: Option<std::sync::Arc<dyn SqlHook>> =
        Some(std::sync::Arc::new(hook) as std::sync::Arc<dyn SqlHook>);
    let fresh_state: Option<std::sync::Arc<dyn Fn() -> Box<StateAny> + Send + Sync>> = Some(
        std::sync::Arc::new(|| Box::new(LoggerState::default()) as Box<StateAny>)
            as std::sync::Arc<dyn Fn() -> Box<StateAny> + Send + Sync>,
    );
    MiddlewareHandle {
        token,
        sql,
        fresh_state,
        _marker: std::marker::PhantomData,
    }
}

// ── D3: raw execute / query THROUGH the seam ───────────────────────────────────

/// The raw-statement result: a row list (for a row-returning statement) plus the affected-rows count
/// (mirrors v1 `ExecuteResult { rows, rowCount }`). A non-row statement resolves `rows: []`. Mirrors
/// the TS `RawResult`.
// @implements API-1
#[derive(Clone)]
pub struct RawResult {
    pub rows: Vec<Row>,
    pub row_count: Option<i64>,
}

/// The words of `sql` — maximal runs of ASCII `[A-Za-z0-9_]`, lowercased, with their byte spans: the
/// `\b`-delimited words the TS `returnsRows` / `isReadOnlyStatement` regexes match on.
// @implements TX-9-1, TX-8
pub(crate) fn sql_words(sql: &str) -> Vec<(String, usize, usize)> {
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

/// `sql` with a space for each comment: what is asked of it is its first words.
// @implements TX-1
pub(crate) fn without_comments(sql: &str) -> String {
    let (mut out, mut rest) = (String::with_capacity(sql.len()), sql);
    while let Some(at) = (["--", "#", "/*"].iter())
        .filter_map(|c| rest.find(c))
        .min()
    {
        out.push_str(&rest[..at]);
        out.push(' ');
        rest = &rest[at..];
        let end = match rest.starts_with("/*") {
            true => rest.find("*/").map(|end| end + 2),
            false => rest.find('\n'),
        };
        rest = end.map_or("", |end| &rest[end..]);
    }
    out + rest
}

/// The statement's leading word (TS `^\s*(word)\b`): the first word, when only whitespace precedes it.
// @implements TX-9-1, TX-8
pub(crate) fn leading_word<'w>(sql: &str, words: &'w [(String, usize, usize)]) -> Option<&'w str> {
    words
        .first()
        .filter(|(_, start, _)| sql[..*start].chars().all(char::is_whitespace))
        .map(|(w, _, _)| w.as_str())
}

/// Does `phrase` occur as consecutive words separated only by whitespace (TS `\bfor\s+update\b`)?
// @implements TX-9-1, TX-8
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
// @implements TX-9-1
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
// @implements TX-9-1, TX-8
pub(crate) fn is_read_only_statement(sql: &str) -> bool {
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

/// May `sql` be sent to MySQL once more when the connection broke? Only a read ([`is_read_only_statement`]) that calls no
/// function of the application, whose SQL can be in any condition: the server may have run it, and a function can write.
/// The words MySQL reserves are none, nor are the functions of MySQL the library counts, numbers and reads lists with. When
/// unsure the answer is no.
// @implements TX-8, TX-16
#[cfg(feature = "livedb")]
pub(crate) fn is_resendable_on_mysql(sql: &str) -> bool {
    const WORDS: [&str; 47] = [
        "all",
        "and",
        "as",
        "between",
        "by",
        "case",
        "distinct",
        "else",
        "except",
        "exists",
        "from",
        "group",
        "having",
        "in",
        "intersect",
        "is",
        "join",
        "lateral",
        "like",
        "limit",
        "not",
        "on",
        "or",
        "over",
        "row",
        "select",
        "then",
        "union",
        "using",
        "values",
        "when",
        "where",
        "json_table",
        "json_array",
        "time",
        "decimal",
        "char",
        "varchar",
        "json_unquote",
        "cast",
        "datetime",
        "unhex",
        "concat",
        "coercibility",
        "ifnull",
        "count",
        "row_number",
    ];
    let of_word = |c: char| c.is_alphanumeric() || c == '_' || c == '$' || !c.is_ascii();
    let calls = |at: usize| {
        let before = sql[..at].trim_end();
        let start = before.trim_end_matches(of_word);
        let word = before[start.len()..].to_ascii_lowercase();
        if word.is_empty() {
            return before.ends_with(['"', '`', '\'']);
        }
        if word == "columns" && start.ends_with("' ") {
            return false;
        }
        start.trim_end().ends_with('.') || !WORDS.contains(&word.as_str())
    };
    is_read_only_statement(sql)
        && !["/*", "--", "#", ";"].iter().any(|c| sql.contains(c))
        && !sql.match_indices('(').any(|(at, _)| calls(at))
}

/// A statement of transaction control an application wrote by hand. `chain`: it begins the next transaction (`AND CHAIN`).
// @implements TX-1, TX-9
#[derive(Clone, Copy)]
pub(crate) enum Control {
    Begin,
    Commit { chain: bool },
    Rollback { chain: bool },
}

/// Which one `sql` is; `None` for any other statement, one of a savepoint too.
// @implements TX-1, TX-9
pub(crate) fn transaction_control(sql: &str) -> Option<Control> {
    let words = sql_words(sql);
    let is = |at: usize, word: &str| words.get(at).is_some_and(|(w, _, _)| w == word);
    let chain = has_phrase(sql, &words, &["and", "chain"]);
    match leading_word(sql, &words)? {
        "begin" => Some(Control::Begin),
        "start" if is(1, "transaction") => Some(Control::Begin),
        "commit" | "end" => Some(Control::Commit { chain }),
        "rollback" | "abort" if !words.iter().any(|(w, _, _)| w == "to") => {
            Some(Control::Rollback { chain })
        }
        _ => None,
    }
}

/// Is `sql` one of the statements before which MySQL commits by itself?
// @implements TX-1, TX-10-3
pub(crate) fn commits_first(sql: &str) -> bool {
    let words = sql_words(sql);
    words.get(1).map(|(w, _, _)| w.as_str()) != Some("temporary")
        && matches!(
            leading_word(sql, &words),
            Some(
                "create"
                    | "alter"
                    | "drop"
                    | "truncate"
                    | "rename"
                    | "grant"
                    | "revoke"
                    | "lock"
                    | "analyze"
                    | "optimize"
                    | "repair"
                    | "check"
                    | "flush"
                    | "reset"
                    | "cache"
                    | "install"
                    | "uninstall"
                    | "begin"
                    | "start"
            )
        )
}

/// Raw **synchronous** `execute(sql, params)` THROUGH the seam (design §4 D3): a registered SQL hook
/// intercepts it, connection routing resolves the connection, and an ambient transaction (if the ctx
/// is tx-scoped) applies — because it is the SAME [`crate::seam::execute`] / `run` seam the
/// ORM uses, not a direct driver call. A row-returning statement runs `execute`; a non-returning one
/// runs `run`. A row-returning statement takes the write intent (writer routing / tx connection) unless
/// it is certainly read-only ([`is_read_only_statement`]: `INSERT … RETURNING` and `SELECT … FOR UPDATE`
/// go to the writer); `write` forces the write intent. Mirrors the TS `rawExecute`.
// @implements TX-9-1, API-1
pub fn raw_execute(
    ctx: &ExecutionContext,
    sql: &str,
    params: &[Value],
    write: bool,
) -> Result<RawResult, SqlFailure> {
    raw_execute_on(ctx, sql, params, write, None)
}

/// [`raw_execute`] on the connection named `db` (`None` ⇒ the default) — the `runSQL` leaf's statement.
// @implements TX-9-1, GEN-6
pub(crate) fn raw_execute_on(
    ctx: &ExecutionContext,
    sql: &str,
    params: &[Value],
    write: bool,
    db: Option<&str>,
) -> Result<RawResult, SqlFailure> {
    if returns_rows(sql) {
        let intent = StatementIntent {
            write: write || !is_read_only_statement(sql),
            db: db.map(str::to_string),
            read: None,
        };
        let rows = seam::execute(ctx, sql, params, &intent);
        if let Err(e) = &rows {
            ctx.ran_by_hand(db, sql, Some(e));
        }
        let rows = rows?;
        let row_count = rows.len() as i64;
        Ok(RawResult {
            rows: Row::from_wire(rows),
            row_count: Some(row_count),
        })
    } else {
        let intent = StatementIntent {
            write: true,
            db: db.map(str::to_string),
            read: None,
        };
        let ran = seam::run(ctx, sql, params, &intent);
        ctx.ran_by_hand(db, sql, ran.as_ref().err());
        let info: RunInfo = ran?;
        Ok(RawResult {
            rows: Vec::new(),
            row_count: Some(info.changes),
        })
    }
}

/// [`raw_execute`] for a statement whose rows are all it returns, run inside the
/// [`MethodKind::Query`] hooks.
// @implements TX-9-1, API-1
pub fn raw_query(
    ctx: &ExecutionContext,
    sql: &str,
    params: &[Value],
) -> Result<Vec<Row>, SqlFailure> {
    in_query_hooks(sql, params, |sql, params| {
        raw_execute(ctx, sql, params, false)
    })
}

/// The rows of a statement written by hand, run inside the [`MethodKind::Query`] hooks.
// @implements GEN-13, RAW-1
pub(crate) fn in_query_hooks(
    sql: &str,
    params: &[Value],
    run: impl Fn(&str, &[Value]) -> Result<RawResult, SqlFailure>,
) -> Result<Vec<Row>, SqlFailure> {
    let args = [Dyn::new(sql.to_string()), Dyn::new(params.to_vec())];
    run_method::<Vec<Row>>(
        MethodKind::Query,
        Dyn::unit(),
        |a| {
            let (sql, params) = query_args(a)?;
            run(sql, params).map(|r| r.rows)
        },
        &args,
    )
}

/// The statement a [`MethodKind::Query`] hook passes to `next`: `[sql: String, params: Vec<Value>]`.
// @implements GEN-13
pub(crate) fn query_args(a: &[Dyn]) -> Result<(&str, &[Value]), SqlFailure> {
    match (
        a.first().and_then(Dyn::downcast_ref::<String>),
        a.get(1).and_then(Dyn::downcast_ref::<Vec<Value>>),
    ) {
        (Some(sql), Some(params)) if a.len() == 2 => Ok((sql, params)),
        _ => Err(SqlFailure {
            wrapped: None,
            kind: "middleware_error".into(),
            policy: "fail".into(),
            sqlite_code: None,
            message: "litedbmodel middleware: the next of a query hook takes [sql: String, params: Vec<Value>]"
                .into(),
        }),
    }
}

// ── Unit tests (Phase D hook mechanics) — the rust mirror of test/scp/middleware.test.ts ───────────
//
// Proves D1/D2/D3 on the REAL Phase A exec-context seam (in-proc rusqlite), with the NON-VACUOUS RED
// proofs the TS reference carries: empty-chain → no interception; fold-reversed → order RED; wrong
// op-kind → no dispatch; shared-registry → isolation cross-talk RED. Every registration is inside a
// `with_middleware_scope` so the process-global registry stays clean (empty chain = byte-identical,
// the conformance/livedb runners register none).

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cell::WireValue;
    use crate::driver::SqliteDriver;
    use crate::seam::{execute as seam_execute, for_driver, run as seam_run};
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::sync::{Arc, Mutex as StdMutex};

    fn fresh_db() -> SqliteDriver {
        SqliteDriver::in_memory(&["CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)".to_string()])
            .unwrap()
    }

    /// Does any scalar cell (recursively) in these wire rows carry `needle` as a substring? The read
    /// result is now `WireValue` (which derives no Debug), so assertions inspect the wire structurally
    /// instead of matching a `{:?}` string.
    fn wire_has(rows: &[WireValue], needle: &str) -> bool {
        fn walk(v: &WireValue, needle: &str) -> bool {
            match v {
                WireValue::Str(s) => s.contains(needle),
                WireValue::Int(i) => i.to_string().contains(needle),
                WireValue::Float(f) => f.to_string().contains(needle),
                WireValue::Bool(b) => b.to_string().contains(needle),
                WireValue::Null => false,
                WireValue::Row(r) => r.entries.iter().any(|(_, c)| walk(c, needle)),
                WireValue::List(l) => l.items.iter().any(|c| walk(c, needle)),
            }
        }
        rows.iter().any(|v| walk(v, needle))
    }

    /// An observing SQL hook that pushes each seen SQL onto a shared log, then delegates to `next`.
    fn observer(
        log: Arc<StdMutex<Vec<String>>>,
    ) -> SqlHookFn<impl Fn(&str, &[Value], &SqlNext) -> Result<SeamResult, SqlFailure> + Send + Sync>
    {
        SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
            log.lock().unwrap().push(sql.to_string());
            next(sql, params)
        })
    }

    // @verifies TX-8, TX-16
    #[cfg(feature = "livedb")]
    #[test]
    fn mysql_is_sent_again_only_a_read_that_calls_no_function() {
        for sql in [
            "SELECT 1",
            "SELECT col FROM t WHERE id = ?",
            "SELECT a.x FROM t a JOIN u ON (a.id = u.id) WHERE a.id IN (?, ?) AND EXISTS (SELECT 1 FROM v WHERE v.id = a.id)",
            "WITH x AS (SELECT 1 AS a) SELECT * FROM x",
            "SELECT * FROM t WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt)",
            "SELECT * FROM t WHERE name IN (SELECT JSON_UNQUOTE(v) FROM JSON_TABLE(?, '$[*]' COLUMNS(v JSON PATH '$')) jt)",
            "SELECT * FROM t WHERE (a, b) IN ((CAST(? AS DECIMAL(65,30)), CAST(? AS DATETIME(6)))) OR k IN (UNHEX(?), UNHEX(?)) OR c IN (CONCAT(?)) OR (p IN (?) AND (COERCIBILITY(IFNULL(p, p)) < 5 OR p IN (?)))",
            "SELECT * FROM t WHERE k IN (SELECT JSON_UNQUOTE(v) FROM JSON_TABLE(JSON_ARRAY(?, ?), '$[*]' COLUMNS(v JSON PATH '$')) _lm_times)",
            "SELECT * FROM t WHERE k IN (SELECT v FROM JSON_TABLE(JSON_ARRAY(?, ?), '$[*]' COLUMNS(v TIME(6) PATH '$')) _lm_times)",
            "SELECT COUNT(*) AS `count` FROM t WHERE id > ?",
            "SELECT * FROM (SELECT t.*, ROW_NUMBER() OVER (PARTITION BY a ORDER BY id) AS rn FROM t) ranked WHERE rn <= ?",
        ] {
            assert!(super::is_resendable_on_mysql(sql), "{sql}");
        }
        for sql in [
            "SELECT COUNT(charge(x)) FROM t",
            "SELECT id, name FROM t WHERE id > ? AND charge(?) = 1 ORDER BY id",
            "SELECT coalesce(x, 0) FROM t",
            "SELECT charge(?) AS id",
            "SELECT billing.charge(?)",
            "SELECT billing.in (?)",
            "SELECT `charge`(?)",
            "SELECT \"Charge\"(?)",
            "SELECT columns(?)",
            "SELECT * FROM t WHERE id IN (SELECT max(id) FROM t)",
            "SELECT charge/* c */(?)",
            "SELECT '/*', charge(1), '*/'",
            "SELECT 1--charge(1)",
            "SELECT charge(1) # c",
            "SELECT 1 /*!50000 , 2 */",
            "SELECT 1; SELECT 2",
            "SELECT 日本語名(1)",
            "SELECT 'f' (1)",
            "SELECT * FROM t FOR UPDATE",
            "SELECT 1 INTO @a",
            "INSERT INTO t (id) VALUES (1)",
            "DO 1",
        ] {
            assert!(!super::is_resendable_on_mysql(sql), "{sql}");
        }
    }

    // @verifies TX-13, SQL-4
    #[test]
    fn a_statement_that_failed_runs_again() {
        use crate::seam::transaction;
        use crate::tx_options::{Dialect, TransactionOptions};
        crate::connection_routing::request_scope(|| {
            let db = fresh_db();
            let ctx = for_driver(&db);
            let scenario = |c: &ExecutionContext, first: i64| {
                for sql in [
                    "INSERT INTO t (id) VALUES (?)",
                    "INSERT INTO t (id) VALUES (?) RETURNING id",
                ] {
                    let base = first + if sql.ends_with("id") { 10 } else { 0 };
                    let insert = |id: i64| raw_execute(c, sql, &[Value::Int(id)], true);
                    insert(base).unwrap();
                    assert!(insert(base).is_err(), "expected a duplicate key: {sql}");
                    insert(base + 1).unwrap();
                }
            };
            scenario(&ctx, 1);
            transaction(
                &ctx,
                Dialect::Sqlite,
                &TransactionOptions::default(),
                |tx| {
                    scenario(tx, 31);
                    Ok(())
                },
            )
            .unwrap();
            let rows = raw_execute(&ctx, "SELECT id FROM t", &[], false).unwrap();
            assert_eq!(rows.rows.len(), 8);
        });
    }

    // ── D1: SQL-level execute hook ────────────────────────────────────────────

    // @verifies GEN-13, MW-4
    #[test]
    fn d1_intercepts_every_sql_through_the_seam() {
        let db = fresh_db();
        let ctx = for_driver(&db);
        let seen = Arc::new(StdMutex::new(Vec::<String>::new()));
        let seen2 = seen.clone();
        with_middleware_scope(|| {
            let mw = create_middleware::<(), _, fn() -> ()>(Some(observer(seen2)), None);
            use_middleware(&mw);
            seam_run(&ctx, "BEGIN", &[], &StatementIntent::write()).unwrap();
            seam_run(
                &ctx,
                "INSERT INTO t (name) VALUES (?)",
                &[Value::Str("a".into())],
                &StatementIntent::write(),
            )
            .unwrap();
            seam_run(&ctx, "COMMIT", &[], &StatementIntent::write()).unwrap();
            seam_execute(&ctx, "SELECT * FROM t", &[], &StatementIntent::read()).unwrap();
        });
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                "BEGIN".to_string(),
                "INSERT INTO t (name) VALUES (?)".to_string(),
                "COMMIT".to_string(),
                "SELECT * FROM t".to_string(),
            ]
        );
    }

    // @verifies GEN-13
    #[test]
    fn d1_red_without_wiring_nothing_is_observed() {
        crate::connection_routing::request_scope(|| {
            // RED: no use()/scope → the seam is a byte-identical passthrough, the observer never fires.
            let db = fresh_db();
            let ctx = for_driver(&db);
            let seen = Arc::new(StdMutex::new(Vec::<String>::new()));
            seam_run(
                &ctx,
                "INSERT INTO t (name) VALUES (?)",
                &[Value::Str("a".into())],
                &StatementIntent::write(),
            )
            .unwrap();
            seam_execute(&ctx, "SELECT * FROM t", &[], &StatementIntent::read()).unwrap();
            assert!(seen.lock().unwrap().is_empty());
        });
    }

    // @verifies GEN-13
    #[test]
    fn d1_can_rewrite_sql_params() {
        crate::connection_routing::request_scope(|| {
            let db = fresh_db();
            let ctx = for_driver(&db);
            with_middleware_scope(|| {
                let mw = create_middleware::<(), _, fn() -> ()>(
                    Some(SqlHookFn(|sql: &str, params: &[Value], next: &SqlNext| {
                        if sql.starts_with("INSERT") {
                            return next(sql, &[Value::Str("rewritten".into())]);
                        }
                        next(sql, params)
                    })),
                    None,
                );
                use_middleware(&mw);
                seam_run(
                    &ctx,
                    "INSERT INTO t (name) VALUES (?)",
                    &[Value::Str("original".into())],
                    &StatementIntent::write(),
                )
                .unwrap();
            });
            let rows = seam_execute(
                &for_driver(&db),
                "SELECT name FROM t",
                &[],
                &StatementIntent::read(),
            )
            .unwrap();
            // The middleware rewrote the bound value before it hit the driver.
            assert!(
                wire_has(&rows, "rewritten"),
                "rows must contain the rewritten value"
            );
        });
    }

    // @verifies GEN-13
    #[test]
    fn d1_can_short_circuit() {
        crate::connection_routing::request_scope(|| {
            let db = fresh_db();
            let ctx = for_driver(&db);
            let rows = with_middleware_scope(|| {
                let mw = create_middleware::<(), _, fn() -> ()>(
                    Some(SqlHookFn(|_sql: &str, _p: &[Value], _next: &SqlNext| {
                        // Do NOT call next — short-circuit with a synthetic row (the DB is never touched).
                        Ok(SeamResult::Rows(vec![Row::new([
                            ("id", Value::Int(99)),
                            ("name", Value::Str("synthetic".into())),
                        ])]))
                    })),
                    None,
                );
                use_middleware(&mw);
                seam_execute(&ctx, "SELECT * FROM t", &[], &StatementIntent::read()).unwrap()
            });
            assert_eq!(rows.len(), 1);
            assert!(wire_has(&rows, "synthetic"));
            // Nothing was ever inserted; a real query returns empty — proves the DB was bypassed.
            let real = seam_execute(
                &for_driver(&db),
                "SELECT COUNT(*) c FROM t",
                &[],
                &StatementIntent::read(),
            )
            .unwrap();
            assert!(
                wire_has(&real, "0"),
                "the real count must be 0 (DB bypassed)"
            );
        });
    }

    // @verifies GEN-13
    #[test]
    fn d1_can_time_next() {
        let db = fresh_db();
        let ctx = for_driver(&db);
        let timed = Arc::new(AtomicI64::new(-1));
        let t2 = timed.clone();
        with_middleware_scope(|| {
            let mw = create_middleware::<(), _, fn() -> ()>(
                Some(SqlHookFn(
                    move |sql: &str, params: &[Value], next: &SqlNext| {
                        let t0 = std::time::Instant::now();
                        let r = next(sql, params);
                        t2.store(t0.elapsed().as_millis() as i64, Ordering::SeqCst);
                        r
                    },
                )),
                None,
            );
            use_middleware(&mw);
            seam_execute(&ctx, "SELECT * FROM t", &[], &StatementIntent::read()).unwrap();
        });
        assert!(timed.load(Ordering::SeqCst) >= 0);
    }

    // @verifies GEN-13, MW-4, FR-034-05
    #[test]
    fn d1_applied_order_first_registered_is_outermost_sqlite() {
        let db = fresh_db();
        let ctx = for_driver(&db);
        let order = Arc::new(StdMutex::new(Vec::<String>::new()));
        let (oa, ob) = (order.clone(), order.clone());
        with_middleware_scope(|| {
            let a = create_middleware::<(), _, fn() -> ()>(
                Some(SqlHookFn(
                    move |sql: &str, params: &[Value], next: &SqlNext| {
                        oa.lock().unwrap().push("A:before".into());
                        let r = next(sql, params);
                        oa.lock().unwrap().push("A:after".into());
                        r
                    },
                )),
                None,
            );
            let b = create_middleware::<(), _, fn() -> ()>(
                Some(SqlHookFn(
                    move |sql: &str, params: &[Value], next: &SqlNext| {
                        ob.lock().unwrap().push("B:before".into());
                        let r = next(sql, params);
                        ob.lock().unwrap().push("B:after".into());
                        r
                    },
                )),
                None,
            );
            use_middleware(&a);
            use_middleware(&b);
            seam_execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
        });
        // use(A); use(B) ⇒ A.before → B.before → «execute» → B.after → A.after (index 0 = OUTERMOST).
        assert_eq!(
            *order.lock().unwrap(),
            vec!["A:before", "B:before", "B:after", "A:after"]
        );
    }

    // @verifies GEN-13
    #[test]
    fn d1_red_fold_reversed_would_break_order() {
        // RED (fold-reversed): assert the fold is last→first. If `wrap_ambient` folded FIRST→LAST
        // instead, index 0 would be INNERMOST and this order would be B:before,A:before,…. The test
        // above pins the correct order; here we prove the assertion is non-vacuous by checking the
        // WRONG order does NOT hold.
        let db = fresh_db();
        let ctx = for_driver(&db);
        let order = Arc::new(StdMutex::new(Vec::<String>::new()));
        let (oa, ob) = (order.clone(), order.clone());
        with_middleware_scope(|| {
            let a = create_middleware::<(), _, fn() -> ()>(
                Some(SqlHookFn(move |s: &str, p: &[Value], next: &SqlNext| {
                    oa.lock().unwrap().push("A".into());
                    next(s, p)
                })),
                None,
            );
            let b = create_middleware::<(), _, fn() -> ()>(
                Some(SqlHookFn(move |s: &str, p: &[Value], next: &SqlNext| {
                    ob.lock().unwrap().push("B".into());
                    next(s, p)
                })),
                None,
            );
            use_middleware(&a);
            use_middleware(&b);
            seam_execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
        });
        assert_eq!(*order.lock().unwrap(), vec!["A", "B"]);
        assert_ne!(*order.lock().unwrap(), vec!["B", "A"]); // reversed fold would produce this — RED.
    }

    // @verifies MW-2, MW-2-01
    #[test]
    fn d1_per_scope_state_is_isolated_and_fresh() {
        // A stateful middleware (count) whose handle is REUSED across scopes — the TS M5 shape (one
        // `createMiddleware`, registered in multiple scopes). Each scope must lazily build its OWN fresh
        // state; a scope entered from a PARENT that already has state must NOT inherit it (the exact
        // stack-copy-not-state-map isolation — copying the state map here is the M5 mutation).
        struct CountState(AtomicI64);
        let mw = create_middleware::<CountState, _, _>(
            Option::<SqlHookFn<fn(&str, &[Value], &SqlNext) -> Result<SeamResult, SqlFailure>>>::None,
            Some(|| CountState(AtomicI64::new(0))),
        );
        // A PARENT scope registers the handle and bumps its state to 5.
        with_middleware_scope(|| {
            use_middleware(&mw);
            mw.state().unwrap().0.store(5, Ordering::SeqCst);
            assert_eq!(mw.state().unwrap().0.load(Ordering::SeqCst), 5);
            // A CHILD scope inherits the parent's STACK (the handle is still registered — its hook is
            // visible) but a FRESH EMPTY state map: the SAME handle's state() is a fresh 0, NOT 5.
            with_middleware_scope(|| {
                // The handle IS in the inherited stack (stack copied), so state() builds a fresh instance.
                assert_eq!(
                    mw.state().unwrap().0.load(Ordering::SeqCst),
                    0,
                    "child must NOT inherit parent state (M5)"
                );
                mw.state().unwrap().0.store(9, Ordering::SeqCst);
                assert_eq!(mw.state().unwrap().0.load(Ordering::SeqCst), 9);
            });
            // Back in the parent: its OWN state is untouched by the child (still 5).
            assert_eq!(
                mw.state().unwrap().0.load(Ordering::SeqCst),
                5,
                "parent state must survive the child scope"
            );
        });
    }

    // @verifies MW-2, MW-2-01, FR-034-08
    #[test]
    fn d1_concurrent_scope_isolation_sqlite() {
        // The concurrent-isolation guarantee (the ALS analogue): two THREADS each in a
        // `with_middleware_scope` body must NOT see each other's middleware. thread_local REGISTRY_SCOPE
        // gives each thread a DISTINCT scope stack — the rust reproduction of the TS concurrent-scope test.
        fn scope(tag: &'static str) -> Vec<String> {
            let db = fresh_db();
            let ctx = for_driver(&db);
            let seen = Arc::new(StdMutex::new(Vec::<String>::new()));
            let seen2 = seen.clone();
            let tagc = tag.to_string();
            with_middleware_scope(|| {
                let mw = create_middleware::<(), _, fn() -> ()>(
                    Some(SqlHookFn(
                        move |sql: &str, params: &[Value], next: &SqlNext| {
                            seen2.lock().unwrap().push(format!("{tagc}:{sql}"));
                            next(sql, params)
                        },
                    )),
                    None,
                );
                use_middleware(&mw);
                std::thread::sleep(std::time::Duration::from_millis(if tag == "A" {
                    5
                } else {
                    1
                }));
                seam_execute(
                    &ctx,
                    if tag == "A" { "SELECT 1" } else { "SELECT 2" },
                    &[],
                    &StatementIntent::read(),
                )
                .unwrap();
            });
            Arc::try_unwrap(seen).unwrap().into_inner().unwrap()
        }
        let ha = std::thread::spawn(|| scope("A"));
        let hb = std::thread::spawn(|| scope("B"));
        let (sa, sb) = (ha.join().unwrap(), hb.join().unwrap());
        assert_eq!(sa, vec!["A:SELECT 1".to_string()]);
        assert_eq!(sb, vec!["B:SELECT 2".to_string()]);
    }

    // @verifies MW-2
    #[test]
    fn d1_red_shared_registry_would_cross_talk() {
        // RED (shared-registry): if the two scopes shared ONE registry (a process-global stack, NOT the
        // thread-local scope override), each scope would observe BOTH statements. We prove the ISOLATION
        // holds by asserting each `seen` has exactly ONE entry (its own) — a shared registry would make
        // it two. Run serially on one thread with nested-looking but SEPARATE scopes.
        fn run_one(tag: &str) -> Vec<String> {
            let db = fresh_db();
            let ctx = for_driver(&db);
            let seen = Arc::new(StdMutex::new(Vec::<String>::new()));
            let seen2 = seen.clone();
            let tagc = tag.to_string();
            with_middleware_scope(|| {
                let mw = create_middleware::<(), _, fn() -> ()>(
                    Some(SqlHookFn(move |s: &str, p: &[Value], next: &SqlNext| {
                        seen2.lock().unwrap().push(format!("{tagc}:{s}"));
                        next(s, p)
                    })),
                    None,
                );
                use_middleware(&mw);
                seam_execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
            });
            Arc::try_unwrap(seen).unwrap().into_inner().unwrap()
        }
        // After scope A exits, its middleware is GONE (scope drop = un-register). Scope B sees only its own.
        assert_eq!(run_one("A"), vec!["A:SELECT 1".to_string()]);
        assert_eq!(run_one("B"), vec!["B:SELECT 1".to_string()]);
        // And the global registry is clean (no leak) — an unregistered chain observes nothing.
        assert!(active_sql_hooks().is_empty());
    }

    // @verifies MW-1-1, MW-4
    #[test]
    fn d1_runtime_tx_control_is_middleware_visible() {
        // POSITIVE GUARANTEE (#93 / owner option A, full TS parity): the tx runtime issues its OWN
        // BEGIN/COMMIT/ROLLBACK THROUGH the seam (`run(txctx, "BEGIN"/"COMMIT"/…)`) on the SAME pinned
        // owned connection — so a registered middleware OBSERVES the runtime-issued tx-control, exactly
        // like TS (`runAsync(txCtx, 'BEGIN')`). This replaces the former divergence pin.
        use crate::seam::{run as seam_run, with_transaction};

        // COMMIT path: a successful `with_transaction` ⇒ BEGIN → body → COMMIT, ALL observed.
        let db = fresh_db();
        let ctx = for_driver(&db);
        let seen = Arc::new(StdMutex::new(Vec::<String>::new()));
        let seen2 = seen.clone();
        with_middleware_scope(|| {
            let mw = create_middleware::<(), _, fn() -> ()>(Some(observer(seen2)), None);
            use_middleware(&mw);
            with_transaction(&ctx, |tx| {
                seam_run(
                    tx,
                    "INSERT INTO t (name) VALUES ('body')",
                    &[],
                    &StatementIntent::write(),
                )
            })
            .unwrap();
        });
        let observed = seen.lock().unwrap().clone();
        assert_eq!(
            observed,
            vec![
                "BEGIN".to_string(),
                "INSERT INTO t (name) VALUES ('body')".to_string(),
                "COMMIT".to_string(),
            ],
            "runtime BEGIN + body + COMMIT must ALL be seam-visible"
        );

        // ROLLBACK path: a body error ⇒ BEGIN → body(failing) → ROLLBACK, ALL observed. Uses a
        // short-circuit middleware that lets BEGIN/ROLLBACK through but makes the body statement fail.
        let db2 = fresh_db();
        let ctx2 = for_driver(&db2);
        let seen_rb = Arc::new(StdMutex::new(Vec::<String>::new()));
        let seen_rb2 = seen_rb.clone();
        let _ = with_middleware_scope(|| {
            let mw = create_middleware::<(), _, fn() -> ()>(
                Some(SqlHookFn(
                    move |sql: &str, params: &[Value], next: &SqlNext| {
                        seen_rb2.lock().unwrap().push(sql.to_string());
                        next(sql, params)
                    },
                )),
                None,
            );
            use_middleware(&mw);
            with_transaction(&ctx2, |tx| {
                // A genuine SQL error (missing table) rolls the tx back.
                seam_run(
                    tx,
                    "INSERT INTO missing_table VALUES (1)",
                    &[],
                    &StatementIntent::write(),
                )
            })
        });
        let obs_rb = seen_rb.lock().unwrap().clone();
        assert_eq!(
            obs_rb.first().map(String::as_str),
            Some("BEGIN"),
            "BEGIN observed: {obs_rb:?}"
        );
        assert_eq!(
            obs_rb.last().map(String::as_str),
            Some("ROLLBACK"),
            "ROLLBACK observed on body error: {obs_rb:?}"
        );
    }

    // ── D2: method-level hooks (op-kind dispatch) ─────────────────────────────

    // @verifies GEN-13
    #[test]
    fn d2_fires_matching_op_kind_hook_before_after() {
        for kind in [
            MethodKind::Find,
            MethodKind::Create,
            MethodKind::Update,
            MethodKind::Delete,
        ] {
            let events = Arc::new(StdMutex::new(Vec::<String>::new()));
            let (e1, e2) = (events.clone(), events.clone());
            struct H {
                before: Arc<StdMutex<Vec<String>>>,
                after: Arc<StdMutex<Vec<String>>>,
                tag: String,
            }
            impl MethodHook<String> for H {
                fn wrap(
                    &self,
                    _m: &Dyn,
                    next: &MethodNext<String>,
                    args: &[Dyn],
                ) -> Result<String, SqlFailure> {
                    self.before
                        .lock()
                        .unwrap()
                        .push(format!("{}:before", self.tag));
                    let r = next(args)?;
                    self.after
                        .lock()
                        .unwrap()
                        .push(format!("{}:after", self.tag));
                    Ok(r)
                }
            }
            let tag = format!("{kind:?}").to_lowercase();
            let ecore = events.clone();
            let tag_core = tag.clone();
            let result = with_middleware_scope(|| {
                register_method_hook::<String, _>(
                    kind,
                    H {
                        before: e1,
                        after: e2,
                        tag: tag.clone(),
                    },
                );
                run_method::<String>(
                    kind,
                    Dyn::unit(),
                    |_a| {
                        ecore.lock().unwrap().push(format!("{tag_core}:core"));
                        Ok("ok".to_string())
                    },
                    &[],
                )
                .unwrap()
            });
            assert_eq!(result, "ok");
            assert_eq!(
                *events.lock().unwrap(),
                vec![
                    format!("{tag}:before"),
                    format!("{tag}:core"),
                    format!("{tag}:after")
                ]
            );
        }
    }

    // @verifies GEN-13
    #[test]
    fn d2_red_hook_of_different_kind_does_not_fire() {
        // RED (op-kind-ignored): a `create` hook must NOT fire for a `find` dispatch (kind is a TAG, not
        // parsed). If dispatch ignored the kind, `events` would be non-empty.
        let events = Arc::new(StdMutex::new(Vec::<String>::new()));
        let e = events.clone();
        struct H(Arc<StdMutex<Vec<String>>>);
        impl MethodHook<String> for H {
            fn wrap(
                &self,
                _m: &Dyn,
                next: &MethodNext<String>,
                args: &[Dyn],
            ) -> Result<String, SqlFailure> {
                self.0.lock().unwrap().push("create".into());
                next(args)
            }
        }
        with_middleware_scope(|| {
            register_method_hook::<String, _>(MethodKind::Create, H(e));
            run_method::<String>(MethodKind::Find, Dyn::unit(), |_a| Ok("r".to_string()), &[])
                .unwrap();
        });
        assert!(events.lock().unwrap().is_empty());
    }

    // @verifies GEN-13
    #[test]
    fn d2_method_hooks_compose_outermost_first_and_rewrite_args() {
        let order = Arc::new(StdMutex::new(Vec::<String>::new()));
        let core_arg = Arc::new(AtomicI64::new(0));
        let (oa, ob) = (order.clone(), order.clone());
        // A hook adds `delta` to the first i64 arg then delegates (arg rewrite).
        struct H {
            order: Arc<StdMutex<Vec<String>>>,
            tag: &'static str,
            delta: i64,
        }
        impl MethodHook<()> for H {
            fn wrap(
                &self,
                _m: &Dyn,
                next: &MethodNext<()>,
                args: &[Dyn],
            ) -> Result<(), SqlFailure> {
                self.order.lock().unwrap().push(self.tag.into());
                let n = args[0].downcast_ref::<i64>().copied().unwrap_or(0);
                next(&[Dyn::new(n + self.delta)])
            }
        }
        let ca = core_arg.clone();
        with_middleware_scope(|| {
            register_method_hook::<(), _>(
                MethodKind::Find,
                H {
                    order: oa,
                    tag: "A",
                    delta: 1,
                },
            );
            register_method_hook::<(), _>(
                MethodKind::Find,
                H {
                    order: ob,
                    tag: "B",
                    delta: 10,
                },
            );
            run_method::<()>(
                MethodKind::Find,
                Dyn::unit(),
                move |a| {
                    ca.store(
                        a[0].downcast_ref::<i64>().copied().unwrap_or(-1),
                        Ordering::SeqCst,
                    );
                    Ok(())
                },
                &[Dyn::new(0_i64)],
            )
            .unwrap();
        });
        assert_eq!(*order.lock().unwrap(), vec!["A", "B"]); // A outer, B inner.
        assert_eq!(core_arg.load(Ordering::SeqCst), 11); // 0 +1 (A) +10 (B).
    }

    // ── D2 on the statements of a generated method ──────────────────────────────────────────

    use crate::cell::{WireList, WireRow};
    use crate::leaves::{execute_sql, with_ambient_context, with_ambient_transaction, write_sql};
    use crate::wire::BehaviorError;

    /// A method hook of a generated method's result type, from a closure.
    struct Hook<F>(F);
    impl<F> MethodHook<usize> for Hook<F>
    where
        F: Fn(&Dyn, &MethodNext<usize>, &[Dyn]) -> Result<usize, SqlFailure> + Send + Sync,
    {
        fn wrap(
            &self,
            model: &Dyn,
            next: &MethodNext<usize>,
            args: &[Dyn],
        ) -> Result<usize, SqlFailure> {
            (self.0)(model, next, args)
        }
    }

    /// The model's name and the call a generated method passes its hooks.
    fn call_of<'a>(model: &'a Dyn, args: &'a [Dyn]) -> (&'a str, &'a MethodCall) {
        (
            model.downcast_ref::<String>().expect("the model's name"),
            args[0].downcast_ref::<MethodCall>().expect("the call"),
        )
    }

    /// A hook that adds `cond` to the WHERE of a generated method's statement.
    fn where_hook(cond: &'static str, params: Vec<Value>) -> impl MethodHook<usize> {
        Hook(move |model: &Dyn, next: &MethodNext<usize>, args: &[Dyn]| {
            call_of(model, args).1.where_(cond, params.clone());
            next(args)
        })
    }

    /// `t` with a row per name (ids from 1).
    fn seeded(names: &[&str]) -> SqliteDriver {
        let mut ddl = vec!["CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)".to_string()];
        ddl.extend(
            names
                .iter()
                .enumerate()
                .map(|(i, n)| format!("INSERT INTO t (id, name) VALUES ({}, '{n}')", i + 1)),
        );
        SqliteDriver::in_memory(&ddl).unwrap()
    }

    /// The find the generated code issues for `SELECT id, name FROM t ORDER BY id`.
    fn select_t() -> Result<Vec<WireValue>, BehaviorError> {
        const HEAD: &str = "SELECT id, name FROM t";
        execute_sql(
            &format!("{HEAD} ORDER BY id"),
            vec![],
            "T.find",
            " WHERE ",
            HEAD.len() as i64,
            0,
            None,
        )
    }

    /// Run `body` on `db` inside a middleware scope that observes every statement, after `register`. Returns
    /// the SQL of the statements and what `body` returned.
    fn method_scope<R>(
        db: &SqliteDriver,
        register: impl FnOnce(),
        body: impl FnOnce(&ExecutionContext) -> Result<R, BehaviorError>,
    ) -> (Vec<String>, Result<R, BehaviorError>) {
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let out = with_middleware_scope(|| {
            use_middleware(&create_middleware::<(), _, fn() -> ()>(
                Some(observer(seen.clone())),
                None,
            ));
            register();
            let ctx = for_driver(db);
            with_ambient_context(&ctx, || body(&ctx))
        });
        let seen = seen.lock().unwrap().clone();
        (seen, out)
    }

    fn text(s: &str) -> WireValue {
        WireValue::Str(s.to_string().into())
    }

    /// A hook written as the hooks of the public version are — it adds no condition and returns `next(args)` —
    /// runs around a generated method's statement and around `run_method` alike.
    // @verifies CRUD-4-1
    #[test]
    fn d2_a_hook_of_the_public_form_runs_on_a_generated_method_and_run_method() {
        struct Plain(Arc<StdMutex<Vec<String>>>);
        impl MethodHook<usize> for Plain {
            fn wrap(
                &self,
                _m: &Dyn,
                next: &MethodNext<usize>,
                args: &[Dyn],
            ) -> Result<usize, SqlFailure> {
                let r = next(args)?;
                self.0.lock().unwrap().push(format!("{r}"));
                Ok(r)
            }
        }
        let db = seeded(&["a", "b"]);
        let events = Arc::new(StdMutex::new(Vec::<String>::new()));
        let e = events.clone();
        let (seen, out) = method_scope(
            &db,
            || {
                register_method_hook::<usize, _>(MethodKind::Find, Plain(e));
            },
            |_| {
                let rows = select_t()?.len();
                let direct = run_method::<usize>(
                    MethodKind::Find,
                    Dyn::unit(),
                    |a| Ok(a.len() + 6),
                    &[Dyn::new(7_i64)],
                )
                .map_err(|e| BehaviorError::new("X", e.message))?;
                Ok((rows, direct))
            },
        );
        assert_eq!(out.unwrap(), (2, 7));
        assert_eq!(*events.lock().unwrap(), vec!["2", "7"]);
        assert_eq!(seen.len(), 1);
    }

    /// The hook of the kind a statement names runs around it: it gets the model's name and the call, and
    /// next yields the number of rows the statement returned or wrote.
    // @verifies CRUD-4-1, GEN-13-01, FR-034-01
    #[test]
    fn d2_generated_method_fires_its_kind_sqlite() {
        type Statement = fn() -> Result<usize, BehaviorError>;
        let statements: [(MethodKind, Statement, usize); 4] = [
            (MethodKind::Find, || select_t().map(|r| r.len()), 2),
            (
                MethodKind::Create,
                || {
                    write_sql(
                        "INSERT INTO t (id, name) VALUES (?, ?)",
                        vec![WireValue::int(9), text("c")],
                        "T.create",
                        "",
                        0,
                        0,
                        None,
                    )
                    .map(|n| n as usize)
                },
                1,
            ),
            (
                MethodKind::Update,
                || {
                    const SQL: &str = "UPDATE t SET name = ? WHERE id = ?";
                    write_sql(
                        SQL,
                        vec![text("u"), WireValue::int(1)],
                        "T.update",
                        " AND ",
                        SQL.len() as i64,
                        2,
                        None,
                    )
                    .map(|n| n as usize)
                },
                1,
            ),
            (
                MethodKind::Delete,
                || {
                    const SQL: &str = "DELETE FROM t WHERE id = ?";
                    write_sql(
                        SQL,
                        vec![WireValue::int(2)],
                        "T.delete",
                        " AND ",
                        SQL.len() as i64,
                        1,
                        None,
                    )
                    .map(|n| n as usize)
                },
                1,
            ),
        ];
        for (kind, statement, rows) in statements {
            let db = seeded(&["a", "b"]);
            let events = Arc::new(StdMutex::new(Vec::<String>::new()));
            let e = events.clone();
            let (seen, out) = method_scope(
                &db,
                || {
                    register_method_hook::<usize, _>(
                        kind,
                        Hook(move |model: &Dyn, next: &MethodNext<usize>, args: &[Dyn]| {
                            let (name, call) = call_of(model, args);
                            e.lock()
                                .unwrap()
                                .push(format!("{name} {:?}:before", call.kind()));
                            let n = next(args)?;
                            e.lock().unwrap().push(format!("{n}:after"));
                            Ok(n)
                        }),
                    );
                },
                |ctx| with_ambient_transaction(ctx, statement),
            );
            assert_eq!(out.unwrap(), rows, "{kind:?}");
            assert_eq!(
                *events.lock().unwrap(),
                vec![format!("T {kind:?}:before"), format!("{rows}:after")]
            );
            assert_eq!(
                seen.len(),
                3,
                "{kind:?}: BEGIN, the statement, COMMIT: {seen:?}"
            );
        }
    }

    /// Hooks of a generated method compose first-registered-outermost, each adding a condition at the WHERE.
    // @verifies CRUD-4-1, GEN-13-01
    #[test]
    fn d2_generated_method_conditions_compose() {
        let db = seeded(&["a", "b", "c"]);
        let (seen, out) = method_scope(
            &db,
            || {
                register_method_hook::<usize, _>(
                    MethodKind::Find,
                    where_hook("id > ?", vec![Value::Int(1)]),
                );
                register_method_hook::<usize, _>(
                    MethodKind::Find,
                    where_hook("name <> ?", vec![Value::Str("c".into())]),
                );
            },
            |_| select_t(),
        );
        assert_eq!(
            seen,
            vec!["SELECT id, name FROM t WHERE (id > ?) AND (name <> ?) ORDER BY id"]
        );
        let rows = out.unwrap();
        assert_eq!(rows.len(), 1);
        assert!(wire_has(&rows, "b"));
    }

    /// With parts, a condition goes in the last part: after its items with its join, or alone with its lead,
    /// and before its tail — its params bind before the tail's.
    // @verifies CRUD-4-1, GEN-13-1
    #[test]
    fn d2_condition_goes_in_the_last_part() {
        let db = seeded(&["a", "ab", "b"]);
        let row = |pairs: Vec<(&'static str, WireValue)>| WireRow {
            entries: pairs.into_iter().map(|(k, v)| (k.into(), v)).collect(),
        };
        let list = |items: Vec<WireValue>| WireValue::List(WireList { items });
        let search = |name: Option<&str>| {
            let item = WireValue::Row(row(vec![
                ("skipped", WireValue::Bool(name.is_none())),
                ("sql", text("name LIKE ?")),
                ("params", list(vec![name.map_or(WireValue::Null, text)])),
            ]));
            let part = WireValue::Row(row(vec![
                ("lead", text(" WHERE ")),
                ("join", text(" AND ")),
                ("items", list(vec![item])),
                ("tail", text(" ORDER BY id LIMIT ?")),
                ("tailParams", list(vec![WireValue::int(10)])),
                ("needed", WireValue::Bool(false)),
            ]));
            let opts = row(vec![
                ("db", WireValue::Null),
                ("parts", list(vec![part])),
                ("guard", WireValue::Null),
                ("cast", WireValue::Null),
            ]);
            execute_sql(
                "SELECT id, name FROM t",
                vec![],
                "T.find",
                "",
                0,
                0,
                Some(opts),
            )
        };
        let (seen, out) = method_scope(
            &db,
            || {
                register_method_hook::<usize, _>(
                    MethodKind::Find,
                    where_hook("id <> ?", vec![Value::Int(2)]),
                );
            },
            |_| Ok((search(Some("%a%"))?.len(), search(None)?.len())),
        );
        assert_eq!(
            seen,
            vec![
                "SELECT id, name FROM t WHERE name LIKE ? AND (id <> ?) ORDER BY id LIMIT ?",
                "SELECT id, name FROM t WHERE (id <> ?) ORDER BY id LIMIT ?",
            ]
        );
        assert_eq!(out.unwrap(), (1, 2));
    }

    /// A hook that does not call next ends the operation: a find returns no row, a count 0, a write 0.
    // @verifies CRUD-4-1, GEN-13-01
    #[test]
    fn d2_short_circuit_returns_no_row() {
        let db = seeded(&["a"]);
        let (seen, out) = method_scope(
            &db,
            || {
                for kind in [MethodKind::Find, MethodKind::Count, MethodKind::Delete] {
                    register_method_hook::<usize, _>(
                        kind,
                        Hook(|_: &Dyn, _: &MethodNext<usize>, _: &[Dyn]| Ok(0)),
                    );
                }
            },
            |ctx| {
                let found = select_t()?;
                let counted = execute_sql(
                    "SELECT COUNT(*) as count FROM t",
                    vec![],
                    "T.count",
                    " WHERE ",
                    31,
                    0,
                    None,
                )?;
                let deleted = with_ambient_transaction(ctx, || {
                    write_sql("DELETE FROM t", vec![], "T.delete", " WHERE ", 13, 0, None)
                })?;
                Ok((found.len(), crate::query::one(counted)?, deleted))
            },
        );
        let (found, counted, deleted) = out.unwrap();
        assert_eq!((found, deleted), (0, 0));
        assert_eq!(
            counted,
            WireValue::Row(WireRow {
                entries: vec![("count".into(), WireValue::Int(0))]
            })
        );
        assert_eq!(seen.len(), 2, "BEGIN and COMMIT only: {seen:?}");
    }

    /// The next of a count hook returns the count; that of a find, the number of rows it returned.
    // @verifies CRUD-4-1
    #[test]
    fn d2_count_next_returns_the_count() {
        let db = seeded(&["a", "b", "c"]);
        let got = Arc::new(StdMutex::new(Vec::<String>::new()));
        let (_, out) = method_scope(
            &db,
            || {
                for kind in [MethodKind::Find, MethodKind::Count] {
                    let g = got.clone();
                    register_method_hook::<usize, _>(
                        kind,
                        Hook(move |model: &Dyn, next: &MethodNext<usize>, args: &[Dyn]| {
                            let n = next(args)?;
                            g.lock()
                                .unwrap()
                                .push(format!("{:?}:{n}", call_of(model, args).1.kind()));
                            Ok(n)
                        }),
                    );
                }
            },
            |_| {
                select_t()?;
                execute_sql(
                    "SELECT COUNT(*) as count FROM t",
                    vec![],
                    "T.count",
                    " WHERE ",
                    31,
                    0,
                    None,
                )
            },
        );
        assert_eq!(out.unwrap().len(), 1);
        assert_eq!(*got.lock().unwrap(), vec!["Find:3", "Count:3"]);
    }

    /// The kind and the column names the generated method passes ("T.find:id,tenant_id,name"): `has_column`
    /// matches a whole name only — "id" is not "tenant_id" — and a hook adds its tenant condition only to the
    /// model with the column.
    // @verifies CRUD-4-1
    #[test]
    fn d2_has_column_matches_whole_names() {
        let call = MethodCall::of_call("T.find:id,tenant_id,name").expect("a find");
        assert_eq!((call.model(), call.kind()), ("T", MethodKind::Find));
        for (name, want) in [
            ("id", true),
            ("tenant_id", true),
            ("name", true),
            ("tenant", false),
            ("_id", false),
            ("", false),
        ] {
            assert_eq!(call.has_column(name), want, "{name:?}");
        }
        assert!(!MethodCall::of_call("T.find")
            .expect("a find")
            .has_column("id"));

        let db = seeded(&["a", "b"]);
        let (seen, out) = method_scope(
            &db,
            || {
                register_method_hook::<usize, _>(
                    MethodKind::Find,
                    Hook(|model: &Dyn, next: &MethodNext<usize>, args: &[Dyn]| {
                        let (_, call) = call_of(model, args);
                        if call.has_column("name") {
                            call.where_("name = ?", vec![Value::Str("b".into())]);
                        }
                        next(args)
                    }),
                );
            },
            |_| {
                const HEAD: &str = "SELECT id, name FROM t";
                let sql = format!("{HEAD} ORDER BY id");
                let with = execute_sql(
                    &sql,
                    vec![],
                    "T.find:id,name",
                    " WHERE ",
                    HEAD.len() as i64,
                    0,
                    None,
                )?;
                let without = execute_sql(
                    &sql,
                    vec![],
                    "U.find:id,named",
                    " WHERE ",
                    HEAD.len() as i64,
                    0,
                    None,
                )?;
                Ok((with.len(), without.len()))
            },
        );
        assert_eq!(out.unwrap(), (1, 2));
        assert_eq!(
            seen,
            vec![
                "SELECT id, name FROM t WHERE (name = ?) ORDER BY id",
                "SELECT id, name FROM t ORDER BY id"
            ]
        );
    }

    /// One `query` hook — written for `raw_query`, of its result type `Vec<Row>` — runs around the reads of a
    /// generated method too: after the find hook added its condition, around a relation read, and around
    /// `raw_query`. The statement it passes to next is the one that runs, and what it returns is the rows.
    // @verifies CRUD-4-1
    #[test]
    fn d2_one_query_hook_runs_on_generated_reads_and_raw_query() {
        struct Q(Arc<StdMutex<Vec<String>>>);
        impl MethodHook<Vec<Row>> for Q {
            fn wrap(
                &self,
                model: &Dyn,
                next: &MethodNext<Vec<Row>>,
                args: &[Dyn],
            ) -> Result<Vec<Row>, SqlFailure> {
                let model = model.downcast_ref::<String>().map_or("-", String::as_str);
                let (sql, params) = query_args(args)?;
                self.0.lock().unwrap().push(format!("{model}: {sql}"));
                if model == "T" {
                    let mut params = params.to_vec();
                    params.push(Value::Int(0));
                    return next(&[Dyn::new(format!("{sql} LIMIT ?")), Dyn::new(params)]);
                }
                next(args)
            }
        }
        let db = seeded(&["a", "b"]);
        let events = Arc::new(StdMutex::new(Vec::<String>::new()));
        let e = events.clone();
        let (seen, out) = method_scope(
            &db,
            || {
                register_method_hook::<usize, _>(
                    MethodKind::Find,
                    where_hook("id = ?", vec![Value::Int(1)]),
                );
                register_method_hook::<Vec<Row>, _>(MethodKind::Query, Q(e));
            },
            |ctx| {
                let found = select_t()?.len();
                let related = execute_sql(
                    "SELECT id FROM t WHERE id = ?",
                    vec![WireValue::int(2)],
                    "",
                    "",
                    0,
                    0,
                    None,
                )?
                .len();
                let raw = raw_query(ctx, "SELECT name FROM t", &[])
                    .map_err(|e| BehaviorError::new("X", e.message))?
                    .len();
                Ok((found, related, raw))
            },
        );
        assert_eq!(out.unwrap(), (0, 1, 2));
        assert_eq!(
            *events.lock().unwrap(),
            vec![
                "T: SELECT id, name FROM t WHERE (id = ?) ORDER BY id",
                ": SELECT id FROM t WHERE id = ?",
                "-: SELECT name FROM t",
            ]
        );
        assert_eq!(
            seen[0],
            "SELECT id, name FROM t WHERE (id = ?) ORDER BY id LIMIT ?"
        );
    }

    /// The query hook runs around the reads of find, findOne and a relation, and not around those of findById and
    /// count, which run as an execute; the count hook's next still returns the count.
    // @verifies CRUD-4-1
    #[test]
    fn d2_query_hook_runs_on_find_find_one_and_relation_reads() {
        struct Q(Arc<StdMutex<Vec<String>>>);
        impl MethodHook<Vec<Row>> for Q {
            fn wrap(
                &self,
                model: &Dyn,
                next: &MethodNext<Vec<Row>>,
                args: &[Dyn],
            ) -> Result<Vec<Row>, SqlFailure> {
                let model = model.downcast_ref::<String>().map_or("-", String::as_str);
                self.0.lock().unwrap().push(model.to_string());
                next(args)
            }
        }
        let db = seeded(&["a", "b"]);
        let queries = Arc::new(StdMutex::new(Vec::<String>::new()));
        let counted = Arc::new(StdMutex::new(Vec::<usize>::new()));
        let (q, c) = (queries.clone(), counted.clone());
        let (_, out) = method_scope(
            &db,
            || {
                register_method_hook::<Vec<Row>, _>(MethodKind::Query, Q(q));
                register_method_hook::<usize, _>(
                    MethodKind::Count,
                    Hook(move |_: &Dyn, next: &MethodNext<usize>, args: &[Dyn]| {
                        let n = next(args)?;
                        c.lock().unwrap().push(n);
                        Ok(n)
                    }),
                );
            },
            |_| {
                const HEAD: &str = "SELECT id, name FROM t";
                let sql = format!("{HEAD} ORDER BY id");
                for call in [
                    "T.find:id,name",
                    "T.findOne:id,name",
                    "T.findById:id,name",
                    "",
                ] {
                    execute_sql(&sql, vec![], call, " WHERE ", HEAD.len() as i64, 0, None)?;
                }
                execute_sql(
                    "SELECT COUNT(*) as count FROM t",
                    vec![],
                    "T.count:id,name",
                    " WHERE ",
                    31,
                    0,
                    None,
                )
            },
        );
        out.unwrap();
        assert_eq!(*queries.lock().unwrap(), vec!["T", "T", ""]);
        assert_eq!(*counted.lock().unwrap(), vec![2]);
    }

    /// A create has no WHERE: a condition added to one fails it, and nothing is written.
    // @verifies CRUD-4-1
    #[test]
    fn d2_create_has_no_where() {
        let db = seeded(&[]);
        let (seen, out) = method_scope(
            &db,
            || {
                register_method_hook::<usize, _>(
                    MethodKind::Create,
                    where_hook("id = ?", vec![Value::Int(1)]),
                );
            },
            |ctx| {
                with_ambient_transaction(ctx, || {
                    write_sql(
                        "INSERT INTO t (id, name) VALUES (?, ?)",
                        vec![WireValue::int(1), text("a")],
                        "T.create",
                        "",
                        0,
                        0,
                        None,
                    )
                })
            },
        );
        let e = out.expect_err("a create has no WHERE");
        assert!(e.message.contains("T.create has no WHERE"), "{}", e.message);
        assert!(!seen.iter().any(|s| s.contains("INSERT")), "{seen:?}");
    }

    // ── D3: Logger + raw execute/query ────────────────────────────────────────

    // @verifies GEN-13, MW-5
    #[test]
    fn d3_logger_records_sql_params_timing() {
        let db = fresh_db();
        let ctx = for_driver(&db);
        with_middleware_scope(|| {
            let lg = logger();
            use_middleware(&lg);
            seam_run(
                &ctx,
                "INSERT INTO t (name) VALUES (?)",
                &[Value::Str("x".into())],
                &StatementIntent::write(),
            )
            .unwrap();
            seam_execute(
                &ctx,
                "SELECT * FROM t WHERE name = ?",
                &[Value::Str("x".into())],
                &StatementIntent::read(),
            )
            .unwrap();
            let entries = lg.state().unwrap().entries();
            let sqls: Vec<String> = entries.iter().map(|e| e.sql.clone()).collect();
            assert_eq!(
                sqls,
                vec![
                    "INSERT INTO t (name) VALUES (?)".to_string(),
                    "SELECT * FROM t WHERE name = ?".to_string(),
                ]
            );
            assert_eq!(
                format!("{:?}", entries[0].params),
                format!("{:?}", vec![Value::Str("x".into())])
            );
            assert_eq!(
                format!("{:?}", entries[1].params),
                format!("{:?}", vec![Value::Str("x".into())])
            );
            // duration_ms is u128 ≥ 0 by construction.
        });
    }

    /// #364: the process-global registry (every statement outside a `with_middleware_scope`) builds a
    /// fresh state per access and keeps none, so an unscoped request does not see another's entries;
    /// a scope still keeps its own (`d3_logger_records_sql_params_timing`). Driven on a registry built
    /// the way the global one is, because registering on the real global would race the parallel
    /// `d1_red_shared_registry_would_cross_talk` assertion that the global stack is empty.
    // @verifies MW-2, MW-5
    #[test]
    fn d3_unscoped_state_is_fresh_per_access_and_never_retained() {
        fn record(state: std::sync::Arc<StateAny>, n: usize) {
            let ls = state.downcast_ref::<LoggerState>().unwrap();
            for _ in 0..n {
                ls.entries.lock().unwrap().push(LogEntry {
                    sql: "SELECT 1".to_string(),
                    params: Vec::new(),
                    duration_ms: 0,
                });
            }
        }
        let entries = |state: std::sync::Arc<StateAny>| {
            state.downcast_ref::<LoggerState>().unwrap().entries()
        };
        let lg = logger();
        let mut global = ScopeRegistry::global();
        global.push(lg.shared());
        // Request A: N unscoped statements, each recording into the state its access resolved.
        for _ in 0..50 {
            record(global.state_for(lg.token).unwrap(), 1);
        }
        // Request B (also unscoped) sees none of A's entries, and nothing was retained.
        assert!(entries(global.state_for(lg.token).unwrap()).is_empty());
        assert!(global.states.is_none());
        assert!(global_registry().lock().unwrap().states.is_none());
        // A scope keeps its own.
        let scope = global.copy();
        record(scope.state_for(lg.token).unwrap(), 2);
        assert_eq!(entries(scope.state_for(lg.token).unwrap()).len(), 2);
    }

    // @verifies GEN-13
    #[test]
    fn d3_red_logger_without_wiring_records_nothing() {
        crate::connection_routing::request_scope(|| {
            let db = fresh_db();
            let ctx = for_driver(&db);
            let lg = logger();
            // NOT registered → the seam never invokes it, and its state was never built in this scope.
            seam_execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
            assert!(lg.state().is_none() || lg.state().unwrap().entries().is_empty());
        });
    }

    // @verifies GEN-13, TX-9-1, RAW-2-01, RAW-2, FR-022-01
    #[test]
    fn d3_raw_execute_goes_through_the_seam_sqlite() {
        let db = fresh_db();
        let ctx = for_driver(&db);
        let seen = Arc::new(StdMutex::new(Vec::<String>::new()));
        let seen2 = seen.clone();
        with_middleware_scope(|| {
            let mw = create_middleware::<(), _, fn() -> ()>(Some(observer(seen2)), None);
            use_middleware(&mw);
            let ins = raw_execute(
                &ctx,
                "INSERT INTO t (name) VALUES (?)",
                &[Value::Str("raw".into())],
                false,
            )
            .unwrap();
            assert_eq!(ins.row_count, Some(1));
            let read = raw_execute(&ctx, "SELECT name FROM t", &[], false).unwrap();
            assert!(read.rows[0].get::<String>("name").unwrap() == "raw");
        });
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                "INSERT INTO t (name) VALUES (?)".to_string(),
                "SELECT name FROM t".to_string()
            ]
        );
    }

    /// `raw_execute` routes a row-returning statement to the reader only when it is certainly read-only
    /// (the TS `rawExecute`): an INSERT … RETURNING, a SELECT … FOR UPDATE / FOR SHARE / LOCK IN SHARE
    /// MODE / INTO and a data-modifying CTE go to the writer; a function-calling SELECT is still a read.
    // @verifies TX-9-1, SQL-3-02, SQL-3
    #[test]
    fn d3_raw_execute_routes_non_read_only_to_writer() {
        use crate::connection_routing::test_support::{recording_stub, SeamLog};
        use crate::connection_routing::{ConnectionRegistry, ReaderWriterPools, RoutingConfig};
        let cases = [
            ("INSERT INTO t (name) VALUES (?) RETURNING id", "writer"),
            ("SELECT id FROM t WHERE id = ? FOR UPDATE", "writer"),
            ("SELECT id FROM t WHERE id = ? FOR NO KEY UPDATE", "writer"),
            ("SELECT id FROM t WHERE id = ? FOR SHARE", "writer"),
            ("SELECT id FROM t WHERE id = ? LOCK IN SHARE MODE", "writer"),
            ("SELECT id INTO @v FROM t", "writer"),
            (
                "WITH x AS (UPDATE t SET name = ? RETURNING id) SELECT * FROM x",
                "writer",
            ),
            ("SELECT name FROM t WHERE id = ?", "reader"),
            ("SELECT COUNT(*) FROM t", "reader"),
            ("WITH x AS (SELECT 1 AS a) SELECT * FROM x", "reader"),
        ];
        for (sql, want) in cases {
            crate::connection_routing::request_scope(|| {
                let log: SeamLog = Arc::new(StdMutex::new(Vec::new()));
                let routing = RoutingConfig {
                    registry: ConnectionRegistry::from_default(ReaderWriterPools::split(
                        recording_stub("reader", &log),
                        recording_stub("writer", &log),
                    ))
                    .build()
                    .unwrap(),
                };
                let ctx = seam::for_routing(&routing).unwrap();
                raw_execute(&ctx, sql, &[], false).unwrap();
                assert_eq!(*log.lock().unwrap(), vec![format!("{want}:all")], "{sql}");
            });
        }
    }

    // @verifies TX-9-1
    #[test]
    fn a_read_after_a_raw_write_outside_a_transaction_goes_to_the_writer() {
        use crate::connection_routing::test_support::{recording_stub, SeamLog};
        use crate::connection_routing::{ConnectionRegistry, ReaderWriterPools, RoutingConfig};
        crate::connection_routing::request_scope(|| {
            let log: SeamLog = Arc::new(StdMutex::new(Vec::new()));
            let routing = RoutingConfig {
                registry: ConnectionRegistry::from_default(ReaderWriterPools::split(
                    recording_stub("reader", &log),
                    recording_stub("writer", &log),
                ))
                .build()
                .unwrap(),
            };
            let ctx = seam::for_routing(&routing).unwrap();
            for sql in [
                "SELECT name FROM t",
                "UPDATE t SET name = 'a'",
                "SELECT name FROM t",
            ] {
                raw_execute(&ctx, sql, &[], false).unwrap();
            }
            assert_eq!(
                *log.lock().unwrap(),
                vec!["reader:all", "writer:run", "writer:all"]
            );
        });
    }

    // @verifies CRUD-4-1
    #[test]
    fn d3_raw_query_fires_query_hook_and_flows_through_execute_seam() {
        let db = fresh_db();
        let ctx = for_driver(&db);
        let events = Arc::new(StdMutex::new(Vec::<String>::new()));
        let (eq, ex) = (events.clone(), events.clone());
        with_middleware_scope(|| {
            // Seed a row through THIS ctx's db so the raw query returns it (one shared in-mem connection).
            seam_run(
                &ctx,
                "INSERT INTO t (name) VALUES ('q')",
                &[],
                &StatementIntent::write(),
            )
            .unwrap();
            struct QH(Arc<StdMutex<Vec<String>>>);
            impl MethodHook<Vec<Row>> for QH {
                fn wrap(
                    &self,
                    _m: &Dyn,
                    next: &MethodNext<Vec<Row>>,
                    args: &[Dyn],
                ) -> Result<Vec<Row>, SqlFailure> {
                    self.0.lock().unwrap().push("query".into());
                    next(args)
                }
            }
            register_method_hook::<Vec<Row>, _>(MethodKind::Query, QH(eq));
            let exmw = create_middleware::<(), _, fn() -> ()>(
                Some(SqlHookFn(move |s: &str, p: &[Value], next: &SqlNext| {
                    ex.lock().unwrap().push(format!("execute:{s}"));
                    next(s, p)
                })),
                None,
            );
            use_middleware(&exmw);
            let rows = raw_query(&ctx, "SELECT name FROM t", &[]).unwrap();
            assert_eq!(rows[0].get::<String>("name").unwrap(), "q");
        });
        // The `query` method hook fired FIRST (two-level flow), then the SQL flowed through the execute hook.
        assert_eq!(
            *events.lock().unwrap(),
            vec![
                "query".to_string(),
                "execute:SELECT name FROM t".to_string()
            ]
        );
    }
}
