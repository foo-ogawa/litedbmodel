<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\LiveDb;
use LiteDbModel\Runtime\TransactionOptions;
use LiteDbModel\Runtime\TransactionRolledBackError;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\currentContext;
use function LiteDbModel\Runtime\execute as seamExecute;
use function LiteDbModel\Runtime\run as seamRun;
use function LiteDbModel\Runtime\transaction;

/**
 * A transaction whose body catches the failure of a statement and goes on, after the database undid the transaction:
 * `transaction()` throws {@see TransactionRolledBackError}, and nothing of it is saved. The PostgreSQL and MySQL legs
 * need the live PG (:5433) and MySQL (:3307).
 */
final class TransactionRolledBackLiveTest extends TestCase
{
    private const TBL = 'rolled_back_php';

    // @verifies TX-13, TX-13-01
    public function testPostgresCommitAnsweredRollbackFailsAndSavesNothing(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB test skipped');
        }
        $pdo = LiveDb::postgres(
            getenv('TEST_DB_HOST') ?: 'localhost',
            (int) (getenv('TEST_DB_PORT') ?: '5433'),
            getenv('TEST_DB_USER') ?: 'testuser',
            getenv('TEST_DB_PASSWORD') ?: 'testpass',
            getenv('TEST_DB_NAME') ?: 'testdb',
        );
        $pdo->exec('DROP TABLE IF EXISTS ' . self::TBL);
        $pdo->exec('CREATE TABLE ' . self::TBL . ' (id INT PRIMARY KEY)');
        $pdo->exec('INSERT INTO ' . self::TBL . ' (id) VALUES (1)');
        try {
            $ctx = Context::forPdo($pdo);
            try {
                transaction($ctx, function () use ($ctx): string {
                    seamRun(currentContext($ctx), 'INSERT INTO ' . self::TBL . ' (id) VALUES (2)', []);
                    try {
                        seamRun(currentContext($ctx), 'INSERT INTO ' . self::TBL . ' (id) VALUES (1)', []);
                    } catch (\Throwable) {
                    }
                    return 'saved';
                }, new TransactionOptions(retryOnError: false), 'postgres');
                $this->fail('transaction() returned');
            } catch (TransactionRolledBackError $e) {
                $this->assertSame('23505', $e->getPrevious()?->errorInfo[0] ?? null);
            }
            $this->assertSame([], $pdo->query('SELECT id FROM ' . self::TBL . ' WHERE id > 1')->fetchAll());
        } finally {
            $pdo->exec('DROP TABLE IF EXISTS ' . self::TBL);
        }
    }

    // @verifies TX-13, TX-13-01
    public function testSqliteStatementThatEndedTheTransactionFailsAndSavesNothing(): void
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE ' . self::TBL . ' (id INTEGER PRIMARY KEY)');
        $pdo->exec('INSERT INTO ' . self::TBL . ' (id) VALUES (1)');
        $ctx = Context::forPdo($pdo);
        $refused = null;
        try {
            transaction($ctx, function () use ($ctx, &$refused): string {
                seamRun(currentContext($ctx), 'INSERT INTO ' . self::TBL . ' (id) VALUES (2)', []);
                try {
                    seamRun(currentContext($ctx), 'INSERT OR ROLLBACK INTO ' . self::TBL . ' (id) VALUES (1)', []);
                } catch (\Throwable) {
                }
                try {
                    seamRun(currentContext($ctx), 'INSERT INTO ' . self::TBL . ' (id) VALUES (3)', []);
                } catch (\Throwable $e) {
                    $refused = $e;
                }
                return 'saved';
            }, new TransactionOptions(retryOnError: false), 'sqlite');
            $this->fail('transaction() returned');
        } catch (TransactionRolledBackError) {
        }
        $this->assertInstanceOf(TransactionRolledBackError::class, $refused);
        $this->assertSame([], $pdo->query('SELECT id FROM ' . self::TBL . ' WHERE id > 1')->fetchAll());
    }

    // @verifies TX-13, TX-13-01
    public function testMysqlDeadlockFailsSavesNothingAndTheConnectionGoesOn(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB test skipped');
        }
        $host = getenv('TEST_MYSQL_HOST') ?: '127.0.0.1';
        $port = (int) (getenv('TEST_MYSQL_PORT') ?: '3307');
        $user = getenv('TEST_MYSQL_USER') ?: 'testuser';
        $password = getenv('TEST_MYSQL_PASSWORD') ?: 'testpass';
        $dbname = getenv('TEST_MYSQL_DB') ?: 'testdb';
        $pdo = LiveDb::mysql($host, $port, $user, $password, $dbname);
        $pdo->exec('DROP TABLE IF EXISTS ' . self::TBL);
        $pdo->exec('CREATE TABLE ' . self::TBL . ' (id INT PRIMARY KEY, v INT NOT NULL)');
        $pdo->exec('INSERT INTO ' . self::TBL . ' (id, v) VALUES (1, 0), (2, 0)');
        // The other transaction has written more rows: the database undoes this one, the smaller
        $other = new \mysqli($host, $user, $password, $dbname, $port);
        try {
            $other->begin_transaction();
            $other->query('INSERT INTO ' . self::TBL . ' (id, v) VALUES '
                . implode(', ', array_map(static fn (int $i): string => '(' . (-1 - $i) . ', 2)', range(0, 49))));
            $other->query('UPDATE ' . self::TBL . ' SET v = 2 WHERE id = 2');
            $ctx = Context::forPdo($pdo);
            $inside = null;
            try {
                transaction($ctx, function () use ($ctx, $other, &$inside): string {
                    $inside = seamExecute(currentContext($ctx), 'SELECT CONNECTION_ID() AS id', [])[0]->id;
                    seamRun(currentContext($ctx), 'UPDATE ' . self::TBL . ' SET v = 1 WHERE id = 1', []);
                    // Both have written their first row: each now writes the row the other holds
                    $other->query('UPDATE ' . self::TBL . ' SET v = 2 WHERE id = 1', MYSQLI_ASYNC);
                    foreach (['UPDATE ' . self::TBL . ' SET v = 1 WHERE id = 2', 'INSERT INTO ' . self::TBL . ' (id, v) VALUES (3, 1)'] as $sql) {
                        try {
                            seamRun(currentContext($ctx), $sql, []);
                        } catch (\Throwable) {
                        }
                    }
                    return 'saved';
                }, new TransactionOptions(retryOnError: false), 'mysql');
                $this->fail('transaction() returned');
            } catch (TransactionRolledBackError $e) {
                $this->assertSame(1213, $e->getPrevious()?->errorInfo[1] ?? null);
            }
            $this->assertTrue($other->reap_async_query());
            $this->assertEquals([(object) ['id' => $inside]], seamExecute($ctx, 'SELECT CONNECTION_ID() AS id', []));
            $other->rollback();
            $this->assertSame([], $pdo->query('SELECT id FROM ' . self::TBL . ' WHERE v = 1')->fetchAll());
        } finally {
            $other->close();
            $pdo->exec('DROP TABLE IF EXISTS ' . self::TBL);
        }
    }
}
