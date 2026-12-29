<?php

declare(strict_types=1);

/*
 * The PHP cell of the layered bench: `php,<layer>,<op>,<side>,<ns>,<allocs>,<bytes>` per line. PHP reports no count of
 * allocations; the bytes are the peak of the memory over the call.
 *
 *   php orm_bench_layers/main.php <layer>
 */

use LiteDbModel\Bench\Layers\Replay;

require __DIR__ . '/../vendor/autoload.php';
require __DIR__ . '/replay.php';
require __DIR__ . '/gen.php';
require __DIR__ . '/hand.php';

// @implements BENCH-2
const ROUNDS = 21;
// @implements BENCH-2
const BATCH_NS = 10_000_000;

// @implements BENCH-2
function timed(Closure $call, int $n): float
{
    $start = hrtime(true);
    for ($i = 0; $i < $n; $i++) {
        $call();
    }
    return (hrtime(true) - $start) / $n;
}

// @implements BENCH-2
function peak(Closure $call): int
{
    gc_collect_cycles();
    memory_reset_peak_usage();
    $before = memory_get_usage();
    $call();
    return memory_get_peak_usage() - $before;
}

/** What an operation gave as plain values, with `$levels` of relations, one in another. */
// @implements BENCH-2
function plain(mixed $given, int $levels): mixed
{
    if (is_array($given)) {
        return array_map(static fn (mixed $v): mixed => plain($v, $levels), $given);
    }
    if (!is_object($given)) {
        return $given;
    }
    $plain = get_object_vars($given);
    foreach ($levels > 0 ? ['posts', 'comments'] : [] as $relation) {
        if (method_exists($given, $relation) || isset($plain[$relation])) {
            $plain[$relation] = plain($plain[$relation] ?? $given->{$relation}(), $levels - 1);
        }
    }
    return $plain;
}

// @implements BENCH-2
$layer = (int) $argv[1];
$sides = ['generated' => LiteDbModel\Bench\Layers\Gen\operations($layer), 'hand' => LiteDbModel\Bench\Layers\Hand\operations($layer)];
foreach (array_keys($sides['generated']) as $op) {
    $seen = $count = $ns = [];
    foreach ($sides as $side => $calls) {
        $seen[] = json_decode(json_encode([plain($calls[$op](), str_ends_with($op, 'Relations') ? 2 : 0), Replay::$sent], JSON_THROW_ON_ERROR), true, 512, JSON_THROW_ON_ERROR);
        $count[$side] = max(1, (int) round(BATCH_NS / timed($calls[$op], max(1, (int) round(BATCH_NS / timed($calls[$op], 10))))));
    }
    if ($seen[0] != $seen[1]) {
        throw new LogicException("layer {$layer} {$op}: the two sides differ");
    }
    for ($r = 0; $r < ROUNDS; $r++) {
        foreach ($sides as $side => $calls) {
            $ns[$side][] = timed($calls[$op], $count[$side]);
        }
    }
    foreach ($sides as $side => $calls) {
        sort($ns[$side]);
        printf("php,%d,%s,%s,%.1f,,%d\n", $layer, $op, $side, $ns[$side][ROUNDS >> 1], peak($calls[$op]));
    }
}
