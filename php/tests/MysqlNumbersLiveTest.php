<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\SqlFailure;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\transaction;

/**
 * LIVE-DB (PG:5433, MySQL:3307): a number is stored, and found, as it was written — alone, where PDO hands it over as
 * text, and in the ONE JSON text MySQL takes the records of a batch write and the values of a list as. Each statement
 * is one the TS generator makes, run through the leaf a generated module calls.
 * Set LITEDBMODEL_SKIP_LIVE=1 to run the pure-unit suite.
 */
final class MysqlNumbersLiveTest extends TestCase
{
    /** MySQL rounds the second when it reads it out of JSON as a number, and PHP's text of it is 14 digits long. */
    private const FRACTIONS = [0.1 + 0.2, 123456789012345.67, 1 / 3, -1.5, 1e-7, 1e25];

    private const SOURCE = "JSON_TABLE(?, '\$[*]' COLUMNS(id DECIMAL(65,30) PATH '\$.id', d DOUBLE PATH '\$.d')) jt";

    protected function setUp(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB integration test skipped');
        }
    }

    /** @return array<string, array{0: string, 1: callable(): \PDO}> */
    public static function databases(): array
    {
        return MiddlewareLiveTest::liveDrivers();
    }

    private static function table(\PDO $db): void
    {
        $db->exec('DROP TABLE IF EXISTS numbers_php');
        $db->exec('CREATE TABLE numbers_php (id INT PRIMARY KEY, d DOUBLE PRECISION, n INT)');
    }

    private static function on(\PDO $db, string $dialect, \Closure $fn): mixed
    {
        $ctx = Context::of($db);
        return Leaves::withTransport($ctx, $dialect, static fn (): mixed => transaction($ctx, $fn, null, $dialect));
    }

    /**
     * @dataProvider databases
     */
    // @verifies SQL-2
    public function testAFractionKeepsEveryDigit(string $dialect, callable $connect): void
    {
        $db = $connect();
        self::table($db);
        $saved = self::on($db, $dialect, static function (): array {
            foreach (self::FRACTIONS as $id => $d) {
                Leaves::writeSQL('INSERT INTO numbers_php (id, d) VALUES (?, ?)', [$id, $d]);
                Leaves::writeSQL('UPDATE numbers_php SET n = 1 WHERE d = ?', [$d]);
            }
            return Leaves::executeSQL('SELECT d, n FROM numbers_php ORDER BY id', []);
        });
        $this->assertSame(self::FRACTIONS, array_map(static fn (object $row): float => (float) $row->d, $saved));
        $this->assertSame(array_fill(0, count(self::FRACTIONS), 1), array_map(static fn (object $row): int => (int) $row->n, $saved));
        if ($dialect === 'postgres') {
            $found = self::on($db, $dialect, static fn (): array => Leaves::executeSQL('SELECT id FROM numbers_php WHERE d = ANY(?::float8[])', [self::FRACTIONS]));
            $this->assertCount(count(self::FRACTIONS), $found);
        }
    }

    // @verifies SQL-2
    public function testABatchAndAListKeepEveryDigit(): void
    {
        $db = MiddlewareLiveTest::liveDrivers()['mysql'][1]();
        self::table($db);
        $records = array_map(static fn (int $id, float $d): \stdClass => (object) ['id' => $id, 'd' => $d], array_keys(self::FRACTIONS), self::FRACTIONS);
        self::on($db, 'mysql', static fn (): int => Leaves::writeSQL('INSERT INTO numbers_php (id, d) SELECT jt.id, jt.d FROM ' . self::SOURCE, [$records]));
        $this->assertSame(self::FRACTIONS[1], $records[1]->d, "the caller's records stay as they are");
        $saved = self::on($db, 'mysql', static fn (): array => Leaves::executeSQL('SELECT d FROM numbers_php ORDER BY id', []));
        $this->assertSame(self::FRACTIONS, array_map(static fn (object $row): float => (float) $row->d, $saved));
        $found = self::on($db, 'mysql', static fn (): array => Leaves::executeSQL("SELECT id FROM numbers_php WHERE d IN (SELECT v FROM JSON_TABLE(?, '\$[*]' COLUMNS(v DOUBLE PATH '\$')) jt)", [self::FRACTIONS]));
        $this->assertCount(count(self::FRACTIONS), $found);
    }

    // @verifies SQL-2
    public function testABatchWithNanOrAnInfinityFails(): void
    {
        $db = MiddlewareLiveTest::liveDrivers()['mysql'][1]();
        self::table($db);
        foreach ([NAN, INF, -INF] as $d) {
            try {
                self::on($db, 'mysql', static fn (): int => Leaves::writeSQL('INSERT INTO numbers_php (id, d) SELECT jt.id, jt.d FROM ' . self::SOURCE, [[(object) ['id' => 1, 'd' => 1.5], (object) ['id' => 2, 'd' => $d]]]));
                $this->fail("a batch with {$d} succeeded");
            } catch (SqlFailure) {
                $this->assertSame(0, (int) $db->query('SELECT COUNT(*) FROM numbers_php')->fetchColumn());
            }
        }
    }
    /**
     * A BIT column stores the text `0` as its byte, 48.
     */
    // @verifies COL-8-2
    public function testMySqlWritesAFalseThatABitColumnTakes(): void
    {
        $db = MiddlewareLiveTest::liveDrivers()['mysql'][1]();
        $db->exec('DROP TABLE IF EXISTS numbers_php');
        $db->exec("CREATE TABLE numbers_php (id INT PRIMARY KEY, b1 BIT(1), b8 BIT(8), t1 TINYINT(1), name VARCHAR(9), e ENUM('0','1'))");
        $insert = 'INSERT INTO numbers_php (id, b1, b8, t1, name) VALUES (?, ?, ?, ?, ?)';
        $saved = self::on($db, 'mysql', static function () use ($insert): array {
            Leaves::writeSQL($insert, [1, false, false, false, false]);
            Leaves::writeSQL('INSERT INTO numbers_php (id) VALUES (?), (?)', [2, 3]);
            Leaves::writeSQL('UPDATE numbers_php SET b1 = ?, b8 = ?, t1 = ?, name = ? WHERE id = ?', [false, false, false, false, 2]);
            Leaves::writeSQL("{$insert} ON DUPLICATE KEY UPDATE b1 = VALUES(b1), b8 = VALUES(b8), t1 = VALUES(t1), name = VALUES(name)", [3, false, false, false, false]);
            $keys = (object) ['idColumn' => '', 'before' => null, 'after' => (object) ['sql' => 'SELECT id FROM numbers_php WHERE id = ?', 'params' => [4], 'tail' => ''], 'anchorSql' => '', 'counted' => false, 'skipsDuplicate' => false, 'duplicates' => null];
            Leaves::writeReturningSQL($insert, [4, false, false, false, false], $keys);
            // The same statement with other values than `false`, after it had one.
            Leaves::writeSQL($insert, [5, null, 7, true, true]);
            return Leaves::executeSQL('SELECT id, b1 + 0 AS b1, b8 + 0 AS b8, t1, name FROM numbers_php ORDER BY id', []);
        });
        $rows = array_map(static fn (object $row): array => array_map(strval(...), array_values((array) $row)), $saved);
        $this->assertSame([['1', '0', '0', '0', '0'], ['2', '0', '0', '0', '0'], ['3', '0', '0', '0', '0'], ['4', '0', '0', '0', '0']], array_slice($rows, 0, 4));
        $this->assertSame(['5', '', '7', '1', '1'], $rows[4]);
        // A text of digits where a `false` was before is still a text.
        $name = self::on($db, 'mysql', static function () use ($insert): string {
            Leaves::writeSQL($insert, [7, null, null, null, '007']);
            return Leaves::executeSQL('SELECT name FROM numbers_php WHERE id = 7', [])[0]->name;
        });
        $this->assertSame('007', $name);

        // After a text and a call, and in the ON DUPLICATE KEY UPDATE.
        $written = self::on($db, 'mysql', static function (): array {
            Leaves::writeSQL('INSERT INTO numbers_php (id) VALUES (?), (?)', [8, 9]);
            Leaves::writeSQL("UPDATE numbers_php SET name = '0', t1 = ABS(0), b8 = ?, b1 = ? WHERE id = ?", [false, false, 8]);
            Leaves::writeSQL("INSERT INTO numbers_php (id, name, t1) VALUES (?, '0', ?) ON DUPLICATE KEY UPDATE name = '0', t1 = VALUES(t1), b8 = ?, b1 = ?", [9, false, false, false]);
            return Leaves::executeSQL('SELECT b1 + 0 AS b1, b8 + 0 AS b8, t1, name FROM numbers_php WHERE id IN (8, 9) ORDER BY id', []);
        });
        $this->assertSame([['0', '0', '0', '0'], ['0', '0', '0', '0']], array_map(static fn (object $row): array => array_map(strval(...), array_values((array) $row)), $written));

        $changes = self::on($db, 'mysql', static function (): array {
            Leaves::writeSQL('INSERT INTO numbers_php (id, name, e) VALUES (?, ?, ?)', [6, 'abc', true]);
            return [Leaves::executeSQL('SELECT e FROM numbers_php WHERE id = 6', [])[0]->e, Leaves::runSQL('UPDATE numbers_php SET t1 = ? WHERE name = ? AND id = ?', [false, false, 6])];
        });
        // A written `true` is the number 1, which an ENUM takes as its first member.
        $this->assertSame(['0', 0], $changes);
    }

    /** An integer or a boolean goes as a number: a BIT column takes it, and is found by it with an index and without. */
    // @verifies COL-8, COL-8-2
    public function testMySqlWritesAnIntegerThatABitColumnTakes(): void
    {
        $db = MiddlewareLiveTest::liveDrivers()['mysql'][1]();
        $db->exec('DROP TABLE IF EXISTS numbers_php');
        $db->exec('CREATE TABLE numbers_php (id INT PRIMARY KEY, flag BIT(1), bits BIT(8), wide BIT(64), name VARCHAR(9))');
        $insert = 'INSERT INTO numbers_php (id, flag, bits, wide) VALUES (?, ?, ?, ?)';
        $saved = self::on($db, 'mysql', static function () use ($insert): array {
            Leaves::writeSQL($insert, [1, true, 7, PHP_INT_MAX]);
            Leaves::writeSQL($insert, [2, 1, 0, 55]);
            Leaves::writeSQL('INSERT INTO numbers_php (id) VALUES (?)', [3]);
            Leaves::writeSQL('UPDATE numbers_php SET flag = ?, bits = ?, wide = ? WHERE id = ?', [0, 255, 7, 3]);
            Leaves::writeSQL("{$insert} ON DUPLICATE KEY UPDATE bits = ?", [3, 0, 0, 0, 200]);
            return Leaves::executeSQL('SELECT flag + 0 AS flag, bits + 0 AS bits, CAST(wide + 0 AS SIGNED) AS wide FROM numbers_php ORDER BY id', []);
        });
        $this->assertSame([[1, 7, PHP_INT_MAX], [1, 0, 55], [0, 200, 7]], array_map(static fn (object $row): array => array_values((array) $row), $saved));

        $found = self::on($db, 'mysql', static function (): array {
            Leaves::writeSQL("UPDATE numbers_php SET name = '7x' WHERE id = ?", [1]);
            return [
                Leaves::executeSQL('SELECT id, flag, bits, wide FROM numbers_php WHERE flag = ? AND bits = ? AND wide = ?', [true, 7, PHP_INT_MAX])[0],
                // By hand, a text is not equal to an integer of a condition that only begins it.
                Leaves::executeRaw('SELECT COUNT(*) AS n FROM numbers_php WHERE name = ?', [7])->rows[0]->n,
            ];
        });
        $this->assertEquals([(object) ['id' => 1, 'flag' => 1, 'bits' => 7, 'wide' => PHP_INT_MAX], 0], $found);

        // A statement keeps the values bound to it: one that is given too few after it had them all still fails.
        foreach ([[4, 1, 1], [4, 1, 1, 1, 1]] as $values) {
            try {
                self::on($db, 'mysql', static fn (): mixed => Leaves::writeSQL($insert, $values));
                $this->fail('a statement given another number of values ran');
            } catch (SqlFailure) {
            }
        }
        $this->assertSame(3, self::on($db, 'mysql', static fn (): mixed => Leaves::executeSQL('SELECT COUNT(*) AS n FROM numbers_php', []))[0]->n);
    }

    /**
     * Each way of writing a value to a BIT column by hand, `%s` where the column of the row 1 takes it.
     *
     * @return array<string, array{string, 1?: list<mixed>}>
     */
    public static function writes(): array
    {
        $statements = [
            'UPDATE numbers_php SET wide = ? WHERE id = 1',
            'UPDATE numbers_php SET wide = (?), name = ? WHERE id = 1 AND id <> ?' => ['a', 7],
            'UPDATE numbers_php SET wide := ? ORDER BY id LIMIT 1',
            'UPDATE `numbers_php` AS t SET `t`.`wide` = ? WHERE t.id = 1',
            'UPDATE numbers_php SET wide = (SELECT ?) WHERE id = 1',
            'UPDATE numbers_php t JOIN (SELECT 1 AS id) v ON v.id = t.id SET t.wide = ?',
            'WITH v AS (SELECT 1 AS id) UPDATE numbers_php t JOIN v ON v.id = t.id SET t.wide = ?',
            '/* a ? b */ UPDATE numbers_php SET wide = ? WHERE id = 1',
            "-- it's ?\nUPDATE numbers_php SET /* , id = ? */ wide = ? # ?\n WHERE id = 1",
            '/*!40000 UPDATE */ numbers_php SET wide = ? WHERE id = 1',
            "UPDATE numbers_php SET name = 'a?', wide = ? WHERE id = 1",
            'UPDATE numbers_php SET name = "?, \\" ?", wide = ? WHERE id = 1',
            "UPDATE numbers_php SET name = 'it\\'s ?', wide = ? WHERE id = 1",
            "UPDATE numbers_php SET name = 'it''s ?', wide = ? WHERE id = 1",
            'REPLACE INTO numbers_php SET id = 1, wide = ?',
            'INSERT INTO numbers_php SET id = 1, wide = 0 ON DUPLICATE KEY UPDATE wide = ?',
            'INSERT INTO numbers_php SET id = 1, name = 1, wide = 0 AS n ON DUPLICATE KEY UPDATE name = n.name, wide = ?',
            'REPLACE numbers_php (id, wide) VALUES (1, ?)',
            'REPLACE INTO numbers_php (id, wide) VALUE (1, ?)',
            'REPLACE INTO numbers_php (id, wide) VALUES ROW(2, 0), ROW(1, ?)',
            "REPLACE INTO numbers_php (id, name, wide) VALUES (1, CONCAT('?', IFNULL(NULL, 'b')), ?)",
            'REPLACE INTO numbers_php (id, wide) SELECT 1, ?',
            'REPLACE INTO numbers_php (id, wide) SELECT DISTINCT 1, ? AS w FROM numbers_php WHERE id = 1',
            'REPLACE INTO numbers_php (id, wide) (SELECT 2, 0) UNION ALL (SELECT 1, ? LIMIT 1)',
            'REPLACE INTO numbers_php (id, wide) WITH v AS (SELECT 1 AS id) SELECT id, ? FROM v',
            'INSERT INTO numbers_php (id) SELECT v.id FROM (SELECT 1 AS id) v JOIN (SELECT 1 AS id) w ON v.id = w.id ON DUPLICATE KEY UPDATE wide = ?',
            'UPDATE numbers_php SET wide = COALESCE(?, NULL) WHERE id = 1',
            'UPDATE numbers_php SET wide = IFNULL(NULL, ?) WHERE id = 1',
            'UPDATE numbers_php SET wide = IF(id = 1, ?, NULL) WHERE id = 1',
            'UPDATE numbers_php SET wide = CASE id WHEN 2 THEN NULL ELSE ? END WHERE id = 1',
            'REPLACE INTO numbers_php (id, wide) VALUES (1, COALESCE(?, NULL))',
            // A function or an operator makes a number of a text beside one.
            'UPDATE numbers_php SET wide = COALESCE(?, 1) WHERE id = 1',
            'UPDATE numbers_php SET wide = IF(id = 1, ?, wide) WHERE id = 1',
            'UPDATE numbers_php SET wide = CASE id WHEN 1 THEN ? ELSE wide END WHERE id = 1',
            'UPDATE numbers_php SET wide = 0 | ? WHERE id = 1',
            'UPDATE numbers_php SET wide = ? + 0 WHERE id = 1',
            // By an expression that gives it as it is, or by a table made in the statement.
            'UPDATE numbers_php SET wide = NULLIF(?, NULL) WHERE id = 1',
            'UPDATE numbers_php SET wide = +? WHERE id = 1',
            'UPDATE numbers_php SET wide = (SELECT MAX(?)) WHERE id = 1',
            'UPDATE numbers_php SET wide = (SELECT ANY_VALUE(?)) WHERE id = 1',
            'UPDATE numbers_php t JOIN (SELECT ? AS w, ? AS id) v ON v.id = t.id SET t.wide = v.w' => [1],
            'UPDATE numbers_php t, (SELECT ? AS w, 1 AS id UNION ALL SELECT 0, 2) v SET t.wide = v.w WHERE t.id = v.id',
            'UPDATE numbers_php t JOIN (SELECT 0, 2 UNION ALL SELECT ?, ?) v (w, id) ON v.id = t.id SET t.wide = v.w' => [1],
            'UPDATE numbers_php t JOIN (SELECT ? AS `W`, 1 AS id) v ON v.id = t.id SET t.wide = COALESCE(v.`w`, NULL)',
            'WITH v AS (SELECT ? AS w, ? AS id) UPDATE numbers_php t JOIN v ON v.id = t.id SET t.wide = v.w' => [1],
            'WITH v (w) AS (SELECT ?) UPDATE numbers_php SET wide = (SELECT w FROM v) WHERE id = 1',
            'REPLACE INTO numbers_php (wide, id) SELECT v.w, v.i FROM (SELECT ? AS w, ? AS i) v' => [1],
            'INSERT INTO numbers_php (wide, id) SELECT v.wide, v.id FROM (SELECT ? AS wide, ? AS id) v ON DUPLICATE KEY UPDATE wide = VALUES(wide)' => [1],
            // The way to write a value that is compared there too.
            'UPDATE numbers_php t JOIN (SELECT 1 AS id, CAST(? AS SIGNED) AS w) v ON v.id = t.id SET t.wide = v.w',
            'UPDATE numbers_php SET wide = NULLIF(CAST(? AS SIGNED), NULL) WHERE id = 1',
        ];
        $cases = [];
        foreach ($statements as $sql => $more) {
            [$sql, $more] = is_int($sql) ? [$more, []] : [$sql, $more];
            $cases[$sql] = [$sql, $more];
        }
        return $cases;
    }

    /** @param list<mixed> $more the values after the one of the column */
    // @verifies COL-8, COL-8-2
    #[DataProvider('writes')]
    public function testABitColumnHoldsTheIntegerEveryStatementGivesIt_mysql(string $sql, array $more): void
    {
        $db = MiddlewareLiveTest::liveDrivers()['mysql'][1]();
        $db->exec('DROP TABLE IF EXISTS numbers_php');
        $db->exec('CREATE TABLE numbers_php (id INT PRIMARY KEY, wide BIT(64), name VARCHAR(20))');
        foreach ([5, 0, true, false, PHP_INT_MAX] as $value) {
            $db->exec("REPLACE INTO numbers_php VALUES (1, 3, 'x')");
            self::on($db, 'mysql', static fn (): int => Leaves::writeSQL($sql, [$value, ...$more]));
            $this->assertSame([[1, (int) $value]], $db->query('SELECT id, CAST(wide + 0 AS SIGNED) FROM numbers_php WHERE id = 1')->fetchAll(\PDO::FETCH_NUM), var_export($value, true));
        }
    }

    // @verifies COL-8-2
    public function testACallTakesAnInteger_mysql(): void
    {
        $db = MiddlewareLiveTest::liveDrivers()['mysql'][1]();
        $db->exec('DROP TABLE IF EXISTS numbers_php');
        $db->exec('CREATE TABLE numbers_php (id INT PRIMARY KEY, wide BIT(64), name VARCHAR(20))');
        $db->exec('DROP PROCEDURE IF EXISTS numbers_php_call');
        $db->exec('CREATE PROCEDURE numbers_php_call(IN w BIT(64), IN n VARCHAR(9)) INSERT INTO numbers_php VALUES (1, w, n)');
        try {
            self::on($db, 'mysql', static fn (): int => Leaves::writeSQL('CALL numbers_php_call(?, ?)', [5, 7]));
            $this->assertSame([[5, '7']], $db->query('SELECT CAST(wide + 0 AS SIGNED), name FROM numbers_php')->fetchAll(\PDO::FETCH_NUM));
        } finally {
            $db->exec('DROP PROCEDURE numbers_php_call');
        }
    }

    /** The digits of a number are other bits: 49 is the byte of '1', and 12594 the bytes of '12'. */
    // @verifies COL-8-2, SQL-2
    public function testABitColumnIsFoundByTheNumberItHolds_mysql(): void
    {
        $db = MiddlewareLiveTest::liveDrivers()['mysql'][1]();
        foreach (['', ', KEY (flag), KEY (bits), KEY (wide)'] as $keys) {
            $db->exec('DROP TABLE IF EXISTS numbers_php');
            $db->exec("CREATE TABLE numbers_php (id INT PRIMARY KEY, flag BIT(1), bits BIT(8), wide BIT(16){$keys})");
            foreach ([['flag', [true], [1, 4]], ['flag', [false], [2, 3]], ['flag', [true, false], [1, 2, 3, 4]], ['bits', [1], [1]], ['bits', [0], [3]], ['bits', [49, 0], [2, 3]], ['wide', [1], [1]], ['wide', [12], [3]], ['wide', [12, 12594], [3, 4]]] as [$column, $values, $ids]) {
                $rest = array_values(array_diff([1, 2, 3, 4], $ids));
                foreach (["/*v*/{$column} IN (/*[*/?/*]*/)" => $ids, "/*v*/{$column} NOT IN (/*[*/?/*]*/)" => $rest] + (count($values) === 1 ? ["{$column} = ?" => $ids, "{$column} <> ?" => $rest] : []) as $where => $want) {
                    [$mark, $condition] = str_starts_with($where, '/*v*/') ? ['/*v*/', substr($where, 5)] : ['', $where];
                    $given = [$mark === '' ? $values[0] : $values];
                    $db->exec("REPLACE INTO numbers_php VALUES (1, b'1', 1, 1), (2, b'0', 49, 49), (3, b'0', 0, 12), (4, b'1', 48, 12594), (5, NULL, NULL, NULL)");
                    $what = "{$where} " . json_encode($values) . $keys;
                    $this->assertSame($want, array_column(self::on($db, 'mysql', static fn (): array => Leaves::executeSQL("{$mark}SELECT id FROM numbers_php WHERE {$condition} ORDER BY id", $given)), 'id'), $what);
                    $this->assertSame(count($want), self::on($db, 'mysql', static fn (): int => Leaves::writeSQL("{$mark}DELETE FROM numbers_php WHERE {$condition}", $given)), $what);
                    $this->assertSame([], array_intersect($want, $db->query('SELECT id FROM numbers_php')->fetchAll(\PDO::FETCH_COLUMN)), $what);
                }
            }
        }
    }

    /**
     * In a comparison a number is equal to every text without one: in a statement written by hand the value stays a text there, wherever
     * the comparison is.
     */
    // @verifies COL-8-2
    public function testAnIntegerOfAComparisonIsNotEqualToATextWithoutOne_mysql(): void
    {
        $db = MiddlewareLiveTest::liveDrivers()['mysql'][1]();
        $db->exec('DROP TABLE IF EXISTS numbers_php');
        $db->exec('CREATE TABLE numbers_php (id INT PRIMARY KEY, wide BIT(64), name VARCHAR(20))');
        foreach ([
            'UPDATE numbers_php SET wide = 9 WHERE name = ?', 'UPDATE numbers_php SET wide = 9 WHERE name IN (?)', 'UPDATE numbers_php SET wide = 9 WHERE (?) = name',
            'UPDATE numbers_php SET wide = 9 WHERE name = (SELECT ?)', 'UPDATE numbers_php SET wide = IF(name = ?, 9, wide)', 'UPDATE numbers_php SET wide = IF(NULLIF(name, ?) IS NULL, 9, wide)', 'UPDATE numbers_php SET wide = CASE name WHEN ? THEN 9 ELSE wide END',
            'UPDATE numbers_php t JOIN (SELECT ? AS name) v ON v.name = t.name SET t.wide = 9', 'WITH v AS (SELECT ? AS name) UPDATE numbers_php t JOIN v ON v.name = t.name SET t.wide = 9',
            'INSERT INTO numbers_php (id) SELECT id FROM (SELECT id FROM numbers_php WHERE name = ?) v ON DUPLICATE KEY UPDATE wide = 9',
        ] as $sql) {
            $db->exec("REPLACE INTO numbers_php VALUES (1, 3, 'x')");
            self::on($db, 'mysql', static fn (): int => Leaves::runSQL($sql, [0]));
            $this->assertSame([[3]], $db->query('SELECT CAST(wide + 0 AS SIGNED) FROM numbers_php')->fetchAll(\PDO::FETCH_NUM), $sql);
        }
    }

    /** An integer (a key of a PHP array, `'123'`, is one) is equal to the text of its digits, and not to others that read as it. */
    // @verifies COL-8-2
    public function testAnIntegerATableMadeInTheStatementComparesIsATextThere_mysql(): void
    {
        $db = MiddlewareLiveTest::liveDrivers()['mysql'][1]();
        $db->exec('DROP TABLE IF EXISTS numbers_php');
        $db->exec('CREATE TABLE numbers_php (id INT PRIMARY KEY, n INT, name VARCHAR(20))');
        $key = array_key_first(['123' => true]);
        foreach ([
            'UPDATE numbers_php t JOIN (SELECT ? AS w) v ON v.w = t.name SET t.n = v.w',
            'UPDATE numbers_php t JOIN (SELECT ? AS w) v ON `v`.`W` = t.name SET t.n = v.w',
            'UPDATE numbers_php t JOIN (SELECT ? AS name) v USING (name) SET t.n = v.name',
            'UPDATE numbers_php t NATURAL JOIN (SELECT ? AS name) v SET t.n = 123',
            'UPDATE numbers_php t JOIN (SELECT ?) v (w) ON v.w = t.name SET t.n = v.w',
            'UPDATE numbers_php t JOIN (SELECT q.w AS z FROM (SELECT ? AS w) q) v ON v.z = t.name SET t.n = v.z',
            'UPDATE numbers_php t JOIN (SELECT * FROM (SELECT ? AS w) q) v (z) ON v.z = t.name SET t.n = v.z',
            'UPDATE numbers_php t JOIN (SELECT 1 AS a, (SELECT ? AS w) z) v ON v.z = t.name SET t.n = v.z',
            'WITH v AS (SELECT ? AS w) UPDATE numbers_php t JOIN v ON v.w = t.name SET t.n = v.w',
            'WITH a AS (SELECT ? AS w), b (z) AS (SELECT a.w FROM a) UPDATE numbers_php t JOIN b ON b.z = t.name SET t.n = b.z',
            'WITH v AS (SELECT ? AS w) UPDATE numbers_php SET n = (SELECT w FROM v) WHERE name IN (SELECT * FROM v)',
            'WITH v AS (SELECT ? AS w) UPDATE numbers_php SET n = (SELECT w FROM v) WHERE name IN (TABLE v)',
            'UPDATE numbers_php t JOIN (SELECT ? AS w) v SET t.n = IF(v.w = t.name, v.w, t.n)',
            'UPDATE numbers_php SET n = 123 WHERE NULLIF(name, ?) IS NULL',
        ] as $sql) {
            $db->exec("REPLACE INTO numbers_php VALUES (1, 0, '123'), (2, 0, '0123'), (3, 0, '123.0')");
            self::on($db, 'mysql', static fn (): int => Leaves::runSQL($sql, [$key]));
            $this->assertSame([[123], [0], [0]], $db->query('SELECT n FROM numbers_php ORDER BY id')->fetchAll(\PDO::FETCH_NUM), $sql);
        }
        // A DELETE by hand that returns its rows deletes those it read.
        $db->exec("REPLACE INTO numbers_php VALUES (1, 0, '123'), (2, 0, '0123'), (3, 0, 'x')");
        $this->assertSame([1], array_column(self::on($db, 'mysql', static fn (): array => Leaves::executeRaw('DELETE FROM numbers_php WHERE name = ? RETURNING id', [123])->rows), 'id'));
        $this->assertSame([2, 3], $db->query('SELECT id FROM numbers_php ORDER BY id')->fetchAll(\PDO::FETCH_COLUMN));
        // A greatest text is not the greatest number.
        self::on($db, 'mysql', static fn (): int => Leaves::runSQL('UPDATE numbers_php SET n = (SELECT MAX(w) FROM (SELECT ? AS w UNION ALL SELECT ?) v)', [9, 10]));
        $this->assertSame([[9]], $db->query('SELECT DISTINCT n FROM numbers_php')->fetchAll(\PDO::FETCH_NUM));
    }
}
