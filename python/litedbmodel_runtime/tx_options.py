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

## The retryable classifier reads the driver's error NUMBER

psycopg exposes the PG ``SQLSTATE`` on ``err.sqlstate``; PyMySQL exposes the MySQL errno on
``err.args[0]``. :func:`is_retryable_tx_error` traverses the wrapped chain
(:func:`litedbmodel_runtime.errors.iter_error_chain`) to the driver's error, so a mapped
:class:`~litedbmodel_runtime.errors.SqlFailure`, a generated module's ``BehaviorError`` and the raw error
classify identically. The message is no evidence: a unique violation quotes the caller's value, and that
value can read ``1213``. Only a connection error whose driver gives it no number is known by its phrase
(:func:`is_connection_error`).
"""

from __future__ import annotations

from enum import Enum
from typing import List, Optional

from .errors import error_number, iter_error_chain


# ── Isolation level (the portable enum + per-dialect SQL) ─────────────────────


class IsolationLevel(Enum):
    """The three portable SQL isolation levels the tx API exposes (matching the v2 public surface).
    READ UNCOMMITTED is deliberately NOT offered — neither PG (which silently upgrades it to READ
    COMMITTED) nor a correctness-minded default wants it, and omitting it keeps the ports' enum
    identical. The value maps to the canonical SQL phrase via :meth:`phrase`.
    """

    READ_COMMITTED = "read committed"
    REPEATABLE_READ = "repeatable read"
    SERIALIZABLE = "serializable"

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


def begin_statements(dialect_name: str, isolation: Optional[IsolationLevel] = None) -> List[str]:
    """The tx-start statements for ``dialect_name`` at ``isolation`` (in issue order). Per-dialect
    because the three engines express per-transaction isolation DIFFERENTLY (mirror `beginStatements`):

      - **postgres**: ``BEGIN ISOLATION LEVEL <phrase>`` — one statement, the level rides the BEGIN.
      - **mysql**: ``SET TRANSACTION ISOLATION LEVEL <phrase>`` MUST precede ``BEGIN`` (it scopes the
        very NEXT transaction only), so this returns TWO statements: the SET, then a bare ``BEGIN``.
      - **sqlite**: SQLite has NO per-transaction isolation-level knob — its isolation is a
        process/PRAGMA property (``journal_mode=WAL`` for snapshot reads), NOT a ``BEGIN`` clause. So
        an isolation request on SQLite is a HARD ERROR here (we do NOT silently drop it — that would
        fake honoring the level). Absent ``isolation`` SQLite emits a bare ``BEGIN``.

    With no ``isolation``, every dialect emits a single bare ``BEGIN`` (the Phase A behavior, byte-identical).

    NB: the actual ``BEGIN`` is issued by the driver's ``begin_tx`` (which owns the connection). The
    runtime uses :func:`isolation_prelude` (the driver-facing split) to bridge — MySQL's SET runs
    pre-BEGIN, PG's SET runs post-BEGIN as the first in-tx statement. This SQL-text form is retained
    for TS parity / the conformance-facing surface.
    """
    if isolation is None:
        return ["BEGIN"]
    phrase = isolation.phrase()
    if dialect_name == "postgres":
        return [f"BEGIN ISOLATION LEVEL {phrase}"]
    if dialect_name == "mysql":
        # The SET scopes ONLY the next tx; it must be issued before BEGIN, on the SAME connection.
        return [f"SET TRANSACTION ISOLATION LEVEL {phrase}", "BEGIN"]
    if dialect_name == "sqlite":
        raise ValueError(
            f"scp tx: SQLite does not support a per-transaction isolation level ('{phrase}'). "
            "SQLite isolation is a connection/PRAGMA property (e.g. journal_mode=WAL for snapshot "
            "reads), not a BEGIN clause — set it on the connection, and omit "
            "TransactionOptions.isolation for SQLite."
        )
    raise ValueError(f"scp tx: unknown dialect '{dialect_name}'")


def isolation_prelude(dialect_name: str, isolation: Optional[IsolationLevel] = None):
    """Split the isolation prelude into (before-BEGIN, after-BEGIN) statement lists the driver runs
    around its own ``BEGIN`` (Phase B / #84). This is the DRIVER-facing form of :func:`begin_statements`:
    because each driver's ``begin_tx`` issues the plain ``BEGIN`` itself, the isolation SET is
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
        "use_writer_after_transaction",
    )

    def __init__(
        self,
        isolation: Optional[IsolationLevel] = None,
        retry_on_error: bool = True,
        retry_limit: int = 3,
        retry_duration: int = 200,
        rollback_only: bool = False,
        use_writer_after_transaction: bool = True,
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
        #: Override the GLOBAL writer-after-transaction setting FOR THIS TRANSACTION (mirror the TS
        #: ``TransactionOptions.useWriterAfterTransaction``; v1 parity — ``DBModel.transaction`` :3103).
        #: ``False`` ⇒ this transaction's COMMIT does NOT arm writer-stickiness, so the reads that
        #: follow go straight back to the reader pool instead of being pinned to the writer for
        #: ``writer_sticky_duration``. ``True`` (default) ⇒ the GLOBAL setting decides, exactly as
        #: before: the arming call lands on the ctx's ``WriterStickyClock``, itself disabled when the
        #: deployment configured sticky off — so a per-tx ``True`` cannot force stickiness ON against a
        #: global ``False`` (mirror v1 ``_shouldUseWriterSticky`` :487).
        self.use_writer_after_transaction = use_writer_after_transaction


# ── Retryable-error classification (per dialect) ──────────────────────────────



def retryable_by_typed_code(error: BaseException) -> bool:
    """Does any error in ``error``'s wrapped chain carry a retryable PG SQLSTATE (40001/40P01) or
    MySQL errno (1213/1205)?"""
    return any(error_number(e) in _RETRYABLE_CODES for e in iter_error_chain(error))


# PG serialization_failure / deadlock_detected; MySQL ER_LOCK_DEADLOCK / ER_LOCK_WAIT_TIMEOUT.
_RETRYABLE_CODES = ("40001", "40P01", 1213, 1205)


# How a driver phrases a broken connection it gives no number (``src/connection-errors.ts``, plus psycopg's
# and PyMySQL's own).
_CONNECTION_ERROR_PHRASES = (
    "Connection terminated",
    "Client has encountered a connection error",
    "ECONNRESET",
    "ECONNREFUSED",
    "Connection lost",
    "This socket has been ended by the other party",
    "EPIPE",
    "PROTOCOL_CONNECTION_LOST",
    "connection closed",
    "connection was closed",
    "server closed the connection",
    "Lost connection to",
    "MySQL server has gone away",
    "the connection is closed",
)
# PG 57P01 admin_shutdown: the server ended this connection (pg_terminate_backend, a shutdown, a failover) and
# answers the statement in flight with it before closing. MySQL CR_SERVER_GONE_ERROR / CR_SERVER_LOST /
# CR_SERVER_LOST_EXTENDED.
_CONNECTION_ERROR_CODES = ("57P01", 2006, 2013, 2055)


def _has_connection_phrase(message: str) -> bool:
    return any(phrase in message for phrase in _CONNECTION_ERROR_PHRASES)


def is_connection_error(error: BaseException) -> bool:
    """Is ``error`` a broken/stale connection (retryable via reconnect)? A dropped/reset connection
    reconnects on the next attempt (a fresh pooled connection). The driver's number decides when it gave one;
    its phrase is read only for an error without a number."""
    for e in iter_error_chain(error):
        code = error_number(e)
        if code is not None:
            return code in _CONNECTION_ERROR_CODES
        if e.__cause__ is None and _has_connection_phrase(str(e)):
            return True
    return _has_connection_phrase(str(error))


def is_retryable_tx_error(error: BaseException) -> bool:
    """Is ``error`` a RETRYABLE transaction failure — a deadlock, a serialization failure, or a broken
    connection — for which re-running the whole transaction can succeed? A data conflict (unique/FK/check) is
    NOT retryable — re-running would fail identically.

      - **postgres** SQLSTATE: ``40001`` serialization_failure, ``40P01`` deadlock_detected.
      - **mysql** errno: ``1213`` ER_LOCK_DEADLOCK, ``1205`` ER_LOCK_WAIT_TIMEOUT.
      - **connection errors** (either dialect): via :func:`is_connection_error`.
    """
    return is_connection_error(error) or retryable_by_typed_code(error)


# ── write=tx guards (mirror v1 `checkWriteAllowed`, DBModel.ts:886) ────────────


class WriteOutsideTransactionError(Exception):
    """The write=tx guard error: a write issued OUTSIDE a :func:`transaction` boundary. Mirrors v1
    ``WriteOutsideTransactionError`` (the TS / rust / go analogue). Carries a stable ``kind`` so the
    runtime surfaces it uniformly."""

    kind = "write_outside_transaction"

    def __init__(self, operation: str, model: Optional[str] = None) -> None:
        self.operation = operation
        self.model = model
        super().__init__(f'Write operation "{operation}" on {model or ""} requires a transaction')


class WriteInReadOnlyContextError(Exception):
    """The write=tx guard error: a write issued in a READ-ONLY scope. Mirrors v1
    ``WriteInReadOnlyContextError`` (the TS / rust / go analogue)."""

    kind = "write_in_read_only_context"

    def __init__(self, operation: str, model: Optional[str] = None) -> None:
        self.operation = operation
        self.model = model
        super().__init__(f'Write operation "{operation}" on {model or ""} is not allowed in read-only context')


def check_write_allowed(operation: str, model: Optional[str], in_transaction: bool, read_only: bool) -> None:
    """Enforce the write=tx guard (mirror v1 ``DBModel._checkWriteAllowed``, DBModel.ts:886-896, + the
    TS ``checkWriteAllowed`` / rust / go): a write in a read-only scope → :class:`WriteInReadOnlyContextError`;
    a write with NO active transaction → :class:`WriteOutsideTransactionError`. Called at every write
    ENTRY (create/update/delete/upsert/batch) BEFORE any SQL. The order matches v1: read-only is
    checked FIRST (the more specific rejection).

    ``in_transaction`` / ``read_only`` come from the AMBIENT contextvar-propagated
    :class:`ExecutionContext` (the Python analogue of the TS async-local markers): a write inside
    :func:`transaction` runs with a tx-scoped ctx (``in_transaction=True``), a bare write with no
    ambient tx ctx (``False``).
    """
    if read_only:
        raise WriteInReadOnlyContextError(operation, model)
    if not in_transaction:
        raise WriteOutsideTransactionError(operation, model)
