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
 * op-agnostic leaf transports ({@see Leaves}) directly, and prints a flat CSV
 * (`cell,dialect,op,iter,us,rows`) the TS collector aggregates.
 *
 * This cell is a litedbmodel-CONSUMER: it binds the leaf transport to the target's execution context
 * ({@see Leaves::withTransport()}) around each call and calls the generated entry of the op (a static
 * method of the anonymous class the module's `require` returns) with the op's input as its named
 * arguments. It holds NO hand-written exec seam and NO hand-written BEGIN/COMMIT:
 *
 *   - reads/single-writes/batches call the generated entry directly; the leaf funnels every DB access
 *     through the runtime central execute/run seam. Relations are N+1-free: parents → pluck →
 *     executeSQL(WHERE fk IN …) → group = 1 batched child query per level (nestedFindAll=2,
 *     nestedRelations=3, composite=3). Batch writes are ONE json_each statement.
 *   - RETURNING-chained TRANSACTIONS run THROUGH the runtime tx boundary {@see withTransaction()}
 *     (BEGIN → body → COMMIT on ok / ROLLBACK on error) — the consumer's tx-boundary responsibility.
 *     The generated `.map` runner emits its 2 body statements via the leaf; `withTransaction` pins the
 *     tx-owned connection (the leaf resolves it via `currentContext($ctx)`) and brackets BEGIN/COMMIT.
 */
// @implements BENCH-1
final class OrmBench
{
    /**
     * The ONE seed SSoT (benchmark/crosslang/.setup/sqlite.json, emitted from orm-domain.ts) — the SAME
     * fixture every other cell loads: `schema` (drop+create, applied once) + `delete`+`insert` (the
     * canonical 110-user fixture, per op). FIXTURE setup, not covered code. Cached on first use.
     *
     * @return array{schema:list<string>,delete:list<string>,insert:list<string>}
     */
    // @implements BENCH-1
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
     * All 19 covered ops in generated declaration order (COMPONENT_NAMES_NATIVE).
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
     * The writes — run THROUGH the runtime tx boundary. The generated runner emits no BEGIN/COMMIT; the
     * boundary is the consumer's.
     *
     * @var list<string>
     */
    public const TX_OPS = ['create', 'update', 'upsert', 'createMany', 'upsertMany', 'updateMany', 'nestedCreate', 'nestedUpsert', 'nestedUpdate', 'delete'];

    // ── safety expectations ──────────────────────────────────────────────────────────
    /** Batched relation: 1 parent + 1 batched child per level, INDEPENDENT of the row count. @var array<string,int> */
    public const RELATION_QUERY_COUNTS = [
        'nestedFindAll' => 2, 'nestedFindFirst' => 2, 'nestedFindUnique' => 2, 'nestedRelations' => 3, 'compositeRelations' => 3,
    ];
    /** A write of one statement (a batch: ONE json_each statement for N records): BEGIN + it + COMMIT. @var array<string,int> */
    public const WRITE_STMT_COUNTS = ['create' => 3, 'update' => 3, 'upsert' => 3, 'createMany' => 3, 'upsertMany' => 3, 'updateMany' => 3];
    /** RETURNING-chained tx: BEGIN + 2 body (the RETURNING write + the dependent write) + COMMIT = 4. @var array<string,int> */
    public const TX_STMT_COUNTS = ['nestedCreate' => 4, 'nestedUpsert' => 4, 'nestedUpdate' => 4, 'delete' => 4];

    /**
     * The PDO for ONE target DB (#156). sqlite = in-memory; postgres / mysql = the LIVE docker DB on the
     * established ports, opened through the runtime's OWN {@see LiveDb} constructors (the cell writes no
     * connection code). Each applies the schema of ITS OWN target from the single seed SSoT. An unknown
     * or unreachable target is a LOUD failure — never a silent fall back to sqlite, which is exactly the
     * defect that let a "postgres" run execute sqlite SQL.
     */
    // @implements BENCH-1
    public static function openDriver(string $dialect = 'sqlite'): \PDO
    {
        $db = self::connect($dialect);
        foreach (self::setup($dialect)['schema'] as $stmt) {
            \lm_bench_seed_apply($db, $stmt);
        }
        return $db;
    }

    /** A connection to the target, as {@see openDriver()} opens it, with no table made. */
    // @implements BENCH-1
    public static function connect(string $dialect): \PDO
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
        return $db;
    }

    /**
     * DELETE + INSERT the canonical nested fixture (runs on the PDO DIRECTLY — not through the seam, so
     * it is never counted by the safety middleware).
     */
    // @implements BENCH-1
    public static function seed(\PDO $db, string $dialect = 'sqlite'): void
    {
        foreach (array_merge(self::setup($dialect)['delete'], self::setup($dialect)['insert']) as $stmt) {
            \lm_bench_seed_apply($db, $stmt);
        }
    }

    /**
     * The per-op callables of THIS dialect's generated module: each binds the leaf transport to the
     * driver's execution context and calls the op's generated entry with the input as named arguments.
     *
     * @return array<string,callable>
     */
    // @implements BENCH-1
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
        foreach (self::OPS as $op) {
            $entry = [$mod, $op];
            $levels = self::levels($op);
            $fns[$op] = static fn (array $inp): mixed => Leaves::withTransport($ctx, $dialect, static fn (): mixed => self::withRelations($entry(...$inp), $levels));
        }
        return $fns;
    }

    /** How many relations, one in another, an op reads. */
    // @implements BENCH-1
    private static function levels(string $op): int
    {
        return (self::RELATION_QUERY_COUNTS[$op] ?? 1) - 1;
    }

    /** What a read returned, after the relations of every row were read, as the application that asked for them does. */
    // @implements BENCH-1
    private static function withRelations(mixed $result, int $levels): mixed
    {
        if ($levels > 0 && $result !== null) {
            foreach (is_array($result) ? $result : [$result] as $row) {
                $posts = $row->posts();
                if ($levels > 1) {
                    foreach ($posts as $post) {
                        $post->comments();
                    }
                }
            }
        }
        return $result;
    }

    /**
     * The per-op input scope (the emitter-declared `value` input ports). Mutating ops vary their UNIQUE
     * column by iteration (matching the rust/python bench cell); a read with no input ports gets `[]`.
     *
     * @return array<string,mixed>
     */
    // @implements BENCH-1
    public static function opInput(string $dialect, string $op, int $it): array
    {
        require_once __DIR__ . '/../lm_bench_setup.php';
        $inp = \lm_bench_op_input(self::setup($dialect), $op, $it);
        // A batch op's rows are the generated class it declares.
        if (isset($inp['rows']) && is_array($inp['rows'])) {
            $class = '\\BehaviorContractsNative\\Bench\\' . ($op === 'updateMany' ? 'UserName' : 'NewUser');
            $inp['rows'] = array_map(static fn (array $r): object => new $class(...$r), $inp['rows']);
        }
        return $inp;
    }

    /**
     * Run ONE covered op through its generated callable. A RETURNING-chained tx op runs THROUGH the
     * runtime tx boundary ({@see withTransaction()} over the driver ctx) so BEGIN/COMMIT bracket the
     * leaf's body statements on the tx-owned connection; every other op calls its entry directly.
     *
     * @param array<string,callable> $fns
     * @param array<string,mixed> $inp the inputs ({@see opInput()}), made before the clock starts: an application has them
     */
    // @implements BENCH-1
    public static function runOp(array $fns, \PDO|ExecutionContext $driver, string $op, array $inp): mixed
    {
        if (in_array($op, self::TX_OPS, true)) {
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
     * The middleware is registered for the probe ONLY: an op's rows are the report's per-row denominator
     * (#170), and the published latencies must not pay for observing them.
     *
     * @param array<string,callable> $fns
     * @return array{stmts:int,rows:int}
     */
    // @implements BENCH-1
    public static function probe(\PDO $driver, array $fns, string $dialect, string $op, int $it = 0): array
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
            $result = self::runOp($fns, $driver, $op, self::opInput($dialect, $op, $it));
        } finally {
            $unregister();
            clearMiddlewares();
        }
        return ['stmts' => $tally->stmts, 'rows' => $tally->rows, 'result' => in_array($op, self::TX_OPS, true) ? \lm_bench_written_digest($driver, self::setup($dialect)) : \lm_bench_digest($result, self::levels($op))];
    }

    /** The measurement loop: for each op, re-seed then time `$reps` runs; print `cell,dialect,op,iter,us,rows`. */
    // @implements BENCH-1
    public static function measure(string $dialect, int $reps, int $warmup): void
    {
        // One context per connection: it owns the connection's prepared statements.
        $pdo = self::openDriver($dialect);
        $driver = Context::of($pdo);
        $fns = self::boundOps($driver, $dialect);
        echo "cell,dialect,op,iter,us,rows\n";
        foreach (self::OPS as $op) {
            // One UN-TIMED probe measures the rows this op moves (it re-seeds too) — the per-row
            // denominator (#170); the counting middleware is gone before the timed loop starts.
            $rows = self::probe($pdo, $fns, $dialect, $op)['rows'];
            for ($it = 0; $it < $warmup; $it++) {
                self::runOp($fns, $driver, $op, self::opInput($dialect, $op, $it + 1));
            }
            for ($it = 0; $it < $reps; $it++) {
                // Unique iteration id: the probe took 0, so warmup/timed start at 1 (a UNIQUE-email op
                // must never see an id twice).
                $inp = self::opInput($dialect, $op, $it + $warmup + 1);
                $t = hrtime(true);
                self::runOp($fns, $driver, $op, $inp);
                $us = sprintf('%.3f', (hrtime(true) - $t) / 1000);
                echo "native,{$dialect},{$op},{$it},{$us},{$rows}\n";
            }
        }
    }

    /**
     * The safety mode: for EVERY op print the statements it issues and the rows it moves, asserting the
     * guarded statement counts. Covering all 19 (not just the guarded subset) is what lets the rows column
     * be compared against the other languages' cells — the fairness check #170 had no surface for.
     */
    // @implements BENCH-1
    public static function safety(string $dialect): void
    {
        $driver = self::openDriver($dialect);
        $fns = self::boundOps($driver, $dialect);
        $expected = self::RELATION_QUERY_COUNTS + self::WRITE_STMT_COUNTS + self::TX_STMT_COUNTS;
        echo str_pad('op', 22) . str_pad('statements', 12) . "rows\n";
        foreach (self::OPS as $op) {
            $got = self::probe($driver, $fns, $dialect, $op);
            foreach (self::setup($dialect)['compared'][$op] ?? [] as $it) {
                $got['result'] .= '/' . self::probe($driver, $fns, $dialect, $op, $it)['result'];
            }
            $want = $expected[$op] ?? null;
            if ($want !== null && $got['stmts'] !== $want) {
                throw new \RuntimeException("{$op} statement-count regression: got {$got['stmts']}, expect {$want}");
            }
            // The machine-readable half, in the ONE format every cell prints, so `run-cells.sh` can hold
            // the ten cells to the same statements and rows per op instead of eyeballing ten tables.
            echo "proof,native,{$dialect},{$op},{$got['stmts']},{$got['rows']},{$got['result']}\n";
            echo str_pad($op, 22) . str_pad((string) $got['stmts'], 12) . $got['rows'] . "\n";
        }
    }
}
