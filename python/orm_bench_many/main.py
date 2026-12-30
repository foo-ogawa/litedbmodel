"""The Python cell of the bench of many rows (``benchmark/many/run.sh``).

    python -m orm_bench_many.main check <postgres|mysql> <rows>
    python -m orm_bench_many.main time <postgres|mysql> <side> <op> <rows> <set> <reps>
    python -m orm_bench_many.main peak <postgres|mysql> <side> <op> <rows>

``time`` prints ``python,<side>,<op>,<rows>,<set>,<us>,<bytes>,,<gcs>``: the median call, the most memory a call held (traced
in a call of its own) and the collections of a call. ``peak`` prints the most memory of the process, in kB."""

from __future__ import annotations

import gc
import importlib
import sys
import time
import tracemalloc
from typing import Any, Callable, List, Tuple

import lm_bench_setup
from litedbmodel_runtime import MysqlDriver, PostgresDriver, with_leaf_transport
from litedbmodel_runtime.exec_context import as_context

# @implements BENCH-1
COLUMNS = {"narrow": "id, group_id, title, note", "wide": "id, group_id, title, note, big, body, amount, score, flag, at"}


# @implements BENCH-1
def rows_of(module: Any, op: str, cells: List[Tuple[Any, ...]]) -> List[Any]:
    if op == "narrow":
        narrow = module.Narrow
        return [narrow(id=a, group_id=b, title=c, note=d) for a, b, c, d in cells]
    wide = module.Wide
    return [
        wide(id=a, group_id=b, title=c, note=d, big=e, body=f, amount=str(g), score=h, flag=bool(i), at=str(j))
        for a, b, c, d, e, f, g, h, i, j in cells
    ]


# @implements BENCH-1
def side(name: str, op: str, dialect: str) -> Callable[[int], List[Any]]:
    module = importlib.import_module(f"orm_bench_many.gen.rows_{dialect}")
    if name == "generated":
        at = lm_bench_setup.connection_args(dialect)
        driver = PostgresDriver.connect(**at) if dialect == "postgres" else MysqlDriver.connect(**at)
        ctx, entry = as_context(driver), getattr(module, op)
        return lambda n: with_leaf_transport(ctx, dialect, lambda: entry(n))
    raw, database = ("psycopg", "dbname") if dialect == "postgres" else ("pymysql", "database")
    connection = importlib.import_module(raw).connect(**lm_bench_setup.connection_args(dialect, database), autocommit=True)
    sql = f"SELECT {COLUMNS[op]} FROM rows_bench ORDER BY id ASC LIMIT %s"

    def read(n: int) -> List[Any]:
        with connection.cursor() as cursor:
            cursor.execute(sql, (n,))
            return rows_of(module, op, cursor.fetchall())

    return read


# @implements BENCH-1
def main(argv: List[str]) -> None:
    mode, dialect, *rest = argv
    if mode == "check":
        for op in COLUMNS:
            got, want = (side(name, op, dialect)(int(rest[0])) for name in ("generated", "hand"))
            assert got == want, f"{dialect} {op}: the rows are not those of the hand-written function"
            print(f"{dialect} generated {op}: {len(got)} rows, those of the hand-written function")
        return
    name, op, rows = rest[0], rest[1], int(rest[2])
    read = side(name, op, dialect)
    if mode == "peak":
        for _ in range(20):
            kept = read(rows)
        assert len(kept) == rows
        with open("/proc/self/status", encoding="utf-8") as status:
            peak = next(line for line in status if line.startswith("VmHWM")).split()[1]
        print("python", name, op, rows, peak, sep=",")
        return
    group, reps = rest[3], int(rest[4])
    for _ in range(max(3, min(1000, -(-20_000 // rows)))):
        kept = read(rows)
    kept = None
    gc.collect()
    tracemalloc.start()
    kept = read(rows)
    used = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    kept = None  # noqa: F841 - the rows of the call before are let go
    gc.collect()
    before = sum(generation["collections"] for generation in gc.get_stats())
    us = []
    for _ in range(reps):
        start = time.perf_counter_ns()
        kept = read(rows)  # noqa: F841 - held until the next call, as an application holds it
        us.append((time.perf_counter_ns() - start) / 1e3)
    collections = (sum(generation["collections"] for generation in gc.get_stats()) - before) / reps
    print("python", name, op, rows, group, f"{sorted(us)[reps // 2]:.1f}", used, "", f"{collections:.2f}", sep=",")


# @implements BENCH-1
if __name__ == "__main__":
    main(sys.argv[1:])
