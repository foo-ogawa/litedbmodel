<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Middleware;
use PHPUnit\Framework\Attributes\RunInSeparateProcess;
use PHPUnit\Framework\TestCase;

/** PDO cannot stop a statement of SQLite: `queryTimeout` is accepted, and the log says once that it is not applied. */
final class SqliteQueryTimeoutTest extends TestCase
{
    /** Counts for several seconds. */
    private const LONG = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 30000000) SELECT count(*) AS n FROM c';

    // The log says it once in a process: another test may have had it said.
    // @verifies FR-040-07
    #[RunInSeparateProcess]
    public function testQueryTimeoutIsLoggedOnceAndAStatementOverItRunsToItsEnd_sqlite(): void
    {
        $log = tempnam(sys_get_temp_dir(), 'log');
        $before = ini_set('error_log', $log);
        try {
            DBModel::setConfig(['driver' => 'sqlite', 'database' => ':memory:', 'queryTimeout' => 1]);
            $start = microtime(true);
            $rows = Middleware::run(static fn () => DBModel::query(self::LONG));
            $this->assertGreaterThan(1.0, microtime(true) - $start);
            $this->assertSame(30000000, (int) $rows[0]->n);
            Middleware::run(static fn () => DBModel::query('SELECT 1'));
            $this->assertSame(1, substr_count((string) file_get_contents($log), 'queryTimeout is not applied to SQLite'));
        } finally {
            ini_set('error_log', (string) $before);
            unlink($log);
        }
    }
}
