"""LIVE-DB (PG:5433, MySQL:3307): a ``passthrough`` column (``CastColumns.passthrough``) is read as text — a BYTEA /
BLOB / VARBINARY as its base64 text, an integer as its decimal text, a date and time as the text a ``datetime()``
column reads, a text column as it is — while the bytes of a column of no passthrough read as before.

Gated behind LITEDBMODEL_TX_ISOLATION=1 with the dockerized PG:5433 and MySQL:3307 up.
"""

from __future__ import annotations

import os

import pytest

from litedbmodel_runtime import MysqlDriver, PostgresDriver, context_for_driver, transaction
from litedbmodel_runtime.leaves import execute_sql, with_leaf_transport, write_returning_sql

from leaf_rows import dicts
from test_conformance_corpus import runner

pytestmark = pytest.mark.skipif(
    os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1", reason="set LITEDBMODEL_TX_ISOLATION=1 + docker up"
)

SCHEMA = {
    "postgres": [
        "DROP TABLE IF EXISTS pt_py",
        "CREATE TABLE pt_py (id INT PRIMARY KEY, b BYTEA, t TEXT, n INT, ts TIMESTAMP, vb BYTEA, vc VARCHAR(16))",
        "INSERT INTO pt_py VALUES (1, '\\x00ff6162', 'hello', 5, '2024-06-15 10:30:00', 'ab', 'xy'), (2, NULL, NULL, NULL, NULL, NULL, NULL)",
    ],
    "mysql": [
        "DROP TABLE IF EXISTS pt_py",
        "CREATE TABLE pt_py (id INT PRIMARY KEY, b BLOB, t TEXT, n INT, ts DATETIME, vb VARBINARY(16), vc VARCHAR(16))",
        "INSERT INTO pt_py VALUES (1, X'00FF6162', 'hello', 5, '2024-06-15 10:30:00', 'ab', 'xy'), (2, NULL, NULL, NULL, NULL, NULL, NULL)",
    ],
}
SQL = "SELECT b, t, n, ts, vb, vc FROM pt_py ORDER BY id"


def _opts(passthrough):
    return {"cast": {"bool": None, "text": None, "passthrough": passthrough}, "db": None, "guard": None, "parts": None}


@pytest.fixture(params=["postgres", "mysql"])
def db(request):
    dialect = request.param
    driver = PostgresDriver.connect(**runner._pg_cfg()) if dialect == "postgres" else MysqlDriver.connect(**runner._mysql_cfg())
    driver.exec_ddl(SCHEMA[dialect])
    yield dialect, driver
    driver.exec_ddl(["DROP TABLE IF EXISTS pt_py"])
    driver.close()


# @verifies GEN-12
def test_a_passthrough_column_reads_as_text(db):
    dialect, driver = db

    def read(passthrough, sql=SQL):
        return with_leaf_transport(driver, dialect, lambda: dicts(execute_sql(sql, [], "", "", 0, 0, _opts(passthrough))))

    rows = read(["b", "t", "n", "ts", "vb", "vc"])
    datetime_text = read(None, "SELECT ts FROM pt_py ORDER BY id")[0]["ts"]
    assert rows == [
        {"b": "AP9hYg==", "t": "hello", "n": "5", "ts": datetime_text, "vb": "YWI=", "vc": "xy"},
        {"b": None, "t": None, "n": None, "ts": None, "vb": None, "vc": None},
    ]
    assert datetime_text == "2024-06-15 10:30:00"
    # A column that is not passthrough: a PostgreSQL bytea is its base64 text too; bytes of MySQL are their UTF-8 text.
    assert read(["b"], "SELECT b, vb FROM pt_py WHERE id = 1") == [{"b": "AP9hYg==", "vb": "YWI=" if dialect == "postgres" else "ab"}]


# The table a write that returns its keys deletes from: a primary key of bytes, declared passthrough.
KEYED = {
    "postgres": ["DROP TABLE IF EXISTS pt_py_key", "CREATE TABLE pt_py_key (id BYTEA PRIMARY KEY, note TEXT)", "INSERT INTO pt_py_key VALUES ('\\x00ff01', 'a'), ('\\x02', 'b')"],
    "mysql": ["DROP TABLE IF EXISTS pt_py_key", "CREATE TABLE pt_py_key (id VARBINARY(16) PRIMARY KEY, note TEXT)", "INSERT INTO pt_py_key VALUES (X'00FF01', 'a'), (X'02', 'b')"],
}


# @verifies GEN-12, CRUD-4-1
def test_a_write_that_returns_its_keys_reads_a_passthrough_key_as_text(db):
    """On MySQL the write runs the plan of its keys and the read of them keeps the bytes of the passthrough key: the
    statement's read has both. PostgreSQL returns them by RETURNING."""
    dialect, driver = db
    driver.exec_ddl(KEYED[dialect])
    if dialect == "mysql":
        sql, keys = "DELETE FROM pt_py_key WHERE note = ?", {
            "after": None, "anchorSql": "", "before": {"params": ["a"], "sql": "SELECT id FROM pt_py_key WHERE note = ?", "tail": " ORDER BY id FOR UPDATE"},
            "counted": True, "duplicates": None, "idColumn": "", "skipsDuplicate": False,
        }
    else:
        sql, keys = "DELETE FROM pt_py_key WHERE note = ? RETURNING id", None
    ctx = context_for_driver(driver)

    def remove():
        return dicts(write_returning_sql(sql, ["a"], keys, "", "", 0, 0, _opts(["id"])))

    try:
        assert with_leaf_transport(ctx, dialect, lambda: transaction(ctx, remove, None, dialect)) == [{"id": "AP8B"}]
        assert with_leaf_transport(driver, dialect, lambda: dicts(execute_sql("SELECT note FROM pt_py_key", [], "", "", 0, 0, None))) == [{"note": "b"}]
    finally:
        driver.exec_ddl(["DROP TABLE IF EXISTS pt_py_key"])
