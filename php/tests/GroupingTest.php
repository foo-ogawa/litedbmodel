<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Grouping;
use LiteDbModel\Runtime\Leaves;
use PHPUnit\Framework\TestCase;

/**
 * What is one key of a relation: values that print alike, whatever type a driver hands them back as. The leaves
 * themselves are in {@see ReadLeavesTest}.
 */
final class GroupingTest extends TestCase
{
    /** How many different keys these values — or tuples of values — are. */
    private static function buckets(mixed ...$keys): int
    {
        $pair = static fn (mixed $k): mixed => !is_array($k) ? $k : (object) ['a' => $k[0], 'b' => count($k) === 3 ? (object) ['a' => $k[1], 'b' => $k[2]] : $k[1]];
        return count(Leaves::distinct(array_map($pair, $keys)));
    }

    // @verifies REL-1
    public function testCellsThatPrintAlikeAreOneKey(): void
    {
        self::assertSame(1, self::buckets(1, 1.0, '1')); // a driver may hand an INT column back as any of them
        self::assertSame(2, self::buckets(true, 1));
        self::assertSame(3, self::buckets(1.5, 1, 'x'));
        self::assertSame(1, self::buckets([1, 'a'], [1.0, 'a']));
        self::assertSame(2, self::buckets([1, 'a'], [1, 'b']));
        // Distinct tuples never render alike, whatever a text key contains.
        self::assertSame(2, self::buckets(['a', 'b c'], ['a b', 'c']));
        self::assertSame(2, self::buckets([1, 2, 3], [1, 2, 4]));
    }

    // @verifies REL-1
    public function testFloatsThatDifferPastTheFourteenthDigitAreDifferentKeys(): void
    {
        self::assertSame(2, self::buckets(0.3, 0.1 + 0.2));
        self::assertSame(2, self::buckets(1 / 3, 1 / 3 + PHP_FLOAT_EPSILON / 4));
        self::assertSame(2, self::buckets([0.3, 'a'], [0.1 + 0.2, 'a']));
        self::assertSame(1, self::buckets(0.1 + 0.2, 0.30000000000000004, '0.30000000000000004'));
        self::assertSame(1, self::buckets(0.1, '0.1'));
        $children = [(object) ['n' => 1], (object) ['n' => 2]];
        self::assertSame([[$children[0]], [$children[1]]], array_values(Grouping::byKey($children, [0.3, 0.1 + 0.2])));
    }

    // @verifies REL-1
    public function testAnOutOfRangeWholeFloatIsNotAnIntegerKey(): void
    {
        // `(int)` of an out-of-range float WRAPS in PHP: `(int) 1e30` is 5076964154930102272.
        self::assertSame(2, self::buckets(1e30, 5076964154930102272));
        self::assertSame(2, self::buckets(1e30, 1e31));
    }
}
