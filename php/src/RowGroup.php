<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * What the rows read together share: the values they were read as, and the relations read for them. The keys of a relation are
 * taken from the values when it is first used: what the application does to the rows is not seen here, and the group, which
 * does not have the rows, keeps none of them alive. The generated row of a model with relations holds one; a row read alone,
 * or made by the application, gets one without values when it first uses a relation.
 *
 * @internal
 */
// @implements REL-8
final class RowGroup
{
    /**
     * The children of each relation: `of` those of each key that has any, or `all` when they were read for one key; and the
     * keys they were read for, `known`, null for those of the rows read together, not asked for yet.
     *
     * @var array<string, array{of: array<string|int, list<object>>, all: list<object>, known: array<string|int, mixed>|null}>
     */
    private array $relations = [];

    /**
     * @param list<array<int, mixed>>|null $rows the values of each row read
     * @param array<string, int> $at where each column is in them
     * @param list<string> $keys the columns the relations are read by
     */
    public function __construct(private readonly ?array $rows = null, private readonly array $at = [], private readonly array $keys = [])
    {
    }

    /**
     * `serialize` has the values of the key columns alone, so that a row does not take the others' values with it. The
     * relations are read again when they are used.
     *
     * @return array<string, mixed>
     */
    public function __serialize(): array
    {
        $rows = $this->rows === null ? null : array_map(fn (array $r): array => array_map(fn (string $k): mixed => $r[$this->at[$k]], $this->keys), $this->rows);
        return ['rows' => $rows, 'keys' => $this->keys];
    }

    /** @param array<string, mixed> $data */
    public function __unserialize(array $data): void
    {
        $this->rows = $data['rows'];
        $this->keys = $data['keys'];
        $this->at = array_flip($data['keys']);
        $this->relations = [];
    }

    /**
     * The children the row of `$key` has in the relation `$name`, whose keys are in `$columns`. They are read when a row first
     * uses the relation, by `$read`, for all the rows it was read with; `$childKey` is the key a child is of. A failure is
     * not kept. A null key has none, and sends nothing. A row whose key was changed since it was read reads for itself.
     *
     * @param list<string|array{string, \Closure}> $columns with the form its texts are compared in, when they have one
     * @param callable(list<mixed>): list<object> $read
     * @param callable(object): mixed $childKey
     * @param (callable(list<mixed>): list<object{a: int, b: mixed}>)|null $equal of a key with a text: asks the database for the
     *     keys equal to those without a child ({@see Grouping::keysToMatch()}, which `$always` is of)
     * @return list<object>
     */
    // @implements REL-8, REL-5, REL-1
    public function related(string $name, array $columns, mixed $key, callable $read, callable $childKey, ?callable $equal = null, bool $always = false): array
    {
        $id = Grouping::identity($key);
        if ($id === null) {
            return [];
        }
        $keysRead = fn (): array => $this->rows === null ? [$key] : self::keys($key, array_map(fn (string|array $c): array => is_string($c) ? array_column($this->rows, $this->at[$c]) : array_map($c[1], array_column($this->rows, $this->at[$c[0]])), $columns));
        if (!isset($this->relations[$name])) {
            $keys = $this->rows === null ? [$key] : Grouping::distinct($keysRead());
            $children = $read($keys);
            $one = count($keys) === 1;
            $childKeys = $one ? null : array_map($childKey, $children);
            $asked = $one || $equal === null ? [] : Grouping::keysToMatch($keys, $childKeys, $always);
            if ($asked !== []) {
                [$children, $childKeys] = Grouping::withEqualKeys($children, $childKeys, $asked, $equal($asked));
            }
            $this->loaded($name, $children, $childKeys, $one ? $keys : null);
        }
        $of = $this->relations[$name]['of'][$id] ?? null;
        if ($of !== null) {
            return $of;
        }
        $this->relations[$name]['known'] ??= array_flip(array_filter(array_map(Grouping::identity(...), $this->relations[$name]['given'] ?? $keysRead()), static fn (mixed $k): bool => $k !== null));
        if (isset($this->relations[$name]['known'][$id])) {
            return $this->relations[$name]['all'];
        }
        $alone = $name . "\0" . $id;
        if (!isset($this->relations[$alone])) {
            $this->loaded($alone, $read([$key]), null, [$key]);
        }
        return $this->relations[$alone]['all'];
    }

    /**
     * Give the rows the children read for them, for `$keys`, as {@see related()} would. `$childKeys` is null when they are all
     * of one row. `$keys` is null when they are those of the values of the rows read together; the set of them is made when a
     * key with no children is asked for.
     *
     * @param list<object> $children
     * @param list<mixed>|null $childKeys
     * @param list<mixed>|null $keys
     */
    // @implements REL-8
    public function loaded(string $name, array $children, ?array $childKeys, ?array $keys): void
    {
        $this->relations[$name] = $childKeys === null
            ? ['of' => [], 'all' => $children, 'known' => null, 'given' => $keys]
            : ['of' => Grouping::byKey($children, $childKeys), 'all' => [], 'known' => null, 'given' => $keys];
    }

    /**
     * The children a method has read for the row of `$key` ({@see loaded()}).
     *
     * @return list<object>
     */
    // @implements REL-8
    public function held(string $name, mixed $key): array
    {
        $id = Grouping::identity($key);
        $relation = $this->relations[$name];
        return $id === null ? [] : $relation['of'][$id] ?? $relation['all'];
    }

    /** The key of two values, null when one of them is. */
    // @implements REL-1
    public static function pairOf(mixed $a, mixed $b): ?Pair
    {
        return $a === null || $b === null ? null : new Pair($a, $b);
    }

    /** Have the relations read again when they are next used. */
    // @implements REL-7
    public function clearRelations(): void
    {
        $this->relations = [];
    }

    /**
     * The keys the rows have in `$columns`: of several, pairs as `$like` is one.
     *
     * @param non-empty-list<list<mixed>> $columns
     * @return list<mixed>
     */
    private static function keys(mixed $like, array $columns): array
    {
        if (count($columns) === 1) {
            return $columns[0];
        }
        $rest = self::keys($like->b, array_slice($columns, 1));
        return array_map(static fn (mixed $a, mixed $b): ?object => $a === null || $b === null ? null : new ($like::class)(a: $a, b: $b), $columns[0], $rest);
    }
}
