"""Shared test helpers (pytest's aggregation point — the alternative is copying them per file).

Currently one: running a relation THE ONLY WAY PRODUCTION REACHES ONE. The codegen path calls exactly
three leaves (``src/scp/leaf-transport.ts:184,187,190``), so a relation is:

    executeSQL (parent read) → pluck (dedupe the parent keys) → executeSQL (BATCHED child fetch, the
    statement a cross-DB relation names its own database on) → group (nest children onto parents)

There is no fourth entry point for a generated module to call. Driving a relation through anything else
tests a path production does not take.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Sequence, Union

import pytest

from litedbmodel_runtime.driver import Driver
from litedbmodel_runtime.exec_context import ExecutionContext
from litedbmodel_runtime.leaves import execute_sql, with_leaf_transport

from leaf_rows import keys_of, nested


def run_relation_through_leaves(
    driver_or_ctx: Union[Driver, ExecutionContext],
    dialect: str,
    parent_sql: str,
    child_sql: str,
    pk: str,
    fk: str,
    into: str,
    child_db: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """Run one relation through the three leaves, returning the grouped parents.

    The three calls run inside ONE :func:`with_leaf_transport` scope over ``driver_or_ctx`` + ``dialect``,
    exactly as a generated module's entry runs inside the scope its caller opens. ``child_db`` is the child
    fetch's ``db`` control field — ``None`` is the DEFAULT connection, which is exactly how a same-DB
    relation is lowered.
    """

    def relation() -> List[Dict[str, Any]]:
        parents = execute_sql(**{"sql": parent_sql, "params": []})
        keys: Sequence[Any] = keys_of(parents, pk)
        # ONE param: the deduped key set. The leaf owns its dialect encoding (JSON array on sqlite/MySQL,
        # native array on PG) — the shaping the batched child SELECT is compiled against.
        children = execute_sql(
            **{
                "sql": child_sql,
                "params": [list(keys)],
                "opts": {"db": child_db, "parts": None, "guard": None, "cast": None},
            }
        )
        return nested(parents, children, pk, fk, into)

    return with_leaf_transport(driver_or_ctx, dialect, relation)


@pytest.fixture()
def relation_through_leaves():
    """The callable above, as a fixture (no cross-test-module imports)."""
    return run_relation_through_leaves


def pytest_configure(config):
    config.addinivalue_line(
        "markers", "no_ambient_scope: run the test WITHOUT the request scope the autouse fixture opens"
    )
    config.addinivalue_line("markers", "scope_per_call: every seam call of the test is its own request scope")
    config.addinivalue_line(
        "markers", "scope_per_tx: every driver transaction of the test is held in a request scope of its own"
    )


@pytest.fixture(autouse=True)
def _request_scope(request):
    """Every SQL runs inside a request scope (outside one it is a ``SqlOutsideScopeError``), so a test —
    like a request handler or a batch — runs inside one. A test that is about the scope itself opts out
    with ``@pytest.mark.no_ambient_scope`` and opens its own."""
    if request.node.get_closest_marker("no_ambient_scope") is not None:
        yield
        return
    from litedbmodel_runtime.driver import connection_scope

    with connection_scope():
        yield


@pytest.fixture(autouse=True)
def _thread_is_a_request(request, monkeypatch):
    """A thread a test starts is its own request: it starts in its OWN request scope (a thread does not
    inherit the test's context). Pool worker threads are left alone — they run with the context their
    submitter hands them."""
    if request.node.get_closest_marker("no_ambient_scope") is not None:
        return
    import threading

    from litedbmodel_runtime.driver import connection_scope

    original = threading.Thread.run

    def run(self):
        if self.name.startswith("ThreadPoolExecutor"):
            return original(self)
        with connection_scope():
            return original(self)

    monkeypatch.setattr(threading.Thread, "run", run)


_SEAM_NAMES = ("execute", "run", "transaction", "run_guarded", "seam_execute", "seam_run", "with_transaction", "with_writer")


@pytest.fixture(autouse=True)
def _scope_granularity(request, monkeypatch):
    """Two granularities finer than the test-wide scope, for tests that model SEPARATE requests.

    ``scope_per_call``: every seam call the test module imported (``execute``, ``run``, ``transaction``, …)
    and every ``_PooledDriver._with_conn`` is its own request scope — a sequence of requests, one per call.

    ``scope_per_tx``: every ``_PooledDriver.begin_tx`` is held in a request scope of its own, ended when that
    transaction releases its connection — the transactions are concurrent requests, each with its own
    connection (a pool of N connections is N scopes taking one each)."""
    from litedbmodel_runtime import driver as drv

    if request.node.get_closest_marker("scope_per_call") is not None:
        mod = request.module
        for name in _SEAM_NAMES:
            fn = getattr(mod, name, None)
            if callable(fn):

                def make(f):
                    def scoped(*a, **k):
                        return drv.run_in_connection_scope(lambda: f(*a, **k))

                    return scoped

                monkeypatch.setattr(mod, name, make(fn))
        original = drv._PooledDriver._with_conn
        monkeypatch.setattr(
            drv._PooledDriver, "_with_conn", lambda self, op: drv.run_in_connection_scope(lambda: original(self, op))
        )
    if request.node.get_closest_marker("scope_per_tx") is not None:
        begin = drv._PooledDriver.begin_tx

        def begin_tx(self):
            scope = drv._ConnectionScope()
            token = drv._scope_var.set(scope)
            try:
                tx = begin(self)
            finally:
                drv._scope_var.reset(token)

            class _TxInOwnScope:
                all = staticmethod(tx.all)
                run = staticmethod(tx.run)

                @staticmethod
                def release(destroy):
                    try:
                        tx.release(destroy)
                    finally:
                        scope.end()

            return _TxInOwnScope

        monkeypatch.setattr(drv._PooledDriver, "begin_tx", begin_tx)
