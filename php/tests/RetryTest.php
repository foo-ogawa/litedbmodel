<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Middleware;
use PHPUnit\Framework\TestCase;

/**
 * How often a transaction runs again, on a file of SQLite. It has no connection to lose and no deadlock: the function of
 * the transaction fails as with one, and what runs again is the same on every database.
 */
final class RetryTest extends TestCase
{
    // @verifies FR-032-02, FR-032-04
    public function testATransactionRunsAgainTheTimesThatAreSet_sqlite(): void
    {
        $file = (string) tempnam(sys_get_temp_dir(), 'lm-');
        // Writes a row in each run, which then fails with the next of $failures; gives when each run began, and the failure
        $tried = static function (\Throwable ...$failures): array {
            $at = [];
            try {
                DBModel::transaction(static function () use (&$at, $failures): void {
                    $at[] = hrtime(true) / 1e6;
                    DBModel::execute('INSERT INTO retry (run) VALUES (' . count($at) . ')');
                    if (isset($failures[count($at) - 1])) {
                        throw $failures[count($at) - 1];
                    }
                }, ['retryLimit' => 3, 'retryDurationMs' => 40]);
            } catch (\RuntimeException $failure) {
                return [$at, $failure];
            }
            return [$at, null];
        };
        try {
            DBModel::setConfig(['driver' => 'sqlite', 'database' => $file]);
            Middleware::run(function () use ($tried): void {
                DBModel::execute('CREATE TABLE retry (run INT)');
                [$lost, $deadlock] = [new \RuntimeException('server closed the connection unexpectedly'), new \RuntimeException('deadlock detected')];
                [$at, $failure] = $tried($lost, $deadlock);
                $this->assertNull($failure);
                $this->assertCount(3, $at);
                $this->assertGreaterThanOrEqual(40, $at[1] - $at[0]);
                $this->assertGreaterThanOrEqual(80, $at[2] - $at[1]);
                [$at, $failure] = $tried($deadlock, $deadlock, $deadlock);
                $this->assertSame($deadlock, $failure);
                $this->assertCount(3, $at);
                $this->assertSame([3], array_map(static fn (object $row): int => $row->run, DBModel::query('SELECT run FROM retry')));
            });
        } finally {
            unlink($file);
        }
    }
}
