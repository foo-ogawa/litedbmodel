"""Render-layer placeholder resolution unit test — the leaf transport's `?`→`$N` step.

The dialect placeholder render (``render_placeholders``) is the render-layer step the leaf transport
(``leaves.execute_sql``) applies after the dynamic (SKIP) WHERE is assembled. This pins its
quote-aware edge directly; the byte-for-byte SQL is otherwise pinned by the frozen vector corpus.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from litedbmodel_runtime import dialect_for
from litedbmodel_runtime.driver import _build_mysql_reselect, _dollar_to_pyformat, _qmark_to_pyformat
from litedbmodel_runtime.leaves import render_placeholders, resolve_pg_array_cast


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


@pytest.mark.parametrize("text,rendered", _VECTORS)
def test_placeholder_vectors(text, rendered):
    assert render_placeholders(text, "postgres") == rendered
    assert dialect_for("postgres").finalize_placeholders(text) == rendered
    assert render_placeholders(text, "mysql") == text
    count = text.count("?") - rendered.count("?")
    # The DB-API paramstyle binds the same placeholders: `%` formatting fails on any other count.
    params = tuple(f"${i + 1}" for i in range(count))
    assert _qmark_to_pyformat(text) % params == rendered
    # The MySQL RETURNING recovery binds the same placeholders of the write's WHERE.
    rs = _build_mysql_reselect(f"UPDATE t SET a = '?', b = ? WHERE {text} RETURNING id /*scp:pk=id;ai=*/")
    assert rs.lock_binds == [("param", i + 1) for i in range(count)]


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


@pytest.mark.parametrize(
    "values, expected",
    [
        ([], ""),
        ([1, 3000000000], "::bigint[]"),
        ([5.0, 1.5], "::numeric[]"),
        ([True], "::boolean[]"),
        (["a"], "::text[]"),
    ],
)
def test_a_deferred_array_cast_holds_every_value(values, expected):
    assert resolve_pg_array_cast("x = ANY(?::@@PG_ARRAY_CAST@@)", values) == f"x = ANY(?{expected})"
