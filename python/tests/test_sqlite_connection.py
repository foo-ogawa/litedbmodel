"""A ``sqlite3`` connection the application opened, handed to :class:`SqliteDriver` as it is: what a write leaves
in the database is read through ANOTHER connection."""

import asyncio
import contextlib
import sqlite3
import sys
import threading
import time

import pytest

from litedbmodel_runtime import (
    ConnectionRegistry,
    ExecutionContext,
    MiddlewareChain,
    RoutingConfig,
    SqliteDriver,
    TransactionOptions,
    WriteOutsideTransactionError,
    WriterStickyClock,
    context_for_driver,
    raw_query,
    rt,
    run,
    single_pool_pair,
    sql_failure_of,
    transaction,
    with_leaf_transport,
)
from litedbmodel_runtime.connection_routing import ConnectionPool
from litedbmodel_runtime.leaves import execute_sql

needs_312 = pytest.mark.skipif(sys.version_info < (3, 12), reason="sqlite3 has no autocommit attribute before 3.12")
OPENED = {
    "default": {},
    "immediate": {"isolation_level": "IMMEDIATE"},
    "isolation_level=None": {"isolation_level": None},
    "autocommit=True": {"autocommit": True},
}
COMMITTING = [pytest.param(o, id=n, marks=needs_312 if "autocommit" in o else ()) for n, o in OPENED.items()]

BEFORE = [(1, "a"), (2, "b")]
WRITES = {
    "insert": ("INSERT INTO t (id, name) VALUES (?, ?)", (3, "c"), [(1, "a"), (2, "b"), (3, "c")]),
    "update": ("UPDATE t SET name = ? WHERE id = ?", ("x", 1), [(1, "x"), (2, "b")]),
    "delete": ("DELETE FROM t WHERE id = ?", (1,), [(2, "b")]),
    "replace": ("REPLACE INTO t (id, name) VALUES (?, ?)", (2, "z"), [(1, "a"), (2, "z")]),
    "with": ("WITH n(v) AS (SELECT ?) UPDATE t SET name = (SELECT v FROM n) WHERE id = 1", ("w",), [(1, "w"), (2, "b")]),
}
every_write = pytest.mark.parametrize("sql, params, after", WRITES.values(), ids=WRITES)


class Db:
    def __init__(self, path, opened):
        self.path = path
        self._other("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT UNIQUE)", "INSERT INTO t VALUES (1, 'a'), (2, 'b')")
        self.conn = sqlite3.connect(path, **opened)
        self.driver = SqliteDriver(self.conn)
        self.ctx = context_for_driver(self.driver)

    def _other(self, *statements):
        other = sqlite3.connect(self.path, timeout=0)
        try:
            rows = [other.execute(s).fetchall() for s in statements][-1]
            other.commit()
            return rows
        finally:
            other.close()

    def saved(self):
        return self._other("SELECT id, name FROM t ORDER BY id")

    def bound(self, fn):
        return with_leaf_transport(self.ctx, "sqlite", fn)

    def own(self, sql, params=()):
        """A statement the application wrote."""
        return run(self.ctx, sql, params).changes

    def execute(self, sql, params=()):
        """A write a generated module declares."""
        return self.bound(lambda: rt.execute(sql, params))["changes"]

    def query(self, sql, params=(), write=False):
        return self.bound(lambda: rt.query(sql, params, ("id", "name"), write))


@pytest.fixture
def open_db(tmp_path):
    opened = []

    def open_(options):
        opened.append(Db(str(tmp_path / f"{len(opened)}.db"), options))
        return opened[-1]

    yield open_
    for db in opened:
        db.conn.close()


@pytest.mark.parametrize("options", COMMITTING)
@every_write
def test_a_write_of_the_application_outside_a_transaction_is_saved(open_db, options, sql, params, after):
    db = open_db(options)
    settings = db.conn.isolation_level, getattr(db.conn, "autocommit", None)
    assert db.own(sql, params) == 1
    assert (db.saved(), db.conn.in_transaction) == (after, False)
    assert (db.conn.isolation_level, getattr(db.conn, "autocommit", None)) == settings


@pytest.mark.parametrize("options", COMMITTING)
def test_a_write_that_returns_its_rows_is_saved(open_db, options):
    db = open_db(options)
    rows = raw_query(db.ctx, "INSERT INTO t (id, name) VALUES (?, ?), (?, ?) RETURNING id, name", (3, "c", 4, "d"))
    assert rows == [{"id": 3, "name": "c"}, {"id": 4, "name": "d"}]
    assert (db.saved(), db.conn.in_transaction) == ([*BEFORE, (3, "c"), (4, "d")], False)
    # A write whose rows nobody asks for.
    assert db.driver.run("UPDATE t SET name = 'e' WHERE id = 4 RETURNING id", ()) is not None
    assert (db.saved()[-1], db.conn.in_transaction) == ((4, "e"), False)


@pytest.mark.parametrize("options", COMMITTING)
def test_a_read_and_a_ddl(open_db, options):
    db = open_db(options)
    seen = []
    db.conn.set_trace_callback(seen.append)
    assert db.query("SELECT id, name FROM t WHERE id = ?", (1,)) == [(1, "a")]
    assert (len(seen), db.conn.in_transaction) == (1, False)
    db.conn.set_trace_callback(None)
    db.own("CREATE TABLE other (id INTEGER)")
    assert (db._other("SELECT * FROM other"), db.conn.in_transaction) == ([], False)


@pytest.mark.parametrize("options", COMMITTING)
def test_the_changes_of_a_write_that_starts_with_a_cte(open_db, options):
    db = open_db(options)
    db.conn.row_factory = sqlite3.Row
    db.own("CREATE TABLE log (id INTEGER)")
    db.own("CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO log VALUES (1), (2); END")
    summary = db.driver.run("WITH n(v) AS (SELECT 'c' UNION ALL SELECT 'd') INSERT INTO t (name) SELECT v FROM n", ())
    assert (summary.changes, summary.last_insert_rowid) == (2, 4)
    assert db.own(" -- all\n/* of */ with n AS (SELECT 1) UPDATE t SET name = name || '!'") == 4
    assert db.own("WITH n AS (SELECT 1) DELETE FROM t WHERE id = 99") == 0
    assert db.own("WITH n AS (SELECT 4 AS id) DELETE FROM t WHERE id IN (SELECT id FROM n)") == 1
    assert db.saved() == [(1, "a!"), (2, "b!"), (3, "c!")]
    # Not a write: the count is not that of the write before it.
    assert (db.own("CREATE TABLE other (id INTEGER)"), db.driver.run("PRAGMA user_version", ()).changes) == (0, 0)


def _dicts(cursor, row):
    return {column[0]: value for column, value in zip(cursor.description, row)}


class _Reversed(tuple):
    """A row of the application's own class, which does not hold the cells in the order of the SELECT."""

    def __new__(cls, _cursor, row):
        return super().__new__(cls, row[::-1])


@pytest.mark.parametrize("options", COMMITTING)
@pytest.mark.parametrize("row_factory", [_dicts, sqlite3.Row, _Reversed])
def test_the_rows_of_a_connection_with_a_row_factory(open_db, options, row_factory):
    db = open_db(options)
    db.conn.row_factory = row_factory
    select = "SELECT id, name FROM t ORDER BY id"
    write = {"write": {"returning": True}, "whereDynamic": None, "guard": None, "db": None}
    leaf = lambda sql, params, **opts: db.bound(lambda: execute_sql({"sql": sql, "params": params, **opts}))

    def reads():
        assert db.query(select) == [*BEFORE]
        assert db.bound(lambda: rt.query_named("SELECT * FROM t ORDER BY id", (), ("name", "id"))) == ([*BEFORE], (1, 0))
        assert leaf(select, []) == [{"id": 1, "name": "a"}, {"id": 2, "name": "b"}]

    def writes():
        reads()
        assert db.execute("UPDATE t SET name = ? WHERE id = ?", ("x", 1)) == 1
        assert db.query("UPDATE t SET name = ? WHERE id = ? RETURNING id, name", ("y", 1), True) == [(1, "y")]
        assert leaf("UPDATE t SET name = ? WHERE id = ? RETURNING id, name", ["a", 1], opts=write) == [{"id": 1, "name": "a"}]
        assert db.execute("WITH n AS (SELECT 1) UPDATE t SET name = name") == 2

    reads()
    transaction(db.ctx, writes)
    returned = raw_query(db.ctx, "UPDATE t SET name = ? WHERE id = ? RETURNING id, name", ["a", 1])
    assert (returned, db.own("WITH n AS (SELECT 1) UPDATE t SET name = name")) == ([{"id": 1, "name": "a"}], 2)
    assert (db.saved(), db.conn.row_factory) == (BEFORE, row_factory)
    assert not isinstance(db.conn.execute(select).fetchone(), tuple) or row_factory is _Reversed


def test_the_text_of_a_connection_with_a_text_factory(open_db):
    db = open_db({})
    db.conn.text_factory = bytes
    ((id, name),) = db.query("SELECT id, name FROM t WHERE name = ?", ("a",))
    assert (id, name, rt.to_string(name, "M", "name", "string")) == (1, b"a", "a")
    db.conn.text_factory = lambda text: text
    db.conn.execute("CREATE TABLE raw AS SELECT CAST(x'ff' AS TEXT) AS v")
    ((bad,),) = db.bound(lambda: rt.query("SELECT v FROM raw", (), ("v",)))
    with pytest.raises(rt.BehaviorError, match="v: expected string, got obj"):
        rt.to_string(bad, "M", "v", "string")


@pytest.mark.parametrize("options", COMMITTING)
def test_a_failed_write_leaves_no_transaction_open(open_db, options):
    db = open_db(options)
    for fail in (
        lambda: db.own("INSERT INTO t (id, name) VALUES (?, ?)", (3, "a")),
        lambda: db.own("INSERT INTO t (id, name) VALUES (?, ?), (?, ?) RETURNING id, name", (3, "c", 4, "a")),
        lambda: db.own("INSERT INTO t (id, name) VALUES (?, ?)", (3,)),
    ):
        with pytest.raises(sqlite3.Error):
            fail()
        assert (db.saved(), db.conn.in_transaction) == (BEFORE, False)
    assert db.own("UPDATE t SET name = ? WHERE id = ?", ("x", 1)) == 1
    assert db.saved() == [(1, "x"), (2, "b")]


@pytest.mark.parametrize("options", COMMITTING)
def test_a_write_whose_commit_fails(open_db, options):
    db = open_db(options)
    db.conn.execute("PRAGMA foreign_keys = ON")
    db.own("CREATE TABLE child (id INTEGER REFERENCES t (id) DEFERRABLE INITIALLY DEFERRED)")
    with pytest.raises(sqlite3.IntegrityError) as e:
        db.own("INSERT INTO child VALUES (?)", (9,))
    assert sql_failure_of(e.value).kind == "foreign_key_violation"
    assert (db._other("SELECT * FROM child"), db.conn.in_transaction) == ([], False)


@pytest.mark.parametrize("options", COMMITTING)
@pytest.mark.parametrize("returning", [False, True])
def test_a_write_the_database_is_too_busy_to_commit(open_db, options, returning):
    db = open_db({**options, "timeout": 0})
    reader = sqlite3.connect(db.path, isolation_level=None)
    reader.execute("BEGIN")
    reader.execute("SELECT * FROM t").fetchall()  # holds the read lock a commit has to wait for
    with pytest.raises(sqlite3.OperationalError) as e:
        db.own("UPDATE t SET name = 'x' WHERE id = 1" + (" RETURNING id, name" if returning else ""))
    assert sql_failure_of(e.value).kind == "retryable"
    assert not db.conn.in_transaction
    reader.execute("COMMIT")
    reader.close()
    assert db.saved() == BEFORE
    assert db.own("UPDATE t SET name = 'y' WHERE id = 1") == 1
    assert db.saved() == [(1, "y"), (2, "b")]


@pytest.mark.parametrize("options", COMMITTING)
def test_a_read_leaves_the_transaction_of_another_thread_alone(open_db, options):
    """Every transaction is rolled back while other threads read on the same connection: nothing is saved."""
    db = open_db({**options, "check_same_thread": False})
    stop = threading.Event()

    def reads(sql):
        while not stop.is_set():
            with contextlib.suppress(Exception):  # sqlite3 mixes up the errors of a connection's threads
                db.driver.fetch(sql, ())

    threads = [threading.Thread(target=reads, args=(sql,)) for sql in ("SELECT 1", "SELECT 2", "SELECT * FROM nowhere")]
    for thread in threads:
        thread.start()
    until = time.monotonic() + 2
    undone = 0
    try:
        while time.monotonic() < until:
            with contextlib.suppress(Exception):
                transaction(
                    db.ctx,
                    lambda: db.execute("INSERT INTO t (name) VALUES (?)", (f"r{undone}",)),
                    TransactionOptions(rollback_only=True, retry_on_error=False),
                )
                undone += 1
    finally:
        stop.set()
        for thread in threads:
            thread.join()
    assert db.saved() == BEFORE
    assert undone > 10


def test_only_a_write_sqlite3_opens_a_transaction_for_is_ended():
    """What else opens one is not the runtime's to commit or to roll back."""
    conn = sqlite3.connect(":memory:")
    driver = SqliteDriver(conn)
    driver.run("CREATE TABLE t (id INTEGER PRIMARY KEY)", ())
    for begin in ("BEGIN", "/* a */ BEGIN IMMEDIATE", "-- INSERT\nSAVEPOINT s"):
        driver.run(begin, ())
        assert conn.in_transaction, begin
        conn.rollback()
    for i, comment in enumerate(("", "  \n\t", "-- a\n", "/* a */", "/**/ /***/ /* * / */", "/* /* -- */\n--\n")):
        driver.run(f"{comment}INSERT INTO t VALUES ({i})", ())
        assert not conn.in_transaction, comment
    # A statement of another thread's transaction that fails: the reader's failure is not its end.
    seen = []

    class Between(SqliteDriver):
        """Another thread's BEGIN comes between the look at the connection and the statement."""

        def _opens_implicitly(self, sql):
            opens = super()._opens_implicitly(sql)
            seen.append(opens)
            self.conn.execute("BEGIN")
            return opens

    for sql in ("SELECT 1", "SELECT * FROM nowhere", "WITH n AS (SELECT 1) SELECT * FROM n", "PRAGMA user_version"):
        try:
            Between(conn).fetch(sql, ())
        except sqlite3.Error:
            pass
        assert conn.in_transaction, sql
        conn.rollback()
    assert seen == [False] * 4


def test_the_comments_before_a_statement_take_no_time():
    driver = SqliteDriver(sqlite3.connect(":memory:"))
    started = time.monotonic()
    for sql in ("/* a */" * 5000 + "SELECT 1", "/* " * 5000 + "*/ SELECT 1", "/*" + "*" * 5000 + "/ SELECT 1", "-- a\n" * 5000 + "SELECT 1"):
        assert driver.fetch(sql, ()) == [(1,)]
        driver.run(sql, ())
    assert time.monotonic() - started < 1


@pytest.mark.parametrize("options", COMMITTING)
def test_the_connection_as_a_context_manager_opens_no_transaction(open_db, options):
    db = open_db(options)
    with pytest.raises(ValueError):
        with db.conn:
            with pytest.raises(WriteOutsideTransactionError):
                db.execute("UPDATE t SET name = 'y' WHERE id = 1")
            db.own("UPDATE t SET name = 'x' WHERE id = 1")
            raise ValueError("the write before it is saved: transaction() undoes several together")
    assert db.saved() == [(1, "x"), (2, "b")]


@pytest.mark.parametrize("options", COMMITTING)
@every_write
def test_a_declared_write_runs_in_the_transaction_the_application_began(open_db, options, sql, params, after):
    db = open_db(options)
    for start in ("BEGIN", "BEGIN IMMEDIATE", "SAVEPOINT s"):
        with pytest.raises(WriteOutsideTransactionError):
            db.execute(sql, params)
        assert (db.saved(), db.conn.in_transaction) == (BEFORE, False)
        db.conn.execute(start)
        assert (db.execute(sql, params), db.saved(), db.conn.in_transaction) == (1, BEFORE, True)
        db.conn.execute("ROLLBACK")
        assert db.saved() == BEFORE
    db.conn.execute("BEGIN")
    db.query("INSERT INTO t (id, name) VALUES (?, ?) RETURNING id, name", (9, "i"), True)
    db.conn.execute("COMMIT")
    assert db.saved() == [*BEFORE, (9, "i")]
    with pytest.raises(WriteOutsideTransactionError):
        db.execute(sql, params)


@pytest.mark.parametrize("options", COMMITTING)
@every_write
def test_a_transaction_of_the_application_stays_its_own(open_db, options, sql, params, after):
    db = open_db(options)
    db.conn.execute("BEGIN")
    db.execute(sql, params)
    with pytest.raises(sqlite3.IntegrityError):
        db.execute("INSERT INTO t (id, name) VALUES (8, 'b'), (9, 'b')")
    assert (db.saved(), db.conn.in_transaction) == (BEFORE, True)
    db.conn.execute("ROLLBACK")
    assert db.saved() == BEFORE
    # … also when it is opened through the runtime.
    for start, end in (("BEGIN", "COMMIT"), (" -- mine\n/* 1 */ savepoint s", "RELEASE s")):
        db.own(start)
        assert db.conn.in_transaction
        db.execute("DELETE FROM t WHERE id = 2")
        assert (2, "b") in db.saved() or start != "BEGIN"
        db.own(end)
        assert not db.conn.in_transaction
    assert db.saved() == [(1, "a")]


@pytest.mark.parametrize("options", COMMITTING)
@every_write
def test_a_transaction_of_the_runtime(open_db, options, sql, params, after):
    db = open_db(options)

    def write(fail=False):
        def body():
            db.execute(sql, params)
            assert (db.saved(), db.conn.in_transaction) == (BEFORE, True)
            db.execute("SAVEPOINT s")
            db.query("INSERT INTO t (id, name) VALUES (?, ?) RETURNING id, name", (9, "s"), True)
            db.execute("ROLLBACK TO s")
            db.execute("RELEASE s")
            assert (db.saved(), db.conn.in_transaction) == (BEFORE, True)
            if fail:
                raise ValueError("undo")

        return body

    with pytest.raises(ValueError):
        transaction(db.ctx, write(fail=True))
    assert (db.saved(), db.conn.in_transaction) == (BEFORE, False)
    transaction(db.ctx, write(), TransactionOptions(rollback_only=True))
    assert (db.saved(), db.conn.in_transaction) == (BEFORE, False)
    transaction(db.ctx, write())
    assert (db.saved(), db.conn.in_transaction) == (after, False)


def test_the_transaction_of_the_application_is_that_of_its_own_connection(open_db):
    """A routed write runs on the writer of its pool, not on the driver the context also holds."""
    mine, writer = open_db({}), open_db({"isolation_level": None})

    class Pool(ConnectionPool):
        def acquire(self):
            return writer.conn

        def release(self, conn, destroy=False):
            pass

    routing = RoutingConfig(ConnectionRegistry.from_default(single_pool_pair(Pool())).build(), WriterStickyClock())
    ctx = ExecutionContext(mine.driver, MiddlewareChain(), routing=routing)
    insert = lambda: rt.execute("INSERT INTO t (id) VALUES (?)", (3,))
    mine.conn.execute("BEGIN")
    with pytest.raises(WriteOutsideTransactionError):
        with_leaf_transport(ctx, "sqlite", insert)
    with_leaf_transport(ctx, "sqlite", lambda: transaction(ctx, insert, None, "sqlite"))
    mine.conn.execute("COMMIT")
    assert (mine.saved(), writer.saved()) == (BEFORE, [*BEFORE, (3, None)])


def test_the_transaction_of_a_task_is_not_that_of_the_task_beside_it(open_db):
    dbs = [open_db({}), open_db({})]

    async def request(db, id_):
        for i in range(3):
            transaction(db.ctx, lambda: db.execute("INSERT INTO t (id) VALUES (?)", (id_ + i,)))
            await asyncio.sleep(0)
            with pytest.raises(WriteOutsideTransactionError):
                db.execute("INSERT INTO t (id) VALUES (?)", (id_ + 5,))
            await asyncio.sleep(0)

    async def main():
        await asyncio.gather(*[request(db, id_) for id_ in (10, 20) for db in dbs])

    asyncio.run(main())
    for db in dbs:
        assert db.saved() == [*BEFORE, *[(i, None) for i in (10, 11, 12, 20, 21, 22)]]


@needs_312
@every_write
def test_autocommit_false_leaves_the_commit_to_the_application(open_db, sql, params, after):
    db = open_db({"autocommit": False})
    db.execute(sql, params)
    assert (db.saved(), db.conn.in_transaction) == (BEFORE, True)
    db.conn.commit()
    assert db.saved() == after
    db.query("UPDATE t SET name = 'q' WHERE id = 2 RETURNING id, name", (), True)
    db.conn.rollback()
    assert db.saved() == after
    with pytest.raises(sqlite3.OperationalError):  # it already has a transaction open
        transaction(db.ctx, lambda: None)
