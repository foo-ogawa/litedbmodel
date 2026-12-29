"""The calls on a connection the application opened, on each database, with the module generated for it: as its driver opens
it, and with every statement committed by itself. The databases are those of :mod:`test_request_requirements`."""

from __future__ import annotations

import datetime
import sqlite3
import time

import psycopg
import pymysql
import pytest

from litedbmodel_runtime import (
    DBModel,
    IsolationLevel,
    MysqlDriver,
    PostgresDriver,
    SqliteDriver,
    create_middleware,
    use,
    with_leaf_transport,
    with_middleware_scope,
)

from test_request_requirements import CONNECT, WRITER, _tag, _undone, db, on_the_servers  # noqa: F401 (a fixture)

DRIVER = {"sqlite": SqliteDriver, "postgres": PostgresDriver.from_connection, "mysql": MysqlDriver.from_connection}
DUPLICATE = (sqlite3.IntegrityError, psycopg.errors.UniqueViolation, pymysql.err.IntegrityError)
# What an application sets on its connection, and what is read to see that it is as it was.
SET = {
    "sqlite": ["PRAGMA cache_size = 321"],
    "postgres": ["SET application_name = 'mine'", "SET TimeZone = 'Asia/Tokyo'", "SET statement_timeout = 54321"],
    "mysql": ["SET SESSION time_zone = '+09:00'", "SET SESSION lock_wait_timeout = 54321", "SET SESSION sql_mode = 'STRICT_ALL_TABLES'"],
}
SETTINGS = {
    "sqlite": ["PRAGMA cache_size", "PRAGMA foreign_keys", "PRAGMA journal_mode"],
    "postgres": ["SELECT pg_backend_pid() AS n", "SELECT name, setting FROM pg_settings WHERE name <> 'transaction_isolation' ORDER BY name"],
    "mysql": ["SELECT CONNECTION_ID() AS n", "SHOW SESSION VARIABLES WHERE Variable_name NOT IN ('timestamp', 'gtid_executed', 'statement_id')"],
}


class Application:
    """An application, its connection, and what it reads on it by itself."""

    def __init__(self, db, commits_by_itself):  # noqa: F811
        self.db, self.notices = db, []
        if db.kind == "sqlite":
            self.conn = sqlite3.connect(db.tmp / f"{WRITER}.db", **({"isolation_level": None} if commits_by_itself else {}))
            self.conn.row_factory = sqlite3.Row
        else:
            self.conn = CONNECT[db.kind](WRITER)
            if db.kind == "postgres":
                self.conn.row_factory = psycopg.rows.dict_row
                self.conn.autocommit = commits_by_itself
                self.conn.add_notice_handler(lambda notice: self.notices.append(notice.message_primary))
            else:
                self.conn.cursorclass = pymysql.cursors.DictCursor
                self.conn.autocommit(commits_by_itself)
        for statement in SET[db.kind]:
            self.sql(statement)
        self.conn.commit()

    def sql(self, statement):
        cursor = self.conn.cursor()
        cursor.execute(statement)
        return [dict(row) for row in cursor.fetchall()] if cursor.description else []

    def settings(self):
        conn = self.conn
        own = {
            "sqlite": lambda: (conn.isolation_level, conn.row_factory, conn.text_factory),
            "postgres": lambda: (conn.autocommit, conn.row_factory, conn.cursor_factory, conn.prepare_threshold),
            "mysql": lambda: (conn.get_autocommit(), conn.cursorclass, conn.decoders, conn.encoders),
        }[self.db.kind]()
        read = [self.sql(statement) for statement in SETTINGS[self.db.kind]]
        stamp = self.sql("SELECT at FROM conf_stamps WHERE id = 990")
        self.conn.rollback()
        return own, read, stamp


@pytest.fixture(params=[False, True], ids=["as_opened", "autocommit"])
def app(request, db):  # noqa: F811
    db.outside[WRITER].cursor().execute("INSERT INTO conf_stamps (id, at) VALUES (990, '2026-04-01 12:34:56')")
    application = Application(db, request.param)
    yield application
    application.conn.close()


def _on(app, work):
    """What ``work`` gives on the application's connection, and the statements it sent."""
    sent = []

    def body():
        use(create_middleware(execute=lambda st, nxt, sql, params: (sent.append(sql), nxt(sql, params))[1]))
        return work()

    driver = DRIVER[app.db.kind](app.conn)
    return with_leaf_transport(driver, app.db.kind, lambda: with_middleware_scope(body)), sent


def _tag_sql(id_):
    return f"INSERT INTO conf_tags (id, label, post_id) VALUES ({id_}, 'own', 10)"


# @verifies FR-042-01, FR-042-02
@pytest.mark.no_ambient_scope
def test_the_calls_run_on_the_connection_and_leave_it_as_it_was(app):
    db, m = app.db, app.db.m  # noqa: F811
    before = app.settings()

    def work():
        first = m.user_with_posts(id=1)
        DBModel.transaction(lambda: _tag(m, 900))
        _undone(lambda: _tag(m, 901))
        DBModel.execute(_tag_sql(902))
        with pytest.raises(m.BehaviorError, match="requires a transaction"):
            _tag(m, 903)
        with pytest.raises(Exception) as failure:
            DBModel.execute(_tag_sql(902))
        assert isinstance(failure.value.__cause__ or failure.value, DUPLICATE)
        with pytest.raises(Exception):
            DBModel.transaction(lambda: DBModel.execute(_tag_sql(902)))
        DBModel.execute(_tag_sql(904))
        assert db.tags() == [900, 902, 904]  # as another connection sees them
        return first.name, DBModel.query("SELECT at FROM conf_stamps WHERE id = 990")[0]["at"]

    (name, at), sent = _on(app, work)
    assert name == "writer"
    assert isinstance(at, str) and at[:10] == "2026-04-01"
    assert [sql for sql in sent if sql in ("BEGIN", "COMMIT", "ROLLBACK")] == ["BEGIN", "COMMIT", "BEGIN", "ROLLBACK", "BEGIN", "ROLLBACK"]
    assert app.settings() == before
    assert app.notices == []  # PostgreSQL has one for a second BEGIN
    if db.kind != "sqlite":
        assert isinstance(before[2][0]["at"], datetime.datetime)


# @verifies FR-042-02
@pytest.mark.no_ambient_scope
def test_a_transaction_of_the_application_stays_its_own(app):
    db, m = app.db, app.db.m  # noqa: F811
    begins = ["BEGIN"]
    if app.settings()[0][0] not in (True, None):  # not committed by itself: a statement of the application opens one
        begins.append(_tag_sql(910))
        if db.kind != "sqlite":
            begins.append("SELECT id FROM conf_posts WHERE id = 10 FOR UPDATE")

    def work():
        _tag(m, 911)
        DBModel.execute(_tag_sql(912))
        with pytest.raises(Exception, match="cannot start a transaction within a transaction"):
            DBModel.transaction(lambda: _tag(m, 913))
        return DBModel.query("SELECT id FROM conf_tags WHERE id >= 911 ORDER BY id")

    for begin in begins:
        app.sql(begin)
        rows, sent = _on(app, work)
        assert [row["id"] for row in rows] == [911, 912], begin
        # SQLite refuses the BEGIN by itself.
        assert [sql for sql in sent if sql in ("BEGIN", "COMMIT", "ROLLBACK")] == (["BEGIN"] if db.kind == "sqlite" else []), begin
        assert db.tags() == [], begin
        app.conn.rollback()
        assert db.tags() == [], begin
    app.sql("BEGIN")
    _on(app, lambda: _tag(m, 914))
    app.conn.commit()
    assert db.tags() == [914]


# @verifies FR-042-02
@pytest.mark.no_ambient_scope
@on_the_servers
def test_a_transaction_has_the_isolation_level_it_asks_for(app):
    kind = app.db.kind
    level = {"postgres": "SHOW transaction_isolation", "mysql": "SELECT 1 FROM conf_users"}[kind]

    def work():
        _tag(app.db.m, 920)
        return DBModel.query(level)

    rows, sent = _on(app, lambda: DBModel.transaction(work, isolation=IsolationLevel.SERIALIZABLE))
    assert kind == "mysql" or rows == [{"transaction_isolation": "serializable"}]
    assert [sql for sql in sent if "ISOLATION" in sql or sql in ("BEGIN", "COMMIT")] == {
        "postgres": ["BEGIN", "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", "COMMIT"],
        "mysql": ["SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", "BEGIN", "COMMIT"],
    }[kind]
    assert app.db.tags() == [920]


# @verifies FR-042-02
@pytest.mark.no_ambient_scope
@on_the_servers
def test_a_lost_connection_fails_as_its_driver_says_it(app):
    server, own = app.db.outside[WRITER].cursor(), app.settings()[1][0][0]["n"]
    app.sql("BEGIN")
    server.execute(f"SELECT pg_terminate_backend({own})" if app.db.kind == "postgres" else f"KILL {own}")
    lost = (psycopg.OperationalError, pymysql.err.MySQLError)
    with pytest.raises(lost):
        app.sql("SELECT 1")
    for work in (lambda: DBModel.transaction(lambda: _tag(app.db.m, 930)), lambda: DBModel.execute(_tag_sql(931))):
        with pytest.raises(Exception) as failure:
            _on(app, work)
        assert "the application has one open" not in str(failure.value)
        assert isinstance(failure.value, lost) or isinstance(failure.value.__cause__, lost), repr(failure.value)


# @verifies FR-042-02
@pytest.mark.no_ambient_scope
@on_the_servers
def test_a_transaction_whose_given_connection_breaks_fails_and_runs_on_no_other(app):
    kind, m = app.db.kind, app.db.m
    ask, end = ("SELECT pg_backend_pid() AS id", "SELECT pg_terminate_backend({}, 5000)") if kind == "postgres" else ("SELECT CONNECTION_ID() AS id", "KILL {}")
    runs = []

    def breaks():
        runs.append(1)
        _tag(m, 930)
        app.db.outside[WRITER].cursor().execute(end.format(DBModel.execute(ask).rows[0]["id"]))
        time.sleep(0.1)
        _tag(m, 931)

    def work():
        with pytest.raises(Exception):
            DBModel.transaction(breaks)
        with pytest.raises(Exception):
            DBModel.execute(ask)

    _on(app, work)
    assert (len(runs), app.db.tags()) == (1, [])
