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
 * leaf transport ({@see \LiteDbModel\Runtime\Leaves}::executeSQL) applies after the dynamic (SKIP)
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

    /** A deferred array cast holds every value of the list. */
    public function testDeferredArrayCast(): void
    {
        foreach ([['text[]', []], ['bigint[]', [1, 3000000000]], ['numeric[]', [5.0, 1.5]], ['boolean[]', [true]], ['text[]', ['a']]] as [$expected, $values]) {
            self::assertSame("x = ANY(?::{$expected})", StaticBundle::resolvePgArrayCast('x = ANY(?::@@PG_ARRAY_CAST@@)', $values));
        }
    }
}
