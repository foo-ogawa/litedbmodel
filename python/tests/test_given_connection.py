"""A transaction on a connection the application took (``DBModel.acquire_connection()``) or opened itself, and the pool of a
database. PostgreSQL and MySQL run with LITEDBMODEL_TX_ISOLATION=1."""

from __future__ import annotations

import os
import sqlite3
from decimal import Decimal

import pytest

from litedbmodel_runtime import DBModel, Middleware, close_all_pools, leaves
from litedbmodel_runtime.driver import row_dicts

TABLE = "scp_given_py"
SESSION = {"postgres": "SELECT pg_backend_pid() AS s", "mysql": "SELECT CONNECTION_ID() AS s"}


def _config(driver, tmp_path):
    if driver == "sqlite":
        return {"driver": "sqlite", "database": str(tmp_path / "given.db")}
    if os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1":
        pytest.skip("set LITEDBMODEL_TX_ISOLATION=1 + docker up")
    prefix, port = ("TEST_DB", "5433") if driver == "postgres" else ("TEST_MYSQL", "3307")
    name = f"{prefix}_NAME" if driver == "postgres" else f"{prefix}_DB"
    return {
        "driver": driver,
        "host": os.environ.get(f"{prefix}_HOST", "127.0.0.1"),
        "port": int(os.environ.get(f"{prefix}_PORT", port)),
        "database": os.environ.get(name, "testdb"),
        "user": os.environ.get(f"{prefix}_USER", "testuser"),
        "password": os.environ.get(f"{prefix}_PASSWORD", "testpass"),
    }


def _own(config):
    """A connection as an application opens it, with settings of its own."""
    if config["driver"] == "sqlite":
        return sqlite3.connect(config["database"])
    at = {k: config[k] for k in ("host", "port", "user", "password")}
    if config["driver"] == "postgres":
        import psycopg
        from psycopg.rows import dict_row

        return psycopg.connect(dbname=config["database"], row_factory=dict_row, **at)
    import pymysql
    from pymysql.constants import CLIENT
    from pymysql.cursors import DictCursor

    return pymysql.connect(database=config["database"], cursorclass=DictCursor, client_flag=CLIENT.FOUND_ROWS, **at)


def _opts():
    return {"cast": None, "db": None, "guard": None, "parts": None}


def _read(sql):
    return row_dicts(leaves.execute_sql(sql, [], opts=_opts()))


def _write(id_):
    leaves.write_sql(f"INSERT INTO {TABLE} (id, n) VALUES (?, 1.50)", [id_], opts=_opts())


def _ids():
    return [r["id"] for r in _read(f"SELECT id FROM {TABLE} ORDER BY id")]


@pytest.fixture(autouse=True)
def _clean():
    yield
    close_all_pools()
    leaves.set_process_binding(None)


@pytest.fixture(params=["sqlite", "postgres", "mysql"])
def config(request, tmp_path):
    config = _config(request.param, tmp_path)
    DBModel.set_config(config)
    conn = _own(config)
    cur = conn.cursor()
    cur.execute(f"DROP TABLE IF EXISTS {TABLE}")
    cur.execute(f"CREATE TABLE {TABLE} (id INTEGER PRIMARY KEY, n DECIMAL(10,2))")
    conn.commit()
    conn.close()
    return config


# @verifies TX-7, TX-7-2, FR-033-01, FR-033-02
def test_a_transaction_runs_on_the_connection_acquired(config):
    session = SESSION.get(config["driver"], "SELECT 1 AS s")

    def body():
        conn = DBModel.acquire_connection()
        before = _read(session)

        def work():
            _write(1)
            return _read(session)

        assert DBModel.transaction(work, connection=conn) == before
        with pytest.raises(RuntimeError):
            DBModel.transaction(lambda: (_write(2), (_ for _ in ()).throw(RuntimeError("no"))), connection=conn)
        assert _ids() == [1]
        conn.release()
        conn.release()
        assert _read(session) == before  # the request keeps it
        with pytest.raises(ValueError, match="was released"):
            DBModel.transaction(work, connection=conn)

        dropped = DBModel.acquire_connection()
        dropped.release(RuntimeError("broken"))
        if config["driver"] != "sqlite":
            assert _read(session) != before

    Middleware.run(body)


# @verifies TX-7, FR-033-01, FR-033-02, FR-042-01
def test_a_transaction_runs_on_a_connection_the_application_opened(config):
    conn = _own(config)
    session = SESSION.get(config["driver"], "SELECT 1 AS s")

    def own(sql):
        cur = conn.cursor()
        cur.execute(sql)
        row = cur.fetchone()
        conn.commit()
        return row[0] if isinstance(row, tuple) else next(iter(row.values()))

    def work():
        _write(1)
        return _read(session)[0]["s"], _read(f"SELECT n FROM {TABLE}")

    def fails():
        _write(2)
        raise RuntimeError("no")

    def body():
        s, rows = DBModel.transaction(work, connection=conn)
        assert s == own(session)
        assert float(rows[0]["n"]) == 1.5
        with pytest.raises(RuntimeError, match="no"):
            DBModel.transaction(fails, connection=conn)
        assert _ids() == [1]

    Middleware.run(body)
    # It is open, and reads as the application set it.
    assert isinstance(own(f"SELECT n FROM {TABLE}"), float if config["driver"] == "sqlite" else Decimal)
    conn.close()


# @verifies TX-7-1
def test_inside_a_transaction_the_connection_is_that_of_the_transaction(config):
    conn = _own(config)

    def body():
        def inner():
            _write(1)

        DBModel.transaction(lambda: DBModel.transaction(inner, connection=conn), connection=conn)
        assert _ids() == [1]
        with pytest.raises(ValueError, match="different connection"):
            DBModel.transaction(lambda: DBModel.transaction(inner, connection=conn))

    Middleware.run(body)
    conn.close()


# @verifies TX-7, TX-11, FR-033-03
def test_a_connection_error_on_a_connection_given_is_not_retried(config):
    conn = _own(config)
    runs = []

    def work():
        runs.append(1)
        raise ConnectionResetError("connection reset by peer")

    with pytest.raises(ConnectionResetError):
        Middleware.run(lambda: DBModel.transaction(work, connection=conn, retry_duration=0))
    assert len(runs) == 1
    conn.close()


# @verifies TX-7, TX-7-3, FR-033-04
def test_a_connection_of_another_database_is_refused(config, tmp_path):
    other = DBModel.create_db_base({"driver": "sqlite", "database": str(tmp_path / "other.db")}, {"connection": "other"})

    def body():
        conn = other.acquire_connection()
        with pytest.raises(ValueError, match="another database"):
            DBModel.transaction(lambda: _write(1), connection=conn)
        assert _ids() == []

    Middleware.run(body)


# @verifies CONF-14
def test_the_pool_of_a_database(config, tmp_path):
    other = DBModel.create_db_base({"driver": "sqlite", "database": str(tmp_path / "other.db")}, {"connection": "other"})
    pool = DBModel.get_pool()
    conn = pool.acquire()
    cur = conn.cursor()
    cur.execute(f"SELECT COUNT(*) FROM {TABLE}")
    assert tuple(cur.fetchone()) == (0,)
    cur.close()
    pool.release(conn)
    assert other.get_pool() is not pool
