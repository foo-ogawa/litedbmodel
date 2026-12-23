"""litedbmodel v2 SCP — Error Mapping (Python port of ``src/scp/errors.ts``, spec §11 item 5).

Maps a driver error (``sqlite3`` / psycopg / PyMySQL) to a structured :class:`SqlFailure` with a stable
`kind` + the bc Execution-Plan Policy Kind the runtime honors (fail / retry / continue), read from the
driver's error NUMBER — PostgreSQL's SQLSTATE, MySQL's errno, SQLite's extended result code — never from
its message, which quotes the caller's values.

The mapping is closed and explicit (no silent catch-all that hides a driver error): an
unrecognized error maps to ``kind='driver_error'`` / ``policy='fail'`` — loud, and carrying the
original code + message. Only the stdlib ``sqlite3`` of Python <3.11, whose exceptions carry no code, is
read from its constraint message ("UNIQUE constraint failed: t.c"), which names columns and no value.
"""

from __future__ import annotations

import sqlite3
import sys
from typing import Dict, Iterator, Optional, Tuple, Union

# The SCP failure kinds and their honored bc Policy Kind.
_KIND_POLICY = {
    "constraint_violation": "fail",
    "foreign_key_violation": "fail",
    "retryable": "retry",
    "driver_error": "fail",
}


class SqlFailure(Exception):
    """A mapped SCP failure: SCP `kind`, honored bc Policy Kind, the SQLite code, a message.

    ``constraint`` names the violated constraint's sort — ``unique`` (a primary key included),
    ``foreign_key``, ``not_null`` or ``check`` — and is ``None`` for every other failure.

    ``wrapped`` retains the ORIGINAL concrete driver error (a live psycopg / PyMySQL error) when this
    failure maps a live-DB driver error (Phase B / #84). :func:`map_sqlite_error` flattens the driver
    error's TEXT into the message, but a text string is opaque to a TYPED classifier — so
    :func:`litedbmodel_runtime.tx_options.is_retryable_tx_error`'s SQLSTATE/errno extraction (the
    robust, driver-version-independent classifier) would be DEAD CODE unless the concrete error stays
    reachable. ``wrapped`` (the go ``SqlFailure.Unwrap()`` analogue) re-exposes it so the classifier
    traverses to ``err.sqlstate`` / ``err.args[0]`` even at COMMIT time (where a PG 40001 write-skew /
    MySQL 1213 deadlock surfaces). ``None`` for a synthetically-constructed failure or an in-proc
    SQLite error (which carries its own typed path via ``sqlite_code``). This attribute never touches
    the byte-identical conformance surface (the corpus compares the encoded result, never the error
    object). ``__cause__`` is set to the same driver error (``raise … from``-style) as a second
    traversal path.
    """

    def __init__(
        self,
        kind: str,
        policy: str,
        sqlite_code: Optional[str],
        message: str,
        wrapped: Optional[BaseException] = None,
        constraint: Optional[str] = None,
    ) -> None:
        super().__init__(message)
        self.kind = kind
        self.policy = policy
        self.sqlite_code = sqlite_code
        self.wrapped = wrapped
        self.constraint = constraint
        if wrapped is not None:
            # Expose the concrete driver error through the standard exception-chain attribute too, so a
            # traversal that only follows __cause__ still reaches the typed SQLSTATE/errno.
            self.__cause__ = wrapped

    @property
    def cause(self) -> Optional[BaseException]:
        """The driver's own error."""
        return self.wrapped


# @implements FR-404
class RowCountError(Exception):
    """A statement whose declaration fixes its row count returned another number of rows."""


class LimitExceededError(Exception):
    """The SHARED cross-language runaway-prevention error (Phase E-2, epic #74; Python port of the TS
    ``LimitExceededError`` reference in ``src/scp/errors.ts``, #99).

    Raised by the leaf transport's post-fetch guard (:func:`check_find_hard_limit`) when a read
    (``context='find'``) or a ``hasMany`` relation batch (``context='relation'``) returns MORE rows than
    the cap BAKED onto the portable artifact and carried in the leaf payload's guard record, so an
    accidental missing-WHERE / N+1 pattern fails LOUD instead of loading an unbounded result. NOT a
    :class:`SqlFailure` (a runaway guard is a litedbmodel-level policy error, carrying no ``SQLITE_*``
    code — so the ``SQLITE_*``-keyed driver-error mapping (:func:`map_sqlite_error`) propagates it
    unchanged). Byte-for-byte with the TS reference:

      - fields: ``limit`` (the cap), ``count`` (rows fetched), ``context`` (``'find'`` | ``'relation'``),
        ``model`` (the read / relation-TARGET-TABLE), ``relation`` (the relation NAME, relation context);
      - message: ``Query limit exceeded: <where> returned <count-phrase> records, but limit is <limit>.
        This usually indicates a missing WHERE clause or an N+1 query pattern. Set a higher limit or use
        pagination.`` — ``find`` reports ``more than <limit>`` (the N+1 fetch only KNOWS the total
        exceeds the cap); ``relation`` reports the EXACT ``<count>`` (the batch is fetched in full).

    The ``.name`` attribute mirrors the JS ``Error.name`` (``'LimitExceededError'``) so the conformance
    runner asserts the same ``expectedError`` shape across every language port (#100-103).
    """

    def __init__(
        self,
        limit: int,
        count: int,
        context: str,
        model: Optional[str] = None,
        relation: Optional[str] = None,
    ) -> None:
        where = (
            f"find() on {model if model is not None else 'unknown'}"
            if context == "find"
            else f"relation '{relation if relation is not None else 'unknown'}' on "
            f"{model if model is not None else 'unknown'}"
        )
        count_phrase = f"more than {limit}" if context == "find" else f"{count}"
        super().__init__(
            f"Query limit exceeded: {where} returned {count_phrase} records, "
            f"but limit is {limit}. This usually indicates a missing WHERE clause or "
            f"an N+1 query pattern. Set a higher limit or use pagination."
        )
        self.name = "LimitExceededError"
        self.limit = limit
        self.count = count
        self.context = context
        self.model = model
        self.relation = relation

    @classmethod
    def check(
        cls,
        limit: int,
        count: int,
        context: str,
        model: Optional[str] = None,
        relation: Optional[str] = None,
    ) -> None:
        """The SHARED post-fetch runaway check (SSoT) — the ONE ``count > limit ⇒ raise`` primitive
        both the FIND-context guard (:func:`check_find_hard_limit`) and the RELATION-context guard
        (the ``guard`` control field the emitter bakes) call, so no path re-implements the
        comparison or the error assembly (Python port of the rust ``LimitExceededError::check`` /
        go ``CheckLimit`` SSoT). ``None`` (returns) when within the cap; raises otherwise."""
        if count > limit:
            raise cls(limit, count, context, model, relation)


class TransactionClosedError(Exception):
    """A statement was issued on a transaction's connection AFTER the transaction settled (Python
    counterpart of the TS ``TransactionClosedError``, #330 defect 3). The connection has already been
    returned to the pool (or destroyed), so running the statement would hit a connection that now belongs
    to another caller. Typically a statement started inside the transaction body (e.g. on a thread) that
    was not awaited/joined before the body returned.

    ``.name`` mirrors the JS ``Error.name`` like :class:`LimitExceededError`.
    """

    def __init__(self, unfinished: bool = False) -> None:
        # ``unfinished``: a query started inside the transaction had not finished when the body settled
        # (the transaction was rolled back); otherwise a query arrived after the body settled.
        lead = (
            "A query started inside the transaction had not finished when the transaction function settled."
            if unfinished
            else "Query issued after the transaction function settled."
        )
        super().__init__(f"{lead} Await every query started inside DBModel.transaction() before returning.")
        self.name = "TransactionClosedError"


class TransactionRolledBackError(Exception):
    """The database rolled the transaction back when a statement in it failed, and the body went on: raised for
    the next statement, or in place of the body's value. ``__cause__`` is the failure of that statement.

    ``kind`` is ``retryable`` when that failure is (a deadlock), so ``transaction()`` runs the body again as it
    does for the failure itself; otherwise ``transaction_rolled_back``."""

    def __init__(self, failure: BaseException, savepoint: bool = False) -> None:
        # ``savepoint``: the statement's failure would have left the transaction open after a savepoint.
        super().__init__(
            "The transaction was rolled back: a statement in it failed, and nothing was saved. "
            f"Let that error leave the transaction{', or run the statement in a savepoint' if savepoint else ''}."
        )
        self.name = "TransactionRolledBackError"
        self.__cause__ = failure
        self.kind = "retryable" if _driver_code(failure)[1] == _RETRYABLE else "transaction_rolled_back"


class _WriteRefusedError(Exception):
    """A write that is not run: no SQL is sent, no connection is taken, and no middleware sees it."""

    kind: str

    def __init__(self, reason: str, operation: Optional[str], model: Optional[str]) -> None:
        self.operation = operation
        self.model = model
        what = "A write" if operation is None else f'Write operation "{operation}"'
        super().__init__(f"{what}{'' if model is None else f' on {model}'} {reason}")


class WriteOutsideTransactionError(_WriteRefusedError):
    """A write with no transaction open on the connection it would run on."""

    kind = "write_outside_transaction"

    def __init__(self, operation: Optional[str] = None, model: Optional[str] = None) -> None:
        super().__init__(
            "requires a transaction: call it inside transaction(), or start a transaction on your connection first",
            operation,
            model,
        )


class WriteInReadOnlyContextError(_WriteRefusedError):
    """A write in a read-only scope, such as ``with_writer()``."""

    kind = "write_in_read_only_context"

    def __init__(self, operation: Optional[str] = None, model: Optional[str] = None) -> None:
        super().__init__("is not allowed in a read-only context", operation, model)


def check_find_hard_limit(limit: int, count: int, model: Optional[str] = None) -> None:
    """The FIND-context runaway guard (Python port of the rust ``check_find_hard_limit`` / go
    ``CheckFindHardLimit``). The compile injects ``LIMIT hardLimit + 1``, so a fetched ``count`` of
    ``hardLimit + 1`` means the TRUE total exceeds the cap ⇒ the read fails LOUD (``context='find'``)
    instead of loading an unbounded set. A thin find-context adapter over :meth:`LimitExceededError.check`
    (the relation guard calls that core directly with its own ``'relation'`` context). ``None`` (returns)
    when within the cap; raises :class:`LimitExceededError` otherwise. The 19 native ops bake explicit
    LIMITs so this is not wired into them (same as rust/go) — it is the available guard primitive."""
    LimitExceededError.check(limit, count, "find", model, None)


# ── The driver's error number ──────────────────────────────────────────────────


def iter_error_chain(error: BaseException, implicit: bool = True) -> Iterator[BaseException]:
    """Yield ``error`` then every wrapped/caused error reachable via ``.wrapped`` / ``__cause__`` — and, with
    ``implicit``, ``__context__`` (the error being handled when it was raised) — so a classifier reaches the
    driver's error under a :class:`SqlFailure` or a generated module's ``BehaviorError``. Bounded +
    cycle-guarded."""
    seen = set()
    cur: Optional[BaseException] = error
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        yield cur
        nxt = getattr(cur, "wrapped", None) or cur.__cause__ or (cur.__context__ if implicit else None)
        cur = nxt if isinstance(nxt, BaseException) else None


def error_number(err: BaseException) -> Union[int, str, None]:
    """The number the database gave ``err``: a PyMySQL error's errno (``args[0]``, an int in MySQL's range) or
    a psycopg error's SQLSTATE (``sqlstate``, a 5-char string), else ``None``. The errno first: a PyMySQL
    error has a ``sqlstate`` too, which tells less apart (``23000`` is every constraint)."""
    first = err.args[0] if err.args else None
    if isinstance(first, int) and not isinstance(first, bool) and 1000 <= first <= 65535:
        return first
    state = getattr(err, "sqlstate", None)
    return state if isinstance(state, str) and len(state) == 5 else None


# (kind, constraint) by the driver's number.
_UNIQUE = ("constraint_violation", "unique")
_FOREIGN_KEY = ("foreign_key_violation", "foreign_key")
_NOT_NULL = ("constraint_violation", "not_null")
_CHECK = ("constraint_violation", "check")
_OTHER_CONSTRAINT = ("constraint_violation", None)
_RETRYABLE = ("retryable", None)

_BY_NUMBER: Dict[object, Tuple[str, Optional[str]]] = {
    # PostgreSQL SQLSTATE
    "23505": _UNIQUE,
    "23503": _FOREIGN_KEY,
    "23001": _FOREIGN_KEY,  # restrict_violation: ON DELETE / UPDATE RESTRICT
    "23502": _NOT_NULL,
    "23514": _CHECK,
    "23P01": _OTHER_CONSTRAINT,  # exclusion_violation
    "23000": _OTHER_CONSTRAINT,
    "40001": _RETRYABLE,  # serialization_failure
    "40P01": _RETRYABLE,  # deadlock_detected
    # MySQL errno
    1062: _UNIQUE,  # ER_DUP_ENTRY
    1022: _UNIQUE,  # ER_DUP_KEY
    1169: _UNIQUE,  # ER_DUP_UNIQUE
    1586: _UNIQUE,  # ER_DUP_ENTRY_WITH_KEY_NAME
    1451: _FOREIGN_KEY,  # ER_ROW_IS_REFERENCED_2
    1452: _FOREIGN_KEY,  # ER_NO_REFERENCED_ROW_2
    1216: _FOREIGN_KEY,  # ER_NO_REFERENCED_ROW
    1217: _FOREIGN_KEY,  # ER_ROW_IS_REFERENCED
    1048: _NOT_NULL,  # ER_BAD_NULL_ERROR
    1364: _NOT_NULL,  # ER_NO_DEFAULT_FOR_FIELD: the column was given no value and has no default
    3819: _CHECK,  # ER_CHECK_CONSTRAINT_VIOLATED
    4025: _CHECK,  # MariaDB ER_CONSTRAINT_FAILED
    1213: _RETRYABLE,  # ER_LOCK_DEADLOCK
    1205: _RETRYABLE,  # ER_LOCK_WAIT_TIMEOUT
}
_BY_SQLITE_CODE = {
    "SQLITE_CONSTRAINT_UNIQUE": _UNIQUE,
    "SQLITE_CONSTRAINT_PRIMARYKEY": _UNIQUE,
    "SQLITE_CONSTRAINT_FOREIGNKEY": _FOREIGN_KEY,
    "SQLITE_CONSTRAINT_NOTNULL": _NOT_NULL,
    "SQLITE_CONSTRAINT_CHECK": _CHECK,
    "SQLITE_BUSY": _RETRYABLE,
    "SQLITE_LOCKED": _RETRYABLE,
}


def _sqlite_code(e: sqlite3.Error) -> Optional[str]:
    """The ``SQLITE_*`` code of a stdlib sqlite3 exception."""
    name = getattr(e, "sqlite_errorname", None)  # Python 3.11+
    if isinstance(name, str) and name.startswith("SQLITE_"):
        return name
    msg = str(e)
    if isinstance(e, sqlite3.IntegrityError):
        for text, code in (
            ("FOREIGN KEY", "SQLITE_CONSTRAINT_FOREIGNKEY"),
            ("UNIQUE", "SQLITE_CONSTRAINT_UNIQUE"),
            ("NOT NULL", "SQLITE_CONSTRAINT_NOTNULL"),
            ("CHECK", "SQLITE_CONSTRAINT_CHECK"),
        ):
            if msg.startswith(text + " constraint failed"):
                return code
        return "SQLITE_CONSTRAINT"
    if isinstance(e, sqlite3.OperationalError):
        if "locked" in msg:
            return "SQLITE_LOCKED"
        if "busy" in msg:
            return "SQLITE_BUSY"
    return None


def _driver_code(e: BaseException) -> Tuple[object, Tuple[str, Optional[str]]]:
    """``(the driver's own code or None, (kind, constraint))``."""
    unknown = ("driver_error", None)
    if isinstance(e, sqlite3.Error):
        name = _sqlite_code(e)
        if name is None:
            return None, unknown
        other = _OTHER_CONSTRAINT if name.startswith("SQLITE_CONSTRAINT") else unknown
        return name, _BY_SQLITE_CODE.get(name, other)
    number = error_number(e)
    return number, _BY_NUMBER.get(number, unknown)


def map_sqlite_error(e: BaseException) -> SqlFailure:
    """Map a caught driver error — of any of the three databases — to a :class:`SqlFailure` (kind/policy as
    TS). The message is the driver's own; a SQLite failure's starts with its ``SQLITE_*`` code."""
    code, (kind, constraint) = _driver_code(e)
    sqlite_code = code if isinstance(e, sqlite3.Error) and isinstance(code, str) else None
    message = str(e) if sqlite_code is None else f"[{sqlite_code}] {e}"
    return SqlFailure(kind, _KIND_POLICY[kind], sqlite_code, message, wrapped=e, constraint=constraint)


def _is_driver_error(e: BaseException) -> bool:
    if isinstance(e, sqlite3.Error):
        return True
    # A driver that raised is imported; one that is not has raised nothing.
    for module, base in (("psycopg", "Error"), ("pymysql", "MySQLError")):
        cls = getattr(sys.modules.get(module), base, None)
        if cls is not None and isinstance(e, cls):
            return True
    return False


# @implements FR-401, FR-402
def sql_failure_of(e: BaseException) -> Optional[SqlFailure]:
    """The SQL failure under a caught exception — a generated module's ``BehaviorError``, a driver error, or
    anything raised from one — with its ``kind``, ``constraint`` and ``cause`` (the driver's error)::

        except BehaviorError as e:
            failure = sql_failure_of(e)
            if failure is not None and failure.constraint == "unique":
                return conflict()
            raise

    A write that was refused (:class:`WriteOutsideTransactionError`, :class:`WriteInReadOnlyContextError`) and a
    transaction the database rolled back (:class:`TransactionRolledBackError`) are one too, with their own ``kind``.
    ``None`` when no SQL statement failed. An error that was merely raised while a SQL
    failure was being handled is not one."""
    for error in iter_error_chain(e, implicit=False):
        if isinstance(error, SqlFailure):
            return error
        if isinstance(error, _WriteRefusedError):
            return SqlFailure(error.kind, "fail", None, str(error), wrapped=error)
        if isinstance(error, TransactionRolledBackError):
            return SqlFailure(error.kind, _KIND_POLICY.get(error.kind, "fail"), None, str(error), wrapped=error)
        if _is_driver_error(error):
            return map_sqlite_error(error)
    return None
