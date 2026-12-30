<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\MysqlWrites;
use PHPUnit\Framework\TestCase;

/** Which parameters of a MySQL statement are the value of a column as they are. What each comes to on a server: MysqlNumbersLiveTest. */
final class MysqlWritesTest extends TestCase
{
    // @verifies COL-8-2
    public function testTheParametersThatAreTheValueOfAColumn(): void
    {
        $statements = [
            'INSERT INTO t (a, b) VALUES (?, ?), (?, ?)' => [0, 1, 2, 3],
            'INSERT INTO t () VALUES (), (?)' => [0],
            "INSERT INTO t (a, b, c) VALUES (?, CONCAT(UPPER(?), 'it''s #1'), ?)" => [0, 2],
            'INSERT INTO value (a) VALUES (?)' => [0],
            'INSERT IGNORE INTO t PARTITION (p) (a) VALUES (?)' => [0],
            'INSERT INTO t (a, b) VALUES (?, ?) ON DUPLICATE KEY UPDATE a = VALUES(a), c = ? + 1, b = ?' => [0, 1, 3],
            'INSERT INTO t (a, b) VALUES (?, ?) AS new (c, d) ON DUPLICATE KEY UPDATE a = new.c, b = ?' => [0, 1, 2],
            'INSERT INTO t SET a = ?, b = ? <=> a, c = ?' => [0, 2],
            'INSERT INTO t (a) SELECT ? FROM u WHERE b = ? UNION SELECT ? LIMIT ?' => [0, 2],
            'INSERT INTO t (a) SELECT a FROM u WHERE b IN (VALUES (?))' => [],
            'INSERT INTO t (a) SELECT x.a FROM (SELECT ? AS a) x JOIN u ON u.b = ?' => [0],
            'INSERT INTO t (a) SELECT x.a FROM (SELECT ? AS a) x JOIN u ON u.a = ?' => [],
            'INSERT INTO t (a) (SELECT ? FROM (SELECT ? AS b) x WHERE b = 1) EXCEPT ((SELECT ?))' => [0, 2],
            'INSERT INTO t (a) WITH v AS (SELECT ? AS b) SELECT ? FROM v WHERE b = 1' => [1],
            'UPDATE t SET a = 1 WHERE id IN (1, 2) ORDER BY x, b = ?' => [],
            'UPDATE t SET a = ?, b = COALESCE(?, 1), c = ? WHERE d = ?' => [0, 1, 2],
            'UPDATE t SET a = COALESCE(?, NULL) = b, c = IFNULL(?, ?) + 1, d = (COALESCE(NULL, IFNULL(?, a)))' => [3],
            'UPDATE t SET a = IF(b = ?, ?, NULL), c = IF(?, ?, ?), d = IF(?, ? = e, NULL), e = IF(?, ? + 1, ?)' => [1, 3, 4, 9],
            'UPDATE t SET a = CASE WHEN b = ? THEN ? WHEN ? THEN CASE c WHEN ? THEN ? END ELSE (?) END, d = ?' => [1, 4, 5, 6],
            'UPDATE t SET a = CASE b WHEN 1 THEN ? ELSE ? = c END, d = CASE WHEN 1 THEN ? END = e' => [0],
            'UPDATE t SET a = NULLIF(?, b), c = GREATEST(?, d), e = CONCAT(?, ?), f = ELT(1, ?)' => [],
            'UPDATE t SET a = NULLIF(?, NULL), b = +?, c = (SELECT MAX(?)), d = ANY_VALUE(?), e = MIN(?) + 1' => [0, 1, 2, 3],
            'UPDATE t SET a = ? = b, c = ? IN (?), d = ? COLLATE utf8mb4_bin, e = -?, f = ? DIV 2' => [],
            'UPDATE t SET a = (?), b = ((?)), c = (? + 1), d = (?, ?) = (1, 2), e = (?) + 1' => [0, 1],
            'INSERT INTO t (a, b, c) VALUES (?, ?, ? + 1), (?,? , (?))' => [0, 1, 3, 4, 5],
            'INSERT INTO t (a, b, c) SELECT ?, ?, ? = d FROM u' => [0, 1],
            'INSERT INTO t (a, b, c) VALUES (1 + ?, ?, ?), (f(?), ?, 1)' => [1, 2, 4],
            'UPDATE t SET a = (SELECT ? FROM u WHERE b = ?), c = (SELECT ?) + 1, d = (SELECT ? = e)' => [0],
            'UPDATE t SET a = NOW() + INTERVAL ? DAY, b = ? LIMIT ?' => [1],
            'UPDATE t SET a = 1 -- , b = ?' . "\n" . ', d = ? WHERE e = ?' => [0],
            'UPDATE t SET a = 1--?, b = ?' => [1],
            'UPDATE t SET a = 4/2, b = ?' => [0],
            'WITH v AS (SELECT ? AS a) UPDATE t JOIN v ON v.a = t.a SET t.b = ?' => [1],
            'CALL p(?, 1, ? + 1, ?)' => [0, 2],
            'SET @a = ?' => [],
            'SELECT a, ? FROM t WHERE b = ? FOR UPDATE' => [],
            'DELETE FROM t WHERE a = ?' => [],
        ];
        foreach ($statements as $sql => $written) {
            $this->assertSame($written, MysqlWrites::of($sql, substr_count(preg_replace('/-- .*/', '', $sql), '?')), $sql);
        }
    }

    /** The columns of a table made in the statement: `[…]` where the value goes to a column and to nothing that may compare it. */
    // @verifies COL-8-2
    public function testTheColumnsOfATableMadeInTheStatement(): void
    {
        $statements = [
            'UPDATE t JOIN (SELECT ? AS id, ? AS w) v ON v.id = t.id SET t.w = v.w' => [1],
            'UPDATE t JOIN (SELECT ? id, ? w UNION ALL SELECT ?, ? UNION SELECT ?, ?) AS v ON v.id = t.id SET t.w = v.w, t.x = 1' => [1, 3, 5],
            'UPDATE t, (SELECT ? AS id, ? AS w) v SET t.w = v.w WHERE t.id = v.id' => [1],
            'UPDATE t JOIN (SELECT ?, ? UNION ALL SELECT ?, ?) v (id, w) ON v.id = t.id SET t.w = v.w' => [1, 3],
            'WITH v AS (SELECT ? AS id, ? AS w) UPDATE t JOIN v ON v.id = t.id SET t.w = v.w' => [1],
            'WITH v (id, w) AS (SELECT ?, ? UNION ALL SELECT ?, ?) UPDATE t JOIN v ON v.id = t.id SET t.w = v.w' => [1, 3],
            'WITH v AS (SELECT ? AS w) UPDATE t SET t.w = (SELECT w FROM v)' => [0],
            'UPDATE t JOIN (SELECT ? AS `id`, NULLIF(?, NULL) AS `W`) v ON v.id = t.id SET t.`w` = COALESCE(v.w, NULL)' => [1],
            'INSERT INTO t (id, w) SELECT v.id, v.w FROM (SELECT ? AS id, ? AS w UNION ALL SELECT ?, ?) v ON DUPLICATE KEY UPDATE w = VALUES(w)' => [0, 1, 2, 3],
            'INSERT INTO t (id, w) SELECT id, w FROM (SELECT ? AS id, ? AS w) v ON DUPLICATE KEY UPDATE w = v.w' => [0, 1],
            'INSERT INTO t (id, w) SELECT ?, v.w FROM (SELECT ? AS w) v WHERE NOT EXISTS (SELECT * FROM t WHERE t.id = ?)' => [0, 1],
            // Compared, by the name.
            'UPDATE t JOIN (SELECT ? AS w) v ON v.w = t.w SET t.n = v.w' => [],
            'UPDATE t JOIN (SELECT ? AS w) v ON `v`.`W` = t.code SET t.n = v.w' => [],
            'UPDATE t JOIN (SELECT ? AS w) v ON v."w" = t.code SET t.n = v.w' => [],
            'UPDATE t JOIN (SELECT ? AS w, ? AS x) v USING (w) SET t.n = v.w, t.x = v.x' => [1],
            'UPDATE t NATURAL JOIN (SELECT ? AS w, ? AS x) v SET t.n = v.x' => [],
            'UPDATE t JOIN (SELECT ? AS w) v SET t.n = IF(v.w = t.code, 1, v.w)' => [],
            'UPDATE t JOIN (SELECT ? AS w) v SET t.n = v.w = t.code' => [],
            'UPDATE t JOIN (SELECT ? AS w) v SET t.n = COALESCE(v.w, 1) = t.code' => [],
            'UPDATE t JOIN (SELECT ? AS w) v SET t.n = NULLIF(v.w, t.code)' => [],
            'UPDATE t JOIN (SELECT ? AS w) v SET t.n = v.w WHERE t.w = 1' => [],
            'UPDATE t JOIN (SELECT u.id, u.code = w FROM u JOIN (SELECT ? AS w) q) v (id, same) ON v.id = t.id SET t.n = v.same' => [],
            'UPDATE t JOIN (SELECT u.id, BINARY w FROM u JOIN (SELECT ? AS w) q) v (id, z) ON v.z = t.code SET t.n = 1' => [],
            // Compared under another name, or by its place.
            'UPDATE t JOIN (SELECT q.w AS z FROM (SELECT ? AS w) q) v ON v.z = t.code SET t.n = v.z' => [],
            'UPDATE t JOIN (SELECT w FROM (SELECT ? AS w) q) v (z) ON v.z = t.code SET t.n = v.z' => [],
            'UPDATE t JOIN (SELECT * FROM (SELECT ? AS w) q) v (z) ON v.z = t.code SET t.n = v.z' => [],
            'WITH a AS (SELECT ? AS w), b (z) AS (SELECT a.* FROM a) UPDATE t JOIN b ON b.z = t.code SET t.n = b.z' => [],
            'INSERT INTO t (n) SELECT v.w AS z FROM (SELECT ? AS w) v ORDER BY z LIMIT 1' => [],
            'INSERT INTO t (n) SELECT v.w FROM (SELECT ? AS w UNION ALL SELECT ?) v ORDER BY 1 LIMIT 1' => [],
            'INSERT INTO t (n) SELECT w FROM (SELECT ? AS w UNION ALL SELECT ?) v GROUP BY w' => [],
            'UPDATE t JOIN (SELECT ? AS w EXCEPT SELECT code FROM u) v SET t.n = v.w' => [],
            'INSERT INTO t (n) SELECT v.w FROM (SELECT ? AS w UNION ALL SELECT ?) v JOIN u ORDER BY u.id, 1 LIMIT 1' => [],
            'UPDATE t SET n = (SELECT MAX(w) FROM (SELECT ? AS w UNION ALL SELECT ?) v)' => [],
            'WITH v AS (SELECT ? AS w) UPDATE t SET n = (SELECT w FROM v) WHERE code IN (SELECT * FROM v)' => [],
            'WITH v AS (SELECT ? AS w) UPDATE t SET n = (SELECT w FROM v) WHERE code IN (TABLE v)' => [],
            'UPDATE t JOIN (SELECT 1 AS a, (SELECT ? AS w) z) v ON v.z = t.code SET t.n = v.z' => [],
            // No name to tell it by.
            'UPDATE t JOIN (SELECT ?, 1 AS id) v ON v.id = t.id SET t.n = 1' => [],
            'UPDATE t JOIN (SELECT ? AS w UNION ALL SELECT ?, ?) v SET t.n = v.w' => [0],
            'UPDATE t JOIN ((SELECT ? AS w) UNION ALL (SELECT ?)) v SET t.n = v.w' => [],
            'UPDATE t JOIN (SELECT ? AS é) v ON v.É = t.code SET t.n = v.é' => [],
            'UPDATE t SET n = 1 WHERE code IN (1, (SELECT ? AS w)) OR code = (SELECT ? AS x)' => [],
            'DELETE t FROM t JOIN (SELECT ? AS w) v ON v.w = t.w' => [],
            'SELECT v.w FROM (SELECT ? AS w) v' => [],
        ];
        foreach ($statements as $sql => $written) {
            $this->assertSame($written, MysqlWrites::of($sql, substr_count($sql, '?')), $sql);
        }
    }

    /** `\` is a character of a string like any other where the server reads it so (NO_BACKSLASH_ESCAPES): the count of the values tells. */
    // @verifies COL-8-2
    public function testAStringEndsWhereTheServerEndsIt(): void
    {
        $this->assertSame([0], MysqlWrites::of("UPDATE t SET a = 'it\\'s ?', b = ? WHERE c = 'x'", 1));
        $this->assertSame([0, 1], MysqlWrites::of("UPDATE t SET a = 'C:\\', b = ?, c = 'D:\\', d = ?", 2));
        $this->assertSame([], MysqlWrites::of('UPDATE t SET a = ?', 2), 'the statement fails');
    }
}
