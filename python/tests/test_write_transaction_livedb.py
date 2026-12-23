"""A declared write runs only inside a transaction: what refuses it, where its statements go, and what is left
behind — on real SQLite, PostgreSQL and MySQL.

The PostgreSQL and MySQL legs are gated behind LITEDBMODEL_TX_ISOLATION=1 (the shared live-DB gate).
"""

from __future__ import annotations

import asyncio
import os
import sqlite3
import threading

import pytest

from litedbmodel_runtime import (
    ConnectionConfig,
    ConnectionRegistry,
    ConnectionSetup,
    ExecutionContext,
    MiddlewareChain,
    RoutingConfig,
    TransactionClosedError,
    TransactionOptions,
    WriteInReadOnlyContextError,
    WriteOutsideTransactionError,
    WriterStickyClock,
    build_routing_config,
    clear_middlewares,
    context_for_driver,
    create_middleware,
    current_context,
    mysql_pool_factory,
    pg_pool_factory,
    raw_execute,
    rt,
    run_guarded,
    run_with_pinned_context,
    single_pool_pair,
    sql_failure_of,
    transaction,
    use,
    with_leaf_transport,
    with_transaction,
    with_writer,
)
from litedbmodel_runtime.connection_routing import ConnectionPool, ReaderWriterPools, _pool_exec_config
from litedbmodel_runtime.leaves import execute_sql
from test_rt_livedb import EVERY_DB, _Db, _step, _target, every_db, servers

T = f"scp_write_py_{os.getpid()}"
COLS = ("id", "name")
BEFORE = [(1, "a"), (2, "b")]


@pytest.fixture
def db(request):
    d = _Db(request.param)
    d.ddl(f"DROP TABLE IF EXISTS {T}", f"CREATE TABLE {T} (id INTEGER PRIMARY KEY, name VARCHAR(40) UNIQUE)")
    d.ddl(f"INSERT INTO {T} (id, name) VALUES (1, 'a'), (2, 'b')")
    yield d
    clear_middlewares()
    d.ddl(f"DROP TABLE IF EXISTS {T}")
    d.driver.close()


def _rows(d):
    """What another reader sees — on SQLite, whose database lives in its one connection, what this one does."""
    other = d if d.name == "sqlite" else _Db(d.name)
    try:
        return [(r["id"], r["name"]) for r in other.driver.all(f"SELECT id, name FROM {T} ORDER BY id", ())]
    finally:
        if other is not d:
            other.driver.close()


def _insert(id_, name=None, **kw):
    return rt.execute(f"INSERT INTO {T} (id, name) VALUES (?, ?)", (id_, name or f"n{id_}"), **kw)["changes"]


def _read(**kw):
    return [r[0] for r in rt.query(f"SELECT id FROM {T} ORDER BY id", (), ("id",), **kw)]


def _writes(d):
    """Each form a generated module writes in, and the guarded seam."""
    hint = " /*scp:pk=id;ai=*/" if d.name == "mysql" else ""
    upsert = "ON DUPLICATE KEY UPDATE name = VALUES(name)" if d.name == "mysql" else "ON CONFLICT (id) DO UPDATE SET name = excluded.name"
    insert = f"INSERT INTO {T} (id, name) VALUES (?, ?)"
    returning = f"{insert} RETURNING id, name{hint}"
    leaf = lambda sql, rows: execute_sql(
        {"sql": sql, "params": [3, "c"], "opts": {"db": None, "write": {"returning": rows}, "whereDynamic": None, "guard": None}}
    )
    numbered = insert.replace("?, ?", "$1, $2") if d.name == "postgres" else insert
    return {
        "insert": lambda: rt.execute(insert, (3, "c")),
        "update": lambda: rt.execute(f"UPDATE {T} SET name = ? WHERE id = ?", ("x", 1)),
        "delete": lambda: rt.execute(f"DELETE FROM {T} WHERE id = ?", (1,)),
        "upsert": lambda: rt.execute(f"{insert} {upsert}", (1, "x")),
        "batch": lambda: rt.execute(f"{insert}, (?, ?)", (3, "c", 4, "d")),
        "returning": lambda: rt.query(returning, (3, "c"), COLS, write=True),
        "returning, named": lambda: rt.query_named(returning, (3, "c"), COLS, write=True),
        "leaf": lambda: leaf(insert, False),
        "leaf, returning": lambda: leaf(returning, True),
        "guarded": lambda: run_guarded(d.ctx, numbered, [3, "c"], "INSERT", T),
    }


def _refused(d, write, error, kind):
    with pytest.raises(rt.BehaviorError) as caught:
        d.bound(lambda: _step("n0", write))
    refused = caught.value.__cause__
    failure = sql_failure_of(caught.value)
    assert (type(refused), failure.kind, failure.cause) == (error, kind, refused)
    assert "INSERT INTO" not in str(refused) and "UPDATE " not in str(refused)


# ── What refuses a write ──────────────────────────────────────────────────────


@every_db
def test_a_write_outside_a_transaction_is_refused(db):
    seen = []

    def hook(state, next_, sql, params):
        seen.append(sql)
        return next_(sql, params)

    for observed in (False, True):
        if observed:
            use(create_middleware(execute=hook))
        for name, write in _writes(db).items():
            _refused(db, write, WriteOutsideTransactionError, "write_outside_transaction")
            assert seen == [], name
        assert _rows(db) == BEFORE
        seen.clear()
    clear_middlewares()
    for name, write in _writes(db).items():
        db.written(lambda: (write(), rt.execute(f"DELETE FROM {T} WHERE id > 2", ()), rt.execute(f"UPDATE {T} SET name = 'a' WHERE id = 1", ())))


@every_db
def test_a_write_in_a_read_only_scope_is_refused(db):
    refused = lambda write: _refused(db, write, WriteInReadOnlyContextError, "write_in_read_only_context")
    # `T` is read in the scope; it is the writes that are refused.
    for write in _writes(db).values():
        with_writer(lambda: (db.bound(_read), refused(write)))
    inside = lambda body: transaction(db.ctx, body, None, db.name)
    write = _writes(db)["insert"]
    read_only = lambda body: run_with_pinned_context(current_context(db.ctx).with_read_only(), body)
    inside(lambda: with_writer(lambda: refused(write)))
    inside(lambda: read_only(lambda: refused(write)))
    with_writer(lambda: inside(lambda: refused(write)))
    with pytest.raises(WriteInReadOnlyContextError):
        inside(lambda: with_leaf_transport(db.ctx.with_read_only(), db.name, write))
    assert _rows(db) == BEFORE
    # … and allowed again after it.
    db.bound(lambda: inside(lambda: (with_writer(_read), _insert(3))))
    assert _rows(db) == [*BEFORE, (3, "n3")]


@every_db
def test_the_transaction_of_another_database_is_not_a_writes_own(db):
    other = _Db("sqlite")
    other.ddl(f"CREATE TABLE {T} (id INTEGER PRIMARY KEY, name TEXT)")
    transaction(
        other.ctx,
        lambda: (
            other.bound(lambda: _insert(9)),
            _refused(db, _writes(db)["insert"], WriteOutsideTransactionError, "write_outside_transaction"),
        ),
        None,
        "sqlite",
    )
    transaction(db.ctx, lambda: _refused(other, lambda: _insert(8), WriteOutsideTransactionError, "write_outside_transaction"), None, db.name)
    assert _rows(db) == BEFORE and other.bound(_read) == [9]
    # A write that names a database its transaction is not on.
    with pytest.raises(ValueError, match="names connection 'other'"):
        db.written(lambda: _insert(3, db="other"))
    assert _rows(db) == BEFORE


@every_db
def test_a_write_that_outlives_its_transaction_is_refused_as_that(db):
    leaked = transaction(db.ctx, lambda: current_context(db.ctx), None, db.name)
    for write in (lambda: _insert(3), lambda: run_guarded(leaked, "SELECT 1", [], "INSERT")):
        with pytest.raises(TransactionClosedError):
            with_leaf_transport(leaked, db.name, write)
    assert _rows(db) == BEFORE


# ── Where the statements go ───────────────────────────────────────────────────


class _OneSqlite(ConnectionPool):
    def __init__(self):
        self.conn = sqlite3.connect(":memory:", isolation_level=None)

    def acquire(self):
        return self.conn

    def release(self, conn, destroy=False):
        pass


class _Counted:
    """A pool that names itself at every checkout."""

    def __init__(self, pool, name, used):
        self._real, self._name, self._used = pool, name, used
        self.xform, self.emulate_returning = _pool_exec_config(pool)

    def acquire(self):
        self._used.append(self._name)
        return self._real.acquire()

    def __getattr__(self, name):
        return getattr(self._real, name)


class _Split:
    """A master and a replica that hold different rows: 1 is on the master, 100 on the replica."""

    def __init__(self, name):
        self.name, self._close, self.used, self.seen, self.now = name, [], [], [], 0
        where = {"master": f"{T}_m", "replica": f"{T}_r"}
        self._setup = None if name == "sqlite" else _Db(name)
        self._where = where.values()
        pools = {}
        for role, space in where.items():
            if name == "sqlite":
                pool = _OneSqlite()
            else:
                self._setup.ddl(f"CREATE {'SCHEMA' if name == 'postgres' else 'DATABASE'} {space}")
                at = {"search_path": space} if name == "postgres" else {"database": space}
                config = ConnectionConfig(driver=name, **{**_target(name), **at})
                factory = pg_pool_factory() if name == "postgres" else mysql_pool_factory()
                routing, close = build_routing_config([ConnectionSetup(pool_factory=factory, config=config)])
                self._close.append(close)
                pool = routing.registry.pair_for(None).writer
            single = RoutingConfig(ConnectionRegistry.from_default(single_pool_pair(pool)).build(), WriterStickyClock())
            alone = ExecutionContext(None, MiddlewareChain(), routing=single)
            raw_execute(alone, f"CREATE TABLE {T} (id INTEGER PRIMARY KEY, name VARCHAR(40))")
            raw_execute(alone, f"INSERT INTO {T} (id) VALUES ({1 if role == 'master' else 100})")
            pools[role] = pool, alone
        self.alone = {role: alone for role, (_, alone) in pools.items()}
        pair = ReaderWriterPools(*[_Counted(pools[r][0], r, self.used) for r in ("replica", "master")])
        observe = MiddlewareChain([lambda sql, params, next_: (self.seen.append(sql), next_(sql, params))[1]])
        self.ctx = ExecutionContext(
            None, observe, routing=RoutingConfig(ConnectionRegistry.from_default(pair).build(), WriterStickyClock(now=lambda: self.now))
        )

    def bound(self, fn):
        return with_leaf_transport(self.ctx, self.name, fn)

    def rows(self, role):
        return with_leaf_transport(self.alone[role], self.name, _read)

    def close(self):
        for close in self._close:
            close()
        if self._setup is not None:
            for space in self._where:
                self._setup.ddl(f"DROP SCHEMA {space} CASCADE" if self.name == "postgres" else f"DROP DATABASE {space}")
            self._setup.driver.close()


@pytest.mark.parametrize("name", EVERY_DB)
def test_the_statements_of_a_transaction_run_on_the_master(name):
    s = _Split(name)
    try:

        def scope():
            with pytest.raises(WriteOutsideTransactionError):
                _insert(2)
            assert (s.used, s.seen) == ([], []) and _read() == [100]

            def body():
                assert _read() == [1]
                assert _insert(2) == 1 and _read() == [1, 2]
                assert _insert(3) == 1 and _read() == [1, 2, 3]

            def failing():
                body()
                raise KeyError("app")

            for run, left in ((failing, [1]), (body, [1, 2, 3])):
                s.used.clear()
                s.seen.clear()
                if run is failing:
                    with pytest.raises(KeyError):
                        transaction(s.ctx, run, None, name)
                else:
                    transaction(s.ctx, run, None, name)
                assert s.used == ["master"]  # one connection for all of it
                assert [q for q in s.seen if q in ("BEGIN", "COMMIT", "ROLLBACK")] == ["BEGIN", "ROLLBACK" if run is failing else "COMMIT"]
                assert s.rows("master") == left
                assert _read() == ([100] if run is failing else left)  # a commit makes the reads after it sticky
            s.now += 6000
            assert _read() == [100]

        s.bound(scope)
        assert (s.rows("master"), s.rows("replica")) == ([1, 2, 3], [100])
    finally:
        s.close()


@every_db
def test_a_transaction_reads_its_own_rows_and_no_one_else_does(db):
    child = f"{T}_child"
    db.ddl(f"DROP TABLE IF EXISTS {child}", f"CREATE TABLE {child} (id INTEGER PRIMARY KEY, parent INTEGER, below INTEGER)")
    keys = {
        "sqlite": ("IN (SELECT value FROM json_each(?))", "[3]"),
        "postgres": ("= ANY(?)", [3]),
        "mysql": ("IN (SELECT k FROM JSON_TABLE(?, '$[*]' COLUMNS (k BIGINT PATH '$')) AS j)", "[3]"),
    }[db.name]
    children = lambda column: [r[0] for r in rt.query(f"SELECT id FROM {child} WHERE {column} {keys[0]} ORDER BY id", (keys[1],), ("id",))]

    def body():
        _insert(3)
        rt.execute(f"INSERT INTO {child} (id, parent, below) VALUES (?, ?, ?), (?, ?, ?)", (10, 3, None, 11, None, 3))
        assert rt.one_or_none(rt.query(f"SELECT name FROM {T} WHERE id = ?", (3,), ("name",))) == ("n3",)
        assert (children("parent"), children("below")) == ([10], [11])
        if db.name != "sqlite":
            assert _rows(db) == BEFORE
        rt.execute("SAVEPOINT s", ())
        _insert(4)
        rt.execute("ROLLBACK TO SAVEPOINT s", ())
        rt.execute("RELEASE SAVEPOINT s", ())
        assert _read() == [1, 2, 3]

    try:
        db.written(body)
        assert _rows(db) == [*BEFORE, (3, "n3")]
    finally:
        db.ddl(f"DROP TABLE {child}")


# ── Several at once ───────────────────────────────────────────────────────────


@servers
@pytest.mark.parametrize("by", ["thread", "asyncio"])
def test_the_transaction_of_one_flow_is_not_anothers(db, by):
    """Two transactions are open at the same time, and a write next to them is still outside one."""
    both, checked = threading.Barrier(3, timeout=20), threading.Barrier(3, timeout=20)

    def flow(id_, fail):
        def body():
            _insert(id_)
            both.wait()
            assert _read() == [1, 2, id_]
            checked.wait()
            if fail:
                raise KeyError("app")

        try:
            db.written(body)
        except KeyError:
            return "undone"
        return "kept"

    def beside():
        both.wait()
        _refused(db, lambda: _insert(5), WriteOutsideTransactionError, "write_outside_transaction")
        assert _rows(db) == BEFORE
        checked.wait()

    jobs = [lambda: flow(3, False), lambda: flow(4, True), beside]
    if by == "thread":
        results = [None] * 3

        def work(i):
            results[i] = jobs[i]()

        threads = [threading.Thread(target=work, args=(i,)) for i in range(3)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(30)
    else:

        async def main():
            return await asyncio.gather(*[asyncio.to_thread(job) for job in jobs])

        results = asyncio.run(main())
    assert results == ["kept", "undone", None]
    assert _rows(db) == [*BEFORE, (3, "n3")]


@every_db
def test_no_failure_leaves_a_transaction_open(db):
    """After each, a statement of the application's own on the same pool is committed by itself."""
    failures = {
        "count": lambda: rt.exactly_one(rt.query(f"SELECT id FROM {T}", (), ("id",))),
        "type": lambda: rt.to_int("x", "Row", "id", "int"),
        "constraint": lambda: _insert(4, "a"),
        "refused": lambda: with_writer(lambda: _insert(4)),
        "app": lambda: {}["app"],
    }
    left = list(BEFORE)
    for i, (name, failure) in enumerate(failures.items(), 10):
        with pytest.raises(Exception):
            db.written(lambda: (_insert(3), failure()))
        raw_execute(db.ctx, f"INSERT INTO {T} (id, name) VALUES ({i}, 'own {i}')")
        left.append((i, f"own {i}"))
        assert _rows(db) == left, name
        if db.name == "sqlite":
            assert not db.driver.conn.in_transaction, name
        _refused(db, lambda: _insert(3), WriteOutsideTransactionError, "write_outside_transaction")
    options = TransactionOptions(rollback_only=True)
    assert db.bound(lambda: transaction(db.ctx, lambda: _insert(3), options, db.name)) == 1
    assert _rows(db) == left
    with_transaction(db.ctx, lambda _tx: db.bound(lambda: _insert(3)))
    assert len(_rows(db)) == len(left) + 1
    assert context_for_driver(db.driver).in_transaction() is False
