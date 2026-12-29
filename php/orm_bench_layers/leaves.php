<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

use LiteDbModel\Bench\Layers\Replay;

/**
 * The leaves of layer 1, under the name the generated code calls: those that run a statement answer from memory, the
 * others do what the library's do. Loaded in place of the library's class. Each does what `Replay::cells` and
 * `Replay::write` do for the hand-written side, in one call as they are. The positions of the columns are made once, in
 * `Replay`: layer 1 is the generated code alone, and the leaf of the library, which makes them on every call, is in layer 2.
 */
// @implements BENCH-2
final class Leaves
{
    // @implements BENCH-2
    public static function query(string $sql, array $params, string $call, string $lead, int $at, int $paramsAt, ?\stdClass $opts, array $fields, callable $read): array
    {
        if ($params !== []) {
            Replay::$sent = $params;
        }
        return $read(Replay::$cells[$sql], Replay::$positions[$sql]);
    }

    // @implements BENCH-2
    public static function writeSQL(string $sql, array $params, string $call, string $lead, int $at, int $paramsAt, ?\stdClass $opts): int
    {
        Replay::$sent = $params;
        return Replay::$affected[$sql];
    }

    // @implements BENCH-2
    public static function writable(string $call, ?string $db): int
    {
        return 0;
    }

    // @implements BENCH-2
    public static function first(array $rows): mixed
    {
        return $rows[0] ?? null;
    }
}
