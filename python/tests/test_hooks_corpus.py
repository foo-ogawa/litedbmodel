"""What the hooks of a middleware do, written once for the five languages (``conformance/vectors-livedb/hooks.json``): here on
the modules generated for Python. SQLite, PostgreSQL and MySQL; the two servers with LITEDBMODEL_TX_ISOLATION=1."""

from __future__ import annotations

import json
import os
import sqlite3

import pytest

from litedbmodel_runtime import (
    MysqlDriver,
    PostgresDriver,
    SqliteDriver,
    clear_middlewares,
    context_for_driver,
    create_middleware,
    raw_query,
    transaction,
    use,
    with_leaf_transport,
    with_middleware_scope,
)
from litedbmodel_runtime.driver import run_in_connection_scope

from test_conformance_corpus import CORPUS, corpus, runner

HOOKS = json.loads((CORPUS.parent / "hooks.json").read_text(encoding="utf-8"))
SCENARIOS = HOOKS["scenarios"]


@pytest.fixture(scope="module", params=["sqlite", "postgres", "mysql"])
def db(request, tmp_path_factory):
    dialect = request.param
    if dialect != "sqlite" and os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1":
        pytest.skip("set LITEDBMODEL_TX_ISOLATION=1 + docker up")
    if dialect == "sqlite":
        driver = SqliteDriver(sqlite3.connect(tmp_path_factory.mktemp("hooks") / "hooks.db"))
    elif dialect == "postgres":
        driver = PostgresDriver.connect(**runner._pg_cfg())
    else:
        driver = MysqlDriver.connect(**runner._mysql_cfg())
    yield dialect, driver, runner._load_generated(dialect)
    driver.close()


def _middleware(hook):
    """The middleware of a scenario."""

    def act(go, none):
        if "fail" in hook:
            raise RuntimeError(hook["fail"])
        return none if hook.get("stop") else go()

    if hook["on"] == "execute":

        def execute(_state, next_, sql, params):
            if not sql.startswith(hook["at"]):
                return next_(sql, params)
            rows = act(lambda: next_(sql, params), [])
            return rows[1:] if hook.get("first") is False else rows

        return create_middleware(execute=execute)
    if hook["on"] == "query":
        return create_middleware(query=lambda _state, _model, next_, sql, params: next_(sql.replace(*hook["text"]), params))

    def method(_state, model, next_, call):
        if hook.get("model", model) != model:
            return next_(call)
        if "where" in hook:
            call.where(*hook["where"])
        if "was" in hook:
            assert call.values(hook["was"][0]) == hook["was"][1:]
        if "set" in hook:
            call.set(*hook["set"])
        result = act(lambda: next_(call), None)
        if hook.get("first") is False:
            call.set_rows(call.rows[1:])
        return result

    return create_middleware(**{hook["on"]: method})


def _register(scenario):
    """Registers the middlewares of a scenario in the process, and takes off those it says."""
    if scenario.get("elsewhere"):
        with_middleware_scope(lambda: use(_middleware(scenario["hook"])))
        return
    off = use(_middleware(scenario["hook"]))
    if "second" in scenario:
        use(_middleware(scenario["second"]))
    if scenario.get("off") == "first":
        off()
    if scenario.get("off") == "all":
        clear_middlewares()


@pytest.fixture
def process():
    """The middlewares of the process are the test's own."""
    clear_middlewares()
    yield
    clear_middlewares()


def _run(db, body, register, in_transaction):
    """Seed, then run ``body(module, ctx)`` in one request after ``register()``: what it gives, or the text of its failure, and the
    statements that reached the database."""
    dialect, driver, module = db
    run_in_connection_scope(lambda: runner._seed(driver, [*corpus["schema"], *corpus["ownSchema"][dialect]]))
    ctx = context_for_driver(driver)
    sent = []

    def record(_state, next_, sql, params):
        sent.append({"sql": sql, "params": list(params)})
        return next_(sql, params)

    def scope():
        use(create_middleware(execute=record))
        call = lambda: body(module, ctx)  # noqa: E731
        try:
            return with_leaf_transport(ctx, dialect, (lambda: transaction(ctx, call, None, dialect)) if in_transaction else call)
        except Exception as error:  # noqa: BLE001 - the scenario says which
            return {"fails": str(error)}

    register()
    return with_middleware_scope(scope), sent


def _ids(value, relations):
    """The id of each row, with those of the rows of its relations."""
    if isinstance(value, list):
        return [_ids(row, relations) for row in value]
    if not relations:
        return int(value.id)
    return [int(value.id), *(_ids(getattr(value, name), below) for name, below in relations.items())]


# @verifies GEN-13, MW-2, FR-034-01, FR-034-03, FR-034-04, FR-034-05, FR-034-06, FR-034-07, FR-034-08
@pytest.mark.parametrize("scenario", SCENARIOS, ids=[s["name"] for s in SCENARIOS])
def test_a_hook(db, process, scenario):
    got, sent = _run(
        db, lambda module, _ctx: runner._call(runner._entry(module, scenario["entry"]), scenario["input"]), lambda: _register(scenario), "table" in scenario
    )
    if "fails" in scenario:
        assert isinstance(got, dict) and scenario["fails"] in got["fails"]
    elif "count" in scenario:
        assert got == scenario["count"]
    elif "ids" in scenario:
        assert _ids(got, scenario.get("relations", {})) == scenario["ids"]
    else:
        assert not isinstance(got, dict), got
    words = [s["sql"].split(" ", 1)[0].replace("WITH", "SELECT") for s in sent]
    assert [w for w in words if w not in ("BEGIN", "COMMIT", "ROLLBACK")] == scenario["sent"]
    if "table" in scenario:
        query = f"SELECT {scenario['columns']} FROM {scenario['table']} ORDER BY id"
        rows = run_in_connection_scope(lambda: db[1].prepare(query).all([]))
        assert [list(row.values()) for row in rows] == scenario["rows"]


# @verifies MW-1-1, FR-034-02
def test_a_hook_of_the_statements_sees_each_one_of_a_transaction_with_its_parameters(db, process):
    dialect = db[0]
    vectors = [next(v for v in corpus["vectors"] if v["name"] == f"{name} [{dialect}]") for name in HOOKS["statements"]["calls"]]
    raw, param = HOOKS["statements"]["raw"]
    if dialect == "postgres":
        raw = raw.replace("?", "$1")  # a statement written by hand is in the words of the driver

    def body(module, ctx):
        for v in vectors:
            runner._call(runner._entry(module, v["entry"]), v["input"])
        raw_query(ctx, raw, [param])

    got, sent = _run(db, body, lambda: None, True)
    assert got is None
    expected = [s for v in vectors for s in v["expectedStatements"]]
    assert runner._canon(runner._statements(sent)) == runner._canon(
        runner._statements([{"sql": "BEGIN", "params": []}, *expected, {"sql": raw, "params": [param]}, {"sql": "COMMIT", "params": []}])
    )
