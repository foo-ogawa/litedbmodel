"""LIVE-DB (PG:5433): a ``CHAR(n)``, an ``ENUM``, a ``VARCHAR`` and a ``TEXT`` column as the keys of relations and of
batches, and as the values of batches (``conformance/text-keys.ts``).

Gated behind LITEDBMODEL_LIVEDB=1 (the shared live-DB gate, ``livedb-gates.env``).
"""

from __future__ import annotations

import os

import pytest

from conformance import behaviors_text_keys as text_keys
from litedbmodel_runtime import PostgresDriver, context_for_driver, transaction
from litedbmodel_runtime.driver import run_in_connection_scope
from litedbmodel_runtime.leaves import with_leaf_transport

pytestmark = pytest.mark.skipif(os.environ.get("LITEDBMODEL_LIVEDB") != "1", reason="set LITEDBMODEL_LIVEDB=1 + docker up")

DROP = ["DROP TABLE IF EXISTS tk_numbers", "DROP TYPE IF EXISTS tk_number", "DROP TABLE IF EXISTS tk_docs", "DROP TABLE IF EXISTS tk_tagged", "DROP TABLE IF EXISTS tk_items", "DROP TABLE IF EXISTS tk_codes", "DROP TYPE IF EXISTS tk_kind"]
SCHEMA = [
    *DROP,
    "CREATE TYPE tk_kind AS ENUM ('new', 'old')",
    "CREATE TYPE tk_number AS ENUM ('7', '8')",
    "CREATE TABLE tk_numbers (id INT PRIMARY KEY, kind tk_number, code CHAR(6), name VARCHAR(40), note TEXT)",
    "INSERT INTO tk_numbers VALUES (1, '7', '7', '7', '7'), (2, '8', '7', '7', '7'), (3, '8', '8', '1e+21', '1.5e+21'), (4, '8', '8', '1e-7', '1.5e-7'), (5, '8', '8', '100000000000000000000', '0.000001'), (6, '8', '8', '0.1', '-0.1'), (7, '8', '8', '1', '0'), (8, '8', '8', '621984972275886.2', '9'), (9, '8', '8', '1.0', '0.0')",
    "CREATE TABLE tk_docs (id BIGINT PRIMARY KEY, doc JSONB)",
    "CREATE TABLE tk_tagged (id INT, tags TEXT[])",
    "INSERT INTO tk_tagged VALUES (1, ARRAY['a', 'b'])",
    "CREATE TABLE tk_codes (code CHAR(6) PRIMARY KEY, kind tk_kind, name VARCHAR(20), note TEXT)",
    "CREATE TABLE tk_items (id INT PRIMARY KEY, code CHAR(6), kind tk_kind, name VARCHAR(20), note TEXT)",
    "INSERT INTO tk_codes VALUES ('AB', 'new', 'a', 'x'), ('CD', 'old', 'b', 'y'), ('ABCDEF', 'new', 'c', 'z')",
    "INSERT INTO tk_items VALUES (1, 'AB', 'new', 'a', 'x'), (2, 'AB', 'old', 'a', 'x'), (3, 'CD', 'old', 'b', 'x'), "
    "(4, 'ABCDEF', 'new', 'c', 'z'), (5, 'ABCDEF', 'new', 'c', 'z')",
]


@pytest.fixture
def driver():
    pg = PostgresDriver.connect(
        host=os.environ.get("TEST_DB_HOST", "localhost"),
        port=int(os.environ.get("TEST_DB_PORT", "5433")),
        user=os.environ.get("TEST_DB_USER", "testuser"),
        password=os.environ.get("TEST_DB_PASSWORD", "testpass"),
        dbname=os.environ.get("TEST_DB_NAME", "testdb"),
    )
    pg.exec_ddl(SCHEMA)
    yield pg
    pg.exec_ddl(DROP)
    pg.close()


# @verifies REL-1, SQL-2, CRUD-7, GEN-12-4
def test_text_columns_are_keys_and_values(driver):
    def on(fn, *args):
        return with_leaf_transport(driver, "postgres", lambda: fn(*args))

    def ids(items):
        return [i.id for i in items]

    codes = on(text_keys.load)
    assert [
        (c.code.rstrip(), ids(c.byCode), ids(c.byKind), ids(c.byBoth), ids(c.byText), ids(c.first), ids(c.firstOfBoth)) for c in codes
    ] == [
        ("AB", [1, 2], [1, 4, 5], [1], [1, 2], [1], [1]),
        ("ABCDEF", [4, 5], [1, 4, 5], [4, 5], [4, 5], [4], [4]),
        ("CD", [3], [2, 3], [3], [], [3], [3]),
    ]
    # An array column declared as a text fails where it is read.
    with pytest.raises(Exception, match=r"tags: expected string, got arr"):
        on(text_keys.tags_as_text)
    assert [ids(c.newItems) for c in on(text_keys.load_new)] == [[1], [4, 5], []]

    ab = codes[0].code
    assert [c.code.rstrip() for c in on(text_keys.by_codes, [ab, "CD"])] == ["AB", "CD"]
    assert on(text_keys.by_codes, []) == []
    assert [c.code.rstrip() for c in on(text_keys.by_kinds, ["new"])] == ["AB", "ABCDEF"]
    assert on(text_keys.by_kinds, []) == []

    def writes():
        text_keys.add([text_keys.NewCode(code="EF", kind="old", name="d", note="w"), text_keys.NewCode(code="GH", kind="new", name="e", note="")])
        text_keys.rename([text_keys.CodeName(code=ab, kind="new", name="A"), text_keys.CodeName(code="CD", kind="new", name="not this")])
        text_keys.set_kinds([text_keys.CodeKind(code=ab, kind="old"), text_keys.CodeKind(code="EF", kind="new")])
        text_keys.add([])
        text_keys.rename([])
        text_keys.set_kinds([])

    ctx = context_for_driver(driver)
    with_leaf_transport(ctx, "postgres", lambda: transaction(ctx, writes, None, "postgres"))
    assert [(c.code.rstrip(), c.kind, c.name, c.note) for c in on(text_keys.by_kinds, ["new", "old"])] == [
        ("AB", "old", "A", "x"),
        ("ABCDEF", "new", "c", "z"),
        ("CD", "old", "b", "y"),
        ("EF", "new", "d", "w"),
        ("GH", "new", "e", ""),
    ]

    # A string argument of a JSON column is written as the text of its document, by a create and by a batch.
    docs = [text_keys.NewDoc(doc='{"a":2}', id=2)]
    with_leaf_transport(ctx, "postgres", lambda: transaction(ctx, lambda: text_keys.add_docs(1, '{"a":1}', docs), None, "postgres"))
    query = "SELECT string_agg(jsonb_typeof(doc) || ':' || (doc->>'a'), ' ' ORDER BY id) AS d FROM tk_docs"
    assert run_in_connection_scope(lambda: driver.prepare(query).all([]))[0]["d"] == "object:1 object:2"


# @verifies RAW-2-02
def test_a_statement_with_numbered_placeholders_takes_its_values_by_number(driver):
    def found(name, note):
        return [c.code.rstrip() for c in with_leaf_transport(driver, "postgres", lambda: text_keys.numbered(name, note))]

    assert found("a", "x") == ["AB"]
    assert found("x", "a") == []
    with_leaf_transport(driver, "postgres", lambda: text_keys.renumber("a", "n"))
    assert found("a", "n") == ["AB"]
    assert found("b", "y") == ["CD"]


# @verifies FR-024-06
def test_a_number_compared_with_a_text_is_sent_as_the_text_javascript_has_of_it(driver):
    def ids(fn, *args):
        return [r.id for r in with_leaf_transport(driver, "postgres", lambda: fn(*args))]

    assert ids(text_keys.numbers_of, 7) == [1]
    fractions = [(1e21, 1.5e21), (1e-7, 1.5e-7), (1e20, 1e-6), (0.1, -0.1), (1.0, 0.0), (621984972275886.25, 9.0)]
    assert [ids(text_keys.fractions_of, name, note) for name, note in fractions] == [[3], [4], [5], [6], [7], [8]]
    assert ids(text_keys.fractions_in, [name for name, _ in fractions]) == [3, 4, 5, 6, 7, 8]
