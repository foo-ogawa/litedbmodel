<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\StaticBundle;
use PHPUnit\Framework\TestCase;

/**
 * Render-layer placeholder resolution unit tests.
 *
 * The dialect placeholder render ({@see StaticBundle::renderPlaceholders}) is the render-layer step the
 * leaf transport ({@see \LiteDbModel\Runtime\Leaves}::executeSQL) applies after the dynamic (SKIP)
 * WHERE is assembled. The byte-for-byte SQL is otherwise pinned by the frozen vector corpus.
 */
final class RenderTest extends TestCase
{
    // @verifies SQL-1
    public function testPlaceholderRewriteQuoteAware(): void
    {
        // A `?` inside a string literal is NOT a placeholder (mirrors TS renderPlaceholders).
        $this->assertSame("SELECT '?' AS q WHERE a = \$1", StaticBundle::renderPlaceholders("SELECT '?' AS q WHERE a = ?", 'postgres'));
        $this->assertSame('a = ? AND b = ?', StaticBundle::renderPlaceholders('a = ? AND b = ?', 'sqlite'));
    }

    /**
     * @dataProvider placeholderVectors
     */
    // @verifies SQL-1, GEN-15-01, CRUD-4
    public function testPlaceholderVectors(string $text, string $rendered): void
    {
        $this->assertSame($rendered, StaticBundle::renderPlaceholders($text, 'postgres'));
        $this->assertSame($text, StaticBundle::renderPlaceholders($text, 'mysql'));
    }

    // @verifies SQL-1, SQL-1-2
    public function testNumberedPlaceholdersAreToldFromText(): void
    {
        $this->assertSame("a = '$1' AND b = ?", StaticBundle::positionalPlaceholders("a = '$1' AND b = $1"));
        $this->assertSame(
            'a = ? AND b = $q$ $2 $q$ AND c = ? -- $3',
            StaticBundle::positionalPlaceholders('a = $1 AND b = $q$ $2 $q$ AND c = $2 -- $3'),
        );
        $this->assertSame('"a$1" = ? AND b$1 = ?', StaticBundle::positionalPlaceholders('"a$1" = $1 AND b$1 = $12'));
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

    // @verifies SQL-2
    public function testDecimalListScales(): void
    {
        $listed = "SELECT v FROM JSON_TABLE(?, '\$[*]' COLUMNS(v DECIMAL(65,s) PATH '\$')) jt";
        foreach ([
            '["1","0.50","1e-3"]' => 3,
            '["1' . str_repeat('0', 39) . '.' . str_repeat('0', 30) . '","2.5000000000","1E+2"]' => 1,
            '["0.' . str_repeat('0', 29) . '1","5"]' => 30,
        ] as $values => $scale) {
            $this->assertSame(str_replace('65,s', "65,$scale", $listed), StaticBundle::writeScales($listed, [$values]));
        }
        $tuples = "JSON_TABLE(?, '\$[*]' COLUMNS(c0 DECIMAL(65,s) PATH '\$[0]', c1 DECIMAL(65,s) PATH '\$[1]')) jt";
        $this->assertStringContainsString("65,1) PATH '\$[0]', c1 DECIMAL(65,2)", StaticBundle::writeScales($tuples, ['[[1,"2.25"],["3.5",4]]']));
        $named = "JSON_TABLE(?, '\$[*]' COLUMNS(k DECIMAL(65,s) PATH '\$.k')) v";
        $this->assertStringContainsString('65,1)', StaticBundle::writeScales($named, ['[{"a":"0.123","k":"-7.5"},{"k":8,"a":"x,]"}]']));
    }
}
