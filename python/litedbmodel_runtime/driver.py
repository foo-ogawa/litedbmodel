"""litedbmodel v2 SCP — SQL driver seam (WS7b).

The minimal synchronous SQL-driver surface the runtime needs, mirroring the TS `SqliteDb`
seam (`prepare(sql).all(...) / .run(...)`). The conformance bar executes against an in-process
stdlib ``sqlite3`` connection (:class:`SqliteDriver`) — the sanctioned in-proc substitute for a
docker integration DB (#31 AC; live PG/MySQL is deferred to a coordinated cross-language docker
pass). A psycopg / mysql-connector driver plugs into this SAME abstract seam later: implement
:class:`Driver.prepare` returning a :class:`PreparedStatement` (`all` / `run`) over the
paramstyle the bundle's dialect emits (`$N` for Postgres, `?`/`%s` for MySQL) — no runtime change.
"""

from __future__ import annotations

import base64
import bisect
import contextlib
import contextvars
import functools
import json
import os
import re
import select
import sqlite3
import threading
import time
from typing import Any, Callable, Dict, FrozenSet, Iterable, List, Mapping, NamedTuple, Optional, Protocol, Sequence, Set, Tuple

from ._rows import WireRows
from .errors import _mysql_errno
from .tx_options import SqlOutsideScopeError, is_connection_error


# ── Rows ─────────────────────────────────────────────────────────────────────────────────────────
#
# A statement's rows are read into one :class:`~litedbmodel_runtime._rows.WireRows` (the column names once,
# each row the driver's own sequence), the form the generated module reads. A public surface (``all()``, the raw
# statement functions, a middleware) hands out plain dicts: :func:`row_dicts`.

# How many distinct statements each SQL-text rewrite (placeholder form, driver paramstyle) remembers. A
# statement's text is fixed by its declaration except for an optional WHERE, so a program has few of them.
# @implements SQL-1
REWRITE_CACHE_SIZE = 1024

# @implements PERF-2
_ROW_BUILDER_CACHE: "Dict[Tuple[str, ...], Callable[[Sequence[Any]], Dict[str, Any]]]" = {}


# @implements PERF-2
def _make_row_builder(cols: "Tuple[str, ...]") -> "Callable[[Sequence[Any]], Dict[str, Any]]":
    """Compile a straight-line ``row -> {col: row[i], …}`` builder for a fixed column tuple.

    The dict-literal is emitted with ``repr``-quoted keys (any column name is safe) and fixed
    positional indices, so the per-row cost is a single native dict construction — no ``zip``, no
    per-cell dispatch. Semantically identical to ``dict(zip(cols, row))``: same insertion order,
    duplicate names collapse to the last occurrence.
    """
    if not cols:
        return lambda _r: {}
    body = ", ".join(f"{c!r}: r[{i}]" for i, c in enumerate(cols))
    ns: Dict[str, Any] = {}
    exec(f"def _row_builder(r):\n    return {{{body}}}\n", ns)  # noqa: S102 — trusted DB column names, compiled once/col-set
    return ns["_row_builder"]


# @implements PERF-2
def row_dicts(rows: Any) -> List[Dict[str, Any]]:
    """``rows`` as plain dicts (a list a custom driver returned is one already). The builder is compiled once
    per column set."""
    if not isinstance(rows, WireRows):
        return rows
    cols = tuple(rows.names)
    build = _ROW_BUILDER_CACHE.get(cols)
    if build is None:
        build = _ROW_BUILDER_CACHE[cols] = _make_row_builder(cols)
    return [build(r) for r in rows.rows]


# @implements CONF-1
def _names(cur: Any) -> "Tuple[str, ...]":
    """The column names of a cursor's result."""
    return tuple([d[0] for d in cur.description]) if cur.description is not None else ()


# @implements CONF-1
class RunInfo:
    """The summary of a non-returning write: affected-row count + last insert rowid."""

    __slots__ = ("changes", "last_insert_rowid")

    # @implements CONF-1
    def __init__(self, changes: int, last_insert_rowid: int) -> None:
        self.changes = changes
        self.last_insert_rowid = last_insert_rowid


# @implements GEN-12, CRUD-4-1
class _ReadSpec:
    """How a connection reads the rows of one statement beyond running it as it is written. ``returning`` is the plan a
    write on MySQL, which has no RETURNING, gives the keys of its rows by (``_WrittenKeys``, each read final;
    :func:`_mysql_returning`); ``binary`` the passthrough columns whose bytes the connection hands over as they are
    (:func:`_fetch_all`). A statement may have both."""

    __slots__ = ("returning", "binary")

    # @implements GEN-12, CRUD-4-1
    def __init__(self, returning: Optional[Mapping[str, Any]], binary: Sequence[str]) -> None:
        self.returning = returning
        self.binary = binary


# @implements CONF-1
class PreparedStatement(Protocol):
    """A prepared statement: `all` returns the row list (SELECT/RETURNING); `run` a write summary."""

    # @implements CONF-1
    def all(self, params: Sequence[Any]) -> List[Dict[str, Any]]: ...

    # @implements CONF-1
    def run(self, params: Sequence[Any]) -> RunInfo: ...


# @implements RW-1, TX-4
class TxConnection(Protocol):
    """An OWNED transaction connection (Phase A / #78) — the Python analogue of v1 ``PoolTransaction``
    / go's ``*sql.Tx``. Acquired by :meth:`Driver.begin_tx`, it holds ONE connection for the
    transaction's whole duration: EVERY statement in the tx — the body (``all`` / ``run``) AND the
    tx-control (BEGIN / COMMIT / ROLLBACK / the isolation SET) — runs on it via ``run`` / ``all``. The
    tx-control is issued THROUGH the exec-context seam by ``with_transaction_decided`` (Phase D / #95,
    middleware-visible), NOT by this handle. The caller then :meth:`release` s the connection EXACTLY
    ONCE (back to the pool, or destroyed if poisoned).

    **Release ownership**: this handle is the connection OWNER, not the tx-control issuer. The seam
    combinator (``with_transaction_decided``) is the SOLE owner of :meth:`release`, calling it in a
    ``finally`` so the owned connection is returned/destroyed on EVERY path (success, BEGIN error, body
    error, AND a commit/rollback that itself raises — the leak the self-release model missed).
    :meth:`release` is idempotent (a second call is a no-op).

    Concurrent transactions each hold a DISTINCT handle over a DISTINCT pooled connection, so their
    writes never cross-talk — the isolation the removed driver-global ``_writer`` slot violated.
    """

    # @implements RW-1
    def all(self, sql: str, params: Sequence[Any]) -> List[Dict[str, Any]]: ...

    # @implements RW-1
    def run(self, sql: str, params: Sequence[Any]) -> RunInfo: ...

    # @implements TX-4
    def release(self, destroy: bool) -> None:
        """Release the owned connection EXACTLY ONCE (idempotent): back to the pool, or dropped when
        ``destroy`` (a poisoned connection — a BEGIN/COMMIT/ROLLBACK that itself raised). Called by the
        seam combinator in a ``finally``; the tx-control SQL itself is issued through the seam."""
        ...


# @implements CONF-1
class Driver(Protocol):
    """The synchronous SQL-driver seam (mirrors the TS `SqliteDb`)."""

    # @implements CONF-1
    def prepare(self, sql: str) -> PreparedStatement: ...

    # @implements RW-1
    def begin_tx(self) -> TxConnection:
        """Acquire + OWN a :class:`TxConnection` for a transaction (per-execution connection ownership,
        §3). The central seam's ``with_transaction`` pins the returned handle so every statement of the tx's own database in the
        tx body runs on it, and issues the isolation SET + BEGIN/COMMIT/ROLLBACK THROUGH the seam on this
        connection (Phase D / #95, middleware-visible) — this method only acquires the owned connection.
        Empty prelude ⇒ a bare ``BEGIN`` (the Phase A behavior, byte-identical statements + connection)."""
        ...


# @implements CONF-1
class _SqlitePrepared:
    """A prepared statement over a :class:`SqliteDriver`."""

    __slots__ = ("_driver", "_sql")

    # @implements CONF-1
    def __init__(self, driver: "SqliteDriver", sql: str) -> None:
        self._driver = driver
        self._sql = sql

    # @implements CONF-1
    def all(self, params: Sequence[Any]) -> List[Dict[str, Any]]:
        return row_dicts(self.wire_rows(params))

    # @implements CONF-1
    def wire_rows(self, params: Sequence[Any]) -> WireRows:
        return self._driver.execute(self._sql, params)

    # @implements CONF-1
    def run(self, params: Sequence[Any]) -> RunInfo:
        return self._driver.run(self._sql, params)


# @implements CONF-1, SQL-4
def _sqlite_all(conn: "sqlite3.Connection", sql: str, params: Sequence[Any], own: bool = False) -> WireRows:
    """Run a row-returning statement on ``conn`` and read its rows (SQLite returns native scalars). ``own`` is a
    connection the runtime opened, whose rows are tuples already."""
    cur = conn.execute(sql, tuple(params))
    if not own:
        cur.row_factory = None  # rows are read as tuples, whatever the connection's factory
    rows = WireRows(_names(cur), cur.fetchall())
    cur.close()
    return rows


# @implements CONF-1, SQL-4
def _sqlite_run(conn: "sqlite3.Connection", sql: str, params: Sequence[Any]) -> RunInfo:
    """Run a non-returning write (or tx-control) on ``conn`` and report the affected summary."""
    cur = conn.execute(sql, tuple(params))
    changes = cur.rowcount
    if changes < 0 and cur.description is None and _STARTS_WITH.match(sql) is not None:
        # A write that starts with WITH takes its count from changes().
        counted = conn.cursor()
        counted.row_factory = None
        changes = counted.execute("SELECT changes()").fetchone()[0]
    # The cursor is dropped here, which ends the statement: a write has no rows to keep it for. A DDL counts -1.
    return RunInfo(max(changes, 0), cur.lastrowid or 0)


# @implements CONF-1
_COMMENTS = r"(?:\s|--[^\n]*(?:\n|$)|/\*(?:[^*]|\*(?!/))*\*/)*"
# @implements CONF-1
_STARTS_WITH = re.compile(_COMMENTS + r"WITH\b", re.IGNORECASE)
# The statements ``sqlite3`` opens a transaction for by itself.
# @implements CONF-13
_OPENS_IMPLICITLY = re.compile(_COMMENTS + r"(?:INSERT|UPDATE|DELETE|REPLACE)\b", re.IGNORECASE)


# @implements CONF-13
def _opened_by_sqlite3(conn: "sqlite3.Connection", sql: str) -> bool:
    """Is the transaction that ``sql`` left open one ``sqlite3`` opened by itself, which no one else knows of or
    ends? Not one the statement opens (``BEGIN``, ``SAVEPOINT``), nor one on a connection that commits by itself,
    where an open transaction is another thread's."""
    return (
        _OPENS_IMPLICITLY.match(sql) is not None
        and conn.isolation_level is not None
        and getattr(conn, "autocommit", -1) == -1  # sqlite3.LEGACY_TRANSACTION_CONTROL: isolation_level decides
    )


# @implements CONF-1
class SqliteDriver:
    """An in-process stdlib ``sqlite3`` driver implementing the :class:`Driver` seam.

    This is the runnable conformance seam: it binds `?` placeholders positionally, so a
    Postgres-tagged bundle's `$N` text is NOT what runs here — the exec/tx vectors run only the
    SQLite-tagged bundles (the §10 promise: same IR + input → same RESULT regardless of dialect
    text). PG/MySQL SQL-text conformance is proven on the render axis; live PG/MySQL execution is
    the coordinated docker pass.

    The connection may be the application's, as it opened it, and its settings are not changed: a write outside a
    transaction is committed by itself, also where ``sqlite3`` puts it in a transaction of its own (its default
    ``isolation_level``). ``with conn:`` and ``conn.rollback()`` therefore do not undo such a write. In a
    transaction the application started (``conn.execute("BEGIN")``), nothing is committed or rolled back for
    it. With ``autocommit=False`` (Python 3.12) the connection is always in a transaction: commit with
    ``conn.commit()``; ``transaction()`` fails on it.
    """

    __slots__ = ("conn", "_own")

    # @implements CONF-1
    def __init__(self, conn: "sqlite3.Connection") -> None:
        self.conn = conn
        self._own = False

    # @implements CONF-1
    @classmethod
    def _over_own(cls, conn: "sqlite3.Connection") -> "SqliteDriver":
        """The driver over a connection the runtime opened: it commits by itself (``isolation_level=None``) and its
        rows are tuples, so a statement runs on it as it is."""
        driver = cls(conn)
        driver._own = True
        return driver

    # @implements CONF-1, CONF-10
    @classmethod
    def in_memory(cls, schema: Sequence[str]) -> "SqliteDriver":
        conn = sqlite3.connect(":memory:")
        # Autocommit (isolation_level=None): the runtime tx boundary issues BEGIN/COMMIT/ROLLBACK
        # EXPLICITLY through the seam (exec_context.with_transaction_decided), so the connection must
        # NOT also run stdlib sqlite3's legacy implicit-BEGIN (which would raise "cannot start a
        # transaction within a transaction" on the explicit BEGIN after any prior uncommitted DML). This
        # is the SQLite twin of the PG/MySQL pool factories' `autocommit=True` — the literal BEGIN…COMMIT
        # then brackets a REAL transaction, and a non-tx statement autocommits (single-conn, byte-identical
        # read-back).
        conn.isolation_level = None
        conn.execute("PRAGMA foreign_keys = ON")
        for stmt in schema:
            conn.execute(stmt)
        conn.commit()
        return cls._over_own(conn)

    # @implements CONF-1
    def prepare(self, sql: str) -> _SqlitePrepared:
        return _SqlitePrepared(self, sql)

    # @implements CONF-1
    def execute(self, sql: str, params: Sequence[Any], spec: Optional[_ReadSpec] = None) -> WireRows:
        """Run a row-returning statement: the driver is the connection its statements run on."""
        if self._own:
            return _sqlite_all(self.conn, sql, params, True)
        return self._committed(_sqlite_all, sql, params)

    # @implements CONF-1
    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        if self._own:
            return _sqlite_run(self.conn, sql, params)
        return self._committed(_sqlite_run, sql, params)

    # @implements CONF-13
    def _committed(self, op, sql: str, params: Sequence[Any]) -> Any:
        """Run ``op``, and end the transaction ``sqlite3`` opened by itself for it (:func:`_opened_by_sqlite3`):
        committed, or rolled back when the statement or the commit failed. One that was open already is left to its
        author."""
        conn = self.conn
        if conn.in_transaction:
            return op(conn, sql, params)
        try:
            result = op(conn, sql, params)
            if conn.in_transaction and _opened_by_sqlite3(conn, sql):
                conn.commit()
        except BaseException:
            if conn.in_transaction and _opened_by_sqlite3(conn, sql):
                with contextlib.suppress(sqlite3.Error):  # the first failure is the one to report
                    conn.rollback()
            raise
        return result

    # @implements TX-12
    def begin_tx(self) -> "_SqliteTxConnection":
        """Own the OWNED tx connection (§3). SQLite is single-connection, so the tx owns THE conn: every
        tx statement runs on it. tx-control (BEGIN / COMMIT / ROLLBACK) is issued THROUGH the seam by the
        combinator on THIS connection (Phase D / #95, middleware-visible) — the SAME single-conn
        BEGIN…COMMIT bracket the pre-seam path ran, byte-identical (same literal statements, same conn).

        SQLite has NO per-transaction isolation level; the Phase B contract loud-rejects an isolation
        request for SQLite BEFORE it reaches here (:func:`isolation_prelude`), so the combinator issues a
        bare BEGIN with no prelude on this path."""
        return _SqliteTxConnection(self.conn, self._own)

    # @implements CONF-1-1
    def close(self) -> None:
        self.conn.close()


# @implements TX-12
class _SqliteTxConnection:
    """The OWNED tx handle over a stdlib ``sqlite3`` connection (single-conn; the tx owns THE conn).
    Both tx-body statements AND tx-control (BEGIN/COMMIT/ROLLBACK) run on THIS conn via :meth:`run`,
    routed THROUGH the seam by the combinator (Phase D / #95) — so a middleware observes them. This
    handle owns the conn (there is no pool to return to); it no longer issues tx-control itself."""

    __slots__ = ("_conn", "_own", "_began_here")

    # @implements TX-12
    def __init__(self, conn: "sqlite3.Connection", own: bool = False) -> None:
        self._conn = conn
        self._own = own
        #: Is a transaction that is open later this one? BEGIN is refused while the application has its own open.
        self._began_here = not conn.in_transaction

    # @implements TX-13
    def rolled_back_by(self, error: BaseException) -> bool:
        """After the failure of a statement of the transaction: did SQLite end the transaction with it (ON CONFLICT
        ROLLBACK, RAISE(ROLLBACK), an interrupted write, some I/O failures)?"""
        return not self._conn.in_transaction

    # @implements CONF-1
    def all(self, sql: str, params: Sequence[Any]) -> List[Dict[str, Any]]:
        return row_dicts(self.wire_rows(sql, params))

    # @implements CONF-1
    def wire_rows(self, sql: str, params: Sequence[Any], spec: Optional[_ReadSpec] = None) -> WireRows:
        return _sqlite_all(self._conn, sql, params, self._own)

    # @implements CONF-1
    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        # Serves tx-body writes AND tx-control (BEGIN/COMMIT/ROLLBACK) — the SAME literal statements the
        # pre-seam path ran on THIS conn, byte-identical.
        return _sqlite_run(self._conn, sql, params)

    # @implements TX-4
    def release(self, destroy: bool) -> None:
        # SQLite is single-connection (the driver owns THE conn); there is no pool to return to and
        # the shared conn is never dropped mid-life. An exception from outside (a signal) can come right after BEGIN:
        # the transaction must not stay open for the next caller.
        if destroy and self._began_here and self._conn.in_transaction:
            with contextlib.suppress(sqlite3.Error):
                self._conn.execute("ROLLBACK")


# ── Live PostgreSQL / MySQL drivers (WS7g #36; async/pooled #40) ────────────────
#
# The SAME synchronous `Driver` seam, now backed by a CONNECTION POOL over REAL psycopg (Postgres)
# / PyMySQL (MySQL) connections — proving the deferred live-DB execution axis AND turning
# the read plan's `concurrency` into REAL parallel DB I/O (#40). The Python bc `run_plan` dispatches
# the INDEPENDENT sibling relations of a plan stage on a `ThreadPoolExecutor` when
# `concurrency > 1` (bc#23); a single DB-API connection is NOT safe for concurrent use, so each
# `prepare().all()` CHECKS OUT ITS OWN pooled connection — distinct threads run on distinct
# connections in parallel. The runtime is UNCHANGED: it renders the dialect-tagged bundle
# (Postgres → `$N`, MySQL → `?`), binds params positionally, and calls `prepare(sql).all(...)` /
# `.run(...)`. Each live driver adapts the rendered placeholder text to its DB's native paramstyle
# (both DB-API drivers here use `%s`), and a MySQL write given the plan of the keys of the rows it writes (`_ReadSpec`) runs it at
# this seam (`_mysql_returning`).
#
# WRITE-TX OWNS ITS CONNECTION (Phase A / #78): `begin_tx()` acquires ONE pooled connection, issues
# BEGIN on it, and returns an OWNED `_PooledTxConnection`; every tx-body statement runs on THAT
# connection (tx-DAG order, gate-first short-circuit), and the seam combinator ends the tx
# (COMMIT/ROLLBACK) then releases the connection EXACTLY ONCE in a finally — back to the pool, or
# destroyed if poisoned. There is NO driver-global writer slot, so concurrent transactions each own a
# DISTINCT connection ⇒ isolated. Reads (no active tx) each check out + return a pooled connection.
# The connections run with autocommit ON so the literal BEGIN…COMMIT bracket a REAL transaction.

# The read plan's default concurrency (spec) — the pool is sized to match so `concurrency` sibling
# relations can each hold a live connection without starving.
# @implements CONF-8
DEFAULT_POOL_SIZE = 16

# Bound EVERY acquire so an UNREACHABLE / non-responding DB fails in FINITE time instead of hanging.
# `acquire` has two sub-waits, each bounded to this budget: the factory's connect (`connect_timeout`,
# set in the pg/mysql factories) and the wait for a released connection when the pool is at capacity.
# 30s is the codebase default (the v1 pg/mysql drivers' `config.timeout || 30`) and the
# `connectTimeoutMillis` default of the connection config. Only Python hand-rolls its pool, so it supplies
# the bound the other runtimes take from their pool libraries.
# @implements CONF-8
DEFAULT_ACQUIRE_TIMEOUT_SECONDS = 30.0

# How long a released connection may sit unused in the pool before the pool closes it — the
# `idleTimeoutMillis` default of the connection config (and of the v1 pg/mysql drivers).
# @implements CONF-11
DEFAULT_IDLE_TIMEOUT_SECONDS = 10.0


# @implements CONF-11, TX-8
def _has_unread(conn: Any) -> bool:
    """Something waits to be read from the socket of ``conn``: the server says nothing on a connection nobody uses unless
    it closes it. This asks the system alone, and sends nothing. A SQLite connection has no socket."""
    socket = getattr(conn, "_sock", conn)  # PyMySQL; a psycopg connection has a fileno() of its own
    if not hasattr(socket, "fileno"):
        return False
    if not hasattr(select, "poll"):  # Windows
        return bool(select.select([socket], [], [], 0)[0])
    poll = select.poll()
    poll.register(socket, select.POLLIN)
    return bool(poll.poll(0))


# @implements CONF-8, CONF-11
class _ConnectionPool:
    """A minimal thread-safe, bounded pool of DB-API connections (dependency-free).

    Connections are opened lazily up to ``max_size``. ``acquire`` hands out the most recently released
    free connection (a new one in its place when the server closed it), opens a new one below the
    ceiling, or waits — at most ``acquire_timeout`` seconds, without limit when it is ``None`` — for a
    release or a freed slot. ``release`` returns a connection; one left unused for
    ``idle_timeout`` seconds is closed by a timer (a daemon ``threading.Timer`` armed while free
    connections exist), so a quiet application does not hold server sessions open. This keeps the
    parallel-read seam dependency-free while giving each concurrent sibling its own connection.
    """

    __slots__ = ("_factory", "_max", "_min", "_free", "_opened", "_cond", "_closed", "_acquire_timeout", "_idle_timeout", "_reaper")

    # @implements CONF-8, CONF-11
    def __init__(
        self,
        factory,
        max_size: int,
        acquire_timeout: Optional[float] = DEFAULT_ACQUIRE_TIMEOUT_SECONDS,
        idle_timeout: float = DEFAULT_IDLE_TIMEOUT_SECONDS,
        min_size: int = 0,
    ) -> None:
        import threading as _threading

        self._factory = factory
        self._max = max_size
        self._min = min_size
        # Free connections with the monotonic time each was released, oldest first: ``acquire`` takes
        # from the end (most recently used), the idle timer closes from the front.
        self._free: List[Tuple[Any, float]] = []
        self._opened = 0
        self._cond = _threading.Condition()
        self._acquire_timeout = acquire_timeout
        self._idle_timeout = idle_timeout
        self._reaper: Any = None
        # Fail-fast after close(): a post-close acquire RAISES instead of waiting on a drained pool
        # (close_all_pools relies on it so a query on a closed pool fails loudly).
        self._closed = False
        # The floor of warm connections: opened now (a failure to connect surfaces here), and never closed
        # by the idle timer.
        for _ in range(min(min_size, max_size)):
            self._opened += 1
            try:
                self._free.append((factory(), time.monotonic()))
            except BaseException:
                self._opened -= 1
                raise

    # @implements CONF-8
    def acquire(self) -> Any:
        import time as _time

        deadline = None if self._acquire_timeout is None else _time.monotonic() + self._acquire_timeout
        closed: Any = None
        with self._cond:
            while True:
                if self._closed:
                    raise RuntimeError("scp connection pool: acquire after close (the pool has been closed)")
                if self._free:
                    conn = self._free.pop()[0]
                    if not _has_unread(conn):
                        return conn
                    closed = conn  # the one opened below takes its slot
                    break
                if self._opened < self._max:
                    # Reserve the slot, then open OUTSIDE the lock (a slow connect must not serialize
                    # every other acquire/release on this pool).
                    self._opened += 1
                    break
                # At capacity: wait for a release (or a discarded/closed slot), bounded by the deadline
                # when there is one.
                remaining = None if deadline is None else deadline - _time.monotonic()
                if remaining is not None and remaining <= 0:
                    raise TimeoutError(
                        f"scp connection pool: acquire timed out after {self._acquire_timeout}s "
                        f"(pool at capacity {self._max}, no connection released)"
                    )
                self._cond.wait(remaining)
        if closed is not None:
            _close_quietly(closed)
        try:
            return connection_values(self._factory())
        except BaseException:
            # The open FAILED — give the reserved slot back. Without this a failed connect permanently
            # consumes capacity, and once every slot is consumed each later acquire waits for a
            # connection that never comes.
            self._free_slots(1)
            raise

    # @implements CONF-11
    def release(self, conn: Any) -> None:
        import time as _time

        with self._cond:
            if not self._closed:
                self._free.append((conn, _time.monotonic()))
                self._cond.notify()
                self._arm_reaper()
                return
        _close_quietly(conn)  # released after close(): nothing will hand it out again

    # @implements TX-4, TX-11
    def discard(self, conn: Any) -> None:
        """Permanently drop a POISONED connection (a tx whose COMMIT/ROLLBACK itself raised): close it
        and free its slot so a fresh connection can be opened in its place — otherwise capacity would
        shrink by one per discard until the pool is exhausted."""
        _close_quietly(conn)
        self._free_slots(1)

    # @implements CONF-1-1
    def close(self) -> None:
        with self._cond:
            self._closed = True
            free, self._free = self._free, []
            if self._reaper is not None:
                self._reaper.cancel()
                self._reaper = None
            self._cond.notify_all()  # waiters raise "acquire after close" instead of timing out
        for conn, _ in free:
            _close_quietly(conn)

    # @implements CONF-8
    def _free_slots(self, n: int) -> None:
        with self._cond:
            self._opened = max(0, self._opened - n)
            self._cond.notify(n)  # a waiter may now open a connection in a freed slot

    # @implements CONF-11
    def _arm_reaper(self) -> None:
        """(Under the lock.) Arm the idle timer for the oldest free connection, unless it is armed."""
        import threading as _threading
        import time as _time

        if self._reaper is not None or not self._free or self._closed or self._opened <= self._min:
            return
        delay = max(0.0, self._free[0][1] + self._idle_timeout - _time.monotonic())
        self._reaper = _threading.Timer(delay, self._reap)
        self._reaper.daemon = True
        self._reaper.start()

    # @implements CONF-11
    def _reap(self) -> None:
        """Close every free connection that has been unused for ``idle_timeout``, then re-arm."""
        import time as _time

        with self._cond:
            self._reaper = None
            cutoff = _time.monotonic() - self._idle_timeout
            stale = [c for c, at in self._free if at <= cutoff]
            expired = stale[: max(0, self._opened - self._min)]  # the floor of warm connections stays open
            closing = {id(c) for c in expired}
            self._free = [(c, at) for c, at in self._free if id(c) not in closing]
            self._opened = max(0, self._opened - len(expired))
            self._cond.notify(len(expired))
            self._arm_reaper()
        for conn in expired:
            _close_quietly(conn)


# @implements CONF-3-1
class LogReceiver(Protocol):
    """What ``DBModel.set_config(..., logger=...)`` takes: an object with these four methods, each taking a
    message and arguments — a standard ``logging.Logger`` is one."""

    # @implements CONF-3-1
    def debug(self, message: str, *args: Any) -> None: ...

    # @implements CONF-3-1
    def info(self, message: str, *args: Any) -> None: ...

    # @implements CONF-3-1
    def warning(self, message: str, *args: Any) -> None: ...

    # @implements CONF-3-1
    def error(self, message: str, *args: Any) -> None: ...


# The application's logger. The runtime reports to it what it cannot raise: a connection that failed to
# close (the way the TypeScript runtime reports a connection that failed to release).
# @implements CONF-3
_logger: Optional[LogReceiver] = None


# @implements CONF-3
def set_logger(logger: Optional[LogReceiver]) -> None:
    """Install (or, with ``None``, remove) the application's logger."""
    global _logger
    _logger = logger


# @implements CONF-11, TX-4
def _close_quietly(conn: Any) -> None:
    try:
        conn.close()
    except Exception as error:
        if _logger is not None:
            _logger.error("Failed to close a connection: %s", error)


# ── The request scope's connection table ────────────────────────────────────────
#
# A request scope (:func:`run_in_connection_scope`, opened by ``with_leaf_transport``) holds ONE connection
# per pool: the first statement on a pool takes it, every later statement on that pool runs on it, and the
# end of the scope returns every one to its pool. A pool no statement used is never touched. A transaction
# is a statement stretch on the same connection: it holds the connection for its whole duration, and
# COMMIT / ROLLBACK keep it in the table. Statements outside a scope — and after the scope ended — take a
# connection per statement from the pool, exactly as without a scope.


# @implements TX-10-3
def _in_transaction(conn: Any) -> bool:
    """Is a transaction open on a connection of a pool, by what its driver knows?"""
    if isinstance(conn, sqlite3.Connection):
        return conn.in_transaction
    if getattr(conn, "pgconn", None) is not None:
        return _pg_in_transaction(conn)
    return bool(getattr(conn, "server_status", 0) & _SERVER_STATUS_IN_TRANS)


# @implements TX-10-3
def _end_left_open(conn: Any) -> bool:
    """Roll back a transaction the application began and left open, which must not be the next request's. ``False``: it failed."""
    if not _in_transaction(conn):
        return True
    try:
        conn.rollback()
        return True
    except Exception:
        return False


# @implements REQ-2
class _ScopedPool:
    """ONE pool's connection of a request scope, in the shape the pooled drivers acquire from:
    ``acquire()`` / ``release(conn, destroy)`` / ``discard(conn)``.

    ``acquire`` takes the connection's lock — waiting for the statement or transaction holding it, at most
    ``timeout`` seconds (the pool's own acquire bound; ``None`` ⇒ without limit) — and opens the connection
    on first use. ``release`` hands the lock back and KEEPS the connection; ``destroy`` drops a connection
    in an unknown state instead (connection error, poisoned), so the next acquire opens a new one.

    The lock is re-entrant: a statement the transaction-holding thread issues outside the transaction's own
    pinned context runs on the transaction's connection instead of waiting for itself."""

    __slots__ = ("_open", "_close", "_timeout", "_lock", "_conn")

    # @implements REQ-2
    def __init__(self, open_conn: Callable[[], Any], close_conn: Callable[[Any, bool], None], timeout: Optional[float]) -> None:
        self._open = open_conn
        self._close = close_conn
        self._timeout = timeout
        self._lock = threading.RLock()
        self._conn: Any = None

    # @implements REQ-2
    def _take_lock(self) -> bool:
        return self._lock.acquire(timeout=-1 if self._timeout is None else self._timeout)

    # @implements REQ-2
    def acquire(self) -> Any:
        if not self._take_lock():
            raise TimeoutError(
                f"scp connection scope: waiting for the scope's connection timed out after {self._timeout}s "
                "(a transaction or statement on it has not finished)"
            )
        try:
            if self._conn is None:
                self._conn = self._open()
            return self._conn
        except BaseException:
            self._lock.release()
            raise

    # @implements REQ-2, TX-4
    def release(self, conn: Any, destroy: bool = False) -> None:
        try:
            if destroy:
                self._conn = None
                self._close(conn, True)
        finally:
            self._lock.release()

    # @implements REQ-2, TX-4
    def discard(self, conn: Any) -> None:
        self.release(conn, True)

    # @implements REQ-2
    def end(self) -> None:
        """Return the connection to its pool (the scope ended). One a statement still holds past the
        bound is dropped instead."""
        held = self._take_lock()
        conn, self._conn = self._conn, None
        try:
            if conn is not None:
                self._close(conn, not held or not _end_left_open(conn))
        finally:
            if held:
                self._lock.release()


# @implements REQ-2, REQ-3
class _ConnectionScope:
    """The connection table of a request scope: pool → its :class:`_ScopedPool`, plus the databases whose
    writer the scope has used (a database's reads follow its writer from then on, see
    :func:`~litedbmodel_runtime.connection_routing.resolve_pool`)."""

    __slots__ = ("_pools", "_writers", "routes", "drivers", "closed")

    # @implements REQ-2, REQ-3
    def __init__(self) -> None:
        # Threads of one request share the table. Each access is ONE dict / set operation, which is atomic,
        # so the table has no lock of its own.
        self._pools: Dict[int, Tuple[Any, _ScopedPool]] = {}
        self._writers: set = set()
        #: The connections this scope's statements already resolved to (:func:`scoped_route`).
        self.routes: Dict[Any, Any] = {}
        #: Each pooled driver (by id) and its view over this scope's connection (:func:`scoped_driver`).
        self.drivers: Dict[int, Tuple[Any, Any]] = {}
        self.closed = False

    # @implements REQ-2
    def pool_for(
        self,
        pool: Any,
        open_conn: Callable[[], Any],
        close_conn: Callable[[Any, bool], None],
        timeout: Optional[float],
    ) -> _ScopedPool:
        """The scope's connection of ``pool`` (the table entry is made on first use)."""
        held = self._pools.get(id(pool))
        if held is None:
            held = self._pools.setdefault(id(pool), (pool, _ScopedPool(open_conn, close_conn, timeout)))
        return held[1]

    # @implements REQ-3, RW-2
    def mark_writer(self, db: str) -> None:
        self._writers.add(db)

    # @implements REQ-3, RW-2
    def writer_used(self, db: str) -> bool:
        return db in self._writers

    # @implements REQ-2
    def end(self) -> None:
        self.closed = True
        for _pool, scoped in list(self._pools.values()):
            scoped.end()


# @implements REQ-1
_scope_var: "contextvars.ContextVar[Optional[_ConnectionScope]]" = contextvars.ContextVar(
    "litedbmodel_connection_scope", default=None
)


# @implements REQ-1, REQ-4
def current_connection_scope() -> Optional[_ConnectionScope]:
    """The request scope this execution scope runs in, or ``None`` (outside one, or after it ended)."""
    scope = _scope_var.get()
    return None if scope is None or scope.closed else scope


# @implements REQ-3
def ambient_connection_scope() -> Optional[_ConnectionScope]:
    """The scope bound in this execution scope even if it has ENDED (its writer-use record outlives it for
    the statements left over from it), or ``None``."""
    return _scope_var.get()



# @implements REQ-1
def require_connection_scope() -> _ConnectionScope:
    """The request scope this statement runs in, or :class:`SqlOutsideScopeError`: outside any scope there
    is no connection to run on. A scope that has ENDED (a statement left over from a request whose client
    went away) is returned as it is, with ``closed`` set: that statement runs on a connection of its own,
    from the writer when the scope had used it, and is not failed."""
    scope = _scope_var.get()
    if scope is None:
        raise SqlOutsideScopeError()
    return scope

# @implements REQ-1, REQ-4
class connection_scope:
    """Hold ONE request scope open for the ``with`` block: its statements share one connection per pool,
    returned when the block ends. A scope opened inside another joins it (the outermost one returns the
    connections). The block runs in the caller's execution scope, so threads and tasks started from it with
    a copy of the context (``asyncio`` tasks, ``anyio`` worker threads) belong to the scope too."""

    __slots__ = ("_scope", "_token")

    # @implements REQ-4
    def __enter__(self) -> None:
        self._scope = None if current_connection_scope() is not None else _ConnectionScope()
        if self._scope is not None:
            self._token = _scope_var.set(self._scope)

    # @implements REQ-2
    def __exit__(self, *_exc: Any) -> None:
        if self._scope is not None:
            try:
                _scope_var.reset(self._token)
            finally:
                self._scope.end()


# @implements REQ-1, REQ-2, REQ-4
def run_in_connection_scope(fn: Callable[[], Any]) -> Any:
    """Run ``fn`` as ONE request scope (see :func:`connection_scope`)."""
    if current_connection_scope() is not None:
        return fn()
    scope = _ConnectionScope()
    token = _scope_var.set(scope)
    try:
        return fn()
    finally:
        _scope_var.reset(token)
        scope.end()


# What a SQL text holds that a `?` in it is not a placeholder of: an escape string (`E'…'`, where `\`
# escapes), a string, a quoted name (`"…"`, `` `…` ``), a line or block comment and a dollar-quoted string
# (`$tag$ … $tag$`). An opener that is never closed is an ordinary character.
# @implements SQL-1
_TEXT = (
    r"""(?<![\w$])[eE]'(?:[^'\\]|\\[\s\S]|'')*'|'[^']*'|"[^"]*"|`[^`]*`|--[^\n]*|/\*[\s\S]*?\*/"""
    r"""|(?<![\w$])\$((?:[A-Za-z_]\w*)?)\$[\s\S]*?\$\1\$"""
)
# @implements SQL-1
_TEXT_OR_PLACEHOLDER_RE = re.compile(_TEXT + r"|\?", re.ASCII)

# MySQL reads a list compared with a DECIMAL column as a JSON_TABLE of DECIMAL(65,s), where s is the most digits one of its
# values has after the point. The generated code writes this type and starts a statement that has one with the mark.
# @implements SQL-2, COL-3
DECIMAL_LIST = "DECIMAL(65,s)"
DECIMAL_MARK = "/*d*/"
# @implements SQL-2, COL-3
_NUMBER_RE = re.compile(r"\s*[+-]?\d*(?:\.(\d*))?(?:[eE]([+-]?\d+))?", re.ASCII)


# @implements SQL-2, COL-3
def _decimals(value: Any) -> int:
    """The digits ``value`` has after the point, the zeros at its end left out."""
    if value is None or isinstance(value, int):
        return 0
    found = _NUMBER_RE.match(float.__repr__(value) if isinstance(value, float) else str(value))
    return len((found[1] or "").rstrip("0")) - int(found[2] or 0)


# @implements SQL-2, COL-3
def _scale(values: Iterable[Any]) -> int:
    """The most digits a value of ``values`` has after the point (:func:`_decimals`): 30 at most. A string without an
    exponent is counted in place, as a regular expression for each value of a long list costs."""
    scale = 0
    for value in values:
        if type(value) is str and "e" not in value and "E" not in value:
            point = value.find(".")
            if point < 0:
                continue
            digits = len(value.rstrip("0")) - point - 1
        else:
            digits = _decimals(value)
        if digits > scale:
            scale = digits
    return min(scale, 30)


# @implements SQL-2, COL-3
def write_scales(sql: str, params: Sequence[Any]) -> str:
    """``sql`` with the scale of each :data:`DECIMAL_LIST` outside a text, from the values of the list the ``?`` before it
    takes (the list, or its JSON), at the path that follows it (``$``, ``$[n]`` or ``$.name``): 30 at most."""
    placeholders: List[int] = []
    texts: List[Tuple[int, int]] = []
    for found in _TEXT_OR_PLACEHOLDER_RE.finditer(sql):
        if found.group() == "?":
            placeholders.append(found.start())
        else:
            texts.append(found.span())
    at = sql.rfind(DECIMAL_LIST)
    while at >= 0:
        if not any(start <= at < end for start, end in texts):
            values = params[bisect.bisect(placeholders, at) - 1]
            if isinstance(values, str):
                values = json.loads(values, parse_float=str)
            values = values or []  # a list left out matches no row, at any scale
            path = sql[at + len(DECIMAL_LIST) :].split("'", 2)[1]
            if path.startswith("$["):
                index = int(path[2:-1])
                values = [e[index] for e in values]
            elif path.startswith("$."):
                name = path[2:]
                values = [e.get(name) for e in values]
            sql = sql[:at] + f"DECIMAL(65,{_scale(values)})" + sql[at + len(DECIMAL_LIST) :]
        at = sql.rfind(DECIMAL_LIST, 0, at)
    return sql
# The same over the Postgres render output, whose placeholders are `$1`, `$2`, …
# @implements SQL-1
_TEXT_OR_NUMBERED_RE = re.compile(_TEXT + r"|(?<![\w$])\$(?P<numbered>\d+)", re.ASCII)


# @implements SQL-1
class _NumberedText(str):
    """A PostgreSQL statement whose placeholders do not come in the order 1, 2, 3 …, each spelled by its number
    (``%(2)s``): it takes its values by number."""

    numbers: "FrozenSet[int]"

    # @implements SQL-1
    def values(self, params: Sequence[Any]) -> Dict[str, Any]:
        """``params`` by number. The numbers are 1 to the count of the values."""
        if self.numbers != set(range(1, len(params) + 1)):
            raise ValueError(f"the statement does not name each of its {len(params)} values $1 to ${len(params)}")
        return {str(n): v for n, v in enumerate(params, 1)}


# @implements SQL-1, SQL-1-2
@functools.lru_cache(maxsize=REWRITE_CACHE_SIZE)
def _dollar_to_pyformat(sql: str) -> str:
    """Postgres `$N` → DB-API `%s` (positional). Render numbers left-to-right 1..N, so replacing them in place
    preserves order; a statement the application wrote in another order is a :class:`_NumberedText`. A `$1` that is
    text stays. Literal `%` is doubled so psycopg/pymysql don't treat it as a format directive.
    """
    escaped = sql.replace("%", "%%")
    numbers = [int(m["numbered"]) for m in _TEXT_OR_NUMBERED_RE.finditer(escaped) if m["numbered"]]
    if numbers == list(range(1, len(numbers) + 1)):
        return _TEXT_OR_NUMBERED_RE.sub(lambda m: "%s" if m["numbered"] else m[0], escaped)
    text = _NumberedText(
        _TEXT_OR_NUMBERED_RE.sub(lambda m: f"%({int(m['numbered'])})s" if m["numbered"] else m[0], escaped)
    )
    text.numbers = frozenset(numbers)
    return text


# @implements SQL-1, SQL-1-1
def placeholder_positions(sql: str) -> List[int]:
    """Where the placeholders of ``sql`` are, in order — the ONE reading of which ``?`` is a placeholder and
    which is text. Port of the TS ``replacePlaceholders``; ``conformance/vectors/placeholders.tsv`` holds
    what the runtimes agree on."""
    return [m.start() for m in _TEXT_OR_PLACEHOLDER_RE.finditer(sql) if m.group() == "?"]


# MySQL takes a list as one ``?`` for each of its values. The generated code writes the part of a statement that is said once
# for each value between these two, where each ``?`` takes a list, and starts such a statement with the mark.
# @implements SQL-2
LIST_MARK, LIST_START, LIST_END = "/*v*/", "/*[*/", "/*]*/"


# How a value of a DECIMAL column is read, whose scale is written for each, and in most of them; and a number no such column
# holds: one more digit after the point than a column has.
# @implements SQL-2, COL-3
_DECIMAL, _DECIMAL_COMMON = "CAST(? AS DECIMAL(65,s))", "CAST(? AS DECIMAL(65,30))"
_NO_DECIMAL = f"0.{'0' * 30}1"
# In such a part, the number of the value from 1; and how a time is read.
# @implements SQL-2, REL-1, COND-14
_VALUE_NUMBER, _TIME = "/*n*/", " AS DATETIME(6))"
# In such a part, that its list is NULL where it is not one of several values with a time of no day (10:11:12); and the part that is
# FALSE where its list is such a one, and TRUE where it is none.
# @implements SQL-2, COND-10
_TIMES_OF_DAY, _NO_TIMES_OF_DAY = "/*3*/", "/*3*/?"
_TIME_OF_DAY_RE = re.compile(r"\s*-?\d+:\d", re.ASCII)
# What is around the values of a list for a column of times, where each is a time of no day (10:11:12): the column is one of these.
# @implements SQL-2, COND-14
_TIMES_START = "SELECT v FROM JSON_TABLE(JSON_ARRAY("
_TIMES_END = "), '$[*]' COLUMNS(v TIME(6) PATH '$')) _lm_times"
# In such a part, that the nulls of its list are left out, unless it has nothing else; and the part that is NULL where its list has
# a null, and FALSE where it has none.
# @implements SQL-2, COND-10
_NULLS_LEFT_OUT, _HAS_NULL = "/*0*/", "/*1*/?"
# @implements SQL-2, COL-3
_NUMBER_TEXT_RE = re.compile(r"\s*[+-]?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?\s*", re.ASCII)


# @implements SQL-2, COND-10, COND-14
def _is_time_of_day(value: Any) -> bool:
    """Is it a text that starts as a time of no day does: digits, a colon and a digit?"""
    return isinstance(value, str) and _TIME_OF_DAY_RE.match(value) is not None


# @implements SQL-2, COL-3
def _decimal_place(value: Any) -> str:
    """What stands for ``value``, compared with a DECIMAL column: none of its digits is written in the statement."""
    if not isinstance(value, str):
        return _DECIMAL_COMMON
    found = _NUMBER_TEXT_RE.fullmatch(value)
    if found is None or not (found[1] or found[2]):
        return "NULL"  # of a text that is no number it is not known whether a number is one
    # An exponent of many digits is one of more digits than a column has, whatever they are.
    moved = int(found[3][:8]) if found[3] else 0
    whole = max(0, len(found[1].lstrip("0")) + moved)
    fraction = max(0, len((found[2] or "").rstrip("0")) - moved)
    if whole <= 35 and fraction <= 30:
        return _DECIMAL_COMMON
    return _NO_DECIMAL if fraction > 30 or whole + fraction > 65 else f"CAST(? AS DECIMAL(65,{fraction}))"


# @implements SQL-2, COND-10, COND-14
def laid_out(sql: str, params: List[Any]) -> Tuple[str, List[Any]]:
    """``sql`` with each part of :data:`LIST_START` written as many times as its lists are long, and their values as its
    params, in the order of the text. The lists of one part are of one length: a list for each column of a key. An empty list,
    and one that was left out, is one NULL, which no row is equal to. One time alone is written twice: with an index MySQL finds
    by ``= ?`` the rows of a time with fewer decimals. A statement without the mark is as it was."""
    if not sql.startswith(LIST_MARK):
        return sql, params
    head, *pieces = sql[len(LIST_MARK) :].split(LIST_START)
    n = len(placeholder_positions(head))
    text, bound = [head], params[:n]
    for piece in pieces:
        part, rest = piece.split(LIST_END)
        width = part.count("?")
        lists = [values or [None] for values in params[n : n + width]]
        n += width
        holds = True
        if _TIMES_OF_DAY in part:
            holds = len(lists[0]) > 1 and any(map(_is_time_of_day, lists[0]))
        if part in (_HAS_NULL, _NO_TIMES_OF_DAY):
            is_null = "NULL" if None in lists[0] else "FALSE"
            text += [is_null if part == _HAS_NULL else "FALSE" if holds else "TRUE", rest]
            outside = len(placeholder_positions(rest))
            bound += params[n : n + outside]
            n += outside
            continue
        part = part.replace(_TIMES_OF_DAY, "")
        lists = lists if holds else [[None]]
        if _NULLS_LEFT_OUT in part:
            part = part.replace(_NULLS_LEFT_OUT, "")
            lists = [[value for value in values if value is not None] or [None] for values in lists]
        of_day = part == f"CAST(?{_TIME}" and any(map(_is_time_of_day, lists[0])) and all(value is None or _is_time_of_day(value) for value in lists[0])
        part = "?" if of_day else part
        numbered = _VALUE_NUMBER in part
        if len(lists[0]) == 1 and _TIME in part and not numbered and lists[0][0] is not None:
            lists = [values * 2 for values in lists]
        if _DECIMAL in part:
            # The places of a value, each with the text before it.
            places = re.split(r"(CAST\(\? AS DECIMAL\(65,s\)\)|\?)", part)
            rows = []
            for row in zip(*lists):
                written = [_decimal_place(row[i // 2]) if i % 2 and p == _DECIMAL else p for i, p in enumerate(places)]
                bound += [value for i, value in enumerate(row) if "?" in written[2 * i + 1]]
                rows.append("".join(written))
        else:
            rows = [part] * len(lists[0])
            bound += lists[0] if width == 1 else [value for row in zip(*lists) for value in row]
        if numbered:
            rows = [row.replace(_VALUE_NUMBER, str(i + 1)) for i, row in enumerate(rows)]
        written = ", ".join(rows)
        text += [f"{_TIMES_START}{written}{_TIMES_END}" if of_day else written, rest]
        outside = len(placeholder_positions(rest))
        bound += params[n : n + outside]
        n += outside
    return "".join(text), bound


# @implements SQL-1
def rewrite_unquoted_placeholders(sql: str, render: Callable[[int], str]) -> str:
    """Rewrite every placeholder of ``sql`` (:func:`placeholder_positions`), in order, to ``render(n)``
    (``n`` = 1-based placeholder ordinal). A ``?`` that is text is left exactly as it is.

    Both the dialect placeholder render (:func:`litedbmodel_runtime.leaves.render_placeholders` — PG
    ``$N``) and the DB-API paramstyle conversion (:func:`_qmark_to_pyformat` — PyMySQL ``%s``) go through
    it, so the two cannot disagree about which ``?`` is a placeholder.
    """
    out: List[str] = []
    start = 0
    for n, at in enumerate(placeholder_positions(sql), 1):
        out.append(sql[start:at])
        out.append(render(n))
        start = at + 1
    out.append(sql[start:])
    return "".join(out)


# @implements SQL-1
@functools.lru_cache(maxsize=REWRITE_CACHE_SIZE)
def _qmark_to_pyformat(sql: str) -> str:
    """MySQL render keeps `?`; PyMySQL binds `%s`. Rewrite each PLACEHOLDER `?` to `%s` (literal `%`
    doubled). A `?` in a literal is TEXT — PyMySQL substitutes positionally over the whole
    text, so rewriting one would bind a value INSIDE the literal and shift every later value."""
    return rewrite_unquoted_placeholders(sql.replace("%", "%%"), lambda _n: "%s")


# ── Per-connection execution primitives (shared by the pooled read/write path + the owned tx) ──
#
# These run one statement on a GIVEN DB-API connection — the SAME row-exec, MySQL returning-plan,
# and cell-scalar logic whether the connection is a freshly-acquired pooled one (non-tx read/write) or
# the tx's OWNED connection (Phase A / #78). Factoring them out of the old `_PooledPrepared`/
# `_PooledDriver._writer` pair is what lets the tx path own its connection without a driver-global slot.


# ── Values ───────────────────────────────────────────────────────────────────────────────────────
#
# A cell's value is the one ``src/scp/coltype.ts`` gives its column type: bool / int / float as themselves, every
# other type as the database's own text (a DECIMAL's exact digits, a TIMESTAMP's text, a JSON document). The
# connection makes them: :func:`connection_values` has the driver read those types as text, so the fetched rows are
# the result — but for bytes, which :func:`_bytes_columns` finds once per result.

# @implements GEN-12
_PG_BYTEAS = (17, 1001)  # bytea, bytea[]
# psycopg.pq.TransactionStatus.INERROR: a statement of the transaction failed.
# @implements TX-13
_PG_TRANSACTION_INERROR = 3


# @implements GEN-12, COL-8
def connection_values(conn: Any) -> Any:
    """Have ``conn`` (psycopg / PyMySQL, before its first statement) read values as this runtime's."""
    packages = _packages(conn)
    if "psycopg" in packages:
        _pg_values(conn.adapters)
        conn.cursor_factory = _pg_cursor_class()
    elif "pymysql" in packages:
        conn.decoders = _mysql_values(conn.decoders)
    return conn


# @implements GEN-12
def _packages(conn: Any) -> Set[str]:
    return {c.__module__.partition(".")[0] for c in type(conn).__mro__}


# @implements GEN-12, COL-8
def _pg_values(adapters: Any) -> None:
    from psycopg.types.numeric import FloatDumper
    from psycopg.types.string import TextLoader

    class _Float(FloatDumper):
        """A float param of no declared type: the server reads it as the type it is compared to (a ``float8`` 0.1
        equals no ``real`` 0.1). A whole number has no fraction digits, so an integer column takes it too."""

        oid = 0

        def dump(self, value: float) -> bytes:
            return b"%d" % value if value.is_integer() and abs(value) < 2**53 else super().dump(value)

    adapters.register_dumper(float, _Float)
    others = {"bool", "int2", "int4", "int8", "oid", "float4", "float8", "bytea"}
    for info in adapters.types:
        if info.name not in others:
            adapters.register_loader(info.oid, TextLoader)


# A `*` other than that of `count(*)`: the columns are those the table has when the statement runs.
# @implements PERF-1-1
_STAR_RE = re.compile(r"(?<!\()\*")


# @implements PERF-1-1, SQL-4
@functools.lru_cache(maxsize=1)
def _pg_cursor_class() -> Any:
    from psycopg import Cursor, Error

    from .middleware import _is_read_only_statement

    class _Cursor(Cursor):
        """The server refuses a statement psycopg prepared when, since a change to the table, its result or its parameters
        have other types (``0A000``, or a failure of the statement itself, class ``42``). A read runs once more unprepared,
        and what is prepared goes when that succeeds; a write may have saved a part of what it did (a ``CALL``). In a
        transaction the refusal aborts all of it, so there a statement of the columns the table has (``*``) is never
        prepared."""

        #: Is the connection the runtime's own, whose prepared statements it may drop?
        own = True

        def execute(self, query: Any, params: Any = None, **kw: Any) -> Any:
            idle = self.connection.pgconn.transaction_status == 0
            if not idle and _STAR_RE.search(query):
                kw["prepare"] = False
            try:
                return super().execute(query, params, **kw)
            except Error as failure:
                state = failure.sqlstate or ""
                if not idle or not (state == "0A000" or state.startswith("42")) or not _is_read_only_statement(query):
                    raise
                try:
                    super().execute(query, params, **{**kw, "prepare": False})
                except Error:
                    raise failure
            if self.own:
                self.connection.execute("DEALLOCATE ALL")
            return self

    return _Cursor


# @implements GEN-12, COL-8
def _mysql_values(decoders: Mapping[int, Any]) -> Dict[int, Any]:
    from pymysql.constants import FIELD_TYPE as T

    # A type without a decoder is the server's text.
    text = {T.DECIMAL, T.NEWDECIMAL, T.DATE, T.NEWDATE, T.DATETIME, T.TIMESTAMP, T.TIME}
    return {field_type: decode for field_type, decode in decoders.items() if field_type not in text}


# @implements GEN-12
def _utf8(cell: bytes) -> str:  # strict: an invalid UTF-8 cell fails instead of becoming another value
    return cell.decode("utf-8")


# A PostgreSQL bytea, and each of a bytea[], is its base64 text.
# @implements GEN-12-2
def _base64(cell: Any) -> Any:
    if isinstance(cell, list):
        return [None if c is None else _base64(c) for c in cell]
    return base64.b64encode(cell).decode("ascii")


# A BIT cell of MySQL is the bytes of the integer it holds, the highest first.
# @implements COL-8
def _bit(cell: bytes) -> int:
    return int.from_bytes(cell, "big")


# @implements COL-8
class Bits(str):
    """The digits of a PostgreSQL BIT, which are the text it is and those of no decimal: a column declared an integer or a
    boolean reads its number (``leaves._as``)."""

    __slots__ = ()


# @implements COL-8
class LooseBits(Bits):
    """The digits of a VARBIT, or of an element of an array of bits, which PostgreSQL has no number of."""

    __slots__ = ()


# @implements COL-8
def _loose_bits(cell: Any) -> Any:
    return [None if c is None else _loose_bits(c) for c in cell] if isinstance(cell, list) else LooseBits(cell)


# PostgreSQL's types of bits: BIT, and its array, VARBIT and its array.
# @implements COL-8
_PG_BITS: Mapping[int, Callable[[Any], Any]] = {1560: Bits, 1561: _loose_bits, 1562: _loose_bits, 1563: _loose_bits}


# PyMySQL: the types whose cells are bytes in the ``binary`` charset (63).
# @implements GEN-12
_MYSQL_TEXTS = frozenset((15, 16, 249, 250, 251, 252, 253, 254))
# @implements GEN-12
_MYSQL_BINARY = 63
# @implements COL-8
_MYSQL_BIT = 16


# @implements GEN-12, COL-8
def _bytes_columns(cur: Any) -> List[Tuple[int, Callable[[bytes], Any]]]:
    """The columns of ``cur``'s result whose cells are bytes, by position, and what reads each: a MySQL BIT as its
    integer, a PostgreSQL bytea as its base64 text, any other as its UTF-8 text. And those of a PostgreSQL type of bits."""
    fields = getattr(getattr(cur, "_result", None), "fields", None)  # PyMySQL
    if fields is not None:
        return [(i, _bit if f.type_code == _MYSQL_BIT else _utf8) for i, f in enumerate(fields) if f.charsetnr == _MYSQL_BINARY and f.type_code in _MYSQL_TEXTS]
    result = getattr(cur, "pgresult", None)  # psycopg
    if result is None:
        return []
    return [(i, _base64 if of in _PG_BYTEAS else _PG_BITS[of]) for i, of in enumerate(map(result.ftype, range(result.nfields))) if of in _PG_BYTEAS or of in _PG_BITS]


# @implements GEN-12, COL-8
def _fetch_all(cur: Any, binary: Sequence[str] = ()) -> WireRows:
    """The rows of a psycopg / PyMySQL cursor; none when the statement returned no result (a write that starts
    with WITH), as the driver says (``cursor.description``). The cells of the columns named in ``binary`` stay bytes."""
    rows = cur.fetchall() if cur.description is not None else []
    columns = _bytes_columns(cur) if rows else None
    names = _names(cur)
    if columns:
        if binary:
            columns = [(i, read) for i, read in columns if names[i] not in binary]
        rows = [list(r) for r in rows]
        for r in rows:
            for i, read in columns:
                if r[i] is not None:
                    r[i] = read(r[i])
    return WireRows(names, rows)


# @implements CRUD-4, CONF-1
def _conn_all(conn: Any, sql: str, params: Sequence[Any], xform, emulate_returning: bool, spec: Optional[_ReadSpec] = None) -> WireRows:
    """Run a row-returning statement on ``conn``, read as ``spec`` says (:class:`_ReadSpec`): a write given its
    ``returning`` plan (a MySQL write, :attr:`~litedbmodel_runtime.exec_context.StatementIntent.read_spec`) runs through
    :func:`_mysql_returning`, and so does an application's own ``DELETE … RETURNING`` on a database that has no
    RETURNING (``emulate_returning``, :func:`_delete_returning`), in the transaction open on ``conn`` or in one of its
    own (:func:`_in_a_transaction`); the bytes of the ``binary`` columns are handed over as they are. Any other
    statement is sent as it is written."""
    if spec is not None:
        if spec.returning is not None:
            return _mysql_returning(conn, sql, params, spec.returning, xform, spec.binary)
        return _conn_select(conn, xform(sql), list(params), spec.binary)
    if emulate_returning:
        own = _delete_returning(sql, params)
        if own is not None:
            return _in_a_transaction(conn, lambda: _mysql_returning(conn, own[0], params, own[1], xform))
    return _conn_select(conn, xform(sql), list(params))


# @implements RAW-2-1
_DELETE_RETURNING_RE = re.compile(r"\s*(delete\s+from\s+(\S+)([\s\S]*?\swhere\s[\s\S]*))\sreturning\s([\s\S]+)$", re.IGNORECASE)


# @implements RAW-2-1
def _delete_returning(sql: str, params: Sequence[Any]) -> Optional[Tuple[str, Dict[str, Any]]]:
    """``DELETE FROM t WHERE … RETURNING …`` of the application's own SQL: the DELETE, and the plan that reads its rows,
    and locks them, before it. The other writes need the primary key of the table, which a text does not say: MySQL is
    sent their RETURNING, and refuses it. ``None`` for any other statement, told by its first six letters."""
    if sql.lstrip()[:6].lower() != "delete":
        return None
    m = _DELETE_RETURNING_RE.match(sql)
    if m is None:
        return None
    write, table, where, columns = m.groups()
    read = {"sql": f"SELECT {columns} FROM {table}{where} FOR UPDATE", "params": params}
    return write, {"idColumn": "", "before": read, "after": None, "anchorSql": "", "counted": True, "skipsDuplicate": False, "duplicates": None}


# The status bit of a MySQL OK / EOF packet that says a transaction is open (SERVER_STATUS_IN_TRANS).
# @implements RAW-2-1
_SERVER_STATUS_IN_TRANS = 1


# @implements RAW-2-1
def _in_a_transaction(conn: Any, steps: Callable[[], WireRows]) -> WireRows:
    """``steps`` in the transaction open on ``conn``, or, outside one, in one of their own: BEGIN … COMMIT, ROLLBACK
    when a step fails. The step's failure is the one raised: a connection whose ROLLBACK fails is closed, for its
    transaction may still be open. PyMySQL keeps the status of the last OK / EOF packet in ``server_status``, whoever
    began the transaction."""
    if conn.server_status & _SERVER_STATUS_IN_TRANS:
        return steps()
    cur = conn.cursor()
    cur.execute("BEGIN")
    try:
        rows = steps()
    except BaseException:
        try:
            cur.execute("ROLLBACK")
            cur.close()
        except Exception:
            _close_quietly(conn)
        raise
    cur.execute("COMMIT")
    cur.close()
    return rows


# MySQL's duplicate-key error (ER_DUP_ENTRY).
# @implements CRUD-5-1
_MYSQL_ER_DUP_ENTRY = 1062


# @implements CRUD-4-1, CRUD-3
def _mysql_returning(conn: Any, sql: str, params: Sequence[Any], returning: Mapping[str, Any], xform, binary: Sequence[str] = ()) -> WireRows:
    """Run a write on ``conn`` and return the keys of the rows it wrote as ``returning`` says: the plan the statement was
    generated with (``_WrittenKeys``, :func:`litedbmodel_runtime.leaves.write_returning_sql`), or the one of an
    application's ``DELETE … RETURNING`` (:func:`_delete_returning`), whose reads ``before`` / ``after`` are final
    statements (``{"sql", "params"}``). A generated write runs inside its transaction; nothing here begins one.

      - ``before``: read, and the rows locked, first. When there is none, the write does not run. The rows are the answer.
      - ``anchorSql`` (not ``""``): run before the write. ``after`` then binds the insert id alone.
      - a duplicate key (1062) of a ``skipsDuplicate`` write is a row that was left out: no row. Only the statement
        is undone; the transaction goes on.
      - ``after``: read after the write. The rows are the answer.
      - ``duplicates``, of a list, read once a duplicate failed the write: the text of a statement over the list, the first
        param of the write, or NULL. The rows of that one are its records, in order, that have the key of a row (``found``)
        or of another record, by any unique index; ``keys`` names the keys a record has in common with others. The write and
        ``after`` have three more params: the first and the last record they are of, and a JSON list of the numbers they
        leave out.
      - neither: one row, ``{<idColumn>: <insert id>}``, or one of no column when ``idColumn`` is ``""``.

    With ``counted``, the write must write as many rows as were read. The bytes of the ``binary`` columns of the rows
    are handed over as they are (:func:`_fetch_all`)."""

    def checked(rows: WireRows, affected: int) -> WireRows:
        if returning["counted"] and len(rows) != affected:
            raise ValueError(f"MySQL: the write wrote {affected} row(s), and {len(rows)} key(s) were read: {sql[:60]!r}…")
        return rows

    before = returning["before"]
    if before is not None:
        rows = _conn_select(conn, xform(before["sql"]), before["params"], binary)
        return rows if len(rows) == 0 else checked(rows, _conn_run(conn, sql, params, xform).changes)
    anchor = returning["anchorSql"]
    if anchor:
        _conn_select(conn, anchor, ())
    after, id_column = returning["after"], returning["idColumn"]

    duplicates = returning["duplicates"]

    def insert(*of: Any) -> Optional[WireRows]:
        """Write the records ``of`` says (``duplicates``); ``None``: a duplicate key, and nothing is written."""
        try:
            wrote = _conn_run(conn, sql, [*params, *of], xform)
        except Exception as error:
            if returning["skipsDuplicate"] and _mysql_errno(error) == _MYSQL_ER_DUP_ENTRY:
                return None
            raise
        if duplicates is not None and wrote.changes == 0:
            return WireRows((), [])  # It left out every record.
        if after is not None:
            bound = [wrote.last_insert_rowid] if anchor else [*after["params"], *of]
            return checked(_conn_select(conn, xform(after["sql"]), bound, binary), wrote.changes)
        return WireRows((id_column,), [(wrote.last_insert_rowid,)]) if id_column else WireRows((), [()])

    if duplicates is None:
        return insert() or WireRows((), [])
    whole = insert(1, 0xFFFFFFFF, "[]")
    if whole is not None:
        return whole
    found, left_out = _duplicates(conn, xform, params[:1], duplicates["sql"])
    rest = insert(1, 0xFFFFFFFF, json.dumps(left_out)) if left_out else None
    if rest is not None:
        return rest
    # One is a duplicate by an index that was left out, or of a row written meanwhile.
    without = json.dumps(found)
    names: Sequence[str] = ()
    written: List[tuple] = []
    left: List[Tuple[int, int]] = []

    def halve(first: int, last: int) -> None:
        if first < last:
            middle = (first + last) // 2
            left.extend([(middle + 1, last), (first, middle)])

    halve(1, _conn_select(conn, "SELECT JSON_LENGTH(%s)", params[:1]).rows[0][0])
    while left:
        first, last = left.pop()
        rows = insert(first, last, without)
        if rows is None:
            halve(first, last)
        else:
            names = rows.names
            written.extend(rows.rows)
    return WireRows(names, written)


# @implements CRUD-5-1
def _duplicates(conn: Any, xform, of: Sequence[Any], ask: str) -> Tuple[List[int], List[int]]:
    """The numbers of the records of the list ``of``, the JSON the write takes, that have the key of a row, and of those with
    a record before them that is not left out. ``ask`` is the ``duplicates`` of :func:`_mysql_returning`."""
    statement = _conn_select(conn, xform(ask), ()).rows[0][0]
    found: List[int] = []
    left_out: List[int] = []
    taken: Set[str] = set()
    for n, is_found, text in _conn_select(conn, xform(write_scales(statement, of)), of).rows if statement is not None else ():
        keys = text.split(",")
        if is_found:
            found.append(n)
        if is_found or not taken.isdisjoint(keys):
            left_out.append(n)
        else:
            taken.update(keys)
    return found, left_out


# @implements CONF-1
def _conn_select(conn: Any, sql: str, params: Sequence[Any], binary: Sequence[str] = ()) -> WireRows:
    """Run one already-transformed row-returning statement on ``conn`` and read its rows (``binary``: :func:`_fetch_all`)."""
    cur = conn.cursor()
    try:
        cur.execute(sql, sql.values(params) if isinstance(sql, _NumberedText) else tuple(params))
        return _fetch_all(cur, binary)
    finally:
        cur.close()


# @implements CONF-1, RAW-2-2
def _conn_run(conn: Any, sql: str, params: Sequence[Any], xform) -> RunInfo:
    """Run a non-returning write on ``conn`` and report the affected summary."""
    cur = conn.cursor()
    try:
        text = xform(sql)
        cur.execute(text, text.values(params) if isinstance(text, _NumberedText) else tuple(params))
        changes = cur.rowcount if cur.rowcount is not None and cur.rowcount >= 0 else 0
        last = cur.lastrowid if getattr(cur, "lastrowid", None) is not None else 0
    finally:
        cur.close()
    # PyMySQL reads MySQL's insert id unsigned; it is a signed 64-bit integer.
    return RunInfo(changes, last - (1 << 64) if last >= 1 << 63 else last)


# @implements CONF-1
class _PooledPrepared:
    """A prepared statement over a POOLED live DB-API driver (psycopg / PyMySQL) — the NON-TX path.

    It checks out a connection from the pool, runs the statement, and returns the connection — so
    concurrent siblings run on DISTINCT connections. The write-tx path no longer rides here: a tx runs
    on its OWN connection via :class:`_PooledTxConnection` (per-execution ownership, §3), NOT through a
    driver-global pinned writer.
    """

    __slots__ = ("_driver", "_sql")

    # @implements CONF-1
    def __init__(self, driver: "_PooledDriver", sql: str) -> None:
        self._driver = driver
        self._sql = sql

    # @implements CONF-1
    def all(self, params: Sequence[Any]) -> List[Dict[str, Any]]:
        return row_dicts(self.wire_rows(params))

    # @implements CONF-1
    def wire_rows(self, params: Sequence[Any]) -> WireRows:
        return self._driver.execute(self._sql, params)

    # @implements CONF-1
    def run(self, params: Sequence[Any]) -> RunInfo:
        return self._driver.run(self._sql, params)


# @implements RW-1, TX-4
class _PooledTxConnection:
    """The OWNED tx handle over a POOLED live DB-API connection (§3) — the Python analogue of v1
    ``PoolTransaction``. It acquires ONE connection from the pool and HOLDS it for the transaction's
    whole duration: every tx-body statement AND every tx-control statement (BEGIN / COMMIT / ROLLBACK /
    the isolation SET) runs on THIS connection via :meth:`run` — routed THROUGH the exec-context seam by
    the combinator, so a registered middleware observes the runtime tx-control (Phase D / #95, full TS
    parity). This handle no longer issues tx-control SQL itself; it is the connection OWNER (acquire /
    release / discard), not the tx-control issuer.

    **Release ownership**: :meth:`release` (idempotent) is the SOLE releaser, called by the seam
    combinator in a ``finally`` so the pooled connection is returned on EVERY path — including a
    COMMIT/ROLLBACK that itself raises (the leak the old self-in-``commit`` release missed — #78).
    ``destroy`` drops a poisoned connection instead of returning it to the pool.

    Concurrent transactions each hold a DISTINCT ``_PooledTxConnection`` over a DISTINCT pooled
    connection, so their writes never cross-talk — the isolation the removed driver-global ``_writer``
    slot violated.
    """

    __slots__ = ("_pool", "_xform", "_emulate_returning", "_conn", "_released")

    # @implements RW-1
    def __init__(
        self,
        pool: "_ConnectionPool",
        xform,
        emulate_returning: bool,
    ) -> None:
        self._pool = pool
        self._xform = xform
        self._emulate_returning = emulate_returning
        # Acquire + OWN one connection. tx-control (isolation SET / BEGIN / COMMIT / ROLLBACK) is issued
        # by the combinator THROUGH the seam on THIS pinned connection (Phase D / #95) — NOT here — so a
        # prelude/BEGIN failure is handled by the combinator's discard-on-poison finally (destroy=True),
        # exactly like a body-statement failure. `pool.acquire()` either returns an owned conn or raises
        # before ownership (nothing to discard).
        self._conn = pool.acquire()
        self._released = False

    # @implements RW-1
    def all(self, sql: str, params: Sequence[Any]) -> List[Dict[str, Any]]:
        return row_dicts(self.wire_rows(sql, params))

    # @implements RW-1
    def wire_rows(self, sql: str, params: Sequence[Any], spec: Optional[_ReadSpec] = None) -> WireRows:
        return _conn_all(self._conn, sql, params, self._xform, self._emulate_returning, spec)

    # @implements RW-1
    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        # Serves BOTH tx-body writes AND tx-control (BEGIN/COMMIT/ROLLBACK/SET). tx-control carries no
        # params, so `xform` is a no-op on it. A failure propagates so the combinator releases with
        # destroy=True (a raised COMMIT/BEGIN leaves the connection in an unknown state — it must not
        # re-enter the pool).
        return _conn_run(self._conn, sql, params, self._xform)

    # @implements TX-1
    @property
    def is_mysql(self) -> bool:
        return self._emulate_returning

    # @implements TX-10-3
    def begun_by_hand(self) -> bool:
        """Has the application a transaction open on the connection that it began itself? MySQL is asked before a yes: the
        failure of a statement can have ended it."""
        conn = self._conn
        if self._emulate_returning and _in_transaction(conn):
            conn.ping(reconnect=False)
        return _in_transaction(conn)

    # @implements TX-13
    def rolled_back_by(self, error: BaseException) -> bool:
        """After the failure of a statement of the transaction: did the database end the transaction with it? SQLite
        as in :class:`_SqliteTxConnection`; on MySQL a deadlock does, and a lock wait timeout does where the server is
        set to. PostgreSQL does not (see :meth:`aborted`)."""
        if isinstance(self._conn, sqlite3.Connection):
            return not self._conn.in_transaction
        number = _mysql_errno(error)
        if number == 1205:  # ER_LOCK_WAIT_TIMEOUT
            try:
                return _conn_select(self._conn, "SELECT @@innodb_rollback_on_timeout", []).rows[0][0] == 1
            except Exception:
                return False  # the connection is gone: it runs nothing more
        return number == 1213  # ER_LOCK_DEADLOCK

    # @implements TX-13
    def aborted(self) -> bool:
        """After the failure of a statement: will PostgreSQL answer the COMMIT with a rollback?"""
        pg = getattr(self._conn, "pgconn", None)
        return pg is not None and pg.transaction_status == _PG_TRANSACTION_INERROR

    # @implements TX-4
    def release(self, destroy: bool) -> None:
        if self._released:
            return  # idempotent — the combinator's finally is the single releaser, but guard anyway
        self._released = True
        if destroy:
            # A poisoned connection: DISCARD it (close + free a pool slot for a fresh one). Never
            # return it to the pool, and never leave the pool's opened-count stuck at the ceiling.
            self._pool.discard(self._conn)
        else:
            self._pool.release(self._conn)


# @implements TX-7, FR-033
def given_tx(conn: Any) -> TxConnection:
    """The handle of a transaction on ``conn``, a connection the application opened with ``sqlite3``, ``psycopg`` or
    ``PyMySQL``. It stays the application's, with its settings, and is not closed."""
    if isinstance(conn, sqlite3.Connection):
        return SqliteDriver(conn).begin_tx()
    packages = _packages(conn)
    if "psycopg" in packages:
        return PostgresDriver.from_connection(conn).begin_tx()
    if "pymysql" in packages:
        return MysqlDriver.from_connection(conn).begin_tx()
    raise TypeError("transaction(): the connection option is no connection of sqlite3, psycopg or PyMySQL")


# @implements CONF-1
class _PooledDriver:
    """Shared pooled live-driver base (Postgres / MySQL) — the parallel-read + per-execution-owned-tx
    seam (Phase A / #78). NO driver-global tx slot: a transaction owns its connection via
    :class:`_PooledTxConnection` (acquired by :meth:`begin_tx`), so concurrent transactions are
    isolated."""

    __slots__ = ("_pool", "_xform", "_emulate_returning")

    # @implements CONF-1
    def __init__(self, pool: _ConnectionPool, xform, emulate_returning: bool) -> None:
        self._pool = pool
        self._xform = xform
        self._emulate_returning = emulate_returning

    # @implements TX-5, CONF-1, TX-16
    def _with_conn(self, op):
        """Run ``op(conn)`` on a freshly checked-out pooled connection (the non-tx read/write path)."""
        conn = self._pool.acquire()
        try:
            result = op(conn)
        except BaseException as error:
            # The pool's connections are autocommit, so a SQL error (constraint violation, syntax error,
            # statement_timeout) leaves the session usable: return it. DISCARD only a connection error
            # (dropped mid-statement) or a non-Exception interruption (KeyboardInterrupt etc. can land
            # mid-statement), whose state is unknown, and one that has been closed. #330 defect 1.
            if is_connection_error(error) or not isinstance(error, Exception) or not getattr(conn, "open", True):
                self._pool.discard(conn)
            else:
                self._pool.release(conn)
            raise
        self._pool.release(conn)
        return result

    # @implements CI-1
    def exec_ddl(self, statements: Sequence[str]) -> None:
        def run_all(conn):
            cur = conn.cursor()
            for stmt in statements:
                cur.execute(stmt)
            cur.close()

        self._with_conn(run_all)

    # @implements CONF-1
    def prepare(self, sql: str) -> _PooledPrepared:
        return _PooledPrepared(self, sql)

    # @implements CONF-1
    def execute(self, sql: str, params: Sequence[Any], spec: Optional[_ReadSpec] = None) -> WireRows:
        """Run a row-returning statement on a connection of the pool."""
        return self._with_conn(lambda conn: _conn_all(conn, sql, params, self._xform, self._emulate_returning, spec))

    # @implements CONF-1
    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        return self._with_conn(lambda conn: _conn_run(conn, sql, params, self._xform))

    # @implements RW-1
    def begin_tx(self) -> _PooledTxConnection:
        """Acquire + OWN one :class:`_PooledTxConnection` for a transaction (§3): ONE pooled connection,
        held for the tx's whole duration. Concurrent ``begin_tx`` calls (distinct threads) acquire
        DISTINCT connections ⇒ isolated — the concurrent-tx fix. tx-control (the isolation SET / BEGIN /
        COMMIT / ROLLBACK) is issued THROUGH the seam by the combinator on this pinned connection
        (Phase D / #95, middleware-visible), NOT here — so this method just acquires the owned conn."""
        return _PooledTxConnection(self._pool, self._xform, self._emulate_returning)

    # @implements CONF-1-1
    def close(self) -> None:
        self._pool.close()


# ── A psycopg / PyMySQL connection the application opened ───────────────────────


# @implements CONF-13
class _OpenedConnection:
    """A connection the application opened, as the statements of the runtime use it: ``cursor()`` gives a cursor that
    reads values as this runtime's, and nothing is set on the connection. It is never closed here."""

    __slots__ = ("conn", "_cursor")

    # @implements CONF-13
    def __init__(self, conn: Any, cursor: Callable[[Any], Any]) -> None:
        self.conn = conn
        self._cursor = cursor

    # @implements CONF-13
    def cursor(self) -> Any:
        return self._cursor(self.conn)

    # @implements CONF-13
    def __getattr__(self, name: str) -> Any:
        return getattr(self.conn, name)

    # @implements CONF-13
    def close(self) -> None:
        """The connection is the application's to close."""


# @implements CONF-13, COL-8
def _pg_cursor(conn: Any) -> Callable[[Any], Any]:
    """The cursors of a psycopg connection the application opened. The adapters are the cursors' own."""
    import psycopg
    from psycopg.adapt import AdaptersMap
    from psycopg.rows import tuple_row

    values = AdaptersMap(conn.adapters)
    _pg_values(values)

    class _Cursor(_pg_cursor_class()):  # type: ignore[misc]
        adapters = property(lambda self: values)
        own = False

    return lambda conn: _Cursor(conn, row_factory=tuple_row)


# @implements CONF-13, COL-8
def _mysql_cursor(conn: Any) -> Callable[[Any], Any]:
    """The cursors of a PyMySQL connection the application opened. PyMySQL decodes with the connection's decoders, so a
    statement has its own while it runs."""
    from pymysql.cursors import Cursor

    values = _mysql_values(conn.decoders)

    class _Cursor(Cursor):
        def execute(self, query: str, args: Any = None) -> int:
            conn = self.connection
            decoders, conn.decoders = conn.decoders, values
            try:
                return super().execute(query, args)
            finally:
                conn.decoders = decoders

    return _Cursor


# @implements CONF-13
def _pg_in_transaction(conn: Any) -> bool:
    return conn.pgconn.transaction_status not in (0, 4)  # PQTRANS_IDLE, and PQTRANS_UNKNOWN: the connection is lost


# @implements CONF-13
def _mysql_in_transaction(conn: Any) -> bool:
    """MySQL says it in the answer to a statement that returns no rows. Where a read opens a transaction too, it is
    asked. A connection that is lost has none."""
    if not conn.open:
        return False
    if not conn.server_status & _SERVER_STATUS_IN_TRANS and not conn.get_autocommit():
        conn.ping(reconnect=False)
    return bool(conn.server_status & _SERVER_STATUS_IN_TRANS)


# @implements CONF-13
class _OpenedDriver:
    """The driver over ONE psycopg / PyMySQL connection the application opened, the twin of :class:`SqliteDriver`
    (:meth:`PostgresDriver.from_connection`, :meth:`MysqlDriver.from_connection`)."""

    __slots__ = ("conn", "_opened", "_xform", "_emulate_returning", "_in_transaction", "_autocommit")

    # @implements CONF-13
    def __init__(
        self,
        opened: _OpenedConnection,
        xform: Callable[[str], str],
        emulate_returning: bool,
        in_transaction: Callable[[Any], bool],
        autocommit: Callable[[Any], bool],
    ) -> None:
        self.conn = opened.conn
        self._opened = opened
        self._xform = xform
        self._emulate_returning = emulate_returning
        self._in_transaction = in_transaction
        self._autocommit = autocommit

    # @implements CONF-13, TX-9
    def in_transaction(self) -> bool:
        """Is a transaction open on the connection?"""
        return self._in_transaction(self.conn)

    # @implements CONF-13
    def prepare(self, sql: str) -> "_PooledPrepared":
        return _PooledPrepared(self, sql)

    # @implements CONF-13
    def execute(self, sql: str, params: Sequence[Any], spec: Optional[_ReadSpec] = None) -> WireRows:
        return self._committed(lambda: _conn_all(self._opened, sql, params, self._xform, self._emulate_returning, spec))

    # @implements CONF-13
    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        return self._committed(lambda: _conn_run(self._opened, sql, params, self._xform))

    # @implements CONF-13
    def _committed(self, op: Callable[[], Any]) -> Any:
        """Run ``op``, and end the transaction the statement opened by itself where the connection is not in autocommit:
        committed, or rolled back when the statement failed. One that was open already is left to its author."""
        conn = self.conn
        if self._autocommit(conn) or self._in_transaction(conn):
            return op()
        try:
            result = op()
        except BaseException:
            with contextlib.suppress(Exception):  # the first failure is the one to report
                conn.rollback()
            raise
        conn.commit()
        return result

    # @implements CONF-13, TX-12
    def begin_tx(self) -> "_OpenedTxConnection":
        """The connection, for a transaction of the runtime's."""
        return _OpenedTxConnection(self)

    # @implements CONF-13
    def close(self) -> None:
        self.conn.close()


# @implements CONF-13, TX-12
class _OpenedTxConnection(_PooledTxConnection):
    """The transaction handle over a connection the application opened: :class:`_PooledTxConnection` on that one
    connection, which stays the application's."""

    __slots__ = ("_driver",)

    # @implements CONF-13
    def __init__(self, driver: _OpenedDriver) -> None:
        self._driver = driver
        self._conn = driver._opened
        self._xform = driver._xform
        self._emulate_returning = driver._emulate_returning

    # @implements TX-10-3, CONF-13
    def begun_by_hand(self) -> bool:
        return self._driver.in_transaction()

    # @implements CONF-13
    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        # psycopg sends a BEGIN of its own before the first statement of a connection that is not in autocommit.
        conn = self._driver.conn
        if sql == "BEGIN" and not self._emulate_returning and not self._driver._autocommit(conn):
            sql = ""
        return super().run(sql, params)

    # @implements CONF-13, TX-4
    def release(self, destroy: bool) -> None:
        # An exception from outside (a signal) can come right after BEGIN: no transaction stays open for the application.
        if destroy:
            with contextlib.suppress(Exception):
                if self._driver.in_transaction():
                    self._driver.conn.rollback()


# @implements CONF-8
def _mysql_connection_kwargs(charset: Optional[str] = None) -> Dict[str, Any]:
    """The PyMySQL connect options a connection is made with: the configured character set (the driver's default
    when none is given) and the ``FOUND_ROWS`` client flag (an UPDATE reports the rows it matched).
    Applied once, when the connection is made."""
    from pymysql.constants import CLIENT

    kwargs: Dict[str, Any] = {"client_flag": CLIENT.FOUND_ROWS}
    if charset is not None:
        kwargs["charset"] = charset
    return kwargs


# @implements CONF-5
class PostgresSsl(NamedTuple):
    """The TLS of a PostgreSQL connection, with the fields of :class:`MysqlSsl`. ``ca`` / ``cert`` / ``key``
    are PEM file paths: ``ca`` signs the server's certificate (``None`` ⇒ the default CA file of Python's ``ssl``),
    ``cert`` and ``key`` are the client's (``None`` ⇒ as libpq takes them). ``reject_unauthorized=False`` checks
    nothing; ``verify_identity`` checks that the certificate names the configured host. Only ``False`` turns either
    check off."""

    ca: Optional[str] = None
    cert: Optional[str] = None
    key: Optional[str] = None
    reject_unauthorized: bool = True
    verify_identity: bool = True


# @implements CONF-5
class PostgresOptions(NamedTuple):
    """The PostgreSQL-only connection settings (the TS ``DBConfig.postgres``). ``ssl`` connects over TLS only,
    whatever ``PGSSLMODE`` says; without it libpq reads ``PGSSLMODE`` and its other environment variables."""

    ssl: Optional[PostgresSsl] = None


# @implements CONF-5
def _default_ca_file() -> str:
    """The default CA file of Python's ``ssl`` (``SSL_CERT_FILE``, else that of its OpenSSL). libpq does not find it
    by itself in every build (``psycopg[binary]``), and reads a file, not a CA directory."""
    import ssl

    cafile = ssl.get_default_verify_paths().cafile
    if cafile is None:
        raise RuntimeError(
            "scp postgres: this environment has no default CA file to check the server's certificate with; "
            "give `ca` in `postgres.ssl`"
        )
    return cafile


# @implements CONF-5
def postgres_security_kwargs(options: Optional[PostgresOptions]) -> Dict[str, Any]:
    """``options`` as ``psycopg.connect`` arguments, which libpq takes before its environment variables."""
    if options is None or options.ssl is None:
        return {}
    ssl = options.ssl
    # libpq prefers GSSAPI encryption to TLS, whatever `sslmode` says, unless it is turned off.
    kwargs: Dict[str, Any] = {"gssencmode": "disable"}
    if ssl.reject_unauthorized is False:
        # libpq's `require` checks the certificate when the root file is there (`PGSSLROOTCERT`,
        # ~/.postgresql/root.crt), and an empty value falls back to those: a path that no file can have.
        kwargs["sslmode"] = "require"
        kwargs["sslrootcert"] = os.devnull + "/no-root-certificate"
    else:
        kwargs["sslmode"] = "verify-ca" if ssl.verify_identity is False else "verify-full"
        kwargs["sslrootcert"] = _default_ca_file() if ssl.ca is None else ssl.ca
    if ssl.cert is not None:
        kwargs["sslcert"] = ssl.cert
    if ssl.key is not None:
        kwargs["sslkey"] = ssl.key
    return kwargs


# @implements CONF-1
class PostgresDriver(_PooledDriver):
    """A live Postgres driver (psycopg 3, POOLED) implementing the :class:`Driver` seam.

    Renders a `postgres`-tagged bundle → `$N`; rewrites `$N`→`%s` for psycopg. A bounded pool of
    autocommit connections lets independent sibling relations run concurrently on distinct
    connections; the write-tx pins one connection for its BEGIN…COMMIT span.
    """

    # @implements CONF-5, CONF-5-1, CONF-8
    @classmethod
    def connect(
        cls,
        *,
        host: str,
        port: int,
        user: str,
        password: str,
        dbname: str,
        pool_size: int = DEFAULT_POOL_SIZE,
        postgres: Optional[PostgresOptions] = None,
    ) -> "PostgresDriver":
        import psycopg  # imported lazily so the SQLite conformance never needs the driver installed

        from .connection_routing import (
            ConnectionConfig,
            _pg_connect_kwargs,
            resolve_connection_config,
        )

        # The ONE assembly of a PostgreSQL connection's arguments (the same ``set_config`` uses), so a
        # connection made here carries the same values.
        kwargs = _pg_connect_kwargs(
            resolve_connection_config(
                ConnectionConfig(
                    driver="postgres", host=host, port=port, user=user, password=password, database=dbname,
                    postgres=postgres,
                )
            )
        )

        def factory():
            return psycopg.connect(**kwargs)

        pool = _ConnectionPool(factory, pool_size)
        return cls(pool, _dollar_to_pyformat, emulate_returning=False)

    # @implements CONF-13
    @staticmethod
    def from_connection(conn: Any) -> Driver:
        """The driver over a psycopg connection the application opened. It is not closed and its settings are not
        changed. A statement outside a transaction is committed by itself, also where the connection is not in
        ``autocommit`` (psycopg's default). In a transaction the application started, a statement is part of it, nothing
        is committed or rolled back for it, and ``transaction()`` fails; not in ``autocommit``, any statement of the
        application starts one, a SELECT too. One thread uses the connection at a time."""
        return _OpenedDriver(
            _OpenedConnection(conn, _pg_cursor(conn)), _dollar_to_pyformat, False, _pg_in_transaction, lambda c: c.autocommit
        )


# @implements CONF-1
def connect_mysql(**kwargs: Any) -> Any:
    """Open one PyMySQL connection with ``kwargs``: the one place a MySQL connection is made. ``kwargs``
    carry the connection values of :func:`_mysql_connection_kwargs`."""
    import pymysql  # lazy peer dep (the conformance bar never needs it)

    return pymysql.connect(**kwargs)


# @implements CONF-2, CONF-2-1
class MysqlSsl(NamedTuple):
    """The TLS of a MySQL connection (the TS ``mysql2.ssl``). ``ca`` / ``cert`` / ``key`` are PEM file
    paths: ``ca`` signs the server's certificate (``None`` ⇒ the system's roots), ``cert`` and ``key`` are
    the client's. ``reject_unauthorized=False`` checks nothing; ``verify_identity`` checks that the
    certificate names the configured host. Only ``False`` turns either check off."""

    ca: Optional[str] = None
    cert: Optional[str] = None
    key: Optional[str] = None
    reject_unauthorized: bool = True
    verify_identity: bool = True


# @implements CONF-2, CONF-2-1
class MysqlOptions(NamedTuple):
    """The MySQL-only connection security settings (the TS ``DBConfig.mysql2``). ``ssl`` connects over TLS,
    and a server without TLS fails the connection. ``server_public_key`` is the server's trusted RSA public
    key (PEM text), which encrypts the password of a connection without TLS. ``allow_public_key_retrieval``
    lets the driver ask the server for that key: PyMySQL does so whenever it needs the key and cannot be told
    not to, so ``None`` and ``True`` are that, and ``False`` fails the pool unless ``ssl`` or
    ``server_public_key`` keeps it from asking."""

    ssl: Optional[MysqlSsl] = None
    server_public_key: Optional[str] = None
    allow_public_key_retrieval: Optional[bool] = None


# @implements CONF-2, CONF-2-1
def mysql_security_kwargs(options: Optional[MysqlOptions]) -> Dict[str, Any]:
    """``options`` as ``pymysql.connect`` arguments, built once for a pool."""
    kwargs: Dict[str, Any] = {}
    if options is None:
        return kwargs
    if options.server_public_key is not None and not options.server_public_key:
        raise ValueError("scp mysql: `server_public_key` is empty")
    if options.allow_public_key_retrieval is False and options.ssl is None and options.server_public_key is None:
        raise ValueError(
            "scp mysql: PyMySQL asks the server for its public key by itself; "
            "`allow_public_key_retrieval=False` needs `ssl` or `server_public_key`"
        )
    if options.server_public_key is not None:
        kwargs["server_public_key"] = options.server_public_key.encode("ascii")
        if options.ssl is None:
            # PyMySQL otherwise turns on a TLS it does not verify, sends the password itself inside it and never
            # uses the key.
            kwargs["ssl_disabled"] = True
    if options.ssl is not None:
        import ssl

        import pymysql

        if pymysql.VERSION[:2] < (1, 2):
            # PyMySQL 1.1 takes `ssl` and still connects in plain text to a server without TLS.
            raise RuntimeError("scp mysql: `ssl` needs PyMySQL 1.2 or later")
        context = ssl.create_default_context(cafile=options.ssl.ca)
        context.verify_flags &= ~ssl.VERIFY_X509_STRICT  # the certificate MySQL generates for itself
        # Only `False` turns a check off: a `None` or an empty string out of a configuration keeps it on.
        if options.ssl.reject_unauthorized is False:
            context.check_hostname = False
            context.verify_mode = ssl.CERT_NONE
        else:
            context.check_hostname = options.ssl.verify_identity is not False
        if options.ssl.cert is not None or options.ssl.key is not None:
            context.load_cert_chain(options.ssl.cert, options.ssl.key)
        kwargs["ssl"] = context
    return kwargs


# @implements CONF-1, CRUD-4
class MysqlDriver(_PooledDriver):
    """A live MySQL driver (PyMySQL, POOLED) implementing the :class:`Driver` seam.

    Renders a `mysql`-tagged bundle → `?`; rewrites `?`→`%s` for PyMySQL. MySQL has NO `RETURNING`: a write
    that returns the keys of its rows runs the plan it was generated with (:func:`_mysql_returning`). A bounded pool of
    autocommit connections gives concurrent siblings distinct connections; the write-tx pins one.
    """

    # @implements CONF-2, CONF-8
    @classmethod
    def connect(
        cls,
        *,
        host: str,
        port: int,
        user: str,
        password: str,
        dbname: str,
        pool_size: int = DEFAULT_POOL_SIZE,
        mysql: Optional[MysqlOptions] = None,
    ) -> "MysqlDriver":
        security = mysql_security_kwargs(mysql)

        def factory():
            # connect_timeout bounds the TCP connect so an unreachable host fails in finite time (#225).
            # PyMySQL defaults this to 10s; pin it to the shared budget so both live drivers agree.
            return connect_mysql(
                host=host, port=port, user=user, password=password, database=dbname, autocommit=True,
                **_mysql_connection_kwargs(),
                connect_timeout=int(DEFAULT_ACQUIRE_TIMEOUT_SECONDS), **security,
            )

        pool = _ConnectionPool(factory, pool_size)
        return cls(pool, _qmark_to_pyformat, emulate_returning=True)

    # @implements CONF-13
    @staticmethod
    def from_connection(conn: Any) -> Driver:
        """The driver over a PyMySQL connection the application opened. It is not closed and its settings are not
        changed. A statement outside a transaction is committed by itself, also where the connection is not in autocommit
        (PyMySQL's default). In a transaction the application started, a statement is part of it, nothing is committed or
        rolled back for it, and ``transaction()`` fails; not in autocommit, a statement of the application that reads or
        writes a table starts one, a SELECT too. One thread uses the connection at a time."""
        return _OpenedDriver(
            _OpenedConnection(conn, _mysql_cursor(conn)), _qmark_to_pyformat, True, _mysql_in_transaction, lambda c: c.get_autocommit()
        )
