"""Render-layer placeholder resolution unit test — the leaf transport's `?`→`$N` step.

The dialect placeholder render (``render_placeholders``) is the render-layer step the leaf transport
(``leaves.execute_sql``) applies after the dynamic (SKIP) WHERE is assembled. This pins its
quote-aware edge directly; the byte-for-byte SQL is otherwise pinned by the frozen vector corpus.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from litedbmodel_runtime.driver import _dollar_to_pyformat, _qmark_to_pyformat, write_scales
from litedbmodel_runtime.leaves import render_placeholders


# @verifies SQL-1
def test_placeholder_rewrite_quote_aware():
    # A `?` inside a string literal is NOT a placeholder (mirrors TS renderPlaceholders).
    assert render_placeholders("SELECT '?' AS q WHERE a = ?", "postgres") == "SELECT '?' AS q WHERE a = $1"
    assert render_placeholders("a = ? AND b = ?", "sqlite") == "a = ? AND b = ?"


# One vector per line: the text, a tab, its PostgreSQL render. U+2424 stands for a newline.
_VECTORS = [
    tuple(line.replace("␤", "\n").split("\t"))
    for line in (Path(__file__).resolve().parents[2] / "conformance" / "vectors" / "placeholders.tsv")
    .read_text(encoding="utf-8")
    .split("\n")
    if line
]


# @verifies SQL-1, CRUD-4
@pytest.mark.parametrize("text,rendered", _VECTORS)
def test_placeholder_vectors(text, rendered):
    assert render_placeholders(text, "postgres") == rendered
    assert render_placeholders(text, "mysql") == text
    count = text.count("?") - rendered.count("?")
    # The DB-API paramstyle binds the same placeholders: `%` formatting fails on any other count.
    params = tuple(f"${i + 1}" for i in range(count))
    assert _qmark_to_pyformat(text) % params == rendered


# @verifies SQL-1, SQL-1-2
@pytest.mark.parametrize(
    "rendered,params,bound",
    [
        ("a = '$1' AND b = $1", ("x",), "a = '$1' AND b = x"),
        ("a = $1 AND b = $q$ $2 $q$ AND c = $2 -- $3", ("x", "y"), "a = x AND b = $q$ $2 $q$ AND c = y -- $3"),
        ('"a$1" = $1 AND b$1 = $2 AND c LIKE \'5%\'', ("x", "y"), '"a$1" = x AND b$1 = y AND c LIKE \'5%\''),
    ],
)
def test_numbered_placeholders_are_told_from_text(rendered, params, bound):
    assert _dollar_to_pyformat(rendered) % params == bound


# @verifies SQL-2
def test_decimal_list_scales():
    listed = "SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,s) PATH '$')) jt"
    for values, scale in (
        ('["1","0.50","1e-3"]', 3),
        (f'["1{"0" * 39}.{"0" * 30}","2.5000000000","1E+2"]', 1),
        (f'["0.{"0" * 29}1","5"]', 30),
    ):
        assert write_scales(listed, [values]) == listed.replace("65,s", f"65,{scale}")
    tuples = "JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,s) PATH '$[0]', c1 DECIMAL(65,s) PATH '$[1]')) jt"
    assert "65,1) PATH '$[0]', c1 DECIMAL(65,2)" in write_scales(tuples, ['[[1,"2.25"],["3.5",4]]'])
    named = "JSON_TABLE(?, '$[*]' COLUMNS(k DECIMAL(65,s) PATH '$.k')) v"
    assert "65,1)" in write_scales(named, ['[{"a":"0.123","k":"-7.5"},{"k":8,"a":"x,]"}]'])
