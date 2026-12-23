"""生成コード + runtime だけの費用を、同じ SQL を出す手書きと交互に測る（計測用。Python 版）。

go/lm_bench/lm_orm_native/split_test.go の Python 版。同じ 8 ケースを、

  surface native = bc が生成した ``behaviors_sqlite.py``（python-native）を ``with_leaf_transport`` で束ねて呼ぶ
                   （orm_bench/main.py と同じ呼び方。runtime は litedbmodel_runtime）
  surface hand   = 同じ SQL・同じ引数を DB-API の connection に直接出す手書き

で測る。方言は sqlite の生成物。

層 runtime: DB を通さない。runtime が受ける最も driver に近い口 = DB-API の connection / cursor
  （runtime 自身の ``SqliteDriver`` が呼ぶ ``connection.execute(sql, params)`` → cursor の ``description`` /
  ``fetchall()`` / ``rowcount`` / ``lastrowid`` / ``close()``）を stub で実装し、文ごとに決まった行（tuple）を返す。
  含まれる: 生成コードの実行・leaf（execute_sql / pluck_keys / group_children）・execute/run seam・
    SqliteDriver の行→dict 変換・with_transaction・結果の型の検査と整形。
  含まれない: sqlite3 の C 実装（文の準備・実行・行の取り出し）・DB 本体。stub の行（tuple）の生成は native / hand で同一。
層 sqlite: 実際の in-memory SQLite（fixture は benchmark/crosslang/.setup/sqlite.json）。ケースの前に再 seed する。

実行（python/ の下で）:
  SPLIT_LAYER=runtime python3 -m orm_bench.split
  SPLIT_LAYER=sqlite  python3 -m orm_bench.split
環境変数: SPLIT_LAYER=runtime|sqlite（既定 runtime）, SPLIT_ROUNDS（既定 10）, SPLIT_SCALE（既定 1.0）
"""

from __future__ import annotations

import gc
import json
import os
import sys
import time
import tracemalloc
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import lm_bench_setup  # noqa: E402

from litedbmodel_runtime import SqliteDriver, as_context, with_leaf_transport, with_transaction  # noqa: E402

from . import behaviors_sqlite as gen  # noqa: E402

DIALECT = "sqlite"

# ── 文（native が実際に出す文面。stub はこの文面で行を引く。違えば stub が落ちる）──
Q_USERS = "SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100"
Q_UNIQUE = "SELECT id, email, name FROM benchmark_users WHERE email = ? LIMIT 1"
Q_POSTS = "SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT value FROM json_each(?)) ORDER BY id ASC"
Q_COMMENTS = "SELECT id, body, post_id FROM benchmark_comments WHERE post_id IN (SELECT value FROM json_each(?)) ORDER BY id ASC"
Q_TUSERS = "SELECT tenant_id, user_id, name FROM benchmark_tenant_users ORDER BY user_id ASC LIMIT 100"
Q_TPOSTS = (
    "SELECT tenant_id, post_id, user_id, title FROM benchmark_tenant_posts WHERE (benchmark_tenant_posts.tenant_id, "
    "benchmark_tenant_posts.user_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)) "
    "ORDER BY post_id ASC"
)
Q_TCOMMENTS = (
    "SELECT tenant_id, comment_id, post_id, body FROM benchmark_tenant_comments WHERE (benchmark_tenant_comments.tenant_id, "
    "benchmark_tenant_comments.post_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)) "
    "ORDER BY comment_id ASC"
)
Q_CREATE = "INSERT INTO benchmark_users (email, name) VALUES (?, ?)"
Q_MANY = "INSERT INTO benchmark_users (email, name) SELECT json_extract(value, '$.email'), json_extract(value, '$.name') FROM json_each(?)"
Q_CREATE_RET = "INSERT INTO benchmark_users (email, name) VALUES (?, ?) RETURNING id"
Q_POST_INS = "INSERT INTO benchmark_posts (author_id, title) VALUES (?, ?)"


# ── stub の DB-API connection: 文ごとに決まった行（tuple）を返す ──
class StubCursor:
    __slots__ = ("description", "_rows", "rowcount", "lastrowid")

    def __init__(self, description: Any, rows: List[Tuple[Any, ...]], rowcount: int, lastrowid: int) -> None:
        self.description = description
        self._rows = rows
        self.rowcount = rowcount
        self.lastrowid = lastrowid

    def fetchall(self) -> List[Tuple[Any, ...]]:
        return self._rows

    def close(self) -> None:
        pass


class StubConn:
    """sqlite3.Connection の ``execute`` と同じ形の口。"""

    def __init__(self) -> None:
        # sql -> (description, columns（列ごとの値の list）, rowcount)
        self.tables: Dict[str, Tuple[Any, Tuple[List[Any], ...], int]] = {}
        self.rec: Optional[List[Tuple[str, Tuple[Any, ...]]]] = None

    def put(self, sql: str, names: Sequence[str], cols: Sequence[List[Any]], rowcount: int = -1) -> None:
        desc = tuple((n, None, None, None, None, None, None) for n in names)
        self.tables[sql] = (desc, tuple(cols), rowcount)

    def execute(self, sql: str, params: Sequence[Any] = ()) -> StubCursor:
        if self.rec is not None:
            self.rec.append((sql, tuple(params)))
        t = self.tables.get(sql)
        if t is None:
            if sql in ("BEGIN", "COMMIT", "ROLLBACK"):
                return StubCursor(None, [], -1, 0)
            raise RuntimeError("stub: 知らない文: " + sql)
        desc, cols, rowcount = t
        # 取り出しのたびに新しい tuple の行を作る（sqlite3 と同じ）
        rows = list(zip(*cols)) if cols else []
        return StubCursor(desc, rows, rowcount, 7)


def new_stub() -> StubConn:
    s = StubConn()
    rng = range
    users = (
        list(range(1, 101)),
        ["user%d@example.com" % i for i in rng(100)],
        ["User %d" % i for i in rng(100)],
    )
    s.put(Q_USERS, ("id", "email", "name"), users)
    s.put(Q_UNIQUE, ("id", "email", "name"), [c[:1] for c in users])
    s.put(
        Q_POSTS,
        ("id", "title", "author_id"),
        [list(range(1, 1001)), ["Post title %d" % i for i in rng(1000)], [i % 100 + 1 for i in rng(1000)]],
    )
    s.put(
        Q_COMMENTS,
        ("id", "body", "post_id"),
        [list(range(1, 10001)), ["Comment body %d" % i for i in rng(10000)], [i % 1000 + 1 for i in rng(10000)]],
    )
    s.put(
        Q_TUSERS,
        ("tenant_id", "user_id", "name"),
        [[i % 10 + 1 for i in rng(100)], list(range(1, 101)), ["Tenant user %d" % i for i in rng(100)]],
    )
    s.put(
        Q_TPOSTS,
        ("tenant_id", "post_id", "user_id", "title"),
        [
            [i % 100 % 10 + 1 for i in rng(1000)],
            list(range(1, 1001)),
            [i % 100 + 1 for i in rng(1000)],
            ["Post %d" % i for i in rng(1000)],
        ],
    )
    s.put(
        Q_TCOMMENTS,
        ("tenant_id", "comment_id", "post_id", "body"),
        [
            [i % 1000 % 100 % 10 + 1 for i in rng(10000)],
            list(range(1, 10001)),
            [i % 1000 + 1 for i in rng(10000)],
            ["Comment %d" % i for i in rng(10000)],
        ],
    )
    s.put(Q_CREATE, (), [], 1)
    s.put(Q_MANY, (), [], 10)
    s.put(Q_CREATE_RET, ("id",), [[7]], 1)
    s.put(Q_POST_INS, (), [], 1)
    return s


# ── 手書き: connection に文を直接出し、行を dict へ直接受ける ──
# 型の検査は生成コードの de-box（int は bool でなく i64 の範囲 / string / None 可）と同じ範囲。
_I64_MIN = -9223372036854775808
_I64_MAX = 9223372036854775807


def _bad(field: str, want: str, got: Any) -> Any:
    raise TypeError("want %s for %s, got %s" % (want, field, type(got).__name__))


def _int(v: Any, f: str) -> int:
    if type(v) is int and _I64_MIN <= v <= _I64_MAX:
        return v
    if type(v) is float and v.is_integer() and -9223372036854775808.0 <= v < 9223372036854775808.0:
        return int(v)
    return _bad(f, "int", v)


def _oint(v: Any, f: str) -> Optional[int]:
    return None if v is None else _int(v, f)


def _ostr(v: Any, f: str) -> Optional[str]:
    if v is None or type(v) is str or isinstance(v, str):
        return v
    return _bad(f, "string", v)


def _json_ids(ids: List[int]) -> str:
    return "[" + ",".join(map(str, ids)) + "]"


def _json_pairs(ps: List[Tuple[int, int]]) -> str:
    return "[" + ",".join(["[%d,%d]" % p for p in ps]) + "]"


class Hand:
    def __init__(self, conn: Any) -> None:
        self.c = conn

    def users(self, sql: str, params: Sequence[Any] = ()) -> List[Dict[str, Any]]:
        out = []
        for r in self.c.execute(sql, params).fetchall():
            out.append({"email": _ostr(r[1], "email"), "id": _int(r[0], "id"), "name": _ostr(r[2], "name")})
        return out

    def _users_with(self, posts_key: str) -> Tuple[List[Dict[str, Any]], Dict[int, Dict[str, Any]], List[int]]:
        out: List[Dict[str, Any]] = []
        at: Dict[int, Dict[str, Any]] = {}
        ids: List[int] = []
        for r in self.c.execute(Q_USERS, ()).fetchall():
            i = _int(r[0], "id")
            u = {"email": _ostr(r[1], "email"), "id": i, "name": _ostr(r[2], "name"), posts_key: []}
            out.append(u)
            ids.append(i)
            at[i] = u
        return out, at, ids

    def nested_find_all(self) -> List[Dict[str, Any]]:
        out, at, ids = self._users_with("posts")
        for r in self.c.execute(Q_POSTS, (_json_ids(ids),)).fetchall():
            a = _oint(r[2], "author_id")
            p = {"author_id": a, "id": _int(r[0], "id"), "title": _ostr(r[1], "title")}
            if a is not None:
                u = at.get(a)
                if u is not None:
                    u["posts"].append(p)
        return out

    def nested_relations(self) -> List[Dict[str, Any]]:
        out, at, ids = self._users_with("posts")
        pat: Dict[int, Dict[str, Any]] = {}
        pids: List[int] = []
        for r in self.c.execute(Q_POSTS, (_json_ids(ids),)).fetchall():
            a = _oint(r[2], "author_id")
            pid = _int(r[0], "id")
            p = {"author_id": a, "comments": [], "id": pid, "title": _ostr(r[1], "title")}
            pids.append(pid)
            pat[pid] = p
            if a is not None:
                u = at.get(a)
                if u is not None:
                    u["posts"].append(p)
        for r in self.c.execute(Q_COMMENTS, (_json_ids(pids),)).fetchall():
            pid = _oint(r[2], "post_id")
            m = {"body": _ostr(r[1], "body"), "id": _oint(r[0], "id"), "post_id": pid}
            if pid is not None:
                p = pat.get(pid)
                if p is not None:
                    p["comments"].append(m)
        return out

    def composite_relations(self) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        at: Dict[Tuple[int, int], Dict[str, Any]] = {}
        keys: List[Tuple[int, int]] = []
        for r in self.c.execute(Q_TUSERS, ()).fetchall():
            t = _oint(r[0], "tenant_id")
            uid = _oint(r[1], "user_id")
            u = {"name": _ostr(r[2], "name"), "posts": [], "tenant_id": t, "user_id": uid}
            out.append(u)
            if t is not None and uid is not None:
                k = (t, uid)
                if k not in at:
                    at[k] = u
                    keys.append(k)
        pat: Dict[Tuple[int, int], Dict[str, Any]] = {}
        pkeys: List[Tuple[int, int]] = []
        for r in self.c.execute(Q_TPOSTS, (_json_pairs(keys),)).fetchall():
            t = _oint(r[0], "tenant_id")
            pid = _oint(r[1], "post_id")
            uid = _oint(r[2], "user_id")
            p = {"comments": [], "post_id": pid, "tenant_id": t, "title": _ostr(r[3], "title"), "user_id": uid}
            if t is None:
                continue
            if pid is not None:
                k = (t, pid)
                if k not in pat:
                    pat[k] = p
                    pkeys.append(k)
            if uid is not None:
                u = at.get((t, uid))
                if u is not None:
                    u["posts"].append(p)
        for r in self.c.execute(Q_TCOMMENTS, (_json_pairs(pkeys),)).fetchall():
            t = _oint(r[0], "tenant_id")
            pid = _oint(r[2], "post_id")
            m = {"body": _ostr(r[3], "body"), "comment_id": _oint(r[1], "comment_id"), "post_id": pid, "tenant_id": t}
            if t is not None and pid is not None:
                p = pat.get((t, pid))
                if p is not None:
                    p["comments"].append(m)
        return out

    @staticmethod
    def _summary(cur: Any) -> List[Dict[str, Any]]:
        rc = cur.rowcount
        li = cur.lastrowid
        return [
            {"changes": _int(rc if rc is not None else 0, "changes"), "lastInsertRowid": _int(li if li is not None else 0, "lastInsertRowid")}
        ]

    def create(self, email: str, name: str) -> List[Dict[str, Any]]:
        return self._summary(self.c.execute(Q_CREATE, (email, name)))

    def create_many(self, rows: List[Dict[str, str]]) -> List[Dict[str, Any]]:
        payload = json.dumps(rows, separators=(",", ":"), ensure_ascii=False)
        return self._summary(self.c.execute(Q_MANY, (payload,)))

    def nested_create(self, email: str, name: str, title: str) -> List[List[Dict[str, Any]]]:
        c = self.c
        c.execute("BEGIN", ())
        try:
            rows = c.execute(Q_CREATE_RET, (email, name)).fetchall()
            ids = [_int(r[0], "id") for r in rows]
            out = [self._summary(c.execute(Q_POST_INS, (i, title))) for i in ids]
            c.execute("COMMIT", ())
            return out
        except BaseException:
            c.execute("ROLLBACK", ())
            raise


# ── ケース ──
CASES = ["findAll", "findUnique", "nestedFindAll", "nestedRelations", "compositeRelations", "create", "createMany", "nestedCreate"]
OpFn = Callable[[str, List[Dict[str, str]]], Any]

_seq = 0


def fresh() -> str:
    global _seq
    _seq += 1
    return "split%d@x.test" % _seq


def fresh_many(base: str) -> List[Dict[str, str]]:
    return [{"email": base + str(i), "name": "Many " + str(i)} for i in range(10)]


def native_fn(cs: str, driver: Any) -> OpFn:
    ctx = as_context(driver)

    def bound(fn: Callable[[], Any]) -> Any:
        return with_leaf_transport(ctx, DIALECT, fn)

    if cs == "findAll":
        return lambda e, m: bound(lambda: gen.find_all())
    if cs == "findUnique":
        return lambda e, m: bound(lambda: gen.find_unique(email="user1@example.com"))
    if cs == "nestedFindAll":
        return lambda e, m: bound(lambda: gen.nested_find_all())
    if cs == "nestedRelations":
        return lambda e, m: bound(lambda: gen.nested_relations())
    if cs == "compositeRelations":
        return lambda e, m: bound(lambda: gen.composite_relations())
    if cs == "create":
        return lambda e, m: bound(lambda: gen.create(email=e, name="New User"))
    if cs == "createMany":
        return lambda e, m: bound(lambda: gen.create_many(rows=m))
    return lambda e, m: bound(
        lambda: with_transaction(ctx, lambda _tx: gen.nested_create(email=e, name="New User", title="Title"))
    )


def hand_fn(cs: str, conn: Any) -> OpFn:
    h = Hand(conn)
    if cs == "findAll":
        return lambda e, m: h.users(Q_USERS)
    if cs == "findUnique":
        return lambda e, m: h.users(Q_UNIQUE, ("user1@example.com",))
    if cs == "nestedFindAll":
        return lambda e, m: h.nested_find_all()
    if cs == "nestedRelations":
        return lambda e, m: h.nested_relations()
    if cs == "compositeRelations":
        return lambda e, m: h.composite_relations()
    if cs == "create":
        return lambda e, m: h.create(e, "New User")
    if cs == "createMany":
        return lambda e, m: h.create_many(m)
    return lambda e, m: h.nested_create(e, "New User", "Title")


class Layer:
    """層ごとの driver / connection / 再 seed / 文の記録の口。"""

    def __init__(self, name: str) -> None:
        self.name = name
        self.setup = lm_bench_setup.load(DIALECT)
        if name == "sqlite":
            self.driver = SqliteDriver.in_memory(self.setup["schema"])
            self.conn: Any = self.driver.conn
            self._trace: Optional[List[str]] = None
        else:
            self.conn = new_stub()
            self.driver = SqliteDriver(self.conn)

    def reseed(self) -> None:
        if self.name != "sqlite":
            return
        for stmt in self.setup["delete"] + self.setup["insert"]:
            self.conn.execute(stmt)
        # AUTOINCREMENT の採番を fixture の直後へ戻す（再 seed の前後で同じ書き込みが同じ rowid になる）
        self.conn.execute("DELETE FROM sqlite_sequence WHERE name IN ('benchmark_users', 'benchmark_posts')")
        self.conn.execute(
            "INSERT INTO sqlite_sequence (name, seq) SELECT 'benchmark_users', MAX(id) FROM benchmark_users "
            "UNION ALL SELECT 'benchmark_posts', MAX(id) FROM benchmark_posts"
        )

    def start_record(self) -> None:
        if self.name == "sqlite":
            self._trace = []
            self.conn.set_trace_callback(self._trace.append)  # 実行された文（引数を展開した形）
        else:
            self.conn.rec = []

    def stop_record(self) -> List[Any]:
        if self.name == "sqlite":
            self.conn.set_trace_callback(None)
            rec, self._trace = self._trace or [], None
            return rec
        rec, self.conn.rec = self.conn.rec or [], None
        return rec


def verify_same_work(layer: Layer) -> None:
    """起動時の検証: 同じ仕事（文・引数・BEGIN/COMMIT の数・結果）であることを確かめ、違えば異常終了する。"""
    for cs in CASES:
        layer.reseed()
        nat, hand = native_fn(cs, layer.driver), hand_fn(cs, layer.conn)
        layer.start_record()
        nv = nat("a@x", fresh_many("m"))
        nrec = layer.stop_record()
        layer.reseed()  # sqlite: 同じ状態から手書きを流す（書き込みの行番号を揃える）
        layer.start_record()
        hv = hand("a@x", fresh_many("m"))
        hrec = layer.stop_record()
        if not nrec:
            sys.exit("%s: 文が 1 つも出ていない" % cs)
        if nrec != hrec:
            sys.exit("%s: 文か引数が違う\nnative %.400r\nhand   %.400r" % (cs, nrec, hrec))
        if nv != hv:
            sys.exit("%s: 結果が違う\nnative %.400r\nhand   %.400r" % (cs, nv, hv))
    sys.stderr.write("verify: 全ケースで文・引数・結果が native と hand で一致\n")


# ── 計測 ──
# 1 組の回数。基準は Go 版の perCase。Python は 1 回あたりが重いので、native が約 150〜500 ms になるよう決めた値（hand は短い）。
PER_CASE = {
    "runtime": {
        "findAll": 7000,
        "findUnique": 100000,
        "nestedFindAll": 300,
        "nestedRelations": 25,
        "compositeRelations": 16,
        "create": 80000,
        "createMany": 25000,
        "nestedCreate": 25000,
    },
    "sqlite": {
        "findAll": 5000,
        "findUnique": 80000,
        "nestedFindAll": 250,
        "nestedRelations": 25,
        "compositeRelations": 16,
        "create": 50000,
        "createMany": 10000,
        "nestedCreate": 12000,
    },
}


def timed(n: int, f: OpFn, emails: List[str], many: List[Any]) -> Tuple[float, float]:
    gc.collect()
    c0 = time.process_time_ns()
    t0 = time.perf_counter_ns()
    for i in range(n):
        f(emails[i], many[i])
    wall = time.perf_counter_ns() - t0
    cpu = time.process_time_ns() - c0
    return wall / n, cpu / n


def bytes_per_op(f: OpFn, email: str, many: Any) -> float:
    """tracemalloc で 1 回の呼び出しの peak - 開始（計時とは別に取り、計時中は止める）。"""
    gc.collect()
    tracemalloc.start()
    try:
        tracemalloc.reset_peak()
        start = tracemalloc.get_traced_memory()[0]
        f(email, many)
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    return float(peak - start)


def main() -> None:
    layer_name = os.environ.get("SPLIT_LAYER", "runtime")
    if layer_name not in ("runtime", "sqlite"):
        sys.exit("SPLIT_LAYER=runtime|sqlite")
    rounds = int(os.environ.get("SPLIT_ROUNDS", "10"))
    scale = float(os.environ.get("SPLIT_SCALE", "1.0"))
    layer = Layer(layer_name)
    verify_same_work(layer)
    print("lib,lang,layer,case,surface,round,wall_ns,cpu_ns,allocs,bytes")
    for cs in CASES:
        layer.reseed()
        n = max(1, round(PER_CASE[layer_name][cs] * scale))
        ops = [("native", native_fn(cs, layer.driver)), ("hand", hand_fn(cs, layer.conn))]

        def prep(m: int) -> Tuple[List[str], List[Any]]:
            emails = [fresh() for _ in range(m)]
            return emails, [fresh_many(e) for e in emails]

        warm = max(n // 4, 10)
        for _, f in ops:
            e, m = prep(warm)
            timed(warm, f, e, m)
        for r in range(rounds):
            for k in range(2):
                name, f = ops[(k + r) % 2]
                e, m = prep(n)
                wall, cpu = timed(n, f, e, m)
                e2, m2 = prep(1)
                b = bytes_per_op(f, e2[0], m2[0])
                print("litedbmodel,python,%s,%s,%s,%d,%.1f,%.1f,,%.1f" % (layer_name, cs, name, r, wall, cpu, b))
                sys.stdout.flush()


if __name__ == "__main__":
    main()
