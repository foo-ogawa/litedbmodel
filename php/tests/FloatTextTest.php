<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\StaticBundle;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\transaction;

/** A float is written with every one of its digits, whatever `precision` and the locale of the process are. */
final class FloatTextTest extends TestCase
{
    private string $precision;

    protected function setUp(): void
    {
        $this->precision = (string) ini_get('precision');
        ini_set('precision', '6');
        // A locale that writes a comma, where the system has one.
        setlocale(LC_ALL, 'de_DE.UTF-8', 'de_DE.utf8', 'de_DE', 'fr_FR.UTF-8', 'fr_FR');
    }

    protected function tearDown(): void
    {
        ini_set('precision', $this->precision);
        setlocale(LC_ALL, 'C');
    }

    // @verifies SQL-2, COL-3
    public function testTheTextOfAFloatIsOfNoSetting(): void
    {
        foreach ([0.1 + 0.2, 1.5, 1e300, -1e-30, 5e-324, 1234567.891] as $v) {
            $text = StaticBundle::floatText($v);
            self::assertSame($v, (float) $text, $text);
            self::assertStringNotContainsString(',', $text);
        }
        self::assertSame(['INF', '-INF', 'NAN'], array_map(StaticBundle::floatText(...), [INF, -INF, NAN]));
        self::assertSame('{0.30000000000000004,1,NULL,INF}', StaticBundle::pgArrayLiteral([0.1 + 0.2, 1, null, INF]));
    }

    // @verifies SQL-2, COL-3, COL-8
    public function testAFloatIsStoredAndFoundAsItIs(): void
    {
        $values = [...array_map(static fn (int $i): float => fmod($i * 0.6180339887498949, 1) * 10 ** ($i % 20), range(1, 200)), 3.0, 0.1 + 0.2, 1e20, 1e300, 1e-30, 5e-324, -0.1];
        $ctx = Context::of(new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]));
        $rows = Leaves::withTransport($ctx, 'sqlite', static fn (): array => transaction($ctx, static function () use ($values): array {
            Leaves::writeSQL('CREATE TABLE floats (id INTEGER PRIMARY KEY, d REAL)', []);
            foreach ($values as $i => $d) {
                Leaves::writeSQL('INSERT INTO floats (id, d) VALUES (?, ?)', [$i, $d]);
                self::assertCount(1, Leaves::executeSQL('SELECT id FROM floats WHERE id = ? AND d = ?', [$i, $d]));
            }
            return Leaves::executeSQL('SELECT d FROM floats ORDER BY id', []);
        }, null, 'sqlite'));
        self::assertSame($values, array_map(static fn (object $row): float => (float) $row->d, $rows));
    }
}
