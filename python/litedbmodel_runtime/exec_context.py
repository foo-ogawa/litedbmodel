"""litedbmodel v2 SCP — the **ExecutionContext + central execute/run seam** (Phase A / #78, python).

The Python port of the TS contract-defining artifact ``src/scp/exec-context.ts`` (#75), mirroring the
rust port ``rust/litedbmodel_runtime/src/exec_context.rs`` (#76) and the go port
``go/litedbmodel_runtime/exec_context.go`` (#77). It replaces the raw ``driver: Driver`` threaded
through the leaf transport (:func:`execute` / :func:`run`)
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

Both do the SAME three things, in order:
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
import functools
import re
import threading
import time
from typing import Any, Callable, List, Mapping, Optional, Sequence, Tuple, TypeVar, Union

from .driver import (
    Driver,
    RunInfo,
    _OpenedDriver,
    SqliteDriver,
    TxConnection,
    _PooledDriver,
    _ReadSpec,
    connection_scope,
    current_connection_scope,
    given_tx,
    require_connection_scope,
    row_dicts,
)
from .errors import SqlFailure, TransactionClosedError, TransactionRolledBackError, _pg_sqlstate, map_sqlite_error
from .tx_options import (
    IsolationLevel,
    TransactionOptions,
    WriteInReadOnlyContextError,
    WriteOutsideTransactionError,
    check_write_allowed,
    is_connection_error,
    is_retryable_tx_error,
    isolation_prelude,
)

# @implements RW-1
Rows = List[Any]
# @implements TX-10, GEN-13
_T = TypeVar("_T")


# ── Statement intent (§5) ──────────────────────────────────────────────────────


# @implements RW-1, CRUD-4
class StatementIntent:
    """What a statement needs from the connection provider (§3): whether it writes (so it must go to
    a writer / the tx-owned connection, never a read replica) and an optional named DB (multi-DB
    routing, Phase B). Phase A resolves only ``write`` (tx-owned vs. primary) and ignores ``db``
    (single DB); the field is in the contract now so B/C/D extend the resolver — not the seam. ``read_spec`` is how the
    connection reads the statement's rows beyond running it (:class:`~litedbmodel_runtime.driver._ReadSpec`); ``None``
    ⇒ as it is written.
    """

    __slots__ = ("write", "db", "read_spec")

    # @implements RW-1, CRUD-4
    def __init__(self, write: bool = False, db: Optional[str] = None, read_spec: Optional[_ReadSpec] = None) -> None:
        self.write = write
        self.db = db
        self.read_spec = read_spec

    # @implements RW-1
    @classmethod
    def read(cls) -> "StatementIntent":
        """A read intent (``write=False``, primary DB)."""
        return cls(write=False)

    # @implements RW-1
    @classmethod
    def write_(cls) -> "StatementIntent":
        """A write intent (``write=True``, primary DB)."""
        return cls(write=True)


# The shared, immutable Phase A intents (no per-call allocation).
# @implements RW-1
READ_INTENT = StatementIntent.read()
# @implements RW-1
WRITE_INTENT = StatementIntent.write_()


# ── The ONE driver contact point (§5) — a Connection ──────────────────────────


# @implements RW-1
class Connection:
    """The ONE driver contact point (§5): a resolved connection a statement runs on. Outside a tx
    this is the primary :class:`Driver` (each ``prepare`` = one pooled connection per call for a live
    driver; the SAME in-proc connection for SQLite); inside a tx it is the tx-owned
    :class:`TxConnection` handle. The seam is the ONLY caller; the runtime SQL path never touches a
    ``driver.prepare(...)`` directly.
    """

    # @implements RW-1, CRUD-4
    def execute(self, sql: str, params: Sequence[Any], spec: Optional[_ReadSpec] = None) -> Rows:
        """Run a SELECT / RETURNING statement; return the raw rows, read as ``spec`` says
        (:attr:`StatementIntent.read_spec`)."""
        raise NotImplementedError

    # @implements RW-1
    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        """Run a non-returning write / DDL / tx-control statement; return the affected summary."""
        raise NotImplementedError


# @implements MW-4
class DriverConnection(Connection):
    """Adapt a custom :class:`Driver`, which has ``prepare`` only, to the :class:`Connection` seam. The drivers of this
    package run a statement themselves (``execute`` / ``run``).
    """

    __slots__ = ("_driver",)

    # @implements MW-4
    def __init__(self, driver: Driver) -> None:
        self._driver = driver

    # @implements MW-4
    def execute(self, sql: str, params: Sequence[Any], spec: Optional[_ReadSpec] = None) -> Rows:
        return self._driver.prepare(sql).all(params) if spec is None else self._driver.execute(sql, params, spec)

    # @implements MW-4
    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        return self._driver.prepare(sql).run(params)


# @implements RW-1
def _tx_rows(tx: TxConnection) -> Callable[[str, Sequence[Any], Optional[_ReadSpec]], Rows]:
    """What runs a row-returning statement on ``tx`` (a custom driver's handle has ``all`` only, and so takes no ``spec``)."""
    wire_rows = getattr(tx, "wire_rows", None)
    return wire_rows if wire_rows is not None else lambda sql, params, spec=None: tx.all(sql, params)


#: The statements of transaction control an application may write by hand.
_CONTROL = re.compile(r"\s*(?:(commit|end)|(rollback|abort)|begin|start\s+transaction)\b(?!.*\bto\b)", re.IGNORECASE | re.ASCII | re.DOTALL)
#: A comment: what is asked of a statement is its first words.
_COMMENT = re.compile(r"--.*|#.*|/\*(?s:.*?)\*/")
#: ``COMMIT AND CHAIN`` begins the next transaction.
_CHAINS = re.compile(r"\band\s+chain\b", re.IGNORECASE | re.ASCII)
#: The statements before which MySQL commits by itself.
_COMMITS_FIRST = re.compile(r"\s*(?:create|alter|drop|truncate|rename|grant|revoke|lock|begin|start|analyze|optimize|repair|check|flush|reset|cache|install|uninstall)\b(?!\s+temporary\b)", re.IGNORECASE | re.ASCII)


# @implements TX-2, TX-3, TX-13
class _SettleGuardConnection(Connection):
    """The :class:`Connection` the transaction BODY's ctx pins: it runs statements on the tx's owned
    connection until :meth:`settle`, then refuses every one with :class:`TransactionClosedError` (#330). The
    lock is held while a statement runs — the body's threads share ONE connection — so :meth:`settle` finds
    one in flight, waits for it, and none slips in after it returns. The runtime's own BEGIN/COMMIT/ROLLBACK
    go to the owned connection directly.

    A failed statement is kept in ``failure``. When the database rolled the transaction back with it
    (``rolled_back``, asked of the owned connection's ``rolled_back_by``), the connection would commit every
    further statement by itself, so each is refused with :class:`TransactionRolledBackError`. So would it after a COMMIT
    or a ROLLBACK of the body itself (:meth:`ran_by_hand`): a write is refused as it is outside a transaction."""

    __slots__ = ("_tx", "_rows", "_lock", "_closed", "failure", "rolled_back", "ended_by_own", "saved", "_losing", "lost")

    # @implements TX-2, TX-3, TX-13
    def __init__(self, tx: TxConnection) -> None:
        #: The body ended the transaction with a COMMIT or a ROLLBACK of its own.
        self.ended_by_own = False
        #: What the body wrote was saved before its end: it is not run again.
        self.saved = False
        #: PostgreSQL answers the COMMIT of the body that is sent now with a ROLLBACK and no error; it did so.
        self._losing = self.lost = False
        self._tx = tx
        self._rows = _tx_rows(tx)
        self._lock = threading.Lock()
        self._closed = False
        self.failure: Optional[BaseException] = None
        self.rolled_back = False

    # @implements TX-3, TX-13
    def execute(self, sql: str, params: Sequence[Any], spec: Optional[_ReadSpec] = None) -> Rows:
        with self._lock:
            if self._closed or self.rolled_back:
                raise self._refusal()
            if self.ended_by_own:
                self._assert_may_run(sql)
            if self.failure is not None:
                self._note_losing(sql)
            try:
                return self._rows(sql, params, spec)
            except BaseException as error:
                self._failed(error)
                raise

    # @implements TX-3, TX-13
    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        with self._lock:
            if self._closed or self.rolled_back:
                raise self._refusal()
            if self.ended_by_own:
                self._assert_may_run(sql)
            if self.failure is not None:
                self._note_losing(sql)
            try:
                return self._tx.run(sql, params)
            except BaseException as error:
                self._failed(error)
                raise

    # @implements TX-3, TX-13
    def _refusal(self) -> Exception:
        if self.rolled_back and not self._closed:
            return TransactionRolledBackError(self.failure)  # type: ignore[arg-type]
        return TransactionClosedError()

    # @implements TX-13
    def _note_losing(self, sql: str) -> None:
        """Before ``sql`` is sent, after a failure: is it a COMMIT that saves nothing?"""
        control = _CONTROL.match(_COMMENT.sub(" ", sql))
        self._losing = control is not None and control[1] is not None and self.aborted()

    # @implements TX-9
    def _assert_may_run(self, sql: str) -> None:
        sql = _COMMENT.sub(" ", sql)
        if not middleware._is_read_only_statement(sql) and _CONTROL.match(sql) is None:
            word = re.match(r"\w*", sql.lstrip(), re.ASCII)
            raise WriteOutsideTransactionError(word[0].upper(), ended=True)  # type: ignore[index]

    # @implements TX-1, TX-9, TX-10-4
    def ran_by_hand(self, sql: str, failed: bool = False) -> None:
        """The body ran ``sql``, written by hand: does it end the transaction, begin another one, or save what was written
        before? MySQL saves that before it runs some statements, so also of one that ``failed``."""
        sql = _COMMENT.sub(" ", sql)
        control = _CONTROL.match(sql)
        if control is not None and not failed:
            commits, undoes = control.groups()
            self.ended_by_own = (commits or undoes) is not None and _CHAINS.search(sql) is None
            if commits is not None:
                self.lost, self.saved = self.lost or self._losing, self.saved or not self._losing
        if _COMMITS_FIRST.match(sql) is not None and getattr(self._tx, "is_mysql", False):
            self.saved = True

    # @implements TX-13
    def _failed(self, error: BaseException) -> None:
        # PostgreSQL answers every statement after the failed one with 25P02: the first is the cause.
        if self.failure is None or _pg_sqlstate(error) != "25P02":
            self.failure = error
        rolled_back_by = getattr(self._tx, "rolled_back_by", None)
        if rolled_back_by is not None and rolled_back_by(error):
            self.rolled_back = True

    # @implements TX-13
    def aborted(self) -> bool:
        """After a failure: will the database answer COMMIT with a rollback (PostgreSQL)?"""
        aborted = getattr(self._tx, "aborted", None)
        return aborted is not None and aborted()

    # @implements TX-2, TX-3
    def settle(self) -> bool:
        """Close the guard; return True when a statement was unfinished at that moment (idempotent)."""
        self._closed = True
        unfinished = self._lock.locked()
        # Wait for the statement in flight; those waiting behind it are refused. ``with`` leaves no lock held when a
        # signal handler raises here.
        with self._lock:
            pass
        return unfinished


# ── Middleware chain (§4) — the hook point (empty in Phase A) ──────────────────

# The terminal of a middleware chain: resolve the connection + execute (the seam's ②③).
# @implements GEN-13
SeamNext = Callable[[str, Sequence[Any]], _T]
# One middleware: wrap a statement, delegating to `next` (Phase D supplies the registration API).
# @implements GEN-13
Middleware = Callable[[str, Sequence[Any], "SeamNext[Any]"], Any]
# A source of the CURRENT SQL-level middleware stack, resolved at `wrap` time (§4, Phase D). A ctx
# built by the backward-compat factories carries a source that reads the ambient/scope-local
# ``middleware`` registry — so a middleware registered AFTER the ctx was built (the normal
# ``register_middleware(...)``-then-query order) is still seen, and a per-scope registry override
# (concurrent-request isolation) is honored. Absent ⇒ a fixed (possibly empty) stack.
# @implements GEN-13
MiddlewareStackSource = Callable[[], Sequence[Middleware]]


# @implements GEN-13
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

    __slots__ = ("source", "log")

    # @implements GEN-13
    def __init__(
        self,
        stack_or_source: Union[Sequence[Middleware], MiddlewareStackSource, None] = None,
        log: Optional[Middleware] = None,
    ) -> None:
        #: The logger's hook: what :meth:`wrap_unseen` still runs inside.
        self.log = log
        if stack_or_source is None:
            fixed: List[Middleware] = []
            self.source: MiddlewareStackSource = lambda: fixed
        elif callable(stack_or_source):
            self.source = stack_or_source
        else:
            fixed = list(stack_or_source)
            self.source = lambda: fixed

    # @implements GEN-13
    @property
    def is_empty(self) -> bool:
        """Is the chain empty RIGHT NOW (⇒ this ``wrap`` is a guaranteed passthrough)?"""
        return not self.source()

    # @implements GEN-13
    def wrap(self, sql: str, params: Sequence[Any], next_: "SeamNext[_T]") -> _T:
        """Fold the chain around ``next_``, then invoke it. Empty ⇒ ``next_(sql, params)`` verbatim."""
        stack = self.source()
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

    # @implements CONF-3, MW-1-1
    def wrap_unseen(self, sql: str, params: Sequence[Any], next_: "SeamNext[_T]") -> _T:
        """Run a statement the application's middlewares do not see: the logger alone reports it."""
        return next_(sql, params) if self.log is None else self.log(sql, params, next_)


# ── The ExecutionContext (§2 / §5) — ONE interface ────────────────────────────


# @implements RW-1, RW-3
class ExecutionContext:
    """The execution context threaded through the leaf transport and the central execute/run
    seam in place of a raw :class:`Driver`. It carries the
    connection provider (the primary driver + an optional pinned tx connection), the middleware chain,
    and derives a tx-scoped ctx via :meth:`with_connection`.

    ctx propagation (§3, Python-idiomatic) is via a module-level :data:`contextvars.ContextVar`: a
    transaction pins its owned connection into a derived ctx and runs the body inside
    :func:`run_with_pinned_contexts`, so a concurrent execution scope (a distinct thread) sees its OWN
    contextvar value — its own tx connection — never another's. The pin is keyed by the ctx's owner
    (:meth:`pin_owner`), so a ctx of another owner (another database) never sees it.

    ## Phase C routing (#90) — reader/writer + named-DB + writer scope

    An OPTIONAL ``routing`` (a ``litedbmodel_runtime.connection_routing.RoutingConfig``) completes
    ``connection_for``'s resolution steps 2-4 (reader/writer split, named-DB, writer scope). Absent ⇒
    the byte-identical Phase A/B single-``driver`` path (``context_for_driver`` builds NO routing). The
    active-tx pin STILL comes first (step 1) — a transaction runs entirely on ONE pinned writer
    connection, so a statement naming a DIFFERENT database is rejected there rather than routed. Only when
    routing IS present does ``connection_for`` consult the registry; the driver-only ctors keep working
    unchanged.
    """

    __slots__ = ("_driver", "_direct", "middleware", "_pinned", "_read_only", "_routing", "_connection", "given", "outside")

    # @implements RW-1, RW-3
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
        # The connection of a driver that is ONE connection (not a pool), made on the first statement.
        self._direct: Optional[Connection] = None
        self.middleware = middleware
        # The pinned tx connection (present ⇒ a tx-scoped ctx; every statement
        # of the tx's own database (an unnamed one, or one naming that database) resolves it).
        self._pinned = pinned
        # The READ-ONLY marker (Phase B / #84 write=tx guard — mirror v1 `withWriter` / the TS
        # `withReadOnly` ALS marker / rust/go `read_only`): a write in a read-only-scoped ctx is
        # REJECTED (WriteInReadOnlyContextError). Derived via `with_read_only`.
        self._read_only = read_only
        # Phase C (#90): the OPTIONAL routing config (the registry). None ⇒ the
        # single-driver Phase A/B path (byte-identical). Typed loosely (Any) to avoid a circular import
        # with connection_routing (which imports Connection/StatementIntent from here).
        self._routing = routing
        # Phase C-2: the named-DB this ctx's transactions route to (the tx acquires from THIS named
        # connection's writer pool). None ⇒ the default connection. Ignored when routing is None.
        self._connection = connection
        #: The connection the application gave the transaction of this ctx (``TransactionOptions.connection``).
        self.given: Optional[Any] = None
        #: Does the ctx run outside the transactions that are open (:meth:`outside_transactions`)?
        self.outside = False

    # @implements RW-1
    @property
    def driver(self) -> Optional[Driver]:
        """The primary driver (for the pooled read fan-out, which needs a thread-shared driver — the
        tx path never fans out, so this is the non-tx provider). ``None`` for a routing-only ctx built
        via ``set_config`` (the routed tx path acquires from the target connection's writer pool)."""
        return self._driver

    # @implements RW-1
    @property
    def routing(self) -> Optional[Any]:
        """The Phase C routing config (the registry), or ``None`` on the single-driver
        Phase A/B path."""
        return self._routing

    # @implements TX-10-2
    def pin_owner(self) -> object:
        """The identity a transaction pinned for this ctx is keyed by (:func:`current_context`). On the
        single-driver path it is the driver: every ctx over that driver (each :func:`context_for_driver`
        of it, every derivation) shares its connection and so its transaction. On a routed ctx it is the
        routing config: a routed transaction opens on the writer of a NAMED connection, so no single
        driver names it; every ctx over this config joins it, while a ctx over another config does not."""
        return self._routing if self._routing is not None else self._driver

    # @implements TX-9, TX-10-2
    def in_transaction(self) -> bool:
        """Is this a tx-scoped ctx (a pinned connection is present)? This is the Python analogue of
        the TS async-local "inside a transaction" marker — the write=tx guard reads it (via the
        ambient contextvar), and the public :func:`transaction` boundary reads it for NESTED-tx join
        detection."""
        return self._pinned is not None

    # @implements TX-1, TX-2, TX-10-4
    def ran_by_hand(self, sql: str, failed: bool = False) -> None:
        """``sql``, written by hand, ran on this ctx, or ``failed``: in a transaction it may have ended it."""
        if isinstance(self._pinned, _SettleGuardConnection):
            self._pinned.ran_by_hand(sql, failed)

    # @implements TX-9
    def caller_transaction(self) -> bool:
        """Did the CALLER begin a transaction on its own connection?"""
        driver = self._driver
        if isinstance(driver, SqliteDriver):
            return driver.conn.in_transaction
        return isinstance(driver, _OpenedDriver) and driver.in_transaction()

    # @implements RW-3
    def read_only(self) -> bool:
        """Is this a READ-ONLY-scoped ctx (Phase B / #84 write=tx guard)? A write here is REJECTED
        (:class:`WriteInReadOnlyContextError`). Derived via :meth:`with_read_only`."""
        return self._read_only

    # @implements GEN-6
    @property
    def connection_name(self) -> Optional[str]:
        """The database the transactions of the ctx open on, ``None`` for the default one."""
        return self._connection

    # @implements RW-3
    def with_read_only(self) -> "ExecutionContext":
        """Derive a READ-ONLY-scoped ctx (mirror v1 ``withWriter`` / the TS ``withReadOnly`` / rust/go
        ``with_read_only``): reads are allowed, but ANY write that passes the write check
        (:func:`check_write`, which the write leaves of generated code do) is rejected with
        :class:`WriteInReadOnlyContextError`. A tx-scoped ctx INHERITS its pinned connection + driver +
        middleware; a Transaction() opened inside a read-only scope stays read-only (v1 parity)."""
        return ExecutionContext(
            self._driver, self.middleware, self._pinned, read_only=True, routing=self._routing, connection=self._connection
        )

    # @implements RW-1, GEN-6, REQ-2
    def connection_for(self, intent: StatementIntent = READ_INTENT) -> Connection:
        """Resolve WHICH connection a statement runs on (§3). Resolution order (first match wins):

          1. the tx-owned (pinned) connection — inside a tx it serves every statement of the tx's own database,
             because a transaction is ONE
             connection. A statement naming a DIFFERENT database than the transaction opened on therefore
             cannot be honored and is LOUD (:func:`~litedbmodel_runtime.connection_routing.assert_tx_db_agrees`);
             an unnamed one, and one naming the SAME database, run on the pin.
          2-4. when Phase C routing is present: named-DB → reader/writer split → withWriter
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
                connection_routing.assert_tx_db_agrees(intent.db, self._connection)
            return self._pinned
        if self._routing is not None:
            # Phase C (#90): named-DB → reader/writer → withWriter.
            return connection_routing.scoped_route(intent, self._routing)
        # No pin: a statement that NAMES a database has nowhere to go on a single-driver ctx either
        # (there is no registry to resolve the name against), so it is LOUD — exactly as an unregistered name is on a
        # routed ctx (``ConnectionRegistry.pair_for``). Running it on the primary driver instead would
        # execute it against a DIFFERENT database than its model declares, silently (#217).
        if intent.db is not None:
            connection_routing.assert_routable_named_db(intent.db, "a single-driver (non-routed) execution context")
        if self._direct is not None:
            return self._direct
        if isinstance(self._driver, _PooledDriver):
            return connection_routing.scoped_driver(self._driver)
        self._direct = self._driver if isinstance(self._driver, SqliteDriver) else DriverConnection(self._driver)
        return self._direct

    # @implements RW-1
    def with_connection(self, conn: Connection, tx: bool) -> "ExecutionContext":
        """Derive a tx-scoped ctx pinning ``conn`` (every statement of the tx's own database (an unnamed one, or one naming that database) resolves it while ``tx`` is True).
        The derived ctx shares the primary driver + middleware chain + routing, and INHERITS the
        read-only marker (a tx opened inside a read-only scope stays read-only — v1 parity). This is the
        Python analogue of the TS ``withConnection(conn, tx)`` / go ``WithTxConnection`` / rust
        ``with_tx_connection``.
        """
        derived = ExecutionContext(
            self._driver,
            self.middleware,
            conn if tx else None,
            read_only=self._read_only,
            routing=self._routing,
            connection=self._connection,
        )
        derived.given = self.given
        return derived

    # @implements GEN-6, MDB-1
    def outside_transactions(self, connection: Optional[str]) -> "ExecutionContext":
        """Derive a ctx of the database ``connection`` that runs outside the transactions that are open."""
        ctx = ExecutionContext(self._driver, self.middleware, read_only=self._read_only, routing=self._routing, connection=connection)
        ctx.outside = True
        return ctx

    # @implements GEN-6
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

    # @implements TX-11, RW-1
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
        if isinstance(self.given, AcquiredConnection):
            return self.given._checkout(self)
        attempt = 0
        while True:
            attempt += 1
            tx = self._checkout_tx()
            if check_attempts == 0:
                return tx
            try:
                tx.all("SELECT 1", [])
                return tx
            except Exception:
                tx.release(True)
                if attempt >= check_attempts:
                    raise

    # @implements RW-1, GEN-6
    def _checkout_tx(self) -> "TxConnection":
        """One acquisition of :meth:`begin_tx`, resolved as described there."""
        given = None if isinstance(self.given, AcquiredConnection) else self.given
        if self._routing is not None:
            return connection_routing.routed_begin_tx(self._routing, self._connection, given)
        if given is not None:
            return given_tx(given)
        if self._driver is None:
            raise ValueError("scp exec-context: no driver and no routing config — cannot begin a transaction")
        return connection_routing.scoped_driver(self._driver).begin_tx()


# ── ctx propagation (§3) — the Python-idiomatic contextvars slot ──────────────

# Per-execution-scope ambient pins: the ContextVar carrying the pinned ExecutionContext of each owner
# (§3), keyed by the id of the ctx's :meth:`ExecutionContext.pin_owner` — the Python form of the TS
# ``asyncCtxStore`` map keyed by execution context (010a3fb) and the PHP ``TxAmbient`` keyed by owner. One
# process can hold several independent contexts (one database per tenant), and a transaction pinned for
# one of them is not the transaction of another. A concurrent scope (a distinct thread) sees its OWN
# value; the base value (outside a tx) is empty. A mapping set here is never mutated: a pin sets a copy.
# The pinned ctx references its owner, so the owner is alive — and its id cannot be reused — for as long
# as the pin is in the mapping.
# @implements TX-10-2
_NO_PINS: Mapping[Tuple[int, str], ExecutionContext] = {}
# @implements TX-10-2
_ctx_var: "contextvars.ContextVar[Mapping[Tuple[int, str], ExecutionContext]]" = contextvars.ContextVar(
    "litedbmodel_scp_exec_context", default=_NO_PINS
)


# @implements TX-10-2
def current_context(ctx: ExecutionContext, db: Optional[str] = None) -> Optional[ExecutionContext]:
    """The ctx pinned for ``ctx``'s owner in THIS execution scope (a tx-scoped ctx inside a
    :func:`with_transaction_decided` body, or a ctx :func:`run_with_pinned_contexts` pinned), or ``None``.
    A callee handed the outer ctx resolves the tx-owned connection through it; a ctx with another owner
    never sees it. Of the transactions of several databases it is that of the database ``db``, else the innermost. The Python
    analogue of the TS ``currentPinnedAsyncConnection(owner)``."""
    pins = _ctx_var.get()
    if not pins or ctx.outside:
        return None
    if db is not None and (named := pins.get(_pin_key(ctx, db))) is not None:
        return named
    owner = id(ctx.pin_owner())
    return next((pin for (of, _), pin in reversed(pins.items()) if of == owner), None)


# @implements TX-10-2, GEN-6
def _pin_key(ctx: ExecutionContext, db: Optional[str]) -> Tuple[int, str]:
    """What the ctx of a transaction on the database ``db`` is pinned under."""
    return id(ctx.pin_owner()), connection_routing.effective_connection(db)


# @implements TX-10, GEN-6
def in_transaction_of(ctx: ExecutionContext, db: Optional[str]) -> bool:
    """Is a transaction on the database ``db`` (``None``: the default) open for the owner of ``ctx`` in this scope?"""
    pin = _ctx_var.get().get(_pin_key(ctx, db))
    return pin is not None and pin.in_transaction()


# @implements TX-9, RW-3
def pinned_contexts() -> Tuple[ExecutionContext, ...]:
    """Every ctx pinned in THIS execution scope, whatever its owner (the scope-wide write=tx guard
    markers and :func:`~litedbmodel_runtime.connection_routing.with_writer` read them)."""
    return tuple(_ctx_var.get().values())


# @implements TX-10-2
def run_with_pinned_contexts(ctxs: Sequence[ExecutionContext], fn: Callable[[], _T]) -> _T:
    """Run ``fn`` with each of ``ctxs`` pinned as the ambient ctx of its owner for THIS scope: every
    ``current_context(c)`` for a ``c`` of that owner inside ``fn`` returns it. The pins of every other owner are kept; the
    prior pins are restored on exit."""
    pins = dict(_ctx_var.get())
    for ctx in ctxs:
        pins[_pin_key(ctx, ctx.connection_name)] = ctx
    token = _ctx_var.set(pins)
    try:
        return fn()
    finally:
        _ctx_var.reset(token)


# ── The central seam (§2) — the ONLY place SQL meets a connection ─────────────


# @implements RW-1, GEN-13, REQ-1
def execute(ctx: ExecutionContext, sql: str, params: Sequence[Any], intent: StatementIntent = READ_INTENT) -> Rows:
    """Central READ seam: ① middleware chain, ② resolve the connection, ③ execute. Every read
    (primary read node, relation batch, tx-body SELECT/RETURNING) funnels through here. The rows are plain
    dicts."""
    return row_dicts(read(ctx, sql, params, intent))


# @implements RW-1, GEN-13, REQ-1
def read(ctx: ExecutionContext, sql: str, params: Sequence[Any], intent: StatementIntent) -> Rows:
    """:func:`execute` for the leaf transport, which takes the rows as the driver read them. A middleware
    receives and returns plain dicts, so with one registered the rows are dicts."""
    require_connection_scope()
    conn = ctx.connection_for(intent)
    if not ctx.middleware.source():
        return conn.execute(sql, params) if intent.read_spec is None else conn.execute(sql, params, intent.read_spec)
    spec = intent.read_spec
    return ctx.middleware.wrap(sql, params, lambda s, p: row_dicts(conn.execute(s, p) if spec is None else conn.execute(s, p, spec)))


# @implements RW-1, GEN-13, REQ-1
def run(ctx: ExecutionContext, sql: str, params: Sequence[Any], intent: StatementIntent = WRITE_INTENT) -> RunInfo:
    """Central WRITE seam: ① middleware chain, ② resolve the connection, ③ run. Every write and every
    tx-control statement (BEGIN/COMMIT/ROLLBACK on the non-tx driver path) funnels through here."""
    require_connection_scope()
    conn = ctx.connection_for(intent)
    if not ctx.middleware.source():
        return conn.run(sql, params)
    return ctx.middleware.wrap(sql, params, conn.run)


# ── Backward-compat wrappers (§6) ──────────────────────────────────────────────


# @implements GEN-13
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
    return ExecutionContext(driver, MiddlewareChain(middleware.active_sql_middlewares), None)


# @implements MW-4
def as_context(driver_or_ctx: Union[Driver, ExecutionContext]) -> ExecutionContext:
    """Accept EITHER a raw :class:`Driver` (wrap it via :func:`context_for_driver` — the byte-identical
    backward-compat path) OR an already-built :class:`ExecutionContext` (pass through). The leaf
    transport binding (:func:`~litedbmodel_runtime.leaves.with_leaf_transport`) takes this union so a caller that threads a raw driver keeps working
    while the ctx-threaded internals funnel every SQL through the seam.
    """
    if isinstance(driver_or_ctx, ExecutionContext):
        return driver_or_ctx
    return context_for_driver(driver_or_ctx)


# @implements REQ-1
def _in_request_scope(fn: Callable[..., _T]) -> Callable[..., _T]:
    """A transaction boundary is a request scope by itself: it runs its whole span (every attempt of a
    retried transaction) on one scope connection. Called inside a scope, it uses that scope's."""

    @functools.wraps(fn)
    def wrapper(*args: Any, **kwargs: Any) -> _T:
        if current_connection_scope() is not None:
            return fn(*args, **kwargs)
        with connection_scope():
            return fn(*args, **kwargs)

    return wrapper


# ── The per-execution-ownership transaction (§3) — the concurrent-tx fix ──────


# @implements TX-10
class TxDecision:
    """The body's decision about how to end the transaction — so a body can legitimately ROLLBACK and
    STILL return a value (the gate short-circuit: a failed gate rolls back but is NOT an error, it
    returns ``committed:false``). A raised exception from the body always rolls back + re-raises.
    """

    __slots__ = ("rollback", "value")

    # @implements TX-10
    def __init__(self, rollback: bool, value: Any) -> None:
        self.rollback = rollback
        self.value = value


# @implements TX-10
def commit(value: _T) -> TxDecision:
    """The COMMIT decision (the tx's owned connection commits, then ``value`` returns)."""
    return TxDecision(rollback=False, value=value)


# @implements TX-10
def rollback(value: _T) -> TxDecision:
    """The (non-error) ROLLBACK decision (the tx's owned connection rolls back, then ``value`` returns
    — a legitimate gate short-circuit)."""
    return TxDecision(rollback=True, value=value)


# @implements MW-1-1
def _not_passed_on(sql: str) -> RuntimeError:
    """The failure of a transaction whose ``sql`` a middleware answered in the place of the database."""
    what = "The transaction was rolled back, and nothing was saved" if sql == "COMMIT" else "The transaction did not begin"
    return RuntimeError(f"{what}: a middleware did not pass '{sql}' on to the database.")


# @implements MW-1-1, TX-4
class _TxControl:
    """The statements that begin and end a transaction. They pass the middlewares, and what counts is the answer of the
    connection, not that of a middleware: a transaction whose BEGIN did not reach it does not begin, and one whose
    COMMIT did not is rolled back. They are not writes of the user, so the write=tx guard does not apply to them."""

    __slots__ = ("_ctx", "_tx", "_guard", "_sent", "begun", "open")

    # @implements MW-1-1
    def __init__(self, ctx: ExecutionContext, tx: "TxConnection", guard: "_SettleGuardConnection") -> None:
        self._ctx = ctx
        self._tx = tx
        self._guard = guard
        #: Did a middleware pass the last statement on?
        self._sent = False
        #: The BEGIN ran.
        self.begun = False
        #: The transaction is open on the connection: neither a COMMIT nor a ROLLBACK ran since its BEGIN.
        self.open = False

    # @implements TX-13
    def _send(self, sql: str, params: Sequence[Any]) -> RunInfo:
        """Run ``sql`` on the connection itself."""
        self._sent = True
        try:
            return self._tx.run(sql, params)
        except Exception as error:
            if self._guard.rolled_back and not is_connection_error(error):
                return RunInfo(0, 0)  # SQLite refuses the ROLLBACK of a transaction it has undone; the connection is fine
            raise

    # @implements MW-1-1
    def _pass(self, sql: str, opens: bool) -> bool:
        """Send ``sql`` through the middlewares; ``opens``: is the transaction open once it ran? Did a middleware pass it
        on? The failure of the connection is raised, whatever a middleware made of it."""
        self._sent = False
        if self._ctx.middleware.is_empty:
            self._send(sql, [])
            self._ran(opens)
            return True
        failure: Optional[BaseException] = None

        def send(statement: str, params: Sequence[Any]) -> RunInfo:
            nonlocal failure
            failure = None
            try:
                info = self._send(statement, params)
            except BaseException as error:
                failure = error
                raise
            self._ran(opens)
            return info

        self._ctx.middleware.wrap(sql, [], send)
        if failure is not None:
            raise failure
        return self._sent

    # @implements TX-4
    def _ran(self, opens: bool) -> None:
        self.open = opens
        self.begun = self.begun or opens

    # @implements MW-1-1, TX-10
    def begin(self, before: Sequence[str], after: Sequence[str]) -> None:
        """The isolation ``SET`` and the BEGIN, in their order: MySQL takes the ``SET`` before it, PostgreSQL after."""
        for statement in (*before, "BEGIN", *after):
            sent = self._pass(statement, self.open or statement == "BEGIN")
            if not sent:
                raise _not_passed_on(statement)

    # @implements MW-1-1, TX-4
    def commit(self) -> None:
        """COMMIT. The caller undoes a transaction whose COMMIT failed (:meth:`rollback`)."""
        if not self._pass("COMMIT", False):
            try:
                self._roll_back_unseen()
            except Exception:
                pass  # It stays open, and the connection is destroyed
            raise _not_passed_on("COMMIT")

    # @implements MW-1-1, TX-4
    def rollback(self) -> None:
        """ROLLBACK, when the transaction is open. One no middleware passes on runs on the connection itself, unseen by
        the middlewares of the application."""
        if not self.open:
            return
        try:
            self._pass("ROLLBACK", False)
        finally:
            if not self._sent:
                self._roll_back_unseen()

    # @implements MW-1-1
    def _roll_back_unseen(self) -> None:
        self._ctx.middleware.wrap_unseen("ROLLBACK", [], self._send)
        self._ran(False)


# @implements TX-2, TX-4, TX-13, MW-1-1
@_in_request_scope
def with_transaction_decided(
    ctx: ExecutionContext,
    body: Callable[["ExecutionContext"], TxDecision],
    before: Sequence[str] = (),
    after: Sequence[str] = (),
    check_attempts: int = 0,
    saved: Callable[[], None] = lambda: None,
    begin_failed: Callable[[], None] = lambda: None,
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
         with a :func:`check_write` before it), so it is EXEMPT from the write=tx guard (BEGIN/COMMIT/ROLLBACK/SET are not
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
    runs only on a connection that passed a ``SELECT 1`` probe (:meth:`ExecutionContext.begin_tx`). ``saved`` is called
    when a failure comes after the COMMIT ran: the retry does not run the body again. ``begin_failed`` is called when the
    BEGIN did not run.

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
    # In a transaction the application began, BEGIN would commit it (MySQL) or the COMMIT would (PostgreSQL): nothing is sent.
    begun_by_hand = getattr(tx, "begun_by_hand", None)
    try:
        begun = begun_by_hand is not None and begun_by_hand()
    except BaseException:  # MySQL was asked on a connection that broke
        tx.release(True)
        raise
    if begun:
        tx.release(False)
        raise RuntimeError("cannot start a transaction within a transaction: the application has one open on the connection")
    # The body's ctx pins the connection through a settle guard: once the body has settled, a ctx it
    # leaked (e.g. onto a thread left running) is refused with TransactionClosedError instead of reaching
    # the connection — in the COMMIT/ROLLBACK window it would run inside the tx and be committed. #330.
    guard = _SettleGuardConnection(tx)
    tx_ctx = ctx.with_connection(guard, True)

    # The connection goes back to the pool only when a COMMIT/ROLLBACK that COMPLETED on it left it outside the
    # transaction; every other way out (a failed BEGIN, a failed ROLLBACK) destroys it (the #78 discard-on-poison).
    control = _TxControl(ctx, tx, guard)
    # The tx-scoped ctx is the ambient one of its owner for the whole span (the pins of other owners are kept).
    token = _ctx_var.set({**_ctx_var.get(), _pin_key(ctx, ctx.connection_name): tx_ctx})
    try:
        # OPEN the tx. A failure after the BEGIN ran leaves a transaction to end.
        try:
            control.begin(before, after)
        except BaseException:
            if not control.begun:
                begin_failed()
            _undo(control)
            raise
        try:
            decision = body(tx_ctx)
            # The body returned: from here only the runtime's tx-control runs. settle() waits for a
            # statement still in flight and reports whether one was unfinished.
            unfinished = guard.settle()
            if guard.saved:
                saved()
        except BaseException as body_exc:
            # The body raised: settle() waits for a statement still in flight (idempotent).
            body_unfinished = guard.settle()
            if guard.ended_by_own:
                control.open = False
            if guard.saved:
                saved()
            # A body error rolls back (BEST-EFFORT) then re-raises the ORIGINAL failure.
            _undo(control)
            if body_unfinished:
                # A statement started inside the body had not finished when it failed: surface
                # TransactionClosedError (the body error is its __cause__) so the retry decision does
                # not depend on the body's error and the body is never re-run. #330.
                raise TransactionClosedError(unfinished=True) from body_exc
            raise
        if guard.ended_by_own:
            control.open = False
        if unfinished:
            # A statement started inside the body had not finished when it returned: never COMMIT it
            # (the settle waited for it, so the connection is idle) — roll back and fail. #330.
            control.rollback()
            raise TransactionClosedError(unfinished=True)
        if guard.lost and not decision.rollback:
            _undo(control)
            raise TransactionRolledBackError(guard.failure, savepoint=True)  # type: ignore[arg-type]
        if guard.ended_by_own:
            return decision.value
        if decision.rollback:
            # A legitimate non-error rollback (e.g. a gate short-circuit): roll back, return value.
            # A rollbackOnly (dry-run) tx commits nothing.
            control.rollback()
            return decision.value
        # The body handled the failure of a statement and returned; the transaction may be gone with it.
        failure = guard.failure
        aborted = False
        if failure is not None:
            if guard.rolled_back:
                control.rollback()
                raise TransactionRolledBackError(failure)
            aborted = guard.aborted()
        try:
            control.commit()
        except BaseException:
            # A refused COMMIT can leave the tx open (SQLite: a deferred constraint), and the driver may keep the
            # connection: end it, then re-raise the ORIGINAL failure. A middleware can fail after the COMMIT ran.
            if not control.open:
                saved()
            _undo(control)
            raise
        if aborted:
            raise TransactionRolledBackError(failure, savepoint=True)  # type: ignore[arg-type]
        return decision.value
    finally:
        # The SINGLE release point — runs on every path (success, BEGIN error, body error, raising
        # commit/rollback). Idempotent on the TxConnection side, but this is the only caller.
        _ctx_var.reset(token)
        tx.release(control.open or not control.begun)


# @implements TX-4
def _undo(control: _TxControl) -> None:
    """End a transaction that failed. A failure of its ROLLBACK does not mask the first one: it stays open, and the
    connection is destroyed."""
    try:
        control.rollback()
    except Exception:
        pass


# @implements TX-15
def with_transaction(
    ctx: ExecutionContext,
    body: Callable[["ExecutionContext"], _T],
) -> _T:
    """The simple form of :func:`with_transaction_decided`: ``body`` returns a value ⇒ COMMIT + return
    it; a raised exception ⇒ ROLLBACK + re-raise. For a body that never legitimately rolls back with a
    value."""
    return with_transaction_decided(ctx, lambda tx_ctx: commit(body(tx_ctx)))


# ── The write=tx GUARD seam (Phase B / #84) ────────────────────────────────────


# @implements RW-3
def ambient_read_only() -> bool:
    """Is THIS execution scope a READ-ONLY context? Reads every pinned ctx's read-only marker (like the
    TS ``readOnlyStore``, the marker belongs to the scope, not to one context), OR the
    Phase C :func:`litedbmodel_runtime.connection_routing.with_writer` bare read-only marker (so a write
    inside ``with_writer`` is rejected even when routing is not ctx-threaded — v1's writerContext is
    both writer-routing and read-only)."""
    if any(pinned.read_only() for pinned in pinned_contexts()):
        return True
    return connection_routing.in_writer_read_only_scope()


# @implements TX-9, RW-3
def check_write(ctx: ExecutionContext, operation: str, model: Optional[str] = None) -> None:
    """Enforce the write=tx guard: a write runs only inside an open transaction of ``ctx`` — the connections the
    statement itself would run on, so a transaction of another configuration does not count. A transaction the caller
    began on its own ``sqlite3`` connection does. A read-only scope is checked FIRST (v1 order). Called at every write
    ENTRY before any SQL is issued."""
    active = current_context(ctx) or ctx
    in_transaction = active.in_transaction() or active.caller_transaction()
    check_write_allowed(operation, model, in_transaction, active.read_only() or ambient_read_only())


# ── A connection the application acquired ──


# @implements TX-7, TX-7-2, FR-033
class AcquiredConnection:
    """The writer connection of a database, taken by the application for transactions (``TransactionOptions.connection``) so
    that connections are taken in the order of the calls. The request scope keeps it."""

    __slots__ = ("_ctx", "_conn", "_released")

    def __init__(self, ctx: ExecutionContext, conn: Any) -> None:
        self._ctx = ctx
        self._conn = conn
        self._released = False

    # @implements TX-7-2
    def release(self, error: Optional[BaseException] = None) -> None:
        """End the use of the connection, once, however often it is called: it stays with the request scope. With ``error``
        it is dropped, and what follows in the scope runs on another one."""
        if self._released:
            return
        self._released = True
        if error is not None:
            self._ctx._checkout_tx().release(True)

    # @implements TX-7
    def _checkout(self, ctx: ExecutionContext) -> TxConnection:
        """The connection, for the transaction of ``ctx`` given it. When it broke the request has another one by now, and this fails."""
        tx = ctx._checkout_tx()
        if self._conn is not None and getattr(tx, "_conn", None) is not self._conn:
            tx.release(False)
            raise RuntimeError("transaction(): the connection given broke")
        return tx

    # @implements TX-7
    def _assert_for(self, ctx: ExecutionContext) -> None:
        """Refuse a transaction of ``ctx`` that this is no connection for."""
        if self._released:
            raise ValueError("transaction(): the connection given was released")
        if connection_routing.effective_connection(ctx.connection_name) != connection_routing.effective_connection(self._ctx.connection_name):
            raise ValueError("transaction(): the connection given is one of another database")


# @implements TX-7-2, REQ-2
def acquire_connection(ctx: ExecutionContext, connection: Optional[str] = None) -> AcquiredConnection:
    """Take the writer connection of the database ``connection`` (``None``: the default) for the request scope."""
    ctx = ctx.with_connection_name(connection)
    tx = ctx._checkout_tx()
    conn = getattr(tx, "_conn", None)
    tx.release(False)  # the scope keeps it, or the transaction that holds it
    return AcquiredConnection(ctx, conn)


# ── The PUBLIC user-controlled transaction boundary (Phase B-core / #86, python) ──


# @implements TX-10
_DEFAULT_TX_OPTIONS = TransactionOptions()


# @implements TX-10, TX-10-2, TX-1
@_in_request_scope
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
    operations so they commit or roll back TOGETHER. An application opens it on the configured database with
    ``DBModel.transaction`` and calls the generated methods inside::

        def rename():
            user = repo.find_unique(email="ann@example.com")
            repo.update(id=user.id, name="Anne")

        DBModel.transaction(rename)  # a transaction is a connection scope of its own

    ## What it does (v1 ``DBModel.transaction`` :2787 parity, on the SCP seam)

    It acquires ONE owned connection (``driver.begin_tx`` with the isolation prelude), pins it into a
    tx-scoped :class:`ExecutionContext` **propagated via** :data:`contextvars` (:func:`run_with_pinned_contexts`),
    runs ``fn``, then COMMITs (or ROLLBACKs on a body error / ``options.rollback_only``), with the #81
    retry loop (deadlock / serialization / connection error) wrapped around the WHOLE boundary — a
    FRESH owned connection per attempt.

    ## The ambient-tx JOIN — how operations participate (the core #86 fix; python = contextvars)

    ``fn`` takes NO connection argument. Instead the pinned tx ctx lives in the ambient contextvar under
    ``ctx``'s owner (:func:`current_context`). Every operation ``fn`` issues on a ctx of that owner — a
    write via the write seam (after :func:`check_write`), a read via the read seam — resolves that
    ambient pinned ctx and runs its statements on THAT connection **without opening its own BEGIN/COMMIT** (the nested-join,
    below). So N operations inside one ``transaction(fn)`` produce exactly ONE BEGIN + ONE COMMIT on
    ONE connection. Outside a ``transaction(fn)`` the ambient pin is absent, so :func:`check_write` rejects a
    bare write (:class:`WriteOutsideTransactionError`).

    NESTED ``transaction()`` on a ctx of the same owner joins the outer (one physical BEGIN/COMMIT; an
    inner error rolls back the WHOLE tx). Isolation/retry/rollback_only options on a nested call are
    IGNORED (the outer owns them). Mirrors v1 ``DBModel.transaction`` :2794-2797. A nested
    ``transaction()`` on a ctx of ANOTHER owner (another database) opens and commits its own.
    """
    opts = options if options is not None else _DEFAULT_TX_OPTIONS

    # NESTED-TX JOIN (mirror v1 :2794): already inside a tx on this ctx's owner ⇒ join the outer.
    # No new connection, no BEGIN/COMMIT — the inner body is part of the outer physical transaction.
    # Isolation/retry/rollback_only on a nested call are ignored: the outer owns the envelope. A tx open
    # on ANOTHER owner, or on another database, is not this one's, so this call opens its own.
    key = _pin_key(ctx, connection if connection is not None else ctx.connection_name)
    pins = _ctx_var.get()
    outer = pins.get(key)
    if outer is not None and outer.in_transaction():
        if opts.connection is not None and opts.connection is not outer.given:
            raise ValueError("transaction(): the connection option is a different connection from the enclosing transaction's")
        # It is the innermost one while ``fn`` runs.
        token = _ctx_var.set({**{k: pin for k, pin in pins.items() if k != key}, key: outer})
        try:
            return fn()
        finally:
            _ctx_var.reset(token)

    # Validate + build the isolation prelude BEFORE acquiring a connection (fail-closed: SQLite + a
    # level is a hard error; an unsupported isolation must not open a tx it can't honor).
    before, after = isolation_prelude(dialect_name, opts.isolation)

    # Phase C-2: route the transaction to a NAMED connection's writer pool (default when absent). On the
    # single-driver path this is a no-op shape change. `begin_tx` (in with_transaction_decided) then
    # acquires the tx-owned connection from that named connection's writer pool.
    tx_ctx = ctx.with_connection_name(connection) if connection is not None else ctx
    if opts.connection is not None:
        if isinstance(opts.connection, AcquiredConnection):
            opts.connection._assert_for(tx_ctx)
        tx_ctx = tx_ctx.with_connection_name(tx_ctx._connection)
        tx_ctx.given = opts.connection

    retry_limit = 1
    if opts.retry_on_error:
        retry_limit = opts.retry_limit if opts.retry_limit >= 1 else 1

    attempt = 0
    # Set when the previous attempt failed with a connection error: this attempt then runs only on a
    # connection that passed a probe, at most retry_limit tried (:meth:`ExecutionContext.begin_tx`).
    check_attempts = 0
    replaced = False
    while True:
        attempt += 1
        # ONE attempt on a FRESH owned connection (a retry after a connection error thus RECONNECTS).
        # `fn` reads the pinned tx ctx from the ambient contextvar (run_with_pinned_contexts inside
        # with_transaction_decided), so every op JOINs this one connection.
        body_returned = False
        committed = False
        begun = True

        def saved() -> None:
            nonlocal committed
            committed = True

        def begin_failed() -> None:
            nonlocal begun
            begun = False

        def body(_tx_ctx: ExecutionContext) -> TxDecision:
            nonlocal body_returned
            value = fn()
            body_returned = True
            # rollback_only (dry-run): ROLLBACK but still return the body value — no committed change.
            return TxDecision(opts.rollback_only, value)

        try:
            return with_transaction_decided(
                tx_ctx, body, before, after, check_attempts, saved, begin_failed
            )
        except (WriteOutsideTransactionError, WriteInReadOnlyContextError, TransactionClosedError):
            # A guard rejection is a programming error, never retryable — re-raise immediately.
            raise
        except Exception as error:
            # PARITY (go `mapSqliteError` → `SqlFailure.Unwrap()` classified by `IsRetryableTxError` /
            # rust): map a RAW driver error into the `SqlFailure` envelope so the retry classifier reads
            # the TYPED SQLSTATE/errno THROUGH `.wrapped` — the SAME envelope go/rust classify through.
            # A live PG 40001 / MySQL 1213 (raised at COMMIT as a raw psycopg/PyMySQL error) thus flows
            # through `map_sqlite_error` here, making the `.wrapped` chain genuinely load-bearing on the
            # live retry path (neuter `.wrapped` → this classification goes RED). An already-mapped
            # `SqlFailure` (e.g. surfaced by the write check) is left as-is (no re-map).
            failure = error if isinstance(error, SqlFailure) else map_sqlite_error(error)
            # The connection of the request may have broken while it was not used: nothing was sent before a BEGIN that
            # failed, so it is run once more on another one, whatever the retry options are.
            if not begun and not replaced and opts.connection is None and is_connection_error(failure):
                replaced = True
                check_attempts = max(opts.retry_limit, 2)  # the one that broke may be there still
                attempt -= 1
                continue
            # A failure after the body returned is the COMMIT stage (a rollback_only tx has none). A
            # connection error there may have reached the server after the COMMIT took effect, so
            # re-running the body could write twice: surface it. A serialization failure / deadlock at
            # COMMIT means the tx was not committed and stays retryable. #330 defect 2.
            commit_connection_error = body_returned and not opts.rollback_only and is_connection_error(failure)
            if (
                attempt < retry_limit
                and opts.retry_on_error
                and not committed
                and not commit_connection_error
                and not (opts.connection is not None and is_connection_error(failure))
                and is_retryable_tx_error(failure)
            ):
                check_attempts = retry_limit if is_connection_error(failure) else 0
                # Exponential backoff before RETRYing the whole transaction on a fresh connection.
                backoff_ms = opts.retry_duration * (2 ** (attempt - 1))
                if backoff_ms > 0:
                    time.sleep(backoff_ms / 1000.0)
                continue
            # `failure` only classifies the retry; the caller gets the error the body raised, as in TS
            # (an application exception keeps its type) (#373).
            raise


# Both modules import the seam back, so they are bound after everything they import is defined.
from . import connection_routing, middleware  # noqa: E402
