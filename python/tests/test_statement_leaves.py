"""The statement leaves' parts and caps, ``run_sql``, and the value leaves (``litedbmodel_runtime.leaves``), on
in-memory SQLite — the Python port of the same cases in ``test/scp/leaves.test.ts``."""

from __future__ import annotations

import datetime
import re
import sqlite3
import time
import traceback

import pytest

from litedbmodel_runtime import LimitExceededError, context_for_driver, transaction
from litedbmodel_runtime.driver import SqliteDriver
from litedbmodel_runtime.leaves import (
    batches,
    concat,
    date_text,
    execute_sql,
    first,
    json_text,
    like_text,
    page_count,
    now,
    numeral,
    one,
    run_sql,
    with_leaf_transport,
    write_returning_sql,
    write_sql,
)
from litedbmodel_runtime.middleware import create_middleware, use, with_middleware_scope

from leaf_rows import dicts


def _driver():
    conn = sqlite3.connect(":memory:", isolation_level=None)
    conn.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, age INTEGER, status TEXT)")
    conn.executemany("INSERT INTO users (id, name, age, status) VALUES (?, ?, ?, ?)", [(7, "a", 1, "live"), (8, "b", 2, "live"), (9, "c", 3, "gone")])
    return SqliteDriver(conn)


def _opts(**fields):
    return {"db": None, "parts": None, "guard": None, "cast": None, **fields}


def _set_part(items, needed):
    return {"lead": " SET ", "join": ", ", "items": items, "tail": "", "tailParams": [], "needed": needed}


def _recorded(driver, fn):
    """Run ``fn`` in a transaction on ``driver``, recording each statement the execute middleware sees."""
    seen = []

    def record(_state, nxt, sql, params):
        seen.append((sql, list(params)))
        return nxt(sql, params)

    def scope():
        use(create_middleware(execute=record))
        ctx = context_for_driver(driver)
        return with_leaf_transport(ctx, "sqlite", lambda: transaction(ctx, fn, None, "sqlite"))

    return with_middleware_scope(scope), seen


# @verifies GEN-15
def test_parts_join_in_text_order_and_bind_params_in_the_order_of_that_text():
    driver = _driver()
    items = [{"skipped": False, "sql": "name = ?", "params": ["n"]}, {"skipped": True, "sql": "status = ?", "params": [None]}, {"skipped": False, "sql": "age = ?", "params": [5]}]
    where_live = {"lead": " AND ", "join": " AND ", "items": [{"skipped": False, "sql": "status = ?", "params": ["live"]}], "tail": "", "tailParams": [], "needed": False}
    parts = [{**_set_part(items, True), "tail": " WHERE id >= ?", "tailParams": [8]}, where_live]
    written, seen = _recorded(driver, lambda: write_sql("UPDATE users", [], "User.update", " AND ", 12, 0, _opts(parts=parts)))
    assert [s for s in seen if s[0].startswith("UPDATE")] == [("UPDATE users SET name = ?, age = ? WHERE id >= ? AND status = ?", ["n", 5, 8, "live"])]
    assert written == 1


# @verifies GEN-15
def test_a_needed_part_with_no_item_left_runs_nothing():
    driver = _driver()
    none = _opts(parts=[_set_part([{"skipped": True, "sql": "name = ?", "params": [None]}], True)])
    got, seen = _recorded(
        driver,
        lambda: (write_sql("UPDATE users", [], "", "", 0, 0, none), write_returning_sql("UPDATE users", [], None, "", "", 0, 0, none), execute_sql("SELECT id FROM users", [], "", "", 0, 0, none)),
    )
    assert got == (0, [], [])
    assert [sql for sql, _ in seen if not sql.startswith(("BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT", "RELEASE"))] == []


# @verifies GEN-10-01, LIMIT-1
def test_a_find_over_its_cap_fails_with_the_find_error():
    driver = _driver()
    capped = _opts(guard={"limit": 2, "model": "users", "relation": ""})
    with pytest.raises(LimitExceededError) as raised:
        with_leaf_transport(driver, "sqlite", lambda: execute_sql("SELECT id FROM users", [], "User.find", " WHERE ", 20, 0, capped))
    assert (raised.value.limit, raised.value.count, raised.value.context, raised.value.model) == (2, 3, "find", "users")
    # The text of the public version (python/tests/test_hard_limit_guard.py@a93f47ca lines 34-35, errors.py@a93f47ca)
    assert str(raised.value) == (
        "Query limit exceeded: find() on users returned more than 2 records, but limit is 2. This usually indicates a missing WHERE "
        "clause or an N+1 query pattern. Set a higher limit or use pagination."
    )
    uncapped = _opts(guard={"limit": 3, "model": "users", "relation": ""})
    assert len(with_leaf_transport(driver, "sqlite", lambda: execute_sql("SELECT id FROM users", [], "", "", 0, 0, uncapped))) == 3


# @verifies TX-9-1
def test_run_sql_writes_outside_a_transaction_and_returns_the_number_of_rows():
    driver = _driver()
    assert with_leaf_transport(driver, "sqlite", lambda: run_sql("UPDATE users SET age = age + ?", [10], None)) == 3
    assert [r[0] for r in driver.conn.execute("SELECT age FROM users ORDER BY id").fetchall()] == [11, 12, 13]
    assert with_leaf_transport(driver, "sqlite", lambda: run_sql("SELECT id FROM users", [], None)) == 3


# @verifies GEN-4, GEN-17
def test_first_one_concat():
    rows = [{"id": 7}, {"id": 8}]
    assert first(rows) is rows[0]
    assert first([]) is None
    assert one(rows) is rows[0]
    with pytest.raises(IndexError):
        one([])
    assert concat([rows]) is rows
    assert concat([]) == []
    assert concat([rows, [], [{"id": 9}]]) == [*rows, {"id": 9}]


# @verifies CRUD-8, GEN-4
def test_batches_cut_runs_then_split_each_in_first_seen_order():
    def split(size):
        return [(run["a"], run["b"]) for run in batches(["a", "b", "c", "d"], [0, 1, 0, 0], size)]

    assert split(2) == [("a", ["a"]), ("b", ["b"]), ("c", ["c", "d"])]
    assert split(0) == [("a", ["a", "c", "d"]), ("b", ["b"])]
    # A negative number splits with its neighbours only.
    assert [run["b"] for run in batches(["a", "b", "c", "d"], [-1, -2, -1, -1], 0)] == [["a"], ["b"], ["c", "d"]]
    assert batches([], [], 2) == []


# @verifies GEN-4-1, COL-7, COL-7-01
def test_now_and_the_three_date_text_forms(monkeypatch):
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", now())
    # The local forms are of the time zone the code runs in: one zone ahead of UTC and one behind it, each with a time
    # whose local date is not its UTC date.
    try:
        for zone, t, utc_date, local_date, local_time in (
            ("Asia/Tokyo", "2026-01-02T23:04:05.678Z", "2026-01-02", "2026-01-03", "2026-01-03 08:04:05.678"),
            ("America/Los_Angeles", "2026-01-02T03:04:05.678Z", "2026-01-02", "2026-01-01", "2026-01-01 19:04:05.678"),
        ):
            monkeypatch.setenv("TZ", zone)
            time.tzset()
            assert date_text(t, "utcDate") == utc_date, zone
            assert date_text(t, "localDate") == local_date, zone
            assert date_text(t, "localTime") == local_time, zone
    finally:
        monkeypatch.undo()
        time.tzset()
    with pytest.raises(ValueError):
        date_text("2026-01-02T23:04:05.678Z", "week")


# @verifies SEC-4
def test_a_conversion_failure_names_the_type():
    value = "MARK-7391"
    with pytest.raises(ValueError, match="expected ISO 8601 text, got a string of another form") as failed:
        date_text(value, "utcDate")
    assert "MARK" not in "".join(traceback.format_exception(failed.type, failed.value, failed.tb))


# @verifies COND-3
def test_page_count_refuses_a_negative_one():
    assert [page_count("LIMIT", 0), page_count("OFFSET", 2**53)] == [0, 2**53]
    for clause in ("LIMIT", "OFFSET"):
        with pytest.raises(ValueError) as failed:
            page_count(clause, -1)
        assert str(failed.value) == f"{clause} must be a non-negative integer (got number)"


# @verifies COND-4
def test_like_text_escapes_and_adds_the_wildcards():
    assert like_text("50%_a\\b", True, False) == "%50\\%\\_a\\\\b"
    assert like_text("x", False, True) == "x%"
    assert like_text("x", False, False) == "x"


# @verifies GEN-12-3, GEN-12-4
def test_json_text_leaves_out_the_fields_named_where_they_are_none():
    def card():
        return {"title": "a", "phone": None, "note": None, "place": {"city": "x", "zip": None}, "on": True}

    assert json_text(card(), "phone,place,place.zip") == '{"title":"a","note":null,"place":{"city":"x"},"on":true}'
    assert json_text([card(), {"place": None}], "place,place.zip,phone,note") == '[{"title":"a","place":{"city":"x"},"on":true},{}]'
    assert json_text({"place": None}, "") == '{"place":null}'
    assert json_text('a "b"', "") == '"a \\"b\\""'


# @verifies SQL-2, COL-3
@pytest.mark.parametrize("make", [lambda v: [1, v], lambda v: [{"id": v}], lambda v: [[1, v]]], ids=["a list", "rows", "tuples"])
def test_an_integer_of_a_list_is_exact_or_fails_on_sqlite(make):
    driver = SqliteDriver(sqlite3.connect(":memory:"))

    def text(v):
        return with_leaf_transport(driver, "sqlite", lambda: dicts(execute_sql(sql="SELECT group_concat(value) AS a FROM json_each(?)", params=[make(v)])))[0]["a"]

    for v in (2**63 - 1, -(2**63)):
        assert str(v) in text(v)
    # A text is no integer, whatever is written in it: also a JSON of the application's own, with spaces before its integers.
    for v in ("1234567890123456789012", '[1, 1234567890123456789012]', '{"id": 1234567890123456789012}', '{"id":1234567890123456789012}'):
        assert "1234567890123456789012" in text(v)
    for v in (2**63, -(2**63) - 1, 10**30):
        with pytest.raises(OverflowError):
            text(v)


# @verifies SQL-2
@pytest.mark.parametrize("sql", ["SELECT id FROM t WHERE s = ?", "SELECT id FROM t WHERE s <> ?", "SELECT id FROM t WHERE s <> '?' AND s <> ?"])
def test_a_list_is_a_json_text_only_where_the_statement_reads_a_list(sql):
    connection = sqlite3.connect(":memory:")
    connection.executescript("""CREATE TABLE t (id INTEGER, s TEXT); INSERT INTO t VALUES (1, 'b'), (2, '["b"]')""")

    def found(text, params):
        return [row["id"] for row in with_leaf_transport(SqliteDriver(connection), "sqlite", lambda: dicts(execute_sql(sql=text, params=params)))]

    with pytest.raises(sqlite3.Error):
        found(sql, [["b"]])
    assert found("SELECT id FROM t WHERE s <> ? AND s IN (SELECT +value FROM json_each(?))", ["x", ["b"]]) == [1]


# @verifies COL-4-02
@pytest.mark.parametrize("text", ["0", "-1", "+1.50", "1.", ".5", "1e3", "-1.5E-7", "123456789012345678901234567890.5"])
def test_numeral_leaves_a_text_that_writes_a_number_as_it_is(text):
    assert numeral(text) == text


# @verifies COL-4-02
@pytest.mark.parametrize("text", ["", " 1", "1 ", "1\n", "a", ".", "-", "e3", "1e", "1e+", "1.2.3", "1,5", "+-1", "0x10", "NaN", "Infinity", "١"])
def test_numeral_fails_a_text_that_writes_no_number(text):
    with pytest.raises(ValueError, match="expected a text that writes a number"):
        numeral(text)
