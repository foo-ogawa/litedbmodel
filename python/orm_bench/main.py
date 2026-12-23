"""NATIVE-codegen ORM-bench cell (python leg, epic #123) — self-measure the covered ORM ops through
the litedbmodel-GENERATED native module (``behaviors_<dialect>.py``, verbatim ``bc generate --lang
python-native``), which calls ``litedbmodel_runtime.rt`` directly, and print a flat CSV (``cell,dialect,op,iter,us``) the TS collector aggregates.

This cell is a litedbmodel-CONSUMER: it binds the target's execution context (``with_leaf_transport``) around
each call and calls the generated function of the op with the op's input (:func:`_operations`). It holds NO
hand-written exec seam and NO hand-written BEGIN/COMMIT:

  - reads call the generated function directly; every DB access goes through the runtime central execute/run seam.
    Relations are N+1-free: 1 batched child query per level (nestedFindAll=2, nestedRelations=3, composite=3).
    Batch writes are ONE ``json_each``/``JSON_TABLE``/``UNNEST`` statement.
  - writes run THROUGH the runtime tx boundary ``with_transaction`` (BEGIN → body → COMMIT on ok / ROLLBACK on
    error) — the consumer's tx-boundary responsibility. The four ops that write twice call two functions in it,
    the second with the id the first returned.

Usage: ``python -m orm_bench.main <dialect> [reps] [warmup]`` or
``python -m orm_bench.main safety <dialect>``.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
import time
from contextlib import contextmanager
from dataclasses import dataclass
from functools import lru_cache
from typing import Any, Callable, Dict, List

# The shared seed-SSoT loader lives at the python/ root (one dir above this package) — anchor its import
# to this file so it resolves regardless of cwd.
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import lm_bench_setup  # noqa: E402

from litedbmodel_runtime import (
    MysqlDriver,
    PostgresDriver,
    SqliteDriver,
    as_context,
    clear_middlewares,
    create_middleware,
    register_middleware,
    with_leaf_transport,
    with_transaction,
)

# One generated module PER TARGET DB (#156): the SQL is baked per dialect, so a postgres run must load
# the postgres module — there is no dialect fallback.
from . import behaviors_mysql, behaviors_postgres, behaviors_sqlite

_GENERATED = {"sqlite": behaviors_sqlite, "postgres": behaviors_postgres, "mysql": behaviors_mysql}

# ── schema + seed from the ONE seed SSoT (benchmark/crosslang/.setup/sqlite.json, emitted from
#    orm-domain.ts) — the SAME fixture every other cell loads. This is FIXTURE setup, not covered code:
#    the harness measures the GENERATED op callables, it does not hand-write the seed. ──
# The seed SSoT is PER TARGET DB (#156): `benchmark/crosslang/.setup/<dialect>.json`, emitted from the
# one `orm-domain.ts`. `setup_for` is the only reader; nothing here hand-writes a schema or a seed.
@lru_cache(maxsize=None)
def setup_for(dialect: str) -> Dict[str, Any]:
    # Cached: the doc is immutable for the life of a run, and it is now read per OP (for `inputs`) as
    # well as per re-seed, so re-parsing a fixture of ~260 literal INSERT statements each time would be
    # measured as the cell's own cost.
    return lm_bench_setup.load(dialect)


_SETUP = setup_for("sqlite")
SCHEMA: List[str] = _SETUP["schema"]  # the sqlite default (in-memory cell); a live target loads its own
SEED: List[str] = _SETUP["delete"] + _SETUP["insert"]  # empty + the canonical 110-user fixture, per op

# All 19 covered ops.
OPS: List[str] = [
    "findAll", "filterPaginateSort", "findFirst", "findUnique",
    "nestedFindAll", "nestedFindFirst", "nestedFindUnique", "nestedRelations", "compositeRelations",
    "create", "update", "upsert", "createMany", "upsertMany", "updateMany",
    "nestedCreate", "nestedUpsert", "nestedUpdate", "delete",
]

# The ops that write — run THROUGH the runtime tx boundary (with_transaction). The generated module emits no
# BEGIN/COMMIT; the boundary is the consumer's.
WRITE_OPS = frozenset(OPS[OPS.index("create"):])

# ── safety expectations ──────────────────────────────────────────────────────────
# Batched relation: 1 parent + 1 batched child per level, INDEPENDENT of the row count (never 1 + N).
RELATION_QUERY_COUNTS: Dict[str, int] = {
    "nestedFindAll": 2, "nestedFindFirst": 2, "nestedFindUnique": 2, "nestedRelations": 3, "compositeRelations": 3,
}
# Batch write: BEGIN + ONE json_each/JSON_TABLE statement for N records (no per-row fan-out) + COMMIT = 3.
BATCH_QUERY_COUNTS: Dict[str, int] = {"createMany": 3, "upsertMany": 3, "updateMany": 3}
# RETURNING-chained tx: BEGIN + 2 body (the RETURNING write + the dependent write) + COMMIT = 4.
TX_STMT_COUNTS: Dict[str, int] = {"nestedCreate": 4, "nestedUpsert": 4, "nestedUpdate": 4, "delete": 4}


def op_input(dialect: str, op: str, it: int) -> Dict[str, Any]:
    """The per-op input scope (the emitter-declared `value` input ports), from the ONE artifact every
    cell reads. Declared in benchmark/crosslang/contract.ts, so this cell and its SDK twin — and the
    eight cells in the other four languages — bind the same values; a read with no input ports gets
    `{}`. `{it}` resolution keeps an op with a UNIQUE column insertable across a timed loop."""
    return lm_bench_setup.op_input(setup_for(dialect), op, it)


def open_driver(dialect: str) -> Any:
    """The driver for ONE target DB, built with the runtime's own constructors (#156 — the cell writes no
    connection code of its own).

    sqlite = in-memory, built from the generated schema; postgres / mysql = the LIVE docker DB on the
    established ports (``TEST_DB_PORT`` 5433 / ``TEST_MYSQL_PORT`` 3307), whose schema is applied here
    from the SAME single-SSoT DDL. An unreachable target is a LOUD failure — never a silent fall back to
    sqlite, which is exactly the defect that let "postgres" runs execute sqlite SQL.
    """
    if dialect not in ("sqlite", "postgres", "mysql"):
        raise SystemExit(f"orm_bench: unknown target {dialect!r} (sqlite|postgres|mysql)")
    setup = setup_for(dialect)
    if dialect == "sqlite":
        return SqliteDriver.in_memory(setup["schema"])
    if dialect == "postgres":
        driver = PostgresDriver.connect(
            host=os.environ.get("TEST_DB_HOST", "localhost"),
            port=int(os.environ.get("TEST_DB_PORT", "5433")),
            user=os.environ.get("TEST_DB_USER", "testuser"),
            password=os.environ.get("TEST_DB_PASSWORD", "testpass"),
            dbname=os.environ.get("TEST_DB_NAME", "testdb"),
        )
    elif dialect == "mysql":
        driver = MysqlDriver.connect(
            host=os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"),
            port=int(os.environ.get("TEST_MYSQL_PORT", "3307")),
            user=os.environ.get("TEST_MYSQL_USER", "testuser"),
            password=os.environ.get("TEST_MYSQL_PASSWORD", "testpass"),
            dbname=os.environ.get("TEST_MYSQL_DB", "testdb"),
        )
    driver.exec_ddl(list(setup["schema"]))
    return driver


def seed(driver: Any, dialect: str = "sqlite") -> None:
    """DELETE + INSERT the canonical nested fixture of THIS target (runs on the driver directly — not
    through the seam, so it is never counted by the safety middleware)."""
    setup = setup_for(dialect)
    for stmt in setup["delete"] + setup["insert"]:
        driver.prepare(stmt).run([])


@dataclass(frozen=True)
class BoundOps:
    """The ops on THIS dialect's generated module (op name → a call that takes the op's input) and the execution
    context they are bound to."""

    ctx: Any
    dialect: str
    entries: Dict[str, Callable[..., Any]]


def _operations(module: Any, dialect: str) -> Dict[str, Callable[..., Any]]:
    """The 19 ops on the generated functions (``benchmark/crosslang/native-model.ts``). 15 are one function of the same
    name, in snake_case; an op that writes twice is two. PostgreSQL takes a batch as one list per column."""

    def batch(entry: Callable[..., Any], *columns: str) -> Callable[..., Any]:
        if dialect != "postgres":
            return entry
        return lambda rows: entry(*[[r[c] for r in rows] for c in columns])

    m = module
    own: Dict[str, Callable[..., Any]] = {
        "createMany": batch(m.create_many, "email", "name"),
        "upsertMany": batch(m.upsert_many, "email", "name"),
        "updateMany": batch(m.update_many, "id", "name"),
        "nestedCreate": lambda email, name, title: m.create_post(m.create_user(email, name)["id"], title),
        "nestedUpsert": lambda email, name, title: m.create_post(m.upsert_user(email, name)["id"], title),
        "nestedUpdate": lambda id, name, title: m.retitle_posts(title, m.update_user(name, id)["id"]),
        "delete": lambda email, name: m.remove_user(m.create_user(email, name)["id"]),
    }
    snake = lambda op: re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", op).lower()  # noqa: E731
    return {op: own.get(op) or getattr(m, snake(op)) for op in OPS}


def bound_ops(driver: Any, dialect: str) -> BoundOps:
    """The ops of THIS dialect's module, on ``driver``."""
    module = _GENERATED.get(dialect)
    if module is None:
        raise SystemExit(f"orm_bench: no generated module for dialect {dialect!r} (sqlite|postgres|mysql)")
    return BoundOps(as_context(driver), dialect, _operations(module, dialect))


def run_op(fns: BoundOps, driver: Any, dialect: str, op: str, it: int) -> Any:
    """Run ONE covered op on the target's execution context. A writing op runs THROUGH the runtime tx boundary (with_transaction over that ctx) so
    BEGIN/COMMIT bracket its statements on the tx-owned connection; a read is called directly."""
    inp = op_input(dialect, op, it)
    entry = fns.entries[op]
    if op in WRITE_OPS:
        return with_leaf_transport(fns.ctx, dialect, lambda: with_transaction(fns.ctx, lambda _tx_ctx: entry(**inp)))
    return with_leaf_transport(fns.ctx, dialect, lambda: entry(**inp))


def _rows_moved(dialect: str) -> Dict[str, int]:
    """The rows each op moves — the report's per-row denominator (#170) — from a safety run in a process of its own: a
    middleware counts them, and with one registered a statement takes a longer path than the one to be timed."""
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    ran = subprocess.run([sys.executable, "-m", "orm_bench.main", "safety", dialect], cwd=here, check=True, capture_output=True, text=True)
    proofs = [line.split(",") for line in ran.stdout.splitlines() if line.startswith("proof,")]
    return {op: int(rows) for _, _, _, op, _, rows in proofs}


def _measure(dialect: str, reps: int, warmup: int) -> None:
    moved = _rows_moved(dialect)
    driver = open_driver(dialect)
    fns = bound_ops(driver, dialect)
    print("cell,dialect,op,iter,us,rows")
    for op in OPS:
        rows = moved[op]
        seed(driver, dialect)
        run_op(fns, driver, dialect, op, 0)
        for it in range(warmup):
            run_op(fns, driver, dialect, op, it + 1)
        for it in range(reps):
            # Unique iteration id: the first run took 0, so warmup/timed start at 1 (a UNIQUE-email op must
            # never see an id twice).
            g = it + warmup + 1
            t = time.perf_counter_ns()
            run_op(fns, driver, dialect, op, g)
            us = (time.perf_counter_ns() - t) // 1000
            print(f"native,{dialect},{op},{it},{us},{rows}")


@contextmanager
def _counters() -> Any:
    """Register the ONE counting middleware — statements AND rows — at the runtime seam, for the duration
    of the block. Every read / batch write / tx-control statement funnels through execute/run →
    middleware.wrap; the read seam hands the row list back, so the same hook totals both. The seed runs
    on the driver directly (off-seam) and is never counted.

    Only the safety mode registers it, never a process that times (:func:`_rows_moved`), so the published latencies
    do not pay for the observation (#170).
    """
    tally = {"stmts": 0, "rows": 0}

    def counter(_state: Any, nxt: Callable[..., Any], sql: str, params: Any) -> Any:
        tally["stmts"] += 1
        out = nxt(sql, params)
        if isinstance(out, list):
            tally["rows"] += len(out)
        return out

    clear_middlewares()
    unregister = register_middleware(create_middleware(execute=counter))
    try:
        yield tally
    finally:
        unregister()
        clear_middlewares()


def probe(driver: Any, fns: BoundOps, dialect: str, op: str) -> Dict[str, int]:
    """Run ONE op once off the timed seam and report its ``{stmts, rows}`` — the safety assertion's input
    and the report's per-row denominator, measured in one place."""
    seed(driver, dialect)  # clean fixture; not counted (runs off-seam)
    with _counters() as tally:
        run_op(fns, driver, dialect, op, 0)
        return dict(tally)


def _safety(dialect: str) -> None:
    driver = open_driver(dialect)
    fns = bound_ops(driver, dialect)
    expected = {**RELATION_QUERY_COUNTS, **BATCH_QUERY_COUNTS, **TX_STMT_COUNTS}
    print("op                    statements  rows")
    for op in OPS:
        got = probe(driver, fns, dialect, op)
        want = expected.get(op)
        mark = "ok" if want is None or got["stmts"] == want else f"STATEMENT-COUNT MISMATCH (want {want})"
        print(f"proof,native,{dialect},{op},{got['stmts']},{got['rows']}")
        print(f"{op:<20}  {got['stmts']:<10}  {got['rows']:<6} {mark}")
        assert want is None or got["stmts"] == want, f"{op} statement-count regression: got {got['stmts']}, expect {want}"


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
