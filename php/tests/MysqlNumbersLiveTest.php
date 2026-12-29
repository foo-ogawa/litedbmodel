<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\LiveDb;
use PHPUnit\Framework\TestCase;

/**
 * A list a generated write sends to MySQL: every number of it is stored as it is. MySQL reads a fraction out of a JSON number
 * to about 16 digits, so the leaf sends its digits as a text. The statements are the TS compiler's own mysql output.
 *
 * Runs by default; LITEDBMODEL_SKIP_LIVE=1 skips it (the inverted gate of the other php live suites).
 */
final class MysqlNumbersLiveTest extends TestCase
{
    use RelationThroughLeavesTrait;

    public function testAListKeepsEveryNumber(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB number test skipped');
        }
        $db = LiveDb::mysql(
            getenv('TEST_MYSQL_HOST') ?: '127.0.0.1',
            (int) (getenv('TEST_MYSQL_PORT') ?: '3307'),
            getenv('TEST_MYSQL_USER') ?: 'testuser',
            getenv('TEST_MYSQL_PASSWORD') ?: 'testpass',
            getenv('TEST_MYSQL_DB') ?: 'testdb',
        );
        $t = 'scp_numbers_php_' . getmypid();
        $values = [...array_map(static fn (int $i): float => fmod($i * 0.6180339887498949, 1), range(1, 2000)), 3.0, 1e20, 1e300, 1e-30, 5e-324, -0.1];
        $run = static fn (string $sql, array $params = [], ?object $write = null): array => self::boundLeaves($db, 'mysql')['executeSQL'](
            ['sql' => $sql, 'params' => $params, 'opts' => (object) ['db' => null, 'guard' => null, 'whereDynamic' => null, 'write' => $write]],
        );
        $saved = static fn (): array => array_map(static fn (object $r): float => (float) $r->d, $run("SELECT d FROM {$t} ORDER BY id"));
        $write = (object) ['returning' => false];
        $db->exec("DROP TABLE IF EXISTS {$t}");
        try {
            $db->exec("CREATE TABLE {$t} (id INT PRIMARY KEY, d DOUBLE)");
            foreach ([static fn (float $d, int $i): object => (object) ['d' => $d, 'id' => $i], static fn (float $d, int $i): array => ['d' => $d, 'id' => $i]] as $row) {
                $rows = array_map($row, $values, array_keys($values));
                $db->exec("DELETE FROM {$t}");
                $run("INSERT INTO {$t} (d, id) SELECT JSON_UNQUOTE(jt.d), JSON_UNQUOTE(jt.id) FROM JSON_TABLE(?, '$[*]' COLUMNS(d JSON PATH '$.d', id JSON PATH '$.id')) jt", [$rows], $write);
                self::assertSame($values, $saved());
                $db->exec("UPDATE {$t} SET d = 0");
                $run("UPDATE {$t} AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', d DOUBLE PATH '$.d')) AS v ON u.id = v.id SET u.d = v.d", [$rows], $write);
                self::assertSame($values, $saved());
            }
            self::assertCount(count($values), $run("SELECT id FROM {$t} WHERE d IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DOUBLE PATH '$')) jt)", [$values]));
        } finally {
            $db->exec("DROP TABLE IF EXISTS {$t}");
        }
    }
}
