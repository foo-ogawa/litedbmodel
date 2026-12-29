<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\ExecutionContext;
use LiteDbModel\Runtime\LiveDb;
use LiteDbModel\Runtime\ReadSpec;
use LiteDbModel\Runtime\StatementIntent;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\currentContext;
use function LiteDbModel\Runtime\execute;
use function LiteDbModel\Runtime\rawExecute;
use function LiteDbModel\Runtime\rawQuery;
use function LiteDbModel\Runtime\transaction;

/**
 * LIVE-DB: a `\PDO` the application opened itself, handed to the runtime as it is (PG:5433, MySQL:3307, and an
 * in-process SQLite). Set LITEDBMODEL_SKIP_LIVE=1 to run the pure-unit suite.
 */
final class UserConnectionLiveTest extends TestCase
{
    private const TBL = 'scp_php_user_conn';

    protected function setUp(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB test skipped');
        }
    }

    /** A plain `\PDO` on PostgreSQL with an empty table. */
    private static function pg(): \PDO
    {
        $host = getenv('TEST_DB_HOST') ?: 'localhost';
        $port = getenv('TEST_DB_PORT') ?: '5433';
        $name = getenv('TEST_DB_NAME') ?: 'testdb';
        $db = new \PDO(
            "pgsql:host={$host};port={$port};dbname={$name}",
            getenv('TEST_DB_USER') ?: 'testuser',
            getenv('TEST_DB_PASSWORD') ?: 'testpass',
        );
        $db->exec('DROP TABLE IF EXISTS ' . self::TBL);
        $db->exec('CREATE TABLE ' . self::TBL . ' (id INTEGER PRIMARY KEY, v TEXT)');
        return $db;
    }

    /** The keys of a write on MySQL that are read after it, by the id the call gave. */
    private static function readAfter(int $id): \stdClass
    {
        $after = (object) ['sql' => 'SELECT id FROM ' . self::TBL . ' WHERE id = ?', 'params' => [$id], 'tail' => ''];
        return (object) ['idColumn' => '', 'before' => null, 'after' => $after, 'anchorSql' => '', 'counted' => false, 'skipsDuplicate' => false, 'duplicates' => null];
    }

    /** @param list<mixed> $params */
    private static function assertFails(ExecutionContext $ctx, string $sql, array $params): void
    {
        try {
            rawExecute($ctx, $sql, $params, true);
        } catch (\PDOException) {
            self::assertTrue(true);
            return;
        }
        self::fail("expected a failure: {$sql}");
    }

    /** `false` binds as a value of the statement on PostgreSQL. */
    // @verifies COL-8-2
    public function testFalseBindsOnPostgres(): void
    {
        $rows = execute(Context::forPdo(self::pg()), 'SELECT $1::boolean AS b, $2::boolean AS t', [false, true]);
        $this->assertEquals([(object) ['b' => false, 't' => true]], $rows);
    }

    /** A SQLite read that fails part-way through its rows is a failure, whatever error mode the connection has. */
    // @verifies CONF-13
    public function testSqliteReadFailingPartWayIsThrown(): void
    {
        foreach ([\PDO::ERRMODE_EXCEPTION, \PDO::ERRMODE_SILENT] as $mode) {
            $db = new \PDO('sqlite::memory:');
            $db->setAttribute(\PDO::ATTR_ERRMODE, $mode);
            $db->exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
            $db->exec("INSERT INTO t VALUES (1, '[1]'), (2, '[2]'), (3, 'not json'), (4, '[4]')");
            try {
                execute(Context::forPdo($db), 'SELECT id, json(v) AS j FROM t ORDER BY id', []);
                $this->fail('expected the malformed JSON of row 3 to fail the read');
            } catch (\PDOException $e) {
                $this->assertStringContainsString('malformed JSON', $e->getMessage());
            }
        }
    }

    /** The values reach the statement, and a failure is thrown, whatever error mode the connection has. */
    // @verifies CONF-13, FR-042-01
    public function testValuesAreBoundAndFailuresThrown_postgres(): void
    {
        $db = self::pg();
        $ctx = Context::forPdo($db);
        $insert = 'INSERT INTO ' . self::TBL . ' (id, v) VALUES ($1, $2)';
        $this->assertSame(1, rawExecute($ctx, $insert, [1, 'a'], true)->rowCount);
        $rows = rawQuery($ctx, 'SELECT id, v FROM ' . self::TBL . ' WHERE id = $1', [1]);
        $this->assertEquals([(object) ['id' => 1, 'v' => 'a']], $rows);

        $db->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_SILENT);
        self::assertFails($ctx, $insert, [1, 'b']);
        $this->assertSame(\PDO::ERRMODE_SILENT, $db->getAttribute(\PDO::ATTR_ERRMODE));
    }

    /** On SQLite too, a value that is missing is a failure. */
    // @verifies CONF-13, FR-042-01
    public function testValuesAreBoundAndFailuresThrown_sqlite(): void
    {
        $lite = new \PDO('sqlite::memory:', options: [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_SILENT]);
        $lite->exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        $ctx = Context::forPdo($lite);
        $this->assertSame(1, rawExecute($ctx, 'INSERT INTO t (id, v) VALUES (?, ?)', [1, 'a'], true)->rowCount);
        self::assertFails($ctx, 'INSERT INTO t (id, v) VALUES (?, ?)', [1, 'b']);
        self::assertFails($ctx, 'INSERT INTO t (id, v) VALUES (?, ?)', [2]);
        self::assertFails($ctx, 'INSERT INTO t (id, v) VALUES (?2, ?1)', ['b']);
        self::assertFails($ctx, 'INSERT INTO nowhere (id) VALUES (?)', [1]);
        $this->assertCount(1, rawQuery($ctx, 'SELECT id FROM t'));
    }

    /** A write that returns the keys of its rows on MySQL, which runs as several statements. */
    // @verifies CONF-13, FR-042-01
    public function testValuesAreBoundAndFailuresThrown_mysql(): void
    {
        $mysql = LiveDb::mysql(
            getenv('TEST_MYSQL_HOST') ?: '127.0.0.1',
            (int) (getenv('TEST_MYSQL_PORT') ?: '3307'),
            getenv('TEST_MYSQL_USER') ?: 'testuser',
            getenv('TEST_MYSQL_PASSWORD') ?: 'testpass',
            getenv('TEST_MYSQL_DB') ?: 'testdb',
        );
        $mysql->exec('DROP TABLE IF EXISTS ' . self::TBL);
        $mysql->exec('CREATE TABLE ' . self::TBL . ' (id INT PRIMARY KEY, v VARCHAR(8))');
        $mysql->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_SILENT);
        $ctx = Context::forPdo($mysql);
        $returning = 'INSERT INTO ' . self::TBL . ' (id, v) VALUES (?, ?)';
        $keyed = static fn (int $id): StatementIntent => new StatementIntent(true, null, false, new ReadSpec(self::readAfter($id), []));
        $this->assertCount(1, execute($ctx, $returning, [1, 'a'], $keyed(1)));
        try {
            execute($ctx, $returning, [1, 'b'], $keyed(1));
            self::fail('expected a failure: ' . $returning);
        } catch (\PDOException) {
            self::assertTrue(true);
        }
        $this->assertSame(\PDO::ERRMODE_SILENT, $mysql->getAttribute(\PDO::ATTR_ERRMODE));
    }

    /** On PostgreSQL and MySQL a statement that failed runs again with other values. */
    // @verifies SQL-4
    public function testAStatementThatFailedRunsAgain(): void
    {
        $mysql = LiveDb::mysql(
            getenv('TEST_MYSQL_HOST') ?: '127.0.0.1',
            (int) (getenv('TEST_MYSQL_PORT') ?: '3307'),
            getenv('TEST_MYSQL_USER') ?: 'testuser',
            getenv('TEST_MYSQL_PASSWORD') ?: 'testpass',
            getenv('TEST_MYSQL_DB') ?: 'testdb',
        );
        $mysql->exec('DROP TABLE IF EXISTS ' . self::TBL);
        $mysql->exec('CREATE TABLE ' . self::TBL . ' (id INT PRIMARY KEY, v VARCHAR(8))');
        foreach (['$1' => self::pg(), '?' => $mysql] as $value => $db) {
            $ctx = Context::forPdo($db);
            $insert = 'INSERT INTO ' . self::TBL . " (id) VALUES ({$value})";
            rawExecute($ctx, $insert, [1], true);
            self::assertFails($ctx, $insert, [1]);
            rawExecute($ctx, $insert, [2], true);
            $ids = array_column(rawQuery($ctx, 'SELECT id FROM ' . self::TBL . ' ORDER BY id'), 'id');
            $this->assertEquals([1, 2], $ids);
        }

        // A write that returns the keys of its rows on MySQL, which runs as several statements.
        $ctx = Context::forPdo($mysql);
        $returning = 'INSERT INTO ' . self::TBL . ' (id, v) VALUES (?, ?)';
        $keyed = static fn (int $id): StatementIntent => new StatementIntent(true, null, false, new ReadSpec(self::readAfter($id), []));
        $this->assertCount(1, execute($ctx, $returning, [3, 'a'], $keyed(3)));
        try {
            execute($ctx, $returning, [3, 'b'], $keyed(3));
            self::fail('expected a failure: ' . $returning);
        } catch (\PDOException) {
            $this->assertCount(1, execute($ctx, $returning, [4, 'c'], $keyed(4)));
        }
    }

    /**
     * On PostgreSQL each `$N` takes the Nth value, and a `?` in a string is that character. A transaction the
     * application started stays its own.
     */
    // @verifies SQL-1, SQL-1-2, TX-10-3
    public function testPlaceholderNumbersAndTheApplicationsTransaction(): void
    {
        $db = self::pg();
        $ctx = Context::forPdo($db);
        $row = rawQuery($ctx, 'SELECT $2::int AS a, $1::int AS b', [1, 2])[0];
        $this->assertEquals([2, 1], [$row->a, $row->b]);
        $row = rawQuery($ctx, 'SELECT $1::int + $1::int AS a', [3])[0];
        $this->assertEquals(6, $row->a);
        $row = rawQuery($ctx, "SELECT '\\' AS a, '?' AS b, \$q\$it's a? b?? :c \\d\$q\$ AS c, \$1::int AS n", [1])[0];
        $this->assertEquals(['\\', '?', "it's a? b?? :c \\d", 1], [$row->a, $row->b, $row->c, $row->n]);
        foreach ([['SELECT $2::int', [1]], ['SELECT $2::int', [1, 2]], ['SELECT $1::int, $3::int', [1, 2, 3]]] as [$sql, $params]) {
            self::assertFails($ctx, $sql, $params);
        }

        $db->beginTransaction();
        rawExecute($ctx, 'INSERT INTO ' . self::TBL . ' (id) VALUES ($1)', [1], true);
        $this->assertTransactionRefused($ctx, 'postgres');
        $this->assertTrue($db->inTransaction());
        $db->rollBack();
        $this->assertSame([], rawQuery($ctx, 'SELECT id FROM ' . self::TBL));

        // SQLite, with `BEGIN` sent through exec().
        $lite = new \PDO('sqlite::memory:');
        $lite->exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
        $ctx = Context::forPdo($lite);
        $lite->exec('BEGIN');
        rawExecute($ctx, 'INSERT INTO t (id) VALUES (?)', [1], true);
        $this->assertTransactionRefused($ctx, 'sqlite');
        $this->assertNotFalse($lite->exec('COMMIT'));
        $this->assertCount(1, rawQuery($ctx, 'SELECT id FROM t'));
    }

    /**
     * The connection {@see LiveDb::postgres()} opens takes a statement written with `$N` as it is: prepared on it
     * directly, and through the runtime, which hands it `?` already — a `$N` in a text stays text either way.
     */
    // @verifies RAW-2-02
    public function testTheConnectionOfLiveDbPostgresTakesNumberedPlaceholders(): void
    {
        $db = LiveDb::postgres(
            getenv('TEST_DB_HOST') ?: 'localhost',
            (int) (getenv('TEST_DB_PORT') ?: '5433'),
            getenv('TEST_DB_USER') ?: 'testuser',
            getenv('TEST_DB_PASSWORD') ?: 'testpass',
            getenv('TEST_DB_NAME') ?: 'testdb',
        );
        $stmt = $db->prepare('SELECT $1::int AS a, $2::text AS b');
        $stmt->execute([5, 'x']);
        $this->assertEquals([(object) ['a' => 5, 'b' => 'x']], $stmt->fetchAll(\PDO::FETCH_OBJ));
        $this->assertSame(0, $db->exec('SELECT 1 WHERE false'));

        $ctx = Context::forPdo($db);
        $row = rawQuery($ctx, 'SELECT $2::int AS a, $1::int AS b, $2::int AS c', [1, 2])[0];
        $this->assertEquals([2, 1, 2], [$row->a, $row->b, $row->c]);
        $row = rawQuery($ctx, "SELECT \$q\$it's a? \$1\$q\$ AS t, \$1::int AS n", [7])[0];
        $this->assertEquals(["it's a? \$1", 7], [$row->t, $row->n]);
    }

    private function assertTransactionRefused(ExecutionContext $ctx, string $dialect): void
    {
        $ran = false;
        try {
            transaction($ctx, static function () use ($ctx, &$ran): void {
                $ran = true;
                rawQuery(currentContext($ctx), 'SELECT 1');
            }, null, $dialect);
            $this->fail('transaction() ran inside the transaction of the application');
        } catch (\Exception $e) {
            $this->assertFalse($ran);
        }
    }
}
