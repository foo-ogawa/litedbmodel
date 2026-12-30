<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\Middleware;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\use_;

/**
 * A PostgreSQL BIT(1) column declared boolean, and a BIT(n) column declared an integer, are read as the value the bits hold;
 * one declared a text is its digits.
 */
final class PostgresBitLiveTest extends TestCase
{
    private const FIELDS = ['model' => 'Bit', 'columns' => [['flag', ['nullable' => 'bool']], ['bits', ['nullable' => 'int']], ['wide', ['nullable' => 'int']], ['text', ['nullable' => 'string']]]];

    private \PDO $db;

    protected function setUp(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB integration test skipped');
        }
        $this->db = MiddlewareLiveTest::liveDrivers()['postgres'][1]();
        $this->db->exec('DROP TABLE IF EXISTS scp_pgbit_php');
        $this->db->exec('CREATE TABLE scp_pgbit_php (id INT PRIMARY KEY, flag BIT(1), bits BIT(3), wide BIT(64), loose VARBIT, list BIT(2)[], total NUMERIC)');
        $this->db->exec("INSERT INTO scp_pgbit_php VALUES (1, B'1', B'101', 9223372036854775807::bit(64), B'101', ARRAY[B'11'], 101), (2, B'0', B'000', 0::bit(64), B'', NULL, 0), (3, NULL, NULL, NULL, NULL, NULL, NULL)");
    }

    protected function tearDown(): void
    {
        $this->db->exec('DROP TABLE IF EXISTS scp_pgbit_php');
    }

    /** @return list<list<mixed>> */
    private function read(bool $seen, string $columns, string $where = '', array $fields = self::FIELDS): array
    {
        return Middleware::run(function () use ($seen, $columns, $where, $fields): array {
            if ($seen) {
                use_(createMiddleware(['execute' => static fn (callable $next, string $sql, array $params): mixed => $next($sql, $params)]));
            }
            $sql = "SELECT {$columns} FROM scp_pgbit_php {$where} ORDER BY id";
            return Leaves::withTransport(Context::of($this->db), 'postgres', static fn (): array => Leaves::query($sql, [], '', '', 0, 0, null, $fields, static fn (array $rows, array $pos): array => array_map(
                static fn (array $row): array => array_map(static fn (int $i): mixed => $row[$i], $pos),
                $rows,
            )));
        });
    }

    /** @return array<string, array{bool}> */
    public static function ways(): array
    {
        return ['driver rows' => [false], 'middleware rows' => [true]];
    }

    /** @dataProvider ways */
    // @verifies COL-8
    public function testPostgresBitColumnsAreReadAsTheValuesTheyHold(bool $seen): void
    {
        $this->assertSame([[true, 5, PHP_INT_MAX, '101'], [false, 0, 0, '000'], [null, null, null, null]], $this->read($seen, 'flag, bits, wide, bits AS text'));
        // The digits of a NUMERIC are those of a decimal.
        $this->assertSame([[true, 101, PHP_INT_MAX, null]], $this->read($seen, 'flag, total AS bits, wide, NULL AS text', 'WHERE id = 1'));
    }

    /** @dataProvider ways */
    // @verifies COL-8, COL-8-1
    public function testPostgresBitsThatAreNoNumberFailWhereOneIsDeclared(bool $seen): void
    {
        $list = ['model' => 'Bit', 'columns' => [['list', ['nullable' => ['list' => ['nullable' => 'int']]]]]];
        $ones = str_repeat('1', 64);
        foreach ([['flag, loose AS bits, wide, NULL AS text', self::FIELDS], ["flag, bits, B'{$ones}' AS wide, NULL AS text", self::FIELDS], ['list', $list]] as [$columns, $fields]) {
            try {
                $this->read($seen, $columns, 'WHERE id = 1', $fields);
                $this->fail("{$columns} is read as numbers");
            } catch (\UnexpectedValueException $e) {
                $this->assertStringContainsString('BIT', strtoupper($e->getMessage()));
            }
        }
    }

    /** PDO sends a query of its own to say the type of a column. */
    // @verifies COL-8, PERF-1
    public function testTheTypeOfAnIntegerColumnIsNotAskedFor(): void
    {
        $this->db->setAttribute(\PDO::ATTR_STATEMENT_CLASS, [CountingStatement::class]);
        $fields = ['model' => 'Bit', 'columns' => [['id', 'int'], ['small', 'int'], ['total', ['nullable' => 'int']]]];
        $asked = function (string $total) use ($fields): int {
            CountingStatement::$asked = 0;
            $this->assertSame([[1, 1, $total === 'NULL' ? null : 1]], $this->read(false, "id, 1::smallint AS small, {$total} AS total", 'WHERE id = 1', $fields));
            return CountingStatement::$asked;
        };
        $this->assertSame(0, $asked('1::bigint'));
        // The digits of a decimal may be those of bits: the type is asked for once for each text on a connection.
        $this->assertGreaterThan(0, $asked('1::numeric'));
        $this->assertSame(0, $asked('5::int / 5'));
    }

    // @verifies COL-8, RAW-2
    public function testPostgresBitsOfRawSqlAreTheirDigits(): void
    {
        $rows = Middleware::run(fn (): array => Leaves::withTransport(Context::of($this->db), 'postgres', static fn (): array => Leaves::executeRaw('SELECT bits, loose, list FROM scp_pgbit_php WHERE id = 1', [])->rows));
        $this->assertEquals([(object) ['bits' => '101', 'loose' => '101', 'list' => ['11']]], $rows);
    }
}

/** Counts how often the type of a column is asked for. */
final class CountingStatement extends \PDOStatement
{
    public static int $asked = 0;

    protected function __construct()
    {
    }

    public function getColumnMeta(int $column): array|false
    {
        self::$asked++;
        return parent::getColumnMeta($column);
    }
}
