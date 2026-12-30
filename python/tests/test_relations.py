"""The relations read when they are used (``related``), by rows written by hand as the generated ones are."""

import copy
import pickle
import sqlite3
import threading
import time
from dataclasses import asdict, dataclass

import pytest

from litedbmodel_runtime import SqliteDriver, transaction, with_leaf_transport
from litedbmodel_runtime.exec_context import context_for_driver
from litedbmodel_runtime.leaves import loaded_many_keyed, loaded_one_keyed, query, query_rows, related, run_sql, tuples
from litedbmodel_runtime.middleware import create_middleware, use, with_middleware_scope
from litedbmodel_runtime.relations import RowGroup

USERS = {"model": "User", "columns": [["id", "int"], ["name", "string"]]}
POSTS = {"model": "Post", "columns": [["id", "int"], ["user_id", {"nullable": "int", "optional": False}], ["title", "string"]]}
COMMENTS = {"model": "Comment", "columns": [["id", "int"], ["post_id", "int"]]}


@dataclass(slots=True, kw_only=True)
class User(RowGroup):
    _relation_keys = ("id",)
    id: int
    name: str = ""

    @property
    def posts(self):
        return related(self, "posts", ("id",), self.id, posts_of, lambda p: p.user_id)


@dataclass(slots=True, kw_only=True)
class Post(RowGroup):
    _relation_keys = ("id", "user_id", "title")
    id: int
    user_id: int | None = None
    title: str = ""

    @property
    def comments(self):
        return related(self, "comments", ("id",), self.id, comments_of, lambda c: c.post_id)


@dataclass(slots=True, kw_only=True)
class Comment:
    id: int
    post_id: int


def _of(cls, *names):
    return lambda rows, pos: [cls(**{n: row[i] for n, i in zip(names, pos)}) for row in rows]


def users():
    return query_rows("SELECT id, name FROM rel_users ORDER BY id", [], "", "", 0, 0, None, USERS, _of(User, "id", "name"))


def posts_of(keys):
    return query_rows("SELECT id, user_id, title FROM rel_posts WHERE user_id IN (SELECT value FROM json_each(?)) ORDER BY id", [keys], "", "", 0, 0, None, POSTS, _of(Post, "id", "user_id", "title"))


def comments_of(keys):
    return query("SELECT id, post_id FROM rel_comments WHERE post_id IN (SELECT value FROM json_each(?)) ORDER BY id", [keys], "", "", 0, 0, None, COMMENTS, _of(Comment, "id", "post_id"))


@pytest.fixture
def db(tmp_path):
    d = SqliteDriver(sqlite3.connect(tmp_path / "rel.db", check_same_thread=False, isolation_level=None))
    d.conn.executescript(";".join([
        "CREATE TABLE rel_users (id INTEGER PRIMARY KEY, name TEXT)",
        "CREATE TABLE rel_posts (id INTEGER PRIMARY KEY, user_id INTEGER, title TEXT)",
        "CREATE TABLE rel_comments (id INTEGER PRIMARY KEY, post_id INTEGER)",
        "INSERT INTO rel_users VALUES (1, 'a'), (2, 'b'), (3, 'c')",
        "INSERT INTO rel_posts VALUES (10, 1, 'x'), (11, 1, 'y'), (12, 2, 'z'), (13, NULL, 'n')",
        "INSERT INTO rel_comments VALUES (100, 10), (101, 12), (102, 12)",
    ]))
    return d


def on(db, body):
    """What ``body`` gives, with ``sent()``: the statements since it was last called."""
    log = []

    def sent():
        got, log[:] = log[:], []
        return got

    def scoped():
        use(create_middleware(execute=lambda _state, proceed, sql, params: (log.append(sql), proceed(sql, params))[1]))
        return with_leaf_transport(db, "sqlite", lambda: body(sent))

    return with_middleware_scope(scoped)


# @verifies FR-030-02, FR-030-03, FR-001-02, FR-004-03, FR-030-04, REL-8-01
def test_a_relation_is_read_when_it_is_used_for_all_the_rows_read_together_sqlite(db):
    def body(sent):
        rows = users()
        assert len(sent()) == 1  # a relation not used is not read
        rows.reverse()  # the rows are the application's
        assert [[p.title for p in u.posts] for u in rows] == [[], ["z"], ["x", "y"]]
        assert len(sent()) == 1
        assert {p.id: len(p.comments) for u in rows for p in u.posts} == {10: 1, 11: 0, 12: 2}
        [only] = sent()
        assert "rel_comments" in only
        rows[0].clear_relations()
        assert [p.title for p in rows[1].posts] == ["z"]
        assert len(sent()) == 1

    on(db, body)


# @verifies REL-8, REL-5
def test_a_row_the_application_made_reads_for_itself_and_a_null_key_sends_nothing(db):
    def body(sent):
        user = User(id=2)
        assert [[p.title for p in user.posts] for _ in range(2)] == [["z"], ["z"]]
        assert len(sent()) == 1
        assert related(user, "none", ("id",), None, posts_of, lambda p: p.user_id) == []
        assert sent() == []

    on(db, body)


# @verifies REL-8
def test_what_the_rows_share_is_no_part_of_their_value(db):
    def body(sent):
        one, other = users()[0], User(id=1, name="a")
        assert one.posts and one == other and repr(one) == repr(other) and asdict(one) == {"id": 1, "name": "a"}
        assert sent() and copy.copy(one).posts and sent() == []  # a copy has the relations of the row

    on(db, body)


# A copy of its own has the columns, and reads its relations itself.
# @verifies REL-8
@pytest.mark.parametrize("copied", [copy.deepcopy, lambda rows: pickle.loads(pickle.dumps(rows))])
def test_rows_are_copied_with_what_they_share_sqlite(db, copied):
    def body(sent):
        rows = users()
        assert rows[0].posts and sent()
        others = copied(rows)
        assert others == rows and sent() == []
        assert [[p.title for p in u.posts] for u in others] == [["x", "y"], ["z"], []]
        assert len(sent()) == 1

    on(db, body)


# @verifies REL-8
def test_a_relation_a_method_read_sends_nothing(db):
    def body(sent):
        rows = users()
        posts = posts_of([u.id for u in rows])
        assert loaded_many_keyed(rows, "posts", posts, [p.user_id for p in posts], [u.id for u in rows]) is rows
        sent()
        assert [[p.title for p in u.posts] for u in rows] == [["x", "y"], ["z"], []]
        assert sent() == []
        # A key the method did not read for is read for.
        one = query_rows("SELECT id, name FROM rel_users WHERE id = 1", [], "", "", 0, 0, None, USERS, _of(User, "id", "name"))[0]
        loaded_one_keyed(one, "posts", posts_of([1]), 1)
        sent()
        assert [p.title for p in one.posts] == ["x", "y"] and sent() == []
        one.id = 2
        assert [p.title for p in one.posts] == ["z"] and len(sent()) == 1
        pair = users()[:2]
        loaded_many_keyed(pair, "posts", posts_of([1, 2]), [1, 1, 2], [1, 2])
        sent()
        pair[1].id = 3
        assert pair[1].posts == [] and len(sent()) == 1
        # The other rows read with one row that a method read for are read for.
        three = users()
        loaded_one_keyed(three[0], "posts", posts_of([1]), 1)
        sent()
        assert [p.title for p in three[1].posts] == ["z"] and len(sent()) == 1

    on(db, body)


# A row saved alone takes the keys of the rows read with it, not their other values.
# @verifies REL-8
def test_a_pickled_row_has_the_keys_and_no_other_values_of_the_rows_read_with_it_sqlite(db):
    def body(sent):
        first = users()[0]
        data = pickle.dumps(first)
        again = pickle.loads(data)
        assert again._group.values == [[1], [2], [3]]
        sent()
        assert [p.title for p in again.posts] == ["x", "y"] and len(sent()) == 1
        assert [p.title for p in copy.deepcopy(first).posts] == ["x", "y"]

    on(db, body)


# The rows are the application's: it may take them out of the list, or empty it, and each still has its own rows.
# @verifies REL-8
def test_the_rows_taken_out_of_the_list_read_with_the_others_sqlite(db):
    def body(sent):
        rows = users()
        kept = list(rows)
        rows.clear()
        sent()
        assert [[p.title for p in u.posts] for u in kept] == [["x", "y"], ["z"], []]
        assert len(sent()) == 1

    on(db, body)


# @verifies FR-004-01, REL-6-01, REL-6, FR-004-04
def test_a_relation_used_at_the_same_time_is_read_once_and_a_failure_is_not_kept_sqlite():
    row, reads, start = User(id=1), [], threading.Event()
    fails = [True]

    def read(keys):
        reads.append(keys)
        start.wait(5)
        if fails[0]:
            raise ValueError("no")
        return [Post(id=10, user_id=1)]

    def use_it(got):
        try:
            got.append(related(row, "posts", ("id",), 1, read, lambda p: p.user_id))
        except ValueError as failure:
            got.append(str(failure))

    row._group = None
    first = User(id=1)
    related(first, "warm", ("id",), 1, lambda keys: [], lambda p: None)
    row._group = first._group  # the group is there, as in the rows of one read
    for want in ("no", [Post(id=10, user_id=1)]):
        got = []
        start.clear()
        threads = [threading.Thread(target=use_it, args=(got,)) for _ in range(8)]
        for t in threads:
            t.start()
        time.sleep(0.05)
        start.set()
        for t in threads:
            t.join(5)
        assert got == [want] * 8 and len(reads) == 1
        reads.clear()
        fails[0] = False


# A read outside a transaction waits for the connection the transaction holds, so one in the transaction does not wait for it.
# @verifies REL-6
def test_a_relation_used_in_a_transaction_does_not_wait_for_one_outside(db):
    row, outside, release = User(id=1), threading.Event(), threading.Event()
    related(row, "warm", ("id",), 1, lambda keys: [], lambda p: None)

    def slow(keys):
        outside.set()
        assert release.wait(5)
        return []

    waiting = threading.Thread(target=lambda: related(row, "posts", ("id",), 1, slow, lambda p: p.user_id))
    waiting.start()
    assert outside.wait(5)
    try:
        ctx = context_for_driver(db)
        got = with_leaf_transport(ctx, "sqlite", lambda: transaction(ctx, lambda: [p.title for p in row.posts], None, "sqlite"))
    finally:
        release.set()
        waiting.join(5)
    assert got == ["x", "y"]


@dataclass(slots=True, kw_only=True, frozen=True)
class Pair:
    a: int
    b: str


# @verifies REL-8, REL-5
def test_a_relation_of_two_columns(db):
    def key(p):
        return None if p.user_id is None else Pair(a=p.user_id, b=p.title)

    def read(keys):
        return query("SELECT id, user_id, title FROM rel_posts WHERE (user_id, title) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)) ORDER BY id", [tuples(keys)], "", "", 0, 0, None, POSTS, _of(Post, "id", "user_id", "title"))

    def body(sent):
        posts = query_rows("SELECT id, user_id, title FROM rel_posts ORDER BY id", [], "", "", 0, 0, None, POSTS, _of(Post, "id", "user_id", "title"))
        sent()
        assert [[c.title for c in related(p, "same", ("user_id", "title"), key(p), read, key)] for p in posts] == [["x"], ["y"], ["z"], []]
        assert len(sent()) == 1

    on(db, body)


# What was read stays, as the rows do, until clear_relations.
# @verifies REL-7
def test_a_relation_read_in_a_transaction_stays_after_its_rollback(db):
    def body(sent):
        third = users()[2]

        def inside():
            run_sql("INSERT INTO rel_posts VALUES (14, 3, 'w')", [], None)
            assert [p.title for p in third.posts] == ["w"]
            raise KeyError("undo")

        with pytest.raises(KeyError):
            transaction(context_for_driver(db), inside, None, "sqlite")
        sent()
        assert [p.title for p in third.posts] == ["w"] and sent() == []
        third.clear_relations()
        assert third.posts == [] and len(sent()) == 1

    on(db, body)


# @verifies REL-8
def test_a_relation_used_outside_the_scope_fails_and_is_read_inside(db):
    first = with_leaf_transport(db, "sqlite", users)[0]
    with pytest.raises(Exception, match="with_leaf_transport|set_config"):
        first.posts
    assert with_leaf_transport(db, "sqlite", lambda: [p.title for p in first.posts]) == ["x", "y"]


# @verifies REL-6
def test_one_that_waited_for_a_read_that_was_interrupted_reads_itself():
    row, started, release = User(id=1), threading.Event(), threading.Event()
    related(row, "warm", ("id",), 1, lambda keys: [], lambda p: None)

    def interrupted(keys):
        started.set()
        assert release.wait(5)
        raise KeyboardInterrupt

    def first():
        with pytest.raises(KeyboardInterrupt):
            related(row, "posts", ("id",), 1, interrupted, lambda p: p.user_id)

    got = []
    threads = [threading.Thread(target=first), threading.Thread(target=lambda: got.append(related(row, "posts", ("id",), 1, lambda keys: [Post(id=1, user_id=1, title="x")], lambda p: p.user_id)))]
    threads[0].start()
    assert started.wait(5)
    threads[1].start()
    time.sleep(0.05)
    release.set()
    for thread in threads:
        thread.join(5)
    assert [[p.title for p in posts] for posts in got] == [["x"]]


# @verifies FR-030-05, REL-8
@pytest.mark.parametrize("count", [1, 3])
def test_a_row_whose_key_was_changed_has_the_children_of_its_key_sqlite(db, count):
    def titles(user):
        return [p.title for p in user.posts]

    def body(sent):
        for used in (False, True):
            rows = users()[:count] if count > 1 else query_rows("SELECT id, name FROM rel_users WHERE id = 1", [], "", "", 0, 0, None, USERS, _of(User, "id", "name"))
            if used:
                assert titles(rows[0]) == ["x", "y"]
            rows[0].id = 2
            assert titles(rows[0]) == ["z"]
            db.conn.execute("INSERT INTO rel_posts VALUES (20, 9, 'nine')")
            rows[0].id = 9
            assert titles(rows[0]) == ["nine"]
            sent()
            assert titles(rows[0]) == ["nine"] and sent() == []
            rows[0].id = 1
            # A row read alone and changed before its relation was used was read for the key it had then.
            assert titles(rows[0]) == ["x", "y"] and len(sent()) == (1 if count == 1 and not used else 0)
            db.conn.execute("DELETE FROM rel_posts WHERE id = 20")
        made = User(id=1)
        assert titles(made) == ["x", "y"]
        made.id = 2
        assert titles(made) == ["z"]

    on(db, body)
