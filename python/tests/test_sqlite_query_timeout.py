"""The ``query_timeout`` of SQLite: a statement over it fails, and the connection is used again."""

import sqlite3
import time

import pytest

from litedbmodel_runtime import DBModel, Middleware, close_all_pools

# A read whose rows go on for long, and one that gives its row only at the end.
_MANY = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 1000000000) SELECT x FROM c"
_LONG = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 1000000000) SELECT count(*) AS n FROM c"


def _write(*statements):
    def work():
        for statement in statements:
            DBModel.execute(statement)

    Middleware.run(lambda: DBModel.transaction(work))


def _rows():
    return [dict(row) for row in Middleware.run(lambda: DBModel.query("SELECT id FROM t"))]


@pytest.fixture(params=[":memory:", "file"])
def database(request, tmp_path):
    name = str(tmp_path / "db") if request.param == "file" else request.param
    DBModel.set_config({"driver": "sqlite", "database": name, "query_timeout": 1})
    _write("CREATE TABLE t (id INTEGER)", "INSERT INTO t VALUES (1)")
    yield name
    close_all_pools()


def _over_limit(run):
    start = time.monotonic()
    with pytest.raises(Exception, match="interrupted"):
        run()
    assert 0.9 <= time.monotonic() - start < 30


# @verifies FR-040-05
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize("read", [_LONG, _MANY])
def test_a_read_over_the_query_timeout_of_sqlite_fails_and_the_connection_is_used_again(database, read):
    _over_limit(lambda: Middleware.run(lambda: DBModel.query(read)))
    assert _rows() == [{"id": 1}]


# @verifies FR-040-05
@pytest.mark.no_ambient_scope
def test_a_write_over_the_query_timeout_of_sqlite_leaves_nothing_of_its_transaction(database):
    with pytest.raises(Exception):
        _write("INSERT INTO t VALUES (2)", "INSERT INTO t " + _LONG)
    assert _rows() == [{"id": 1}]


# The wait for a lock another connection holds is part of the limit.
# @verifies FR-040-05
@pytest.mark.no_ambient_scope
def test_the_wait_for_a_lock_of_sqlite_is_part_of_the_query_timeout(tmp_path):
    name = str(tmp_path / "db")
    DBModel.set_config({"driver": "sqlite", "database": name, "query_timeout": 1})
    _write("CREATE TABLE t (id INTEGER)")
    holder = sqlite3.connect(name, isolation_level=None)
    holder.execute("BEGIN IMMEDIATE")
    try:
        start = time.monotonic()
        with pytest.raises(Exception, match="locked"):
            _write("INSERT INTO t VALUES (2)")
        assert time.monotonic() - start < 4
    finally:
        holder.close()
        close_all_pools()


# SQLite ends the transaction by itself: no ROLLBACK is sent after it, and the connection is kept.
# @verifies TX-13
@pytest.mark.no_ambient_scope
def test_a_transaction_sqlite_rolled_back_keeps_the_connection(database):
    _write("CREATE TABLE u (id INTEGER PRIMARY KEY)")
    with pytest.raises(sqlite3.IntegrityError):
        _write("INSERT INTO u VALUES (1)", "INSERT OR ROLLBACK INTO u VALUES (1)")
    assert _rows() == [{"id": 1}]
