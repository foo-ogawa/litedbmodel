"""The leaves that take the body as a function (``run_in_transaction`` / ``run_with_writer``), called as a
generated module calls them: the body raises the failure of a leaf it calls as an ``OP_FAILED`` failure, from
the leaf's failure."""

from __future__ import annotations

import os
import sqlite3
import threading

import pytest

from litedbmodel_runtime import DBModel, MysqlDriver, PostgresDriver, TransactionOptions
from litedbmodel_runtime.driver import SqliteDriver
from litedbmodel_runtime.leaves import run_in_transaction, run_with_writer, with_leaf_transport, write_sql

TBL = "fn_leaf_py"
LIVE = pytest.mark.skipif(os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1", reason="set LITEDBMODEL_TX_ISOLATION=1 + docker up")


class BehaviorError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def _write(sql, params=None):
    try:
        return write_sql(sql, params or [], "", "", 0, 0, None)
    except Exception as e:
        raise BehaviorError("OP_FAILED", "operation writeSQL failed: " + str(e)) from e


def _options(**fields):
    return {"retryDuration": None, "retryLimit": None, "retryOnError": None, "rollbackOnly": None, **fields}


def _pg():
    return dict(
        host=os.environ.get("TEST_DB_HOST", "localhost"),
        port=int(os.environ.get("TEST_DB_PORT", "5433")),
        user=os.environ.get("TEST_DB_USER", "testuser"),
        password=os.environ.get("TEST_DB_PASSWORD", "testpass"),
        dbname=os.environ.get("TEST_DB_NAME", "testdb"),
    )


def _mysql():
    return dict(
        host=os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"),
        port=int(os.environ.get("TEST_MYSQL_PORT", "3307")),
        user=os.environ.get("TEST_MYSQL_USER", "testuser"),
        password=os.environ.get("TEST_MYSQL_PASSWORD", "testpass"),
    )


def _setup(admin):
    admin.exec_ddl([
        f"DROP TABLE IF EXISTS {TBL}",
        f"CREATE TABLE {TBL} (id INT PRIMARY KEY, v INT NOT NULL)",
        f"INSERT INTO {TBL} (id, v) VALUES (1, 0), (2, 0), (3, 0), (4, 0), (5, 0)",
    ])


def _value(admin, row_id):
    return admin.prepare(f"SELECT v FROM {TBL} WHERE id = {row_id}").all([])[0]["v"]


def _deadlock_retried(admin, driver, other, dialect):
    """A deadlock in the first attempt: the body runs again with its arguments computed again, and commits."""
    _setup(admin)
    attempts = []
    other_failures = []

    def take_row_1():
        try:
            other.cursor().execute(f"UPDATE {TBL} SET v = v + 100 WHERE id = 1")
            other.commit()
        except Exception as error:
            other_failures.append(error)

    waiter = threading.Thread(target=take_row_1)

    def body():
        attempts.append(1)
        by = len(attempts)
        _write(f"UPDATE {TBL} SET v = v + ? WHERE id = 1", [by])
        if by == 1:
            waiter.start()
        _write(f"UPDATE {TBL} SET v = v + 1 WHERE id = 2")
        return by

    # The other transaction holds four rows: the database undoes the body's transaction, the smaller one.
    if dialect == "postgres":  # PostgreSQL aborts the transaction whose check finds the cycle: only the body's checks in time.
        other.cursor().execute("SET LOCAL deadlock_timeout = '10s'")
    other.cursor().execute(f"UPDATE {TBL} SET v = v + 10 WHERE id IN (2, 3, 4, 5)")
    value = with_leaf_transport(driver, dialect, lambda: run_in_transaction(body, None, _options(retryDuration=10)))
    waiter.join()
    assert other_failures == []
    assert (len(attempts), value) == (2, 2)
    assert _value(admin, 1) == 102
    assert _value(admin, 2) == 11


# @verifies GEN-3, TX-1, FR-032-02
@LIVE
def test_transaction_leaf_retries_a_deadlock_pg():
    import psycopg

    cfg = _pg()
    admin = PostgresDriver.connect(**cfg)
    driver = PostgresDriver.connect(**cfg)
    other = psycopg.connect(**cfg)
    try:
        _deadlock_retried(admin, driver, other, "postgres")
    finally:
        other.close()
        admin.exec_ddl([f"DROP TABLE IF EXISTS {TBL}"])


# @verifies GEN-3, TX-1, FR-032-02
@LIVE
def test_transaction_leaf_retries_a_deadlock_mysql():
    import pymysql

    cfg = _mysql()
    dbname = os.environ.get("TEST_MYSQL_DB", "testdb")
    admin = MysqlDriver.connect(dbname=dbname, **cfg)
    driver = MysqlDriver.connect(dbname=dbname, **cfg)
    other = pymysql.connect(database=dbname, autocommit=False, **cfg)
    try:
        _deadlock_retried(admin, driver, other, "mysql")
    finally:
        other.close()
        admin.exec_ddl([f"DROP TABLE IF EXISTS {TBL}"])


# @verifies GEN-3
@LIVE
def test_transaction_leaf_keeps_the_body_failure_pg():
    """A failure of the body that is not the database's comes out of the leaf as it is; nothing is saved."""
    cfg = _pg()
    admin = PostgresDriver.connect(**cfg)
    driver = PostgresDriver.connect(**cfg)
    _setup(admin)
    overflow = BehaviorError("INT_OVERFLOW", "integer overflow")

    def body():
        _write(f"UPDATE {TBL} SET v = 5 WHERE id = 1")
        raise overflow

    try:
        with pytest.raises(BehaviorError) as raised:
            with_leaf_transport(driver, "postgres", lambda: run_in_transaction(body, None, None))
        assert raised.value is overflow and raised.value.code == "INT_OVERFLOW"
        assert _value(admin, 1) == 0
    finally:
        admin.exec_ddl([f"DROP TABLE IF EXISTS {TBL}"])


def _sqlite():
    conn = sqlite3.connect(":memory:", isolation_level=None)
    conn.execute(f"CREATE TABLE {TBL} (id INTEGER PRIMARY KEY, v INTEGER NOT NULL)")
    conn.execute(f"INSERT INTO {TBL} (id, v) VALUES (1, 0)")
    return SqliteDriver(conn)


# @verifies TX-10, GEN-3
def test_transaction_leaf_options_keep_the_defaults():
    """The record's fields it leaves ``None`` (or no record) keep the defaults the TypeScript transaction has."""
    d = TransactionOptions()
    assert (d.retry_on_error, d.retry_limit, d.retry_duration, d.rollback_only) == (True, 3, 200, False)
    driver = _sqlite()
    # rollbackOnly set, the other fields NULL: the body's result comes back and nothing is saved.
    assert with_leaf_transport(driver, "sqlite", lambda: run_in_transaction(lambda: _write(f"UPDATE {TBL} SET v = 7 WHERE id = 1"), None, _options(rollbackOnly=True))) == 1
    assert driver.prepare(f"SELECT v FROM {TBL}").all([]) == [{"v": 0}]
    assert with_leaf_transport(driver, "sqlite", lambda: run_in_transaction(lambda: _write(f"UPDATE {TBL} SET v = 7 WHERE id = 1"), None, None)) == 1
    assert driver.prepare(f"SELECT v FROM {TBL}").all([]) == [{"v": 7}]


# @verifies GEN-3
def test_with_writer_leaf_returns_the_body_value():
    assert with_leaf_transport(_sqlite(), "sqlite", lambda: run_with_writer(lambda: "read", None)) == "read"


# @verifies TX-10
def test_transaction_refuses_an_option_it_does_not_have():
    """An option name ``DBModel.transaction`` does not have (a misspelt one, the camelCase one, ``connection``) is an error, not
    left out."""
    with pytest.raises(TypeError):
        with_leaf_transport(_sqlite(), "sqlite", lambda: DBModel.transaction(lambda: 1, {"retry_limt": 2}))
    with pytest.raises(TypeError):
        with_leaf_transport(_sqlite(), "sqlite", lambda: DBModel.transaction(lambda: 1, retryLimit=2))
    # ``connection`` is not an option here (the database is named with ``db``).
    with pytest.raises(TypeError):
        with_leaf_transport(_sqlite(), "sqlite", lambda: DBModel.transaction(lambda: 1, connection="main"))
