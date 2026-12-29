<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\LiveDb;
use LiteDbModel\Runtime\TransactionOptions;
use PHPUnit\Framework\TestCase;

/**
 * The leaves that take the body as a function (`Leaves::runInTransaction` / `Leaves::runWithWriter`), called as
 * a generated module calls them: the body throws the failure of a leaf it calls as an `OP_FAILED` failure, with
 * the leaf's failure as the previous one.
 */
final class FunctionLeavesTest extends TestCase
{
    private const TBL = 'fn_leaf_php';

    private static function write(string $sql, array $params = []): int
    {
        try {
            return Leaves::writeSQL($sql, $params);
        } catch (\Throwable $e) {
            throw new FunctionLeafFailure('OP_FAILED', 'operation writeSQL failed: ' . $e->getMessage(), $e);
        }
    }

    private static function options(array $fields = []): \stdClass
    {
        return (object) ($fields + ['retryDuration' => null, 'retryLimit' => null, 'retryOnError' => null, 'rollbackOnly' => null]);
    }

    /** @return array{0: string, 1: array{string, int, string, string, string}} */
    private static function database(string $dialect): array
    {
        return $dialect === 'postgres'
            ? ['pgsql', [getenv('TEST_DB_HOST') ?: 'localhost', (int) (getenv('TEST_DB_PORT') ?: '5433'), getenv('TEST_DB_USER') ?: 'testuser', getenv('TEST_DB_PASSWORD') ?: 'testpass', getenv('TEST_DB_NAME') ?: 'testdb']]
            : ['mysql', [getenv('TEST_MYSQL_HOST') ?: '127.0.0.1', (int) (getenv('TEST_MYSQL_PORT') ?: '3307'), getenv('TEST_MYSQL_USER') ?: 'testuser', getenv('TEST_MYSQL_PASSWORD') ?: 'testpass', getenv('TEST_MYSQL_DB') ?: 'testdb']];
    }

    private static function connect(string $dialect): \PDO
    {
        [, $c] = self::database($dialect);
        return $dialect === 'postgres' ? LiveDb::postgres(...$c) : LiveDb::mysql(...$c);
    }

    private static function createTable(\PDO $pdo): void
    {
        $pdo->exec('DROP TABLE IF EXISTS ' . self::TBL);
        $pdo->exec('CREATE TABLE ' . self::TBL . ' (id INT PRIMARY KEY, v INT NOT NULL)');
        $pdo->exec('INSERT INTO ' . self::TBL . ' (id, v) VALUES (1, 0), (2, 0), (3, 0), (4, 0), (5, 0)');
    }

    private static function value(\PDO $pdo, int $id): int
    {
        return (int) $pdo->query('SELECT v FROM ' . self::TBL . " WHERE id = {$id}")->fetchColumn();
    }

    private function skipUnlessLive(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB test skipped');
        }
    }

    /**
     * A deadlock in the first attempt: the body runs again with its argument computed again, and commits. The
     * other transaction runs in a process of its own; it holds four rows, so the database undoes the body's
     * transaction, the smaller one.
     */
    private function deadlockRetried(string $dialect): void
    {
        $pdo = self::connect($dialect);
        self::createTable($pdo);
        [$driver, [$host, $port, $user, $password, $dbname]] = self::database($dialect);
        $code = '$p = new PDO($argv[1], $argv[2], $argv[3], [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);'
            // PostgreSQL aborts the transaction whose check finds the cycle: only the body's checks in time.
            . '$p->beginTransaction(); ' . ($dialect === 'postgres' ? '$p->exec("SET LOCAL deadlock_timeout = \'10s\'"); ' : '')
            . '$p->exec("UPDATE ' . self::TBL . ' SET v = v + 10 WHERE id IN (2, 3, 4, 5)");'
            . 'echo "ready\n"; fgets(STDIN);'
            . '$p->exec("UPDATE ' . self::TBL . ' SET v = v + 100 WHERE id = 1"); $p->commit(); echo "done\n";';
        $other = proc_open([PHP_BINARY, '-r', $code, "{$driver}:host={$host};port={$port};dbname={$dbname}", $user, $password], [['pipe', 'r'], ['pipe', 'w'], ['pipe', 'w']], $pipes);
        try {
            $this->assertSame("ready\n", fgets($pipes[1]));
            $attempts = 0;
            $body = static function () use (&$attempts, $pipes): int {
                $by = ++$attempts;
                self::write('UPDATE ' . self::TBL . ' SET v = v + ? WHERE id = 1', [$by]);
                if ($by === 1) {
                    fwrite($pipes[0], "go\n");
                }
                self::write('UPDATE ' . self::TBL . ' SET v = v + 1 WHERE id = 2');
                return $by;
            };
            $value = Leaves::withTransport(Context::forPdo(self::connect($dialect)), $dialect, static fn () => Leaves::runInTransaction($body, null, self::options(['retryDuration' => 10])));
            $this->assertSame("done\n", fgets($pipes[1]), (string) stream_get_contents($pipes[2]));
            $this->assertSame([2, 2], [$attempts, $value]);
            $this->assertSame(102, self::value($pdo, 1));
            $this->assertSame(11, self::value($pdo, 2));
        } finally {
            foreach ($pipes as $pipe) {
                fclose($pipe);
            }
            proc_close($other);
            $pdo->exec('DROP TABLE IF EXISTS ' . self::TBL);
        }
    }

    // @verifies TX-1, TX-10-01, GEN-3-01, FR-032-02
    public function testTransactionLeafRetriesADeadlock_postgres(): void
    {
        $this->skipUnlessLive();
        $this->deadlockRetried('postgres');
    }

    // @verifies TX-1, TX-10-01, GEN-3-01
    public function testTransactionLeafRetriesADeadlockMysql(): void
    {
        $this->skipUnlessLive();
        $this->deadlockRetried('mysql');
    }

    /** A failure of the body that is not the database's comes out of the leaf as it is; nothing is saved. */
    // @verifies GEN-3-01, FR-007-01, FR-007-02
    public function testTransactionLeafKeepsTheBodyFailure_postgres(): void
    {
        $this->skipUnlessLive();
        $pdo = self::connect('postgres');
        self::createTable($pdo);
        $overflow = new FunctionLeafFailure('INT_OVERFLOW', 'integer overflow');
        try {
            Leaves::withTransport(Context::forPdo(self::connect('postgres')), 'postgres', static fn () => Leaves::runInTransaction(static function () use ($overflow): int {
                self::write('UPDATE ' . self::TBL . ' SET v = 5 WHERE id = 1');
                throw $overflow;
            }));
            $this->fail('the transaction leaf returned');
        } catch (FunctionLeafFailure $e) {
            $this->assertSame($overflow, $e);
            $this->assertSame('INT_OVERFLOW', $e->failureCode);
        } finally {
            $saved = self::value($pdo, 1);
            $pdo->exec('DROP TABLE IF EXISTS ' . self::TBL);
        }
        $this->assertSame(0, $saved);
    }

    /** The record's fields it leaves `null` (or no record) keep the defaults the TypeScript transaction has. */
    // @verifies TX-10-01, GEN-3-01
    public function testTransactionLeafOptionsKeepTheDefaults(): void
    {
        $d = new TransactionOptions();
        $this->assertSame([true, 3, 200, false], [$d->retryOnError, $d->retryLimit, $d->retryDurationMs, $d->rollbackOnly]);
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE ' . self::TBL . ' (id INTEGER PRIMARY KEY, v INTEGER NOT NULL)');
        $pdo->exec('INSERT INTO ' . self::TBL . ' (id, v) VALUES (1, 0)');
        $ctx = Context::forPdo($pdo);
        $write = static fn (): int => self::write('UPDATE ' . self::TBL . ' SET v = 7 WHERE id = 1');
        // rollbackOnly set, the other fields null: the body's result comes back and nothing is saved.
        $this->assertSame(1, Leaves::withTransport($ctx, 'sqlite', static fn () => Leaves::runInTransaction($write, null, self::options(['rollbackOnly' => true]))));
        $this->assertSame(0, self::value($pdo, 1));
        $this->assertSame(1, Leaves::withTransport($ctx, 'sqlite', static fn () => Leaves::runInTransaction($write)));
        $this->assertSame(7, self::value($pdo, 1));
        $this->assertSame('read', Leaves::withTransport($ctx, 'sqlite', static fn () => Leaves::runWithWriter(static fn (): string => 'read')));
    }
}

/** The failure a generated module throws (its `BehaviorError`): a code, a message and the previous failure. */
final class FunctionLeafFailure extends \RuntimeException
{
    public function __construct(public readonly string $failureCode, string $message, ?\Throwable $previous = null)
    {
        parent::__construct($message, 0, $previous);
    }
}
