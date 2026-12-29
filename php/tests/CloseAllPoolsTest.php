<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\Middleware;
use PHPUnit\Framework\TestCase;

/** DBModel::closeAllPools() on SQLite. */
final class CloseAllPoolsTest extends TestCase
{
    // @verifies CONF-4-01, CONF-4, FR-041-01
    public function testCloseAllPoolsClosesTheDatabases_sqlite(): void
    {
        // In WAL mode SQLite removes the -wal file when the last connection of the database closes.
        $files = [tempnam(sys_get_temp_dir(), 'lm'), tempnam(sys_get_temp_dir(), 'lm')];
        foreach ($files as $file) {
            $seed = new \PDO("sqlite:$file");
            $seed->exec('PRAGMA journal_mode = WAL');
            $seed->exec('CREATE TABLE t (v TEXT)');
            unset($seed);
        }
        DBModel::setConfig(['driver' => 'sqlite', 'database' => $files[0]]);
        DBModel::createDBBase(['driver' => 'sqlite', 'database' => $files[1]], ['connection' => 'second']);
        $read = static fn (): array => Middleware::run(static fn (): array => [
            Leaves::executeSQL('SELECT COUNT(*) AS n FROM t', []),
            Leaves::executeSQL('SELECT COUNT(*) AS n FROM t', [], opts: (object) ['db' => 'second', 'parts' => null, 'guard' => null, 'cast' => null]),
        ]);
        $read();
        foreach ($files as $file) {
            $this->assertFileExists("$file-wal");
        }

        DBModel::closeAllPools();
        clearstatcache();
        foreach ($files as $file) {
            $this->assertFileDoesNotExist("$file-wal");
        }
        try {
            $read();
            $this->fail('a statement after closeAllPools ran');
        } catch (\LogicException $e) {
            $this->assertStringContainsString('no database configured', $e->getMessage());
        }
        DBModel::closeAllPools();

        DBModel::setConfig(['driver' => 'sqlite', 'database' => $files[0]]);
        $this->assertCount(1, Middleware::run(static fn (): array => Leaves::executeSQL('SELECT COUNT(*) AS n FROM t', [])));
        DBModel::closeAllPools();
    }
}
