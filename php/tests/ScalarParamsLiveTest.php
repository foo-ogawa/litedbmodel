<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\LiveDb;
use LiteDbModel\Runtime\StaticBundle;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/**
 * A float and a boolean bound to a `?` of a generated statement are stored as they are, whatever `precision` and the locale
 * of the process: PDO sends a value as its text.
 *
 * Runs by default; LITEDBMODEL_SKIP_LIVE=1 skips it (the inverted gate of the other php live suites).
 */
final class ScalarParamsLiveTest extends TestCase
{
    use RelationThroughLeavesTrait;

    private string $precision;

    protected function setUp(): void
    {
        $this->precision = (string) ini_get('precision');
    }

    protected function tearDown(): void
    {
        ini_set('precision', $this->precision);
        setlocale(LC_ALL, 'C');
    }

    /** @return iterable<string, array{string, string, string}> */
    public static function dialects(): iterable
    {
        yield 'mysql' => ['mysql', 'DOUBLE', 'BOOLEAN'];
        yield 'postgres' => ['postgres', 'DOUBLE PRECISION', 'BOOLEAN'];
    }

    private static function connect(string $dialect): \PDO
    {
        $env = static fn (string $name, string $default): string => getenv($name) ?: $default;

        return match ($dialect) {
            'mysql' => LiveDb::mysql($env('TEST_MYSQL_HOST', '127.0.0.1'), (int) $env('TEST_MYSQL_PORT', '3307'), $env('TEST_MYSQL_USER', 'testuser'), $env('TEST_MYSQL_PASSWORD', 'testpass'), $env('TEST_MYSQL_DB', 'testdb')),
            'postgres' => LiveDb::postgres($env('TEST_DB_HOST', '127.0.0.1'), (int) $env('TEST_DB_PORT', '5433'), $env('TEST_DB_USER', 'testuser'), $env('TEST_DB_PASSWORD', 'testpass'), $env('TEST_DB_NAME', 'testdb')),
            default => new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]),
        };
    }

    #[DataProvider('dialects')]
    public function testAScalarIsStoredAsItIs(string $dialect, string $float, string $boolean): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB param test skipped');
        }
        self::storesScalars($dialect, $float, $boolean);
    }

    public function testAScalarIsStoredAsItIsOnSqlite(): void
    {
        self::storesScalars('sqlite', 'REAL', 'BOOLEAN');
    }

    private static function storesScalars(string $dialect, string $float, string $boolean): void
    {
        $db = self::connect($dialect);
        $t = 'scp_scalars_php_' . getmypid();
        $run = static fn (string $sql, array $params = [], bool $write = true): array => self::boundLeaves($db, $dialect)['executeSQL'](
            ['sql' => $sql, 'params' => $params, 'opts' => (object) ['db' => null, 'guard' => null, 'whereDynamic' => null, 'write' => $write ? (object) ['returning' => false] : null]],
        );
        $values = [...array_map(static fn (int $i): float => fmod($i * 0.6180339887498949, 1) * 10 ** ($i % 20), range(1, 200)), 3.0, 0.1 + 0.2, 1e20, 1e300, 1e-30, 5e-324, -0.1];
        ini_set('precision', '6');
        $db->exec("DROP TABLE IF EXISTS {$t}");
        try {
            $db->exec("CREATE TABLE {$t} (id INT PRIMARY KEY, d {$float}, b {$boolean})");
            foreach ($values as $i => $d) {
                $run("INSERT INTO {$t} (id, d, b) VALUES (?, ?, ?)", [$i, $d, $i % 2 === 0]);
                self::assertCount(1, $run("SELECT id FROM {$t} WHERE id = ? AND d = ? AND b = ?", [$i, $d, $i % 2 === 0], false));
            }
            $rows = $run("SELECT id, d, b FROM {$t} ORDER BY id", [], false);
            self::assertSame($values, array_map(static fn (object $r): float => (float) $r->d, $rows));
            self::assertSame([1, 0], array_map(static fn (object $r): int => (int) $r->b, array_slice($rows, 0, 2)));
            if ($dialect === 'mysql') {
                // The rows an UPDATE wrote are read again by their key, which comes back from MySQL as a float
                $db->exec("ALTER TABLE {$t} DROP PRIMARY KEY, ADD PRIMARY KEY (d)");
                foreach ($values as $d) {
                    self::assertEquals([(object) ['d' => $d, 'b' => 1]], self::boundLeaves($db, 'mysql')['executeSQL'](['sql' => "UPDATE {$t} SET b = ? WHERE d = ? RETURNING d, b /*scp:pk=d;ai=*/", 'params' => [true, $d], 'opts' => (object) ['db' => null, 'guard' => null, 'whereDynamic' => null, 'write' => (object) ['returning' => true]]]));
                }
            }
            if ($dialect === 'postgres') {
                $db->exec("DELETE FROM {$t}");
                $run("INSERT INTO {$t} (id, d) SELECT * FROM UNNEST(?::int[], ?::double precision[])", [array_keys($values), $values]);
                self::assertSame($values, array_map(static fn (object $r): float => (float) $r->d, $run("SELECT d FROM {$t} ORDER BY id", [], false)));
                self::assertCount(count($values), $run("SELECT id FROM {$t} WHERE d = ANY(?::double precision[])", [$values], false));
            }
        } finally {
            $db->exec("DROP TABLE IF EXISTS {$t}");
        }
    }

    public function testTheTextOfAFloatIsOfNoSetting(): void
    {
        ini_set('precision', '6');
        // A locale that writes a comma, where the system has one
        $comma = setlocale(LC_ALL, 'de_DE.UTF-8', 'de_DE.utf8', 'de_DE', 'fr_FR.UTF-8', 'fr_FR');
        foreach ([0.1 + 0.2, 1.5, 1e300, -1e-30, 5e-324, 1234567.891] as $v) {
            $text = StaticBundle::floatText($v);
            self::assertSame($v, (float) $text, "{$text} (locale " . var_export($comma, true) . ')');
            self::assertStringNotContainsString(',', $text);
        }
        self::assertSame(['INF', '-INF', 'NAN'], array_map(StaticBundle::floatText(...), [INF, -INF, NAN]));
        self::assertSame(['1.5', 0, true, null, 'x', 7], StaticBundle::pdoValues([1.5, false, true, null, 'x', 7]));
        self::assertSame(['3', '-9007199254740991', '22793735874400770.0', 'INF', 'NAN'], StaticBundle::pdoValues([3.0, -9007199254740991.0, 22793735874400770.0, INF, NAN]));
        self::assertSame('{0.30000000000000004,1,NULL,INF}', StaticBundle::pgArrayLiteral([0.1 + 0.2, 1, null, INF]));
    }
}
