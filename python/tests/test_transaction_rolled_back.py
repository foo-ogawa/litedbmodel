"""A transaction whose body catches the failure of a statement and goes on, after the database undid the
transaction: ``transaction`` raises :class:`TransactionRolledBackError`, and nothing of it is saved. A SQLite
transaction the runtime began is not left open when an exception from outside comes right after BEGIN.

The PostgreSQL and MySQL legs are gated behind LITEDBMODEL_TX_ISOLATION=1 (the shared live-DB gate), on PG (:5433)
and MySQL (:3307)."""

from __future__ import annotations

import os
import sqlite3
import threading

import pytest

from litedbmodel_runtime import (
    MysqlDriver,
    PostgresDriver,
    SqliteDriver,
    TransactionOptions,
    TransactionRolledBackError,
    context_for_driver,
    create_middleware,
    transaction,
    use,
)
from litedbmodel_runtime.exec_context import current_context, execute, run
from litedbmodel_runtime.middleware import with_middleware_scope

TBL = "rolled_back_py"
NO_RETRY = TransactionOptions(retry_on_error=False)


def _sqlite(tmp_path):
    conn = sqlite3.connect(str(tmp_path / "db.sqlite"), isolation_level=None, check_same_thread=False)
    conn.execute(f"CREATE TABLE {TBL} (id INTEGER PRIMARY KEY)")
    conn.execute(f"INSERT INTO {TBL} (id) VALUES (1)")
    return conn


# @verifies TX-13, TX-13-01
@pytest.mark.skipif(os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1", reason="set LITEDBMODEL_TX_ISOLATION=1 + docker up")
def test_postgres_commit_answered_rollback_fails_and_saves_nothing():
    driver = PostgresDriver.connect(
        host=os.environ.get("TEST_DB_HOST", "localhost"),
        port=int(os.environ.get("TEST_DB_PORT", "5433")),
        user=os.environ.get("TEST_DB_USER", "testuser"),
        password=os.environ.get("TEST_DB_PASSWORD", "testpass"),
        dbname=os.environ.get("TEST_DB_NAME", "testdb"),
    )
    driver.exec_ddl([f"DROP TABLE IF EXISTS {TBL}", f"CREATE TABLE {TBL} (id INT PRIMARY KEY)", f"INSERT INTO {TBL} (id) VALUES (1)"])
    ctx = context_for_driver(driver)

    def body():
        run(current_context(ctx), f"INSERT INTO {TBL} (id) VALUES (2)", [])
        try:
            run(current_context(ctx), f"INSERT INTO {TBL} (id) VALUES (1)", [])
        except Exception:
            pass
        return "saved"

    try:
        with pytest.raises(TransactionRolledBackError) as raised:
            transaction(ctx, body, NO_RETRY, "postgres")
        assert getattr(raised.value.__cause__, "sqlstate", None) == "23505"
        assert driver.prepare(f"SELECT id FROM {TBL} WHERE id > 1").all([]) == []
    finally:
        (admin if "admin" in locals() else driver).exec_ddl([f"DROP TABLE IF EXISTS {TBL}"])


# @verifies TX-13, TX-13-01
def test_sqlite_statement_that_ended_the_transaction_fails_and_saves_nothing(tmp_path):
    conn = _sqlite(tmp_path)
    ctx = context_for_driver(SqliteDriver(conn))
    refused = []

    def body():
        run(current_context(ctx), f"INSERT INTO {TBL} (id) VALUES (2)", [])
        try:
            run(current_context(ctx), f"INSERT OR ROLLBACK INTO {TBL} (id) VALUES (1)", [])
        except Exception:
            pass
        try:
            run(current_context(ctx), f"INSERT INTO {TBL} (id) VALUES (3)", [])
        except Exception as error:
            refused.append(error)
        return "saved"

    with pytest.raises(TransactionRolledBackError):
        transaction(ctx, body, NO_RETRY, "sqlite")
    assert [type(e) for e in refused] == [TransactionRolledBackError]
    assert conn.execute(f"SELECT id FROM {TBL} WHERE id > 1").fetchall() == []


# @verifies TX-15
def test_sqlite_exception_right_after_begin_does_not_leave_the_transaction_open(tmp_path):
    conn = _sqlite(tmp_path)
    ctx = context_for_driver(SqliteDriver(conn))

    class Interrupted(BaseException):
        pass

    def interrupt_after_begin(_state, nxt, sql, params):
        result = nxt(sql, params)
        if sql == "BEGIN":
            raise Interrupted()
        return result

    def scope():
        use(create_middleware(execute=interrupt_after_begin))
        with pytest.raises(Interrupted):
            transaction(ctx, lambda: "never", NO_RETRY, "sqlite")

    with_middleware_scope(scope)
    assert not conn.in_transaction


# @verifies TX-13, TX-13-01
@pytest.mark.skipif(os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1", reason="set LITEDBMODEL_TX_ISOLATION=1 + docker up")
def test_mysql_deadlock_fails_saves_nothing_and_the_connection_goes_on():
    import pymysql

    cfg = dict(
        host=os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"),
        port=int(os.environ.get("TEST_MYSQL_PORT", "3307")),
        user=os.environ.get("TEST_MYSQL_USER", "testuser"),
        password=os.environ.get("TEST_MYSQL_PASSWORD", "testpass"),
    )
    dbname = os.environ.get("TEST_MYSQL_DB", "testdb")
    admin = MysqlDriver.connect(dbname=dbname, **cfg)
    driver = MysqlDriver.connect(dbname=dbname, pool_size=1, **cfg)
    admin.exec_ddl([f"DROP TABLE IF EXISTS {TBL}", f"CREATE TABLE {TBL} (id INT PRIMARY KEY, v INT NOT NULL)", f"INSERT INTO {TBL} (id, v) VALUES (1, 0), (2, 0)"])
    # The other transaction has written more rows: the database undoes this one, the smaller
    other = pymysql.connect(database=dbname, autocommit=False, **cfg)
    ctx = context_for_driver(driver)
    inside = []
    blocked = []

    def write_held_row():
        try:
            other.cursor().execute(f"UPDATE {TBL} SET v = 2 WHERE id = 1")
        except Exception as error:
            blocked.append(error)

    waiter = threading.Thread(target=write_held_row)

    def body():
        inside.append(execute(current_context(ctx), "SELECT CONNECTION_ID() AS id", [])[0]["id"])
        run(current_context(ctx), f"UPDATE {TBL} SET v = 1 WHERE id = 1", [])
        # Both have written their first row: each now writes the row the other holds
        waiter.start()
        for sql in (f"UPDATE {TBL} SET v = 1 WHERE id = 2", f"INSERT INTO {TBL} (id, v) VALUES (3, 1)"):
            try:
                run(current_context(ctx), sql, [])
            except Exception:
                pass
        return "saved"

    try:
        other.cursor().execute(f"INSERT INTO {TBL} (id, v) VALUES " + ", ".join(f"({-1 - i}, 2)" for i in range(50)))
        other.cursor().execute(f"UPDATE {TBL} SET v = 2 WHERE id = 2")
        with pytest.raises(TransactionRolledBackError) as raised:
            transaction(ctx, body, NO_RETRY, "mysql")
        assert raised.value.__cause__.args[0] == 1213
        waiter.join()
        assert blocked == []
        assert execute(ctx, "SELECT CONNECTION_ID() AS id", []) == [{"id": inside[0]}]
        other.rollback()
        assert admin.prepare(f"SELECT id FROM {TBL} WHERE v = 1").all([]) == []
    finally:
        if waiter.is_alive():
            waiter.join()
        other.close()
        admin.exec_ddl([f"DROP TABLE IF EXISTS {TBL}"])
