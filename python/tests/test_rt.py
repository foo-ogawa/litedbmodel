"""The cell functions of ``litedbmodel_runtime.rt`` and the classification of failures (no database)."""

from __future__ import annotations

import datetime
import sqlite3
import uuid
from decimal import Decimal

import pytest

from litedbmodel_runtime import RowCountError, SqliteDriver, rt, sql_failure_of
from litedbmodel_runtime.errors import LimitExceededError
from litedbmodel_runtime.exec_context import ABSENT
from litedbmodel_runtime.leaves import with_leaf_transport


@pytest.mark.parametrize(
    "value, text",
    [
        (12.5, "12.5"),
        (28.0, "28"),
        (28, "28"),
        (-0.0, "0"),
        (0.1 + 0.2, "0.30000000000000004"),
        (1e16, "10000000000000000"),
        (1.2345678901234568e20, "123456789012345680000"),
        (1e21, "1e+21"),
        (-1.5e300, "-1.5e+300"),
        (0.000001, "0.000001"),
        (0.00001234, "0.00001234"),
        (1e-7, "1e-7"),
        (1.5e-10, "1.5e-10"),
        (9223372036854775807, "9223372036854775807"),
        (float("inf"), "Infinity"),
        (float("-inf"), "-Infinity"),
    ],
)
def test_to_decimal_writes_a_number_as_javascript_does(value, text):
    assert rt.to_decimal(value, "Row", "amount", "string") == text


@pytest.mark.parametrize(
    "read, value, result",
    [
        (rt.to_int, 5.0, 5),
        (rt.to_int, Decimal("500.00"), 500),
        (rt.to_int, 2**63 - 1, 2**63 - 1),
        (rt.to_float, 2, 2.0),
        (rt.to_flag, 1, True),
        (rt.to_flag, 0, False),
        (rt.to_flag, 2, True),
        (rt.to_string, Decimal("500.00"), "500.00"),
        (rt.to_string, Decimal("1E-7"), "0.0000001"),
        (rt.to_string, uuid.UUID(int=1), "00000000-0000-0000-0000-000000000001"),
        (rt.to_string, datetime.date(2026, 6, 1), "2026-06-01"),
        (rt.to_string, "あ".encode(), "あ"),
        (rt.to_string, {"a": [True, None]}, '{"a": [true, null]}'),
    ],
)
def test_a_cell_of_another_class_is_converted(read, value, result):
    got = read(value, "Row", "c", "x")
    assert got == result and type(got) is type(result)


@pytest.mark.parametrize(
    "read, value, expected, wire, raw",
    [
        (rt.to_int, "5", "int", "string", "5"),
        (rt.to_int, 1.5, "int", "float", "1.5"),
        (rt.to_int, float("nan"), "int", "float", "nan"),
        (rt.to_int, True, "int", "bool", "true"),
        (rt.to_int, 2**63, "opt(int)", "int", "9223372036854775808"),
        (rt.to_int, Decimal("1.5"), "int", "string", "1.5"),
        (rt.to_float, "1", "float", "string", "1"),
        (rt.to_float, True, "float", "bool", "true"),
        (rt.to_bool, 1, "bool", "int", "1"),
        (rt.to_flag, 1.0, "bool", "float", "1.0"),
        (rt.to_flag, "1", "bool", "string", "1"),
        (rt.to_string, 5, "string", "int", "5"),
        (rt.to_string, None, "string", "null", "null"),
        (rt.to_string, [1, None], "string", "arr", "[1, null]"),
        (rt.to_string, b"\xff\x00", "string", "obj", r"b'\xff\x00'"),
        (rt.to_decimal, None, "string", "null", "null"),
    ],
)
def test_a_cell_of_the_wrong_type_is_a_mismatch(read, value, expected, wire, raw):
    with pytest.raises(rt.BehaviorError) as caught:
        read(value, "Row", "c", expected)
    assert caught.value.code == "TYPE_MISMATCH"
    assert str(caught.value) == f"node 'Row': c: expected {expected}, got {wire}"
    assert caught.value.detail == {
        "kind": "typeMismatch", "model": "Row", "field": "c",
        "expectedType": expected, "actualWireType": wire, "rawValue": raw,
    }
    assert sql_failure_of(caught.value) is None


@pytest.mark.parametrize("read", [rt.to_int, rt.to_float, rt.to_bool, rt.to_flag, rt.to_string, rt.to_decimal])
def test_a_missing_column_is_null_or_a_failure(read):
    assert read(ABSENT, "Row", "c", "opt(x)") is None
    with pytest.raises(rt.BehaviorError, match="node 'Row': c: required field is absent") as caught:
        read(ABSENT, "Row", "c", "x")
    assert caught.value.code == "MISSING_PROP"


# @verifies FR-101, FR-102, FR-104
def test_row_counts():
    assert rt.one_or_none([]) is None and rt.one_or_none([(1,)]) == (1,) == rt.exactly_one([(1,)])
    with pytest.raises(RowCountError, match=r"^expected at most 1 row, got more$"):
        rt.one_or_none([(1,), (2,)])
    with pytest.raises(RowCountError, match=r"^expected 1 row, got more$"):
        rt.exactly_one([(1,), (2,)])
    with pytest.raises(RowCountError, match=r"^expected 1 row, got none \(the row may have been written\)$"):
        rt.exactly_one([])
    rt.check_limit([(1,), (2,)], 2, "posts", "posts")
    with pytest.raises(LimitExceededError, match="relation 'posts' on posts returned 3 records"):
        rt.check_limit([(1,)] * 3, 2, "posts", "posts")


def test_a_statement_outside_a_binding_is_loud():
    for call in (
        lambda: rt.query("SELECT 1", (), ("v",)),
        lambda: rt.query_named("SELECT 1", (), ("v",)),
        lambda: rt.execute("DELETE FROM t", ()),
    ):
        with pytest.raises(LookupError, match="with_leaf_transport"):
            call()


def test_lists_are_encoded_per_dialect():
    driver = SqliteDriver(sqlite3.connect(":memory:"))
    bound = lambda dialect, sql, params: with_leaf_transport(driver, dialect, lambda: rt.bind_lists(sql, params))
    assert rt.json_array([1, "あ"]) == '[1,"あ"]'
    assert bound("mysql", "SELECT ?", ([1, 2],)) == ("SELECT ?", ["[1,2]"])
    assert bound("postgres", "SELECT 1 WHERE a = ANY(?::@@PG_ARRAY_CAST@@)", ([1, 2],)) == (
        "SELECT 1 WHERE a = ANY($1::bigint[])", [[1, 2]],
    )
    composite = "SELECT 1 FROM json_array_elements(?::json)"
    for keys, text in (([[1, "a"]], '[[1,"a"]]'), ([], "[]")):
        assert bound("postgres", composite, (keys,)) == ("SELECT 1 FROM json_array_elements($1::json)", [text])


def test_dynamic_where_drops_the_skipped_fragments():
    frags = [(True, "a = ?", [1]), (False, "b = ?", [2]), (False, "c = ?", [3])]
    assert rt.dynamic_where("SELECT 1 FROM t WHERE d = ?", (0,), frags, "AND", " LIMIT ?", (9,)) == (
        "SELECT 1 FROM t WHERE d = ? AND b = ? AND c = ? LIMIT ?", [0, 2, 3, 9],
    )


def test_a_failure_raised_while_handling_a_sql_failure_is_not_one():
    try:
        try:
            raise sqlite3.IntegrityError("UNIQUE constraint failed: t.id")
        except sqlite3.IntegrityError:
            raise ValueError("another thing")
    except ValueError as error:
        assert sql_failure_of(error) is None
    assert sql_failure_of(ValueError(1062, "no driver raised this")) is None


# @verifies FR-404
def test_a_port_failure_names_the_type_and_not_the_value():
    from litedbmodel_runtime.leaves import execute_sql

    driver = SqliteDriver(sqlite3.connect(":memory:"))
    with pytest.raises(ValueError, match="'params' must be list, got str$"):
        with_leaf_transport(driver, "sqlite", lambda: execute_sql({"sql": "SELECT 1", "params": "s3cret"}))


def test_an_array_cell():
    lists = {"string": rt.to_string_list, "int": rt.to_int_list, "float": rt.to_float_list, "bool": rt.to_bool_list}

    def failure(element, value, expected=None):
        with pytest.raises(rt.BehaviorError) as e:
            lists[element](value, "M", "v", expected or f"arr({element})")
        return e.value.code, e.value.detail["expectedType"], e.value.detail.get("actualWireType"), e.value.detail.get("rawValue")

    for element, read in lists.items():
        assert read([], "M", "v", f"arr({element})") == []
        assert failure(element, None) == ("TYPE_MISMATCH", f"arr({element})", "null", "null")
        assert failure(element, "{a}", f"opt(arr({element}))") == ("TYPE_MISMATCH", f"opt(arr({element}))", "string", "{a}")
        assert failure(element, [None]) == ("TYPE_MISMATCH", element, "null", "null")
        assert failure(element, [[]]) == ("TYPE_MISMATCH", f"arr({element})", "arr", "[[]]")
        assert failure(element, ABSENT) == ("MISSING_PROP", f"arr({element})", None, None)
        assert read(ABSENT, "M", "v", f"opt(arr({element}))") is None
    # An element of another class that is the same value.
    assert lists["string"]([Decimal("1.50"), "a"], "M", "v", "arr(string)") == ["1.50", "a"]
    assert lists["int"]([Decimal("2"), 3.0, 4], "M", "v", "arr(int)") == [2, 3, 4]
    assert [type(v) for v in lists["float"]([1, 2.5], "M", "v", "arr(float)")] == [float, float]
    assert failure("int", [1, 2.5]) == ("TYPE_MISMATCH", "int", "float", "2.5")
    assert failure("int", [True]) == ("TYPE_MISMATCH", "int", "bool", "true")
    assert failure("bool", [1]) == ("TYPE_MISMATCH", "bool", "int", "1")


def test_a_driver_of_the_callers_own_is_read_by_column_name():
    class Statement:
        def all(self, params):
            return [{"name": "Ada", "id": params[0]}]

    class Driver:
        def prepare(self, sql):
            return Statement()

    rows = with_leaf_transport(Driver(), "sqlite", lambda: rt.query("SELECT id, name FROM t WHERE id = ?", (1,), ("id", "name")))
    assert rows == [(1, "Ada")]
