"""A statement of a transaction fails, the body handles the failure and goes on: what is left behind, and what the
caller is told — on real SQLite, PostgreSQL and MySQL.

The PostgreSQL and MySQL legs are gated behind LITEDBMODEL_TX_ISOLATION=1 (the shared live-DB gate).
"""

from __future__ import annotations

import asyncio
import contextvars
import os
import sqlite3
import threading
import time

import pytest

import litedbmodel_runtime.driver as driver_module
import litedbmodel_runtime.exec_context as exec_context
from litedbmodel_runtime import (
    ExecutionContext,
    MiddlewareChain,
    TransactionOptions,
    TransactionRolledBackError,
    current_context,
    raw_execute,
    raw_query,
    rt,
    run,
    sql_failure_of,
    transaction,
)
from test_rt_livedb import _Db, every_db, needs_db

T = f"scp_rolled_py_{os.getpid()}"
NO_RETRY = TransactionOptions(retry_on_error=False)
SAVED = "The transaction was rolled back: a statement in it failed, and nothing was saved. Let that error leave the transaction"


@pytest.fixture
def db(request):
    d = _Db(request.param)
    d.ddl(f"DROP TABLE IF EXISTS {T}", f"CREATE TABLE {T} (id INTEGER PRIMARY KEY, name VARCHAR(40) UNIQUE, n INTEGER DEFAULT 0)")
    d.ddl(f"INSERT INTO {T} (id, name, n) VALUES (1, 'a', 0), (2, 'b', 0)")
    yield d
    d.ddl(f"DROP TABLE IF EXISTS {T}")
    d.driver.close()


only = {name: pytest.mark.parametrize("db", [value], indirect=True) for name, value in {
    "sqlite": "sqlite",
    "postgres": pytest.param("postgres", marks=needs_db),
    "mysql": pytest.param("mysql", marks=needs_db),
}.items()}


def _insert(id, verb="INSERT"):
    return rt.execute(f"{verb} INTO {T} (id, name) VALUES (?, ?)", (id, f"n{id}"))


def _insert_returning(db, id):
    hint = " /*scp:pk=id;ai=*/" if db.name == "mysql" else ""
    return rt.query(f"INSERT INTO {T} (id, name) VALUES (?, ?) RETURNING id{hint}", (id, f"n{id}"), ("id",), write=True)


def _touch(id):
    return rt.execute(f"UPDATE {T} SET n = n + 1 WHERE id = ?", (id,))


def _caught(fn):
    with pytest.raises(Exception) as caught:
        fn()
    return caught.value


def _added(db):
    """The ids the test's transactions left behind, as another connection sees them."""
    other = db if db.name == "sqlite" else _Db(db.name)
    try:
        sql = f"SELECT id FROM {T} WHERE id > 2 AND id < 100 ORDER BY id"
        return [r[0] for r in other.bound(lambda: rt.query(sql, (), ("id",)))]
    finally:
        if other is not db:
            other.driver.close()


# ── A failure that undoes the statement alone, or the transaction ─────────────


@every_db
def test_a_caught_constraint_violation(db):
    def body():
        _insert(3)
        _caught(lambda: _insert(1))
        if db.name == "postgres":
            _caught(lambda: _insert(4))  # 25P02, which is not the cause
        return "value"

    if db.name != "postgres":
        assert db.written(body) == "value"
        assert _added(db) == [3]
        return
    with pytest.raises(TransactionRolledBackError) as raised:
        db.written(body)
    e = raised.value
    assert (e.kind, e.__cause__.sqlstate) == ("transaction_rolled_back", "23505")
    assert str(e) == f"{SAVED}, or run the statement in a savepoint."
    failure = sql_failure_of(e)
    assert (failure.kind, failure.policy, failure.cause) == ("transaction_rolled_back", "fail", e)
    assert _added(db) == []
    db.written(lambda: _insert(5))
    assert _added(db) == [5]


@every_db
def test_the_failure_itself_leaves_as_it_did(db):
    with pytest.raises(Exception) as raised:
        db.written(lambda: (_insert(3), _insert(1)))
    assert not isinstance(raised.value, TransactionRolledBackError)
    assert sql_failure_of(raised.value).constraint == "unique"
    assert _added(db) == []


@every_db
def test_an_inner_transaction_that_failed(db):
    """The inner one is part of the outer: what its failure undid decides, whichever body caught it."""

    def body():
        _insert(3)
        _caught(lambda: transaction(db.ctx, lambda: _insert(1), None, db.name))
        return "value"

    if db.name == "postgres":
        with pytest.raises(TransactionRolledBackError) as raised:
            db.written(body)
        assert raised.value.__cause__.sqlstate == "23505"
        assert _added(db) == []
    else:
        assert db.written(body) == "value"
        assert _added(db) == [3]


@only["postgres"]
def test_the_cause_is_the_failure_that_undid_the_transaction(db):
    """An earlier failure, of another kind, was undone with a savepoint."""

    def body():
        _insert(3)
        run(current_context(db.ctx), "SAVEPOINT s", [])
        _caught(lambda: _insert(1))
        run(current_context(db.ctx), "ROLLBACK TO SAVEPOINT s", [])
        _insert(4)
        _caught(lambda: rt.query("SELECT 1 / 0 AS v", (), ("v",)))
        _caught(lambda: _insert(5))  # 25P02

    with pytest.raises(TransactionRolledBackError) as raised:
        db.written(body)
    assert raised.value.__cause__.sqlstate == "22012"
    assert _added(db) == []


@only["postgres"]
def test_a_statement_undone_with_a_savepoint(db):
    def body():
        _insert(3)
        run(current_context(db.ctx), "SAVEPOINT s", [])
        _caught(lambda: _insert(1))
        run(current_context(db.ctx), "ROLLBACK TO SAVEPOINT s", [])
        _insert(4)

    transaction(db.ctx, lambda: db.bound(body), None, db.name)
    assert _added(db) == [3, 4]


@only["sqlite"]
@pytest.mark.parametrize("go_on", [True, False])
def test_a_statement_that_rolls_the_transaction_back_on_sqlite(db, go_on):
    refused = []

    def body():
        _insert(3)
        _caught(lambda: rt.query("SELECT 1 FROM missing", (), ("v",)))  # undoes nothing, and is not the cause
        _caught(lambda: rt.execute(f"INSERT OR ROLLBACK INTO {T} (id, name) VALUES (1, 'x')", ()))
        if go_on:
            refused.append(_caught(lambda: _insert(4)))
            refused.append(_caught(lambda: _insert_returning(db, 5)))

    with pytest.raises(TransactionRolledBackError) as raised:
        db.written(body)
    assert str(raised.value) == f"{SAVED}."
    assert sql_failure_of(raised.value.__cause__).constraint == "unique"
    assert all(isinstance(e, TransactionRolledBackError) for e in refused)
    assert _added(db) == []
    db.written(lambda: _insert(6))  # the connection, and with it the database, is still there
    assert _added(db) == [6]


@only["sqlite"]
@pytest.mark.parametrize("level", [None, ""])
@pytest.mark.parametrize("then", ["nothing", "a statement on the driver", "a statement of a module"])
def test_sql_of_the_application_is_part_of_the_transaction_on_sqlite(db, then, level):
    """SQL the application runs itself, on the context the transaction was opened on."""
    db.driver.conn.isolation_level = level
    conn, go_on = db.driver.conn, {
        "nothing": lambda: None,
        "a statement on the driver": lambda: raw_execute(db.ctx, f"INSERT INTO {T} (id, name) VALUES (4, 'n4')"),
        "a statement of a module": lambda: _insert(4),
    }
    refused = []

    def body():
        raw_execute(db.ctx, f"INSERT INTO {T} (id, name) VALUES (3, 'n3')")
        _caught(lambda: raw_execute(db.ctx, f"INSERT INTO {T} (id, name) VALUES (1, 'x')"))  # undoes nothing
        _insert(5)
        _caught(lambda: raw_execute(db.ctx, f"INSERT OR ROLLBACK INTO {T} (id, name) VALUES (2, 'y')"))
        for _ in range(2):
            if then != "nothing":
                refused.append(_caught(go_on[then]))

    with pytest.raises(TransactionRolledBackError) as raised:
        db.written(body)
    assert all(isinstance(e, TransactionRolledBackError) for e in refused)
    for e in (raised.value, *refused):
        assert str(e) == f"{SAVED}." and isinstance(e.__cause__, sqlite3.IntegrityError)
    assert db.driver.conn is conn
    assert _added(db) == []
    raw_execute(db.ctx, f"INSERT INTO {T} (id, name) VALUES (6, 'n6')")  # outside a transaction, as before
    db.written(lambda: _insert(7))
    assert _added(db) == [6, 7]


@only["sqlite"]
def test_after_a_failure_of_a_module_the_driver_refuses_too_on_sqlite(db):
    def body():
        _insert(3)
        _caught(lambda: rt.execute(f"INSERT OR ROLLBACK INTO {T} (id, name) VALUES (1, 'x')", ()))
        assert isinstance(_caught(lambda: raw_execute(db.ctx, f"INSERT INTO {T} (id) VALUES (4)")), TransactionRolledBackError)

    with pytest.raises(TransactionRolledBackError):
        db.written(body)
    assert _added(db) == []


@only["sqlite"]
@pytest.mark.parametrize("at", ["release", "settle"])
def test_an_interrupted_end_of_a_rolled_back_transaction_is_not_the_next_ones(db, at, monkeypatch):
    """An exception from outside (a signal) can arrive before the transaction has cleaned up after itself."""

    class Interrupted(BaseException):
        pass

    def interrupted(*_):
        raise Interrupted

    def body():
        _caught(lambda: raw_execute(db.ctx, f"INSERT OR ROLLBACK INTO {T} (id, name) VALUES (1, 'x')"))

    where = driver_module._SqliteTxConnection if at == "release" else exec_context._TxBodyConnection
    with monkeypatch.context() as patched, pytest.raises(Interrupted):
        patched.setattr(where, at, interrupted)
        db.written(body)
    assert [r["id"] for r in raw_query(db.ctx, f"SELECT id FROM {T} ORDER BY id")] == [1, 2]
    assert [r[0] for r in db.bound(lambda: rt.query(f"SELECT id FROM {T} ORDER BY id", (), ("id",)))] == [1, 2]
    db.written(lambda: _insert(3))
    assert _added(db) == [3]


@only["sqlite"]
@pytest.mark.parametrize("own", [True, False])
def test_an_exception_right_after_begin_leaves_no_transaction_open(db, own, monkeypatch):
    """One from outside (a signal). A transaction the application has open stays open."""

    class Interrupted(BaseException):
        pass

    real = driver_module._SqliteTxConnection.run

    def begun(self, sql, params):
        if own:
            real(self, sql, params)
        raise Interrupted

    if not own:
        db.driver.conn.execute("BEGIN")
    with monkeypatch.context() as patched, pytest.raises(Interrupted):
        patched.setattr(driver_module._SqliteTxConnection, "run", begun)
        db.written(lambda: None)
    assert db.driver.conn.in_transaction is not own
    if own:
        db.written(lambda: _insert(3))
        assert _added(db) == [3]
    else:
        db.driver.conn.execute("ROLLBACK")


@only["sqlite"]
def test_a_pin_that_outlived_its_transaction_does_not_stop_the_application(db):
    kept = []

    def body():
        kept.append(exec_context.current_scope())
        _caught(lambda: raw_execute(db.ctx, f"INSERT OR ROLLBACK INTO {T} (id, name) VALUES (1, 'x')"))

    with pytest.raises(TransactionRolledBackError):
        db.written(body)
    token = exec_context._scope.set(kept[0])  # as if an exception from outside had come before the pin was taken away
    try:
        assert [r["id"] for r in raw_query(db.ctx, f"SELECT id FROM {T} ORDER BY id")] == [1, 2]
    finally:
        exec_context._scope.reset(token)


@only["sqlite"]
def test_the_failure_of_a_rolled_back_transaction_leaves_as_it_is(db):
    seen = []
    chain = MiddlewareChain([lambda sql, params, next_: (seen.append(sql), next_(sql, params))[1]])
    ctx = ExecutionContext(db.driver, chain)
    with pytest.raises(Exception) as raised:
        db.written(lambda: rt.execute(f"INSERT OR ROLLBACK INTO {T} (id, name) VALUES (1, 'x')", ()), ctx)
    assert not isinstance(raised.value, TransactionRolledBackError)
    assert (seen[0], seen[-1], len(seen)) == ("BEGIN", "ROLLBACK", 3)
    assert db.driver.conn.in_transaction is False


# ── A deadlock (MySQL) ────────────────────────────────────────────────────────


class _Rival:
    """Another transaction: it holds row 2 and has written more, so a deadlock ends the test's one; after ``go`` it
    asks for row 1."""

    def __init__(self):
        self._held, self.go, self._error = threading.Event(), threading.Event(), None
        self._thread = threading.Thread(target=self._run)

    def _run(self):
        db = _Db("mysql")

        def body():
            _touch(2)
            for id in range(100, 150):
                _insert(id)
            self._held.set()
            assert self.go.wait(20)
            _touch(1)

        try:
            db.written(body)
        except Exception as e:
            self._error = e
        finally:
            db.driver.close()

    def __enter__(self):
        self._thread.start()
        assert self._held.wait(20)
        return self

    def __exit__(self, *_):
        self.go.set()
        self._thread.join(30)
        assert not self._thread.is_alive() and self._error is None


AFTER = {
    "nothing": lambda db: None,
    "a write": lambda db: _insert(4),
    "a write that returns its row": lambda db: _insert_returning(db, 4),
    "a write, after an inner transaction": lambda db: _insert(4),
}


@only["mysql"]
@pytest.mark.parametrize("after", AFTER)
@pytest.mark.parametrize("retry", [True, False])
def test_a_caught_deadlock(db, retry, after):
    attempts = []
    with _Rival() as rival:

        def body():
            attempts.append(1)
            _insert(3)
            _touch(1)
            rival.go.set()
            if len(attempts) == 1:
                _caught(lambda: _insert(1))  # undoes the statement alone, and is not the cause
                failing = lambda: _touch(2)
                if "inner" in after:
                    failing = lambda: transaction(db.ctx, lambda: _touch(2), None, db.name)
                assert _caught(failing).args[0] == 1213
                if after != "nothing":
                    assert isinstance(_caught(lambda: AFTER[after](db)), TransactionRolledBackError)
                    assert _added(db) == []
            else:
                AFTER[after](db)
            return len(attempts)

        def written():
            return db.bound(lambda: transaction(db.ctx, body, None if retry else NO_RETRY, db.name))

        if retry:
            assert written() == 2
        else:
            with pytest.raises(TransactionRolledBackError) as raised:
                written()
            e = raised.value
            assert (e.kind, e.__cause__.args[0], str(e)) == ("retryable", 1213, f"{SAVED}.")
            assert sql_failure_of(e).policy == "retry"
    assert _added(db) == ([] if not retry else [3] if after == "nothing" else [3, 4])


@only["mysql"]
@pytest.mark.parametrize("retry", [True, False])
def test_a_write_waiting_behind_a_deadlock(db, retry, monkeypatch):
    """Two threads write in one transaction: the write that waits for the failing one is not saved by itself."""
    attempts, errors, sent = [], [], threading.Event()
    real = driver_module._PooledTxConnection.run

    def announced(self, sql, params):
        if sql.startswith("UPDATE") and params[0] == 2:
            sent.set()  # the statement holds the connection by now
        return real(self, sql, params)

    def thread(fn):
        t = threading.Thread(target=contextvars.copy_context().run, args=(lambda: errors.append(_caught(fn)),))
        t.start()
        return t

    with _Rival() as rival:

        def body():
            attempts.append(1)
            _insert(3)
            _touch(1)
            if len(attempts) > 1:
                _insert(4)
                return
            failing = thread(lambda: _touch(2))
            assert sent.wait(20)
            waiting = thread(lambda: _insert(4))
            time.sleep(0.2)
            rival.go.set()
            failing.join(30)
            waiting.join(30)
            assert sorted(type(e).__name__ for e in errors) == ["OperationalError", "TransactionRolledBackError"]

        def written():
            return db.bound(lambda: transaction(db.ctx, body, None if retry else NO_RETRY, db.name))

        with monkeypatch.context() as patched:
            patched.setattr(driver_module._PooledTxConnection, "run", announced)
            if retry:
                written()
            else:
                with pytest.raises(TransactionRolledBackError):
                    written()
    assert _added(db) == ([3, 4] if retry else [])


def _on_threads(failing, waiting, go):
    """Both at once, each on a thread; the first error leaves when both are done."""
    errors = []

    def thread(fn):
        def body():
            try:
                fn()
            except Exception as e:
                errors.append(e)

        t = threading.Thread(target=contextvars.copy_context().run, args=(body,))
        t.start()
        return t

    threads = [thread(failing), go(lambda: thread(waiting))]
    for t in threads:
        t.join(30)
    if errors:
        raise errors[0]


def _on_asyncio(failing, waiting, go):
    async def both():
        first = asyncio.ensure_future(asyncio.to_thread(failing))
        await asyncio.sleep(0)
        await asyncio.gather(first, asyncio.to_thread(go, waiting))

    asyncio.run(both())


@only["mysql"]
@pytest.mark.parametrize("at_once", [_on_threads, _on_asyncio])
@pytest.mark.parametrize("retry", [True, False])
def test_a_deadlock_beside_another_write_leaves_the_body(db, retry, at_once, monkeypatch):
    """The body lets the error out: nothing of the attempt is saved, and a retry saves everything once."""
    log = f"{T}_log"
    db.ddl(f"DROP TABLE IF EXISTS {log}", f"CREATE TABLE {log} (tag VARCHAR(10))")
    attempts, sent = [], threading.Event()
    real = driver_module._PooledTxConnection.run

    def announced(self, sql, params):
        if sql.startswith("UPDATE") and params[0] == 2:
            sent.set()  # the statement holds the connection by now
        return real(self, sql, params)

    def append(tag):
        run(current_context(db.ctx), f"INSERT INTO {log} VALUES (?)", (tag,))

    try:
        with _Rival() as rival:

            def go(start):
                assert sent.wait(20)
                if len(attempts) == 1:
                    threading.Timer(0.3, rival.go.set).start()
                return start()

            def body():
                attempts.append(1)
                append("before")
                _touch(1)
                at_once(lambda: _touch(2), lambda: append("beside"), go)

            def written():
                return db.bound(lambda: transaction(db.ctx, body, None if retry else NO_RETRY, db.name))

            with monkeypatch.context() as patched:
                patched.setattr(driver_module._PooledTxConnection, "run", announced)
                if retry:
                    written()
                else:
                    assert _caught(written).args[0] == 1213
        assert len(attempts) == (2 if retry else 1)
        other = _Db("mysql")
        rows = other.bound(lambda: rt.query(f"SELECT tag FROM {log} ORDER BY tag", (), ("tag",)))
        other.driver.close()
        assert [r[0] for r in rows] == (["before", "beside"] if retry else [])
    finally:
        db.ddl(f"DROP TABLE IF EXISTS {log}")


# ── A lock wait that times out (MySQL) ────────────────────────────────────────


@only["mysql"]
def test_a_caught_lock_timeout_undoes_the_statement_alone(db):
    with _Rival():

        def body():
            run(current_context(db.ctx), "SET innodb_lock_wait_timeout = 1", [])
            _insert(3)
            assert _caught(lambda: _touch(2)).args[0] == 1205
            _insert(4)

        transaction(db.ctx, lambda: db.bound(body), None, db.name)
    assert _added(db) == [3, 4]


@pytest.mark.parametrize("setting, ended", [(1, True), (0, False), (None, False)])
def test_what_a_lock_timeout_ends_is_the_servers_setting(monkeypatch, setting, ended):
    def select(conn, sql, params, names=None):
        assert sql == "SELECT @@innodb_rollback_on_timeout"
        if setting is None:
            raise RuntimeError("the connection is gone")
        return [(setting,)]

    monkeypatch.setattr(driver_module, "_conn_select", select)

    class Pool:
        def acquire(self):
            return object()

    tx = driver_module._PooledTxConnection(Pool(), None, True)
    assert tx.rolled_back_by(Exception(1205, "Lock wait timeout exceeded")) is ended
    assert tx.rolled_back_by(Exception(1062, "Duplicate entry")) is False


# ── A transaction without a failure ───────────────────────────────────────────


@every_db
def test_a_transaction_without_a_failure_sends_what_it_sent(db, monkeypatch):
    sent = []
    if db.name == "sqlite":
        db.driver.conn.set_trace_callback(sent.append)
    else:
        for name in ("_conn_run", "_conn_select"):
            real = getattr(driver_module, name)
            monkeypatch.setattr(driver_module, name, lambda c, sql, *a, real=real: (sent.append(str(sql)), real(c, sql, *a))[1])
    db.written(lambda: _insert(3))
    if db.name == "sqlite":
        db.driver.conn.set_trace_callback(None)
    assert len(sent) == 3 and (sent[0], sent[-1]) == ("BEGIN", "COMMIT")
    assert _added(db) == [3]
