"""The method hooks of each kind, on the modules generated for PostgreSQL and MySQL
(``python/conformance/behaviors_<dialect>.py``) over the live-DB corpus schema and seed.

A generated method passes its statement leaf the operation (``"ConfPost.find"``), the word that joins a
condition, where its WHERE ends and how many params come before that. A hook gets ``(model, next, call)``;
``call.where`` puts its condition there (or into the last part of a statement with parts), and PostgreSQL
numbers the placeholders after that. Gated behind LITEDBMODEL_TX_ISOLATION=1 with the dockerized PG:5433 and MySQL:3307 up.
"""

from __future__ import annotations

import os

import pytest

from litedbmodel_runtime import (
    MysqlDriver,
    PostgresDriver,
    context_for_driver,
    create_middleware,
    transaction,
    use,
    with_leaf_transport,
    with_middleware_scope,
)
from litedbmodel_runtime.driver import run_in_connection_scope

from test_conformance_corpus import corpus, runner

pytestmark = pytest.mark.skipif(
    os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1", reason="set LITEDBMODEL_TX_ISOLATION=1 + docker up"
)


@pytest.fixture(scope="module", params=["postgres", "mysql"])
def db(request):
    dialect = request.param
    if dialect == "postgres":
        driver = PostgresDriver.connect(**runner._pg_cfg())
    else:
        driver = MysqlDriver.connect(**runner._mysql_cfg())
    yield dialect, driver, runner._load_generated(dialect)
    driver.close()


def _run(db, call, *hooks):
    """Seed, then run ``call(module)`` in a transaction with ``hooks`` registered: what it returns, and the
    statements it ran (SQL and params as the driver got them)."""
    dialect, driver, module = db
    run_in_connection_scope(lambda: runner._seed(driver, list(corpus["schema"])))
    ctx = context_for_driver(driver)
    log = []

    def body():
        undo = use(create_middleware(execute=lambda st, nxt, sql, params: (log.append((sql, list(params))), nxt(sql, params))[1]))
        try:
            return call(module)
        finally:
            undo()  # before the COMMIT

    def scope():
        for hook in hooks:
            use(hook)
        return with_leaf_transport(ctx, dialect, lambda: transaction(ctx, body, None, dialect))

    return with_middleware_scope(scope), log


def _where(key, sql, *params, model=None):
    """A middleware whose ``key`` hook adds ``sql`` to the operations on ``model`` (every model when ``None``)."""

    def hook(st, name, nxt, call):
        if model is None or name == model:
            call.where(sql, *params)
        return nxt(call)

    return create_middleware(**{key: hook})


def _numbered(dialect, sql):
    """``sql`` with its placeholders as ``dialect`` writes them."""
    if dialect != "postgres":
        return sql
    pieces = sql.split("?")
    return "".join(piece + (f"${i + 1}" if i < len(pieces) - 1 else "") for i, piece in enumerate(pieces))


def _rows(db, sql):
    driver = db[1]
    return run_in_connection_scope(lambda: [tuple(r.values()) for r in driver.prepare(sql).all([])])


# @verifies GEN-13, GEN-13-1
def test_a_condition_is_numbered_between_the_params_of_the_where_and_those_after_it(db):
    # A statement written whole: the condition goes into its text, before LIMIT and OFFSET.
    rows, log = _run(db, lambda m: m.either_page(above=9, status="live", authorId=2, limit=10, offset=0), _where("find", "author_id = ?", 1))
    assert [r.id for r in rows] == [10]
    sql = "SELECT id FROM conf_posts WHERE id > ? AND ((status = ?) OR (author_id = ?)) AND (author_id = ?) ORDER BY id DESC LIMIT ? OFFSET ?"
    assert log == [(_numbered(db[0], sql), [9, "live", 2, 1, 10, 0])]

    # A statement with parts: the condition is an item of its last part, before the params of the tail.
    rows, log = _run(db, lambda m: m.paged_feed(authorId=1, limit=10, offset=0, minId=11), _where("find", "status = ?", "draft"))
    assert [r.id for r in rows] == [11]
    sql = "SELECT id, author_id, title, status FROM conf_posts WHERE author_id = ? AND id >= ? AND (status = ?) ORDER BY id ASC LIMIT ? OFFSET ?"
    assert log == [(_numbered(db[0], sql), [1, 11, "draft", 10, 0])]


# @verifies GEN-13, GEN-13-1
def test_a_find_hook_adds_its_condition_where_the_where_of_the_statement_ends(db):
    dialect = db[0]
    rows, log = _run(db, lambda m: m.page(limit=10, offset=0), _where("find", "author_id = ?", 1))
    assert [r.id for r in rows] == [10, 11]
    assert log == [(_numbered(dialect, "SELECT id, title FROM conf_posts WHERE (author_id = ?) ORDER BY id ASC LIMIT ? OFFSET ?"), [1, 10, 0])]

    rows, log = _run(db, lambda m: m.posts(authorId=1), _where("find", "status = ?", "live"))
    assert [r.id for r in rows] == [10]
    assert log[0][0].startswith(_numbered(dialect, "SELECT * FROM conf_posts WHERE author_id = ? AND (status = ?) ORDER BY"))
    assert log[0][1] == [1, "live"]


# @verifies GEN-13
def test_a_find_hook_adds_its_condition_to_the_last_part_of_a_statement_with_parts(db):
    rows, _ = _run(db, lambda m: m.feed(authorId=1), _where("find", "status = ?", "draft"))
    assert [r.id for r in rows] == [11]
    rows, log = _run(db, lambda m: m.optional_only_feed(), _where("find", "author_id = ?", 2))
    assert [r.id for r in rows] == [12]
    assert log[0][0] == _numbered(db[0], "SELECT id, author_id, status FROM conf_posts WHERE (author_id = ?) ORDER BY id ASC")


# @verifies GEN-13
def test_the_kind_hooks_do_not_fire_on_a_relation_read(db):
    models = []

    def hook(st, name, nxt, call):
        models.append(name)
        call.where("id = ?", 1)
        return nxt(call)

    users, _ = _run(db, lambda m: m.users_with_posts(), create_middleware(find=hook))
    assert models == ["ConfUser"]
    assert [(u.id, [p.id for p in u.posts]) for u in users] == [(1, [10, 11])]


# @verifies GEN-13
def test_an_update_hook_adds_its_condition(db):
    _run(db, lambda m: m.rename_post(title="x", id=10), _where("update", "author_id = ?", 2))
    assert _rows(db, "SELECT title FROM conf_posts WHERE id = 10") == [("a1",)]
    _run(db, lambda m: m.rename_post(title="x", id=10), _where("update", "author_id = ?", 1))
    assert _rows(db, "SELECT title FROM conf_posts WHERE id = 10") == [("x",)]


# @verifies GEN-13
def test_an_update_many_hook_adds_its_condition_next_to_the_default_filter(db):
    def rename(m):
        m.rename_notes(rows=[m.NoteBody(id=1, body="z")])

    _run(db, rename, _where("updateMany", "author_id = ?", 2))
    assert _rows(db, "SELECT body FROM conf_notes WHERE id = 1") == [("n1",)]
    _run(db, rename, _where("updateMany", "author_id = ?", 1))
    assert _rows(db, "SELECT body FROM conf_notes WHERE id = 1") == [("z",)]


# @verifies GEN-13
def test_a_delete_hook_adds_its_condition_to_the_write_and_to_the_keys_it_returns(db):
    keys, _ = _run(db, lambda m: m.remove_posts_by_author_returning(authorId=1).values, _where("delete", "status = ?", "live"))
    assert keys == [[10]]
    assert _rows(db, "SELECT id FROM conf_posts ORDER BY id") == [(11,), (12,)]


# @verifies GEN-13
def test_a_create_hook_sees_the_model_and_the_number_of_rows_written(db):
    seen = []

    def hook(st, name, nxt, call):
        seen.append((name, nxt(call)))
        return seen[-1][1]

    _run(db, lambda m: m.create_post(id=20, authorId=3, title="c1", status="live", createdAt="2026-04-01"), create_middleware(create=hook))
    assert seen == [("ConfPost", 1)]


# @verifies GEN-13
def test_the_execute_hook_does_not_see_the_read_of_the_keys_of_a_write(db):
    keys, log = _run(db, lambda m: m.remove_posts_by_author_returning(authorId=1).values)
    assert keys == [[10], [11]]
    assert [sql.split()[0] for sql, _ in log] == ["DELETE"]
