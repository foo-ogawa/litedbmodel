"""The MySQL RETURNING emulation runs a write in its own transaction. When it cannot end that transaction,
the connection is dropped instead of going back to the pool, and the caller receives the failure of the
write itself. A cursor is closed whether its statement succeeded or not."""

from __future__ import annotations

import pytest

from litedbmodel_runtime.driver import _ConnectionPool, _PooledDriver

INSERT = "INSERT INTO t (name) VALUES (?) RETURNING id, name /*scp:pk=id;ai=id*/"


class _Refused(Exception):
    pass


class _Cursor:
    description = (("id",), ("name",))
    rowcount = 1
    lastrowid = 1

    def __init__(self, conn):
        self._conn = conn

    def execute(self, sql, params=()):
        verb = sql.split(" ")[0]
        self._conn.log.append(verb)
        if verb in self._conn.refused:
            raise self._conn.refused[verb]

    def fetchall(self):
        return [(1, "a")]

    def close(self):
        self._conn.open_cursors -= 1


class _Connection:
    server_status = 0

    def __init__(self, refused):
        self.refused = refused
        self.log = []
        self.open = True
        self.open_cursors = 0

    def cursor(self):
        self.open_cursors += 1
        return _Cursor(self)

    def close(self):
        self.open = False


def _driver(refused):
    opened = []

    def connect():
        opened.append(_Connection(refused))
        return opened[-1]

    return _PooledDriver(_ConnectionPool(connect, 1), lambda sql: sql, True), opened


def _write(driver):
    return driver.prepare(INSERT).all(["a"])


def test_a_rolled_back_write_returns_its_connection():
    refused = _Refused("the write was refused")
    driver, opened = _driver({"INSERT": refused})
    for _ in range(2):
        with pytest.raises(_Refused) as raised:
            _write(driver)
        assert raised.value is refused
    assert len(opened) == 1
    assert opened[0].log == ["BEGIN", "INSERT", "ROLLBACK"] * 2
    assert opened[0].open_cursors == 0


@pytest.mark.parametrize("ending", ["ROLLBACK", "COMMIT"])
def test_a_connection_whose_transaction_was_not_ended_is_dropped(ending):
    refused = _Refused("the write was refused")
    unended = RuntimeError(f"{ending} failed")
    driver, opened = _driver({ending: unended, **({"INSERT": refused} if ending == "ROLLBACK" else {})})
    with pytest.raises(Exception) as raised:
        _write(driver)
    assert raised.value is (refused if ending == "ROLLBACK" else unended)
    assert not opened[0].open
    assert opened[0].open_cursors == 0
    with pytest.raises(Exception):
        _write(driver)
    assert len(opened) == 2


def test_a_failed_statement_closes_its_cursor():
    driver, opened = _driver({"SELECT": _Refused("no"), "UPDATE": _Refused("no")})
    with pytest.raises(_Refused):
        driver.prepare("SELECT 1").all([])
    with pytest.raises(_Refused):
        driver.prepare("UPDATE t SET name = ?").run(["a"])
    assert opened[0].open_cursors == 0
