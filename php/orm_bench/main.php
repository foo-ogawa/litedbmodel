<?php

declare(strict_types=1);

/**
 * NATIVE-codegen ORM-bench cell CLI entry (php leg, epic #123) — twin of `python -m orm_bench.main`.
 *
 * Usage:
 *   php orm_bench/main.php <dialect> [reps] [warmup]   # print the CSV
 *   php orm_bench/main.php safety <dialect>            # assert + print the safety statement counts
 *
 * All covered logic lives in {@see \LiteDbModel\Bench\OrmBench} (the SAME class the phpunit conformance
 * test reuses — no duplicated setup). This file only parses argv and dispatches.
 */

use LiteDbModel\Bench\OrmBench;

require __DIR__ . '/../vendor/autoload.php';

// @implements BENCH-1
$argv = $_SERVER['argv'];
array_shift($argv); // drop the script name

// @implements BENCH-1
if (($argv[0] ?? null) === 'safety') {
    OrmBench::safety($argv[1] ?? 'sqlite');
    return;
}

// @implements BENCH-1
$dialect = $argv[0] ?? 'sqlite';
$reps = isset($argv[1]) ? (int) $argv[1] : 300;
$warmup = isset($argv[2]) ? (int) $argv[2] : 30;
OrmBench::measure($dialect, $reps, $warmup);
