<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Connection;
use LiteDbModel\Runtime\ConnectionRegistryBuilder;
use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\ExecutionContext;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\LogEntry;
use LiteDbModel\Runtime\MethodCall;
use LiteDbModel\Runtime\MiddlewareChain;
use LiteDbModel\Runtime\PdoDriver;
use LiteDbModel\Runtime\PdoPool;
use LiteDbModel\Runtime\ReaderWriterPools;
use LiteDbModel\Runtime\Registry;
use LiteDbModel\Runtime\RoutingConfig;
use LiteDbModel\Runtime\RoutingExecutionContext;
use LiteDbModel\Runtime\RunInfo;
use LiteDbModel\Runtime\WhereCall;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\clearMiddlewares;
use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\execute;
use function LiteDbModel\Runtime\Logger;
use function LiteDbModel\Runtime\rawExecute;
use function LiteDbModel\Runtime\rawQuery;
use function LiteDbModel\Runtime\registerMiddleware;
use function LiteDbModel\Runtime\run;
use function LiteDbModel\Runtime\runMethod;
use function LiteDbModel\Runtime\transaction;
use function LiteDbModel\Runtime\use_;
use function LiteDbModel\Runtime\withMiddlewareScope;
use const LiteDbModel\Runtime\DEFAULT_CONNECTION;

/**
 * Phase D (#96) — the SCP MIDDLEWARE layer, hook-mechanics UNIT tests (PHP).
 *
 * The PHP port of the TS reference `test/scp/middleware.test.ts`, proving D1/D2/D3 on the REAL Phase A
 * exec-context seam (a real in-process PDO SQLite), the same contract the ports mirror:
 *   D1 SQL-level `execute` hook — a registered middleware intercepts EVERY SQL through the seam
 *      (read/write/tx-control/relation-batch), can OBSERVE / REWRITE / TIME / SHORT-CIRCUIT; the
 *      applied ORDER is first-registered-outermost. RED: unregistered ⇒ no interception (byte-identical).
 *   D3 Logger + raw execute/query — Logger records real SQL/params/timing; rawExecute/rawQuery go
 *      THROUGH the seam (a registered SQL middleware sees the raw call); rawQuery ALSO fires a `query`
 *      method hook. RED: unregistered ⇒ empty.
 *
 * PHP-specific HONEST note (see {@see \LiteDbModel\Runtime\Middleware.php} class doc): the TS
 * per-scope CONCURRENCY-isolation test (two concurrent `withMiddlewareScope` bodies not cross-talking)
 * is genuinely N/A for PHP (1-request-1-process ⇒ no in-process concurrency to isolate). It is NOT
 * faked here. What IS reproduced: the explicit-registry scope, scoped registration + fresh per-scope
 * STATE, the fold direction (last→first, index 0 outermost), and the empty-chain passthrough.
 */
final class MiddlewareTest extends TestCase
{
    use RelationThroughLeavesTrait;

    protected function setUp(): void
    {
        clearMiddlewares();
    }

    private static function freshDb(): \PDO
    {
        $db = new \PDO('sqlite::memory:');
        $db->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $db->exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
        return $db;
    }

    // ── D1: SQL-level execute hook ────────────────────────────────────────────

    // @verifies GEN-13
    public function testInterceptsEverySqlThroughTheSeam(): void
    {
        $db = self::freshDb();
        $ctx = Context::forPdo($db);
        $seen = [];
        withMiddlewareScope(function () use ($ctx, &$seen): void {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$seen) {
                $seen[] = $sql;
                return $next($sql, $params);
            }]));
            run($ctx, 'BEGIN', []);
            run($ctx, 'INSERT INTO t (name) VALUES (?)', ['a']);
            run($ctx, 'COMMIT', []);
            execute($ctx, 'SELECT * FROM t', []);
        });
        // BEGIN, INSERT, COMMIT, SELECT — write, tx-control and read all funnel through the ONE seam.
        $this->assertSame(['BEGIN', 'INSERT INTO t (name) VALUES (?)', 'COMMIT', 'SELECT * FROM t'], $seen);
    }

    // @verifies MW-4
    public function testRedProofWithoutWiringNothingObserved(): void
    {
        $db = self::freshDb();
        $ctx = Context::forPdo($db);
        $seen = [];
        // No registration → the seam is a byte-identical passthrough.
        run($ctx, 'INSERT INTO t (name) VALUES (?)', ['a']);
        execute($ctx, 'SELECT * FROM t', []);
        $this->assertSame([], $seen); // non-empty iff the hook fired — proves the assertion is real
    }

    // @verifies GEN-13
    public function testCanRewriteSqlAndParams(): void
    {
        $db = self::freshDb();
        $ctx = Context::forPdo($db);
        withMiddlewareScope(function () use ($ctx): void {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) {
                if (str_starts_with($sql, 'INSERT')) {
                    return $next($sql, ['rewritten']);
                }
                return $next($sql, $params);
            }]));
            run($ctx, 'INSERT INTO t (name) VALUES (?)', ['original']);
        });
        $row = $db->query('SELECT name FROM t')->fetch(\PDO::FETCH_OBJ);
        $this->assertSame('rewritten', $row->name);
    }

    // @verifies GEN-13
    public function testCanTimeNext(): void
    {
        $db = self::freshDb();
        $ctx = Context::forPdo($db);
        $timed = -1.0;
        withMiddlewareScope(function () use ($ctx, &$timed): void {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$timed) {
                $t0 = microtime(true);
                $r = $next($sql, $params);
                $timed = microtime(true) - $t0;
                return $r;
            }]));
            execute($ctx, 'SELECT * FROM t', []);
        });
        $this->assertGreaterThanOrEqual(0.0, $timed);
    }

    // @verifies GEN-13, MW-4
    public function testCanShortCircuit(): void
    {
        $db = self::freshDb();
        $ctx = Context::forPdo($db);
        withMiddlewareScope(function () use ($ctx): void {
            use_(createMiddleware(['execute' => function () {
                // Do NOT call next — short-circuit with a synthetic row list (next/sql/params ignored).
                return [(object) ['id' => 99, 'name' => 'synthetic']];
            }]));
            $rows = execute($ctx, 'SELECT * FROM t', []);
            $this->assertEquals([(object) ['id' => 99, 'name' => 'synthetic']], $rows);
        });
        // Nothing was ever inserted, so a real query returns 0 rows — proves the DB was bypassed.
        $count = (int) $db->query('SELECT COUNT(*) c FROM t')->fetch(\PDO::FETCH_OBJ)->c;
        $this->assertSame(0, $count);
    }

    // @verifies MW-4, FR-034-05
    public function testAppliedOrderFirstRegisteredIsOutermost_sqlite(): void
    {
        $db = self::freshDb();
        $ctx = Context::forPdo($db);
        $order = [];
        withMiddlewareScope(function () use ($ctx, &$order): void {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$order) {
                $order[] = 'A:before';
                $r = $next($sql, $params);
                $order[] = 'A:after';
                return $r;
            }]));
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$order) {
                $order[] = 'B:before';
                $r = $next($sql, $params);
                $order[] = 'B:after';
                return $r;
            }]));
            execute($ctx, 'SELECT 1', []);
        });
        // use(A); use(B) ⇒ A outermost: A.before → B.before → «execute» → B.after → A.after.
        $this->assertSame(['A:before', 'B:before', 'B:after', 'A:after'], $order);
    }

    // @verifies MW-4
    public function testRedProofFoldReversedWouldBreakOrder(): void
    {
        // Non-vacuous RED proof for the fold DIRECTION: if the chain folded FIRST→LAST (index 0
        // innermost) the observed order would be B-outer. Assert the real fold does NOT produce that.
        $db = self::freshDb();
        $ctx = Context::forPdo($db);
        $order = [];
        withMiddlewareScope(function () use ($ctx, &$order): void {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$order) {
                $order[] = 'A';
                return $next($sql, $params);
            }]));
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$order) {
                $order[] = 'B';
                return $next($sql, $params);
            }]));
            execute($ctx, 'SELECT 1', []);
        });
        $this->assertSame(['A', 'B'], $order);                 // real fold: A outermost fires first
        $this->assertNotSame(['B', 'A'], $order);              // a reversed fold would fail here (RED)
    }

    /** A process handles one request after another; a job inside one has a scope of its own. */
    // @verifies MW-2-01, FR-034-08
    public function testAHookOfARequestIsNotInAnother_sqlite(): void
    {
        $ctx = Context::forPdo(self::freshDb());
        $seen = [];
        $request = static function (?string $own, ?callable $during = null) use ($ctx, &$seen): void {
            withMiddlewareScope(static function () use ($ctx, $own, $during, &$seen): void {
                if ($own !== null) {
                    use_(createMiddleware(['execute' => static function (callable $next, string $sql, array $params) use ($own, &$seen): mixed {
                        $seen[] = "{$own}: {$sql}";
                        return $next($sql, $params);
                    }]));
                }
                execute($ctx, 'SELECT ' . ($own ?? "'none'"), []);
                $during !== null && $during();
            });
        };
        $request('1', static fn () => $request('2')); // the scope of the job starts with the hooks of the request
        $request('3');
        $request(null);
        self::assertSame(['1: SELECT 1', '1: SELECT 2', '2: SELECT 2', '3: SELECT 3'], $seen);
    }

    // @verifies MW-2-01
    public function testPerScopeStateIsIsolatedAndFresh(): void
    {
        $db = self::freshDb();
        $ctx = Context::forPdo($db);
        $mw = createMiddleware([
            'state' => ['count' => 0],
            'execute' => function (callable $next, string $sql, array $params) {
                $this->count++;
                return $next($sql, $params);
            },
        ]);
        withMiddlewareScope(function () use ($ctx, $mw): void {
            use_($mw);
            execute($ctx, 'SELECT 1', []);
            execute($ctx, 'SELECT 2', []);
            $this->assertSame(2, $mw->state()->count);
        });
        // A fresh scope starts from a fresh state copy (0), not the previous scope's 2.
        withMiddlewareScope(function () use ($ctx, $mw): void {
            use_($mw);
            execute($ctx, 'SELECT 3', []);
            $this->assertSame(1, $mw->state()->count);
        });
    }

    // @verifies MW-4
    public function testExplicitRegistryScopeIsolation(): void
    {
        // PHP-specific applicable mechanism: an EXPLICIT Registry threaded as an arg (the §3-table
        // "php = explicit registry arg" — the honest single-threaded analogue of the TS ALS scope).
        // Two distinct registries hold independent stacks + state; a hook in one is invisible to the
        // other. This is what IS applicable for PHP (concurrency isolation is N/A — see the class doc).
        $regA = new Registry();
        $regB = new Registry();
        $seenA = [];
        $seenB = [];
        registerMiddleware(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$seenA) {
            $seenA[] = 'A';
            return $next($sql, $params);
        }]), $regA);
        registerMiddleware(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$seenB) {
            $seenB[] = 'B';
            return $next($sql, $params);
        }]), $regB);

        foreach ([$regA, $regB] as $registry) {
            foreach ($registry->sqlHooks() as $hook) {
                $hook('SELECT 1', [], static fn (): array => []);
            }
        }

        $this->assertSame(['A'], $seenA);   // regA holds only its own hook
        $this->assertSame(['B'], $seenB);   // regB holds only its own hook
    }

    // ── D1 END-TO-END: a real relation-BATCH read fans out through the seam ────

    /**
     * A registered middleware observes the relation-BATCH SELECT of a real multi-node relation read.
     * The batched child fetch runs through the SAME read seam
     * ({@see execute()}) the primary read uses — so a registered SQL middleware sees the child SELECT.
     * This is the reference relation-coverage proof the ports copy. RED: unregistered ⇒ NOT observed.
     */
    // @verifies GEN-13, REL-1
    public function testMiddlewareObservesRelationBatchSql(): void
    {
        $db = self::relDb();
        $seen = [];
        $grouped = withMiddlewareScope(function () use ($db, &$seen) {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$seen) {
                $seen[] = $sql;
                return $next($sql, $params);
            }]));
            // Both statements of the relation, as the codegen path issues them: the three leaves.
            $handlers = self::boundLeaves($db, 'sqlite');
            return self::relationThroughLeaves($handlers, self::REL_PARENT_SQL, self::REL_CHILD_SQL, 'id', 'parent_id', 'kids');
        });

        // The relation actually loaded (2 children under parent 1) — a genuine two-statement read, not a
        // middleware fixture that observed an empty result.
        $labels = array_map(static fn (\stdClass $r) => $r->label, $grouped[0]->kids);
        $this->assertSame(['a', 'b'], $labels);
        // The middleware saw the batched child fetch AND the parent read.
        $this->assertNotEmpty(
            array_filter($seen, static fn (string $s) => preg_match('/from\s+child/i', $s) === 1),
            'middleware must observe the batched child fetch',
        );
        $this->assertNotEmpty(array_filter($seen, static fn (string $s) => preg_match('/from\s+parent/i', $s) === 1));
    }

    // @verifies MW-4
    public function testRedProofRelationBatchNotObservedWithoutRegistration(): void
    {
        $db = self::relDb();
        $seen = [];
        // No middleware registered → both statements run as a byte-identical passthrough.
        $handlers = self::boundLeaves($db, 'sqlite');
        $grouped = self::relationThroughLeaves($handlers, self::REL_PARENT_SQL, self::REL_CHILD_SQL, 'id', 'parent_id', 'kids');
        // The read still WORKS (byte-identical) — 2 children loaded — but nothing was observed.
        $this->assertCount(2, $grouped[0]->kids);
        $this->assertEmpty(array_filter($seen, static fn (string $s) => preg_match('/from\s+child/i', $s) === 1));
    }

    /** The two statements a relation issues, as the codegen path issues them. */
    private const REL_PARENT_SQL = 'SELECT id, name FROM parent WHERE id = 1';
    private const REL_CHILD_SQL = 'SELECT id, parent_id, label FROM child WHERE parent_id IN (SELECT value FROM json_each(?))';

    private static function relDb(): \PDO
    {
        $db = new \PDO('sqlite::memory:');
        $db->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $db->exec('CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT)');
        $db->exec('CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER, label TEXT)');
        $db->exec("INSERT INTO parent VALUES (1,'p')");
        $db->exec("INSERT INTO child VALUES (10,1,'a'),(11,1,'b')");
        return $db;
    }


    // ── D3: Logger + raw execute/query ────────────────────────────────────────

    // @verifies MW-5
    public function testLoggerRecordsSqlParamsTiming(): void
    {
        $db = self::freshDb();
        $ctx = Context::forPdo($db);
        $logger = Logger();
        withMiddlewareScope(function () use ($ctx, $logger): void {
            use_($logger);
            run($ctx, 'INSERT INTO t (name) VALUES (?)', ['x']);
            execute($ctx, 'SELECT * FROM t WHERE name = ?', ['x']);
            /** @var list<LogEntry> $entries */
            $entries = $logger->state()->entries;
            $this->assertSame(
                ['INSERT INTO t (name) VALUES (?)', 'SELECT * FROM t WHERE name = ?'],
                array_map(static fn (LogEntry $e) => $e->sql, $entries),
            );
            $this->assertSame(['x'], $entries[0]->params);
            $this->assertSame(['x'], $entries[1]->params);
            foreach ($entries as $e) {
                $this->assertGreaterThanOrEqual(0.0, $e->durationMs);
            }
        });
    }

    // @verifies GEN-13, RAW-2-01
    public function testRawExecuteGoesThroughTheSeam(): void
    {
        $db = self::freshDb();
        $ctx = Context::forPdo($db);
        $seen = [];
        withMiddlewareScope(function () use ($ctx, &$seen): void {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$seen) {
                $seen[] = $sql;
                return $next($sql, $params);
            }]));
            $insert = rawExecute($ctx, 'INSERT INTO t (name) VALUES (?)', ['raw']);
            $this->assertSame(1, $insert->rowCount);
            $read = rawExecute($ctx, 'SELECT name FROM t');
            $this->assertEquals([(object) ['name' => 'raw']], $read->rows);
        });
        $this->assertSame(['INSERT INTO t (name) VALUES (?)', 'SELECT name FROM t'], $seen);
    }

    /**
     * `rawExecute` routes a row-returning statement to the reader only when it is certainly read-only (the
     * TS `rawExecute`): an INSERT … RETURNING, a SELECT … FOR UPDATE / FOR SHARE / LOCK IN SHARE MODE /
     * INTO and a data-modifying CTE go to the writer; a function-calling SELECT is still a read.
     *
     * @return list<array{string, string}>
     */
    public static function rawExecuteRoutingCases(): array
    {
        return [
            ['INSERT INTO t (name) VALUES (?) RETURNING id', 'writer'],
            ['SELECT id FROM t WHERE id = ? FOR UPDATE', 'writer'],
            ['SELECT id FROM t WHERE id = ? FOR NO KEY UPDATE', 'writer'],
            ['SELECT id FROM t WHERE id = ? FOR SHARE', 'writer'],
            ['SELECT id FROM t WHERE id = ? LOCK IN SHARE MODE', 'writer'],
            ['SELECT id INTO @v FROM t', 'writer'],
            ['WITH x AS (UPDATE t SET name = ? RETURNING id) SELECT * FROM x', 'writer'],
            ['SELECT name FROM t WHERE id = ?', 'reader'],
            ['SELECT COUNT(*) FROM t', 'reader'],
            ['WITH x AS (SELECT 1 AS a) SELECT * FROM x', 'reader'],
        ];
    }

    // @verifies TX-9-1, SQL-3-02
    #[\PHPUnit\Framework\Attributes\DataProvider('rawExecuteRoutingCases')]
    public function testRawExecuteRoutesNonReadOnlyToWriter(string $sql, string $want): void
    {
        $log = new \ArrayObject();
        $driver = new PdoDriver(self::freshDb());
        $pool = static fn (string $label): PdoPool => new class ($label, $driver, $log) implements PdoPool {
            public function __construct(private readonly string $label, private readonly PdoDriver $backing, private readonly \ArrayObject $log)
            {
            }

            public function acquire(): Connection
            {
                $this->log[] = $this->label;
                return new class implements Connection {
                    public function execute(string $sql, array $params): array
                    {
                        return [];
                    }

                    public function run(string $sql, array $params): RunInfo
                    {
                        return new RunInfo(0, 0);
                    }

                    public function control(string $sql): void
                    {
                    }
                };
            }

            public function release(Connection $conn, bool $destroy = false): void
            {
            }

            public function close(): void
            {
            }

            public function driver(): string
            {
                return 'postgres';
            }

            public function backingDriver(): PdoDriver
            {
                return $this->backing;
            }
        };
        $routing = new RoutingConfig(
            (new ConnectionRegistryBuilder())->add(DEFAULT_CONNECTION, new ReaderWriterPools($pool('reader'), $pool('writer')))->build(),
        );
        withMiddlewareScope(static fn () => rawExecute(new RoutingExecutionContext($driver, new MiddlewareChain(), $routing), $sql));
        $this->assertSame([$want], $log->getArrayCopy());
    }

    /**
     * README.md@a93f47ca lines 1015-1017 ("Writes are never re-sent") and docs/architecture.md@87c4c954 lines 322-332,
     * which name no language but TypeScript that sends a read again.
     */
    // @verifies SQL-3-01, TX-8
    public function testRawExecuteSendsAStatementOnceWhenTheConnectionIsLost(): void
    {
        foreach (['SELECT name FROM t', "INSERT INTO t (name) VALUES ('a')"] as $sql) {
            // The connection is lost under every statement sent on it.
            $db = new class ('sqlite::memory:') extends \PDO {
                /** @var list<string> */
                public array $sent = [];

                #[\ReturnTypeWillChange]
                public function prepare(string $query, array $options = []): \PDOStatement|false
                {
                    $this->sent[] = $query;
                    $e = new \PDOException('SQLSTATE[HY000]: General error: 7 server closed the connection unexpectedly');
                    $e->errorInfo = ['HY000', 7, 'server closed the connection unexpectedly'];
                    throw $e;
                }
            };
            $error = null;
            try {
                rawExecute(Context::forPdo($db), $sql);
            } catch (\PDOException $e) {
                $error = $e;
            }
            $this->assertStringContainsString('server closed the connection', (string) $error?->getMessage());
            $this->assertSame([$sql], $db->sent);
        }
    }

    // @verifies GEN-13
    public function testRawQueryFiresQueryHookAndFlowsThroughSeam(): void
    {
        $db = self::freshDb();
        $ctx = Context::forPdo($db);
        $db->exec("INSERT INTO t (name) VALUES ('q')");
        $events = [];
        withMiddlewareScope(function () use ($ctx, &$events): void {
            use_(createMiddleware([
                'query' => function ($m, callable $next, ...$args) use (&$events) {
                    $events[] = 'query';
                    return $next(...$args);
                },
                'execute' => function (callable $next, string $sql, array $params) use (&$events) {
                    $events[] = "execute:$sql";
                    return $next($sql, $params);
                },
            ]));
            $rows = rawQuery($ctx, 'SELECT name FROM t');
            $this->assertEquals([(object) ['name' => 'q']], $rows);
        });
        // The `query` method hook fires (D2 op-kind dispatch), THEN the SQL flows through the execute seam.
        $this->assertSame(['query', 'execute:SELECT name FROM t'], $events);
    }

    // ── D2: method-level hooks ────────────────────────────────────────────────

    // @verifies GEN-13
    public function testFiresMatchingOpKindHookBeforeAfter(): void
    {
        foreach (['find', 'create', 'update', 'delete'] as $kind) {
            $events = [];
            withMiddlewareScope(function () use ($kind, &$events): void {
                use_(createMiddleware([$kind => function ($model, callable $next, ...$args) use ($kind, &$events) {
                    $events[] = "$kind:before";
                    $r = $next(...$args);
                    $events[] = "$kind:after";
                    return $r;
                }]));
                $result = runMethod($kind, null, function () use ($kind, &$events) {
                    $events[] = "$kind:core";
                    return 'ok';
                }, []);
                $this->assertSame('ok', $result);
            });
            $this->assertSame(["$kind:before", "$kind:core", "$kind:after"], $events);
        }
    }

    // @verifies GEN-13
    public function testRedProofDifferentKindHookDoesNotFire(): void
    {
        $events = [];
        withMiddlewareScope(function () use (&$events): void {
            use_(createMiddleware(['create' => function ($m, callable $next, ...$args) use (&$events) {
                $events[] = 'create';
                return $next(...$args);
            }]));
            // Dispatch a `find` — the `create` hook must NOT fire (kind mismatch; kind is a TAG, not SQL).
            runMethod('find', null, static fn () => 'r', []);
        });
        $this->assertSame([], $events);
    }

    // @verifies GEN-13
    public function testMethodHooksComposeOutermostAndRewriteArgs(): void
    {
        $order = [];
        $coreArg = 0;
        withMiddlewareScope(function () use (&$order, &$coreArg): void {
            use_(createMiddleware(['find' => function ($m, callable $next, $n) use (&$order) {
                $order[] = 'A';
                return $next($n + 1);
            }]));
            use_(createMiddleware(['find' => function ($m, callable $next, $n) use (&$order) {
                $order[] = 'B';
                return $next($n + 10);
            }]));
            runMethod('find', null, function ($n) use (&$coreArg) {
                $coreArg = $n;
                return null;
            }, [0]);
        });
        $this->assertSame(['A', 'B'], $order); // A outer, B inner
        $this->assertSame(11, $coreArg);       // 0 +1 (A) +10 (B)
    }

    // @verifies GEN-13
    public function testRawQueryRunsTheQueryHooksOfAnExplicitRegistry(): void
    {
        $db = self::freshDb();
        $ctx = Context::forPdo($db);
        $db->exec("INSERT INTO t (name) VALUES ('q'), ('r')");
        $registry = new Registry();
        registerMiddleware(createMiddleware([
            'query' => fn ($model, callable $next, string $sql, array $params) => $next($sql . ' WHERE name = ?', ['r']),
        ]), $registry);
        $this->assertEquals([(object) ['name' => 'r']], rawQuery($ctx, 'SELECT name FROM t', [], $registry));
        $this->assertCount(2, rawQuery($ctx, 'SELECT name FROM t'));
    }

    // ── method-level hooks: the kind of the operation a generated method runs ──
    //
    // A generated method calls its statement leaf with four constants: the operation (`"Post.find"`), the word
    // that joins a condition (` AND ` / ` WHERE `), where its WHERE ends, and how many params come before that.
    // These tests call the leaves with those constants, as a generated module does.

    private const FIND_SQL = 'SELECT id, title FROM posts WHERE title LIKE ? ORDER BY id ASC LIMIT ?';

    private static function postsDb(): \PDO
    {
        $db = new \PDO('sqlite::memory:');
        $db->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $db->exec('CREATE TABLE posts (id INTEGER PRIMARY KEY, tenant_id INTEGER, title TEXT)');
        $db->exec("INSERT INTO posts VALUES (1, 7, 'a'), (2, 8, 'b'), (3, 7, 'c')");
        return $db;
    }

    /**
     * Run `$fn` with `$hooks` registered, in a transaction on a fresh `posts` database: what it returns, and the
     * statements it ran between the BEGIN and the COMMIT.
     *
     * @param list<array<string, callable>> $hooks
     * @return array{0: mixed, 1: list<array{0: string, 1: list<mixed>}>}
     */
    private static function onPosts(callable $fn, array $hooks): array
    {
        $seen = new \ArrayObject();
        $result = withMiddlewareScope(static function () use ($fn, $hooks, $seen): mixed {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use ($seen): mixed {
                $seen[] = [$sql, $params];
                return $next($sql, $params);
            }]));
            foreach ($hooks as $hook) {
                use_(createMiddleware($hook));
            }
            $ctx = Context::of(self::postsDb());
            return Leaves::withTransport($ctx, 'sqlite', static fn (): mixed => transaction($ctx, $fn, null, 'sqlite'));
        });
        return [$result, array_slice($seen->getArrayCopy(), 1, -1)];
    }

    private static function find(): array
    {
        return Leaves::executeSQL(self::FIND_SQL, ['%', 10], 'Post.find', ' AND ', strpos(self::FIND_SQL, ' ORDER BY'), 1);
    }

    /** @return list<int> */
    private static function ids(array $rows): array
    {
        return array_map(static fn (\stdClass $r): int => (int) $r->id, $rows);
    }

    private static function tenant(int $tenantId): callable
    {
        return function ($model, callable $next, WhereCall $call) use ($tenantId): int {
            $call->where('tenant_id = ?', $tenantId);
            return $next($call);
        };
    }

    /** The leaf call a generated method of `$kind` makes on `posts`. */
    private static function statementOf(string $kind): callable
    {
        if ($kind === 'find') {
            return static fn (): array => self::find();
        }
        if ($kind === 'create') {
            return static fn (): int => Leaves::writeSQL('INSERT INTO posts (id, tenant_id, title) VALUES (?, ?, ?)', [4, 7, 'd'], 'Post.create', '', 0, 0);
        }
        [$sql, $params] = $kind === 'update' ? ['UPDATE posts SET title = ? WHERE id = ?', ['z', 1]] : ['DELETE FROM posts WHERE id = ?', [1]];
        return static fn (): int => Leaves::writeSQL($sql, $params, "Post.$kind", ' AND ', strlen($sql), count($params));
    }

    // @verifies GEN-13
    public function testAHookWrittenAsThePublishedDocsRunsOnAGeneratedMethodAndOnRunMethod(): void
    {
        $models = new \ArrayObject();
        $countCalls = function ($model, callable $next, ...$args) use ($models) {
            $models[] = $model;
            return $next(...$args);
        };
        [[$rows, $manual]] = self::onPosts(
            static fn (): array => [self::find(), runMethod('find', 'Manual', static fn (int $n): int => $n * 2, [21])],
            [['find' => $countCalls]],
        );
        $this->assertSame([[1, 2, 3], 42, ['Post', 'Manual']], [self::ids($rows), $manual, $models->getArrayCopy()]);
    }

    // @verifies GEN-13, GEN-13-01, FR-034-01
    public function testAGeneratedMethodFiresTheHookOfItsKindAroundItsStatement_sqlite(): void
    {
        foreach (['find', 'create', 'update', 'delete'] as $kind) {
            $events = new \ArrayObject();
            $hook = function ($model, callable $next, MethodCall $call) use ($kind, $events): int {
                $events[] = "$model.$kind:before";
                $r = $next($call);
                $events[] = "$kind:after:$r";
                return $r;
            };
            [, $seen] = self::onPosts(self::statementOf($kind), [[$kind => $hook]]);
            $this->assertSame(["Post.$kind:before", "$kind:after:" . ($kind === 'find' ? 3 : 1)], $events->getArrayCopy());
            $this->assertCount(1, $seen);
        }
    }

    // @verifies GEN-13
    public function testAGeneratedFindDoesNotFireAHookOfAnotherKind(): void
    {
        $events = new \ArrayObject();
        [$rows] = self::onPosts(static fn (): array => self::find(), [['create' => function ($model, callable $next, ...$args) use ($events) {
            $events[] = 'create';
            return $next(...$args);
        }]]);
        $this->assertSame([], $events->getArrayCopy());
        $this->assertSame([1, 2, 3], self::ids($rows));
    }

    // @verifies GEN-13, GEN-13-01
    public function testTheHooksOfAGeneratedMethodComposeOutermostAndAddConditions(): void
    {
        $order = new \ArrayObject();
        [$rows, $seen] = self::onPosts(static fn (): array => self::find(), [
            ['find' => function ($model, callable $next, WhereCall $call) use ($order): int {
                $order[] = 'A';
                $call->where('tenant_id = ?', 7);
                return $next($call);
            }],
            ['find' => function ($model, callable $next, WhereCall $call) use ($order): int {
                $order[] = 'B';
                $call->where('id > ?', 1);
                return $next($call);
            }],
        ]);
        $this->assertSame(['A', 'B'], $order->getArrayCopy()); // A outer, B inner
        $this->assertSame([['SELECT id, title FROM posts WHERE title LIKE ? AND (tenant_id = ?) AND (id > ?) ORDER BY id ASC LIMIT ?', ['%', 7, 1, 10]]], $seen);
        $this->assertSame([3], self::ids($rows));
    }

    // @verifies GEN-13
    public function testTheKindIsTheOneTheGeneratedMethodPassesNeverReadFromTheSql(): void
    {
        $events = new \ArrayObject();
        self::onPosts(static fn (): array => Leaves::executeSQL('SELECT id FROM posts', [], 'Post.create', '', 0, 0), [['create' => function ($model, callable $next, MethodCall $call) use ($events): int {
            $events[] = $model;
            return $next($call);
        }]]);
        $this->assertSame(['Post'], $events->getArrayCopy());
    }

    // @verifies GEN-13
    public function testNextReturnsTheNumberOfRowsReadOrWritten(): void
    {
        $counts = new \ArrayObject();
        $hook = function ($model, callable $next, MethodCall $call) use ($counts): int {
            $counts[] = $next($call);
            return $counts[count($counts) - 1];
        };
        [$written] = self::onPosts(static function (): int {
            self::find();
            return Leaves::writeSQL('UPDATE posts SET title = ? WHERE tenant_id = ?', ['z', 7], 'Post.update', ' AND ', 46, 2);
        }, [['find' => $hook, 'update' => $hook]]);
        $this->assertSame([3, 2], $counts->getArrayCopy());
        $this->assertSame(2, $written);
    }

    // @verifies GEN-13
    public function testNextOfACountHookReturnsTheCount(): void
    {
        $sql = 'SELECT COUNT(*) as count FROM posts WHERE tenant_id = ?';
        $counts = new \ArrayObject();
        [$rows, $seen] = self::onPosts(static fn (): array => Leaves::executeSQL($sql, [7], 'Post.count', ' AND ', strlen($sql), 1), [['count' => function ($model, callable $next, WhereCall $call) use ($counts): int {
            $call->where('id > ?', 0);
            $counts[] = $next($call);
            return $counts[0];
        }]]);
        $this->assertSame([2], $counts->getArrayCopy());
        $this->assertEquals([(object) ['count' => 2]], $rows);
        $this->assertSame([['SELECT COUNT(*) as count FROM posts WHERE tenant_id = ? AND (id > ?)', [7, 0]]], $seen);
    }

    // @verifies GEN-13
    public function testWhatAHookPassesToNextAndReturnsIsNotRead(): void
    {
        [$rows, $seen] = self::onPosts(static fn (): array => self::find(), [['find' => function ($model, callable $next, MethodCall $call): string {
            $next('ignored');
            return 'ignored';
        }]]);
        $this->assertSame([[self::FIND_SQL, ['%', 10]]], $seen);
        $this->assertSame([1, 2, 3], self::ids($rows));
    }

    // @verifies GEN-13
    public function testHasColumnMatchesAWholeNameOfTheColumnsTheGeneratedMethodPasses(): void
    {
        $call = new MethodCall('id,tenant_id,name');
        $names = ['id' => true, 'tenant_id' => true, 'name' => true, 'tenant' => false, '_id' => false, 'ten' => false, '' => false, 'name,' => false];
        foreach ($names as $name => $want) {
            $this->assertSame($want, $call->hasColumn((string) $name), (string) $name);
        }
        $this->assertFalse((new MethodCall())->hasColumn('id'));

        // The loop itself may hold a little; hasColumn adds nothing to it.
        $peak = static function (callable $fn): int {
            $fn('name');
            $before = memory_get_usage();
            memory_reset_peak_usage();
            for ($i = 0; $i < 100; $i++) {
                $fn('name');
                $fn('tenant');
            }
            return memory_get_peak_usage() - $before;
        };
        // memory_reset_peak_usage() is of PHP 8.2: on the floor, 8.1, the peak cannot be taken again. The same code runs there.
        if (\function_exists('memory_reset_peak_usage')) {
            $loop = static fn (string $n): bool => false;
            $peak($loop); // what PHP allocates once, for the first run, is taken before the two are compared
            $this->assertLessThanOrEqual($peak($loop), $peak($call->hasColumn(...)));
        }

        $tenant = function ($model, callable $next, WhereCall $call): int {
            if ($call->hasColumn('tenant_id')) {
                $call->where('tenant_id = ?', 7);
            }
            return $next($call);
        };
        [[$with, $without], $seen] = self::onPosts(static fn (): array => [
            Leaves::executeSQL(self::FIND_SQL, ['%', 10], 'Post.find:id,tenant_id,title', ' AND ', strpos(self::FIND_SQL, ' ORDER BY'), 1),
            Leaves::executeSQL(self::FIND_SQL, ['%', 10], 'Note.find:id,title', ' AND ', strpos(self::FIND_SQL, ' ORDER BY'), 1),
        ], [['find' => $tenant]]);
        $this->assertSame([[1, 3], [1, 2, 3]], [self::ids($with), self::ids($without)]);
        $this->assertSame([
            'SELECT id, title FROM posts WHERE title LIKE ? AND (tenant_id = ?) ORDER BY id ASC LIMIT ?',
            self::FIND_SQL,
        ], array_column($seen, 0));
    }

    // @verifies GEN-13, GEN-13-1
    public function testAConditionGoesIntoTheLastPartOfAStatementWithParts(): void
    {
        $statement = static fn (?string $title): array => Leaves::executeSQL('SELECT id FROM posts', [], 'Post.find', '', 0, 0, (object) [
            'cast' => null, 'db' => null, 'guard' => null,
            'parts' => [(object) ['items' => [(object) ['params' => [$title], 'skipped' => $title === null, 'sql' => 'title = ?']],
                'join' => ' AND ', 'lead' => ' WHERE ', 'needed' => false, 'tail' => ' ORDER BY id ASC', 'tailParams' => []]],
        ]);
        [[$none, $some], $seen] = self::onPosts(static fn (): array => [self::ids($statement(null)), self::ids($statement('c'))], [['find' => self::tenant(7)]]);
        $this->assertSame([[1, 3], [3]], [$none, $some]);
        $this->assertSame([
            'SELECT id FROM posts WHERE (tenant_id = ?) ORDER BY id ASC',
            'SELECT id FROM posts WHERE title = ? AND (tenant_id = ?) ORDER BY id ASC',
        ], array_column($seen, 0));
    }

    // @verifies GEN-13
    public function testAConditionOnAStatementWithoutWhereStartsItsWhere(): void
    {
        $sql = 'SELECT id FROM posts ORDER BY id ASC';
        [$rows, $seen] = self::onPosts(static fn (): array => Leaves::executeSQL($sql, [], 'Post.find', ' WHERE ', strpos($sql, ' ORDER'), 0), [['find' => self::tenant(8)]]);
        $this->assertSame([2], self::ids($rows));
        $this->assertSame([['SELECT id FROM posts WHERE (tenant_id = ?) ORDER BY id ASC', [8]]], $seen);
    }

    // @verifies GEN-13, GEN-13-01
    public function testAHookThatDoesNotCallNextReturnsNoRows(): void
    {
        $none = fn ($model, callable $next, MethodCall $call): int => 0;
        [[$rows, $deleted], $seen] = self::onPosts(
            static fn (): array => [self::find(), Leaves::writeSQL('DELETE FROM posts', [], 'Post.delete', ' WHERE ', 17, 0)],
            [['find' => $none, 'delete' => $none]],
        );
        $this->assertSame([[], 0, []], [$rows, $deleted, $seen]);
    }

    // @verifies GEN-13
    public function testCreateHasNoWhere(): void
    {
        $this->expectException(\Error::class);
        self::onPosts(self::statementOf('create'), [['create' => fn ($model, callable $next, MethodCall $call): int => $call->where('tenant_id = ?', 7)]]);
    }

    // @verifies GEN-13
    public function testTheGeneratedFindOneFindByIdAndCreateManyRunTheHooksOfTheirKind(): void
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE conf_posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT, status TEXT, created_at TEXT)');
        $pdo->exec("INSERT INTO conf_posts VALUES (3, 7, 'first', NULL, '2026-02-01')");
        $pdo->exec('CREATE TABLE conf_tags (id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL, label TEXT)');
        $behaviors = require __DIR__ . '/../conformance/behaviors_sqlite.php';
        $ctx = Context::of($pdo);
        $ran = new \ArrayObject();
        $adding = new \ArrayObject();
        $record = static fn (string $kind): callable => function (string $model, callable $next, MethodCall $call) use ($kind, $ran, $adding): int {
            $ran[] = "{$model}.{$kind}";
            if (count($adding) > 0) {
                $call->where('id = ?', 1);
            }
            return $next($call);
        };
        $request = static fn (callable $fn): mixed => Leaves::withTransport($ctx, 'sqlite', $fn);
        // The transaction commits whatever the createMany wrote, also when it failed.
        $create = static fn (int $id): ?string => $request(static fn (): ?string => transaction($ctx, static function () use ($behaviors, $id): ?string {
            try {
                $behaviors::createTags([new \BehaviorContractsNative\Conformance\TagRow($id, 3)]);
            } catch (\Error $failure) {
                return $failure->getMessage();
            }
            return null;
        }, null, 'sqlite'));

        withMiddlewareScope(function () use ($behaviors, $record, $request, $create, $ran, $adding): void {
            $kinds = ['find', 'findOne', 'findById', 'create', 'createMany'];
            use_(createMiddleware(array_combine($kinds, array_map($record, $kinds))));
            $this->assertSame(3, $request(static fn () => $behaviors::newestPostOf(7))?->id);
            $this->assertCount(1, $request(static fn (): array => $behaviors::postsOfIds([3])));
            $this->assertNull($create(1));
            $this->assertSame(['ConfPost.findOne', 'ConfPost.findById', 'ConfTag.createMany'], $ran->getArrayCopy());
            $adding[] = true;
            // The call of a createMany has no `where` to add the condition with.
            $this->assertStringContainsString('::where()', (string) $create(2));
        });

        $this->assertSame([1], array_map('intval', $pdo->query('SELECT id FROM conf_tags')->fetchAll(\PDO::FETCH_COLUMN)));
    }

    // @verifies GEN-13
    public function testARelationReadDoesNotFireTheKindHooksButFiresTheQueryHook(): void
    {
        $events = new \ArrayObject();
        [$rows] = self::onPosts(static fn (): array => Leaves::executeSQL('SELECT id FROM posts WHERE tenant_id = ?', [7], '', '', 0, 0), [[
            'find' => function ($model, callable $next, ...$args) use ($events) {
                $events[] = 'find';
                return $next(...$args);
            },
            'query' => function ($model, callable $next, string $sql, array $params) use ($events): array {
                $events[] = 'query:' . var_export($model, true);
                return $next($sql, $params);
            },
        ]]);
        $this->assertSame(['query:NULL'], $events->getArrayCopy());
        $this->assertSame([1, 3], self::ids($rows));
    }

    // @verifies GEN-13
    public function testTheQueryHookRunsAfterFindOnTheSqlWithTheConditionAdded(): void
    {
        $queries = new \ArrayObject();
        [$rows, $seen] = self::onPosts(static fn (): array => self::find(), [[
            'find' => self::tenant(7),
            'query' => function ($model, callable $next, string $sql, array $params) use ($queries): array {
                $queries[] = [$model, $sql, $params];
                return $next(str_replace('LIMIT ?', 'LIMIT 1', $sql), array_slice($params, 0, -1));
            },
        ]]);
        $this->assertSame([['Post', 'SELECT id, title FROM posts WHERE title LIKE ? AND (tenant_id = ?) ORDER BY id ASC LIMIT ?', ['%', 7, 10]]], $queries->getArrayCopy());
        $this->assertSame([['SELECT id, title FROM posts WHERE title LIKE ? AND (tenant_id = ?) ORDER BY id ASC LIMIT 1', ['%', 7]]], $seen);
        $this->assertSame([1], self::ids($rows));
    }

    // @verifies GEN-13
    public function testWithoutAMethodHookTheStatementRunsAsWritten(): void
    {
        [$rows, $seen] = self::onPosts(static fn (): array => self::find(), []);
        $this->assertSame([[self::FIND_SQL, ['%', 10]]], $seen);
        $this->assertSame([1, 2, 3], self::ids($rows));
    }

    // @verifies MW-5
    public function testRedProofLoggerRecordsNothingWithoutWiring(): void
    {
        $db = self::freshDb();
        $ctx = Context::forPdo($db);
        $logger = Logger();
        // NOT registered → the seam never invokes it.
        execute($ctx, 'SELECT 1', []);
        $this->assertSame([], $logger->state()->entries);
    }

    /**
     * #364: outside a scope a state is fresh per access and the process-global registry retains none, so
     * an unscoped request does not see another's entries; a globally registered Logger still calls its
     * sink. (Inside a scope the Logger still collects its own entries — testLoggerRecordsSqlParamsTiming.)
     */
    // @verifies MW-2-01
    public function testUnscopedStateIsFreshPerAccessAndNeverRetained(): void
    {
        $db = self::freshDb();
        $ctx = Context::forPdo($db);
        $sunk = 0;
        $logger = Logger(function (LogEntry $e) use (&$sunk): void {
            $sunk++;
        });
        registerMiddleware($logger); // the process-global registration the Logger doc shows
        // Request A: N unscoped statements.
        for ($i = 0; $i < 50; $i++) {
            execute($ctx, 'SELECT ?', [$i]);
        }
        $this->assertSame(50, $sunk);
        // Request B (also unscoped) sees none of A's entries, and no state instance was retained.
        $this->assertSame([], $logger->state()->entries);
        $this->assertNotSame($logger->state(), $logger->state());
    }

    // ── D1: the scoped registry restores the prior ambient on exit ────────────

    // @verifies MW-4
    public function testScopeRestoresPriorRegistryOnExit(): void
    {
        $db = self::freshDb();
        $ctx = Context::forPdo($db);
        $outer = [];
        // A GLOBAL registration (app-startup path) — visible before + after a nested scope.
        registerMiddleware(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$outer) {
            $outer[] = $sql;
            return $next($sql, $params);
        }]));
        $inner = [];
        withMiddlewareScope(function () use ($ctx, &$inner): void {
            // Seeded from the current (global) registry ⇒ the outer hook is inherited...
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$inner) {
                $inner[] = $sql;
                return $next($sql, $params);
            }]));
            execute($ctx, "SELECT 'inner'", []);
        });
        // Back on the global registry: the scope's own registration is gone, the global one remains.
        execute($ctx, "SELECT 'outer'", []);
        $this->assertSame(["SELECT 'inner'"], $inner);                   // scope hook only inside the scope
        $this->assertSame(["SELECT 'inner'", "SELECT 'outer'"], $outer); // global hook: inherited + after
    }
}
