// litedbmodel v2 SCP — the **middleware layer** (Phase D / #94, go).
//
// The Go port of the TS API-reference `src/scp/middleware.ts` (#92), mirroring the rust port (#93).
// It builds ON the Phase A [ExecutionContext] seam (the [middlewareChain] hook Phase A reserved) — it
// does NOT restructure the seam; it makes the reserved hook real. The hook (design §4):
//
//   - **SQL-level execute hook** — `(sql, args, next)`. Wraps EVERY statement that funnels through the
//     central seam ([seamExecute] / [seamRun]), so read, write, tx-control (BEGIN/COMMIT/ROLLBACK), and
//     relation-batch SQL are ALL intercepted. A middleware can observe / rewrite (call `next` with a
//     different sql/args) / time / short-circuit (return without calling `next`). This is the seam's
//     [middlewareChain] folded around the connection-resolve terminal.
//   - **method hook** — `(model, next, args…)`, keyed by the operation KIND ([RunMethod]). A generated
//     method names its kind in each statement ("User.find") and passes its hooks one argument, a
//     [*MethodCall], to add conditions to the WHERE with, to set the values it writes and to replace the rows it gives; a
//     [MethodQuery] hook gets (sql, params) of every
//     read statement after them. A relation read belongs to no operation and fires no kind's hook.
//
// # Registration + APPLIED ORDER (the 5-language contract — v1 DBModel.use parity)
//
// [RegisterMiddleware] appends to an ordered stack (of the CURRENT execution scope) and returns an
// un-register fn. The stack is folded so the FIRST-registered middleware is the OUTERMOST wrapper:
// given register(A); register(B), a statement runs A.before → B.before → «execute» → B.after →
// A.after ([middlewareChain.wrapRead]/wrapWrite) — the fold walks the stack from LAST to FIRST building `next`,
// so index 0 ends up outermost. This ORDER is the normative contract.
//
// # Per-execution-scope isolation (NOT a serializing process global) — design §4
//
// A middleware binds to the EXECUTION SCOPE, so concurrent requests/goroutines never see each other's
// middleware or per-request state. The TS reference uses AsyncLocalStorage; the go port carries the
// scope on a context.Context value ([WithMiddlewareScope]). TWO coupled parts, both scope-local:
//
//   - the REGISTRY (the ordered stack) — [WithMiddlewareScope] seeds a COPY of the visible stack, so
//     app-wide registrations remain in effect but a `register` inside the scope mutates ONLY this
//     scope's copy;
//   - the per-middleware STATE — a scope starts with an EMPTY state map. On scope entry ONLY the stack
//     is copied, NOT the state map, so each scope lazily builds its OWN fresh state instances. This is
//     the concurrency-isolation guarantee: two goroutines in distinct scopes never see each other's
//     per-middleware state (copying the state map would bleed it — the TS M5 failure).
//
// Absent an explicit scope, [RegisterMiddleware] mutates a process-global default registry (the
// app-startup registration path). A registered middleware is resolved at EACH seam wrap (via the
// ctx's Go context, [registryChainFor]), so registration after ctx construction and per-scope
// registries are both honored, and an EMPTY registry ⇒ a byte-identical passthrough.

package litedbmodel_runtime

import (
	"context"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// ── Hook types (design §4) ─────────────────────────────────────────────────────

// MethodKind is the kind of operation a method hook runs around. The generated code names it in every
// statement it issues ("User.find"); a relation read names none.
// @implements GEN-13
type MethodKind string

// @implements GEN-13
const (
	MethodFind       MethodKind = "find"
	MethodFindOne    MethodKind = "findOne"
	MethodFindByID   MethodKind = "findById"
	MethodCount      MethodKind = "count"
	MethodCreate     MethodKind = "create"
	MethodCreateMany MethodKind = "createMany"
	MethodUpdate     MethodKind = "update"
	MethodUpdateMany MethodKind = "updateMany"
	MethodDelete     MethodKind = "delete"
	// MethodQuery runs around every read statement, after the hooks of its operation added their
	// conditions: those of find, findOne, findById and count, a relation read, and [RawQuery].
	MethodQuery MethodKind = "query"
)

// MethodCall is the one argument a method hook of a generated method gets: the operation's context, its
// model, its kind, the conditions the hook adds, the values the statement writes and the rows it gave. A create and a
// createMany have no WHERE: adding a
// condition to one fails it.
// @implements GEN-13
type MethodCall struct {
	ctx   context.Context //nolint:containedctx // the request a hook reads its values from
	model string
	kind  MethodKind
	// columns are the names of the model's columns, joined with ",".
	columns string
	conds   []string
	args    []any
	methodValues
}

// Context is the context the generated method was called with.
// @implements GEN-13
func (c *MethodCall) Context() context.Context { return c.ctx }

// Model is the name of the model the operation is on.
// @implements GEN-13
func (c *MethodCall) Model() string { return c.model }

// Kind is the kind of the operation.
// @implements GEN-13
func (c *MethodCall) Kind() MethodKind { return c.kind }

// HasColumn reports whether the model has the column name. It reads the names the generated method
// passes, and builds nothing.
// @implements GEN-13
func (c *MethodCall) HasColumn(name string) bool {
	for rest := c.columns; rest != ""; {
		var column string
		column, rest, _ = strings.Cut(rest, ",")
		if column == name {
			return true
		}
	}
	return false
}

// Where adds a condition to the WHERE of the statement, joined with AND; `?` binds args in order.
// @implements GEN-13
func (c *MethodCall) Where(cond string, args ...any) {
	c.conds = append(c.conds, "("+cond+")") // it may have an OR
	c.args = append(c.args, args...)
}

// MethodNext runs the rest of the method chain + the operation, resolving its result. A generated method
// passes its hooks one argument, its [*MethodCall]; next(args…) yields the count of a count, else the
// number of rows the statement returned or wrote, and what a hook passes to it is not read. A [MethodQuery]
// hook gets (sql, params), and the statement it passes to next is the one that runs: next yields its [Rows].
// @implements GEN-13
type MethodNext func(args ...any) (any, error)

// MethodHook is one method-level hook: `(model, next, args…)`. `model` is the operation's model (its name,
// for a generated method); `args` are the operation's arguments. `next(args…)` runs the rest of the chain +
// the operation; a hook that does not call it ends the operation with no row (a count with 0, a write with
// 0), or with those of [MethodCall.SetRows]. What a hook returns is not read by a generated method, but for the [Rows]
// (nil: none) of a [MethodQuery] hook, which are the rows of the read.
// @implements GEN-13
type MethodHook func(model any, next MethodNext, args ...any) (any, error)

// methodHookCount is the number of registered middlewares with a method hook, across every live
// registry. The leaves read it once per statement: 0 ⇒ no method hook can fire.
// @implements GEN-13
var methodHookCount atomic.Int64

// methodHooksRegistered reports whether any middleware with a method hook is registered.
// @implements GEN-13
func methodHooksRegistered() bool { return methodHookCount.Load() != 0 }

// methodCallOf is the operation a statement of the generated code belongs to ([splitCall]).
// @implements GEN-13
func methodCallOf(ctx context.Context, call string) *MethodCall {
	model, kind, columns, places := splitCall(call)
	return &MethodCall{ctx: ctx, model: model, kind: kind, columns: columns, methodValues: methodValues{places: places}}
}

// splitCall reads the name of the operation a statement of the generated code belongs to: "User.create:id,name;name=0", the
// model with the kind, the columns of the model ("" for a relation read) and where the values it writes are
// ([MethodCall.placeOf]).
// @implements GEN-13
func splitCall(call string) (model string, kind MethodKind, columns, places string) {
	call, columns, _ = strings.Cut(call, ":")
	columns, places, _ = strings.Cut(columns, ";")
	i := strings.LastIndexByte(call, '.')
	return call[:max(i, 0)], MethodKind(call[i+1:]), columns, places
}

// runCore is [RunMethod] for a statement no hook of kind runs around: `core(args…)` verbatim.
// @implements GEN-13
func runCore(_ context.Context, _ MethodKind, _ any, core func(args ...any) (any, error), args ...any) (any, error) {
	return core(args...)
}

// RunMethod runs an ORM operation of KIND `kind` through the current scope's method hooks, then executes
// `core`. The hooks fold first-registered-outermost, each getting `(model, next, args…)`; a hook may time
// `next` or short-circuit. NO hook for this kind ⇒ `core(args…)` verbatim. `goCtx` resolves the scope
// registry.
// @implements GEN-13
func RunMethod(goCtx context.Context, kind MethodKind, model any, core func(args ...any) (any, error), args ...any) (any, error) {
	if !methodHooksRegistered() {
		return core(args...)
	}
	hooks := currentRegistry(goCtx).methodHooks(kind)
	next := MethodNext(core)
	for i := len(hooks) - 1; i >= 0; i-- {
		hook, inner := hooks[i], next
		next = func(a ...any) (any, error) { return hook(model, inner, a...) }
	}
	return next(args...)
}

// ── The middleware descriptor (registration unit) ──────────────────────────────

// MiddlewareDescriptor is a registered middleware: its (optional) SQL-level read/write hooks
// and a per-scope STATE factory. [RegisterMiddleware] registers ONE of these.
// Build one directly, or via the ergonomic [MiddlewareConfig] + [NewMiddleware].
//
// The read + write SQL hooks are the go homogeneous-per-result-type split of the TS single generic
// `execute` hook (the seam folds rows and run-summaries in separate monomorphic chains): a middleware
// that observes/logs both supplies both (the SAME body over the two result types) — see [NewMiddleware],
// which derives both from ONE ergonomic execute closure.
//
// The SQL hooks are STATE-AWARE (design §4 per-scope isolation): a hook needing per-scope state carries
// a `token` + `newState`, and the registry binds the resolved scope-local state into the hook body at
// fold time (via [Registry.sqlMiddlewares], which knows the wrap's Go context). A [ReadMiddleware] /
// [WriteMiddleware] built directly (no state) uses SQLRead/SQLWrite; a [NewMiddleware] handle populates
// the state-aware SQLReadState/SQLWriteState + token/newState.
// @implements GEN-13
type MiddlewareDescriptor struct {
	// SQLRead is a stateless SQL-level hook over the READ seam ([Rows] results). nil ⇒ not wrapped.
	SQLRead ReadMiddleware
	// SQLWrite is a stateless SQL-level hook over the WRITE seam (RunInfo results). nil ⇒ not wrapped.
	SQLWrite WriteMiddleware
	// SQLReadState / SQLWriteState are the state-aware SQL hooks (the resolved per-scope state is passed
	// in as the first arg). Populated by [NewMiddleware]; the registry binds `state` per wrap.
	SQLReadState  func(state any, sql string, args []any, next SeamNext[Rows]) (Rows, error)
	SQLWriteState func(state any, sql string, args []any, next SeamNext[RunInfo]) (RunInfo, error)
	// Methods are the method hooks by kind. nil/absent ⇒ not wrapped.
	Methods map[MethodKind]MethodHook
	// kept: it is the logger of [DBModel.SetConfig], which is not the application's to clear or to leave out of a scope.
	kept bool
	// token + newState back the per-scope state a state-aware hook (or [MiddlewareHandle.State]) reads.
	// nil token ⇒ no state.
	token    *stateToken
	newState func() any
}

// ── The middleware registry (the ordered stack + per-scope state) ──────────────

// Registry is the ordered middleware stack + the per-SCOPE state map. [RegisterMiddleware] appends
// (first-registered = outermost). A Registry is EITHER the process-global default (app-startup
// registration) OR a per-execution-scope copy pushed by [WithMiddlewareScope]. The two share this
// type; only their lifetime differs. The stack + the state map are BOTH scope-local — but a scope
// copy seeds ONLY the stack, so its state map starts EMPTY (the concurrency-isolation guarantee).
// The process-global default is not a scope and holds NO state map: outside a scope a state is fresh
// per access and retained nowhere (the TS reference / v1 getCurrentContext outside a request, #364).
//
// Registry is goroutine-safe (a mutex guards the stack + state map): the process-global default may be
// touched from any goroutine, and a scope registry — though normally used by one goroutine — is
// guarded uniformly so a rogue share does not race.
// @implements GEN-13, MW-2
type middlewareRegistry struct {
	mu    sync.Mutex
	stack []*MiddlewareDescriptor
	// states holds THIS scope's per-middleware state, keyed by the state-owning token a [NewMiddleware]
	// handle carries. Because a scope Registry is a COPY that seeds ONLY the stack (states starts empty),
	// each scope lazily builds its OWN state instances — isolated across concurrent scopes with no
	// bleed. Copying the states map here would reproduce the TS M5 cross-talk failure — it is NOT copied.
	// nil on the process-global default, which retains no state.
	states map[*stateToken]any
}

// stateToken is the per-[NewMiddleware]-handle identity the scope-local state map keys on (a fresh
// pointer per handle, like the TS `{}` token). Two handles never collide; the same handle resolves the
// same scope-local state instance.
// @implements MW-2
type stateToken struct{}

// newRegistry returns an empty scope registry (its state map starts empty).
// @implements GEN-13, MW-2
func newRegistry() *middlewareRegistry { return &middlewareRegistry{states: map[*stateToken]any{}} }

// register appends `mw` and returns an idempotent un-register fn. The logger of [DBModel.SetConfig] stays the last of
// the stack, so that it wraps the send itself and reports the statements as they are sent.
// @implements GEN-13
func (r *middlewareRegistry) register(mw *MiddlewareDescriptor) func() {
	r.mu.Lock()
	at := len(r.stack)
	if at > 0 && r.stack[at-1].kept && !mw.kept {
		at--
	}
	r.stack = slices.Insert(r.stack, at, mw)
	methodHookCount.Add(withMethods(mw))
	r.mu.Unlock()
	return func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		for i, m := range r.stack {
			if m == mw {
				r.stack = append(r.stack[:i:i], r.stack[i+1:]...)
				methodHookCount.Add(-withMethods(mw))
				return
			}
		}
	}
}

// withMethods is 1 for a middleware with a method hook, else 0 — what it adds to [methodHookCount].
// Its Methods are read when it is registered.
// @implements GEN-13
func withMethods(mw *MiddlewareDescriptor) int64 {
	if len(mw.Methods) == 0 {
		return 0
	}
	return 1
}

// methodDescriptors is the number of middlewares with a method hook on the stack.
// @implements GEN-13
func (r *middlewareRegistry) methodDescriptors() int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := int64(0)
	for _, mw := range r.stack {
		n += withMethods(mw)
	}
	return n
}

// clear drops every registration but the logger's.
// @implements GEN-13, CONF-3
func (r *middlewareRegistry) clear() {
	methodHookCount.Add(-r.methodDescriptors())
	r.mu.Lock()
	r.stack = keptOf(r.stack)
	r.mu.Unlock()
}

// keptOf is what stays of a stack without the application's middlewares.
// @implements GEN-13, CONF-3
func keptOf(stack []*MiddlewareDescriptor) []*MiddlewareDescriptor {
	return slices.DeleteFunc(slices.Clone(stack), func(mw *MiddlewareDescriptor) bool { return !mw.kept })
}

// wrapLoggerAlone runs next inside the logger of [DBModel.SetConfig] and no other middleware: a statement the
// application's middlewares do not see is reported too.
// @implements CONF-3, MW-1-1
func wrapLoggerAlone(sql string, next SeamNext[RunInfo]) (RunInfo, error) {
	logger := &middlewareRegistry{stack: keptOf(globalRegistry.snapshot())}
	return newSourcedChain(logger.sqlMiddlewares).wrapWrite(sql, nil, next)
}

// methodHooks returns the hooks of `kind`, first registered first.
// @implements GEN-13
func (r *middlewareRegistry) methodHooks(kind MethodKind) []MethodHook {
	var out []MethodHook
	for _, mw := range r.snapshot() {
		if h := mw.Methods[kind]; h != nil {
			out = append(out, h)
		}
	}
	return out
}

// snapshot returns a stable copy of the current stack (so a fold is not racing a concurrent register).
// @implements GEN-13
func (r *middlewareRegistry) snapshot() []*MiddlewareDescriptor {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.stack) == 0 {
		return nil
	}
	out := make([]*MiddlewareDescriptor, len(r.stack))
	copy(out, r.stack)
	return out
}

// sqlMiddlewares returns the registered SQL-level read + write hooks, registration order (index 0 =
// first = outermost), for the [middlewareChain] fold. A state-aware hook is bound to THIS scope's
// resolved state (fetched from the registry keyed by the descriptor's token) so a hook body reads its
// OWN per-scope state — the concurrency-isolation guarantee. Empty ⇒ the seam is a byte-identical
// passthrough.
// @implements GEN-13, MW-2
func (r *middlewareRegistry) sqlMiddlewares() (read []ReadMiddleware, write []WriteMiddleware) {
	for _, mw := range r.snapshot() {
		mw := mw
		if mw.SQLRead != nil {
			read = append(read, mw.SQLRead)
		} else if mw.SQLReadState != nil {
			read = append(read, func(sql string, args []any, next SeamNext[Rows]) (Rows, error) {
				return mw.SQLReadState(r.resolveState(mw), sql, args, next)
			})
		}
		if mw.SQLWrite != nil {
			write = append(write, mw.SQLWrite)
		} else if mw.SQLWriteState != nil {
			write = append(write, func(sql string, args []any, next SeamNext[RunInfo]) (RunInfo, error) {
				return mw.SQLWriteState(r.resolveState(mw), sql, args, next)
			})
		}
	}
	return read, write
}

// resolveState returns THIS scope's state for a descriptor (nil for a stateless one).
// @implements MW-2
func (r *middlewareRegistry) resolveState(mw *MiddlewareDescriptor) any {
	if mw.token == nil || mw.newState == nil {
		return nil
	}
	return r.stateFor(mw.token, mw.newState)
}

// stateFor returns THIS scope's state for `token`, lazily created via `fresh` on first access. The
// state map is scope-local (a scope copy starts empty), so each scope builds its OWN instance. A
// registry with no state map (the process-global default) returns a fresh instance per access.
// @implements MW-2
func (r *middlewareRegistry) stateFor(token *stateToken, fresh func() any) any {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.states == nil {
		return fresh()
	}
	if s, ok := r.states[token]; ok {
		return s
	}
	s := fresh()
	r.states[token] = s
	return s
}

// resetStateFor resets `token`'s state in THIS scope to a fresh instance (testing convenience). A
// registry with no state map retains none, so there is nothing to reset.
// @implements MW-2
func (r *middlewareRegistry) resetStateFor(token *stateToken, fresh func() any) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.states != nil {
		r.states[token] = fresh()
	}
}

// copyStackOnly returns a scope-child registry that seeds ONLY the stack — the state map starts EMPTY
// so concurrent scopes never bleed per-middleware state (the TS M5 isolation guarantee). The seeded
// stack is a COPY (a register inside the scope does not touch the parent's stack).
// @implements MW-2
func (r *middlewareRegistry) copyStackOnly() *middlewareRegistry {
	r.mu.Lock()
	defer r.mu.Unlock()
	child := newRegistry()
	if len(r.stack) > 0 {
		child.stack = make([]*MiddlewareDescriptor, len(r.stack))
		copy(child.stack, r.stack)
	}
	// child.states deliberately starts EMPTY — NOT copied.
	return child
}

// ── Scope: the per-execution registry on a context.Context (isolation, design §4) ──

// globalRegistry is the process-global default registry (app-startup [RegisterMiddleware] with no
// explicit scope). Concurrent scopes each carry their OWN registry on a context.Context. It has no
// state map, so it retains no middleware state (#364).
// @implements GEN-13, MW-2
var globalRegistry = &middlewareRegistry{}

// registryKeyType is the private context key the scope registry rides under (unexported type ⇒ no
// collision with any other package's context values).
// @implements GEN-13, MW-2
type registryKeyType struct{}

// @implements GEN-13, MW-2
var registryKey = registryKeyType{}

// currentRegistry resolves the registry the given Go context sees: the per-scope override on the
// context (present ⇒ inside a [WithMiddlewareScope]), else the process-global default. A nil context
// resolves the global default. This is the Go analogue of the TS `currentRegistry()` reading the ALS
// override — resolved at EACH seam wrap so registration after ctx construction and per-scope
// registries both take effect.
// @implements GEN-13, MW-2
func currentRegistry(goCtx context.Context) *middlewareRegistry {
	if goCtx != nil {
		if r, ok := goCtx.Value(registryKey).(*middlewareRegistry); ok && r != nil {
			return r
		}
	}
	return globalRegistry
}

// WithMiddlewareScope runs `fn` with an ISOLATED middleware registry scoped to a child context.Context
// (concurrent-request/goroutine isolation, design §4). The scope seeds a COPY of the currently-visible
// registry's STACK (so app-wide registrations remain in effect) but an EMPTY state map (so per-request
// state never bleeds across concurrent scopes — the TS M5 guarantee). Any [RegisterMiddleware] /
// per-request state inside `fn` mutates ONLY this scope — two concurrent WithMiddlewareScope bodies
// never see each other's middleware. `fn` receives the SCOPED context; thread it into your
// [ContextForDBCtx] / [ContextForRoutingCtx] so the seam resolves THIS scope's registry.
//
// This is the go analogue of the TS `withMiddlewareScope` (ALS): rust = task_local, py = contextvars,
// php = an explicit registry arg. `parent` may be a request context (deadline/cancellation flow
// through); nil ⇒ a background context.
// @implements GEN-13, MW-2
func WithMiddlewareScope[R any](parent context.Context, fn func(scopeCtx context.Context) (R, error)) (R, error) {
	return withMiddlewares(parent, true, fn)
}

// WithEmptyMiddlewareScope is [WithMiddlewareScope] without the middlewares registered outside it: the scope starts with
// none, and has those registered inside it. The logger of [DBModel.SetConfig] stays.
// @implements GEN-13, MW-2, API-1
func WithEmptyMiddlewareScope[R any](parent context.Context, fn func(scopeCtx context.Context) (R, error)) (R, error) {
	return withMiddlewares(parent, false, fn)
}

// @implements GEN-13, MW-2
func withMiddlewares[R any](parent context.Context, inherit bool, fn func(scopeCtx context.Context) (R, error)) (R, error) {
	if parent == nil {
		parent = context.Background()
	}
	seed := currentRegistry(parent).copyStackOnly()
	if !inherit {
		seed.stack = keptOf(seed.stack)
	}
	// The scope's middlewares with a method hook count while the scope runs.
	methodHookCount.Add(seed.methodDescriptors())
	defer func() { methodHookCount.Add(-seed.methodDescriptors()) }()
	scopeCtx := context.WithValue(parent, registryKey, seed)
	return fn(scopeCtx)
}

// ── Registration surface (v1 DBModel.use parity) ──────────────────────────────

// RegisterMiddleware registers `mw` on the registry the given Go context sees (the per-scope one
// inside a [WithMiddlewareScope], else the process-global default). Returns an un-register fn (v1
// DBModel.use). This is the **native registration** surface (design §4 "native 側でも登録可"): a go
// caller builds its own descriptor (or a [NewMiddleware] handle) and appends it to the ctx chain.
// @implements GEN-13, API-1
func RegisterMiddleware(goCtx context.Context, mw *MiddlewareDescriptor) func() {
	return currentRegistry(goCtx).register(mw)
}

// ClearMiddlewares takes off every middleware registered outside a scope. A scope that is open keeps the ones it started with
// until it ends. One middleware is taken off by the function [RegisterMiddleware] returned.
// @implements GEN-13, API-1
func ClearMiddlewares() { globalRegistry.clear() }

// ── The ergonomic middleware handle (createMiddleware parity) ──────────────────

// ExecuteFn is the ergonomic SQL-level hook body [MiddlewareConfig] carries: `(state, next, sql, args)`
// (the v1 argument order — the TS `execute(next, sql, params)` with `this` = state as the leading
// arg). It is generic over the seam result type via the [NewMiddleware] adaptation, so ONE body serves
// both the read (rows) and write (run-summary) seams: it receives its per-scope `state` (nil if the
// config declares none) and an `execNext` it calls with the (possibly rewritten) sql/args, and returns
// whatever `execNext` returns (observe/rewrite/time) or a synthetic result (short-circuit).
// @implements GEN-13
type ExecuteFn func(state any, next ExecNext, sql string, args []any) (any, error)

// ExecNext is the terminal the ergonomic [ExecuteFn] delegates to (the rest of the chain + the
// connection execute). Its result is [Rows] on the read seam / [RunInfo] on the write seam
// (boxed as `any`); a middleware body passes it through (observe) or returns a different value
// (short-circuit).
// @implements GEN-13
type ExecNext func(sql string, args []any) (any, error)

// MiddlewareConfig is the ergonomic hook config [NewMiddleware] consumes (the go analogue of the TS
// createMiddleware config): an optional per-scope initial-state factory and the SQL-level Execute hook.
// A hook reads its per-scope state via the [MiddlewareHandle.State].
// @implements GEN-13, MW-2
type MiddlewareConfig struct {
	// NewState builds a FRESH per-scope state instance (bound lazily on first access WITHIN a scope, so
	// each execution scope gets its own — the isolation the empty-state-map copy guarantees). nil ⇒ the
	// handle carries no state.
	NewState func() any
	// Execute is the SQL-level hook (v1 `(next, sql, args)` order), adapted to both the read + write
	// seams. nil ⇒ no SQL-level wrapping.
	Execute ExecuteFn
	// Methods are the method hooks by kind. nil/absent ⇒ no method wrapping.
	Methods map[MethodKind]MethodFn
}

// MethodFn is the method hook [MiddlewareConfig] carries — identical to [MethodHook].
// @implements GEN-13
type MethodFn = MethodHook

// MiddlewareHandle is the registration handle [NewMiddleware] returns: its [MiddlewareHandle.Descriptor]
// registers it, and [MiddlewareHandle.State] reads the CURRENT execution scope's state instance (a
// fresh per-scope value, the v1 getCurrentContext). One handle → one state token.
// @implements GEN-13, MW-2
type MiddlewareHandle struct {
	// descriptor is the underlying registration unit ([RegisterMiddleware] it).
	descriptor *MiddlewareDescriptor
	token      *stateToken
	newState   func() any
}

// Descriptor returns the underlying [MiddlewareDescriptor] to register (via [RegisterMiddleware]).
// @implements GEN-13
func (h *MiddlewareHandle) Descriptor() *MiddlewareDescriptor { return h.descriptor }

// State reads the CURRENT execution scope's state instance for this handle (the go context resolves
// the scope registry; a fresh instance is lazily built per scope via the config's NewState). Returns
// nil for a handle with no NewState. This is the v1 getCurrentContext — concurrent scopes each read
// their OWN state.
// @implements MW-2
func (h *MiddlewareHandle) State(goCtx context.Context) any {
	if h.newState == nil {
		return nil
	}
	return currentRegistry(goCtx).stateFor(h.token, h.newState)
}

// ResetState resets this handle's state in the current scope to a fresh instance (testing convenience).
// @implements MW-2
func (h *MiddlewareHandle) ResetState(goCtx context.Context) {
	if h.newState == nil {
		return
	}
	currentRegistry(goCtx).resetStateFor(h.token, h.newState)
}

// NewMiddleware builds a [MiddlewareHandle] from the ergonomic [MiddlewareConfig] (the go analogue of
// the TS createMiddleware). The single Execute closure is adapted to BOTH the read + write SQL seams
// (so ONE body observes/logs/times reads AND writes). Per-scope state
// is keyed on a fresh token — read it in a hook body via `handle.State(goCtx)`.
// @implements GEN-13, API-1
func NewMiddleware(cfg MiddlewareConfig) *MiddlewareHandle {
	token := &stateToken{}
	desc := &MiddlewareDescriptor{token: token, newState: cfg.NewState}

	if cfg.Execute != nil {
		// Adapt the generic `(state, next, sql, args) any` body to the READ seam: box the rows result as
		// `any` for the body, unbox the body's return to [Rows]. The registry binds `state` per wrap (this
		// scope's instance). A short-circuit returns the rows [NewRows] made.
		desc.SQLReadState = func(state any, sql string, args []any, next SeamNext[Rows]) (Rows, error) {
			execNext := func(s string, p []any) (any, error) { return next(s, p) }
			out, err := cfg.Execute(state, execNext, sql, args)
			if err != nil {
				return Rows{}, err
			}
			return coerceRows(out)
		}
		// Adapt to the WRITE seam: the body's `any` result unboxes to a RunInfo.
		desc.SQLWriteState = func(state any, sql string, args []any, next SeamNext[RunInfo]) (RunInfo, error) {
			execNext := func(s string, p []any) (any, error) { return next(s, p) }
			out, err := cfg.Execute(state, execNext, sql, args)
			if err != nil {
				return RunInfo{}, err
			}
			return coerceRunInfo(out), nil
		}
	}

	if len(cfg.Methods) > 0 {
		desc.Methods = make(map[MethodKind]MethodHook, len(cfg.Methods))
		for kind, fn := range cfg.Methods {
			desc.Methods[kind] = fn
		}
	}

	return &MiddlewareHandle{descriptor: desc, token: token, newState: cfg.NewState}
}

// coerceRows unboxes what a read hook or a [MethodQuery] hook returned: the [Rows] it received or made ([NewRows]); nil ⇒ no rows.
// @implements GEN-13
func coerceRows(v any) (Rows, error) {
	switch rows := v.(type) {
	case nil:
		return Rows{}, nil
	case Rows:
		return rows, nil
	}
	return Rows{}, fmt.Errorf("litedbmodel middleware: a read returned %T, not Rows (NewRows makes them from maps)", v)
}

// coerceRunInfo unboxes a write-seam hook's `any` result to RunInfo: a RunInfo passes through; anything
// else ⇒ a zero RunInfo (a middleware short-circuit returns a RunInfo directly).
// @implements GEN-13
func coerceRunInfo(v any) RunInfo {
	if info, ok := v.(RunInfo); ok {
		return info
	}
	return RunInfo{}
}

// ── D3: the standard Logger middleware (SQL / params / timing) ─────────────────

// LogEntry is one logged statement: the SQL, its params, and the wall-clock duration `next` took
// (v1 Logger parity).
// @implements GEN-13, API-1
type LogEntry struct {
	SQL      string
	Params   []any
	Duration time.Duration
}

// LoggerState is the Logger's per-scope log history (the handle's State) — concurrent scopes each
// collect their OWN entries (isolated). Guarded so a middleware firing across goroutines within one
// scope does not race the slice append.
// @implements GEN-13, MW-2
type LoggerState struct {
	mu      sync.Mutex
	entries []LogEntry
}

// Entries returns a copy of the recorded entries (in statement order).
// @implements GEN-13
func (s *LoggerState) Entries() []LogEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]LogEntry, len(s.entries))
	copy(out, s.entries)
	return out
}

// @implements GEN-13
func (s *LoggerState) add(e LogEntry) {
	s.mu.Lock()
	s.entries = append(s.entries, e)
	s.mu.Unlock()
}

// LoggerOptions configures [Logger]: a sink called with each entry, and an injectable clock (tests).
// @implements GEN-13, API-1
type LoggerOptions struct {
	// Sink is called with each [LogEntry] as its statement completes (after `next`). nil ⇒ record only.
	Sink func(LogEntry)
	// Now is an injectable clock (tests). nil ⇒ time.Now.
	Now func() time.Time
}

// Logger is the standard **Logger middleware** (design §4): a
// SQL-level hook that records the SQL, its params, and the wall-clock duration each statement takes.
// EVERY statement through the seam — read, write, tx-control, relation-batch — is logged (it is an
// execute-level hook). Register it via [RegisterMiddleware] with `Logger(opts).Descriptor()`; read the
// per-scope history via `Logger(opts)` handle's `.State(goCtx).(*LoggerState).Entries()`. Timing
// brackets the `next` call, so it measures the connection execute (chain remainder included).
//
// The log history lives on the handle's per-scope State ([LoggerState]), so concurrent scopes each
// collect their OWN entries (isolated) — the go analogue of the TS scope-local entries list. Outside a
// [WithMiddlewareScope] no entry is kept; the Sink still sees each one.
// @implements GEN-13, API-1, MW-5
func Logger(opts LoggerOptions) *MiddlewareHandle {
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	return NewMiddleware(MiddlewareConfig{
		NewState: func() any { return &LoggerState{} },
		Execute: func(state any, next ExecNext, sql string, args []any) (any, error) {
			// `state` is THIS scope's *LoggerState (the registry bound it per wrap) — so concurrent scopes
			// each record into their OWN history. Timing brackets `next` (the connection execute).
			started := now()
			out, err := next(sql, args)
			entry := LogEntry{SQL: sql, Params: append([]any(nil), args...), Duration: now().Sub(started)}
			if ls, ok := state.(*LoggerState); ok && ls != nil {
				ls.add(entry)
			}
			if opts.Sink != nil {
				opts.Sink(entry)
			}
			return out, err
		},
	})
}

// ── D3: raw Execute / Query THROUGH the seam ───────────────────────────────────
//
// A public raw statement API that goes through the exec-context seam, so a registered SQL-level
// middleware sees it AND connection routing / an ambient transaction still apply (design §4 D3). It is
// a thin front over the seam's [seamExecute] / [seamRun] — the SAME central point every runtime-generated
// statement uses.

// rawLeadingRe matches a row-returning leading keyword (SELECT / WITH / SHOW / PRAGMA / VALUES /
// EXPLAIN / TABLE) — the TS middleware.ts returnsRows leading-keyword test.
// @implements RAW-2
var rawLeadingRe = regexp.MustCompile(`(?i)^\s*(select|with|show|pragma|values|explain|table)\b`)

// returningRe matches a RETURNING clause anywhere in the statement — a write with RETURNING returns
// rows, so returnsRows picks Execute over Run for it (the TS middleware.ts returnsRows).
// @implements RAW-2
var returningRe = regexp.MustCompile(`(?i)\breturning\b`)

// returnsRows reports whether `sql` returns rows (a SELECT-family leading keyword, or a RETURNING
// clause). Mirrors the TS middleware.ts returnsRows so RawExecute picks Execute vs. Run identically.
// @implements RAW-2
func returnsRows(sql string) bool {
	return rawLeadingRe.MatchString(sql) || returningRe.MatchString(sql)
}

// lockOrIntoRe matches a row lock (FOR UPDATE / FOR NO KEY UPDATE / FOR SHARE / FOR KEY SHARE /
// LOCK IN SHARE MODE) or an INTO anywhere — such a SELECT locks rows or writes, so it is not read-only.
// @implements TX-9-1, SQL-3
var lockOrIntoRe = regexp.MustCompile(`(?i)\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b|\block\s+in\s+share\s+mode\b|\binto\b`)

// withExplainRe / dataModifyingRe: a WITH / EXPLAIN statement is read-only only if it carries no
// insert / update / delete / merge word (a data-modifying CTE writes; EXPLAIN ANALYZE runs the statement).
// @implements TX-9-1, SQL-3
var withExplainRe = regexp.MustCompile(`(?i)^\s*(with|explain)\b`)

// @implements TX-9-1, SQL-3
var dataModifyingRe = regexp.MustCompile(`(?i)\b(insert|update|delete|merge)\b`)

// readLeadingRe matches a leading keyword of a statement that is read-only unless it writes otherwise.
// @implements TX-9-1, SQL-3
var readLeadingRe = regexp.MustCompile(`(?i)^\s*(select|show|pragma|values|table)\b`)

// isReadOnlyStatement reports whether `sql` is certainly read-only — whether it may go to the reader.
// Anything not certain takes the write intent. Mirrors the TS middleware.ts isReadOnlyStatement.
// @implements TX-9-1, SQL-3
func isReadOnlyStatement(sql string) bool {
	if lockOrIntoRe.MatchString(sql) {
		return false
	}
	if withExplainRe.MatchString(sql) {
		return !dataModifyingRe.MatchString(sql)
	}
	return readLeadingRe.MatchString(sql) && !returningRe.MatchString(sql)
}

// RawResult is the raw-statement result: a row list (for a row-returning statement) plus the
// affected-rows count (mirrors v1 ExecuteResult {rows, rowCount}). A non-row statement returns rows: [].
// @implements RAW-2
type RawResult struct {
	Rows     []map[string]any
	RowCount int64
}

// RawExecuteOptions configures [RawExecute]: Write forces the write intent (writer routing / tx
// connection) for any statement.
// @implements TX-9-1, GEN-6
type RawExecuteOptions struct {
	Write bool
	// postgres says the statement runs on PostgreSQL ([DBModel.Execute], which knows).
	postgres bool
	// DB names the connection the statement runs on; "" ⇒ the default.
	DB string
}

// RawExecute is the raw `execute(sql, args)` THROUGH the seam (design §4 D3): a registered SQL-level
// middleware intercepts it, connection routing resolves the connection, and an ambient transaction (if
// `ctx` is tx-scoped) applies — because it is the SAME [seamExecute] / [seamRun] seam the runtime uses, not a
// direct db call. A row-returning statement (SELECT / … RETURNING / SHOW / PRAGMA / VALUES / WITH …
// SELECT) runs [seamExecute]; a non-returning one runs [seamRun]. A row-returning statement takes the write
// intent unless it is certainly read-only ([isReadOnlyStatement]: INSERT … RETURNING and SELECT … FOR
// UPDATE go to the writer); `opts.Write` forces the write intent. Mirrors the TS rawExecute.
// @implements TX-9-1, RAW-2, API-1
func RawExecute(ctx *ExecutionContext, sql string, args []any, opts RawExecuteOptions) (RawResult, error) {
	rows, count, err := rawRows(ctx, sql, args, opts)
	if err != nil {
		return RawResult{}, err
	}
	return RawResult{Rows: rows.Maps(), RowCount: count}, nil
}

// rawRows is the body of [RawExecute].
// @implements TX-9-1, RAW-2
func rawRows(ctx *ExecutionContext, sql string, args []any, opts RawExecuteOptions) (Rows, int64, error) {
	if returnsRows(sql) {
		intent := statementIntent{DB: opts.DB, Postgres: opts.postgres}
		if opts.Write || !isReadOnlyStatement(sql) {
			intent.Write = true
		}
		rows, err := seamExecute(ctx, sql, args, intent)
		return Rows{rows}, int64(len(rows)), err
	}
	info, err := seamRun(ctx, sql, args, statementIntent{Write: true, DB: opts.DB, Postgres: opts.postgres})
	ctx.ranByHand(opts.DB, sql, err != nil)
	return Rows{}, info.Changes, err
}

// RawQuery is the raw `query(sql, args)` — [RawExecute] tagged as a `query` operation, so a `query`
// method hook fires with (sql, args), the statement it passes to next is the one that runs, and the [Rows] it returns
// (nil: none) are the result.
// @implements TX-9-1, RAW-2, API-1
func RawQuery(ctx *ExecutionContext, sql string, args []any) ([]map[string]any, error) {
	return inQueryHooks(ctx.ctx, sql, args, func(sql string, args []any) (Rows, error) {
		rows, _, err := rawRows(ctx, sql, args, RawExecuteOptions{})
		return rows, err
	})
}

// queryRaw is the rows of a statement written by hand on the connection named db, run inside the hooks of [MethodQuery].
// @implements RAW-1
func queryRaw(ctx context.Context, db, sql string, params []any) ([]map[string]any, error) {
	return inQueryHooks(ctx, sql, params, func(sql string, params []any) (Rows, error) {
		bound, text, args, err := boundRaw(ctx, db, sql, params)
		if err != nil {
			return Rows{}, err
		}
		rows, _, err := rawRows(bound.exec, text, args, RawExecuteOptions{DB: db})
		return rows, err
	})
}

// inQueryHooks runs a statement written by hand inside the hooks of [MethodQuery].
// @implements GEN-13, RAW-1
func inQueryHooks(ctx context.Context, sql string, args []any, run func(sql string, args []any) (Rows, error)) ([]map[string]any, error) {
	out, err := RunMethod(ctx, MethodQuery, nil, func(a ...any) (any, error) {
		sql, args, err := queryArgs(a)
		if err != nil {
			return nil, err
		}
		return run(sql, args)
	}, sql, args)
	if err != nil {
		return nil, err
	}
	rows, err := coerceRows(out)
	if err != nil {
		return nil, err
	}
	return rows.Maps(), nil
}

// queryArgs is the statement a [MethodQuery] hook passes to next: (sql string, params []any).
// @implements GEN-13
func queryArgs(a []any) (string, []any, error) {
	if len(a) == 2 {
		sql, ok := a[0].(string)
		params, ok2 := a[1].([]any)
		if ok && ok2 {
			return sql, params, nil
		}
	}
	return "", nil, fmt.Errorf("litedbmodel middleware: the next of a query hook takes (sql string, params []any), got %d arguments", len(a))
}
