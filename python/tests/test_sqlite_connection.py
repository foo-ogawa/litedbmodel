"""A ``sqlite3`` connection the application opened, handed to :class:`SqliteDriver` as it is: what a write leaves
in the database is read through ANOTHER connection."""

import sqlite3

import pytest

from litedbmodel_runtime import SqliteDriver, context_for_driver, raw_execute, transaction


def _saved(path):
    other = sqlite3.connect(path, timeout=0)
    try:
        return other.execute("SELECT id, name FROM t ORDER BY id").fetchall()
    finally:
        other.close()


@pytest.fixture
def opened(tmp_path):
    """A table of two rows, and a connection to it with the settings ``sqlite3`` has by default."""
    path = str(tmp_path / "t.db")
    setup = sqlite3.connect(path)
    setup.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT UNIQUE)")
    setup.execute("INSERT INTO t VALUES (1, 'a'), (2, 'b')")
    setup.commit()
    setup.close()
    conn = sqlite3.connect(path)
    yield path, conn
    conn.close()


# @verifies TX-9-1, FR-042-01, FR-042-02
def test_a_write_outside_a_transaction_is_saved_sqlite(opened):
    path, conn = opened
    driver = SqliteDriver(conn)
    assert driver.run("INSERT INTO t (id, name) VALUES (?, ?)", (3, "c")).changes == 1
    assert _saved(path) == [(1, "a"), (2, "b"), (3, "c")]
    driver.prepare(" -- returning\n UPDATE t SET name = 'x' WHERE id = 3 RETURNING id").all(())
    assert (_saved(path)[-1], conn.in_transaction) == ((3, "x"), False)
    with pytest.raises(sqlite3.IntegrityError):
        driver.run("INSERT INTO t (id, name) VALUES (?, ?)", (4, "a"))
    assert (conn.in_transaction, conn.isolation_level) == (False, "")

    # A transaction the application opened stays its own, also when the runtime refuses to open one in it.
    conn.execute("BEGIN")
    driver.run("DELETE FROM t WHERE id = ?", (1,))
    with pytest.raises(sqlite3.OperationalError):
        transaction(context_for_driver(driver), lambda: None, None, "sqlite")
    assert (len(_saved(path)), conn.in_transaction) == (3, True)
    conn.rollback()
    assert len(_saved(path)) == 3


class _SharedWithAThread(sqlite3.Connection):
    """A connection on which another thread starts a transaction between the driver's look and its INSERT."""

    def execute(self, sql, params=()):
        if sql.startswith("INSERT"):
            super().execute("BEGIN")
        return super().execute(sql, params)


# @verifies TX-9-1
def test_the_transaction_of_another_thread_on_a_connection_that_commits_by_itself_stays_open(tmp_path):
    conn = sqlite3.connect(str(tmp_path / "s.db"), factory=_SharedWithAThread, isolation_level=None)
    conn.cursor().execute("CREATE TABLE t (id INTEGER PRIMARY KEY)")
    SqliteDriver(conn).run("INSERT INTO t (id) VALUES (?)", (1,))
    assert conn.in_transaction
    conn.rollback()
    conn.close()


def _dicts(cursor, row):
    return {column[0]: value for column, value in zip(cursor.description, row)}


# @verifies RAW-2-01
@pytest.mark.parametrize("row_factory", [_dicts, sqlite3.Row])
def test_the_changes_of_a_write_that_starts_with_with_and_a_row_factory(opened, row_factory):
    path, conn = opened
    conn.row_factory = row_factory
    driver = SqliteDriver(conn)
    assert driver.run("WITH n AS (SELECT 1) UPDATE t SET name = name || '!'", ()).changes == 2
    assert driver.run(" -- none\n/* of them */ with n AS (SELECT 1) DELETE FROM t WHERE id = 99", ()).changes == 0
    assert driver.prepare("SELECT id, name FROM t ORDER BY id").all(()) == [{"id": 1, "name": "a!"}, {"id": 2, "name": "b!"}]
    assert (_saved(path), conn.row_factory) == ([(1, "a!"), (2, "b!")], row_factory)


# @verifies SQL-4, FR-042-02
def test_a_statement_that_failed_runs_again_sqlite(opened):
    path, conn = opened
    ctx = context_for_driver(SqliteDriver(conn))

    def twice(sql, key):
        raw_execute(ctx, sql, (key, f"n{key}"), True)
        with pytest.raises(sqlite3.IntegrityError):
            raw_execute(ctx, sql, (key, f"n{key}"), True)
        raw_execute(ctx, sql, (key + 1, f"n{key + 1}"), True)

    def both(first):
        twice("INSERT INTO t (id, name) VALUES (?, ?)", first)
        twice("INSERT INTO t (id, name) VALUES (?, ?) RETURNING id", first + 10)

    both(10)
    transaction(ctx, lambda: both(30), None, "sqlite")
    assert [key for key, _ in _saved(path)] == [1, 2, 10, 11, 20, 21, 30, 31, 40, 41]
