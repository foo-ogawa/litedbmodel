"""The runaway guard (#74 / #99, python port): a relation batch over its hard limit fails LOUD."""

from __future__ import annotations

import pytest

from litedbmodel_runtime import LimitExceededError


# @verifies LIMIT-1
def test_check_raises_over_the_cap_only():
    assert LimitExceededError.check(5, 5, "relation", "m", "r") is None
    with pytest.raises(LimitExceededError) as ei:
        LimitExceededError.check(2, 7, "relation", "benchmark_posts", "posts")
    e = ei.value
    assert e.context == "relation" and e.count == 7 and e.relation == "posts"
    assert "relation 'posts' on benchmark_posts returned 7 records" in str(e)  # relation reports the count of the rows read


# @verifies LIMIT-1, GEN-10-01
def test_relation_guard_trips_on_the_raw_child_rows():
    """The RELATION runaway guard (#160) inside the ``executeSQL`` leaf, over a real sqlite.

    The python leg of "the same behaviour in all five languages" — the twin of the rust
    ``relation_guard_trips_on_the_raw_child_rows_sqlite``, the go ``TestExecuteSQL_RelationGuardOnRawChildRows``
    and the TS conformance guard vectors. Over the cap ⇒ the transport RAISES with the relation-context
    fields and the count of the rows read, before the rows are handed on; within the cap ⇒ the rows come back;
    NO ``guard`` port ⇒ never checked (the byte-unchanged uncapped path).
    """
    import sqlite3

    from litedbmodel_runtime.driver import SqliteDriver
    from litedbmodel_runtime.leaves import execute_sql, with_leaf_transport

    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)")
    conn.executemany("INSERT INTO t (id, v) VALUES (?, ?)", [(1, "a"), (2, "b"), (3, "c")])
    driver = SqliteDriver(conn)

    def read(guard):
        # The cap is the ``guard`` FIELD of the control record; an UNCAPPED read carries no record at
        # all (the emitter omits the port entirely on a bounded, uncapped statement).
        ports = {"sql": "SELECT id, v FROM t ORDER BY id", "params": []}
        if guard is not None:
            ports["opts"] = {"db": None, "parts": None, "guard": guard, "cast": None}
        return with_leaf_transport(driver, "sqlite", lambda: execute_sql(**ports))

    cap = lambda limit: {"limit": limit, "model": "t", "relation": "things"}  # noqa: E731

    # 3 rows > cap 2 ⇒ raises before the rows are handed on — a LimitExceededError, the typed litedbmodel
    # policy error, not the SqlFailure a driver failure raises.
    with pytest.raises(LimitExceededError) as ei:
        read(cap(2))
    e = ei.value
    assert e.limit == 2 and e.count == 3 and e.context == "relation"
    assert e.model == "t" and e.relation == "things"
    assert "relation 'things' on t returned 3 records, but limit is 2" in str(e)

    # 3 rows <= cap 3 ⇒ the rows come back untouched; no guard port at all ⇒ never checked.
    assert len(read(cap(3))) == 3
    assert len(read(None)) == 3


# README.md@a93f47ca line 948 (LimitExceededError) and line 978 ("LIMIT N+1"): the relation has a hardLimit of 2, so 3 of the
# 5 rows are read. ``count`` is the rows read.
# @verifies LIMIT-1-01, FR-031-01
def test_a_read_over_its_limit_fails_and_reads_no_more_than_one_row_over_sqlite():
    from conformance import behaviors_sqlite as behaviors
    from litedbmodel_runtime import SqliteDriver, with_leaf_transport

    driver = SqliteDriver.in_memory(
        [
            "CREATE TABLE conf_users (id INTEGER PRIMARY KEY, name TEXT, post_count INTEGER)",
            "INSERT INTO conf_users VALUES (7, 'Ann', 5)",
            "CREATE TABLE conf_posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT, status TEXT, created_at TEXT)",
            "INSERT INTO conf_posts VALUES (1, 7, 'a', NULL, ''), (2, 7, 'b', NULL, ''), (3, 7, 'c', NULL, ''), (4, 7, 'd', NULL, ''), (5, 7, 'e', NULL, '')",
        ]
    )
    with pytest.raises(behaviors.BehaviorError) as raised:
        with_leaf_transport(driver, "sqlite", behaviors.users_with_capped_posts)
    over = raised.value.__cause__
    assert isinstance(over, LimitExceededError)
    assert (over.limit, over.count) == (2, 3)
