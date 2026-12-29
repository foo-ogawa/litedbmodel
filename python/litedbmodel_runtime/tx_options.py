"""litedbmodel v2 SCP — the **tx-completeness contract** (Phase B / #84, python port of
``src/scp/tx-options.ts``): the :class:`TransactionOptions` shape + defaults, the
:class:`IsolationLevel` enum + per-dialect isolation-level SQL, the retryable-error classifier, and
the write=tx guard errors (:class:`WriteOutsideTransactionError` / :class:`WriteInReadOnlyContextError`).

This is the Python mirror of the Phase B **API REFERENCE** (``tx-options.ts``, #81), matching the
rust ``tx_options.rs`` (#82) + go ``tx_options.go`` (#83): the option field names + defaults,
guard-error semantics, isolation-level→SQL mapping per dialect, retryable-error classification, and
retry-loop policy all match that contract exactly. It is dialect-neutral and driver-agnostic on
purpose: :func:`litedbmodel_runtime.exec_context.transaction` consumes it; nothing here touches a
connection. It layers the options/guards/retry/isolation on top of the Phase A
:class:`litedbmodel_runtime.exec_context.ExecutionContext` + owned-connection ownership
(``with_transaction_decided``); it does NOT re-implement connection ownership. It mirrors v1
``DBModel.ts`` (``transaction`` :2787, ``checkWriteAllowed`` :886, ``isRetryableError`` :2865) but on
the SCP seam.

## The typed-code retryable classifier is LOAD-BEARING (go #83 audit lesson)

The retryable classification extracts the driver error CODE **TYPED** — psycopg exposes the PG
``SQLSTATE`` on ``err.sqlstate``; PyMySQL exposes the MySQL errno on ``err.args[0]``. This is the
PRIMARY, driver-version-independent classifier. The go port's first attempt shipped the typed block
as DEAD CODE (the live driver error was flattened to a plain-string ``SqlFailure`` before it reached
the classifier, so only the string-substring fallback ever fired — esp. at COMMIT, where a PG 40001
write-skew or a MySQL 1213 deadlock actually surfaces).

For PARITY with rust/go the Python tx runtime maps a raw driver error into the :class:`SqlFailure`
envelope (``with_transaction_decided`` -> :func:`map_sqlite_error`, retaining the concrete error on
``.wrapped`` + ``__cause__`` -- the go ``SqlFailure.Unwrap()`` analogue) BEFORE the retry classifier
sees it. So the LIVE retry path classifies a PG 40001 / MySQL 1213 THROUGH the envelope, exactly like
go/rust: :func:`is_retryable_tx_error` reads the number of the wrapped concrete error
(:func:`~litedbmodel_runtime.errors.error_number`, through the chain). A failure that carries a number is decided by it
only; the message substrings decide only a type-erased error. A mapped-envelope error and a raw error classify identically.
"""

from __future__ import annotations

from enum import Enum
from typing import Any, Optional

from .errors import error_number, failure_of_number


# ── Isolation level (the portable enum + per-dialect SQL) ─────────────────────


# @implements TX-10-1
class IsolationLevel(Enum):
    """The three portable SQL isolation levels the tx API exposes (matching the v2 public surface).
    READ UNCOMMITTED is deliberately NOT offered — neither PG (which silently upgrades it to READ
    COMMITTED) nor a correctness-minded default wants it, and omitting it keeps the ports' enum
    identical. The value maps to the canonical SQL phrase via :meth:`phrase`.
    """

    READ_COMMITTED = "read committed"
    REPEATABLE_READ = "repeatable read"
    SERIALIZABLE = "serializable"

    # @implements TX-10-1
    def phrase(self) -> str:
        """The canonical SQL phrase for this level (e.g. ``SERIALIZABLE``). Mirrors `isolationPhrase`."""
        if self is IsolationLevel.READ_COMMITTED:
            return "READ COMMITTED"
        if self is IsolationLevel.REPEATABLE_READ:
            return "REPEATABLE READ"
        if self is IsolationLevel.SERIALIZABLE:
            return "SERIALIZABLE"
        # Fail-CLOSED on an unknown level (a corrupt/forward-incompatible value must NOT silently run
        # at the engine default — that would hide a mis-set isolation). Mirrors the tx gate's policy.
        raise ValueError(f"scp tx: unknown isolation level '{self!r}'")


# @implements TX-10-1
def isolation_prelude(dialect_name: str, isolation: Optional[IsolationLevel] = None):
    """Split the isolation prelude into (before-BEGIN, after-BEGIN) statement lists the driver runs
    around its own ``BEGIN``. Because each driver's ``begin_tx`` issues the plain ``BEGIN`` itself, the isolation SET is
    delivered as prelude statements it runs BEFORE (MySQL — the SET scopes the next tx) or AFTER
    (Postgres — the SET is valid as the first in-tx statement) that ``BEGIN``.

      - **postgres**: ``([], ["SET TRANSACTION ISOLATION LEVEL <phrase>"])`` — runs post-BEGIN.
      - **mysql**: ``(["SET TRANSACTION ISOLATION LEVEL <phrase>"], [])`` — runs pre-BEGIN.
      - **sqlite** with isolation: a HARD ERROR (no per-tx level); no isolation ⇒ both empty.

    No isolation ⇒ ``([], [])`` for every dialect (the Phase A bare ``BEGIN``, byte-identical).
    Mirrors rust ``isolation_prelude`` / go ``isolationPrelude``.
    """
    if isolation is None:
        return [], []
    set_stmt = f"SET TRANSACTION ISOLATION LEVEL {isolation.phrase()}"
    if dialect_name == "postgres":
        return [], [set_stmt]
    if dialect_name == "mysql":
        return [set_stmt], []
    if dialect_name == "sqlite":
        raise ValueError(
            f"scp tx: SQLite does not support a per-transaction isolation level ('{isolation.phrase()}'). "
            "SQLite isolation is a connection/PRAGMA property (e.g. journal_mode=WAL for snapshot "
            "reads), not a BEGIN clause — set it on the connection, and omit "
            "TransactionOptions.isolation for SQLite."
        )
    raise ValueError(f"scp tx: unknown dialect '{dialect_name}'")


# ── TransactionOptions (the Phase B public option shape) ──────────────────────


# @implements TX-10, TX-10-1
class TransactionOptions:
    """Options for a transaction (the Phase B contract; mirrors v1 ``TransactionOptions`` plus the new
    ``isolation``, and the TS/rust/go ``TransactionOptions``). Every field is optional with a stable
    default; the field names + defaults match the other ports EXACTLY (retry_on_error=True,
    retry_limit=3, retry_duration=200 ms, rollback_only=False, isolation=None). NB this DIFFERS from
    the v1 defaults (retry OFF, 100 ms) — the v2 Phase B contract (``tx-options.ts``) is the SSoT the
    5 ports mirror, and it defaults retry ON with a 200 ms base.
    """

    __slots__ = (
        "isolation",
        "retry_on_error",
        "retry_limit",
        "retry_duration",
        "rollback_only",
        "connection",
    )

    # @implements TX-10, TX-10-1
    def __init__(
        self,
        isolation: Optional[IsolationLevel] = None,
        retry_on_error: bool = True,
        retry_limit: int = 3,
        retry_duration: int = 200,
        rollback_only: bool = False,
        connection: Optional[Any] = None,
    ) -> None:
        #: Per-transaction isolation level. Issued via :func:`isolation_prelude` on the tx-owned
        #: connection (PG: post-BEGIN SET; MySQL: a preceding SET). ``None`` ⇒ the engine default.
        #: SQLite has no per-tx level ⇒ passing this on SQLite is an error.
        self.isolation = isolation
        #: Retry the whole tx on a retryable error (deadlock / serialization / connection). Default True.
        self.retry_on_error = retry_on_error
        #: Max attempts before giving up (the FIRST try counts as attempt 1). Default 3.
        self.retry_limit = retry_limit
        #: Backoff base in ms; attempt k waits ``retry_duration * 2^(k-1)`` (exponential). Default 200.
        self.retry_duration = retry_duration
        #: ROLLBACK instead of COMMIT at the end of a SUCCESSFUL body (dry-run / preview): the body
        #: runs and its result is returned, but NO change is committed. A body error still ROLLBACKs +
        #: re-raises as usual. Default False.
        self.rollback_only = rollback_only
        #: The connection the transaction runs on, instead of taking one: that of ``DBModel.acquire_connection()``, or one the
        #: application opened with ``sqlite3``, ``psycopg`` or ``PyMySQL`` (a PyMySQL one with ``CLIENT.FOUND_ROWS``). The transaction
        #: does not release it. A connection error on it is not retried, and a deadlock is retried on the same connection.
        #: Inside a transaction it is the connection of that transaction, or a failure.
        self.connection = connection


# ── Retryable-error classification (per dialect) ──────────────────────────────


# @implements TX-14, TX-8-1, TX-8
def is_connection_error(error: BaseException) -> bool:
    """Is ``error`` a broken/stale connection (retryable via reconnect)? A failure the database gave a
    number (:func:`~litedbmodel_runtime.errors.error_number`) is decided by the number (PG SQLSTATE 57P01
    admin_shutdown: the server ended this connection — pg_terminate_backend, a shutdown, a failover — and
    answers the statement in flight with it before closing; MySQL 2006 / 2013: the server has gone away);
    one without a number by a message heuristic matching ``src/connection-errors.ts``
    (``isConnectionError``) plus the psycopg/PyMySQL connection-closed phrasings. A dropped/reset/refused
    connection reconnects on the next attempt (a fresh pooled connection). Mirrors rust/go
    ``is_connection_error``."""
    number = error_number(error)
    if number is not None:
        return failure_of_number(number) == "connection"
    m = str(error) or ""
    return (
        "Connection terminated" in m
        or "Client has encountered a connection error" in m
        or "ECONNRESET" in m
        or "ECONNREFUSED" in m
        or "Connection lost" in m
        or "This socket has been ended by the other party" in m
        or "EPIPE" in m
        or "PROTOCOL_CONNECTION_LOST" in m
        # psycopg / PyMySQL connection-closed phrasings.
        or "connection closed" in m
        or "connection was closed" in m
        or "server closed the connection" in m
        or "Lost connection to" in m
        or "MySQL server has gone away" in m
        or "the connection is closed" in m
    )


# @implements TX-14
def is_retryable_tx_error(error: BaseException) -> bool:
    """Is ``error`` a RETRYABLE transaction failure — a deadlock, a serialization failure, or a broken
    connection — for which re-running the whole transaction can succeed? A failure the database gave a
    number (:func:`~litedbmodel_runtime.errors.error_number`: PG SQLSTATE via psycopg ``.sqlstate``, MySQL
    errno via PyMySQL ``.args[0]``, read through the wrapped chain) is decided by that number only; the v1
    message substrings decide only a failure without one (mirrors TS ``isRetryableTxError`` / rust / go).
    A data conflict (unique/FK/check) is NOT retryable — re-running would fail identically.

    Codes (per dialect):
      - **postgres** SQLSTATE: ``40001`` serialization_failure, ``40P01`` deadlock_detected.
      - **mysql** errno: ``1213`` ER_LOCK_DEADLOCK, ``1205`` ER_LOCK_WAIT_TIMEOUT.
      - **connection errors** (either dialect): via :func:`is_connection_error`.
    """
    if error is None:
        return False
    if is_connection_error(error):
        return True
    number = error_number(error)
    if number is not None:
        return failure_of_number(number) == "retryable"
    # A failure without a number: the v1 message substrings (driver-version-independent phrasing).
    m = str(error) or ""
    return (
        "The transaction might succeed if retried" in m
        or "try restarting transaction" in m
        or "could not serialize access due to concurrent update" in m
        or "could not serialize access" in m
        or "Deadlock found" in m
        or "deadlock detected" in m
        or "Lock wait timeout exceeded" in m
    )


# ── write=tx guards (mirror v1 `checkWriteAllowed`, DBModel.ts:886) ────────────


# @implements TX-9
class WriteOutsideTransactionError(Exception):
    """The write=tx guard error: a write issued OUTSIDE a :func:`transaction` boundary. Mirrors v1
    ``WriteOutsideTransactionError`` (the TS / rust / go analogue). Carries a stable ``kind`` so the
    runtime surfaces it uniformly."""

    kind = "write_outside_transaction"

    # @implements TX-9
    def __init__(self, operation: str, model: Optional[str] = None, ended: bool = False) -> None:
        # ``ended``: the transaction function ended its transaction with a COMMIT or a ROLLBACK of its own
        self.operation = operation
        self.model = model
        why = "The function ended its transaction with a COMMIT or a ROLLBACK of its own: open another one. " if ended else ""
        super().__init__(
            f'Write operation "{operation}"{" on " + model if model else ""} requires a transaction. '
            f"{why}Use DBModel.transaction() to wrap write operations."
        )


# @implements REQ-1
class SqlOutsideScopeError(Exception):
    """A SQL statement issued OUTSIDE a request scope. Every statement runs on its request scope's
    connection, so one with no scope has no connection to run on. A request of Starlette, FastAPI, Django or
    Flask is one from ``DBModel.set_config`` on. ONE line opens it elsewhere: ``app = LiteDBModelMiddleware(app)``
    at start-up for another ASGI application; for a batch or a queue worker, wrap the unit of work in
    ``Middleware.run(fn)``. Carries a
    stable ``kind``, like :class:`WriteOutsideTransactionError`."""

    kind = "sql_outside_scope"

    # @implements REQ-1
    def __init__(self) -> None:
        super().__init__(
            "SQL was issued outside a request scope. A request of Starlette, FastAPI, Django or Flask is one from "
            "DBModel.set_config on. Elsewhere open it with one line: app = LiteDBModelMiddleware(app) for another "
            "ASGI application at start-up, or Middleware.run(fn) around the unit of work for a batch or a worker"
        )


# @implements RW-3
class WriteInReadOnlyContextError(Exception):
    """The write=tx guard error: a write issued in a READ-ONLY scope. Mirrors v1
    ``WriteInReadOnlyContextError`` (the TS / rust / go analogue)."""

    kind = "write_in_read_only_context"

    # @implements RW-3
    def __init__(self, operation: str, model: Optional[str] = None) -> None:
        self.operation = operation
        self.model = model
        super().__init__(f'Write operation "{operation}"{" on " + model if model else ""} is not allowed in read-only context')


# @implements TX-9, RW-3
def check_write_allowed(operation: str, model: Optional[str], in_transaction: bool, read_only: bool) -> None:
    """Enforce the write=tx guard (mirror v1 ``DBModel._checkWriteAllowed``, DBModel.ts:886-896, + the
    TS ``checkWriteAllowed`` / rust / go): a write in a read-only scope → :class:`WriteInReadOnlyContextError`;
    a write with NO active transaction → :class:`WriteOutsideTransactionError`. Called at every write
    ENTRY (create/update/delete/upsert/batch) BEFORE any SQL. The order matches v1: read-only is
    checked FIRST (the more specific rejection).

    Both facts are the :class:`ExecutionContext`'s (``exec_context.check_write``).
    """
    if read_only:
        raise WriteInReadOnlyContextError(operation, model)
    if not in_transaction:
        raise WriteOutsideTransactionError(operation, model)
