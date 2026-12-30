"""A failure of the clean-up does not take the place of the first failure."""

from __future__ import annotations

import pytest

from litedbmodel_runtime.connection_routing import close_all_pools
from litedbmodel_runtime.driver import _conn_run, _conn_select, _ConnectionPool, _PooledDriver, _in_a_transaction


class _Cursor:
    def execute(self, sql: str) -> None:
        if sql == "ROLLBACK":
            raise RuntimeError("the rollback failed")

    def close(self) -> None:
        pass


class _Connection:
    server_status = 0
    open = True

    def cursor(self) -> _Cursor:
        return _Cursor()

    def close(self) -> None:
        self.open = False


# @verifies RAW-2-1
def test_a_failed_rollback_leaves_the_failure_of_the_step_and_closes_the_connection():
    conn = _Connection()

    def step():
        raise ValueError("the write failed")

    with pytest.raises(ValueError, match="the write failed"):
        _in_a_transaction(conn, step)
    assert not conn.open


# @verifies CONF-1-1
def test_every_pool_is_closed_and_the_first_failure_is_raised():
    closed = []

    def failing(name):
        def close():
            closed.append(name)
            raise RuntimeError(name)

        return close

    with pytest.raises(RuntimeError, match="first"):
        close_all_pools([failing("first"), failing("second"), lambda: closed.append("third")])
    assert closed == ["first", "second", "third"]


class _TimeLimit(Exception):
    pass


class _InterruptedCursor(_Cursor):
    """PyMySQL closes the connection when anything but an I/O error ends a read (a time limit raised by a signal
    handler, for one) and raises that exception as it is."""

    def __init__(self, conn) -> None:
        self._conn = conn

    def execute(self, sql: str) -> None:
        if not self._conn.open:
            raise RuntimeError("the connection is already closed")
        if sql == "interrupted":
            self._conn.close()
            raise _TimeLimit()


class _InterruptedConnection(_Connection):
    def cursor(self) -> _InterruptedCursor:
        return _InterruptedCursor(self)


def test_a_connection_closed_under_a_failure_is_not_put_back_in_the_pool():
    opened = []

    def factory():
        opened.append(_InterruptedConnection())
        return opened[-1]

    driver = _PooledDriver(_ConnectionPool(factory, 1), lambda sql: sql, False)

    with pytest.raises(_TimeLimit):
        driver.exec_ddl(["interrupted"])
    driver.exec_ddl(["SELECT 1"])
    assert len(opened) == 2


class _RefusingCursor:
    rowcount = lastrowid = None

    def __init__(self) -> None:
        self.closed = False

    def execute(self, sql: str, params: tuple) -> None:
        raise ValueError("the statement failed")

    def close(self) -> None:
        self.closed = True


# @verifies CONF-1
@pytest.mark.parametrize("run", [lambda conn: _conn_select(conn, "SELECT 1", []), lambda conn: _conn_run(conn, "DELETE", [], str)])
def test_the_cursor_of_a_statement_that_fails_is_closed(run):
    cursor = _RefusingCursor()
    with pytest.raises(ValueError, match="the statement failed"):
        run(type("Connection", (), {"cursor": lambda self: cursor})())
    assert cursor.closed
