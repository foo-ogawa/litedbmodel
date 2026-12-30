<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\Middleware;
use LiteDbModel\Runtime\SqlFailure;
use PHPUnit\Framework\TestCase;

/**
 * A write on a SQLite file that another process is writing: the statement waits for the lock as long as the
 * busy timeout of its connection, which `timeout` of the configuration sets.
 */
final class SqliteOverlapTest extends TestCase
{
    /** Takes the write lock, says so, and commits after the microseconds it is given. */
    private const HOLDER = <<<'PHP'
        $pdo = new PDO('sqlite:' . $argv[1]);
        $pdo->exec('BEGIN IMMEDIATE');
        $pdo->exec("INSERT INTO t VALUES ('holder')");
        echo "locked\n";
        usleep((int) $argv[2]);
        $pdo->exec('COMMIT');
        PHP;

    private string $file;

    protected function setUp(): void
    {
        $this->file = tempnam(sys_get_temp_dir(), 'lm');
        (new \PDO("sqlite:{$this->file}"))->exec('CREATE TABLE t (v TEXT)');
    }

    protected function tearDown(): void
    {
        DBModel::closeAllPools();
        @unlink($this->file);
    }

    // @verifies TX-12-01, TX-12
    public function testAWriteOnSqliteWaitsForTheWriteOfAnotherProcess(): void
    {
        DBModel::setConfig(['driver' => 'sqlite', 'database' => $this->file, 'timeout' => 10]);
        $holder = $this->holdTheWriteLock(300_000);
        $started = microtime(true);
        $this->write();
        $this->assertGreaterThan(0.1, microtime(true) - $started);
        proc_close($holder);
        $this->assertSame(['holder', 'writer'], $this->saved());
    }

    // @verifies TX-12-01, TX-12
    public function testAWriteOnSqliteFailsAfterTheTimeoutOfTheConfiguration(): void
    {
        DBModel::setConfig(['driver' => 'sqlite', 'database' => $this->file, 'timeout' => 1]);
        $holder = $this->holdTheWriteLock(5_000_000);
        $started = microtime(true);
        try {
            $this->write();
            $this->fail('the write on the locked database ran');
        } catch (SqlFailure $e) {
            $this->assertSame('SQLITE_BUSY', $e->sqliteCode);
            $this->assertSame([SqlFailure::KIND_RETRYABLE, 'retry'], [$e->kind, $e->policy]);
        } finally {
            proc_terminate($holder);
            proc_close($holder);
        }
        $this->assertLessThan(4.0, microtime(true) - $started);
    }

    // @verifies TX-12
    public function testTheDefaultBusyTimeoutOfSetConfigOnSqlite(): void
    {
        DBModel::setConfig(['driver' => 'sqlite', 'database' => $this->file]);
        $rows = Middleware::run(static fn (): array => Leaves::executeSQL('PRAGMA busy_timeout', []));
        // PDO's own, 60 seconds.
        $this->assertSame(60000, (int) $rows[0]->timeout);
    }

    /** One attempt of a transaction that writes one row. */
    private function write(): void
    {
        DBModel::transaction(static fn (): int => Leaves::runSQL('INSERT INTO t VALUES (?)', ['writer']), ['retryOnError' => false]);
    }

    /** A process that holds the write lock of the database for `$microseconds`. @return resource */
    private function holdTheWriteLock(int $microseconds)
    {
        $process = proc_open([PHP_BINARY, '-r', self::HOLDER, '--', $this->file, (string) $microseconds], [1 => ['pipe', 'w']], $pipes);
        $this->assertSame("locked\n", fgets($pipes[1]));
        fclose($pipes[1]);
        return $process;
    }

    /** @return list<string> the rows, read by a connection of the test's own */
    private function saved(): array
    {
        return (new \PDO("sqlite:{$this->file}"))->query('SELECT v FROM t ORDER BY v')->fetchAll(\PDO::FETCH_COLUMN);
    }
}
