<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Dialect;
use LiteDbModel\Runtime\MysqlReturning;
use LiteDbModel\Runtime\ReselectBind;
use LiteDbModel\Runtime\StaticBundle;
use PHPUnit\Framework\TestCase;

/**
 * Render-layer placeholder resolution + dialect NULLS-ordering unit tests.
 *
 * The dialect placeholder render ({@see StaticBundle::renderPlaceholders}) is the render-layer step the
 * statement functions ({@see \LiteDbModel\Runtime\Rt}) apply after the dynamic (SKIP)
 * WHERE is assembled; the dialect NULLS ordering is the {@see Dialect} strategy the conformance
 * `dialect` suite pins. The byte-for-byte SQL is otherwise pinned by the frozen vector corpus.
 */
final class RenderTest extends TestCase
{
    public function testPlaceholderRewriteQuoteAware(): void
    {
        // A `?` inside a string literal is NOT a placeholder (mirrors TS renderPlaceholders).
        $this->assertSame("SELECT '?' AS q WHERE a = \$1", StaticBundle::renderPlaceholders("SELECT '?' AS q WHERE a = ?", 'postgres'));
        $this->assertSame('a = ? AND b = ?', StaticBundle::renderPlaceholders('a = ? AND b = ?', 'sqlite'));
    }

    /**
     * @dataProvider placeholderVectors
     */
    public function testPlaceholderVectors(string $text, string $rendered): void
    {
        $this->assertSame($rendered, StaticBundle::renderPlaceholders($text, 'postgres'));
        $this->assertSame($rendered, Dialect::forName('postgres')->finalizePlaceholders($text));
        $this->assertSame($text, StaticBundle::renderPlaceholders($text, 'mysql'));
        // The MySQL RETURNING recovery binds the same placeholders of the write's WHERE.
        $reselect = MysqlReturning::build("UPDATE t SET a = '?', b = ? WHERE {$text} RETURNING id /*scp:pk=id;ai=*/");
        $this->assertNotNull($reselect);
        $expected = [];
        for ($i = 0, $n = substr_count($text, '?') - substr_count($rendered, '?'); $i < $n; $i++) {
            $expected[] = ['param', $i + 1];
        }
        $this->assertSame($expected, array_map(static fn (ReselectBind $b): array => [$b->kind, $b->index], $reselect->lockBinds));
    }

    public function testNumberedPlaceholdersAreToldFromText(): void
    {
        $this->assertSame("a = '$1' AND b = ?", StaticBundle::positionalPlaceholders("a = '$1' AND b = $1"));
        $this->assertSame(
            "a = ? AND b = E' \$2 ' AND c = ? -- \$3",
            StaticBundle::positionalPlaceholders('a = $1 AND b = $q$ $2 $q$ AND c = $2 -- $3'),
        );
        $this->assertSame('"a$1" = ? AND b$1 = ?', StaticBundle::positionalPlaceholders('"a$1" = $1 AND b$1 = $12'));
    }

    /** A text PDO would misread is spelled so that the server reads the same one. */
    public function testTheTextPdoIsGiven(): void
    {
        $before84 = \PHP_VERSION_ID < 80400;
        $cases = [
            'SELECT $1, $$a?$$' => "SELECT ?, E'a?'",
            'SELECT $q$it\'s "??" \\ $$ /* -- $q$, $1' => "SELECT E'it''s \"??\" \\\\ \$\$ /* -- ', ?",
            'SELECT $$$$, $q$$q$, $1' => "SELECT E'', E'', ?",
            'SELECT $$open ?, $1' => 'SELECT $$open ?, ?',
            "a LIKE $1 ESCAPE '\\' AND b = 'x?'" => $before84 ? "a LIKE ? ESCAPE E'\\\\' AND b = 'x?'" : "a LIKE ? ESCAPE '\\' AND b = 'x?'",
            "a = 'b\\''\\c?' AND b = $1" => $before84 ? "a = E'b\\\\''\\\\c?' AND b = ?" : "a = 'b\\''\\c?' AND b = ?",
        ];
        $asIs = ["a = '\\\\' AND b = ", "a = 'b\\c' AND b = ", "a = E'\\'?' AND b = ", "a = U&'\\0041?' AND b = ", "a = 'open \\ AND b = "];
        foreach ($asIs as $sql) {
            $cases["{$sql}\$1"] = "{$sql}?";
        }
        foreach ($cases as $sql => $given) {
            $this->assertSame($given, StaticBundle::positionalPlaceholders($sql));
        }
    }

    /** Which parameters of a statement are only written: never one of a condition. */
    public function testWrittenValuesStopAtTheFirstPartThatCannotBeTold(): void
    {
        $statements = [
            'INSERT INTO t (a, b) VALUES (?, ?), (?, ?)' => 4,
            "INSERT INTO t (a, b, c) VALUES (?, CONCAT(UPPER('a'), 'it''s #1'), ?) RETURNING id /*scp:pk=id;ai=*/" => 2,
            "REPLACE INTO `t` VALUES (?, NOW(), ?)" => 2,
            "INSERT INTO t (a, b) VALUES (?, ?) ON DUPLICATE KEY UPDATE a = VALUES(a), c = 'x', b = ?" => 3,
            'INSERT INTO t (a, b) VALUES (?, ?) AS new (c, d) ON DUPLICATE KEY UPDATE a = new.c, b = ?' => 3,
            "UPDATE t SET at = NOW(), name = 'x', n = n - 1, `b-1` = ?, t.b = ? WHERE c = ?" => 2,
            'UPDATE t JOIN u ON t.id = u.id SET t.a = ? WHERE u.b = ?' => 1,
            'UPDATE t SET a = 1 WHERE id IN (1, 2) ORDER BY x, b = ?' => 0,
            'UPDATE t SET a = ?, b = COALESCE(?, 1), c = ? WHERE d = ?' => 1,
            "UPDATE t SET a = 'x, b = ?', c = ? WHERE d = ?" => 0,
            "UPDATE t SET a = 'it\\'s, b = ?', c = ? WHERE d = ?" => 0,
            'UPDATE t SET a = "x, b = ?", c = ? WHERE d = ?' => 0,
            'UPDATE t SET a = 1 /* , b = ?, c = ? */, d = ? WHERE e = ?' => 0,
            "UPDATE t SET a = 1 -- , b = ?, c = ?\n, d = ? WHERE e = ?" => 0,
            "UPDATE t SET a = 1 # , b = ?, c = ?\n, d = ? WHERE e = ?" => 0,
            'INSERT INTO t (a) SELECT a FROM u WHERE b IN (VALUES (?))' => 0,
            'INSERT INTO t SET a = ?' => 0,
            'SELECT a FROM t WHERE b = ?' => 0,
        ];
        foreach ($statements as $sql => $written) {
            $this->assertSame($written, StaticBundle::writtenValues($sql), $sql);
        }
    }

    public function testTheNumbersOfAStatement(): void
    {
        foreach (['a = $1 AND b = $2' => null, 'a = 1' => null, 'a = $2 AND b = $1' => [2, 1], 'a = $1 OR b = $1' => [1, 1], 'a = $12 AND b = $$ $3 $$' => [12]] as $sql => $numbers) {
            StaticBundle::positionalPlaceholders($sql, $got);
            $this->assertSame($numbers, $got, $sql);
        }
    }

    public function testHowManyValuesASqliteStatementTakes(): void
    {
        foreach (["a = '?'" => 0, 'a = ? AND b = ?' => 2, 'a = ?1 OR b = ?1' => 1, 'a = ?3 AND b = ?' => 4, 'a = :a' => 0] as $sql => $count) {
            $this->assertSame($count, StaticBundle::sqliteParameterCount($sql));
        }
    }

    /**
     * One vector per line: the text, a tab, its PostgreSQL render. U+2424 stands for a newline.
     *
     * @return array<string, array{string,string}>
     */
    public static function placeholderVectors(): array
    {
        $out = [];
        foreach (explode("\n", trim((string) file_get_contents(dirname(__DIR__, 2) . '/conformance/vectors/placeholders.tsv'))) as $line) {
            [$text, $rendered] = explode("\t", str_replace('␤', "\n", $line));
            $out[$text] = [$text, $rendered];
        }
        return $out;
    }

    /**
     * @dataProvider orderByNullsCases
     */
    public function testOrderByNulls(string $dialect, string $dir, string $nulls, string $expected): void
    {
        $this->assertSame($expected, Dialect::forName($dialect)->orderByNulls('created_at', $dir, $nulls));
    }

    /** @return list<array{string,string,string,string}> */
    public static function orderByNullsCases(): array
    {
        return [
            ['sqlite', 'ASC', 'FIRST', 'created_at ASC NULLS FIRST'],
            ['postgres', 'DESC', 'LAST', 'created_at DESC NULLS LAST'],
            ['mysql', 'ASC', 'FIRST', 'created_at IS NULL DESC, created_at ASC'],
            ['mysql', 'DESC', 'LAST', 'created_at IS NULL ASC, created_at DESC'],
        ];
    }

    public function testUnknownDialectFailsClosed(): void
    {
        $this->expectException(\RuntimeException::class);
        Dialect::forName('oracle')->orderByNulls('c', 'ASC', 'FIRST');
    }
}
