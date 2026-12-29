"""What a method hook reads and sets of a statement — the values it writes, the rows it gave — and how a middleware is taken
off."""

from __future__ import annotations

import sqlite3

import pytest

from litedbmodel_runtime import (
    DBModel,
    SqliteDriver,
    clear_middlewares,
    context_for_driver,
    create_middleware,
    raw_query,
    transaction,
    use,
    with_leaf_transport,
    with_middleware_scope,
)
from litedbmodel_runtime.leaves import execute_sql, write_sql
from litedbmodel_runtime.middleware import MethodCall

INSERT = "INSERT INTO t (id, name) VALUES (?, ?)"
INSERT_MANY = "INSERT INTO t (id, name) SELECT json_extract(value, '$.id'), json_extract(value, '$.name') FROM json_each(?)"


@pytest.fixture(autouse=True)
def _clean():
    clear_middlewares()
    yield
    clear_middlewares()


@pytest.fixture
def db():
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)")
    conn.commit()
    return conn


def names(conn):
    return [name for (name,) in conn.execute("SELECT name FROM t ORDER BY id")]


def setting(change):
    """A method hook that does ``change`` before ``next``."""

    def hook(_state, _model, next_, call):
        change(call)
        return next_(call)

    return hook


def written(conn, kind, hook, statement, params, call, opts=None):
    """Run one write in a transaction with a hook of ``kind``: its failure, and the statements sent."""
    ctx = context_for_driver(SqliteDriver(conn))
    sent, failed = [], []

    def body():
        try:
            write_sql(statement, params, call, "", 0, 0, opts)
        except ValueError as error:
            failed.append(str(error))  # the transaction commits whatever it wrote

    def scope():
        use(create_middleware(execute=lambda _s, next_, sql, p: (sent.append(sql), next_(sql, p))[1]))
        use(create_middleware(**{kind: hook}))
        with_leaf_transport(ctx, "sqlite", lambda: transaction(ctx, body, None, "sqlite"))

    with_middleware_scope(scope)
    return failed, sent


# @verifies GEN-13
@pytest.mark.parametrize(
    "kind, statement, params, call, change, want",
    [
        ("create", INSERT, [1, "a"], "T.create:id,name;id=0,name=1", lambda c: c.set("name", "x"), ["x"]),
        ("createMany", INSERT_MANY, [[{"id": 1, "name": "a"}, {"id": 2, "name": "b"}]], "T.createMany:id,name;id=@,name=@", lambda c: c.set("name", "x"), ["x", "x"]),
        ("createMany", INSERT_MANY, [[{"id": 1, "name": "a"}, {"id": 2, "name": "b"}]], "T.createMany:id,name;id=@,name=@", lambda c: c.set("name", *[v + "!" for v in c.values("name")]), ["a!", "b!"]),
    ],
)
def test_a_method_hook_sets_the_values_a_write_stores(db, kind, statement, params, call, change, want):
    given = [[dict(r) for r in p] if isinstance(p, list) else p for p in params]
    assert written(db, kind, setting(change), statement, params, call)[0] == []
    assert names(db) == want
    assert params == given  # the records of the caller stay as they are


# @verifies GEN-13
@pytest.mark.parametrize("passed", [True, False])
@pytest.mark.parametrize(
    "call, statement, params, kind, change, want",
    [
        ("T.create:id,name,tenant_id;id=0,name=1", INSERT, [1, "a"], "create", lambda c: c.set("tenant_id", 7), "cannot set tenant_id: the statement has no value of the column"),
        ("T.create:id,name;id!0,name=1", INSERT, [1, "a"], "create", lambda c: c.set("id", 7), "cannot set id: the value is a key"),
        ("T.createMany:id,name;id=@,name=@", INSERT_MANY, [[{"id": i, "name": "a"} for i in (1, 2, 3)]], "createMany", lambda c: c.set("name", "x", "y"), "cannot set name: 2 values for 3 records"),
        ("T.create:id,name;id=0,name=1", INSERT, [1, "a"], "create", lambda c: c.set_rows([]), "gives back no rows"),
    ],
)
def test_what_a_method_hook_cannot_set_fails_the_write(db, passed, call, statement, params, kind, change, want):
    hook = setting(change) if passed else lambda _state, _model, _next, c: change(c)
    failed, sent = written(db, kind, hook, statement, params, call)
    assert len(failed) == 1 and want in failed[0]
    assert names(db) == [] and not any("INSERT" in sql for sql in sent)


# @verifies GEN-13, GEN-13-1
@pytest.mark.parametrize("skipped", [False, True])
def test_a_method_hook_sets_a_value_in_a_part_of_the_statement(db, skipped):
    def part(tail, *items):
        return {"lead": "", "join": ", ", "items": [{"skipped": s, "sql": sql, "params": p} for s, sql, p in items], "tail": tail, "tailParams": [], "needed": False}

    parts = [part(") VALUES (", (skipped, "id", []), (False, "name", [])), part(")", (skipped, "?", [5]), (False, "?", ["a"]))]
    ids = []
    failed, _ = written(
        db, "create", setting(lambda c: (ids.append(c.values("id")), c.set("name", "x"))), "INSERT INTO t (", [], "T.create:id,name;id=0,name=1",
        {"db": None, "parts": parts, "guard": None, "cast": None},
    )
    assert failed == [] and names(db) == ["x"]
    assert ids == [None if skipped else [5]]


# @verifies GEN-13, CRUD-4-1
def test_a_method_hook_sets_the_values_of_a_batch_in_each_dialect():
    # On PostgreSQL a param is the list of a column's values.
    call = MethodCall("id,name", "T.updateMany", "id!0,name=1", [[1, 2], ["a", "b"]])
    call.set("name", "x", None)
    assert call.values("name") == ["x", None]
    # On MySQL the reads of the keys take the records too.
    records = [{"id": 1, "name": "a"}]
    call = MethodCall("id,name", "T.createMany", "id=@,name=@", [records, 0])
    call.set("id", 9)
    params, keys, _ = call._statement({"idColumn": "", "before": None, "after": {"sql": "", "params": [records, 0], "tail": ""}}, None)
    assert params == keys["after"]["params"] == [[{"id": 9, "name": "a"}], 0]


# @verifies GEN-13
def test_a_method_hook_replaces_the_rows_of_a_read(db):
    db.executemany(INSERT, [(1, "a"), (2, "b")])
    db.commit()
    ctx = context_for_driver(SqliteDriver(db))
    sent = []

    def read(kind, hook, sql, at):
        def scope():
            use(create_middleware(execute=lambda _s, next_, s, p: (sent.append(s), next_(s, p))[1]))
            use(create_middleware(**{kind: hook}))
            return with_leaf_transport(ctx, "sqlite", lambda: list(execute_sql(sql, [], f"T.{kind}", " WHERE ", at, 0, None)))

        return with_middleware_scope(scope)

    find = ("SELECT id, name FROM t ORDER BY id", 22)

    def mask(_state, _model, next_, call):
        next_(call)
        call.set_rows([{**row, "name": row["name"] + "*"} for row in call.rows])

    assert [row["name"] for row in read("find", mask, *find)] == ["a*", "b*"]
    sent.clear()
    assert read("find", lambda _s, _m, _n, call: call.set_rows([{"id": 9, "name": "kept"}]), *find) == [{"id": 9, "name": "kept"}]
    assert sent == []

    def more(_state, _model, next_, call):
        next_(call)
        call.set_rows([{"count": call.rows[0]["count"] + 38}])

    assert read("count", more, "SELECT COUNT(*) as count FROM t", 31) == [{"count": 40}]


# @verifies GEN-13, MW-2, FR-034-06
def test_a_middleware_is_taken_off_alone_or_with_all_sqlite(db):
    ctx = context_for_driver(SqliteDriver(db))
    ran = []

    def named(name):
        return create_middleware(execute=lambda _s, next_, sql, params: (ran.append(name), next_(sql, params))[1])

    def read():
        ran.clear()
        with_leaf_transport(ctx, "sqlite", lambda: raw_query(ctx, "SELECT 1"))
        return list(ran)

    off = use(named("a"))
    use(named("b"))
    assert read() == ["a", "b"]

    def scope():
        none = read()
        use(named("own"))
        return none, read()

    assert with_middleware_scope(scope, inherit=False) == ([], ["own"])
    off()
    assert read() == ["b"]
    clear_middlewares()
    assert read() == []


# @verifies CONF-3, MW-2
def test_the_logger_of_the_configuration_stays(tmp_path):
    class Log:
        def __init__(self):
            self.lines = []

        def debug(self, message, *args):
            self.lines.append(message % args if args else message)

        info = warning = error = debug

    log = Log()
    DBModel.set_config({"driver": "sqlite", "database": str(tmp_path / "log.db")}, logger=log)
    try:
        clear_middlewares()
        with_middleware_scope(lambda: execute_sql("SELECT 1 AS n", []), inherit=False)
        assert any("SELECT 1 AS n" in line for line in log.lines)
    finally:
        DBModel.set_config({"driver": "sqlite", "database": ":memory:"})
