"""NATIVE-codegen ORM-bench cell (python leg, epic #123) — self-measure the covered ORM ops through
the litedbmodel-GENERATED native module (``behaviors_<dialect>.py``, verbatim ``bc generate --lang
python-native``), which calls ``litedbmodel_runtime``'s op-agnostic leaf transports directly, and print a
flat CSV (``cell,dialect,op,iter,us``) the TS collector aggregates.

This cell is a litedbmodel-CONSUMER: it binds the leaf transport to the target's execution context
(``with_leaf_transport``) around each call and calls the generated entry of the op (the authored method,
snake_case) with the op's input as its keyword arguments. It holds NO hand-written exec seam and NO
hand-written BEGIN/COMMIT:

  - reads/single-writes/batches call the generated entry directly; the leaf funnels every DB access
    through the runtime central execute/run seam. Relations are N+1-free: ``parents → pluck →
    executeSQL(WHERE fk IN …) → group`` = 1 batched child query per level (nestedFindAll=2,
    nestedRelations=3, composite=3). Batch writes are ONE ``json_each``/``JSON_TABLE`` statement.
  - RETURNING-chained TRANSACTIONS run THROUGH the runtime tx boundary ``with_transaction`` (BEGIN →
    body → COMMIT on ok / ROLLBACK on error) — the consumer's tx-boundary responsibility. The
    generated ``.map`` runner emits its 2 body statements via the leaf; ``with_transaction`` pins the
    tx-owned connection (the leaf resolves it via ``current_context()``) and brackets BEGIN/COMMIT.

Usage: ``python -m orm_bench.main <dialect> [reps] [warmup]`` or
``python -m orm_bench.main safety <dialect>``.
"""

from __future__ import annotations

import os
import re
import sys
import time
from contextlib import contextmanager
from dataclasses import dataclass
from functools import lru_cache
from typing import Any, Callable, Dict, List

# The shared seed-SSoT loader lives at the python/ root (one dir above this package) — anchor its import
# to this file so it resolves regardless of cwd.
# @implements BENCH-1
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import lm_bench_setup  # noqa: E402

from litedbmodel_runtime import MysqlDriver, PostgresDriver, SqliteDriver, create_middleware, with_leaf_transport
from litedbmodel_runtime.exec_context import as_context, with_transaction
from litedbmodel_runtime.middleware import clear_middlewares, register_middleware

# One generated module PER TARGET DB (#156): the SQL is baked per dialect, so a postgres run must load
# the postgres module — there is no dialect fallback.
from litedbmodel_runtime.driver import run_in_connection_scope

from . import behaviors_mysql, behaviors_postgres, behaviors_sqlite

# @implements BENCH-1
_GENERATED = {"sqlite": behaviors_sqlite, "postgres": behaviors_postgres, "mysql": behaviors_mysql}
# @implements BENCH-1
_BATCH_ROW = {"createMany": "NewUser", "upsertMany": "NewUser", "updateMany": "UserName"}

# ── schema + seed from the ONE seed SSoT (benchmark/crosslang/.setup/sqlite.json, emitted from
#    orm-domain.ts) — the SAME fixture every other cell loads. This is FIXTURE setup, not covered code:
#    the harness measures the GENERATED op callables, it does not hand-write the seed. ──
# The seed SSoT is PER TARGET DB (#156): `benchmark/crosslang/.setup/<dialect>.json`, emitted from the
# one `orm-domain.ts`. `setup_for` is the only reader; nothing here hand-writes a schema or a seed.
# @implements BENCH-1
@lru_cache(maxsize=None)
def setup_for(dialect: str) -> Dict[str, Any]:
    # Cached: the doc is immutable for the life of a run, and it is now read per OP (for `inputs`) as
    # well as per re-seed, so re-parsing a fixture of ~260 literal INSERT statements each time would be
    # measured as the cell's own cost.
    return lm_bench_setup.load(dialect)


# @implements BENCH-1
_SETUP = setup_for("sqlite")
# @implements BENCH-1
SCHEMA: List[str] = _SETUP["schema"]  # the sqlite default (in-memory cell); a live target loads its own
# @implements BENCH-1
SEED: List[str] = _SETUP["delete"] + _SETUP["insert"]  # empty + the canonical 110-user fixture, per op

# All 19 covered ops in generated declaration order (COMPONENT_NAMES_NATIVE).
# @implements BENCH-1
OPS: List[str] = [
    "findAll", "filterPaginateSort", "findFirst", "findUnique",
    "nestedFindAll", "nestedFindFirst", "nestedFindUnique", "nestedRelations", "compositeRelations",
    "create", "update", "upsert", "createMany", "upsertMany", "updateMany",
    "nestedCreate", "nestedUpsert", "nestedUpdate", "delete",
]

# The writes — run THROUGH the runtime tx boundary (with_transaction). The generated runner emits no
# BEGIN/COMMIT; the boundary is the consumer's.
# @implements BENCH-1
TX_OPS = frozenset(
    {"create", "update", "upsert", "createMany", "upsertMany", "updateMany", "nestedCreate", "nestedUpsert", "nestedUpdate", "delete"}
)

# ── safety expectations ──────────────────────────────────────────────────────────
# Batched relation: 1 parent + 1 batched child per level, INDEPENDENT of the row count (never 1 + N).
# @implements BENCH-1, REL-1
RELATION_QUERY_COUNTS: Dict[str, int] = {
    "nestedFindAll": 2, "nestedFindFirst": 2, "nestedFindUnique": 2, "nestedRelations": 3, "compositeRelations": 3,
}
# A write of one statement (a batch: ONE json_each/JSON_TABLE statement for N records): BEGIN + it + COMMIT.
# @implements BENCH-1
WRITE_STMT_COUNTS: Dict[str, int] = {"create": 3, "update": 3, "upsert": 3, "createMany": 3, "upsertMany": 3, "updateMany": 3}
# RETURNING-chained tx: BEGIN + 2 body (the RETURNING write + the dependent write) + COMMIT = 4.
# @implements BENCH-1
TX_STMT_COUNTS: Dict[str, int] = {"nestedCreate": 4, "nestedUpsert": 4, "nestedUpdate": 4, "delete": 4}


# @implements BENCH-1
def op_input(dialect: str, op: str, it: int) -> Dict[str, Any]:
    """The per-op input scope (the emitter-declared `value` input ports), from the ONE artifact every
    cell reads. Declared in benchmark/crosslang/contract.ts, so this cell and its SDK twin — and the
    eight cells in the other four languages — bind the same values; a read with no input ports gets
    `{}`. `{it}` resolution keeps an op with a UNIQUE column insertable across a timed loop. A batch op's
    rows are the generated class it declares."""
    inp = lm_bench_setup.op_input(setup_for(dialect), op, it)
    row = _BATCH_ROW.get(op)
    if row is not None:
        cls = getattr(_GENERATED[dialect], row)
        inp["rows"] = [cls(**r) for r in inp["rows"]]
    return inp


# @implements BENCH-1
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
        driver = PostgresDriver.connect(**lm_bench_setup.connection_args(dialect))
    elif dialect == "mysql":
        driver = MysqlDriver.connect(**lm_bench_setup.connection_args(dialect))
    run_in_connection_scope(lambda: driver.exec_ddl(list(setup["schema"])))
    return driver


# @implements BENCH-1
def seed(driver: Any, dialect: str = "sqlite") -> None:
    """DELETE + INSERT the canonical nested fixture of THIS target (runs on the driver directly — not
    through the seam, so it is never counted by the safety middleware)."""
    setup = setup_for(dialect)
    for stmt in setup["delete"] + setup["insert"]:
        run_in_connection_scope(lambda: driver.prepare(stmt).run([]))


# @implements BENCH-1
@dataclass(frozen=True)
class BoundOps:
    """The generated entries of THIS dialect's module (op name → entry) and the execution context the leaf
    transport is bound to around each call."""

    ctx: Any
    dialect: str
    entries: Dict[str, Callable[..., Any]]


# @implements BENCH-1
def bound_ops(driver: Any, dialect: str) -> BoundOps:
    """The generated entry of every op in THIS dialect's module — python-native names an entry after the
    authored method in snake_case."""
    module = _GENERATED.get(dialect)
    if module is None:
        raise SystemExit(f"orm_bench: no generated module for dialect {dialect!r} (sqlite|postgres|mysql)")
    entries = {op: getattr(module, re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", op).lower()) for op in OPS}
    return BoundOps(as_context(driver), dialect, entries)


# @implements BENCH-1
def _levels(op: str) -> int:
    """How many relations, one in another, an op reads."""
    return RELATION_QUERY_COUNTS.get(op, 1) - 1


# @implements BENCH-1
def _with_relations(result: Any, levels: int) -> Any:
    """What a read returned, after the relations of every row were read, as the application that asked for them does."""
    if levels > 0 and result is not None:
        for row in result if isinstance(result, list) else [result]:
            posts = row.posts
            if levels > 1:
                for post in posts:
                    post.comments
    return result


# @implements BENCH-1
def run_op(fns: BoundOps, driver: Any, dialect: str, op: str, inp: Dict[str, Any]) -> Any:
    """Run ONE covered op with its inputs (:func:`op_input`, made before the clock starts: an application has them)
    through its generated entry, with the leaf transport bound to the target's
    execution context. A RETURNING-chained tx op runs THROUGH the runtime tx boundary (with_transaction over
    that ctx) so BEGIN/COMMIT bracket the leaf's body statements on the tx-owned connection; every other op
    calls the entry directly."""
    entry = fns.entries[op]
    if op in TX_OPS:
        return with_leaf_transport(fns.ctx, dialect, lambda: with_transaction(fns.ctx, lambda _tx_ctx: entry(**inp)))
    return with_leaf_transport(fns.ctx, dialect, lambda: _with_relations(entry(**inp), _levels(op)))


# @implements BENCH-1
def _measure(dialect: str, reps: int, warmup: int) -> None:
    driver = open_driver(dialect)
    fns = bound_ops(driver, dialect)
    print("cell,dialect,op,iter,us,rows")
    for op in OPS:
        # One UN-TIMED probe measures the rows this op moves (it re-seeds too) — the report's per-row
        # denominator (#170). The counting middleware is unregistered before the timed loop.
        rows = probe(driver, fns, dialect, op)["rows"]
        for it in range(warmup):
            run_op(fns, driver, dialect, op, op_input(dialect, op, it + 1))
        for it in range(reps):
            # Unique iteration id: the probe took 0, so warmup/timed start at 1 (a UNIQUE-email op must
            # never see an id twice).
            inp = op_input(dialect, op, it + warmup + 1)
            t = time.perf_counter_ns()
            run_op(fns, driver, dialect, op, inp)
            us = (time.perf_counter_ns() - t) / 1000
            print(f"native,{dialect},{op},{it},{us:.3f},{rows}")


# @implements BENCH-1
@contextmanager
def _counters() -> Any:
    """Register the ONE counting middleware — statements AND rows — at the runtime seam, for the duration
    of the block. Every read / batch write / tx-control statement funnels through execute/run →
    middleware.wrap; the read seam hands the row list back, so the same hook totals both. The seed runs
    on the driver directly (off-seam) and is never counted.

    Scoped rather than process-wide on purpose: an op's rows are measured by an UN-TIMED probe, so the
    published latencies never pay for the observation (#170).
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


# @implements BENCH-1
def probe(driver: Any, fns: BoundOps, dialect: str, op: str, it: int = 0) -> Dict[str, Any]:
    """Run ONE op once off the timed seam and report its ``{stmts, rows, result}`` — the safety assertion's input
    and the report's per-row denominator, measured in one place."""
    seed(driver, dialect)  # clean fixture; not counted (runs off-seam)
    with _counters() as tally:
        result = run_op(fns, driver, dialect, op, op_input(dialect, op, it))
    if op in TX_OPS:
        lines = run_in_connection_scope(lambda: [row["line"] for row in driver.prepare(setup_for(dialect)["written"]).all([])])
        return {**tally, "result": lm_bench_setup.written_digest(lines)}
    return {**tally, "result": lm_bench_setup.digest(result, _levels(op))}


# @implements BENCH-1
def _safety(dialect: str) -> None:
    driver = open_driver(dialect)
    fns = bound_ops(driver, dialect)
    expected = {**RELATION_QUERY_COUNTS, **WRITE_STMT_COUNTS, **TX_STMT_COUNTS}
    print("op                    statements  rows")
    for op in OPS:
        got = probe(driver, fns, dialect, op)
        want = expected.get(op)
        for it in setup_for(dialect)["compared"].get(op, []):
            got["result"] += "/" + probe(driver, fns, dialect, op, it)["result"]
        mark = "ok" if want is None or got["stmts"] == want else f"STATEMENT-COUNT MISMATCH (want {want})"
        print(f"proof,native,{dialect},{op},{got['stmts']},{got['rows']},{got['result']}")
        print(f"{op:<20}  {got['stmts']:<10}  {got['rows']:<6} {mark}")
        assert want is None or got["stmts"] == want, f"{op} statement-count regression: got {got['stmts']}, expect {want}"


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
