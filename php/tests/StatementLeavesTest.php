<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\LimitExceededError;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\transaction;
use function LiteDbModel\Runtime\use_;
use function LiteDbModel\Runtime\withMiddlewareScope;

/**
 * The statement leaves' parts and caps, `runSQL`, and the value leaves ({@see Leaves}), on in-memory SQLite — the
 * PHP port of the same cases in `test/scp/leaves.test.ts`.
 */
final class StatementLeavesTest extends TestCase
{
    private static function pdo(): \PDO
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, age INTEGER, status TEXT)');
        $pdo->exec("INSERT INTO users (id, name, age, status) VALUES (7, 'a', 1, 'live'), (8, 'b', 2, 'live'), (9, 'c', 3, 'gone')");
        return $pdo;
    }

    /** @param array<string, mixed> $fields */
    private static function opts(array $fields): \stdClass
    {
        return (object) [...['db' => null, 'parts' => null, 'guard' => null, 'cast' => null], ...$fields];
    }

    /** @param list<\stdClass> $items */
    private static function setPart(array $items, bool $needed): \stdClass
    {
        return (object) ['lead' => ' SET ', 'join' => ', ', 'items' => $items, 'tail' => '', 'tailParams' => [], 'needed' => $needed];
    }

    private static function item(bool $skipped, string $sql, mixed $param): \stdClass
    {
        return (object) ['skipped' => $skipped, 'sql' => $sql, 'params' => [$param]];
    }

    /**
     * Run `$fn` in a transaction on `$pdo`, recording each statement the execute middleware sees.
     *
     * @return array{0: mixed, 1: list<array{0: string, 1: list<mixed>}>}
     */
    private static function recorded(\PDO $pdo, callable $fn): array
    {
        $seen = new \ArrayObject();
        $result = withMiddlewareScope(static function () use ($pdo, $fn, $seen): mixed {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use ($seen): mixed {
                $seen[] = [$sql, $params];
                return $next($sql, $params);
            }]));
            $ctx = Context::of($pdo);
            return Leaves::withTransport($ctx, 'sqlite', static fn (): mixed => transaction($ctx, $fn, null, 'sqlite'));
        });
        return [$result, array_values(array_filter($seen->getArrayCopy(), static fn (array $s): bool => preg_match('/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)/', $s[0]) !== 1))];
    }

    // @verifies GEN-15-01, GEN-4
    public function testPartsJoinInTextOrderAndBindParamsInTheOrderOfThatText(): void
    {
        $set = self::setPart([self::item(false, 'name = ?', 'n'), self::item(true, 'status = ?', null), self::item(false, 'age = ?', 5)], true);
        $set->tail = ' WHERE id >= ?';
        $set->tailParams = [8];
        $live = (object) ['lead' => ' AND ', 'join' => ' AND ', 'items' => [self::item(false, 'status = ?', 'live')], 'tail' => '', 'tailParams' => [], 'needed' => false];
        [$written, $seen] = self::recorded(self::pdo(), static fn (): int => Leaves::writeSQL('UPDATE users', [], 'User.update', ' AND ', 12, 0, self::opts(['parts' => [$set, $live]])));
        self::assertSame([['UPDATE users SET name = ?, age = ? WHERE id >= ? AND status = ?', ['n', 5, 8, 'live']]], $seen);
        self::assertSame(1, $written);
    }

    // @verifies GEN-15-01
    public function testANeededPartWithNoItemLeftRunsNothing(): void
    {
        $none = self::opts(['parts' => [self::setPart([self::item(true, 'name = ?', null)], true)]]);
        [$got, $seen] = self::recorded(self::pdo(), static fn (): array => [
            Leaves::writeSQL('UPDATE users', [], '', '', 0, 0, $none),
            Leaves::writeReturningSQL('UPDATE users', [], null, '', '', 0, 0, $none),
            Leaves::executeSQL('SELECT id FROM users', [], '', '', 0, 0, $none),
        ]);
        self::assertSame([0, [], []], $got);
        self::assertSame([], $seen);
    }

    // @verifies LIMIT-1, GEN-10-01
    public function testAFindOverItsCapFailsWithTheFindError(): void
    {
        $pdo = self::pdo();
        try {
            Leaves::withTransport($pdo, 'sqlite', static fn (): array => Leaves::executeSQL('SELECT id FROM users', [], 'User.find', ' WHERE ', 20, 0, self::opts(['guard' => (object) ['limit' => 2, 'model' => 'users', 'relation' => '']])));
            self::fail('the cap must trip');
        } catch (LimitExceededError $e) {
            self::assertSame([2, 3, 'find', 'users'], [$e->limit, $e->count, $e->context, $e->model]);
        }
        $rows = Leaves::withTransport($pdo, 'sqlite', static fn (): array => Leaves::executeSQL('SELECT id FROM users', [], '', '', 0, 0, self::opts(['guard' => (object) ['limit' => 3, 'model' => 'users', 'relation' => '']])));
        self::assertCount(3, $rows);
    }

    // @verifies TX-9-1
    public function testRunSqlWritesOutsideATransactionAndReturnsTheNumberOfRows(): void
    {
        $pdo = self::pdo();
        self::assertSame(3, Leaves::withTransport($pdo, 'sqlite', static fn (): int => Leaves::runSQL('UPDATE users SET age = age + ?', [10], null)));
        self::assertSame([11, 12, 13], array_map('intval', $pdo->query('SELECT age FROM users ORDER BY id')->fetchAll(\PDO::FETCH_COLUMN)));
        self::assertSame(3, Leaves::withTransport($pdo, 'sqlite', static fn (): int => Leaves::runSQL('SELECT id FROM users', [], null)));
    }

    // @verifies GEN-4
    public function testFirstOneConcat(): void
    {
        $a = (object) ['id' => 1];
        $b = (object) ['id' => 2];
        self::assertSame($a, Leaves::first([$a, $b]));
        self::assertNull(Leaves::first([]));
        self::assertSame($a, Leaves::one([$a]));
        $only = [$a];
        self::assertSame($only, Leaves::concat([$only]));
        self::assertSame([], Leaves::concat([]));
        self::assertSame([$a, $b], Leaves::concat([[$a], [], [$b]]));
        $this->expectException(\OutOfRangeException::class);
        Leaves::one([]);
    }

    // @verifies CRUD-8, GEN-4
    public function testBatchesCutRunsThenSplitEachInFirstSeenOrder(): void
    {
        $split = static fn (int $size): array => array_map(static fn (object $run): array => [$run->a, $run->b], Leaves::batches(['a', 'b', 'c', 'd'], [0, 1, 0, 0], $size));
        self::assertSame([['a', ['a']], ['b', ['b']], ['c', ['c', 'd']]], $split(2));
        self::assertSame([['a', ['a', 'c', 'd']], ['b', ['b']]], $split(0));
        // A negative number splits with its neighbours only.
        self::assertSame([['a'], ['b'], ['c', 'd']], array_map(static fn (object $run): array => $run->b, Leaves::batches(['a', 'b', 'c', 'd'], [-1, -2, -1, -1], 0)));
        self::assertSame([], Leaves::batches([], [], 2));
    }

    // @verifies GEN-4-1, COL-7, COL-7-01
    public function testNowAndTheThreeDateTextForms(): void
    {
        self::assertMatchesRegularExpression('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/', Leaves::now());
        // The local forms are of the time zone the code runs in: one zone ahead of UTC and one behind it, each with a time
        // whose local date is not its UTC date.
        $saved = date_default_timezone_get();
        try {
            foreach ([
                ['Asia/Tokyo', '2026-01-02T23:04:05.678Z', '2026-01-02', '2026-01-03', '2026-01-03 08:04:05.678'],
                ['America/Los_Angeles', '2026-01-02T03:04:05.678Z', '2026-01-02', '2026-01-01', '2026-01-01 19:04:05.678'],
            ] as [$zone, $t, $utcDate, $localDate, $localTime]) {
                date_default_timezone_set($zone);
                self::assertSame($utcDate, Leaves::dateText($t, 'utcDate'), $zone);
                self::assertSame($localDate, Leaves::dateText($t, 'localDate'), $zone);
                self::assertSame($localTime, Leaves::dateText($t, 'localTime'), $zone);
            }
        } finally {
            date_default_timezone_set($saved);
        }
        $this->expectException(\InvalidArgumentException::class);
        Leaves::dateText('2026-01-02T23:04:05.678Z', 'week');
    }

    // @verifies COND-3
    public function testPageCountRefusesANegativeOne(): void
    {
        self::assertSame([0, 9007199254740993], [Leaves::pageCount('LIMIT', 0), Leaves::pageCount('OFFSET', 9007199254740993)]);
        foreach (['LIMIT', 'OFFSET'] as $clause) {
            try {
                Leaves::pageCount($clause, -1);
                self::fail('it did not fail');
            } catch (\InvalidArgumentException $e) {
                self::assertSame("{$clause} must be a non-negative integer (got number)", $e->getMessage());
            }
        }
    }

    // @verifies COND-4
    public function testLikeTextEscapesAndAddsTheWildcards(): void
    {
        self::assertSame('%50\\%\\_a\\\\b', Leaves::likeText('50%_a\\b', true, false));
        self::assertSame('x%', Leaves::likeText('x', false, true));
        self::assertSame('x', Leaves::likeText('x', false, false));
    }

    // @verifies GEN-12-3, GEN-12-4
    public function testJsonTextLeavesOutTheFieldsNamedWhereTheyAreNull(): void
    {
        $card = static fn (): object => (object) ['title' => 'a', 'phone' => null, 'note' => null, 'place' => (object) ['city' => 'x', 'zip' => null], 'on' => true];
        self::assertSame('{"title":"a","note":null,"place":{"city":"x"},"on":true}', Leaves::jsonText($card(), 'phone,place,place.zip'));
        self::assertSame('[{"title":"a","place":{"city":"x"},"on":true},{}]', Leaves::jsonText([$card(), (object) ['place' => null]], 'place,place.zip,phone,note'));
        self::assertSame('{"place":null}', Leaves::jsonText((object) ['place' => null], ''));
        self::assertSame('"a \\"b\\""', Leaves::jsonText('a "b"', ''));
    }

    /** A text for a DECIMAL column that writes no number fails, and one that does stays as it is. */
    // @verifies COL-4-02
    public function testNumeralTakesATextThatWritesANumber(): void
    {
        foreach (['0', '-1', '+1.50', '1.', '.5', '1e3', '-1.5E-7', '123456789012345678901234567890.5'] as $text) {
            $this->assertSame($text, Leaves::numeral($text));
        }
        $taken = [];
        foreach (['', ' 1', '1 ', "1\n", 'a', '.', '-', 'e3', '1e', '1e+', '1.2.3', '1,5', '+-1', '0x10', 'NaN', 'Infinity', "\u{0661}"] as $text) {
            try {
                $taken[] = Leaves::numeral($text);
            } catch (\InvalidArgumentException) {
            }
        }
        $this->assertSame([], $taken);
    }
}
