"""``close_all_pools()`` without arguments, on PostgreSQL and MySQL: the server no longer has the sessions of
``DBModel``. Gated behind LITEDBMODEL_TX_ISOLATION=1 (docker up: PG:5433, MySQL:3307)."""

import os
import time

import pytest

from litedbmodel_runtime import DBModel, Middleware, close_all_pools, leaves
from litedbmodel_runtime.driver import row_dicts

pytestmark = [
    pytest.mark.skipif(os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1", reason="set LITEDBMODEL_TX_ISOLATION=1 + docker up"),
    pytest.mark.no_ambient_scope,
]


def _value(sql, db=None):
    opts = {"db": db, "parts": None, "guard": None, "cast": None}
    return list(row_dicts(leaves.execute_sql(sql=sql, params=[], opts=opts))[0].values())[0]


def _closes_the_sessions(config, id_sql, probe, count_sql):
    DBModel.set_config(config)
    DBModel.create_db_base(config, connection="second")
    ids = Middleware.run(lambda: [_value(id_sql), _value(id_sql, "second")])

    def sessions(session):
        with probe.cursor() as cursor:
            cursor.execute(count_sql, (session,))
            return cursor.fetchone()[0]

    assert [sessions(session) for session in ids] == [1, 1]

    close_all_pools()
    for session in ids:
        # The server ends a session a moment after the client closes it.
        until = time.monotonic() + 5
        while sessions(session) and time.monotonic() < until:
            time.sleep(0.01)
        assert sessions(session) == 0
    with pytest.raises(LookupError, match="before the database is configured"):
        Middleware.run(lambda: _value("SELECT 1"))

    DBModel.set_config(config)
    assert int(Middleware.run(lambda: _value("SELECT 1"))) == 1
    close_all_pools()


# @verifies CONF-4-01, CONF-4, FR-041-01
def test_close_all_pools_ends_the_postgres_sessions():
    import psycopg

    config = {
        "driver": "postgres",
        "host": os.environ.get("TEST_DB_HOST", "localhost"),
        "port": int(os.environ.get("TEST_DB_PORT", "5433")),
        "database": os.environ.get("TEST_DB_NAME", "testdb"),
        "user": os.environ.get("TEST_DB_USER", "testuser"),
        "password": os.environ.get("TEST_DB_PASSWORD", "testpass"),
    }
    with psycopg.connect(
        host=config["host"], port=config["port"], dbname=config["database"], user=config["user"],
        password=config["password"], autocommit=True,
    ) as probe:
        _closes_the_sessions(
            config, "SELECT pg_backend_pid()", probe, "SELECT COUNT(*) FROM pg_stat_activity WHERE pid = %s"
        )


# @verifies CONF-4-01, CONF-4, FR-041-01
def test_close_all_pools_ends_the_mysql_sessions():
    import pymysql

    config = {
        "driver": "mysql",
        "host": os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"),
        "port": int(os.environ.get("TEST_MYSQL_PORT", "3307")),
        "database": os.environ.get("TEST_MYSQL_DB", "testdb"),
        "user": os.environ.get("TEST_MYSQL_USER", "testuser"),
        "password": os.environ.get("TEST_MYSQL_PASSWORD", "testpass"),
    }
    probe = pymysql.connect(
        host=config["host"], port=config["port"], database=config["database"], user=config["user"],
        password=config["password"], autocommit=True,
    )
    try:
        _closes_the_sessions(
            config, "SELECT CONNECTION_ID()", probe, "SELECT COUNT(*) FROM information_schema.processlist WHERE id = %s"
        )
    finally:
        probe.close()
