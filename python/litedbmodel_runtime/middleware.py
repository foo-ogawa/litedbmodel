"""litedbmodel v2 SCP — the **middleware layer** (Phase D / #95, python).

The Python port of the TS API-reference ``src/scp/middleware.ts`` (#92), mirroring the rust (#93) /
go (#94) / php (#96) ports: it makes REAL the empty middleware hook Phase A reserved on the
:class:`litedbmodel_runtime.exec_context.ExecutionContext` seam. It builds ON that seam — it does NOT
restructure it; it wires the reserved :class:`~litedbmodel_runtime.exec_context.MiddlewareChain` hook.

## The two hook levels (design §4)

  1. **SQL-level ``execute`` hook** — ``(sql, params, next) -> T``. Wraps EVERY statement that funnels
     through the central seam (:func:`~litedbmodel_runtime.exec_context.execute` /
     :func:`~litedbmodel_runtime.exec_context.run`), so read, write, relation-batch, AND tx-control —
     the isolation ``SET`` / ``BEGIN`` / ``COMMIT`` / ``ROLLBACK`` a :func:`~litedbmodel_runtime.exec_context.transaction`
     brackets around a body — are ALL intercepted (see the TX-CONTROL note below). A middleware can
     OBSERVE / REWRITE (``next(sql', params')``) / TIME / SHORT-CIRCUIT (return without calling
     ``next``). This is the seam's ``MiddlewareChain`` folded around the connection-resolve terminal.
  2. **method-level hooks** — keyed by the KIND of the operation a generated method runs (``find`` /
     ``findOne`` / ``findById`` / ``count`` / ``create`` / ``createMany`` / ``update`` / ``updateMany`` /
     ``delete``). The generated method passes the kind to its statement leaf as a constant
     (``"User.find"``), so it is never read from the SQL. A hook is ``(state, model, next, *args)``: ``model``
     is the model's name, and the one argument is the operation's :class:`MethodCall`, which tells whether the
     model has a column (:meth:`MethodCall.has_column`), has the values a write gives and the rows the statement
     gave (:meth:`MethodCall.set`, :meth:`MethodCall.set_rows`) and, except on ``create`` / ``createMany``, adds a
     condition to the statement's WHERE (:meth:`WhereCall.where`).
     ``next(*args)`` runs the rest of the chain and the statement and returns the number of rows it returned
     or wrote (on ``count``, the count); what is passed to ``next`` and what the hook returns are not read —
     what the hook did to the call takes effect. A hook that does not call ``next`` ends the operation
     with no row, or with those it gave. A relation read has no kind of its own, so these hooks do not fire on it. The ``query``
     hook, ``(state, model, next, sql, params)``, runs after ``find`` / ``findOne``, on a relation read and on
     :func:`raw_query`, on the statement with the conditions added; it may pass another ``sql`` / ``params``
     to ``next``. :func:`run_method` runs any hook with the arguments its caller gives.

## Runtime-issued tx-control IS middleware-visible (owner DECISION — full TS parity, all 5 languages)

The owner's decision (option A) is that runtime-issued tx-control MUST be middleware-visible in all 5
languages. So :func:`~litedbmodel_runtime.exec_context.with_transaction_decided` issues the isolation
``SET`` / ``BEGIN`` / ``COMMIT`` / ``ROLLBACK`` THROUGH the seam (:func:`~litedbmodel_runtime.exec_context.run`
on the PINNED tx ctx) — so a registered SQL middleware OBSERVES a real ``transaction()``'s BEGIN + COMMIT
(and ROLLBACK on error). The audited Phase A/B tx correctness is preserved: tx-control still runs on the
SAME owned/pinned ``TxConnection`` (never a new one), it is EXEMPT from the write=tx guard (issued via the
UNGUARDED ``run``, with no ``check_write`` before it), and the connection ownership / release-exactly-once /
destroy-on-poison (#78 pool-leak fix — now covering a failed BEGIN too) is unchanged. The ``TxConnection``
became the connection OWNER (acquire / release / discard); it no longer issues tx-control SQL itself.

## Registration + APPLIED ORDER (the 5-language contract — v1 ``DBModel.use`` parity)

:func:`use` / :func:`register_middleware` append to an ordered stack and return an un-register fn. The
stack is folded so the FIRST-registered middleware is the OUTERMOST wrapper: given ``use(A); use(B)`` a
statement runs ``A.before -> B.before -> «execute» -> B.after -> A.after``. The fold
(:meth:`~litedbmodel_runtime.exec_context.MiddlewareChain.wrap`) walks the stack from LAST to FIRST building ``next``,
so index 0 ends up OUTERMOST. This ORDER is the normative contract the ports reproduce.

## Per-execution-scope isolation (NOT a serializing process global) — design §4 last line

A middleware binds to the EXECUTION SCOPE, so concurrent requests/contexts never see each other's
middleware or per-request state. The TS reference uses ``AsyncLocalStorage``; the Python port uses
:mod:`contextvars` (per-thread + task-local): :func:`with_middleware_scope` runs a callback with an
ISOLATED registry copy. The isolation has TWO coupled parts:

  (a) the **registry (stack)** is scope-local — :func:`with_middleware_scope` seeds a COPY of the
      currently-visible stack, so app-wide registrations remain in effect but a ``use`` inside the scope
      mutates ONLY this scope;
  (b) the **per-middleware state** (keyed per-middleware) is scope-local too and **starts EMPTY per
      scope** — a fresh scope's registry copy copies ONLY the stack, NOT the state map, so each scope
      lazily builds its OWN fresh state instances (isolated across concurrent scopes with no cross-talk).

Absent an explicit scope, :func:`use` / :func:`register_middleware` mutates a process-global default
stack (the app-startup registration path).

## Native registration (design §4 "native 側でも登録可")

:func:`register_middleware` appends a middleware to the current scope's ctx chain in the native runtime
— the CHAIN CONTRACT + ORDER above are shared across the 5 languages; the middleware BODY is that
language's closure/impl. TS is the reference for the shape.
"""

from __future__ import annotations

import contextvars
import copy as _copy
import time
from typing import (
    Any,
    Callable,
    Dict,
    List,
    Mapping,
    Optional,
    Sequence,
    Tuple,
    TypeVar,
)

from ._cast import hex_text, text_of_hex
from .driver import run_in_connection_scope
from .exec_context import (
    ExecutionContext,
    Middleware as SqlMiddleware,
    Rows,
    StatementIntent,
    WRITE_INTENT,
    execute as _seam_execute,
    run as _seam_run,
)

# @implements REQ-1
_R = TypeVar("_R")

# @implements API-1
__all__ = [
    "SqlHook",
    "MiddlewareDescriptor",
    "MiddlewareHandle",
    "MiddlewareConfig",
    "METHOD_KINDS",
    "MethodCall",
    "WhereCall",
    "Registry",
    "current_registry",
    "with_middleware_scope",
    "Middleware",
    "active_sql_middlewares",
    "register",
    "use",
    "register_middleware",
    "create_middleware",
    "run_method",
    "LogEntry",
    "Logger",
    "RawResult",
    "raw_execute",
    "raw_query",
    "clear_middlewares",
]


# ── The SQL-level middleware (the seam's shape) ────────────────────────────────

# The SQL-level ``execute`` hook (design §4 level 1): ``(sql, params, next) -> T``. IDENTICAL to the
# seam's :data:`~litedbmodel_runtime.exec_context.Middleware` — aliased here so the middleware layer is
# the ONE import surface. ``next(sql, params)`` runs the rest of the chain + the connection-resolve
# terminal; a middleware may pass DIFFERENT sql/params (rewrite), skip ``next`` (short-circuit), or wrap
# the ``next`` call to time it.
# @implements GEN-13
SqlHook = SqlMiddleware


# ── Method-level hooks (design §4 level 2) — the operation a generated method runs ───────────────

# The method-hook keys: the kinds of the operations, then ``query``.
# @implements GEN-13
METHOD_KINDS: Sequence[str] = (
    "find",
    "findOne",
    "findById",
    "count",
    "create",
    "createMany",
    "update",
    "updateMany",
    "delete",
    "query",
)

# One method-level hook, as :func:`run_method` calls it: ``(model, next, *args) -> R``.
# @implements GEN-13
MethodHook = Callable[..., Any]


# @implements GEN-13
class MethodCall:
    """The argument a method hook of a kind gets from a generated method: its operation. It has the values the statement
    writes (:meth:`values`, :meth:`set`) and, after ``next``, the rows it gave (:attr:`rows`, :meth:`set_rows`)."""

    __slots__ = ("_columns", "_name", "_places", "_batch", "_params", "_parts", "_records", "_rows", "_given", "_rowless", "conditions")

    # @implements GEN-13
    def __init__(self, columns: str = "", name: str = "", places: str = "", params: Sequence[Any] = (), parts: Any = None, rowless: bool = False) -> None:
        # The names of the model's columns, joined with ",", as the generated method passes them.
        self._columns = columns
        # The model with the kind: `User.create`.
        self._name = name
        # Where the values of the columns are, as the emitter wrote them (`places` of src/scp/emit/emitter.ts).
        self._places = places
        # One param is the list of a column's values, one for each record.
        self._batch = name.endswith((".createMany", ".updateMany"))
        self._params = params
        self._parts = parts
        # The records of a batch, once a hook set a value of them.
        self._records: Optional[List[Any]] = None
        self._rows: Any = ()
        # A hook gave the rows; the statement gives none a hook could replace.
        self._given = False
        self._rowless = rowless or places.endswith("!")
        # The conditions the hooks added, ``(sql, params)`` each, in the order they were added.
        self.conditions: List[Tuple[str, Tuple[Any, ...]]] = []

    # @implements GEN-13
    def has_column(self, name: str) -> bool:
        """Whether the model has the column ``name`` — a whole name of the ones the generated method passes, so
        ``"id"`` is not ``"tenant_id"``. It reads them where they are and builds nothing."""
        columns, end = self._columns, len(name)
        at = columns.find(name) if end else -1
        while at >= 0:
            if (at == 0 or columns[at - 1] == ",") and (at + end == len(columns) or columns[at + end] == ","):
                return True
            at = columns.find(name, at + 1)
        return False

    # @implements GEN-13
    def values(self, column: str) -> Optional[List[Any]]:
        """The values the write gives ``column``: one for a create or an update, and one for each record of a createMany or
        an updateMany. ``None`` when the statement has no value of it: it does not write the column, or writes SQL to it."""
        place = self._place(column)
        if place is None:
            return None
        values = self._values_at(place[0], column)
        return [None if v is None else text_of_hex(v) for v in values] if place[2] else list(values)

    # @implements GEN-13
    def set(self, column: str, *values: Any) -> None:
        """Give ``column`` other values, before ``next``: one for every record, or as many as there are records. A value is
        what :meth:`WhereCall.where` binds: a time and a JSON document are text, and bytes are base64. It raises, and nothing is
        sent, when the
        statement does not write the column or the value cannot be another one: SQL, a key of an updateMany, a column some
        records leave out, or a value MySQL gives the primary keys back by."""
        place = self._place(column)
        if place is None:
            raise ValueError(f"litedbmodel middleware: {self._name} cannot set {column}: the statement has no value of the column")
        at, settable, in_hex = place
        if not settable:
            raise ValueError(f"litedbmodel middleware: {self._name} cannot set {column}: the value is a key of the statement, or some records leave it out")
        count = len(self._values_at(at, column))
        if len(values) not in (1, count):
            raise ValueError(f"litedbmodel middleware: {self._name} cannot set {column}: {len(values)} values for {count} records")
        given = list(values) * count if len(values) == 1 else list(values)
        if in_hex:
            given = [None if v is None else hex_text(v) for v in given]
        if at is None:
            self._records = [{**record, column: value} for record, value in zip(self._record_list(), given)]
            self._params = with_records(self._params, self._records)
            self._parts = self._parts and [{**part, "tailParams": with_records(part["tailParams"], self._records)} for part in self._parts]
            return
        value = given if self._batch else given[0]
        lists, i, k = at
        if i is None:
            self._params = [*self._params[:k], value, *self._params[k + 1 :]]
            return
        part = self._parts[lists]
        items = list(part["items"])
        params = items[i]["params"]
        items[i] = {**items[i], "params": [*params[:k], value, *params[k + 1 :]]}
        self._parts = [*self._parts[:lists], {**part, "items": items}, *self._parts[lists + 1 :]]

    # @implements GEN-13
    @property
    def rows(self) -> List[Dict[str, Any]]:
        """The rows the statement gave, after ``next``: those of a read, the primary keys of a write with ``returning``, and
        for a count one row with the column ``count``."""
        return list(self._rows)

    # @implements GEN-13
    def set_rows(self, rows: Sequence[Mapping[str, Any]]) -> None:
        """Give the caller ``rows`` in place of the statement's own, after ``next`` or without it. It raises when the caller
        gets no rows of the statement: a write without ``returning``, and a create on MySQL that gives back a key it was
        given."""
        if self._rowless:
            raise ValueError(f"litedbmodel middleware: {self._name} gives back no rows of its statement to replace")
        self._rows, self._given = rows, True

    # @implements GEN-13
    def _statement(self, keys: Any, opts: Any) -> Tuple[List[Any], Any, Any]:
        """The params, the ``keys`` and the ``opts`` of the statement with the values the hooks set. On MySQL the reads of
        ``keys`` take the records too."""
        if self._records is not None and keys is not None:
            keys = {k: {**v, "params": with_records(v["params"], self._records)} if isinstance(v, dict) else v for k, v in keys.items()}
        if self._parts:
            opts = {**opts, "parts": self._parts}
        return self._params, keys, opts

    # @implements GEN-13
    def _gave(self, rows: Any) -> None:
        """The statement gave ``rows``."""
        self._rows, self._given = rows, False

    # @implements GEN-13
    def _given_rows(self) -> Any:
        """The rows a hook gave in place of the statement's, or ``None``."""
        return self._rows if self._given else None

    # @implements GEN-13
    def _place(self, column: str) -> Optional[Tuple[Optional[Tuple[int, Optional[int], int]], bool, bool]]:
        """Where the value of ``column`` is — ``None``, a field of the records, or the part, its item and the param of it
        (no item: a param of the statement itself); whether a hook can set it; and whether it is bytes in hex."""
        for place in self._places.split(","):
            name, sep, at = place.partition("!") if "!" in place else place.partition("=")
            if not name or name != column:
                continue
            in_hex, at = at.endswith("x"), at.rstrip("x")
            if at == "@":
                return (None, sep == "=", in_hex) if self._record_list() else None
            found = self._param_at(int(at))
            return None if found is None else (found, sep == "=", in_hex)
        return None

    # @implements GEN-13
    def _param_at(self, n: int) -> Optional[Tuple[int, Optional[int], int]]:
        """The param numbered ``n`` through the whole statement; ``None`` when this call leaves it out."""
        if n < len(self._params):
            return 0, None, n
        n -= len(self._params)
        for p, part in enumerate(self._parts or ()):
            for i, item in enumerate(part["items"]):
                if n < len(item["params"]):
                    return None if item["skipped"] else (p, i, n)
                n -= len(item["params"])
            n -= len(part["tailParams"])
        return None

    # @implements GEN-13
    def _values_at(self, at: Optional[Tuple[int, Optional[int], int]], column: str) -> Sequence[Any]:
        if at is None:
            return [record[column] for record in self._record_list()]
        part, item, k = at
        value = self._params[k] if item is None else self._parts[part]["items"][item]["params"][k]
        return value if self._batch else [value]

    # @implements GEN-13
    def _record_list(self) -> Sequence[Any]:
        """The records of a batch, which a param of the statement or of one of its parts is."""
        for params in (self._params, *(part["tailParams"] for part in self._parts or ())):
            for p in params:
                if is_records(p):
                    return p
        return ()


# @implements GEN-13
def is_records(p: Any) -> bool:
    """Whether a param is the list of the records of a batch: no other param is a list of rows."""
    return isinstance(p, list) and len(p) > 0 and isinstance(p[0], dict)


# @implements GEN-13
def with_records(params: Sequence[Any], records: List[Any]) -> List[Any]:
    """``params`` with ``records`` for the list of them."""
    return [records if is_records(p) else p for p in params]


# @implements GEN-13
class WhereCall(MethodCall):
    """:class:`MethodCall` of an operation that has a WHERE (every kind but ``create`` / ``createMany``)."""

    __slots__ = ()

    # @implements GEN-13
    def where(self, sql: str, *params: Any) -> None:
        """Add ``sql`` (a ``?`` for each of ``params``) to the statement's WHERE, joined with ``AND``."""
        self.conditions.append((f"({sql})", params))  # it may have an OR


# ── The middleware descriptor (registration unit) ──────────────────────────────


# @implements GEN-13
class MiddlewareDescriptor:
    """A registered middleware: its (optional) SQL-level :data:`SqlHook` and its :data:`MethodHook` of each
    key. :func:`use` registers ONE of these. Built by :func:`create_middleware` from the ergonomic
    (v1-shaped) config; a hand-built descriptor is also accepted."""

    __slots__ = ("sql", "methods")

    # @implements GEN-13
    def __init__(self, sql: Optional[SqlHook] = None, methods: Optional[Mapping[str, MethodHook]] = None) -> None:
        self.sql = sql
        self.methods: Dict[str, MethodHook] = dict(methods) if methods else {}


# @implements GEN-13, MW-2
class MiddlewareHandle:
    """The registration handle returned by :func:`create_middleware`. :func:`use` / :func:`register_middleware`
    bind its ``descriptor`` to the ambient/scope-local registry, and :meth:`state` reads the CURRENT
    execution scope's state instance (v1 ``getCurrentContext()`` — a fresh per-scope copy of the config's
    ``state``, contextvars-isolated). ``descriptor`` is the underlying :class:`MiddlewareDescriptor`."""

    __slots__ = ("descriptor", "_token", "_fresh")

    # @implements GEN-13, MW-2
    def __init__(self, descriptor: MiddlewareDescriptor, token: object, fresh: Callable[[], Any]) -> None:
        self.descriptor = descriptor
        self._token = token
        self._fresh = fresh

    # @implements MW-2
    def state(self) -> Any:
        """The CURRENT execution scope's state instance (fresh per scope, v1 ``getCurrentContext()``)."""
        return current_registry().state_for(self._token, self._fresh)

    # @implements MW-2
    def reset_state(self) -> None:
        """Reset the current scope's state to a fresh copy of the initial state (testing convenience)."""
        current_registry().reset_state_for(self._token, self._fresh)


# ── The middleware registry (the ordered stack + scope-local isolation) ─────────


# @implements GEN-13, MW-2
class Registry:
    """The ordered middleware stack + per-scope state map. :meth:`use` appends (first-registered =
    outermost, §order), returning an un-register fn. :meth:`method_hooks` returns the
    folded-order slice :func:`run_method` consumes. A :class:`Registry` is EITHER the
    process-global default (app-startup registration) OR a per-execution-scope COPY pushed by
    :func:`with_middleware_scope` (concurrent isolation) — the two share this class; only their lifetime
    differs. The process-global default is not a scope and retains NO state (``retains_state=False``):
    outside a scope a state is fresh per access and retained nowhere (the TS reference / v1
    ``getCurrentContext()`` outside a request, #364)."""

    __slots__ = ("_stack", "_sql", "_methods", "_states")

    # @implements GEN-13, MW-2
    def __init__(self, retains_state: bool = True) -> None:
        # Replaced, never mutated, on (un)registration, so a statement reads the hooks and a per-request copy
        # shares them without building a list. ``_methods`` is empty while no method hook is registered.
        self._stack: Tuple[MiddlewareDescriptor, ...] = ()
        self._sql: Tuple[SqlHook, ...] = ()
        self._methods: Dict[str, Tuple[MethodHook, ...]] = {}
        # Per-scope STATE instances, keyed by the state-owning token a :func:`create_middleware`
        # descriptor carries. Because the Registry is itself per-execution-scope
        # (:func:`with_middleware_scope` pushes a COPY), the state map is scope-local too — so a
        # middleware's per-request state is isolated across concurrent scopes WITHOUT leaking. A fresh
        # scope's copy starts with an EMPTY state map (states are NOT copied — see :meth:`copy`), so each
        # scope lazily builds its OWN fresh state instances (the TS M5-isolation contract). ``None`` on
        # the process-global registry, which retains no state.
        self._states: Optional[Dict[object, Any]] = {} if retains_state else None

    # @implements MW-2
    def state_for(self, token: object, fresh: Callable[[], _R]) -> _R:
        """The current scope's state for ``token``, lazily created via ``fresh`` on first access. On a
        registry that retains no state, a fresh instance per access."""
        if self._states is None:
            return fresh()
        if token not in self._states:
            self._states[token] = fresh()
        return self._states[token]

    # @implements MW-2
    def reset_state_for(self, token: object, fresh: Callable[[], _R]) -> None:
        """Reset ``token`` s state in this scope to a fresh instance (testing convenience)."""
        if self._states is not None:
            self._states[token] = fresh()

    # @implements GEN-13
    def use(self, mw: MiddlewareDescriptor) -> Callable[[], None]:
        """Register ``mw`` (appended ⇒ outermost). Returns an idempotent un-register fn."""
        self._set_stack((*self._stack, mw))

        def unregister() -> None:
            self.remove(mw)

        return unregister

    # @implements GEN-13
    def _set_stack(self, stack: Tuple[MiddlewareDescriptor, ...]) -> None:
        self._stack = stack
        self._sql = tuple(mw.sql for mw in stack if mw.sql is not None)
        methods: Dict[str, Tuple[MethodHook, ...]] = {}
        for mw in stack:
            for key, hook in mw.methods.items():
                methods[key] = (*methods.get(key, ()), hook)
        self._methods = methods

    # @implements GEN-13
    def remove(self, mw: MiddlewareDescriptor) -> bool:
        """Remove ``mw`` (v1 ``removeMiddleware``). Returns whether it was present."""
        if mw not in self._stack:
            return False
        at = self._stack.index(mw)
        self._set_stack(self._stack[:at] + self._stack[at + 1 :])
        return True

    # @implements GEN-13
    def clear(self) -> None:
        """Drop every registration (v1 ``clearMiddlewares`` — testing)."""
        self._set_stack(())

    # @implements GEN-13
    def all(self) -> Sequence[MiddlewareDescriptor]:
        """The registered descriptors, registration order (index 0 = first = outermost)."""
        return self._stack

    # @implements GEN-13
    def method_hooks(self, key: str) -> Sequence[MethodHook]:
        """The method hooks of ``key`` (registration order), for the :func:`run_method` fold."""
        return self._methods.get(key, ())

    # @implements MW-2
    def copy(self) -> "Registry":
        """A shallow COPY that seeds an isolated per-scope registry: copies ONLY the stack, NOT the
        state map (a fresh scope starts with an EMPTY state map so each scope lazily builds its OWN
        fresh state — the TS M5 concurrent-isolation contract). App-wide registrations remain visible;
        per-scope state never bleeds across concurrent scopes."""
        r = Registry()
        r._stack, r._sql, r._methods = self._stack, self._sql, self._methods
        # r._states is intentionally left EMPTY — see the docstring (the isolation contract).
        return r


# The process-global default registry (app-startup registration with no explicit scope). Retains no state.
# @implements GEN-13, MW-2
_global_registry = Registry(retains_state=False)

# The per-execution-scope registry override (contextvars): present ⇒ ``use``/reads target THIS scope's
# copy. A concurrent scope (a distinct thread or asyncio task) sees its OWN value.
# @implements MW-2
_registry_scope: "contextvars.ContextVar[Optional[Registry]]" = contextvars.ContextVar(
    "litedbmodel_scp_middleware_registry", default=None
)


# @implements GEN-13, MW-2
def current_registry() -> Registry:
    """The registry the current execution scope resolves to: the contextvars override, else the global
    default."""
    r = _registry_scope.get()
    return r if r is not None else _global_registry


# @implements REQ-1, REQ-2, MW-2
def with_middleware_scope(fn: Callable[[], _R], inherit: bool = True) -> _R:
    """Run ``fn`` with an ISOLATED middleware registry (concurrent-request isolation, design §4). The
    scope seeds a COPY of the currently-visible registry (so app-wide registrations remain in effect) —
    copying ONLY the stack, so per-scope STATE starts EMPTY (the concurrent-isolation contract). Any
    ``use`` / per-request state inside ``fn`` mutates ONLY this scope; two concurrent
    :func:`with_middleware_scope` bodies never see each other's middleware or state. ``inherit=False``
    seeds an EMPTY registry instead. Restores the prior scope on exit (contextvars token reset), so it is
    thread-safe by construction.

    It is also the request's CONNECTION scope (see :func:`~litedbmodel_runtime.leaves.with_leaf_transport`):
    the leaves and transactions inside share one connection per pool, returned when ``fn`` ends."""
    seed = Registry() if not inherit else current_registry().copy()
    token = _registry_scope.set(seed)
    try:
        return run_in_connection_scope(fn)
    finally:
        _registry_scope.reset(token)


# @implements REQ-1
class Middleware:
    """The request-scope entry point of a batch or a queue worker (
    a request of a web application is a scope already, see :mod:`litedbmodel_runtime.web`)."""

    # @implements REQ-1, REQ-4, RW-2
    @staticmethod
    def run(fn: Callable[[], _R]) -> _R:
        """Run ``fn`` as ONE request: its SQL shares one connection per pool and the per-request middleware
        state is isolated (:func:`with_middleware_scope`); the connections return when ``fn`` ends. Once a
        database's writer was used (a transaction, ``with_writer``, a write), the later reads of that database
        stay on the writer until the scope ends."""
        return with_middleware_scope(fn)


# @implements GEN-13
def active_sql_middlewares() -> Sequence[SqlHook]:
    """The LIVE SQL-level middleware stack of the current execution scope — the source the ctx factories
    give their ``MiddlewareChain``. Resolved at EACH ``wrap`` (via
    :func:`~litedbmodel_runtime.exec_context.context_for_driver`), so registration after ctx construction,
    and per-scope registries, are both honored. Empty ⇒ the seam is a byte-identical passthrough."""
    r = _registry_scope.get()
    return (r if r is not None else _global_registry)._sql


# @implements GEN-13
def active_method_hooks() -> Mapping[str, Sequence[MethodHook]]:
    """The method hooks of the current execution scope by key — empty while none is registered, which is the
    one check a statement leaf makes for them."""
    r = _registry_scope.get()
    return (r if r is not None else _global_registry)._methods


# ── Registration surface (v1 ``DBModel.use`` parity) ───────────────────────────


# @implements GEN-13
def register(mw: MiddlewareDescriptor) -> Callable[[], None]:
    """Register a middleware DESCRIPTOR on the CURRENT scope's registry (the ambient per-scope one inside
    :func:`with_middleware_scope`, else the process-global default). Returns an un-register fn. The
    low-level surface; app code usually registers a :func:`create_middleware` handle via :func:`use`."""
    return current_registry().use(mw)


# @implements GEN-13
def use(mw: Any) -> Callable[[], None]:
    """Register a :func:`create_middleware` handle (or a raw :class:`MiddlewareDescriptor`) — v1
    ``DBModel.use``. Returns an un-register fn."""
    descriptor = mw.descriptor if isinstance(mw, MiddlewareHandle) else mw
    return register(descriptor)


# @implements GEN-13
def register_middleware(mw: Any) -> Callable[[], None]:
    """**Native registration** (design §4 "native 側でも登録可"): append ``mw`` (a
    :func:`create_middleware` handle or a raw :class:`MiddlewareDescriptor`) to the CURRENT scope's ctx
    chain in the Python runtime. The CHAIN CONTRACT + ORDER are the shared 5-language contract; the
    middleware BODY is a Python closure. Alias of :func:`use` under the port's native name (rust/go/php
    expose the same-named entry)."""
    return use(mw)


# @implements GEN-13, MW-2
class MiddlewareConfig:
    """The v1-shaped hook config :func:`create_middleware` consumes: the method hook of each key + the
    ``execute`` SQL hook + an optional per-scope ``state``.

    ``state``: per-scope initial state — a FRESH deep copy is bound to each execution scope (v1
    ``structuredClone`` of ``state``). Read via the handle's :meth:`~MiddlewareHandle.state`.

    ``execute``: the SQL-level hook in the v1 form ``execute(state, next, sql, params)`` (adapted to the
    seam's ``(sql, params, next)``); the state object is passed as the FIRST argument (the Python
    analogue of the TS ``this``-bound state).

    Each method hook is ``(state, model, next, *args) -> R`` (state-first)."""

    __slots__ = ("state", "execute") + tuple(METHOD_KINDS)

    # @implements GEN-13, MW-2
    def __init__(
        self,
        state: Optional[Any] = None,
        execute: Optional[Callable[..., Any]] = None,
        **methods: Callable[..., Any],
    ) -> None:
        self.state = state
        self.execute = execute
        for key in METHOD_KINDS:
            setattr(self, key, methods.get(key))
        unknown = set(methods) - set(METHOD_KINDS)
        if unknown:
            raise TypeError(f"create_middleware: unknown method-hook kind(s) {sorted(unknown)}")


# @implements GEN-13, MW-2
def create_middleware(
    config: Optional[MiddlewareConfig] = None,
    *,
    state: Optional[Any] = None,
    execute: Optional[Callable[..., Any]] = None,
    **methods: Callable[..., Any],
) -> MiddlewareHandle:
    """Build a :class:`MiddlewareHandle` from a v1-shaped config (v1 ``createMiddleware`` parity). Accepts
    EITHER a :class:`MiddlewareConfig` OR keyword args (``state=`` / ``execute=`` / the method hook of each
    key). Each hook is passed the CURRENT execution scope's state instance as its FIRST argument (a
    fresh :func:`copy.deepcopy` of ``state`` per scope, contextvars-isolated — the Python analogue of the
    TS ``this``-bound state). The ``execute`` hook is adapted from the config's ``(state, next, sql,
    params)`` shape to the seam's ``(sql, params, next)`` order."""
    if config is None:
        config = MiddlewareConfig(state=state, execute=execute, **methods)

    # Per-scope state: keyed on THIS unique token in the CURRENT scope's registry. Because the registry
    # is itself per-execution-scope (:func:`with_middleware_scope` pushes a fresh copy with an EMPTY state
    # map), each scope lazily builds its OWN state instance — isolated across concurrent scopes. First
    # access in a scope deep-copies the initial state (v1 ``structuredClone``).
    token = object()
    initial = config.state

    def fresh_state() -> Any:
        return _copy.deepcopy(initial) if initial is not None else {}

    def state_now() -> Any:
        return current_registry().state_for(token, fresh_state)

    # SQL-level hook: adapt config ``(state, next, sql, params)`` -> seam ``(sql, params, next)``; bind
    # the per-scope state in as the first arg.
    sql_hook: Optional[SqlHook] = None
    cfg_execute = config.execute
    if cfg_execute is not None:

        def sql_hook_impl(s: str, p: Sequence[Any], next_: Callable[..., Any]) -> Any:
            def adapted_next(ns: str, np: Optional[Sequence[Any]] = None) -> Any:
                return next_(ns, np if np is not None else [])

            return cfg_execute(state_now(), adapted_next, s, p)

        sql_hook = sql_hook_impl

    methods_map: Dict[str, MethodHook] = {}
    for key in METHOD_KINDS:
        fn = getattr(config, key)
        if fn is not None:

            def make(fn_: Callable[..., Any]) -> MethodHook:
                def method_hook(model: Any, next_: Callable[..., Any], *args: Any) -> Any:
                    return fn_(state_now(), model, next_, *args)

                return method_hook

            methods_map[key] = make(fn)

    descriptor = MiddlewareDescriptor(sql=sql_hook, methods=methods_map)
    return MiddlewareHandle(descriptor, token, fresh_state)


# @implements GEN-13
def run_method(key: str, model: Any, core: Callable[..., _R], args: Sequence[Any]) -> _R:
    """Run ``core(*args)`` inside the current scope's method hooks of ``key``, the first registered
    outermost: each is called ``(model, next, *args)``, and ``next(*args)`` runs the rest of the chain and
    then ``core``."""
    next_: Callable[..., Any] = core
    for hook in reversed(current_registry().method_hooks(key)):

        def wrapped(*a: Any, _hook: MethodHook = hook, _inner: Callable[..., Any] = next_) -> Any:
            return _hook(model, _inner, *a)

        next_ = wrapped
    return next_(*args)


# ── D3: the standard Logger middleware (SQL / params / timing) ──────────────────


# @implements MW-5
class LogEntry:
    """One logged statement: the SQL, its params, and the wall-clock ms ``next`` took (v1 Logger
    parity)."""

    __slots__ = ("sql", "params", "duration_ms")

    # @implements MW-5
    def __init__(self, sql: str, params: Sequence[Any], duration_ms: float) -> None:
        self.sql = sql
        self.params = params
        self.duration_ms = duration_ms

    # @implements MW-5
    def __repr__(self) -> str:  # pragma: no cover - debug aid
        return f"LogEntry(sql={self.sql!r}, params={self.params!r}, duration_ms={self.duration_ms})"


# @implements MW-5
def Logger(
    sink: Optional[Callable[[LogEntry], None]] = None,
    console: bool = False,
    now: Optional[Callable[[], float]] = None,
) -> MiddlewareHandle:
    """The standard **Logger middleware** (design §4): a
    SQL-level hook that records the SQL, its params, and the wall-clock ms each statement takes. Every
    statement through the seam — read, write, relation-batch, AND tx-control (the runtime BEGIN / COMMIT
    / ROLLBACK / isolation SET a ``transaction()`` brackets) — is logged (it is an ``execute``-level
    hook). Register it with :func:`use`: ``use(Logger(sink=...))``. Timing brackets the
    ``next`` call, so it measures the connection execute (chain remainder included), NOT just the log call.

    The per-scope log history lives on the handle's ``state()['entries']`` (v1
    ``getCurrentContext().getLogs()``), so concurrent requests each collect their OWN entries
    (contextvars-isolated). Outside a :func:`with_middleware_scope` no entry is kept; ``sink`` still sees
    each one. ``now`` is an injectable clock (tests); defaults to a monotonic ms clock."""
    clock = now if now is not None else (lambda: time.perf_counter() * 1000.0)

    def execute_hook(st: Dict[str, Any], next_: Callable[..., Any], sql: str, params: Sequence[Any]) -> Any:
        entries: List[LogEntry] = st["entries"]
        started = clock()
        try:
            result = next_(sql, params)
        finally:
            # Record even if ``next`` raised — timing brackets the whole call. The Python seam is
            # synchronous (there is ONE interface, no async twin), so no thenable branch is needed.
            entry = LogEntry(sql, params, clock() - started)
            entries.append(entry)
            if sink is not None:
                sink(entry)
            if console:
                print(f"[scp] {sql} ({entry.duration_ms}ms) params={list(params)!r}")
        return result

    return create_middleware(state={"entries": []}, execute=execute_hook)


# ── D3: raw execute / query THROUGH the seam ────────────────────────────────────
#
# A public raw statement API that goes through the exec-context seam, so a registered SQL-level
# middleware sees it AND connection routing / an ambient transaction still apply (design §4 D3). It is a
# thin front over the seam's :func:`~litedbmodel_runtime.exec_context.execute` /
# :func:`~litedbmodel_runtime.exec_context.run` — the SAME central point every ORM-generated statement
# uses. :func:`raw_query` runs inside the ``query`` method hooks.

import re as _re

# Does ``sql`` return rows (SELECT / …RETURNING / WITH…SELECT / SHOW / PRAGMA / VALUES / EXPLAIN / TABLE)?
# @implements RAW-2
_RETURNS_ROWS_RE = _re.compile(r"^\s*(select|with|show|pragma|values|explain|table)\b", _re.IGNORECASE)
# @implements RAW-2, TX-9-1
_RETURNING_RE = _re.compile(r"\breturning\b", _re.IGNORECASE)


# @implements RAW-2
def _returns_rows(sql: str) -> bool:
    return bool(_RETURNS_ROWS_RE.match(sql)) or bool(_RETURNING_RE.search(sql))


# A row lock (FOR UPDATE / FOR NO KEY UPDATE / FOR SHARE / FOR KEY SHARE / LOCK IN SHARE MODE) or an INTO
# anywhere: such a SELECT locks rows or writes, so it is not read-only.
# @implements TX-9-1, SQL-3
_LOCK_OR_INTO_RE = _re.compile(
    r"\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b|\block\s+in\s+share\s+mode\b|\binto\b",
    _re.IGNORECASE,
)
# @implements TX-9-1, SQL-3
_WITH_EXPLAIN_RE = _re.compile(r"^\s*(with|explain)\b", _re.IGNORECASE)
# @implements TX-9-1, SQL-3
_DATA_MODIFYING_RE = _re.compile(r"\b(insert|update|delete|merge)\b", _re.IGNORECASE)
# @implements TX-9-1, SQL-3
_READ_LEADING_RE = _re.compile(r"^\s*(select|show|pragma|values|table)\b", _re.IGNORECASE)


# @implements TX-9-1, SQL-3
def _is_read_only_statement(sql: str) -> bool:
    """Is ``sql`` certainly read-only — may it go to the reader? Anything not certain takes the write
    intent. A WITH / EXPLAIN statement is read-only only if it carries no insert / update / delete / merge
    word (a data-modifying CTE writes; EXPLAIN ANALYZE runs the statement). Mirrors the TS
    ``isReadOnlyStatement``."""
    if _LOCK_OR_INTO_RE.search(sql):
        return False
    if _WITH_EXPLAIN_RE.match(sql):
        return not _DATA_MODIFYING_RE.search(sql)
    return bool(_READ_LEADING_RE.match(sql)) and not _RETURNING_RE.search(sql)


# @implements RAW-2
class RawResult:
    """The raw-statement result: a row list (for a row-returning statement) plus the affected-rows count
    (mirrors v1 ``ExecuteResult {rows, rowCount}``). A non-row statement resolves ``rows=[]``."""

    __slots__ = ("rows", "row_count")

    # @implements RAW-2
    def __init__(self, rows: Rows, row_count: Optional[int]) -> None:
        self.rows = rows
        self.row_count = row_count


# @implements TX-9-1, RAW-2
def raw_execute(
    ctx: ExecutionContext,
    sql: str,
    params: Sequence[Any] = (),
    write: bool = False,
    db: Optional[str] = None,
) -> RawResult:
    """Raw ``execute(sql, params)`` THROUGH the seam (design §4 D3): a registered SQL-level middleware
    intercepts it, connection routing resolves the connection, and an ambient transaction (if the ctx is
    tx-scoped) applies — because it is the SAME ``execute``/``run`` seam the ORM uses, not a direct driver
    call. A row-returning statement runs ``execute``; a non-returning one runs ``run`` (the WRITE seam). A
    row-returning statement takes the write intent (writer routing / tx connection) unless it is certainly
    read-only (:func:`_is_read_only_statement`: ``INSERT … RETURNING`` and ``SELECT … FOR UPDATE`` go to
    the writer); ``write`` forces the write intent; ``db`` names the connection (``None`` ⇒ the default).
    Mirrors the TS ``rawExecute``."""
    if _returns_rows(sql):
        rows = _seam_execute(ctx, sql, params, StatementIntent(write or not _is_read_only_statement(sql), db))
        return RawResult(rows, len(rows))
    try:
        info = _seam_run(ctx, sql, params, WRITE_INTENT if db is None else StatementIntent(True, db))
    except Exception:
        ctx.ran_by_hand(sql, failed=True)
        raise
    ctx.ran_by_hand(sql)
    return RawResult([], info.changes)


# @implements RAW-2
def raw_query(ctx: ExecutionContext, sql: str, params: Sequence[Any] = ()) -> Rows:
    """:func:`raw_execute` for a statement whose rows are all it returns, run inside the ``query`` method
    hooks (``model`` is ``None``), which may pass another ``sql`` / ``params`` on."""
    return run_method("query", None, lambda s, p: raw_execute(ctx, s, p).rows, [sql, params])


# @implements GEN-13, API-1
def clear_middlewares() -> None:
    """Take off every middleware registered outside a scope. A scope that is open keeps the ones it started with until it
    ends. One middleware is taken off by the function :func:`use` returned."""
    _global_registry.clear()
