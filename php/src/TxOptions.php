<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * litedbmodel v2 SCP — the **tx-completeness contract** (Phase B / #85, PHP port of
 * `src/scp/tx-options.ts`): the {@see IsolationLevel} enum + per-dialect isolation-level SQL, the
 * {@see TransactionOptions} shape + defaults, the retryable-error classifier
 * ({@see isRetryableTxError()}), and the errors of a write that is not run
 * ({@see WriteOutsideTransactionError} / {@see WriteInReadOnlyContextError}).
 *
 * This is the PHP mirror of the Phase B **API REFERENCE** (`tx-options.ts`, #81), matching the rust
 * `tx_options.rs` (#82), the go `tx_options.go` (#83) + the python `tx_options.py` (#84): the option
 * field names + defaults, guard-error semantics, isolation-level→SQL mapping per dialect,
 * retryable-error classification, and retry-loop policy all match that contract EXACTLY. It is
 * dialect-neutral and driver-agnostic on purpose: the public {@see transaction()} boundary
 * (ExecutionContext.php) consumes it; nothing here touches a connection. It layers the
 * options/guards/retry/isolation on top of the Phase A {@see ExecutionContext} + owned-connection
 * ownership ({@see withTransactionDecided()}); it does NOT re-implement connection ownership. It
 * mirrors v1 `DBModel.ts` (`transaction` :2787, `checkWriteAllowed` :886, `isRetryableError` :2865)
 * but on the SCP seam.
 *
 * ## The retry decision reads the driver's code
 *
 * A {@see \PDOException} carries the standard `errorInfo` triple `[SQLSTATE, driverCode, driverMessage]`. For
 * PG the SQLSTATE is `errorInfo[0]` (`40001` serialization_failure / `40P01` deadlock_detected); for MySQL the
 * errno is `errorInfo[1]` (`1213` ER_LOCK_DEADLOCK / `1205` ER_LOCK_WAIT_TIMEOUT). {@see transaction()} maps
 * the error to a {@see SqlFailure} that keeps it, and {@see isRetryableTxError()} reads the code through that
 * (and through whatever else wrapped it). The message is not read for a number: it can hold any value of the
 * statement.
 */

// ── Isolation level (the portable enum + per-dialect SQL) ─────────────────────

/**
 * The three portable SQL isolation levels the tx API exposes (matching the v2 public surface). READ
 * UNCOMMITTED is deliberately NOT offered — neither PG (which silently upgrades it to READ COMMITTED)
 * nor a correctness-minded default wants it, and omitting it keeps the ports' enum identical. The
 * value maps to the canonical SQL phrase via {@see phrase()}.
 */
enum IsolationLevel: string
{
    case ReadCommitted = 'read committed';
    case RepeatableRead = 'repeatable read';
    case Serializable = 'serializable';

    /** The canonical SQL phrase for this level (e.g. `SERIALIZABLE`). Mirrors `isolationPhrase`. */
    public function phrase(): string
    {
        return match ($this) {
            IsolationLevel::ReadCommitted => 'READ COMMITTED',
            IsolationLevel::RepeatableRead => 'REPEATABLE READ',
            IsolationLevel::Serializable => 'SERIALIZABLE',
        };
    }
}

/**
 * The tx-start statements for `$dialectName` at `$isolation` (in issue order). Per-dialect because
 * the three engines express per-transaction isolation DIFFERENTLY (mirror `beginStatements`):
 *
 *   - **postgres**: `BEGIN ISOLATION LEVEL <phrase>` — one statement, the level rides the BEGIN.
 *   - **mysql**: `SET TRANSACTION ISOLATION LEVEL <phrase>` MUST precede `BEGIN` (it scopes the very
 *     NEXT transaction only), so this returns TWO statements: the SET, then a bare `BEGIN`.
 *   - **sqlite**: SQLite has NO per-transaction isolation-level knob — its isolation is a
 *     process/PRAGMA property (`journal_mode=WAL` for snapshot reads), NOT a `BEGIN` clause. So an
 *     isolation request on SQLite is a HARD ERROR here (we do NOT silently drop it — that would fake
 *     honoring the level). Absent `$isolation` SQLite emits a bare `BEGIN`.
 *
 * With no `$isolation`, every dialect emits a single bare `BEGIN` (the Phase A behavior, byte-identical).
 *
 * NB: the actual `BEGIN` is issued by {@see PdoDriver::beginTx()} (which owns the connection). The
 * runtime uses {@see isolationPrelude()} (the driver-facing split) to bridge — MySQL's SET runs
 * pre-BEGIN, PG's SET runs post-BEGIN as the first in-tx statement. This SQL-text form is retained
 * for TS parity / the conformance-facing surface.
 *
 * @return list<string>
 */
function beginStatements(string $dialectName, ?IsolationLevel $isolation = null): array
{
    if ($isolation === null) {
        return ['BEGIN'];
    }
    $phrase = $isolation->phrase();
    return match ($dialectName) {
        'postgres' => ["BEGIN ISOLATION LEVEL {$phrase}"],
        // The SET scopes ONLY the next tx; it must be issued before BEGIN, on the SAME connection.
        'mysql' => ["SET TRANSACTION ISOLATION LEVEL {$phrase}", 'BEGIN'],
        'sqlite' => throw new \RuntimeException(
            "scp tx: SQLite does not support a per-transaction isolation level ('{$phrase}'). "
            . 'SQLite isolation is a connection/PRAGMA property (e.g. journal_mode=WAL for snapshot '
            . 'reads), not a BEGIN clause — set it on the connection, and omit '
            . 'TransactionOptions.isolation for SQLite.'
        ),
        default => throw new \RuntimeException("scp tx: unknown dialect '{$dialectName}'"),
    };
}

/**
 * Split the isolation prelude into `[before-BEGIN, after-BEGIN]` statement lists the driver runs
 * around its own `BEGIN` (Phase B / #85). This is the DRIVER-facing form of {@see beginStatements()}:
 * because {@see PdoDriver::beginTx()} issues the plain `BEGIN` itself, the isolation SET is delivered
 * as prelude statements it runs BEFORE (MySQL — the SET scopes the next tx) or AFTER (Postgres — the
 * SET is valid as the first in-tx statement) that `BEGIN`.
 *
 *   - **postgres**: `[[], ["SET TRANSACTION ISOLATION LEVEL <phrase>"]]` — runs post-BEGIN.
 *   - **mysql**: `[["SET TRANSACTION ISOLATION LEVEL <phrase>"], []]` — runs pre-BEGIN.
 *   - **sqlite** with isolation: a HARD ERROR (no per-tx level); no isolation ⇒ both empty.
 *
 * No isolation ⇒ `[[], []]` for every dialect (the Phase A bare `BEGIN`, byte-identical). Mirrors
 * rust `isolation_prelude` / go `isolationPrelude` / python `isolation_prelude`.
 *
 * @return array{0:list<string>, 1:list<string>}
 */
function isolationPrelude(string $dialectName, ?IsolationLevel $isolation = null): array
{
    if ($isolation === null) {
        return [[], []];
    }
    $set = "SET TRANSACTION ISOLATION LEVEL {$isolation->phrase()}";
    return match ($dialectName) {
        'postgres' => [[], [$set]],
        'mysql' => [[$set], []],
        'sqlite' => throw new \RuntimeException(
            "scp tx: SQLite does not support a per-transaction isolation level ('{$isolation->phrase()}'). "
            . 'SQLite isolation is a connection/PRAGMA property (e.g. journal_mode=WAL for snapshot '
            . 'reads), not a BEGIN clause — set it on the connection, and omit '
            . 'TransactionOptions.isolation for SQLite.'
        ),
        default => throw new \RuntimeException("scp tx: unknown dialect '{$dialectName}'"),
    };
}

// ── TransactionOptions (the Phase B public option shape) ──────────────────────

/**
 * Options for a transaction (the Phase B contract; mirrors v1 `TransactionOptions` plus the new
 * `isolation`, and the TS/rust/go/py `TransactionOptions`). Every field is optional with a stable
 * default; the field names + defaults match the other ports EXACTLY (retryOnError=true, retryLimit=3,
 * retryDurationMs=200, rollbackOnly=false, isolation=null). NB this DIFFERS from the v1 defaults
 * (retry OFF, 100 ms) — the v2 Phase B contract (`tx-options.ts`) is the SSoT the 5 ports mirror,
 * and it defaults retry ON with a 200 ms base.
 */
final class TransactionOptions
{
    public function __construct(
        /**
         * Per-transaction isolation level. Issued via {@see isolationPrelude()} on the tx-owned
         * connection (PG: post-BEGIN SET; MySQL: a preceding SET). `null` ⇒ the engine default. SQLite
         * has no per-tx level ⇒ passing this on SQLite is an error.
         */
        public readonly ?IsolationLevel $isolation = null,
        /** Retry the whole tx on a retryable error (deadlock / serialization / connection). Default true. */
        public readonly bool $retryOnError = true,
        /** Max attempts before giving up (the FIRST try counts as attempt 1). Default 3. */
        public readonly int $retryLimit = 3,
        /** Backoff base in ms; attempt k waits `retryDurationMs * 2^(k-1)` (exponential). Default 200. */
        public readonly int $retryDurationMs = 200,
        /**
         * ROLLBACK instead of COMMIT at the end of a SUCCESSFUL body (dry-run / preview): the body runs
         * and its result is returned, but NO change is committed. A body error still ROLLBACKs +
         * re-raises as usual. Default false.
         */
        public readonly bool $rollbackOnly = false,
        /**
         * Override the GLOBAL writer-after-transaction setting FOR THIS TRANSACTION (mirror the TS
         * `TransactionOptions.useWriterAfterTransaction`; v1 parity — `DBModel.transaction` :3103).
         *
         * `false` ⇒ this transaction's COMMIT does NOT arm writer-stickiness, so the reads that follow
         * go straight back to the reader pool instead of being pinned to the writer for
         * `writerStickyDuration`. Use it for a transaction whose writes nobody reads back.
         *
         * `true` (default) ⇒ the GLOBAL setting decides, exactly as before: the arming call lands on
         * the {@see WriterStickyClock}, itself disabled when the deployment configured sticky off — so
         * a per-tx `true` cannot force stickiness ON against a global `false` (v1 `_shouldUseWriterSticky`).
         */
        public readonly bool $useWriterAfterTransaction = true,
    ) {
    }
}

/** The options of a transaction opened with none. @internal */
const DEFAULT_TRANSACTION_OPTIONS = new TransactionOptions();

// ── Retryable-error classification (per dialect) ──────────────────────────────

/**
 * `$error` then every wrapped/caused error reachable via {@see SqlFailure::$wrapped} / `getPrevious()`, so a
 * classifier reaches the driver's own {@see \PDOException}. Cycle-guarded.
 *
 * @return list<\Throwable>
 */
function iterErrorChain(\Throwable $error): array
{
    $out = [];
    $seen = [];
    $cur = $error;
    while ($cur !== null && !in_array(spl_object_id($cur), $seen, true)) {
        $seen[] = spl_object_id($cur);
        $out[] = $cur;
        $next = $cur instanceof SqlFailure ? $cur->wrapped : null;
        $next ??= $cur->getPrevious();
        $cur = $next;
    }
    return $out;
}

/**
 * The SQLSTATE and the driver's own code of `$err`, from the standard `errorInfo` triple `[SQLSTATE,
 * driverCode, driverMessage]`.
 *
 *   - PG: `errorInfo[0]` is the 5-char SQLSTATE (e.g. `40001`); PDO_pgsql sets it on EVERY server
 *     error (including one raised at COMMIT, e.g. a SERIALIZABLE write-skew 40001).
 *   - MySQL: `errorInfo[1]` is the numeric errno (e.g. 1213 ER_LOCK_DEADLOCK); `errorInfo[0]` is a
 *     generic HY000/40001 SQLSTATE, so the errno is the reliable code.
 *
 * @return array{sqlstate:?string, errno:?int}
 */
function pdoErrorCodes(\PDOException $err): array
{
    $info = $err->errorInfo;
    $sqlstate = is_array($info) && isset($info[0]) && is_string($info[0]) && $info[0] !== '' ? $info[0] : null;
    $errno = is_array($info) && isset($info[1]) && is_int($info[1]) ? $info[1] : null;
    return ['sqlstate' => $sqlstate, 'errno' => $errno];
}

/**
 * Does any error in `$error`'s wrapped chain carry a retryable PG SQLSTATE (40001/40P01) or MySQL
 * errno (1213/1205)? Mirrors go `retryableByTypedCode` / python `retryable_by_typed_code`.
 */
function retryableByTypedCode(\Throwable $error): bool
{
    foreach (iterErrorChain($error) as $e) {
        if (!($e instanceof \PDOException)) {
            continue;
        }
        $codes = pdoErrorCodes($e);
        $state = $codes['sqlstate'];
        if ($state === '40001' || $state === '40P01') { // serialization_failure / deadlock_detected
            return true;
        }
        $errno = $codes['errno'];
        if ($errno === 1213 || $errno === 1205) { // ER_LOCK_DEADLOCK / ER_LOCK_WAIT_TIMEOUT
            return true;
        }
    }
    return false;
}

/**
 * Is `$error` a broken/stale connection (retryable via reconnect)? A driver error that carries a code of the
 * server or of the MySQL client is decided by the code: its message can hold any value of the statement. A
 * loss libpq reports has no code of its own (`HY000`, or class 08), and an error of another library has none
 * either; those are decided by the message (the phrasings of `src/connection-errors.ts` and of PDO).
 */
// @implements FR-405
function isConnectionError(\Throwable $error): bool
{
    foreach (iterErrorChain($error) as $e) {
        if ($e instanceof \PDOException) {
            ['sqlstate' => $state, 'errno' => $errno] = pdoErrorCodes($e);
            // CR_SERVER_GONE_ERROR / CR_SERVER_LOST / CR_SERVER_LOST_EXTENDED, admin_shutdown / crash_shutdown
            if (in_array($errno, [2006, 2013, 2055], true) || $state === '57P01' || $state === '57P02') {
                return true;
            }
            if ($errno >= 1000 || ($state !== null && $state !== 'HY000' && !str_starts_with($state, '08'))) {
                return false;
            }
            break;
        }
    }
    $m = $error->getMessage();
    return str_contains($m, 'Connection terminated')
        || str_contains($m, 'Client has encountered a connection error')
        || str_contains($m, 'ECONNRESET')
        || str_contains($m, 'ECONNREFUSED')
        || str_contains($m, 'Connection lost')
        || str_contains($m, 'This socket has been ended by the other party')
        || str_contains($m, 'EPIPE')
        || str_contains($m, 'PROTOCOL_CONNECTION_LOST')
        // PDO_pgsql / PDO_mysql connection-closed phrasings.
        || str_contains($m, 'server closed the connection')
        || str_contains($m, 'connection closed')
        || str_contains($m, 'no connection to the server')
        || str_contains($m, 'Lost connection to')
        || str_contains($m, 'MySQL server has gone away')
        || str_contains($m, 'gone away');
}

/**
 * Is `$error` a RETRYABLE transaction failure — a deadlock, a serialization failure, or a broken
 * connection — for which re-running the whole transaction can succeed? A data conflict (unique/FK/check) is
 * NOT: re-running would fail identically.
 *
 *   - **postgres** SQLSTATE: `40001` serialization_failure, `40P01` deadlock_detected.
 *   - **mysql** errno: `1213` ER_LOCK_DEADLOCK, `1205` ER_LOCK_WAIT_TIMEOUT.
 *   - **connection errors** (either dialect): via {@see isConnectionError()}.
 */
function isRetryableTxError(\Throwable $error): bool
{
    return isConnectionError($error) || retryableByTypedCode($error);
}

/** A statement issued on a transaction's context after the transaction ended. Twin of the TS `TransactionClosedError`. */
final class TransactionClosedError extends \RuntimeException
{
    public function __construct()
    {
        parent::__construct('Query issued after the transaction function settled.');
    }
}

/**
 * The database rolled the transaction back when a statement in it failed, and the body went on: thrown for the next
 * statement, or in place of the body's value. `getPrevious()` is the failure of that statement.
 *
 * `$kind` is {@see SqlFailure::KIND_RETRYABLE} when that failure is (a deadlock), so {@see transaction()} runs the body
 * again as it does for the failure itself; otherwise {@see SqlFailure::KIND_ROLLED_BACK}.
 */
final class TransactionRolledBackError extends \RuntimeException
{
    public readonly string $kind;

    /** @param bool $savepoint the transaction would have stayed open if the statement had run in a savepoint. */
    public function __construct(\Throwable $failure, bool $savepoint = false)
    {
        $this->kind = SqlFailure::of($failure)?->kind === SqlFailure::KIND_RETRYABLE
            ? SqlFailure::KIND_RETRYABLE
            : SqlFailure::KIND_ROLLED_BACK;
        parent::__construct(
            'The transaction was rolled back: a statement in it failed, and nothing was saved. '
            . 'Let that error leave the transaction' . ($savepoint ? ', or run the statement in a savepoint.' : '.'),
            0,
            $failure
        );
    }
}

// ── A write that is not run ───────────────────────────────────────────────────

/**
 * A write that is not run: no SQL is sent, no connection is taken, and no middleware sees it.
 *
 * @internal
 */
abstract class WriteRefusedError extends \RuntimeException
{
    public const KIND = '';
    protected const REASON = '';
    public readonly string $kind;

    public function __construct(public readonly ?string $operation = null, public readonly ?string $model = null)
    {
        $this->kind = static::KIND;
        parent::__construct(
            ($operation === null ? 'A write' : "Write operation \"{$operation}\"")
            . ($model === null ? ' ' : " on {$model} ") . static::REASON
        );
    }
}

/** A write with no transaction open on the connection it would run on. */
final class WriteOutsideTransactionError extends WriteRefusedError
{
    public const KIND = 'write_outside_transaction';
    protected const REASON = 'requires a transaction: call it inside transaction(), or start a transaction on your connection first';
}

/** A write in a read-only scope, such as {@see withWriter()}. */
final class WriteInReadOnlyContextError extends WriteRefusedError
{
    public const KIND = 'write_in_read_only_context';
    protected const REASON = 'is not allowed in a read-only context';
}
