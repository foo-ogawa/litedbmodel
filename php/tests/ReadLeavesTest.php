<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use BehaviorContractsNative\BehaviorError;
use LiteDbModel\Runtime\Leaves;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\use_;
use function LiteDbModel\Runtime\withMiddlewareScope;

/**
 * The leaves a read and its relations run on: `query`, `distinct` and `attach` ({@see Leaves}).
 */
final class ReadLeavesTest extends TestCase
{
    private const FIELDS = ['model' => 'Post', 'columns' => [['id', 'int'], ['title', ['nullable' => 'string', 'optional' => false]], ['tags', ['list' => 'Tag']]]];

    /** @return list<array{0: list<mixed>, 1: list<int|null>}> what `query` calls the read function of the generated code with */
    private static function calls(string $sql, ?\stdClass $opts = null, array $fields = self::FIELDS): array
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $calls = [];
        Leaves::withTransport($pdo, 'sqlite', static function () use ($sql, $opts, $fields, &$calls): array {
            return Leaves::query($sql, [], '', '', 0, 0, $opts, $fields, static function (array $rows, array $pos) use (&$calls): array {
                $calls[] = [$rows, $pos];
                return [];
            });
        });
        return $calls;
    }

    public function testTheColumnsAreFoundByNameAndARelationIsEmpty(): void
    {
        self::assertSame([[[['a', 7, 'x', []], [null, 8, 'y', []]], [1, 0, 3]]], self::calls("SELECT 'a' AS title, 7 AS id, 'x' AS other UNION ALL SELECT NULL, 8, 'y'"));
        self::assertSame([[[[7, []]], [0, null, 1]]], self::calls('SELECT 7 AS id'));
        self::assertSame([], self::calls('SELECT 7 AS id WHERE 1 = 0'));
    }

    public function testOfTwoColumnsOfOneNameTheLaterIsTheValue(): void
    {
        self::assertSame([[[[8, 'a', []]], [0, 1, 2]]], self::calls("SELECT 7 AS id, 'a' AS title, 8 AS id"));
    }

    public function testAColumnIsReadAsItIsDeclared(): void
    {
        $opts = (object) ['db' => null, 'parts' => null, 'guard' => null, 'cast' => (object) ['bool' => ['title'], 'text' => ['id', 'absent']]];
        $fields = ['model' => 'Post', 'columns' => [['id', 'string'], ...array_slice(self::FIELDS['columns'], 1)]];
        self::assertSame([[[['7', true, []]], [0, 1, 2]]], self::calls('SELECT 7 AS id, 1 AS title', $opts, $fields));
    }

    // @verifies COL-8-1
    public function testAnElementOfAnotherTypeThanTheDeclaredListFails(): void
    {
        require_once __DIR__ . '/../conformance/behaviors_sqlite.php'; // the failures are of the generated code
        $read = fn (mixed $element, array|string $list): array|string => withMiddlewareScope(function () use ($element, $list): array|string {
            use_(createMiddleware(['execute' => fn (callable $next, string $sql, array $params): array => [(object) ['v' => null], (object) ['v' => $list]]]));
            return self::calls('SELECT 1', null, ['model' => 'Item', 'columns' => [['v', ['nullable' => ['list' => $element], 'optional' => false]]]])[0][0][1][0];
        });
        self::assertSame(['a', null, '1'], $read('string', ['a', null, '1']));
        self::assertSame([1.0, 1.5], $read('float', [1, 1.5]));
        self::assertSame([2, null, 1], $read(['nullable' => 'int'], [2.0, null, 1]));
        self::assertSame([], $read('bool', []));
        // SQLite and MySQL hold a list as its JSON text, and PostgreSQL gives a NUMERIC as its text.
        self::assertSame([true, null], $read(['nullable' => 'bool'], '[true, null]'));
        self::assertSame([-0.25, null, 3.0], $read(['nullable' => 'float'], '[-0.25, null, 3]'));
        self::assertSame([PHP_INT_MAX], $read('int', '[9223372036854775807]'));
        self::assertSame(['水', 'a"b'], $read('string', '["\u6c34", "a\"b"]'));
        self::assertSame([-0.25, null, INF], $read(['nullable' => 'float'], ['-0.25', null, 'Infinity']));
        self::assertSame(['5', '{"a": 1}'], [$read('int', '5'), $read('int', '{"a": 1}')]); // what is no list the generated code refuses
        foreach ([['int', [1, 'x'], 'v[1]: expected int, got string'], ['string', [1], 'v[0]: expected string, got number'], ['bool', [1], 'v[0]: expected bool, got number'], ['int', [1.5], 'v[0]: expected int, got number'], ['bool', '[true, 1]', 'v[1]: expected bool, got number'], ['float', ['1.5', 'x'], 'v[1]: expected float, got string']] as [$element, $list, $message]) {
            try {
                $read($element, $list);
                self::fail('it did not fail');
            } catch (BehaviorError $e) {
                self::assertSame(['TYPE_MISMATCH', "Item: {$message}"], [$e->failureCode, $e->getMessage()]);
            }
        }
    }

    public function testAMiddlewareSeesRecordsAndItsChangeIsRead(): void
    {
        $calls = withMiddlewareScope(static function (): array {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params): array {
                $rows = $next($sql, $params);
                $rows[0]->title = 'changed';
                unset($rows[1]->title);
                return $rows;
            }]));
            return self::calls("SELECT 7 AS id, 'a' AS title UNION ALL SELECT 8, 'b'");
        });
        self::assertSame([[[[7, 'changed', []], [0 => 8, 2 => []]], [0, 1, 2]]], $calls);
    }

    public function testDistinctLeavesOutNullAndWhatIsThere(): void
    {
        self::assertSame([2, 1], Leaves::distinct([2, null, 1, 2, '1']));
        $keys = [(object) ['a' => 1, 'b' => 2], (object) ['a' => 1, 'b' => 2], (object) ['a' => 1, 'b' => null], null, (object) ['a' => 2, 'b' => 1]];
        self::assertSame([$keys[0], $keys[4]], Leaves::distinct($keys));
        $three = static fn (int $c): object => (object) ['a' => 1, 'b' => (object) ['a' => 2, 'b' => $c]];
        self::assertCount(2, Leaves::distinct([$three(3), $three(3), $three(4)]));
    }

    public function testTuplesAreWrittenAsTheStatementTakesThem(): void
    {
        $key = static fn (mixed $a, mixed $b): object => (object) ['a' => $a, 'b' => $b];
        self::assertSame('[[1,2],[9007199254740993,-4]]', Leaves::tuples([$key(1, 2), $key(9007199254740993, -4)]));
        self::assertSame('[["a\\"/b","é"],[true,1.5]]', Leaves::tuples([$key('a"/b', 'é'), $key(true, 1.5)]));
        self::assertSame('[[1,"x",3]]', Leaves::tuples([$key(1, $key('x', 3))]));
        self::assertSame('[]', Leaves::tuples([]));
    }
}
