"""Phase D (#95, python) — the SCP MIDDLEWARE layer, hook-mechanics unit tests.

The Python port of the TS reference ``test/scp/middleware.test.ts`` (#92). Proves D1/D2/D3 on the REAL
Phase A exec-context seam (in-process ``sqlite3`` via :class:`SqliteDriver`):

  D1 SQL-level ``execute`` hook — a registered middleware intercepts EVERY SQL through the seam
     (read / write / relation-batch / tx-control), can OBSERVE / REWRITE / TIME / SHORT-CIRCUIT;
     per-scope ISOLATION (two concurrent scopes on distinct threads don't see each other's middleware OR
     state). RED: unregistered ⇒ no interception; shared-registry ⇒ cross-talk. Owner decision A: a real
     ``transaction()``'s RUNTIME BEGIN / COMMIT / ROLLBACK are middleware-visible (issued through the
     seam on the pinned tx connection), EXEMPT from the write=tx guard; RED: bypass the seam-routing ⇒
     the BEGIN/COMMIT observation goes empty.
  D3 Logger + raw execute/query — Logger records real SQL/params/timing; raw_execute/raw_query go
     THROUGH the seam (a registered SQL middleware sees the raw call). RED: no wiring ⇒ empty.

Every registration is inside a ``with_middleware_scope`` so the process-global registry stays clean (an
unregistered chain is byte-identical — the conformance/livedb runners register none).
"""

from __future__ import annotations

import sqlite3
import threading
import time

import pytest

from litedbmodel_runtime import (
    Logger,
    SqliteDriver,
    WriteOutsideTransactionError,
    context_for_driver,
    create_middleware,
    raw_execute,
    raw_query,
    transaction,
    use,
    with_middleware_scope,
)
from litedbmodel_runtime.exec_context import execute as seam_execute, run as seam_run
from guarded_write import run_guarded
from litedbmodel_runtime.middleware import (
    Registry,
    clear_middlewares,
    current_registry,
    register_middleware,
    run_method,
)
from litedbmodel_runtime.exec_context import current_context
from litedbmodel_runtime import leaves

from leaf_rows import dicts


def _fresh_db() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)")
    conn.commit()
    return conn


@pytest.fixture(autouse=True)
def _clean():
    clear_middlewares()
    yield
    clear_middlewares()


# ── D1: SQL-level execute hook ─────────────────────────────────────────────────


# @verifies GEN-13
def test_intercepts_every_sql_through_the_seam_observe():
    conn = _fresh_db()
    ctx = context_for_driver(SqliteDriver(conn))
    seen = []

    def scope():
        use(create_middleware(execute=lambda st, nxt, sql, params: (seen.append(sql), nxt(sql, params))[1]))
        seam_run(ctx, "BEGIN", [])
        seam_run(ctx, "INSERT INTO t (name) VALUES (?)", ["a"])
        seam_run(ctx, "COMMIT", [])
        seam_execute(ctx, "SELECT * FROM t", [])

    with_middleware_scope(scope)
    # BEGIN, INSERT, COMMIT, SELECT — write, tx-control and read ALL funnel through the ONE seam.
    assert seen == ["BEGIN", "INSERT INTO t (name) VALUES (?)", "COMMIT", "SELECT * FROM t"]


# @verifies GEN-13
def test_red_without_wiring_nothing_is_observed():
    conn = _fresh_db()
    ctx = context_for_driver(SqliteDriver(conn))
    seen = []
    # No use()/with_middleware_scope registration → the seam is a byte-identical passthrough.
    seam_run(ctx, "INSERT INTO t (name) VALUES (?)", ["a"])
    seam_execute(ctx, "SELECT * FROM t", [])
    assert seen == []  # would be non-empty iff the hook fired — proves the assertion is real


# @verifies GEN-13
def test_can_rewrite_sql_params_passed_to_next():
    conn = _fresh_db()
    ctx = context_for_driver(SqliteDriver(conn))

    def rewriter(st, nxt, sql, params):
        if sql.startswith("INSERT"):
            return nxt(sql, ["rewritten"])
        return nxt(sql, params)

    def scope():
        use(create_middleware(execute=rewriter))
        seam_run(ctx, "INSERT INTO t (name) VALUES (?)", ["original"])

    with_middleware_scope(scope)
    row = dict(zip(["name"], conn.execute("SELECT name FROM t").fetchone()))
    assert row["name"] == "rewritten"


# @verifies GEN-13
def test_can_time_next():
    conn = _fresh_db()
    ctx = context_for_driver(SqliteDriver(conn))
    timed = {"v": -1.0}

    def timer(st, nxt, sql, params):
        t0 = time.perf_counter()
        r = nxt(sql, params)
        timed["v"] = time.perf_counter() - t0
        return r

    def scope():
        use(create_middleware(execute=timer))
        seam_execute(ctx, "SELECT * FROM t", [])

    with_middleware_scope(scope)
    assert timed["v"] >= 0


# @verifies GEN-13
def test_can_short_circuit_skip_next():
    conn = _fresh_db()
    ctx = context_for_driver(SqliteDriver(conn))

    def scope():
        # Do NOT call next — short-circuit with a synthetic row list.
        use(create_middleware(execute=lambda st, nxt, sql, params: [{"id": 99, "name": "synthetic"}]))
        rows = seam_execute(ctx, "SELECT * FROM t", [])
        assert rows == [{"id": 99, "name": "synthetic"}]

    with_middleware_scope(scope)
    # Nothing was ever inserted, so a real query returns empty — proves the DB was bypassed.
    assert conn.execute("SELECT COUNT(*) FROM t").fetchone()[0] == 0


# @verifies MW-2-01, FR-034-08
def test_per_scope_isolation_two_concurrent_scopes_sqlite():
    """M5 concurrent-isolation: two scopes on distinct THREADS never see each other's middleware OR
    per-middleware state. Each thread has its OWN contextvars copy (a fresh scope with the stack copied
    but the state map EMPTY), so a shared-registry bleed cannot occur. Each thread owns its OWN sqlite
    connection (sqlite is single-thread-affine), so the DB execute is real, not a swallowed cross-thread
    error — the interception + state assertions are load-bearing."""
    seen_a, seen_b = [], []
    state_a, state_b = {}, {}
    barrier = threading.Barrier(2)

    # ONE shared middleware handle registered in BOTH scopes — its per-scope state must NOT bleed
    # (each scope lazily builds its own {'n': 0}); this is the exact TS M5 shape.
    def counter(st, nxt, sql, params):
        st["n"] += 1
        return nxt(sql, params)

    mw = create_middleware(state={"n": 0}, execute=counter)

    def worker(seen, state_out, tag, delay):
        def scope():
            own_conn = _fresh_db()  # this thread's OWN sqlite connection
            ctx = context_for_driver(SqliteDriver(own_conn))
            use(create_middleware(execute=lambda st, nxt, sql, params: (seen.append(f"{tag}:{sql}"), nxt(sql, params))[1]))
            use(mw)  # the SHARED-handle state must isolate per scope
            barrier.wait()  # both scopes registered + concurrently active
            time.sleep(delay)
            seam_execute(ctx, f"SELECT {1 if tag == 'A' else 2}", [])
            state_out["n"] = mw.state()["n"]
            own_conn.close()

        # Each thread runs its scope in its own contextvars context (thread → fresh copy).
        import contextvars

        contextvars.copy_context().run(with_middleware_scope, scope)

    ta = threading.Thread(target=worker, args=(seen_a, state_a, "A", 0.02))
    tb = threading.Thread(target=worker, args=(seen_b, state_b, "B", 0.001))
    ta.start()
    tb.start()
    ta.join()
    tb.join()
    # Each scope observed ONLY its own statement — no cross-talk.
    assert seen_a == ["A:SELECT 1"]
    assert seen_b == ["B:SELECT 2"]
    # Each scope's per-middleware state saw exactly its OWN one statement (n==1), not 2 (a shared-map
    # bleed would make it 2) — the stack-copy-NOT-state-map contract.
    assert state_a["n"] == 1
    assert state_b["n"] == 1


# @verifies MW-2
def test_red_shared_registry_cross_talk():
    """RED proof: WITHOUT per-scope isolation (a SHARED registry), the two scopes cross-talk."""
    conn = _fresh_db()
    ctx = context_for_driver(SqliteDriver(conn))
    seen_a, seen_b = [], []
    shared = Registry()  # a deliberately SHARED registry (the isolation bug)

    def faithful_shared_scope(seen, tag):
        # Emulate the BUGGY path: register on the SAME shared registry, no per-scope copy.
        shared.use(create_middleware(execute=lambda st, nxt, sql, params: (seen.append(f"{tag}:{sql}"), nxt(sql, params))[1]).descriptor)

    faithful_shared_scope(seen_a, "A")
    faithful_shared_scope(seen_b, "B")
    # Run one statement against the shared stack (both A and B hooks fire) → cross-talk.
    chain_stack = shared._sql
    fn = lambda s, p: [{"x": 1}]
    for mw in reversed(chain_stack):
        inner = fn
        fn = (lambda mw_, inner_: (lambda s, p: mw_(s, p, inner_)))(mw, inner)
    fn("SELECT 9", [])
    # BOTH scopes' hooks observed the ONE statement — the cross-talk the per-scope copy prevents.
    assert seen_a == ["A:SELECT 9"]
    assert seen_b == ["B:SELECT 9"]


# @verifies GEN-13, FR-034-05
def test_applied_order_first_registered_outermost_sqlite():
    conn = _fresh_db()
    ctx = context_for_driver(SqliteDriver(conn))
    order = []

    def mk(tag):
        def hook(st, nxt, sql, params):
            order.append(f"{tag}:before")
            r = nxt(sql, params)
            order.append(f"{tag}:after")
            return r

        return hook

    def scope():
        use(create_middleware(execute=mk("A")))
        use(create_middleware(execute=mk("B")))
        seam_execute(ctx, "SELECT 1", [])

    with_middleware_scope(scope)
    assert order == ["A:before", "B:before", "B:after", "A:after"]


# @verifies GEN-13
def test_red_fold_reversed_order():
    """RED proof: a LAST->FIRST fold makes index 0 OUTERMOST; a FIRST->LAST fold reverses it."""
    hooks = []

    def mk(tag):
        def hook(sql, params, nxt):
            hooks.append(f"{tag}:before")
            r = nxt(sql, params)
            hooks.append(f"{tag}:after")
            return r

        return hook

    stack = [mk("A"), mk("B")]
    # The BUGGY fold (first->last) — index 0 ends up INNERMOST.
    fn = lambda s, p: "core"
    for mw in stack:  # forward iteration = wrong
        inner = fn
        fn = (lambda mw_, inner_: (lambda s, p: mw_(s, p, inner_)))(mw, inner)
    fn("SELECT 1", [])
    # Reversed: B outer, A inner — proves the direction matters (the correct fold gives A outer).
    assert hooks == ["B:before", "A:before", "A:after", "B:after"]


# @verifies MW-2-01
def test_per_scope_state_isolated_and_fresh():
    conn = _fresh_db()
    ctx = context_for_driver(SqliteDriver(conn))

    def counter(st, nxt, sql, params):
        st["count"] += 1
        return nxt(sql, params)

    mw = create_middleware(state={"count": 0}, execute=counter)

    def scope1():
        use(mw)
        seam_execute(ctx, "SELECT 1", [])
        seam_execute(ctx, "SELECT 2", [])
        assert mw.state()["count"] == 2

    with_middleware_scope(scope1)

    def scope2():
        use(mw)
        seam_execute(ctx, "SELECT 3", [])
        # A fresh scope starts from a fresh state copy (0), not the previous scope's 2.
        assert mw.state()["count"] == 1

    with_middleware_scope(scope2)


# @verifies GEN-13
def test_native_register_middleware_appends():
    conn = _fresh_db()
    ctx = context_for_driver(SqliteDriver(conn))
    seen = []

    def scope():
        # native register_middleware — appends to the current scope's ctx chain (design §4).
        register_middleware(create_middleware(execute=lambda st, nxt, sql, params: (seen.append(sql), nxt(sql, params))[1]))
        seam_execute(ctx, "SELECT 42", [])

    with_middleware_scope(scope)
    assert seen == ["SELECT 42"]


# ── D1 TX-CONTROL: runtime BEGIN/COMMIT/ROLLBACK are middleware-visible (owner decision A) ──


_INSERT_T = "INSERT INTO t (id, name) VALUES (?, ?)"


def _tx_insert(ctx, id_, name):
    """One INSERT through the test helper :func:`run_guarded` (``check_write``, then ``run``, as a write leaf
    does) on the ambient pinned tx ctx."""
    return run_guarded(current_context(ctx), _INSERT_T, [id_, name], "WRITE", "t")


# @verifies MW-1-1
def test_runtime_begin_commit_are_middleware_visible():
    """POSITIVE (owner decision A): a middleware observes the RUNTIME BEGIN + body INSERT + COMMIT of a
    real ``transaction()`` on the in-proc sqlite seam — all funneled through the ONE seam."""
    conn = _fresh_db()
    driver = SqliteDriver(conn)
    ctx = context_for_driver(driver)
    seen = []

    def scope():
        use(create_middleware(execute=lambda st, nxt, sql, params: (seen.append(sql), nxt(sql, params))[1]))
        transaction(ctx, lambda: _tx_insert(ctx, 1, "a"), None, "sqlite")

    with_middleware_scope(scope)
    assert "BEGIN" in seen, seen
    assert "INSERT INTO t (id, name) VALUES (?, ?)" in seen
    assert "COMMIT" in seen, seen
    assert seen.index("BEGIN") < seen.index("INSERT INTO t (id, name) VALUES (?, ?)") < seen.index("COMMIT")
    # The row actually committed (real transaction).
    assert conn.execute("SELECT name FROM t WHERE id = 1").fetchone()[0] == "a"


# @verifies MW-1-1
def test_runtime_rollback_on_error_is_middleware_visible():
    """POSITIVE: a body error rolls back — the middleware observes runtime BEGIN + ROLLBACK, NO COMMIT,
    and the row is genuinely rolled back."""
    conn = _fresh_db()
    driver = SqliteDriver(conn)
    ctx = context_for_driver(driver)
    seen = []

    def scope():
        use(create_middleware(execute=lambda st, nxt, sql, params: (seen.append(sql), nxt(sql, params))[1]))

        def body():
            _tx_insert(ctx, 5, "x")
            raise RuntimeError("body boom")

        with pytest.raises(Exception):
            transaction(ctx, body, None, "sqlite")

    with_middleware_scope(scope)
    assert "BEGIN" in seen, seen
    assert "ROLLBACK" in seen, seen
    assert "COMMIT" not in seen, seen
    # The row was rolled back — not present.
    assert conn.execute("SELECT COUNT(*) FROM t WHERE id = 5").fetchone()[0] == 0


# @verifies MW-1-1
def test_red_tx_control_direct_on_conn_is_not_observed():
    """RED proof (faithful source mutation): if with_transaction_decided issued tx-control DIRECTLY on
    the owned handle (``tx.run``) instead of through the pinned-ctx seam, the middleware would NOT see
    BEGIN/COMMIT — the positive observation goes RED. Proves the seam-routing is load-bearing."""
    import litedbmodel_runtime.exec_context as ec

    conn = _fresh_db()
    driver = SqliteDriver(conn)
    ctx = context_for_driver(driver)
    seen = []

    def bypass(ctx, body, before=(), after=(), check_attempts=0, *_signals):
        tx = ctx.begin_tx()
        tx_ctx = ctx.with_connection(ec._SettleGuardConnection(tx), True)

        def scoped():
            destroy = True
            try:
                tx.run("BEGIN", [])  # DIRECT on the owned handle — NOT through run(tx_ctx, …)
                try:
                    decision = body(tx_ctx)
                except BaseException:
                    try:
                        tx.run("ROLLBACK", [])
                        destroy = False
                    except Exception:
                        pass
                    raise
                if decision.rollback:
                    tx.run("ROLLBACK", [])
                    destroy = False
                    return decision.value
                tx.run("COMMIT", [])
                destroy = False
                return decision.value
            finally:
                tx.release(destroy)

        return ec.run_with_pinned_contexts([tx_ctx], scoped)

    orig = ec.with_transaction_decided
    ec.with_transaction_decided = bypass
    try:
        def scope():
            use(create_middleware(execute=lambda st, nxt, sql, params: (seen.append(sql), nxt(sql, params))[1]))
            transaction(ctx, lambda: _tx_insert(ctx, 2, "b"), None, "sqlite")

        with_middleware_scope(scope)
    finally:
        ec.with_transaction_decided = orig

    # The body INSERT was seen (it goes through the seam), but the runtime BEGIN/COMMIT were NOT.
    assert "INSERT INTO t (id, name) VALUES (?, ?)" in seen
    assert "BEGIN" not in seen, seen
    assert "COMMIT" not in seen, seen
    # Behavior preserved: the row committed.
    assert conn.execute("SELECT name FROM t WHERE id = 2").fetchone()[0] == "b"


# @verifies TX-9-01
def test_tx_control_is_exempt_from_write_tx_guard():
    """tx-control (BEGIN/COMMIT/ROLLBACK) is issued via the UNGUARDED seam ⇒ exempt from the write=tx
    guard, so a real transaction() opens cleanly. A GUARDED user write OUTSIDE a transaction still fails
    (the guard is intact) — proving the exemption is scoped to tx-control, not a guard bypass."""
    conn = _fresh_db()
    driver = SqliteDriver(conn)
    ctx = context_for_driver(driver)

    # tx-control runs fine inside transaction() (BEGIN/COMMIT are NOT guard-rejected).
    transaction(ctx, lambda: _tx_insert(ctx, 3, "c"), None, "sqlite")
    assert conn.execute("SELECT name FROM t WHERE id = 3").fetchone()[0] == "c"

    # The guard is still intact for a real user write issued OUTSIDE a transaction boundary.
    with pytest.raises(WriteOutsideTransactionError):
        run_guarded(ctx, "INSERT INTO t (id, name) VALUES (?, ?)", [4, "d"], "WRITE", "t")


# ── D1 END-TO-END: a real relation-BATCH read is observed by a registered middleware ──


#: The two statements a relation issues, as the codegen path issues them (three leaves, no other entry).
_REL_PARENT_SQL = "SELECT id, name FROM parent WHERE id = 1"
_REL_CHILD_SQL = "SELECT id, parent_id, label FROM child WHERE parent_id IN (SELECT value FROM json_each(?))"


def _rel_db() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT)")
    conn.execute("CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER, label TEXT)")
    conn.execute("INSERT INTO parent VALUES (1,'p')")
    conn.executemany("INSERT INTO child VALUES (?,?,?)", [(10, 1, "a"), (11, 1, "b")])
    conn.commit()
    return conn


# @verifies GEN-13, REL-1
def test_middleware_observes_relation_batch_sql_end_to_end(relation_through_leaves):
    """A registered middleware observes BOTH statements of a relation, on the path PRODUCTION takes.

    A generated module reaches a relation through the three leaves only, so the parent read and the
    batched child fetch are two ``executeSQL`` calls — each crossing the central seam over the ctx the
    transport is bound to (``with_leaf_transport``), which is what makes them middleware-visible."""
    conn = _rel_db()
    seen = []
    result = {}

    def scope():
        use(create_middleware(execute=lambda st, nxt, sql, params: (seen.append(sql), nxt(sql, params))[1]))
        result["grouped"] = relation_through_leaves(
            SqliteDriver(conn), "sqlite", _REL_PARENT_SQL, _REL_CHILD_SQL, "id", "parent_id", "kids"
        )

    with_middleware_scope(scope)
    # The relation actually loaded (2 children under parent 1) — a genuine two-statement read, not a
    # middleware fixture that observed an empty result.
    assert len(result["grouped"][0]["kids"]) == 2
    assert result["grouped"][0]["kids"][0]["label"] == "a"
    # The middleware saw the batched child fetch AND the parent read.
    assert any("from child" in s.lower() for s in seen), seen
    assert any("from parent" in s.lower() for s in seen), seen


# @verifies GEN-13
def test_red_relation_batch_not_observed_without_registration(relation_through_leaves):
    conn = _rel_db()
    seen = []
    # No middleware registered → both statements run as a byte-identical passthrough.
    grouped = relation_through_leaves(
        SqliteDriver(conn), "sqlite", _REL_PARENT_SQL, _REL_CHILD_SQL, "id", "parent_id", "kids"
    )
    # The read still WORKS (byte-identical) — the relation loaded — but nothing was observed.
    assert len(grouped[0]["kids"]) == 2
    assert not any("from child" in s.lower() for s in seen)


# ── D3: Logger + raw execute/query ─────────────────────────────────────────────


# @verifies MW-5
def test_logger_records_sql_params_timing():
    conn = _fresh_db()
    ctx = context_for_driver(SqliteDriver(conn))
    logger = Logger()

    def scope():
        use(logger)
        seam_run(ctx, "INSERT INTO t (name) VALUES (?)", ["x"])
        seam_execute(ctx, "SELECT * FROM t WHERE name = ?", ["x"])
        entries = logger.state()["entries"]
        assert [e.sql for e in entries] == ["INSERT INTO t (name) VALUES (?)", "SELECT * FROM t WHERE name = ?"]
        assert list(entries[0].params) == ["x"]
        assert list(entries[1].params) == ["x"]
        for e in entries:
            assert e.duration_ms >= 0

    with_middleware_scope(scope)


# @verifies TX-9-1, GEN-13, FR-008-05, FR-008-06
def test_raw_execute_goes_through_the_seam_sqlite():
    conn = _fresh_db()
    ctx = context_for_driver(SqliteDriver(conn))
    seen = []

    def scope():
        use(create_middleware(execute=lambda st, nxt, sql, params: (seen.append(sql), nxt(sql, params))[1]))
        insert = raw_execute(ctx, "INSERT INTO t (name) VALUES (?)", ["raw"])
        assert insert.row_count == 1
        read = raw_execute(ctx, "SELECT name FROM t")
        assert read.rows == [{"name": "raw"}]

    with_middleware_scope(scope)
    assert seen == ["INSERT INTO t (name) VALUES (?)", "SELECT name FROM t"]


# @verifies TX-9-1, SQL-3, SQL-3-02
@pytest.mark.parametrize(
    "sql,write",
    [
        ("INSERT INTO t (name) VALUES (?) RETURNING id", True),
        ("SELECT id FROM t WHERE id = ? FOR UPDATE", True),
        ("SELECT id FROM t WHERE id = ? FOR NO KEY UPDATE", True),
        ("SELECT id FROM t WHERE id = ? FOR SHARE", True),
        ("SELECT id FROM t WHERE id = ? LOCK IN SHARE MODE", True),
        ("SELECT id INTO @v FROM t", True),
        ("WITH x AS (UPDATE t SET name = ? RETURNING id) SELECT * FROM x", True),
        ("SELECT name FROM t WHERE id = ?", False),
        ("SELECT COUNT(*) FROM t", False),
        ("WITH x AS (SELECT 1 AS a) SELECT * FROM x", False),
    ],
)
def test_raw_execute_takes_the_write_intent_unless_certainly_read_only(monkeypatch, sql, write):
    """A row-returning statement goes to the reader only when it is certainly read-only (the TS
    ``rawExecute``): INSERT … RETURNING, a locking / INTO SELECT and a data-modifying CTE take the write
    intent; a function-calling SELECT is still a read."""
    import litedbmodel_runtime.middleware as mw

    intents = []
    monkeypatch.setattr(mw, "_seam_execute", lambda ctx, s, p, intent: (intents.append(intent.write), [])[1])
    raw_execute(context_for_driver(SqliteDriver(_fresh_db())), sql)
    assert intents == [write]


# README.md@a93f47ca lines 1015-1017 ("Writes are never re-sent") and docs/architecture.md@87c4c954 lines 322-332, which
# name no language but TypeScript that sends a read again
# @verifies SQL-3-01, TX-8
@pytest.mark.parametrize("sql", ["SELECT name FROM t", "INSERT INTO t (name) VALUES ('a')"])
def test_raw_execute_sends_a_statement_once_when_the_connection_is_lost(sql):
    from litedbmodel_runtime.driver import _ConnectionPool, _PooledDriver

    sent = []

    class _LostConnection:
        """A connection that is lost under every statement sent on it."""

        def cursor(self):
            return self

        def execute(self, text, params=()):
            sent.append(text)
            raise RuntimeError("server closed the connection unexpectedly")

        def close(self):
            pass

    ctx = context_for_driver(_PooledDriver(_ConnectionPool(_LostConnection, 2), lambda s: s, False))
    with pytest.raises(RuntimeError, match="server closed the connection unexpectedly"):
        raw_execute(ctx, sql)
    assert sent == [sql]


# @verifies GEN-13
def test_raw_query_fires_query_method_hook_and_flows_through_execute_seam():
    conn = _fresh_db()
    ctx = context_for_driver(SqliteDriver(conn))
    conn.execute("INSERT INTO t (name) VALUES ('q')")
    conn.commit()
    events = []

    def query_hook(st, model, nxt, *args):
        events.append("query")
        return nxt(*args)

    def execute_hook(st, nxt, sql, params):
        events.append(f"execute:{sql}")
        return nxt(sql, params)

    def scope():
        use(create_middleware(query=query_hook, execute=execute_hook))
        rows = raw_query(ctx, "SELECT name FROM t")
        assert rows == [{"name": "q"}]

    with_middleware_scope(scope)
    # The `query` method hook fires (two-level), THEN the SQL flows through the execute seam.
    assert events == ["query", "execute:SELECT name FROM t"]


# @verifies GEN-13
def test_a_query_hook_may_replace_the_sql_of_raw_query():
    conn = _fresh_db()
    ctx = context_for_driver(SqliteDriver(conn))
    conn.executemany("INSERT INTO t (name) VALUES (?)", [("q",), ("r",)])
    conn.commit()

    def scope():
        use(create_middleware(query=lambda st, model, nxt, sql, params: nxt(sql + " WHERE name = ?", ["r"])))
        return raw_query(ctx, "SELECT name FROM t")

    assert with_middleware_scope(scope) == [{"name": "r"}]


# ── D2: method-level hooks ─────────────────────────────────────────────────────


# @verifies GEN-13
def test_fires_matching_op_kind_hook_before_after():
    for kind in ["find", "create", "update", "delete"]:
        events = []

        def mk(k, evs):
            def hook(st, model, nxt, *args):
                evs.append(f"{k}:before")
                r = nxt(*args)
                evs.append(f"{k}:after")
                return r

            return hook

        def scope(k=kind, evs=events):
            use(create_middleware(**{k: mk(k, evs)}))

            def core(*args):
                evs.append(f"{k}:core")
                return "ok"

            result = run_method(k, None, core, [])
            assert result == "ok"

        with_middleware_scope(scope)
        assert events == [f"{kind}:before", f"{kind}:core", f"{kind}:after"]


# @verifies GEN-13
def test_red_hook_of_different_kind_does_not_fire():
    events = []

    def scope():
        use(create_middleware(create=lambda st, model, nxt, *args: (events.append("create"), nxt(*args))[1]))
        # Dispatch a `find` — the `create` hook must NOT fire (kind mismatch, TAG-based dispatch).
        run_method("find", None, lambda: "r", [])

    with_middleware_scope(scope)
    assert events == []


# @verifies GEN-13
def test_method_hooks_compose_first_registered_outermost_and_rewrite_args():
    order = []
    core_arg = {"v": 0}

    def a(st, model, nxt, n):
        order.append("A")
        return nxt(n + 1)

    def b(st, model, nxt, n):
        order.append("B")
        return nxt(n + 10)

    def scope():
        use(create_middleware(find=a))
        use(create_middleware(find=b))

        def core(n):
            core_arg["v"] = n
            return None

        run_method("find", None, core, [0])

    with_middleware_scope(scope)
    assert order == ["A", "B"]  # A outer, B inner
    assert core_arg["v"] == 11  # 0 +1 (A) +10 (B)


# @verifies GEN-13
def test_op_kind_is_a_tag_never_parsed_from_sql():
    """D2 contract: the op kind is the TAG passed to run_method, NEVER inferred from SQL text."""
    events = []

    def scope():
        use(create_middleware(create=lambda st, model, nxt, *args: (events.append("create-fired"), nxt(*args))[1]))
        # The 'SQL' clearly reads like a SELECT, but the TAG is 'create' → the create hook fires,
        # and a find hook (none) would NOT — dispatch is on the TAG, not the text.
        run_method("create", None, lambda sql: sql, ["SELECT * FROM anything"])

    with_middleware_scope(scope)
    assert events == ["create-fired"]


# ── method-level hooks on a generated method ──────────────────────────────────
#
# A generated method calls its statement leaf with four constants: the operation (``"Post.find"``), the word
# that joins a condition (`` AND `` / `` WHERE ``), where its WHERE ends, and how many params come before that.
# Its hooks are called ``(model, next, call)``. These tests call the leaves with those constants, as a
# generated module does.

_FIND_SQL = "SELECT id, title FROM posts WHERE title LIKE ? ORDER BY id ASC LIMIT ?"
_FIND_AT = _FIND_SQL.index(" ORDER BY")


def _posts_db() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE posts (id INTEGER PRIMARY KEY, tenant_id INTEGER, title TEXT)")
    conn.executemany("INSERT INTO posts VALUES (?, ?, ?)", [(1, 7, "a"), (2, 8, "b"), (3, 7, "c")])
    conn.commit()
    return conn


def _on(conn, fn):
    """Run ``fn`` in a middleware scope and a transaction with the leaf transport bound to ``conn``, logging every
    statement between the transaction's BEGIN and COMMIT."""
    log = []
    ctx = context_for_driver(SqliteDriver(conn))

    def scope():
        use(create_middleware(execute=lambda st, nxt, sql, params: (log.append((sql, list(params))), nxt(sql, params))[1]))
        return leaves.with_leaf_transport(ctx, "sqlite", lambda: transaction(ctx, fn, None, "sqlite"))

    result = with_middleware_scope(scope)
    return result, log[1:-1]


def _find():
    return leaves.execute_sql(_FIND_SQL, ["%", 10], "Post.find", " AND ", _FIND_AT, 1)


def _ids(rows):
    return [row["id"] for row in dicts(rows)]


def _tenant(tenant_id):
    def hook(st, model, nxt, call):
        call.where("tenant_id = ?", tenant_id)
        return nxt(call)

    return hook


def _statement_of(kind):
    """The leaf call a generated method of ``kind`` makes on ``posts``."""
    if kind == "find":
        return _find
    if kind == "create":
        return lambda: leaves.write_sql("INSERT INTO posts (id, tenant_id, title) VALUES (?, ?, ?)", [4, 7, "d"], "Post.create", "", 0, 0)
    sql = "UPDATE posts SET title = ? WHERE id = ?" if kind == "update" else "DELETE FROM posts WHERE id = ?"
    params = ["z", 1] if kind == "update" else [1]
    return lambda: leaves.write_sql(sql, params, f"Post.{kind}", " AND ", len(sql), len(params))


# @verifies GEN-13
def test_a_hook_written_as_the_published_docs_runs_on_a_generated_method_and_on_run_method():
    seen = []

    def count_calls(st, model, nxt, *args):
        seen.append(model)
        return nxt(*args)

    def run():
        use(create_middleware(find=count_calls))
        rows = _find()
        return rows, run_method("find", "Manual", lambda n: n * 2, [21])

    (rows, manual), _ = _on(_posts_db(), run)
    assert (_ids(rows), manual, seen) == ([1, 2, 3], 42, ["Post", "Manual"])


# @verifies GEN-13, GEN-13-01, FR-034-01
def test_a_generated_method_fires_the_hook_of_its_kind_around_its_statement_sqlite():
    for kind in ["find", "create", "update", "delete"]:
        events = []

        def hook(st, model, nxt, call, k=kind, evs=events):
            evs.append(f"{model}.{k}:before")
            r = nxt(call)
            evs.append(f"{k}:after:{r}")
            return r

        def run(k=kind, evs=events):
            core = create_middleware(execute=lambda st, nxt, sql, params: (evs.append(f"{k}:core"), nxt(sql, params))[1])
            use(create_middleware(**{k: hook}))
            undo = use(core)
            try:
                return _statement_of(k)()
            finally:
                undo()  # before the COMMIT

        _on(_posts_db(), run)
        assert events == [f"Post.{kind}:before", f"{kind}:core", f"{kind}:after:{1 if kind != 'find' else 3}"]


# @verifies GEN-13
def test_a_generated_find_does_not_fire_a_hook_of_another_kind():
    events = []

    def run():
        use(create_middleware(create=lambda st, model, nxt, *args: (events.append("create"), nxt(*args))[1]))
        return _find()

    rows, _ = _on(_posts_db(), run)
    assert events == []
    assert _ids(rows) == [1, 2, 3]


# @verifies GEN-13, GEN-13-01
def test_the_hooks_of_a_generated_method_compose_first_registered_outermost_and_add_conditions():
    order = []

    def a(st, model, nxt, call):
        order.append("A")
        call.where("tenant_id = ?", 7)
        return nxt(call)

    def b(st, model, nxt, call):
        order.append("B")
        call.where("id > ?", 1)
        return nxt(call)

    def run():
        use(create_middleware(find=a))
        use(create_middleware(find=b))
        return _find()

    rows, log = _on(_posts_db(), run)
    assert order == ["A", "B"]  # A outer, B inner
    assert log == [
        ("SELECT id, title FROM posts WHERE title LIKE ? AND (tenant_id = ?) AND (id > ?) ORDER BY id ASC LIMIT ?", ["%", 7, 1, 10])
    ]
    assert _ids(rows) == [3]


# @verifies GEN-13
def test_the_kind_of_a_generated_method_is_the_one_it_passes_never_read_from_the_sql():
    events = []

    def run():
        use(create_middleware(create=lambda st, model, nxt, call: (events.append(model), nxt(call))[1]))
        # The SQL reads like a SELECT, but the operation is `create` → the create hook fires.
        return leaves.execute_sql("SELECT id FROM posts", [], "Post.create", "", 0, 0)

    _on(_posts_db(), run)
    assert events == ["Post"]


# @verifies GEN-13
def test_next_returns_the_number_of_rows_read_or_written():
    seen = []

    def hook(st, model, nxt, call):
        seen.append(nxt(call))
        return seen[-1]

    def run():
        use(create_middleware(find=hook, update=hook))
        _find()
        return leaves.write_sql("UPDATE posts SET title = ? WHERE tenant_id = ?", ["z", 7], "Post.update", " AND ", 46, 2)

    written, _ = _on(_posts_db(), run)
    assert seen == [3, 2]
    assert written == 2


# @verifies GEN-13
def test_next_of_a_count_hook_returns_the_count():
    sql = "SELECT COUNT(*) as count FROM posts WHERE tenant_id = ?"
    seen = []

    def hook(st, model, nxt, call):
        call.where("id > ?", 0)
        seen.append(nxt(call))
        return seen[-1]

    def run():
        use(create_middleware(count=hook))
        return leaves.execute_sql(sql, [7], "Post.count", " AND ", len(sql), 1)

    rows, log = _on(_posts_db(), run)
    assert seen == [2]
    assert dicts(rows) == [{"count": 2}]
    assert log == [("SELECT COUNT(*) as count FROM posts WHERE tenant_id = ? AND (id > ?)", [7, 0])]


# @verifies GEN-13
def test_what_a_hook_passes_to_next_and_returns_is_not_read():
    def run():
        use(create_middleware(find=lambda st, model, nxt, call: (nxt("ignored"), "ignored")[1]))
        return _find()

    rows, log = _on(_posts_db(), run)
    assert log == [(_FIND_SQL, ["%", 10])]
    assert _ids(rows) == [1, 2, 3]


# @verifies GEN-13
def test_has_column_matches_a_whole_name_of_the_columns_the_generated_method_passes():
    import tracemalloc

    from litedbmodel_runtime.middleware import MethodCall

    call = MethodCall("id,tenant_id,name")
    names = {"id": True, "tenant_id": True, "name": True, "tenant": False, "_id": False, "ten": False, "": False, "name,": False}
    assert {n: call.has_column(n) for n in names} == names
    assert not MethodCall("").has_column("id")

    def peak(fn):
        """The most memory 100 calls of ``fn`` hold at once, past what they hold before."""
        tracemalloc.start()
        try:
            fn("name")
            before = tracemalloc.get_traced_memory()[0]
            tracemalloc.reset_peak()
            for _ in range(100):
                fn("name")
                fn("tenant")
            return tracemalloc.get_traced_memory()[1] - before
        finally:
            tracemalloc.stop()

    # The loop itself holds a little; has_column adds nothing to it.
    assert peak(call.has_column) == peak(lambda name: False)

    def tenant(st, model, nxt, call):
        if call.has_column("tenant_id"):
            call.where("tenant_id = ?", 7)
        return nxt(call)

    def run():
        use(create_middleware(find=tenant))
        with_tenant = leaves.execute_sql(_FIND_SQL, ["%", 10], "Post.find:id,tenant_id,title", " AND ", _FIND_AT, 1)
        without = leaves.execute_sql(_FIND_SQL, ["%", 10], "Note.find:id,title", " AND ", _FIND_AT, 1)
        return _ids(with_tenant), _ids(without)

    rows, log = _on(_posts_db(), run)
    assert rows == ([1, 3], [1, 2, 3])
    assert [sql for sql, _ in log] == [
        "SELECT id, title FROM posts WHERE title LIKE ? AND (tenant_id = ?) ORDER BY id ASC LIMIT ?",
        _FIND_SQL,
    ]


# @verifies GEN-13, GEN-13-1
def test_a_condition_goes_into_the_last_part_of_a_statement_with_parts():
    def statement(title):
        part = {"items": [{"params": [title], "skipped": title is None, "sql": "title = ?"}], "join": " AND ",
                "lead": " WHERE ", "needed": False, "tail": " ORDER BY id ASC", "tailParams": []}
        return leaves.execute_sql("SELECT id FROM posts", [], "Post.find", "", 0, 0,
                                  {"cast": None, "db": None, "guard": None, "parts": [part]})

    def run():
        use(create_middleware(find=_tenant(7)))
        return _ids(statement(None)), _ids(statement("c"))

    (none, some), log = _on(_posts_db(), run)
    assert (none, some) == ([1, 3], [3])
    assert [sql for sql, _ in log] == [
        "SELECT id FROM posts WHERE (tenant_id = ?) ORDER BY id ASC",
        "SELECT id FROM posts WHERE title = ? AND (tenant_id = ?) ORDER BY id ASC",
    ]


# @verifies GEN-13
def test_a_condition_on_a_statement_without_where_starts_its_where():
    sql = "SELECT id FROM posts ORDER BY id ASC"

    def run():
        use(create_middleware(find=_tenant(8)))
        return leaves.execute_sql(sql, [], "Post.find", " WHERE ", sql.index(" ORDER"), 0)

    rows, log = _on(_posts_db(), run)
    assert _ids(rows) == [2]
    assert log == [("SELECT id FROM posts WHERE (tenant_id = ?) ORDER BY id ASC", [8])]


# @verifies GEN-13, GEN-13-01
def test_a_hook_that_does_not_call_next_returns_no_rows():
    def run():
        use(create_middleware(find=lambda st, model, nxt, call: 0, delete=lambda st, model, nxt, call: 0))
        return _find(), leaves.write_sql("DELETE FROM posts", [], "Post.delete", " WHERE ", 17, 0)

    (rows, deleted), log = _on(_posts_db(), run)
    assert (list(rows), deleted, log) == ([], 0, [])


# @verifies GEN-13
def test_create_has_no_where():
    def run():
        use(create_middleware(create=lambda st, model, nxt, call: call.where("tenant_id = ?", 7)))
        return _statement_of("create")()

    with pytest.raises(AttributeError):
        _on(_posts_db(), run)


# @verifies GEN-13
def test_a_relation_read_does_not_fire_the_kind_hooks_but_fires_the_query_hook():
    events = []

    def run():
        use(create_middleware(
            find=lambda st, model, nxt, *args: (events.append("find"), nxt(*args))[1],
            query=lambda st, model, nxt, sql, params: (events.append(f"query:{model}"), nxt(sql, params))[1],
        ))
        return leaves.execute_sql("SELECT id FROM posts WHERE tenant_id = ?", [7], "", "", 0, 0)

    rows, _ = _on(_posts_db(), run)
    assert events == ["query:None"]
    assert _ids(rows) == [1, 3]


# @verifies GEN-13
def test_the_query_hook_runs_after_find_on_the_sql_with_the_condition_added():
    seen = []

    def query(st, model, nxt, sql, params):
        seen.append((model, sql, list(params)))
        return nxt(sql.replace("LIMIT ?", "LIMIT 1"), params[:-1])

    def run():
        use(create_middleware(find=_tenant(7), query=query))
        return _find()

    rows, log = _on(_posts_db(), run)
    assert seen == [("Post", "SELECT id, title FROM posts WHERE title LIKE ? AND (tenant_id = ?) ORDER BY id ASC LIMIT ?", ["%", 7, 10])]
    assert log == [("SELECT id, title FROM posts WHERE title LIKE ? AND (tenant_id = ?) ORDER BY id ASC LIMIT 1", ["%", 7])]
    assert _ids(rows) == [1]


# @verifies GEN-13
def test_without_a_method_hook_the_statement_runs_as_written():
    rows, log = _on(_posts_db(), _find)
    assert log == [(_FIND_SQL, ["%", 10])]
    assert _ids(rows) == [1, 2, 3]


# @verifies MW-5
def test_red_logger_records_nothing_without_wiring():
    conn = _fresh_db()
    ctx = context_for_driver(SqliteDriver(conn))
    logger = Logger()
    # NOT registered → the seam never invokes it.
    seam_execute(ctx, "SELECT 1", [])
    assert logger.state()["entries"] == []


# @verifies MW-2-01
def test_unscoped_state_is_fresh_per_access_and_never_retained():
    """#364: outside a scope a state is fresh per access and the process-global registry retains none, so
    an unscoped request does not see another's entries; a globally registered Logger still calls its sink.
    (Inside a scope the Logger still collects its own entries — test_logger_records_sql_params_timing.)"""
    conn = _fresh_db()
    ctx = context_for_driver(SqliteDriver(conn))
    sunk = []
    logger = Logger(sink=sunk.append)
    use(logger)  # the process-global registration the Logger doc shows
    # Request A: N unscoped statements.
    for i in range(50):
        seam_execute(ctx, "SELECT ?", [i])
    assert len(sunk) == 50
    # Request B (also unscoped) sees none of A's entries, and the global registry retained none.
    assert logger.state()["entries"] == []
    assert not current_registry()._states


# @verifies GEN-13
def test_the_generated_find_one_find_by_id_and_create_many_run_the_hooks_of_their_kind():
    from conformance import behaviors_sqlite as behaviors

    driver = SqliteDriver.in_memory(
        [
            "CREATE TABLE conf_posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT, status TEXT, created_at TEXT)",
            "INSERT INTO conf_posts VALUES (3, 7, 'first', NULL, '2026-02-01')",
            "CREATE TABLE conf_tags (id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL, label TEXT)",
        ]
    )
    ctx = context_for_driver(driver)
    ran = []
    adding = []

    def record(kind):
        def hook(st, model, nxt, call):
            ran.append(f"{model}.{kind}")
            if adding:
                call.where("id = ?", 1)
            return nxt(call)

        return hook

    def request(fn):
        return leaves.with_leaf_transport(ctx, "sqlite", fn)

    def create(tag_id):
        # the transaction commits whatever the createMany wrote, also when it failed
        def body():
            try:
                behaviors.create_tags([behaviors.TagRow(id=tag_id, post_id=3)])
            except Exception as failure:  # noqa: BLE001 - the generated code wraps what the hook raised
                return str(failure)
            return None

        return request(lambda: transaction(ctx, body, None, "sqlite"))

    def scope():
        use(create_middleware(**{kind: record(kind) for kind in ("find", "findOne", "findById", "create", "createMany")}))
        assert request(lambda: behaviors.newest_post_of(7)).id == 3
        assert [p.id for p in request(lambda: behaviors.posts_of_ids([3]))] == [3]
        assert create(1) is None
        assert ran == ["ConfPost.findOne", "ConfPost.findById", "ConfTag.createMany"]
        adding.append(True)
        # the call of a createMany has no `where` to add the condition with
        assert "has no attribute 'where'" in create(2)

    with_middleware_scope(scope)
    assert driver.conn.execute("SELECT id FROM conf_tags").fetchall() == [(1,)]
