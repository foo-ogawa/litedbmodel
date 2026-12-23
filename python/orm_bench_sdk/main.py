"""Raw-driver SDK-baseline ORM-bench cell (python leg) — the apples-to-apples twin of
``orm_bench.main`` (the native-codegen cell).

It runs the SAME 19 ORM ops over the SAME canonical fixture and the SAME in-memory sqlite storage the
native cell uses (``sqlite3.connect(":memory:")`` ↔ the native's ``SqliteDriver.in_memory``), but every
op is HAND-WRITTEN SQL issued straight at the ``sqlite3`` driver connection. ``litedbmodel_runtime`` and
the bc-generated ``behaviors_<dialect>`` modules are NOT imported and NOT in the path.

Fairness (a strawman SDK invalidates the comparison):
  - SAME storage: in-memory sqlite (no file → no fsync/WAL the native in-memory cell never pays).
  - Prepared-statement REUSE: ``sqlite3`` caches the compiled statement by SQL text at the connection
    level (``cached_statements``), so re-issuing the same op's SQL reuses the prepared statement across
    iterations — matching the native runtime's prepared-statement cache, not a re-parse-per-call strawman.
  - N+1-FREE relations: parent read → pluck keys → ONE batched child read (WHERE fk IN (…)) → group in
    memory, the SAME query counts the native cell proves (nestedFindAll=2, nestedRelations=3,
    compositeRelations=3, batch write=1, RETURNING-chained tx = BEGIN + body + COMMIT).
  - SAME seed + inputs as the native twin: the small canonical nested fixture (mirrored from
    ``orm_bench.main`` — the fixture each isolated cell carries), re-seeded before each op, and the SAME
    per-op inputs, statements and RETURNING recoveries — all read from the ONE artifact every cell loads.

Usage: ``python -m orm_bench_sdk.main <dialect> [reps] [warmup]`` or
``python -m orm_bench_sdk.main safety <dialect>``.
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import sys
import time
from functools import lru_cache
from typing import Any, Dict, List, Optional

# The shared seed-SSoT loader lives at the python/ root (one dir above this package) — anchor its import
# to this file so it resolves regardless of cwd.
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import lm_bench_setup  # noqa: E402

# ── schema + seed from the ONE seed SSoT (benchmark/crosslang/.setup/sqlite.json, emitted from
#    orm-domain.ts) — the SAME fixture the native twin loads. Shared TEST DATA, not covered code. ──
_SETUP = lm_bench_setup.load("sqlite")
SCHEMA: List[str] = _SETUP["schema"]  # drop + create, applied once at open
SEED: List[str] = _SETUP["delete"] + _SETUP["insert"]  # empty + the canonical 110-user fixture, per op

OPS: List[str] = [
    "findAll", "filterPaginateSort", "findFirst", "findUnique",
    "nestedFindAll", "nestedFindFirst", "nestedFindUnique", "nestedRelations", "compositeRelations",
    "create", "update", "upsert", "createMany", "upsertMany", "updateMany",
    "nestedCreate", "nestedUpsert", "nestedUpdate", "delete",
]
# The ops that write, which run in a transaction.
WRITE_OPS = frozenset(OPS[OPS.index("create"):])

@lru_cache(maxsize=None)
def _percent(sql: str) -> str:
    """``sql`` with the placeholder psycopg and PyMySQL bind, as one would have written it for them. A literal ``%`` is
    doubled for both."""
    return sql.replace("%", "%%").replace("?", "%s")


# ── the ONE exec seam. All DB access rides these methods, so the statement counter (safety proof) lives
#    in one place. Prepared-statement reuse is the sqlite3 connection's own statement cache. ──────────
class Db:
    """The ONE exec seam. All DB access rides these methods, so the statement counter (the safety proof)
    lives in one place, and the DIALECT lives here too: every op below writes `?`, which psycopg and PyMySQL
    take as `%s` (``_percent``). Prepared-statement reuse is the
    driver's own statement cache (sqlite3 by SQL text; psycopg / PyMySQL server-side)."""

    def __init__(self, conn: Any, dialect: str = "sqlite") -> None:
        self.conn = conn
        self.dialect = dialect
        self.count = 0
        # Rows this hand-written baseline scanned (#170) — the report's per-row denominator, and the
        # proof the baseline moved the SAME rows the native cell did (a baseline that fetched fewer
        # would post a flattering ratio).
        self.rows = 0

    def _cursor(self, sql: str, params: tuple):
        # sqlite3's Connection.execute RETURNS the cursor; psycopg / PyMySQL execute ON one.
        if self.dialect == "sqlite":
            return self.conn.execute(sql, params)
        cur = self.conn.cursor()
        cur.execute(_percent(sql), params)
        return cur

    def query(self, sql: str, params: tuple = ()) -> List[tuple]:
        self.count += 1
        cur = self._cursor(sql, params)
        rows = cur.fetchall()
        self.rows += len(rows)
        return rows

    def exec(self, sql: str, params: tuple = ()) -> Dict[str, Any]:
        """Run a write and report what the driver says about it: the last insert id (sqlite3's
        ``lastrowid``, PyMySQL's; psycopg has none — PostgreSQL executes RETURNING itself and so never
        needs one) and the affected-row count."""
        self.count += 1
        cur = self._cursor(sql, params)
        insert_id = getattr(cur, "lastrowid", None)
        return {"insert_id": insert_id, "affected": cur.rowcount if cur.rowcount is not None else 0}

    def write_returning_id(self, sql: str, params: tuple, recovery: Optional[Dict[str, Any]]) -> int:
        """A write that hands back the id of the row it wrote — the `` RETURNING id`` the authored native
        module declares for every id-chaining write (``benchmark/crosslang/native-model.ts``). The baseline
        issues the SAME statement and reads the SAME row back, so the two surfaces do equal work.

        ``recovery`` is the artifact's entry for this statement: None wherever the database executes the
        RETURNING itself, and on MySQL — which cannot parse it — the write with the clause stripped plus
        the keyed SELECT that recovers the written rows, both from the library's own
        ``buildMysqlReselect`` (``benchmark/crosslang/derive-ops.ts``). It belongs to the SAME logical
        statement — the runtime's seam counts a MySQL RETURNING write as one (its recovery runs below the
        seam) while counting the row it recovers — so the rows are tallied here and the statement count is
        not bumped a second time.
        """
        if recovery is None:
            return int(self.query(sql, params)[0][0])
        if recovery["lockSql"]:
            # An UPDATE (#361): lock and key its rows BEFORE the write, then recover the written rows by
            # those keys. The lock read is below the runtime's seam, so it is neither counted nor tallied.
            nothing = {"insert_id": None, "affected": 0}
            locked = [tuple(r) for r in self._cursor(recovery["lockSql"], _bind_recovery(recovery["lockBinds"], params, nothing)).fetchall()]
            self.exec(recovery["writeSql"], params)
            if not locked:
                raise RuntimeError(f"the UPDATE locked no row, so there is no id to return ({recovery['writeSql'][:60]!r})")
            keys = tuple(v for row in locked for v in row)
            rows = self._recover_rows(_keyed_select_sql(recovery, len(locked)), keys)
            if len(rows) != len(locked):
                raise RuntimeError(f"the UPDATE locked {len(locked)} row(s) but its recovery found {len(rows)} ({recovery['writeSql'][:60]!r})")
            return int(rows[0][0])
        wrote = self.exec(recovery["writeSql"], params)
        bound = _bind_recovery(recovery["binds"], params, wrote)
        return int(self._recover_rows(recovery["selectSql"], bound)[0][0])

    def _recover_rows(self, sql: str, params: tuple) -> List[tuple]:
        """Fetch belonging to the logical statement just issued: rows tallied, statement count not bumped."""
        cur = self._cursor(sql, params)
        rows = [tuple(r) for r in cur.fetchall()]
        self.rows += len(rows)
        return rows

    def exec_script(self, sql: str) -> None:
        # param-free control statement (BEGIN / COMMIT)
        self.count += 1
        self._cursor(sql, ())


def _keyed_select_sql(recovery: Dict[str, Any], rows: int) -> str:
    """An UPDATE recovery's ``selectSql`` completed for ``rows`` locked keys: one ``(?, …)`` tuple per row in
    ``keyCols`` order, then `` ORDER BY <keyCols>`` — the ``keyedSelectSql`` of
    ``src/scp/makesql/mysql-returning.ts``. The lock read returns exactly ``keyCols``, so a row binds as is."""
    tuple_ = "(" + ", ".join("?" for _ in recovery["keyCols"]) + ")"
    return f"{recovery['selectSql']}({', '.join(tuple_ for _ in range(rows))}) ORDER BY {', '.join(recovery['keyCols'])}"


def _bind_recovery(binds: List[Dict[str, Any]], params: tuple, wrote: Dict[str, Any]) -> tuple:
    """The recovering SELECT's params, from the write's own params and what the driver reported — the
    ``bindReselect`` of ``src/scp/makesql/mysql-returning.ts``, where these kinds are defined. A kind the
    driver cannot answer is a HARD failure: recovering the wrong rows quietly is what this path removes."""
    out = []
    for b in binds:
        kind = b["kind"]
        if kind == "param":
            out.append(params[b["index"]])
            continue
        if wrote["insert_id"] is None:
            raise RuntimeError(f"recovery binds {kind!r}, but this driver reported no insert id for the write")
        if kind == "lastId":
            out.append(wrote["insert_id"])
        elif kind == "highId":
            out.append(wrote["insert_id"] + max(1, wrote["affected"]))
        else:
            raise RuntimeError(f"unknown recovery bind kind {kind!r}")
    return tuple(out)


def open_db(dialect: str = "sqlite") -> Db:
    """The raw driver connection for ONE target — the SAME database the native cell of that dialect uses
    (#145 invariant 1), seeded from the SAME `.setup/<dialect>.json` (invariant 2). Autocommit
    everywhere, so the explicit BEGIN/COMMIT below bracket exactly one tx, as the native cell's driver
    does. No litedbmodel runtime, no generated module — raw driver only (invariant 6). An unknown or
    unreachable target is a LOUD failure."""
    setup = lm_bench_setup.load(dialect)
    if dialect == "sqlite":
        conn = sqlite3.connect(":memory:", isolation_level=None, cached_statements=64)
    elif dialect == "postgres":
        import psycopg  # lazy: the sqlite pilot never needs it
        from psycopg.types.string import TextLoader

        conn = psycopg.connect(
            host=os.environ.get("TEST_DB_HOST", "localhost"),
            port=int(os.environ.get("TEST_DB_PORT", "5433")),
            user=os.environ.get("TEST_DB_USER", "testuser"),
            password=os.environ.get("TEST_DB_PASSWORD", "testpass"),
            dbname=os.environ.get("TEST_DB_NAME", "testdb"),
            autocommit=True,
        )
        # A timestamp as the server's text, as the native cell answers it.
        conn.adapters.register_loader("timestamp", TextLoader)
    elif dialect == "mysql":
        import pymysql  # lazy
        from pymysql.constants import FIELD_TYPE
        from pymysql.converters import conversions

        conn = pymysql.connect(
            host=os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"),
            port=int(os.environ.get("TEST_MYSQL_PORT", "3307")),
            user=os.environ.get("TEST_MYSQL_USER", "testuser"),
            password=os.environ.get("TEST_MYSQL_PASSWORD", "testpass"),
            database=os.environ.get("TEST_MYSQL_DB", "testdb"),
            autocommit=True,
            # A timestamp as the server's text, as the native cell answers it.
            conv={k: v for k, v in conversions.items() if k not in (FIELD_TYPE.TIMESTAMP, FIELD_TYPE.DATETIME)},
        )
    else:
        raise SystemExit(f"orm_bench_sdk: unknown target {dialect!r} (sqlite|postgres|mysql)")
    db = Db(conn, dialect)
    for stmt in setup["schema"]:
        db.exec_script(stmt)
    db.count = 0
    return db


def seed(db: Db) -> None:
    """DELETE + INSERT this target's canonical fixture, off-seam so it is never counted."""
    setup = lm_bench_setup.load(db.dialect)
    for stmt in setup["delete"] + setup["insert"]:
        if db.dialect == "sqlite":
            db.conn.execute(stmt)
        else:
            db.conn.cursor().execute(stmt)


@lru_cache(maxsize=None)
def _takes_an_array(sql: str) -> bool:
    """Does the statement cast its param to a PostgreSQL array (``= ANY(?::bigint[])``)? The statement says which
    encoding it wants, so the encoding stays tied to it."""
    return re.search(r"::\w+\[\]", sql) is not None


def _key_param(keys: list, sql: str) -> Any:
    """One relation level's key set as the ONE param the captured SQL expects — never N placeholders, or the baseline
    would run different SQL: the list itself where the statement takes a PostgreSQL array, else its JSON."""
    return keys if _takes_an_array(sql) else json.dumps(keys)


def _batch_params(db: Db, records: List[dict], sql: str, columns: List[str]) -> tuple:
    """A batch write's record set as the param(s) the captured statement expects: ONE JSON array on
    MySQL/SQLite, one array PER COLUMN on PostgreSQL (its ``UNNEST`` form takes column arrays). The payload
    repeats once per ``?`` — updateMany's SET subquery and its WHERE each read it.

    ``columns`` is the statement's OWN column list (``batchColumns``, read off the SQL by derive-ops.ts).
    PostgreSQL's ``UNNEST(?::int[], ?::text[]) AS v(id, name)`` binds the Nth array to the Nth alias, so
    the order is the statement's to choose; sorting the record's keys agreed with it only by accident."""
    if db.dialect == "postgres":
        one = [[r[c] for r in records] for c in columns]
    else:
        one = [json.dumps(records)]
    reps = max(1, round(sql.count("?") / len(one)))
    return tuple(one * reps)


# ── the rows a read answers (the same as the native cell's) ─────────────────────────────────────────
# The generated module checks each cell for its declared type and answers dicts, the children of a relation under its
# name. The baseline does both in the plainest way: one pass over the rows of each statement, one check per cell, no
# other copy. The last result is held in ``_SINK`` so it is not dropped before the timing ends.
_SINK: list = [None]


def _wrong(model, field, expected, value):
    return TypeError(f"{model}.{field}: expected {expected}, got {type(value).__name__}")


def _users(rows):
    out = []
    for id, email, name in rows:
        if type(id) is not int:
            raise _wrong("User", "id", "int", id)
        if type(email) is not str and email is not None:
            raise _wrong("User", "email", "string", email)
        if type(name) is not str and name is not None:
            raise _wrong("User", "name", "string", name)
        out.append({"email": email, "id": id, "name": name})
    return out


def _one(rows):
    """The row of a read by a unique key or with LIMIT 1, or None."""
    return rows[0] if rows else None


def _posts_full(rows) -> List[dict]:
    """``filterPaginateSort``'s rows, every column of a post."""
    out = []
    for id, title, content, published, author_id, created_at in rows:
        if type(id) is not int:
            raise _wrong("Post", "id", "int", id)
        if type(title) is not str and title is not None:
            raise _wrong("Post", "title", "string", title)
        if type(content) is not str and content is not None:
            raise _wrong("Post", "content", "string", content)
        if type(published) is not int and published is not None:
            raise _wrong("Post", "published", "int", published)
        if type(author_id) is not int and author_id is not None:
            raise _wrong("Post", "author_id", "int", author_id)
        if type(created_at) is not str and created_at is not None:
            raise _wrong("Post", "created_at", "string", created_at)
        out.append({"author_id": author_id, "content": content, "created_at": created_at, "id": id, "published": published, "title": title})
    return out


def _with_posts(db: Db, users: List[dict], sql: str) -> List[dict]:
    if not users:
        return users
    by_id = {}
    for user in users:
        by_id[user["id"]] = user["posts"] = []
    for id, title, author_id in db.query(sql, (_key_param(list(by_id), sql),)):
        if type(id) is not int:
            raise _wrong("Post", "id", "int", id)
        if type(title) is not str and title is not None:
            raise _wrong("Post", "title", "string", title)
        if type(author_id) is not int:
            raise _wrong("Post", "author_id", "int", author_id)
        by_id[author_id].append({"author_id": author_id, "id": id, "title": title})
    return users


def _with_posts_and_comments(db: Db, users: List[dict], post_sql: str, comment_sql: str) -> List[dict]:
    if not users:
        return users
    by_user, by_post = {}, {}
    for user in users:
        by_user[user["id"]] = user["posts"] = []
    for id, title, author_id in db.query(post_sql, (_key_param(list(by_user), post_sql),)):
        if type(id) is not int:
            raise _wrong("Post", "id", "int", id)
        if type(title) is not str and title is not None:
            raise _wrong("Post", "title", "string", title)
        if type(author_id) is not int:
            raise _wrong("Post", "author_id", "int", author_id)
        comments = by_post[id] = []
        by_user[author_id].append({"author_id": author_id, "comments": comments, "id": id, "title": title})
    if by_post:
        for id, body, post_id in db.query(comment_sql, (_key_param(list(by_post), comment_sql),)):
            if type(id) is not int:
                raise _wrong("Comment", "id", "int", id)
            if type(body) is not str and body is not None:
                raise _wrong("Comment", "body", "string", body)
            if type(post_id) is not int:
                raise _wrong("Comment", "post_id", "int", post_id)
            by_post[post_id].append({"body": body, "id": id, "post_id": post_id})
    return users


def _tenant_users(db: Db, sql: List[str]) -> List[dict]:
    """``compositeRelations``: both relations are keyed by a pair of columns."""
    users, by_user = [], {}
    for tenant_id, user_id, name in db.query(sql[0]):
        if type(tenant_id) is not int:
            raise _wrong("TenantUser", "tenant_id", "int", tenant_id)
        if type(user_id) is not int:
            raise _wrong("TenantUser", "user_id", "int", user_id)
        if type(name) is not str and name is not None:
            raise _wrong("TenantUser", "name", "string", name)
        posts = by_user[tenant_id, user_id] = []
        users.append({"name": name, "posts": posts, "tenant_id": tenant_id, "user_id": user_id})
    if not users:
        return users
    by_post = {}
    for tenant_id, post_id, user_id, title in db.query(sql[1], (_key_param(list(by_user), sql[1]),)):
        if type(tenant_id) is not int:
            raise _wrong("TenantPost", "tenant_id", "int", tenant_id)
        if type(post_id) is not int:
            raise _wrong("TenantPost", "post_id", "int", post_id)
        if type(user_id) is not int:
            raise _wrong("TenantPost", "user_id", "int", user_id)
        if type(title) is not str and title is not None:
            raise _wrong("TenantPost", "title", "string", title)
        comments = by_post[tenant_id, post_id] = []
        by_user[tenant_id, user_id].append({"comments": comments, "post_id": post_id, "tenant_id": tenant_id, "title": title, "user_id": user_id})
    if by_post:
        for tenant_id, comment_id, post_id, body in db.query(sql[2], (_key_param(list(by_post), sql[2]),)):
            if type(tenant_id) is not int:
                raise _wrong("TenantComment", "tenant_id", "int", tenant_id)
            if type(comment_id) is not int:
                raise _wrong("TenantComment", "comment_id", "int", comment_id)
            if type(post_id) is not int:
                raise _wrong("TenantComment", "post_id", "int", post_id)
            if type(body) is not str and body is not None:
                raise _wrong("TenantComment", "body", "string", body)
            by_post[tenant_id, post_id].append({"body": body, "comment_id": comment_id, "post_id": post_id, "tenant_id": tenant_id})
    return users


# ── the 19 ops (native-cell order). Fixed inputs mirror the python native cell; mutating ops vary their
#    UNIQUE column by it. Read LIMIT/ORDER shapes match the ops SSoT (== the native generated SQL). ────
def run_op(db: Db, doc: Dict[str, Any], op: str, it: int) -> None:
    """Run ONE op, issuing the statements the GENERATED module issues for this dialect (``doc["ops"][op]``,
    captured at the runtime seam), binding the values the axis SSoT declares (``doc["inputs"][op]``) and
    recovering a MySQL RETURNING write exactly as the runtime does (``doc["recover"]``, derived from the
    captured write by the library's own ``buildMysqlReselect``). The baseline hand-writes no SQL and no
    value: the report divides native by sdk, which only isolates the runtime's cost if both send the DB the
    same statements with the same params. What stays hand-written is what a raw-driver user writes: param
    binding, decode, grouping children into parents, and the transaction bracket of an op that writes."""
    if op not in WRITE_OPS:
        return _run_body(db, doc, op, it)
    db.exec_script("BEGIN")
    _run_body(db, doc, op, it)
    db.exec_script("COMMIT")


def _run_body(db: Db, doc: Dict[str, Any], op: str, it: int) -> None:
    sql = doc["ops"][op]
    inp = lm_bench_setup.op_input(doc, op, it)
    rec = lambda i: lm_bench_setup.recovery(doc, op, i)  # noqa: E731
    if op == "findAll":
        _SINK[0] = _users(db.query(sql[0]))
    elif op == "filterPaginateSort":
        _SINK[0] = _posts_full(db.query(sql[0], (inp["published"],)))
    elif op == "findFirst":
        _SINK[0] = _one(_users(db.query(sql[0], (inp["name"],))))
    elif op == "findUnique":
        _SINK[0] = _one(_users(db.query(sql[0], (inp["email"],))))
    elif op == "nestedFindAll":
        _SINK[0] = _with_posts(db, _users(db.query(sql[0])), sql[1])
    elif op == "nestedFindFirst":
        _SINK[0] = _one(_with_posts(db, _users(db.query(sql[0], (inp["name"],))), sql[1]))
    elif op == "nestedFindUnique":
        _SINK[0] = _one(_with_posts(db, _users(db.query(sql[0], (inp["email"],))), sql[1]))
    elif op == "nestedRelations":
        _SINK[0] = _with_posts_and_comments(db, _users(db.query(sql[0])), sql[1], sql[2])
    elif op == "compositeRelations":
        _SINK[0] = _tenant_users(db, sql)
    elif op == "create":
        db.exec(sql[0], (inp["email"], inp["name"]))
    elif op == "update":
        db.exec(sql[0], (inp["name"], inp["id"]))
    elif op == "upsert":
        db.exec(sql[0], (inp["email"], inp["name"]))
    elif op in ("createMany", "upsertMany", "updateMany"):
        # The SAME 10 records the native module writes, bound the way the statement asks for them.
        db.exec(sql[0], _batch_params(db, inp["rows"], sql[0], lm_bench_setup.batch_columns(doc, op)))
    elif op == "nestedCreate":
        uid = db.write_returning_id(sql[0], (inp["email"], inp["name"]), rec(0))
        db.exec(sql[1], (uid, inp["title"]))
    elif op == "nestedUpsert":
        uid = db.write_returning_id(sql[0], (inp["email"], inp["name"]), rec(0))
        db.exec(sql[1], (uid, inp["title"]))
    elif op == "nestedUpdate":
        # The generated runner chains the dependent UPDATE off the id the first UPDATE returned; taking the
        # id from the input instead would skip a statement's worth of work.
        uid = db.write_returning_id(sql[0], (inp["name"], inp["id"]), rec(0))
        db.exec(sql[1], (inp["title"], uid))
    elif op == "delete":
        uid = db.write_returning_id(sql[0], (inp["email"], inp["name"]), rec(0))
        db.exec(sql[1], (uid,))
    else:
        raise ValueError(f"unknown op {op!r}")


# ── safety expectations (mirror the native cell) ──────────────────────────────────────────────────
RELATION_QUERY_COUNTS = {"nestedFindAll": 2, "nestedFindFirst": 2, "nestedFindUnique": 2,
                         "nestedRelations": 3, "compositeRelations": 3}
BATCH_QUERY_COUNTS = {"createMany": 3, "upsertMany": 3, "updateMany": 3}  # BEGIN + ONE statement for N records + COMMIT
# tx: BEGIN + body + COMMIT — the same count the native cell proves, since the baseline issues the same
# statements (a MySQL RETURNING write plus its recovery is ONE logical statement in both surfaces).
TX_STMT_COUNTS = {"nestedCreate": 4, "nestedUpsert": 4, "nestedUpdate": 4, "delete": 4}


def _measure(dialect: str, reps: int, warmup: int) -> None:
    db = open_db(dialect)
    doc = lm_bench_setup.load(dialect)
    print("cell,dialect,op,iter,us,rows")
    for op in OPS:
        seed(db)  # re-seed before each op (matches the native cell)
        # One UN-TIMED probe per op measures the rows it moves — the report's per-row denominator (#170).
        db.rows = 0
        run_op(db, doc, op, 0)
        rows = db.rows
        for it in range(warmup):
            run_op(db, doc, op, it + 1)
        for it in range(reps):
            # Unique iteration id: the probe took 0, so warmup/timed start at 1.
            g = it + warmup + 1
            t = time.perf_counter_ns()
            run_op(db, doc, op, g)
            us = (time.perf_counter_ns() - t) // 1000
            print(f"sdk,{dialect},{op},{it},{us},{rows}")


def _safety(dialect: str) -> None:
    db = open_db(dialect)
    doc = lm_bench_setup.load(dialect)
    expected = {**RELATION_QUERY_COUNTS, **BATCH_QUERY_COUNTS, **TX_STMT_COUNTS}
    print("op                    statements  rows")
    for op in OPS:
        seed(db)
        db.count = 0
        db.rows = 0
        run_op(db, doc, op, 0)
        got, rows = db.count, db.rows
        want = expected.get(op)
        mark = "ok" if want is None or got == want else f"STATEMENT-COUNT MISMATCH (want {want})"
        # The machine-readable half, in the ONE format every cell prints, so `run-cells.sh` can hold the
        # ten cells to the same statements and rows per op instead of ten human tables being eyeballed.
        print(f"proof,sdk,{dialect},{op},{got},{rows}")
        print(f"{op:<20}  {got:<10}  {rows:<6} {mark}")
        assert want is None or got == want, f"{op} statement-count regression: got {got}, expect {want}"


def main(argv: List[str]) -> None:
    if argv and argv[0] == "safety":
        _safety(argv[1] if len(argv) > 1 else "sqlite")
        return
    dialect = argv[0] if argv else "sqlite"
    reps = int(argv[1]) if len(argv) > 1 else 300
    warmup = int(argv[2]) if len(argv) > 2 else 30
    _measure(dialect, reps, warmup)


if __name__ == "__main__":
    main(sys.argv[1:])
