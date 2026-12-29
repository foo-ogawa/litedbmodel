"""A row is read by column name: a table's column order, and a column the declared row does not have, change
nothing. Runs the generated hand-written ``SELECT *`` reads (``conformance/select-star.ts``); a row is an instance
of the declared class."""

from __future__ import annotations

import pytest

import litedbmodel_runtime
from conformance import behaviors_select_star as select_star
from conformance import behaviors_sqlite as behaviors
from litedbmodel_runtime import SqliteDriver, create_middleware, use, with_leaf_transport, with_middleware_scope
from litedbmodel_runtime._rows import WireRows


# @verifies GEN-14-01, GEN-12-01
def test_select_star_reads_rows_by_column_name():
    driver = SqliteDriver.in_memory(
        [
            "CREATE TABLE accounts_reversed (name TEXT, email TEXT, id INTEGER)",
            "INSERT INTO accounts_reversed VALUES ('n1', 'e1', 1), (NULL, 'e2', 2)",
            "CREATE TABLE accounts_extra (id INTEGER, email TEXT, name TEXT, note TEXT)",
            "INSERT INTO accounts_extra VALUES (1, 'e1', 'n1', 'x'), (2, 'e2', NULL, 'y')",
            "CREATE TABLE flags (id INTEGER, active BOOLEAN, price DECIMAL(12,2))",
            "INSERT INTO flags VALUES (1, 1, 500), (2, 0, 0.1), (3, NULL, 0.0000001), (4, 1, 1234567890.12), (5, 0, NULL)",
        ]
    )
    want = [select_star.Account(id=1, email="e1", name="n1"), select_star.Account(id=2, email="e2", name=None)]
    assert with_leaf_transport(driver, "sqlite", select_star.reversed) == want
    assert with_leaf_transport(driver, "sqlite", select_star.extra) == want
    # ``cast``: a BOOLEAN and a DECIMAL column read as declared — also from the dicts a middleware hands on.
    flags = [
        select_star.Flag(id=1, active=True, price="500"),
        select_star.Flag(id=2, active=False, price="0.1"),
        select_star.Flag(id=3, active=None, price="0.0000001"),
        select_star.Flag(id=4, active=True, price="1234567890.12"),
        select_star.Flag(id=5, active=False, price=None),
    ]
    assert with_leaf_transport(driver, "sqlite", select_star.declared) == flags

    def observed():
        use(create_middleware(execute=lambda _state, nxt, sql, params: nxt(sql, params)))
        return with_leaf_transport(driver, "sqlite", select_star.declared)

    assert with_middleware_scope(observed) == flags


# @verifies FR-010-01
def test_a_find_and_its_relation_return_instances_of_the_declared_classes_sqlite():
    driver = SqliteDriver.in_memory(
        [
            "CREATE TABLE conf_users (id INTEGER PRIMARY KEY, name TEXT, post_count INTEGER)",
            "INSERT INTO conf_users VALUES (7, 'Ann', 1)",
            "CREATE TABLE conf_posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT, status TEXT, created_at TEXT)",
            "INSERT INTO conf_posts VALUES (3, 7, 'first', NULL, '2026-02-01')",
        ]
    )
    # the models and their columns: ConfPostModel / ConfUserModel of conformance/declarations.ts
    [post] = with_leaf_transport(driver, "sqlite", lambda: behaviors.posts(7))
    assert type(post) is behaviors.ConfPost
    assert (post.id, post.author_id, post.title, post.status, post.created_at) == (3, 7, "first", None, "2026-02-01")
    [loaded] = with_leaf_transport(driver, "sqlite", behaviors.posts_with_author)
    assert type(loaded) is behaviors.ConfPost
    assert type(loaded.author) is behaviors.ConfUser
    assert (loaded.id, loaded.author.id, loaded.author.name, loaded.author.post_count) == (3, 7, "Ann", 1)


# @verifies API-1
def test_the_public_names_of_the_runtime_hold_no_generic_value_type():
    # the generic rows a statement gives (litedbmodel_runtime._rows), under any name
    assert [n for n in litedbmodel_runtime.__all__ if getattr(litedbmodel_runtime, n) is WireRows] == []


# CHANGELOG.md@a93f47ca lines 505-507: a value of another type than the declared one is the failure TYPE_MISMATCH. ``id`` is
# declared an integer, and the row holds a text
# @verifies COL-8-1
def test_a_value_of_another_type_is_a_type_mismatch():
    driver = SqliteDriver.in_memory(
        [
            "CREATE TABLE conf_posts (id, author_id INTEGER, title TEXT, status TEXT, created_at TEXT)",
            "INSERT INTO conf_posts VALUES ('abc', 7, 'first', NULL, '2026-02-01')",
        ]
    )
    with pytest.raises(behaviors.BehaviorError) as raised:
        with_leaf_transport(driver, "sqlite", lambda: behaviors.posts(7))
    assert (raised.value.code, raised.value.detail["field"]) == ("TYPE_MISMATCH", "id")
