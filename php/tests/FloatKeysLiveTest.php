<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\LiveDb;
use LiteDbModel\Runtime\RowGroup;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/** LIVE-DB (PG:5433, MySQL:3307) and SQLite: a floating-point column as the key of a relation. */
final class FloatKeysLiveTest extends TestCase
{
    /** @return iterable<string, array{string, string}> */
    public static function databases(): iterable
    {
        yield 'postgres' => ['postgres', 'DOUBLE PRECISION'];
        yield 'mysql' => ['mysql', 'DOUBLE'];
        yield 'sqlite' => ['sqlite', 'REAL'];
    }

    private static function connect(string $dialect): \PDO
    {
        $env = static fn (string $name, string $default): string => getenv($name) ?: $default;
        return match ($dialect) {
            'postgres' => LiveDb::postgres($env('TEST_DB_HOST', 'localhost'), (int) $env('TEST_DB_PORT', '5433'), $env('TEST_DB_USER', 'testuser'), $env('TEST_DB_PASSWORD', 'testpass'), $env('TEST_DB_NAME', 'testdb')),
            'mysql' => LiveDb::mysql($env('TEST_MYSQL_HOST', '127.0.0.1'), (int) $env('TEST_MYSQL_PORT', '3307'), $env('TEST_MYSQL_USER', 'testuser'), $env('TEST_MYSQL_PASSWORD', 'testpass'), $env('TEST_MYSQL_DB', 'testdb')),
            default => new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]),
        };
    }

    // @verifies REL-1, REL-8
    #[DataProvider('databases')]
    public function testEachParentHasTheChildrenOfItsOwnKey(string $dialect, string $type): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB test skipped');
        }
        $db = self::connect($dialect);
        // The first two and the next two differ past the 14th digit alone
        $keys = ['0.3', '0.30000000000000004', '1234567.8901234567', '1234567.8901234569', '7', '-0.1'];
        $drop = static function () use ($db): void {
            $db->exec('DROP TABLE IF EXISTS fk_parents');
            $db->exec('DROP TABLE IF EXISTS fk_children');
        };
        $drop();
        try {
            foreach (['fk_parents', 'fk_children'] as $table) {
                $db->exec("CREATE TABLE {$table} (id INT PRIMARY KEY, d {$type})");
                $db->exec("INSERT INTO {$table} VALUES " . implode(', ', array_map(static fn (int $i, string $k): string => "({$i}, {$k})", array_keys($keys), $keys)));
            }
            $found = Leaves::withTransport($db, $dialect, static function (): array {
                $parents = Leaves::executeSQL('SELECT id, d FROM fk_parents ORDER BY id', []);
                $group = new RowGroup(array_map(static fn (object $p): array => [$p->d], $parents), ['d' => 0], ['d']);
                $children = static fn (array $of): array => Leaves::executeSQL('SELECT id, d FROM fk_children WHERE d IN (' . implode(', ', array_fill(0, count($of), '?')) . ') ORDER BY id', $of);
                return array_map(static fn (object $p): array => array_map(static fn (object $c): int => (int) $c->id, $group->related('children', ['d'], $p->d, $children, static fn (object $c): mixed => $c->d)), $parents);
            });
            self::assertSame([[0], [1], [2], [3], [4], [5]], $found);
        } finally {
            $drop();
        }
    }
}
