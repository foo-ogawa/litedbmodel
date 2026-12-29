"""MySQL has no RETURNING: a write that returns the primary keys of its rows runs the plan it was generated with
(``_WrittenKeys``, ``src/scp/makesql/mysql-returning.ts``) through the ``writeReturningSQL`` leaf, and must return
EXACTLY the keys of the rows it wrote — the set PG / SQLite native RETURNING returns. Each plan below is the one the
TS generator makes for the write beside it, run through the shipped ``MysqlDriver`` inside a transaction.

Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (MySQL:3307), like the other live python suites.
"""

from __future__ import annotations

import os

import pytest

from litedbmodel_runtime import MysqlDriver, context_for_driver, raw_execute, transaction
from litedbmodel_runtime.driver import row_dicts
from litedbmodel_runtime.leaves import execute_sql, with_leaf_transport, write_returning_sql, write_sql


def _enabled() -> bool:
    return os.environ.get("LITEDBMODEL_TX_ISOLATION") == "1"


pytestmark = pytest.mark.skipif(not _enabled(), reason="set LITEDBMODEL_TX_ISOLATION=1 + docker up")

TBL = f"scp_myret_py_{os.getpid()}"


@pytest.fixture
def driver():
    d = MysqlDriver.connect(
        host=os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"),
        port=int(os.environ.get("TEST_MYSQL_PORT", "3307")),
        user=os.environ.get("TEST_MYSQL_USER", "testuser"),
        password=os.environ.get("TEST_MYSQL_PASSWORD", "testpass"),
        dbname=os.environ.get("TEST_MYSQL_DB", "testdb"),
    )
    yield d
    d.exec_ddl([f"DROP TABLE IF EXISTS {TBL}"])
    d.close()


def _table(d, ddl: str, *seed: str) -> None:
    d.exec_ddl([f"DROP TABLE IF EXISTS {TBL}", f"CREATE TABLE {TBL} {ddl}", *seed])


def _select(d, sql: str, params=()):
    return d.prepare(sql).all(list(params))


def _plan(**fields):
    """A ``_WrittenKeys``: nothing read, no insert id, but what ``fields`` sets."""
    return {"idColumn": "", "before": None, "after": None, "anchorSql": "", "counted": False, "skipsDuplicate": False, "duplicates": None, **fields}


def _read(sql: str, params=(), tail: str = ""):
    """A ``_KeyRead``."""
    return {"sql": sql, "params": list(params), "tail": tail}


def _locked(sql: str, params, keys: str = "id"):
    """The read of an update or a delete: the keys its WHERE names, locked before the write."""
    return _read(sql, params, f" ORDER BY {keys} FOR UPDATE")


def _joined(source: str, keys: str):
    """The read of an updateMany: the keys of the rows its join names (``u``), locked before the write."""
    return _read(f"SELECT DISTINCT {keys} FROM {TBL} AS u JOIN {source}", (), f" ORDER BY {keys} FOR UPDATE OF u")


def _write(d, sql: str, params, keys, opts=None):
    """``sql`` through the ``writeReturningSQL`` leaf, in a transaction of its own; the rows as dicts."""
    ctx = context_for_driver(d)
    return with_leaf_transport(ctx, "mysql", lambda: row_dicts(transaction(ctx, lambda: write_returning_sql(sql, params, keys, "Row.write", "", 0, 0, opts), None, "mysql")))


# ── #358 — a composite key is matched on EVERY column, never the first alone ─────────────────────


# @verifies CRUD-4-1
def test_mysql_returning_composite_key(driver):
    ddl = "(id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(64) NOT NULL, tenant_id INT NOT NULL, name VARCHAR(64), UNIQUE KEY uq (email, tenant_id))"
    victim = f"INSERT INTO {TBL} (email, tenant_id, name) VALUES ('a@x', 2, 'victim')"
    upsert = "ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name), tenant_id = VALUES(tenant_id)"
    head = f"SELECT id FROM {TBL} WHERE "

    # An upsert by another key than the primary key reads its rows after the write, by that key.
    _table(driver, ddl, victim)
    one = _plan(after=_read(f"{head}email = ? AND tenant_id = ?", ["a@x", 1], " ORDER BY id"))
    assert _write(driver, f"INSERT INTO {TBL} (email, name, tenant_id) VALUES (?, ?, ?) {upsert}", ["a@x", "mine", 1], one) == [{"id": 2}]

    # A list: every record's key tuple, never the first record's alone.
    _table(driver, ddl, victim)
    records = [{"email": "a@x", "name": "mine", "tenant_id": 1}, {"email": "b@x", "name": "mine", "tenant_id": 1}]
    many = _plan(after=_read(
        f"{head}(email, tenant_id) IN (SELECT JSON_UNQUOTE(v.email), v.tenant_id FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', tenant_id DECIMAL(65,30) PATH '$.tenant_id')) AS v)",
        [records], " ORDER BY id",
    ))
    write = f"INSERT INTO {TBL} (email, name, tenant_id) SELECT JSON_UNQUOTE(jt.email), JSON_UNQUOTE(jt.name), jt.tenant_id FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', name JSON PATH '$.name', tenant_id BIGINT PATH '$.tenant_id')) jt {upsert}"
    assert _write(driver, write, [records], many) == [{"id": 2}, {"id": 3}]
    assert _select(driver, f"SELECT name FROM {TBL} WHERE id = 1") == [{"name": "victim"}]

    # ON u.id = … AND u.tenant_id = …: the victim shares the FIRST key column (id) only — nothing is locked, so
    # nothing is written.
    _table(driver, "(tenant_id INT NOT NULL, id INT NOT NULL, name VARCHAR(64), PRIMARY KEY (tenant_id, id))",
           f"INSERT INTO {TBL} (tenant_id, id, name) VALUES (2, 7, 'victim')")
    source = "JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', tenant_id DECIMAL(65,30) PATH '$.tenant_id', name JSON PATH '$.name')) AS v ON u.id = v.id AND u.tenant_id = v.tenant_id"
    rows = [{"id": 7, "tenant_id": 1, "name": "hijack"}]
    joined = _plan(before={**_joined(source, "u.tenant_id, u.id"), "params": [rows]})
    assert _write(driver, f"UPDATE {TBL} AS u JOIN {source} SET u.name = JSON_UNQUOTE(v.name)", [rows], joined) == []
    assert _select(driver, f"SELECT name FROM {TBL}") == [{"name": "victim"}]


# ── #359 — an insert-or-ignore returns only the row it inserted, never the conflicting row ───────


# @verifies CRUD-4-1, CRUD-5-01, CRUD-5, CRUD-5-1
def test_mysql_returning_insert_ignore(driver):
    # AUTO_INCREMENT key: the insert id; a duplicate key is no row.
    _table(driver, "(id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(64) NOT NULL, name VARCHAR(64), UNIQUE KEY uq (email))",
           f"INSERT INTO {TBL} (email, name) VALUES ('a@x', 'victim')")
    ignore_auto_inc = f"INSERT INTO {TBL} (email, name) VALUES (?, ?)"
    by_id = _plan(idColumn="id", skipsDuplicate=True)
    assert _write(driver, ignore_auto_inc, ["a@x", "mine"], by_id) == []
    assert _write(driver, ignore_auto_inc, ["b@x", "mine"], by_id) == _select(driver, f"SELECT id FROM {TBL} WHERE email = 'b@x'")
    assert _select(driver, f"SELECT email, name FROM {TBL} ORDER BY id") == [{"email": "a@x", "name": "victim"}, {"email": "b@x", "name": "mine"}]

    # Client-supplied key: the key is the one given (the caller's), and a row is written or there is none.
    client_ddl = "(code VARCHAR(16) PRIMARY KEY, owner VARCHAR(64))"
    victim = f"INSERT INTO {TBL} (code, owner) VALUES ('X1', 'victim')"
    ignore_client = f"INSERT INTO {TBL} (code, owner) VALUES (?, ?)"
    given = _plan(skipsDuplicate=True)
    _table(driver, client_ddl, victim)
    assert _write(driver, ignore_client, ["X2", "mine"], given) == [{}]
    assert _write(driver, ignore_client, ["X1", "mine"], given) == []
    # A conflict on another unique key — the conflict key taken, or the PK taken — returns nothing.
    _table(driver, "(id VARCHAR(36) PRIMARY KEY, email VARCHAR(64) NOT NULL, owner VARCHAR(64), UNIQUE KEY uq (email))",
           f"INSERT INTO {TBL} (id, email, owner) VALUES ('u-1', 'a@x', 'victim')")
    ignore_unique = f"INSERT INTO {TBL} (email, id, owner) VALUES (?, ?, ?)"
    assert _write(driver, ignore_unique, ["a@x", "u-2", "mine"], given) == []
    assert _write(driver, ignore_unique, ["b@x", "u-1", "mine"], given) == []
    assert _write(driver, ignore_unique, ["b@x", "u-3", "mine"], given) == [{}]
    assert _select(driver, f"SELECT id, owner FROM {TBL} ORDER BY id") == [{"id": "u-1", "owner": "victim"}, {"id": "u-3", "owner": "mine"}]

    # READ COMMITTED: another session inserts the same key while ours is in flight — its row is never
    # returned. A BEFORE INSERT trigger parks OUR insert (owner 'mine') on a row another session holds, so
    # the other session's insert of the same key lands exactly between a lock and the write.
    _insert_ignore_race(driver, client_ddl, ignore_client, given)

    # A list on a client-supplied key returns nothing and is written by the write leaf: a key that is there fails it.
    _table(driver, client_ddl, victim)
    batch = f"INSERT INTO {TBL} (code, owner) SELECT JSON_UNQUOTE(jt.code), JSON_UNQUOTE(jt.owner) FROM JSON_TABLE(?, '$[*]' COLUMNS(code JSON PATH '$.code', owner JSON PATH '$.owner')) jt"
    ctx = context_for_driver(driver)

    def write_list(codes):
        return with_leaf_transport(ctx, "mysql", lambda: transaction(ctx, lambda: write_sql(batch, [[{"code": c, "owner": "mine"} for c in codes]], "Code.createMany", "", 0, 0, None), None, "mysql"))

    with pytest.raises(Exception, match="Duplicate entry"):
        write_list(["X1", "X2"])
    assert write_list(["X3"]) == 1
    assert _select(driver, f"SELECT code, owner FROM {TBL} ORDER BY code") == [{"code": "X1", "owner": "victim"}, {"code": "X3", "owner": "mine"}]


def _raw_conn():
    import pymysql

    return pymysql.connect(
        host=os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"), port=int(os.environ.get("TEST_MYSQL_PORT", "3307")),
        user=os.environ.get("TEST_MYSQL_USER", "testuser"), password=os.environ.get("TEST_MYSQL_PASSWORD", "testpass"),
        database=os.environ.get("TEST_MYSQL_DB", "testdb"), autocommit=True,
    )


def _insert_ignore_race(driver, ddl: str, ignore: str, keys) -> None:
    """Run the insert-or-ignore ``ignore`` (code, owner) for key K1 under READ COMMITTED, in a transaction, while
    another session inserts K1 — parked by a trigger until that other row is committed — and check that the other
    session's row is never returned as ours."""
    import threading

    from litedbmodel_runtime.driver import _conn_all, _qmark_to_pyformat, _ReadSpec

    gate = f"{TBL}_gate"
    _table(driver, ddl)
    driver.exec_ddl([
        f"DROP TABLE IF EXISTS {gate}", f"CREATE TABLE {gate} (id INT PRIMARY KEY)", f"INSERT INTO {gate} (id) VALUES (1)",
        f"CREATE TRIGGER {TBL}_park BEFORE INSERT ON {TBL} FOR EACH ROW BEGIN "
        f"IF NEW.owner = 'mine' THEN SELECT id INTO @scp_park FROM {gate} WHERE id = 1 FOR UPDATE; END IF; END",
    ])
    holder, ours = _raw_conn(), _raw_conn()
    try:
        hc = holder.cursor()
        hc.execute("BEGIN")
        hc.execute(f"SELECT id FROM {gate} WHERE id = 1 FOR UPDATE")
        oc = ours.cursor()
        oc.execute("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED")
        got: dict = {}

        def run() -> None:
            try:
                oc.execute("BEGIN")
                got["rows"] = row_dicts(_conn_all(ours, ignore, ["K1", "mine"], _qmark_to_pyformat, True, _ReadSpec(keys, ())))
                oc.execute("COMMIT")
            except Exception as e:  # surfaced by the assertion below
                got["err"] = e

        t = threading.Thread(target=run)
        t.start()
        _until_running(holder, "SELECT id INTO @scp_park ")  # ours: parked in its trigger, before its row
        driver.exec_ddl([f"INSERT INTO {TBL} (code, owner) VALUES ('K1', 'victim')"])  # committed
        hc.execute("COMMIT")
        t.join(30)
        assert got == {"rows": []}
        assert _select(driver, f"SELECT code, owner FROM {TBL}") == [{"code": "K1", "owner": "victim"}]
    finally:
        holder.close()
        ours.close()
        driver.exec_ddl([f"DROP TABLE IF EXISTS {gate}"])


def _until_running(conn, prefix: str) -> None:
    """Poll the server until a thread runs a statement starting with ``prefix``, then let it block."""
    import time

    cur = conn.cursor()
    for _ in range(200):
        cur.execute("SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE INFO LIKE %s", (prefix + "%",))
        if cur.fetchone()[0] > 0:
            time.sleep(0.3)
            cur.close()
            return
        time.sleep(0.02)
    raise AssertionError(f"no thread ever ran {prefix!r}…")


def _created_from_insert_id():
    """The plan of a createMany that leaves its AUTO_INCREMENT key to MySQL: read from the insert id up, after a read
    that fixes what the transaction sees."""
    return _plan(after=_read(f"SELECT id FROM {TBL} WHERE id >= ?", (), " ORDER BY id"), anchorSql=f"SELECT 1 FROM {TBL} LIMIT 1", counted=True)


# ── #360 — a bulk INSERT…RETURNING returns its own rows, not the ids another session took between them ──


# @verifies CRUD-4-1
def test_mysql_returning_bulk_auto_inc(driver):
    import threading

    create_many = f"INSERT INTO {TBL} (tenant_id, uk) SELECT jt.tenant_id, JSON_UNQUOTE(jt.uk) FROM JSON_TABLE(?, '$[*]' COLUMNS(tenant_id BIGINT PATH '$.tenant_id', uk JSON PATH '$.uk')) jt"
    records = [{"tenant_id": 1, "uk": uk} for uk in ("k1", "k2", "k3", "k4")]

    def own():
        return [{"id": r["id"]} for r in _select(driver, f"SELECT id FROM {TBL} WHERE tenant_id = 1 ORDER BY id")]

    # A bounded two-connection schedule: the other session holds a gap lock the bulk insert must wait
    # on, inserts its own row (taking the next id) while the bulk insert is blocked mid-way, and commits.
    _table(driver, "(id INT AUTO_INCREMENT PRIMARY KEY, uk VARCHAR(32) NOT NULL, tenant_id INT NOT NULL, UNIQUE KEY uq (uk))",
           f"INSERT INTO {TBL} (uk, tenant_id) VALUES ('seed', 0)")
    other = _raw_conn()
    try:
        cur = other.cursor()
        cur.execute("BEGIN")
        cur.execute(f"SELECT id FROM {TBL} WHERE uk = 'k3' FOR UPDATE")
        result = {}

        def run():
            try:
                result["rows"] = _write(driver, create_many, [records], _created_from_insert_id())
            except Exception as e:  # surfaced below
                result["err"] = e

        t = threading.Thread(target=run)
        t.start()
        _until_running(other, f"INSERT INTO {TBL} ")
        cur.execute(f"INSERT INTO {TBL} (uk, tenant_id) VALUES ('zz', 2)")
        cur.execute("COMMIT")
        t.join(30)
        assert "err" not in result, result.get("err")
        assert result["rows"] == own()
        assert len(result["rows"]) == 4
    finally:
        other.close()
    # The foreign row did land between the bulk insert's ids — the bare id range named it.
    assert [r["uk"] for r in _select(driver, f"SELECT uk FROM {TBL} ORDER BY id")] == ["seed", "k1", "zz", "k2", "k3", "k4"]

    # A non-concurrent createMany keeps returning exactly its rows.
    _table(driver, "(id INT AUTO_INCREMENT PRIMARY KEY, uk VARCHAR(32) NOT NULL, tenant_id INT NOT NULL)")
    assert _write(driver, create_many, [records], _created_from_insert_id()) == [{"id": i} for i in (1, 2, 3, 4)]


# ── #361 — an UPDATE…RETURNING returns the rows it updated, keyed before the write ──────────────────


# @verifies CRUD-4-1, CRUD-3-01
def test_mysql_returning_update_by_key(driver):
    _table(driver, "(id INT PRIMARY KEY, state VARCHAR(16) NOT NULL)",
           f"INSERT INTO {TBL} (id, state) VALUES (1, 'open'), (2, 'open'), (3, 'done')")
    # A state transition: the SET changes the WHERE column, so the WHERE no longer matches afterwards. The WHERE is
    # the last part of the write, and completes the read before it.
    where = {"lead": " WHERE ", "join": " AND ", "items": [{"skipped": False, "sql": "state = ?", "params": ["open"]}], "tail": "", "tailParams": [], "needed": False}
    keys = _plan(before=_locked(f"SELECT id FROM {TBL}", []))
    opts = {"db": None, "parts": [where], "guard": None, "cast": None}
    assert _write(driver, f"UPDATE {TBL} SET state = ?", ["claimed"], keys, opts) == [{"id": 1}, {"id": 2}]
    assert _select(driver, f"SELECT id, state FROM {TBL} ORDER BY id") == [{"id": 1, "state": "claimed"}, {"id": 2, "state": "claimed"}, {"id": 3, "state": "done"}]


# @verifies CRUD-4-1, CRUD-3-01
def test_mysql_returning_update_of_the_same_values(driver):
    """An update that writes a row's own values changes no row, and gives the key of the row its WHERE names: it is
    read before the write, whatever the connection counts as written."""
    _table(driver, "(id INT PRIMARY KEY, name VARCHAR(16))", f"INSERT INTO {TBL} (id, name) VALUES (1, 'same'), (2, 'other')")
    keys = _plan(before=_locked(f"SELECT id FROM {TBL} WHERE id = ?", [1]))
    assert _write(driver, f"UPDATE {TBL} SET name = ? WHERE id = ?", ["same", 1], keys) == [{"id": 1}]
    assert _select(driver, f"SELECT id, name FROM {TBL} ORDER BY id") == [{"id": 1, "name": "same"}, {"id": 2, "name": "other"}]


# @verifies CRUD-4-1, CRUD-3-01
def test_mysql_returning_key_only(driver):
    """A write whose key the insert id is reads nothing back; one whose key is not reads once (twice with the read
    that fixes what the transaction sees)."""
    _table(driver, "(id BIGINT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(16) NOT NULL) AUTO_INCREMENT = 9007199254740993")
    first, by_id = 9007199254740993, _plan(idColumn="id")
    many = f"INSERT INTO {TBL} (name) SELECT JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '$[*]' COLUMNS(name JSON PATH '$.name')) jt"
    update = f"UPDATE {TBL} SET name = ? WHERE name = ?"
    cases = [
        ("create", f"INSERT INTO {TBL} (name) VALUES (?)", ["a"], by_id, [{"id": first}], 0),
        ("create with its own id", f"INSERT INTO {TBL} (id, name) VALUES (?, ?)", [7, "c"], by_id, [{"id": 7}], 0),
        ("createMany", many, [[{"name": "a"}, {"name": "b"}]], _created_from_insert_id(), [{"id": first + 1}, {"id": first + 2}], 2),
        ("update", update, ["z", "a"], _plan(before=_locked(f"SELECT id FROM {TBL} WHERE name = ?", ["a"])), [{"id": first}, {"id": first + 1}], 1),
        ("update of no row", update, ["z", "none"], _plan(before=_locked(f"SELECT id FROM {TBL} WHERE name = ?", ["none"])), [], 1),
    ]
    ctx = context_for_driver(driver)

    def body() -> None:
        def selects() -> int:
            return int(row_dicts(execute_sql("SHOW SESSION STATUS LIKE 'Com_select'", []))[0]["Value"])

        for what, sql, params, keys, want, count in cases:
            before = selects()
            assert row_dicts(write_returning_sql(sql, params, keys, "Row.write", "", 0, 0, None)) == want, what
            assert selects() - before == count, what

    with_leaf_transport(ctx, "mysql", lambda: transaction(ctx, body, None, "mysql"))


# @verifies CRUD-4-1
def test_mysql_returning_insert_id_is_the_stored_id(driver):
    """A create that leaves its AUTO_INCREMENT key to MySQL, or gives it, returns the key that is stored: a value, NULL,
    0, or no value."""
    _table(driver, "(id BIGINT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(16) NOT NULL)")
    by_id = _plan(idColumn="id")
    cases = [
        ("a value", f"INSERT INTO {TBL} (id, name) VALUES (?, ?)", [100, "value"]),
        ("NULL", f"INSERT INTO {TBL} (id, name) VALUES (?, ?)", [None, "null"]),
        ("0", f"INSERT INTO {TBL} (id, name) VALUES (?, ?)", [0, "zero"]),
        ("no value", f"INSERT INTO {TBL} (name) VALUES (?)", ["none"]),
    ]
    for what, sql, params in cases:
        got = _write(driver, sql, params, by_id)
        assert got == _select(driver, f"SELECT id FROM {TBL} WHERE name = ?", [params[-1]]), what
    assert [r["id"] for r in _select(driver, f"SELECT id FROM {TBL} ORDER BY id")] == [100, 101, 102, 103]


# @verifies CRUD-4-1
def test_mysql_returning_negative_insert_id(driver):
    """A create that gives a signed BIGINT AUTO_INCREMENT key a negative value returns that value: the insert id is
    read as a signed 64-bit integer."""
    _table(driver, "(id BIGINT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(16) NOT NULL)")
    assert _write(driver, f"INSERT INTO {TBL} (id, name) VALUES (?, ?)", [-5, "negative"], _plan(idColumn="id")) == [{"id": -5}]
    assert _select(driver, f"SELECT id FROM {TBL}") == [{"id": -5}]


# ── #362 — a DELETE…RETURNING returns only the rows it deleted ────────────────────────────────────


# @verifies CRUD-4-1, CRUD-3-01
def test_mysql_returning_delete_locked(driver):
    delete = f"DELETE FROM {TBL} WHERE id = ?"

    def keys(id_: int):
        return _plan(before=_locked(f"SELECT id FROM {TBL} WHERE id = ?", [id_]), counted=True)

    _table(driver, "(id INT PRIMARY KEY, state VARCHAR(16) NOT NULL)", f"INSERT INTO {TBL} (id, state) VALUES (8, 'open'), (5, 'open')")
    ctx = context_for_driver(driver)

    # Another session deletes the row after OUR snapshot: a plain read still sees it.
    def body():
        assert len(execute_sql(f"SELECT id FROM {TBL} WHERE id = 8", [])) == 1  # the snapshot
        other = _raw_conn()
        try:
            other.cursor().execute(f"DELETE FROM {TBL} WHERE id = 8")
        finally:
            other.close()
        return row_dicts(write_returning_sql(delete, [8], keys(8), "Row.delete", "", 0, 0, None))

    assert with_leaf_transport(ctx, "mysql", lambda: transaction(ctx, body, None, "mysql")) == []
    # A row it did delete is returned.
    assert _write(driver, delete, [5], keys(5)) == [{"id": 5}]
    assert _select(driver, f"SELECT id FROM {TBL}") == []


# ── #379 — a batch RETURNING compares its keys the way the write did (BIGINT past 2^53) ──────────


# @verifies CRUD-4-1
def test_mysql_returning_bigint_key(driver):
    """Through the write's own JSON_TABLE declaration: read as the JSON_UNQUOTE string, a BIGINT key compares as
    DOUBLE, and past 2^53 every neighbouring key in the same double matches. Each key column is UNINDEXED, so the
    reads scan (an index lookup would hide it)."""

    def seed(ours: bool) -> None:
        # Our two keys 2^60+1 / 2^60+14, among 38 other-tenant rows whose keys round to the same doubles.
        rows = [
            f"INSERT INTO {TBL} (k, tenant_id, name) VALUES (1152921504606846976 + {i}, {1 if i in (1, 14) else 2}, 'theirs')"
            for i in range(1, 41)
            if ours or i not in (1, 14)
        ]
        _table(driver, "(id INT AUTO_INCREMENT PRIMARY KEY, k BIGINT NOT NULL, tenant_id INT NOT NULL, name VARCHAR(64))", *rows)

    records = [{"k": 1152921504606846977, "name": "mine", "tenant_id": 1}, {"k": 1152921504606846990, "name": "mine", "tenant_id": 1}]
    upsert = "ON DUPLICATE KEY UPDATE k = VALUES(k), name = VALUES(name), tenant_id = VALUES(tenant_id)"
    failures = []

    def check(what: str, sql: str, keys, want) -> None:
        got = _write(driver, sql, [records], keys)
        if got != want:
            failures.append(f"{what}: returned {got}, want {want}")

    def update_many(columns: str, on: str) -> None:
        # The read names the rows the way the write's own join does.
        source = f"JSON_TABLE(?, '$[*]' COLUMNS({columns}, name JSON PATH '$.name')) AS v ON {on}"
        check(f"updateMany, {columns}", f"UPDATE {TBL} AS u JOIN {source} SET u.name = JSON_UNQUOTE(v.name)",
              _plan(before={**_joined(source, "u.id"), "params": [records]}), [{"id": 1}, {"id": 14}])

    def upsert_many(write_columns: str, key_column: str, key_read: str, k: str) -> None:
        # An upsert by another key than the primary key reads its rows after the write, by that key.
        after = _read(f"SELECT id FROM {TBL} WHERE (k) IN (SELECT {key_read} FROM JSON_TABLE(?, '$[*]' COLUMNS({key_column})) AS v)", [records], " ORDER BY id")
        check(f"upsertMany, {key_column}", f"INSERT INTO {TBL} (k, name, tenant_id) SELECT {k}, JSON_UNQUOTE(jt.name), jt.tenant_id FROM JSON_TABLE(?, '$[*]' COLUMNS({write_columns}, name JSON PATH '$.name', tenant_id BIGINT PATH '$.tenant_id')) jt {upsert}",
              _plan(after=after), [{"id": 39}, {"id": 40}])

    for columns in ("k BIGINT PATH '$.k'", "k JSON PATH '$.k'", "k DECIMAL(65,30) PATH '$.k'"):
        seed(True)
        update_many(columns, "u.k = v.k")
    seed(False)
    upsert_many("k BIGINT PATH '$.k'", "k DECIMAL(65,30) PATH '$.k'", "v.k", "jt.k")

    # A string (UUID) key the write reads as unquoted text.
    def uuid(i: int) -> str:
        return f"0b0d8a52-7a7e-4c43-9a8e-{i:012d}"

    def seed_text(ours: bool) -> None:
        rows = [
            f"INSERT INTO {TBL} (k, tenant_id, name) VALUES ('{uuid(i)}', {1 if i in (1, 14) else 2}, 'theirs')"
            for i in range(1, 41)
            if ours or i not in (1, 14)
        ]
        _table(driver, "(id INT AUTO_INCREMENT PRIMARY KEY, k VARCHAR(36) NOT NULL, tenant_id INT NOT NULL, name VARCHAR(64))", *rows)

    records = [{"k": uuid(1), "name": "mine", "tenant_id": 1}, {"k": uuid(14), "name": "mine", "tenant_id": 1}]
    seed_text(True)
    update_many("k JSON PATH '$.k'", "u.k = JSON_UNQUOTE(v.k)")
    seed_text(False)
    upsert_many("k JSON PATH '$.k'", "k JSON PATH '$.k'", "JSON_UNQUOTE(v.k)", "JSON_UNQUOTE(jt.k)")

    assert failures == []


# ── the writeReturningSQL leaf runs the plan it is given ─────────────────────────────────────────


# @verifies CRUD-4-1
def test_mysql_write_returning_sql_reads_by_its_plan(driver):
    """A read before the write takes the WHERE of the write (its last part) between its ``sql`` and its ``tail``; a
    list in the params of a read binds as it does in the write's."""
    _table(driver, "(id INT PRIMARY KEY, state VARCHAR(16) NOT NULL)",
           f"INSERT INTO {TBL} (id, state) VALUES (1, 'open'), (2, 'open'), (3, 'open')")
    where = {"lead": " WHERE ", "join": " AND ", "items": [
        {"skipped": False, "sql": "id IN (SELECT value FROM JSON_TABLE(?, '$[*]' COLUMNS(value BIGINT PATH '$')) AS j)", "params": [[1, 3]]},
        {"skipped": True, "sql": "state = ?", "params": [None]},
    ], "tail": "", "tailParams": [], "needed": False}
    opts = {"db": None, "parts": [where], "guard": None, "cast": None}
    assert _write(driver, f"UPDATE {TBL} SET state = ?", ["done"], _plan(before=_locked(f"SELECT id FROM {TBL}", [])), opts) == [{"id": 1}, {"id": 3}]
    assert _select(driver, f"SELECT id, state FROM {TBL} ORDER BY id") == [{"id": 1, "state": "done"}, {"id": 2, "state": "open"}, {"id": 3, "state": "done"}]
    # A read after the write of a list's keys, the list bound as the write binds it.
    records = [{"id": 4, "state": "new"}, {"id": 5, "state": "new"}]
    write = f"INSERT INTO {TBL} (id, state) SELECT jt.id, JSON_UNQUOTE(jt.state) FROM JSON_TABLE(?, '$[*]' COLUMNS(id BIGINT PATH '$.id', state JSON PATH '$.state')) jt"
    after = _read(f"SELECT id FROM {TBL} WHERE (id) IN (SELECT v.id FROM JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id')) AS v)", [records], " ORDER BY id")
    assert _write(driver, write, [records], _plan(after=after, counted=True)) == [{"id": 4}, {"id": 5}]


# @verifies CRUD-4-1, RAW-2-1
def test_mysql_raw_returning(driver):
    """A ``DELETE … RETURNING`` of the application's own SQL gives the rows it deleted; another RETURNING goes to MySQL
    as it is written."""
    _table(driver, "(id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(16), tenant INT)",
           f"INSERT INTO {TBL} (email, tenant) VALUES ('a', 1), ('b', 1), ('c', 2)")
    ctx = context_for_driver(driver)

    def raw(sql: str, params):
        return with_leaf_transport(ctx, "mysql", lambda: raw_execute(ctx, sql, params))

    deleted = raw(f"DELETE FROM {TBL} WHERE tenant = ? AND email <> ? RETURNING email, tenant", [1, "x"])
    assert (deleted.rows, deleted.row_count) == ([{"email": "a", "tenant": 1}, {"email": "b", "tenant": 1}], 2)
    assert _select(driver, f"SELECT email FROM {TBL}") == [{"email": "c"}]
    with pytest.raises(Exception, match="SQL syntax"):
        raw(f"INSERT INTO {TBL} (email, tenant) VALUES (?, ?) RETURNING id", ["x", 1])
    assert _select(driver, f"SELECT email FROM {TBL}") == [{"email": "c"}]


# @verifies RAW-2-1, FR-009-06
def test_mysql_raw_delete_returning_of_another_number_of_rows_than_read_fails(driver):
    """The WHERE of this DELETE counts, in a variable of the session, the rows it is asked about: the read before the
    DELETE names one row and the DELETE deletes all three. The call fails, and no row is gone."""
    _table(driver, "(id INT PRIMARY KEY)", f"INSERT INTO {TBL} (id) VALUES (1), (2), (3)")
    ctx = context_for_driver(driver)
    delete = f"DELETE FROM {TBL} WHERE (@seen := COALESCE(@seen, 0) + 1) > 2 RETURNING id"
    with pytest.raises(Exception, match=r"the write wrote 3 row\(s\), and 1 key\(s\) were read"):
        with_leaf_transport(ctx, "mysql", lambda: raw_execute(ctx, delete, []))
    assert _select(driver, f"SELECT id FROM {TBL} ORDER BY id") == [{"id": 1}, {"id": 2}, {"id": 3}]


# @verifies CRUD-4-1, RAW-2-1
def test_mysql_raw_delete_returning_outside_a_transaction_is_one(driver):
    """Outside a transaction, the read of an application's ``DELETE … RETURNING`` and the DELETE run in one: another
    session that changes one of the rows meanwhile waits, and the rows given are the rows deleted. A BEFORE DELETE
    trigger parks OUR delete, after its read, on a row another session holds."""
    import threading

    gate = f"{TBL}_gate"
    _table(driver, "(id INT PRIMARY KEY, email VARCHAR(16), tenant INT)", f"INSERT INTO {TBL} (id, email, tenant) VALUES (1, 'a', 1), (2, 'b', 1), (3, 'c', 2)")
    driver.exec_ddl([
        f"DROP TABLE IF EXISTS {gate}", f"CREATE TABLE {gate} (id INT PRIMARY KEY)", f"INSERT INTO {gate} (id) VALUES (1)",
        f"CREATE TRIGGER {TBL}_park BEFORE DELETE ON {TBL} FOR EACH ROW BEGIN "
        f"IF OLD.id = 1 THEN SELECT id INTO @scp_park FROM {gate} WHERE id = 1 FOR UPDATE; END IF; END",
    ])
    ctx = context_for_driver(driver)
    holder, other = _raw_conn(), _raw_conn()
    try:
        hc = holder.cursor()
        hc.execute("BEGIN")
        hc.execute(f"SELECT id FROM {gate} WHERE id = 1 FOR UPDATE")
        ours: dict = {}

        def delete() -> None:
            try:
                ours["rows"] = with_leaf_transport(ctx, "mysql", lambda: raw_execute(ctx, f"DELETE FROM {TBL} WHERE tenant = ? RETURNING id, email", [1])).rows
            except Exception as e:  # surfaced by the assertion below
                ours["err"] = e

        t = threading.Thread(target=delete)
        t.start()
        _until_running(holder, "SELECT id INTO @scp_park ")  # ours: read done, parked in the DELETE
        moved = threading.Thread(target=lambda: other.cursor().execute(f"UPDATE {TBL} SET tenant = 3 WHERE id = 2"))
        moved.start()
        moved.join(1)  # it waits on our lock, or has changed the row
        hc.execute("COMMIT")
        t.join(30)
        moved.join(30)
        assert ours == {"rows": [{"id": 1, "email": "a"}, {"id": 2, "email": "b"}]}
        assert _select(driver, f"SELECT id FROM {TBL}") == [{"id": 3}]
    finally:
        holder.close()
        other.close()
        driver.exec_ddl([f"DROP TABLE IF EXISTS {gate}"])


# @verifies RAW-2
def test_mysql_update_counts_matched_rows(driver):
    # An UPDATE that writes a row's own values counts the row it matched.
    _table(driver, "(id INT PRIMARY KEY, name VARCHAR(16))", f"INSERT INTO {TBL} (id, name) VALUES (1, 'same')")
    assert driver.prepare(f"UPDATE {TBL} SET name = ? WHERE id = ?").run(["same", 1]).changes == 1
