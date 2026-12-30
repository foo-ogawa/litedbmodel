<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\Middleware;
use LiteDbModel\Runtime\TransactionClosedError;
use PHPUnit\Framework\TestCase;

/**
 * DBModel::closeAllPools() on PostgreSQL and MySQL: the server no longer has the sessions of the library.
 * Set LITEDBMODEL_SKIP_LIVE=1 to skip.
 */
final class CloseAllPoolsLiveTest extends TestCase
{
    protected function setUp(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — offline, pure-unit suite only');
        }
    }

    // @verifies CONF-4-01, CONF-4, FR-041-01
    public function testCloseAllPoolsEndsTheSessions_postgres(): void
    {
        $host = getenv('TEST_DB_HOST') ?: 'localhost';
        $port = (int) (getenv('TEST_DB_PORT') ?: '5433');
        $name = getenv('TEST_DB_NAME') ?: 'testdb';
        $user = getenv('TEST_DB_USER') ?: 'testuser';
        $password = getenv('TEST_DB_PASSWORD') ?: 'testpass';
        $this->closesTheSessions(
            ['driver' => 'postgres', 'host' => $host, 'port' => $port, 'database' => $name, 'user' => $user, 'password' => $password],
            'SELECT pg_backend_pid() AS id',
            new \PDO("pgsql:host=$host;port=$port;dbname=$name", $user, $password),
            'SELECT COUNT(*) FROM pg_stat_activity WHERE pid = ?',
        );
    }

    // @verifies CONF-4-01, CONF-4, FR-041-01
    public function testCloseAllPoolsEndsTheSessions_mysql(): void
    {
        $host = getenv('TEST_MYSQL_HOST') ?: '127.0.0.1';
        $port = (int) (getenv('TEST_MYSQL_PORT') ?: '3307');
        $name = getenv('TEST_MYSQL_DB') ?: 'testdb';
        $user = getenv('TEST_MYSQL_USER') ?: 'testuser';
        $password = getenv('TEST_MYSQL_PASSWORD') ?: 'testpass';
        $this->closesTheSessions(
            ['driver' => 'mysql', 'host' => $host, 'port' => $port, 'database' => $name, 'user' => $user, 'password' => $password],
            'SELECT CONNECTION_ID() AS id',
            new \PDO("mysql:host=$host;port=$port;dbname=$name", $user, $password),
            'SELECT COUNT(*) FROM information_schema.processlist WHERE id = ?',
        );
    }

    /** @param array<string,mixed> $config */
    private function closesTheSessions(array $config, string $idSql, \PDO $probe, string $countSql): void
    {
        DBModel::setConfig($config);
        DBModel::createDBBase($config, ['connection' => 'second']);
        // A failure the application keeps holds the connection in its trace.
        $kept = null;
        try {
            Middleware::run(static fn () => DBModel::transaction(static function (): void {
                DBModel::execute('SELECT id FROM no_such_table');
            }));
        } catch (\Exception $kept) {
        }
        $this->assertNotNull($kept);
        $ids = Middleware::run(static fn (): array => [
            Leaves::executeSQL($idSql, [])[0]->id,
            Leaves::executeSQL($idSql, [], opts: (object) ['db' => 'second', 'parts' => null, 'guard' => null, 'cast' => null])[0]->id,
        ]);
        $count = $probe->prepare($countSql);
        $sessions = static function (mixed $id) use ($count): int {
            $count->execute([$id]);
            return (int) $count->fetchColumn();
        };
        foreach ($ids as $id) {
            $this->assertSame(1, $sessions($id));
        }

        DBModel::closeAllPools();
        foreach ($ids as $id) {
            // The server ends a session a moment after the client closes it.
            $until = microtime(true) + 5;
            while ($sessions($id) !== 0 && microtime(true) < $until) {
                usleep(10_000);
            }
            $this->assertSame(0, $sessions($id));
        }
        try {
            Middleware::run(static fn (): array => Leaves::executeSQL('SELECT 1', []));
            $this->fail('a statement after closeAllPools ran');
        } catch (\LogicException $e) {
            $this->assertStringContainsString('no database configured', $e->getMessage());
        }

        // In a transaction, the connection it holds is closed with them: nothing of it is saved, and it says so.
        DBModel::setConfig($config);
        try {
            Middleware::run(static fn () => DBModel::transaction(static fn () => DBModel::setConfig($config)));
            $this->fail('a transaction whose connection was closed ended with success');
        } catch (TransactionClosedError) {
        }

        // The same of a named database, before a statement of the transaction ran.
        $second = DBModel::createDBBase($config, ['connection' => 'second']);
        try {
            Middleware::run(static fn () => $second->transaction(static function () use ($config, $second): void {
                DBModel::createDBBase($config, ['connection' => 'second']);
                $second->execute('SELECT 1 AS one');
            }));
            $this->fail('a statement ran on a connection that was closed');
        } catch (TransactionClosedError) {
        }

        DBModel::setConfig($config);
        $this->assertCount(1, Middleware::run(static fn (): array => Leaves::executeSQL('SELECT 1 AS one', [])));
        DBModel::closeAllPools();
    }
}
