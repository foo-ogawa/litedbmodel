"""``DBModel`` — the application's entry points, with the names and fields of the TypeScript ``DBModel``
(``setConfig`` / ``createDBBase`` / ``transaction`` / ``withWriter``), the field names in snake_case.

Start-up, once::

    DBModel.set_config({"driver": "postgres", "host": "db", "database": "app", "user": "u", "password": "p"})

Then the generated functions are called as they are (``repo.find_by_email(email=...)``), inside a request
scope (a request of a web application, see :mod:`litedbmodel_runtime.web`; a batch or a worker:
``Middleware.run(fn)``). This module only builds the routing/context from the configuration and delegates to
:func:`~litedbmodel_runtime.connection_routing.build_routing_config`,
:class:`~litedbmodel_runtime.exec_context.ExecutionContext`,
:func:`~litedbmodel_runtime.exec_context.transaction` and
:func:`~litedbmodel_runtime.connection_routing.with_writer`.
"""

from __future__ import annotations

import sys
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple, TypeVar

from .connection_routing import (
    ConnectionConfig,
    ConnectionSetup,
    PoolCloser,
    ReaderWriterPools,
    RoutingConfig,
    build_routing_config,
    close_all_pools,
    mysql_pool_factory,
    pg_pool_factory,
    resolve_connection_config,
    sqlite_pool_factory,
    with_writer,
)
from . import driver as driver_module
from .driver import LogReceiver, MysqlOptions, MysqlSsl, PostgresOptions, PostgresSsl, set_logger
from .exec_context import (
    AcquiredConnection,
    ExecutionContext,
    MiddlewareChain,
    Rows,
    acquire_connection,
    in_transaction_of,
    transaction,
)
from .leaves import _binding_or_none, _bound, execute_raw, set_process_binding
from .middleware import RawResult, active_sql_middlewares, run_method
from .tx_options import TransactionOptions
from .web import open_request_scopes

# @implements API-1
__all__ = ["DBModel"]

# @implements TX-10, RW-3
_T = TypeVar("_T")

# The drivers. A field that changes nothing when a driver does not use it (pool sizes, keep-alive, idle close,
# host/port of a file database, ``search_path`` off PostgreSQL, ...) is accepted and ignored.
# The TLS settings (``mysql``, ``postgres.ssl``) are refused on another driver by :func:`resolve_connection_config`.
# @implements CONF-8
_DRIVERS = ("sqlite", "mysql", "postgres")
# @implements CONF-3-1
_LOGGER_METHODS = ("debug", "info", "warning", "error")

# What ``set_config`` opened: the closer of the default connection's pools.
# @implements CONF-1
_default_closer: Optional[PoolCloser] = None
# The databases ``create_db_base`` opened, by name: their pools and closers. ``set_config`` does not touch them.
# @implements CONF-1
_named: Dict[str, Tuple[ReaderWriterPools, PoolCloser]] = {}


# @implements CONF-4
def _forget_databases() -> List[PoolCloser]:
    """Forget every database ``DBModel`` opened, so that a statement fails as before ``set_config``, and give the
    closers of their pools (:func:`~litedbmodel_runtime.connection_routing.close_all_pools`)."""
    global _default_closer
    closers = [c for c in [_default_closer, *(closer for _, closer in _named.values())] if c is not None]
    _default_closer = None
    _named.clear()
    set_process_binding(None)
    return closers


# @implements CONF-8
def _checked(config: Mapping[str, Any], options: Mapping[str, Any], what: str) -> None:
    driver = config.get("driver") or "postgres"
    if driver not in _DRIVERS:
        raise TypeError(f"{what}: unknown driver {driver!r}; known: {list(_DRIVERS)}")
    logger = options.get("logger")
    if logger is not None and not all(callable(getattr(logger, m, None)) for m in _LOGGER_METHODS):
        raise TypeError(f"{what}: logger needs the methods {list(_LOGGER_METHODS)}")
    writer = options.get("writer_config")
    if writer is not None and (writer.get("driver") or driver) != driver:
        raise TypeError(f"{what}: writer_config must use the same driver ({driver})")


# @implements CONF-2, CONF-2-1
def _mysql_options(fields: Optional[Mapping[str, Any]]) -> Optional[MysqlOptions]:
    """The ``mysql`` dict as :class:`MysqlOptions`; a key that is not one of its fields raises."""
    if fields is None:
        return None
    options = dict(fields)
    if options.get("ssl") is not None:
        options["ssl"] = MysqlSsl(**options["ssl"])
    return MysqlOptions(**options)


# @implements CONF-5
def _postgres_options(fields: Optional[Mapping[str, Any]]) -> Optional[PostgresOptions]:
    """The ``postgres`` dict as :class:`PostgresOptions`; a key that is not one of its fields raises."""
    if fields is None:
        return None
    options = dict(fields)
    if options.get("ssl") is not None:
        options["ssl"] = PostgresSsl(**options["ssl"])
    return PostgresOptions(**options)


# @implements CONF-1, CONF-8
def _connection_config(config: Mapping[str, Any]) -> ConnectionConfig:
    c = dict(config)
    if "mysql2" in c:
        raise ValueError("scp mysql: the settings of the TypeScript `mysql2` are `mysql` here")
    return ConnectionConfig(
        driver=c.get("driver"),
        host=c.get("host"),
        port=c.get("port"),
        database=c.get("database"),
        user=c.get("user"),
        password=c.get("password"),
        # A max of 0 is 10 connections for PostgreSQL, and no limit for MySQL.
        max_pool=(sys.maxsize if c.get("driver") == "mysql" else None) if c.get("max") == 0 else c.get("max"),
        min_pool=c.get("min_pool"),
        connect_timeout_millis=None if c.get("timeout") is None else int(c["timeout"] * 1000),
        idle_timeout_millis=c.get("idle_timeout_millis"),
        query_timeout=None if c.get("query_timeout") is None else int(c["query_timeout"] * 1000),
        keep_alive=c.get("keep_alive"),
        keep_alive_initial_delay_millis=c.get("keep_alive_initial_delay_millis"),
        search_path=c.get("search_path"),
        charset="UTF8" if (c.get("driver") or "postgres") == "postgres" else None,  # whatever the database sets
        mysql=_mysql_options(c.get("mysql")),
        postgres=_postgres_options(c.get("postgres")),
    )


# @implements CONF-1
def _connection_config_of(config: Mapping[str, Any], driver: str) -> ConnectionConfig:
    """The connection configuration of ``config`` on ``driver``."""
    return _connection_config({**config, "driver": driver})


# @implements CONF-1
def _open(config: Mapping[str, Any], opts: Mapping[str, Any], name: Optional[str]):
    """Open one database from its configuration: its routing (the connection ``name``, the default one when
    ``None``), its closer, and its dialect."""
    driver = resolve_connection_config(_connection_config(config)).driver
    cfg = _connection_config_of(config, driver)
    factory = {"postgres": pg_pool_factory, "mysql": mysql_pool_factory, "sqlite": sqlite_pool_factory}[driver]()
    writer_cfg = opts.get("writer_config")
    if writer_cfg is not None:
        # What writer_config leaves out, gives as None, or gives as a query_timeout of 0, is the database's (CONF-8).
        written = {k: v for k, v in writer_cfg.items() if v is not None and not (k == "query_timeout" and v == 0)}
        writer_resolved = resolve_connection_config(_connection_config_of({**config, **written}, driver))
        base = factory

        def factory(resolved, role, _base=base, _writer=writer_resolved):  # noqa: F811
            return _base(_writer if role == "writer" else resolved, role)

    routing, closer = build_routing_config(
        [ConnectionSetup(factory, name=name, config=cfg, separate_writer=writer_cfg is not None)],
    )
    return routing, closer, driver


# @implements CONF-3
def _log_statement(sql: str, params: Any, next_: Callable[[str, Any], Any]) -> Any:
    """The SQL hook that reports to the application's logger (present in the chain only when one is set):
    ``debug`` before a statement, ``error`` when it fails — the messages the TypeScript drivers use."""
    logger = driver_module._logger
    if logger is None:
        return next_(sql, params)
    logger.debug("SQL: %s (params: %r)", sql, list(params))
    try:
        return next_(sql, params)
    except Exception as error:
        logger.error("Query failed: %s: %s", sql, error)
        raise


# @implements CONF-3
def _sql_hooks():
    hooks = active_sql_middlewares()
    if driver_module._logger is None:
        return hooks  # no logger: nothing is built per statement
    return [*hooks, _log_statement]  # innermost: the statement as it is sent


# @implements CONF-1
def _split(options: Optional[Mapping[str, Any]], option_fields: Mapping[str, Any]):
    return {**(options or {}), **option_fields}


# @implements API-1, CONF-1
class DBModel:
    """The application's entry points: :meth:`set_config` once at start-up, then the generated functions, with
    :meth:`transaction` and :meth:`with_writer` where needed.

    SQL runs inside a request scope (a request of a web application, ``Middleware.run``; a transaction is one by
    itself). A write of a generated function runs inside a transaction; outside one it fails with
    ``WriteOutsideTransactionError``. A failed statement surfaces as the generated module's ``BehaviorError``
    (``OP_FAILED``) with the ``SqlFailure`` / ``LimitExceededError`` as its cause."""

    # @implements CONF-1, CONF-1-1, RW-1
    @staticmethod
    def set_config(
        config: Mapping[str, Any], options: Optional[Mapping[str, Any]] = None, **option_fields: Any
    ) -> None:
        """Configure the database, once at start-up. A second call REPLACES everything the first one set (the
        connections, ``writer_config``, ``logger``); the databases ``create_db_base`` opened stay. ``config`` holds
        the TypeScript ``DBConfig`` fields in snake_case (``driver``, ``host``, ``port``, ``database``,
        ``user``, ``password``, ``max``, ``min_pool``, ``timeout``, ``idle_timeout_millis``,
        ``query_timeout``, ``keep_alive``, ``keep_alive_initial_delay_millis``, ``search_path``,
        ``mysql``, ``postgres``); the options are the ``DBConfigOptions`` fields, as a dict or as keywords. The dialect
        follows ``driver``. The configuration is process-wide. A field the ``driver`` cannot honor fails here; a
        field this runtime does not know is ignored. ``mysql`` (MySQL only) holds the TLS and public key settings
        (:class:`MysqlOptions`). ``postgres`` holds the TLS of PostgreSQL (:class:`PostgresOptions`); without
        ``postgres.ssl`` libpq reads ``PGSSLMODE``.

        ``max``, ``min_pool`` (warm connections), ``timeout`` (seconds) and ``idle_timeout_millis`` are the pool
        ceiling, the warm floor, the wait for a connection and the idle close; ``query_timeout`` (seconds) is the
        server-side statement timeout (PostgreSQL, MySQL); ``keep_alive`` / ``keep_alive_initial_delay_millis`` are
        the TCP keepalive (PostgreSQL); ``search_path`` (PostgreSQL; the other drivers ignore it) is set
        when a connection is made. Text goes in UTF-8. ``writer_config`` splits reads and writes; what it leaves out is ``config``'s.
        ``logger`` is a
        :class:`LogReceiver` (a standard ``logging.Logger`` is one): it hears each statement (``debug``, ``SQL:
        <sql>`` with the params), a failed statement (``error``, ``Query failed: <sql>``) and a connection that
        failed to close (``error``). ``find_hard_limit`` and ``has_many_hard_limit`` have no setting: the limit
        is fixed by the declaration the function is generated from."""
        opts = _split(options, option_fields)
        _checked(config, opts, "DBModel.set_config")
        global _default_closer
        routing, closer, driver = _open(config, opts, None)
        for name, (pair, _closer_of_name) in _named.items():
            routing.registry.register(name, pair)  # the databases create_db_base opened stay
        if _default_closer is not None:
            close_all_pools([_default_closer])
        _default_closer = closer
        open_request_scopes()
        set_logger(opts.get("logger"))
        set_process_binding(
            (ExecutionContext(None, MiddlewareChain(_sql_hooks, _log_statement), routing=routing), driver)
        )

    # @implements MDB-1, GEN-6
    @staticmethod
    def create_db_base(
        config: Mapping[str, Any], options: Optional[Mapping[str, Any]] = None, **option_fields: Any
    ) -> "DBBase":
        """Open another database. ``options["connection"]`` is its name — the name its statements carry — and
        the base returned runs ``transaction`` and ``with_writer`` on it. The other options
        are those of :meth:`set_config`; ``logger`` is not used here (the logger is the one of :meth:`set_config`)."""
        opts = _split(options, option_fields)
        _checked(config, {k: v for k, v in opts.items() if k != "logger"}, "DBModel.create_db_base")
        name = opts.get("connection")
        if not isinstance(name, str) or not name:
            raise TypeError("DBModel.create_db_base: options need the name of the database in 'connection'")
        routing, closer, driver = _open(config, opts, name)
        if name in _named:
            close_all_pools([_named[name][1]])
        _named[name] = (routing.registry.pair_for(name), closer)
        open_request_scopes()
        from .leaves import _process_binding

        if _process_binding is None:
            set_process_binding(
                (ExecutionContext(None, MiddlewareChain(_sql_hooks, _log_statement), routing=routing), driver)
            )
        else:
            _process_binding[0].routing.registry.register(name, routing.registry.pair_for(name))
        return DBBase(name, driver)

    # @implements TX-10
    @staticmethod
    def transaction(
        fn: Callable[[], _T], options: Optional[Mapping[str, Any]] = None, db: Optional[str] = None, **option_fields: Any
    ) -> _T:
        """Run ``fn`` in a transaction (one boundary: COMMIT, or ROLLBACK on an error) on the connection named
        ``db`` (``None`` ⇒ the default). ``options`` holds the TypeScript ``TransactionOptions`` fields in
        snake_case (``isolation``, ``retry_on_error``, ``retry_limit``, ``retry_duration``, ``rollback_only``, ``connection``);
        another field fails."""
        ctx, dialect = _bound()
        tx_options = None
        if options or option_fields:
            tx_options = TransactionOptions(**{**(options or {}), **option_fields})
        return transaction(ctx, fn, tx_options, dialect, db)

    # @implements TX-10
    @staticmethod
    def in_transaction(db: Optional[str] = None) -> bool:
        """Is this code in a :meth:`transaction` of the database named ``db`` (``None``: the default)? A transaction the
        application began on its driver does not count, nor does one of another database. It never fails: outside a request,
        and before :meth:`set_config`, it is ``False``."""
        bound = _binding_or_none()
        return bound is not None and in_transaction_of(bound[0], db)

    # @implements TX-7-2, REQ-2
    @staticmethod
    def acquire_connection() -> AcquiredConnection:
        """Take the writer connection of the default database for the request scope, so that connections are taken in the order
        of the calls. Give it to :meth:`transaction` as ``connection``, and end its use with ``release()``."""
        return acquire_connection(_bound()[0])

    # @implements CONF-14
    @staticmethod
    def get_pool() -> Any:
        """The pool the reads of the default database take their connections from, which its writes share unless a writer is
        configured. A connection taken with its ``acquire()`` goes back with ``release(conn)``."""
        return _pool_of(None)

    # @implements RAW-2, TX-9-1
    @staticmethod
    def execute(sql: str, params: Sequence[Any] = (), db: Optional[str] = None) -> RawResult:
        """Run a statement written by hand on the connection named ``db`` (``None`` ⇒ the default), and return its rows
        and its row count. Its values are written ``?``, or ``$1`` on PostgreSQL. In a transaction it is part of it;
        outside one it runs as well, a write too. A statement that may write goes to the writer."""
        return execute_raw(sql, params, db)

    # @implements RAW-1
    @staticmethod
    def query(sql: str, params: Sequence[Any] = (), db: Optional[str] = None) -> Rows:
        """The rows of :meth:`execute`, run inside the ``query`` hooks."""
        return run_method("query", None, lambda s, p: execute_raw(s, p, db).rows, [sql, params])

    # @implements RW-3
    @staticmethod
    def with_writer(fn: Callable[[], _T]) -> _T:
        """Run ``fn`` with the reads of the default database on its writer (read-your-writes)."""
        return with_writer(fn)


# @implements CONF-14
def _pool_of(name: Optional[str]) -> Any:
    routing = _bound()[0].routing
    if routing is None:
        raise ValueError("get_pool(): configure the database with DBModel.set_config()")
    return routing.registry.pair_for(name).reader.driver_pool


# @implements MDB-1, GEN-6
class DBBase:
    """A database made by :meth:`DBModel.create_db_base`: ``transaction``, ``execute``, ``query`` and ``with_writer``
    with the arguments of :class:`DBModel`'s, on this database."""

    # @implements MDB-1, GEN-6
    def __init__(self, name: str, dialect: str) -> None:
        self.name = name
        self._dialect = dialect

    # @implements MDB-1, GEN-6
    def transaction(
        self, fn: Callable[[], _T], options: Optional[Mapping[str, Any]] = None, **option_fields: Any
    ) -> _T:
        ctx = _bound()[0]
        tx_options = None
        if options or option_fields:
            tx_options = TransactionOptions(**{**(options or {}), **option_fields})
        return transaction(ctx, fn, tx_options, self._dialect, self.name)

    # @implements MDB-1, TX-10
    def in_transaction(self) -> bool:
        """:meth:`DBModel.in_transaction` of this database."""
        return DBModel.in_transaction(self.name)

    # @implements TX-7-2, MDB-1
    def acquire_connection(self) -> AcquiredConnection:
        return acquire_connection(_bound()[0], self.name)

    # @implements CONF-14, MDB-1
    def get_pool(self) -> Any:
        return _pool_of(self.name)

    # @implements MDB-1, RAW-2
    def execute(self, sql: str, params: Sequence[Any] = ()) -> RawResult:
        return DBModel.execute(sql, params, self.name)

    # @implements MDB-1, RAW-1
    def query(self, sql: str, params: Sequence[Any] = ()) -> Rows:
        return DBModel.query(sql, params, self.name)

    # @implements MDB-1, GEN-6
    def with_writer(self, fn: Callable[[], _T]) -> _T:
        return with_writer(fn, self.name)
