"""#363 — the live drivers' cells keep every cell's exact value, in the form its column type declares.

The connection makes the values (``driver.connection_values``): psycopg and PyMySQL read a type that is not a
bool / int / float as the database's own text — an exact number's digits, computed ones (``SUM``) included — and bytes
as their UTF-8 text. ``test_connection_values_*`` read the types from real servers; the rest feed cells
through the real pooled-row path by a cursor shaped like PyMySQL's.
"""

from __future__ import annotations

import os
from types import SimpleNamespace

import pytest

from litedbmodel_runtime import MysqlDriver, PostgresDriver, SqliteDriver
from litedbmodel_runtime import driver as driver_module
from litedbmodel_runtime.driver import _conn_all, row_dicts, run_in_connection_scope

from leaf_rows import keys_of, nested


class _Cursor:
    """A PyMySQL-shaped cursor returning scripted rows; a column is ``(name, type_code, charsetnr)``."""

    def __init__(self, conn: "_Conn") -> None:
        self._conn = conn
        self.description = None
        self._rows: list = []

    def execute(self, sql, params) -> None:
        self._conn.sent.append(params)
        cols, rows = self._conn.script.pop(0)
        self.description = [(c[0],) for c in cols]
        self._result = SimpleNamespace(
            fields=[SimpleNamespace(type_code=c[1], charsetnr=c[2]) for c in cols]
        )
        self._rows = rows

    def fetchall(self) -> list:
        return self._rows

    def close(self) -> None:
        pass


class _Conn:
    def __init__(self, *script) -> None:
        self.script = list(script)
        self.sent: list = []

    def cursor(self) -> _Cursor:
        return _Cursor(self)


def _rows(conn: _Conn, sql: str = "SELECT 1"):
    return row_dicts(_conn_all(conn, sql, [], lambda s: s, False))


def _number(name: str):
    return (name, 246, 63)  # NEWDECIMAL


# @verifies GEN-12, COL-8
def test_an_exact_number_is_its_text() -> None:
    cells = ("9007199254740993", "12345.123456789012345678", "500.00", None)
    rows = _rows(_Conn(([_number(c) for c in "abcd"], [cells])))
    assert rows == [{"a": "9007199254740993", "b": "12345.123456789012345678", "c": "500.00", "d": None}]


# @verifies REL-1, GEN-12
def test_adjacent_big_numeric_parents_keep_their_own_children() -> None:
    owner = ("owner", 253, 255)
    parents = _rows(_Conn(([_number("id"), owner], [("9007199254740992", "A"), ("9007199254740993", "B")])))
    keys = keys_of(parents, "id")
    assert keys == ["9007199254740992", "9007199254740993"]

    children = _rows(
        _Conn(([("id", 8, 63), _number("account_id")], [(1, "9007199254740992"), (2, "9007199254740993")]))
    )
    grouped = nested(parents, children, "id", "account_id", "rows")
    assert [(g["owner"], [c["id"] for c in g["rows"]]) for g in grouped] == [("A", [1]), ("B", [2])]


# @verifies GEN-12
def test_bytes_cell_decodes_strictly() -> None:
    key = ("k", 253, 63)
    assert _rows(_Conn(([key], [(b"\xe3\x81\x82k",)]))) == [{"k": "あk"}]
    # 'replace' turned this truncated sequence into the U+FFFD that a VALID cell `\xef\xbf\xbdk` spells too.
    with pytest.raises(UnicodeDecodeError):
        _rows(_Conn(([key], [(b"\xf0\x90\x80k",)])))


live = pytest.mark.skipif(not os.environ.get("LITEDBMODEL_LIVEDB"), reason="needs the live PG + MySQL")


def _env(name: str, default: str) -> str:
    return os.environ.get(f"TEST_{name}", default)


def _live(driver, sql: str):
    return run_in_connection_scope(lambda: driver.prepare(sql).all([]))[0]


# @verifies GEN-12, COL-8
@live
def test_connection_values_postgres() -> None:
    row = _live(
        PostgresDriver.connect(
            host=_env("DB_HOST", "localhost"), port=int(_env("DB_PORT", "5433")), user=_env("DB_USER", "testuser"),
            password=_env("DB_PASSWORD", "testpass"), dbname=_env("DB_NAME", "testdb"),
        ),
        "SELECT true AS bo, 500.00::numeric(12,2) AS de, 1.5::float8 AS fl, '2026-06-01 04:30:00.5'::timestamp AS ts, "
        "'2026-06-01'::date AS da, '08:05:00.25'::time AS ti, '6ba7b810-9dad-11d1-80b4-00c04fd430c8'::uuid AS uu, "
        """'{"a": 1.50, "b": [true, null]}'::jsonb AS js, SUM(x::bigint) AS su, COUNT(*) AS co, 'ab'::bytea AS by, """
        "ARRAY['a', 'b'] AS ar, ARRAY['\\xff'::bytea, NULL] AS bya, NULL::numeric AS nu FROM (VALUES (1), (2)) t(x)",
    )
    assert row == {
        "bo": True, "de": "500.00", "fl": 1.5, "ts": "2026-06-01 04:30:00.5", "da": "2026-06-01", "ti": "08:05:00.25",
        "uu": "6ba7b810-9dad-11d1-80b4-00c04fd430c8", "js": '{"a": 1.50, "b": [true, null]}', "su": "3", "co": 2,
        "by": "YWI=", "ar": ["a", "b"], "bya": ["/w==", None], "nu": None,
    }


# @verifies GEN-12, COL-8
@live
def test_connection_values_mysql() -> None:
    row = _live(
        MysqlDriver.connect(
            host=_env("MYSQL_HOST", "127.0.0.1"), port=int(_env("MYSQL_PORT", "3307")), user=_env("MYSQL_USER", "testuser"),
            password=_env("MYSQL_PASSWORD", "testpass"), dbname=_env("MYSQL_DB", "testdb"),
        ),
        "SELECT CAST(500 AS DECIMAL(12,2)) AS de, 1.5e0 AS fl, TIMESTAMP('2026-06-01 04:30:00') AS ts, "
        "DATE('2026-06-01') AS da, CAST('08:05:00.25' AS TIME(2)) AS ti, "
        """CAST('{"a": 1.5, "b": [true, null]}' AS JSON) AS js, SUM(x) AS su, COUNT(*) AS co, x'6162' AS bi """
        "FROM (SELECT 1 AS x UNION ALL SELECT 2) t",
    )
    assert row == {
        "de": "500.00", "fl": 1.5, "ts": "2026-06-01 04:30:00", "da": "2026-06-01", "ti": "08:05:00.25",
        "js": '{"a": 1.5, "b": [true, null]}', "su": "3", "co": 2, "bi": "ab",
    }


# PERF-2, and python/litedbmodel_runtime/driver.py@a93f47ca lines 20-31: the function is compiled once per set of column names,
# and the keys are in the order of the columns
# @verifies PERF-2
def test_the_function_that_builds_a_row_is_made_once_for_each_set_of_column_names(monkeypatch):
    made = []
    make = driver_module._make_row_builder
    monkeypatch.setattr(driver_module, "_ROW_BUILDER_CACHE", {})
    monkeypatch.setattr(driver_module, "_make_row_builder", lambda cols: (made.append(cols), make(cols))[1])
    driver = SqliteDriver.in_memory(["CREATE TABLE t (a INTEGER, b TEXT)", "INSERT INTO t VALUES (1, 'x'), (2, 'y')"])

    def read(sql):
        return [list(row.items()) for row in row_dicts(driver.execute(sql, []))]

    assert read("SELECT b, a FROM t ORDER BY a") == [[("b", "x"), ("a", 1)], [("b", "y"), ("a", 2)]]
    assert read("SELECT b, a FROM t WHERE a = 2") == [[("b", "y"), ("a", 2)]]
    assert made == [("b", "a")]
    assert read("SELECT a, b FROM t WHERE a = 1") == [[("a", 1), ("b", "x")]]
    assert made == [("b", "a"), ("a", "b")]
