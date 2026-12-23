<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\Rt;
use LiteDbModel\Runtime\SqlFailure;
use LiteDbModel\Runtime\TransactionOptions;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\isConnectionError;
use function LiteDbModel\Runtime\isRetryableTxError;
use function LiteDbModel\Runtime\transaction;

/** How a failure of each database is classified, and which are worth a retry. */
final class SqlFailureLiveTest extends TestCase
{
    use LiveDatabases;

    protected function setUp(): void
    {
        self::defineBehaviorError();
    }

    /** @dataProvider dialects */
    public function testAViolationNamesItsConstraint(string $dialect): void
    {
        $db = self::connect($dialect);
        if ($dialect === 'sqlite') {
            $db->exec('PRAGMA foreign_keys = ON');
        }
        $parent = self::table($db, 'fail_p', 'id INTEGER PRIMARY KEY');
        $t = self::table($db, 'fail_c', "id INTEGER PRIMARY KEY, email VARCHAR(80) NOT NULL UNIQUE, n INTEGER CHECK (n > 0), parent_id INTEGER, FOREIGN KEY (parent_id) REFERENCES {$parent}(id)");
        $ctx = Context::forPdo($db);
        $insert = "INSERT INTO {$t} (id, email, n, parent_id) VALUES (?, ?, ?, ?)";
        Leaves::withTransport($ctx, $dialect, static function () use ($ctx, $dialect, $db, $insert, $parent, $t): void {
            self::tx($db, $dialect, static function () use ($insert, $parent): void {
                Rt::exec("INSERT INTO {$parent} (id) VALUES (?)", [1]);
                Rt::exec($insert, [1, 'a@x', 1, 1]);
            });
            $cases = [
                [SqlFailure::KIND_CONSTRAINT, SqlFailure::UNIQUE, $insert, [2, 'a@x', 1, 1]],
                [SqlFailure::KIND_CONSTRAINT, SqlFailure::UNIQUE, $insert, [1, 'b@x', 1, 1]],
                [SqlFailure::KIND_CONSTRAINT, SqlFailure::NOT_NULL, $insert, [2, null, 1, 1]],
                [SqlFailure::KIND_CONSTRAINT, SqlFailure::CHECK, $insert, [2, 'b@x', -1, 1]],
                [SqlFailure::KIND_FOREIGN_KEY, SqlFailure::FOREIGN_KEY, $insert, [2, 'b@x', 1, 99]],
                [SqlFailure::KIND_FOREIGN_KEY, SqlFailure::FOREIGN_KEY, "DELETE FROM {$parent} WHERE id = ?", [1]],
                [SqlFailure::KIND_DRIVER, null, "SELECT * FROM {$t}_absent", []],
            ];
            foreach ($cases as [$kind, $constraint, $sql, $params]) {
                // Through a generated module, a statement on the \PDO, and a transaction.
                $generated = self::errorOf(static fn () => self::tx($db, $dialect, static fn () => self::step('n0', static fn () => Rt::exec($sql, $params))));
                self::assertInstanceOf(\BehaviorContractsNative\BehaviorError::class, $generated);
                $direct = self::errorOf(static fn () => $db->prepare($sql)->execute($params));
                $inTransaction = self::errorOf(static fn () => transaction($ctx, static fn () => $db->prepare($sql)->execute($params), new TransactionOptions(), $dialect));
                self::assertInstanceOf(SqlFailure::class, $inTransaction);
                self::assertSame($inTransaction, SqlFailure::of($inTransaction));
                foreach ([$generated, $direct, $inTransaction] as $thrown) {
                    $failure = SqlFailure::of($thrown);
                    self::assertSame([$kind, $constraint, 'fail'], [$failure->kind, $failure->constraint, $failure->policy], $thrown->getMessage());
                    self::assertInstanceOf(\PDOException::class, $failure->wrapped);
                    self::assertSame($failure->wrapped, $failure->getPrevious());
                    self::assertSame($dialect === 'sqlite', $failure->sqliteCode !== null);
                    self::assertSame(($dialect === 'sqlite' ? "[{$failure->sqliteCode}] " : '') . $failure->wrapped->getMessage(), $failure->getMessage());
                }
                self::assertSame($generated->getPrevious(), SqlFailure::of($generated)->wrapped);
            }
        });
    }

    public function testAnErrorThatIsNotADatabaseFailureHasNone(): void
    {
        self::assertNull(SqlFailure::of(new \RuntimeException('UNIQUE constraint failed')));
        self::assertNull(SqlFailure::of(new \BehaviorContractsNative\BehaviorError('TYPE_MISMATCH', 'm', [])));
    }

    /** A busy SQLite database, and a MySQL lock wait. */
    public function testALockIsRetryable(): void
    {
        $file = tempnam(sys_get_temp_dir(), 'scp');
        $open = static fn (): \PDO => new \PDO("sqlite:{$file}", null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION, \PDO::ATTR_TIMEOUT => 0]);
        [$one, $two] = [$open(), $open()];
        $one->exec('CREATE TABLE t (id INTEGER)');
        $one->exec('BEGIN IMMEDIATE');
        $failure = SqlFailure::of(self::errorOf(static fn () => $two->exec('INSERT INTO t VALUES (1)')));
        self::assertSame([SqlFailure::KIND_RETRYABLE, 'retry', 'SQLITE_BUSY', null], [$failure->kind, $failure->policy, $failure->sqliteCode, $failure->constraint]);
        $one->exec('ROLLBACK');
        unlink($file);

        [$one, $two] = [self::connect('mysql'), self::connect('mysql')];
        $t = self::table($one, 'lock', 'id INTEGER PRIMARY KEY');
        $one->exec("INSERT INTO {$t} VALUES (1)");
        $two->exec('SET innodb_lock_wait_timeout = 1');
        $one->exec('BEGIN');
        $one->exec("DELETE FROM {$t}");
        $failure = SqlFailure::of(self::errorOf(static fn () => $two->exec("DELETE FROM {$t}")));
        $one->exec('ROLLBACK');
        self::assertSame([SqlFailure::KIND_RETRYABLE, 'retry', null], [$failure->kind, $failure->policy, $failure->sqliteCode]);
    }

    /**
     * A message can hold any value of the statement, so what it spells does not make the failure one to retry.
     *
     * @dataProvider dialects
     */
    public function testAValueInTheMessageDoesNotCauseARetry(string $dialect): void
    {
        $db = self::connect($dialect);
        $t = self::table($db, 'retry', 'code VARCHAR(80) PRIMARY KEY');
        $ctx = Context::forPdo($db);
        foreach (['40001', 'x1213', 'Deadlock found', 'gone away', 'server closed the connection', 'no connection to the server', 'Lost connection to'] as $value) {
            $attempts = 0;
            Leaves::withTransport($ctx, $dialect, static function () use ($db, $ctx, $dialect, $t, $value, &$attempts): void {
                self::tx($db, $dialect, static fn () => Rt::exec("INSERT INTO {$t} (code) VALUES (?)", [$value]));
                $insert = static function () use ($t, $value, &$attempts): void {
                    $attempts++;
                    Rt::exec("INSERT INTO {$t} (code) VALUES (?)", [$value]);
                };
                $e = self::errorOf(static fn () => transaction($ctx, $insert, new TransactionOptions(retryDurationMs: 0), $dialect));
                if ($dialect !== 'sqlite') {
                    self::assertStringContainsString($value, $e->getMessage());
                }
                self::assertSame([false, false], [isConnectionError($e), isRetryableTxError($e)]);
            });
            self::assertSame(1, $attempts, $value);
        }
        self::assertFalse(isRetryableTxError(new \RuntimeException('order 1213 of 40001')));
    }

    /** @dataProvider servers */
    public function testALostConnectionIsAConnectionError(string $dialect, string $id, string $kill): void
    {
        $db = self::connect($dialect);
        self::connect($dialect)->exec($kill . '(' . $db->query("SELECT {$id}")->fetchColumn() . ')');
        usleep(200_000);
        $e = self::errorOf(static fn () => self::on($db, $dialect, static fn () => Rt::query('SELECT 1', [], ['a'])));
        self::assertTrue(isConnectionError($e), $e->getMessage());
        self::assertSame(SqlFailure::KIND_DRIVER, SqlFailure::of($e)->kind);
        $e = self::errorOf(static fn () => $db->exec('SELECT 1')); // now the driver knows
        self::assertTrue(isConnectionError($e), $e->getMessage());
    }

    /** @return array<string, array{0: string, 1: string, 2: string}> */
    public static function servers(): array
    {
        return ['postgres' => ['postgres', 'pg_backend_pid()', 'SELECT pg_terminate_backend'], 'mysql' => ['mysql', 'CONNECTION_ID()', 'KILL ']];
    }
}
