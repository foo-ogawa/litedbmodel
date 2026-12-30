"""How a transaction ends, on each database: the scenarios the other languages run too. The databases are those of
``test_request_requirements``."""

from __future__ import annotations

import contextvars
import os
import threading

import pytest

from litedbmodel_runtime import DBModel, Middleware, create_middleware, use, with_middleware_scope
from litedbmodel_runtime.errors import TransactionClosedError

from test_request_requirements import db, on_the_servers  # noqa: F401 - the fixture

pytestmark = pytest.mark.skipif(os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1", reason="set LITEDBMODEL_TX_ISOLATION=1 + docker up")

SAVE = "INSERT INTO conf_tags (id, post_id, label) VALUES (?, 10, 'new')"


# An INSERT that was sent would be saved: its connection is outside a transaction by then.
# @verifies FR-039-01, FR-039-02
@pytest.mark.no_ambient_scope
def test_a_statement_after_the_end_of_its_transaction_fails_and_is_not_sent(db):  # noqa: F811
    def body():
        ended = []

        def work():
            DBModel.execute(SAVE, [900])
            ended.append(contextvars.copy_context())

        DBModel.transaction(work)
        with pytest.raises(TransactionClosedError):
            ended[0].run(DBModel.execute, SAVE, [901])

    Middleware.run(body)
    assert db.tags() == [900]


# @verifies FR-039-03
@pytest.mark.no_ambient_scope
def test_a_commit_that_a_middleware_does_not_pass_on_is_no_success(db):  # noqa: F811
    def body():
        use(create_middleware(execute=lambda st, nxt, sql, params: None if sql == "COMMIT" else nxt(sql, params)))
        with pytest.raises(Exception, match="did not pass 'COMMIT' on to the database"):
            DBModel.transaction(lambda: DBModel.execute(SAVE, [900]))

    Middleware.run(lambda: with_middleware_scope(body))
    assert db.tags() == []


# @verifies FR-039-01
@pytest.mark.no_ambient_scope
@on_the_servers
def test_a_transaction_with_a_statement_that_has_not_finished_fails_and_saves_nothing(db):  # noqa: F811
    slow = {
        "postgres": "INSERT INTO conf_tags (id, post_id, label) SELECT 901, 10, 'new' FROM pg_sleep(0.5)",
        "mysql": "INSERT INTO conf_tags (id, post_id, label) SELECT 901 + SLEEP(0.5), 10, 'new'",
    }[db.kind]
    running = threading.Event()

    def pass_on(_state, next_, sql, params):
        if sql == slow:
            threading.Timer(0.1, running.set).start()
        return next_(sql, params)

    def body():
        use(create_middleware(execute=pass_on))

        def work():
            DBModel.execute(SAVE, [900])
            threading.Thread(target=contextvars.copy_context().run, args=(DBModel.execute, slow)).start()
            assert running.wait(10)

        with pytest.raises(TransactionClosedError):
            DBModel.transaction(work)

    Middleware.run(lambda: with_middleware_scope(body))
    assert db.tags() == []
