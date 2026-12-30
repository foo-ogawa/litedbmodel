"""A connection whose statement took too long, and one that broke, on each server: the scenarios the other languages run too.
The databases are those of ``test_request_requirements``."""

from __future__ import annotations

import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest

from litedbmodel_runtime import DBModel, Middleware

from test_request_requirements import WRITER, db  # noqa: F401 - the fixture

pytestmark = pytest.mark.skipif(os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1", reason="set LITEDBMODEL_TX_ISOLATION=1 + docker up")

SAVE = "INSERT INTO conf_tags (id, post_id, label) VALUES (900, 10, 'new')"
SESSION = {"postgres": "SELECT pg_backend_pid() AS s", "mysql": "SELECT CONNECTION_ID() AS s"}
KILL = {"postgres": "SELECT pg_terminate_backend({})", "mysql": "KILL {}"}
ALIVE = {"postgres": "SELECT pid FROM pg_stat_activity WHERE pid = {}", "mysql": "SELECT id FROM information_schema.processlist WHERE id = {}"}
SLOW = {
    "postgres": ("SELECT pg_sleep(20)", "statement timeout"),
    # The limit is not one of SLEEP().
    "mysql": (
        "SELECT COUNT(*) AS n FROM information_schema.COLLATIONS a, information_schema.COLLATIONS b, information_schema.COLLATIONS c"
        " WHERE SHA2(CONCAT(a.ID, b.ID, c.ID, RAND()), 256) > ''",
        "maximum statement execution time exceeded",
    ),
}
on_limited_servers = pytest.mark.parametrize("db", ["postgres", "mysql"], indirect=True)


def _limit(db):  # noqa: F811
    """One connection, whose statements may run for a second."""
    DBModel.set_config({**db.config(WRITER), "max": 1, "query_timeout": 1})


def _session(db):  # noqa: F811
    return DBModel.query(SESSION[db.kind])[0]["s"]


# @verifies FR-040-02, FR-040-03
@pytest.mark.no_ambient_scope
@on_limited_servers
def test_a_connection_is_used_again_after_a_statement_over_its_time_failed(db):  # noqa: F811
    _limit(db)
    slow, said = SLOW[db.kind]

    def body():
        used, since = _session(db), time.monotonic()
        with pytest.raises(Exception, match=said):
            DBModel.query(slow)
        assert time.monotonic() - since < 5
        assert _session(db) == used

        def work():
            assert _session(db) == used
            DBModel.execute(SAVE)

        DBModel.transaction(work)

    Middleware.run(body)
    assert db.tags() == [900]


def _kill(db, session):  # noqa: F811
    db.outside[WRITER].cursor().execute(KILL[db.kind].format(session))
    until = time.monotonic() + 5
    while db.see(ALIVE[db.kind].format(session)):
        assert time.monotonic() < until


# @verifies FR-040-01
@pytest.mark.no_ambient_scope
@on_limited_servers
def test_a_connection_that_broke_in_a_transaction_takes_the_transaction_with_it(db):  # noqa: F811
    _limit(db)
    lost = []

    def work():  # goes on after the failures
        used = _session(db)
        DBModel.execute(SAVE)
        _kill(db, used)
        for id in [901, 902]:
            try:
                DBModel.execute(SAVE.replace("900", str(id)))
            except Exception as error:
                lost.append(error)

    with pytest.raises(Exception):
        Middleware.run(lambda: DBModel.transaction(work))
    assert len(lost) == 2
    assert db.tags() == []


# @verifies FR-040-01, FR-040-04
@pytest.mark.no_ambient_scope
@on_limited_servers
@pytest.mark.parametrize("use", ["read", "write"])
def test_a_connection_that_broke_while_nobody_used_it_is_not_the_one_of_the_next_request(db, use):  # noqa: F811
    _limit(db)
    broken = Middleware.run(lambda: _session(db))
    _kill(db, broken)

    def body():
        if use == "read":
            assert [r["v"] for r in DBModel.query("SELECT 7 AS v")] == [7]
        else:
            DBModel.transaction(lambda: DBModel.execute(SAVE), retry_on_error=False)
            assert db.tags() == [900]
        assert _session(db) != broken

    Middleware.run(body)


# @verifies FR-040-01, FR-040-04
@pytest.mark.no_ambient_scope
@on_limited_servers
def test_connections_that_broke_together_fail_no_later_request_of_a_statement_that_is_not_sent_again(db):  # noqa: F811
    DBModel.set_config({**db.config(WRITER), "max": 3})
    together = threading.Barrier(3)

    def held():
        used = _session(db)
        together.wait(10)
        return used

    with ThreadPoolExecutor(3) as threads:
        broken = [r.result() for r in [threads.submit(Middleware.run, held) for _ in range(3)]]
    assert len(set(broken)) == 3
    for session in broken:
        _kill(db, session)

    def body():
        DBModel.execute("CREATE TABLE IF NOT EXISTS broken_u (v INTEGER)")
        assert _session(db) not in broken

    for _ in broken:
        Middleware.run(body)
    DBModel.transaction(lambda: DBModel.execute("DROP TABLE broken_u"))
