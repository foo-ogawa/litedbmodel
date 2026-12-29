"""Raw-driver SDK-baseline ORM-bench cell (python leg) — the apples-to-apples twin of
``orm_bench.main`` (the native-codegen cell).

It runs the SAME 19 ORM ops over the SAME canonical fixture and the SAME in-memory sqlite storage the
native cell uses (``sqlite3.connect(":memory:")`` ↔ the native's ``SqliteDriver.in_memory``), but every
op is HAND-WRITTEN SQL issued straight at the ``sqlite3`` driver connection. ``litedbmodel_runtime`` and
the bc-generated ``behaviors_generated`` module are NOT imported and NOT in the path.

Fairness (a strawman SDK invalidates the comparison):
  - SAME storage: in-memory sqlite (no file → no fsync/WAL the native in-memory cell never pays).
  - Prepared-statement REUSE: ``sqlite3`` caches the compiled statement by SQL text at the connection
    level (``cached_statements``), so re-issuing the same op's SQL reuses the prepared statement across
    iterations — matching the native runtime's prepared-statement cache, not a re-parse-per-call strawman.
  - N+1-FREE relations: parent read → pluck keys → ONE batched child read (WHERE fk IN (…)) → group in
    memory, the SAME query counts the native cell proves (nestedFindAll=2, nestedRelations=3,
    compositeRelations=3, a write = BEGIN + body + COMMIT).
  - SAME seed + inputs as the native twin: the small canonical nested fixture (mirrored from
    ``orm_bench.main`` — the fixture each isolated cell carries), re-seeded before each op, and the SAME
    per-op inputs, statements and RETURNING recoveries — all read from the ONE artifact every cell loads.

Usage: ``python -m orm_bench_sdk.main <dialect> [reps] [warmup]`` or
``python -m orm_bench_sdk.main safety <dialect>``.
"""

from __future__ import annotations

import json
import operator
import os
import re
import sqlite3
import sys
import time
from collections import defaultdict
from typing import Any, Dict, List, Optional, Tuple

# The shared seed-SSoT loader lives at the python/ root (one dir above this package) — anchor its import
# to this file so it resolves regardless of cwd.
# @implements BENCH-1
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import lm_bench_setup  # noqa: E402

# ── schema + seed from the ONE seed SSoT (benchmark/crosslang/.setup/sqlite.json, emitted from
#    orm-domain.ts) — the SAME fixture the native twin loads. Shared TEST DATA, not covered code. ──
# @implements BENCH-1
_SETUP = lm_bench_setup.load("sqlite")
# @implements BENCH-1
SCHEMA: List[str] = _SETUP["schema"]  # drop + create, applied once at open
# @implements BENCH-1
SEED: List[str] = _SETUP["delete"] + _SETUP["insert"]  # empty + the canonical 110-user fixture, per op

# @implements BENCH-1
OPS: List[str] = [
    "findAll", "filterPaginateSort", "findFirst", "findUnique",
    "nestedFindAll", "nestedFindFirst", "nestedFindUnique", "nestedRelations", "compositeRelations",
    "create", "update", "upsert", "createMany", "upsertMany", "updateMany",
    "nestedCreate", "nestedUpsert", "nestedUpdate", "delete",
]

# ── the ONE exec seam. All DB access rides these methods, so the statement counter (safety proof) lives
#    in one place. Prepared-statement reuse is the sqlite3 connection's own statement cache. ──────────
# @implements BENCH-1
class Db:
    """The ONE exec seam. All DB access rides these methods, so the statement counter (the safety proof)
    lives in one place, and the DIALECT lives here too: `sql()` renders this connection's placeholder
    style, so every op below writes `?` once and the seam adapts it. Prepared-statement reuse is the
    driver's own statement cache (sqlite3 by SQL text; psycopg / PyMySQL server-side)."""

    # @implements BENCH-1
    def __init__(self, conn: Any, dialect: str = "sqlite") -> None:
        self.conn = conn
        self.dialect = dialect
        self.texts: Dict[str, str] = {}  # each statement as the driver takes it, made once
        self.count = 0
        # Rows this hand-written baseline scanned (#170) — the report's per-row denominator, and the
        # proof the baseline moved the SAME rows the native cell did (a baseline that fetched fewer
        # would post a flattering ratio).
        self.rows = 0

    # @implements BENCH-1
    def sql(self, sql: str) -> str:
        """`?` → the driver's placeholder. psycopg and PyMySQL both bind `%s` positionally; sqlite3 takes
        `?` as written. A literal `%` is doubled for the two `%s` drivers."""
        if self.dialect == "sqlite":
            return sql
        text = self.texts.get(sql)
        if text is None:
            text = self.texts[sql] = sql.replace("%", "%%").replace("?", "%s")
        return text

    # @implements BENCH-1
    def _cursor(self, sql: str, params: tuple):
        # sqlite3's Connection.execute RETURNS the cursor; psycopg / PyMySQL execute ON one.
        if self.dialect == "sqlite":
            return self.conn.execute(sql, tuple(params))
        cur = self.conn.cursor()
        cur.execute(self.sql(sql), tuple(params))
        return cur

    # @implements BENCH-1
    def query(self, sql: str, params: tuple = ()) -> List[tuple]:
        self.count += 1
        cur = self._cursor(sql, params)
        rows = cur.fetchall()
        self.rows += len(rows)
        return [tuple(r) for r in rows]

    # @implements BENCH-1
    def exec(self, sql: str, params: tuple = ()) -> Optional[int]:
        """Run a write and give its insert id (sqlite3's ``lastrowid``, PyMySQL's; psycopg has none — PostgreSQL
        executes RETURNING itself and so never needs one)."""
        self.count += 1
        return getattr(self._cursor(sql, params), "lastrowid", None)

    # @implements BENCH-1
    def write_returning_id(self, sql: str, params: tuple, recovery: Optional[Dict[str, Any]]) -> int:
        """A write that hands back the id of the row it wrote — the `` RETURNING id`` the authored native
        module declares for every id-chaining write (``benchmark/crosslang/behaviors.ts``). The baseline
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
        insert_id = self.exec(recovery["writeSql"], params)
        if recovery["idColumn"]:
            self.rows += 1
            return int(insert_id)
        bound = tuple(params[i] for i in recovery["binds"])
        return int(self._recover_rows(recovery["selectSql"], bound)[0][0])

    # @implements BENCH-1
    def _recover_rows(self, sql: str, params: tuple) -> List[tuple]:
        """Fetch belonging to the logical statement just issued: rows tallied, statement count not bumped."""
        cur = self._cursor(sql, params)
        rows = [tuple(r) for r in cur.fetchall()]
        self.rows += len(rows)
        return rows

    # @implements BENCH-1
    def exec_script(self, sql: str) -> None:
        # param-free control statement (BEGIN / COMMIT)
        self.count += 1
        self._cursor(sql, ())


# @implements BENCH-1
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

        conn = psycopg.connect(**lm_bench_setup.connection_args(dialect), autocommit=True)
        conn.adapters.register_loader("timestamp", TextLoader)  # a time is its text, as litedbmodel gives it
    elif dialect == "mysql":
        import pymysql  # lazy
        from pymysql.constants import FIELD_TYPE
        from pymysql.converters import conversions

        conv = {k: v for k, v in conversions.items() if k not in (FIELD_TYPE.DATETIME, FIELD_TYPE.TIMESTAMP)}  # a time is its text

        conn = pymysql.connect(**lm_bench_setup.connection_args(dialect, "database"), autocommit=True, conv=conv)
    else:
        raise SystemExit(f"orm_bench_sdk: unknown target {dialect!r} (sqlite|postgres|mysql)")
    db = Db(conn, dialect)
    for stmt in setup["schema"]:
        db.exec_script(stmt)
    db.count = 0
    return db


# @implements BENCH-1
def seed(db: Db) -> None:
    """DELETE + INSERT this target's canonical fixture, off-seam so it is never counted."""
    setup = lm_bench_setup.load(db.dialect)
    for stmt in setup["delete"] + setup["insert"]:
        if db.dialect == "sqlite":
            db.conn.execute(stmt)
        else:
            db.conn.cursor().execute(stmt)


# ── nested materialization (fair vs the native cell) ───────────────────────────────────────────────
# The native ORM assembles a nested TYPED object graph: each parent record with its child list nested
# under the relation key (the runtime group_children builds it; the generated de-box holds it). The SDK
# mirrors that — decode every selected column into a plain typed record (a __slots__ class) and ATTACH the
# grouped children into their parent BY MOVE (drain the group map into ``parent.children``, no per-parent
# copy). The fully-assembled list-of-parents is held in ``_SINK`` so it isn't dropped before timing ends.
#
# The payload fields (email/name/title/body) are decoded-then-held (the same decode the native pays) but
# never read downstream — only the key columns drive the grouping.
# @implements BENCH-1
class User:
    __slots__ = ("id", "email", "name", "posts")

    # @implements BENCH-1
    def __init__(self, id: Any, email: Any, name: Any) -> None:
        self.id = id
        self.email = email
        self.name = name
        self.posts: list = []


# @implements BENCH-1
class Post:
    __slots__ = ("id", "title", "content", "published", "author_id", "created_at", "comments")

    # @implements BENCH-1
    def __init__(self, id: Any, title: Any, content: Any, published: Any, author_id: Any, created_at: Any) -> None:
        self.id = id
        self.title = title
        self.content = content
        self.published = published
        self.author_id = author_id
        self.created_at = created_at
        self.comments: list = []


# @implements BENCH-1
class PostFull:
    """`filterPaginateSort`'s row — the FULL projection the native module declares as ``PostFullRow``. A read
    is only usable as data once its columns are in typed fields, so the baseline materializes this exactly as
    the native cell de-boxes into its own row type; stopping at the driver's tuple would compare a decode
    against no decode."""

    __slots__ = ("id", "title", "content", "published", "author_id", "created_at")

    # @implements BENCH-1
    def __init__(self, id: Any, title: Any, content: Any, published: Any, author_id: Any, created_at: Any) -> None:
        self.id = id
        self.title = title
        self.content = content
        self.published = published
        self.author_id = author_id
        self.created_at = created_at


# @implements BENCH-1
class Comment:
    __slots__ = ("id", "body", "post_id")

    # @implements BENCH-1
    def __init__(self, id: Any, body: Any, post_id: Any) -> None:
        self.id = id
        self.body = body
        self.post_id = post_id


# @implements BENCH-1
class TenantUser:
    __slots__ = ("tenant_id", "user_id", "name", "posts")

    # @implements BENCH-1
    def __init__(self, tenant_id: Any, user_id: Any, name: Any) -> None:
        self.tenant_id = tenant_id
        self.user_id = user_id
        self.name = name
        self.posts: list = []


# @implements BENCH-1
class TenantPost:
    __slots__ = ("tenant_id", "post_id", "user_id", "title", "comments")

    # @implements BENCH-1
    def __init__(self, tenant_id: Any, post_id: Any, user_id: Any, title: Any) -> None:
        self.tenant_id = tenant_id
        self.post_id = post_id
        self.user_id = user_id
        self.title = title
        self.comments: list = []


# @implements BENCH-1
class TenantComment:
    __slots__ = ("tenant_id", "comment_id", "post_id", "body")

    # @implements BENCH-1
    def __init__(self, tenant_id: Any, comment_id: Any, post_id: Any, body: Any) -> None:
        self.tenant_id = tenant_id
        self.comment_id = comment_id
        self.post_id = post_id
        self.body = body


# The types of the columns of each class, and how many of them are its key, which holds no null.
# @implements BENCH-1
_COLUMNS: Dict[type, Tuple[Tuple[type, ...], int]] = {
    User: ((int, str, str), 1),
    Post: ((int, str, str, int, int, str), 1),
    PostFull: ((int, str, str, int, int, str), 1),
    Comment: ((int, str, int), 1),
    TenantUser: ((int, int, str), 2),
    TenantPost: ((int, int, int, str), 2),
    TenantComment: ((int, int, int, str), 2),
}


# @implements BENCH-1
def _of(db: Db, cls: Any, rows: List[tuple]) -> list:
    """``rows`` as objects of ``cls``, with the checks litedbmodel makes: a column is of its declared type, and the key holds no
    null. A value of SQLite has a type of its own; a column of the other two has one, which its first value has."""
    types, keys = _COLUMNS[cls]
    for i, want in enumerate(types):
        values = map(operator.itemgetter(i), rows)
        found = {*map(type, values)} if db.dialect == "sqlite" else {type(next((v for v in values if v is not None), None))}
        if not found <= {want, type(None)}:
            raise TypeError(f"{cls.__name__}: column {i} is not a {want.__name__}")
    out = []
    for r in rows:
        if r[0] is None or (keys == 2 and r[1] is None):
            raise TypeError(f"{cls.__name__}: the key is null")
        out.append(cls(*r))
    return out


# Holds the last materialized graph so it isn't dropped before the timed op ends (the python analogue of
# the rust cell's black_box(&roots)).
# @implements BENCH-1
_SINK: list = [None]


# @implements BENCH-1
_PG_ARRAY_CAST = re.compile(r"::\w+\[\]")


# @implements BENCH-1
def _pg_array_literal(values: list) -> str:
    """A PostgreSQL array literal (``{1,2,3}``), bound as TEXT and cast by the statement's own ``::int[]`` /
    ``::text[]`` — so it needs no driver-specific array support."""
    def one(v):
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return str(v)
        return '"' + str(v).replace("\\", "\\\\").replace('"', '\\"') + '"'
    return "{" + ",".join(one(v) for v in values) + "}"


# @implements BENCH-1
def _key_params(tuples: List[tuple], sql: str) -> tuple:
    """One relation level's key set as the params the captured SQL expects: on PostgreSQL an array per key
    column (``= ANY(?::t[])`` / ``unnest(?::t[], ?::t[])``), on MySQL and SQLite one JSON array
    (``JSON_TABLE(?)`` / ``json_each(?)``), of tuples for a composite key; never N placeholders. The array cast
    in the statement says which."""
    if " = ?" in sql:  # the children of one parent: the key itself
        return tuples[0]
    if _PG_ARRAY_CAST.search(sql):
        return tuple(_pg_array_literal(list(column)) for column in zip(*tuples))
    return (json.dumps([t[0] if len(t) == 1 else list(t) for t in tuples]),)


# @implements BENCH-1
def _batch_params(db: Db, records: List[dict], sql: str, columns: List[str]) -> tuple:
    """A batch write's record set as the param(s) the captured statement expects: ONE JSON array on
    MySQL/SQLite, one array PER COLUMN on PostgreSQL (its ``UNNEST`` form takes column arrays). The payload
    repeats once per ``?`` — updateMany's SET subquery and its WHERE each read it.

    ``columns`` is the statement's OWN column list (``batchColumns``, read off the SQL by derive-ops.ts).
    PostgreSQL's ``UNNEST(?::int[], ?::text[]) AS v(id, name)`` binds the Nth array to the Nth alias, so
    the order is the statement's to choose; sorting the record's keys agreed with it only by accident."""
    if db.dialect == "postgres":
        one = [_pg_array_literal([r[c] for r in records]) for c in columns]
    else:
        one = [json.dumps(records)]
    reps = max(1, round(sql.count("?") / len(one)))
    return tuple(one * reps)


# @implements BENCH-1
def _materialize_users_posts(db: Db, user_rows: List[tuple], child_sql: str) -> List[User]:
    users = _of(db, User, user_rows)
    if not users:
        return users
    posts = _of(db, Post, db.query(child_sql, _key_params([(u.id,) for u in users], child_sql)))
    by_author = defaultdict(list)
    for p in posts:
        by_author[p.author_id].append(p)
    for u in users:
        u.posts = by_author.pop(u.id, [])  # MOVE the grouped list into the parent
    return users


# @implements BENCH-1
def _materialize_users_posts_comments(db: Db, user_rows: List[tuple], post_sql: str, comment_sql: str) -> List[User]:
    users = _of(db, User, user_rows)
    if not users:
        return users
    posts = _of(db, Post, db.query(post_sql, _key_params([(u.id,) for u in users], post_sql)))
    if posts:
        comments = _of(db, Comment, db.query(comment_sql, _key_params([(p.id,) for p in posts], comment_sql)))
        by_post = defaultdict(list)
        for c in comments:
            by_post[c.post_id].append(c)
        for p in posts:
            p.comments = by_post.pop(p.id, [])
    by_author = defaultdict(list)
    for p in posts:
        by_author[p.author_id].append(p)
    for u in users:
        u.posts = by_author.pop(u.id, [])
    return users


# @implements BENCH-1
def _materialize_composite(db: Db, sql: List[str], parents: int) -> List[TenantUser]:
    tusers = _of(db, TenantUser, db.query(sql[0], (parents,)))
    if not tusers:
        return tusers
    ukeys = _key_params([(u.tenant_id, u.user_id) for u in tusers], sql[1])
    tposts = _of(db, TenantPost, db.query(sql[1], ukeys))
    if tposts:
        pkeys = _key_params([(p.tenant_id, p.post_id) for p in tposts], sql[2])
        tcomments = _of(db, TenantComment, db.query(sql[2], pkeys))
        by_post = defaultdict(list)
        for c in tcomments:
            by_post[(c.tenant_id, c.post_id)].append(c)
        for p in tposts:
            p.comments = by_post.pop((p.tenant_id, p.post_id), [])
    by_user = defaultdict(list)
    for p in tposts:
        by_user[(p.tenant_id, p.user_id)].append(p)
    for u in tusers:
        u.posts = by_user.pop((u.tenant_id, u.user_id), [])
    return tusers


# ── the 19 ops (native-cell order). Fixed inputs mirror the python native cell; mutating ops vary their
#    UNIQUE column by it. Read LIMIT/ORDER shapes match the ops SSoT (== the native generated SQL). ────
# @implements BENCH-1
def run_op(db: Db, doc: Dict[str, Any], op: str, inp: Dict[str, Any]) -> None:
    """Run ONE op with its inputs, which are made before the clock starts — a write as one transaction (:func:`_run_statements` says what the statements are)."""
    if op not in TX_STMT_COUNTS:
        _run_statements(db, doc, op, inp)
        return
    db.exec_script("BEGIN")
    try:
        _run_statements(db, doc, op, inp)
        db.exec_script("COMMIT")
    except BaseException:
        try:
            db.exec_script("ROLLBACK")
        except Exception:  # noqa: BLE001 — the failure of the write is what the call gives
            pass
        raise


# @implements BENCH-1
def _run_statements(db: Db, doc: Dict[str, Any], op: str, inp: Dict[str, Any]) -> None:
    """Run ONE op, issuing the statements the GENERATED module issues for this dialect (``doc["ops"][op]``,
    captured at the runtime seam), binding the values the axis SSoT declares (``doc["inputs"][op]``) and
    recovering a MySQL RETURNING write exactly as the runtime does (``doc["recover"]``, derived from the
    captured write by the library's own ``buildMysqlReselect``). The baseline hand-writes no SQL and no
    value: the report divides native by sdk, which only isolates the runtime's cost if both send the DB the
    same statements with the same params. What stays hand-written is what a raw-driver user writes: param
    binding, decode, grouping children into parents, and the transaction bracket."""
    sql = doc["ops"][op]
    rec = lambda i: lm_bench_setup.recovery(doc, op, i)  # noqa: E731
    if op == "findAll":
        _SINK[0] = _of(db, User, db.query(sql[0]))
    elif op == "filterPaginateSort":
        _SINK[0] = _of(db, PostFull, db.query(sql[0], (inp["published"],)))
    elif op == "findFirst":
        _SINK[0] = _of(db, User, db.query(sql[0], (inp["name"],)))
    elif op == "findUnique":
        _SINK[0] = _of(db, User, db.query(sql[0], (inp["email"],)))
    elif op == "nestedFindAll":
        _SINK[0] = _materialize_users_posts(db, db.query(sql[0], (inp["parents"],)), sql[1])
    elif op == "nestedFindFirst":
        _SINK[0] = _materialize_users_posts(db, db.query(sql[0], (inp["name"],)), sql[1])
    elif op == "nestedFindUnique":
        _SINK[0] = _materialize_users_posts(db, db.query(sql[0], (inp["email"],)), sql[1])
    elif op == "nestedRelations":
        _SINK[0] = _materialize_users_posts_comments(db, db.query(sql[0], (inp["parents"],)), sql[1], sql[2])
    elif op == "compositeRelations":
        _SINK[0] = _materialize_composite(db, sql, inp["parents"])
    elif op == "create":
        db.exec(sql[0], (inp["email"], inp["name"]))
    elif op == "update":
        db.exec(sql[0], (inp["name"], inp["id"]))
    elif op == "upsert":
        # The captured statement declares ` RETURNING id`, so the baseline reads the id back too.
        _SINK[0] = db.write_returning_id(sql[0], (inp["email"], inp["name"]), rec(0))
    elif op in ("createMany", "upsertMany", "updateMany"):
        # The SAME 10 records the native module writes, bound the way the statement asks for them.
        db.exec(sql[0], _batch_params(db, inp["rows"], sql[0], lm_bench_setup.batch_columns(doc, op)))
    elif op in ("nestedCreate", "nestedUpsert"):
        uid = db.write_returning_id(sql[0], (inp["email"], inp["name"]), rec(0))
        db.exec(sql[1], (uid, inp["title"]))
    elif op == "nestedUpdate":
        db.exec(sql[0], (inp["name"], inp["id"]))
        db.exec(sql[1], (inp["title"], inp["id"]))
    elif op == "delete":
        uid = db.write_returning_id(sql[0], (inp["email"], inp["name"]), rec(0))
        db.exec(sql[1], (uid,))
    else:
        raise ValueError(f"unknown op {op!r}")


# ── safety expectations (mirror the native cell) ──────────────────────────────────────────────────
# @implements BENCH-1, REL-1
RELATION_QUERY_COUNTS = {"nestedFindAll": 2, "nestedFindFirst": 2, "nestedFindUnique": 2,
                         "nestedRelations": 3, "compositeRelations": 3}
# A write is BEGIN + body + COMMIT — the same count the native cell proves, since the baseline issues the same
# statements (a MySQL RETURNING write plus its recovery is ONE logical statement in both surfaces).
# @implements BENCH-1
TX_STMT_COUNTS = {"create": 3, "update": 3, "upsert": 3, "createMany": 3, "upsertMany": 3, "updateMany": 3,
                  "nestedCreate": 4, "nestedUpsert": 4, "nestedUpdate": 4, "delete": 4}


# @implements BENCH-1
def _measure(dialect: str, reps: int, warmup: int) -> None:
    db = open_db(dialect)
    doc = lm_bench_setup.load(dialect)
    print("cell,dialect,op,iter,us,rows")
    for op in OPS:
        seed(db)  # re-seed before each op (matches the native cell)
        # One UN-TIMED probe per op measures the rows it moves — the report's per-row denominator (#170).
        db.rows = 0
        run_op(db, doc, op, lm_bench_setup.op_input(doc, op, 0))
        rows = db.rows
        for it in range(warmup):
            run_op(db, doc, op, lm_bench_setup.op_input(doc, op, it + 1))
        for it in range(reps):
            # Unique iteration id: the probe took 0, so warmup/timed start at 1.
            inp = lm_bench_setup.op_input(doc, op, it + warmup + 1)
            t = time.perf_counter_ns()
            run_op(db, doc, op, inp)
            us = (time.perf_counter_ns() - t) / 1000
            print(f"sdk,{dialect},{op},{it},{us:.3f},{rows}")


# @implements BENCH-1
def _rows_in(result: Any) -> int:
    """The rows a read put into its result: those of the relations in their parents."""
    if not isinstance(result, list):
        return 0
    return sum(1 + _rows_in(getattr(row, "posts", None)) + _rows_in(getattr(row, "comments", None)) for row in result)


# @implements BENCH-1
def _safety(dialect: str) -> None:
    db = open_db(dialect)
    doc = lm_bench_setup.load(dialect)
    expected = {**RELATION_QUERY_COUNTS, **TX_STMT_COUNTS}
    print("op                    statements  rows")
    for op in OPS:
        seed(db)
        db.count = 0
        db.rows = 0
        run_op(db, doc, op, lm_bench_setup.op_input(doc, op, 0))
        got, rows = db.count, db.rows
        want = expected.get(op)
        mark = "ok" if want is None or got == want else f"STATEMENT-COUNT MISMATCH (want {want})"
        # The machine-readable half, in the ONE format every cell prints, so `run-cells.sh` can hold the
        # ten cells to the same statements and rows per op instead of ten human tables being eyeballed.
        if op in TX_STMT_COUNTS:
            cur = db.conn.cursor()
            cur.execute(doc["written"])
            result = lm_bench_setup.written_digest([line for (line,) in cur.fetchall()])
        else:
            result = lm_bench_setup.digest(_SINK[0])
        held = rows if op in TX_STMT_COUNTS else _rows_in(_SINK[0])
        for it in doc["compared"].get(op, []):
            run_op(db, doc, op, lm_bench_setup.op_input(doc, op, it))
            result += "/" + lm_bench_setup.digest(_SINK[0])
        print(f"proof,sdk,{dialect},{op},{got},{rows},{result}")
        print(f"{op:<20}  {got:<10}  {rows:<6} {mark}")
        assert want is None or got == want, f"{op} statement-count regression: got {got}, expect {want}"
        assert held == rows, f"{op} left rows out: read {rows}, the result holds {held}"


# @implements BENCH-1
def main(argv: List[str]) -> None:
    if argv and argv[0] == "safety":
        _safety(argv[1] if len(argv) > 1 else "sqlite")
        return
    dialect = argv[0] if argv else "sqlite"
    reps = int(argv[1]) if len(argv) > 1 else 300
    warmup = int(argv[2]) if len(argv) > 2 else 30
    _measure(dialect, reps, warmup)


# @implements BENCH-1
if __name__ == "__main__":
    main(sys.argv[1:])
