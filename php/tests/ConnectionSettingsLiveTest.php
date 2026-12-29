<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Middleware;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/**
 * The settings of the connections, given to {@see DBModel::setConfig()} and seen from the database: the logger, and what
 * `writerConfig` leaves out. TypeScript, Go, Python and Rust have the same scenarios.
 */
final class ConnectionSettingsLiveTest extends TestCase
{
    private const TABLE = 'connection_settings_php';

    private string $file = '';

    /** @return array<string, array{string}> */
    public static function servers(): array
    {
        return ['postgres' => ['postgres'], 'mysql' => ['mysql']];
    }

    protected function tearDown(): void
    {
        if ($this->file !== '') {
            unlink($this->file);
            $this->file = '';
        }
    }

    /** @return array<string, mixed> */
    private function config(string $kind): array
    {
        if ($kind === 'sqlite') {
            $this->file = (string) tempnam(sys_get_temp_dir(), 'lm-');
            return ['driver' => 'sqlite', 'database' => $this->file];
        }
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB integration test skipped');
        }
        [$env, $port, $name] = $kind === 'postgres' ? ['TEST_DB', '5433', 'TEST_DB_NAME'] : ['TEST_MYSQL', '3307', 'TEST_MYSQL_DB'];
        return [
            'driver' => $kind, 'host' => getenv("{$env}_HOST") ?: '127.0.0.1', 'port' => (int) (getenv("{$env}_PORT") ?: $port),
            'user' => getenv("{$env}_USER") ?: 'testuser', 'password' => getenv("{$env}_PASSWORD") ?: 'testpass', 'database' => getenv($name) ?: 'testdb',
        ];
    }

    // @verifies FR-041-04, CONF-3-01
    public function testTheLoggerGetsEachStatementTheEndOfEachTransactionAndEachFailure_sqlite(): void
    {
        $this->theLoggerGetsEachStatementAndEachFailure('sqlite');
    }

    // @verifies FR-041-04, CONF-3-01
    #[DataProvider('servers')]
    public function testTheLoggerGetsEachStatementTheEndOfEachTransactionAndEachFailure(string $kind): void
    {
        $this->theLoggerGetsEachStatementAndEachFailure($kind);
    }

    private function theLoggerGetsEachStatementAndEachFailure(string $kind): void
    {
        $config = $this->config($kind);
        $table = static function (string ...$statements) use ($config): void {
            DBModel::setConfig($config);
            Middleware::run(static fn () => array_map(DBModel::execute(...), $statements));
        };
        $insert = static fn (int $v): string => 'INSERT INTO ' . self::TABLE . " (v) VALUES ({$v})";
        $missing = 'SELECT v FROM ' . self::TABLE . '_none';
        $log = new class {
            /** @var list<string> */
            public array $statements = [];
            /** @var list<string> */
            public array $failures = [];

            public function debug(string $message): void
            {
                if (str_starts_with($message, 'SQL: ')) {
                    $this->statements[] = substr($message, 5);
                }
            }

            public function info(string $message): void
            {
            }

            public function warning(string $message): void
            {
            }

            public function error(string $message): void
            {
                $this->failures[] = $message;
            }
        };

        $table('DROP TABLE IF EXISTS ' . self::TABLE, 'CREATE TABLE ' . self::TABLE . ' (v INT)');
        DBModel::setConfig($config, ['logger' => $log]);
        Middleware::run(function () use ($insert, $missing, $log): void {
            DBModel::transaction(static fn () => DBModel::execute($insert(1)));
            $undo = new \RuntimeException('undo');
            $this->assertSame($undo, self::failureOf(static fn () => DBModel::transaction(static function () use ($insert, $undo): void {
                DBModel::execute($insert(2));
                throw $undo;
            })));
            $this->assertSame([], $log->failures);
            $this->assertNotNull(self::failureOf(static fn () => DBModel::transaction(static fn () => DBModel::execute($missing))));
            $this->assertNotNull(self::failureOf(static fn () => DBModel::execute($missing)));
        });
        $table('DROP TABLE ' . self::TABLE);

        $this->assertSame(['BEGIN', $insert(1), 'COMMIT', 'BEGIN', $insert(2), 'ROLLBACK', 'BEGIN', $missing, 'ROLLBACK', $missing], $log->statements);
        $this->assertCount(2, $log->failures);
        foreach ($log->failures as $failure) {
            $this->assertStringContainsString($missing, $failure);
        }
    }

    // @verifies FR-041-03, CONF-8
    #[DataProvider('servers')]
    public function testASettingTheWriterLeavesOutIsThatOfTheMainConfiguration(string $kind): void
    {
        $config = $this->config($kind);
        // The database of the writer (one every server has), and what a session of it says of its settings
        [$database, $settings, $queryTime] = [
            'postgres' => ['postgres', "SELECT current_database() AS db, current_user AS usr, current_setting('statement_timeout') AS time", '7s'],
            'mysql' => ['information_schema', "SELECT DATABASE() AS db, SUBSTRING_INDEX(CURRENT_USER(), '@', 1) AS usr, @@SESSION.max_execution_time AS time", '7000'],
        ][$kind];
        DBModel::setConfig([...$config, 'queryTimeout' => 7], ['writerConfig' => ['database' => $database]]);

        $row = Middleware::run(static fn () => DBModel::transaction(static fn () => DBModel::query($settings)))[0];
        $this->assertSame([$database, $config['user'], $queryTime], [$row->db, $row->usr, (string) $row->time]);

        // A queryTimeout of 0 in writerConfig is not given
        DBModel::setConfig([...$config, 'queryTimeout' => 7], ['writerConfig' => ['database' => $database, 'queryTimeout' => 0]]);
        $row = Middleware::run(static fn () => DBModel::transaction(static fn () => DBModel::query($settings)))[0];
        $this->assertSame($queryTime, (string) $row->time);
    }

    /** The wait of the main configuration is that of the writer, another file that leaves it out: for a lock on SQLite. */
    // @verifies FR-041-03
    public function testAWriteWaitsForTheLockOfTheWriterAsTheMainConfigurationSays_sqlite(): void
    {
        $writer = (string) tempnam(sys_get_temp_dir(), 'lm-');
        try {
            DBModel::setConfig([...$this->config('sqlite'), 'timeout' => 1], ['writerConfig' => ['database' => $writer]]);
            $other = new \PDO("sqlite:{$writer}");
            $other->exec('CREATE TABLE settings (v INT)');
            $other->exec('BEGIN IMMEDIATE');
            $start = microtime(true);
            $write = static fn () => DBModel::transaction(static fn () => DBModel::execute('INSERT INTO settings (v) VALUES (1)'));
            $this->assertStringContainsString('locked', (string) self::failureOf(static fn () => Middleware::run($write))?->getMessage());
            $waited = microtime(true) - $start;
            $this->assertGreaterThan(0.9, $waited);
            $this->assertLessThan(3, $waited);
        } finally {
            unlink($writer);
        }
    }

    /** A process has one connection: the requests after one another use it. */
    // @verifies FR-041-05
    public function testRequestsUseNoMoreThanOneConnection_sqlite(): void
    {
        DBModel::setConfig([...$this->config('sqlite'), 'max' => 1]);
        // A temporary table is of the connection that made it
        Middleware::run(static fn () => DBModel::execute('CREATE TEMP TABLE own AS SELECT 7 AS v'));
        $read = static fn () => DBModel::query('SELECT v FROM temp.own')[0]->v;
        $this->assertSame([7, 7], [Middleware::run($read), Middleware::run(static fn () => DBModel::transaction($read))]);
    }

    private static function failureOf(callable $work): ?\Throwable
    {
        try {
            $work();
        } catch (\Throwable $failure) {
            return $failure;
        }
        return null;
    }
}
