"""``close_all_pools()`` without arguments, on SQLite: the pools of ``DBModel`` close."""

import os
import sqlite3

import pytest

from litedbmodel_runtime import DBModel, Middleware, close_all_pools, leaves

pytestmark = pytest.mark.no_ambient_scope


def _count(db):
    opts = {"db": db, "parts": None, "guard": None, "cast": None}
    return leaves.execute_sql(sql="SELECT COUNT(*) AS n FROM t", params=[], opts=opts)


# @verifies CONF-4-01, CONF-4, FR-041-01
def test_close_all_pools_closes_the_sqlite_databases(tmp_path):
    # In WAL mode SQLite removes the -wal file when the last connection of the database closes.
    files = [str(tmp_path / "default.db"), str(tmp_path / "second.db")]
    for file in files:
        seed = sqlite3.connect(file)
        seed.execute("PRAGMA journal_mode = WAL")
        seed.execute("CREATE TABLE t (v TEXT)")
        seed.close()
    DBModel.set_config({"driver": "sqlite", "database": files[0]})
    DBModel.create_db_base({"driver": "sqlite", "database": files[1]}, connection="second")

    def read():
        return Middleware.run(lambda: (_count(None), _count("second")))

    read()
    assert all(os.path.exists(f"{file}-wal") for file in files)

    close_all_pools()
    assert not any(os.path.exists(f"{file}-wal") for file in files)
    with pytest.raises(LookupError, match="before the database is configured"):
        read()
    close_all_pools()

    DBModel.set_config({"driver": "sqlite", "database": files[0]})
    Middleware.run(lambda: _count(None))
    close_all_pools()
