<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\LiveDb;
use LiteDbModel\Runtime\Middleware;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/**
 * A transaction on a connection the application took ({@see DBModel::acquireConnection()}) or opened itself and
 * the `\PDO` of a database. PostgreSQL and MySQL are left out with
 * LITEDBMODEL_SKIP_LIVE=1.
 */
final class GivenConnectionTest extends TestCase
{
    private const TABLE = 'scp_given_php';

    /** @var list<string> */
    private array $files = [];

    protected function tearDown(): void
    {
        foreach ($this->files as $file) {
            unlink($file);
        }
        $this->files = [];
    }

    private function file(): string
    {
        return $this->files[] = (string) tempnam(sys_get_temp_dir(), 'lm-given-');
    }

    /** @return array<string, array{string}> */
    public static function drivers(): array
    {
        return ['sqlite' => ['sqlite'], 'postgres' => ['postgres'], 'mysql' => ['mysql']];
    }

    /**
     * Configure `$driver` with an empty table, and open a `\PDO` as an application does.
     *
     * @return array{\Closure(): \PDO, string} a new `\PDO` of the application, and the query of the session
     */
    private function configure(string $driver): array
    {
        if ($driver !== 'sqlite' && getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB test skipped');
        }
        $env = static fn (string $name, string $or): string => getenv($name) ?: $or;
        if ($driver === 'sqlite') {
            $config = ['driver' => 'sqlite', 'database' => $this->file()];
            $open = static fn (): \PDO => new \PDO('sqlite:' . $config['database']);
            $session = 'SELECT 1 AS s';
        } elseif ($driver === 'postgres') {
            $config = ['driver' => 'postgres', 'host' => $env('TEST_DB_HOST', '127.0.0.1'), 'port' => (int) $env('TEST_DB_PORT', '5433'),
                'database' => $env('TEST_DB_NAME', 'testdb'), 'user' => $env('TEST_DB_USER', 'testuser'), 'password' => $env('TEST_DB_PASSWORD', 'testpass')];
            $open = static fn (): \PDO => new \PDO("pgsql:host={$config['host']};port={$config['port']};dbname={$config['database']}", $config['user'], $config['password']);
            $session = 'SELECT pg_backend_pid() AS s';
        } else {
            $config = ['driver' => 'mysql', 'host' => $env('TEST_MYSQL_HOST', '127.0.0.1'), 'port' => (int) $env('TEST_MYSQL_PORT', '3307'),
                'database' => $env('TEST_MYSQL_DB', 'testdb'), 'user' => $env('TEST_MYSQL_USER', 'testuser'), 'password' => $env('TEST_MYSQL_PASSWORD', 'testpass')];
            $open = static fn (): \PDO => new \PDO("mysql:host={$config['host']};port={$config['port']};dbname={$config['database']}", $config['user'], $config['password'], [LiveDb::mysqlFoundRows() => true]);
            $session = 'SELECT CONNECTION_ID() AS s';
        }
        $pdo = $open();
        $pdo->exec('DROP TABLE IF EXISTS ' . self::TABLE);
        $pdo->exec('CREATE TABLE ' . self::TABLE . ' (id INTEGER PRIMARY KEY)');
        DBModel::setConfig($config);
        return [$open, $session];
    }

    private static function opts(): \stdClass
    {
        return (object) ['db' => null, 'parts' => null, 'guard' => null, 'cast' => null];
    }

    private static function write(int $id): void
    {
        Leaves::writeSQL('INSERT INTO ' . self::TABLE . ' (id) VALUES (?)', [$id], '', '', 0, 0, self::opts());
    }

    /** @return list<mixed> */
    private static function read(string $column, string $sql): array
    {
        return array_map(static fn (\stdClass $r): mixed => $r->$column, Leaves::executeSQL($sql, [], '', '', 0, 0, self::opts()));
    }

    /** @return list<int> */
    private static function ids(): array
    {
        return self::read('id', 'SELECT id FROM ' . self::TABLE . ' ORDER BY id');
    }

    /** @param class-string<\Throwable> $class */
    private function assertThrown(string $class, string $message, callable $fn): void
    {
        try {
            $fn();
        } catch (\Throwable $e) {
            $this->assertInstanceOf($class, $e);
            $this->assertStringContainsString($message, $e->getMessage());
            return;
        }
        $this->fail("expected {$class}");
    }

    // @verifies TX-7, TX-7-2, FR-033-01, FR-033-02
    #[DataProvider('drivers')]
    public function testATransactionRunsOnTheConnectionAcquired(string $driver): void
    {
        [, $session] = $this->configure($driver);
        Middleware::run(function () use ($driver, $session): void {
            $conn = DBModel::acquireConnection();
            $before = self::read('s', $session);
            $work = static function () use ($session): array {
                self::write(1);
                return self::read('s', $session);
            };
            $this->assertSame($before, DBModel::transaction($work, ['connection' => $conn]));
            $this->assertThrown(\DomainException::class, 'no', static fn () => DBModel::transaction(static function (): void {
                self::write(2);
                throw new \DomainException('no');
            }, ['connection' => $conn]));
            $this->assertSame([1], self::ids());
            $conn->release();
            $conn->release();
            $this->assertSame($before, self::read('s', $session), 'the request keeps it');
            $this->assertThrown(\LogicException::class, 'was released', static fn () => DBModel::transaction($work, ['connection' => $conn]));
            $this->assertSame([1], self::ids());
        });
    }

    // @verifies TX-7, FR-033-01, FR-033-02, FR-042-01
    #[DataProvider('drivers')]
    public function testATransactionRunsOnAConnectionTheApplicationOpened(string $driver): void
    {
        [$open, $session] = $this->configure($driver);
        $pdo = $open();
        Middleware::run(function () use ($pdo, $session): void {
            $in = DBModel::transaction(static function () use ($session): array {
                self::write(1);
                return self::read('s', $session);
            }, ['connection' => $pdo]);
            $this->assertEquals($pdo->query($session)->fetchAll(\PDO::FETCH_COLUMN), $in);
            $this->assertThrown(\DomainException::class, 'no', static fn () => DBModel::transaction(static function (): void {
                self::write(2);
                throw new \DomainException('no');
            }, ['connection' => $pdo]));
            $this->assertSame([1], self::ids());
        });
        $this->assertEquals([1], $pdo->query('SELECT id FROM ' . self::TABLE)->fetchAll(\PDO::FETCH_COLUMN), 'it is open');
    }

    // @verifies TX-7-1
    #[DataProvider('drivers')]
    public function testInsideATransactionTheConnectionIsThatOfTheTransaction(string $driver): void
    {
        [$open] = $this->configure($driver);
        $pdo = $open();
        Middleware::run(function () use ($pdo): void {
            $inner = static fn (): mixed => DBModel::transaction(static fn () => self::write(1), ['connection' => $pdo]);
            DBModel::transaction($inner, ['connection' => $pdo]);
            $this->assertSame([1], self::ids());
            $this->assertThrown(\LogicException::class, 'different connection', static fn () => DBModel::transaction($inner));
        });
    }

    // @verifies TX-7, TX-11, FR-033-03
    #[DataProvider('drivers')]
    public function testAConnectionErrorOnAConnectionGivenIsNotRetried(string $driver): void
    {
        [$open] = $this->configure($driver);
        $runs = 0;
        $work = static function () use (&$runs): void {
            $runs++;
            $gone = new \PDOException('SQLSTATE[HY000]: General error: 2006 MySQL server has gone away');
            $gone->errorInfo = ['HY000', 2006, 'MySQL server has gone away'];
            throw $gone;
        };
        $this->assertThrown(\LiteDbModel\Runtime\SqlFailure::class, 'gone away', static fn () => DBModel::transaction($work, ['connection' => $open(), 'retryDurationMs' => 0]));
        $this->assertSame(1, $runs);
    }

    // @verifies TX-7, TX-7-3, FR-033-04
    #[DataProvider('drivers')]
    public function testAConnectionOfAnotherDatabaseIsRefused(string $driver): void
    {
        $this->configure($driver);
        $other = DBModel::createDBBase(['driver' => 'sqlite', 'database' => $this->file()], ['connection' => 'other']);
        Middleware::run(function () use ($other): void {
            $conn = $other->acquireConnection();
            $this->assertThrown(\LogicException::class, 'another database', static fn () => DBModel::transaction(static fn () => self::write(1), ['connection' => $conn]));
            $this->assertSame([], self::ids());
        });
    }

    // @verifies CONF-14
    #[DataProvider('drivers')]
    public function testThePdoOfADatabase(string $driver): void
    {
        $this->configure($driver);
        $other = DBModel::createDBBase(['driver' => 'sqlite', 'database' => $this->file()], ['connection' => 'other']);
        $this->assertEquals(0, DBModel::getPdo()->query('SELECT COUNT(*) FROM ' . self::TABLE)->fetchColumn());
        $this->assertSame('sqlite', $other->getPdo()->getAttribute(\PDO::ATTR_DRIVER_NAME));
        $this->assertNotSame(DBModel::getPdo(), $other->getPdo());
    }
}
