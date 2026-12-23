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

import contextlib
import json
import re
import sqlite3
from functools import lru_cache
from typing import Any, Callable, Dict, FrozenSet, List, NamedTuple, Optional, Protocol, Sequence, Tuple

from .errors import TransactionRolledBackError, error_number
from .tx_options import is_connection_error


# ── Row materialization: per-column-set dict builder (read-path hot loop, #63 §② perf) ──────────
#
# The read path turns each fetched driver tuple into the plain-dict row the runtime returns. The
# naive `dict(zip(cols, row))` rebuilds a `zip` iterator per row and dispatches through `dict()`'s
# generic iterable path 100× on a `Find all (limit 100)` — measured as the litedbmodel-over-raw
# overhead the cross-language bench flags (SQLite §②). The columns of a given prepared statement are
# FIXED, so we compile the tuple→dict mapping ONCE per distinct column-name set and cache it: the
# per-row work becomes a straight-line dict literal keyed by fixed indices (no per-row zip, no
# per-cell type dispatch). Output is byte-identical to `dict(zip(cols, row))` — same keys in column
# order, duplicate column names dedupe keeping the last value (dict-literal + dict(zip) agree), and
# `repr()`-quoted keys make any column name (spaces / quotes) safe. The read TYPE CONTRACT is
# UNCHANGED: this only assembles the dict; it applies NO coercion of its own.

_ROW_BUILDER_CACHE: "Dict[Tuple[str, ...], Callable[[Sequence[Any]], Dict[str, Any]]]" = {}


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


def _row_builder_for(cols: "Tuple[str, ...]") -> "Callable[[Sequence[Any]], Dict[str, Any]]":
    """Return the cached (or freshly compiled) dict builder for a statement's column names."""
    builder = _ROW_BUILDER_CACHE.get(cols)
    if builder is None:
        builder = _ROW_BUILDER_CACHE[cols] = _make_row_builder(cols)
    return builder


class RunInfo:
    """The summary of a non-returning write: affected-row count + last insert rowid."""

    __slots__ = ("changes", "last_insert_rowid")

    def __init__(self, changes: int, last_insert_rowid: int) -> None:
        self.changes = changes
        self.last_insert_rowid = last_insert_rowid


class PreparedStatement(Protocol):
    """A prepared statement: `all` returns the row list (SELECT/RETURNING); `run` a write summary."""

    def all(self, params: Sequence[Any]) -> List[Dict[str, Any]]: ...

    def run(self, params: Sequence[Any]) -> RunInfo: ...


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

    def all(self, sql: str, params: Sequence[Any]) -> List[Dict[str, Any]]: ...

    def run(self, sql: str, params: Sequence[Any]) -> RunInfo: ...

    def release(self, destroy: bool) -> None:
        """Release the owned connection EXACTLY ONCE (idempotent): back to the pool, or dropped when
        ``destroy`` (a poisoned connection — a BEGIN/COMMIT/ROLLBACK that itself raised). Called by the
        seam combinator in a ``finally``; the tx-control SQL itself is issued through the seam."""
        ...


class Driver(Protocol):
    """The synchronous SQL-driver seam (mirrors the TS `SqliteDb`)."""

    def prepare(self, sql: str) -> PreparedStatement: ...

    def begin_tx(self) -> TxConnection:
        """Acquire + OWN a :class:`TxConnection` for a transaction (per-execution connection ownership,
        §3). The central seam's ``with_transaction`` pins the returned handle so every statement of the tx's own database in the
        tx body runs on it, and issues the isolation SET + BEGIN/COMMIT/ROLLBACK THROUGH the seam on this
        connection (Phase D / #95, middleware-visible) — this method only acquires the owned connection.
        Empty prelude ⇒ a bare ``BEGIN`` (the Phase A behavior, byte-identical statements + connection)."""
        ...


class _Statements:
    """What the runtime's own drivers and transaction connections share: :meth:`fetch` hands over a
    statement's rows as the driver's tuples, :meth:`run` its affected summary, and :meth:`all` the same rows
    as canonical dicts."""

    __slots__ = ()

    def fetch(
        self, sql: str, params: Sequence[Any], columns: Optional[Sequence[str]] = None, names: Optional[List[str]] = None
    ) -> Sequence[Tuple[Any, ...]]:
        """The rows of ``sql``, each a tuple in SELECT order with the driver's own cells. ``names``, when
        given, receives the column names. (``columns`` is read only by a connection whose rows are dicts —
        :meth:`litedbmodel_runtime.exec_context.Connection.fetch`.)"""
        raise NotImplementedError

    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        raise NotImplementedError

    def all(self, sql: str, params: Sequence[Any]) -> List[Dict[str, Any]]:
        names: List[str] = []
        rows = self.fetch(sql, params, None, names)
        return _canonical_rows(names, rows)

    def rolled_back_by(self, error: BaseException) -> bool:
        """Inside a transaction, after ``error``: did the database end the transaction with it, so that the
        connection commits every further statement by itself?"""
        return False

    def aborted(self) -> bool:
        """Is a transaction open that can only be rolled back (PostgreSQL)?"""
        return False

    def prepare(self, sql: str) -> "_Prepared":
        return _Prepared(self, sql)


class _Prepared:
    """A prepared statement of one of the runtime's own drivers."""

    __slots__ = ("_statements", "_sql")

    def __init__(self, statements: _Statements, sql: str) -> None:
        self._statements = statements
        self._sql = sql

    def all(self, params: Sequence[Any]) -> List[Dict[str, Any]]:
        return self._statements.all(self._sql, params)

    def run(self, params: Sequence[Any]) -> RunInfo:
        return self._statements.run(self._sql, params)


class _SqliteStatements(_Statements):
    """Statements on ONE stdlib ``sqlite3`` connection."""

    __slots__ = ("conn",)

    def __init__(self, conn: "sqlite3.Connection") -> None:
        self.conn = conn

    def fetch(
        self, sql: str, params: Sequence[Any], columns: Optional[Sequence[str]] = None, names: Optional[List[str]] = None
    ) -> Sequence[Tuple[Any, ...]]:
        cur = self.conn.execute(sql, params)
        cur.row_factory = None  # the connection's may make rows that are not tuples
        try:
            rows = cur.fetchall()
        except BaseException:
            cur.close()  # the exception would keep the cursor, and with it the unfinished statement, alive
            raise
        if names is not None and cur.description is not None:
            names.extend([d[0] for d in cur.description])
        return rows

    def all(self, sql: str, params: Sequence[Any]) -> List[Dict[str, Any]]:
        # No canonicalization: SQLite already returns native scalars.
        names: List[str] = []
        rows = self.fetch(sql, params, None, names)
        build = _row_builder_for(tuple(names))
        return [build(r) for r in rows]

    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        cur = self.conn.execute(sql, params)
        if cur.description is not None:
            cur.fetchall()  # a statement with rows ends, and reports a failure to commit, with the last of them
        changes = cur.rowcount
        if changes < 0:  # not a statement sqlite3 takes for a write, which one that starts with WITH may still be
            changes = 0
            if cur.description is None and _starts_with_a_cte(sql):
                counted = self.conn.cursor()
                counted.row_factory = None
                changes = counted.execute("SELECT changes()").fetchone()[0]
        return RunInfo(changes, cur.lastrowid or 0)


# How many statement texts each per-text derivation (placeholder rewrite, RETURNING recovery) remembers: a
# generated statement's text is fixed, so it is derived once.
STATEMENT_TEXT_CACHE = 1024

_COMMENTS = r"(?:\s|--[^\n]*(?:\n|$)|/\*(?:[^*]|\*(?!/))*\*/)*"
_OPENS_IMPLICITLY = re.compile(_COMMENTS + r"(?:INSERT|UPDATE|DELETE|REPLACE)\b", re.IGNORECASE)
_STARTS_WITH = re.compile(_COMMENTS + r"WITH\b", re.IGNORECASE)


@lru_cache(maxsize=STATEMENT_TEXT_CACHE)
def _opens_a_transaction(sql: str) -> bool:
    """Is this one of the four statements ``sqlite3`` opens a transaction for by itself?"""
    return _OPENS_IMPLICITLY.match(sql) is not None


@lru_cache(maxsize=STATEMENT_TEXT_CACHE)
def _starts_with_a_cte(sql: str) -> bool:
    return _STARTS_WITH.match(sql) is not None


class SqliteDriver(_SqliteStatements):
    """An in-process stdlib ``sqlite3`` driver implementing the :class:`Driver` seam.

    This is the runnable conformance seam: it binds `?` placeholders positionally, so a
    Postgres-tagged bundle's `$N` text is NOT what runs here — the exec/tx vectors run only the
    SQLite-tagged bundles (the §10 promise: same IR + input → same RESULT regardless of dialect
    text). PG/MySQL SQL-text conformance is proven on the render axis; live PG/MySQL execution is
    the coordinated docker pass.

    The connection may be the application's, as it opened it. Outside a transaction every write is committed, also
    where ``sqlite3`` puts it in a transaction of its own (its default ``isolation_level``); inside one the
    application or :meth:`begin_tx` opened, it is that transaction's.
    """

    __slots__ = ("_tx",)

    def __init__(self, conn: "sqlite3.Connection") -> None:
        self.conn = conn
        #: The transaction :meth:`begin_tx` opened, which a statement run on the driver itself is part of.
        self._tx: Optional["_SqliteTxConnection"] = None

    def fetch(
        self, sql: str, params: Sequence[Any], columns: Optional[Sequence[str]] = None, names: Optional[List[str]] = None
    ) -> Sequence[Tuple[Any, ...]]:
        if not self._opens_implicitly(sql):
            try:
                return _SqliteStatements.fetch(self, sql, params, columns, names)
            except BaseException as error:
                self._failed(error)
                raise
        try:
            rows = _SqliteStatements.fetch(self, sql, params, columns, names)
            if self.conn.in_transaction:
                self.conn.commit()
            return rows
        except BaseException:
            self._undo_implicit()
            raise

    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        if not self._opens_implicitly(sql):
            try:
                return _SqliteStatements.run(self, sql, params)
            except BaseException as error:
                self._failed(error)
                raise
        try:
            info = _SqliteStatements.run(self, sql, params)
            if self.conn.in_transaction:
                self.conn.commit()
            return info
        except BaseException:
            self._undo_implicit()
            raise

    def _failed(self, error: BaseException) -> None:
        if self._tx is not None:
            self._tx.rolled_back_by(error)

    def _opens_implicitly(self, sql: str) -> bool:
        """Does ``sqlite3`` put this statement in a transaction it opens by itself, which no one else then knows of
        or ends? Never for another statement, nor on a connection that commits by itself: a transaction that is open
        after one of those is another thread's."""
        conn = self.conn
        return (
            conn.isolation_level is not None
            and not conn.in_transaction
            and _opens_a_transaction(sql)
            and getattr(conn, "autocommit", -1) == -1  # sqlite3.LEGACY_TRANSACTION_CONTROL: isolation_level decides
        )

    def _undo_implicit(self) -> None:
        """End the transaction a failed write (or its commit) left open; the caller has its error."""
        with contextlib.suppress(sqlite3.Error):
            if self.conn.in_transaction:
                self.conn.rollback()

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
        return cls(conn)

    def begin_tx(self) -> "_SqliteTxConnection":
        """Own the OWNED tx connection (§3). SQLite is single-connection, so the tx owns THE conn: every
        tx statement runs on it. tx-control (BEGIN / COMMIT / ROLLBACK) is issued THROUGH the seam by the
        combinator on THIS connection (Phase D / #95, middleware-visible) — the SAME single-conn
        BEGIN…COMMIT bracket the pre-seam path ran, byte-identical (same literal statements, same conn).

        SQLite has NO per-transaction isolation level; the Phase B contract loud-rejects an isolation
        request for SQLite BEFORE it reaches here (:func:`isolation_prelude`), so the combinator issues a
        bare BEGIN with no prelude on this path."""
        self._tx = tx = _SqliteTxConnection(self.conn, self)
        return tx

    def close(self) -> None:
        self.conn.close()


class _RolledBackConnection:
    """What stands for the connection from the moment SQLite rolled the runtime's transaction back until that one is
    released: a statement would be committed by itself, so it is refused."""

    __slots__ = ("conn", "_failure")

    isolation_level = None
    in_transaction = False

    def __init__(self, conn: "sqlite3.Connection", failure: BaseException) -> None:
        self.conn = conn
        self._failure = failure

    def execute(self, sql: str, params: Sequence[Any] = ()) -> "sqlite3.Cursor":
        raise TransactionRolledBackError(self._failure)

    def __getattr__(self, name: str) -> Any:
        return getattr(self.conn, name)


class _SqliteTxConnection(_SqliteStatements):
    """The OWNED tx handle over a stdlib ``sqlite3`` connection (single-conn; the tx owns THE conn).
    Both tx-body statements AND tx-control (BEGIN/COMMIT/ROLLBACK) run on THIS conn via :meth:`run`,
    routed THROUGH the seam by the combinator (Phase D / #95) — so a middleware observes them. This
    handle owns the conn (there is no pool to return to); it no longer issues tx-control itself."""

    __slots__ = ("_driver",)

    def __init__(self, conn: "sqlite3.Connection", driver: Optional[SqliteDriver] = None) -> None:
        self.conn = conn
        self._driver = driver

    def rolled_back_by(self, error: BaseException) -> bool:
        if self.conn.in_transaction:
            return False
        if self._driver is not None and not isinstance(self.conn, _RolledBackConnection):
            self.conn = self._driver.conn = _RolledBackConnection(self.conn, error)
        return True

    def release(self, destroy: bool) -> None:
        # SQLite is single-connection (the driver owns THE conn); there is no pool to return to and
        # the shared conn is never dropped mid-life.
        driver = self._driver
        if driver is not None:
            driver._tx = None
            if isinstance(self.conn, _RolledBackConnection):
                driver.conn = self.conn.conn


# ── Live PostgreSQL / MySQL drivers (WS7g #36; async/pooled #40) ────────────────
#
# The SAME synchronous `Driver` seam, now backed by a CONNECTION POOL over REAL psycopg (Postgres)
# / PyMySQL (MySQL) connections — proving the deferred live-DB execution axis (spec §10) AND turning
# the read plan's `concurrency` into REAL parallel DB I/O (#40). The Python bc `run_plan` dispatches
# the INDEPENDENT sibling relations of a plan stage on a `ThreadPoolExecutor` when
# `concurrency > 1` (bc#23); a single DB-API connection is NOT safe for concurrent use, so each
# `prepare().all()` CHECKS OUT ITS OWN pooled connection — distinct threads run on distinct
# connections in parallel. The runtime is UNCHANGED: it renders the dialect-tagged bundle
# (Postgres → `$N`, MySQL → `?`), binds params positionally, and calls `prepare(sql).all(...)` /
# `.run(...)`. Each live driver adapts the rendered placeholder text to its DB's native paramstyle
# (both DB-API drivers here use `%s`), and MySQL emulates the missing `RETURNING` at this seam
# (strip → execute → re-select the inserted PK) — the WS6 TS ScpDialect behavior-by-convention.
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
DEFAULT_POOL_SIZE = 16

# Bound EVERY acquire so an UNREACHABLE / non-responding DB fails in FINITE time instead of hanging.
# `acquire` has two sub-waits, each bounded to this budget: the factory's connect (`connect_timeout`,
# set in the pg/mysql factories) and the wait for a released connection when the pool is at capacity.
# 30s is the codebase default (the v1 pg/mysql drivers' `config.timeout || 30`) and the
# `connectTimeoutMillis` default of the connection config. Only Python hand-rolls its pool, so it supplies
# the bound the other runtimes take from their pool libraries.
DEFAULT_ACQUIRE_TIMEOUT_SECONDS = 30.0

# How long a released connection may sit unused in the pool before the pool closes it — the
# `idleTimeoutMillis` default of the connection config (and of the v1 pg/mysql drivers).
DEFAULT_IDLE_TIMEOUT_SECONDS = 10.0


class _ConnectionPool:
    """A minimal thread-safe, bounded pool of DB-API connections (dependency-free).

    Connections are opened lazily up to ``max_size``. ``acquire`` hands out the most recently released
    free connection, opens a new one below the ceiling, or waits — at most ``acquire_timeout`` seconds,
    without limit when it is ``None`` — for a release or a freed slot. ``release`` returns a connection; one left unused for
    ``idle_timeout`` seconds is closed by a timer (a daemon ``threading.Timer`` armed while free
    connections exist), so a quiet application does not hold server sessions open. This keeps the
    parallel-read seam dependency-free while giving each concurrent sibling its own connection.
    """

    __slots__ = ("_factory", "_max", "_free", "_opened", "_cond", "_closed", "_acquire_timeout", "_idle_timeout", "_reaper")

    def __init__(
        self,
        factory,
        max_size: int,
        acquire_timeout: Optional[float] = DEFAULT_ACQUIRE_TIMEOUT_SECONDS,
        idle_timeout: float = DEFAULT_IDLE_TIMEOUT_SECONDS,
    ) -> None:
        import threading as _threading

        self._factory = factory
        self._max = max_size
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

    def acquire(self) -> Any:
        import time as _time

        deadline = None if self._acquire_timeout is None else _time.monotonic() + self._acquire_timeout
        with self._cond:
            while True:
                if self._closed:
                    raise RuntimeError("scp connection pool: acquire after close (the pool has been closed)")
                if self._free:
                    return self._free.pop()[0]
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
        try:
            return self._factory()
        except BaseException:
            # The open FAILED — give the reserved slot back. Without this a failed connect permanently
            # consumes capacity, and once every slot is consumed each later acquire waits for a
            # connection that never comes.
            self._free_slots(1)
            raise

    def release(self, conn: Any) -> None:
        import time as _time

        with self._cond:
            if not self._closed:
                self._free.append((conn, _time.monotonic()))
                self._cond.notify()
                self._arm_reaper()
                return
        _close_quietly(conn)  # released after close(): nothing will hand it out again

    def discard(self, conn: Any) -> None:
        """Permanently drop a POISONED connection (a tx whose COMMIT/ROLLBACK itself raised): close it
        and free its slot so a fresh connection can be opened in its place — otherwise capacity would
        shrink by one per discard until the pool is exhausted."""
        _close_quietly(conn)
        self._free_slots(1)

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

    def _free_slots(self, n: int) -> None:
        with self._cond:
            self._opened = max(0, self._opened - n)
            self._cond.notify(n)  # a waiter may now open a connection in a freed slot

    def _arm_reaper(self) -> None:
        """(Under the lock.) Arm the idle timer for the oldest free connection, unless it is armed."""
        import threading as _threading
        import time as _time

        if self._reaper is not None or not self._free or self._closed:
            return
        delay = max(0.0, self._free[0][1] + self._idle_timeout - _time.monotonic())
        self._reaper = _threading.Timer(delay, self._reap)
        self._reaper.daemon = True
        self._reaper.start()

    def _reap(self) -> None:
        """Close every free connection that has been unused for ``idle_timeout``, then re-arm."""
        import time as _time

        with self._cond:
            self._reaper = None
            cutoff = _time.monotonic() - self._idle_timeout
            expired = [c for c, at in self._free if at <= cutoff]
            self._free = [(c, at) for c, at in self._free if at > cutoff]
            self._opened = max(0, self._opened - len(expired))
            self._cond.notify(len(expired))
            self._arm_reaper()
        for conn in expired:
            _close_quietly(conn)


def _close_quietly(conn: Any) -> None:
    try:
        conn.close()
    except Exception:
        pass


# The write's target table — the identifier after INSERT INTO / UPDATE / DELETE FROM.
_WRITE_TABLE_RE = re.compile(r"\b(?:INSERT\s+(?:IGNORE\s+)?INTO|UPDATE|DELETE\s+FROM)\s+([A-Za-z0-9_.\"`]+)", re.IGNORECASE)
# The INSERT column list `INSERT [IGNORE] INTO <t> (c1, c2, …)` — for extracting client-PK values.
_INSERT_COLS_RE = re.compile(r"\bINSERT\s+(?:IGNORE\s+)?INTO\s+[A-Za-z0-9_.\"`]+\s*\(([^)]*)\)", re.IGNORECASE)
# An updateMany's JOIN predicate (`ON u.k1 = <v.k1> AND u.k2 = <v.k2> SET …`), and one `AND`-joined
# conjunct of it (group 1 = its target-side key column).
_BATCH_JOIN_ON_RE = re.compile(r"\sON\s+(.*?)\s+SET\s", re.IGNORECASE | re.DOTALL)
_BATCH_JOIN_CONJ_RE = re.compile(r"^[A-Za-z0-9_]*\.?([A-Za-z0-9_]+)\s*=")
_AND_SPLIT_RE = re.compile(r"\s+AND\s+", re.IGNORECASE)
# The strip-before-execute PK hint the mysql bundle appends to a write…RETURNING (tx.ts mysqlPkHint):
#   ` /*scp:pk=col1,col2;ai=<autoIncCol|>[;conflict=cols[;action=ignore]]*/`
# STRIP and PARSE are separate patterns, as in the four sibling ports: the strip form must swallow the
# whole comment (`conflict=` included), while each field must stop at the next `;` so one field cannot
# leak into another.
_PK_HINT_RE = re.compile(r"\s*/\*scp:pk=[^*]*\*/", re.IGNORECASE)
_PK_HINT_PARSE_RE = re.compile(r"/\*scp:pk=([^;*]*);ai=([^;*]*)", re.IGNORECASE)
_CONFLICT_HINT_RE = re.compile(r";conflict=([^;*]*)", re.IGNORECASE)
_IGNORE_HINT_RE = re.compile(r";action=ignore[;*]", re.IGNORECASE)
# MySQL's duplicate-key error (ER_DUP_ENTRY): the conflict a ``duplicate_is_skip`` write skipped
# (mysql-returning.ts ``MYSQL_ER_DUP_ENTRY``).
_MYSQL_ER_DUP_ENTRY = 1062
# A `VALUES (?, …), (?, …)` list whose every value is a bare `?` (then the end of the write, or its ON
# DUPLICATE KEY UPDATE) — mysql-returning.ts ``valuesRows``.
_VALUES_ROWS_RE = re.compile(
    r"\)\s*VALUES\s*(\(\s*\?(?:\s*,\s*\?)*\s*\)(?:\s*,\s*\(\s*\?(?:\s*,\s*\?)*\s*\))*)\s*(?:ON\s+DUPLICATE\s+KEY\s+UPDATE\b|$)",
    re.IGNORECASE,
)


# One `u.<k> = <expr>` conjunct of an updateMany's ON, the read expression kept.
_BATCH_READ_CONJ_RE = re.compile(r"^[A-Za-z0-9_]*\.?([A-Za-z0-9_]+)\s*=\s*(.+)$", re.DOTALL)
_BATCH_SOURCE_ALIAS_RE = re.compile(r"^\s+(?:AS\s+)?([A-Za-z0-9_]+)", re.IGNORECASE)
_INSERT_SELECT_RE = re.compile(r"\)\s*SELECT\s+", re.IGNORECASE)


def _batch_reads(write_sql: str, insert_cols: List[str]) -> Optional[Tuple[str, Dict[str, str]]]:
    """How a BATCH write reads its rows out of its ONE JSON payload (mysql-returning.ts ``batchReads``):
    its ``JSON_TABLE(?, '$[*]' COLUMNS(…))`` source with the alias it gives it, verbatim, and the
    expression it reads each key-able column with — an updateMany's ``ON u.<k> = <expr>``, an INSERT's
    SELECT list by INSERT column position. The recovering SELECT reuses both as they are, so it compares
    every key EXACTLY as the write did: a COLUMNS declaration alone does not say how (a JSON column is
    read both as unquoted text and as a JSON value). ``None`` when the write reads no JSON_TABLE. A
    conjunct / select item that does not parse leaves its column out — the caller fails it closed."""
    lower = write_sql.lower()
    jt = lower.find("json_table(")
    if jt < 0:
        return None
    # The JSON_TABLE(…) call: its own parentheses at depth 0, skipping quoted paths.
    end, depth, quoted = -1, 0, False
    i = jt + len("json_table")
    while i < len(write_sql) and end < 0:
        ch = write_sql[i]
        if quoted:
            quoted = ch != "'"
        elif ch == "'":
            quoted = True
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                end = i
        i += 1
    alias = _BATCH_SOURCE_ALIAS_RE.match(write_sql[end + 1:]) if end >= 0 else None
    if alias is None:
        return None
    source = f"{write_sql[jt:end + 1]} AS {alias.group(1)}"
    reads: Dict[str, str] = {}
    if lower.startswith("update"):
        on = _BATCH_JOIN_ON_RE.search(write_sql)
        for conj in _AND_SPLIT_RE.split(on.group(1)) if on is not None else []:
            m = _BATCH_READ_CONJ_RE.match(conj.strip())
            if m is not None:
                reads[m.group(1)] = m.group(2).strip()
        return source, reads
    sel = _INSERT_SELECT_RE.search(write_sql)
    frm = lower.find(" from json_table(")
    if sel is not None and frm > sel.start():
        items = _split_top_level(write_sql[sel.end():frm])
        if len(items) == len(insert_cols):
            reads = dict(zip(insert_cols, items))
    return source, reads


def _split_top_level(items: str) -> List[str]:
    """Split a comma list on the commas at its own depth (outside parentheses and quotes); entries
    trimmed (mysql-returning.ts ``splitTopLevel``)."""
    out: List[str] = []
    depth, quoted, start = 0, False, 0
    for i, ch in enumerate(items):
        if quoted:
            quoted = ch != "'"
        elif ch == "'":
            quoted = True
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif ch == "," and depth == 0:
            out.append(items[start:i].strip())
            start = i + 1
    out.append(items[start:].strip())
    return out


def _values_rows(write_sql: str, ncols: int) -> Optional[int]:
    """How many rows a VALUES INSERT writes when EVERY value is a bare ``?`` (each tuple then binds its
    ``ncols`` params in column order, so row ``r``'s column ``c`` is param ``r * ncols + c``), else
    ``None``: a value that is an SQL expression (``NOW()``, a cast) moves every ``?`` after it, so no
    column's param position is known (mysql-returning.ts ``valuesRows``)."""
    m = _VALUES_ROWS_RE.search(write_sql)
    if m is None:
        return None
    tuples = re.findall(r"\([^)]*\)", m.group(1))
    return len(tuples) if all(t.count("?") == ncols for t in tuples) else None
# The OK/EOF packet's "a transaction is open" status bit (pymysql.constants.SERVER_STATUS.SERVER_STATUS_IN_TRANS).
_SERVER_STATUS_IN_TRANS = 1

# psycopg.pq.TransactionStatus.INERROR: a statement of the transaction failed.
_PG_TRANSACTION_INERROR = 3


class _MysqlReselect(NamedTuple):
    """A write→re-select plan (mysql-returning.ts ``MysqlReselect``): the stripped write, the
    recovering SELECT and its binds (each ``("lastId"|"highId"|"json"|"param", index)``), how many
    rows the write wrote (:func:`_written_row_count`; ``None`` ⇒ not countable), and whether the
    SELECT runs BEFORE the write (a DELETE's pre-image)."""

    write_sql: str
    select_sql: str
    binds: List[Tuple[str, int]]
    written: Optional[str]
    before: bool
    # A consistent read run BEFORE the write in the same transaction ("" ⇒ none): a bulk INSERT's
    # AUTO_INCREMENT ids are not consecutive, and anchoring the read view first hides the rows other
    # sessions insert meanwhile from the recovering SELECT (mysql-returning.ts ``anchorSql``).
    anchor_sql: str = ""
    # An UPDATE's lock-and-key step, run BEFORE the write ("" ⇒ none): ``SELECT <pk> … WHERE <where> …
    # FOR UPDATE`` names — and locks — exactly the rows the UPDATE is about to write (bound by
    # ``lock_binds``). Its rows are recovered by THOSE keys: ``select_sql`` is then the head
    # ``SELECT <cols> FROM <table> WHERE (<pk>) IN `` that :func:`_keyed_select_sql` completes.
    lock_sql: str = ""
    lock_binds: List[Tuple[str, int]] = []
    # The key columns ``lock_sql`` reads, in order (the declared PK).
    key_cols: List[str] = []
    # A single-row insert-or-ignore (mysql-returning.ts ``duplicateIsSkip``): ``write_sql`` is the PLAIN
    # INSERT — its no-op ``ON DUPLICATE KEY UPDATE c = c`` tail removed — so a conflict on ANY unique key
    # raises the duplicate-key error (_MYSQL_ER_DUP_ENTRY) instead of silently doing nothing. That error IS
    # the skipped conflict: MySQL rolls back only the statement, and the write returns ``[]``. No affected
    # count is read and no lock is taken, so it holds under every isolation level.
    duplicate_is_skip: bool = False


# What a SQL text holds that a `?` in it is not a placeholder of: an escape string (`E'…'`, where `\`
# escapes), a string, a quoted name (`"…"`, `` `…` ``), a line or block comment and a dollar-quoted string
# (`$tag$ … $tag$`). An opener that is never closed is an ordinary character.
_TEXT = (
    r"""(?<![\w$])[eE]'(?:[^'\\]|\\[\s\S]|'')*'|'[^']*'|"[^"]*"|`[^`]*`|--[^\n]*|/\*[\s\S]*?\*/"""
    r"""|(?<![\w$])\$((?:[A-Za-z_]\w*)?)\$[\s\S]*?\$\1\$"""
)
_TEXT_OR_PLACEHOLDER_RE = re.compile(_TEXT + r"|\?", re.ASCII)
# The same over the Postgres render output, whose placeholders are `$1`, `$2`, …
_TEXT_OR_NUMBERED_RE = re.compile(_TEXT + r"|(?<![\w$])\$(?P<numbered>\d+)", re.ASCII)


class _NumberedText(str):
    """A PostgreSQL statement whose placeholders do not come in the order 1, 2, 3 …, with each spelled by its number
    (`%(2)s`): it takes its values by number."""

    numbers: FrozenSet[int]

    def values(self, params: Sequence[Any]) -> Dict[str, Any]:
        """``params`` by number. A number that is missing or a value left over fails as PostgreSQL fails it, which
        psycopg would not see."""
        count = max(self.numbers)
        if 0 in self.numbers:
            raise _pg_error("42P02", "there is no parameter $0")
        for n in range(1, count + 1):
            if n not in self.numbers:
                raise _pg_error("42P18", f"could not determine data type of parameter ${n}")
        if len(params) != count:
            raise _pg_error("08P01", f"bind message supplies {len(params)} parameters, but the statement requires {count}")
        return {str(n): v for n, v in enumerate(params, 1)}


def _pg_error(sqlstate: str, message: str) -> Exception:
    import psycopg

    return psycopg.errors.lookup(sqlstate)(message)


@lru_cache(maxsize=STATEMENT_TEXT_CACHE)
def _dollar_to_pyformat(sql: str) -> str:
    """Postgres `$N` → DB-API `%s` (positional). Render numbers left-to-right 1..N, so replacing them in place
    preserves order; a statement the application wrote in another order is a :class:`_NumberedText`. A `$1` that is text
    stays. Literal `%` is doubled so psycopg/pymysql don't treat it as a format directive.
    """
    escaped = sql.replace("%", "%%")
    numbers = [int(m["numbered"]) for m in _TEXT_OR_NUMBERED_RE.finditer(escaped) if m["numbered"]]
    if numbers == list(range(1, len(numbers) + 1)):
        return _TEXT_OR_NUMBERED_RE.sub(lambda m: "%s" if m["numbered"] else m[0], escaped)
    text = _NumberedText(_TEXT_OR_NUMBERED_RE.sub(lambda m: f"%({int(m['numbered'])})s" if m["numbered"] else m[0], escaped))
    text.numbers = frozenset(numbers)
    return text


def placeholder_positions(sql: str) -> List[int]:
    """Where the placeholders of ``sql`` are, in order — the ONE reading of which ``?`` is a placeholder and
    which is text. Port of the TS ``replacePlaceholders``; ``conformance/vectors/placeholders.tsv`` holds
    what the runtimes agree on."""
    return [m.start() for m in _TEXT_OR_PLACEHOLDER_RE.finditer(sql) if m.group() == "?"]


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


@lru_cache(maxsize=STATEMENT_TEXT_CACHE)
def _qmark_to_pyformat(sql: str) -> str:
    """MySQL render keeps `?`; PyMySQL binds `%s`. Rewrite each PLACEHOLDER `?` to `%s` (literal `%`
    doubled). A `?` in a literal is TEXT — PyMySQL substitutes positionally over the whole
    text, so rewriting one would bind a value INSIDE the literal and shift every later value."""
    return rewrite_unquoted_placeholders(sql.replace("%", "%%"), lambda _n: "%s")


def _parse_pk_hint(hint_region: str):
    """Parse the ` /*scp:pk=col1,col2;ai=<col|>[;conflict=cols]*/` PK hint.

    Returns ``(pk_columns, auto_inc_or_empty)``. Absent hint → ``([], "")`` (legacy path).
    """
    hm = _PK_HINT_PARSE_RE.search(hint_region)
    if hm is None:
        return [], ""
    return [c.strip() for c in hm.group(1).split(",") if c.strip()], hm.group(2).strip()


def _parse_conflict_hint(hint_region: str):
    """The hint's ``;conflict=<cols>`` field (the upsert conflict target). Empty ⇒ not an upsert."""
    hm = _CONFLICT_HINT_RE.search(hint_region)
    if hm is None:
        return []
    return [c.strip() for c in hm.group(1).split(",") if c.strip()]


def _update_batch_keys(write_sql: str):
    """EVERY JOIN key column of an updateMany — the target-side column of each ``AND``-joined conjunct
    of ``ON u.k1 = <v.k1> AND u.k2 = <v.k2> SET …`` (json-batch.ts ``mysqlUpdateManyJson``). A composite
    key keyed on its first column alone names rows the write never touched. ``None`` ⇒ unparsable."""
    m = _BATCH_JOIN_ON_RE.search(write_sql)
    if m is None:
        return None
    keys = []
    for conj in _AND_SPLIT_RE.split(m.group(1)):
        km = _BATCH_JOIN_CONJ_RE.search(conj.strip())
        if km is None:
            return None
        keys.append(km.group(1))
    return keys


@lru_cache(maxsize=STATEMENT_TEXT_CACHE)
def _build_mysql_reselect(sql: str):
    """Derive the MySQL RETURNING recovery for ``sql``, or ``None`` when it declares no RETURNING.

    MySQL parses no RETURNING. A write that declares one is run STRIPPED and its written rows are
    recovered by a SELECT on the SAME connection, keyed on whatever identifies them:

      * create → the AUTO_INCREMENT range ``[LAST_INSERT_ID, +affected)``, or the client-supplied
        PK values pulled from the INSERT params by column position;
      * createMany → the AUTO_INCREMENT ids from LAST_INSERT_ID up that this transaction can see (a
        bulk INSERT's ids need not be consecutive), or the PK tuples read back out of the payload;
      * upsert / upsertMany → EVERY column of the CONFLICT key (MySQL does not report which row ON
        DUPLICATE KEY UPDATE touched, so the AUTO_INCREMENT range is wrong once a row was updated;
        one column of a composite key names other rows too);
      * insert-or-ignore (``;action=ignore``) → as create, and ONLY the rows it inserted (a conflict
        writes nothing, so it returns nothing);
      * updateMany → EVERY batch JOIN key column, re-bound from the SAME JSON payload;
      * update → the PK of every row its WHERE names, read and LOCKED (FOR UPDATE) before the write;
        the written rows re-selected by those keys after it (never by the WHERE re-evaluated);
      * delete → the write's OWN WHERE predicate, read and LOCKED (FOR UPDATE) BEFORE the write (afterwards
        there is nothing left to describe); the DELETE must remove exactly those rows (affected).

    Returns a :class:`_MysqlReselect`. Mirrors src/scp/makesql/mysql-returning.ts, rust ``build_mysql_reselect``,
    go ``buildMysqlReselect`` and php ``buildMysqlReselect`` — one derivation, five runtimes.

    Fail-closed: a RETURNING write whose key cannot be identified raises rather than silently
    returning no rows.
    """
    lower = sql.lower()
    ret_pos = lower.rfind(" returning ")
    if ret_pos < 0:
        return None
    hint_region = sql[ret_pos:]
    cols = _PK_HINT_RE.sub("", sql[ret_pos + len(" returning "):]).strip()
    pk_cols, auto_inc = _parse_pk_hint(hint_region)
    conflict = _parse_conflict_hint(hint_region)
    write_sql = _PK_HINT_RE.sub("", sql[:ret_pos]).strip()
    # An insert-or-ignore is spelled `ON DUPLICATE KEY UPDATE c = c` — it reads like an upsert, but it
    # writes NOTHING on a conflict. It runs as the plain INSERT instead, so the conflict it skips is a
    # duplicate-key error rather than a no-op that reports like an insert (duplicate_is_skip).
    odku = write_sql.lower().find(" on duplicate key update ")
    duplicate_is_skip = _IGNORE_HINT_RE.search(hint_region) is not None and odku >= 0
    if duplicate_is_skip:
        write_sql = write_sql[:odku].strip()
    wl = write_sql.lower()

    tm = _WRITE_TABLE_RE.search(write_sql)
    if tm is None:
        raise ValueError(f"scp write(mysql): cannot parse the target table of {write_sql!r}")
    table = tm.group(1)
    order_by = f" ORDER BY {', '.join(pk_cols)}" if pk_cols else ""
    is_batch = "json_table(" in wl
    cm = _INSERT_COLS_RE.search(write_sql)
    insert_cols = [c.strip() for c in cm.group(1).split(",")] if cm is not None else []

    def json_select(keys, what: str, written):
        # Recover a BATCH write's rows by reading its key TUPLES back out of the SAME JSON payload it
        # bound — every key column, never the first alone (a composite key's first column names other
        # rows too) — through the write's OWN JSON_TABLE source and the write's OWN read expression of
        # each key (_batch_reads), so each key compares EXACTLY as the write compared or wrote it. Any
        # other read can compare differently: a key the write reads as a JSON value (v.k) or as a BIGINT,
        # re-read as the JSON_UNQUOTE string, is compared with a BIGINT column as DOUBLE, which past 2^53
        # matches the neighbouring keys too. A key with no read expression in the write fails closed.
        batch = _batch_reads(write_sql, insert_cols)
        if batch is None:
            raise ValueError(f"scp write(mysql): cannot parse the JSON_TABLE source of {write_sql!r}")
        source, read_of = batch
        for k in keys:
            if k not in read_of:
                raise ValueError(
                    f"scp write(mysql): {what} column {k!r} has no read expression in {write_sql!r}, "
                    "so its rows cannot be matched the way it wrote them"
                )
        reads = ", ".join(read_of[k] for k in keys)
        return _MysqlReselect(write_sql, (
            f"SELECT {cols} FROM {table} WHERE ({', '.join(keys)}) IN (SELECT {reads} FROM {source}){order_by}"
        ), [("json", 0)], written, False)

    def keyed_by_insert_params(keys, what: str, written):
        # Recover a VALUES INSERT's rows by EVERY key column of EVERY row, each bound from its own param —
        # row r's column c (its INSERT column position) is param r * ncols + c (_values_rows). Keying a
        # multi-row INSERT by its first row alone would drop the rest.
        for k in keys:
            if k not in insert_cols:
                raise ValueError(f"scp write(mysql): {what} column {k!r} is not among the INSERT columns of {write_sql!r}")
        positions = [insert_cols.index(k) for k in keys]
        rows = _values_rows(write_sql, len(insert_cols))
        if rows is None:
            raise ValueError(
                f"scp write(mysql): the {what} of {write_sql!r} cannot be bound from its params — a VALUES value "
                "that is not a bare `?` moves the param of every column after it"
            )
        binds = [("param", r * len(insert_cols) + c) for r in range(rows) for c in positions]
        if rows == 1:
            where = " AND ".join(f"{k} = ?" for k in keys)
        else:
            tuple_ = "(" + ", ".join("?" for _ in keys) + ")"
            where = f"({', '.join(keys)}) IN ({', '.join(tuple_ for _ in range(rows))})"
        return _MysqlReselect(write_sql, f"SELECT {cols} FROM {table} WHERE {where}{order_by}", binds, written, False)

    upsert = "on duplicate key update" in wl
    if duplicate_is_skip and is_batch:
        raise ValueError(f"scp write(mysql): a batch insert-or-ignore…RETURNING is an INSERT IGNORE, not an ON DUPLICATE KEY UPDATE ({write_sql!r})")

    # upsert / upsertMany — by EVERY column of the CONFLICT key.
    if wl.startswith("insert") and upsert:
        if not conflict:
            raise ValueError(f"scp write(mysql): an upsert…RETURNING needs its conflict key in the pk hint ({write_sql!r})")
        return json_select(conflict, "conflict key", None) if is_batch else keyed_by_insert_params(conflict, "conflict key", None)

    # create / createMany / insert-or-ignore — by the AUTO_INCREMENT range, or by the client-supplied PK
    # values. Recovered only when it wrote a row, and only as many rows as it wrote (_written_row_count).
    if wl.startswith("insert"):
        if auto_inc and pk_cols == [auto_inc] and is_batch:
            # createMany (a bulk INSERT…SELECT): its ids start at LAST_INSERT_ID but need not be
            # consecutive, so the bare range would name other sessions' rows and miss our own. Every id
            # it allocated is ≥ LAST_INSERT_ID; the anchored read view hides other sessions' rows; the
            # count check fails the rest closed.
            return _MysqlReselect(
                write_sql, f"SELECT {cols} FROM {table} WHERE {auto_inc} >= ?{order_by}",
                [("lastId", 0)], "affected", False, f"SELECT 1 FROM {table} LIMIT 1",
            )
        if auto_inc and pk_cols == [auto_inc]:
            # A single-row / multi-VALUES INSERT reserves its ids up front, so they ARE consecutive.
            return _MysqlReselect(
                write_sql, f"SELECT {cols} FROM {table} WHERE {auto_inc} >= ? AND {auto_inc} < ?{order_by}",
                [("lastId", 0), ("highId", 0)], "affected", False, duplicate_is_skip=duplicate_is_skip,
            )
        if not pk_cols:
            raise ValueError(
                f"scp write(mysql): an INSERT…RETURNING carries no pk hint, so its written rows cannot be "
                f"identified ({write_sql!r}). The producer must pass the model's declared primary key."
            )
        # createMany with a CLIENT-supplied key: the statement binds ONE JSON payload, not one param
        # per key, so the key tuples are read back out of that SAME payload (as upsertMany does). A batch
        # `INSERT IGNORE` reads back pre-existing rows too, so its count check fails it closed.
        if is_batch:
            return json_select(pk_cols, "PK", "affected")
        return keyed_by_insert_params(pk_cols, "PK", "affected")._replace(duplicate_is_skip=duplicate_is_skip)

    # updateMany — by EVERY batch JOIN key column, re-selected from the SAME JSON payload the write bound.
    if wl.startswith("update") and is_batch:
        keys = _update_batch_keys(write_sql)
        if keys is None:
            raise ValueError(f"scp write(mysql): cannot parse the batch JOIN key of {write_sql!r}")
        return json_select(keys, "JOIN key", None)

    # update / delete — by the write's OWN WHERE predicate. Index off `wl` (the STRIPPED write's
    # lowercase), not the original sql: `write_sql` is hint-removed and trimmed, so only `wl`'s
    # offsets line up with the slices below.
    where_pos = wl.rfind(" where ")
    if where_pos < 0:
        raise ValueError(f"scp write(mysql): a write…RETURNING needs a WHERE to recover its rows ({write_sql!r})")
    where_sql = write_sql[where_pos + len(" where "):].strip()
    binds = [("param", n) for n, at in enumerate(placeholder_positions(write_sql)) if at > where_pos]
    # The DELETE: its pre-image is a LOCKING read — it reads the latest committed rows (not an older
    # snapshot) and holds them, so no other session can remove them first — and the DELETE must remove
    # exactly those rows: its affected count is checked against the pre-image ("affected").
    if wl.startswith("delete"):
        return _MysqlReselect(write_sql, f"SELECT {cols} FROM {table} WHERE {where_sql}{order_by} FOR UPDATE", binds, "affected", True)
    # The UPDATE: lock the rows its WHERE names and read their keys BEFORE the write, then recover the
    # written rows (carrying their new values) by those keys — never by the WHERE re-evaluated after it.
    if not pk_cols:
        raise ValueError(
            f"scp write(mysql): an UPDATE…RETURNING carries no pk hint, so the rows it writes cannot be keyed "
            f"({write_sql!r}). The producer must pass the model's declared primary key."
        )
    return _MysqlReselect(
        write_sql, f"SELECT {cols} FROM {table} WHERE ({', '.join(pk_cols)}) IN ", [], None, False,
        lock_sql=f"SELECT {', '.join(pk_cols)} FROM {table} WHERE {where_sql}{order_by} FOR UPDATE",
        lock_binds=binds, key_cols=pk_cols,
    )


def _keyed_select_sql(rs: _MysqlReselect, rows: int) -> str:
    """An UPDATE's ``select_sql`` completed for ``rows`` locked keys (mysql-returning.ts
    ``keyedSelectSql``): one ``(?, …)`` tuple per row, ordered by the declared PK."""
    tuple_ = "(" + ", ".join("?" for _ in rs.key_cols) + ")"
    return f"{rs.select_sql}({', '.join(tuple_ for _ in range(rows))}) ORDER BY {', '.join(rs.key_cols)}"


def _written_row_count(written: Optional[str], affected: int) -> Optional[int]:
    """How many rows the write wrote, from its own result (mysql-returning.ts ``writtenRowCount``);
    ``None`` ⇒ not countable. ``affected`` — the affected count (a plain INSERT / INSERT IGNORE never
    updates a row, so CLIENT_FOUND_ROWS cannot change it)."""
    return None if written is None else affected


def _check_recovered(rows, written: Optional[int], write_sql: str):
    """Fail closed when the recovered row count differs from the count the write wrote: the SELECT then
    named rows the write did not write (or missed ones it did)."""
    if written is not None and len(rows) != written:
        raise ValueError(
            f"scp write(mysql): the write wrote {written} row(s) but its RETURNING recovery found {len(rows)} — "
            f"refusing to return rows it cannot attribute to this write ({write_sql!r})"
        )
    return rows


def _bind_reselect(binds, params, last_id, affected):
    """Bind the recovering SELECT's ``?``s against the write's params + the write's own result."""
    out = []
    for kind, index in binds:
        if kind == "lastId":
            out.append(last_id)
        elif kind == "highId":
            # A write that wrote no row is never re-selected (_written_row_count 0 ⇒ []), so affected ≥ 1.
            out.append(last_id + affected)
        elif kind == "json":
            out.append(params[0] if params else None)
        else:
            out.append(params[index] if index < len(params) else None)
    return out


# ── Per-connection execution primitives (shared by the pooled read/write path + the owned tx) ──
#
# These run one statement on a GIVEN DB-API connection — the SAME row-exec, MySQL-RETURNING-emulation,
# and cell-scalar logic whether the connection is a freshly-acquired pooled one (non-tx read/write) or
# the tx's OWNED connection.


def _scalar(v: Any) -> Any:
    """Coerce a driver cell to a canonical bc scalar (int/float/bool/str/None) WITHOUT losing its value.

    psycopg maps a PG ``uuid`` column to a Python ``uuid.UUID`` and other rich types (Decimal,
    date/datetime) to their own classes. The conformance row encoding — and the cross-language
    reference — are JSON scalars, so a non-native cell is stringified to its canonical text form,
    exactly as SQLite/MySQL return a uuid-as-text or the Rust PG driver falls back to ``String``.
    Native scalars pass through unchanged (bool before int, since ``bool`` is an ``int`` subclass).

    The mapping is INJECTIVE: two different DB values never become one runtime value, because a cell is
    a relation key (read off the parents, matched to the children) and a write key as often as it is a payload (#363).

      - ``Decimal`` (every NUMERIC/DECIMAL column and numeric aggregate): its exact decimal text — the
        DECIMAL/NUMERIC ``string`` outType (``src/scp/coltype.ts``). Never through ``float``:
        9007199254740993 rounds to …992 there.
      - ``bytes``: decoded STRICTLY, so an invalid UTF-8 cell fails closed (``UnicodeDecodeError``)
        instead of collapsing onto another value through U+FFFD — as the Rust readers' ``String``
        decode fails on it.
      - ``list`` (a PostgreSQL array): the list of its canonical elements.
      - ``dict`` (a JSON object psycopg parsed): its JSON text.

    A connection the runtime opened hands decimal / date-time / JSON cells over as the server's text
    (:func:`_connect_postgres` / :func:`_connect_mysql`), so those classes only come from a connection
    opened elsewhere.
    """
    if v is None or isinstance(v, (bool, int, float, str)):
        return v
    from decimal import Decimal

    if isinstance(v, Decimal):
        return format(v, "f")
    if isinstance(v, (bytes, bytearray)):
        return bytes(v).decode("utf-8")
    if isinstance(v, list):
        return [_scalar(e) for e in v]
    if isinstance(v, dict):
        return json.dumps(v, ensure_ascii=False)
    return str(v)


def _canonical_rows(names: Sequence[str], rows: Sequence[Sequence[Any]]) -> List[Dict[str, Any]]:
    return [{c: _scalar(x) for c, x in zip(names, r)} for r in rows]


def _conn_all(conn: Any, sql: str, params: Sequence[Any], xform, emulate_returning: bool) -> List[Dict[str, Any]]:
    """:func:`_conn_fetch` with the rows as canonical dicts."""
    names: List[str] = []
    rows = _conn_fetch(conn, sql, params, xform, emulate_returning, names)
    return _canonical_rows(names, rows)


def _conn_fetch(
    conn: Any, sql: str, params: Sequence[Any], xform, emulate_returning: bool, names: Optional[List[str]] = None
) -> Sequence[Tuple[Any, ...]]:
    """Run a SELECT/RETURNING statement on ``conn`` (with MySQL RETURNING emulation when configured) and
    return its rows as the driver's tuples; ``names``, when given, receives the column names.

    MySQL parses no RETURNING, so a write that declares one runs STRIPPED and its written rows are
    recovered by the SELECT :func:`_build_mysql_reselect` derives — the id range, the conflict key,
    the batch JSON key or the write's own WHERE, keyed off the strip-before-execute PK hint. The
    recovery runs on THIS connection, so inside a transaction it sees the uncommitted rows; a
    DELETE's pre-image SELECT runs BEFORE the write, since afterwards there is nothing left to
    describe. The steps run ATOMICALLY (:func:`_atomically`). This is the ONE python reselect path,
    mirroring the four sibling runtimes.
    """
    if emulate_returning:
        rs = _build_mysql_reselect(sql)
        if rs is not None:
            return _atomically(conn, lambda: _conn_returning(conn, rs, params, xform, names))
    text = xform(sql)
    return _conn_select(conn, text, params if type(text) is str else text.values(params), names)


def _atomically(conn: Any, steps):
    """Run the RETURNING emulation's steps as ONE unit: inside the connection's open transaction, or in
    their own BEGIN … COMMIT (ROLLBACK when a step — the fail-closed recovery included — fails, so its
    write does not survive; the step's own failure is raised). A connection whose COMMIT or ROLLBACK failed
    is closed: its transaction may still be open, and the pool must not hand it out again.
    Whether a transaction is open is the SERVER's answer: PyMySQL keeps the
    status flags of the last OK/EOF packet in ``server_status``, whoever issued the BEGIN."""
    if conn.server_status & _SERVER_STATUS_IN_TRANS:
        return steps()
    cur = conn.cursor()
    try:
        cur.execute("BEGIN")
        try:
            result = steps()
        except BaseException:
            try:
                cur.execute("ROLLBACK")
            except Exception:
                _close_quietly(conn)
            raise
        try:
            cur.execute("COMMIT")
        except BaseException:
            _close_quietly(conn)
            raise
        return result
    finally:
        cur.close()


def _conn_returning(
    conn: Any, rs: _MysqlReselect, params: Sequence[Any], xform, names: Optional[List[str]]
) -> Sequence[Tuple[Any, ...]]:
    """One RETURNING emulation's steps on ``conn`` (the caller makes them atomic)."""
    if rs.before:
        rows = _conn_select(conn, xform(rs.select_sql), _bind_reselect(rs.binds, params, 0, 0), names)
        cur = conn.cursor()
        try:
            cur.execute(xform(rs.write_sql), params)
            affected = cur.rowcount
        finally:
            cur.close()
        # The DELETE must have removed exactly the locked pre-image.
        return _check_recovered(rows, _written_row_count(rs.written, affected), rs.write_sql)
    if rs.lock_sql:
        # UPDATE…RETURNING: recover the written rows by the keys locked BEFORE the write (never by the
        # WHERE re-evaluated after it).
        keys = _conn_select(conn, xform(rs.lock_sql), _bind_reselect(rs.lock_binds, params, 0, 0))
        cur = conn.cursor()
        try:
            cur.execute(xform(rs.write_sql), params)
        finally:
            cur.close()
        if not keys:
            return []
        key_values = [cell for key in keys for cell in key]
        rows = _conn_select(conn, xform(_keyed_select_sql(rs, len(keys))), key_values, names)
        return _check_recovered(rows, len(keys), rs.write_sql)
    if rs.anchor_sql:
        _conn_select(conn, rs.anchor_sql, [])
    cur = conn.cursor()
    try:
        try:
            cur.execute(xform(rs.write_sql), params)
        except Exception as e:
            # An insert-or-ignore's duplicate key: the conflict it skips — it wrote nothing (only the
            # statement rolled back). PyMySQL raises it as an IntegrityError whose args[0] is the error number.
            if rs.duplicate_is_skip and e.args and e.args[0] == _MYSQL_ER_DUP_ENTRY:
                return []
            raise
        last_id = cur.lastrowid or 0
        affected = cur.rowcount
    finally:
        cur.close()
    # A write that wrote no row (an INSERT IGNORE that hit a conflict) returns nothing.
    written = _written_row_count(rs.written, affected)
    if written == 0:
        return []
    rows = _conn_select(conn, xform(rs.select_sql), _bind_reselect(rs.binds, params, last_id, affected), names)
    return _check_recovered(rows, written, rs.write_sql)


def _conn_select(
    conn: Any, sql: str, params: Sequence[Any], names: Optional[List[str]] = None
) -> Sequence[Tuple[Any, ...]]:
    """Run one already-transformed row-returning statement on ``conn`` and return its rows."""
    cur = conn.cursor()
    try:
        cur.execute(sql, params)
        rows = cur.fetchall()
        if names is not None and cur.description is not None:
            names.extend([d[0] for d in cur.description])
        return rows
    finally:
        cur.close()


def _conn_run(conn: Any, sql: str, params: Sequence[Any], xform) -> RunInfo:
    """Run a non-returning write on ``conn`` and report the affected summary."""
    cur = conn.cursor()
    try:
        text = xform(sql)
        cur.execute(text, params if type(text) is str else text.values(params))
        changes = cur.rowcount if cur.rowcount is not None and cur.rowcount >= 0 else 0
        last = cur.lastrowid if getattr(cur, "lastrowid", None) is not None else 0
        return RunInfo(changes, last)
    finally:
        cur.close()


class _PooledTxConnection(_Statements):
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

    def fetch(
        self, sql: str, params: Sequence[Any], columns: Optional[Sequence[str]] = None, names: Optional[List[str]] = None
    ) -> Sequence[Tuple[Any, ...]]:
        return _conn_fetch(self._conn, sql, params, self._xform, self._emulate_returning, names)

    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        # Serves BOTH tx-body writes AND tx-control (BEGIN/COMMIT/ROLLBACK/SET). tx-control carries no
        # params, so `xform` is a no-op on it. A failure propagates so the combinator releases with
        # destroy=True (a raised COMMIT/BEGIN leaves the connection in an unknown state — it must not
        # re-enter the pool).
        return _conn_run(self._conn, sql, params, self._xform)

    def rolled_back_by(self, error: BaseException) -> bool:
        number = error_number(error)
        if number == 1205:  # ER_LOCK_WAIT_TIMEOUT: the server's setting says whether only the statement is undone
            try:
                return _conn_select(self._conn, "SELECT @@innodb_rollback_on_timeout", [])[0][0] == 1
            except Exception:
                return False  # the connection is gone: it runs nothing more
        return number == 1213  # ER_LOCK_DEADLOCK

    def aborted(self) -> bool:
        pg = getattr(self._conn, "pgconn", None)
        return pg is not None and pg.transaction_status == _PG_TRANSACTION_INERROR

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


class _PooledDriver(_Statements):
    """Shared pooled live-driver base (Postgres / MySQL) — the parallel-read + per-execution-owned-tx
    seam (Phase A / #78). NO driver-global tx slot: a transaction owns its connection via
    :class:`_PooledTxConnection` (acquired by :meth:`begin_tx`), so concurrent transactions are
    isolated."""

    __slots__ = ("_pool", "_xform", "_emulate_returning")

    def __init__(self, pool: _ConnectionPool, xform, emulate_returning: bool) -> None:
        self._pool = pool
        self._xform = xform
        self._emulate_returning = emulate_returning

    def _with_conn(self, op):
        """Run ``op(conn)`` on a freshly checked-out pooled connection (the non-tx read/write path)."""
        conn = self._pool.acquire()
        try:
            result = op(conn)
        except BaseException as error:
            # The pool's connections are autocommit, so a SQL error (constraint violation, syntax error,
            # statement_timeout) leaves the session usable: return it. DISCARD only a connection error
            # (dropped mid-statement, or closed by the runtime because its transaction could not be ended)
            # or a non-Exception interruption (KeyboardInterrupt etc. can land
            # mid-statement), whose state is unknown. #330 defect 1.
            if is_connection_error(error) or not isinstance(error, Exception) or getattr(conn, "open", True) is False:
                self._pool.discard(conn)
            else:
                self._pool.release(conn)
            raise
        self._pool.release(conn)
        return result

    def exec_ddl(self, statements: Sequence[str]) -> None:
        def run_all(conn):
            cur = conn.cursor()
            try:
                for stmt in statements:
                    cur.execute(stmt)
            finally:
                cur.close()

        self._with_conn(run_all)

    def fetch(
        self, sql: str, params: Sequence[Any], columns: Optional[Sequence[str]] = None, names: Optional[List[str]] = None
    ) -> Sequence[Tuple[Any, ...]]:
        """Each statement checks out its own pooled connection, so concurrent siblings run in parallel."""
        return self._with_conn(lambda conn: _conn_fetch(conn, sql, params, self._xform, self._emulate_returning, names))

    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        return self._with_conn(lambda conn: _conn_run(conn, sql, params, self._xform))

    def begin_tx(self) -> _PooledTxConnection:
        """Acquire + OWN one :class:`_PooledTxConnection` for a transaction (§3): ONE pooled connection,
        held for the tx's whole duration. Concurrent ``begin_tx`` calls (distinct threads) acquire
        DISTINCT connections ⇒ isolated — the concurrent-tx fix. tx-control (the isolation SET / BEGIN /
        COMMIT / ROLLBACK) is issued THROUGH the seam by the combinator on this pinned connection
        (Phase D / #95, middleware-visible), NOT here — so this method just acquires the owned conn."""
        return _PooledTxConnection(self._pool, self._xform, self._emulate_returning)

    def close(self) -> None:
        self._pool.close()


# PostgreSQL types psycopg would build Python objects for. The runtime reads them as the server's text: the
# column type's contract value is that text (``src/scp/coltype.ts``), and a Python object cannot hold every
# value of the type (``infinity``, a BC date, ``24:00:00``) nor give its text back.
_PG_TEXT_TYPES = (
    "numeric", "date", "time", "timetz", "timestamp", "timestamptz", "interval", "json", "jsonb", "uuid",
)


@lru_cache(maxsize=None)
def _pg_adapters() -> Any:
    """The psycopg adapters of every connection the runtime opens."""
    from psycopg import adapters
    from psycopg.adapt import AdaptersMap
    from psycopg.types.numeric import FloatDumper
    from psycopg.types.string import TextLoader

    class UntypedFloatDumper(FloatDumper):
        """A float parameter without a declared type, so the server reads it as the type it is compared with
        or written to: as a ``float8``, 1.1 equals no ``real`` cell. An integral value is written without
        its ``.0``, which an integer column does not accept."""

        oid = 0

        def dump(self, obj: float) -> Any:
            text = super().dump(obj)
            return text[:-2] if text is not None and text.endswith(b".0") else text

    own = AdaptersMap(adapters)
    for name in _PG_TEXT_TYPES:
        own.register_loader(name, TextLoader)
    own.register_dumper(float, UntypedFloatDumper)
    return own


def _connect_postgres(**kwargs: Any) -> Any:
    """Open one psycopg connection of the runtime: autocommit (the literal BEGIN…COMMIT bracket a REAL
    transaction), its cells and parameters adapted by :func:`_pg_adapters`."""
    import psycopg  # imported lazily so SQLite needs no driver installed

    return psycopg.connect(autocommit=True, context=_pg_adapters(), **kwargs)


@lru_cache(maxsize=None)
def _mysql_conversions() -> Any:
    """PyMySQL's conversions without the decoders that turn a DECIMAL or a date/time cell into a Python
    object: the cell stays the server's text, as :data:`_PG_TEXT_TYPES`."""
    from pymysql.constants import FIELD_TYPE
    from pymysql.converters import conversions

    text = {
        FIELD_TYPE.DECIMAL, FIELD_TYPE.NEWDECIMAL,
        FIELD_TYPE.DATE, FIELD_TYPE.TIME, FIELD_TYPE.DATETIME, FIELD_TYPE.TIMESTAMP,
    }
    return {key: convert for key, convert in conversions.items() if key not in text}


def _connect_mysql(**kwargs: Any) -> Any:
    """Open one PyMySQL connection of the runtime: autocommit, cells read by :func:`_mysql_conversions`, and
    an affected count that is the rows the WHERE matched (FOUND_ROWS), as PostgreSQL and SQLite count."""
    import pymysql
    from pymysql.constants import CLIENT

    return pymysql.connect(autocommit=True, conv=_mysql_conversions(), client_flag=CLIENT.FOUND_ROWS, **kwargs)


class PostgresDriver(_PooledDriver):
    """A live Postgres driver (psycopg 3, POOLED) implementing the :class:`Driver` seam.

    Renders a `postgres`-tagged bundle → `$N`; rewrites `$N`→`%s` for psycopg. A bounded pool of
    autocommit connections lets independent sibling relations run concurrently on distinct
    connections; the write-tx pins one connection for its BEGIN…COMMIT span.
    """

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
    ) -> "PostgresDriver":
        def factory():
            # connect_timeout bounds the TCP connect so an unreachable/non-responding host fails in
            # finite time (psycopg has NO default connect timeout — a blackhole host would block the
            # acquire forever, #225). Matches the v1 driver's 30s default and the other runtimes.
            return _connect_postgres(
                host=host, port=port, user=user, password=password, dbname=dbname,
                connect_timeout=int(DEFAULT_ACQUIRE_TIMEOUT_SECONDS),
            )

        pool = _ConnectionPool(factory, pool_size)
        return cls(pool, _dollar_to_pyformat, emulate_returning=False)


class MysqlDriver(_PooledDriver):
    """A live MySQL driver (PyMySQL, POOLED) implementing the :class:`Driver` seam.

    Renders a `mysql`-tagged bundle → `?`; rewrites `?`→`%s` for PyMySQL. MySQL 8.0 has NO
    `RETURNING`, so an INSERT…RETURNING is emulated at this seam (strip → INSERT → re-select the
    AUTO_INCREMENT PK's columns) — the WS6 TS ScpDialect behavior-by-convention. A bounded pool of
    autocommit connections gives concurrent siblings distinct connections; the write-tx pins one.
    """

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
    ) -> "MysqlDriver":
        def factory():
            # connect_timeout bounds the TCP connect so an unreachable host fails in finite time (#225).
            # PyMySQL defaults this to 10s; pin it to the shared budget so both live drivers agree.
            return _connect_mysql(
                host=host, port=port, user=user, password=password, database=dbname,
                connect_timeout=int(DEFAULT_ACQUIRE_TIMEOUT_SECONDS),
            )

        pool = _ConnectionPool(factory, pool_size)
        return cls(pool, _qmark_to_pyformat, emulate_returning=True)


_RUNTIME_DRIVERS = (SqliteDriver, PostgresDriver, MysqlDriver, _PooledDriver)


def is_runtime_driver(driver: Any) -> bool:
    """Is ``driver`` one of the runtime's own classes, so a statement can take :meth:`_Statements.fetch`? A
    caller's driver — a subclass that overrides ``prepare`` included — is driven through ``prepare``."""
    return type(driver) in _RUNTIME_DRIVERS
