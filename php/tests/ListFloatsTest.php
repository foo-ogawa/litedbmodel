<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Leaves;
use PHPUnit\Framework\TestCase;

/**
 * Rows written together through one list param with an infinity or a NaN, as a generated createMany binds them on
 * SQLite, are stored: the JSON of the list is the one SQLite reads.
 */
final class ListFloatsTest extends TestCase
{
    // @verifies SQL-2, COL-3
    public function testAnInfinityInAListIsWritten_sqlite(): void
    {
        $db = new \PDO('sqlite::memory:');
        $db->exec('CREATE TABLE t (id INT PRIMARY KEY, f REAL)');
        $rows = [(object) ['id' => 1, 'f' => INF], (object) ['id' => 2, 'f' => -INF], (object) ['id' => 3, 'f' => NAN]];
        $insert = 'INSERT INTO t (id, f) SELECT json_extract(value, \'$.id\'), json_extract(value, \'$.f\') FROM json_each(?)';
        Leaves::withTransport($db, 'sqlite', static fn () => Leaves::runInTransaction(static fn () => Leaves::writeSQL($insert, [$rows])));
        $got = $db->query('SELECT f IS NULL, f = 9e999, f = -9e999 FROM t ORDER BY id')->fetchAll(\PDO::FETCH_NUM);
        self::assertEquals([[0, 1, 0], [0, 0, 1], [1, null, null]], $got);
    }
}
