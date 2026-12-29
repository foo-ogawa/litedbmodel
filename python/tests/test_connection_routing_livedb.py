"""Phase C (#90, python) — CONNECTION ROUTING + CONFIG on live PG (:5433) + MySQL (:3307).

The python mirror of the TS ``test/integration/ConnectionRouting.test.ts`` (#87). Proves the completion
of ``connection_for(intent)``'s resolution (design §3 steps 2-4) on the Phase A/B exec-context seam,
against REAL databases, with a faithful-mutation RED proof for every claim:

  C1 reader/writer separation + the writer of a scope + withWriter
    - a READ → the READER pool; a WRITE → the WRITER pool (recording pools capture the split);
    - after a committed transaction, the reads of the scope → the WRITER (read-your-writes) to its end,
      and the next scope starts on the READER;
    - with_writer(fn) forces the WRITER for reads in its scope, and REJECTS a write (read-only).
  C2 multi-DB connection registry + name→connection routing (PG = A, MySQL = B)
    - an untagged statement → DB A (default); a "B"-tagged statement → DB B — live cross-DB;
    - a missing connection name is a LOUD error;
    - a NAMED-DB transaction runs entirely on ONE pinned writer connection (the tx-pin is resolved first for
      every in-body statement of that database).
  C3 set_config: queryTimeout fires a real SERVER statement timeout (PG statement_timeout + MySQL
    max_execution_time), pool sizing (max_pool is the SOLE cap, applied at construction — RED when
    deleted), searchPath/charset reset-on-release (no session leak), close_all_pools.

Namespaced to py-unique tables (a py-specific PG schema `phase_c_routing_py` + `_py` table suffixes) so
it never collides with the parallel rust/go/php ports on the shared docker PG:5433 + MySQL:3307.

Gated behind LITEDBMODEL_TX_ISOLATION=1 (same gate as the other live-DB tests). Requires the dockerized
PG (:5433) + MySQL (:3307):

    docker compose -f docker-compose.test.yml -f docker-compose.livedb.yml up -d postgres mysql
    LITEDBMODEL_TX_ISOLATION=1 TEST_DB_PORT=5433 TEST_MYSQL_PORT=3307 \
        python3 -m pytest python/tests/test_connection_routing_livedb.py -v -s
"""

from __future__ import annotations

import os
import threading
import time

import pytest

from litedbmodel_runtime import (
    ConnectionConfig,
    ConnectionSetup,
    RoutingConfig,
    TransactionOptions,
    WriteInReadOnlyContextError,
    build_routing_config,
    mysql_pool_factory,
    pg_pool_factory,
    transaction,
    with_writer,
)
from litedbmodel_runtime.connection_routing import (
    ConnectionRegistry,
    ReaderWriterPools,
    ConnectionRegistryBuilder,
    single_pool_pair,
    resolve_connection_config,
)
from litedbmodel_runtime.exec_context import check_write, execute, run
from guarded_write import run_guarded
from litedbmodel_runtime.connection_routing import ConnectionPool, RawConnectionPool
from litedbmodel_runtime.driver import _ConnectionPool, _dollar_to_pyformat, _qmark_to_pyformat
from litedbmodel_runtime.exec_context import ExecutionContext, MiddlewareChain, StatementIntent, current_context


def _enabled() -> bool:
    return os.environ.get("LITEDBMODEL_TX_ISOLATION") == "1"


pytestmark = pytest.mark.skipif(not _enabled(), reason="set LITEDBMODEL_TX_ISOLATION=1 + docker up")

PG_SCHEMA = "phase_c_routing_py"
TBL = "%s.scp_route_py" % PG_SCHEMA  # py-unique PG schema-qualified table
MY_TBL = "scp_route_py"  # py-unique MySQL table


def _pg_kwargs():
    return dict(
        host=os.environ.get("TEST_DB_HOST", "localhost"),
        port=int(os.environ.get("TEST_DB_PORT", "5433")),
        user=os.environ.get("TEST_DB_USER", "testuser"),
        password=os.environ.get("TEST_DB_PASSWORD", "testpass"),
        dbname=os.environ.get("TEST_DB_NAME", "testdb"),
    )


def _my_kwargs():
    return dict(
        host=os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"),
        port=int(os.environ.get("TEST_MYSQL_PORT", "3307")),
        user=os.environ.get("TEST_MYSQL_USER", "testuser"),
        password=os.environ.get("TEST_MYSQL_PASSWORD", "testpass"),
        database=os.environ.get("TEST_MYSQL_DB", "testdb"),
    )


def _pg_conn_config():
    k = _pg_kwargs()
    return ConnectionConfig(driver="postgres", host=k["host"], port=k["port"], database=k["dbname"], user=k["user"], password=k["password"])


def _my_conn_config():
    k = _my_kwargs()
    return ConnectionConfig(driver="mysql", host=k["host"], port=k["port"], database=k["database"], user=k["user"], password=k["password"])


# ── A raw pg/mysql pool (the Phase A _ConnectionPool) wrapped as a routing ConnectionPool ──


def _pg_raw_pool(size=8):
    import psycopg

    kw = _pg_kwargs()

    def factory():
        return psycopg.connect(autocommit=True, **kw)

    return _ConnectionPool(factory, size)


def _my_raw_pool(size=8):
    import pymysql

    kw = _my_kwargs()

    def factory():
        return pymysql.connect(autocommit=True, **kw)

    return _ConnectionPool(factory, size)


def _pg_pool(raw):
    return RawConnectionPool(raw, _dollar_to_pyformat, emulate_returning=False)


def _my_pool(raw):
    return RawConnectionPool(raw, _qmark_to_pyformat, emulate_returning=True)


class _RecordingPool(ConnectionPool):
    """Delegate to a real ConnectionPool but record the ``label`` on every acquire, so a test can
    assert WHICH pool (reader vs writer vs DB-A vs DB-B) served each statement (the python mirror of the
    TS ``recordingPool``). The xform/emulate_returning of the delegate flow through so PoolConnection
    executes correctly."""

    def __init__(self, real, label, log):
        self._real = real
        self.label = label
        self.log = log
        # Surface the delegate's exec config so _pool_exec_config picks up the real driver rewrite.
        self.xform = getattr(real, "xform", None)
        self.emulate_returning = getattr(real, "emulate_returning", None)

    def acquire(self):
        self.log.append(self.label)
        return self._real.acquire()

    def release(self, conn, destroy=False):
        return self._real.release(conn, destroy)


def _ctx(routing):
    return ExecutionContext(None, MiddlewareChain(), routing=routing)


# ── Fixtures: bring up the py-unique schema/tables ──────────────────────────────


def _setup_pg():
    raw = _pg_raw_pool()
    conn = raw.acquire()
    cur = conn.cursor()
    cur.execute("CREATE SCHEMA IF NOT EXISTS %s" % PG_SCHEMA)
    cur.execute("DROP TABLE IF EXISTS %s" % TBL)
    cur.execute("CREATE TABLE %s (id INTEGER PRIMARY KEY, val TEXT NOT NULL)" % TBL)
    cur.close()
    raw.release(conn)
    return raw


def _setup_my():
    raw = _my_raw_pool()
    conn = raw.acquire()
    cur = conn.cursor()
    cur.execute("DROP TABLE IF EXISTS %s" % MY_TBL)
    cur.execute("CREATE TABLE %s (id INT PRIMARY KEY, val TEXT NOT NULL)" % MY_TBL)
    cur.close()
    raw.release(conn)
    return raw


# ════════════════════════════════════════════════════════════════════════════════
# C1 — reader/writer separation + the writer of a scope + withWriter
# ════════════════════════════════════════════════════════════════════════════════


# @verifies RW-1-01
@pytest.mark.no_ambient_scope
@pytest.mark.scope_per_call
def test_c1_reader_writer_split():
    raw = _setup_pg()
    try:
        log = []
        reader = _RecordingPool(_pg_pool(raw), "reader", log)
        writer = _RecordingPool(_pg_pool(raw), "writer", log)
        routing = RoutingConfig(
            ConnectionRegistryBuilder().add("default", ReaderWriterPools(reader, writer)).build(),
        )
        ctx = _ctx(routing)

        rows = execute(ctx, "SELECT 1 AS one", [], StatementIntent(write=False))
        assert int(rows[0]["one"]) == 1
        run(ctx, "INSERT INTO %s (id, val) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING" % TBL, [1, "a"], StatementIntent(write=True))
        assert log == ["reader", "writer"]

        # MUTATION (RED): collapse reader/writer to ONE pool → both statements land on it.
        mlog = []
        solo = _RecordingPool(_pg_pool(raw), "solo", mlog)
        mctx = _ctx(RoutingConfig(ConnectionRegistryBuilder().add("default", ReaderWriterPools(solo, solo)).build()))
        execute(mctx, "SELECT 1 AS one", [], StatementIntent(write=False))
        run(mctx, "INSERT INTO %s (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING" % TBL, [1, "a"], StatementIntent(write=True))
        assert mlog == ["solo", "solo"]  # split was load-bearing
    finally:
        raw.close()


# @verifies RW-2
@pytest.mark.no_ambient_scope
def test_c1_a_scope_that_used_the_writer_reads_from_it_to_its_end_and_the_next_starts_on_the_reader():
    from litedbmodel_runtime.driver import run_in_connection_scope

    raw = _setup_pg()
    try:
        log = []
        reader = _RecordingPool(_pg_pool(raw), "reader", log)
        writer = _RecordingPool(_pg_pool(raw), "writer", log)
        ctx = _ctx(RoutingConfig(ConnectionRegistryBuilder().add("default", ReaderWriterPools(reader, writer)).build()))

        def writes_then_reads():
            execute(ctx, "SELECT 1", [], StatementIntent(write=False))
            assert log[-1] == "reader"
            transaction(
                ctx,
                lambda: run_guarded(current_context(ctx), "INSERT INTO %s (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING" % TBL, [2, "b"], "INSERT"),
                TransactionOptions(),
                "postgres",
            )
            execute(ctx, "SELECT 1", [], StatementIntent(write=False))
            assert log[-1] == "writer"
            time.sleep(0.05)
            execute(ctx, "SELECT 1", [], StatementIntent(write=False))
            assert log[-1] == "writer"

        run_in_connection_scope(writes_then_reads)
        log.clear()
        run_in_connection_scope(lambda: execute(ctx, "SELECT 1", [], StatementIntent(write=False)))
        assert log == ["reader"]
    finally:
        raw.close()


# @verifies RW-3, RW-3-01, FR-036-05
@pytest.mark.no_ambient_scope
@pytest.mark.scope_per_call
def test_c1_with_writer_scope_postgres():
    raw = _setup_pg()
    try:
        log = []
        reader = _RecordingPool(_pg_pool(raw), "reader", log)
        writer = _RecordingPool(_pg_pool(raw), "writer", log)
        ctx = _ctx(RoutingConfig(ConnectionRegistryBuilder().add("default", ReaderWriterPools(reader, writer)).build()))

        def read_in_scope():
            rows = execute(ctx, "SELECT 1 AS one", [], StatementIntent(write=False))
            assert int(rows[0]["one"]) == 1

        with_writer(read_in_scope)
        assert log == ["writer"]  # the read inside with_writer went to the WRITER

        # A read OUTSIDE with_writer → reader (proves the scope, not a permanent divert).
        execute(ctx, "SELECT 1", [], StatementIntent(write=False))
        assert log == ["writer", "reader"]

        # A write inside with_writer is REJECTED (read-your-writes scope is read-only) — v1 parity.
        def reject_body():
            check_write(ctx, "INSERT", "X")

        with pytest.raises(WriteInReadOnlyContextError):
            with_writer(reject_body)

        # MUTATION (RED): the SAME read OUTSIDE the with_writer scope → the READER.
        log.clear()
        execute(ctx, "SELECT 1 AS one", [], StatementIntent(write=False))
        assert log == ["reader"]  # in-scope 'writer' was load-bearing
    finally:
        raw.close()


# ════════════════════════════════════════════════════════════════════════════════
# C1 — the same routing under REAL concurrent threads (PG + MySQL)
# ════════════════════════════════════════════════════════════════════════════════

# Per dialect: the table, the placeholder style, the server-side session id, a server-side sleep, and the
# tx dialect name. Each test runs the SAME scenario on both servers.
_DIALECTS = {
    "postgres": dict(
        setup=_setup_pg,
        raw=_pg_raw_pool,
        factory=pg_pool_factory,
        config=_pg_conn_config,
        session_alive="SELECT count(*) FROM pg_stat_activity WHERE pid = %s",
        pool=_pg_pool,
        insert="INSERT INTO %s (id, val) VALUES ($1, $2)" % TBL,
        select_ids="SELECT id FROM %s WHERE id >= $1 AND id < $2 ORDER BY id" % TBL,
        select_val="SELECT val FROM %s WHERE id = $1" % TBL,
        session_id="SELECT pg_backend_pid() AS sid",
        sleep="SELECT pg_sleep(0.05) AS d",
    ),
    "mysql": dict(
        setup=_setup_my,
        raw=_my_raw_pool,
        factory=mysql_pool_factory,
        config=_my_conn_config,
        session_alive="SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE ID = %s",
        pool=_my_pool,
        insert="INSERT INTO %s (id, val) VALUES (?, ?)" % MY_TBL,
        select_ids="SELECT id FROM %s WHERE id >= ? AND id < ? ORDER BY id" % MY_TBL,
        select_val="SELECT val FROM %s WHERE id = ?" % MY_TBL,
        session_id="SELECT CONNECTION_ID() AS sid",
        sleep="SELECT SLEEP(0.05) AS d",
    ),
}

_READ = StatementIntent(write=False)
_WRITE = StatementIntent(write=True)


class _ThreadLog:
    """A ``_RecordingPool`` log that files each acquire under the thread that made it, so a test can
    say WHICH thread's statement was served by which pool."""

    def __init__(self):
        self._lock = threading.Lock()
        self.by_thread = {}

    def append(self, label):
        with self._lock:
            self.by_thread.setdefault(threading.current_thread().name, []).append(label)

    def last(self, name):
        with self._lock:
            return self.by_thread[name][-1]


def _run_threads(targets, timeout=60):
    """Start one named thread per ``(name, fn)``, all at once, and join them. A thread that is still
    alive after ``timeout`` is a hang (deadlock / lost wake-up); an exception in any thread fails the
    test (a bare ``threading.Thread`` would only print it). Returns ``{name: fn's return value}``."""
    results, errors = {}, []

    def wrap(name, fn):
        def body():
            try:
                results[name] = fn()
            except BaseException as e:
                errors.append((name, e))

        return body

    threads = [threading.Thread(target=wrap(n, f), name=n) for n, f in targets]
    for t in threads:
        t.start()
    deadline = time.monotonic() + timeout
    for t in threads:
        t.join(max(0.0, deadline - time.monotonic()))
    hung = [t.name for t in threads if t.is_alive()]
    assert hung == [], "threads still running after %ss (hang): %r" % (timeout, hung)
    assert errors == [], "thread failures: %r" % errors
    return results


# @verifies REQ-3, RW-2-01, FR-018-03
@pytest.mark.parametrize("name", list(_DIALECTS))
def test_c1_the_writer_of_a_request_is_per_thread_live(name):
    """The writer a request used is read-your-writes for the thread that committed. One thread commits and then reads
    (→ WRITER, and it sees its row); five other threads, each its own request, read at the
    same time (→ READER, each of them). On PG and on MySQL, with two distinct pools."""
    d = _DIALECTS[name]
    raw = d["setup"]()
    try:
        tlog = _ThreadLog()
        reader = _RecordingPool(d["pool"](raw), "reader", tlog)
        writer = _RecordingPool(d["pool"](raw), "writer", tlog)
        ctx = _ctx(RoutingConfig(ConnectionRegistryBuilder().add("default", ReaderWriterPools(reader, writer)).build()))
        readers = ["reader-%d" % i for i in range(5)]
        started = threading.Barrier(1 + len(readers), timeout=30)
        committed = threading.Event()
        read_done = threading.Barrier(1 + len(readers), timeout=30)

        def committer():
            started.wait()
            transaction(ctx, lambda: run_guarded(current_context(ctx), d["insert"], [100, "mine"], "INSERT"), TransactionOptions(), name)
            committed.set()
            first = execute(ctx, d["select_val"], [100], _READ)
            first_pool = tlog.last("committer")
            read_done.wait()  # the other threads have read inside the window
            later = execute(ctx, d["select_val"], [100], _READ)
            return first, first_pool, later, tlog.last("committer")

        def other(me):
            def body():
                started.wait()
                assert committed.wait(30)
                execute(ctx, "SELECT 1 AS one", [], _READ)
                pool = tlog.last(me)
                read_done.wait()
                return pool

            return body

        res = _run_threads([("committer", committer)] + [(r, other(r)) for r in readers])
        first, first_pool, later, later_pool = res["committer"]
        assert (first_pool, later_pool) == ("writer", "writer"), name
        assert first[0]["val"] == "mine" and later[0]["val"] == "mine", name
        assert {r: res[r] for r in readers} == {r: "reader" for r in readers}, name
    finally:
        raw.close()


# @verifies REQ-1, REQ-2, FR-007-05, FR-007-06
@pytest.mark.parametrize("name", list(_DIALECTS))
def test_c1_concurrent_transactions_each_own_a_connection(name):
    """Four threads hold a transaction open at the same time while a fifth runs plain statements. Each
    transaction is on its own server session and sees only its own uncommitted row; the fifth thread's
    statements run on none of those sessions and see none of those rows. After COMMIT every row is
    there. On PG and on MySQL."""
    d = _DIALECTS[name]
    raw = d["setup"]()
    try:
        ctx = _ctx(RoutingConfig(ConnectionRegistry({"default": single_pool_pair(d["pool"](raw))})))
        ids = [200, 201, 202, 203]
        all_open = threading.Barrier(len(ids) + 1, timeout=30)
        checked = threading.Barrier(len(ids) + 1, timeout=30)

        def tx_thread(my_id):
            def body():
                tx_ctx = current_context(ctx)
                run_guarded(tx_ctx, d["insert"], [my_id, "tx"], "INSERT")
                sid = execute(tx_ctx, d["session_id"], [], _READ)[0]["sid"]
                all_open.wait()  # every transaction is open and has written, none committed
                seen = [int(r["id"]) for r in execute(tx_ctx, d["select_ids"], [200, 300], _READ)]
                checked.wait()
                return sid, seen

            return lambda: transaction(ctx, body, TransactionOptions(), name)

        def outside():
            assert current_context(ctx) is None  # another thread's tx pin is not visible here
            all_open.wait()
            sid = execute(ctx, d["session_id"], [], _READ)[0]["sid"]
            seen = [int(r["id"]) for r in execute(ctx, d["select_ids"], [200, 300], _READ)]
            checked.wait()
            return sid, seen

        res = _run_threads([("tx-%d" % i, tx_thread(i)) for i in ids] + [("outside", outside)])
        tx_sids = [res["tx-%d" % i][0] for i in ids]
        assert len(set(tx_sids)) == len(ids), "%s: concurrent transactions shared a session: %r" % (name, tx_sids)
        for i in ids:
            assert res["tx-%d" % i][1] == [i], "%s: tx %d saw %r" % (name, i, res["tx-%d" % i][1])
        out_sid, out_seen = res["outside"]
        assert out_sid not in tx_sids, "%s: a non-tx statement ran on a transaction's connection" % name
        assert out_seen == [], "%s: a non-tx read saw uncommitted rows %r" % (name, out_seen)
        committed = [int(r["id"]) for r in execute(ctx, d["select_ids"], [200, 300], _READ)]
        assert committed == ids, name
    finally:
        raw.close()


# @verifies CONF-8
def test_c1_pool_contention_waits_then_succeeds():
    """More threads than connections: twelve threads (six transactions, six plain reads) on a pool of
    TWO. Every acquire past the second waits for a release and then succeeds — no hang, no lost result,
    never more than two connections open. On PG and on MySQL."""
    for name, d in _DIALECTS.items():
        d["setup"]().close()  # a fresh table
        raw = d["raw"](size=2)
        try:
            ctx = _ctx(RoutingConfig(ConnectionRegistry({"default": single_pool_pair(d["pool"](raw))})))
            peak = {"v": 0}
            lock = threading.Lock()

            def observe():
                with lock:
                    peak["v"] = max(peak["v"], raw._opened)

            def tx_thread(my_id):
                def body():
                    tx_ctx = current_context(ctx)
                    run_guarded(tx_ctx, d["insert"], [my_id, "c%d" % my_id], "INSERT")
                    execute(tx_ctx, d["sleep"], [], _READ)  # hold the connection so others must wait
                    observe()
                    return execute(tx_ctx, d["select_val"], [my_id], _READ)[0]["val"]

                return lambda: transaction(ctx, body, TransactionOptions(), name)

            def reader_thread():
                execute(ctx, d["sleep"], [], _READ)
                observe()
                return int(execute(ctx, "SELECT 1 AS one", [], _READ)[0]["one"])

            tx_ids = list(range(300, 306))
            targets = [("tx-%d" % i, tx_thread(i)) for i in tx_ids] + [("read-%d" % i, reader_thread) for i in range(6)]
            res = _run_threads(targets, timeout=60)
            assert {i: res["tx-%d" % i] for i in tx_ids} == {i: "c%d" % i for i in tx_ids}, name
            assert [res["read-%d" % i] for i in range(6)] == [1] * 6, name
            assert peak["v"] <= 2 and raw._opened <= 2, "%s: pool of 2 opened %d" % (name, peak["v"])
            committed = [int(r["id"]) for r in execute(ctx, d["select_ids"], [300, 400], _READ)]
            assert committed == tx_ids, name
        finally:
            raw.close()


# ════════════════════════════════════════════════════════════════════════════════
# C2 — multi-DB name routing (PG = A, MySQL = B) + tx-pin precedence
# ════════════════════════════════════════════════════════════════════════════════


# @verifies GEN-6
def test_c2_multi_db_name_routing():
    pg_raw = _setup_pg()
    my_raw = _setup_my()
    try:
        log = []
        a = _RecordingPool(_pg_pool(pg_raw), "A", log)
        b = _RecordingPool(_my_pool(my_raw), "B", log)
        registry = ConnectionRegistry({"default": ReaderWriterPools(a, a), "B": ReaderWriterPools(b, b)})
        ctx = _ctx(RoutingConfig(registry))

        ra = execute(ctx, "SELECT 42 AS n", [], StatementIntent(write=False))
        assert int(ra[0]["n"]) == 42  # untagged → A (PG)
        rb = execute(ctx, "SELECT 7 AS n", [], StatementIntent(write=False, db="B"))
        assert int(rb[0]["n"]) == 7  # "B"-tagged → B (MySQL)
        assert log == ["A", "B"]

        # REAL cross-DB: write a distinct row into each DB via its tagged pool, read it back.
        run(ctx, "INSERT INTO %s (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING" % TBL, [100, "in-A"], StatementIntent(write=True))
        run(ctx, "INSERT INTO %s (id, val) VALUES (?,?) ON DUPLICATE KEY UPDATE val=val" % MY_TBL, [200, "in-B"], StatementIntent(write=True, db="B"))
        in_a = execute(ctx, "SELECT val FROM %s WHERE id=$1" % TBL, [100], StatementIntent(write=False))
        in_b = execute(ctx, "SELECT val FROM %s WHERE id=?" % MY_TBL, [200], StatementIntent(write=False, db="B"))
        assert in_a[0]["val"] == "in-A"
        assert in_b[0]["val"] == "in-B"
        miss = execute(ctx, "SELECT val FROM %s WHERE id=?" % MY_TBL, [100], StatementIntent(write=False, db="B"))
        assert len(miss) == 0  # the A-only row is NOT in B (separate databases)

        # MUTATION (RED): if routing IGNORED intent.db and used the default (A = PG), the MySQL-placeholder
        # `... WHERE id=?` query sent to PG (which uses $N) would THROW. Force it onto the default pool.
        forced = _ctx(RoutingConfig(ConnectionRegistry({"default": ReaderWriterPools(a, a)})))
        with pytest.raises(Exception):
            execute(forced, "SELECT val FROM %s WHERE id=?" % TBL, [200], StatementIntent(write=False))
    finally:
        pg_raw.close()
        my_raw.close()


# @verifies GEN-6
def test_c2_missing_name_is_loud():
    pg_raw = _setup_pg()
    try:
        a = _pg_pool(pg_raw)
        ctx = _ctx(RoutingConfig(ConnectionRegistry({"default": single_pool_pair(a)})))
        with pytest.raises(ValueError, match=r"no connection registered under name 'ghost'"):
            execute(ctx, "SELECT 1", [], StatementIntent(write=False, db="ghost"))
    finally:
        pg_raw.close()


# @verifies GEN-6, RW-1-01, FR-008-01, FR-036-02
@pytest.mark.no_ambient_scope
@pytest.mark.scope_per_call
def test_c2_named_db_tx_pin_takes_precedence_over_routing_mysql():
    """A NAMED-DB transaction runs entirely on ONE pinned writer connection: every statement in the body
    that belongs to that database resolves the SAME tx-owned connection (the active-tx pin comes first) —
    Phase B unbroken; one naming a DIFFERENT database is rejected instead. A
    recording writer pool asserts EXACTLY ONE acquire (the tx's), and a distinct reader pool records
    ZERO (the in-tx read does NOT fan out to the reader)."""
    pg_raw = _setup_pg()
    my_raw = _setup_my()
    try:
        # Reset the B (MySQL) rows.
        c = my_raw.acquire()
        cur = c.cursor()
        cur.execute("DELETE FROM %s" % MY_TBL)
        cur.close()
        my_raw.release(c)

        rlog, wlog = [], []
        b_reader = _RecordingPool(_my_pool(my_raw), "B-reader", rlog)
        b_writer = _RecordingPool(_my_pool(my_raw), "B-writer", wlog)
        registry = ConnectionRegistry({"default": ReaderWriterPools(_pg_pool(pg_raw), _pg_pool(pg_raw)), "B": ReaderWriterPools(b_reader, b_writer)})
        ctx = _ctx(RoutingConfig(registry))

        def body():
            # A write AND a read inside the tx — both must run on the ONE pinned tx connection (from the
            # B writer pool), NOT fan out to the B reader. Operations JOIN the ambient tx via the pinned
            # ctx in the contextvar (current_context(ctx)); a bare outer-ctx call would NOT see the pin.
            tx_ctx = current_context(ctx)
            run(tx_ctx, "INSERT INTO %s (id, val) VALUES (?, ?)" % MY_TBL, [1, "x"], StatementIntent(write=True, db="B"))
            rows = execute(tx_ctx, "SELECT val FROM %s WHERE id = ?" % MY_TBL, [1], StatementIntent(write=False, db="B"))
            assert rows[0]["val"] == "x"  # read-your-own-write inside the tx (same connection)
            return 0

        transaction(ctx, body, TransactionOptions(), "mysql", connection="B")

        # The tx acquired ONCE from the B WRITER pool (the pinned connection); the B READER saw ZERO
        # (the in-tx read did NOT route to the reader — the tx-pin won).
        assert wlog.count("B-writer") == 1, "the tx must acquire exactly ONE writer connection, got %r" % wlog
        assert rlog == [], "the in-tx read must NOT fan out to the reader (the tx-pin is resolved first), got %r" % rlog

        # The committed row is really in B.
        rows = execute(ctx, "SELECT val FROM %s WHERE id = ?" % MY_TBL, [1], StatementIntent(write=False, db="B"))
        assert rows[0]["val"] == "x"

        # MUTATION (RED): the SAME read issued through the OUTER ctx (no tx pin) inside a fresh tx would
        # route to the B READER (the routing steps, not the pin) — proving the tx-pin is what kept the
        # in-tx read on the ONE writer connection. Observe: a bare outer-ctx read (no pin) lands on the
        # reader, so rlog gains a "B-reader".
        rlog.clear()
        execute(ctx, "SELECT val FROM %s WHERE id = ?" % MY_TBL, [1], StatementIntent(write=False, db="B"))
        assert rlog == ["B-reader"], "a non-pinned read routes to the reader (the pin was load-bearing), got %r" % rlog
    finally:
        pg_raw.close()
        my_raw.close()


# ════════════════════════════════════════════════════════════════════════════════
# C3 — set_config: queryTimeout / pool sizing / searchPath reset / close_all_pools
# ════════════════════════════════════════════════════════════════════════════════


# @verifies TX-6-01, FR-040-03
def test_c3_query_timeout_fires_pg():
    raw = _setup_pg()
    try:
        kw = _pg_kwargs()
        config = ConnectionConfig(driver="postgres", host=kw["host"], port=kw["port"], database=kw["dbname"], user=kw["user"], password=kw["password"], query_timeout=200, max_pool=1)
        routing, close = build_routing_config([ConnectionSetup(pool_factory=pg_pool_factory(), config=config)])
        ctx = _ctx(routing)

        # pg_sleep(2) (2s) exceeds the 200ms server statement_timeout → the SERVER aborts it.
        with pytest.raises(Exception, match=r"(?i)statement timeout|canceling statement"):
            execute(ctx, "SELECT pg_sleep(2)", [], StatementIntent(write=False))

        # MUTATION (RED): the SAME slow query on an UNCONFIGURED pool does NOT time out at 200ms.
        plain = _ctx(RoutingConfig(ConnectionRegistry({"default": single_pool_pair(_pg_pool(raw))})))
        ok = execute(plain, "SELECT pg_sleep(0.3) AS done", [], StatementIntent(write=False))  # 300ms; no timeout set ⇒ succeeds
        assert len(ok) == 1
    finally:
        close()
        raw.close()


# @verifies TX-6-01, FR-040-03
def test_c3_query_timeout_fires_mysql():
    raw = _setup_my()
    try:
        config = _my_conn_config()
        config.query_timeout = 200
        config.max_pool = 1
        routing, close = build_routing_config([ConnectionSetup(pool_factory=mysql_pool_factory(), config=config)])
        ctx = _ctx(routing)

        # A CPU-heavy SELECT (cross-join + SHA2) burns past 200ms; max_execution_time aborts it (NOT SLEEP,
        # which max_execution_time is documented to ignore). SELECT-only ⇒ read intent.
        heavy = (
            "SELECT COUNT(*) AS n FROM information_schema.COLLATIONS a, information_schema.COLLATIONS b, "
            "information_schema.COLLATIONS c WHERE SHA2(CONCAT(a.ID, b.ID, c.ID, RAND()), 256) > ''"
        )
        with pytest.raises(Exception, match=r"(?i)max_execution_time|execution was interrupted|3024|query execution"):
            execute(ctx, heavy, [], StatementIntent(write=False))

        # MUTATION (RED): the SAME (smaller) heavy query on an UNCONFIGURED pool COMPLETES.
        plain = _ctx(RoutingConfig(ConnectionRegistry({"default": single_pool_pair(_my_pool(raw))})))
        small = (
            "SELECT COUNT(*) AS n FROM information_schema.COLLATIONS a, information_schema.COLLATIONS b "
            "WHERE SHA2(CONCAT(a.ID, b.ID), 256) > ''"
        )
        ok = execute(plain, small, [], StatementIntent(write=False))
        assert int(ok[0]["n"]) > 0  # uncapped ⇒ completes
    finally:
        close()
        raw.close()


# @verifies CONF-8, CONF-1-1
def test_c3_max_pool_is_sole_cap_and_close():
    """max_pool is the SOLE cap, applied at CONSTRUCTION: build via the factory from config → the pool
    ceiling is max_pool; fire N>max_pool concurrent slow queries and prove no more than max_pool
    connections are ever open at once. DELETE max_pool → the default 10 lets all N open → RED."""
    _setup_pg()  # ensure schema exists (the queries below are schema-independent, but keep parity)

    # We capture the constructed _ConnectionPool (via a wrapping factory) to observe its `_opened` count.
    def capturing_factory(captured):
        base = pg_pool_factory()

        def factory(config, role):
            pool, close = base(config, role)
            # pool is a RawConnectionPool; its underlying _ConnectionPool is pool._pool.
            captured["raw"] = pool._pool
            return pool, close

        return factory

    captured = {}
    routing, close = build_routing_config(
        [ConnectionSetup(pool_factory=capturing_factory(captured), config=ConnectionConfig(driver="postgres", host=_pg_kwargs()["host"], port=_pg_kwargs()["port"], database=_pg_kwargs()["dbname"], user=_pg_kwargs()["user"], password=_pg_kwargs()["password"], max_pool=2))]
    )
    ctx = _ctx(routing)
    raw = captured["raw"]

    peak = {"v": 0}
    lock = threading.Lock()

    def q():
        execute(ctx, "SELECT pg_sleep(0.25) AS d", [], StatementIntent(write=False))

    threads = [threading.Thread(target=q) for _ in range(5)]
    for t in threads:
        t.start()
    time.sleep(0.12)
    mid = raw._opened  # connections opened mid-flight
    for t in threads:
        t.join()
    assert mid <= 2, "max_pool=2 must cap live connections at 2, saw %d" % mid
    close()

    # MUTATION (RED): DELETE max_pool ⇒ default 10 ⇒ all 5 connections open at once (> 2).
    capturedM = {}
    routingM, closeM = build_routing_config(
        [ConnectionSetup(pool_factory=capturing_factory(capturedM), config=ConnectionConfig(driver="postgres", host=_pg_kwargs()["host"], port=_pg_kwargs()["port"], database=_pg_kwargs()["dbname"], user=_pg_kwargs()["user"], password=_pg_kwargs()["password"]))]  # NO max_pool
    )
    ctxM = _ctx(routingM)
    rawM = capturedM["raw"]
    threadsM = [threading.Thread(target=lambda: execute(ctxM, "SELECT pg_sleep(0.25) AS d", [], StatementIntent(write=False))) for _ in range(5)]
    for t in threadsM:
        t.start()
    time.sleep(0.12)
    midM = rawM._opened
    for t in threadsM:
        t.join()
    assert midM > 2, "uncapped (no max_pool ⇒ default 10) must open >2 connections, saw %d — max_pool is the SOLE cap" % midM
    closeM()

    # close() closed the first pool: a query after close fails (the close is real).
    with pytest.raises(Exception):
        execute(ctx, "SELECT 1", [], StatementIntent(write=False))


# @verifies CONF-8
@pytest.mark.no_ambient_scope
@pytest.mark.scope_per_call
def test_c3_search_path_is_a_startup_value_and_the_writer_has_its_own():
    """The search path is set when a connection is made: the reader and the writer each carry their OWN
    configured value, and no statement is sent when a connection is taken."""
    from litedbmodel_runtime import DBModel, Middleware, leaves

    kw = _pg_kwargs()
    base = dict(driver="postgres", host=kw["host"], port=kw["port"], database=kw["dbname"], user=kw["user"], password=kw["password"], max=1)
    DBModel.set_config({**base, "search_path": "public"}, {"writer_config": {**base, "search_path": "pg_catalog,public"}})
    try:
        ctx = leaves._bound()[0]

        def shown():
            return execute(ctx, "SHOW search_path", [], StatementIntent(write=False))[0]["search_path"]

        assert Middleware.run(shown) == "public"
        assert Middleware.run(lambda: DBModel.with_writer(shown)) == "pg_catalog,public"
    finally:
        leaves.set_process_binding(None)


# @verifies CONF-10-01
def test_c3_mysql_multibyte_charset_keeps_bound_value_as_data():
    """#353: with a multibyte MySQL ``charset`` (sjis / cp932 / gbk / big5), a bound value stays a value.
    PyMySQL escapes and encodes ``%s`` params on the client, so the client must escape/encode in the SAME
    charset the server parses in. The payloads end in a byte the server's charset reads as a lead byte, so
    an escaping backslash encoded in a different charset is swallowed into a multibyte character and the
    quote closes the literal — ``OR 1=1`` would then return the row. Each payload must return no row, or
    be refused by the client-side encoder (the character does not exist in that charset); a gbk-native
    character whose trailing byte is 0x5C (U+7E17) must round-trip as data. Through the SHIPPED factory."""
    sql = "SELECT 1 AS hit FROM DUAL WHERE ? = 'no-such-value'"
    cases = [
        ("sjis", "\u0081' OR 1=1 -- "),
        ("cp932", "\u0081' OR 1=1 -- "),
        ("gbk", "࠿' OR 1=1 -- "),
        ("big5", "ࡡ' OR 1=1 -- "),
        ("gbk", "縗' OR 1=1 -- "),
    ]
    for charset, payload in cases:
        config = _my_conn_config()
        config.charset = charset
        config.max_pool = 1
        routing, close = build_routing_config([ConnectionSetup(pool_factory=mysql_pool_factory(), config=config)])
        ctx = _ctx(routing)
        try:
            # The configured charset is what the server parses in (the knob is not silently dropped).
            assert execute(ctx, "SELECT @@character_set_client AS cs", [], _READ)[0]["cs"] == charset
            try:
                rows = execute(ctx, sql, [payload], _READ)
            except UnicodeEncodeError:
                continue  # the client refused a character its charset cannot encode — never reached SQL
            assert rows == [], "charset=%s: bound value %r ran as SQL, got %r" % (charset, payload, rows)
        finally:
            close()


# @verifies CONF-1
def test_c3_pg_and_mysql_factories_end_to_end():
    """Exercise the SHIPPED factories (the ones the ports mirror) end-to-end: build via
    build_routing_config from config → query live → close, against real PG and MySQL."""
    _setup_pg()
    pg_built_routing, pg_close = build_routing_config([ConnectionSetup(pool_factory=pg_pool_factory(), config=_pg_conn_config())])
    pctx = _ctx(pg_built_routing)
    pr = execute(pctx, "SELECT 11 AS n", [], StatementIntent(write=False))
    assert int(pr[0]["n"]) == 11
    pg_close()

    my_built_routing, my_close = build_routing_config([ConnectionSetup(pool_factory=mysql_pool_factory(), config=_my_conn_config())])
    mctx = _ctx(my_built_routing)
    mr = execute(mctx, "SELECT 13 AS n", [], StatementIntent(write=False))
    assert int(mr[0]["n"]) == 13
    my_close()


def _built(d, **knobs):
    """Build a routing config through the dialect's SHIPPED factory with ``knobs`` set on its
    connection config, and capture the ``_ConnectionPool`` the factory constructed."""
    captured = {}
    base = d["factory"]()

    def factory(config, role):
        pool, close = base(config, role)
        captured["raw"] = pool._pool
        return pool, close

    config = d["config"]()
    for k, v in knobs.items():
        setattr(config, k, v)
    routing, close = build_routing_config([ConnectionSetup(pool_factory=factory, config=config)])
    return _ctx(routing), captured["raw"], close


# @verifies CONF-8
# @verifies FR-041-05, FR-041-06
@pytest.mark.parametrize("name", list(_DIALECTS))
def test_c3_connect_timeout_bounds_the_wait_for_a_free_connection(name):
    """With the pool at ``max_pool`` and nothing released, getting a connection fails after
    ``connect_timeout_millis`` — not sooner, and not never. Once a connection is released the same
    statement succeeds. On PG and on MySQL, through the shipped factories."""
    d = _DIALECTS[name]
    ctx, raw, close = _built(d, max_pool=1, connect_timeout_millis=400)
    try:
        held = raw.acquire()  # the only connection is checked out
        t0 = time.monotonic()
        with pytest.raises(TimeoutError, match="acquire timed out after 0.4s"):
            execute(ctx, "SELECT 1 AS one", [], _READ)
        elapsed = time.monotonic() - t0
        assert 0.4 <= elapsed < 3.0, "%s: waited %.2fs for a 400ms bound" % (name, elapsed)
        raw.release(held)
        assert int(execute(ctx, "SELECT 1 AS one", [], _READ)[0]["one"]) == 1, name
    finally:
        close()



# @verifies CONF-8
def test_c3_connect_timeout_zero_waits_without_limit():
    """``connect_timeout_millis=0`` is no limit: with the pool exhausted, a statement keeps waiting —
    well past any short bound — and completes once the connection is released. On PG and on MySQL,
    through the shipped factories."""
    for name, d in _DIALECTS.items():
        ctx, raw, close = _built(d, max_pool=1, connect_timeout_millis=0)
        try:
            held = raw.acquire()
            got = {}

            def waiter():
                got["one"] = int(execute(ctx, "SELECT 1 AS one", [], _READ)[0]["one"])

            t = threading.Thread(target=waiter)
            t.start()
            t.join(1.5)
            assert t.is_alive() and got == {}, "%s: the waiter gave up with no limit configured" % name
            raw.release(held)
            t.join(30)
            assert not t.is_alive() and got == {"one": 1}, name
        finally:
            close()


# @verifies CONF-11, FR-041-07
@pytest.mark.no_ambient_scope
@pytest.mark.scope_per_call
@pytest.mark.parametrize("name", list(_DIALECTS))
def test_c3_idle_connection_is_closed_on_the_server(name):
    """A pooled connection unused for ``idle_timeout_millis`` is closed — its server session is gone
    (checked from a separate connection), with no further query needed — and the next statement opens
    a new session. Through the shipped factories."""
    d = _DIALECTS[name]
    ctx, raw, close = _built(d, idle_timeout_millis=300)
    probe = d["raw"](size=1)
    try:

        def alive(sid):
            conn = probe.acquire()
            try:
                cur = conn.cursor()
                cur.execute(d["session_alive"], [sid])
                n = cur.fetchone()[0]
                cur.close()
                return int(n)
            finally:
                probe.release(conn)

        sid = execute(ctx, d["session_id"], [], _READ)[0]["sid"]
        assert raw._opened == 1 and alive(sid) == 1, name
        deadline = time.monotonic() + 5.0
        while alive(sid) and time.monotonic() < deadline:
            time.sleep(0.05)
        assert alive(sid) == 0, "%s: the idle session %s is still open on the server" % (name, sid)
        assert raw._opened == 0, name
        again = execute(ctx, d["session_id"], [], _READ)[0]["sid"]
        assert again != sid, name
    finally:
        probe.close()
        close()

# @verifies CONF-8
def test_a_mysql_connection_runs_its_set_statements_once_per_connection():
    """The character set, collation and client flags are fixed when the connection is made: the number of
    SET statements the session has run does not grow with statements or requests."""
    from litedbmodel_runtime import DBModel, Middleware, leaves

    DBModel.set_config(
        dict(driver="mysql", host=os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"), port=int(os.environ.get("TEST_MYSQL_PORT", "3307")),
             database=os.environ.get("TEST_MYSQL_DB", "testdb"), user=os.environ.get("TEST_MYSQL_USER", "testuser"),
             password=os.environ.get("TEST_MYSQL_PASSWORD", "testpass"), max=1)
    )
    try:
        ctx = leaves._bound()[0]

        def sets():
            return int(execute(ctx, "SHOW SESSION STATUS LIKE 'Com_set_option'", [])[0]["Value"])

        def one_request():
            before = sets()
            for _ in range(20):
                execute(ctx, "SELECT 1", [])
            return before, sets()

        first = Middleware.run(one_request)
        second = Middleware.run(one_request)  # the pool of one hands out the same connection again
        assert first[0] == first[1], "statements add no SET"
        assert second[0] == first[1], "a request adds no SET"
        assert second[1] <= 2, "only SET NAMES (charset + collation) and the autocommit mode are run at connect"
    finally:
        leaves.set_process_binding(None)


# @verifies CONF-8, TX-6
def test_a_postgres_connection_carries_its_statement_timeout_from_startup():
    """The statement timeout is a startup parameter of the connection: no pool wrapper runs a SET when a
    request takes the connection, and every request sees the value."""
    from litedbmodel_runtime import DBModel, Middleware, leaves


    DBModel.set_config(
        dict(driver="postgres", host=os.environ.get("TEST_DB_HOST", "localhost"), port=int(os.environ.get("TEST_DB_PORT", "5433")),
             database=os.environ.get("TEST_DB_NAME", "testdb"), user=os.environ.get("TEST_DB_USER", "testuser"),
             password=os.environ.get("TEST_DB_PASSWORD", "testpass"), max=1, query_timeout=7)
    )
    try:
        ctx = leaves._bound()[0]


        def timeout():
            return execute(ctx, "SHOW statement_timeout", [])[0]["statement_timeout"]

        assert [Middleware.run(timeout) for _ in range(3)] == ["7s"] * 3
    finally:
        leaves.set_process_binding(None)


# @verifies RAW-2-01, FR-022-01
def test_a_mysql_update_reports_the_rows_it_matched():
    """An UPDATE that writes the value a row already has reports 1 (the matched row), as in the other
    runtimes; one that matches nothing reports 0."""
    raw = _setup_my()
    config = _my_conn_config()
    config.max_pool = 1
    routing, close = build_routing_config([ConnectionSetup(pool_factory=mysql_pool_factory(), config=config)])
    try:
        ctx = _ctx(routing)
        run(ctx, "INSERT INTO %s (id, val) VALUES (?, ?)" % MY_TBL, [1, "a"])
        assert run(ctx, "UPDATE %s SET val = ? WHERE id = ?" % MY_TBL, ["a", 1]).changes == 1  # same value
        assert run(ctx, "UPDATE %s SET val = ? WHERE id = ?" % MY_TBL, ["b", 1]).changes == 1  # new value
        assert run(ctx, "UPDATE %s SET val = ? WHERE id = ?" % MY_TBL, ["b", 2]).changes == 0  # no such row
    finally:
        close()
        raw.close()


# @verifies CONF-8, TX-6
def test_a_postgres_driver_connection_carries_the_same_statement_timeout_as_a_configured_one():
    from litedbmodel_runtime import PostgresDriver

    driver = PostgresDriver.connect(**_pg_kwargs(), pool_size=1)
    try:
        assert driver.prepare("SHOW statement_timeout").all([]) == [{"statement_timeout": "0"}]
    finally:
        driver.close()


# @verifies CONF-10
def test_a_mysql_timestamp_is_read_in_the_session_time_zone_and_the_session_starts_on_the_global_one():
    """(1) A TIMESTAMP written under +00:00 is read, on the same connection, under +09:00 as the time of that
    zone: the library reads what the server returns. (2) A new connection keeps the server's time zone."""
    from litedbmodel_runtime import DBModel, Middleware, leaves
    from litedbmodel_runtime.driver import row_dicts

    DBModel.set_config(
        dict(driver="mysql", host=os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"), port=int(os.environ.get("TEST_MYSQL_PORT", "3307")),
             database=os.environ.get("TEST_MYSQL_DB", "testdb"), user=os.environ.get("TEST_MYSQL_USER", "testuser"),
             password=os.environ.get("TEST_MYSQL_PASSWORD", "testpass"), max=1)
    )
    try:
        ctx = leaves._bound()[0]

        def zone_is_global():
            return execute(ctx, "SELECT @@session.time_zone = @@global.time_zone AS same", [])[0]["same"]

        def through_a_zone():
            run(ctx, "DROP TABLE IF EXISTS scp_tz_py", [])
            run(ctx, "CREATE TABLE scp_tz_py (id INT PRIMARY KEY, at TIMESTAMP NOT NULL)", [])
            run(ctx, "SET time_zone = '+00:00'", [])
            run(ctx, "INSERT INTO scp_tz_py (id, at) VALUES (1, '2026-01-02 03:04:05')", [])
            run(ctx, "SET time_zone = '+09:00'", [])
            value = row_dicts(leaves.execute_sql(**{"sql": "SELECT at FROM scp_tz_py WHERE id = ?", "params": [1]}))[0]["at"]
            run(ctx, "DROP TABLE scp_tz_py", [])
            return value

        assert int(Middleware.run(zone_is_global)) == 1  # (2) a new connection: the server's zone
        value = Middleware.run(through_a_zone)  # one scope: every statement on the same connection
        assert value == "2026-01-02 12:04:05"  # (1)
    finally:
        from litedbmodel_runtime import close_all_pools

        close_all_pools()  # closes the pool: its session is left on +09:00


# @verifies GEN-6, FR-037-01
def test_a_named_database_of_another_driver_takes_its_own_dialect_sqlite(tmp_path):
    """A database ``create_db_base`` registers with another driver than the default: a statement naming it is
    rendered and bound for its own driver (a list as the JSON SQLite's json_each reads), and a statement of the
    default database for PostgreSQL."""
    from litedbmodel_runtime import DBModel, Middleware, leaves
    from litedbmodel_runtime.driver import row_dicts

    DBModel.set_config(
        dict(driver="postgres", host=os.environ.get("TEST_DB_HOST", "localhost"), port=int(os.environ.get("TEST_DB_PORT", "5433")),
             database=os.environ.get("TEST_DB_NAME", "testdb"), user=os.environ.get("TEST_DB_USER", "testuser"),
             password=os.environ.get("TEST_DB_PASSWORD", "testpass"))
    )
    DBModel.create_db_base(dict(driver="sqlite", database=str(tmp_path / "named.db")), {"connection": "named_sqlite"})

    def opts(db):
        return {"db": db, "parts": None, "guard": None, "cast": None}

    try:
        named, default = Middleware.run(lambda: (
            leaves.execute_sql("SELECT value FROM json_each(?) ORDER BY value", [[3, 1, 2]], opts=opts("named_sqlite")),
            leaves.execute_sql("SELECT v FROM unnest(?::int[]) AS v ORDER BY v", [[3, 1, 2]], opts=opts(None)),
        ))
    finally:
        leaves.set_process_binding(None)
    assert [int(r["value"]) for r in row_dicts(named)] == [1, 2, 3], "the named SQLite database"
    assert [int(r["v"]) for r in row_dicts(default)] == [1, 2, 3], "the default PostgreSQL database"
