<?php

declare(strict_types=1);

namespace LiteDbModel\Bench;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\ExecutionContext;
use LiteDbModel\Runtime\Leaves;

use function LiteDbModel\Runtime\clearMiddlewares;
use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\registerMiddleware;
use function LiteDbModel\Runtime\withTransaction;

/**
 * NATIVE-codegen ORM-bench cell (php leg, epic #123) — the twin of the python `orm_bench.main`.
 *
 * Self-measures the covered ORM ops through the litedbmodel-GENERATED native module
 * (`behaviors_<dialect>.php`, verbatim `bc generate --lang php-native`), which calls the runtime's
 * `Rt` directly, and prints a flat CSV
 * (`cell,dialect,op,iter,us,rows`) the TS collector aggregates.
 *
 * This cell is a litedbmodel-CONSUMER: it binds the target's execution context ({@see Leaves::withTransport()})
 * around each call and calls the generated function of the op (a static method of the anonymous class the module's
 * `require` returns) with the op's input ({@see operations()}). It holds NO hand-written exec seam and NO
 * hand-written BEGIN/COMMIT:
 *
 *   - reads call the generated function directly; every DB access goes through the runtime central execute/run
 *     seam. Relations are N+1-free: 1 batched child query per level (nestedFindAll=2, nestedRelations=3,
 *     composite=3). Batch writes are ONE json_each/JSON_TABLE/UNNEST statement.
 *   - writes run THROUGH the runtime tx boundary {@see withTransaction()} (BEGIN → body → COMMIT on ok / ROLLBACK on
 *     error) — the consumer's tx-boundary responsibility. The four ops that write twice call two functions in it,
 *     the second with the id the first returned.
 */
final class OrmBench
{
    /**
     * The ONE seed SSoT (benchmark/crosslang/.setup/sqlite.json, emitted from orm-domain.ts) — the SAME
     * fixture every other cell loads: `schema` (drop+create, applied once) + `delete`+`insert` (the
     * canonical 110-user fixture, per op). FIXTURE setup, not covered code. Cached on first use.
     *
     * @return array{schema:list<string>,delete:list<string>,insert:list<string>}
     */
    private static function setup(string $dialect = 'sqlite'): array
    {
        /** @var array<string,array<string,array>> $cache */
        static $cache = [];
        if (!isset($cache[$dialect])) {
            require_once __DIR__ . '/../lm_bench_setup.php';
            $cache[$dialect] = \lm_bench_load_setup($dialect);
        }
        return $cache[$dialect];
    }

    /**
     * All 19 covered ops.
     *
     * @var list<string>
     */
    public const OPS = [
        'findAll', 'filterPaginateSort', 'findFirst', 'findUnique',
        'nestedFindAll', 'nestedFindFirst', 'nestedFindUnique', 'nestedRelations', 'compositeRelations',
        'create', 'update', 'upsert', 'createMany', 'upsertMany', 'updateMany',
        'nestedCreate', 'nestedUpsert', 'nestedUpdate', 'delete',
    ];

    /**
     * The ops that write — run THROUGH the runtime tx boundary. The generated module emits no BEGIN/COMMIT; the
     * boundary is the consumer's.
     *
     * @var list<string>
     */
    public const WRITE_OPS = [
        'create', 'update', 'upsert', 'createMany', 'upsertMany', 'updateMany',
        'nestedCreate', 'nestedUpsert', 'nestedUpdate', 'delete',
    ];

    // ── safety expectations ──────────────────────────────────────────────────────────
    /** Batched relation: 1 parent + 1 batched child per level, INDEPENDENT of the row count. @var array<string,int> */
    public const RELATION_QUERY_COUNTS = [
        'nestedFindAll' => 2, 'nestedFindFirst' => 2, 'nestedFindUnique' => 2, 'nestedRelations' => 3, 'compositeRelations' => 3,
    ];
    /** Batch write: BEGIN + ONE json_each statement for N records (no per-row fan-out) + COMMIT = 3. @var array<string,int> */
    public const BATCH_QUERY_COUNTS = ['createMany' => 3, 'upsertMany' => 3, 'updateMany' => 3];
    /** RETURNING-chained tx: BEGIN + 2 body (the RETURNING write + the dependent write) + COMMIT = 4. @var array<string,int> */
    public const TX_STMT_COUNTS = ['nestedCreate' => 4, 'nestedUpsert' => 4, 'nestedUpdate' => 4, 'delete' => 4];

    /**
     * The PDO for ONE target DB (#156). sqlite = in-memory; postgres / mysql = the LIVE docker DB on the
     * established ports, opened through the runtime's OWN {@see LiveDb} constructors (the cell writes no
     * connection code). Each applies the schema of ITS OWN target from the single seed SSoT. An unknown
     * or unreachable target is a LOUD failure — never a silent fall back to sqlite, which is exactly the
     * defect that let a "postgres" run execute sqlite SQL.
     */
    public static function openDriver(string $dialect = 'sqlite'): \PDO
    {
        if ($dialect === 'sqlite') {
            $db = new \PDO('sqlite::memory:');
            $db->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
            $db->setAttribute(\PDO::ATTR_STRINGIFY_FETCHES, false);
        } elseif ($dialect === 'postgres') {
            $db = \LiteDbModel\Runtime\LiveDb::postgres(
                getenv('TEST_DB_HOST') ?: 'localhost',
                (int) (getenv('TEST_DB_PORT') ?: 5433),
                getenv('TEST_DB_USER') ?: 'testuser',
                getenv('TEST_DB_PASSWORD') ?: 'testpass',
                getenv('TEST_DB_NAME') ?: 'testdb',
            );
        } elseif ($dialect === 'mysql') {
            $db = \LiteDbModel\Runtime\LiveDb::mysql(
                getenv('TEST_MYSQL_HOST') ?: '127.0.0.1',
                (int) (getenv('TEST_MYSQL_PORT') ?: 3307),
                getenv('TEST_MYSQL_USER') ?: 'testuser',
                getenv('TEST_MYSQL_PASSWORD') ?: 'testpass',
                getenv('TEST_MYSQL_DB') ?: 'testdb',
            );
        } else {
            throw new \RuntimeException("orm_bench: unknown target '{$dialect}' (sqlite|postgres|mysql)");
        }
        foreach (self::setup($dialect)['schema'] as $stmt) {
            \lm_bench_seed_apply($db, $stmt);
        }
        return $db;
    }

    /**
     * DELETE + INSERT the canonical nested fixture (runs on the PDO DIRECTLY — not through the seam, so
     * it is never counted by the safety middleware).
     */
    public static function seed(\PDO $db, string $dialect = 'sqlite'): void
    {
        foreach (array_merge(self::setup($dialect)['delete'], self::setup($dialect)['insert']) as $stmt) {
            \lm_bench_seed_apply($db, $stmt);
        }
    }

    /**
     * The per-op callables of THIS dialect's generated module, each on the driver's execution context and with the
     * op's input as named arguments.
     *
     * @return array<string,callable>
     */
    public static function boundOps(\PDO|ExecutionContext $driver, string $dialect): array
    {
        // One generated module PER TARGET DB (#156): the SQL is baked per dialect, so the dialect the
        // handlers run under selects the module. No fallback.
        if (!in_array($dialect, ['sqlite', 'postgres', 'mysql'], true)) {
            throw new \RuntimeException("orm_bench: no generated module for dialect '{$dialect}'");
        }
        $mod = require __DIR__ . "/behaviors_{$dialect}.php";
        $ctx = Context::of($driver);
        $fns = [];
        foreach (self::operations($mod, $dialect) as $op => $entry) {
            $fns[$op] = static fn (array $inp): mixed => Leaves::withTransport($ctx, $dialect, static fn (): mixed => $entry(...$inp));
        }
        return $fns;
    }

    /**
     * The 19 ops on the generated functions (`benchmark/crosslang/native-model.ts`). 15 are one function of the same
     * name; an op that writes twice is two. PostgreSQL takes a batch as one list per column.
     *
     * @return array<string,callable>
     */
    private static function operations(object $mod, string $dialect): array
    {
        $batch = static fn (callable $entry, string ...$columns): callable => $dialect !== 'postgres'
            ? $entry
            : static fn (array $rows): \stdClass => $entry(...array_map(static fn (string $c): array => array_column($rows, $c), $columns));
        $ops = [
            'createMany' => $batch([$mod, 'createMany'], 'email', 'name'),
            'upsertMany' => $batch([$mod, 'upsertMany'], 'email', 'name'),
            'updateMany' => $batch([$mod, 'updateMany'], 'id', 'name'),
            'nestedCreate' => static fn (string $email, string $name, string $title): \stdClass => $mod::createPost($mod::createUser($email, $name)->id, $title),
            'nestedUpsert' => static fn (string $email, string $name, string $title): \stdClass => $mod::createPost($mod::upsertUser($email, $name)->id, $title),
            'nestedUpdate' => static fn (int $id, string $name, string $title): \stdClass => $mod::retitlePosts($title, $mod::updateUser($name, $id)->id),
            'delete' => static fn (string $email, string $name): \stdClass => $mod::removeUser($mod::createUser($email, $name)->id),
        ];
        foreach (self::OPS as $op) {
            $ops[$op] ??= [$mod, $op];
        }
        return $ops;
    }

    /**
     * The per-op input scope (the emitter-declared `value` input ports). Mutating ops vary their UNIQUE
     * column by iteration (matching the rust/python bench cell); a read with no input ports gets `[]`.
     *
     * @return array<string,mixed>
     */
    public static function opInput(string $dialect, string $op, int $it): array
    {
        require_once __DIR__ . '/../lm_bench_setup.php';
        $inp = \lm_bench_op_input(self::setup($dialect), $op, $it);
        // A batch row is a RECORD, not a map: the php value model is a `\stdClass` record and a PHP list array.
        if (isset($inp['rows']) && is_array($inp['rows'])) {
            $inp['rows'] = array_map(static fn (array $r) => (object) $r, $inp['rows']);
        }
        return $inp;
    }

    /**
     * Run ONE covered op through its generated callable. A writing op runs THROUGH the runtime tx boundary
     * ({@see withTransaction()} over the driver ctx) so BEGIN/COMMIT bracket its statements on the tx-owned
     * connection; a read is called directly.
     *
     * @param array<string,callable> $fns
     */
    public static function runOp(array $fns, \PDO|ExecutionContext $driver, string $op, int $it, string $dialect = 'sqlite'): mixed
    {
        $inp = self::opInput($dialect, $op, $it);
        if (in_array($op, self::WRITE_OPS, true)) {
            return withTransaction(Context::of($driver), static fn (ExecutionContext $_tx): mixed => $fns[$op]($inp));
        }
        return $fns[$op]($inp);
    }

    /**
     * Run ONE op once OFF the timed seam and report `['stmts' => int, 'rows' => int]`, observed at the
     * runtime middleware seam (every read / batch write / tx-control statement funnels through
     * execute/run/control → MiddlewareChain::wrap; the read seam hands the row list back, so the same
     * hook totals both). The seed runs on the PDO directly (off-seam), so it is never counted.
     *
     * Only the safety mode calls it, never a process that times ({@see rowsMoved()}), so the published latencies do not
     * pay for the observation (#170).
     *
     * @param array<string,callable> $fns
     * @return array{stmts:int,rows:int}
     */
    public static function probe(\PDO $driver, array $fns, string $dialect, string $op): array
    {
        $tally = new \stdClass();
        $tally->stmts = 0;
        $tally->rows = 0;
        $mw = createMiddleware([
            'execute' => function (callable $next, string $sql, array $params) use ($tally): mixed {
                $tally->stmts++;
                $out = $next($sql, $params);
                if (is_array($out)) {
                    $tally->rows += count($out);
                }
                return $out;
            },
        ]);

        self::seed($driver, $dialect); // clean fixture; not counted (runs off-seam)
        clearMiddlewares();
        $unregister = registerMiddleware($mw);
        try {
            self::runOp($fns, $driver, $op, 0, $dialect);
        } finally {
            $unregister();
            clearMiddlewares();
        }
        return ['stmts' => $tally->stmts, 'rows' => $tally->rows];
    }

    /**
     * The rows each op moves — the report's per-row denominator (#170) — from a safety run in a process of its own: a
     * middleware counts them, and with one registered a statement takes a longer path than the one to be timed.
     *
     * @return array<string,int>
     */
    private static function rowsMoved(string $dialect): array
    {
        $command = [PHP_BINARY, __DIR__ . '/main.php', 'safety', $dialect];
        $process = proc_open($command, [1 => ['pipe', 'w']], $pipes);
        $out = stream_get_contents($pipes[1]);
        if (proc_close($process) !== 0) {
            throw new \RuntimeException("orm_bench: the safety run of {$dialect} failed: {$out}");
        }
        preg_match_all('/^proof,native,\w+,(\w+),\d+,(\d+)$/m', $out, $found);
        return array_combine($found[1], array_map(intval(...), $found[2]));
    }

    /** The measurement loop: for each op, re-seed then time `$reps` runs; print `cell,dialect,op,iter,us,rows`. */
    public static function measure(string $dialect, int $reps, int $warmup): void
    {
        $moved = self::rowsMoved($dialect);
        $driver = self::openDriver($dialect);
        $fns = self::boundOps($driver, $dialect);
        echo "cell,dialect,op,iter,us,rows\n";
        foreach (self::OPS as $op) {
            $rows = $moved[$op];
            self::seed($driver, $dialect);
            self::runOp($fns, $driver, $op, 0, $dialect);
            for ($it = 0; $it < $warmup; $it++) {
                self::runOp($fns, $driver, $op, $it + 1, $dialect);
            }
            for ($it = 0; $it < $reps; $it++) {
                // Unique iteration id: the first run took 0, so warmup/timed start at 1 (a UNIQUE-email op
                // must never see an id twice).
                $g = $it + $warmup + 1;
                $t = hrtime(true);
                self::runOp($fns, $driver, $op, $g, $dialect);
                $us = intdiv(hrtime(true) - $t, 1000);
                echo "native,{$dialect},{$op},{$it},{$us},{$rows}\n";
            }
        }
    }

    /**
     * The safety mode: for EVERY op print the statements it issues and the rows it moves, asserting the
     * guarded statement counts. Covering all 19 (not just the guarded subset) is what lets the rows column
     * be compared against the other languages' cells — the fairness check #170 had no surface for.
     */
    public static function safety(string $dialect): void
    {
        $driver = self::openDriver($dialect);
        $fns = self::boundOps($driver, $dialect);
        $expected = self::RELATION_QUERY_COUNTS + self::BATCH_QUERY_COUNTS + self::TX_STMT_COUNTS;
        echo str_pad('op', 22) . str_pad('statements', 12) . "rows\n";
        foreach (self::OPS as $op) {
            $got = self::probe($driver, $fns, $dialect, $op);
            $want = $expected[$op] ?? null;
            if ($want !== null && $got['stmts'] !== $want) {
                throw new \RuntimeException("{$op} statement-count regression: got {$got['stmts']}, expect {$want}");
            }
            // The machine-readable half, in the ONE format every cell prints, so `run-cells.sh` can hold
            // the ten cells to the same statements and rows per op instead of eyeballing ten tables.
            echo "proof,native,{$dialect},{$op},{$got['stmts']},{$got['rows']}\n";
            echo str_pad($op, 22) . str_pad((string) $got['stmts'], 12) . $got['rows'] . "\n";
        }
    }
}
