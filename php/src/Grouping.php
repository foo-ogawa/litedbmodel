<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * The grouping of a relation: the keys its children are read by, and the children of each parent (TS
 * `src/scp/grouping.ts`). Nothing here touches SQL or a driver.
 *
 * @internal
 */
// @implements REL-1
final class Grouping
{
    /**
     * The separator between the rendered cells of a multi-column key. NUL, the same byte the TS `KEY_SEP`
     * uses, and for the same reason: a SPACE (what this was) collides as soon as a text key contains one —
     * `('a', 'b c')` and `('a b', 'c')` rendered to the same key.
     */
    private const KEY_SEP = "\0";

    /**
     * Mirror TS `String(v)` for the key-identity used by dedupe + grouping: bool → 'true'/'false',
     * a whole float prints as an integer (a scanned INT column arrives as a whole float / int),
     * a fractional float the digits that read back as it, string/int verbatim. A null key is dropped before
     * it is ever stringified, so it never affects a grouping result.
     */
    // @implements REL-1
    private static function stringifyKey(mixed $v): string
    {
        if (is_bool($v)) {
            return $v ? 'true' : 'false';
        }
        if (is_float($v)) {
            // A whole float prints as an integer (JS String(7) === "7"), but ONLY inside the int range:
            // `(int)` of an out-of-range float WRAPS in PHP — `(int) 1e30` is 5076964154930102272 — and
            // that wrapped value then shares a bucket with a genuine integer key. Both bounds below are
            // exactly representable as a float, and the upper one is exclusive because `(float) PHP_INT_MAX`
            // rounds up to 2^63. The range test also excludes INF, for which `floor($v) === $v` holds.
            if ($v === floor($v) && $v >= -9223372036854775808.0 && $v < 9223372036854775808.0) {
                return (string) (int) $v;
            }
            return StaticBundle::floatText($v);
        }
        return (string) $v;
    }

    /**
     * The identity of a key: a value, or for a composite key a pair of them (`a`, `b`, either again a pair). Null where
     * any of them is null.
     */
    // @implements REL-1
    public static function identity(mixed $key): string|int|null
    {
        if ($key === null || is_int($key)) {
            return $key;
        }
        if (!is_object($key)) {
            return self::stringifyKey($key);
        }
        $a = self::identity($key->a);
        $b = self::identity($key->b);
        return $a === null || $b === null ? null : $a . self::KEY_SEP . $b;
    }

    /**
     * The keys, each once, without null, in the order they appear.
     *
     * @template K
     * @param list<K|null> $keys
     * @return list<K>
     */
    // @implements REL-1
    public static function distinct(array $keys): array
    {
        $seen = [];
        foreach ($keys as $key) {
            $id = is_int($key) ? $key : self::identity($key);
            if ($id !== null) {
                $seen[$id] ??= $key;
            }
        }
        return array_values($seen);
    }

    /**
     * The children of each key, by its {@see identity()}.
     *
     * @template C of object
     * @param list<C> $children
     * @param list<mixed> $keys the key of each child
     * @return array<string|int, list<C>>
     */
    // @implements REL-1
    public static function byKey(array $children, array $keys): array
    {
        $byKey = [];
        foreach ($keys as $i => $key) {
            $id = is_int($key) ? $key : self::identity($key);
            if ($id !== null) {
                $byKey[$id][] = $children[$i];
            }
        }
        return $byKey;
    }

    /**
     * The `keysToMatch` leaf: the `$keys` to ask the database about, which of its keys are equal to them: all, when a child has a
     * key that is written as none of them is; else, with `$always`, those without a child; else none.
     *
     * @template K
     * @param list<K> $keys
     * @param list<K|null> $childKeys
     * @return list<K>
     */
    // @implements REL-1
    public static function keysToMatch(array $keys, array $childKeys, bool $always): array
    {
        $asked = [];
        foreach ($keys as $key) {
            $asked[self::identity($key)] = $key;
        }
        $known = $asked;
        foreach ($childKeys as $key) {
            $id = self::identity($key);
            if ($id === null) {
                continue;
            }
            if (!array_key_exists($id, $known)) {
                return $keys;
            }
            unset($asked[$id]);
        }
        return $always && count($asked) < count($known) ? array_values($asked) : [];
    }

    /**
     * The `$children` in their order and the key of each, and each once more with every other key of `$asked` the database
     * takes for equal to its own: `$equal` has the number of the key in `$asked`, from 1, and the key of a child.
     *
     * @template C of object
     * @param list<C> $children
     * @param list<mixed> $childKeys
     * @param list<mixed> $asked
     * @param list<object{a: int, b: mixed}> $equal
     * @return array{list<C>, list<mixed>}
     */
    // @implements REL-1
    public static function withEqualKeys(array $children, array $childKeys, array $asked, array $equal): array
    {
        $others = [];
        foreach ($equal as $pair) {
            [$id, $key] = [self::identity($pair->b), $asked[$pair->a - 1]];
            if (self::identity($key) !== $id) {
                $others[$id][$pair->a] = $key;
            }
        }
        $found = $keys = [];
        foreach ($childKeys as $i => $key) {
            $id = self::identity($key);
            foreach ([$key, ...array_values($id === null ? [] : $others[$id] ?? [])] as $of) {
                $found[] = $children[$i];
                $keys[] = $of;
            }
        }
        return [$found, $keys];
    }
}
