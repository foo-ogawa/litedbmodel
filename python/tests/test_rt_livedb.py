"""``litedbmodel_runtime.rt`` on real SQLite, PostgreSQL and MySQL: the statements a generated module runs,
the connection they run on, the values their cells become, and the failures they raise.

The PostgreSQL and MySQL legs are gated behind LITEDBMODEL_TX_ISOLATION=1 (the shared live-DB gate).
"""

from __future__ import annotations

import contextvars
import os
import sqlite3
import threading

import pytest

from litedbmodel_runtime import (
    ConnectionConfig,
    ConnectionSetup,
    ExecutionContext,
    MiddlewareChain,
    MysqlDriver,
    PostgresDriver,
    SqliteDriver,
    StatementIntent,
    TransactionClosedError,
    TransactionOptions,
    build_routing_config,
    clear_middlewares,
    context_for_driver,
    create_middleware,
    execute,
    mysql_pool_factory,
    pg_pool_factory,
    raw_execute,
    raw_query,
    rt,
    run,
    sql_failure_of,
    transaction,
    use,
    with_leaf_transport,
    with_middleware_scope,
    with_transaction,
    with_writer,
)

LIVE = os.environ.get("LITEDBMODEL_TX_ISOLATION") == "1"
needs_db = pytest.mark.skipif(not LIVE, reason="set LITEDBMODEL_TX_ISOLATION=1 + docker up")
EVERY_DB = ["sqlite", pytest.param("postgres", marks=needs_db), pytest.param("mysql", marks=needs_db)]
SERVERS = [pytest.param("postgres", marks=needs_db), pytest.param("mysql", marks=needs_db)]

T = f"scp_rt_py_{os.getpid()}"


def _target(db):
    if db == "postgres":
        return dict(
            host=os.environ.get("TEST_DB_HOST", "localhost"),
            port=int(os.environ.get("TEST_DB_PORT", "5433")),
            user=os.environ.get("TEST_DB_USER", "testuser"),
            password=os.environ.get("TEST_DB_PASSWORD", "testpass"),
            database=os.environ.get("TEST_DB_NAME", "testdb"),
        )
    return dict(
        host=os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"),
        port=int(os.environ.get("TEST_MYSQL_PORT", "3307")),
        user=os.environ.get("TEST_MYSQL_USER", "testuser"),
        password=os.environ.get("TEST_MYSQL_PASSWORD", "testpass"),
        database=os.environ.get("TEST_MYSQL_DB", "testdb"),
    )


def _open(db):
    if db == "sqlite":
        # Threads share the ONE connection; the transaction's lock is what keeps their statements apart.
        return SqliteDriver(sqlite3.connect(":memory:", isolation_level=None, check_same_thread=False))
    target = _target(db)
    connect = PostgresDriver.connect if db == "postgres" else MysqlDriver.connect
    return connect(dbname=target.pop("database"), **target)


class _Db:
    def __init__(self, name):
        self.name = name
        self.driver = _open(name)
        self.ctx = context_for_driver(self.driver)

    def ddl(self, *statements):
        for sql in statements:
            self.driver.run(sql, ())

    def bound(self, fn, ctx=None):
        return with_leaf_transport(ctx or self.ctx, self.name, fn)

    def written(self, fn, ctx=None):
        """:meth:`bound`, in a transaction of its own."""
        return self.bound(lambda: transaction(ctx or self.ctx, fn, None, self.name), ctx)


@pytest.fixture
def db(request):
    d = _Db(request.param)
    d.ddl(f"DROP TABLE IF EXISTS {T}")
    yield d
    clear_middlewares()
    d.ddl(f"DROP TABLE IF EXISTS {T}_child", f"DROP TABLE IF EXISTS {T}")
    d.driver.close()


every_db = pytest.mark.parametrize("db", EVERY_DB, indirect=True)
servers = pytest.mark.parametrize("db", SERVERS, indirect=True)

_USERS = f"CREATE TABLE {T} (id INTEGER PRIMARY KEY, email VARCHAR(64) NOT NULL UNIQUE, name VARCHAR(64))"
_COLS = ("id", "email", "name")
_INSERT = f"INSERT INTO {T} (id, email, name) VALUES (?, ?, ?)"
_SELECT = f"SELECT id, email, name FROM {T}"


def _users(d, n=3):
    d.ddl(_USERS)
    d.written(lambda: [rt.execute(_INSERT, (i, f"u{i}@x", None if i == 2 else f"n{i}")) for i in range(1, n + 1)])


# ── What a generated module looks like ───────────────────────────────────────


def _step(node, fn):
    try:
        return fn()
    except Exception as e:
        raise rt.BehaviorError("OP_FAILED", f"operation '{node}' failed under 'fail' policy: {e}") from e


def _typed(rows):
    out = []
    for id, email, name in rows:
        if type(email) is not str:
            email = rt.to_string(email, "UserRow", "email", "string")
        if type(id) is not int:
            id = rt.to_int(id, "UserRow", "id", "int")
        if name is not None and type(name) is not str:
            name = rt.to_string(name, "UserRow", "name", "opt(string)")
        out.append({"email": email, "id": id, "name": name})
    return out


# ── Statements ────────────────────────────────────────────────────────────────


@every_db
def test_rows_come_back_as_tuples(db):
    _users(db)
    rows = db.bound(lambda: rt.query(f"{_SELECT} WHERE id >= ? ORDER BY id", (2,), _COLS))
    assert [tuple(r) for r in rows] == [(2, "u2@x", None), (3, "u3@x", "n3")]
    assert all(type(r) is tuple for r in rows)
    assert _typed(rows)[0] == {"email": "u2@x", "id": 2, "name": None}
    assert len(db.bound(lambda: rt.query(f"{_SELECT} WHERE id = ?", (9,), _COLS))) == 0
    assert db.bound(lambda: rt.one_or_none(rt.query(f"{_SELECT} WHERE id = ?", (9,), _COLS))) is None
    assert db.bound(lambda: rt.one_or_none(rt.query(f"{_SELECT} WHERE id = ?", (1,), _COLS))) == (1, "u1@x", "n1")


@every_db
def test_a_write_returns_its_summary(db):
    _users(db)
    assert db.written(lambda: rt.execute(f"UPDATE {T} SET name = ? WHERE id > ?", ("x", 1)))["changes"] == 2
    if db.name != "postgres":  # PostgreSQL reports no insert id
        assert db.written(lambda: rt.execute(f"INSERT INTO {T} (id, email) VALUES (?, ?)", (7, "u7@x")))["changes"] == 1
    assert db.written(lambda: rt.execute(f"DELETE FROM {T} WHERE id = ?", (99,)))["changes"] == 0


@every_db
def test_a_write_returning_rows(db):
    _users(db)
    hint = " /*scp:pk=id;ai=*/" if db.name == "mysql" else ""
    returning = " RETURNING id, email, name" + hint
    row = db.written(lambda: rt.exactly_one(rt.query(_INSERT + returning, (8, "u8@x", None), _COLS, write=True)))
    assert row == (8, "u8@x", None)
    rows = db.written(lambda: rt.query(f"UPDATE {T} SET name = ? WHERE id < ?{returning}", ("y", 3), _COLS, write=True))
    assert sorted(rows) == [(1, "u1@x", "y"), (2, "u2@x", "y")]
    rows = db.written(lambda: rt.query(f"DELETE FROM {T} WHERE id = ?{returning}", (1,), _COLS, write=True))
    assert list(rows) == [(1, "u1@x", "y")]


@every_db
@pytest.mark.parametrize("key", ["generated", "given"])
def test_an_upsert_that_changes_nothing_returns_its_row(db, key):
    auto = {"sqlite": "INTEGER PRIMARY KEY", "postgres": "SERIAL PRIMARY KEY", "mysql": "INT AUTO_INCREMENT PRIMARY KEY"}
    if key == "generated":
        db.ddl(f"CREATE TABLE {T} (id {auto[db.name]}, email VARCHAR(64) NOT NULL UNIQUE, name VARCHAR(64))")
        cols, conflict, args, hint = "email, name", "email", ("a@x", "a"), "pk=id;ai=id;conflict=email"
    else:
        db.ddl(_USERS)
        cols, conflict, args, hint = "id, email, name", "id", (1, "a@x", "a"), "pk=id;ai=;conflict=id"
    sql = f"INSERT INTO {T} ({cols}) VALUES ({', '.join('?' for _ in args)})"
    if db.name == "mysql":
        sql += f" ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name) RETURNING email, name /*scp:{hint}*/"
    else:
        sql += f" ON CONFLICT ({conflict}) DO UPDATE SET email = excluded.email, name = excluded.name RETURNING email, name"
    for _ in range(2):
        assert db.written(lambda: rt.exactly_one(rt.query(sql, args, ("email", "name"), write=True))) == ("a@x", "a")


@every_db
def test_another_number_of_rows_is_a_step_failure(db):
    _users(db)
    many = lambda: _step("n0", lambda: rt.one_or_none(rt.query(_SELECT, (), _COLS)))
    with pytest.raises(rt.BehaviorError, match="'n0' failed under 'fail' policy: expected at most 1 row, got more$") as e:
        db.bound(many)
    assert e.value.code == "OP_FAILED" and sql_failure_of(e.value) is None


@every_db
def test_a_question_mark_in_a_literal_is_text(db):
    row = db.bound(lambda: rt.exactly_one(rt.query("SELECT 'a?%' AS a, ? AS b", ("x",), ("a", "b"))))
    assert row == ("a?%", "x")


@every_db
def test_the_dict_path_and_the_tuple_path_read_the_same_rows(db):
    _users(db)
    assert execute(db.ctx, _SELECT, []) == [dict(zip(_COLS, r)) for r in db.bound(lambda: rt.query(_SELECT, (), _COLS))]


# ── The connection a scope runs on ────────────────────────────────────────────


def _count(d):
    return execute(context_for_driver(d.driver), f"SELECT COUNT(*) AS n FROM {T}", [])[0]["n"]


@every_db
def test_a_transaction_takes_over_the_open_scope(db):
    _users(db, 1)
    insert = lambda i: rt.execute(_INSERT, (i, f"u{i}@x", None))
    seen = lambda: len(rt.query(_SELECT, (), _COLS))

    def scope():
        assert seen() == 1

        def body():
            insert(2)
            transaction(db.ctx, lambda: insert(3), None, db.name)  # joins
            db.bound(lambda: insert(4))  # a scope opened inside it runs on it too
            return seen()

        assert transaction(db.ctx, body, None, db.name) == 4
        assert seen() == 4

        def failing():
            insert(5)
            raise KeyError("app")

        with pytest.raises(KeyError):
            transaction(db.ctx, failing, None, db.name)
        assert seen() == 4  # rolled back, and the scope is back on its own connection
        assert transaction(db.ctx, lambda: insert(6), TransactionOptions(rollback_only=True), db.name)["changes"] == 1
        assert seen() == 4

    db.bound(scope)
    # The scope opened inside the transaction only.
    with_transaction(db.ctx, lambda _tx: db.bound(lambda: insert(7)))
    assert _count(db) == 5


@every_db
def test_a_transaction_on_another_database_leaves_the_scope_alone(db):
    _users(db, 1)
    other = _Db("sqlite")
    other.ddl(_USERS)
    read = lambda: [r[0] for r in rt.query("SELECT id FROM " + T, (), ("id",))]
    assert db.bound(lambda: transaction(other.ctx, lambda: (read(), other.bound(read)), None, "sqlite")) == ([1], [])


@every_db
def test_a_statement_that_outlives_its_transaction_is_refused(db):
    _users(db, 1)
    leaked = []
    db.bound(lambda: transaction(db.ctx, lambda: leaked.append(contextvars.copy_context()), None, db.name))
    for call in (
        lambda: rt.execute(_INSERT, (2, "leak@x", None)),
        lambda: rt.query(_SELECT, (), _COLS),
    ):
        with pytest.raises(TransactionClosedError):
            leaked[0].run(call)
    assert _count(db) == 1


@every_db
def test_two_threads_share_one_transaction(db):
    """Each statement of the transaction has its rows received before the next one starts."""
    _users(db, 200)
    failures = []

    def body():
        def reader(mod):
            try:
                for i in range(1, 101):
                    rows = rt.query(f"{_SELECT} WHERE id <= ? ORDER BY id", (i,), _COLS)
                    assert [r[0] for r in rows] == list(range(1, i + 1))
                    assert rt.execute(f"UPDATE {T} SET name = ? WHERE id = ?", (f"t{mod}-{i}", i * 2 - mod))["changes"] == 1
            except BaseException as e:  # noqa: BLE001 — reported by the main thread
                failures.append(e)

        threads = [threading.Thread(target=contextvars.copy_context().run, args=(reader, m)) for m in (0, 1)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(60)
        assert not any(t.is_alive() for t in threads)

    db.bound(lambda: transaction(db.ctx, body, None, db.name))
    assert failures == []
    names = [r[0] for r in db.bound(lambda: rt.query(f"SELECT name FROM {T} ORDER BY id", (), ("name",)))]
    assert names == [f"t{i % 2}-{(i + 1) // 2}" for i in range(1, 201)]


@every_db
def test_a_statement_runs_while_the_rows_of_another_are_read(db):
    _users(db)
    done = []

    def body():
        for id_, _email, _name in rt.query(f"{_SELECT} ORDER BY id", (), _COLS):
            assert rt.execute(f"UPDATE {T} SET name = ? WHERE id = ?", (f"r{id_}", id_))["changes"] == 1
            done.append(rt.query(f"SELECT name FROM {T} WHERE id = ?", (id_,), ("name",))[0][0])

    worker = threading.Thread(
        target=lambda: db.bound(lambda: transaction(db.ctx, body, None, db.name)), daemon=True
    )
    worker.start()
    worker.join(20)
    assert not worker.is_alive() and done == ["r1", "r2", "r3"]


def _routed(db) -> tuple:
    """A routed context with a reader pool, a writer pool and a second named connection."""
    factory = pg_pool_factory() if db.name == "postgres" else mysql_pool_factory()
    setup = ConnectionSetup(
        pool_factory=factory, config=ConnectionConfig(driver=db.name, **_target(db.name)), separate_writer=True
    )
    named = ConnectionSetup(
        pool_factory=factory, config=ConnectionConfig(driver=db.name, **_target(db.name)), name="other"
    )
    routing, close = build_routing_config([setup, named])
    return ExecutionContext(None, MiddlewareChain(), routing=routing), close


@servers
def test_a_routed_scope_picks_the_pool_per_statement(db):
    _users(db, 1)
    ctx, close = _routed(db)
    pair, other = ctx.routing.registry.pair_for(None), ctx.routing.registry.pair_for("other").reader
    used = []
    for name, pool in (("reader", pair.reader), ("writer", pair.writer), ("other", other)):
        pool._pool = _Recording(pool._pool, name, used)
    hint = " /*scp:pk=id;ai=*/" if db.name == "mysql" else ""
    read = lambda **kw: rt.query(_SELECT, (), _COLS, **kw)
    insert = lambda i: rt.query(f"{_INSERT} RETURNING id{hint}", (i, f"u{i}@x", None), ("id",), write=True)
    try:

        def scope():
            read()
            with_writer(read)
            read(db="other")
            read()
            transaction(ctx, lambda: (read(), insert(2), rt.execute(f"UPDATE {T} SET name = ?", ("z",))), None, db.name)
            return read()  # within the sticky window of the commit

        assert [r[2] for r in db.bound(scope, ctx)] == ["z", "z"]
        assert used == ["reader", "writer", "other", "reader", "writer", "writer"]
        with pytest.raises(ValueError, match="no connection registered under name 'nope'"):
            db.bound(lambda: read(db="nope"), ctx)
        with pytest.raises(ValueError, match="names connection 'other'"):
            db.bound(lambda: transaction(ctx, lambda: read(db="other"), None, db.name), ctx)
    finally:
        close()
    with pytest.raises(ValueError, match="names connection 'other'"):
        db.bound(lambda: read(db="other"))


class _Recording:
    def __init__(self, pool, name, used):
        self._pool, self._name, self._used = pool, name, used

    def acquire(self):
        self._used.append(self._name)
        return self._pool.acquire()

    def __getattr__(self, name):
        return getattr(self._pool, name)


# ── Middleware ────────────────────────────────────────────────────────────────


@every_db
def test_a_middleware_sees_and_replaces_dict_rows(db):
    _users(db, 2)
    seen = []

    def hook(state, next_, sql, params):
        rows = next_(sql, params)
        if not isinstance(rows, list):
            seen.append((sql, rows.changes))
            return rows
        seen.append((sql, [dict(r) for r in rows]))
        return [{"added": 1, **dict(reversed(list(r.items()))), "name": "mw"} for r in rows]

    select = f"{_SELECT} WHERE id = ?"

    def scope():
        assert list(rt.query(select, (1,), _COLS)) == [(1, "u1@x", "n1")]
        unregister = use(create_middleware(execute=hook))  # from the next statement on
        assert list(rt.query(select, (1,), _COLS)) == [(1, "u1@x", "mw")]
        assert list(rt.query(select, (1,), ("name", "added", "id"))) == [("mw", 1, 1)]
        update = lambda: rt.execute(f"UPDATE {T} SET name = ? WHERE id = ?", ("q", 1))["changes"]
        assert transaction(db.ctx, update, None, db.name) == 1
        transaction(db.ctx, lambda: rt.query(select, (2,), _COLS), None, db.name)
        unregister()
        assert list(rt.query(select, (1,), _COLS)) == [(1, "u1@x", "q")]

    db.bound(scope)
    text = select.replace("?", "$1") if db.name == "postgres" else select
    assert seen[0] == (text, [{"id": 1, "email": "u1@x", "name": "n1"}])
    assert [s for s, _ in seen[2:]] == ["BEGIN", seen[3][0], "COMMIT", "BEGIN", text, "COMMIT"]
    assert seen[3][0].startswith("UPDATE") and seen[3][1] == 1


@every_db
def test_a_row_a_middleware_left_without_a_column(db):
    _users(db, 1)

    def scope():
        use(create_middleware(execute=lambda st, next_, sql, params: [{"id": 1}]))
        ((id_, email, name),) = rt.query(_SELECT, (), _COLS)
        return id_, email, rt.to_string(name, "UserRow", "name", "opt(string)")

    id_, email, name = db.bound(lambda: with_middleware_scope(scope))
    assert (id_, name) == (1, None)
    with pytest.raises(rt.BehaviorError, match="email: required field is absent"):
        rt.to_string(email, "UserRow", "email", "string")


@every_db
def test_a_context_with_its_own_middleware(db):
    _users(db, 1)
    seen = []
    own = ExecutionContext(db.driver, MiddlewareChain([lambda sql, params, next_: (seen.append(sql), next_(sql, params))[1]]))
    assert len(db.bound(lambda: rt.query(_SELECT, (), _COLS), own)) == 1
    db.written(lambda: rt.execute(f"DELETE FROM {T}", ()), own)
    assert seen[1:] == ["BEGIN", f"DELETE FROM {T}", "COMMIT"]


@every_db
def test_a_callers_own_driver_is_driven_through_prepare(db):
    _users(db, 1)
    prepared = []

    class Own:
        def prepare(self, sql):
            prepared.append(sql)
            inner = db.driver.prepare(sql)

            class Statement:
                run = staticmethod(inner.run)

                @staticmethod
                def all(params):
                    return [dict(reversed(list(r.items()))) for r in inner.all(params)]

            return Statement

        def begin_tx(self):
            return db.driver.begin_tx()

    own = context_for_driver(Own())
    read = lambda: list(rt.query(_SELECT, (), _COLS))
    assert db.bound(read, own) == [(1, "u1@x", "n1")]
    assert db.bound(lambda: transaction(own, read, None, db.name), own) == [(1, "u1@x", "n1")]
    assert db.written(lambda: rt.execute(f"UPDATE {T} SET name = NULL", ()), own)["changes"] == 1
    assert raw_execute(own, f"UPDATE {T} SET name = NULL").row_count == 1
    assert len(prepared) == 2


# ── Values ────────────────────────────────────────────────────────────────────

_S, _I, _F, _B, _G, _D = rt.to_string, rt.to_int, rt.to_float, rt.to_bool, rt.to_flag, rt.to_decimal

# db: [(column type, SQL literal, cell function, value)]
VALUES = {
    "postgres": [
        ("numeric(12,2)", "500.00", _S, "500.00"),
        ("numeric", "12345678901234567890.123456789", _S, "12345678901234567890.123456789"),
        ("numeric", "'NaN'", _S, "NaN"),
        ("boolean", "true", _B, True),
        ("json", """'{"a": 1, "b": [true, null, 1.0]}'""", _S, '{"a": 1, "b": [true, null, 1.0]}'),
        ("jsonb", """'{"b": [true, null, 1.0], "a": 1}'""", _S, '{"a": 1, "b": [true, null, 1.0]}'),
        ("json", "'null'", _S, "null"),
        ("jsonb", """'"s"'""", _S, '"s"'),
        ("uuid", "'6BA7B811-9DAD-11D1-80B4-00C04FD430C8'", _S, "6ba7b811-9dad-11d1-80b4-00c04fd430c8"),
        ("date", "'2026-06-01'", _S, "2026-06-01"),
        ("date", "'0044-03-15 BC'", _S, "0044-03-15 BC"),
        ("date", "'infinity'", _S, "infinity"),
        ("timestamp", "'2026-06-01 04:30:00'", _S, "2026-06-01 04:30:00"),
        ("timestamp", "'2026-06-01 04:30:00.5'", _S, "2026-06-01 04:30:00.5"),
        ("timestamp", "'12026-01-01 10:00:00'", _S, "12026-01-01 10:00:00"),
        ("timestamptz", "'2026-06-01 04:30:00.5+00'", _S, "2026-06-01 04:30:00.5+00"),
        ("timestamptz", "'-infinity'", _S, "-infinity"),
        ("time", "'08:05:00.25'", _S, "08:05:00.25"),
        ("time", "'24:00:00'", _S, "24:00:00"),
        ("timetz", "'08:05:00+09'", _S, "08:05:00+09"),
        ("interval", "'1 mon'", _S, "1 mon"),
        ("interval", "'1 day 02:00:00'", _S, "1 day 02:00:00"),
        ("bytea", r"'\x616263'", _S, "abc"),
        ("real", "1.1", _F, 1.1),
        ("bigint", "9223372036854775807", _I, 9223372036854775807),
        ("integer[]", "'{1,2}'", None, [1, 2]),
        ("bigint[]", "'{}'", None, []),
        ("text[]", """'{a,"b,c"}'""", None, ["a", "b,c"]),
        ("boolean[]", "'{t,f}'", None, [True, False]),
        ("double precision[]", "'{1.1,2}'", None, [1.1, 2.0]),
        ("numeric[]", "'{500.00,1.5}'", None, ["500.00", "1.5"]),
        ("timestamp[]", """'{"2026-06-01 04:30:00.5"}'""", None, ["2026-06-01 04:30:00.5"]),
        ("date[]", "'{2026-06-01}'", None, ["2026-06-01"]),
        ("uuid[]", "'{6ba7b810-9dad-11d1-80b4-00c04fd430c8}'", None, ["6ba7b810-9dad-11d1-80b4-00c04fd430c8"]),
        ("jsonb[]", """array['{"a": 1}'::jsonb]""", None, ['{"a": 1}']),
    ],
    "mysql": [
        ("DECIMAL(12,2)", "500.00", _S, "500.00"),
        ("DECIMAL(40,10)", "12345678901234567890.123456789", _S, "12345678901234567890.1234567890"),
        ("BOOLEAN", "TRUE", _G, True),
        ("TINYINT(1)", "0", _G, False),
        ("TINYINT(1)", "2", _I, 2),
        ("JSON", """'{"a": 1, "b": [true, null, 1.0]}'""", _S, '{"a": 1, "b": [true, null, 1.0]}'),
        ("JSON", "'null'", _S, "null"),
        ("DATE", "'2026-06-01'", _S, "2026-06-01"),
        ("DATETIME", "'2026-06-01 04:30:00'", _S, "2026-06-01 04:30:00"),
        ("DATETIME(3)", "'2026-06-01 04:30:00.5'", _S, "2026-06-01 04:30:00.500"),
        ("DATETIME(6)", "'2026-06-01 04:30:00.5'", _S, "2026-06-01 04:30:00.500000"),
        ("DATETIME(6)", "'2026-06-01 04:30:00'", _S, "2026-06-01 04:30:00.000000"),
        ("TIMESTAMP(6) NULL", "'2026-06-01 04:30:00.5'", _S, "2026-06-01 04:30:00.500000"),
        ("TIME", "'08:05:00'", _S, "08:05:00"),
        ("TIME", "'-01:00:00'", _S, "-01:00:00"),
        ("TIME", "'24:00:00'", _S, "24:00:00"),
        ("TIME(6)", "'100:05:00.25'", _S, "100:05:00.250000"),
        ("FLOAT", "1.1", _F, 1.1),
        ("BIGINT UNSIGNED", "9223372036854775807", _I, 9223372036854775807),
    ],
    "sqlite": [
        ("DECIMAL(12,2)", "'12.50'", _D, "12.5"),
        ("DECIMAL(12,2)", "'28.00'", _D, "28"),
        ("NUMERIC", "1e21", _D, "1e+21"),
        ("NUMERIC", "-0.0", _D, "0"),
        ("NUMERIC", "'n/a'", _D, "n/a"),
        ("JSON", "'1'", _D, "1"),
        ("JSON", """'{"a": 1}'""", _D, '{"a": 1}'),
        ("BOOLEAN", "1", _G, True),
        ("BOOLEAN", "0", _G, False),
        ("DATETIME", "'2026-06-01T04:30:00Z'", _S, "2026-06-01T04:30:00Z"),
        ("INTEGER", "9223372036854775807", _I, 9223372036854775807),
        ("REAL", "2", _F, 2.0),
    ],
}


@every_db
@pytest.mark.parametrize("via", ["driver", "pool factory"])
def test_values(db, via):
    """Each cell as its column's contract value, over both ways the runtime opens a connection."""
    if via == "pool factory" and db.name == "sqlite":
        via = "driver"
    ctx, close = (db.ctx, lambda: None) if via == "driver" else _routed(db)
    wrong = []
    try:
        for i, (ddl, literal, read, value) in enumerate(VALUES[db.name]):
            db.ddl(f"DROP TABLE IF EXISTS {T}", f"CREATE TABLE {T} (id INTEGER, v{i} {ddl})",
                   f"INSERT INTO {T} VALUES (1, {literal}), (2, NULL)")
            (cell,), (null,) = db.bound(lambda: rt.query(f"SELECT v{i} FROM {T} ORDER BY id", (), (f"v{i}",)), ctx)
            got = cell if read is None or type(cell) is type(value) else read(cell, "Row", "v", "opt(x)")
            if got != value or type(got) is not type(value) or null is not None:
                wrong.append((ddl, literal, got, value))
    finally:
        close()
    assert wrong == []


_WIDE = [(1, 2**63, 2**63), (2, 2**64 - 1, 10**25), (3, 2**63 - 1, -(10**25))]


@pytest.mark.parametrize("db", [pytest.param("mysql", marks=needs_db)], indirect=True)
@pytest.mark.parametrize("write", ["createMany", "upsert", "updateMany"])
def test_a_batch_saves_an_integer_beyond_64_bits_as_it_is(db, write):
    source = "JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', u DECIMAL(65,30) PATH '$.u', d DECIMAL(65,30) PATH '$.d'))"
    insert = f"INSERT INTO {T} (id, u, d) SELECT jt.id, jt.u, jt.d FROM {source} jt"
    statement = {
        "createMany": insert,
        "upsert": f"{insert} ON DUPLICATE KEY UPDATE u = VALUES(u), d = VALUES(d)",
        "updateMany": f"UPDATE {T} AS t JOIN {source} AS v ON t.id = v.id SET t.u = v.u, t.d = v.d",
    }[write]
    db.ddl(f"CREATE TABLE {T} (id INTEGER PRIMARY KEY, u BIGINT UNSIGNED, d DECIMAL(40,0))")
    if write != "createMany":
        db.ddl(f"INSERT INTO {T} VALUES (1, 0, 0), (2, 0, 0), (3, 0, 0)")
    rows = rt.json_array_numbers([{"id": i, "u": u, "d": d} for i, u, d in _WIDE])
    db.written(lambda: rt.execute(statement, (rows,)))
    saved = db.bound(lambda: rt.query(f"SELECT id, CAST(u AS CHAR) AS u, CAST(d AS CHAR) AS d FROM {T} ORDER BY id", (), ("id", "u", "d")))
    assert [tuple(row) for row in saved] == [(i, str(u), str(d)) for i, u, d in _WIDE]


@pytest.mark.parametrize("db", [pytest.param("mysql", marks=needs_db)], indirect=True)
@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_a_batch_with_nan_or_an_infinity_fails(db, value):
    db.ddl(f"CREATE TABLE {T} (id INTEGER PRIMARY KEY, d DOUBLE)")
    # IGNORE turns the failure of a value into another value; the one of the JSON text stays.
    statement = f"INSERT IGNORE INTO {T} (id, d) SELECT jt.id, JSON_UNQUOTE(jt.d) FROM JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', d JSON PATH '$.d')) jt"
    with pytest.raises(Exception, match="Invalid JSON text"):
        db.written(lambda: rt.execute(statement, (rt.json_array_numbers([{"id": 1, "d": 1.5}, {"id": 2, "d": value}]),)))
    assert not db.bound(lambda: rt.query(f"SELECT id FROM {T}", (), ("id",)))


@servers
def test_a_key_beyond_64_bits_finds_its_own_row(db):
    db.ddl(f"CREATE TABLE {T} (id INTEGER PRIMARY KEY, d DECIMAL(40,0))", *[f"INSERT INTO {T} VALUES ({i}, {d})" for i, _, d in _WIDE])
    keys = {
        "postgres": "(id, d) IN (SELECT (k ->> 0)::int, (k ->> 1)::numeric FROM json_array_elements(?::json) AS k)",
        "mysql": "(id, d) IN (SELECT a, b FROM JSON_TABLE(?, '$[*]' COLUMNS(a DECIMAL(65,30) PATH '$[0]', b DECIMAL(65,30) PATH '$[1]')) AS k)",
    }[db.name]
    encode = rt.json_array if db.name == "postgres" else rt.json_array_numbers
    for i, _, d in _WIDE:
        found = db.bound(lambda: rt.query(f"SELECT id FROM {T} WHERE {keys}", (encode([(i, d), (i, d + 1)]),), ("id",)))
        assert [tuple(row) for row in found] == [(i,)]


@pytest.mark.parametrize("db", [pytest.param("mysql", marks=needs_db)], indirect=True)
@pytest.mark.parametrize("via", ["driver", "pool factory", "middleware"])
def test_an_unsigned_integer_beyond_64_bits_is_a_mismatch(db, via):
    """Such a cell is not an ``int`` by class, so the generated module calls ``to_int``. Hand-written SQL reads the number."""
    db.ddl(f"CREATE TABLE {T} (id INT, v BIGINT UNSIGNED, w BIGINT UNSIGNED)",
           f"INSERT INTO {T} VALUES (1, {2**63 - 1}, NULL), (2, {2**63}, 7), (3, {2**64 - 1}, 7)")
    ctx, close = _routed(db) if via == "pool factory" else (db.ctx, lambda: None)

    def body():
        if via == "middleware":
            use(create_middleware(execute=lambda st, next_, sql, params: next_(sql, params)))
        first, *beyond = db.bound(lambda: rt.query(f"SELECT id, v, w FROM {T} ORDER BY id", (), ("id", "v", "w")), ctx)
        assert first == (1, 2**63 - 1, None) and type(first[1]) is int
        assert len(beyond) == 2
        for (id_, v, w), number in zip(beyond, (2**63, 2**64 - 1)):
            assert (type(id_), type(w)) == (int, int) and type(v) is not int
            with pytest.raises(rt.BehaviorError) as e:
                rt.to_int(v, "Row", "v", "opt(int)")
            assert (e.value.code, e.value.detail["actualWireType"], e.value.detail["rawValue"]) == ("TYPE_MISMATCH", "int", str(number))
            assert rt.to_float(v, "Row", "v", "float") == float(number)
            assert raw_query(ctx, f"SELECT v FROM {T} WHERE v = ?", [v]) == [{"v": number}]

    try:
        with_middleware_scope(body)
    finally:
        close()


@servers
def test_the_dict_path_reads_the_same_text(db):
    """``execute`` — the seam the older leaves and ``raw_query`` run on — hands over the same values."""
    wrong = []
    for i, (ddl, literal, read, value) in enumerate(VALUES[db.name]):
        if read is _G:
            continue  # an integer until its declared type is known
        db.ddl(f"DROP TABLE IF EXISTS {T}", f"CREATE TABLE {T} (v{i} {ddl})", f"INSERT INTO {T} VALUES ({literal})")
        got = execute(db.ctx, f"SELECT v{i} FROM {T}", [])
        if got != [{f"v{i}": value}]:
            wrong.append((ddl, literal, got, value))
    assert wrong == []


@pytest.mark.parametrize("db", [pytest.param("postgres", marks=needs_db)], indirect=True)
def test_a_timestamptz_carries_the_sessions_offset(db):
    def body():
        rt.query("SELECT set_config('TimeZone', 'Asia/Tokyo', true) AS v", (), ("v",))
        return rt.query("SELECT '2026-06-01 04:30:00.5+00'::timestamptz AS v", (), ("v",))[0][0]

    assert db.bound(lambda: transaction(db.ctx, body, None, db.name)) == "2026-06-01 13:30:00.5+09"


@pytest.mark.parametrize("db", [pytest.param("postgres", marks=needs_db)], indirect=True)
def test_a_float_parameter_has_the_type_of_its_column(db):
    db.ddl(f"CREATE TABLE {T} (f4 real, f8 double precision, n numeric, i integer)")
    insert = f"INSERT INTO {T} (f4, f8, n, i) VALUES (?, ?, ?, ?)"
    db.written(lambda: rt.execute(insert, (1.1, 1.1, 1.1, 2.0)))
    db.written(lambda: rt.execute(insert, (float("inf"), float("-inf"), float("nan"), -3.0)))
    db.written(lambda: rt.execute(insert, (1e-7, 1e300, 1e20, None)))
    count = lambda where, *args: db.bound(lambda: rt.query(f"SELECT count(*) AS n FROM {T} WHERE {where}", args, ("n",)))[0][0]
    assert [count(f"{c} = ?", 1.1) for c in ("f4", "f8", "n")] == [1, 1, 1]
    assert count("f4 = ANY(?)", [1.1, 5.0]) == 1 and count("i = ?", 2.0) == 1 and count("i = ?", -3.0) == 1
    assert count("f4 = ?", 1e-7) == 1 and count("f8 = ?", 1e300) == 1 and count("n = ?", 1e20) == 1
    assert count("f4 = ? AND f8 = ? AND n = ?", float("inf"), float("-inf"), float("nan")) == 1


@every_db
def test_an_update_counts_the_rows_it_matched(db):
    _users(db)
    update = lambda: rt.execute(f"UPDATE {T} SET name = ? WHERE id < ?", ("same", 3))["changes"]
    assert db.written(lambda: (update(), update())) == (2, 2)
    assert run(db.ctx, f"UPDATE {T} SET name = 'same' WHERE id < 3", [], StatementIntent(write=True)).changes == 2


def test_an_in_memory_sqlite_connection_enforces_foreign_keys():
    driver = SqliteDriver.in_memory(["CREATE TABLE p (id INTEGER PRIMARY KEY)", "CREATE TABLE c (p INTEGER REFERENCES p(id))"])
    with pytest.raises(sqlite3.IntegrityError, match="FOREIGN KEY"):
        run(context_for_driver(driver), "INSERT INTO c VALUES (?)", [1])
    driver.close()


# ── Failures ──────────────────────────────────────────────────────────────────


@every_db
def test_a_constraint_violation_is_told_apart(db):
    if db.name == "sqlite":
        db.ddl("PRAGMA foreign_keys = ON")
    db.ddl(
        f"CREATE TABLE {T} (id INTEGER PRIMARY KEY, email VARCHAR(64) UNIQUE, name VARCHAR(64) NOT NULL, age INTEGER CHECK (age > 0))",
        f"CREATE TABLE {T}_child (p INTEGER NOT NULL, FOREIGN KEY (p) REFERENCES {T}(id))",
        f"INSERT INTO {T} VALUES (1, 'secret-1213', 'n', 1)",
        f"INSERT INTO {T}_child VALUES (1)",
    )
    insert = f"INSERT INTO {T} (id, email, name, age) VALUES (?, ?, ?, ?)"
    drivers = {"sqlite": "sqlite3", "postgres": "psycopg", "mysql": "pymysql"}
    for sql, args, kind, constraint in (
        (insert, (1, "b", "n", 1), "constraint_violation", "unique"),
        (insert, (2, "secret-1213", "n", 1), "constraint_violation", "unique"),
        (insert, (2, "b", None, 1), "constraint_violation", "not_null"),
        (insert, (2, "b", "n", -1), "constraint_violation", "check"),
        (f"INSERT INTO {T}_child VALUES (?)", (9,), "foreign_key_violation", "foreign_key"),
        (f"DELETE FROM {T} WHERE id = ?", (1,), "foreign_key_violation", "foreign_key"),
        ("SELECT nope FROM " + T, (), "driver_error", None),
    ):
        call = lambda: rt.query(sql, args, ("x",), write=True)
        with pytest.raises(rt.BehaviorError) as caught:
            db.written(lambda: _step("n0", call))
        cause = caught.value.__cause__
        assert type(cause).__module__.split(".")[0] == drivers[db.name]  # the driver's own error, as it was raised
        failure = sql_failure_of(caught.value)
        assert (failure.kind, failure.constraint, failure.cause) == (kind, constraint, cause), sql
        direct = sql_failure_of(cause)
        assert (direct.kind, direct.constraint) == (kind, constraint)
        assert str(direct) == (f"[{direct.sqlite_code}] {cause}" if db.name == "sqlite" else str(cause))


@every_db
def test_a_unique_violation_that_quotes_an_error_number_is_not_retried(db):
    db.ddl(f"CREATE TABLE {T} (k VARCHAR(64) PRIMARY KEY)")
    for key in ("1213", "1205", "40001", "40P01", "Lost connection to"):
        insert = lambda: rt.execute(f"INSERT INTO {T} (k) VALUES (?)", (key,))
        db.written(insert)
        runs = []

        def body():
            runs.append(1)
            _step("n0", insert)

        with pytest.raises(rt.BehaviorError):
            db.bound(lambda: transaction(db.ctx, body, TransactionOptions(retry_duration=1), db.name))
        assert len(runs) == 1, key


# ── Array columns ─────────────────────────────────────────────────────────────


_UUID = "3f1c2f0e-0000-4000-8000-000000000001"


@pytest.mark.parametrize(
    "type_, read, element, literal, want",
    [
        ("TEXT", rt.to_string_list, "string", '{a,"b,c","","NULL","q\\"\\\\q",あ}', ["a", "b,c", "", "NULL", 'q"\\q', "あ"]),
        ("INT", rt.to_int_list, "int", "{1,-2147483648}", [1, -(2**31)]),
        ("BIGINT", rt.to_int_list, "int", "{9223372036854775807,-9223372036854775808}", [2**63 - 1, -(2**63)]),
        ("NUMERIC", rt.to_string_list, "string", "{500.00,1.5,NaN}", ["500.00", "1.5", "NaN"]),
        ("REAL", rt.to_float_list, "float", "{1.1,16777216}", [1.1, 16777216.0]),
        ("DOUBLE PRECISION", rt.to_float_list, "float", "{1.1,2,-Infinity}", [1.1, 2.0, float("-inf")]),
        ("BOOLEAN", rt.to_bool_list, "bool", "{t,f}", [True, False]),
        ("TIMESTAMP", rt.to_string_list, "string", '{"2026-06-01 04:30:00.5",infinity}', ["2026-06-01 04:30:00.5", "infinity"]),
        ("TIMESTAMPTZ", rt.to_string_list, "string", '{"2026-06-01 04:30:00.5+00"}', ["2026-06-01 04:30:00.5+00"]),
        ("DATE", rt.to_string_list, "string", "{2026-06-01}", ["2026-06-01"]),
        ("UUID", rt.to_string_list, "string", f"{{{_UUID}}}", [_UUID]),
        ("JSONB", rt.to_string_list, "string", '{"{\\"a\\": [1, null]}",5}', ['{"a": [1, null]}', "5"]),
    ],
)
@pytest.mark.parametrize("db", [pytest.param("postgres", marks=needs_db)], indirect=True)
def test_an_array_column(db, type_, read, element, literal, want):
    db.ddl(f"CREATE TABLE {T} (id INT, v {type_}[])")
    db.driver.run(f"INSERT INTO {T} VALUES (1, $1), (2, '{{}}'), (3, NULL), (4, ARRAY[NULL]::{type_}[]), (5, ARRAY[$2::{type_}[]])", (literal, literal))
    full, empty, none, null, nested = [r[0] for r in db.bound(lambda: rt.query(f"SELECT v FROM {T} ORDER BY id", (), ("v",)))]
    expected = f"opt(arr({element}))"
    got = read(full, "M", "v", expected)
    assert (got, [type(e) for e in got]) == (want, [type(e) for e in want])
    assert got is not full
    assert (read(empty, "M", "v", expected), none) == ([], None)
    for cell in (null, nested):
        with pytest.raises(rt.BehaviorError) as e:
            read(cell, "M", "v", expected)
        assert (e.value.code, e.value.message) == ("TYPE_MISMATCH", f"node 'M': v: expected {expected}, got string")


# ── A statement the application wrote ─────────────────────────────────────────


@pytest.mark.parametrize("db", [pytest.param("postgres", marks=needs_db)], indirect=True)
@pytest.mark.parametrize("routed", [False, True])
def test_the_values_of_numbered_placeholders_go_by_number(db, routed):
    db.ddl(f"CREATE TABLE {T} (id INT, name TEXT)", f"INSERT INTO {T} VALUES (1, 'a'), (2, 'b'), (3, 'c')")
    ctx, close = _routed(db) if routed else (db.ctx, lambda: None)
    rows = lambda sql, params, on=ctx: [tuple(r.values()) for r in raw_query(on, sql, params)]
    try:
        for i in range(2):  # the text is derived once
            assert raw_execute(ctx, f"UPDATE {T} SET name = $2 WHERE id = $1", [1, f"x{i}"]).row_count == 1
            assert rows(f"SELECT name FROM {T} WHERE id = 1", []) == [(f"x{i}",)]
        assert rows("SELECT $3::text AS x, $1::text AS y, $2::text AS z", ["a", "b", "c"]) == [("c", "a", "b")]
        assert rows(f"SELECT id FROM {T} WHERE (name = $2 OR id = $1) AND (id = $1 OR name = $2)", [2, "b"]) == [(2,)]
        assert rows("SELECT $1 + 1, $1 AS again", [4]) == [(5, 4)]  # one value, of the one type the server gives it
        assert rows("SELECT '50%'::text AS u, '$1' AS v, $$ $3 % $$ AS w, $2::text AS x -- $4\n, $1::text AS y", ["a", "b"]) == [("50%", "$1", " $3 % ", "b", "a")]
        assert rows("SELECT " + ", ".join(f"${n}::text AS c{n}" for n in range(11, 0, -1)), list("abcdefghijk")) == [tuple("kjihgfedcba")]
        with_transaction(ctx, lambda tx: rows(f"UPDATE {T} SET name = $2 WHERE id = $1 RETURNING name, id", [3, "z"], tx) == [("z", 3)] or 1 / 0)
        for sql, params, sqlstate in (
            (f"UPDATE {T} SET name = $3 WHERE id = $1", [1, "b", "c"], "42P18"),
            (f"UPDATE {T} SET name = $2 WHERE id = $1", [1], "08P01"),
            (f"UPDATE {T} SET name = $2 WHERE id = $1", [1, "b", "c"], "08P01"),
            (f"UPDATE {T} SET name = $1 WHERE name = $1", ["b", "c"], "08P01"),
            (f"UPDATE {T} SET name = $0 WHERE id = $1", [1], "42P02"),
        ):
            with pytest.raises(Exception) as e:
                raw_execute(ctx, sql, params)
            assert e.value.sqlstate == sqlstate, sql
            assert sql_failure_of(e.value).kind == "driver_error"
        assert rows(f"SELECT name FROM {T} ORDER BY id", []) == [("x1",), ("b",), ("z",)]
    finally:
        close()
