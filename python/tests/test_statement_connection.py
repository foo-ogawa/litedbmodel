"""Which connection a statement of a generated module runs on: the writer or the reader, the transaction's, or the
database its model names.

The conformance and live-DB setups have one pool and one database, where each of these answers is the same one, so the
pools and the databases are split here."""

from __future__ import annotations

import sqlite3

import pytest

from litedbmodel_runtime import (
    ConnectionRegistry,
    ExecutionContext,
    MiddlewareChain,
    RoutingConfig,
    StatementIntent,
    WriteOutsideTransactionError,
    WriterStickyClock,
    active_sql_middlewares,
    as_context,
    create_middleware,
    reader_writer_pair,
    rt,
    single_pool_pair,
    transaction,
    use,
    with_leaf_transport,
    with_middleware_scope,
    with_transaction,
)
from litedbmodel_runtime import execute as seam_execute
from litedbmodel_runtime.connection_routing import ConnectionPool
from litedbmodel_runtime.driver import SqliteDriver

READ = "SELECT id FROM users"
WRITE = "INSERT INTO users (name) VALUES (?)"


class _RecordingPool(ConnectionPool):
    """A pool that records its label on every acquire and hands out ONE shared raw connection."""

    def __init__(self, label, conn, log):
        self._label = label
        self._conn = conn
        self._log = log

    def acquire(self):
        self._log.append(self._label)
        return self._conn

    def release(self, conn, destroy=False):
        pass


def _memory(*script):
    """The transaction boundary issues BEGIN / COMMIT itself, so the connection is in autocommit."""
    conn = sqlite3.connect(":memory:", isolation_level=None)
    for sql in script:
        conn.execute(sql)
    return conn


def _split(**sticky):
    """A context whose reader and writer are told apart by the log of what was acquired."""
    conn = _memory("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)")
    log: list = []
    registry = ConnectionRegistry.from_default(
        reader_writer_pair(_RecordingPool("reader", conn, log), _RecordingPool("writer", conn, log))
    ).build()
    routing = RoutingConfig(registry, WriterStickyClock(**sticky))
    return ExecutionContext(None, MiddlewareChain(active_sql_middlewares), routing=routing), log


def test_a_write_that_returns_rows_goes_to_the_writer():
    """#207 — a statement's intent picks the pool, not whether it gives rows."""
    ctx, log = _split(use_writer_after_transaction=False)
    returning = lambda: rt.query(f"{WRITE} RETURNING id", ("A",), ("id",), write=True)  # noqa: E731
    summary = lambda: rt.execute(WRITE, ("B",))  # noqa: E731

    def body():
        rt.query(READ, (), ("id",))
        # A write outside a transaction takes no connection at all.
        for write in (returning, summary):
            with pytest.raises(WriteOutsideTransactionError):
                write()
        assert log == ["reader"]
        results = transaction(ctx, lambda: (returning(), summary()), None, "sqlite")
        assert (list(results[0]), results[1]) == ([(1,)], {"changes": 1, "lastInsertRowid": 2})
        assert log == ["reader", "writer"]

    with_leaf_transport(ctx, "sqlite", body)


def test_a_transaction_opens_on_the_writer_and_is_seam_visible():
    """#215 — a transaction is one connection, the WRITER's; its control statements go through the middleware, and its
    COMMIT arms writer-sticky."""
    clock = [1_000_000]
    ctx, pools = _split(use_writer_after_transaction=True, writer_sticky_duration=5000, now=lambda: clock[0])
    seen: list = []
    read = lambda: rt.query(READ, (), ("id",))  # noqa: E731

    def observe(_state, next_, sql, params):
        seen.append(sql)
        return next_(sql, params)

    def body():
        use(create_middleware(execute=observe))
        read()
        with_transaction(ctx, lambda _tx: (read(), rt.execute(WRITE, ("A",))))
        clock[0] += 100
        read()

    with_middleware_scope(lambda: with_leaf_transport(ctx, "sqlite", body))
    assert pools == ["reader", "writer", "writer"]
    assert seen == [READ, "BEGIN", READ, WRITE, "COMMIT", READ]


# ── #217 the named database ───────────────────────────────────────────────────

IN_A = "SELECT v FROM only_in_a"
IN_B = "SELECT v FROM only_in_b ORDER BY v"


def _named():
    """Two databases, `default` (A) and `B`. Each has a table the other lacks, so a statement on the wrong one sees no
    table at all."""
    log: list = []
    a = _memory("CREATE TABLE only_in_a (v TEXT)", "INSERT INTO only_in_a VALUES ('a')")
    b = _memory("CREATE TABLE only_in_b (v TEXT)", "INSERT INTO only_in_b VALUES ('Ada'), ('Bob')")
    registry = (
        ConnectionRegistry.from_default(single_pool_pair(_RecordingPool("A", a, log)))
        .add("B", single_pool_pair(_RecordingPool("B", b, log)))
        .build()
    )
    routing = RoutingConfig(registry, WriterStickyClock(use_writer_after_transaction=False))
    return ExecutionContext(None, MiddlewareChain(), routing=routing), log


def _read(ctx, sql, db):
    return [v for (v,) in with_leaf_transport(ctx, "sqlite", lambda: rt.query(sql, (), ("v",), db=db))]


def test_a_named_database_serves_the_statement():
    ctx, log = _named()
    assert _read(ctx, IN_B, "B") == ["Ada", "Bob"]
    assert _read(ctx, IN_A, None) == ["a"]
    assert log == ["B", "A"]
    with pytest.raises(Exception, match="only_in_b"):
        _read(ctx, IN_B, None)
    with pytest.raises(ValueError, match="no connection registered under name 'ghost'"):
        _read(ctx, IN_B, "ghost")


def test_a_named_database_inside_a_transaction_must_agree():
    """A transaction is ONE connection on ONE database: a statement that names another is LOUD, and one that names
    none, or the transaction's own, runs."""
    ctx, log = _named()

    def on_default(tx):
        assert _read(tx, IN_A, None) == ["a"]
        with pytest.raises(ValueError, match="transaction opened on 'default'"):
            _read(tx, IN_B, "B")
        with pytest.raises(ValueError, match="names connection 'ghost'"):
            _read(tx, IN_B, "ghost")

    def on_b(tx):
        assert _read(tx, IN_B, "B") == _read(tx, IN_B, None) == ["Ada", "Bob"]
        with pytest.raises(ValueError, match="transaction opened on 'B'"):
            _read(tx, IN_A, "default")

    with_transaction(ctx, on_default)
    with_transaction(ctx.with_connection_name("B"), on_b)
    assert log == ["A", "B"], "one connection per transaction, each on its own database"


def test_a_name_without_a_registry_is_loud():
    """A context over one driver has nothing to resolve a name against, inside a transaction and outside it."""
    ctx = as_context(SqliteDriver(_memory("CREATE TABLE t (v TEXT)")))

    def check(c):
        with pytest.raises(ValueError, match="names connection 'analytics'"):
            _read(c, "SELECT v FROM t", "analytics")
        assert _read(c, "SELECT v FROM t", None) == []

    check(ctx)
    with_transaction(ctx, check)


def test_a_read_only_context_of_a_transaction_keeps_the_name_of_its_database():
    ctx, log = _named()

    def body(tx):
        for c in (tx, tx.with_read_only()):
            assert len(seam_execute(c, IN_B, [], StatementIntent(False, "B"))) == 2
            assert len(seam_execute(c, IN_B, [], StatementIntent(False, None))) == 2
            with pytest.raises(ValueError, match="transaction opened on 'B'"):
                seam_execute(c, IN_A, [], StatementIntent(False, "default"))

    with_transaction(ctx.with_connection_name("B"), body)
    assert log == ["B"]
