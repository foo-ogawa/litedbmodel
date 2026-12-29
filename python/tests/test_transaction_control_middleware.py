"""A transaction whose BEGIN, COMMIT or ROLLBACK a middleware does not simply pass on: what ``transaction`` gives, what is
saved, and whether the connection it leaves is outside the transaction.

The PostgreSQL and MySQL legs are gated behind LITEDBMODEL_TX_ISOLATION=1 (the shared live-DB gate), on PG (:5433)
and MySQL (:3307)."""

from __future__ import annotations

import os
import sqlite3

import pytest

from litedbmodel_runtime import (
    MysqlDriver,
    PostgresDriver,
    SqliteDriver,
    TransactionOptions,
    context_for_driver,
    create_middleware,
    transaction,
    use,
)
from litedbmodel_runtime.exec_context import current_context, run
from litedbmodel_runtime.middleware import with_middleware_scope

TBL = "tx_control_middleware_py"
LIVE = pytest.mark.skipif(os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1", reason="set LITEDBMODEL_TX_ISOLATION=1 + docker up")
ACTS = ("does not pass it on", "raises before it", "raises after it", "runs it twice", "changes the answer")
VALUE, HOOK, BODY = "value", "the middleware", "the function"
#: What ``transaction`` gives (its value, or what its failure says) and the rows that are saved, act by act.
EXPECTED = {
    "BEGIN": (("did not pass 'BEGIN' on to the database", []), (HOOK, []), (HOOK, []), (VALUE, [1]), (VALUE, [1])),
    "INSERT": ((VALUE, []), (HOOK, []), (HOOK, []), (VALUE, [1, 1]), (VALUE, [1])),
    "COMMIT": (("did not pass 'COMMIT' on to the database", []), (HOOK, []), (HOOK, [1]), (VALUE, [1]), (VALUE, [1])),
    "ROLLBACK": ((BODY, []),) * 5,
    "ROLLBACK (rollback_only)": ((VALUE, []), (HOOK, []), (HOOK, []), (VALUE, []), (VALUE, [])),
}
#: SQLite refuses the second one of a BEGIN, a COMMIT or a ROLLBACK, and the middleware lets that failure through.
SQLITE_TWICE = {
    "BEGIN": ("within a transaction", []),
    "COMMIT": ("no transaction is active", [1]),
    "ROLLBACK (rollback_only)": ("no transaction is active", []),
}


class _Failure(Exception):
    """A failure a transaction is run again for."""

    sqlstate = "40001"


def _connect(dialect, path):
    if dialect == "sqlite":
        return SqliteDriver(sqlite3.connect(path, isolation_level=None))
    if dialect == "postgres":
        return PostgresDriver.connect(
            host=os.environ.get("TEST_DB_HOST", "localhost"),
            port=int(os.environ.get("TEST_DB_PORT", "5433")),
            user=os.environ.get("TEST_DB_USER", "testuser"),
            password=os.environ.get("TEST_DB_PASSWORD", "testpass"),
            dbname=os.environ.get("TEST_DB_NAME", "testdb"),
        )
    return MysqlDriver.connect(
        host=os.environ.get("TEST_MYSQL_HOST", "localhost"),
        port=int(os.environ.get("TEST_MYSQL_PORT", "3307")),
        user=os.environ.get("TEST_MYSQL_USER", "testuser"),
        password=os.environ.get("TEST_MYSQL_PASSWORD", "testpass"),
        dbname=os.environ.get("TEST_MYSQL_DB", "testdb"),
        pool_size=1,
    )


class _Database:
    """One database, for the transactions and to look at it from outside."""

    def __init__(self, dialect, path):
        self.dialect = dialect
        self.ctx = context_for_driver(_connect(dialect, path))
        self.outside = _connect(dialect, path)
        self.run(f"DROP TABLE IF EXISTS {TBL}", f"CREATE TABLE {TBL} (v INT)")

    def run(self, *statements):
        for statement in statements:
            self.outside.prepare(statement).run([])

    def saved(self):
        rows = self.outside.prepare(f"SELECT v FROM {TBL} ORDER BY v").all([])
        return [int(row["v"] if isinstance(row, dict) else row[0]) for row in rows]

    def write(self, value):
        run(current_context(self.ctx), f"INSERT INTO {TBL} (v) VALUES ({value})", [])

    def attempt(self, at, act, rollback_only=False, fails=False, writes=1):
        """A transaction with the middleware on the statement that starts with ``at``, then one of its own on the same
        connection. What the first gave, what it saved, and how often its function ran."""
        armed = True
        runs = 0

        def execute(_state, next_, sql, params):
            if not armed or not sql.startswith(at):
                return next_(sql, params)
            if act == "does not pass it on":
                return None
            if act == "raises before it":
                raise _Failure(HOOK)
            if act == "hides its failure":
                try:
                    return next_(sql, params)
                except Exception:
                    return None
            answer = next_(sql, params)
            if act == "raises after it":
                raise _Failure(HOOK)
            return next_(sql, params) if act == "runs it twice" else answer and None

        def body():
            nonlocal runs
            for _ in range(writes):
                self.write(1)
            runs += 1
            if fails:
                raise RuntimeError(BODY)
            return VALUE

        def scope():
            nonlocal armed
            use(create_middleware(execute=execute))
            options = TransactionOptions(rollback_only=rollback_only, retry_duration=1)
            try:
                gives = transaction(self.ctx, body, options, self.dialect)
            except Exception as error:
                gives = str(error)
            saved = self.saved()
            armed = False
            transaction(self.ctx, lambda: self.write(5), None, self.dialect)
            assert self.saved() == [*saved, 5]
            return gives, saved, runs

        return with_middleware_scope(scope)


@pytest.fixture(params=["sqlite", pytest.param("postgres", marks=LIVE), pytest.param("mysql", marks=LIVE)])
def database(request, tmp_path):
    db = _Database(request.param, str(tmp_path / "db.sqlite"))
    yield db
    db.run(f"DROP TABLE {TBL}")


# @verifies MW-1-1, MW-1-01, TX-4, TX-10
@pytest.mark.parametrize("statement", EXPECTED)
@pytest.mark.parametrize("act", ACTS)
def test_what_a_middleware_does_with_a_statement_of_the_transaction(database, statement, act):
    expected = EXPECTED[statement][ACTS.index(act)]
    if database.dialect == "sqlite" and act == "runs it twice":
        expected = SQLITE_TWICE.get(statement, expected)
    gives, saved, runs = database.attempt(statement.split(" ")[0], act, "rollback_only" in statement, statement == "ROLLBACK")
    assert expected[0] in gives
    assert saved == expected[1]
    # The failure of the middleware is one a transaction is run again for, but not when it is saved
    if saved:
        assert runs == 1


# @verifies MW-1-1, TX-4
def test_the_failure_of_the_commit_is_raised_when_the_middleware_hides_it(database):
    if database.dialect != "postgres":
        return  # PostgreSQL has a constraint that is checked by the COMMIT
    database.run(f"ALTER TABLE {TBL} ADD CONSTRAINT {TBL}_once UNIQUE (v) DEFERRABLE INITIALLY DEFERRED")
    gives, saved, _ = database.attempt("COMMIT", "hides its failure", writes=2)
    assert f"{TBL}_once" in gives
    assert saved == []
