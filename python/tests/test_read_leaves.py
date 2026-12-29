"""The leaves a read and its relations run on: ``query``, ``distinct`` and ``attach``."""

import sqlite3
from types import SimpleNamespace as Row

import pytest

from litedbmodel_runtime import SqliteDriver, with_leaf_transport
from litedbmodel_runtime.leaves import distinct, query, tuples
from litedbmodel_runtime.middleware import create_middleware, use, with_middleware_scope

FIELDS = {"model": "Post", "columns": [["id", "int"], ["title", {"nullable": "string", "optional": False}], ["tags", {"list": {"model": "Tag", "fields": []}}]]}


def calls(sql, opts=None, fields=FIELDS):
    """What ``query`` calls the read function of the generated code with."""
    made = []

    def read(rows, pos):
        made.append(([list(row) for row in rows], pos))
        return []

    driver = SqliteDriver(sqlite3.connect(":memory:", isolation_level=None))
    with_leaf_transport(driver, "sqlite", lambda: query(sql, [], "", "", 0, 0, opts, fields, read))
    return made


def test_the_columns_are_found_by_name_and_a_relation_is_empty():
    sql = "SELECT 'a' AS title, 7 AS id, 'x' AS other UNION ALL SELECT NULL, 8, 'y'"
    assert calls(sql) == [([["a", 7, "x", ()], [None, 8, "y", ()]], [1, 0, 3])]
    assert calls("SELECT 7 AS id") == [([[7, ()]], [0, None, 1])]
    assert calls("SELECT 7 AS id WHERE 1 = 0") == []


def test_of_two_columns_of_one_name_the_later_is_the_value():
    assert calls("SELECT 7 AS id, 'a' AS title, 8 AS id") == [([[7, "a", 8, ()]], [2, 1, 3])]


def test_a_column_is_read_as_it_is_declared():
    opts = {"db": None, "parts": None, "guard": None, "cast": {"bool": ["title"], "text": ["id", "absent"]}}
    fields = {"model": "Post", "columns": [["id", "string"], ["title", "bool"]]}
    assert calls("SELECT 7 AS id, 1 AS title", opts, fields) == [([["7", True]], [0, 1])]


# @verifies COL-8-1
def test_a_value_of_another_type_than_declared_fails():
    fields = {"model": "Item", "columns": [["n", "int"], ["price", {"nullable": "float", "optional": False}]]}
    sql = "SELECT 1 AS n, 2.5 AS price UNION ALL SELECT 2.0, 3 UNION ALL SELECT 3, NULL"
    [(rows, _)] = calls(sql, fields=fields)
    assert repr(rows) == "[[1, 2.5], [2, 3.0], [3, None]]"  # an integer is a float too, and a whole float an integer
    for value, kind, raw in [("'x'", "string", "x"), ("1.5", "number", "1.5")]:
        with pytest.raises(Exception, match=f"Item: n: expected int, got {kind}") as raised:
            calls(f"SELECT 1 AS n, NULL AS price UNION ALL SELECT {value}, 1.0", fields=fields)
        assert raised.value.code == "TYPE_MISMATCH"
        assert raised.value.detail == {
            "kind": "typeMismatch", "model": "Item", "field": "n", "expectedType": "int", "actualWireType": kind, "rawValue": raw,
        }


# @verifies COL-8-1
def test_what_is_no_list_of_the_declared_type_fails():
    def read(kind, value):
        def body():
            use(create_middleware(execute=lambda _state, _proceed, _sql, _params: [{"v": None}, {"v": value}]))
            return calls("SELECT 1", fields={"model": "Item", "columns": [["v", {"nullable": {"list": kind}, "optional": False}]]})

        return with_middleware_scope(body)[0][0][1][0]

    assert read("string", ["a", None, "1"]) == ["a", None, "1"]
    assert repr(read("float", [1, 1.5])) == "[1.0, 1.5]"
    assert repr(read({"nullable": "int"}, [2.0, None, 1])) == "[2, None, 1]"
    assert read("bool", []) == []
    # SQLite and MySQL hold a list as its JSON text, and PostgreSQL gives a NUMERIC as its text.
    assert read({"nullable": "bool"}, "[true, null]") == [True, None]
    assert repr(read({"nullable": "float"}, '[-0.25, null, 3]')) == "[-0.25, None, 3.0]"
    assert read("int", "[9223372036854775807]") == [2**63 - 1]
    assert read("string", '["\\u6c34", "a\\"b"]') == ["水", 'a"b']
    assert repr(read({"nullable": "float"}, ["-0.25", None, "NaN"])) == "[-0.25, None, nan]"
    for kind, value, message in [
        ("string", "abc", "v: expected list, got string"),
        ("int", 5, "v: expected list, got number"),
        ("int", "5", "v: expected list, got string"),
        ("int", '{"a": 1}', "v: expected list, got string"),
        ("bool", "[true, 1]", "v[1]: expected bool, got number"),
        ("float", ["1.5", "x"], "v[1]: expected float, got string"),
        ("int", [1, "x"], "v[1]: expected int, got string"),
        ("string", [1], "v[0]: expected string, got number"),
        ("bool", [1], "v[0]: expected bool, got number"),
        ("int", [1.5], "v[0]: expected int, got number"),
    ]:
        with pytest.raises(Exception) as raised:
            read(kind, value)
        assert (raised.value.code, str(raised.value)) == ("TYPE_MISMATCH", f"Item: {message}")


def test_a_middleware_sees_records_and_its_change_is_read():
    def execute(_state, proceed, sql, params):
        rows = proceed(sql, params)
        rows[0]["title"] = "changed"
        return rows

    def body():
        use(create_middleware(execute=execute))
        return calls("SELECT 7 AS id, 'a' AS title UNION ALL SELECT 8, 'b'")

    assert with_middleware_scope(body) == [([[7, "changed", ()], [8, "b", ()]], [0, 1, 2])]


def test_distinct_leaves_out_none_and_what_is_there():
    assert distinct([2, None, 1, 2]) == [2, 1]
    assert distinct(["b", "1", "01", None, "b"]) == ["b", "1", "01"]
    keys = [Row(a=1, b=2), Row(a=1, b=2), Row(a=1, b=3), None, Row(a=2, b=1)]
    assert distinct(keys) == [keys[0], keys[2], keys[4]]
    assert len(distinct([Row(a=1, b=Row(a=2, b=c)) for c in (3, 3, 4)])) == 2


def test_tuples_are_written_as_the_statement_takes_them():
    assert tuples([Row(a=1, b=2), Row(a=9007199254740993, b=-4)]) == "[[1,2],[9007199254740993,-4]]"
    assert tuples([Row(a='a"/b', b="é"), Row(a=True, b=1.5)]) == '[["a\\"/b","é"],[true,1.5]]'
    assert tuples([Row(a=1, b=Row(a="x", b=3))]) == '[[1,"x",3]]'
    assert tuples([]) == "[]"



