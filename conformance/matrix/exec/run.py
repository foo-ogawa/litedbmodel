"""Python の実行役。手順を流し、起きた事を 1 行に 1 件ずつ書き出す（期待値は持たない）。"""
import contextvars
import json
import os
import platform
import re
import sqlite3
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from importlib.metadata import version

OUT = sys.argv[1]
sys.path[:0] = [os.path.join(OUT, "py"), "python"]
sys.dont_write_bytecode = True
import matrix_mysql  # noqa: E402
import matrix_postgres  # noqa: E402
import matrix_sqlite  # noqa: E402
import litedbmodel_runtime as rt  # noqa: E402
from litedbmodel_runtime import connection_routing as routing  # noqa: E402
from litedbmodel_runtime import exec_context as ec  # noqa: E402
from litedbmodel_runtime import middleware as mw  # noqa: E402
from litedbmodel_runtime.errors import sql_failure_of  # noqa: E402

MODULES = {"sqlite": matrix_sqlite, "postgres": matrix_postgres, "mysql": matrix_mysql}
PLAN = json.load(open(os.path.join(OUT, "plan.json"), encoding="utf-8"))
env = os.environ.get
SERVER = {
    "postgres": dict(host=env("TEST_DB_HOST", "localhost"), port=int(env("TEST_DB_PORT", "5433")), user=env("TEST_DB_USER", "testuser"), password=env("TEST_DB_PASSWORD", "testpass"), database=env("TEST_DB_NAME", "testdb")),
    "mysql": dict(host=env("TEST_MYSQL_HOST", "127.0.0.1"), port=int(env("TEST_MYSQL_PORT", "3307")), user=env("TEST_MYSQL_USER", "testuser"), password=env("TEST_MYSQL_PASSWORD", "testpass"), database=env("TEST_MYSQL_DB", "testdb")),
}


def write(line):
    print(json.dumps(line, ensure_ascii=False), flush=True)


def snake(name):
    """生成した関数と引数の、Python での名前。"""
    return re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name).lower()


def read(v):
    if isinstance(v, list):
        return [read(x) for x in v]
    if not isinstance(v, dict):
        return v
    if "i" in v:
        return int(v["i"])
    if "f" in v:
        return float(v["f"])
    return {k: read(x) for k, x in v["o"].items()}


def wire(v):
    if v is None or isinstance(v, (bool, str)):
        return v
    if isinstance(v, int):
        return {"i": str(v)}
    if isinstance(v, float):
        return {"f": repr(v)}
    if isinstance(v, (list, tuple)):
        return [wire(x) for x in v]
    if isinstance(v, dict):
        return {"o": {k: wire(x) for k, x in v.items()}}
    return {"type": type(v).__name__}


def failure(e):
    f = sql_failure_of(e)
    return {"e": {"code": getattr(e, "code", None) or type(e).__name__, "name": type(e).__name__, "kind": f and f.kind, "constraint": f and f.constraint, "message": str(e)}}


def attempt(f):
    try:
        return {"v": wire(f())}
    except Exception as e:  # noqa: BLE001 - 起きた失敗を書き出すのが役目
        return failure(e)


def watching(refuse):
    """手順 `watch`: 通った文の最初の語を書き留める middleware。"""
    sees = []

    def execute(_state, following, sql, params):
        word = sql.split()[0].upper()
        sees.append(word)
        if word == refuse:
            raise RuntimeError("refused")
        return following(sql, params)

    return sees, rt.use(rt.create_middleware(execute=execute))


class Rollback(Exception):
    pass


class Escaped(Exception):
    def __init__(self, got, failed):
        super().__init__()
        self.got, self.failed = got, failed


class Db:
    def __init__(self, dialect, ctx, own=None):
        self.dialect, self.ctx, self.module, self.late, self.own = dialect, ctx, MODULES[dialect], None, own

    def here(self):
        """手で流す文の ctx。トランザクションの中なら、その接続。"""
        return ec.current_context(self.ctx) or self.ctx

    def call(self, s):
        entry = getattr(self.module, snake(s["entry"]))
        return rt.with_leaf_transport(self.ctx, self.dialect, lambda: entry(**{snake(k): read(v) for k, v in s["input"].items()}))

    def share(self, s):
        """1 行目の子を書き換えて、2 行目の子を読む。"""
        a, b = self.call(s)
        a[s["field"]][s["column"]] = "changed"
        return b[s["field"]][s["column"]]

    def steps(self, steps, in_tx):
        got = []
        for s in steps:
            do = s["do"]
            if do == "sql":
                got.append(attempt(lambda: ec.run(self.here(), s["sql"], []) and None))
            elif do == "query":
                got.append(attempt(lambda: ec.execute(self.here(), s["sql"], [])))
            elif do == "share":
                got.append(attempt(lambda: self.share(s)))
            elif do == "together":
                with ThreadPoolExecutor(len(s["calls"])) as pool:
                    got.append(list(pool.map(lambda job: job[0].run(attempt, lambda: self.call(job[1])), [(contextvars.copy_context(), c) for c in s["calls"]])))
            elif do == "after":
                got.append(self.late.run(attempt, lambda: self.call(s)))
            elif do == "watch":
                sees, stop = watching(s["refuse"])
                try:
                    got.append({"steps": self.steps(s["steps"], False), "sees": sees})
                finally:
                    stop()
            elif do == "tx":
                got.append(self.tx(s))
            elif do == "ownTx":
                self.own.execute("BEGIN")
                inner = self.steps(s["steps"], False)
                got.append({"steps": inner, **attempt(lambda: self.own.execute(s["end"]) and None)})
            else:
                failed = []

                def calling():
                    try:
                        return self.call(s)
                    except Exception as e:
                        failed.append(e)
                        raise

                got.append(attempt(calling))
                if in_tx and failed and s is steps[-1]:
                    raise Escaped(got, failed[0])
        return got

    def tx(self, s):
        inner = []

        def body():
            self.late = contextvars.copy_context()
            try:
                inner[:] = self.steps(s["steps"], True)
            except Escaped as e:
                inner[:] = e.got
                raise e.failed
            if s["end"] == "rollback":
                raise Rollback()

        try:
            ec.transaction(self.ctx, body, None, self.dialect, s["connection"])
        except Rollback:
            pass
        except Exception as e:  # noqa: BLE001
            return {"steps": inner, **failure(e)}
        return {"steps": inner, "v": None}


def sqlite(ddl):
    """同時に呼ぶ手順のため、別の thread からも使える接続で開く。"""
    conn = sqlite3.connect(":memory:", check_same_thread=False, isolation_level=None)
    conn.execute("PRAGMA foreign_keys = ON")
    for s in ddl:
        conn.execute(s)
    return rt.SqliteDriver(conn)


def routed(dialect, registry, sticky):
    route = routing.RoutingConfig(registry, sticky)
    return Db(dialect, ec.ExecutionContext(None, ec.MiddlewareChain(mw.active_sql_middlewares), routing=route))


def built(dialect, max_pool, **at):
    """runtime が作る pool。`at` は、つなぐ先を替える欄。"""
    config = routing.ConnectionConfig(driver=dialect, **{**SERVER[dialect], **at}, **({} if max_pool is None else {"max_pool": max_pool}))
    factory = routing.pg_pool_factory() if dialect == "postgres" else routing.mysql_pool_factory()
    return routing.build_routing_config([routing.ConnectionSetup(pool_factory=factory, config=config)])


def server(dialect, max_pool):
    route, close = built(dialect, max_pool)
    return routed(dialect, route.registry, route.sticky), close


class OneConnection(routing.ConnectionPool):
    """SQLite の 1 つの DB。"""

    def __init__(self, conn):
        self._conn = conn

    def acquire(self):
        return self._conn

    def release(self, conn, destroy=False):
        pass


def routes(dialect):
    """4 つの DB を、既定と main の、読み取り用と書き込み用にする。"""
    sites = ("dr", "dw", "mr", "mw")
    if dialect == "sqlite":
        folder = tempfile.TemporaryDirectory()
        conns = [sqlite3.connect(os.path.join(folder.name, s), isolation_level=None) for s in sites]
        for conn in conns:
            conn.execute(PLAN[dialect]["site"])
        for conn in conns:
            for s in sites:
                conn.execute(f"ATTACH '{os.path.join(folder.name, s)}' AS confm_{s}")
        dr, dw, mr, mw_ = [OneConnection(c) for c in conns]

        def close():
            for conn in conns:
                conn.close()
            folder.cleanup()
    else:
        made = [built(dialect, None, **({"search_path": f"confm_{s}"} if dialect == "postgres" else {"database": f"scp_confm_{s}"})) for s in sites]
        dr, dw, mr, mw_ = [route.registry.pair_for(None).writer for route, _ in made]

        def close():
            for _, shut in made:
                shut()

    registry = routing.ConnectionRegistry.from_default(routing.ReaderWriterPools(dr, dw)).add("main", routing.ReaderWriterPools(mr, mw_)).build()
    return routed(dialect, registry, routing.WriterStickyClock()), close


def plain(ddl):
    """利用者が普通に開いた接続（SQLite だけ。ほかの DB は、渡す公開の口が無い）。"""
    conn = sqlite3.connect(":memory:")
    for s in ddl:
        conn.execute(s)
    conn.commit()
    return Db("sqlite", rt.as_context(rt.SqliteDriver(conn)), conn), conn.close


def main():
    for dialect in ("sqlite", "postgres", "mysql"):
        plan = PLAN[dialect]
        if dialect == "sqlite":
            db, close = Db(dialect, rt.as_context(sqlite(plan["ddl"]))), lambda: None
        else:
            db, close = server(dialect, None)
        v = ec.execute(db.ctx, "SELECT sqlite_version() AS v" if dialect == "sqlite" else "SELECT version() AS v", [])[0]["v"]
        driver = {"sqlite": f"sqlite3（標準）{sqlite3.sqlite_version}", "postgres": f"psycopg {version('psycopg')}", "mysql": f"PyMySQL {version('PyMySQL')}"}[dialect]
        write({"dialect": dialect, "driver": driver, "db": v, "runtime": f"Python {platform.python_version()}"})
        for c in plan["cases"]:
            if "py" in c["except"]:
                continue
            if c["plain"]:
                own, own_close = plain(plan["ddl"])
            elif c["routes"]:
                own, own_close = routes(dialect)
            else:
                own, own_close = (db, None) if c["maxPool"] is None else server(dialect, c["maxPool"])
            for s in plan["reset"]:
                ec.run((own if c["plain"] else db).ctx, s, [])
            write({"dialect": dialect, "case": c["n"], "got": own.steps(c["steps"], False)})
            if own_close is not None:
                own_close()
        close()


main()
