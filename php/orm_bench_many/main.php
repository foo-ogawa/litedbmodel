<?php

declare(strict_types=1);

/*
 * The PHP cell of the bench of many rows (benchmark/many/run.sh).
 *
 *   php orm_bench_many/main.php check <postgres|mysql> <rows>
 *   php orm_bench_many/main.php time <postgres|mysql> <side> <op> <rows> <set> <reps>
 *   php orm_bench_many/main.php peak <postgres|mysql> <side> <op> <rows>
 *
 * `time` prints `php,<side>,<op>,<rows>,<set>,<us>,<bytes>,,<gcs>`: the median call, the peak of the memory over a call and the
 * collections of a call. `peak` prints the most memory of the process, in kB.
 */

use BehaviorContractsNative\Rows\Narrow;
use BehaviorContractsNative\Rows\Wide;
use LiteDbModel\Bench\OrmBench;
use LiteDbModel\Runtime\Leaves;

require __DIR__ . '/../vendor/autoload.php';
ini_set('memory_limit', '-1');

// @implements BENCH-1
const COLUMNS = ['narrow' => 'id, group_id, title, note', 'wide' => 'id, group_id, title, note, big, body, amount, score, flag, at'];

/** @return \Closure(int): list<object> */
// @implements BENCH-1
function side(string $name, string $op, string $dialect): \Closure
{
    $module = require __DIR__ . "/gen/rows_{$dialect}.php";
    $pdo = OrmBench::connect($dialect);
    if ($name === 'generated') {
        return static fn (int $n): array => Leaves::withTransport($pdo, $dialect, static fn (): array => $module::$op($n));
    }
    $statement = $pdo->prepare('SELECT ' . COLUMNS[$op] . ' FROM rows_bench ORDER BY id ASC LIMIT ?');

    return static function (int $n) use ($statement, $op): array {
        $statement->bindValue(1, $n, \PDO::PARAM_INT);
        $statement->execute();
        $rows = [];
        if ($op === 'narrow') {
            while ($r = $statement->fetch(\PDO::FETCH_NUM)) {
                $rows[] = new Narrow(id: $r[0], group_id: $r[1], title: $r[2], note: $r[3]);
            }
        } else {
            while ($r = $statement->fetch(\PDO::FETCH_NUM)) {
                $rows[] = new Wide(id: $r[0], group_id: $r[1], title: $r[2], note: $r[3], big: $r[4], body: $r[5], amount: $r[6], score: $r[7], flag: (bool) $r[8], at: $r[9]);
            }
        }

        return $rows;
    };
}

// @implements BENCH-1
function main(string $mode, string $dialect, string ...$rest): void
{
    if ($mode === 'check') {
        foreach (array_keys(COLUMNS) as $op) {
            [$got, $want] = array_map(static fn (string $name): array => array_map(get_object_vars(...), side($name, $op, $dialect)((int) $rest[0])), ['generated', 'hand']);
            if ($got !== $want) {
                throw new \RuntimeException("{$dialect} {$op}: the rows are not those of the hand-written function");
            }
            echo "{$dialect} generated {$op}: ", count($got), " rows, those of the hand-written function\n";
        }

        return;
    }
    [$name, $op, $rows] = [$rest[0], $rest[1], (int) $rest[2]];
    $read = side($name, $op, $dialect);
    if ($mode === 'peak') {
        for ($i = 0; $i < 20; $i++) {
            $kept = $read($rows);
        }
        preg_match('/VmHWM:\s+(\d+)/', (string) file_get_contents('/proc/self/status'), $peak);
        echo "php,{$name},{$op},{$rows},{$peak[1]}\n";

        return;
    }
    for ($i = max(3, min(1000, (int) ceil(20000 / $rows))); $i > 0; $i--) {
        $kept = $read($rows);
    }
    $kept = null;
    gc_collect_cycles();
    memory_reset_peak_usage();
    $before = memory_get_usage();
    $kept = $read($rows);
    $used = memory_get_peak_usage() - $before;
    $kept = null;
    gc_collect_cycles();
    $runs = gc_status()['runs'];
    [$set, $reps, $us] = [$rest[3], (int) $rest[4], []];
    for ($i = 0; $i < $reps; $i++) {
        $start = hrtime(true);
        $kept = $read($rows);
        $us[] = (hrtime(true) - $start) / 1e3;
    }
    sort($us);
    printf("php,%s,%s,%d,%s,%.1f,%d,,%.2f\n", $name, $op, $rows, $set, $us[$reps >> 1], $used, (gc_status()['runs'] - $runs) / $reps);
}

main(...array_slice($_SERVER['argv'], 1));
