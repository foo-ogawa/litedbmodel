"""Python の実行役。手順を流し、起きた事を 1 行に 1 件ずつ書き出す（期待値は持たない）。"""
import dataclasses
import inspect
import json
import os
import sqlite3
import sys
from typing import get_args, get_origin, get_type_hints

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
from litedbmodel_runtime import errors  # noqa: E402

# 失敗の分類は、試す相手に在る時だけ使う。
sql_failure_of = getattr(errors, "sql_failure_of", lambda e: None)

# 接続の範囲は、試す相手に在る時だけ開く。
_scope = getattr(getattr(rt, "Middleware", None), "run", None) or (lambda fn: fn())

MODULES = {"sqlite": matrix_sqlite, "postgres": matrix_postgres, "mysql": matrix_mysql}
PLAN = json.load(open(os.path.join(OUT, "plan.json"), encoding="utf-8"))
env = os.environ.get
SERVER = {
    "postgres": dict(host=env("TEST_DB_HOST", "localhost"), port=int(env("TEST_DB_PORT", "5433")), user=env("TEST_DB_USER", "testuser"), password=env("TEST_DB_PASSWORD", "testpass"), database=env("TEST_DB_NAME", "testdb")),
    "mysql": dict(host=env("TEST_MYSQL_HOST", "127.0.0.1"), port=int(env("TEST_MYSQL_PORT", "3307")), user=env("TEST_MYSQL_USER", "testuser"), password=env("TEST_MYSQL_PASSWORD", "testpass"), database=env("TEST_MYSQL_DB", "testdb")),
}


def write(line):
    print(json.dumps(line, ensure_ascii=False), flush=True)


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


def argument(declared, value):
    """入口が宣言する型の引数にする（生成されたクラスを宣言する版では、入れ子もそのクラス）。"""
    if value is None:
        return None
    if get_origin(declared) is list:
        return [argument(get_args(declared)[0], v) for v in value]
    alternatives = [a for a in get_args(declared) if a is not type(None)]
    if len(alternatives) == 1 and len(get_args(declared)) == 2:
        return argument(alternatives[0], value)
    if dataclasses.is_dataclass(declared) and isinstance(value, dict):
        hints = get_type_hints(declared)
        return declared(**{k: argument(hints[k], v) for k, v in value.items()})
    return value


def wire(v):
    if v is None or isinstance(v, (bool, str)):
        return v
    if isinstance(v, int):
        return {"i": str(v)}
    if isinstance(v, float):
        return {"f": repr(v)}
    if isinstance(v, (list, tuple)):
        return [wire(x) for x in v]
    if dataclasses.is_dataclass(v):
        # 関連は、読み込みのプロパティ（今の版の生成コード）。
        relations = [n for n, p in vars(type(v)).items() if isinstance(p, property) and not n.startswith("_")]
        return {"o": {n: wire(getattr(v, n)) for n in [f.name for f in dataclasses.fields(v)] + relations}}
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


class Escaped(Exception):
    def __init__(self, got, failed):
        super().__init__()
        self.got, self.failed = got, failed


class Db:
    def __init__(self, dialect, ctx):
        self.dialect, self.ctx = dialect, ctx

    def here(self):
        """手で流す文の ctx。トランザクションの中なら、その接続。"""
        return ec.current_context(self.ctx) or self.ctx

    def call(self, s):
        entry = getattr(MODULES[self.dialect], "".join("_" + c.lower() if c.isupper() else c for c in s["entry"]))
        params = inspect.signature(entry).parameters
        # 組み込みの名前と重なる引数は、生成コードが p_ を付ける版が在る。
        given = {k if k in params else f"p_{k}": v for k, v in s["input"].items()}
        return rt.with_leaf_transport(self.ctx, self.dialect, lambda: entry(**{k: argument(params[k].annotation, read(v)) for k, v in given.items()}))

    def steps(self, steps, in_tx):
        got = []
        for s in steps:
            if s["do"] == "query":
                got.append(attempt(lambda: ec.execute(self.here(), s["sql"], [])))
            elif s["do"] == "tx":
                got.append(self.tx(s))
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
            try:
                inner[:] = self.steps(s["steps"], True)
            except Escaped as e:
                inner[:] = e.got
                raise e.failed

        try:
            ec.transaction(self.ctx, body, None, self.dialect, None)
        except Exception as e:  # noqa: BLE001
            return {"steps": inner, **failure(e)}
        return {"steps": inner, "v": None}


def sqlite(ddl):
    conn = sqlite3.connect(":memory:", isolation_level=None)
    for s in ddl:
        conn.execute(s)
    return rt.SqliteDriver(conn)


def server(dialect):
    """runtime が作る pool。"""
    config = routing.ConnectionConfig(driver=dialect, **SERVER[dialect])
    factory = routing.pg_pool_factory() if dialect == "postgres" else routing.mysql_pool_factory()
    route, close = routing.build_routing_config([routing.ConnectionSetup(pool_factory=factory, config=config)])
    context = ec.ExecutionContext(None, ec.MiddlewareChain(mw.active_sql_middlewares), routing=routing.RoutingConfig(route.registry))
    return context, close


def main():
    for dialect in ("sqlite", "postgres", "mysql"):
        plan = PLAN[dialect]
        if dialect == "sqlite":
            db, close = Db(dialect, ec.as_context(sqlite(plan["ddl"]))), lambda: None
        else:
            context, close = server(dialect)
            db = Db(dialect, context)
        for c in plan["cases"]:
            _scope(lambda: [ec.run(db.ctx, s, []) for s in plan["reset"]])
            write({"dialect": dialect, "case": c["n"], "got": _scope(lambda: db.steps(c["steps"], False))})
        close()


main()
