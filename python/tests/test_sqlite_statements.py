"""SQLite keeps no list of the statements it ran; its trace gives each as it runs, the values in the text."""

from __future__ import annotations

import logging
import sqlite3

import pytest

from litedbmodel_runtime import DBModel, Middleware, close_all_pools, create_middleware, leaves, use, with_middleware_scope

from test_conformance_corpus import runner


# @verifies FR-022-03
@pytest.mark.no_ambient_scope
def test_the_statement_a_hook_and_the_logger_are_given_is_the_one_sqlite_gets(tmp_path, monkeypatch):
    behaviors, connect = runner._load_generated("sqlite"), sqlite3.connect
    hooked, logged, sent = [], [], []

    def traced(*args, **kwargs):
        connection = connect(*args, **kwargs)
        connection.set_trace_callback(sent.append)
        return connection

    class Log(logging.Logger):
        def debug(self, message, *args, **_kw):
            logged.append(args)

    database = str(tmp_path / "own.db")
    with connect(database) as own:
        own.execute("CREATE TABLE conf_posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT, status TEXT, created_at TEXT)")
    monkeypatch.setattr(sqlite3, "connect", traced)
    DBModel.set_config({"driver": "sqlite", "database": database}, {"logger": Log("statements")})

    def body():
        use(create_middleware(execute=lambda _state, nxt, sql, params: (hooked.append((sql, list(params))), nxt(sql, params))[1]))
        for call in (lambda: behaviors.posts(authorId=1), lambda: behaviors.posts_by_ids(ids=[10, 11])):
            sent.clear()
            call()
            sql, params = hooked[-1]
            assert logged[-1] == (sql, params) and len(params) == 1
            value = params[0]
            text = "'" + value.replace("'", "''") + "'" if isinstance(value, str) else str(value)
            assert sent[-1] == sql.replace("?", text)

    try:
        Middleware.run(lambda: with_middleware_scope(body))
    finally:
        close_all_pools()
        leaves.set_process_binding(None)
    assert len(hooked) == 2
