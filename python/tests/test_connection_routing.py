"""Phase C (#90, python) — connection routing + config UNIT tests (no live DB).

Pure-logic proofs of the completion of ``connection_for(intent)``'s resolution (design §3 steps 2-4)
and the C3 config surface, mirroring the pure blocks of the TS ``ConnectionRouting.test.ts`` (#87):

  - resolve_connection_config defaults (C3);
  - resolve_pool routing order: named-DB → write=writer / read=reader → withWriter of the database (C1+C2);
  - ConnectionRegistry loud-fail on an unknown name (C2);
  - build_routing_config CONSTRUCTS pools via the factory with the resolved sizing (C3).

Each behavioral assertion has a faithful-mutation RED proof (break the routing/config ⇒ the
assertion flips) so the test is not vacuous. The live-DB proofs (real PG:5433 + MySQL:3307, incl. the
maxPool-sole-cap RED + queryTimeout firing) are in test_connection_routing_livedb.py.
"""

from __future__ import annotations

import sys

from litedbmodel_runtime import ConnectionConfig, ConnectionSetup, RoutingConfig, build_routing_config, with_writer
from litedbmodel_runtime.connection_routing import (
    ConnectionRegistry,
    ConnectionRegistryBuilder,
    ReaderWriterPools,
    resolve_connection_config,
    resolve_pool,
    single_pool_pair,
)
from litedbmodel_runtime.connection_routing import (
    ConnectionPool,
    RawConnectionPool,
    PoolConnection,
)
from litedbmodel_runtime.driver import row_dicts
from litedbmodel_runtime.exec_context import StatementIntent

import pytest


# ── A fake in-memory pool (label-recording; no real DB) ─────────────────────────


class _FakePool(ConnectionPool):
    """A ConnectionPool that hands out a labeled sentinel and records every acquire/release. Used to
    assert WHICH pool a routing decision selected without any DB contact."""

    def __init__(self, label):
        self.label = label
        self.acquired = []
        self.released = []  # (conn, destroy)

    def acquire(self):
        self.acquired.append(self.label)
        return {"_pool": self.label, "_cursors": []}

    def release(self, conn, destroy=False):
        self.released.append((conn.get("_pool"), destroy))


# ── C3: resolve defaults ────────────────────────────────────────────────────────


# @verifies CONF-8, CONF-11
def test_resolve_connection_config_defaults():
    r = resolve_connection_config()
    assert r.driver == "postgres"
    assert r.query_timeout == 0
    assert r.keep_alive is False
    assert r.keep_alive_initial_delay_millis == 10000
    assert r.min_pool == 0
    assert r.max_pool == 10
    assert r.connect_timeout_millis == 30000
    assert r.idle_timeout_millis == 10000
    assert r.search_path is None and r.charset is None
    r3 = resolve_connection_config(ConnectionConfig(connect_timeout_millis=250, idle_timeout_millis=400))
    assert (r3.connect_timeout_millis, r3.idle_timeout_millis) == (250, 400)
    # Overrides pass through with the same field names.
    r2 = resolve_connection_config(
        ConnectionConfig(driver="mysql", max_pool=2, min_pool=1, query_timeout=250, keep_alive=True, search_path="app", charset="utf8mb4")
    )
    assert (r2.driver, r2.max_pool, r2.min_pool, r2.query_timeout, r2.keep_alive, r2.search_path, r2.charset) == (
        "mysql",
        2,
        1,
        250,
        True,
        "app",
        "utf8mb4",
    )


# ── C3: session statements per dialect ──────────────────────────────────────────


# @verifies CONF-8, TX-6
def test_postgres_startup_carries_the_statement_timeout_search_path_and_encoding():
    from litedbmodel_runtime.connection_routing import _pg_connect_kwargs

    kwargs = _pg_connect_kwargs(
        resolve_connection_config(
            ConnectionConfig(driver="postgres", query_timeout=250, search_path="my schema\\x,\tpublic", charset="UTF8")
        )
    )
    assert kwargs["options"] == "-c statement_timeout=250 -c search_path=my\\ schema\\\\x,\\\tpublic"
    assert kwargs["client_encoding"] == "UTF8"


# ── C1+C2: resolve_pool routing order ───────────────────────────────────────────


def _routing(reader, writer, name_pairs=None):
    builder = ConnectionRegistryBuilder().add("default", ReaderWriterPools(reader, writer))
    if name_pairs:
        for n, p in name_pairs.items():
            builder.add(n, p)
    return RoutingConfig(builder.build())


# @verifies RW-1-01
def test_resolve_pool_read_reader_write_writer():
    reader, writer = _FakePool("reader"), _FakePool("writer")
    routing = _routing(reader, writer)
    assert resolve_pool(StatementIntent(write=False), routing) is reader
    assert resolve_pool(StatementIntent(write=True), routing) is writer

    # MUTATION (RED): collapse the split to ONE pool → read no longer distinguishable from write.
    solo = _FakePool("solo")
    mrouting = _routing(solo, solo)
    assert resolve_pool(StatementIntent(write=False), mrouting) is resolve_pool(StatementIntent(write=True), mrouting)


# @verifies GEN-6, GEN-6-01
def test_resolve_pool_named_db():
    a_reader, a_writer = _FakePool("A"), _FakePool("A")
    b_reader, b_writer = _FakePool("B"), _FakePool("B")
    routing = _routing(a_reader, a_writer, name_pairs={"B": ReaderWriterPools(b_reader, b_writer)})
    # Untagged → default (A); tagged "B" → B.
    assert resolve_pool(StatementIntent(write=False), routing) is a_reader
    assert resolve_pool(StatementIntent(write=False, db="B"), routing) is b_reader

    # MUTATION (RED): if routing IGNORED intent.db, the "B"-tagged read would land on A (a_reader), not b_reader.
    assert resolve_pool(StatementIntent(write=False, db="B"), routing) is not a_reader


# @verifies GEN-6, GEN-6-1
def test_registry_unknown_name_is_loud():
    a = _FakePool("A")
    routing = _routing(a, a)
    with pytest.raises(ValueError, match=r"no connection registered under name 'ghost'"):
        resolve_pool(StatementIntent(write=False, db="ghost"), routing)


# @verifies RW-3, RW-2
@pytest.mark.no_ambient_scope
def test_resolve_pool_with_writer_scope():
    reader, writer = _FakePool("reader"), _FakePool("writer")
    routing = _routing(reader, writer)

    # Plain read → reader.
    assert resolve_pool(StatementIntent(write=False), routing) is reader

    # Inside with_writer → a read routes to the WRITER (read-your-writes).
    def inside():
        return resolve_pool(StatementIntent(write=False), routing)

    assert with_writer(inside) is writer

    # MUTATION (RED): OUTSIDE with_writer the same read lands on the reader (proves the scope diverts).
    assert resolve_pool(StatementIntent(write=False), routing) is reader


# @verifies RW-3, MDB-1
@pytest.mark.no_ambient_scope
def test_with_writer_of_one_database_leaves_the_reads_of_another_on_its_reader():
    a_reader, a_writer = _FakePool("A reader"), _FakePool("A writer")
    b_reader, b_writer = _FakePool("B reader"), _FakePool("B writer")
    routing = _routing(a_reader, a_writer, name_pairs={"B": ReaderWriterPools(b_reader, b_writer)})

    def reads():
        return (
            resolve_pool(StatementIntent(write=False), routing).label,
            resolve_pool(StatementIntent(write=False, db="B"), routing).label,
        )

    assert with_writer(reads) == ("A writer", "B reader")  # no db: the default database only
    assert with_writer(reads, "B") == ("A reader", "B writer")


# ── C3: build_routing_config constructs pools via the factory with resolved sizing ──


# @verifies CONF-8, RW-1
def test_build_routing_config_constructs_via_factory():
    captured = {}

    def fake_factory(config, role):
        captured["max_pool"] = config.max_pool
        captured["min_pool"] = config.min_pool
        captured["keep_alive"] = config.keep_alive
        captured["role"] = role
        closed = {"v": False}
        pool = _FakePool("built")

        def close():
            closed["v"] = True

        pool._closed = closed
        return pool, close

    routing, close = build_routing_config(
        [ConnectionSetup(pool_factory=fake_factory, config=ConnectionConfig(driver="postgres", max_pool=2, min_pool=1, keep_alive=True))]
    )
    # The factory was called with the RESOLVED sizing (config is the sole cap source).
    assert captured == {"max_pool": 2, "min_pool": 1, "keep_alive": True, "role": "reader"}
    # single default connection, reader IS writer (one constructed pool).
    pair = routing.registry.pair_for(None)
    assert pair.reader is pair.writer
    # close() closes the constructed pool.
    close()

    # MUTATION (RED): DELETE max_pool ⇒ the factory sees the DEFAULT cap (10), not 2 — so max_pool is
    # the load-bearing, sole cap source (a dead key would still show 2 here).
    captured.clear()
    build_routing_config([ConnectionSetup(pool_factory=fake_factory, config=ConnectionConfig(driver="postgres"))])
    assert captured["max_pool"] == 10  # default, not 2 ⇒ config max_pool genuinely drives the cap


# @verifies RW-1
def test_build_routing_config_separate_writer():
    calls = []

    def fake_factory(config, role):
        calls.append(role)
        return _FakePool(role), (lambda: None)

    routing, _close = build_routing_config(
        [ConnectionSetup(pool_factory=fake_factory, config=ConnectionConfig(driver="postgres"), separate_writer=True)]
    )
    assert calls == ["reader", "writer"]  # a distinct writer pool was constructed
    pair = routing.registry.pair_for(None)
    assert pair.reader is not pair.writer


# @verifies CONF-1
def test_build_routing_config_empty_is_loud():
    with pytest.raises(ValueError, match="at least one connection setup"):
        build_routing_config([])


# ── PoolConnection runs on a routed pool (byte-identical acquire-run-release) ────


# @verifies MW-4
def test_pool_connection_acquire_release_per_statement():
    # A RawConnectionPool over a tiny in-memory sqlite exercises the real _conn_all / _conn_run path.
    import sqlite3
    from litedbmodel_runtime.driver import _ConnectionPool

    def factory():
        c = sqlite3.connect(":memory:")
        c.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)")
        c.commit()
        return c

    # One shared connection (pool size 1) so the row persists across acquire/release.
    raw = _ConnectionPool(factory, 1)
    pool = RawConnectionPool(raw, lambda s: s, emulate_returning=False)  # sqlite uses ? natively
    conn = PoolConnection(pool)
    conn.run("INSERT INTO t (id, v) VALUES (?, ?)", [1, "a"])
    rows = row_dicts(conn.execute("SELECT v FROM t WHERE id = ?", [1]))
    assert rows == [{"v": "a"}]
    raw.close()


# ── #225: acquire is BOUNDED — an unreachable DB fails in finite time, never an indefinite hang ──


# @verifies CONF-8
def test_acquire_failed_open_releases_the_slot_no_capacity_shrink():
    """A failed open (connection refused) must NOT consume a pool slot. This is the #225 hang trigger:
    the old acquire incremented `_opened` BEFORE calling the factory and never rolled it back, so after
    `max` connect-refused failures the pool believed it was full and the next acquire fell through to an
    UNBOUNDED wait for a connection that would never come. Here every one of many failed opens raises the
    factory error and leaves `_opened` at 0 — proving the slot is released, so an unreachable DB stays a
    fast, repeatable failure (the run-gate phase-2 shape: N vectors, each a bounded FAIL, no hang).
    """
    from litedbmodel_runtime.driver import _ConnectionPool

    def refusing_factory():
        raise RuntimeError("connection refused")  # stands in for psycopg/pymysql OperationalError

    # Tiny acquire_timeout so that IF the leak regressed the fall-through wait returns quickly (as a
    # TimeoutError) instead of hanging the suite — the assertion below still distinguishes the two.
    pool = _ConnectionPool(refusing_factory, max_size=3, acquire_timeout=0.2)
    for _ in range(3 * 4):  # far more than max_size — a leak would exhaust capacity after `max` tries
        with pytest.raises(RuntimeError, match="connection refused"):
            pool.acquire()
        assert pool._opened == 0  # the reserved slot was released on the failed open (no shrink)
    # MUTATION (RED) — if the failed-open rollback were removed, `_opened` would climb to 3 and the 4th
    # acquire would raise TimeoutError (not "connection refused"), so the `pytest.raises` above flips.


# @verifies CONF-8
def test_acquire_wait_is_bounded_raises_timeout_not_hang():
    """When the pool is genuinely at capacity and no connection is ever released, acquire must raise a
    clear TimeoutError in finite time — the old unbounded `_free.get()` blocked forever (#225)."""
    import time

    from litedbmodel_runtime.driver import _ConnectionPool

    def ok_factory():
        return object()  # a dummy "connection" — this test never uses it, only checks it out

    pool = _ConnectionPool(ok_factory, max_size=2, acquire_timeout=0.3)
    pool.acquire()
    pool.acquire()  # both slots checked out and never released ⇒ genuine exhaustion
    t0 = time.monotonic()
    with pytest.raises(TimeoutError, match="acquire timed out after"):
        pool.acquire()  # the old code hung here forever
    elapsed = time.monotonic() - t0
    assert 0.3 <= elapsed < 5.0  # bounded ≈ acquire_timeout (not instant, not a hang)


# @verifies CONF-8
def test_acquire_wait_succeeds_when_a_connection_is_released_in_time():
    """The bound must NOT break legitimate waiting: a waiter blocked on a full pool still gets the
    connection a concurrent release returns, as long as it arrives within the timeout budget."""
    import threading
    import time

    from litedbmodel_runtime.driver import _ConnectionPool

    def ok_factory():
        return object()

    pool = _ConnectionPool(ok_factory, max_size=1, acquire_timeout=5.0)
    held = pool.acquire()  # the single slot is now checked out
    releaser = threading.Timer(0.2, lambda: pool.release(held))
    releaser.start()
    t0 = time.monotonic()
    got = pool.acquire()  # blocks until the timer releases, then succeeds (no timeout)
    releaser.join()
    assert got is held  # the SAME connection came back through the wait
    assert time.monotonic() - t0 < 5.0


# @verifies CONF-8
def test_connect_timeout_reaches_both_drivers_connect():
    """``connect_timeout_millis`` bounds the driver's own connect: PyMySQL takes fractional seconds,
    psycopg whole seconds (rounded UP, so the bound is never shorter than configured); 0 is no limit."""
    from litedbmodel_runtime.connection_routing import _mysql_connect_kwargs, _pg_connect_kwargs

    pg = resolve_connection_config(ConnectionConfig(driver="postgres", connect_timeout_millis=2500))
    my = resolve_connection_config(ConnectionConfig(driver="mysql", connect_timeout_millis=2500))
    assert _pg_connect_kwargs(pg)["connect_timeout"] == 3
    assert _mysql_connect_kwargs(my)["connect_timeout"] == 2.5
    # 0 ⇒ no limit: psycopg's own reading of 0, and PyMySQL's largest accepted value.
    pg0 = resolve_connection_config(ConnectionConfig(driver="postgres", connect_timeout_millis=0))
    my0 = resolve_connection_config(ConnectionConfig(driver="mysql", connect_timeout_millis=0))
    assert _pg_connect_kwargs(pg0)["connect_timeout"] == 0
    assert _mysql_connect_kwargs(my0)["connect_timeout"] == 31536000


# @verifies CONF-11
def test_idle_connection_is_closed_by_the_pool():
    """A released connection left unused for ``idle_timeout`` is closed and its slot freed, with no
    acquire needed to notice; a connection that is still checked out is not touched."""
    import time

    from litedbmodel_runtime.driver import _ConnectionPool

    class _Conn:
        closed = False

        def close(self):
            self.closed = True

    pool = _ConnectionPool(_Conn, max_size=2, idle_timeout=0.2)
    idle, held = pool.acquire(), pool.acquire()
    pool.release(idle)
    deadline = time.monotonic() + 5.0
    while not idle.closed and time.monotonic() < deadline:
        time.sleep(0.02)
    assert idle.closed and not held.closed
    assert pool._opened == 1 and pool._free == []  # the idle one's slot is free again
    pool.release(held)
    assert pool.acquire() is held  # reused before its idle time ran out ⇒ still open
    assert not held.closed
    pool.close()


# ── request scope: one connection per pool, the writer to the end of the scope once used ──────────


def _scope_fixture(served=None):
    """A routed ctx over a reader pool and a writer pool of in-memory sqlite connections, with the
    number of connections each pool has opened. With ``served``, each connection has a table ``t``, and
    the list receives each statement with the name of the pool whose connection ran it."""
    import sqlite3

    from litedbmodel_runtime.driver import _ConnectionPool
    from litedbmodel_runtime.exec_context import ExecutionContext, MiddlewareChain

    def pool_of(name):
        def factory():
            c = sqlite3.connect(":memory:", check_same_thread=False)
            c.isolation_level = None
            if served is not None:
                c.execute("CREATE TABLE t (v TEXT)")
                c.set_trace_callback(lambda sql: served.append((name, sql)))
            return c

        raw = _ConnectionPool(factory, 4)
        return raw, RawConnectionPool(raw, lambda s: s, emulate_returning=False)

    reader_raw, reader = pool_of("reader")
    writer_raw, writer = pool_of("writer")
    routing = RoutingConfig(
        ConnectionRegistryBuilder().add("default", ReaderWriterPools(reader, writer)).build()
    )
    return ExecutionContext(None, MiddlewareChain(), routing=routing), reader_raw, writer_raw


# @verifies REQ-2-01, REQ-1-01, FR-005-01, FR-006-02
@pytest.mark.no_ambient_scope
def test_scope_uses_one_connection_per_pool_and_returns_it_at_the_end_sqlite():
    from litedbmodel_runtime.driver import run_in_connection_scope
    from litedbmodel_runtime.exec_context import execute

    ctx, reader_raw, writer_raw = _scope_fixture()

    def reads():
        for i in range(3):
            assert execute(ctx, "SELECT ? AS v", [i]) == [{"v": i}]
        assert (reader_raw._opened, len(reader_raw._free)) == (1, 0)  # held by the scope
        assert writer_raw._opened == 0  # a pool no statement used is not touched

    run_in_connection_scope(reads)
    assert (reader_raw._opened, len(reader_raw._free)) == (1, 1)  # returned at the end of the scope
    # after the scope there is none: a statement outside any scope is an error
    from litedbmodel_runtime import SqlOutsideScopeError

    with pytest.raises(SqlOutsideScopeError, match="LiteDBModelMiddleware"):
        execute(ctx, "SELECT 1", [])


# @verifies RW-2
@pytest.mark.no_ambient_scope
def test_scope_after_a_write_and_a_transaction_reads_on_the_writer_connection():
    from litedbmodel_runtime.driver import run_in_connection_scope
    from litedbmodel_runtime.exec_context import execute, run, transaction

    ctx, reader_raw, writer_raw = _scope_fixture()

    def body():
        execute(ctx, "SELECT 1", [])  # a read before any write: the reader connection
        assert (reader_raw._opened, writer_raw._opened) == (1, 0)
        transaction(ctx, lambda: run(_tx(), "CREATE TABLE t (id INTEGER)", []), dialect_name="sqlite")
        # COMMIT did not return the writer connection to its pool
        assert (writer_raw._opened, len(writer_raw._free)) == (1, 0)
        # later reads follow the writer: they see the table made on the writer's in-memory connection
        assert execute(ctx, "SELECT count(*) AS n FROM t", []) == [{"n": 0}]
        assert (reader_raw._opened, writer_raw._opened) == (1, 1)

    def _tx():
        from litedbmodel_runtime.exec_context import current_context

        return current_context(ctx)

    run_in_connection_scope(body)
    assert (len(reader_raw._free), len(writer_raw._free)) == (1, 1)  # both returned at the end




# @verifies TX-9-1
@pytest.mark.no_ambient_scope
def test_a_read_after_a_raw_write_outside_a_transaction_goes_to_the_writer():
    from litedbmodel_runtime import Middleware
    from litedbmodel_runtime.middleware import raw_execute

    served = []
    ctx, _reader_raw, _writer_raw = _scope_fixture(served)

    def request():
        raw_execute(ctx, "SELECT v FROM t")
        raw_execute(ctx, "INSERT INTO t VALUES ('raw')")
        assert raw_execute(ctx, "SELECT v FROM t").rows == [{"v": "raw"}]

    Middleware.run(request)
    assert served == [
        ("reader", "SELECT v FROM t"),
        ("writer", "INSERT INTO t VALUES ('raw')"),
        ("writer", "SELECT v FROM t"),
    ]


# @verifies TX-9-1
@pytest.mark.no_ambient_scope
def test_a_ddl_statement_outside_a_transaction_goes_to_the_writer():
    from litedbmodel_runtime import Middleware
    from litedbmodel_runtime.middleware import raw_execute

    served = []
    ctx, _reader_raw, _writer_raw = _scope_fixture(served)

    def request():
        raw_execute(ctx, "SELECT v FROM t")
        raw_execute(ctx, "CREATE TABLE u (v TEXT)")
        assert raw_execute(ctx, "SELECT v FROM u").rows == []  # only the writer has the table

    Middleware.run(request)
    assert served == [
        ("reader", "SELECT v FROM t"),
        ("writer", "CREATE TABLE u (v TEXT)"),
        ("writer", "SELECT v FROM u"),
    ]


# @verifies FR-018-01
@pytest.mark.no_ambient_scope
def test_the_first_read_of_the_request_after_one_that_wrote_goes_to_the_reader_sqlite():
    from litedbmodel_runtime import Middleware
    from litedbmodel_runtime.exec_context import current_context, execute, run, transaction

    ctx, reader_raw, writer_raw = _scope_fixture()

    def tables():
        return execute(ctx, "SELECT count(*) AS n FROM sqlite_master", [])

    def writes_and_reads():
        transaction(ctx, lambda: run(current_context(ctx), "CREATE TABLE t (id INTEGER)", []), dialect_name="sqlite")
        assert tables() == [{"n": 1}]  # the writer, which alone has the table
        assert (reader_raw._opened, writer_raw._opened) == (0, 1)

    def reads():
        # FR-018: the next request does not inherit the writer of the request before it
        assert tables() == [{"n": 0}]
        assert (reader_raw._opened, writer_raw._opened) == (1, 1)

    # one request after the other in one thread
    Middleware.run(writes_and_reads)
    Middleware.run(reads)


# @verifies REQ-4
@pytest.mark.no_ambient_scope
def test_middleware_run_inside_a_scope_uses_its_connection_until_the_outer_end():
    from litedbmodel_runtime import Middleware
    from litedbmodel_runtime.exec_context import execute

    ctx, reader_raw, _writer_raw = _scope_fixture()

    def read():
        assert execute(ctx, "SELECT 1 AS v", []) == [{"v": 1}]
        assert (reader_raw._opened, len(reader_raw._free)) == (1, 0)  # the one connection, and it is held

    def outer():
        read()
        Middleware.run(read)
        assert (reader_raw._opened, len(reader_raw._free)) == (1, 0)  # the inner end gives nothing back
        read()

    # docs/architecture.md@87c4c954 lines 530-531: the same connections, given back when the outer scope ends
    Middleware.run(outer)
    assert (reader_raw._opened, len(reader_raw._free)) == (1, 1)


# ── LiteDBModelMiddleware: every request is a connection scope ───────────────────────────


def _web_fixture(tmp_path):
    """A routed ctx over ONE file-backed sqlite pool (reader IS writer), with a table ``t``."""
    import sqlite3

    from litedbmodel_runtime.driver import _ConnectionPool
    from litedbmodel_runtime.exec_context import ExecutionContext, MiddlewareChain

    path = str(tmp_path / "web.db")
    setup = sqlite3.connect(path)
    setup.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)")
    setup.commit()
    setup.close()

    def factory():
        c = sqlite3.connect(path, check_same_thread=False)
        c.isolation_level = None
        return c

    raw = _ConnectionPool(factory, 4)
    routing = RoutingConfig(
        ConnectionRegistry({"default": single_pool_pair(RawConnectionPool(raw, lambda s: s, emulate_returning=False))}),
    )
    return ExecutionContext(None, MiddlewareChain(), routing=routing), raw


def _starlette_app(routes):
    from starlette.applications import Starlette
    from starlette.routing import Route

    from litedbmodel_runtime import LiteDBModelMiddleware

    app = Starlette(routes=[Route(p, h) for p, h in routes])
    app.add_middleware(LiteDBModelMiddleware)
    return app


# @verifies FR-006-01, REQ-2-01
@pytest.mark.no_ambient_scope
def test_readme_example_one_request_one_connection_and_it_returns_postgres(monkeypatch):
    """The README's first example: ``DBModel.set_config`` once at start-up, the generated function (its leaf
    here) called as it is in a sync handler, one transaction through ``DBModel.transaction``, and
    ``app.add_middleware(LiteDBModelMiddleware)`` — one request, one connection, returned after the
    response."""
    import os

    from starlette.responses import JSONResponse
    from starlette.testclient import TestClient

    from litedbmodel_runtime import DBModel
    from litedbmodel_runtime import leaves

    if os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1":
        pytest.skip("set LITEDBMODEL_TX_ISOLATION=1 + docker up")

    DBModel.set_config(
        {
            "driver": "postgres",
            "host": os.environ.get("TEST_DB_HOST", "localhost"),
            "port": int(os.environ.get("TEST_DB_PORT", "5433")),
            "database": os.environ.get("TEST_DB_NAME", "testdb"),
            "user": os.environ.get("TEST_DB_USER", "testuser"),
            "password": os.environ.get("TEST_DB_PASSWORD", "testpass"),
            "max": 4,
        }
    )
    try:
        ctx, _dialect = leaves._process_binding
        raw = ctx.routing.registry.pair_for(None).reader._pool
        seen = []

        def find(n):  # what a generated function calls
            return row_dicts(leaves.execute_sql(**{"sql": "SELECT ? AS n", "params": [n]}))

        def handler(request):  # a sync handler: Starlette runs it in its thread pool
            rows = find(1)
            DBModel.transaction(lambda: (find(2), find(3)))
            rows += find(4)
            seen.append((raw._opened, len(raw._free)))
            return JSONResponse({"n": [int(r["n"]) for r in rows]})

        with TestClient(_starlette_app([("/", handler)])) as client:
            assert client.get("/").json() == {"n": [1, 4]}
        assert seen == [(1, 0)]  # all of the request's SQL on one connection
        assert (raw._opened, len(raw._free)) == (1, 1)  # returned after the response
    finally:
        leaves.set_process_binding(None)


# @verifies FR-006-01, REQ-2-01, FR-005-01, FR-006-03
@pytest.mark.no_ambient_scope
def test_asgi_concurrent_requests_use_separate_connections_and_rollback_is_isolated_sqlite(tmp_path):
    import asyncio
    import threading

    import httpx
    from starlette.responses import JSONResponse

    from litedbmodel_runtime.exec_context import execute, run, transaction, current_context

    ctx, raw = _web_fixture(tmp_path)
    a_wrote, b_read = threading.Event(), threading.Event()

    def a(request):
        def body():
            run(current_context(ctx), "INSERT INTO t (id) VALUES (1)", [])
            a_wrote.set()
            assert b_read.wait(10)  # B reads while A's transaction is open
            raise RuntimeError("roll back")

        try:
            transaction(ctx, body, dialect_name="sqlite")
        except RuntimeError:
            pass
        return JSONResponse({})

    def b(request):
        assert a_wrote.wait(10)
        before = execute(ctx, "SELECT count(*) AS n FROM t", [])
        b_read.set()
        # B's own insert waits for A's lock (A rolls back), then commits
        transaction(ctx, lambda: run(current_context(ctx), "INSERT INTO t (id) VALUES (2)", []), dialect_name="sqlite")
        return JSONResponse({"before": before[0]["n"]})

    app = _starlette_app([("/a", a), ("/b", b)])

    async def go():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            return await asyncio.gather(c.get("/a"), c.get("/b"))

    ra, rb = asyncio.run(go())
    assert (ra.status_code, rb.status_code) == (200, 200)
    assert rb.json() == {"before": 0}  # A's uncommitted row was invisible to B
    assert raw._opened == 2  # two requests, two connections
    assert len(raw._free) == 2  # both returned
    import sqlite3

    c = sqlite3.connect(str(tmp_path / "web.db"))
    assert c.execute("SELECT id FROM t").fetchall() == [(2,)]  # A rolled back, B committed
    c.close()


# @verifies REQ-2-01
@pytest.mark.no_ambient_scope
def test_asgi_connection_returns_when_the_client_disconnects(tmp_path):
    import asyncio

    from litedbmodel_runtime import LiteDBModelMiddleware
    from litedbmodel_runtime.exec_context import execute

    ctx, raw = _web_fixture(tmp_path)
    started = []

    async def inner(scope, receive, send):
        execute(ctx, "SELECT 1", [])
        started.append(len(raw._free))
        while True:  # wait for the client to go away
            msg = await receive()
            if msg["type"] == "http.disconnect":
                return

    app = LiteDBModelMiddleware(inner)
    scope = {"type": "http", "method": "GET", "path": "/", "headers": []}

    async def go_disconnect():
        q = asyncio.Queue()
        await q.put({"type": "http.request", "body": b"", "more_body": False})

        async def send(_m):
            pass

        task = asyncio.ensure_future(app(scope, q.get, send))
        await asyncio.sleep(0.05)
        assert (raw._opened, len(raw._free)) == (1, 0)  # held while the request is open
        await q.put({"type": "http.disconnect"})
        await task

    asyncio.run(go_disconnect())
    assert (raw._opened, len(raw._free)) == (1, 1)

    async def go_cancel():
        async def send(_m):
            pass

        async def receive():
            await asyncio.sleep(3600)

        task = asyncio.ensure_future(app(scope, receive, send))
        await asyncio.sleep(0.05)
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

    asyncio.run(go_cancel())
    assert len(raw._free) == 1  # the one connection is back again


# @verifies REQ-2-01, FR-005-04
@pytest.mark.no_ambient_scope
def test_scope_one_connection_for_parallel_threads_and_tasks_and_a_leftover_statement_sqlite(tmp_path):
    import asyncio
    import contextvars
    import threading

    from litedbmodel_runtime.driver import connection_scope
    from litedbmodel_runtime.exec_context import execute

    ctx, raw = _web_fixture(tmp_path)

    def read():
        execute(ctx, "SELECT 1", [])

    leftover = {}

    with connection_scope():
        # threads carrying the request's context
        threads = [threading.Thread(target=contextvars.copy_context().run, args=(read,)) for _ in range(4)]
        [t.start() for t in threads]
        [t.join() for t in threads]

        # asyncio tasks of the same request
        async def tasks():
            await asyncio.gather(*[asyncio.to_thread(read) for _ in range(4)])

        asyncio.run(tasks())
        assert (raw._opened, len(raw._free)) == (1, 0)  # still the one connection
        leftover["ctx"] = contextvars.copy_context()  # a statement that outlives the scope
    assert (raw._opened, len(raw._free)) == (1, 1)
    leftover["ctx"].run(read)  # not failed: runs on a connection of its own, which goes back to the pool
    assert len(raw._free) == 1


# @verifies REQ-2, TX-1, FR-005-04
@pytest.mark.no_ambient_scope
def test_a_statement_of_another_thread_waits_for_the_transaction_and_is_no_part_of_it_sqlite(tmp_path):
    import contextvars
    import threading
    import time

    from litedbmodel_runtime.driver import connection_scope
    from litedbmodel_runtime.exec_context import current_context, execute, run, transaction

    ctx, _raw = _web_fixture(tmp_path)
    seen = []

    def beside():
        seen.append(execute(ctx, "SELECT count(*) AS n FROM t", [])[0]["n"])
        run(ctx, "INSERT INTO t (id) VALUES (2)", [])

    with connection_scope():
        outside = contextvars.copy_context()  # of the request, before the transaction
        thread = threading.Thread(target=outside.run, args=(beside,))

        def body():
            run(current_context(ctx), "INSERT INTO t (id) VALUES (1)", [])
            thread.start()
            time.sleep(0.05)
            assert (seen, thread.is_alive()) == ([], True)  # it waits
            raise ValueError("roll back")

        with pytest.raises(ValueError, match="roll back"):
            transaction(ctx, body, dialect_name="sqlite")
        thread.join()
        assert seen == [0]  # nothing uncommitted
        assert [r["id"] for r in execute(ctx, "SELECT id FROM t", [])] == [2]  # and not rolled back


# @verifies REQ-1-01
@pytest.mark.no_ambient_scope
def test_a_transaction_and_with_writer_outside_a_scope_are_scopes_by_themselves(tmp_path):
    from litedbmodel_runtime import SqlOutsideScopeError
    from litedbmodel_runtime.driver import current_connection_scope
    from litedbmodel_runtime.exec_context import execute, run, transaction, current_context

    ctx, raw = _web_fixture(tmp_path)

    def outside():
        with pytest.raises(SqlOutsideScopeError):
            execute(ctx, "SELECT 1", [])
        transaction(ctx, lambda: run(current_context(ctx), "INSERT INTO t (id) VALUES (7)", []), dialect_name="sqlite")
        assert current_connection_scope() is None
        with_writer(lambda: execute(ctx, "SELECT count(*) AS n FROM t", []))

    outside()
    assert (raw._opened, len(raw._free)) == (1, 1)


# @verifies REQ-1
@pytest.mark.no_ambient_scope
def test_with_writer_outside_a_scope_reads_the_writer_and_returns_its_connection():
    from litedbmodel_runtime.exec_context import execute

    ctx, reader_raw, writer_raw = _scope_fixture()

    def reads():
        for i in range(2):
            assert execute(ctx, "SELECT ? AS v", [i]) == [{"v": i}]
        assert (writer_raw._opened, len(writer_raw._free)) == (1, 0)  # one connection, held until the end
        return "done"

    # README.md@a93f47ca line 1478 (called without `Middleware.run`), line 1449 (inside it: the writer)
    assert with_writer(reads) == "done"
    assert (writer_raw._opened, len(writer_raw._free)) == (1, 1)
    assert reader_raw._opened == 0


# ── DBModel: set_config / create_db_base ────────────────────────────────────────


@pytest.fixture
def _dbmodel_clean():
    from litedbmodel_runtime import close_all_pools

    yield
    close_all_pools()


def _sql(statement, params=()):
    from litedbmodel_runtime import leaves
    from litedbmodel_runtime.exec_context import execute

    return execute(leaves._bound()[0], statement, list(params))


# @verifies CONF-8
def test_set_config_refuses_what_the_driver_cannot_honor(_dbmodel_clean):
    from litedbmodel_runtime import DBModel

    sqlite = {"driver": "sqlite", "database": ":memory:"}
    with pytest.raises(TypeError, match="logger needs"):
        DBModel.set_config(sqlite, logger=object())
    with pytest.raises(TypeError):  # a TransactionOptions field the runtime does not have
        DBModel.set_config(sqlite)
        DBModel.transaction(lambda: None, {"connection": object()})


@pytest.mark.parametrize("driver", ["mysql", "sqlite"])
def test_python_postgres_ssl_on_mysql_or_sqlite_fails_at_configuration(driver, _dbmodel_clean):
    from litedbmodel_runtime import DBModel

    config = {"driver": driver, "host": "127.0.0.1", "port": 1, "database": ":memory:"}
    tls = {**config, "postgres": {"ssl": {}}}
    for reader, options in ((tls, {}), (config, {"writer_config": tls})):
        with pytest.raises(TypeError, match=rf"the {driver} driver cannot honor \['postgres\.ssl'\]"):
            DBModel.set_config(reader, options)
        with pytest.raises(TypeError, match=rf"the {driver} driver cannot honor \['postgres\.ssl'\]"):
            DBModel.create_db_base(reader, {**options, "connection": "other"})


# python/litedbmodel_runtime/driver.py@a93f47ca line 177: the connection is opened with foreign_keys = ON
# @verifies CONF-10-01
def test_a_sqlite_connection_the_runtime_opens_has_foreign_keys_on(_dbmodel_clean):
    from litedbmodel_runtime import DBModel, Middleware, SqliteDriver

    assert row_dicts(SqliteDriver.in_memory([]).execute("PRAGMA foreign_keys", [])) == [{"foreign_keys": 1}]
    DBModel.set_config({"driver": "sqlite", "database": ":memory:"})
    assert Middleware.run(lambda: _sql("PRAGMA foreign_keys")) == [{"foreign_keys": 1}]


# @verifies MDB-1-01, GEN-6, FR-037-01, FR-037-03
def test_create_db_base_keeps_two_databases_apart_sqlite(tmp_path, _dbmodel_clean):
    from litedbmodel_runtime import DBModel, Middleware

    DBModel.set_config({"driver": "sqlite", "database": ":memory:"})
    other = DBModel.create_db_base({"driver": "sqlite", "database": ":memory:"}, {"connection": "other"})

    def body():
        from litedbmodel_runtime.exec_context import execute, run, StatementIntent

        ctx = __import__("litedbmodel_runtime.leaves", fromlist=["_bound"])._bound()[0]
        for db in (None, "other"):
            run(ctx, "CREATE TABLE t (id INTEGER, who TEXT)", [], StatementIntent(write=True, db=db))
        other.transaction(lambda: run(_pinned(ctx), "INSERT INTO t VALUES (1, 'other')", [], StatementIntent(write=True, db="other")))
        DBModel.transaction(lambda: run(_pinned(ctx), "INSERT INTO t VALUES (2, 'default')", [], StatementIntent(write=True)))
        with pytest.raises(RuntimeError):  # a rolled back write on one database
            other.transaction(lambda: (run(_pinned(ctx), "INSERT INTO t VALUES (3, 'x')", [], StatementIntent(write=True, db="other")), (_ for _ in ()).throw(RuntimeError("no")))[0])
        assert execute(ctx, "SELECT who FROM t", [], StatementIntent(write=False)) == [{"who": "default"}]
        assert execute(ctx, "SELECT who FROM t", [], StatementIntent(write=False, db="other")) == [{"who": "other"}]
        with pytest.raises(ValueError, match="no connection registered under name 'missing'.*known: 'default', 'other'"):
            execute(ctx, "SELECT 1", [], StatementIntent(write=False, db="missing"))

    def _pinned(ctx):
        from litedbmodel_runtime.exec_context import current_context

        return current_context(ctx)

    Middleware.run(body)


# @verifies MDB-1
def test_middleware_runs_on_a_model_of_a_database_of_create_db_base(tmp_path, _dbmodel_clean):
    from litedbmodel_runtime import DBModel, Middleware, create_middleware, leaves, use, with_middleware_scope
    from litedbmodel_runtime.exec_context import StatementIntent, current_context, run

    other_file = str(tmp_path / "other.db")
    DBModel.set_config({"driver": "sqlite", "database": ":memory:"})
    other = DBModel.create_db_base({"driver": "sqlite", "database": other_file}, {"connection": "other"})

    def seed():
        ctx = leaves._bound()[0]
        run(ctx, "CREATE TABLE t (v TEXT)", [], StatementIntent(write=True, db="other"))
        run(ctx, "INSERT INTO t VALUES ('x')", [], StatementIntent(write=True, db="other"))

    Middleware.run(seed)

    statements, operations = [], []

    def execute_hook(st, nxt, sql, params):
        statements.append(sql)
        return nxt(sql, params)

    def record(kind):
        def hook(st, model, nxt, call):
            operations.append(f"{model}.{kind}")
            return nxt(call)

        return hook

    # What the generated code of a model of the database "other" passes.
    opts = {"cast": None, "db": "other", "guard": None, "parts": None}
    read = "SELECT v FROM t"
    insert = "INSERT INTO t VALUES ('y')"

    def body():
        assert row_dicts(leaves.execute_sql(read, [], "Other.find", " WHERE ", len(read), 0, opts)) == [{"v": "x"}]
        other.transaction(lambda: leaves.write_sql(insert, [], "Other.create", "", 0, 0, opts))

    def scope():
        use(create_middleware(execute=execute_hook, find=record("find"), create=record("create")))
        Middleware.run(body)

    with_middleware_scope(scope)
    assert operations == ["Other.find", "Other.create"]
    assert statements == [read, "BEGIN", insert, "COMMIT"]


# @verifies CONF-1-1
def test_a_second_set_config_replaces_the_writer_of_the_first(tmp_path, _dbmodel_clean):
    from litedbmodel_runtime import DBModel, Middleware
    from litedbmodel_runtime.exec_context import StatementIntent, run

    first_writer, first_reader, second = (str(tmp_path / n) for n in ("w.db", "r.db", "second.db"))
    DBModel.set_config({"driver": "sqlite", "database": first_reader}, {"writer_config": {"driver": "sqlite", "database": first_writer}})
    DBModel.set_config({"driver": "sqlite", "database": second})

    def write():
        from litedbmodel_runtime import leaves

        ctx = leaves._bound()[0]
        run(ctx, "CREATE TABLE t (id INTEGER)", [], StatementIntent(write=True))

    Middleware.run(write)
    import os, sqlite3

    tables = lambda path: sqlite3.connect(path).execute("SELECT name FROM sqlite_master WHERE name='t'").fetchall()
    assert (tables(second), os.path.exists(first_writer)) == ([("t",)], False)


# @verifies CONF-3-01, CONF-3-1
def test_a_standard_logger_set_in_set_config_hears_a_connection_that_failed_to_close(_dbmodel_clean):
    import logging

    from litedbmodel_runtime import DBModel
    from litedbmodel_runtime.driver import _close_quietly, set_logger

    heard = []

    class _Handler(logging.Handler):
        def emit(self, record):
            heard.append((record.levelname, record.getMessage()))

    logger = logging.getLogger("litedbmodel-test-logger")
    logger.setLevel(logging.DEBUG)
    logger.addHandler(_Handler())

    class _Conn:
        def close(self):
            raise OSError("gone")

    try:
        DBModel.set_config({"driver": "sqlite", "database": ":memory:"}, logger=logger)
        _close_quietly(_Conn())
        assert heard == [("ERROR", "Failed to close a connection: gone")]
        DBModel.set_config({"driver": "sqlite", "database": ":memory:"})  # a second call drops the logger
        _close_quietly(_Conn())
        assert len(heard) == 1
    finally:
        set_logger(None)


# @verifies CONF-3, CONF-3-1, MW-1-1, FR-022-03
@pytest.mark.parametrize(
    "passes_commit, rewrite, sent",
    [
        (False, "", ["BEGIN", "SELECT 1", "ROLLBACK"]),
        (True, " /* mine */", ["BEGIN /* mine */", "SELECT 1 /* mine */", "COMMIT /* mine */"]),
    ],
    ids=["a middleware does not pass COMMIT on", "a middleware rewrites the SQL"],
)
def test_the_logger_reports_the_statements_sent_to_the_database(_dbmodel_clean, passes_commit, rewrite, sent):
    import logging

    from litedbmodel_runtime import DBModel, Middleware, create_middleware, use

    heard = []

    class _Handler(logging.Handler):
        def emit(self, record):
            heard.append(record.getMessage())

    logger = logging.getLogger(f"litedbmodel-test-sent-{passes_commit}")
    logger.setLevel(logging.DEBUG)
    logger.addHandler(_Handler())
    DBModel.set_config({"driver": "sqlite", "database": ":memory:"}, logger=logger)

    def execute(_state, next_, sql, params):
        if sql == "COMMIT" and not passes_commit:
            return None
        return next_(sql + rewrite, params)

    def request():
        use(create_middleware(execute=execute))
        DBModel.transaction(lambda: _sql("SELECT 1"))

    if passes_commit:
        Middleware.run(request)
    else:
        with pytest.raises(Exception, match="did not pass 'COMMIT' on"):
            Middleware.run(request)
    assert [m[len("SQL: ") : m.rindex(" (params: ")] for m in heard if m.startswith("SQL: ")] == sent


# @verifies CONF-8
def test_what_a_driver_does_not_use_is_accepted_and_ignored(_dbmodel_clean):
    from litedbmodel_runtime import DBModel

    DBModel.set_config(
        {"driver": "sqlite", "database": ":memory:", "host": "h", "port": 1, "user": "u", "password": "p", "max": 5,
         "min_pool": 2, "idle_timeout_millis": 5, "query_timeout": 3, "keep_alive": True,
         "keep_alive_initial_delay_millis": 1, "charset": "latin1", "search_path": "app", "nope": 1}
    )


# @verifies CONF-3-01, CONF-3-1
def test_a_standard_logger_hears_each_statement_and_its_failure(_dbmodel_clean):
    import logging

    from litedbmodel_runtime import DBModel, Middleware

    heard = []

    class _Handler(logging.Handler):
        def emit(self, record):
            heard.append((record.levelname, record.getMessage()))

    logger = logging.getLogger("litedbmodel-test-statements")
    logger.setLevel(logging.DEBUG)
    logger.addHandler(_Handler())
    DBModel.set_config({"driver": "sqlite", "database": ":memory:"}, logger=logger)

    def statements():
        assert _sql("SELECT ? AS n", [7]) == [{"n": 7}]
        with pytest.raises(Exception):
            _sql("SELECT * FROM missing")

    Middleware.run(statements)
    assert heard[0] == ("DEBUG", "SQL: SELECT ? AS n (params: [7])")
    assert heard[1][0] == "DEBUG" and heard[2][0] == "ERROR"
    assert heard[2][1].startswith("Query failed: SELECT * FROM missing: ")
    heard.clear()
    DBModel.set_config({"driver": "sqlite", "database": ":memory:"})  # no logger: nothing is reported
    Middleware.run(lambda: _sql("SELECT 1"))
    assert heard == []


# @verifies MDB-1-01, GEN-6
def test_a_base_made_by_create_db_base_survives_later_set_configs(tmp_path, _dbmodel_clean):
    from litedbmodel_runtime import DBModel, Middleware
    from litedbmodel_runtime.exec_context import StatementIntent, current_context, execute, run

    DBModel.set_config({"driver": "sqlite", "database": ":memory:"})
    other = DBModel.create_db_base({"driver": "sqlite", "database": ":memory:"}, {"connection": "other"})
    DBModel.set_config({"driver": "sqlite", "database": ":memory:"})
    DBModel.set_config({"driver": "sqlite", "database": ":memory:"})

    def body():
        from litedbmodel_runtime import leaves

        ctx = leaves._bound()[0]
        run(ctx, "CREATE TABLE t (id INTEGER)", [], StatementIntent(write=True, db="other"))
        other.transaction(lambda: run(current_context(ctx), "INSERT INTO t VALUES (1)", [], StatementIntent(write=True, db="other")))
        assert execute(ctx, "SELECT id FROM t", [], StatementIntent(write=False, db="other")) == [{"id": 1}]

    Middleware.run(body)


# @verifies CONF-1
def test_a_writer_config_without_a_driver_uses_the_driver_of_the_database(tmp_path, _dbmodel_clean):
    from litedbmodel_runtime import DBModel, Middleware, leaves
    from litedbmodel_runtime.exec_context import StatementIntent, run

    reader, writer = str(tmp_path / "r.db"), str(tmp_path / "w.db")
    DBModel.set_config({"driver": "sqlite", "database": reader}, {"writer_config": {"database": writer}})

    def write():
        run(leaves._bound()[0], "CREATE TABLE t (id INTEGER)", [], StatementIntent(write=True))

    Middleware.run(write)
    import os

    assert os.path.exists(writer)  # the writer was made as a SQLite database


# @verifies CONF-3-01, CONF-3-1
def test_create_db_base_takes_a_logger_and_leaves_the_logger_of_set_config(_dbmodel_clean):
    import logging

    from litedbmodel_runtime import DBModel
    from litedbmodel_runtime import driver as driver_module

    mine = logging.getLogger("litedbmodel-test-process-logger")
    DBModel.set_config({"driver": "sqlite", "database": ":memory:"}, logger=mine)
    DBModel.create_db_base(
        {"driver": "sqlite", "database": ":memory:"}, {"connection": "other", "logger": logging.getLogger("elsewhere")}
    )
    assert driver_module._logger is mine


# @verifies CONF-8
def test_the_timeout_of_set_config_and_connect_timeout_millis():
    """``timeout`` (seconds) is the wait for a connection: absent ⇒ 30 s, 0 ⇒ no limit."""
    from litedbmodel_runtime.dbmodel import _connection_config

    wait = lambda config: resolve_connection_config(_connection_config({"driver": "postgres", **config})).connect_timeout_millis
    assert (wait({"timeout": 0}), wait({}), wait({"timeout": 5})) == (0, 30000, 5000)
    assert resolve_connection_config(ConnectionConfig(driver="postgres", connect_timeout_millis=0)).connect_timeout_millis == 0


def test_a_max_of_0_is_10_connections_or_no_limit():
    """A ``max`` of 0: 10 connections for PostgreSQL, no limit for MySQL."""
    from litedbmodel_runtime.dbmodel import _connection_config

    size = lambda driver: resolve_connection_config(_connection_config({"driver": driver, "max": 0})).max_pool
    assert (size("postgres"), size("mysql")) == (10, sys.maxsize)
