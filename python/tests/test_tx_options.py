"""Phase B (#84, python) — UNIT tests for the tx-completeness contract (no live DB).

Mirrors the rust ``tx_options.rs`` #[cfg(test)] + go ``TestBeginStatements`` etc.: the option
defaults, the per-dialect isolation SQL (+ the SQLite hard-error), the retryable-error classifier
(with the TYPED-code path proven load-bearing via a synthetic psycopg/PyMySQL-shaped error reachable
through a mapped ``SqlFailure`` — the go #83 audit lesson), and the write=tx guard order.
"""

from __future__ import annotations

import pytest

from litedbmodel_runtime.errors import SqlFailure, map_sqlite_error
from litedbmodel_runtime.tx_options import (
    IsolationLevel,
    TransactionOptions,
    WriteInReadOnlyContextError,
    WriteOutsideTransactionError,
    check_write_allowed,
    is_retryable_tx_error,
    isolation_prelude,
    is_connection_error,
)


# ── Defaults ───────────────────────────────────────────────────────────────────


# @verifies TX-10
def test_defaults_match_the_phase_b_contract():
    o = TransactionOptions()
    assert o.retry_on_error is True
    assert o.retry_limit == 3
    assert o.retry_duration == 200
    assert o.rollback_only is False
    assert o.isolation is None


# ── Per-dialect isolation SQL ──────────────────────────────────────────────────


# @verifies TX-10-1
def test_sqlite_isolation_is_a_hard_error():
    with pytest.raises(ValueError):
        isolation_prelude("sqlite", IsolationLevel.SERIALIZABLE)
    # …but none asked for is fine.
    assert isolation_prelude("sqlite", None) == ([], [])


# @verifies TX-10-1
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


# @verifies TX-10-1
def test_unknown_dialect_fails_closed():
    with pytest.raises(ValueError):
        isolation_prelude("oracle", IsolationLevel.SERIALIZABLE)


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


# @verifies TX-14, TX-1
def test_typed_pg_sqlstate_classifies_retryable():
    assert is_retryable_tx_error(_FakePgError("40001"))  # serialization_failure
    assert is_retryable_tx_error(_FakePgError("40P01"))  # deadlock_detected
    # A data conflict (unique) is NOT retryable.
    assert not is_retryable_tx_error(_FakePgError("23505"))


# @verifies TX-14, TX-1
def test_typed_mysql_errno_classifies_retryable():
    assert is_retryable_tx_error(_FakeMysqlError(1213))  # ER_LOCK_DEADLOCK
    assert is_retryable_tx_error(_FakeMysqlError(1205))  # ER_LOCK_WAIT_TIMEOUT
    assert not is_retryable_tx_error(_FakeMysqlError(1062))  # ER_DUP_ENTRY — not retryable


# @verifies TX-14, TX-1
def test_connection_error_is_retryable():
    assert is_retryable_tx_error(RuntimeError("server closed the connection unexpectedly"))
    assert is_retryable_tx_error(RuntimeError("Lost connection to MySQL server during query"))


# @verifies TX-14
def test_non_retryable_unrelated_error():
    assert not is_retryable_tx_error(RuntimeError("some unrelated driver error"))


# @verifies TX-14
def test_mapped_sqlfailure_is_decided_by_the_number_of_its_driver_error():
    """A live psycopg/PyMySQL error mapped into a ``SqlFailure`` at COMMIT time is decided by the number
    of the concrete error it retains (``.wrapped`` / ``__cause__``); the text of a numbered failure is not
    read, so a 1062 / 23505 that reads like a deadlock is not retried."""
    mapped_pg = map_sqlite_error(_FakePgError("40001", "could not serialize access (SQLSTATE 40001)"))
    mapped_my = map_sqlite_error(_FakeMysqlError(1213, "Deadlock found when trying to get lock"))
    assert isinstance(mapped_pg, SqlFailure) and mapped_pg.wrapped is not None
    assert isinstance(mapped_my, SqlFailure) and mapped_my.wrapped is not None
    assert is_retryable_tx_error(mapped_pg)
    assert is_retryable_tx_error(mapped_my)
    mapped_dup = map_sqlite_error(_FakePgError("23505", "duplicate key value violates unique constraint (deadlock detected)"))
    assert not is_retryable_tx_error(mapped_dup)
    dup = map_sqlite_error(_FakeMysqlError(1062, "Duplicate entry 'Deadlock found 1213' for key 'users.email'"))
    assert not is_retryable_tx_error(dup)
    assert not is_connection_error(_FakeMysqlError(1062, "Duplicate entry 'Lost connection to' for key 'users.email'"))
    assert is_connection_error(_FakeMysqlError(2013, "Lost connection to MySQL server during query"))
    assert is_connection_error(_FakeMysqlError(4031, "The client was disconnected by the server because of inactivity."))


# @verifies TX-14
def test_map_sqlite_error_kinds_live_db_failures_by_number():
    cases = [
        (_FakePgError("23505", "duplicate key value violates unique constraint"), "constraint_violation", "fail"),
        (_FakePgError("23503", "violates foreign key constraint"), "foreign_key_violation", "fail"),
        (_FakePgError("40P01", "deadlock detected"), "retryable", "retry"),
        (_FakePgError("42P01", "relation does not exist"), "driver_error", "fail"),
        (_FakeMysqlError(1062, "Duplicate entry '1' for key 'PRIMARY'"), "constraint_violation", "fail"),
        (_FakeMysqlError(1452, "Cannot add or update a child row"), "foreign_key_violation", "fail"),
        (_FakeMysqlError(1213, "Deadlock found"), "retryable", "retry"),
    ]
    for error, kind, policy in cases:
        f = map_sqlite_error(error)
        assert (f.kind, f.policy) == (kind, policy), error
        assert str(f) == str(error)


# @verifies TX-14
def test_string_fallback_alone_catches_typeerased_error():
    """A type-ERASED failure (no ``.sqlstate`` / ``.args[0]`` — e.g. a re-constructed plain error whose
    only signal is the driver text) is still caught by the string fallback."""
    e = RuntimeError("ERROR: could not serialize access due to concurrent update")
    assert is_retryable_tx_error(e)


# @verifies TX-14
def test_a_failure_without_a_number_is_not_retried_for_the_digits_in_its_text():
    """A failure without a number is decided by the phrasing of its text, never by the digits in it."""
    for message in (
        "Duplicate entry '1213' for key 'users.code'",
        "Duplicate entry '1205' for key 'users.code'",
        "value 40001 is out of range",
        "no row with code 40P01",
    ):
        assert not is_retryable_tx_error(RuntimeError(message)), message


# ── write=tx guard order ───────────────────────────────────────────────────────


# @verifies TX-9-01, RW-3
def test_guard_order_read_only_first():
    # Read-only is rejected FIRST (more specific), even with no active tx.
    with pytest.raises(WriteInReadOnlyContextError):
        check_write_allowed("INSERT", "users", in_transaction=False, read_only=True)
    # No active tx (not read-only) → outside-transaction.
    with pytest.raises(WriteOutsideTransactionError):
        check_write_allowed("INSERT", "users", in_transaction=False, read_only=False)
    # Inside a tx (not read-only) → allowed (no raise).
    check_write_allowed("INSERT", "users", in_transaction=True, read_only=False)


# @verifies TX-9, RW-3
def test_guard_errors_carry_kind():
    assert WriteOutsideTransactionError("INSERT", "users").kind == "write_outside_transaction"
    assert WriteInReadOnlyContextError("INSERT", "users").kind == "write_in_read_only_context"
