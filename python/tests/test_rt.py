"""The cell functions of ``litedbmodel_runtime.rt`` and the classification of failures (no database)."""

from __future__ import annotations

import copy
import datetime
import sqlite3
import uuid
from decimal import Decimal

import pytest

from litedbmodel_runtime import RowCountError, rt, sql_failure_of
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
    assert rt.to_decimal(value, "Row", "amount") == text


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
        (rt.to_string, [1, 2], "[1, 2]"),
        (rt.to_string, ["a", None], "['a', None]"),
    ],
)
def test_a_cell_of_another_class_is_converted(read, value, result):
    got = read(value, "Row", "c")
    assert got == result and type(got) is type(result)


@pytest.mark.parametrize(
    "read, values",
    [
        (rt.to_int, [0, -1, 2**63 - 1, -(2**63)]),
        (rt.to_float, [1.1, 0.0, -0.0, float("inf"), 5e-324]),
        (rt.to_string, ["", "0", "あ"]),
        (rt.to_bool, [True, False]),
        (rt.to_decimal, ["500.00", "", "n/a"]),
    ],
)
def test_a_cell_of_the_declared_class_comes_back_as_it_is(read, values):
    """The generated module leaves out the call for such a cell."""
    assert [read(v, "Row", "v") is v for v in values] == [True] * len(values)


# @verifies FR-404
@pytest.mark.parametrize(
    "read, value, expected, wire, raw",
    [
        (rt.to_int, "5", "int", "string", "5"),
        (rt.to_int, 1.5, "int", "float", "1.5"),
        (rt.to_int, float("nan"), "int", "float", "nan"),
        (rt.to_int, True, "int", "bool", "true"),
        (rt.opt_int, 2**63, "opt(int)", "int", "9223372036854775808"),
        (rt.to_int, Decimal("1.5"), "int", "string", "1.5"),
        (rt.to_int, 1e19, "int", "float", "1e+19"),
        (rt.to_int, Decimal(2**63), "int", "int", "9223372036854775808"),
        (rt.opt_int, ["a", None], "opt(int)", "string", "['a', None]"),
        (rt.to_float, "1", "float", "string", "1"),
        (rt.to_float, True, "float", "bool", "true"),
        (rt.to_bool, 1, "bool", "int", "1"),
        (rt.to_flag, 1.0, "bool", "float", "1.0"),
        (rt.to_flag, "1", "bool", "string", "1"),
        (rt.to_string, 5, "string", "int", "5"),
        (rt.to_string, None, "string", "null", "null"),
        (rt.to_string, b"\xff\x00", "string", "obj", r"b'\xff\x00'"),
        (rt.to_decimal, None, "string", "null", "null"),
    ],
)
def test_a_cell_of_the_wrong_type_is_a_mismatch(read, value, expected, wire, raw):
    with pytest.raises(rt.BehaviorError) as caught:
        read(value, "Row", "c")
    assert caught.value.code == "TYPE_MISMATCH"
    assert str(caught.value) == f"node 'Row': c: expected {expected}, got {wire}"
    assert caught.value.detail == {
        "kind": "typeMismatch", "model": "Row", "field": "c",
        "expectedType": expected, "actualWireType": wire, "rawValue": raw,
    }
    assert sql_failure_of(caught.value) is None


@pytest.mark.parametrize(
    "read, optional, declared",
    [
        (rt.to_int, rt.opt_int, "int"),
        (rt.to_float, rt.opt_float, "float"),
        (rt.to_bool, rt.opt_bool, "bool"),
        (rt.to_flag, rt.opt_flag, "bool"),
        (rt.to_string, rt.opt_string, "string"),
        (rt.to_decimal, rt.opt_decimal, "string"),
    ],
)
def test_a_missing_column_is_null_or_a_failure(read, optional, declared):
    assert optional(ABSENT, "Row", "c") is None
    assert optional(None, "Row", "c") is None
    with pytest.raises(rt.BehaviorError, match=f"node 'Row': c: expected {declared}, got null"):
        read(None, "Row", "c")
    with pytest.raises(rt.BehaviorError, match="node 'Row': c: required field is absent") as caught:
        read(ABSENT, "Row", "c")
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
        lambda: rt.execute("DELETE FROM t", ()),
    ):
        with pytest.raises(LookupError, match="with_leaf_transport"):
            call()


def test_a_list_as_the_json_text_a_statement_expands():
    assert [rt.json_array(v) for v in ([1, "あ"], [[1, "a"]], [], None)] == ['[1,"あ"]', '[[1,"a"]]', "[]", "[]"]


_F, _W = 0.1 + 0.2, 2**63


@pytest.mark.parametrize(
    "values, text",
    [
        (None, "[]"),
        ([], "[]"),
        (["a", None], '["a",null]'),
        ([1, None, _W - 1, -_W, True], "[1,null,9223372036854775807,-9223372036854775808,true]"),
        ([1, _W], '[1,"9223372036854775808"]'),
        ([None, -_W - 1], '[null,"-9223372036854775809"]'),
        ([_F, 2.0, 1e19], '["0.30000000000000004","2.0","1e+19"]'),
        ([1, _F, None], '[1,"0.30000000000000004",null]'),
        ([_F, float("nan")], '["0.30000000000000004",NaN]'),  # no JSON: MySQL fails
        ([float("inf")], "[Infinity]"),
        ([1e308, 1e308], '["1e+308","1e+308"]'),
        ([(1, "a"), (2, None)], '[[1,"a"],[2,null]]'),
        ([(1, "a"), (_W, None)], '[[1,"a"],["9223372036854775808",null]]'),
        ([{"id": 1, "t": "x"}, {"id": 2, "t": None}], '[{"id":1,"t":"x"},{"id":2,"t":null}]'),
        ([{"id": None, "d": None}, {"id": _W, "d": _F}], '[{"id":null,"d":null},{"id":"9223372036854775808","d":"0.30000000000000004"}]'),
        ([{"d": _F, "n": 1}, {"n": 2, "d": 1.5}], '[{"d":"0.30000000000000004","n":1},{"n":2,"d":"1.5"}]'),
        ([{"n": 1}, {"n": 2, "d": _F}], '[{"n":1},{"n":2,"d":"0.30000000000000004"}]'),
        ([{"n": 1}, {"d": _F}], '[{"n":1},{"d":"0.30000000000000004"}]'),
        ([{"n": 1, "t": "a"}, {"n": 2, "d": _F}], '[{"n":1,"t":"a"},{"n":2,"d":"0.30000000000000004"}]'),
        ([{"n": 2, "d": _F}, {"n": 1, "t": "a"}], '[{"n":2,"d":"0.30000000000000004"},{"n":1,"t":"a"}]'),
    ],
)
def test_the_numbers_mysql_reads_otherwise_out_of_json_go_as_texts(values, text):
    before = copy.deepcopy(values)
    assert rt.json_array_numbers(values) == text
    assert repr(values) == repr(before)  # the caller's rows stay as they are


# @verifies FR-708
def test_dynamic_where_drops_the_skipped_fragments():
    frags = [(True, "a = ?", [1]), (False, "b = ?", [2]), (False, "c = ?", [3])]
    assert rt.dynamic_where("SELECT 1 FROM t WHERE d = ?", (0,), frags, "AND", " LIMIT ?", (9,)) == (
        "SELECT 1 FROM t WHERE d = ? AND b = ? AND c = ? LIMIT ?", [0, 2, 3, 9],
    )
    skipped = [(True, sql, params) for _, sql, params in frags]
    assert rt.dynamic_where("SELECT 1 FROM t", (), skipped, "WHERE", " LIMIT ?", (9,)) == ("SELECT 1 FROM t LIMIT ?", [9])


def test_a_failure_raised_while_handling_a_sql_failure_is_not_one():
    try:
        try:
            raise sqlite3.IntegrityError("UNIQUE constraint failed: t.id")
        except sqlite3.IntegrityError:
            raise ValueError("another thing")
    except ValueError as error:
        assert sql_failure_of(error) is None
    assert sql_failure_of(ValueError(1062, "no driver raised this")) is None


def test_an_array_cell():
    lists = {t: getattr(rt, f"to_{t}_list") for t in ("string", "int", "float", "bool")}
    optional = {t: getattr(rt, f"opt_{t}_list") for t in lists}

    def failure(read, value):
        with pytest.raises(rt.BehaviorError) as e:
            read(value, "M", "v")
        return e.value.code, e.value.detail["expectedType"], e.value.detail.get("actualWireType"), e.value.detail.get("rawValue")

    for element, read in lists.items():
        opt = optional[element]
        assert read([], "M", "v") == [] == opt([], "M", "v")
        assert failure(read, None) == ("TYPE_MISMATCH", f"arr({element})", "null", "null")
        assert failure(opt, "{a}") == ("TYPE_MISMATCH", f"opt(arr({element}))", "string", "{a}")
        assert failure(read, [None]) == ("TYPE_MISMATCH", f"arr({element})", "string", "[None]")
        assert failure(read, [[]]) == ("TYPE_MISMATCH", f"arr({element})", "string", "[[]]")
        assert failure(read, ABSENT) == ("MISSING_PROP", f"arr({element})", None, None)
        assert opt(None, "M", "v") is None and opt(ABSENT, "M", "v") is None
    # An element of another class that is the same value.
    assert lists["string"]([Decimal("1.50"), "a"], "M", "v") == ["1.50", "a"]
    assert lists["int"]([Decimal("2"), 3.0, 4], "M", "v") == [2, 3, 4]
    assert [type(v) for v in lists["float"]([1, 2.5], "M", "v")] == [float, float]
    assert failure(lists["int"], [1, 2.5]) == ("TYPE_MISMATCH", "arr(int)", "string", "[1, 2.5]")
    assert failure(optional["int"], ["a", "b"]) == ("TYPE_MISMATCH", "opt(arr(int))", "string", "['a', 'b']")
    assert failure(lists["bool"], [1]) == ("TYPE_MISMATCH", "arr(bool)", "string", "[1]")


def test_a_driver_of_the_callers_own_is_read_by_column_name():
    class Statement:
        def all(self, params):
            return [{"name": "Ada", "id": params[0]}]

    class Driver:
        def prepare(self, sql):
            return Statement()

    rows = with_leaf_transport(Driver(), "sqlite", lambda: rt.query("SELECT id, name FROM t WHERE id = ?", (1,), ("id", "name")))
    assert rows == [(1, "Ada")]
