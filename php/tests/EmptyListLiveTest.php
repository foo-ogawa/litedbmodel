<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\LiveDb;
use PHPUnit\Framework\TestCase;

/** LIVE-DB (PG:5433): the `executeSQL` leaf with a list that has no values. */
final class EmptyListLiveTest extends TestCase
{
    protected function setUp(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB test skipped');
        }
    }

    private static function onPg(callable $fn): mixed
    {
        $db = LiveDb::postgres(
            getenv('TEST_DB_HOST') ?: 'localhost',
            (int) (getenv('TEST_DB_PORT') ?: '5433'),
            getenv('TEST_DB_USER') ?: 'testuser',
            getenv('TEST_DB_PASSWORD') ?: 'testpass',
            getenv('TEST_DB_NAME') ?: 'testdb',
        );
        return Leaves::withTransport($db, 'postgres', $fn);
    }

    // @verifies REL-1-1, SQL-2
    public function testACompositeKeyRelationWithNoKeyIsEmpty(): void
    {
        $sql = 'SELECT k.key0 AS tenant_id, k.key1 AS id FROM (SELECT (_t->>0)::int AS key0, (_t->>1)::int AS key1 '
            . 'FROM json_array_elements(?::json) AS _t) AS k';
        self::onPg(fn () => $this->assertSame([], Leaves::executeSQL($sql, [Leaves::tuples([])])));
    }

    // @verifies COND-10-1, SQL-2
    public function testAnyOfNoDeclaredTypeTakesAnEmptyListAgainstAnIntegerColumn(): void
    {
        $sql = 'SELECT id FROM (VALUES (1)) AS t (id) WHERE id = ANY(?)';
        $this->assertSame([], self::onPg(static fn (): array => Leaves::executeSQL($sql, [[]])));
    }

    /** README.md@a93f47ca lines 664-666: the functions called in place of the JSONB operators with a question mark. */
    // @verifies SQL-1-1
    public function testTheFunctionsOfTheJsonbOperatorsWithAQuestionMarkRun(): void
    {
        $docs = '(VALUES (1, \'{"a": 1, "b": 2}\'::jsonb), (2, \'{"b": 1}\'::jsonb), (3, \'{"c": 1}\'::jsonb)) AS t (id, doc)';
        foreach ([
            ['jsonb_exists(doc, ?)', ['a'], [1]],
            ['jsonb_exists_any(doc, ARRAY[?, ?])', ['a', 'c'], [1, 3]],
            ['jsonb_exists_all(doc, ARRAY[?, ?])', ['a', 'b'], [1]],
        ] as [$where, $keys, $ids]) {
            $rows = self::onPg(static fn (): array => Leaves::executeSQL("SELECT id FROM {$docs} WHERE {$where} ORDER BY id", $keys));
            $this->assertSame($ids, array_column($rows, 'id'), $where);
        }
    }

    public function testAnArrayIsAListWhereverItsColumnIs(): void
    {
        $fields = ['model' => 'Row', 'columns' => [['id', 'int'], ['tags', ['list' => 'string']]]];
        $cells = static fn (array $rows, array $pos): array => array_map(static fn (array $r): object => (object) ['id' => $r[$pos[0]], 'tags' => $r[$pos[1]]], $rows);
        foreach (["SELECT 1 AS id, ARRAY['a', 'b'] AS tags", "SELECT 0 AS id, 1 AS id, ARRAY['a', 'b'] AS tags"] as $sql) {
            foreach ([Leaves::executeSQL(...), static fn (string $sql): array => Leaves::query($sql, [], '', '', 0, 0, null, $fields, $cells)] as $read) {
                $rows = self::onPg(static fn (): array => $read($sql, []));
                $this->assertEquals([(object) ['id' => 1, 'tags' => ['a', 'b']]], $rows, $sql);
            }
        }
    }
}
