"""The types of a row that was read: of what it relates to, of its key and of a computed column."""

from __future__ import annotations

from typing import get_type_hints

import pytest

from test_conformance_corpus import runner


# @verifies FR-010-02
@pytest.mark.parametrize("db", ["sqlite", "postgres", "mysql"])
def test_a_relation_a_key_and_a_computed_column_have_an_ordinary_type(db):
    m = runner._load_generated(db)
    for relation, want in ((m.ConfPost.author, m.ConfUser | None), (m.ConfPost.tags, list[m.ConfTag])):
        assert get_type_hints(relation.fget)["return"] == want, relation.fget.__qualname__
    for row, field, want in (
        (m.ConfPost, "id", int),
        (m.ConfPostPkeyResult, "values", list[list[int]]),
        (m.ConfAuthorReport, "total", int),
        (m.ConfAuthorReport, "author", str),
        (m.ConfMessageBounds, "first_at", int | None),
    ):
        assert get_type_hints(row)[field] == want, f"{row.__name__}.{field}"
