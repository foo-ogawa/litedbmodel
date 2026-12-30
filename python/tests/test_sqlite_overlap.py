"""Two overlapping request scopes on SQLite, each in a thread of its own.

A writes, then waits inside its transaction (up to `hold` seconds) while B starts. Expected:
  (ア) a write B was told succeeded stays, also when A rolls back
  (イ) B never sees A's uncommitted rows
  (ウ) B's transaction() waits and succeeds, or fails with a lock / timeout error
"""
import os
import sqlite3
import tempfile
import threading
import time

import pytest

from litedbmodel_runtime import DBModel, Middleware, SqliteDriver, close_all_pools, leaves, raw_execute, with_leaf_transport
from orm_bench import behaviors_sqlite as repo

# Each thread is a request scope of its own (A's transaction, B's Middleware.run / transaction).
pytestmark = pytest.mark.no_ambient_scope


@pytest.fixture(autouse=True)
def _configured_here_only():
    yield
    close_all_pools()

DDL = "CREATE TABLE benchmark_users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT)"
SHORT, LONG = 0.5, 8.0  # LONG is past sqlite3's default busy timeout (5 s)


class Boom(Exception):
    pass


def add(name):
    repo.create(email=name + "@x", name=name)


def _file():
    path = os.path.join(tempfile.mkdtemp(), "app.db")
    c = sqlite3.connect(path)
    c.execute(DDL)
    c.commit()
    c.close()
    return path


def _rows_of_file(path):
    c = sqlite3.connect(path, timeout=30)
    try:
        return [r[0] for r in c.execute("SELECT name FROM benchmark_users ORDER BY name")]
    finally:
        c.close()


def set_config_file():
    """DBModel.set_config on a database file: each request scope takes a connection of its own from the pool."""
    path = _file()
    DBModel.set_config({"driver": "sqlite", "database": path})
    return (lambda fn: fn()), (lambda: _rows_of_file(path))


def _sql(sql):
    return raw_execute(leaves._bound()[0], sql).rows


def set_config_memory():
    """DBModel.set_config on ':memory:': the database is its one connection, which a request scope holds while it
    runs. The table is made, and the rows are read, in request scopes of their own."""
    DBModel.set_config({"driver": "sqlite", "database": ":memory:"})
    Middleware.run(lambda: _sql(DDL))
    return (lambda fn: fn()), (
        lambda: Middleware.run(lambda: [r["name"] for r in _sql("SELECT name FROM benchmark_users ORDER BY name")])
    )


def own_connections():
    """The README's "a connection you opened": one sqlite3 connection per thread, with_leaf_transport."""
    path = _file()

    def wrap(fn):
        conn = sqlite3.connect(path)
        try:
            return with_leaf_transport(SqliteDriver(conn), "sqlite", fn)
        finally:
            conn.close()

    return wrap, (lambda: _rows_of_file(path))


def overlap(config, kind, a_rollback, hold):
    """`kind` of B: 'tx', 'tx_rollback', 'bare' (a write without transaction()), 'read'."""
    wrap, rows = config()
    a_written, b_done = threading.Event(), threading.Event()
    res = {"b_ok": False, "b_error": None, "b_value": None}

    def a():
        def body():
            add("a1")
            a_written.set()
            res["b_ended_while_a_open"] = b_done.wait(hold)
            add("a2")
            if a_rollback:
                raise Boom("A")

        try:
            wrap(lambda: DBModel.transaction(body))
            res["a"] = "committed"
        except Boom:
            res["a"] = "rolled back"
        except BaseException as e:
            res["a"] = "FAILED %s: %s" % (type(e).__name__, e)
        finally:
            a_written.set()

    def b():
        a_written.wait(30)

        def body():
            add("b1")
            if kind == "tx_rollback":
                raise Boom("B")

        t0 = time.monotonic()
        try:
            if kind in ("tx", "tx_rollback"):
                wrap(lambda: DBModel.transaction(body))
            elif kind == "bare":
                wrap(lambda: Middleware.run(lambda: add("b1")))
            else:
                got = wrap(lambda: Middleware.run(lambda: repo.find_unique(email="a1@x")))
                res["b_value"] = None if got is None else got.name
            res["b_ok"] = True
        except BaseException as e:
            res["b_error"] = "%s: %s" % (type(e).__name__, str(e).split("\n")[0])
        finally:
            res["b_secs"] = round(time.monotonic() - t0, 2)
            b_done.set()

    ta, tb = threading.Thread(target=a, daemon=True), threading.Thread(target=b, daemon=True)
    ta.start()
    tb.start()
    ta.join(60)
    tb.join(60)
    assert not ta.is_alive() and not tb.is_alive(), "deadlock"
    res["rows"] = rows()
    print("    %s B=%s A_rollback=%s hold=%s -> %s" % (config.__name__, kind, a_rollback, hold, res))
    return res


def _is_lock_or_timeout(error):
    return any(w in error.lower() for w in ("locked", "busy", "timeout", "timed out"))


# ":memory:" is per connection, so own_connections uses a file only
each_config = pytest.mark.parametrize("config", (set_config_file, set_config_memory, own_connections))


# @verifies TX-12-01
@each_config
def test_tx_a_commits(config):
    r = overlap(config, "tx", False, SHORT)
    assert r["a"] == "committed" and r["b_ok"], r
    assert r["rows"] == ["a1", "a2", "b1"], r


# @verifies TX-12-01
@each_config
def test_tx_a_rolls_back(config):
    r = overlap(config, "tx", True, SHORT)
    assert r["a"] == "rolled back" and r["b_ok"], r
    assert r["rows"] == ["b1"], r


# @verifies TX-12-01
@each_config
def test_tx_b_rolls_back(config):
    r = overlap(config, "tx_rollback", False, SHORT)
    assert r["a"] == "committed" and r["rows"] == ["a1", "a2"], r
    assert r["b_error"] == "Boom: B", r


# @verifies TX-12-01
@each_config
def test_tx_long_hold(config):
    r = overlap(config, "tx", True, LONG)
    assert r["a"] == "rolled back", r
    if r["b_ok"]:
        assert r["rows"] == ["b1"], r
    else:
        assert _is_lock_or_timeout(r["b_error"]) and r["rows"] == [], r


# @verifies TX-12-01
@each_config
def test_bare_write_a_rolls_back(config):
    r = overlap(config, "bare", True, SHORT)
    assert not r["b_ok"] or "b1" in r["rows"], r


# @verifies TX-12-01
@each_config
def test_read_a_rolls_back(config):
    r = overlap(config, "read", True, SHORT)
    assert r["b_value"] is None, r
    if config is not set_config_memory:  # a database file: B reads on a connection of its own, without waiting for A
        assert r["b_ended_while_a_open"], r
