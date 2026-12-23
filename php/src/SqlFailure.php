<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * litedbmodel v2 SCP — Error Mapping (PHP port of src/scp/errors.ts, WS7d #33; spec §11 item 5).
 *
 * Classifies a PDO driver error of any of the three databases as a {@link SqlFailure}: a stable `kind`, the bc
 * Execution-Plan Policy Kind the runtime honors (fail / retry), which constraint was violated, and the driver's
 * own error. {@see of()} classifies whatever a call threw; {@see transaction()} throws one.
 *
 * The classification reads the error's CODE — PostgreSQL's SQLSTATE, MySQL's errno, SQLite's result code. PDO
 * answers SQLite's basic result code only, so which constraint a SQLite violation is comes from the driver's
 * message, which has no values in it.
 */
final class SqlFailure extends \RuntimeException
{
    public const KIND_CONSTRAINT = 'constraint_violation';
    public const KIND_FOREIGN_KEY = 'foreign_key_violation';
    public const KIND_RETRYABLE = 'retryable';
    public const KIND_DRIVER = 'driver_error';
    public const KIND_ROLLED_BACK = 'transaction_rolled_back';

    public const UNIQUE = 'unique';
    public const FOREIGN_KEY = 'foreign_key';
    public const NOT_NULL = 'not_null';
    public const CHECK = 'check';

    /** PostgreSQL SQLSTATE / MySQL errno => the constraint it reports. */
    private const CODES = [
        '23505' => self::UNIQUE, 1062 => self::UNIQUE, 1022 => self::UNIQUE, 1169 => self::UNIQUE, 1586 => self::UNIQUE,
        '23503' => self::FOREIGN_KEY, '23001' => self::FOREIGN_KEY,
        1451 => self::FOREIGN_KEY, 1452 => self::FOREIGN_KEY, 1216 => self::FOREIGN_KEY, 1217 => self::FOREIGN_KEY,
        '23502' => self::NOT_NULL, 1048 => self::NOT_NULL, 1364 => self::NOT_NULL,
        '23514' => self::CHECK, 3819 => self::CHECK, 4025 => self::CHECK,
    ];

    /**
     * @param string|null $sqliteCode the `SQLITE_*` code of a SQLite failure, else null.
     * @param \Throwable|null $wrapped the driver's own error (a {@see \PDOException}), also `getPrevious()`;
     *        null for a failure made from a code.
     * @param string|null $constraint which constraint a violation is of ({@see UNIQUE} / {@see FOREIGN_KEY} /
     *        {@see NOT_NULL} / {@see CHECK}); null for another failure, or when the driver does not say.
     */
    public function __construct(
        public readonly string $kind,
        public readonly string $policy,
        public readonly ?string $sqliteCode,
        string $message,
        public readonly ?\Throwable $wrapped = null,
        public readonly ?string $constraint = null,
    ) {
        parent::__construct($message, 0, $wrapped);
    }

    /**
     * The database failure behind an error a call threw — a generated module's `BehaviorError`, the
     * `\PDOException` of a statement, or the SqlFailure of a {@see transaction()} — or null when it is not one. A
     * write that was refused ({@see WriteOutsideTransactionError}, {@see WriteInReadOnlyContextError}) and a
     * transaction the database rolled back ({@see TransactionRolledBackError}) are one, with their own `$kind`.
     */
    // @implements FR-402
    public static function of(\Throwable $e): ?self
    {
        foreach (iterErrorChain($e) as $cause) {
            if ($cause instanceof self) {
                return $cause;
            }
            if ($cause instanceof \PDOException) {
                return self::fromPdo($cause);
            }
            if ($cause instanceof WriteRefusedError) {
                return new self($cause->kind, 'fail', null, $cause->getMessage(), $cause);
            }
            if ($cause instanceof TransactionRolledBackError) {
                $policy = $cause->kind === self::KIND_RETRYABLE ? 'retry' : 'fail';
                return new self($cause->kind, $policy, null, $cause->getMessage(), $cause);
            }
        }
        return null;
    }

    /** Map a caught PDO error to a SqlFailure, with the error as `$wrapped`. */
    public static function fromPdo(\PDOException $e): self
    {
        $message = $e->getMessage();
        ['sqlstate' => $sqlstate, 'errno' => $errno] = pdoErrorCodes($e);
        $sqlite = self::sqliteCode($errno, $message);
        if ($sqlite !== null) {
            return self::fromCode($sqlite, $message, $e);
        }
        $constraint = self::CODES[$sqlstate ?? ''] ?? self::CODES[$errno ?? ''] ?? null;
        if ($constraint !== null || str_starts_with($sqlstate ?? '', '23')) {
            $kind = $constraint === self::FOREIGN_KEY ? self::KIND_FOREIGN_KEY : self::KIND_CONSTRAINT;
            return new self($kind, 'fail', null, $message, $e, $constraint);
        }
        return retryableByTypedCode($e)
            ? new self(self::KIND_RETRYABLE, 'retry', null, $message, $e)
            : new self(self::KIND_DRIVER, 'fail', null, $message, $e);
    }

    /**
     * Build a SqlFailure from a resolved `SQLITE_*` code + message (errors.ts `mapSqliteError` code path). The
     * message embeds the `[SQLITE_*]` tag.
     */
    // @implements FR-401
    public static function fromCode(string $code, string $message, ?\Throwable $wrapped = null): self
    {
        $tagged = "[{$code}] {$message}";
        if ($code === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
            return new self(self::KIND_FOREIGN_KEY, 'fail', $code, $tagged, $wrapped, self::FOREIGN_KEY);
        }
        if (str_starts_with($code, 'SQLITE_CONSTRAINT')) {
            $constraint = match (true) {
                stripos($message, 'UNIQUE constraint failed') !== false => self::UNIQUE,
                stripos($message, 'NOT NULL constraint failed') !== false => self::NOT_NULL,
                stripos($message, 'CHECK constraint failed') !== false => self::CHECK,
                default => null,
            };
            return new self(self::KIND_CONSTRAINT, 'fail', $code, $tagged, $wrapped, $constraint);
        }
        if ($code === 'SQLITE_BUSY' || $code === 'SQLITE_LOCKED') {
            return new self(self::KIND_RETRYABLE, 'retry', $code, $tagged, $wrapped);
        }
        return new self(self::KIND_DRIVER, 'fail', $code, $tagged, $wrapped);
    }

    /**
     * The `SQLITE_*` code of a PDO_sqlite error, or null for another driver's. SQLite's result codes are 1 to 101,
     * MySQL's errnos start at 1000, and PDO_pgsql answers 7 (libpq's fatal error) for every PostgreSQL error.
     */
    private static function sqliteCode(?int $errno, string $message): ?string
    {
        if ($errno === null || $errno <= 0 || $errno === 7 || $errno > 101) {
            return null;
        }
        return match ($errno) {
            19 => stripos($message, 'FOREIGN KEY constraint failed') !== false ? 'SQLITE_CONSTRAINT_FOREIGNKEY' : 'SQLITE_CONSTRAINT',
            5 => 'SQLITE_BUSY',
            6 => 'SQLITE_LOCKED',
            default => 'SQLITE_ERROR',
        };
    }
}
