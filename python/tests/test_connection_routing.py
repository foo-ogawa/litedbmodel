"""Phase C (#90, python) — connection routing + config UNIT tests (no live DB).

Pure-logic proofs of the completion of ``connection_for(intent)``'s resolution (design §3 steps 2-4)
and the C3 config surface, mirroring the pure blocks of the TS ``ConnectionRouting.test.ts`` (#87):

  - resolve_connection_config defaults (C3);
  - session_statements / session_reset_statements per-dialect mapping (C3);
  - resolve_pool routing order: named-DB → write=writer / read=reader → withWriter / writer-sticky (C1+C2);
  - ConnectionRegistry loud-fail on an unknown name (C2);
  - WriterStickyClock injectable-clock expiry (C1);
  - configured_pool session apply-on-acquire + reset-on-release with a fake pool (C3, no session leak);
  - build_routing_config CONSTRUCTS pools via the factory with the resolved sizing (C3).

Each behavioral assertion has a faithful-mutation RED proof (break the routing/sticky/config ⇒ the
assertion flips) so the test is not vacuous. The live-DB proofs (real PG:5433 + MySQL:3307, incl. the
maxPool-sole-cap RED + queryTimeout firing) are in test_connection_routing_livedb.py.
"""

from __future__ import annotations

from litedbmodel_runtime import (
    ConnectionConfig,
    ConnectionRegistry,
    ConnectionRegistryBuilder,
    ConnectionSetup,
    RoutingConfig,
    WriterStickyClock,
    build_routing_config,
    configured_pool,
    reader_writer_pair,
    resolve_connection_config,
    resolve_pool,
    session_reset_statements,
    session_statements,
    single_pool_pair,
    with_writer,
)
from litedbmodel_runtime.connection_routing import (
    ConnectionPool,
    ConfiguredPool,
    RawConnectionPool,
    PoolConnection,
)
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


def test_session_statements_per_dialect():
    # PG
    assert session_statements(resolve_connection_config(ConnectionConfig(driver="postgres", query_timeout=250))) == [
        "SET statement_timeout = 250"
    ]
    assert session_statements(resolve_connection_config(ConnectionConfig(driver="postgres", search_path="app,public"))) == [
        "SET search_path TO app,public"
    ]
    assert session_statements(resolve_connection_config(ConnectionConfig(driver="postgres", charset="UTF8"))) == [
        "SET client_encoding TO UTF8"
    ]
    # MySQL
    assert session_statements(resolve_connection_config(ConnectionConfig(driver="mysql", query_timeout=250))) == [
        "SET SESSION max_execution_time = 250"
    ]
    # MySQL charset is a pymysql.connect option, not a session statement (#353)
    assert session_statements(resolve_connection_config(ConnectionConfig(driver="mysql", charset="utf8mb4"))) == []
    # MySQL has no search path → ignored
    assert session_statements(resolve_connection_config(ConnectionConfig(driver="mysql", search_path="x"))) == []
    # All-default → EMPTY (backward-compat: session untouched)
    assert session_statements(resolve_connection_config()) == []
    # sqlite → EMPTY
    assert session_statements(resolve_connection_config(ConnectionConfig(driver="sqlite", query_timeout=250))) == []


def test_session_reset_statements_per_dialect():
    assert session_reset_statements(resolve_connection_config(ConnectionConfig(driver="postgres", query_timeout=1, search_path="a", charset="UTF8"))) == [
        "RESET statement_timeout",
        "RESET search_path",
        "RESET client_encoding",
    ]
    assert session_reset_statements(resolve_connection_config(ConnectionConfig(driver="mysql", query_timeout=1, charset="utf8mb4"))) == [
        "SET SESSION max_execution_time = DEFAULT",
    ]
    assert session_reset_statements(resolve_connection_config()) == []


# ── C1+C2: resolve_pool routing order ───────────────────────────────────────────


def _routing(reader, writer, sticky=None, name_pairs=None):
    builder = ConnectionRegistry.from_default(reader_writer_pair(reader, writer))
    if name_pairs:
        for n, p in name_pairs.items():
            builder.add(n, p)
    return RoutingConfig(builder.build(), sticky or WriterStickyClock(use_writer_after_transaction=False))


def test_resolve_pool_read_reader_write_writer():
    reader, writer = _FakePool("reader"), _FakePool("writer")
    routing = _routing(reader, writer)
    assert resolve_pool(StatementIntent(write=False), routing) is reader
    assert resolve_pool(StatementIntent(write=True), routing) is writer

    # MUTATION (RED): collapse the split to ONE pool → read no longer distinguishable from write.
    solo = _FakePool("solo")
    mrouting = _routing(solo, solo)
    assert resolve_pool(StatementIntent(write=False), mrouting) is resolve_pool(StatementIntent(write=True), mrouting)


def test_resolve_pool_named_db():
    a_reader, a_writer = _FakePool("A"), _FakePool("A")
    b_reader, b_writer = _FakePool("B"), _FakePool("B")
    routing = _routing(a_reader, a_writer, name_pairs={"B": reader_writer_pair(b_reader, b_writer)})
    # Untagged → default (A); tagged "B" → B.
    assert resolve_pool(StatementIntent(write=False), routing) is a_reader
    assert resolve_pool(StatementIntent(write=False, db="B"), routing) is b_reader

    # MUTATION (RED): if routing IGNORED intent.db, the "B"-tagged read would land on A (a_reader), not b_reader.
    assert resolve_pool(StatementIntent(write=False, db="B"), routing) is not a_reader


def test_registry_unknown_name_is_loud():
    a = _FakePool("A")
    routing = _routing(a, a)
    with pytest.raises(ValueError, match=r"no connection registered under name 'ghost'"):
        resolve_pool(StatementIntent(write=False, db="ghost"), routing)


# @verifies FR-307
def test_resolve_pool_with_writer_scope_and_sticky():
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

    # writer-sticky: after mark(), an in-window read → writer; after expiry → reader.
    clock = {"t": 1_000_000}
    sticky = WriterStickyClock(use_writer_after_transaction=True, writer_sticky_duration=5000, now=lambda: clock["t"])
    rs = _routing(reader, writer, sticky=sticky)
    assert resolve_pool(StatementIntent(write=False), rs) is reader  # not armed
    sticky.mark()
    clock["t"] += 100
    assert resolve_pool(StatementIntent(write=False), rs) is writer  # in window → writer
    clock["t"] += 6000
    assert resolve_pool(StatementIntent(write=False), rs) is reader  # elapsed → reader

    # MUTATION (RED): sticky OFF ⇒ even an in-window read stays on the reader (read-your-writes lost).
    sticky_off = WriterStickyClock(use_writer_after_transaction=False, now=lambda: clock["t"])
    rs_off = _routing(reader, writer, sticky=sticky_off)
    sticky_off.mark()
    assert resolve_pool(StatementIntent(write=False), rs_off) is reader


def test_writer_sticky_clock_expiry_deterministic():
    clock = {"t": 0}
    c = WriterStickyClock(use_writer_after_transaction=True, writer_sticky_duration=1000, now=lambda: clock["t"])
    assert c.is_sticky() is False  # never marked
    clock["t"] = 500
    c.mark()
    clock["t"] = 900
    assert c.is_sticky() is True  # 400ms < 1000ms window
    clock["t"] = 1600
    assert c.is_sticky() is False  # 1100ms ≥ window


def test_writer_sticky_armed_at_clock_zero():
    # t=0 REGRESSION (#218): a mark() when the clock reads 0 MUST arm stickiness, so the read right
    # after the commit routes to the WRITER (read-your-writes). The old code stored 0 as "never marked"
    # (a value sentinel) → the commit failed to stick and the read leaked to the reader replica. Revert
    # _last_write_at to 0 + `== 0` ⇒ both asserts below go RED. Every OTHER sticky test marks at a
    # non-zero clock, so this t=0 case was previously unproven.
    reader, writer = _FakePool("reader"), _FakePool("writer")
    sticky = WriterStickyClock(use_writer_after_transaction=True, writer_sticky_duration=5000, now=lambda: 0)
    routing = _routing(reader, writer, sticky=sticky)
    # Before any mark → reader (absence, not sticky), even at t=0.
    assert resolve_pool(StatementIntent(write=False), routing) is reader
    # A commit at clock t=0 arms the sticky clock.
    sticky.mark()
    assert resolve_pool(StatementIntent(write=False), routing) is writer  # read-your-writes → writer


def test_writer_sticky_is_per_thread():
    # Two threads alive at the same time on ONE routing config: A commits (marks), B does not. A's reads
    # go to the writer; B's reads — before AND after A's mark, while A is still in its window — stay on
    # the reader. A second clock on another routing config is not armed by A's mark.
    import threading

    reader, writer = _FakePool("reader"), _FakePool("writer")
    sticky = WriterStickyClock(use_writer_after_transaction=True, writer_sticky_duration=5000, now=lambda: 1_000_000)
    other = WriterStickyClock(use_writer_after_transaction=True, writer_sticky_duration=5000, now=lambda: 1_000_000)
    routing = _routing(reader, writer, sticky=sticky)
    b_first, a_marked, b_checked = (threading.Barrier(2, timeout=10) for _ in range(3))
    seen, errors = {}, []

    def read():
        return resolve_pool(StatementIntent(write=False), routing).label

    def thread_a():
        b_first.wait()  # B has read once, before this mark
        sticky.mark()
        seen["a_after_mark"] = read()
        seen["other_armed"] = other.is_sticky()
        a_marked.wait()
        b_checked.wait()
        seen["a_later"] = read()

    def thread_b():
        seen["b_before"] = read()
        b_first.wait()
        a_marked.wait()
        seen["b_after"] = read()
        b_checked.wait()

    def guarded(fn):
        def body():
            try:
                fn()
            except BaseException as e:  # surfaced below: a thread's exception never fails pytest itself
                errors.append(e)

        return body

    threads = [threading.Thread(target=guarded(f)) for f in (thread_a, thread_b)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(10)
    assert not any(t.is_alive() for t in threads) and errors == []
    assert seen["a_after_mark"] == "writer"  # the committing thread reads its own write from the writer
    assert seen["other_armed"] is False  # a mark on one clock does not arm another clock
    assert seen["a_later"] == "writer"  # still within the window on the committing thread
    assert (seen["b_before"], seen["b_after"]) == ("reader", "reader")  # the concurrent thread did not commit
    assert sticky.is_sticky() is False  # the test thread never committed


# ── C3: configured_pool session apply/reset (no session leak) — fake conn ────────


class _RecCursor:
    def __init__(self, sink):
        self._sink = sink

    def execute(self, sql, params=None):
        self._sink.append(sql)

    def close(self):
        pass


class _ConnObj:
    """A fake raw connection whose ``.cursor()`` records every executed SQL into ``_cursors`` (for
    asserting the session apply/reset statements a ConfiguredPool issues on checkout/release)."""

    def __init__(self, label):
        self._pool = label
        self._cursors = []

    def __getitem__(self, k):
        return {"_pool": self._pool, "_cursors": self._cursors}[k]

    def cursor(self):
        return _RecCursor(self._cursors)


class _CursorPool(ConnectionPool):
    """A pool whose raw connection has a recording ``.cursor()`` (for ConfiguredPool session tests)."""

    def __init__(self, label):
        self.label = label
        self.released = []

    def acquire(self):
        return _ConnObj(self.label)

    def release(self, conn, destroy=False):
        self.released.append((conn["_pool"], destroy))


# @verifies FR-501
def test_configured_pool_applies_and_resets_session():
    cfg = resolve_connection_config(ConnectionConfig(driver="postgres", query_timeout=200, search_path="app"))
    base2 = _CursorPool("cfg2")
    pool2 = configured_pool(base2, cfg)
    assert isinstance(pool2, ConfiguredPool)

    # acquire → the session statements run on the connection.
    conn2 = pool2.acquire()
    assert conn2["_cursors"] == ["SET statement_timeout = 200", "SET search_path TO app"]
    conn2["_cursors"].clear()
    # release → the reset statements run (reset-on-release: no session leak to the next caller).
    pool2.release(conn2, False)
    assert conn2["_cursors"] == ["RESET statement_timeout", "RESET search_path"]
    assert base2.released[-1] == ("cfg2", False)  # a clean connection goes back to the pool

    # MUTATION (RED): an all-default config ⇒ configured_pool is a transparent passthrough (unwrapped).
    plain = configured_pool(_CursorPool("plain"), resolve_connection_config())
    assert not isinstance(plain, ConfiguredPool)
    c = plain.acquire()
    assert c["_cursors"] == []  # no session statements — byte-identical passthrough


def test_configured_pool_destroys_on_session_failure():
    class _FailCursor:
        def execute(self, sql, params=None):
            raise RuntimeError("bad search_path")

        def close(self):
            pass

    class _FailConn(_ConnObj):
        def cursor(self):
            return _FailCursor()

    class _FailCursorPool(_CursorPool):
        def acquire(self):
            return _FailConn(self.label)

    base = _FailCursorPool("failcfg")
    cfg = resolve_connection_config(ConnectionConfig(driver="postgres", search_path="nonexistent"))
    pool = configured_pool(base, cfg)
    with pytest.raises(RuntimeError, match="bad search_path"):
        pool.acquire()
    # A failed session setup DESTROYS the connection (never re-enters the pool).
    assert base.released[-1][1] is True


# ── C3: build_routing_config constructs pools via the factory with resolved sizing ──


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


def test_build_routing_config_empty_is_loud():
    with pytest.raises(ValueError, match="at least one connection setup"):
        build_routing_config([])


# ── PoolConnection runs on a routed pool (byte-identical acquire-run-release) ────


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
    rows = conn.execute("SELECT v FROM t WHERE id = ?", [1])
    assert rows == [{"v": "a"}]
    raw.close()


# ── #225: acquire is BOUNDED — an unreachable DB fails in finite time, never an indefinite hang ──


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


def test_close_closes_every_pool_and_raises_the_first_failure():
    closed = []

    def factory(config, role):
        def close():
            closed.append(role)
            raise RuntimeError(f"{role} did not close")

        return _FakePool(role), close

    _, close = build_routing_config(
        [ConnectionSetup(pool_factory=factory, config=ConnectionConfig(driver="postgres"), separate_writer=True)]
    )
    with pytest.raises(RuntimeError, match="reader did not close"):
        close()
    assert closed == ["reader", "writer"]
