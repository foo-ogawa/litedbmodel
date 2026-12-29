"""What a request, a transaction and a writer do, on each database, with the module generated for it and the configuration of
``DBModel``. The databases are this file's own: a writer, and a reader that never gets its writes."""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import logging
import os
import sqlite3
import threading
import time

import psycopg
import pymysql
import pytest

from litedbmodel_runtime import (
    DBModel,
    Middleware,
    SqlOutsideScopeError,
    WriteInReadOnlyContextError,
    TransactionRolledBackError,
    WriteOutsideTransactionError,
    close_all_pools,
    create_middleware,
    leaves,
    use,
    with_middleware_scope,
)

from litedbmodel_runtime.errors import map_sqlite_error

from conformance import behaviors_select_star as select_star
from leaf_rows import keys_of, nested
from test_conformance_corpus import corpus, runner

WRITER, READER = "scp_requirements_py", "scp_requirements_py_reader"
CONNECT = {
    "postgres": lambda name: psycopg.connect(**{**runner._pg_cfg(), "dbname": name}, autocommit=True),
    "mysql": lambda name: pymysql.connect(
        host=runner._mysql_cfg()["host"], port=runner._mysql_cfg()["port"], database=name, autocommit=True,
        user=os.environ.get("TEST_MYSQL_ROOT_USER", "root"), password=os.environ.get("TEST_MYSQL_ROOT_PASSWORD", "testpass"),
    ),
}
# The failure of a deadlock, given by a statement.
DEADLOCK = {
    "postgres": "DO $$ BEGIN RAISE EXCEPTION 'again' USING ERRCODE = '40P01'; END $$",
    "mysql": "SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO = 1213, MESSAGE_TEXT = 'again'",
}


class Database:
    """The databases of one kind: the configuration of each, the generated module, and the application's own connection."""

    def __init__(self, kind, tmp_path):
        self.kind, self.m, self.tmp = kind, runner._load_generated(kind), tmp_path
        if kind != "sqlite":
            admin = CONNECT[kind](runner._pg_cfg()["dbname"] if kind == "postgres" else None)
            for name in (READER, WRITER):
                suffix = " WITH (FORCE)" if kind == "postgres" else ""
                admin.cursor().execute(f"DROP DATABASE IF EXISTS {name}{suffix}")
                admin.cursor().execute(f"CREATE DATABASE {name}")
            admin.close()
        self.outside = {name: self._open(name) for name in (WRITER, READER)}
        for name, conn in self.outside.items():
            cursor = conn.cursor()
            for statement in corpus["schema"]:
                cursor.execute(statement)
            cursor.execute(f"UPDATE conf_users SET name = '{'writer' if name == WRITER else 'reader'}'")
            cursor.execute(f"UPDATE conf_posts SET title = '{'writer' if name == WRITER else 'reader'}'")

    def _open(self, name):
        if self.kind == "sqlite":
            return sqlite3.connect(self.tmp / f"{name}.db", isolation_level=None, check_same_thread=False)
        return CONNECT[self.kind](name)

    def config(self, name):
        if self.kind == "sqlite":
            return {"driver": "sqlite", "database": str(self.tmp / f"{name}.db")}
        if self.kind == "postgres":
            cfg = runner._pg_cfg()
            return {"driver": "postgres", "host": cfg["host"], "port": cfg["port"], "user": cfg["user"], "password": cfg["password"], "database": name}
        cfg = runner._mysql_cfg()
        return {
            "driver": "mysql", "host": cfg["host"], "port": cfg["port"], "database": name,
            "user": os.environ.get("TEST_MYSQL_ROOT_USER", "root"), "password": os.environ.get("TEST_MYSQL_ROOT_PASSWORD", "testpass"),
        }

    def see(self, sql, name=WRITER):
        """The first column of the rows, as another connection sees them."""
        cursor = self.outside[name].cursor()
        cursor.execute(sql)
        return [row[0] for row in cursor.fetchall()]

    def tags(self):
        return self.see("SELECT id FROM conf_tags WHERE id >= 900 ORDER BY id")


# SQLite has no sessions, no deadlock and no list of the statements it ran.
on_the_servers = pytest.mark.parametrize("db", ["postgres", "mysql"], indirect=True)


@pytest.fixture(params=["sqlite", "postgres", "mysql"])
def db(request, tmp_path):
    if request.param != "sqlite" and os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1":
        pytest.skip("set LITEDBMODEL_TX_ISOLATION=1 + docker up")
    database = Database(request.param, tmp_path)
    DBModel.set_config(database.config(WRITER))
    yield database
    close_all_pools()
    leaves.set_process_binding(None)
    for conn in database.outside.values():
        conn.close()


def _tag(m, id_):
    m.create_tags(rows=[m.TagRow(id=id_, post_id=10, label="new")])


def _undone(work):
    class Undo(Exception):
        pass

    undo = Undo()

    def body():
        work()
        raise undo

    with pytest.raises(Undo) as failure:
        DBModel.transaction(body)
    assert failure.value is undo


def _other_request(work):
    """What ``work`` gives in a request on another thread, while this one goes on."""
    got = []

    def run():
        try:
            got.append(Middleware.run(work))
        except BaseException as failure:
            got.append(failure)

    thread = threading.Thread(target=run)
    thread.start()
    thread.join(20)
    if isinstance(got[0], BaseException):
        raise got[0]
    return got[0]


def _causes(failure):
    """``failure`` and what it was raised from."""
    while failure is not None:
        yield failure
        failure = failure.__cause__


def _breaks(db):
    """End the session the statements of the request run on, from outside."""
    ask, end = ("SELECT pg_backend_pid() AS id", "SELECT pg_terminate_backend({}, 5000)") if db.kind == "postgres" else ("SELECT CONNECTION_ID() AS id", "KILL {}")
    db.outside[WRITER].cursor().execute(end.format(DBModel.execute(ask).rows[0]["id"]))
    time.sleep(0.1)


# @verifies TX-4, FR-040
@pytest.mark.no_ambient_scope
@on_the_servers
def test_a_connection_that_broke_before_the_begin_is_replaced_and_one_that_breaks_later_is_not(db):
    runs = []

    def body():
        _breaks(db)
        DBModel.transaction(lambda: (runs.append(1), _tag(db.m, 900)), retry_on_error=False, retry_limit=1)
        assert (len(runs), db.tags()) == (1, [900])
        with pytest.raises(Exception):
            DBModel.transaction(lambda: (runs.append(1), _tag(db.m, 901), _breaks(db), _tag(db.m, 902)), retry_on_error=False, retry_limit=1)
        assert (len(runs), db.tags()) == (2, [900])

    Middleware.run(body)


# @verifies TX-4, FR-033-03
@pytest.mark.no_ambient_scope
@on_the_servers
def test_a_connection_that_was_given_is_not_replaced_when_it_breaks(db):
    runs = []

    def fails():
        _breaks(db)
        with pytest.raises(Exception):
            DBModel.execute("SELECT 1 AS one")

    def deadlock():
        _breaks(db)
        raise RuntimeError("deadlock detected")

    def on(before, inside):
        conn = DBModel.acquire_connection()
        before()
        with pytest.raises(Exception):
            DBModel.transaction(lambda: (runs.append(1), _tag(db.m, 900), inside(), _tag(db.m, 901)), connection=conn)

    def body():
        on(lambda: _breaks(db), lambda: None)
        on(fails, lambda: None)  # the request has another one by now
        assert len(runs) == 0
        on(lambda: None, lambda: _breaks(db))
        assert len(runs) == 1
        on(lambda: None, deadlock)  # it breaks, and the ROLLBACK shows it
        assert len(runs) == 2

    Middleware.run(body)
    assert db.tags() == []


# @verifies CONF-8, CONF-10
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize("db", ["postgres"], indirect=True)
def test_text_goes_in_utf8_whatever_encoding_the_database_gives_its_clients(db):
    db.outside[WRITER].cursor().execute(f"ALTER DATABASE {WRITER} SET client_encoding = 'LATIN1'")
    DBModel.set_config(db.config(WRITER))  # connections made anew
    text = "日本語é𠮷"
    write = "UPDATE conf_posts SET title = ? WHERE id = 10 RETURNING title"
    assert Middleware.run(lambda: DBModel.transaction(lambda: DBModel.execute(write, [text]).rows)) == [{"title": text}]
    assert db.see("SELECT encode(convert_to(title, 'UTF8'), 'hex') FROM conf_posts WHERE id = 10") == [text.encode().hex()]


# @verifies MDB-1-01, FR-037-01, FR-037-03
@pytest.mark.no_ambient_scope
def test_a_transaction_of_another_database_ends_by_itself(db):
    other = DBModel.create_db_base(db.config(READER), {"connection": "other"})

    def in_other():
        other.transaction(lambda: other.execute("INSERT INTO conf_tags (id, label, post_id) VALUES (901, 'other', 10)"))

    Middleware.run(lambda: _undone(lambda: (_tag(db.m, 900), in_other(), _tag(db.m, 902))))
    assert db.see("SELECT id FROM conf_tags WHERE id >= 900", READER) == [901]
    assert db.tags() == []


# @verifies FR-008-02, FR-008-04, TX-9-01
@pytest.mark.no_ambient_scope
def test_a_write_outside_a_transaction_fails_and_sends_nothing(db):
    m = db.m
    writes = {
        "create": lambda: m.create_post(id=900, authorId=1, title="t", status="live", createdAt="2024-01-01"),
        "createMany": lambda: _tag(m, 900),
        "update": lambda: m.rename_post(title="t", id=10),
        "updateMany": lambda: m.move_tags(rows=[m.TagMove(id=1, label="moved")]),
        "delete": lambda: m.remove_post(id=10),
    }
    sent = []

    def body():
        use(create_middleware(execute=lambda st, nxt, sql, params: (sent.append(sql), nxt(sql, params))[1]))
        for name, write in writes.items():
            with pytest.raises(Exception) as failure:
                write()
            error = failure.value
            while error is not None and not isinstance(error, WriteOutsideTransactionError):
                error = error.__cause__
            assert error is not None and "requires a transaction" in str(failure.value), (name, failure.value)

    Middleware.run(lambda: with_middleware_scope(body))
    assert sent == []


# @verifies FR-008-03
@pytest.mark.no_ambient_scope
def test_a_write_among_the_reads_that_go_to_the_writer_fails_and_sends_nothing(db):
    sent = []

    def body():
        use(create_middleware(execute=lambda st, nxt, sql, params: (sent.append(sql), nxt(sql, params))[1]))
        with pytest.raises(Exception) as failure:
            DBModel.with_writer(lambda: _tag(db.m, 900))
        assert [e for e in _causes(failure.value) if isinstance(e, WriteInReadOnlyContextError)]

    Middleware.run(lambda: with_middleware_scope(body))
    assert (sent, db.tags()) == ([], [])


# @verifies FR-008-01
@pytest.mark.no_ambient_scope
def test_a_write_and_the_reads_of_what_it_wrote_go_to_the_writer_in_the_transaction(db):
    DBModel.set_config(db.config(READER), {"writer_config": db.config(WRITER)})

    def work():
        _tag(db.m, 900)
        user = db.m.user_with_posts(id=1)
        assert (user.name, user.posts[0].title) == ("writer", "writer")
        assert [t.id for t in user.posts[0].tags if t.id >= 900] == [900]

    def body():
        _undone(work)
        assert db.tags() == []  # it was in the transaction
        DBModel.transaction(work)

    Middleware.run(body)
    assert db.tags() == [900]
    assert db.see("SELECT id FROM conf_tags WHERE id >= 900", READER) == []


# @verifies FR-007-03
@pytest.mark.no_ambient_scope
def test_with_rollback_only_the_value_is_given_and_no_write_is_kept(db):
    def work():
        _tag(db.m, 900)
        return [t.id for t in db.m.user_with_posts(id=1).posts[0].tags if t.id >= 900]

    assert Middleware.run(lambda: DBModel.transaction(work, rollback_only=True)) == [900]
    assert db.tags() == []


# @verifies FR-006-01
@pytest.mark.no_ambient_scope
def test_a_request_of_a_web_server_is_a_scope(db):
    from starlette.applications import Starlette
    from starlette.responses import JSONResponse
    from starlette.routing import Route
    from starlette.testclient import TestClient

    def show(_request):
        return JSONResponse(db.m.user_with_posts(id=1).name)

    def write(_request):
        DBModel.transaction(lambda: _tag(db.m, 900))
        return JSONResponse([t.id for t in db.m.user_with_posts(id=1).posts[0].tags if t.id >= 900])

    app = Starlette(routes=[Route("/show", show), Route("/write", write)])
    with TestClient(app) as client:
        assert (client.get("/show").json(), client.get("/write").json()) == ("writer", [900])
    assert db.tags() == [900]


# @verifies FR-006-02
@pytest.mark.no_ambient_scope
def test_sql_outside_a_request_is_an_error_and_a_transaction_is_a_request_of_its_own(db):
    insert = "INSERT INTO conf_tags (id, post_id, label) VALUES (900, 10, 'new')"
    for run in (lambda: db.m.posts(authorId=1), lambda: DBModel.query("SELECT 1 AS one"), lambda: DBModel.execute(insert)):
        with pytest.raises(Exception) as failure:
            run()
        assert [e for e in _causes(failure.value) if isinstance(e, SqlOutsideScopeError)]
    assert db.tags() == []
    DBModel.transaction(lambda: _tag(db.m, 900))
    assert db.tags() == [900]


# @verifies FR-037-01, FR-037-03
@pytest.mark.no_ambient_scope
def test_two_databases_have_connections_and_transactions_of_their_own(db):
    other = DBModel.create_db_base(db.config(READER), {"connection": "other"})
    insert, read = "INSERT INTO conf_tags (id, post_id, label) VALUES (?, 10, 'new')", "SELECT id FROM conf_tags WHERE id >= 900 ORDER BY id"
    session = {"postgres": "SELECT pg_backend_pid() AS s", "mysql": "SELECT CONNECTION_ID() AS s"}.get(db.kind)

    def both():
        return [[row["id"] for row in base.query(read)] for base in (DBModel, other)]

    def body():
        if session is not None:
            assert DBModel.query(session)[0]["s"] != other.query(session)[0]["s"]
        DBModel.transaction(lambda: DBModel.execute(insert, [900]))
        assert both() == [[900], []]
        other.transaction(lambda: other.execute(insert, [901]))
        assert both() == [[900], [901]]

        class Undo(Exception):
            pass

        for base, id_ in ((other, 902), (DBModel, 903)):
            with pytest.raises(Undo):
                base.transaction(lambda: (base.execute(insert, [id_]), (_ for _ in ()).throw(Undo())))
            assert both() == [[900], [901]]

    Middleware.run(body)
    assert (db.tags(), db.see(read, READER)) == ([900], [901])


# @verifies FR-030-08, FR-037-02
@pytest.mark.no_ambient_scope
def test_a_relation_to_a_table_of_another_schema_and_to_one_of_another_database_gives_its_rows(db):
    DBModel.create_db_base(db.config(READER), {"connection": "other"})
    db.outside[READER].cursor().execute("UPDATE conf_items SET id = id + 100")
    if db.kind == "mysql":
        db.outside[WRITER].cursor().execute("DROP DATABASE IF EXISTS scp_other")
    make = {"sqlite": f"ATTACH DATABASE '{db.tmp / 'other.db'}' AS scp_other", "postgres": "CREATE SCHEMA scp_other", "mysql": "CREATE DATABASE scp_other"}[db.kind]
    for statement in (
        make,
        "CREATE TABLE scp_other.conf_badges (id INT PRIMARY KEY, member_id INT NOT NULL, label TEXT)",
        "INSERT INTO scp_other.conf_badges (id, member_id, label) VALUES (1, 1, 'gold'), (2, 2, 'tin'), (3, 1, 'iron')",
    ):
        db.outside[WRITER].cursor().execute(statement)

    def body():
        if db.kind == "sqlite":
            DBModel.execute(make)  # a database is attached to a connection
        return [([b.label for b in member.badges], [i.id for i in member.otherItems]) for member in db.m.members_in(ids=[1, 2])]

    assert Middleware.run(body) == [(["gold", "iron"], [101, 102]), (["tin"], [103, 104])]


# @verifies FR-004-01, FR-004-04, FR-001-02
@pytest.mark.no_ambient_scope
def test_a_relation_that_fails_does_so_for_each_use_that_waited_and_the_next_use_reads_it_again(db):
    sent = []

    def execute(_state, proceed, sql, params):
        if "conf_posts" in sql:
            sent.append(sql)
            time.sleep(0.1)  # the other uses wait by then
        return proceed(sql, params)

    def rename(old, new):
        db.outside[WRITER].cursor().execute(f"ALTER TABLE {old} RENAME TO {new}")

    def used(users):
        """What eight uses at the same time are given."""
        got = [None] * 8

        def use_it(n):
            try:
                got[n] = [post.title for post in users[n % 3].livePosts]
            except Exception as failure:  # noqa: BLE001 - of the driver of each database
                got[n] = "conf_posts" in str(failure)

        threads = [threading.Thread(target=contextvars.copy_context().run, args=(use_it, n)) for n in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(10)
        return got, len(sent)

    def body():
        users = db.m.users_in(ids=[1, 2, 3])
        rename("conf_posts", "conf_posts_away")
        assert used(users) == ([True] * 8, 1)
        rename("conf_posts_away", "conf_posts")
        rows = [["writer"], ["writer"], [], ["writer"], ["writer"], [], ["writer"], ["writer"]]
        assert used(users) == (rows, 2)
        assert used(users) == (rows, 2)

    def scoped():
        use(create_middleware(execute=execute))
        Middleware.run(body)

    with_middleware_scope(scoped)


# @verifies FR-037-02
@pytest.mark.no_ambient_scope
def test_a_relation_to_a_model_of_another_database_gives_its_rows(db):
    DBModel.create_db_base(db.config(READER), {"connection": "other"})
    keys = {
        "sqlite": "IN (SELECT value FROM json_each(?))",
        "postgres": "= ANY(?::bigint[])",
        "mysql": "IN (SELECT j.v FROM JSON_TABLE(?, '$[*]' COLUMNS(v BIGINT PATH '$')) j)",
    }[db.kind]

    def children(of):
        """The posts of the users of the default database, as a generated method reads them: in one statement that names ``of``."""
        users = leaves.execute_sql("SELECT id, name FROM conf_users ORDER BY id", [])
        posts = leaves.execute_sql(
            f"SELECT id, author_id, title FROM conf_posts WHERE author_id {keys} ORDER BY id", [keys_of(users, "id")],
            opts={"db": of, "parts": None, "guard": None, "cast": None},
        )
        return [(user["name"], [post["title"] for post in user["posts"]]) for user in nested(users, posts, "id", "author_id", "posts")]

    def of_each(name):
        return [("writer", [name, name]), ("writer", [name]), ("writer", [])]

    assert Middleware.run(lambda: (children("other"), children(None))) == (of_each("reader"), of_each("writer"))


# @verifies FR-007-01, FR-007-05, FR-007-06, FR-036-03
@pytest.mark.no_ambient_scope
def test_another_connection_sees_the_rows_of_a_transaction_from_its_commit_on(db):
    def body():
        def work():
            _tag(db.m, 900)
            assert [t.id for t in db.m.user_with_posts(id=1).posts[0].tags if t.id >= 900] == [900]
            assert db.tags() == []

        DBModel.transaction(work)
        assert db.tags() == [900]
        assert [t.id for t in db.m.user_with_posts(id=1).posts[0].tags if t.id >= 900] == [900]

    Middleware.run(body)


# @verifies FR-007-02, FR-007-04
@pytest.mark.no_ambient_scope
def test_the_writes_of_an_inner_transaction_go_when_the_outer_one_fails(db):
    def nested():
        _tag(db.m, 900)
        DBModel.transaction(lambda: _tag(db.m, 901))

    def body():
        _undone(nested)
        assert db.tags() == []
        DBModel.transaction(nested)
        assert db.tags() == [900, 901]

    Middleware.run(body)


# @verifies FR-018-01, FR-018-02, FR-036-01, FR-036-02, FR-036-05, FR-008-06
@pytest.mark.no_ambient_scope
def test_once_the_writer_was_used_the_reads_of_the_request_go_to_it(db):
    DBModel.set_config(db.config(READER), {"writer_config": db.config(WRITER)})

    def read():
        user = db.m.user_with_posts(id=1)
        return user.name, user.posts[0].title

    in_transaction = []
    uses = {
        "a transaction": lambda: DBModel.transaction(lambda: in_transaction.append(read())),
        "a read sent to the writer": lambda: DBModel.with_writer(lambda: in_transaction.append(read())),
        "raw SQL that may write": lambda: DBModel.execute("UPDATE conf_posts SET status = 'live' WHERE id = 10"),
    }
    for name, used in uses.items():
        seen = []
        Middleware.run(lambda: (seen.append(read()), used(), seen.append(read())))
        assert seen == [("reader", "reader"), ("writer", "writer")], name
    assert in_transaction == [("writer", "writer")] * 2


# @verifies FR-005-01, FR-005-02
@pytest.mark.no_ambient_scope
@on_the_servers
def test_the_relations_the_transactions_and_the_raw_sql_of_a_request_use_one_connection(db):
    session = "SELECT pg_backend_pid() AS s" if db.kind == "postgres" else "SELECT CONNECTION_ID() AS s"
    sessions = {
        "postgres": f"SELECT pid FROM pg_stat_activity WHERE datname = '{WRITER}' AND pid <> pg_backend_pid()",
        "mysql": f"SELECT id FROM information_schema.processlist WHERE db = '{WRITER}' AND id <> CONNECTION_ID()",
    }[db.kind]

    def body():
        used = []

        def note():
            db.m.user_with_posts(id=1)
            used.append(DBModel.query(session)[0]["s"])

        note()
        DBModel.transaction(lambda: (note(), _tag(db.m, 900)))
        note()
        assert db.see(sessions) == [used[0]]
        assert used == [used[0]] * 3

    Middleware.run(body)


# @verifies FR-032-04, TX-10
@pytest.mark.no_ambient_scope
@on_the_servers
def test_a_deadlock_is_tried_the_times_that_are_set_and_its_failure_is_given(db):
    at = []

    def work():
        at.append(time.monotonic())
        DBModel.execute(DEADLOCK[db.kind])

    with pytest.raises(Exception, match="again"):
        Middleware.run(lambda: DBModel.transaction(work, retry_limit=3, retry_duration=40))
    waits = [b - a for a, b in zip(at, at[1:])]
    assert len(at) == 3 and waits[0] >= 0.04 and waits[1] >= 0.08, waits
    at.clear()
    with pytest.raises(Exception, match="again"):
        Middleware.run(lambda: DBModel.transaction(work, retry_on_error=False))
    assert len(at) == 1


# @verifies FR-022-03
@pytest.mark.no_ambient_scope
def test_the_statement_a_hook_and_the_logger_are_given_is_the_one_the_database_gets(db, monkeypatch):
    ran, connect = [], sqlite3.connect

    def traced(*args, **kw):
        conn = connect(*args, **kw)
        conn.set_trace_callback(ran.append)
        return conn

    if db.kind == "sqlite":
        monkeypatch.setattr(sqlite3, "connect", traced)
    last = {
        "postgres": f"SELECT query FROM pg_stat_activity WHERE datname = '{WRITER}' AND pid <> pg_backend_pid()",
        "mysql": "SELECT h.sql_text FROM performance_schema.events_statements_history h JOIN performance_schema.threads t USING (thread_id)"
        f" WHERE t.processlist_db = '{WRITER}' AND t.processlist_id <> CONNECTION_ID() AND h.sql_text IS NOT NULL",
    }.get(db.kind)
    hooked, logged = [], []

    class Log(logging.Logger):
        def debug(self, message, *args, **_kw):
            logged.append(args)

    DBModel.set_config(db.config(WRITER), {"logger": Log("statements")})

    def body():
        use(create_middleware(execute=lambda st, nxt, sql, params: (hooked.append((sql, list(params))), nxt(sql, params))[1]))
        for call in (lambda: db.m.posts(authorId=1), lambda: db.m.posts_by_ids(ids=[10, 11])):
            call()
            sql, params = hooked[-1]
            assert logged[-1] == (sql, params) and params != []
            if db.kind != "postgres":  # PyMySQL sends the values in the text, and SQLite tells the text with them
                for value in params:
                    sql = sql.replace("?", repr(value), 1)
            assert sql in (ran if db.kind == "sqlite" else db.see(last))

    Middleware.run(lambda: with_middleware_scope(body))


# @verifies RAW-1-01, RAW-2-01, FR-008-05, FR-022-01, TX-9-1
@pytest.mark.no_ambient_scope
def test_sql_written_by_hand_runs_as_a_part_of_the_transaction_it_is_in(db):
    insert, count = "INSERT INTO conf_tags (id, post_id, label) VALUES (?, ?, ?)", "SELECT COUNT(*) AS n FROM conf_tags WHERE id >= ?"

    def body():
        def work():
            assert DBModel.execute(insert, [900, 10, "new"]).row_count == 1
            assert [r["n"] for r in DBModel.query(count, [900])] == [1]
            assert db.tags() == []

        _undone(work)
        assert db.tags() == []
        DBModel.transaction(work)
        assert db.tags() == [900]
        outside = DBModel.execute(insert, [901, 10, "new"])
        assert (outside.rows, outside.row_count) == ([], 1)
        read = DBModel.execute(count, [900])
        assert ([r["n"] for r in read.rows], read.row_count) == ([2], 1)
        assert db.tags() == [900, 901]

    Middleware.run(body)


# @verifies FR-043-03, FR-043-05
@pytest.mark.no_ambient_scope
def test_a_row_read_again_is_as_it_is_now(db):
    outside = db.outside[WRITER].cursor()

    def body():
        for name in ("writer", "changed"):
            outside.execute(f"UPDATE conf_users SET name = '{name}' WHERE id = 1")
            assert db.m.user_with_posts(id=1).name == name
        outside.execute("DELETE FROM conf_users WHERE id = 1")
        assert db.m.user_with_posts(id=1) is None

    Middleware.run(body)


# @verifies FR-043-04
@pytest.mark.no_ambient_scope
def test_a_relation_is_as_it_is_now_when_it_is_read_again(db):
    def body():
        [post] = db.m.posts_by_ids(ids=[10])

        def new():
            return [tag.id for tag in post.tags if tag.id >= 900]

        assert new() == []
        db.outside[WRITER].cursor().execute("INSERT INTO conf_tags (id, post_id, label) VALUES (900, 10, 'new')")
        assert new() == []
        post.clear_relations()
        assert new() == [900]

    Middleware.run(body)


# @verifies FR-006-03, FR-018-03
@pytest.mark.no_ambient_scope
def test_two_requests_at_the_same_time_are_apart(db):
    def tags():
        return [t.id for t in db.m.user_with_posts(id=1).posts[0].tags if t.id >= 900]

    def write():
        _tag(db.m, 900)
        assert _other_request(tags) == []

    Middleware.run(lambda: DBModel.transaction(write))
    assert _other_request(tags) == [900]
    DBModel.set_config(db.config(READER), {"writer_config": db.config(WRITER)})

    def name():
        return db.m.user_with_posts(id=1).name

    def body():
        during = DBModel.transaction(lambda: _other_request(name))
        return during, _other_request(name), name()

    assert Middleware.run(body) == ("reader", "reader", "writer")


# @verifies FR-032-05
@pytest.mark.no_ambient_scope
def test_a_duplicate_key_is_not_tried_again(db):
    tries = []

    def work():
        tries.append(1)
        _tag(db.m, 900)
        DBModel.execute("INSERT INTO conf_tags (id, post_id, label) VALUES (900, 10, 'again')")

    with pytest.raises(Exception, match="(?i)unique|duplicate"):
        Middleware.run(lambda: DBModel.transaction(work))
    assert len(tries) == 1 and db.tags() == []


# @verifies FR-005-03, FR-005-05
@pytest.mark.no_ambient_scope
def test_a_request_takes_the_connections_it_uses_and_gives_them_back(db):
    # With one connection to each database, a request that took one that is not given back fails after a second.
    one = {"max": 1, "timeout": 1}
    DBModel.set_config({**db.config(READER), **one}, {"writer_config": {**db.config(WRITER), **one}})

    def read():
        return db.m.user_with_posts(id=1).name

    class Failure(Exception):
        pass

    def then(use, end):
        use()
        raise end

    for use, name in ((read, "reader"), (lambda: DBModel.transaction(read), "writer")):
        for end in (Failure(), asyncio.CancelledError()):
            with pytest.raises(type(end)):
                Middleware.run(lambda: then(use, end))
            assert _other_request(use) == name
    # The writer is taken by the first request, and the other one does not use it.
    assert Middleware.run(lambda: DBModel.transaction(lambda: _other_request(read))) == "reader"


# @verifies GEN-14-04
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize("run", [lambda read: read(), DBModel.transaction], ids=["outside", "transaction"])
def test_a_generated_read_keeps_each_value_under_its_name_when_the_columns_move(db, run):
    DBModel.set_config({**db.config(WRITER), "max": 1})
    outside = db.outside[WRITER].cursor()
    outside.execute("CREATE TABLE accounts_extra (id INT, email VARCHAR(9), name VARCHAR(9), note VARCHAR(9))")
    outside.execute("INSERT INTO accounts_extra VALUES (1, 'e1', 'n1', 'x')")
    want = [select_star.Account(id=1, email="e1", name="n1")]
    # `email` goes to the end, and the columns after it move to the front; then a column goes first (MySQL), and one goes.
    moves = [["DROP COLUMN email", "ADD COLUMN email VARCHAR(9)"]]
    if db.kind == "mysql":
        moves.append(["ADD COLUMN early VARCHAR(9) DEFAULT 'early' FIRST"])
    moves.append(["DROP COLUMN note"])

    def body():
        assert [run(select_star.extra) for _ in range(8)] == [want] * 8
        for move in moves:
            for change in move:
                outside.execute(f"ALTER TABLE accounts_extra {change}")
            outside.execute("UPDATE accounts_extra SET email = 'e1'")
            assert [run(select_star.extra) for _ in range(3)] == [want] * 3, move

    Middleware.run(body)


# @verifies SQL-4, PERF-1-1
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize("run", [lambda read: read(), DBModel.transaction], ids=["outside", "transaction"])
def test_the_reads_go_on_while_columns_are_added_and_dropped(db, run):
    DBModel.set_config({**db.config(WRITER), "max": 1})
    outside = db.outside[WRITER].cursor()

    def read():
        return [dict(r) for r in DBModel.query("SELECT * FROM conf_users WHERE id = ?", [1])]

    def body():
        first = [read() for _ in range(8)][0][0]
        for change, row in (("ADD COLUMN extra INT", {**first, "extra": None}), ("DROP COLUMN extra", first)):
            outside.execute(f"ALTER TABLE conf_users {change}")
            assert [run(read) for _ in range(3)] == [[row]] * 3

    Middleware.run(body)


# @verifies TX-8, SQL-4
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize("db", ["postgres"], indirect=True)
def test_a_procedure_that_saved_a_part_and_failed_is_not_called_again(db):
    db.outside[WRITER].cursor().execute("CREATE PROCEDURE own_p() LANGUAGE plpgsql AS $$ BEGIN INSERT INTO conf_tags (id, post_id, label) SELECT COALESCE(MAX(id), 899) + 1, 10, 'p' FROM conf_tags WHERE id >= 900; COMMIT; PERFORM * FROM no_such_table; END $$")

    def body():
        for _ in range(3):
            with pytest.raises(Exception, match="no_such_table"):
                DBModel.execute("CALL own_p()")

    Middleware.run(body)
    assert db.tags() == [900, 901, 902]


# @verifies FR-036-04
@pytest.mark.no_ambient_scope
def test_raw_sql_reaches_the_reader_when_it_has_the_form_of_a_read_and_the_writer_when_it_may_write(db):
    DBModel.set_config(db.config(READER), {"writer_config": db.config(WRITER)})
    of = "FROM conf_users WHERE id = 1"
    reads = [f"SELECT name AS n {of}", f"SELECT LOWER(name) AS n {of}", f"WITH u AS (SELECT name {of}) SELECT name AS n FROM u"]
    locks = [] if db.kind == "sqlite" else [f"SELECT name AS n {of} FOR UPDATE", f"SELECT name AS n {of} FOR SHARE"]
    for word, sent in (("reader", reads), ("writer", [*locks, f"DELETE {of} RETURNING name AS n"])):
        for sql in sent:
            assert [row["n"] for row in Middleware.run(lambda sql=sql: DBModel.query(sql))] == [word], sql


# @verifies FR-036-04
@pytest.mark.no_ambient_scope
@on_the_servers
def test_a_select_with_into_reaches_the_writer(db):
    DBModel.set_config(db.config(READER), {"writer_config": db.config(WRITER)})
    into, kept = {
        "postgres": ("SELECT name AS n INTO TEMP own_into FROM conf_users WHERE id = 1", "SELECT n FROM own_into"),
        "mysql": ("SELECT name INTO @own_into FROM conf_users WHERE id = 1", "SELECT @own_into AS n"),
    }[db.kind]
    [row] = Middleware.run(lambda: (DBModel.execute(into), DBModel.query(kept))[1])
    assert row["n"] == "writer"


# @verifies FR-032-01
@pytest.mark.no_ambient_scope
@on_the_servers
def test_a_write_whose_connection_is_lost_is_not_sent_again(db):
    ask, end, sleep = (
        ("SELECT pg_backend_pid() AS id", "SELECT pg_terminate_backend({}, 5000)", "pg_sleep(1)")
        if db.kind == "postgres"
        else ("SELECT CONNECTION_ID() AS id", "KILL {}", "(SELECT SLEEP(1)) AS s")
    )

    def body():
        id_ = DBModel.execute(ask).rows[0]["id"]
        ending = threading.Timer(0.3, lambda: db.outside[WRITER].cursor().execute(end.format(id_)))
        ending.start()
        with pytest.raises(Exception):
            DBModel.execute(f"INSERT INTO conf_tags (id, post_id, label) SELECT 900, 10, 'w' FROM {sleep}")
        ending.join()

    Middleware.run(body)
    assert db.tags() == []  # sent again, it would have been saved


# @verifies FR-010-01
@pytest.mark.no_ambient_scope
def test_a_read_and_its_relations_give_instances_of_the_declared_classes(db):
    def body():
        posts = db.m.posts(1)
        assert posts and {type(post) for post in posts} == {db.m.ConfPost}
        loaded = db.m.posts_with_author()
        assert loaded and {type(post) for post in loaded} == {db.m.ConfPost}
        assert {type(post.author) for post in loaded if post.author is not None} == {db.m.ConfUser}

# @verifies TX-10-4, TX-1, TX-10
@pytest.mark.no_ambient_scope
# Of the two tables MySQL saves before, the second is there already.
@pytest.mark.parametrize(
    ("db", "saves"),
    [(kind, saves) for kind in ("sqlite", "postgres", "mysql") for saves in ("COMMIT", "-- app\nCOMMIT /* go to end */")]
    + [("mysql", "CREATE TABLE own_t (id INT)"), ("mysql", "CREATE TABLE conf_tags (id INT)")],
    indirect=["db"],
)
def test_a_function_that_saved_its_writes_itself_is_not_run_again(db, saves):
    runs = []

    def work():
        runs.append(1)
        _tag(db.m, 900)
        with contextlib.suppress(Exception):
            DBModel.execute(saves)
        raise RuntimeError("deadlock detected")

    with pytest.raises(RuntimeError, match="deadlock detected"):
        Middleware.run(lambda: DBModel.transaction(work, retry_duration=1))
    assert (len(runs), db.tags()) == (1, [900])


# @verifies TX-10-4, TX-13, FR-007-01
# PostgreSQL undoes the whole transaction on the failure of a statement; the others undo the statement alone.
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize(
    ("db", "end"),
    [(kind, end) for kind in ("sqlite", "postgres", "mysql") for end in ("COMMIT", "/* app */ COMMIT", "COMMIT AND CHAIN") if (kind, end) != ("sqlite", "COMMIT AND CHAIN")],
    indirect=["db"],
)
def test_a_failure_handled_before_a_commit_of_its_own_is_told_that_nothing_was_saved(db, end):
    lost = db.kind == "postgres"
    runs = []

    def work():
        runs.append(1)
        _tag(db.m, 900)
        with pytest.raises(Exception):
            _tag(db.m, 900)
        DBModel.execute(end)
        return "value"

    def in_savepoint():
        _tag(db.m, 900)
        DBModel.execute("SAVEPOINT s")
        with pytest.raises(Exception):
            _tag(db.m, 900)
        DBModel.execute("ROLLBACK TO SAVEPOINT s")
        DBModel.execute(end)

    def body():
        with pytest.raises(TransactionRolledBackError) if lost else contextlib.nullcontext():
            assert DBModel.transaction(work) == "value"
        assert (len(runs), db.tags()) == (1, [] if lost else [900])
        DBModel.execute("DELETE FROM conf_tags WHERE id >= 900")
        # A savepoint keeps the transaction
        DBModel.transaction(in_savepoint)
        assert db.tags() == [900]

    Middleware.run(body)


# @verifies FR-043-01, CRUD-9-01
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize("read", [lambda m: m.posts_for_update(10), lambda m: m.posts_by_ids_for_update([10])], ids=["find", "find_by_id"])
def test_a_row_read_with_for_update_is_locked_until_the_transaction_ends(db, read):
    rename = "UPDATE conf_posts SET title = 'other' WHERE id = {}"
    other = db._open(WRITER)
    waiting = threading.Thread(target=lambda: other.cursor().execute(rename.format(10)))

    def body():
        assert [post.title for post in read(db.m)] == ["writer"]
        waiting.start()
        if db.kind != "sqlite":  # which locks the writes to every row
            db.outside[WRITER].cursor().execute(rename.format(12))  # a row that was not read
        waiting.join(0.3)
        assert waiting.is_alive()

    try:
        Middleware.run(lambda: DBModel.transaction(body))
        waiting.join(20)
        assert db.see("SELECT title FROM conf_posts WHERE id = 10") == ["other"]
    finally:
        other.close()


# @verifies FR-043-01, CRUD-9-02
@pytest.mark.no_ambient_scope
@on_the_servers
def test_a_row_read_with_for_share_is_shared_with_another_read_and_a_write_of_it_waits(db):
    other = CONNECT[db.kind](WRITER)
    shared = threading.Event()

    def another():
        cursor = other.cursor()
        cursor.execute("SELECT id FROM conf_posts WHERE id = 10 FOR SHARE")
        cursor.fetchall()
        shared.set()
        cursor.execute("UPDATE conf_posts SET title = 'other' WHERE id = 10")

    waiting = threading.Thread(target=another)

    def body():
        assert [post.title for post in db.m.posts_for_share(10)] == ["writer"]
        waiting.start()
        assert shared.wait(10), "another shared lock waited"
        waiting.join(0.3)
        assert waiting.is_alive()

    try:
        Middleware.run(lambda: DBModel.transaction(body))
        waiting.join(20)
        assert db.see("SELECT title FROM conf_posts WHERE id = 10") == ["other"]
    finally:
        other.close()


# @verifies CRUD-2, CRUD-2-01
@pytest.mark.no_ambient_scope
def test_a_write_returns_nothing_unless_it_is_asked(db):
    def work():
        assert db.m.create_post(id=900, authorId=1, title="t", status="live", createdAt="2024-01-01") is None
        assert db.m.create_tags(rows=[db.m.TagRow(id=900, post_id=900, label="new")]) is None
        assert db.m.rename_post(title="u", id=900) is None
        assert db.m.rename_notes(rows=[db.m.NoteBody(id=999, body="x")]) is None
        assert db.m.remove_post(id=10) is None

    Middleware.run(lambda: DBModel.transaction(work))


# @verifies RAW-2-2
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize("db", ["mysql"], indirect=True)
def test_raw_sql_sets_and_releases_a_savepoint(db):
    def work():
        _tag(db.m, 900)
        DBModel.execute("SAVEPOINT s")
        _tag(db.m, 901)
        DBModel.execute("RELEASE SAVEPOINT s")

    Middleware.run(lambda: DBModel.transaction(work))
    assert db.tags() == [900, 901]


# @verifies CRUD-4-1
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize("db", ["mysql"], indirect=True)
def test_a_middleware_is_given_the_write_mysql_is_sent_without_returning(db):
    sent = []

    def body():
        use(create_middleware(execute=lambda st, nxt, sql, params: (sent.append(sql), nxt(sql, params))[1]))
        _undone(lambda: db.m.remove_posts_by_author_returning(authorId=1))

    Middleware.run(lambda: with_middleware_scope(body))
    writes = [sql for sql in sent if sql.startswith("DELETE")]
    assert len(writes) == 1 and "RETURNING" not in writes[0], sent


# @verifies SEC-2
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize("db", ["mysql"], indirect=True)
def test_a_failure_holds_neither_the_statement_nor_its_values(db):
    with pytest.raises(Exception, match="Unknown column 'nope_column'") as failed:
        Middleware.run(lambda: DBModel.query("SELECT nope_column FROM conf_tags WHERE label = ?", ["a-secret-value"]))
    failure = failed.value
    text = f"{failure!r} {failure} {getattr(failure, '__dict__', {})} {failure.__cause__!r} {failure.__context__!r}"
    assert "a-secret-value" not in text and "conf_tags" not in text, text


# @verifies FR-043-01, CRUD-9-01, TX-14
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize("db", ["sqlite"], indirect=True)
def test_a_lock_is_refused_at_once_in_a_transaction_that_has_read_on_sqlite(db):
    outside = db.outside[WRITER]
    outside.execute("PRAGMA journal_mode = WAL")

    def body():
        db.m.posts(1)
        outside.execute("UPDATE conf_posts SET title = 'other' WHERE id = 10")
        db.m.posts_for_update(10)

    with pytest.raises(Exception) as failure:
        Middleware.run(lambda: DBModel.transaction(body))
    assert map_sqlite_error(failure.value.__cause__).kind == "retryable"


# @verifies TX-10-4, TX-1, TX-13
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize("last", [None, "COMMIT"])
@on_the_servers
def test_a_function_that_saved_a_part_and_handled_a_deadlock_after_it_is_not_run_again(db, last):
    runs = []

    def work():
        runs.append(1)
        _tag(db.m, 900)
        DBModel.execute("COMMIT AND CHAIN")
        _tag(db.m, 901)
        with pytest.raises(Exception, match="again"):
            DBModel.execute(DEADLOCK[db.kind])
        if last is not None:
            DBModel.execute(last)

    with pytest.raises(TransactionRolledBackError):
        Middleware.run(lambda: DBModel.transaction(work, retry_duration=1))
    assert (len(runs), db.tags()) == (1, [900])


# @verifies TX-1, FR-007-01
@pytest.mark.no_ambient_scope
def test_a_rollback_to_a_savepoint_of_its_own_leaves_the_transaction_open(db):
    def work():
        _tag(db.m, 900)
        DBModel.execute("SAVEPOINT s")
        _tag(db.m, 901)
        DBModel.execute("ROLLBACK\nTO SAVEPOINT s")
        _tag(db.m, 902)
        assert db.tags() == []

    Middleware.run(lambda: DBModel.transaction(work))
    assert db.tags() == [900, 902]


# @verifies TX-10-4, TX-9-01, TX-10, FR-008-02
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize(("end", "saved"), [("COMMIT", [900]), ("/* app */ ROLLBACK", [])])
def test_after_an_end_of_its_own_the_function_writes_in_no_transaction_but_the_next_one(db, end, saved):
    def ended():
        _tag(db.m, 900)
        DBModel.execute(end)
        return "value"

    def body():
        for write in (lambda: _tag(db.m, 901), lambda: DBModel.execute("DELETE FROM conf_tags")):
            with pytest.raises(Exception, match="requires a transaction. The function ended its transaction"):
                DBModel.transaction(lambda: (ended(), write()))
            assert db.tags() == saved
            DBModel.execute("DELETE FROM conf_tags WHERE id >= 900")
        read = DBModel.transaction(lambda: (ended(), db.m.user_with_posts(id=1))[1])
        assert [t.id for t in read.posts[0].tags if t.id >= 900] == saved
        DBModel.execute("DELETE FROM conf_tags WHERE id >= 900")
        _undone(lambda: (ended(), DBModel.execute("BEGIN"), _tag(db.m, 901)))
        assert db.tags() == saved
        DBModel.execute("DELETE FROM conf_tags WHERE id >= 900")
        assert DBModel.transaction(ended) == "value"
        assert db.tags() == saved
        DBModel.transaction(lambda: _tag(db.m, 901))
        assert db.tags() == [*saved, 901]

    Middleware.run(body)


# A temporary table is of the connection that made it, and hides the table of its name.
# @verifies FR-005-01, FR-005-02
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize("db", ["sqlite"], indirect=True)
def test_on_sqlite_the_relations_the_transactions_and_the_raw_sql_use_one_connection(db):
    def read():
        tags = [tag.id for tag in db.m.user_with_posts(id=1).posts[0].tags]
        return tags, [row["id"] for row in DBModel.query("SELECT id FROM conf_tags")]

    def body():
        DBModel.execute("CREATE TEMP TABLE conf_tags AS SELECT 950 AS id, 10 AS post_id, 'temp' AS label")
        return read(), DBModel.transaction(read)

    assert Middleware.run(body) == (([950], [950]), ([950], [950]))
    assert db.tags() == []


# @verifies FR-032-03
@pytest.mark.no_ambient_scope
@on_the_servers
def test_a_connection_lost_at_the_commit_is_not_tried_again(db):
    ask, end = ("SELECT pg_backend_pid() AS id", "SELECT pg_terminate_backend({}, 5000)") if db.kind == "postgres" else ("SELECT CONNECTION_ID() AS id", "KILL {}")
    ids = []

    def at_the_commit(_state, following, sql, params):
        if sql == "COMMIT":
            db.outside[WRITER].cursor().execute(end.format(ids[-1]))
        return following(sql, params)

    def work():
        ids.append(DBModel.execute(ask).rows[0]["id"])
        _tag(db.m, 900)

    def body():
        use(create_middleware(execute=at_the_commit))
        with pytest.raises(Exception):
            DBModel.transaction(work, retry_duration=1)

    Middleware.run(body)
    assert len(ids) == 1 and db.tags() == []


# @verifies FR-005-04
@pytest.mark.no_ambient_scope
@on_the_servers
def test_statements_started_together_run_one_after_the_other_and_stay_out_of_a_transaction(db):
    slow = "SELECT pg_sleep(0.3)" if db.kind == "postgres" else "SELECT SLEEP(0.3)"
    ends = []

    def started(work):
        """``work`` on another thread of this request."""
        thread = threading.Thread(target=contextvars.copy_context().run, args=(work,))
        thread.start()
        time.sleep(0.05)
        return thread

    def run(name, sql):
        DBModel.execute(sql)
        ends.append(name)

    def body():
        first = started(lambda: run("slow", slow))
        run("fast", "SELECT 1 AS one")
        first.join()
        beside = "INSERT INTO conf_tags (id, label, post_id) VALUES (901, 'beside', 10)"

        def work():
            _tag(db.m, 900)
            DBModel.execute(slow)

        transaction = started(lambda: _undone(work))
        run("beside", beside)
        transaction.join()

    Middleware.run(body)
    assert ends == ["slow", "fast", "beside"]
    assert db.tags() == [901]


# @verifies SEC-1
@pytest.mark.parametrize("db", ["postgres"], indirect=True)
def test_a_list_in_place_of_one_value_fails_before_a_statement_and_writes_no_row(db):
    def work():
        calls = [
            lambda: db.m.create_tags(rows=[db.m.TagRow(id=[901, 902], post_id=10, label="x")]),
            lambda: db.m.create_tags(rows=[db.m.TagRow(id=901, post_id=10, label=["x", "y"]), db.m.TagRow(id=902, post_id=10, label="z")]),
            lambda: db.m.shift_tags(rows=[db.m.ShiftTagsRows(id=[1, 2], label="x")], by=1),
        ]
        for call in calls:
            with pytest.raises(Exception, match="is no value of a column"):
                DBModel.transaction(call)

    Middleware.run(work)
    assert db.tags() == []


# @verifies TX-10-3, TX-10-03
def test_a_transaction_after_a_begin_of_the_application_is_not_begun_and_that_transaction_stays(db):
    runs = []

    def work():
        runs.append(1)
        _tag(db.m, 901)

    def refused(**options):
        with pytest.raises(Exception, match="within a transaction"):
            DBModel.transaction(work, **options)

    def body():
        DBModel.execute("/* app */ begin")
        DBModel.execute("INSERT INTO conf_tags (id, label, post_id) VALUES (900, 'x', 10)")
        refused()
        assert [row["id"] for row in DBModel.query("SELECT id FROM conf_tags WHERE id >= 900")] == [900]
        DBModel.execute("ROLLBACK")
        assert (runs, db.tags()) == ([], [])

        conn = DBModel.acquire_connection()
        DBModel.execute("BEGIN")
        refused()
        refused(connection=conn)
        DBModel.execute("COMMIT")
        DBModel.transaction(work, connection=conn)
        assert (runs, db.tags()) == ([1], [901])

        # MySQL ends it before it creates a table
        DBModel.execute("BEGIN")
        DBModel.execute("CREATE TABLE conf_own (id INT)")
        if db.kind == "mysql":
            DBModel.transaction(lambda: None)
        else:
            refused()
        DBModel.execute("COMMIT")

    Middleware.run(body)


# @verifies TX-10-3, TX-4
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize("db", ["mysql"], indirect=True)
def test_a_connection_that_broke_after_a_begin_of_the_application_is_free_for_another_thread(db):
    got = []

    def body():
        DBModel.execute("BEGIN")
        _breaks(db)
        DBModel.transaction(lambda: _tag(db.m, 901))
        reading = threading.Thread(target=contextvars.copy_context().run, args=(lambda: got.append(len(DBModel.query("SELECT id FROM conf_tags WHERE id = 901"))),), daemon=True)
        reading.start()
        reading.join(5)

    Middleware.run(body)
    assert got == [1]


# @verifies TX-10-3
@pytest.mark.no_ambient_scope
def test_a_transaction_the_application_left_open_ends_with_its_request(db):
    def left():
        DBModel.execute("BEGIN")
        DBModel.execute("INSERT INTO conf_tags (id, label, post_id) VALUES (900, 'x', 10)")

    Middleware.run(left)
    Middleware.run(lambda: DBModel.transaction(lambda: _tag(db.m, 901)))
    assert db.tags() == [901]
