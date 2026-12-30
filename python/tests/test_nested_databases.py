"""Inside a transaction of one database, a transaction of another opens on that one and ends by itself; one of a database that
has a transaction open joins it."""

from __future__ import annotations

import sqlite3

import pytest

from litedbmodel_runtime import DBModel, Middleware, WriteOutsideTransactionError, close_all_pools, leaves
from litedbmodel_runtime.driver import row_dicts


def _opts(db):
    return {"cast": None, "db": db, "guard": None, "parts": None}


@pytest.fixture(autouse=True)
def _clean():
    yield
    close_all_pools()
    leaves.set_process_binding(None)


# @verifies MDB-1-01, TX-10-2, GEN-6
def test_the_transactions_of_two_databases_nest(tmp_path):
    DBModel.set_config({"driver": "sqlite", "database": str(tmp_path / "default.db")})
    a, b = (DBModel.create_db_base({"driver": "sqlite", "database": str(tmp_path / f"{n}.db")}, {"connection": n}) for n in "ab")

    for name in ("default", "a", "b"):
        with sqlite3.connect(tmp_path / f"{name}.db") as conn:
            conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)")

    def write(id_, db=None):
        leaves.write_sql("INSERT INTO t (id) VALUES (?)", [id_], opts=_opts(db))

    def all_ids():
        return tuple([r["id"] for r in row_dicts(leaves.execute_sql("SELECT id FROM t ORDER BY id", [], opts=_opts(db)))] for db in (None, "a", "b"))

    def undone():
        def inside():
            write(11, "a")
            b.transaction(lambda: write(12, "b"))
            raise RuntimeError("undo")

        with pytest.raises(RuntimeError, match="undo"):
            a.transaction(inside)

    def body():
        a.transaction(lambda: (write(1, "a"), b.transaction(lambda: (write(2, "b"), write(3, "a"))), write(4, "a")))
        assert all_ids() == ([], [1, 3, 4], [2])
        undone()
        assert all_ids() == ([], [1, 3, 4], [2, 12])
        a.transaction(lambda: b.transaction(lambda: a.transaction(lambda: (write(5, "a"), write(6, "b")))))
        assert all_ids() == ([], [1, 3, 4, 5], [2, 6, 12])
        a.transaction(lambda: DBModel.transaction(lambda: write(7)))
        assert all_ids() == ([7], [1, 3, 4, 5], [2, 6, 12])

    Middleware.run(body)


# @verifies MDB-1-01, GEN-6, TX-9, FR-037-01
def test_a_statement_in_a_transaction_of_another_database_runs_on_its_own_sqlite(tmp_path):
    """In the transaction open on its database; outside any when there is none, where a write is refused."""
    DBModel.set_config({"driver": "sqlite", "database": str(tmp_path / "default.db")})
    a, _ = (DBModel.create_db_base({"driver": "sqlite", "database": str(tmp_path / f"{n}.db")}, {"connection": n}) for n in "ab")
    for name, rows in (("default", 1), ("a", 0), ("b", 2)):
        with sqlite3.connect(tmp_path / f"{name}.db") as conn:
            conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)")
            conn.executemany("INSERT INTO t VALUES (?)", [(i,) for i in range(rows)])

    def counts():
        return [row_dicts(leaves.execute_sql("SELECT COUNT(*) AS n FROM t", [], opts=_opts(db)))[0]["n"] for db in (None, "a", "b")]

    def insert(db):
        leaves.write_sql("INSERT INTO t (id) VALUES (9)", [], opts=_opts(db))

    def in_a():
        assert counts() == [1, 0, 2]
        for db in (None, "b"):
            with pytest.raises(WriteOutsideTransactionError):
                insert(db)
        insert("a")

    def body():
        a.transaction(in_a)
        DBModel.transaction(lambda: a.transaction(lambda: insert(None)))
        assert counts() == [2, 1, 2]

    Middleware.run(body)
