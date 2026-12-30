"""What a read gives with every condition left out, and of a NULL, on each database, with the module generated for it, on
the databases of :mod:`test_request_requirements`."""

from __future__ import annotations

import json
import re

import pytest

from litedbmodel_runtime import DBModel, Middleware, create_middleware, use, with_middleware_scope

from test_request_requirements import db  # noqa: F401 (a fixture)


# @verifies FR-013-02
@pytest.mark.no_ambient_scope
def test_a_read_with_every_condition_left_out_has_no_where_and_gives_all_the_rows(db):  # noqa: F811
    sent = []

    def body():
        use(create_middleware(execute=lambda st, nxt, sql, params: (sent.append((sql, list(params))), nxt(sql, params))[1]))
        return [post.id for post in db.m.optional_only_feed(authorId=None, status=None)]

    ids = Middleware.run(lambda: with_middleware_scope(body))
    assert [params for _, params in sent] == [[]]
    assert "WHERE" not in sent[0][0].upper(), sent[0][0]
    every = db.see("SELECT id FROM conf_posts ORDER BY id")
    assert ids == every and len(every) == 3


# @verifies FR-019-02
@pytest.mark.no_ambient_scope
def test_the_failure_of_a_null_in_a_column_that_holds_none_names_the_column(db):  # noqa: F811
    assert db.see("SELECT name FROM conf_names WHERE id = 2") == [None]
    with pytest.raises(Exception) as failure:
        Middleware.run(lambda: db.m.names_of(id=2))
    assert re.search(r"\bname\b", str(failure.value)), failure.value


# @verifies FR-019-03
@pytest.mark.no_ambient_scope
def test_a_null_in_a_column_that_can_hold_one_is_the_null_of_the_language(db):  # noqa: F811
    cursor = db.outside["scp_requirements_py"].cursor()
    cursor.execute("UPDATE conf_users SET name = NULL WHERE id = 1")
    cursor.execute("UPDATE conf_posts SET status = NULL WHERE id = 10")
    user = Middleware.run(lambda: db.m.user_with_posts(id=1))
    assert user.name is None
    first, second = Middleware.run(lambda: db.m.optional_only_feed(authorId=1, status=None))
    assert (first.status, second.status) == (None, "draft")
    [bounds] = Middleware.run(lambda: db.m.message_bounds(since=10**15))
    assert (bounds.n, bounds.first_at, bounds.last_at) == (0, None, None)


# @verifies GEN-14-02
@pytest.mark.no_ambient_scope
def test_a_column_the_table_does_not_have_is_the_null_of_the_language_in_a_row_of_a_relation(db):  # noqa: F811
    posts = Middleware.run(lambda: [post for user in db.m.users_with_model_subtitle() for post in user.modelSubtitlePosts])
    titles = db.see("SELECT title FROM conf_posts ORDER BY id")
    assert len(titles) == 3 and None not in titles
    assert [(post.id, post.title, post.subtitle) for post in posts] == list(zip((10, 11, 12), titles, (None, None, None)))


# A document of every kind of value. A field with no value is not in it, and one that is null is.
PAPER = {
    "title": '水 "a\\b" \'c\'\n🌱', "part": {"name": "", "notes": {}, "sizes": [0.1, -2.5]}, "notes": {}, "tags": [],
    "size": 1234.5678, "serial": "9007199254740993", "shown": True, "closed": False, "mark": None,
}


# @verifies FR-011-02
@pytest.mark.no_ambient_scope
def test_a_document_is_read_as_it_was_written_and_a_null_in_one_is_no_null_of_the_column(db):  # noqa: F811
    m = db.m
    if db.kind == "postgres":  # the type a JSON column has there; the table of the corpus is JSON
        db.outside["scp_requirements_py"].cursor().execute("ALTER TABLE conf_papers ALTER COLUMN doc TYPE JSONB")

    def paper(**over):
        fields = {**PAPER, **over}
        part = fields.pop("part")
        return m.Paper(**{**fields, "notes": m.PaperNotes(**fields["notes"]), "part": m.PaperPart(**{**part, "notes": m.PaperNotes(**part["notes"])})})

    other = {"notes": {"body": "b"}, "tags": ["", "水"], "mark": "m"}
    texts = {7: json.dumps(PAPER), 8: "{}", 9: "[]", 10: "null", 11: '[{"a": [1, null, "null"]}, 9007199254740993]'}

    def body():
        rows = [m.PaperRow(id=2, doc=paper()), m.PaperRow(id=3, doc=None), m.PaperRow(id=4, doc=paper()), m.PaperRow(id=5, doc=None)]
        kept = m.keep_papers(id=1, doc=paper(), rows=rows, changedId=4, changed=paper(**other))
        kept += m.keep_papers(id=6, doc=None, rows=[], changedId=5, changed=paper())[4:]
        for id, text in texts.items():
            kept += m.keep_paper_text(id=id, text=text)
        return {row.id: row.doc for row in kept}

    docs = Middleware.run(lambda: DBModel.transaction(body))
    assert (docs[3], docs[6]) == (None, None)
    changed = {**PAPER, **other}
    written = {1: PAPER, 2: PAPER, 4: changed, 5: PAPER, **{id: json.loads(text) for id, text in texts.items()}}

    def shown(doc):  # as a text, in which True is not 1
        return json.dumps(doc, sort_keys=True)

    read = {id: shown(json.loads(doc)) for id, doc in docs.items() if doc is not None}
    assert read == {id: shown(doc) for id, doc in written.items()}
    assert db.see("SELECT id FROM conf_papers WHERE doc IS NULL ORDER BY id") == [3, 6]
