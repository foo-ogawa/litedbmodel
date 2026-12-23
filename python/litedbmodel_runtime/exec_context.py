"""litedbmodel v2 SCP — the **ExecutionContext + central execute/run seam** (Phase A / #78, python).

The Python port of the TS contract-defining artifact ``src/scp/exec-context.ts`` (#75), mirroring the
rust port ``rust/litedbmodel_runtime/src/exec_context.rs`` (#76) and the go port
``go/litedbmodel_runtime/exec_context.go`` (#77). It replaces the raw ``driver: Driver`` threaded
through the central functions (:func:`execute` / :func:`run` / :func:`run_guarded`)
with an :class:`ExecutionContext` that carries:

  1. a **connection provider** — :meth:`ExecutionContext.connection_for` ``(intent)`` resolves WHICH
     connection a statement runs on (the tx-owned connection, else the primary driver; Phase A wires
     only the tx-owned + single-DB cases, reader/writer/named-DB are B/C/D on this seam);
  2. a **middleware chain** — :attr:`ExecutionContext.middleware`, wrapping every SQL (empty in
     Phase A = passthrough; the registration API is Phase D — this is only the hook point);
  3. a **pinned tx connection** — a tx-scoped ctx pins ONE owned connection so every statement of the tx's own database
     in a transaction body runs on it — a statement naming a DIFFERENT database is rejected
     (per-execution connection ownership, §3).

## The central seam (§2) — ALL SQL funnels through here

::

    execute(ctx, sql, params) -> Rows      # SELECT / RETURNING reads
    run(ctx, sql, params)     -> RunInfo   # INSERT/UPDATE/DELETE, BEGIN/COMMIT/ROLLBACK
    fetch(ctx, sql, params)   -> tuples    # execute, with the rows as the driver's tuples

They do the SAME three things, in order:
  ① run the middleware chain (empty ⇒ passthrough, behavior unchanged);
  ② resolve the connection via ``ctx.connection_for(intent)``;
  ③ execute on that connection (the ONLY driver contact point).

Every direct ``driver.prepare(sql).all()/run()`` in the read / tx / relation path is replaced by a
call through this seam. A ``grep`` for ``.prepare(`` outside the connection adapters (this module's
:class:`DriverConnection` and the driver ``begin_tx`` handles) comes up empty in the runtime SQL
path — that is the AC.

## ONE interface, not sync/async-bifurcated (contract flag)

The TS reference bifurcates into ``ExecutionContext``/``execute`` (better-sqlite3, sync) and
``AsyncExecutionContext``/``executeAsync`` (pg/mysql2, async) because that split is TS-runtime
specific. Per the #78 contract flags the Python port **collapses to ONE interface**: Python's DB-API
is synchronous (stdlib ``sqlite3`` / psycopg / PyMySQL all block), so there is exactly ONE
:class:`ExecutionContext` / one :func:`execute` / one :func:`run`. There is likewise **no
``executeSafeIntegers``** — that is a better-sqlite3 #59 BIGINT toggle; bc-Python evaluates integers
to a plain unbounded ``int`` and PG/MySQL return BIGINT as ``int``/``str`` natively, so the read seam
is a plain execute.

## Per-execution connection ownership (§3) — the concurrent-tx fix

A transaction acquires ONE connection via :meth:`Driver.begin_tx` (a :class:`TxConnection` owned
handle — the Python analogue of v1 ``PoolTransaction`` / go's ``*sql.Tx``), pins it into a tx-scoped
:class:`ExecutionContext` **propagated via** :data:`contextvars.ContextVar` (§3), runs its body (every
statement resolves that connection via ``connection_for``), COMMITs/ROLLBACKs on the SAME owned
connection, and releases it (back to the pool, or destroyed if poisoned). Concurrent transactions —
on distinct threads, each with its OWN ``contextvars`` copy — acquire DISTINCT pooled connections ⇒
isolated. There is NO driver-global single-slot writer (the removed ``_PooledDriver._writer`` slot on
the PG/MySQL drivers was exactly the shared-slot model that corrupts concurrent transactions).
"""

from __future__ import annotations

import contextvars
import threading
import time
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple, TypeVar, Union

from .driver import Driver, RunInfo, SqliteDriver, TxConnection, _Statements, is_runtime_driver
from .errors import (
    TransactionClosedError,
    TransactionRolledBackError,
    WriteInReadOnlyContextError,
    WriteOutsideTransactionError,
    error_number,
)
from .tx_options import (
    IsolationLevel,
    TransactionOptions,
    is_connection_error,
    is_retryable_tx_error,
    isolation_prelude,
)

Rows = List[Any]
_T = TypeVar("_T")


# ── Statement intent (§5) ──────────────────────────────────────────────────────


class StatementIntent:
    """What a statement needs from the connection provider (§3): whether it writes (so it must go to
    a writer / the tx-owned connection, never a read replica) and an optional named DB (multi-DB
    routing, Phase B). Phase A resolves only ``write`` (tx-owned vs. primary) and ignores ``db``
    (single DB); the field is in the contract now so B/C/D extend the resolver — not the seam.
    """

    __slots__ = ("write", "db")

    def __init__(self, write: bool = False, db: Optional[str] = None) -> None:
        self.write = write
        self.db = db

    @classmethod
    def read(cls) -> "StatementIntent":
        """A read intent (``write=False``, primary DB)."""
        return cls(write=False)

    @classmethod
    def write_(cls) -> "StatementIntent":
        """A write intent (``write=True``, primary DB)."""
        return cls(write=True)


# The shared, immutable Phase A intents (no per-call allocation).
READ_INTENT = StatementIntent.read()
WRITE_INTENT = StatementIntent.write_()


# ── The ONE driver contact point (§5) — a Connection ──────────────────────────


class Connection:
    """The ONE driver contact point (§5): a resolved connection a statement runs on. Outside a tx
    this is the primary :class:`Driver` (each ``prepare`` = one pooled connection per call for a live
    driver; the SAME in-proc connection for SQLite); inside a tx it is the tx-owned
    :class:`TxConnection` handle. The seam is the ONLY caller; the runtime SQL path never touches a
    ``driver.prepare(...)`` directly.
    """

    def execute(self, sql: str, params: Sequence[Any]) -> Rows:
        """Run a SELECT / RETURNING statement; return the raw rows."""
        raise NotImplementedError

    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        """Run a non-returning write / DDL / tx-control statement; return the affected summary."""
        raise NotImplementedError

    def fetch(
        self, sql: str, params: Sequence[Any], columns: Optional[Sequence[str]] = None, names: Optional[List[str]] = None
    ) -> Sequence[Tuple[Any, ...]]:
        """The rows of :meth:`execute` as tuples: in ``columns`` order, or — with ``names``, which receives
        them — in the order of the rows' own names. The runtime's connections override it to hand over the
        driver's tuples, which are in SELECT order already."""
        return row_tuples(self.execute(sql, params), columns, names)


class _Absent:
    """The cell of a column a row does not have (:data:`ABSENT`)."""

    __slots__ = ()

    def __repr__(self) -> str:
        return "ABSENT"


#: What :func:`row_tuples` puts where a row lacks a column.
ABSENT = _Absent()


def row_tuples(
    rows: Sequence[Mapping[str, Any]], columns: Optional[Sequence[str]], names: Optional[List[str]] = None
) -> List[Tuple[Any, ...]]:
    """Dict rows — a middleware's, or a caller-supplied driver's — as tuples, read by NAME: such a row's keys
    may be in any order, and it may add or lack one."""
    if names is not None:
        names.extend(dict.fromkeys(name for row in rows for name in row))
        columns = names
    return [tuple([row.get(c, ABSENT) for c in columns or ()]) for row in rows]


class DriverConnection(Connection):
    """Adapt a raw :class:`Driver` to the :class:`Connection` seam (the ONE driver contact for the
    non-tx path). ``execute``/``run`` are the SAME ``driver.prepare(sql).all()/run()`` the runtime
    used directly before the seam — so a ctx built via :func:`context_for_driver` is byte-identical to
    the old raw-driver path (the backward-compat wrapper, §6). It is the ONE place a
    ``driver.prepare()`` is issued on the non-tx path.
    """

    __slots__ = ("_driver",)

    def __init__(self, driver: Driver) -> None:
        self._driver = driver

    def execute(self, sql: str, params: Sequence[Any]) -> Rows:
        return self._driver.prepare(sql).all(params)

    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        return self._driver.prepare(sql).run(params)

    def fetch(
        self, sql: str, params: Sequence[Any], columns: Optional[Sequence[str]] = None, names: Optional[List[str]] = None
    ) -> Sequence[Tuple[Any, ...]]:
        if is_runtime_driver(self._driver):
            return self._driver.fetch(sql, params, columns, names)
        return super().fetch(sql, params, columns, names)


# @implements FR-301, FR-302
class _TxBodyConnection(Connection):
    """The :class:`Connection` the ctx of a transaction pins: a view over the transaction's OWNED
    :class:`TxConnection`, on which every statement of the tx's own database runs (one naming a DIFFERENT database is
    rejected before it gets here).

    It hands statements on until :meth:`settle`, then refuses each with :class:`TransactionClosedError` (#330). The
    lock is held while a statement runs, so :meth:`settle` waits for one in flight and none slips in after it. The
    runtime's own BEGIN/COMMIT/ROLLBACK go to the :class:`TxConnection` itself.

    A failed statement is kept in ``failure``. When the database rolled the transaction back with it (``rolled_back``),
    the connection commits every further statement by itself, so each is refused with
    :class:`TransactionRolledBackError`; the lock is still held then, so none slips in before."""

    __slots__ = ("_tx", "_lock", "_closed", "settled", "failure", "rolled_back")

    def __init__(self, tx: TxConnection) -> None:
        self._tx = tx
        self._lock = threading.Lock()
        self._closed = self.settled = False
        self.failure: Optional[BaseException] = None
        self.rolled_back = False

    def execute(self, sql: str, params: Sequence[Any]) -> Rows:
        with self._lock:
            if self._closed:
                raise self._refusal()
            try:
                return self._tx.all(sql, params)
            except BaseException as error:
                self._failed(error)
                raise

    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        with self._lock:
            if self._closed:
                raise self._refusal()
            try:
                return self._tx.run(sql, params)
            except BaseException as error:
                self._failed(error)
                raise

    def _refusal(self) -> Exception:
        if self.rolled_back and self.failure is not None and not self.settled:
            return TransactionRolledBackError(self.failure)
        return TransactionClosedError()

    def _failed(self, error: BaseException) -> None:
        # PostgreSQL answers every statement after the failed one with 25P02: the first is the cause.
        if self.failure is None or error_number(error) != "25P02":
            self.failure = error
        if isinstance(self._tx, _Statements) and self._tx.rolled_back_by(error):
            self.rolled_back = self._closed = True

    def aborted(self) -> bool:
        """After a failure: will the database answer COMMIT with a rollback?"""
        return isinstance(self._tx, _Statements) and self._tx.aborted()

    def fetch(
        self, sql: str, params: Sequence[Any], columns: Optional[Sequence[str]] = None, names: Optional[List[str]] = None
    ) -> Sequence[Tuple[Any, ...]]:
        if not isinstance(self._tx, _Statements):
            return super().fetch(sql, params, columns, names)
        # The rows are all received and the cursor closed before the lock is released, so the caller can run
        # another statement of the same transaction while it reads them.
        with self._lock:
            if self._closed:
                raise self._refusal()
            try:
                return self._tx.fetch(sql, params, columns, names)
            except BaseException as error:
                self._failed(error)
                raise

    def settle(self) -> bool:
        """Close the connection to the body; return True when a statement was unfinished at that moment (idempotent).
        The lock is held for as long as one is, and those waiting for it are refused when they get it. An exception
        that comes from outside (a signal) never leaves the lock taken: the transaction settles once more then."""
        self._closed = self.settled = True
        unfinished = self._lock.locked()
        with self._lock:  # wait for the statement in flight
            pass
        return unfinished

# ── Middleware chain (§4) — the hook point (empty in Phase A) ──────────────────

# The terminal of a middleware chain: resolve the connection + execute (the seam's ②③).
SeamNext = Callable[[str, Sequence[Any]], _T]
# One middleware: wrap a statement, delegating to `next` (Phase D supplies the registration API).
Middleware = Callable[[str, Sequence[Any], "SeamNext[Any]"], Any]
# A source of the CURRENT SQL-level middleware stack, resolved at `wrap` time (§4, Phase D). A ctx
# built by the backward-compat factories carries a source that reads the ambient/scope-local
# ``middleware`` registry — so a middleware registered AFTER the ctx was built (the normal
# ``register_middleware(...)``-then-query order) is still seen, and a per-scope registry override
# (concurrent-request isolation) is honored. Absent ⇒ a fixed (possibly empty) stack.
MiddlewareStackSource = Callable[[], Sequence[Middleware]]


#: Has a middleware EVER been registered in this process? Until then every registry is empty, so a statement
#: reads this one variable instead of its scope's registry.
middleware_registered = False


def note_middleware_registered() -> None:
    """(Called by every registration.)"""
    global middleware_registered
    middleware_registered = True


def _no_middlewares() -> Sequence[Middleware]:
    return ()


# @implements FR-902
# @implements FR-903
class MiddlewareChain:
    """The ordered middleware chain a ctx carries (§4). :meth:`wrap` folds the middlewares around
    ``next`` (the connection-resolve + execute terminal). An EMPTY chain is a pure passthrough —
    ``wrap`` returns ``next(sql, params)`` verbatim, so Phase A behavior is byte-identical. The chain
    is generic over the seam result type so ONE shape serves both the read (``Rows``) and write
    (``RunInfo``) seams.

    The stack is EITHER a fixed list (Phase A: an empty passthrough) OR a
    :data:`MiddlewareStackSource` callable resolved at EACH :meth:`wrap` (Phase D: the live
    ``middleware`` registry of the current execution scope) — so a middleware registered via
    ``register_middleware(...)`` AFTER the ctx was built is still honored, and per-execution-scope
    registries (concurrent isolation) resolve correctly. An empty resolved stack is a guaranteed
    byte-identical passthrough (the conformance/livedb runners register none).
    """

    __slots__ = ("_source", "only_registered")

    def __init__(self, stack_or_source: Union[Sequence[Middleware], MiddlewareStackSource, None] = None) -> None:
        if stack_or_source is None:
            self._source: MiddlewareStackSource = _no_middlewares
        elif callable(stack_or_source):
            self._source = stack_or_source
        else:
            fixed = list(stack_or_source)
            self._source = (lambda: fixed) if fixed else _no_middlewares
        #: Does this chain hold nothing but what is registered through :mod:`~litedbmodel_runtime.middleware` (or
        #: nothing at all)? Then it is empty for as long as :data:`middleware_registered` is False.
        self.only_registered = self._source is _no_middlewares or self._source is _active_sql_middlewares

    @property
    def is_empty(self) -> bool:
        """Is the chain empty RIGHT NOW (⇒ this ``wrap`` is a guaranteed passthrough)?"""
        return len(self._source()) == 0

    def wrap(self, sql: str, params: Sequence[Any], next_: "SeamNext[_T]") -> _T:
        """Fold the chain around ``next_``, then invoke it. Empty ⇒ ``next_(sql, params)`` verbatim."""
        return self.fold(self._source(), sql, params, next_)

    def current(self) -> Sequence[Middleware]:
        """The middlewares of THIS moment, for :meth:`fold`."""
        return self._source()

    @staticmethod
    def fold(stack: Sequence[Middleware], sql: str, params: Sequence[Any], next_: "SeamNext[_T]") -> _T:
        """:meth:`wrap` over an already-read ``stack``."""
        if not stack:
            return next_(sql, params)
        fn: SeamNext[Any] = next_
        for i in range(len(stack) - 1, -1, -1):
            mw = stack[i]
            inner = fn

            def wrapped(s: str, p: Sequence[Any], _mw: Middleware = mw, _inner: SeamNext[Any] = inner) -> Any:
                return _mw(s, p, _inner)

            fn = wrapped
        return fn(sql, params)


# The shared empty (Phase A) middleware chain — a passthrough so a caller can build a ctx without
# owning a chain. The Phase D backward-compat factories build a chain sourced from the active registry.
_EMPTY_CHAIN = MiddlewareChain()


# ── The ExecutionContext (§2 / §5) — ONE interface ────────────────────────────


class ExecutionContext:
    """The execution context threaded through the central execute/run/run_guarded
    seam in place of a raw :class:`Driver`. It carries the
    connection provider (the primary driver + an optional pinned tx connection), the middleware chain,
    and derives a tx-scoped ctx via :meth:`with_connection`.

    ctx propagation (§3, Python-idiomatic) is via a module-level :data:`contextvars.ContextVar`: a
    transaction pins its owned connection into a derived ctx and runs the body inside
    :func:`run_with_pinned_context`, so a concurrent execution scope (a distinct thread) sees its OWN
    contextvar value — its own tx connection — never another's. The pin is keyed by the ctx's owner
    (:meth:`pin_owner`), so a ctx of another owner (another database) never sees it.

    ## Phase C routing (#90) — reader/writer + named-DB + writer-sticky

    An OPTIONAL ``routing`` (a ``litedbmodel_runtime.connection_routing.RoutingConfig``) completes
    ``connection_for``'s resolution steps 2-4 (reader/writer split, named-DB, writer-sticky). Absent ⇒
    the byte-identical Phase A/B single-``driver`` path (``context_for_driver`` builds NO routing). The
    active-tx pin STILL comes first (step 1) — a transaction runs entirely on ONE pinned writer
    connection, so a statement naming a DIFFERENT database is rejected there rather than routed. Only when
    routing IS present does ``connection_for`` consult the registry; the driver-only ctors keep working
    unchanged.
    """

    __slots__ = ("_driver", "middleware", "_pinned", "_read_only", "_routing", "_connection", "_scope_connections")

    def __init__(
        self,
        driver: Optional[Driver],
        middleware: MiddlewareChain,
        pinned: Optional[Connection] = None,
        read_only: bool = False,
        routing: Optional[Any] = None,
        connection: Optional[str] = None,
    ) -> None:
        self._driver = driver
        self.middleware = middleware
        # The pinned tx connection (present ⇒ a tx-scoped ctx; every statement
        # of the tx's own database (an unnamed one, or one naming that database) resolves it).
        self._pinned = pinned
        # The READ-ONLY marker (Phase B / #84 write=tx guard — mirror v1 `withWriter` / the TS
        # `withReadOnly` ALS marker / rust/go `read_only`): a write in a read-only-scoped ctx is
        # REJECTED (WriteInReadOnlyContextError). Derived via `with_read_only`.
        self._read_only = read_only
        # Phase C (#90): the OPTIONAL routing config (registry + writer-sticky clock). None ⇒ the
        # single-driver Phase A/B path (byte-identical). Typed loosely (Any) to avoid a circular import
        # with connection_routing (which imports Connection/StatementIntent from here).
        self._routing = routing
        # Phase C-2: the named-DB this ctx's transactions route to (the tx acquires from THIS named
        # connection's writer pool). None ⇒ the default connection. Ignored when routing is None.
        self._connection = connection
        self._scope_connections: Optional[Tuple[Any, Any]] = None

    @property
    def driver(self) -> Optional[Driver]:
        """The primary driver (for the pooled read fan-out, which needs a thread-shared driver — the
        tx path never fans out, so this is the non-tx provider). ``None`` for a routing-only ctx built
        via ``set_config`` (the routed tx path acquires from the target connection's writer pool)."""
        return self._driver

    @property
    def routing(self) -> Optional[Any]:
        """The Phase C routing config (registry + writer-sticky clock), or ``None`` on the single-driver
        Phase A/B path."""
        return self._routing

    def pin_owner(self) -> object:
        """The identity a transaction pinned for this ctx is keyed by (:func:`current_context`). On the
        single-driver path it is the driver: every ctx over that driver (each :func:`context_for_driver`
        of it, every derivation) shares its connection and so its transaction. On a routed ctx it is the
        routing config: a routed transaction opens on the writer of a NAMED connection, so no single
        driver names it; every ctx over this config joins it, while a ctx over another config does not."""
        return self._routing if self._routing is not None else self._driver

    def in_transaction(self) -> bool:
        """Is this a tx-scoped ctx (a pinned connection is present)? :func:`check_write_allowed` reads it, and the
        public :func:`transaction` boundary for NESTED-tx join detection."""
        return self._pinned is not None

    def read_only(self) -> bool:
        """Is this a READ-ONLY-scoped ctx (Phase B / #84 write=tx guard)? A write here is REJECTED
        (:class:`WriteInReadOnlyContextError`). Derived via :meth:`with_read_only`."""
        return self._read_only

    def with_read_only(self) -> "ExecutionContext":
        """Derive a READ-ONLY-scoped ctx (mirror v1 ``withWriter`` / the TS ``withReadOnly`` / rust/go
        ``with_read_only``): reads are allowed, but a write (:func:`check_write_allowed`) is rejected with
        :class:`WriteInReadOnlyContextError`. A tx-scoped ctx INHERITS its pinned connection + driver +
        middleware; a Transaction() opened inside a read-only scope stays read-only (v1 parity)."""
        return ExecutionContext(
            self._driver, self.middleware, self._pinned, read_only=True, routing=self._routing, connection=self._connection
        )

    def connection_for(self, intent: StatementIntent = READ_INTENT) -> Connection:
        """Resolve WHICH connection a statement runs on (§3). Resolution order (first match wins):

          1. the tx-owned (pinned) connection — inside a tx it serves every statement of the tx's own database,
             because a transaction is ONE
             connection. A statement naming a DIFFERENT database than the transaction opened on therefore
             cannot be honored and is LOUD (:func:`~litedbmodel_runtime.connection_routing.assert_tx_db_agrees`);
             an unnamed one, and one naming the SAME database, run on the pin.
          2-4. when Phase C routing is present: named-DB → reader/writer split → writer-sticky/withWriter
             (:func:`litedbmodel_runtime.connection_routing.resolve_pool`), running the statement on ONE
             pooled connection per statement (the read fan-out).
          otherwise (no routing): the primary driver — the byte-identical Phase A/B single-DB path.
        """
        if self._pinned is not None:
            # A statement that names a DIFFERENT database than the transaction opened on cannot be honored
            # on the pinned connection — a transaction is ONE connection on ONE database — so it is LOUD
            # rather than silently executed against the transaction's database (#217). The name the tx
            # opened on is this ctx's own (``with_connection_name``, the same attribute ``begin_tx`` reads).
            if intent.db is not None:
                from .connection_routing import assert_tx_db_agrees

                assert_tx_db_agrees(intent.db, self._connection)
            return self._pinned
        if self._routing is not None:
            # Phase C (#90): named-DB → reader/writer → writer-sticky. Lazy import avoids the circular
            # dependency (connection_routing imports Connection/StatementIntent from this module).
            from .connection_routing import PoolConnection, resolve_pool

            return PoolConnection(resolve_pool(intent, self._routing))
        # No pin: a statement that NAMES a database has nowhere to go on a single-driver ctx either
        # (there is no registry to resolve the name against), so it is LOUD — exactly as an unregistered name is on a
        # routed ctx (``ConnectionRegistry.pair_for``). Running it on the primary driver instead would
        # execute it against a DIFFERENT database than its model declares, silently (#217).
        if intent.db is not None:
            from .connection_routing import assert_routable_named_db

            assert_routable_named_db(intent.db, "a single-driver (non-routed) execution context")
        if isinstance(self._driver, SqliteDriver):
            # Its one connection: a statement in the body of a transaction is one of the transaction. A pin can outlive
            # the transaction, when an exception from outside (a signal) comes before it is taken away.
            pinned = current_context(self)
            if pinned is not None and isinstance(pinned._pinned, _TxBodyConnection) and not pinned._pinned.settled:
                return pinned._pinned
        return DriverConnection(self._driver)

    def scope_connections(self) -> Tuple[Any, Any]:
        """The connections a :class:`Scope` runs this ctx's unnamed reads and unnamed writes on: the pinned
        transaction connection, the one driver, or — with routing — the two that pick a pool per statement.
        ``(None, None)`` when the ctx carries its own middleware: each statement then goes through
        :func:`fetch` / :func:`run`."""
        pair = self._scope_connections
        if pair is None:
            if not self.middleware.only_registered:
                pair = None, None
            elif self._pinned is not None:
                pair = self._pinned, self._pinned
            elif self._routing is not None:
                from .connection_routing import RoutedConnection

                pair = RoutedConnection(READ_INTENT, self._routing), RoutedConnection(WRITE_INTENT, self._routing)
            else:
                one = self._driver if is_runtime_driver(self._driver) else DriverConnection(self._driver)
                pair = one, one
            self._scope_connections = pair
        return pair

    def with_connection(self, conn: Connection, tx: bool) -> "ExecutionContext":
        """Derive a tx-scoped ctx pinning ``conn`` (every statement of the tx's own database (an unnamed one, or one naming that database) resolves it while ``tx`` is True).
        The derived ctx shares the primary driver + middleware chain + routing, and INHERITS the
        read-only marker (a tx opened inside a read-only scope stays read-only — v1 parity). This is the
        Python analogue of the TS ``withConnection(conn, tx)`` / go ``WithTxConnection`` / rust
        ``with_tx_connection``.
        """
        return ExecutionContext(
            self._driver, self.middleware, conn if tx else None, self._read_only, self._routing, self._connection
        )

    def with_connection_name(self, connection: Optional[str]) -> "ExecutionContext":
        """Derive a ctx whose transactions route to the NAMED connection ``connection`` (Phase C-2): the
        routed tx path acquires the tx-owned connection from THIS named connection's writer pool. ``None``
        ⇒ the default connection. A no-op shape change on the single-driver path (routing is ``None``)."""
        return ExecutionContext(
            self._driver,
            self.middleware,
            self._pinned,
            read_only=self._read_only,
            routing=self._routing,
            connection=connection,
        )

    def begin_tx(self, check_attempts: int = 0) -> "TxConnection":
        """Acquire + OWN the tx connection for THIS ctx (§3). On the single-driver Phase A/B path this
        delegates to ``driver.begin_tx``. When Phase C routing is present the tx acquires ONE connection
        from the target NAMED connection's WRITER pool (:attr:`_connection` → the writer pool of that
        registry pair), so a named-DB transaction runs entirely on ONE pinned writer connection: every
        UNNAMED in-body statement resolves the pin, one that names THIS connection does too, and one naming
        a DIFFERENT database is rejected (a transaction cannot span two databases).

        tx-control (the isolation SET / BEGIN / COMMIT / ROLLBACK) is issued THROUGH the seam on the
        pinned connection by :func:`with_transaction_decided` (Phase D / #95, middleware-visible), NOT
        here — this method only acquires + owns the connection.

        ``check_attempts`` > 0 (a retry after a connection error): the pool may still hold dead connections
        after a failover or a restart, so each acquired connection is first sent a harmless ``SELECT 1``
        (directly on the connection, not through the middleware); one that fails it is destroyed and another
        acquired, at most ``check_attempts`` in all, and the last probe's error is raised when every one
        failed. The probe only shows the connection is usable, not whether the failed statement ran on the
        server. ``0`` ⇒ no probe (a first attempt). Twin of the TS ``acquireCheckedConnection``."""
        if check_attempts == 0:
            return self._checkout_tx()
        attempt = 0
        while True:
            attempt += 1
            tx = self._checkout_tx()
            try:
                tx.all("SELECT 1", [])
                return tx
            except Exception:
                tx.release(True)
                if attempt >= check_attempts:
                    raise

    def _checkout_tx(self) -> "TxConnection":
        """One acquisition of :meth:`begin_tx`, resolved as described there."""
        if self._routing is not None:
            from .connection_routing import routed_begin_tx

            return routed_begin_tx(self._routing, self._connection)
        if self._driver is None:
            raise ValueError("scp exec-context: no driver and no routing config — cannot begin a transaction")
        return self._driver.begin_tx()

    def mark_sticky(self) -> None:
        """Mark the writer-sticky clock (Phase C-1, read-your-writes): the tx runtime calls this on a
        successful COMMIT so the current chain's (this Context's) subsequent reads within
        ``writer_sticky_duration`` route to the writer pool; other threads keep reading from the reader.
        A no-op on the single-driver path (no routing ⇒ no sticky clock)."""
        if self._routing is not None:
            self._routing.sticky.mark()


# ── ctx propagation (§3) — the Python-idiomatic contextvars slot ──────────────

class Scope:
    """What ONE execution scope runs on — the ONE ambient value a statement reads. Immutable: entering a leaf
    transport binding, a transaction or a pin sets a new Scope and leaving it restores the previous one.

    ``pins`` holds the pinned :class:`ExecutionContext` of each owner (§3), keyed by the id of the ctx's
    :meth:`ExecutionContext.pin_owner` — the Python form of the TS ``asyncCtxStore`` map keyed by execution
    context and the PHP ``TxAmbient`` keyed by owner. One process can hold several independent contexts (one
    database per tenant), and a transaction pinned for one of them is not the transaction of another. The
    pinned ctx references its owner, so the owner is alive — and its id cannot be reused — for as long as the
    pin is in the mapping.

    ``bound`` / ``dialect`` are what a leaf transport binding was opened with; ``ctx`` is the ctx its
    statements run on — the transaction open on that ctx's owner, else ``bound`` itself. ``reads`` /
    ``writes`` are that ctx's connections (:meth:`ExecutionContext.scope_connections`), resolved here so a
    statement does not resolve them again; both are ``None`` when each statement has to go through the ctx (no
    binding, or a ctx that carries its own middleware).

    ``read_only`` marks a read-only scope; it holds for every scope inside it. ``writable`` says that a write is
    allowed: the runtime's transaction is open on ``ctx``, and nothing here is read-only. Otherwise
    :func:`check_write_allowed` decides."""

    __slots__ = ("pins", "bound", "dialect", "ctx", "reads", "writes", "read_only", "writable")

    def __init__(
        self,
        pins: Mapping[int, ExecutionContext],
        bound: Optional[ExecutionContext],
        dialect: Optional[str],
        read_only: bool = False,
    ) -> None:
        self.pins = pins
        self.bound = bound
        self.dialect = dialect
        self.read_only = read_only
        if bound is None:
            self.ctx = self.reads = self.writes = None
            self.writable = False
        else:
            self.ctx = ctx = pins.get(id(bound.pin_owner()), bound) if pins else bound
            self.reads, self.writes = ctx._scope_connections or ctx.scope_connections()
            self.writable = ctx._pinned is not None and not (read_only or bound._read_only)


# A concurrent scope (a distinct thread) sees its OWN value; the base value pins and binds nothing.
_scope: "contextvars.ContextVar[Scope]" = contextvars.ContextVar(
    "litedbmodel_scp_scope", default=Scope({}, None, None)
)


#: The :class:`Scope` this execution runs in.
current_scope: Callable[[], Scope] = _scope.get


def with_leaf_transport(driver_or_ctx: Union[Driver, ExecutionContext], dialect: str, fn: Callable[[], _T]) -> _T:
    """Run ``fn`` — calls of a bc ``python-native`` module's entries — with the leaf transport bound to
    ``driver_or_ctx`` (a driver, or an :class:`ExecutionContext` whose routing / middleware / named-DB
    registry then resolve per statement) and ``dialect``. A transaction already open on that context is what
    the binding runs on. The prior binding is restored on exit, so scopes nest. Bind per request with that
    request's context: the context is the request scope."""
    outer = _scope.get()
    token = _scope.set(Scope(outer.pins, as_context(driver_or_ctx), dialect, outer.read_only))
    try:
        return fn()
    finally:
        _scope.reset(token)


def current_context(ctx: ExecutionContext) -> Optional[ExecutionContext]:
    """The ctx pinned for ``ctx``'s owner in THIS execution scope (a tx-scoped ctx inside a
    :func:`with_transaction_decided` body, or a ctx :func:`run_with_pinned_context` pinned), or ``None``.
    A callee handed the outer ctx resolves the tx-owned connection through it; a ctx with another owner
    never sees it. The Python analogue of the TS ``currentPinnedAsyncConnection(owner)``."""
    return _scope.get().pins.get(id(ctx.pin_owner()))


def _pinned_scope(ctx: ExecutionContext) -> Scope:
    """THIS scope with ``ctx`` pinned as the ambient ctx of its owner."""
    outer = _scope.get()
    return Scope({**outer.pins, id(ctx.pin_owner()): ctx}, outer.bound, outer.dialect, outer.read_only or ctx._read_only)


def run_with_pinned_context(ctx: ExecutionContext, fn: Callable[[], _T]) -> _T:
    """Run ``fn`` with ``ctx`` pinned as the ambient ctx of its owner for THIS scope (§3). Every
    ``current_context(c)`` for a ``c`` of that owner inside ``fn`` returns ``ctx``. Restores the prior pins on exit.
    This is the Python per-execution-ownership mechanism (the TS ``runWithPinnedAsyncConnection(owner, …)``
    analogue); it is thread-safe by construction — ``contextvars`` are per-thread, so a concurrent
    thread's pin never leaks here. The pins of every other owner are kept, and a leaf transport bound to a ctx of
    this owner runs on the pinned ctx.
    """
    token = _scope.set(_pinned_scope(ctx))
    try:
        return fn()
    finally:
        _scope.reset(token)


def run_read_only(fn: Callable[[], _T]) -> _T:
    """Run ``fn`` in a read-only scope: every write in it raises :class:`WriteInReadOnlyContextError`, inside a
    transaction too. The prior scope is restored on exit."""
    outer = _scope.get()
    token = _scope.set(Scope(outer.pins, outer.bound, outer.dialect, True))
    try:
        return fn()
    finally:
        _scope.reset(token)


# ── The central seam (§2) — the ONLY place SQL meets a connection ─────────────


def execute(ctx: ExecutionContext, sql: str, params: Sequence[Any], intent: StatementIntent = READ_INTENT) -> Rows:
    """Central READ seam: ① middleware chain, ② resolve the connection, ③ execute. Every read
    (primary read node, relation batch, tx-body SELECT/RETURNING) funnels through here."""
    conn = ctx.connection_for(intent)
    return ctx.middleware.wrap(sql, params, lambda s, p: conn.execute(s, p))


def run(ctx: ExecutionContext, sql: str, params: Sequence[Any], intent: StatementIntent = WRITE_INTENT) -> RunInfo:
    """Central WRITE seam: ① middleware chain, ② resolve the connection, ③ run. Every write and every
    tx-control statement (BEGIN/COMMIT/ROLLBACK on the non-tx driver path) funnels through here."""
    conn = ctx.connection_for(intent)
    return ctx.middleware.wrap(sql, params, lambda s, p: conn.run(s, p))


def fetch(
    ctx: ExecutionContext,
    sql: str,
    params: Sequence[Any],
    columns: Optional[Sequence[str]],
    names: Optional[List[str]] = None,
    intent: StatementIntent = READ_INTENT,
) -> Sequence[Tuple[Any, ...]]:
    """:func:`execute` with the rows as tuples (:meth:`Connection.fetch`). A middleware still receives and
    returns dict rows, which are then read by name; without one no dict is built."""
    conn = ctx.connection_for(intent)
    stack = ctx.middleware.current()
    if not stack:
        return conn.fetch(sql, params, columns, names)
    return row_tuples(MiddlewareChain.fold(stack, sql, params, lambda s, p: conn.execute(s, p)), columns, names)


# ── Backward-compat wrappers (§6) ──────────────────────────────────────────────


def _active_sql_middlewares() -> Sequence[Middleware]:
    """The LIVE SQL-level middleware stack of the current execution scope (Phase D / #95). Lazily
    imports :mod:`litedbmodel_runtime.middleware` (which imports the seam back) to avoid a load-time
    circular import — the SAME lazy-import discipline ``connection_for`` uses for ``connection_routing``.
    Empty when no middleware is registered, so a ctx built here is a byte-identical passthrough (the
    conformance/livedb runners register none)."""
    from .middleware import active_sql_middlewares

    return active_sql_middlewares()


def context_for_driver(driver: Driver) -> ExecutionContext:
    """**Backward-compat wrapper (§6) + Phase D middleware hook (#95).** Wrap a raw :class:`Driver` in
    a thin :class:`ExecutionContext`: reader = writer = the same driver, a single DB, no pinned tx
    connection. Its middleware chain resolves the ambient/scope-local ``middleware`` registry
    (:func:`litedbmodel_runtime.middleware.active_sql_middlewares`) at wrap time (Phase D), so a
    middleware registered via ``register_middleware(...)`` / ``use(...)`` intercepts the SQL — and, when
    NO middleware is registered, the chain is empty and the seam is a pure passthrough to
    ``driver.prepare(...).all()/run()``, i.e. **byte-identical** (the conformance/livedb runners register
    none, so they are unchanged). This is the Python analogue of the TS ``contextForDriver`` / rust
    ``for_driver`` / go ``ContextForDB`` (§6).
    """
    return ExecutionContext(driver, MiddlewareChain(_active_sql_middlewares), None)


def as_context(driver_or_ctx: Union[Driver, ExecutionContext]) -> ExecutionContext:
    """Accept EITHER a raw :class:`Driver` (wrap it via :func:`context_for_driver` — the byte-identical
    backward-compat path) OR an already-built :class:`ExecutionContext` (pass through). The leaf
    transport binding (:func:`~litedbmodel_runtime.leaves.with_leaf_transport`) takes this union so a caller that threads a raw driver keeps working
    while the ctx-threaded internals funnel every SQL through the seam.
    """
    if isinstance(driver_or_ctx, ExecutionContext):
        return driver_or_ctx
    return context_for_driver(driver_or_ctx)


# ── The per-execution-ownership transaction (§3) — the concurrent-tx fix ──────


class TxDecision:
    """The body's decision about how to end the transaction — so a body can legitimately ROLLBACK and
    STILL return a value (the gate short-circuit: a failed gate rolls back but is NOT an error, it
    returns ``committed:false``). A raised exception from the body always rolls back + re-raises.
    """

    __slots__ = ("rollback", "value")

    def __init__(self, rollback: bool, value: Any) -> None:
        self.rollback = rollback
        self.value = value


def commit(value: _T) -> TxDecision:
    """The COMMIT decision (the tx's owned connection commits, then ``value`` returns)."""
    return TxDecision(rollback=False, value=value)


def rollback(value: _T) -> TxDecision:
    """The (non-error) ROLLBACK decision (the tx's owned connection rolls back, then ``value`` returns
    — a legitimate gate short-circuit)."""
    return TxDecision(rollback=True, value=value)


def _tx_control(ctx: ExecutionContext, tx: TxConnection, sql: str) -> bool:
    """Run a tx-control statement on the owned connection, where a registered middleware observes it (Phase D / #95).
    It is not a write of the body, so :func:`check_write_allowed` has no say in it. Did it run? A middleware can answer
    in its place."""
    if middleware_registered or not ctx.middleware.only_registered:
        ran = False

        def send(sql: str, params: Sequence[Any]) -> RunInfo:
            nonlocal ran
            info = tx.run(sql, params)
            ran = True
            return info

        ctx.middleware.wrap(sql, [], send)
        return ran
    tx.run(sql, [])
    return True


def _roll_back(ctx: ExecutionContext, tx: TxConnection, body: _TxBodyConnection) -> None:
    """ROLLBACK. After the database did it already, SQLite refuses one, on a connection that is fine."""
    try:
        if not _tx_control(ctx, tx, "ROLLBACK"):
            tx.run("ROLLBACK", [])
    except Exception as error:
        if not body.rolled_back or is_connection_error(error):
            raise


# @implements FR-303, FR-405
# @implements FR-310, FR-311
def with_transaction_decided(
    ctx: ExecutionContext,
    body: Callable[["ExecutionContext"], TxDecision],
    before: Sequence[str] = (),
    after: Sequence[str] = (),
    use_writer_after_transaction: bool = True,
    check_attempts: int = 0,
) -> Any:
    """Run ``body`` inside a transaction with **per-execution connection ownership** (§3, the
    concurrent-tx fix). This is the general form: ``body`` decides COMMIT vs ROLLBACK (see
    :class:`TxDecision`); a raised exception from ``body`` always rolls back and re-raises.

      1. acquire + OWN ONE connection via :meth:`Driver.begin_tx` — a :class:`TxConnection` (the tx's
         exclusive connection), the Python analogue of v1 ``PoolTransaction``. **No tx-control is issued
         at acquire** (Phase D / #95): the connection is only owned here.
      2. pin it into a tx-scoped :class:`ExecutionContext` (and the ambient contextvar, under ``ctx``'s
         owner) so EVERY statement of the tx's own database resolves THAT connection via the seam — never a fresh
         pooled one, and a statement naming a DIFFERENT database is rejected instead;
      3. issue the isolation SET + ``BEGIN`` (``before`` → BEGIN → ``after``) THROUGH the seam
         (:func:`run` on the PINNED ctx) — so a registered middleware OBSERVES the runtime BEGIN (full TS
         parity, Phase D / #95). tx-control goes through the UNGUARDED :func:`run` seam (never
         :func:`run_guarded`), so it is EXEMPT from the write=tx guard (BEGIN/COMMIT/ROLLBACK/SET are not
         user writes). A prelude/BEGIN failure is a poisoned half-opened tx ⇒ destroy the connection;
      4. run ``body(tx_ctx)`` → ``COMMIT`` / ``ROLLBACK`` THROUGH the seam (again middleware-visible) per
         the returned decision; on any raised exception ROLLBACK (best-effort) and re-raise;
      5. **release the owned connection EXACTLY ONCE in a ``finally``** (the SOLE releaser — the
         :class:`TxConnection` never self-releases). It goes back to the pool on the clean paths, and
         is **destroyed** when the connection is poisoned — a body/BEGIN error, OR a COMMIT/ROLLBACK that
         itself raised (rare but real: a deferred-constraint violation or a dropped connection at
         COMMIT). Without this ``finally`` a raising COMMIT would leak the connection (the pool would
         shrink by one under repeated commit failures — the #78 audit defect).

    ``check_attempts`` is passed by the :func:`transaction` retry after a connection error: the attempt then
    runs only on a connection that passed a ``SELECT 1`` probe (:meth:`ExecutionContext.begin_tx`).

    ``before`` / ``after`` carry the per-transaction isolation prelude (Phase B / #84 —
    :func:`litedbmodel_runtime.tx_options.isolation_prelude`): MySQL's ``SET`` runs pre-BEGIN, PG's
    post-BEGIN. Empty ⇒ a bare ``BEGIN`` (byte-identical to the Phase A path — SAME literal statements on
    the SAME owned connection; only the ISSUE PATH moved to the seam so middleware sees them).

    Concurrent calls (on distinct threads) each acquire a DISTINCT connection and pin it in their OWN
    contextvar scope, so their writes never cross-talk — the isolation the shared-slot model (the
    removed driver-global ``_writer``) violated. This mirrors the TS ``withTransactionAsync`` (#75) /
    rust ``with_transaction_decided`` (#76) / go ``WithTransactionDecided`` (#77).
    """
    tx = ctx.begin_tx(check_attempts)
    # Once the body has settled, a ctx it leaked (e.g. onto a thread left running) is refused with
    # TransactionClosedError instead of reaching the connection — in the COMMIT/ROLLBACK window it would run inside
    # the tx and be committed. #330.
    guard = _TxBodyConnection(tx)
    tx_ctx = ctx.with_connection(guard, True)
    token = _scope.set(_pinned_scope(tx_ctx))
    # `destroy` starts True: the connection is only proven clean once a COMMIT/ROLLBACK completes
    # without raising. ANY failure below (BEGIN/prelude error, body error, or a commit/rollback that
    # itself throws) leaves it True ⇒ the finally drops the poisoned connection instead of returning
    # it (the #78 discard-on-poison, now covering a failed BEGIN issued through the seam too).
    destroy = True
    try:
        # OPEN the tx: isolation SET + BEGIN, in order (MySQL SET pre-BEGIN via `before`, PG post-
        # BEGIN via `after`). A failure here is a half-opened tx ⇒ destroy the connection.
        for stmt in before:
            _tx_control(ctx, tx, stmt)
        _tx_control(ctx, tx, "BEGIN")
        for stmt in after:
            _tx_control(ctx, tx, stmt)
        try:
            decision = body(tx_ctx)
            # The body returned: from here only the runtime's tx-control runs. settle() waits for a
            # statement still in flight and reports whether one was unfinished.
            unfinished = guard.settle()
        except BaseException as body_exc:
            # The body raised: settle() waits for a statement still in flight (idempotent).
            body_unfinished = guard.settle()
            # A body error rolls back (BEST-EFFORT) then re-raises the ORIGINAL failure. A rollback
            # that itself raises must NOT mask the body error — swallow it but keep destroy=True so
            # the finally drops the poisoned connection. A clean rollback ⇒ back to the pool.
            try:
                _roll_back(ctx, tx, guard)
                destroy = False
            except Exception:
                pass  # poisoned; destroy stays True. Original body error surfaces via `raise`.
            if body_unfinished:
                # A statement started inside the body had not finished when it failed: surface
                # TransactionClosedError (the body error is its __cause__) so the retry decision does
                # not depend on the body's error and the body is never re-run. #330.
                raise TransactionClosedError(unfinished=True) from body_exc
            raise
        if unfinished:
            # A statement started inside the body had not finished when it returned: never COMMIT it
            # (the settle waited for it, so the connection is idle) — roll back and fail. #330.
            _roll_back(ctx, tx, guard)
            destroy = False
            raise TransactionClosedError(unfinished=True)
        if decision.rollback:
            # A legitimate non-error rollback (e.g. a gate short-circuit): roll back, return value.
            # A rollbackOnly (dry-run) tx committed NOTHING ⇒ it does NOT arm writer-stickiness.
            _roll_back(ctx, tx, guard)
            destroy = False
            return decision.value
        # The body handled the failure of a statement and returned; the transaction may be gone with it.
        failure = guard.failure
        aborted = False
        if failure is not None:
            if guard.rolled_back:
                destroy = False
                raise TransactionRolledBackError(failure)
            aborted = guard.aborted()
        try:
            if not _tx_control(ctx, tx, "COMMIT"):
                tx.run("ROLLBACK", [])  # the connection must not go back with the transaction open
        except BaseException:
            # A refused COMMIT can leave the tx open (SQLite: a deferred constraint), and the driver may
            # keep the connection: end it, BEST-EFFORT, then re-raise the ORIGINAL failure. destroy
            # stays True.
            try:
                _roll_back(ctx, tx, guard)
            except Exception:
                pass
            raise
        destroy = False
        if failure is not None and aborted:
            raise TransactionRolledBackError(failure, savepoint=True)
        # WRITER-STICKY (Phase C-1, read-your-writes): a committed tx marks the sticky clock so
        # subsequent reads within `writer_sticky_duration` route to the writer pool (v1
        # `_lastTransactionTime`). A no-op on the single-driver path (no routing), and skipped
        # entirely when this tx opted out per-transaction (#134). The GLOBAL setting still wins the
        # other way: `mark()` is a no-op on a clock the deployment disabled.
        if use_writer_after_transaction:
            ctx.mark_sticky()
        return decision.value
    finally:
        _scope.reset(token)
        # The SINGLE release point — runs on every path (success, BEGIN error, body error, raising
        # commit/rollback). Idempotent on the TxConnection side, but this is the only caller.
        tx.release(destroy)


def with_transaction(
    ctx: ExecutionContext,
    body: Callable[["ExecutionContext"], _T],
) -> _T:
    """The simple form of :func:`with_transaction_decided`: ``body`` returns a value ⇒ COMMIT + return
    it; a raised exception ⇒ ROLLBACK + re-raise. For a body that never legitimately rolls back with a
    value."""
    return with_transaction_decided(ctx, lambda tx_ctx: commit(body(tx_ctx)))


# ── The write=tx GUARD seam (Phase B / #84) ────────────────────────────────────


def ambient_read_only() -> bool:
    """Is THIS execution scope read-only (:func:`run_read_only`, a pinned read-only ctx, or
    :func:`litedbmodel_runtime.connection_routing.with_writer`)?"""
    return _scope.get().read_only


# @implements FR-305, FR-306
def check_write_allowed(ctx: ExecutionContext, operation: Optional[str] = None, model: Optional[str] = None) -> None:
    """May a write run on ``ctx``? The ONE decision of every declared write — a generated module's and
    :func:`run_guarded`'s — made before its SQL, its middleware and its connection.

    In a read-only scope it raises :class:`WriteInReadOnlyContextError`. With no transaction open on ``ctx`` it
    raises :class:`WriteOutsideTransactionError`: one that is open on another ctx is not this write's. A transaction
    the application opened on the ``sqlite3`` connection it handed over counts, since the application decides how it
    ends; a server connection of the application cannot be handed over."""
    if _scope.get().read_only or ctx._read_only:
        raise WriteInReadOnlyContextError(operation, model)
    ctx = current_context(ctx) or ctx
    if ctx._pinned is not None:
        return
    if ctx._routing is None and isinstance(ctx._driver, SqliteDriver) and ctx._driver.conn.in_transaction:
        return
    raise WriteOutsideTransactionError(operation, model)


def run_guarded(
    ctx: ExecutionContext,
    sql: str,
    params: Sequence[Any],
    operation: str,
    model: Optional[str] = None,
) -> RunInfo:
    """GUARDED write seam (mirror the TS ``runGuarded`` / go ``RunGuarded``): :func:`run` for a DATA-mutating
    statement :func:`check_write_allowed` allows, on the transaction open on ``ctx``'s owner. Tx-control statements
    (BEGIN/COMMIT/ROLLBACK/SET) are NOT guarded — the tx runtime issues them to OPEN the very transaction the guard
    looks for."""
    check_write_allowed(ctx, operation, model)
    return run(current_context(ctx) or ctx, sql, params, WRITE_INTENT)


# ── The PUBLIC user-controlled transaction boundary (Phase B-core / #86, python) ──

_DEFAULT_OPTIONS = TransactionOptions()


# @implements FR-304
def transaction(
    ctx: ExecutionContext,
    fn: Callable[[], _T],
    options: Optional[TransactionOptions] = None,
    dialect_name: str = "postgres",
    connection: Optional[str] = None,
) -> _T:
    """**The public user-controlled transaction boundary** (#86, python port of the TS ``transaction``
    / rust ``transaction`` / go ``Transaction``) — the REAL transaction feature v2 was missing.
    ``transaction(ctx, fn, options?)`` opens ONE boundary the caller wraps around MULTIPLE arbitrary
    operations so they commit or roll back TOGETHER::

        transaction(ctx, lambda: [
            create_a(...),   # ← every op inside JOINS this ONE boundary:
            update_b(...),   #    one connection, one BEGIN…COMMIT, all-or-nothing.
        ], TransactionOptions(isolation=IsolationLevel.SERIALIZABLE))

    ## What it does (v1 ``DBModel.transaction`` :2787 parity, on the SCP seam)

    It acquires ONE owned connection (``driver.begin_tx`` with the isolation prelude), pins it into a
    tx-scoped :class:`ExecutionContext` **propagated via** :data:`contextvars` (:func:`run_with_pinned_context`),
    runs ``fn``, then COMMITs (or ROLLBACKs on a body error / ``options.rollback_only``), with the #81
    retry loop (deadlock / serialization / connection error) wrapped around the WHOLE boundary — a
    FRESH owned connection per attempt.

    ## The ambient-tx JOIN — how operations participate (the core #86 fix; python = contextvars)

    ``fn`` takes NO connection argument. Instead the pinned tx ctx lives in the ambient contextvar under
    ``ctx``'s owner (:func:`current_context`). Every operation ``fn`` issues on a ctx of that owner — a
    write via the guarded write seam (:func:`run_guarded`), a read via the read seam — resolves that
    ambient pinned ctx and runs its statements on THAT connection **without opening its own BEGIN/COMMIT** (the nested-join,
    below). So N operations inside one ``transaction(fn)`` produce exactly ONE BEGIN + ONE COMMIT on
    ONE connection. Outside a ``transaction(fn)`` the ambient pin is absent, so a bare guarded write's
    guard fires (:class:`WriteOutsideTransactionError`).

    NESTED ``transaction()`` on a ctx of the same owner joins the outer (one physical BEGIN/COMMIT; an
    inner error rolls back the WHOLE tx). Isolation/retry/rollback_only options on a nested call are
    IGNORED (the outer owns them). Mirrors v1 ``DBModel.transaction`` :2794-2797. A nested
    ``transaction()`` on a ctx of ANOTHER owner (another database) opens and commits its own.
    """
    opts = options if options is not None else _DEFAULT_OPTIONS

    # NESTED-TX JOIN (mirror v1 :2794): already inside a tx on this ctx's owner ⇒ join the outer.
    # No new connection, no BEGIN/COMMIT — the inner body is part of the outer physical transaction.
    # Isolation/retry/rollback_only on a nested call are ignored: the outer owns the envelope. A tx open
    # on ANOTHER owner is not this one's, so this call opens its own.
    outer = current_context(ctx)
    if outer is not None and outer.in_transaction():
        return fn()

    # Validate + build the isolation prelude BEFORE acquiring a connection (fail-closed: SQLite + a
    # level is a hard error; an unsupported isolation must not open a tx it can't honor).
    before, after = isolation_prelude(dialect_name, opts.isolation)

    # Phase C-2: route the transaction to a NAMED connection's writer pool (default when absent). On the
    # single-driver path this is a no-op shape change. `begin_tx` (in with_transaction_decided) then
    # acquires the tx-owned connection from that named connection's writer pool.
    tx_ctx = ctx.with_connection_name(connection) if connection is not None else ctx

    retry_limit = 1
    if opts.retry_on_error:
        retry_limit = opts.retry_limit if opts.retry_limit >= 1 else 1

    attempt = 0
    # Set when the previous attempt failed with a connection error: this attempt then runs only on a
    # connection that passed a probe, at most retry_limit tried (:meth:`ExecutionContext.begin_tx`).
    check_attempts = 0
    while True:
        attempt += 1
        # ONE attempt on a FRESH owned connection (a retry after a connection error thus RECONNECTS).
        # `fn` reads the pinned tx ctx from the ambient contextvar (run_with_pinned_context inside
        # with_transaction_decided), so every op JOINs this one connection.
        body_returned = False

        def body(_tx_ctx: ExecutionContext) -> TxDecision:
            nonlocal body_returned
            value = fn()
            body_returned = True
            # rollback_only (dry-run): ROLLBACK but still return the body value — no committed change.
            return rollback(value) if opts.rollback_only else commit(value)

        try:
            return with_transaction_decided(
                tx_ctx, body, before, after, opts.use_writer_after_transaction, check_attempts
            )
        except (WriteOutsideTransactionError, WriteInReadOnlyContextError, TransactionClosedError):
            # A guard rejection is a programming error, never retryable — re-raise immediately.
            raise
        except Exception as error:
            # A failure after the body returned is the COMMIT stage (a rollback_only tx has none). A
            # connection error there may have reached the server after the COMMIT took effect, so
            # re-running the body could write twice: surface it. A serialization failure / deadlock at
            # COMMIT means the tx was not committed and stays retryable. #330 defect 2.
            commit_connection_error = body_returned and not opts.rollback_only and is_connection_error(error)
            if (
                attempt < retry_limit
                and opts.retry_on_error
                and not commit_connection_error
                and is_retryable_tx_error(error)
            ):
                check_attempts = retry_limit if is_connection_error(error) else 0
                # Exponential backoff before RETRYing the whole transaction on a fresh connection.
                backoff_ms = opts.retry_duration * (2 ** (attempt - 1))
                if backoff_ms > 0:
                    time.sleep(backoff_ms / 1000.0)
                continue
            # The caller gets the error the body raised, as in TS (an application exception keeps its type)
            # (#373).
            raise
