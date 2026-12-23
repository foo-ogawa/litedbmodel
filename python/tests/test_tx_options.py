"""Phase B (#84, python) — UNIT tests for the tx-completeness contract (no live DB).

Mirrors the rust ``tx_options.rs`` #[cfg(test)] + go ``TestBeginStatements`` etc.: the option
defaults, the per-dialect isolation SQL (+ the SQLite hard-error), the retryable-error classifier
(by the driver's error number, through a mapped ``SqlFailure`` too, never by the message), and the write=tx
guard order.
"""

from __future__ import annotations

import pytest

from litedbmodel_runtime.errors import (
    SqlFailure,
    WriteInReadOnlyContextError,
    WriteOutsideTransactionError,
    map_sqlite_error,
    sql_failure_of,
)
from litedbmodel_runtime.tx_options import (
    IsolationLevel,
    TransactionOptions,
    begin_statements,
    is_retryable_tx_error,
    isolation_prelude,
    retryable_by_typed_code,
)


# ── Defaults ───────────────────────────────────────────────────────────────────


def test_defaults_match_the_phase_b_contract():
    o = TransactionOptions()
    assert o.retry_on_error is True
    assert o.retry_limit == 3
    assert o.retry_duration == 200
    assert o.rollback_only is False
    assert o.isolation is None


# ── Per-dialect isolation SQL ──────────────────────────────────────────────────


def test_begin_statements_per_dialect():
    assert begin_statements("postgres", None) == ["BEGIN"]
    assert begin_statements("postgres", IsolationLevel.SERIALIZABLE) == ["BEGIN ISOLATION LEVEL SERIALIZABLE"]
    assert begin_statements("mysql", IsolationLevel.REPEATABLE_READ) == [
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ",
        "BEGIN",
    ]
    assert begin_statements("mysql", None) == ["BEGIN"]


def test_sqlite_isolation_is_a_hard_error():
    with pytest.raises(ValueError):
        begin_statements("sqlite", IsolationLevel.SERIALIZABLE)
    # …but a bare BEGIN with no isolation is fine (the Phase A path).
    assert begin_statements("sqlite", None) == ["BEGIN"]


def test_isolation_prelude_split():
    # PG: the SET runs AFTER BEGIN (first in-tx statement).
    assert isolation_prelude("postgres", IsolationLevel.SERIALIZABLE) == ([], ["SET TRANSACTION ISOLATION LEVEL SERIALIZABLE"])
    # MySQL: the SET runs BEFORE BEGIN (it scopes the next tx).
    assert isolation_prelude("mysql", IsolationLevel.REPEATABLE_READ) == (["SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"], [])
    # No isolation ⇒ both empty for every dialect.
    assert isolation_prelude("postgres", None) == ([], [])
    assert isolation_prelude("mysql", None) == ([], [])
    with pytest.raises(ValueError):
        isolation_prelude("sqlite", IsolationLevel.READ_COMMITTED)


def test_unknown_dialect_fails_closed():
    with pytest.raises(ValueError):
        begin_statements("oracle", IsolationLevel.SERIALIZABLE)


# ── Retryable classification — TYPED codes are load-bearing ────────────────────


class _FakePgError(Exception):
    """A psycopg-shaped error: carries a 5-char ``sqlstate`` (the TYPED PG classifier reads this)."""

    def __init__(self, sqlstate, message="pg error"):
        super().__init__(message)
        self.sqlstate = sqlstate


class _FakeMysqlError(Exception):
    """A PyMySQL-shaped error: ``args[0]`` is the numeric errno (the TYPED MySQL classifier reads this)."""

    def __init__(self, errno, message="mysql error"):
        super().__init__(errno, message)


def test_typed_pg_sqlstate_classifies_retryable():
    assert is_retryable_tx_error(_FakePgError("40001"))  # serialization_failure
    assert is_retryable_tx_error(_FakePgError("40P01"))  # deadlock_detected
    # A data conflict (unique) is NOT retryable.
    assert not is_retryable_tx_error(_FakePgError("23505"))


def test_typed_mysql_errno_classifies_retryable():
    assert is_retryable_tx_error(_FakeMysqlError(1213))  # ER_LOCK_DEADLOCK
    assert is_retryable_tx_error(_FakeMysqlError(1205))  # ER_LOCK_WAIT_TIMEOUT
    assert not is_retryable_tx_error(_FakeMysqlError(1062))  # ER_DUP_ENTRY — not retryable


def test_connection_error_is_retryable():
    assert is_retryable_tx_error(RuntimeError("server closed the connection unexpectedly"))
    assert is_retryable_tx_error(RuntimeError("Lost connection to MySQL server during query"))


def test_non_retryable_unrelated_error():
    assert not is_retryable_tx_error(RuntimeError("some unrelated driver error"))


def test_the_number_is_read_through_a_mapped_failure():
    mapped_pg = map_sqlite_error(_FakePgError("40001", "could not serialize access"))
    mapped_my = map_sqlite_error(_FakeMysqlError(1213, "Deadlock found when trying to get lock"))
    assert isinstance(mapped_pg, SqlFailure) and mapped_pg.kind == "retryable"
    assert isinstance(mapped_my, SqlFailure) and mapped_my.kind == "retryable"
    assert retryable_by_typed_code(mapped_pg) and is_retryable_tx_error(mapped_pg)
    assert retryable_by_typed_code(mapped_my) and is_retryable_tx_error(mapped_my)
    assert not is_retryable_tx_error(map_sqlite_error(_FakePgError("23505", "duplicate key value")))


# @verifies FR-405
def test_the_message_does_not_classify():
    """A message quotes the caller's values, so it is no evidence of a deadlock or a lost connection."""
    assert not is_retryable_tx_error(RuntimeError("ERROR: could not serialize access due to concurrent update"))
    for value in ("1213", "1205", "40001", "40P01", "Deadlock found", "Lost connection to", "EPIPE"):
        dup_my = _FakeMysqlError(1062, f"Duplicate entry '{value}' for key 't.PRIMARY'")
        dup_pg = _FakePgError("23505", f"DETAIL:  Key (k)=({value}) already exists.")
        for dup in (dup_my, dup_pg):
            assert not is_retryable_tx_error(dup), value
            assert not is_retryable_tx_error(map_sqlite_error(dup)), value


# ── A write that is not run ────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "error, kind, message",
    [
        (
            WriteOutsideTransactionError,
            "write_outside_transaction",
            "requires a transaction: call it inside transaction(), or start a transaction on your connection first",
        ),
        (WriteInReadOnlyContextError, "write_in_read_only_context", "is not allowed in a read-only context"),
    ],
)
def test_a_refused_write_is_a_sql_failure_of_its_own_kind(error, kind, message):
    assert str(error()) == f"A write {message}"
    assert str(error("INSERT", "users")) == f'Write operation "INSERT" on users {message}'
    refused = error("INSERT", "users")
    assert (refused.operation, refused.model, refused.kind) == ("INSERT", "users", kind)
    failure = sql_failure_of(refused)
    assert (failure.kind, failure.constraint, failure.cause, str(failure)) == (kind, None, refused, str(refused))
    assert not is_retryable_tx_error(refused) and not is_retryable_tx_error(failure)
