<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * litedbmodel v2 SCP — the **tx-completeness contract** (Phase B / #85, PHP port of
 * `src/scp/tx-options.ts`): the {@see IsolationLevel} enum + per-dialect isolation-level SQL, the
 * {@see TransactionOptions} shape + defaults, the retryable-error classifier
 * ({@see isRetryableTxError()}), and the write=tx guard errors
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
 * ## The typed-code retryable classifier is LOAD-BEARING (go #83 audit lesson)
 *
 * The retryable classification extracts the driver error CODE **TYPED** — a {@see \PDOException}
 * carries the standard `errorInfo` triple `[SQLSTATE, driverCode, driverMessage]`. For PG the
 * SQLSTATE is `errorInfo[0]` (`40001` serialization_failure / `40P01` deadlock_detected); for MySQL
 * the numeric errno is `errorInfo[1]` (`1213` ER_LOCK_DEADLOCK / `1205` ER_LOCK_WAIT_TIMEOUT). This
 * is the PRIMARY, driver-version-independent classifier — it does NOT string-match. The go port's
 * first attempt shipped the typed block as DEAD CODE (the live driver error was flattened to a
 * plain-string failure before it reached the classifier, so only the string-substring fallback ever
 * fired — esp. at COMMIT, where a PG 40001 write-skew or a MySQL 1213 deadlock actually surfaces).
 *
 * For PARITY with rust/go/py the PHP tx runtime maps a raw {@see \PDOException} into the
 * {@see SqlFailure} envelope (retaining the concrete error on `$wrapped` + `getPrevious()` — the go
 * `SqlFailure.Unwrap()` analogue) BEFORE the retry classifier sees it. So the LIVE retry path
 * classifies a PG 40001 / MySQL 1213 THROUGH the envelope, exactly like go/rust/py:
 * {@see isRetryableTxError()} reads the number of the concrete {@see \PDOException} through the wrapped chain
 * ({@see errorNumber()}). A failure that carries a number is decided by it only; the message substrings decide only
 * a type-erased error.
 */

// ── Isolation level (the portable enum + per-dialect SQL) ─────────────────────

/**
 * The three portable SQL isolation levels the tx API exposes (matching the v2 public surface). READ
 * UNCOMMITTED is deliberately NOT offered — neither PG (which silently upgrades it to READ COMMITTED)
 * nor a correctness-minded default wants it, and omitting it keeps the ports' enum identical. The
 * value maps to the canonical SQL phrase via {@see phrase()}.
 */
// @implements TX-10-1
enum IsolationLevel: string
{
    case ReadCommitted = 'read committed';
    case RepeatableRead = 'repeatable read';
    case Serializable = 'serializable';

    /** The canonical SQL phrase for this level (e.g. `SERIALIZABLE`). Mirrors `isolationPhrase`. */
    // @implements TX-10-1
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
 * Split the isolation prelude into `[before-BEGIN, after-BEGIN]` statement lists the driver runs
 * around its own `BEGIN`. Because {@see PdoDriver::beginTx()} issues the plain `BEGIN` itself, the isolation SET is
 * delivered as prelude statements it runs BEFORE (MySQL — the SET scopes the next tx) or AFTER (Postgres — the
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
 * @internal
 */
// @implements TX-10-1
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
// @implements TX-10, TX-10-1, API-1
final class TransactionOptions
{
    /** The options of one transaction; each field has a default. */
    // @implements TX-10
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
         * The connection the transaction runs on, instead of taking one: that of {@see DBModel::acquireConnection()}, or a `\PDO` the
         * application opened (a MySQL one with {@see LiveDb::mysqlFoundRows()}). The transaction does not release it. A connection error on it is not retried, and a deadlock is retried on the same connection.
         * Inside a transaction it is the connection of that transaction, or a failure.
         */
        public readonly AcquiredConnection|\PDO|null $connection = null,
    ) {
    }
}

// ── Retryable-error classification (per dialect) ──────────────────────────────

/**
 * Yield `$error` then every wrapped/caused error reachable via {@see SqlFailure::$wrapped} /
 * `getPrevious()` — so the number of a concrete {@see \PDOException} is read even when it was mapped into
 * a {@see SqlFailure} at COMMIT time. Bounded + cycle-guarded.
 *
 * @return list<\Throwable>
 * @internal
 */
// @implements TX-14
function iterErrorChain(\Throwable $error): array
{
    $out = [];
    $seen = [];
    $cur = $error;
    while ($cur !== null && !in_array(spl_object_id($cur), $seen, true)) {
        $seen[] = spl_object_id($cur);
        $out[] = $cur;
        // `$wrapped` is the explicit retained driver error (go Unwrap() analogue); getPrevious() is set
        // by `new SqlFailure(.., $wrapped)` (which threads it as $previous).
        $next = $cur instanceof SqlFailure ? $cur->wrapped : null;
        $next ??= $cur->getPrevious();
        $cur = $next;
    }
    return $out;
}

/**
 * The PG SQLSTATE + MySQL errno for `$err` if it is a {@see \PDOException}, from the standard
 * `errorInfo` triple `[SQLSTATE, driverCode, driverMessage]`.
 *
 *   - PG: `errorInfo[0]` is the 5-char SQLSTATE (e.g. `40001`); PDO_pgsql sets it on EVERY server
 *     error (including one raised at COMMIT, e.g. a SERIALIZABLE write-skew 40001).
 *   - MySQL: `errorInfo[1]` is the numeric errno (e.g. 1213 ER_LOCK_DEADLOCK); `errorInfo[0]` is a
 *     generic HY000/40001 SQLSTATE, so the errno is the reliable code.
 *
 * @return array{sqlstate:?string, errno:?int}
 * @internal
 */
// @implements TX-14
function pdoErrorCodes(\PDOException $err): array
{
    $info = $err->errorInfo;
    $sqlstate = is_array($info) && isset($info[0]) && is_string($info[0]) && $info[0] !== '' ? $info[0] : null;
    $errno = is_array($info) && isset($info[1]) && is_int($info[1]) ? $info[1] : null;
    return ['sqlstate' => $sqlstate, 'errno' => $errno];
}

/**
 * The number the database gave `$error` (or an error of its chain), with the database it comes from, read
 * from {@see pdoErrorCodes()}: `mysql:<errno>` (pdo_mysql's errno, 1000 and above), `postgres:<SQLSTATE>`
 * (pdo_pgsql's SQLSTATE of a server error), `sqlite:<code>` (pdo_sqlite's result code; pdo_sqlite gives only
 * HY000 / 23000). `null` for an error that carries none (a lost PostgreSQL connection is HY000 with
 * PGRES_FATAL_ERROR 7, an error of the library). The kind of a failure ({@see SqlFailure::fromPdo()}),
 * whether a transaction may run again and whether the connection is lost are all read from it.
 *
 * @internal
 */
// @implements TX-14
function errorNumber(\Throwable $error): ?string
{
    foreach (iterErrorChain($error) as $e) {
        if (!($e instanceof \PDOException)) {
            continue;
        }
        ['sqlstate' => $state, 'errno' => $errno] = pdoErrorCodes($e);
        if ($errno !== null && $errno >= 1000) {
            return "mysql:{$errno}";
        }
        if ($state !== null && $state !== 'HY000' && $state !== '23000') {
            return "postgres:{$state}";
        }
        if ($errno !== null && $errno >= 1 && $errno <= 28 && $errno !== 7) {
            return "sqlite:{$errno}";
        }
    }
    return null;
}

/**
 * What a PostgreSQL / MySQL number ({@see errorNumber()}) says the failure is: a {@see SqlFailure} kind,
 * `connection`, or `null` for a number not in the table.
 *
 * @internal
 */
// @implements TX-14, TX-8-1
function failureOfNumber(string $number): ?string
{
    return match ($number) {
        'postgres:23502', 'postgres:23505', 'postgres:23514', 'postgres:23P01', // not null / unique / check / exclusion
        'mysql:1048', 'mysql:1062', 'mysql:3819' => SqlFailure::KIND_CONSTRAINT, // ER_BAD_NULL_ERROR / ER_DUP_ENTRY / ER_CHECK_CONSTRAINT_VIOLATED
        'postgres:23503', 'mysql:1216', 'mysql:1217', 'mysql:1451', 'mysql:1452' => SqlFailure::KIND_FOREIGN_KEY,
        'postgres:40001', 'postgres:40P01', // serialization_failure / deadlock_detected
        'mysql:1205', 'mysql:1213' => SqlFailure::KIND_RETRYABLE, // ER_LOCK_WAIT_TIMEOUT / ER_LOCK_DEADLOCK
        'postgres:57P01', 'mysql:4031', // admin_shutdown / ER_CLIENT_INTERACTION_TIMEOUT: the server ended the connection
        'mysql:2006', 'mysql:2013' => 'connection', // CR_SERVER_GONE_ERROR / CR_SERVER_LOST
        default => null,
    };
}

/**
 * Is `$error` a broken/stale connection (retryable via reconnect)? A failure the database gave a number
 * ({@see errorNumber()}) is decided by the number; one without a number by a message heuristic matching
 * `src/connection-errors.ts` (`isConnectionError`) plus the PDO_pgsql / PDO_mysql connection-closed
 * phrasings. A dropped/reset/refused connection reconnects on the next attempt (a fresh connection).
 * Mirrors rust/go/py `is_connection_error`.
 */
// @implements TX-8, TX-11, TX-14, API-1
function isConnectionError(\Throwable $error): bool
{
    $number = errorNumber($error);
    if ($number !== null) {
        return failureOfNumber($number) === 'connection';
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
 * connection — for which re-running the whole transaction can succeed? A failure the database gave a
 * number ({@see errorNumber()}: PG SQLSTATE / MySQL errno via {@see \PDOException::$errorInfo}, read
 * through the wrapped chain) is decided by that number only; the v1 message substrings decide only a
 * failure without one (mirrors TS `isRetryableTxError` / rust / go / py). A data conflict
 * (unique/FK/check) is NOT retryable — re-running would fail identically.
 *
 * Codes (per dialect):
 *   - **postgres** SQLSTATE: `40001` serialization_failure, `40P01` deadlock_detected.
 *   - **mysql** errno: `1213` ER_LOCK_DEADLOCK, `1205` ER_LOCK_WAIT_TIMEOUT.
 *   - **connection errors** (either dialect): via {@see isConnectionError()}.
 *
 * @internal
 */
// @implements TX-14, TX-1
function isRetryableTxError(\Throwable $error): bool
{
    if (isConnectionError($error)) {
        return true;
    }
    $number = errorNumber($error);
    if ($number !== null) {
        return failureOfNumber($number) === SqlFailure::KIND_RETRYABLE;
    }
    // A failure without a number: the v1 message substrings (driver-version-independent phrasing).
    $m = $error->getMessage();
    return str_contains($m, 'The transaction might succeed if retried')
        || str_contains($m, 'try restarting transaction')
        || str_contains($m, 'could not serialize access due to concurrent update')
        || str_contains($m, 'could not serialize access')
        || str_contains($m, 'Deadlock found')
        || str_contains($m, 'deadlock detected')
        || str_contains($m, 'Lock wait timeout exceeded');
}

// ── write=tx guards (mirror v1 `checkWriteAllowed`, DBModel.ts:886) ────────────

/**
 * The write=tx guard error: a write issued OUTSIDE a {@see transaction()} boundary. Mirrors v1
 * `WriteOutsideTransactionError` (the TS / rust / go / py analogue). Carries a stable `kind` so the
 * runtime surfaces it uniformly.
 */
// @implements TX-9
final class WriteOutsideTransactionError extends \RuntimeException
{
    public const KIND = 'write_outside_transaction';
    public readonly string $kind;

    /**
     * A write `$operation` (on `$model`) issued outside a transaction. `$ended`: the transaction function ended its
     * transaction with a COMMIT or a ROLLBACK of its own.
     */
    // @implements TX-9
    public function __construct(public readonly string $operation, public readonly ?string $model = null, bool $ended = false)
    {
        $this->kind = self::KIND;
        parent::__construct(sprintf(
            'Write operation "%s"%s requires a transaction. %sUse DBModel::transaction() to wrap write operations.',
            $operation,
            $model === null ? '' : " on {$model}",
            $ended ? 'The function ended its transaction with a COMMIT or a ROLLBACK of its own: open another one. ' : '',
        ));
    }
}

/**
 * The database rolled the transaction back when a statement in it failed, and the body went on: thrown for the next
 * statement (MySQL, SQLite), or in place of the body's value. `getPrevious()` is the failure of that statement; when
 * that one is retryable (a deadlock), {@see transaction()} runs the body again as it does for the failure itself.
 */
// @implements TX-13
final class TransactionRolledBackError extends \RuntimeException
{
    public const KIND = 'transaction_rolled_back';
    public readonly string $kind;

    /**
     * `$failure` is the failure of the statement after which the transaction was rolled back.
     *
     * @param bool $savepoint a savepoint would have kept the transaction (PostgreSQL)
     */
    // @implements TX-13
    public function __construct(\Throwable $failure, bool $savepoint = false)
    {
        $this->kind = self::KIND;
        parent::__construct(
            'The transaction was rolled back: a statement in it failed, and nothing was saved. '
            . 'Let that error leave the transaction' . ($savepoint ? ', or run the statement in a savepoint.' : '.'),
            0,
            $failure
        );
    }
}

/**
 * A statement issued on the context of a transaction that has ended: it would run outside any transaction.
 */
// @implements TX-3
final class TransactionClosedError extends \RuntimeException
{
    public const KIND = 'transaction_closed';
    public readonly string $kind;

    // @implements TX-3
    public function __construct()
    {
        $this->kind = self::KIND;
        parent::__construct('The transaction has ended: a statement on its context would run outside it.');
    }
}

/**
 * The write=tx guard error: a write issued in a READ-ONLY scope. Mirrors v1
 * `WriteInReadOnlyContextError` (the TS / rust / go / py analogue).
 */
// @implements RW-3
final class WriteInReadOnlyContextError extends \RuntimeException
{
    public const KIND = 'write_in_read_only_context';
    public readonly string $kind;

    /** A write `$operation` (on `$model`) issued in a read-only scope. */
    // @implements RW-3
    public function __construct(public readonly string $operation, public readonly ?string $model = null)
    {
        $this->kind = self::KIND;
        parent::__construct(sprintf('Write operation "%s"%s is not allowed in read-only context', $operation, $model === null ? '' : " on {$model}"));
    }
}

/**
 * Enforce the write=tx guard (mirror v1 `DBModel._checkWriteAllowed`, DBModel.ts:886-896, + the TS
 * `checkWriteAllowed` / rust / go / py): a write in a read-only scope → {@see WriteInReadOnlyContextError};
 * a write with NO active transaction → {@see WriteOutsideTransactionError}. Called at every write
 * ENTRY (create/update/delete/upsert/batch) BEFORE any SQL. The order matches v1: read-only is
 * checked FIRST (the more specific rejection).
 *
 * Both facts are the {@see ExecutionContext}'s ({@see checkWrite()}).
 *
 * @internal
 */
// @implements TX-9, RW-3
function checkWriteAllowed(string $operation, ?string $model, bool $inTransaction, bool $readOnly): void
{
    if ($readOnly) {
        throw new WriteInReadOnlyContextError($operation, $model);
    }
    if (!$inTransaction) {
        throw new WriteOutsideTransactionError($operation, $model);
    }
}
