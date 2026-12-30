<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use BehaviorContractsNative\Conformance\TagRow;
use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Leaves;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/** The generated calls on a \PDO the application opened itself, on each database. The database is this file's own. */
final class ConnectionRequirementsLiveTest extends TestCase
{
    private const NAME = 'scp_connection_php';

    private ?string $file = null;

    /** @return array<string, array{string}> */
    public static function servers(): array
    {
        return ['postgres' => ['postgres'], 'mysql' => ['mysql']];
    }

    protected function tearDown(): void
    {
        if ($this->file !== null) {
            unlink($this->file);
            $this->file = null;
        }
    }

    /** A connection as an application opens it. */
    private function connect(string $kind, string $name): \PDO
    {
        $env = static fn (string $key, string $default): string => getenv($key) ?: $default;
        return match ($kind) {
            'sqlite' => new \PDO("sqlite:{$name}"),
            'postgres' => new \PDO(
                "pgsql:host={$env('TEST_DB_HOST', '127.0.0.1')};port={$env('TEST_DB_PORT', '5433')};dbname={$name}",
                $env('TEST_DB_USER', 'testuser'),
                $env('TEST_DB_PASSWORD', 'testpass'),
            ),
            'mysql' => new \PDO(
                "mysql:host={$env('TEST_MYSQL_HOST', '127.0.0.1')};port={$env('TEST_MYSQL_PORT', '3307')};dbname={$name}",
                $env('TEST_MYSQL_ROOT_USER', 'root'),
                $env('TEST_MYSQL_ROOT_PASSWORD', 'testpass'),
            ),
        };
    }

    /** The database with the tables of the corpus, and a connection to it that has settings of its own. */
    private function open(string $kind): \PDO
    {
        if ($kind !== 'sqlite' && getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB integration test skipped');
        }
        $name = self::NAME;
        if ($kind === 'sqlite') {
            $name = $this->file = (string) tempnam(sys_get_temp_dir(), 'lm-');
        } else {
            $admin = $this->connect($kind, $kind === 'postgres' ? (getenv('TEST_DB_NAME') ?: 'testdb') : 'mysql');
            $admin->exec("DROP DATABASE IF EXISTS {$name}" . ($kind === 'postgres' ? ' WITH (FORCE)' : ''));
            $admin->exec("CREATE DATABASE {$name}");
        }
        $pdo = $this->connect($kind, $name);
        $corpus = json_decode((string) file_get_contents(dirname(__DIR__, 2) . '/conformance/vectors-livedb/livedb.json'));
        $settings = match ($kind) {
            'sqlite' => ['PRAGMA foreign_keys = OFF', 'PRAGMA cache_size = 321'],
            'postgres' => ["SET application_name = 'mine'", "SET TimeZone = 'Asia/Tokyo'", 'SET statement_timeout = 54321'],
            'mysql' => ["SET SESSION time_zone = '+09:00'", 'SET SESSION lock_wait_timeout = 54321', "SET SESSION sql_mode = 'STRICT_ALL_TABLES'"],
        };
        foreach ([...$corpus->schema, ...$settings] as $statement) {
            $pdo->exec($statement);
        }
        $pdo->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_WARNING);
        $pdo->setAttribute(\PDO::ATTR_DEFAULT_FETCH_MODE, \PDO::FETCH_NUM);
        $pdo->setAttribute(\PDO::ATTR_STRINGIFY_FETCHES, true);
        return $pdo;
    }

    /** @return list<mixed> the number of the connection, every setting of it, and those of the \PDO */
    private static function settings(string $kind, \PDO $pdo): array
    {
        $queries = match ($kind) {
            'sqlite' => ['PRAGMA foreign_keys', 'PRAGMA cache_size', 'PRAGMA journal_mode', 'PRAGMA synchronous'],
            'postgres' => ['SELECT pg_backend_pid()', 'SELECT name, setting FROM pg_settings ORDER BY name'],
            'mysql' => ['SELECT CONNECTION_ID()', "SHOW SESSION VARIABLES WHERE Variable_name NOT IN ('timestamp', 'gtid_executed', 'statement_id')"],
        };
        $attributes = [\PDO::ATTR_ERRMODE, \PDO::ATTR_DEFAULT_FETCH_MODE, \PDO::ATTR_CASE, \PDO::ATTR_ORACLE_NULLS, \PDO::ATTR_STATEMENT_CLASS];
        // getAttribute() of PHP 8.1 has no ATTR_STRINGIFY_FETCHES
        if (PHP_VERSION_ID >= 80200) {
            $attributes[] = \PDO::ATTR_STRINGIFY_FETCHES;
        }
        if ($kind !== 'sqlite') {
            $attributes[] = \PDO::ATTR_EMULATE_PREPARES;
        }
        if ($kind === 'mysql') {
            $attributes[] = \PDO::ATTR_AUTOCOMMIT;
        }
        return [
            $pdo->inTransaction(),
            array_map($pdo->getAttribute(...), $attributes),
            array_map(static fn (string $sql): array => $pdo->query($sql)->fetchAll(), $queries),
        ];
    }

    // @verifies FR-042-01, FR-042-02
    #[DataProvider('servers')]
    public function testAConnectionOfTheApplicationRunsTheCallsAndIsLeftAsItWas(string $kind): void
    {
        $mine = $this->open($kind);
        $m = require dirname(__DIR__) . "/conformance/behaviors_{$kind}.php";
        $before = self::settings($kind, $mine);
        $tags = static fn (): array => array_map(static fn (object $tag): int => $tag->id, $m::userWithPosts(1)->posts()[0]->tags());
        [$seeded, $read] = Leaves::withTransport($mine, $kind, function () use ($m, $tags): array {
            $seeded = $tags();
            DBModel::transaction(static fn () => $m::createTags([new TagRow(900, 10, 'new')]));
            $undo = new \DomainException('undo');
            try {
                DBModel::transaction(static function () use ($m, $undo): void {
                    $m::createTags([new TagRow(901, 10, 'gone')]);
                    throw $undo;
                });
                $this->fail('the transaction did not fail');
            } catch (\DomainException $failure) {
                $this->assertSame($undo, $failure);
            }
            return [$seeded, $tags()];
        });
        $this->assertSame([...$seeded, 900], $read);
        $this->assertSame($before, self::settings($kind, $mine));
        $this->assertSame([['900']], $mine->query('SELECT id FROM conf_tags WHERE id >= 900')->fetchAll());
    }

    // @verifies FR-042-01, FR-042-02
    public function testAConnectionOfTheApplicationRunsTheCallsAndIsLeftAsItWas_sqlite(): void
    {
        $this->testAConnectionOfTheApplicationRunsTheCallsAndIsLeftAsItWas('sqlite');
    }
}
