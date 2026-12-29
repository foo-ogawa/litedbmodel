"""A ``passthrough`` column (``CastColumns.passthrough``) is read as text on SQLite: a BLOB as its base64 text, an
integer as its decimal text, a date and time as the text the database stores, the same text a ``datetime()`` column
reads. A column of no other cast reads as it did."""

from __future__ import annotations

import sqlite3

from litedbmodel_runtime import SqliteDriver
from litedbmodel_runtime.leaves import execute_sql, with_leaf_transport

from leaf_rows import dicts

SQL = "SELECT b, t, n, ts FROM pt ORDER BY id"


def _opts(passthrough):
    return {"cast": {"bool": None, "text": None, "passthrough": passthrough}, "db": None, "guard": None, "parts": None}


# @verifies GEN-12
def test_a_passthrough_column_reads_as_text():
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE pt (id INTEGER PRIMARY KEY, b BLOB, t TEXT, n INTEGER, ts TEXT)")
    conn.execute("INSERT INTO pt VALUES (1, X'00FF6162', 'hello', 5, '2024-06-15 10:30:00'), (2, NULL, NULL, NULL, NULL)")
    driver = SqliteDriver(conn)
    read = with_leaf_transport(driver, "sqlite", lambda: dicts(execute_sql(SQL, [], "", "", 0, 0, _opts(["b", "t", "n", "ts"]))))
    plain = with_leaf_transport(driver, "sqlite", lambda: dicts(execute_sql(SQL, [], "", "", 0, 0, _opts(None))))
    assert read == [
        {"b": "AP9hYg==", "t": "hello", "n": "5", "ts": plain[0]["ts"]},
        {"b": None, "t": None, "n": None, "ts": None},
    ]
    assert plain[0] == {"b": b"\x00\xffab", "t": "hello", "n": 5, "ts": "2024-06-15 10:30:00"}
