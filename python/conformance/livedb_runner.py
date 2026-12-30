#!/usr/bin/env python3
"""litedbmodel SCP LIVE-DB conformance — the Python leg (#36 WS7g; leaf/emitter cutover #144).

What runs here is the module bc GENERATED for this language from the SAME declaration the TS leg
runs (``conformance/declarations.ts`` → ``lowerBehaviors`` → ``bc generate --lang python-native``, one
module per dialect, written by ``conformance/gen-livedb.ts``). The module is native: it calls the
runtime's op-agnostic leaf transports directly. Nothing is replayed from a serialized bundle.

The only hand-wiring is what makes the generated entry callable — bind the leaf transport to a live
connection around the call, and call the entry (the authored method, snake_case) with the vector's
input bound to its parameters by name (:func:`_call`)::

    with_leaf_transport(driver, dialect, lambda: _call(behaviors.posts_by_ids, vector["input"]))

Every vector is then compared against what the TS leg observed on the SAME database for the SAME
dialect (``conformance/vectors-livedb/livedb.json``, projected from the frozen exec suite): the
ORDERED statements the leaf handed the driver, the FULL nested result (relation children and their
field values included — a row count is not a check, #150), and the resulting DB state for a write.

REAL DBs, no mock, NO silent skip: if PG or MySQL is unreachable this ERRORS OUT LOUDLY (exit 3).
SQLite is a database file in a temporary directory, removed when the leg ends. Connection config is env-driven (matching docker-compose.livedb.yml / the WS6 host defaults)::

    TEST_DB_HOST/PORT/USER/PASSWORD/NAME      (Postgres, default localhost:5433)
    TEST_MYSQL_HOST/PORT/USER/PASSWORD/DB     (MySQL,    default localhost:3307)

Emits the machine-readable JSON summary the orchestrator expects as its LAST stdout line::

    {"lang":"py-livedb","suites":{"livedb-sqlite":{..},"livedb-pg":{..},"livedb-mysql":{..}},"total_pass",...}

Exit: 0 all pass, 1 any fail, 2 corpus-version mismatch, 3 DB unreachable.
"""

from __future__ import annotations

import dataclasses
import importlib
import inspect
import json
import keyword
import os
import sqlite3
import sys
import tempfile
import time
import traceback
import types
from pathlib import Path
import re
from typing import Any, Callable, Dict, List, Sequence, Tuple, get_args, get_origin, get_type_hints

# @implements GEN-2, GEN-15
_HERE = Path(__file__).resolve().parent
# @implements GEN-2, GEN-15
_PY_ROOT = _HERE.parent
# @implements GEN-2, GEN-15
_REPO = _PY_ROOT.parent
# @implements GEN-2, GEN-15
if str(_PY_ROOT) not in sys.path:
    sys.path.insert(0, str(_PY_ROOT))

from litedbmodel_runtime import (  # noqa: E402
    LimitExceededError,
    MysqlDriver,
    PostgresDriver,
    SqliteDriver,
    context_for_driver,
    create_middleware,
    transaction,
    use,
    with_leaf_transport,
)
from litedbmodel_runtime.driver import run_in_connection_scope  # noqa: E402

# The corpus schema version this leg supports (harness.CORPUS_VERSION — fail-closed on a mismatch).
# @implements GEN-2, GEN-15
SUPPORTED_CORPUS_VERSION = 5

# The live dialects, and the suite key each reports under.
# @implements GEN-2, GEN-15, CI-1
_LEGS = (("sqlite", "livedb-sqlite"), ("postgres", "livedb-pg"), ("mysql", "livedb-mysql"))


# @implements GEN-2, GEN-15
def _corpus_path() -> Path:
    env = os.environ.get("LITEDBMODEL_LIVEDB_VECTORS")
    return Path(env) if env else _REPO / "conformance" / "vectors-livedb" / "livedb.json"


# @implements GEN-2, GEN-15, CI-1
def _pg_cfg() -> Dict[str, Any]:
    return dict(
        host=os.environ.get("TEST_DB_HOST", "localhost"),
        port=int(os.environ.get("TEST_DB_PORT", "5433")),
        user=os.environ.get("TEST_DB_USER", "testuser"),
        password=os.environ.get("TEST_DB_PASSWORD", "testpass"),
        dbname=os.environ.get("TEST_DB_NAME", "testdb"),
    )


# @implements GEN-2, GEN-15, CI-1
def _mysql_cfg() -> Dict[str, Any]:
    return dict(
        host=os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"),
        port=int(os.environ.get("TEST_MYSQL_PORT", "3307")),
        user=os.environ.get("TEST_MYSQL_USER", "testuser"),
        password=os.environ.get("TEST_MYSQL_PASSWORD", "testpass"),
        dbname=os.environ.get("TEST_MYSQL_DB", "testdb"),
    )


# ── canonical comparison (the corpus is TS-encoded: bigint → {"$bigint": "N"}) ─────────────────


# @implements GEN-2, GEN-15
def _declared(name: str) -> str:
    """The name of the declaration that the generated code has as ``name``: a word of the language has an underscore after it."""
    return name[:-1] if name.endswith("_") and keyword.iskeyword(name.rstrip("_")) else name


# @implements GEN-2, GEN-15
def _canon(x: Any) -> Any:
    """Canonicalize the two NUMERIC REPRESENTATIONS of one declared type, and nothing else.

    Both foldings are representation-only — a differing VALUE still compares unequal:

      - ``{"$bigint": "N"}`` is how the TS reference encodes an ``int`` cell for JSON; Python has no
        bigint type, so the tag can only ever appear on the EXPECTED side.
      - an INTEGRAL ``float`` is the integer it denotes. An int32 column's declared read type IS bc
        ``float`` (``src/scp/coltype.ts``: "an int32 column materializes to a JS number → bc float"),
        and each language renders that one declared type in its own numeric model — TS a JS number
        (JSON ``10``), Python a ``float`` (``10.0``). ``10.5`` still differs from ``10``.
    """
    if dataclasses.is_dataclass(x):  # a row of the generated class
        return {_declared(f.name): _canon(getattr(x, f.name)) for f in dataclasses.fields(x)}
    if isinstance(x, dict):
        if len(x) == 1 and "$bigint" in x:
            return int(x["$bigint"])
        return {k: _canon(v) for k, v in x.items()}
    if isinstance(x, list):
        return [_canon(v) for v in x]
    if isinstance(x, float) and x.is_integer():
        return int(x)
    return x


# @implements GEN-2, GEN-15
def _dumps(x: Any) -> str:
    return json.dumps(_canon(x), sort_keys=True, ensure_ascii=False, default=str)


# @implements GEN-2, GEN-15
def _eq(a: Any, b: Any) -> bool:
    return _dumps(a) == _dumps(b)


# @implements GEN-2, GEN-15
def _normalize_json_param(p: Any) -> Any:
    """The JSON-DOCUMENT string a batch-record / IN-list array binds as on MySQL, parsed to its value, so
    the comparison reads its CONTENT and the key ORDER of a record does not matter — the go leg's
    ``normalizeJSONParam`` twin. The generated module rebuilds an input record in the order of its
    declared type, the TS leg keeps the order of the input, and JSON_TABLE extracts by ``$.name``, so
    both are the SAME param. A wrong value, a missing/extra key, or a non-JSON param still fails."""
    if isinstance(p, bool):
        return int(p)  # to a database without a boolean they are the same
    if not isinstance(p, str) or not p.lstrip().startswith(("[", "{")):
        return p
    try:
        parsed = json.loads(p)
    except ValueError:
        return p
    return [_bits(v) for v in parsed] if isinstance(parsed, list) else parsed


# @implements GEN-2
def _bits(v: Any) -> Any:
    """An element of a list, a tuple of keys, or a record of a batch: JSON_TABLE reads ``true`` and ``1`` as one value of a column."""
    if isinstance(v, dict):
        return {k: int(x) if isinstance(x, bool) else x for k, x in v.items()}
    if isinstance(v, list):
        return [int(x) if isinstance(x, bool) else x for x in v]
    return int(v) if isinstance(v, bool) else v


# @implements GEN-2, GEN-15
def _statements(log: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """A statement log with each param JSON-normalized (the observed and the expected log both pass here)."""
    return [{"sql": s["sql"], "params": [_normalize_json_param(p) for p in s["params"]]} for s in log]


# ── the statement TAP: what the leaf transport actually handed the driver ─────────────────────


# A SQL-level middleware on the runtime's OWN seam, as the go and php legs: the dynamic (SKIP) WHERE is already
# assembled, ``?``→``$N`` already rendered and the array params already encoded.

# @implements GEN-2, GEN-15
_LOG: List[Dict[str, Any]] = []


# @implements GEN-2, GEN-15
def _record(_state: Any, nxt: Callable[..., Any], sql: str, params: Sequence[Any]) -> Any:
    _LOG.append({"sql": sql, "params": list(params)})
    return nxt(sql, params)


# ── the generated modules ──────────────────────────────────────────────────────────────────────


# @implements GEN-2, GEN-15
def _load_generated(dialect: str) -> Any:
    """Load ``python/conformance/behaviors_<dialect>.py`` — the module `bc generate --lang python-native`
    produced of the declaration for this dialect."""
    return importlib.import_module(f"conformance.behaviors_{dialect}")


# ── one leg ────────────────────────────────────────────────────────────────────────────────────


# @implements GEN-2, GEN-15
def _entry(module: Any, name: str) -> Callable[..., Any]:
    """The generated entry of the authored method ``name`` — python-native names it in snake_case."""
    snake = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name).lower()
    return getattr(module, f"{snake}_" if keyword.iskeyword(snake) else snake)


# @implements GEN-2, GEN-15
def _argument(declared: Any, value: Any) -> Any:
    """The corpus value as the argument the entry declares: a record is the generated class."""
    if get_origin(declared) is list and value is not None:
        return [_argument(get_args(declared)[0], v) for v in value]
    if get_origin(declared) is types.UnionType and value is not None:
        return _argument(get_args(declared)[0], value)
    if not dataclasses.is_dataclass(declared):
        return value
    types_of = get_type_hints(declared)
    names = {_declared(name): name for name in types_of}
    return declared(**{names[name]: _argument(types_of[names[name]], v) for name, v in value.items()})


# @implements GEN-2, GEN-15
def _untagged(x: Any) -> Any:
    """An input with its integers past 2^53, which a JSON number of the corpus cannot hold, as integers."""
    if isinstance(x, dict):
        return int(x["$bigint"]) if set(x) == {"$bigint"} else {k: _untagged(v) for k, v in x.items()}
    return [_untagged(v) for v in x] if isinstance(x, list) else x


# @implements GEN-2, GEN-15
def _call(entry: Callable[..., Any], inp: Dict[str, Any]) -> Any:
    """``entry`` called with the vector's input bound to its parameters by name. The corpus writes no
    value for a null argument, so a parameter the input leaves out is passed as None — as the go
    runner reads it (``optI64`` / ``optStr``). Input the entry does not declare is an error."""
    params = inspect.signature(entry, eval_str=True).parameters
    extra = sorted(set(inp) - {_declared(name) for name in params})
    if extra:
        raise TypeError(f"{entry.__name__}() does not declare the input {extra}")
    return entry(**{name: _argument(p.annotation, _untagged(inp.get(_declared(name)))) for name, p in params.items()})


# @implements GEN-2, REL-8
def _with_relations(got: Any, want: Any) -> Any:
    """``got`` with the relations ``want`` has, each read as an application reads it: by the property of the row."""
    if isinstance(got, list):
        return [_with_relations(g, want[i] if isinstance(want, list) and i < len(want) else None) for i, g in enumerate(got)]
    if not dataclasses.is_dataclass(got):
        return got
    own = {_declared(f.name): _with_relations(getattr(got, f.name), None) for f in dataclasses.fields(got)}
    for name in want if isinstance(want, dict) else ():
        relation = f"{name}_" if keyword.iskeyword(name) else name
        if name not in own and hasattr(got, relation):
            own[name] = _with_relations(getattr(got, relation), want[name])
    return own


# @implements GEN-2, GEN-15
def _limit_error(failure: Any) -> Any:
    """The fields of the ``LimitExceededError`` that ``failure`` is, or is raised from; ``None`` when there is none."""
    while failure is not None and not isinstance(failure, LimitExceededError):
        failure = failure.__cause__ or getattr(failure, "cause", None)
    if failure is None:
        return None
    fields = {"name": failure.name, "limit": failure.limit, "count": failure.count, "context": failure.context, "model": failure.model, "relation": failure.relation}
    return {k: v for k, v in fields.items() if v is not None}


# @implements GEN-2, GEN-15, LIMIT-1
def _run_vector(module: Any, dialect: str, driver: Any, v: Dict[str, Any]) -> Tuple[bool, str]:
    entry = _entry(module, v["entry"])
    ctx = context_for_driver(driver)
    log: List[Dict[str, Any]] = []

    def call() -> Any:
        del _LOG[:]
        try:
            given = _call(entry, v["input"])
            read = _with_relations(given, v["expectedResult"])
            if not _eq(_with_relations(given, v["expectedResult"]), read):
                raise AssertionError("the relations read again are others")
            return read
        finally:
            log.extend(_LOG)  # before COMMIT, which runs through the same seam

    writes = "expectedDbState" in v
    failure: Any = None
    try:
        result = with_leaf_transport(ctx, dialect, (lambda: transaction(ctx, call, None, dialect)) if writes else call)
    except Exception as e:
        failure = e
        result = {"$fails": True}  # with the error of its own language
        if v["expectedResult"] != result:
            raise
    problems: List[str] = []
    if "expectedError" in v and not _eq(_limit_error(failure), v["expectedError"]):
        problems.append(f"error {_limit_error(failure)} from {failure!r} != {_dumps(v['expectedError'])}")
    got_statements = _statements(log)
    want_statements = _statements(v["expectedStatements"]) if "expectedStatements" in v else got_statements
    if not _eq(got_statements, want_statements):
        problems.append(f"statements {_dumps(got_statements)} != {_dumps(want_statements)}")
    if not _eq(result, v["expectedResult"]):
        problems.append(f"result {_dumps(result)} != {_dumps(v['expectedResult'])}")
    for s in v.get("expectedDbState") or []:
        got = run_in_connection_scope(lambda: driver.prepare(s["query"]).all([]))
        if not _eq(got, s["rows"]):
            problems.append(f"db-state '{s['query']}': {_dumps(got)} != {_dumps(s['rows'])}")
    return len(problems) == 0, "; ".join(problems)


# @implements GEN-2, GEN-15
def _seed(driver: Any, schema: List[str]) -> None:
    """Apply the corpus DDL + seed on the driver itself (off the tap)."""
    if isinstance(driver, SqliteDriver):
        # One transaction: a commit of a database file is a sync to disk.
        driver.conn.executescript(";".join(["BEGIN", *schema, "COMMIT"]))
    else:
        driver.exec_ddl(schema)


# @implements GEN-2, GEN-15
def _run_leg(dialect: str, driver: Any, corpus: Dict[str, Any]) -> Dict[str, int]:
    vectors = [v for v in corpus["vectors"] if v["dialect"] == dialect]
    tally = {"pass": 0, "fail": 0}
    sys.stderr.write(f"\nlivedb-{dialect} — {len(vectors)} vectors (real {dialect})\n")
    module = _load_generated(dialect)
    schema: List[str] = [*corpus["schema"], *corpus["ownSchema"][dialect]]
    for v in vectors:
        try:
            # Every vector starts from the SAME seeded state the TS leg captured from.
            run_in_connection_scope(lambda: _seed(driver, schema))
            schema = corpus.get("reset", {}).get(dialect, schema)
            ok, detail = _run_vector(module, dialect, driver, v)
        except Exception as e:  # a live-DB failure is a vector FAILURE, never a fake pass
            ok, detail = False, f"threw: {e}\n{traceback.format_exc()}"
        if ok:
            tally["pass"] += 1
            sys.stderr.write(f"  ok  {v['name']}\n")
        else:
            tally["fail"] += 1
            sys.stderr.write(f"  XX  {v['name']}\n      {detail}\n")
    return tally


# @implements GEN-2, GEN-15
def main() -> int:
    os.environ["TZ"] = "UTC"  # the zone the corpus is recorded in
    time.tzset()
    use(create_middleware(execute=_record))
    sys.stderr.write("litedbmodel SCP LIVE-DB conformance — Python runner (bc-generated modules, SQLite file + real PG + MySQL)\n")
    corpus = json.loads(_corpus_path().read_text(encoding="utf-8"))
    if corpus.get("corpusVersion") != SUPPORTED_CORPUS_VERSION:
        sys.stderr.write(f"FAIL-CLOSED: corpusVersion {corpus.get('corpusVersion')} != {SUPPORTED_CORPUS_VERSION}\n")
        print(json.dumps({"lang": "py-livedb", "suites": {}, "total_pass": 0, "total_fail": 0, "version_mismatch": True}))
        return 2

    drivers: Dict[str, Any] = {}
    try:
        drivers["postgres"] = PostgresDriver.connect(**_pg_cfg())
    except Exception as e:
        sys.stderr.write(f"FATAL: Postgres unreachable at {_pg_cfg()['host']}:{_pg_cfg()['port']} — {e}\n")
        return 3
    try:
        drivers["mysql"] = MysqlDriver.connect(**_mysql_cfg())
    except Exception as e:
        drivers["postgres"].close()
        sys.stderr.write(f"FATAL: MySQL unreachable at {_mysql_cfg()['host']}:{_mysql_cfg()['port']} — {e}\n")
        return 3

    with tempfile.TemporaryDirectory() as directory:
        drivers["sqlite"] = SqliteDriver(sqlite3.connect(os.path.join(directory, "livedb.db")))
        try:
            suites = {suite: _run_leg(dialect, drivers[dialect], corpus) for dialect, suite in _LEGS}
        finally:
            for d in drivers.values():
                d.close()

    total_pass = sum(t["pass"] for t in suites.values())
    total_fail = sum(t["fail"] for t in suites.values())
    sys.stderr.write(f"\n{total_pass} passed, {total_fail} failed / {total_pass + total_fail} live-DB vectors\n")
    print(json.dumps({"lang": "py-livedb", "suites": suites, "total_pass": total_pass, "total_fail": total_fail, "version_mismatch": False}))
    return 1 if total_fail > 0 else 0


# @implements GEN-2, GEN-15
if __name__ == "__main__":
    raise SystemExit(main())
