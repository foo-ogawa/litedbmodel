"""The ``executeSQL`` leaf on live PostgreSQL (:5433) with a list that has no values.

Gated behind LITEDBMODEL_LIVEDB=1 (the shared live-DB gate, ``livedb-gates.env``).
"""

from __future__ import annotations

import os

import pytest

from litedbmodel_runtime import PostgresDriver
from litedbmodel_runtime.leaves import execute_sql, tuples, with_leaf_transport

from leaf_rows import dicts

pytestmark = pytest.mark.skipif(os.environ.get("LITEDBMODEL_LIVEDB") != "1", reason="set LITEDBMODEL_LIVEDB=1 + docker up")


def _on_pg(fn):
    driver = PostgresDriver.connect(
        host=os.environ.get("TEST_DB_HOST", "localhost"),
        port=int(os.environ.get("TEST_DB_PORT", "5433")),
        user=os.environ.get("TEST_DB_USER", "testuser"),
        password=os.environ.get("TEST_DB_PASSWORD", "testpass"),
        dbname=os.environ.get("TEST_DB_NAME", "testdb"),
    )
    try:
        return with_leaf_transport(driver, "postgres", fn)
    finally:
        driver.close()


# @verifies SQL-2, REL-1-1
def test_a_composite_key_relation_with_no_key_is_empty():
    sql = (
        "SELECT k.key0 AS tenant_id, k.key1 AS id FROM (SELECT (_t->>0)::int AS key0, (_t->>1)::int AS key1 "
        "FROM json_array_elements(?::json) AS _t) AS k"
    )
    assert list(_on_pg(lambda: execute_sql(sql, [tuples([])]))) == []


# @verifies COND-10-1, SQL-2
def test_any_of_no_declared_type_takes_an_empty_list_against_an_integer_column():
    sql = "SELECT id FROM (VALUES (1)) AS t (id) WHERE id = ANY(?)"
    assert list(_on_pg(lambda: execute_sql(sql, [[]]))) == []


# README.md@a93f47ca lines 664-666: the functions called in place of the JSONB operators with a question mark
# @verifies SQL-1-1
@pytest.mark.parametrize(
    "where,keys,ids",
    [
        ("jsonb_exists(doc, ?)", ["a"], [1]),
        ("jsonb_exists_any(doc, ARRAY[?, ?])", ["a", "c"], [1, 3]),
        ("jsonb_exists_all(doc, ARRAY[?, ?])", ["a", "b"], [1]),
    ],
)
def test_the_functions_of_the_jsonb_operators_with_a_question_mark_run(where, keys, ids):
    docs = """(VALUES (1, '{"a": 1, "b": 2}'::jsonb), (2, '{"b": 1}'::jsonb), (3, '{"c": 1}'::jsonb)) AS t (id, doc)"""
    rows = _on_pg(lambda: execute_sql(f"SELECT id FROM {docs} WHERE {where} ORDER BY id", keys))
    assert [r["id"] for r in dicts(rows)] == ids
