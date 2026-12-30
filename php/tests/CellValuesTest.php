<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\StaticBundle;
use PHPUnit\Framework\TestCase;

/** The values PDO alone gets wrong: a PostgreSQL array (its text) and a `false` parameter (an empty string). */
final class CellValuesTest extends TestCase
{
    // @verifies GEN-12-01
    public function testAnArraysTextReadsAsTheListItWrites(): void
    {
        self::assertSame([1, null, 3], StaticBundle::pgArrayValue('{1,NULL,3}', 'int4'));
        self::assertSame(['a b', 'c"d\\', null, 'NULL', '{x,y}'], StaticBundle::pgArrayValue('{"a b","c\\"d\\\\",NULL,"NULL","{x,y}"}', 'text'));
        self::assertSame([[1, 2], [3, 4]], StaticBundle::pgArrayValue('{{1,2},{3,4}}', 'int8'));
        self::assertSame([true, false], StaticBundle::pgArrayValue('{t,f}', 'bool'));
        self::assertSame(['1.10'], StaticBundle::pgArrayValue('{1.10}', 'numeric'));
        self::assertSame([], StaticBundle::pgArrayValue('{}', 'int4'));
        $this->expectException(\UnexpectedValueException::class);
        StaticBundle::pgArrayValue('{1,', 'int4');
    }

    // @verifies COL-8-2
    public function testAFalseParameterIsZero(): void
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE t (id INTEGER, flag INTEGER)');
        $pdo->exec('INSERT INTO t VALUES (1, 0), (2, 1)');
        $ids = static fn (bool $flag): array => array_column(Leaves::withTransport($pdo, 'sqlite', static fn (): array => Leaves::executeSQL(
            ...['sql' => 'SELECT id FROM t WHERE flag = ?', 'params' => [$flag], 'opts' => null]
        )), 'id');
        self::assertSame([[1], [2]], [$ids(false), $ids(true)]);
    }

    /** A sum has no type of a column, which SQLite would read the text of a number by. */
    // @verifies COL-9
    public function testANumberIsComparedWithAComputedOneOnSqlite(): void
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE t (id INTEGER, n INTEGER, x REAL, name TEXT)');
        $pdo->exec("INSERT INTO t VALUES (1, 2, 0.5, '7'), (1, 3, 1.0, '7'), (2, 4, 4.0, '8')");
        $ids = static fn (string $condition, mixed ...$params): array => array_column(Leaves::withTransport($pdo, 'sqlite', static fn (): array => Leaves::executeSQL(
            ...['sql' => "SELECT id FROM (SELECT id, SUM(n) AS n, SUM(x) AS x, MAX(name) AS name, 'a ? b' AS q FROM t GROUP BY id) WHERE {$condition} ORDER BY id", 'params' => $params, 'opts' => null]
        )), 'id');
        self::assertSame([1], $ids('n = ?', 5));
        self::assertSame([2], $ids('n < ? AND x > ?', 5, 1.5));
        self::assertSame([1], $ids('x = ?2 AND n = ?1', 5, 1.5));
        self::assertSame([1], $ids("q = 'a ? b' AND x = ?", 1.5));
        self::assertSame([1], $ids('name = ?', '7')); // a text stays one
        self::assertSame([], $ids('n = ?', '5'));
        self::assertSame([1], $ids('n = ?', 5)); // the same text, with a number again
    }
}
