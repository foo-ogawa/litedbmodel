"""litedbmodel v2 SCP — the **connection routing + config contract** (Phase C / #90, python).

The Python port of the TS **API REFERENCE** ``src/scp/connection-routing.ts`` (#87), mirroring the
rust port (#88) / go port (#89) / php port (#91). It builds ON the Phase A
:class:`litedbmodel_runtime.exec_context.ExecutionContext` seam and the Phase A/B owned-connection
transaction runtime; it does NOT re-implement the seam — it supplies the pieces
:meth:`litedbmodel_runtime.exec_context.ExecutionContext.connection_for` uses to complete its
resolution (steps 2-4).

## The ``connection_for(intent)`` resolution order (design §3, v1 ``DBModel.ts:313`` parity)

A statement's connection is resolved in THIS priority (first match wins):

  1. **active tx connection** — inside a transaction, the tx-owned connection — a statement naming a
     DIFFERENT database than the tx opened on is REJECTED there rather than routed (Phase A;
     resolved by :class:`ExecutionContext` BEFORE the routing steps, since only it holds the pin).
  2. **writer scope** — inside a :func:`with_writer` of the database, and after the request scope used the
     database's writer (to the end of the scope), a READ goes to the WRITER pool (Phase C — here).
  3. **read=reader / write=writer** — otherwise a read → the reader pool, a write → the writer pool
     (reader/writer separation; single-pool config ⇒ reader IS writer, Phase C).
  4. **named-DB routing** — the target pool is selected by ``intent.db`` (the connection NAME) against
     the :class:`ConnectionRegistry`; absent ⇒ the DEFAULT connection. Named-DB selection happens
     FIRST (it picks WHICH connection's reader/writer split steps 2-3 then apply to).

## The python model — synchronous DB-API pools, ONE Connection seam

The TS reference is async (``AsyncConnectionPool.acquire()`` returns a Promise) because pg/mysql2 are
async. Python's DB-API is synchronous, so a routing :class:`ConnectionPool` is the SYNCHRONOUS
acquire/release pair — exactly the shape of the Phase A :class:`litedbmodel_runtime.driver._ConnectionPool`
(``acquire()`` → a raw DB-API connection, ``release(conn)`` / ``discard(conn)``). A routed statement
runs on ONE pooled connection per statement (acquire-run-release), byte-identical to the non-tx
``_PooledDriver._with_conn`` path. There is ONE :class:`Connection` seam (no sync/async bifurcation),
matching ``exec_context.py``.

## Backward-compat (the hard constraint)

Single DB, reader IS writer (one pool), empty config, unnamed connection ⇒ BYTE-IDENTICAL to the
Phase A/B single-pool behavior. The existing ``context_for_driver(driver)`` path (no routing config)
is UNTOUCHED — routing is only consulted when an :class:`ExecutionContext` is built with a
:class:`RoutingConfig` (via :func:`build_routing_config`). A registry built from ONE pool routes every
intent to that ONE pool; the writer scope only ever diverts to a pool that is the SAME object — so
nothing observable changes.
"""

from __future__ import annotations

import contextvars
import re
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from . import sqlite_limit
from .driver import (
    DEFAULT_ACQUIRE_TIMEOUT_SECONDS,
    DEFAULT_IDLE_TIMEOUT_SECONDS,
    given_tx,
    RunInfo,
    TxConnection,
    _conn_all,
    _conn_run,
    connect_mysql,
    _ConnectionPool,
    current_connection_scope,
    ambient_connection_scope,
    require_connection_scope,
    _dollar_to_pyformat,
    _mysql_connection_kwargs,
    MysqlOptions,
    mysql_security_kwargs,
    PostgresOptions,
    postgres_security_kwargs,
    _PooledDriver,
    _PooledTxConnection,
    _ReadSpec,
    _qmark_to_pyformat,
)
from .exec_context import Connection, Rows, StatementIntent
from .tx_options import is_connection_error


# ── The runtime config (C3) — mirrors v1 DBConfig/DBConfigOptions ──────────────


# @implements CONF-1
_DEFAULT_DRIVER = "postgres"
# @implements TX-6
_DEFAULT_QUERY_TIMEOUT = 0
# @implements CONF-8
_DEFAULT_KEEP_ALIVE = False
# @implements CONF-8
_DEFAULT_KEEP_ALIVE_INITIAL_DELAY_MS = 10000
# @implements CONF-8
_DEFAULT_MIN_POOL = 0
# @implements CONF-8
_DEFAULT_MAX_POOL = 10
# @implements CONF-8
_DEFAULT_CONNECT_TIMEOUT_MS = int(DEFAULT_ACQUIRE_TIMEOUT_SECONDS * 1000)
# @implements CONF-11
_DEFAULT_IDLE_TIMEOUT_MS = int(DEFAULT_IDLE_TIMEOUT_SECONDS * 1000)


# @implements CONF-1, CONF-8, CONF-2
class ConnectionConfig:
    """Per-connection database config (C3) — the knobs a pool is built with. Mirrors the TS
    ``ConnectionConfig`` (v1 ``DBConfig``/``DBHandler``): connection target + pool sizing +
    per-statement/keepalive/session knobs. Every field is optional with a documented default; the
    field names + defaults MATCH the other ports EXACTLY. This is a DATA contract — it describes how to
    BUILD a pool; the actual psycopg / PyMySQL pool construction lives in the pool factories
    (:func:`pg_pool_factory` / :func:`mysql_pool_factory`), which read these fields.

    Fields:
      - ``driver``: ``'postgres'`` | ``'mysql'`` | ``'sqlite'`` (@default ``'postgres'``).
      - ``host`` / ``port`` / ``database`` / ``user`` / ``password``: connection target.
      - ``query_timeout``: per-statement timeout in MILLISECONDS → a session ``statement_timeout`` (PG)
        / ``max_execution_time`` (MySQL) so a runaway query is aborted by the SERVER. ``0``/absent ⇒
        no timeout (@default 0). NB the v2 contract is server-side ms so it fires uniformly across
        drivers (v1's ``queryTimeout`` was pg-client seconds).
      - ``keep_alive``: enable TCP keepalive on pooled connections (@default False).
      - ``keep_alive_initial_delay_millis``: ms before the first keepalive probe (@default 10000).
      - ``min_pool``: minimum pooled connections kept warm (@default 0).
      - ``max_pool``: maximum pooled connections (@default 10).
      - ``connect_timeout_millis``: upper bound in ms on getting a connection — opening a new one, and
        waiting for a free one when the pool is at ``max_pool``. ``0`` ⇒ no limit (@default 30000).
      - ``idle_timeout_millis``: ms an unused pooled connection stays open before it is closed
        (@default 10000).
      - ``search_path``: PG ``search_path`` set on each pooled connection at checkout (schema routing).
      - ``mysql``: the MySQL-only TLS and public key settings (:class:`~litedbmodel_runtime.driver.MysqlOptions`);
        on another driver, :func:`resolve_connection_config` fails.
      - ``charset``: MySQL connection charset (passed to ``pymysql.connect``, so PyMySQL escapes and
        encodes bound values in the same charset the server parses them in) / PG ``client_encoding``
        set on each pooled connection.
    """

    __slots__ = (
        "driver",
        "host",
        "port",
        "database",
        "user",
        "password",
        "query_timeout",
        "keep_alive",
        "keep_alive_initial_delay_millis",
        "min_pool",
        "max_pool",
        "connect_timeout_millis",
        "idle_timeout_millis",
        "search_path",
        "charset",
        "mysql",
        "postgres",
    )

    # @implements CONF-1, CONF-8, CONF-2
    def __init__(
        self,
        driver: Optional[str] = None,
        host: Optional[str] = None,
        port: Optional[int] = None,
        database: Optional[str] = None,
        user: Optional[str] = None,
        password: Optional[str] = None,
        query_timeout: Optional[int] = None,
        keep_alive: Optional[bool] = None,
        keep_alive_initial_delay_millis: Optional[int] = None,
        min_pool: Optional[int] = None,
        max_pool: Optional[int] = None,
        search_path: Optional[str] = None,
        charset: Optional[str] = None,
        connect_timeout_millis: Optional[int] = None,
        idle_timeout_millis: Optional[int] = None,
        mysql: Optional[MysqlOptions] = None,
        postgres: Optional[PostgresOptions] = None,
    ) -> None:
        self.driver = driver
        self.host = host
        self.port = port
        self.database = database
        self.user = user
        self.password = password
        self.query_timeout = query_timeout
        self.keep_alive = keep_alive
        self.keep_alive_initial_delay_millis = keep_alive_initial_delay_millis
        self.min_pool = min_pool
        self.max_pool = max_pool
        self.search_path = search_path
        self.charset = charset
        self.connect_timeout_millis = connect_timeout_millis
        self.idle_timeout_millis = idle_timeout_millis
        self.mysql = mysql
        self.postgres = postgres


# @implements CONF-8
class ResolvedConnectionConfig:
    """The resolved (defaults-applied) config the pool builder consumes — no ``None`` holes on the
    knobs (``query_timeout`` / ``keep_alive`` / ``keep_alive_initial_delay_millis`` / ``min_pool`` /
    ``max_pool`` / ``connect_timeout_millis`` / ``idle_timeout_millis`` are always concrete). Connection-target fields (``host`` … ``password``) and the
    optional session knobs (``search_path`` / ``charset``) stay ``None`` when unset (so a factory omits
    them). Mirrors the TS ``ResolvedConnectionConfig``.
    """

    __slots__ = (
        "driver",
        "host",
        "port",
        "database",
        "user",
        "password",
        "query_timeout",
        "keep_alive",
        "keep_alive_initial_delay_millis",
        "min_pool",
        "max_pool",
        "connect_timeout_millis",
        "idle_timeout_millis",
        "search_path",
        "charset",
        "mysql",
        "postgres",
    )

    # @implements CONF-8
    def __init__(
        self,
        driver: str,
        query_timeout: int,
        keep_alive: bool,
        keep_alive_initial_delay_millis: int,
        min_pool: int,
        max_pool: int,
        connect_timeout_millis: int,
        idle_timeout_millis: int,
        host: Optional[str] = None,
        port: Optional[int] = None,
        database: Optional[str] = None,
        user: Optional[str] = None,
        password: Optional[str] = None,
        search_path: Optional[str] = None,
        charset: Optional[str] = None,
        mysql: Optional[MysqlOptions] = None,
        postgres: Optional[PostgresOptions] = None,
    ) -> None:
        self.driver = driver
        self.query_timeout = query_timeout
        self.keep_alive = keep_alive
        self.keep_alive_initial_delay_millis = keep_alive_initial_delay_millis
        self.min_pool = min_pool
        self.max_pool = max_pool
        self.connect_timeout_millis = connect_timeout_millis
        self.idle_timeout_millis = idle_timeout_millis
        self.host = host
        self.port = port
        self.database = database
        self.user = user
        self.password = password
        self.search_path = search_path
        self.charset = charset
        self.mysql = mysql
        self.postgres = postgres


# @implements CONF-8, CONF-11, TX-6
def resolve_connection_config(config: Optional[ConnectionConfig] = None) -> ResolvedConnectionConfig:
    """Apply the C3 defaults (``query_timeout=0``, ``keep_alive=False``,
    ``keep_alive_initial_delay_millis=10000``, ``min_pool=0``, ``max_pool=10``,
    ``connect_timeout_millis=30000``, ``idle_timeout_millis=10000``, ``driver='postgres'``).
    Mirrors the TS ``resolveConnectionConfig`` — identical field names + defaults."""
    c = config if config is not None else ConnectionConfig()
    driver = c.driver if c.driver is not None else _DEFAULT_DRIVER
    if c.mysql is not None and driver != "mysql":  # a TLS setting must not be dropped without notice
        raise TypeError(f"litedbmodel: the {driver} driver cannot honor ['mysql']")
    if c.postgres is not None and c.postgres.ssl is not None and driver != "postgres":
        raise TypeError(f"litedbmodel: the {driver} driver cannot honor ['postgres.ssl']")
    return ResolvedConnectionConfig(
        driver=driver,
        host=c.host,
        port=c.port,
        database=c.database,
        user=c.user,
        password=c.password,
        query_timeout=c.query_timeout if c.query_timeout is not None else _DEFAULT_QUERY_TIMEOUT,
        keep_alive=c.keep_alive if c.keep_alive is not None else _DEFAULT_KEEP_ALIVE,
        keep_alive_initial_delay_millis=(
            c.keep_alive_initial_delay_millis
            if c.keep_alive_initial_delay_millis is not None
            else _DEFAULT_KEEP_ALIVE_INITIAL_DELAY_MS
        ),
        min_pool=c.min_pool if c.min_pool is not None else _DEFAULT_MIN_POOL,
        max_pool=c.max_pool if c.max_pool is not None else _DEFAULT_MAX_POOL,
        connect_timeout_millis=(
            c.connect_timeout_millis if c.connect_timeout_millis is not None else _DEFAULT_CONNECT_TIMEOUT_MS
        ),
        idle_timeout_millis=c.idle_timeout_millis if c.idle_timeout_millis is not None else _DEFAULT_IDLE_TIMEOUT_MS,
        search_path=c.search_path,
        charset=c.charset,
        mysql=c.mysql,
        postgres=c.postgres,
    )


# ── The connection pool seam (the routing unit) ────────────────────────────────


# @implements RW-1
class ConnectionPool:
    """The synchronous pool seam a routed statement runs on (the Python analogue of the TS
    ``AsyncConnectionPool``). ``acquire`` checks out one owned DB-API connection for the caller's
    exclusive use; ``release`` returns it (``destroy=True`` drops a poisoned/aborted connection). The
    Phase A :class:`litedbmodel_runtime.driver._ConnectionPool` fits this shape via :class:`RawConnectionPool`.
    """

    # @implements RW-1
    def acquire(self) -> Any:
        """Check out one owned raw DB-API connection."""
        raise NotImplementedError

    # @implements RW-1, TX-4
    def release(self, conn: Any, destroy: bool = False) -> None:
        """Return ``conn`` to the pool. ``destroy`` ⇒ drop it (poisoned/aborted)."""
        raise NotImplementedError


# @implements RW-1
class RawConnectionPool(ConnectionPool):
    """Adapt a Phase A :class:`litedbmodel_runtime.driver._ConnectionPool` (or any object with
    ``acquire`` / ``release`` / ``discard`` / ``close``) to the :class:`ConnectionPool` seam, carrying
    the driver's ``xform`` (``$N``/``?`` → ``%s`` rewrite) + ``emulate_returning`` flag so a routed
    statement executes byte-identically to the Phase A ``_PooledDriver`` non-tx path (SAME
    ``_conn_all`` / ``_conn_run`` primitives). ``release(destroy=True)`` calls the pool's ``discard``
    (the #78 leak fix: a poisoned connection is closed AND its slot freed).
    """

    __slots__ = ("_pool", "xform", "emulate_returning")

    # @implements RW-1
    def __init__(self, pool: Any, xform: Callable[[str], str], emulate_returning: bool) -> None:
        self._pool = pool
        self.xform = xform
        self.emulate_returning = emulate_returning

    # @implements CONF-14
    @property
    def driver_pool(self) -> Any:
        return self._pool

    # @implements RW-1
    def acquire(self) -> Any:
        return self._pool.acquire()

    # @implements RW-1, TX-4
    def release(self, conn: Any, destroy: bool = False) -> None:
        if destroy:
            # discard = close + free a pool slot (the #78 leak fix). Fall back to release if the
            # underlying pool has no discard (defensive; _ConnectionPool always has it).
            discard = getattr(self._pool, "discard", None)
            if discard is not None:
                discard(conn)
                return
        self._pool.release(conn)

    # @implements CONF-1-1
    def close(self) -> None:
        self._pool.close()


# @implements REQ-2, RW-1
class PoolConnection(Connection):
    """A :class:`Connection` that runs a statement on ONE pooled connection: the request scope's connection
    of the pool (a statement left over from an ended scope: a connection of its own, released after the
    statement). This is the routing analogue of the TS ``PooledAsyncContext.connectionFor`` wrapper. It
    runs the SAME ``_conn_all`` / ``_conn_run`` primitives the Phase A ``_PooledDriver`` uses, so a routed
    statement is byte-identical to the pre-routing pooled path. A SQL failure (a constraint violation, a
    syntax error) leaves the autocommit connection usable and keeps it; only a connection error, or an
    interruption that can land mid-statement, releases it as DESTROYED so it never re-enters the pool.
    """

    __slots__ = ("_pool", "_xform", "_emulate", "_scope", "_scoped")

    # @implements REQ-2
    def __init__(self, pool: ConnectionPool) -> None:
        self._pool = pool
        self._xform, self._emulate = _pool_exec_config(pool)
        self._scope: Any = None  # the request scope ``_scoped`` belongs to
        self._scoped: Any = None

    # @implements REQ-2, REQ-1, TX-5, TX-16
    def _on_connection(self, op: Callable[..., Any], *args: Any) -> Any:
        scope = require_connection_scope()
        if scope is not self._scope or scope.closed:
            self._scoped, self._scope = _scoped_pool(self._pool), scope
        pool = self._scoped
        conn = pool.acquire()
        destroy = False
        try:
            return op(conn, *args)
        except BaseException as error:
            destroy = is_connection_error(error) or not isinstance(error, Exception)
            raise
        finally:
            pool.release(conn, destroy)

    # @implements REQ-2, RW-1
    def execute(self, sql: str, params: Sequence[Any], spec: Optional[_ReadSpec] = None) -> Rows:
        return self._on_connection(_conn_all, sql, params, self._xform, self._emulate, spec)

    # @implements REQ-2, RW-1
    def run(self, sql: str, params: Sequence[Any]) -> RunInfo:
        return self._on_connection(_conn_run, sql, params, self._xform)


# @implements REQ-2, REQ-1
def _scoped_pool(pool: ConnectionPool) -> Any:
    """The pool a statement acquires from: the request scope's ONE connection of ``pool``; outside any scope,
    :class:`SqlOutsideScopeError`. A statement left over from an ended scope takes a connection of its own
    from ``pool``. Waiting for a busy scope connection is bounded by the pool's own acquire bound."""
    scope = require_connection_scope()
    if scope.closed:
        return pool
    inner: Any = pool
    while isinstance(inner, RawConnectionPool):
        inner = inner._pool
    timeout = getattr(inner, "_acquire_timeout", DEFAULT_ACQUIRE_TIMEOUT_SECONDS)
    return scope.pool_for(pool, pool.acquire, pool.release, timeout)



# @implements REQ-2, REQ-1
def scoped_driver(driver: Any) -> Any:
    """The driver a statement runs through: for a pooled driver, a view of it over the request scope's ONE
    connection of its pool (the driver's own ``_with_conn`` / ``begin_tx`` run on it unchanged); outside any
    scope, :class:`SqlOutsideScopeError`. A statement left over from an ended scope, and a driver that is not
    pooled, use ``driver`` itself."""
    if not isinstance(driver, _PooledDriver):
        return driver
    scope = require_connection_scope()
    if scope.closed:
        return driver
    held = scope.drivers.get(id(driver))
    if held is None:
        pool = driver._pool
        scoped = scope.pool_for(
            pool,
            pool.acquire,
            lambda conn, destroy: pool.discard(conn) if destroy else pool.release(conn),
            pool._acquire_timeout,
        )
        # ``driver`` is kept in the entry, so its id is not reused while the scope lives.
        held = scope.drivers[id(driver)] = (driver, _PooledDriver(scoped, driver._xform, driver._emulate_returning))
    return held[1]

# @implements REQ-2, RW-1, RW-2
def scoped_route(intent: StatementIntent, routing: RoutingConfig) -> Connection:
    """The connection a statement of a routed context runs on. The request scope decides a database's reader
    connection and its writer connection once each (:func:`resolve_pool`) and later statements reuse them: a
    read moves from the reader to the writer when the scope has used the database's writer, or inside
    a :func:`with_writer` of the database."""
    scope = require_connection_scope()
    if scope.closed:  # left over from an ended scope: a connection of its own, nothing to reuse
        return PoolConnection(resolve_pool(intent, routing))
    name = effective_connection(intent.db)
    writer = intent.write or in_writer_scope(name) or scope.writer_used(name)
    key = (id(routing), intent.db, writer)
    held = scope.routes.get(key)
    if held is None:
        # ``routing`` is kept in the entry, so its id is not reused while the scope lives.
        held = scope.routes[key] = (routing, PoolConnection(resolve_pool(intent, routing)))
    return held[1]


# @implements SQL-1
def _identity(sql: str) -> str:
    return sql


# @implements SQL-1, CRUD-4
def _pool_exec_config(pool: ConnectionPool) -> Tuple[Callable[[str], str], bool]:
    """The (``xform``, ``emulate_returning``) a :class:`PoolConnection` runs a statement with. A
    :class:`RawConnectionPool` carries the driver's real
    rewrite + RETURNING-emulation flag; any other pool degrades to an identity xform + no emulation
    (e.g. a bare test recording pool wrapping SQLite/`%s`-native connections)."""
    inner: Any = pool
    if isinstance(inner, RawConnectionPool):
        return inner.xform, inner.emulate_returning
    xform = getattr(inner, "xform", None)
    emulate = getattr(inner, "emulate_returning", None)
    return (xform if callable(xform) else _identity), (bool(emulate) if emulate is not None else False)


# ── Reader/writer pool pair (C1) ───────────────────────────────────────────────


# @implements RW-1
class ReaderWriterPools:
    """A reader/writer pool PAIR for ONE named connection (C1). ``reader`` serves read-intent
    statements; ``writer`` serves write-intent statements, :func:`with_writer` reads, and the reads after
    the scope used the writer. When a connection has no separate replica, ``reader IS writer`` is the SAME pool object —
    reader/writer routing then always lands on that one pool (the single-pool backward-compat case).
    Mirrors the TS ``ReaderWriterPools``. ``driver`` is the driver of the database (``None`` where the pair is not
    built from a configuration): its statements are rendered for it.
    """

    __slots__ = ("reader", "writer", "driver")

    # @implements RW-1
    def __init__(self, reader: ConnectionPool, writer: ConnectionPool, driver: Optional[str] = None) -> None:
        self.reader = reader
        self.writer = writer
        self.driver = driver


# @implements RW-1
def single_pool_pair(pool: ConnectionPool) -> ReaderWriterPools:
    """Build a :class:`ReaderWriterPools` where reader IS writer (single-pool, backward-compat)."""
    return ReaderWriterPools(pool, pool)


# ── The connection registry (C2) — name → reader/writer pools ──────────────────


# @implements GEN-6
DEFAULT_CONNECTION = "default"


# @implements GEN-6, GEN-6-1
def assert_routable_named_db(db: Optional[str], context_description: str) -> None:
    """Reject a statement that NAMES a database on a context that holds NO connection registry (the
    single-driver :class:`~litedbmodel_runtime.exec_context.ExecutionContext`). The companion of
    :meth:`ConnectionRegistry.pair_for`'s unknown-name failure, and for the same reason: an unresolvable
    name must be LOUD, because the alternative is running the statement against whatever single driver
    the context happens to hold — a DIFFERENT database than the statement's model declares (#217).
    ``None`` (the default connection) is the single-driver case itself and passes. Mirrors the TS
    ``assertRoutableNamedDb`` / go ``namedDBUnroutable`` / rust ``assert_routable_named_db``."""
    if effective_connection(db) == DEFAULT_CONNECTION:
        return
    raise ValueError(
        "scp connection routing: a statement names connection '%s', but it is executing on %s — there "
        "is no connection registry to resolve the name against. Build the context from a RoutingConfig "
        "(set_config/ConnectionRegistry), or drop the connection tag on the model."
        % (db, context_description)
    )


# @implements GEN-6
def effective_connection(db: Optional[str]) -> str:
    """A connection name reduced to its effective identity: unnamed ⇒ :data:`DEFAULT_CONNECTION`."""
    return DEFAULT_CONNECTION if db is None else db


# @implements GEN-6, GEN-6-1
def assert_tx_db_agrees(db: Optional[str], tx_db: Optional[str]) -> None:
    """Reject a statement whose named database is NOT the one the active transaction opened on.

    A transaction is ONE connection on ONE database: a statement that names a DIFFERENT database cannot be
    executed atomically with it, by any amount of routing. So there are exactly two possible behaviors and
    no third — run it on the transaction's database (silently the WRONG one) or refuse — and the first is
    the silent default the tx pin used to produce: the pin is resolved BEFORE routing (it must be —
    per-execution ownership depends on it), so ``intent.db`` was dropped unread and even an UNREGISTERED
    name never surfaced (#217).

    ``tx_db`` is the transaction's own connection name
    (:meth:`~litedbmodel_runtime.exec_context.ExecutionContext.with_connection_name`, the same attribute
    ``begin_tx`` reads). An UNNAMED statement agrees with any transaction — the ordinary in-body statement,
    which every named-DB tx gate pins — and one naming the SAME database agrees too. Mirrors the TS
    ``assertTxDbAgrees``."""
    if db is None:
        return
    want, open_ = effective_connection(db), effective_connection(tx_db)
    if want == open_:
        return
    raise ValueError(
        "scp connection routing: a statement names connection '%s', but it is executing inside a "
        "transaction opened on '%s' — a transaction is ONE connection on ONE database, so the two cannot "
        "both be honored. Open the transaction on '%s', or issue the statement outside it."
        % (want, open_, want)
    )


# @implements GEN-6, CONF-1
class ConnectionRegistry:
    """The multi-DB connection registry (C2): a map from a connection NAME → its
    :class:`ReaderWriterPools`. :func:`resolve_pool` selects the pair by ``intent.db`` (the connection
    name), falling back to :data:`DEFAULT_CONNECTION` when unnamed. Selecting a name that was never
    registered is a LOUD error (a real wiring bug — never a silent default fallback, which would run a
    query on the wrong DB). Mirrors the TS ``ConnectionRegistry``.

    A single-DB deployment registers exactly one connection under :data:`DEFAULT_CONNECTION` with
    reader IS writer ⇒ every intent routes to that one pool ⇒ byte-identical to Phase A/B.
    """

    __slots__ = ("_connections",)

    # @implements GEN-6
    def __init__(self, connections: Dict[str, ReaderWriterPools]) -> None:
        self._connections: Dict[str, ReaderWriterPools] = dict(connections)

    # @implements GEN-6, GEN-6-1
    def pair_for(self, name: Optional[str]) -> ReaderWriterPools:
        """The reader/writer pair for ``name`` (or :data:`DEFAULT_CONNECTION` when ``None``). LOUD on a
        missing name."""
        key = effective_connection(name)
        pair = self._connections.get(key)
        if pair is None:
            known = ", ".join("'%s'" % k for k in self._connections.keys())
            raise ValueError(
                "scp connection routing: no connection registered under name '%s' (known: %s). "
                "Register it via set_config/ConnectionRegistry, or drop the connection tag on the "
                "bundle/model." % (key, known or "<none>")
            )
        return pair

    # @implements GEN-6
    def driver_of(self, name: str) -> Optional[str]:
        """The driver of the database ``name`` names; ``None`` when none is registered under it (:meth:`pair_for`
        says so) or its pair has no configuration."""
        pair = self._connections.get(name)
        return None if pair is None else pair.driver

    # @implements GEN-6
    def register(self, name: str, pools: ReaderWriterPools) -> None:
        """Register (or replace) the connection ``name`` — a second database the application opened."""
        self._connections[name] = pools


    # @implements GEN-6
    def names(self) -> List[str]:
        """The registered connection names (for diagnostics / :func:`close_all_pools`)."""
        return list(self._connections.keys())


# @implements GEN-6
class ConnectionRegistryBuilder:
    """Incremental :class:`ConnectionRegistry` builder (name → pools). Mirrors the TS builder."""

    __slots__ = ("_connections",)

    # @implements GEN-6
    def __init__(self) -> None:
        self._connections: Dict[str, ReaderWriterPools] = {}

    # @implements GEN-6
    def add(self, name: str, pools: ReaderWriterPools) -> "ConnectionRegistryBuilder":
        """Register ``name`` → its reader/writer pools (chainable). Re-adding a name overwrites it."""
        self._connections[name] = pools
        return self

    # @implements GEN-6
    def build(self) -> ConnectionRegistry:
        """Finalize into an immutable :class:`ConnectionRegistry`."""
        if not self._connections:
            raise ValueError(
                "scp connection routing: ConnectionRegistry must have at least the default connection"
            )
        return ConnectionRegistry(self._connections)


# ── with_writer (C1) ───────────────────────────────────────────────────────────


# Ambient "route reads to the writer" marker (mirror v1 withWriter writer context): the names of the
# connections whose reads go to the writer. A contextvar so a concurrent scope (a distinct thread) sees its
# OWN value — the Python analogue of the TS AsyncLocalStorage.
# @implements RW-3
_writer_scope_var: "contextvars.ContextVar[frozenset]" = contextvars.ContextVar(
    "litedbmodel_scp_writer_scope", default=frozenset()
)

# A bare read-only marker for the `with_writer` write-reject half when routing is not ctx-threaded
# (there is no ambient ExecutionContext to derive a read-only view from). The write check (``check_write``)
# consults this in addition to the ambient-ctx read-only marker.
# @implements RW-3
_readonly_marker_var: "contextvars.ContextVar[bool]" = contextvars.ContextVar(
    "litedbmodel_scp_writer_readonly", default=False
)


# @implements RW-3
def in_writer_scope(db: Optional[str] = None) -> bool:
    """True if the current execution scope is inside a :func:`with_writer` scope of the connection ``db``
    (``None`` ⇒ the default connection)."""
    return effective_connection(db) in _writer_scope_var.get()


# @implements RW-3
def in_writer_read_only_scope() -> bool:
    """True if the current scope is inside a :func:`with_writer` read-only (write-reject) marker. The
    write check (``check_write``) ORs this with the ambient-ctx read-only marker so a write inside
    :func:`with_writer` is rejected even when routing is not ctx-threaded."""
    return _readonly_marker_var.get()


# @implements RW-3
def with_writer(fn: Callable[[], Any], db: Optional[str] = None) -> Any:
    """Run ``fn`` with the reads of the connection ``db`` (``None`` ⇒ the default connection) pinned to its
    WRITER pool (mirror v1 ``DBModel.withWriter``): every read of that database ``fn`` issues resolves its
    writer pool (read-your-writes without replication lag); the reads of the other databases keep their own
    routing. Because this ALSO enters a READ-ONLY scope, ANY write inside ``fn`` that passes the write check
    (``check_write``) raises :class:`WriteInReadOnlyContextError`. Nested :func:`with_writer` of the same
    database is idempotent (already in its writer scope ⇒ just run ``fn``). Inside a transaction the
    tx-owned connection already wins in ``connection_for``, so a :func:`with_writer` there is a no-op on
    routing (matches v1).

    The read-only (write-reject) half is entered by a bare read-only marker the write check
    consults, AND — for every :class:`ExecutionContext` pinned in the current scope (one per owner) — by
    pinning its read-only view under the same owner, so ``ambient_read_only()`` (which reads the pinned
    ctxs) also sees the write-reject half and each owner keeps its own open transaction. v1's single
    writerContext is BOTH the writer-routing and the read-only marker; both halves span the whole ``fn``
    because the contextvars are per-scope. Called outside a request scope, it is a request scope itself (and
    one inside a scope uses that scope's connection).
    """
    name = effective_connection(db)
    names = _writer_scope_var.get()
    if name in names:
        return fn()
    token = _writer_scope_var.set(names | {name})
    ro_token = _readonly_marker_var.set(True)
    try:
        from .driver import run_in_connection_scope
        from .exec_context import pinned_contexts, run_with_pinned_contexts

        return run_in_connection_scope(
            lambda: run_with_pinned_contexts([p.with_read_only() for p in pinned_contexts() if not p.read_only()], fn)
        )
    finally:
        _readonly_marker_var.reset(ro_token)
        _writer_scope_var.reset(token)


# ── The routing config a ctx carries (C1+C2+C3) ────────────────────────────────


# @implements RW-1, GEN-6
class RoutingConfig:
    """The routing configuration an :class:`ExecutionContext` carries to complete its
    ``connection_for(intent)`` resolution (steps 2-4): the multi-DB :class:`ConnectionRegistry`. Absent ⇒
    the ctx falls back to its single default driver — the byte-identical Phase A/B path. Mirrors the TS
    ``RoutingConfig``.
    """

    __slots__ = ("registry",)

    # @implements RW-1, GEN-6
    def __init__(self, registry: ConnectionRegistry) -> None:
        self.registry = registry


# @implements RW-1, RW-2, RW-3
def resolve_pool(intent: StatementIntent, routing: RoutingConfig) -> ConnectionPool:
    """Resolve WHICH pool serves a statement given its ``intent`` and the routing config — the
    completion of ``connection_for``'s steps 2-4 (step 1, the tx-pin, is handled by the ctx BEFORE
    calling this, since only the ctx holds the pin). The order:

      1. **named-DB** (``intent.db``) selects the :class:`ReaderWriterPools` pair (loud on unknown name).
      2. within that pair: a WRITE ⇒ the writer pool.
      3. a READ in a :func:`with_writer` scope of that database, or in a request scope that already used
         this database's writer ⇒ the writer pool (read-your-writes).
      4. otherwise a READ ⇒ the reader pool.

    A statement routed to the writer marks the database as writer-used in the request scope
    (:func:`run_in_connection_scope`), and the rest of the scope — and a statement left over from it — stays
    on that writer. The next scope starts on the reader.

    Single-pool (reader IS writer) ⇒ every branch returns the same pool (backward-compat). Mirrors the
    TS ``resolvePool``.
    """
    pair = routing.registry.pair_for(intent.db)
    scope = ambient_connection_scope()
    db = effective_connection(intent.db)
    if intent.write or in_writer_scope(db) or (scope is not None and scope.writer_used(db)):
        if scope is not None:
            scope.mark_writer(db)  # from here the scope stays on this database's writer
        return pair.writer  # writes, and reads that must see them
    return pair.reader  # plain read → reader


# ── set_config / close_all_pools (C3 public surface) ───────────────────────────


# A pool CLOSER — closes a pool's underlying connections (the Python analogue of pg `pool.end()`).
# @implements CONF-1-1
PoolCloser = Callable[[], None]

# A driver's pool factory: BUILD a pool from a ResolvedConnectionConfig, returning the ConnectionPool
# seam adapter plus a PoolCloser. `role` lets a factory build a distinct replica pool for the reader vs
# writer while sharing the same sizing config. The SIZING (min_pool/max_pool) + keep_alive must be
# applied at pool CONSTRUCTION (a pre-built pool can no longer accept them). Signature mirrors the TS
# `PoolFactory`: (config, role) -> { pool, close }, python idiom = returns a (pool, close) tuple.
# @implements CONF-8, CONF-1
PoolFactory = Callable[[ResolvedConnectionConfig, str], Tuple[ConnectionPool, PoolCloser]]


# @implements CONF-1, RW-1, GEN-6
class ConnectionSetup:
    """One connection's inputs to :func:`build_routing_config`: its NAME (default when absent), its
    :class:`ConnectionConfig` (connection params + sizing + keepalive + session knobs), and a
    :data:`PoolFactory` that :func:`build_routing_config` CALLS with the resolved config to construct
    the pool(s) — so sizing/keepalive are applied at construction and the config is the sole cap source.

    ``separate_writer=True`` asks the factory for a DISTINCT writer pool (reader/writer replica split);
    otherwise the factory's reader pool is reused as the writer (single-pool, reader IS writer). Mirrors
    the TS ``ConnectionSetup``.
    """

    __slots__ = ("name", "config", "pool_factory", "separate_writer")

    # @implements CONF-1, RW-1, GEN-6
    def __init__(
        self,
        pool_factory: PoolFactory,
        name: Optional[str] = None,
        config: Optional[ConnectionConfig] = None,
        separate_writer: bool = False,
    ) -> None:
        self.name = name
        self.config = config
        self.pool_factory = pool_factory
        self.separate_writer = separate_writer


# @implements CONF-1, RW-1, CONF-8
def build_routing_config(
    setups: Sequence[ConnectionSetup],
) -> Tuple[RoutingConfig, PoolCloser]:
    """The C3 ``set_config`` result: the :class:`RoutingConfig` an :class:`ExecutionContext` runs on,
    plus a ``close()`` that shuts every constructed pool (:func:`close_all_pools`). Build it from one or
    more :class:`ConnectionSetup` s (the one named ``default``, or the first unnamed, is the default
    connection). Mirrors the TS ``buildRoutingConfig``.

    For each setup: resolve the config, CALL its :data:`PoolFactory` to construct the pool(s) — so
    ``min_pool`` / ``max_pool`` / ``keep_alive`` / ``keep_alive_initial_delay_millis`` are applied at
    — each pool then carries the session values (query_timeout/search_path/charset) it was connected with.
    """
    if not setups:
        raise ValueError("scp set_config: at least one connection setup is required")
    builder = ConnectionRegistryBuilder()
    closers: List[PoolCloser] = []
    # Every setup is resolved, and so checked, before a pool is built.
    for s, resolved in [(s, resolve_connection_config(s.config)) for s in setups]:
        # CONSTRUCT the reader pool from the resolved config (sizing/keepAlive land at pool build time).
        reader_pool, reader_close = s.pool_factory(resolved, "reader")
        closers.append(reader_close)
        writer = reader_pool  # reader IS writer (one constructed pool) unless the writer is separate
        if s.separate_writer:
            writer, writer_close = s.pool_factory(resolved, "writer")
            closers.append(writer_close)
        pair = ReaderWriterPools(reader_pool, writer, resolved.driver)
        builder.add(s.name if s.name is not None else DEFAULT_CONNECTION, pair)
    routing = RoutingConfig(registry=builder.build())
    return routing, _close_all(closers)


# @implements CONF-1-1
def _close_all(closers: Sequence[PoolCloser]) -> PoolCloser:
    def closer() -> None:
        close_all_pools(closers)

    return closer


# @implements CONF-1-1, CONF-4, CONF-4-01
def close_all_pools(closers: Optional[Sequence[PoolCloser]] = None) -> None:
    """Close every DISTINCT pool closer (deduped by identity), then raise the first failure (if any). Mirrors
    the TS ``closeRouting``.

    Without ``closers``: close the pools of every database of ``DBModel.set_config`` and
    ``DBModel.create_db_base`` and forget the configuration — a statement after it fails as before
    ``set_config``, until ``set_config`` or ``create_db_base`` configures a database again. A connection a
    request scope still holds is closed when the scope returns it."""
    if closers is None:
        from .dbmodel import _forget_databases

        closers = _forget_databases()
    seen = set()
    first: Optional[Exception] = None
    for c in closers:
        if id(c) in seen:
            continue
        seen.add(id(c))
        try:
            c()
        except Exception as error:
            if first is None:
                first = error
    if first is not None:
        raise first


# ── The pg / mysql pool factories — sizing/keepAlive applied at CONSTRUCTION ────
#
# `build_routing_config` OWNS pool construction so the C3 config's CONSTRUCTION knobs — pool sizing
# (min_pool/max_pool) + keep_alive — reach the real pool at build time (a pre-built pool can no longer
# accept them). These factories map a ResolvedConnectionConfig to a psycopg / PyMySQL-backed
# client_encoding) are CONNECT options (`_pg_connect_kwargs`); the MySQL charset is a
#
# ── keep_alive honesty (per-driver, mirror the TS mysql2 minPool note) ──
#   - psycopg (PG): TCP keepalive is a libpq CONNECTION parameter, so `keep_alive=True` maps to
#     `keepalives=1` + `keepalives_idle=<seconds>` on `psycopg.connect(...)` (idle is SECONDS — the
#     ms `keep_alive_initial_delay_millis` is converted, min 1s). This is applied at construction (each
#     factory-built connection carries it), matching "keepAlive at construction".
#   - PyMySQL (MySQL): PyMySQL turns TCP keepalive on for every TCP connection it makes, and has no
#     option for it (unlike mysql2's `enableKeepAlive`), so the `keep_alive` value has no effect on MySQL
#     here. (The analogue of the TS `mysqlPoolFactory` note that mysql2 has no `min` idle floor.)
#   - min_pool: the pool opens `min_pool` connections when it is built and never closes them for idleness;
#     it opens the rest lazily up to `max_pool` (the ceiling).
#
# ── connect_timeout_millis / idle_timeout_millis (both drivers) ──
#   - The wait for a free connection at `max_pool` and the idle close are the `_ConnectionPool`'s own
#     (`acquire_timeout` / `idle_timeout`), so both are millisecond-exact on PG and MySQL alike.
#   - The connect itself is bounded by the driver's `connect_timeout`. PyMySQL takes fractional seconds.
#     psycopg takes WHOLE seconds and raises anything under 2 to 2 (libpq's rule, which psycopg
#     enforces in `conninfo.timeout_from_conninfo`), so on PG the connect bound is
#     `max(2, ceil(connect_timeout_millis / 1000))` seconds.
#   - `connect_timeout_millis = 0` is "no limit". The pool's wait honors it exactly. Neither driver can
#     connect without a limit: psycopg reads a `connect_timeout` of 0 as its own 130s bound
#     (`conninfo._DEFAULT_CONNECT_TIMEOUT`), and PyMySQL accepts only `0 < connect_timeout <= 31536000`,
#     so 0 is passed to it as that maximum (one year).
# @implements CONF-8
_PYMYSQL_MAX_CONNECT_TIMEOUT_SECONDS = 31536000


# @implements CONF-8, CONF-11
def _pool(conn_factory: Callable[[], Any], config: ResolvedConnectionConfig) -> _ConnectionPool:
    """The `_ConnectionPool` a factory builds: sized to ``max_pool`` (the SOLE cap source), waiting at
    most ``connect_timeout_millis`` for a free connection (``0`` ⇒ no limit) and closing one unused for
    ``idle_timeout_millis``."""
    return _ConnectionPool(
        conn_factory,
        config.max_pool,
        acquire_timeout=config.connect_timeout_millis / 1000.0 or None,
        idle_timeout=config.idle_timeout_millis / 1000.0,
        min_size=config.min_pool,
    )


# @implements CONF-8, CONF-5
def _pg_connect_kwargs(config: ResolvedConnectionConfig) -> Dict[str, Any]:
    """The psycopg.connect kwargs from ``config`` (connection target, TLS, keepalive). Autocommit ON so the
    literal BEGIN…COMMIT bracket a REAL transaction (same as the Phase A ``PostgresDriver``)."""
    kwargs: Dict[str, Any] = {"autocommit": True}
    if config.host is not None:
        kwargs["host"] = config.host
    if config.port is not None:
        kwargs["port"] = config.port
    if config.database is not None:
        kwargs["dbname"] = config.database
    if config.user is not None:
        kwargs["user"] = config.user
    if config.password is not None:
        kwargs["password"] = config.password
    kwargs.update(postgres_security_kwargs(config.postgres))
    # Whole seconds, rounded UP so the bound is never shorter than configured (psycopg raises < 2 to 2;
    # 0 stays 0, which psycopg reads as its 130s default).
    kwargs["connect_timeout"] = -(-config.connect_timeout_millis // 1000)
    # Session values the server takes at startup (no statement after connect): the statement timeout and
    # the search path as startup options (a space or a backslash in a value is escaped by a backslash), the
    # character set as the client encoding.
    startup = []
    if config.query_timeout > 0:
        startup.append("-c statement_timeout=%d" % config.query_timeout)
    if config.search_path is not None:
        startup.append("-c search_path=" + re.sub(r"[\s\\]", lambda m: "\\" + m.group(0), config.search_path))
    if startup:
        kwargs["options"] = " ".join(startup)
    if config.charset is not None:
        kwargs["client_encoding"] = config.charset
    if config.keep_alive:
        # libpq TCP keepalive (SECONDS for the idle delay; convert the ms knob, min 1s).
        kwargs["keepalives"] = 1
        idle_s = max(1, int(round(config.keep_alive_initial_delay_millis / 1000.0)))
        kwargs["keepalives_idle"] = idle_s
    return kwargs


# @implements CONF-8, CONF-1
def pg_pool_factory() -> PoolFactory:
    """A :data:`PoolFactory` for psycopg (PG): constructs a :class:`_ConnectionPool` of autocommit
    psycopg connections sized to ``max_pool`` (the SOLE cap source), applying ``keep_alive`` (libpq
    ``keepalives`` — see the keep_alive-honesty note above) AT CONSTRUCTION. Connection params flow from
    the config. Returns the :class:`ConnectionPool` adapter + closer. Mirrors the TS ``pgPoolFactory``.

    ``role`` is accepted for the reader/writer replica split; the caller may vary host per role via the
    config it passes.
    """

    def factory(config: ResolvedConnectionConfig, _role: str) -> Tuple[ConnectionPool, PoolCloser]:
        import psycopg  # lazy peer dep — the SQLite conformance never needs it

        kwargs = _pg_connect_kwargs(config)

        def conn_factory() -> Any:
            return psycopg.connect(**kwargs)

        raw = _pool(conn_factory, config)
        pool = RawConnectionPool(raw, _dollar_to_pyformat, emulate_returning=False)
        return pool, raw.close

    return factory


# @implements CONF-8, CONF-2
def _mysql_connect_kwargs(config: ResolvedConnectionConfig) -> Dict[str, Any]:
    kwargs: Dict[str, Any] = {"autocommit": True}
    if config.host is not None:
        kwargs["host"] = config.host
    if config.port is not None:
        kwargs["port"] = config.port
    if config.database is not None:
        kwargs["database"] = config.database
    if config.user is not None:
        kwargs["user"] = config.user
    if config.password is not None:
        kwargs["password"] = config.password
    kwargs["connect_timeout"] = config.connect_timeout_millis / 1000.0 or _PYMYSQL_MAX_CONNECT_TIMEOUT_SECONDS
    # The character set, its collation and the client flags are fixed at connect: PyMySQL escapes and
    # encodes params on the client in this charset and announces it to the server, so client escaping and
    # server parsing share ONE charset (#353).
    kwargs.update(_mysql_connection_kwargs(config.charset))
    if config.query_timeout > 0:
        kwargs["init_command"] = "SET SESSION max_execution_time = %d" % config.query_timeout  # once per connection
    # NB: PyMySQL always turns TCP keepalive on for a TCP connection ⇒ the keep_alive value has no effect on MySQL
    # (mirror the TS mysqlPoolFactory's "mysql2 has no min idle floor" per-driver deviation note).
    kwargs.update(mysql_security_kwargs(config.mysql))
    return kwargs


# @implements CONF-8, CONF-1
def mysql_pool_factory() -> PoolFactory:
    """A :data:`PoolFactory` for PyMySQL (MySQL): constructs a :class:`_ConnectionPool` of autocommit
    PyMySQL connections sized to ``max_pool`` (the SOLE cap source) AT CONSTRUCTION, with MySQL
    RETURNING emulation enabled (the Phase A ``MysqlDriver`` behavior). Connection params flow from the
    config. Returns the :class:`ConnectionPool` adapter + closer. Mirrors the TS ``mysqlPoolFactory``.

    NB: PyMySQL always turns TCP keepalive on for a TCP connection, so the ``keep_alive`` value has no effect on
    the MySQL path. The SIZING — ``min_pool`` warm connections and the ``max_pool`` ceiling — is honored at
    construction.
    """

    def factory(config: ResolvedConnectionConfig, _role: str) -> Tuple[ConnectionPool, PoolCloser]:
        kwargs = _mysql_connect_kwargs(config)

        def conn_factory() -> Any:
            return connect_mysql(**kwargs)

        raw = _pool(conn_factory, config)
        pool = RawConnectionPool(raw, _qmark_to_pyformat, emulate_returning=True)
        return pool, raw.close

    return factory


# @implements CONF-1
def sqlite_pool_factory() -> PoolFactory:
    """A :data:`PoolFactory` for SQLite: connections opened in autocommit with ``foreign_keys`` on (the value of
    :meth:`SqliteDriver.in_memory`); a request scope holds one of them, like a connection of the server
    databases. A database file is pooled as :func:`_pool` builds it, and the scopes that write to it at the same
    time wait for one another as SQLite's lock makes them (``sqlite3``'s busy timeout). An in-memory database
    (``:memory:``, ``''``) lives in its connection, so its pool is that ONE connection, never closed for
    idleness: a scope waits for the scope holding it, at most ``connect_timeout_millis``."""

    def factory(config: ResolvedConnectionConfig, _role: str) -> Tuple[ConnectionPool, PoolCloser]:
        def conn_factory() -> Any:
            conn = sqlite_limit.connect(config.database, config.query_timeout)
            conn.isolation_level = None
            conn.execute("PRAGMA foreign_keys = ON")
            return conn

        if config.database in (":memory:", ""):
            raw = _ConnectionPool(
                conn_factory, 1, acquire_timeout=config.connect_timeout_millis / 1000.0 or None, idle_timeout=10 ** 9
            )
        else:
            raw = _pool(conn_factory, config)
        return RawConnectionPool(raw, _identity, emulate_returning=False), raw.close

    return factory


# ── Routed transaction acquisition (Phase C-2) — tx on the named connection's writer ──


# @implements RW-1, CONF-8
class _TxPoolAdapter:
    """Present a routing :class:`ConnectionPool` (session-aware, ``release(conn, destroy)``) as the
    ``_ConnectionPool``-shaped interface the Phase A :class:`litedbmodel_runtime.driver._PooledTxConnection`
    drives (``acquire()`` / ``release(conn)`` / ``discard(conn)``). This lets a routed transaction acquire
    its OWNED connection from the target NAMED connection's WRITER pool while STILL honoring the C3
    session config of its pool's connections (set when they were made) — no per-checkout statement. The Phase A owned-connection tx lifecycle
    (BEGIN/COMMIT/ROLLBACK on ONE connection, the single release in a ``finally``, the #78 discard) is
    UNCHANGED — only WHERE the connection comes from moves from the driver's own pool to the routed
    writer pool.
    """

    __slots__ = ("_pool",)

    # @implements RW-1
    def __init__(self, pool: ConnectionPool) -> None:
        self._pool = pool

    # @implements RW-1
    def acquire(self) -> Any:
        return self._pool.acquire()

    # @implements RW-1
    def release(self, conn: Any) -> None:
        self._pool.release(conn, False)

    # @implements TX-4
    def discard(self, conn: Any) -> None:
        # A poisoned tx connection (a COMMIT/ROLLBACK that itself raised): drop it (close + free a pool
        # slot — the #78 leak fix), and SKIP the session reset (an aborted connection can't be reset).
        self._pool.release(conn, True)


# @implements RW-1, GEN-6, REQ-3
def routed_begin_tx(
    routing: RoutingConfig,
    connection: Optional[str],
    own: Optional[Any] = None,
) -> TxConnection:
    """Acquire + OWN one :class:`litedbmodel_runtime.driver._PooledTxConnection` for a transaction on the
    NAMED connection ``connection``'s WRITER pool (Phase C-2; ``None`` ⇒ the default connection). The
    tx runs entirely on this ONE connection: every UNNAMED in-body statement resolves the pin, one that
    names THIS connection does too, and one naming a DIFFERENT database is rejected
    (:func:`assert_tx_db_agrees`) — a transaction cannot span two databases. tx-control (the isolation SET / BEGIN / COMMIT / ROLLBACK)
    is issued THROUGH the seam on this pinned connection by the combinator (Phase D / #95,
    middleware-visible), NOT here. The writer pool's ``xform`` (``$N``/``?`` → ``%s``) +
    ``emulate_returning`` flag drive the tx statements byte-identically to the Phase A
    ``_PooledTxConnection`` path. ``own`` is a connection the application opened, to run on instead.
    """
    writer = routing.registry.pair_for(connection).writer
    scope = current_connection_scope()
    if scope is not None:
        # The transaction's connection is the scope's writer connection of this database; it stays in the
        # scope's table after COMMIT / ROLLBACK, and the database's later reads follow it.
        scope.mark_writer(effective_connection(connection))
    if own is not None:
        return given_tx(own)
    xform, emulate = _pool_exec_config(writer)
    return _PooledTxConnection(_TxPoolAdapter(_scoped_pool(writer)), xform, emulate)
