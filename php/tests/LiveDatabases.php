<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\LiveDb;

use function LiteDbModel\Runtime\transaction;

/** The three databases a test runs on, each through the connection the runtime ships for it. */
trait LiveDatabases
{
    /** @var list<array{0: \PDO, 1: string}> */
    private static array $tables = [];

    /** @return array<string, array{0: string}> */
    public static function dialects(): array
    {
        return ['sqlite' => ['sqlite'], 'postgres' => ['postgres'], 'mysql' => ['mysql']];
    }

    private static function connect(string $dialect): \PDO
    {
        if ($dialect === 'sqlite') {
            return new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        }
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            self::markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB test skipped');
        }
        [$host, $port, $user, $password, $database] = self::server($dialect);
        return $dialect === 'postgres'
            ? LiveDb::postgres($host, $port, $user, $password, $database)
            : LiveDb::mysql($host, $port, $user, $password, $database);
    }

    /** @return array{0: string, 1: int, 2: string, 3: string, 4: string} */
    private static function server(string $dialect): array
    {
        $prefix = $dialect === 'postgres' ? 'TEST_DB' : 'TEST_MYSQL';
        return [
            getenv("{$prefix}_HOST") ?: '127.0.0.1',
            (int) (getenv("{$prefix}_PORT") ?: ($dialect === 'postgres' ? 5433 : 3307)),
            getenv("{$prefix}_USER") ?: 'testuser',
            getenv("{$prefix}_PASSWORD") ?: 'testpass',
            getenv("{$prefix}_" . ($dialect === 'postgres' ? 'NAME' : 'DB')) ?: 'testdb',
        ];
    }

    /** A table of this test, made anew. */
    private static function table(\PDO $db, string $name, string $columns): string
    {
        $table = "scp_php_{$name}_" . getmypid();
        $db->exec("DROP TABLE IF EXISTS {$table}");
        $db->exec("CREATE TABLE {$table} ({$columns})");
        self::$tables[] = [$db, $table];
        return $table;
    }

    /**
     * Drop the test's tables, a referencing one before the one it references.
     *
     * @after
     */
    protected function dropTables(): void
    {
        foreach (array_reverse(self::$tables) as [$db, $table]) {
            $db->exec("DROP TABLE IF EXISTS {$table}");
        }
        self::$tables = [];
    }

    /** The error `$fn` fails with. */
    private static function errorOf(callable $fn): \Throwable
    {
        try {
            $fn();
        } catch (\Throwable $e) {
            return $e;
        }
        self::fail('expected a failure');
    }

    /**
     * `$statements` as one step of a generated module: it wraps a failure with the name of the step.
     *
     * @template T
     * @param callable(): T $statements
     * @return T
     */
    private static function step(string $name, callable $statements): mixed
    {
        try {
            return $statements();
        } catch (\Exception $e) {
            throw new \BehaviorContractsNative\BehaviorError('OP_FAILED', "operation '{$name}' failed under 'fail' policy: {$e->getMessage()}", null, $e);
        }
    }

    /** The class a generated module defines for its failures. */
    private static function defineBehaviorError(): void
    {
        require __DIR__ . '/../orm_bench/behaviors_sqlite.php';
    }

    /** @template T @param callable(): T $fn @return T */
    private static function on(\PDO $db, string $dialect, callable $fn): mixed
    {
        return Leaves::withTransport($db, $dialect, $fn);
    }

    /** `$fn` in a transaction of its own. @template T @param callable(): T $fn @return T */
    private static function tx(\PDO $db, string $dialect, callable $fn): mixed
    {
        return transaction(Context::forPdo($db), $fn, null, $dialect);
    }
}
