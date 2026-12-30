"""litedbmodel v2 SCP — Error Mapping (Python port of ``src/scp/errors.ts``).

Maps a SQLite driver error (Python ``sqlite3`` exceptions, or a better-sqlite3-shaped
``SQLITE_*`` code carried in a message tag) to a structured :class:`SqlFailure` with a stable
`kind` + the bc Execution-Plan Policy Kind the runtime honors (fail / retry / continue).

The mapping is closed and explicit (no silent catch-all that hides a driver error): an
unrecognized error maps to ``kind='driver_error'`` / ``policy='fail'`` — loud, and carrying the
original code + message. The `SQLITE_*` code family is mirrored from the TS reference; for the
stdlib ``sqlite3`` driver (whose exceptions do not carry a `SQLITE_*` string code on Python <3.11)
the code is derived from the message text ("UNIQUE constraint failed", "FOREIGN KEY constraint
failed", …) so the same kind/policy is produced as the better-sqlite3 seam.
"""

from __future__ import annotations

import re
import sqlite3
from typing import Optional

# The SCP failure kinds and their honored bc Policy Kind.
# @implements TX-14
_KIND_POLICY = {
    "constraint_violation": "fail",
    "foreign_key_violation": "fail",
    "retryable": "retry",
    "driver_error": "fail",
}


# @implements TX-14, SEC-2
class SqlFailure(Exception):
    """A mapped SCP failure: SCP `kind`, honored bc Policy Kind, the SQLite code, a message.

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

    # @implements TX-14
    def __init__(
        self,
        kind: str,
        policy: str,
        sqlite_code: Optional[str],
        message: str,
        wrapped: Optional[BaseException] = None,
    ) -> None:
        super().__init__(message)
        self.kind = kind
        self.policy = policy
        self.sqlite_code = sqlite_code
        self.wrapped = wrapped
        if wrapped is not None:
            # Expose the concrete driver error through the standard exception-chain attribute too, so a
            # traversal that only follows __cause__ still reaches the typed SQLSTATE/errno.
            self.__cause__ = wrapped


# @implements LIMIT-1, GEN-10
class LimitExceededError(Exception):
    """The SHARED cross-language runaway-prevention error (Phase E-2, epic #74; Python port of the TS
    ``LimitExceededError`` reference in ``src/scp/errors.ts``, #99).

    Raised by the leaf transport's post-fetch guard when a ``hasMany`` relation batch (``context='relation'``) returns MORE rows than
    the cap BAKED onto the portable artifact and carried in the leaf payload's guard record, so an
    accidental missing-WHERE / N+1 pattern fails LOUD instead of loading an unbounded result. NOT a
    :class:`SqlFailure` (a runaway guard is a litedbmodel-level policy error, carrying no ``SQLITE_*``
    code — so the ``SQLITE_*``-keyed driver-error mapping (:func:`map_sqlite_error`) propagates it
    unchanged). Byte-for-byte with the TS reference:

      - fields: ``limit`` (the cap), ``count`` (rows fetched), ``context`` (``'find'`` | ``'relation'``),
        ``model`` (the read model / the model that declares the relation), ``relation`` (the relation NAME, relation context);
      - message: ``Query limit exceeded: <where> returned <count-phrase> records, but limit is <limit>.
        This usually indicates a missing WHERE clause or an N+1 query pattern. Set a higher limit or use
        pagination.`` — ``find`` reports ``more than <limit>`` (the N+1 fetch only KNOWS the total
        exceeds the cap); ``relation`` reports ``<count>``, the cap + 1 (the read stops there too).

    The ``.name`` attribute mirrors the JS ``Error.name`` (``'LimitExceededError'``) so the conformance
    runner asserts the same ``expectedError`` shape across every language port (#100-103).
    """

    # @implements LIMIT-1, GEN-10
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

    # @implements LIMIT-1, GEN-10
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
        the RELATION-context guard (the ``guard`` control field the emitter bakes) calls, so no path re-implements the
        comparison or the error assembly (Python port of the rust ``LimitExceededError::check`` /
        go ``CheckLimit`` SSoT). ``None`` (returns) when within the cap; raises otherwise."""
        if count > limit:
            raise cls(limit, count, context, model, relation)


# @implements TX-2, TX-3
class TransactionClosedError(Exception):
    """A statement was issued on a transaction's connection AFTER the transaction settled (Python
    counterpart of the TS ``TransactionClosedError``, #330 defect 3). The connection has already been
    returned to the pool (or destroyed), so running the statement would hit a connection that now belongs
    to another caller. Typically a statement started inside the transaction body (e.g. on a thread) that
    was not awaited/joined before the body returned.

    ``.name`` mirrors the JS ``Error.name`` like :class:`LimitExceededError`.
    """

    # @implements TX-2, TX-3, TX-2-1, TX-3-1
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


# @implements TX-13
class TransactionRolledBackError(Exception):
    """The database rolled the transaction back when a statement in it failed, and the body went on: raised for
    the next statement (MySQL, SQLite), or in place of the body's value. ``__cause__`` is the failure of that
    statement; when that one is retryable (a deadlock), ``transaction()`` runs the body again as it does for the
    failure itself. ``kind`` is ``transaction_rolled_back``.

    ``savepoint``: a savepoint would have kept the transaction (PostgreSQL)."""

    kind = "transaction_rolled_back"

    # @implements TX-13
    def __init__(self, failure: BaseException, savepoint: bool = False) -> None:
        super().__init__(
            "The transaction was rolled back: a statement in it failed, and nothing was saved. "
            f"Let that error leave the transaction{', or run the statement in a savepoint' if savepoint else ''}."
        )
        self.name = "TransactionRolledBackError"
        self.__cause__ = failure


# @implements TX-14
def _code_from_bettersqlite_tag(message: str) -> Optional[str]:
    """Extract a `SQLITE_*` code embedded by the TS seam (`[SQLITE_...] ...`) or a bare mention."""
    m = re.search(r"(SQLITE_[A-Z_]+)", message)
    return m.group(1) if m else None


# @implements TX-14
def _code_from_stdlib(e: BaseException) -> Optional[str]:
    """Derive a `SQLITE_*`-style code from a stdlib sqlite3 exception (type + message text)."""
    # Python 3.11+ exposes sqlite_errorname (e.g. 'SQLITE_CONSTRAINT_UNIQUE'); prefer it.
    name = getattr(e, "sqlite_errorname", None)
    if isinstance(name, str) and name.startswith("SQLITE_"):
        return name
    msg = str(e)
    if isinstance(e, sqlite3.IntegrityError):
        if "FOREIGN KEY" in msg:
            return "SQLITE_CONSTRAINT_FOREIGNKEY"
        return "SQLITE_CONSTRAINT"
    if isinstance(e, sqlite3.OperationalError):
        if "locked" in msg:
            return "SQLITE_LOCKED"
        if "busy" in msg:
            return "SQLITE_BUSY"
    return None


# @implements TX-14
def _iter_error_chain(error: BaseException):
    """Yield ``error`` then every wrapped/caused error reachable via ``.wrapped`` / ``__cause__`` /
    ``__context__`` — so the number of a concrete psycopg / PyMySQL error is read even when it was
    mapped into a :class:`SqlFailure` at COMMIT time. Bounded + cycle-guarded."""
    seen = set()
    cur: Optional[BaseException] = error
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        yield cur
        # ``.wrapped`` is the explicit retained driver error (go Unwrap() analogue); __cause__ is set
        # by ``raise map(...) from e``; __context__ catches an implicit chain.
        nxt = getattr(cur, "wrapped", None)
        if nxt is None:
            nxt = cur.__cause__
        if nxt is None:
            nxt = cur.__context__
        cur = nxt if isinstance(nxt, BaseException) else None


# @implements TX-14
def _pg_sqlstate(err: BaseException) -> Optional[str]:
    """The PG SQLSTATE for ``err`` if it is a psycopg error (``err.sqlstate``, a 5-char string), else
    ``None``. psycopg attaches ``.sqlstate`` to every server error (including one raised at COMMIT,
    e.g. a SERIALIZABLE write-skew 40001)."""
    state = getattr(err, "sqlstate", None)
    return state if isinstance(state, str) and len(state) == 5 else None


# @implements TX-14
def _mysql_errno(err: BaseException) -> Optional[int]:
    """The MySQL errno for ``err`` if it is a PyMySQL error (``err.args[0]``, an int), else ``None``.
    PyMySQL raises ``MySQLError`` subclasses whose first arg is the numeric errno (e.g. 1213
    ER_LOCK_DEADLOCK on an InnoDB deadlock at statement time)."""
    args = getattr(err, "args", None)
    if isinstance(args, tuple) and args and isinstance(args[0], int):
        # Guard against a bool (a bool is an int subclass) and out-of-range noise.
        if not isinstance(args[0], bool) and 1000 <= args[0] <= 65535:
            return args[0]
    return None


# @implements TX-14
def error_number(error: BaseException) -> Optional[str]:
    """The number the database gave ``error`` (or an error of its chain), with the database it comes
    from: ``sqlite:SQLITE_…`` (stdlib ``sqlite3``), ``postgres:<SQLSTATE>`` (psycopg ``.sqlstate``),
    ``mysql:<errno>`` (PyMySQL ``.args[0]``). ``None`` for an error that carries none (a lost
    connection of psycopg, an error of the library). The kind of a failure (:func:`map_sqlite_error`),
    whether a transaction may run again and whether the connection is lost are all read from it."""
    for e in _iter_error_chain(error):
        if isinstance(e, sqlite3.Error):
            code = _code_from_stdlib(e)
            if code is not None:
                return f"sqlite:{code}"
        state = _pg_sqlstate(e)
        if state is not None:
            return f"postgres:{state}"
        errno = _mysql_errno(e)
        if errno is not None:
            return f"mysql:{errno}"
    return None


#: What a PostgreSQL / MySQL number (:func:`error_number`) says the failure is: a kind, or ``connection``.
# @implements TX-14
_BY_NUMBER = {
    "postgres:23502": "constraint_violation",  # not_null_violation
    "postgres:23505": "constraint_violation",  # unique_violation
    "postgres:23514": "constraint_violation",  # check_violation
    "postgres:23P01": "constraint_violation",  # exclusion_violation
    "postgres:23503": "foreign_key_violation",  # foreign_key_violation
    "postgres:40001": "retryable",  # serialization_failure
    "postgres:40P01": "retryable",  # deadlock_detected
    "postgres:57P01": "connection",  # admin_shutdown: the server ended the connection
    "mysql:1048": "constraint_violation",  # ER_BAD_NULL_ERROR
    "mysql:1062": "constraint_violation",  # ER_DUP_ENTRY
    "mysql:3819": "constraint_violation",  # ER_CHECK_CONSTRAINT_VIOLATED
    "mysql:1216": "foreign_key_violation",  # ER_NO_REFERENCED_ROW
    "mysql:1217": "foreign_key_violation",  # ER_ROW_IS_REFERENCED
    "mysql:1451": "foreign_key_violation",  # ER_ROW_IS_REFERENCED_2
    "mysql:1452": "foreign_key_violation",  # ER_NO_REFERENCED_ROW_2
    "mysql:1205": "retryable",  # ER_LOCK_WAIT_TIMEOUT
    "mysql:1213": "retryable",  # ER_LOCK_DEADLOCK
    "mysql:4031": "connection",  # ER_CLIENT_INTERACTION_TIMEOUT: the server ended the connection, which nobody used
    "mysql:2006": "connection",  # CR_SERVER_GONE_ERROR
    "mysql:2013": "connection",  # CR_SERVER_LOST
}


# @implements TX-14
def failure_of_number(number: str) -> Optional[str]:
    """What the number (:func:`error_number`) of a PostgreSQL / MySQL failure says: a kind,
    ``connection``, or ``None`` for a number not in the table."""
    return _BY_NUMBER.get(number)


# @implements TX-14
def map_sqlite_error(e: BaseException) -> SqlFailure:
    """Map a caught driver error to a :class:`SqlFailure` (byte-for-byte kind/policy with TS). The
    message is the driver's; a SQLite one leads with its ``[SQLITE_*]`` code."""
    if isinstance(e, sqlite3.Error):
        code = _code_from_stdlib(e)
    else:
        code = _code_from_bettersqlite_tag(str(e))

    if code is None:
        # A live-DB (non-SQLite) driver error — e.g. a live psycopg / PyMySQL error. The concrete error is
        # retained (``wrapped``), so its number is read through the mapped failure.
        number = error_number(e)
        kind = failure_of_number(number) if number is not None else None
        if kind not in _KIND_POLICY:
            kind = "driver_error"
        return SqlFailure(kind, _KIND_POLICY[kind], None, str(e), wrapped=e)

    tagged = f"[{code}] {e}"
    if code == "SQLITE_CONSTRAINT_FOREIGNKEY":
        return SqlFailure("foreign_key_violation", "fail", code, tagged, wrapped=e)
    if code.startswith("SQLITE_CONSTRAINT"):
        return SqlFailure("constraint_violation", "fail", code, tagged, wrapped=e)
    if code.startswith(("SQLITE_BUSY", "SQLITE_LOCKED")):
        return SqlFailure("retryable", "retry", code, tagged, wrapped=e)
    return SqlFailure("driver_error", "fail", code, tagged, wrapped=e)
