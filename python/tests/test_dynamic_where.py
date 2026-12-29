"""The DYNAMIC (SKIP) WHERE assembled by the ``executeSQL`` leaf (#192, python port).

The python leg of "the same behaviour in all five languages" — the twin of the rust
``dynamic_where_continues_a_bounded_where``, the go ``TestExecuteSQL_DynamicWhereContinuesBoundedWhere_sqlite``,
the php ``DynamicWhereTest`` and the TS ``leaves.test.ts`` SKIP tests.

CLAUDE.md §2: the emitter lowers a read's BOUNDED predicates into the statement's own static WHERE and
carries ONLY the actually-optional ones as ``{skipped, sql, params}`` fragments, so the leaf has to
CONTINUE that WHERE with ``AND`` (a second ``WHERE`` is a syntax error) and bind the survivors' params
at the slot their ``?``s occupy — after the bounded values, before the page tail's counts.
"""

from __future__ import annotations

import sqlite3

import pytest

from litedbmodel_runtime import (
    LimitExceededError,
    RoutingConfig,
    WriteInReadOnlyContextError,
    WriteOutsideTransactionError,
    context_for_driver,
    transaction,
    with_writer,
)
from litedbmodel_runtime.connection_routing import (
    ConnectionRegistry,
    ReaderWriterPools,
    ConnectionRegistryBuilder,
    single_pool_pair,
)
from litedbmodel_runtime.connection_routing import ConnectionPool
from litedbmodel_runtime.driver import SqliteDriver
from litedbmodel_runtime.exec_context import (
    ExecutionContext,
    MiddlewareChain,
    StatementIntent,
    as_context,
    commit,
    current_context,
    with_transaction_decided,
)
from litedbmodel_runtime.exec_context import execute as seam_execute
from litedbmodel_runtime.leaves import execute_sql, with_leaf_transport, write_returning_sql, write_sql

from leaf_rows import dicts

#: A MIXED read exactly as the emitter now lowers it: the bounded `id > ?` IS the statement's WHERE, so
#: the ``sql`` port is the HEAD (up to that WHERE region) and the plan carries what finishes it — the
#: connector ``AND``, the ` ORDER BY … LIMIT ?` tail and the tail's own bound count.
BASE_HEAD = "SELECT id FROM t WHERE id > ?"
BASE_TAIL = {"lead": "AND", "tail": " ORDER BY id LIMIT ?", "tailParams": [2]}


def where(items, t):
    """A WHERE part as the SELECT builder lowers it: the remaining items joined with `` AND ``, the first after ``lead``."""
    return {"lead": f" {t['lead']} ", "join": " AND ", "items": items, "tail": t["tail"], "tailParams": t["tailParams"], "needed": False}


def opts(**fields):
    """The control record a statement declares; the facts it does not set are ``None``."""
    return {"db": None, "parts": None, "guard": None, "cast": None, **fields}


@pytest.fixture()
def driver():
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)")
    conn.executemany("INSERT INTO t (id, v) VALUES (?, ?)", [(1, "a"), (2, "b"), (3, "c")])
    return SqliteDriver(conn)


def read(driver, frags):
    return with_leaf_transport(
        driver,
        "sqlite",
        lambda: execute_sql(
            **{
                "sql": BASE_HEAD,
                "params": [1],
                # Everything besides the statement rides in the ONE ``opts`` control record (#193). The
                # plan carries the frags AND the three facts that finish the statement (lead / tail /
                # tailParams).
                "opts": opts(parts=[where(frags, BASE_TAIL)]),
            }
        ),
    )


# @verifies GEN-15
def test_dynamic_where_continues_a_bounded_where(driver):
    # `id > 1 AND v = 'c' ORDER BY id LIMIT 2` selects exactly row 3. Any other assembly fails loud or
    # empty: a second ` WHERE ` is a syntax error, and any other param order binds `id > 'c'` / `v = 1`.
    rows = read(driver, [{"skipped": False, "sql": "v = ?", "params": ["c"]}])
    assert [r["id"] for r in rows] == [3]


# @verifies GEN-15
def test_a_skipped_fragment_is_dropped_from_text_and_binding(driver):
    # The skipped fragment's param is never bound (else the bind count would not match the `?`s).
    rows = read(
        driver,
        [
            {"skipped": True, "sql": "v = ?", "params": [None]},
            {"skipped": False, "sql": "v <> ?", "params": ["b"]},
        ],
    )
    assert [r["id"] for r in rows] == [3]


# @verifies GEN-15
def test_every_fragment_skipped_runs_the_statement_as_compiled(driver):
    # No survivor ⇒ the emitted statement is untouched: its OWN bounded WHERE + page tail still apply.
    rows = read(driver, [{"skipped": True, "sql": "v = ?", "params": [None]}])
    assert [r["id"] for r in rows] == [2, 3]


# #207 — the leaf hands the central seam ONE StatementIntent, derived from the statement's RUN MODE, and
# ``ExecutionContext.connection_for`` resolves the CONNECTION from it (``resolve_pool``: write ⇒ the
# writer pool). The branch that selects the SEAM is a DIFFERENT question: a RETURNING write runs on the
# ROW seam (``seam_execute``) and is still a write. Deriving the intent from the branch — which is what
# this transport did — sent ``INSERT … RETURNING`` to the READ REPLICA.
#
# The conformance/livedb setups run reader === writer (every intent returns the same pool), which is why
# no cross-language leg saw this; the gate therefore SPLITS the pair and records which pool served each
# statement. The python leg of the five.


class _RecordingPool(ConnectionPool):
    """A pool that records its label on every acquire and hands out ONE shared raw connection, so a test
    can assert WHICH pool (reader vs writer) ``resolve_pool`` selected for a leaf's statement while the
    SQL really runs. The go/rust/TS/php legs use the same recording-pool instrument."""

    def __init__(self, label, conn, log):
        self._label = label
        self._conn = conn
        self._log = log

    def acquire(self):
        self._log.append(self._label)
        return self._conn

    def release(self, conn, destroy=False):
        pass


# @verifies RW-1-01, FR-036-01
def test_the_run_mode_not_the_seam_branch_picks_the_pool_sqlite():
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)")
    log: list = []
    routing = RoutingConfig(
        ConnectionRegistryBuilder().add("default", 
            ReaderWriterPools(_RecordingPool("reader", conn, log), _RecordingPool("writer", conn, log))
        ).build(),
    )
    ctx = ExecutionContext(None, MiddlewareChain(), routing=routing)

    def body():
        # A plain READ — the bounded payload that omits the control record entirely → the READER.
        execute_sql(**{"sql": "SELECT id FROM users", "params": []})
        assert log == ["reader"]

        # A RETURNING write → the WRITER, even though it runs on the ROW seam. This is the #207 case: with
        # the intent taken from the branch it landed on the reader above.
        def write(ports):
            leaf = write_returning_sql if "keys" in ports else write_sql
            return transaction(ctx, lambda: leaf(**ports), None, "sqlite")

        returning = write(
            {
                "sql": "INSERT INTO users (name) VALUES (?) RETURNING id",
                "params": ["A"],
                "keys": None,
            }
        )
        assert log == ["reader", "writer"]
        # …and the two decisions are INDEPENDENT, not accidentally aligned: it really did take the ROW seam.
        assert dicts(returning) == [{"id": 1}]

        # A NON-returning write → the WRITER too (the half that was already right stays right).
        summary = write(
            {
                "sql": "INSERT INTO users (name) VALUES (?)",
                "params": ["B"],
                "opts": None,
            }
        )
        assert log == ["reader", "writer"]
        assert summary == 1

    with_leaf_transport(ctx, "sqlite", body)


# @verifies TX-9-01, RW-3, FR-008-03
@pytest.mark.parametrize("returning,tail", [(False, ""), (True, " RETURNING id")])
def test_a_write_requires_a_transaction_of_its_own_context_sqlite(returning, tail):
    """Outside one it fails before any SQL is issued, whatever it returns."""

    def open_driver():
        conn = sqlite3.connect(":memory:", isolation_level=None)
        conn.execute("CREATE TABLE t (id INTEGER)")
        return SqliteDriver(conn)

    driver, other = open_driver(), open_driver()
    ctx, other_ctx = context_for_driver(driver), context_for_driver(other)
    statement = {"sql": "INSERT INTO t (id) VALUES (1)" + tail, "params": []}

    def write():
        return write_returning_sql(**statement, keys=None) if returning else write_sql(**statement)

    def bound(fn):
        return with_leaf_transport(ctx, "sqlite", fn)

    with pytest.raises(WriteOutsideTransactionError):
        bound(write)
    with pytest.raises(WriteOutsideTransactionError):
        transaction(other_ctx, lambda: bound(write), None, "sqlite")
    with pytest.raises(WriteInReadOnlyContextError):
        with_writer(lambda: bound(write))
    assert driver.conn.execute("SELECT count(*) FROM t").fetchone() == (0,)

    # The caller's own transaction on its `sqlite3` connection is one.
    driver.conn.execute("BEGIN")
    bound(write)
    driver.conn.execute("ROLLBACK")
    assert driver.conn.execute("SELECT count(*) FROM t").fetchone() == (0,)


# #215 — a covered-plane transaction is the runtime's ONE transaction: it acquires from the WRITER pool,
# PINS that connection for the whole body, issues its tx-control THROUGH the seam (so a registered
# middleware sees BEGIN/COMMIT), and the scope reads from the writer after it. Python gets all four from
# ``with_transaction`` because the CTX answers WHICH connection a transaction opens on
# (``ExecutionContext.begin_tx`` → ``routed_begin_tx``); go and rust each ran a private BEGIN/COMMIT
# beside the central one and lost some of them. The single-pool conformance/livedb setups cannot tell
# (reader IS writer there), so the gate SPLITS the pair — the python leg of the five.


# @verifies GEN-3-01, RW-1-01, RW-2-01, FR-008-01, FR-007-01
def test_a_covered_transaction_opens_on_the_writer_and_is_seam_visible_sqlite():
    from litedbmodel_runtime import with_middleware_scope, create_middleware, use
    from litedbmodel_runtime.exec_context import with_transaction
    from litedbmodel_runtime.middleware import active_sql_middlewares

    conn = sqlite3.connect(":memory:")
    # Autocommit: the runtime tx boundary issues BEGIN/COMMIT explicitly through the seam (the SAME
    # reason SqliteDriver.in_memory sets it).
    conn.isolation_level = None
    conn.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)")
    pools: list = []
    routing = RoutingConfig(
        ConnectionRegistryBuilder().add("default", 
            ReaderWriterPools(_RecordingPool("reader", conn, pools), _RecordingPool("writer", conn, pools))
        ).build(),
    )
    ctx = ExecutionContext(None, MiddlewareChain(active_sql_middlewares), routing=routing)
    seen: list = []

    def read():
        return execute_sql(**{"sql": "SELECT id FROM users", "params": []})

    def observe(_state, next_, sql, params):
        seen.append(sql)
        return next_(sql, params)

    def body():
        use(create_middleware(execute=observe))
        # Before any transaction: a plain read ⇒ the READER.
        read()

        def in_tx(_tx_ctx):
            # A READ inside the tx: its intent says READER, but the tx PIN wins — and it acquires NO
            # further connection, because the pinned one is not drawn from a pool per statement.
            read()
            return write_sql(
                **{
                    "sql": "INSERT INTO users (name) VALUES (?)",
                    "params": ["A"],
                    "opts": None,
                }
            )

        with_transaction(ctx, in_tx)
        # The scope used the writer: the SAME plain read now routes to the WRITER (read-your-writes).
        read()

    with_middleware_scope(lambda: with_leaf_transport(ctx, "sqlite", body))

    assert pools == ["reader", "writer"]
    assert seen == [
        "SELECT id FROM users",
        "BEGIN",
        "SELECT id FROM users",
        "INSERT INTO users (name) VALUES (?)",
        "COMMIT",
        "SELECT id FROM users",
    ]


# ── #217 named-DB: the statement's own connection reaches the router, or is LOUD ──────────────────
#
# The ``db`` field of the control record is the ONLY thing that decides WHICH registered connection
# serves the statement. A single-DB fixture cannot tell a honored connection name from a dropped one —
# which is exactly why the defect survived the single-DB conformance and livedb suites — so this gate
# registers TWO connections over TWO SEPARATE in-memory sqlite databases whose tables are DISJOINT:
# ``named_users`` exists ONLY in "B". A statement that lands on the wrong connection therefore does not
# return the wrong rows, it cannot see a table at all.
#
# The python leg of "the same behaviour in all five languages": the twin of the TS ``leaves.test.ts``
# #217 tests, the go ``TestExecuteSQL_NamedDBRoutesTheStatement``, the rust
# ``named_db_routes_the_statement`` and the php ``NamedDbRoutingTest``.


def _named_db_context():
    """The TWO-database routed ctx both named-DB consumers resolve against: DB "A" (the default
    connection) holds an UNRELATED table, DB "B" holds ``named_users``. Returns the ctx plus the log of
    WHICH connection each acquire drew from."""
    a = sqlite3.connect(":memory:")
    # `only_in_a` is also the PARENT page of the cross-DB relation gate below: its rows live on A, their
    # children only on B, so the two halves of one relation genuinely straddle two databases.
    a.execute("CREATE TABLE only_in_a (id INTEGER PRIMARY KEY)")
    a.executemany("INSERT INTO only_in_a VALUES (?)", [(1,), (2,)])
    b = sqlite3.connect(":memory:")
    b.execute("CREATE TABLE named_users (id INTEGER PRIMARY KEY, name TEXT)")
    b.executemany("INSERT INTO named_users VALUES (?, ?)", [(1, "Ada"), (2, "Bob")])
    # Autocommit, exactly as `SqliteDriver` sets it (driver.py:167-174): the RUNTIME tx boundary issues
    # BEGIN/COMMIT/ROLLBACK through the seam, so python's implicit transaction must be out of the way.
    a.isolation_level = None
    b.isolation_level = None
    log: list = []
    routing = RoutingConfig(
        ConnectionRegistryBuilder().add("default", single_pool_pair(_RecordingPool("A", a, log)))
        .add("B", single_pool_pair(_RecordingPool("B", b, log)))
        .build(),
    )
    return ExecutionContext(None, MiddlewareChain(), routing=routing), log


def _named_db_reader(ctx):
    """The leaf's `executeSQL` transport, bound to `ctx`, reading the table that exists ONLY in "B"."""

    def read(db):
        rows = with_leaf_transport(
            ctx,
            "sqlite",
            lambda: execute_sql(
                **{
                    "sql": "SELECT id, name FROM named_users ORDER BY id",
                    "params": [],
                    "opts": opts(db=db),
                }
            ),
        )
        return dicts(rows)

    return read


def _named_db_handler():
    ctx, log = _named_db_context()
    return _named_db_reader(ctx), log


# @verifies GEN-6, GEN-6-01
def test_named_db_routes_the_statement():
    read, log = _named_db_handler()
    # NAMED ⇒ B served it. The rows are unforgeable: `named_users` exists in NO other registered db.
    assert read("B") == [{"id": 1, "name": "Ada"}, {"id": 2, "name": "Bob"}]
    assert log == ["B"]
    # NEGATIVE CONTROL — the name DROPPED (``None``, which is exactly the pre-#217 lowering) sends the
    # SAME statement to the DEFAULT connection, where the table does not exist. Measured, not reasoned:
    # this is the failure a cross-DB relation produced before the emitter lowered the name.
    with pytest.raises(Exception) as ei:
        read(None)
    assert "named_users" in str(ei.value)
    assert log == ["B", "A"]
    # An UNREGISTERED name is LOUD, never a silent fall back to the default.
    with pytest.raises(ValueError, match="no connection registered under name 'ghost'"):
        read("ghost")


# @verifies GEN-6, REL-1, FR-037-02
def test_named_db_routes_the_relation_batch_sqlite(relation_through_leaves):
    """A CROSS-DB RELATION through the production path: the parent page reads from the DEFAULT connection
    and the batched child fetch names the TARGET model's database, so one relation's two statements land
    on DIFFERENT servers. The emitter bakes that name into the child fetch's ``db`` control field; here
    the leaf carries it to ``connection_for`` and the ONE ``ConnectionRegistry`` resolves it. The tables
    are DISJOINT, so a mis-routed half sees no table at all."""
    ctx, log = _named_db_context()
    parent_sql = "SELECT id FROM only_in_a ORDER BY id"
    child_sql = "SELECT id, name FROM named_users WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id"

    # NAMED ⇒ B served the child fetch; the nested row proves it (`named_users` is on NO other connection).
    grouped = relation_through_leaves(ctx, "sqlite", parent_sql, child_sql, "id", "id", "kids", "B")
    assert [k["name"] for k in grouped[0]["kids"]] == ["Ada"]
    assert log == ["A", "B"]  # parent read on the default connection, child fetch on the named one
    # NEGATIVE CONTROL — the SAME relation with the child fetch's name DROPPED (``None``, exactly the
    # pre-#217 lowering) sends it to the DEFAULT connection, where `named_users` does not exist.
    with pytest.raises(Exception) as ei:
        relation_through_leaves(ctx, "sqlite", parent_sql, child_sql, "id", "id", "kids", None)
    assert "named_users" in str(ei.value)
    # An UNREGISTERED name is LOUD, never a silent fall back to the parent's database.
    with pytest.raises(ValueError, match="no connection registered under name 'ghost'"):
        relation_through_leaves(ctx, "sqlite", parent_sql, child_sql, "id", "id", "kids", "ghost")


# @verifies GEN-6, GEN-6-1
def test_named_db_on_a_non_routed_context_is_loud():
    # A named statement on a single-driver ctx has no registry to resolve the name against, so it must be
    # LOUD. Running it on the primary driver anyway is the silent wrong-database execution named-DB
    # lowering exists to prevent — and a single-DB deployment is exactly where it would go unnoticed.
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)")
    ports = lambda db: {  # noqa: E731 — one expression, read twice
        "sql": "SELECT id FROM t",
        "params": [],
        "opts": opts(db=db),
    }

    def body():
        with pytest.raises(ValueError, match="a statement names connection 'analytics'"):
            execute_sql(**ports("analytics"))
        # The DEFAULT connection is the single-driver case itself and still runs.
        assert dicts(execute_sql(**ports(None))) == []

    with_leaf_transport(SqliteDriver(conn), "sqlite", body)


# ── #217 R1/R2 — inside a transaction the named db must AGREE, or be LOUD ──────────────────────────


# @verifies GEN-6, GEN-6-1
def test_inside_a_transaction_a_statement_runs_on_its_own_database():
    """One of the transaction's database runs in it, one of another database outside it, and a name nothing is registered
    under is refused. The python leg; twins in go / rust / php."""
    ctx, log = _named_db_context()

    # A transaction on the DEFAULT connection (the ctx names none).
    def default_body(tx_ctx):
        read = _named_db_reader(tx_ctx)
        assert len(read("B")) == 2
        with pytest.raises(ValueError, match="under name 'ghost'"):
            read("ghost")
        return commit(None)

    with_transaction_decided(ctx, default_body)

    # A transaction on "B": the statement naming "B" runs on the pin — the rows are unforgeable (`named_users` exists in
    # NO other registered db) — and one of the default database, named or not, on that, which has no such table.
    def named_body(tx_ctx):
        read = _named_db_reader(tx_ctx)
        assert read("B") == [{"id": 1, "name": "Ada"}, {"id": 2, "name": "Bob"}]
        for db in (None, "default"):
            with pytest.raises(sqlite3.OperationalError, match="no such table"):
                read(db)
        return commit(None)

    with_transaction_decided(ctx.with_connection_name("B"), named_body)
    # The request has one connection of each database: that of a transaction, then of the statements outside another.
    assert log == ["A", "B"], log


# @verifies GEN-6
def test_named_db_on_a_non_routed_context_is_loud_inside_a_transaction_too():
    """A NON-ROUTED ctx rejects a named statement IDENTICALLY inside a transaction and outside it. The
    guard used to sit BEFORE the pin on the TS/php planes and AFTER it here, so "a named statement in a
    non-routed tx" threw in two languages and ran silently in three."""
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)")
    ctx = as_context(SqliteDriver(conn))
    ports = lambda db: {  # noqa: E731 — one expression, read twice
        "sql": "SELECT id FROM t",
        "params": [],
        "opts": opts(db=db),
    }
    with pytest.raises(ValueError, match="names connection 'analytics'"):
        with_leaf_transport(ctx, "sqlite", lambda: execute_sql(**ports("analytics")))

    def body(tx_ctx):
        with pytest.raises(ValueError, match="names connection 'analytics'"):
            with_leaf_transport(tx_ctx, "sqlite", lambda: execute_sql(**ports("analytics")))
        # …and the ordinary unnamed statement still runs on the pin.
        assert dicts(with_leaf_transport(tx_ctx, "sqlite", lambda: execute_sql(**ports(None)))) == []
        return commit(None)

    with_transaction_decided(ctx, body)


# @verifies GEN-6
def test_named_db_agreement_survives_the_read_only_derivation():
    """#217 (2nd remand) — the READ-ONLY DERIVATION of a tx-scoped ctx must carry the transaction's
    connection NAME.

    Such a derivation keeps the PIN, so dropping the name leaves a ctx that still resolves the
    transaction's connection while claiming to be on another database: a statement naming the tx's OWN
    database gets a FALSE LOUD, and one naming the other database RUNS on the pinned connection. php was
    the language that dropped it; python carries it in ``with_read_only`` — this pins that, because the R1
    gates only used the ctx the tx boundary hands the body DIRECTLY. Driven through the central seam, which
    is where ``connection_for`` is called."""
    ctx, log = _named_db_context()
    sql = "SELECT id, name FROM named_users ORDER BY id"

    def body(tx_ctx):
        for what, c in [("the tx ctx itself", tx_ctx), ("with_read_only()", tx_ctx.with_read_only())]:
            # NO FALSE LOUD: the tx's OWN database still runs on the pinned connection — the rows are
            # unforgeable (`named_users` exists in NO other registered db) — and so does an UNNAMED one.
            assert len(seam_execute(c, sql, [], StatementIntent(False, "B"))) == 2, what
            assert len(seam_execute(c, sql, [], StatementIntent(False, None))) == 2, what
            # …and a DIFFERENT database is still LOUD (it would otherwise run on B's pinned conn).
            with pytest.raises(ValueError, match="transaction opened on 'B'"):
                seam_execute(c, sql, [], StatementIntent(False, "default"))
        return commit(None)

    with_transaction_decided(ctx.with_connection_name("B"), body)
    # ONE checkout for the whole transaction, on B (the pool records every acquire): the derivation did not
    # turn an in-body statement into a second connection, and nothing was taken from the default.
    assert log == ["B"], "ONE checkout for the whole tx, on B, got %r" % log
