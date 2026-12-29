<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Connection;
use LiteDbModel\Runtime\ConnectionRegistryBuilder;
use LiteDbModel\Runtime\ExecutionContext;
use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\MiddlewareChain;
use LiteDbModel\Runtime\PdoDriver;
use LiteDbModel\Runtime\PdoPool;
use LiteDbModel\Runtime\ReaderWriterPools;
use LiteDbModel\Runtime\RoutingConfig;
use LiteDbModel\Runtime\RoutingExecutionContext;
use LiteDbModel\Runtime\StatementIntent;
use LiteDbModel\Runtime\WriteInReadOnlyContextError;
use LiteDbModel\Runtime\WriteOutsideTransactionError;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\execute;
use function LiteDbModel\Runtime\currentContext;
use function LiteDbModel\Runtime\routedTransaction;
use function LiteDbModel\Runtime\transaction;
use function LiteDbModel\Runtime\withWriter;
use function LiteDbModel\Runtime\use_;
use function LiteDbModel\Runtime\withMiddlewareScope;
use const LiteDbModel\Runtime\DEFAULT_CONNECTION;

/**
 * The DYNAMIC (SKIP) WHERE assembled by the `executeSQL` leaf (#192), over a real in-memory sqlite.
 *
 * The PHP leg of "the same behaviour in all five languages" — the twin of the rust
 * `dynamic_where_continues_a_bounded_where`, the go `TestExecuteSQL_DynamicWhereContinuesBoundedWhere_sqlite`,
 * the python `test_dynamic_where.py` and the TS `leaves.test.ts` SKIP tests.
 *
 * CLAUDE.md §2: the emitter lowers a read's BOUNDED predicates into the statement's own static WHERE and
 * carries ONLY the actually-optional ones as `{skipped, sql, params}` fragments, so the leaf has to
 * CONTINUE that WHERE with `AND` (a second `WHERE` is a syntax error) and bind the survivors' params at
 * the slot their `?`s occupy — after the bounded values, before the page tail's counts.
 */
final class DynamicWhereTest extends TestCase
{
    use RelationThroughLeavesTrait;

    /**
     * A MIXED read exactly as the emitter now lowers it: the bounded `id > ?` IS the statement's WHERE,
     * so the `sql` port is the HEAD (up to that WHERE region) and the plan carries what finishes it —
     * the connector `AND`, the ` ORDER BY … LIMIT ?` tail and the tail's own bound count.
     */
    private const BASE_HEAD = 'SELECT id FROM t WHERE id > ?';

    /** @var callable */
    private $executeSQL;

    protected function setUp(): void
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        $pdo->exec("INSERT INTO t (id, v) VALUES (1,'a'), (2,'b'), (3,'c')");
        $this->executeSQL = self::boundLeaves($pdo, 'sqlite')['executeSQL'];
    }

    /**
     * @param list<object> $frags every fragment as the OBJECT a generated module wires (`ExprEval`
     *                            renders an `{obj: …}` struct literal as a `\stdClass`), never an assoc
     *                            array — the leaf reads the declared type, so the gate has to feed the
     *                            shape the real seam carries.
     * @return list<int>
     */
    private function ids(array $frags): array
    {
        // Everything besides the statement rides in the ONE `opts` control record (#193) — the object
        // the generated module builds (bc's php emitter renders a struct literal as a stdClass).
        $out = ($this->executeSQL)([
            'sql' => self::BASE_HEAD,
            'params' => [1],
            'opts' => (object) [
                'db' => null,
                // The WHERE part carries the items AND the facts that finish the statement.
                'parts' => [(object) ['lead' => ' AND ', 'join' => ' AND ', 'items' => $frags, 'tail' => ' ORDER BY id LIMIT ?', 'tailParams' => [2], 'needed' => false]],
                'guard' => null,
                'cast' => null,
            ],
        ]);
        return array_map(static fn ($r): int => (int) ((array) $r)['id'], $out);
    }

    // @verifies GEN-15-01
    public function testTheSurvivorsContinueTheBoundedWhere(): void
    {
        // `id > 1 AND v = 'c' ORDER BY id LIMIT 2` selects exactly row 3. Any other assembly fails loud
        // or empty: a second ` WHERE ` is a syntax error, any other param order binds `id > 'c'`.
        self::assertSame([3], $this->ids([(object) ['skipped' => false, 'sql' => 'v = ?', 'params' => ['c']]]));
    }

    // @verifies GEN-15-01
    public function testASkippedFragmentIsDroppedFromTextAndBinding(): void
    {
        // The skipped fragment's param is never bound (else the bind count would not match the `?`s).
        self::assertSame([3], $this->ids([
            (object) ['skipped' => true, 'sql' => 'v = ?', 'params' => [null]],
            (object) ['skipped' => false, 'sql' => 'v <> ?', 'params' => ['b']],
        ]));
    }

    // @verifies GEN-15-01
    public function testEveryFragmentSkippedRunsTheStatementAsCompiled(): void
    {
        // No survivor ⇒ the emitted statement is untouched: its OWN bounded WHERE + page tail still apply.
        self::assertSame([2, 3], $this->ids([(object) ['skipped' => true, 'sql' => 'v = ?', 'params' => [null]]]));
    }

    /**
     * #207 — the leaf hands the central seam ONE {@see \LiteDbModel\Runtime\StatementIntent}, derived
     * from the statement's RUN MODE, and `connectionFor` resolves the CONNECTION from it
     * ({@see \LiteDbModel\Runtime\resolvePool()}: write ⇒ the writer pool). The branch that selects the
     * SEAM is a DIFFERENT question: a RETURNING write runs on the ROW seam ({@see
     * \LiteDbModel\Runtime\execute()}) and is still a write. Deriving the intent from the branch — which
     * is what this transport did — sent `INSERT … RETURNING` to the READ REPLICA.
     *
     * The conformance/livedb setups run reader === writer (every intent returns the same pool), which is
     * why no cross-language leg saw this; the gate therefore SPLITS the pair and records which pool
     * served each statement. The PHP leg of the five.
     */
    // @verifies RW-1-01
    public function testTheRunModeNotTheSeamBranchPicksThePool(): void
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
        $driver = new PdoDriver($pdo);
        $log = new \ArrayObject();
        $routing = new RoutingConfig(
            (new ConnectionRegistryBuilder())->add(DEFAULT_CONNECTION, new ReaderWriterPools(
                new RecordingPdoPool('reader', $driver, $log),
                new RecordingPdoPool('writer', $driver, $log),
            ))->build(),
        );
        $ctx = new RoutingExecutionContext($driver, new MiddlewareChain(), $routing);
        $executeSQL = self::boundLeaves($ctx, 'sqlite')['executeSQL'];
        $leaves = self::boundLeaves($ctx, 'sqlite');
        $write = static fn (array $ports): mixed => routedTransaction($ctx, static fn (): mixed => array_key_exists('keys', $ports) ? $leaves['writeReturningSQL']($ports) : $leaves['writeSQL']($ports), null, 'sqlite');

        // One request scope: each pool's connection is checked out once.
        withMiddlewareScope(static function () use ($executeSQL, $write, $log): void {
            // A plain READ — the bounded payload that omits the control record entirely → the READER.
            $executeSQL(['sql' => 'SELECT id FROM users', 'params' => []]);
            self::assertSame(['reader'], $log->getArrayCopy());

            // A RETURNING write → the WRITER, even though it runs on the ROW seam. This is the #207 case:
            // with the intent taken from the branch it landed on the reader above.
            $returning = $write([
                'sql' => 'INSERT INTO users (name) VALUES (?) RETURNING id',
                'params' => ['A'],
                'keys' => null,
            ]);
            self::assertSame(['reader', 'writer:tx', 'writer'], $log->getArrayCopy());
            // …and the two decisions are INDEPENDENT, not accidentally aligned: it took the ROW seam.
            self::assertSame([['id' => 1]], array_map(static fn ($r): array => (array) $r, $returning));

            // A NON-returning write → the WRITER too (the half that was already right stays right).
            $summary = $write([
                'sql' => 'INSERT INTO users (name) VALUES (?)',
                'params' => ['B'],
                'opts' => null,
            ]);
            self::assertSame(['reader', 'writer:tx', 'writer', 'writer:tx'], $log->getArrayCopy());
            // The number of rows written, not rows, so the seam it took is unambiguous.
            self::assertSame(1, $summary);
        });
    }

    /**
     * #215 — a covered-plane transaction is the runtime's ONE transaction: it takes its owned
     * connection from the WRITER pool, PINS it for the whole body, issues its tx-control THROUGH the
     * seam (so a registered middleware sees BEGIN/COMMIT), and the scope reads from the writer after it. PHP gets all
     * four from {@see \LiteDbModel\Runtime\routedTransaction()}, which is why it is one of the three
     * legs that were already right; go and rust each ran a private BEGIN/COMMIT beside the central one
     * and lost some of them. The single-pool conformance/livedb setups cannot tell (reader IS writer
     * there), so the gate SPLITS the pair. The PHP leg of the five.
     */
    // @verifies RW-1-01, GEN-3-01
    public function testACoveredTransactionOpensOnTheWriterAndIsSeamVisible(): void
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
        $driver = new PdoDriver($pdo);
        $log = new \ArrayObject();
        $routing = new RoutingConfig(
            (new ConnectionRegistryBuilder())->add(DEFAULT_CONNECTION, new ReaderWriterPools(
                new RecordingPdoPool('reader', $driver, $log),
                new RecordingPdoPool('writer', $driver, $log),
            ))->build(),
        );
        // The AMBIENT middleware chain (what a routed deployment gets), so the registered observer below
        // sees every statement the seam issues — including the runtime's own tx-control.
        $execCtx = new RoutingExecutionContext($driver, Context::ambientChain(), $routing);
        $executeSQL = self::boundLeaves($execCtx, 'sqlite')['executeSQL'];
        $writeSQL = self::boundLeaves($execCtx, 'sqlite')['writeSQL'];
        $seen = [];
        $read = static function () use ($executeSQL): void {
            $executeSQL(['sql' => 'SELECT id FROM users', 'params' => []]);
        };

        withMiddlewareScope(function () use ($execCtx, $writeSQL, $read, &$seen): void {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$seen) {
                $seen[] = $sql;
                return $next($sql, $params);
            }]));
            // Before any transaction: a plain read => the READER.
            $read();
            routedTransaction($execCtx, static function () use ($writeSQL, $read): void {
                // A READ inside the tx: its intent says READER, but the tx PIN wins — and it acquires NO
                // further pooled connection.
                $read();
                $writeSQL([
                    'sql' => 'INSERT INTO users (name) VALUES (?)',
                    'params' => ['A'],
                    'opts' => null,
                ]);
            }, null, 'sqlite');
            // The scope used the writer: the SAME plain read now routes to the WRITER.
            $read();
        });

        // The tx pins the writer (`writer:tx`) and checks its connection out of it ONCE (`writer`, which
        // applies the pool's session config); the in-body statements check out nothing more. The request scope
        // (withMiddlewareScope) keeps that one writer connection, so the read after the COMMIT — which the
        // scope sends to the writer it used — does not check it out again.
        self::assertSame(['reader', 'writer:tx', 'writer'], $log->getArrayCopy());
        self::assertSame([
            'SELECT id FROM users',
            'BEGIN',
            'SELECT id FROM users',
            'INSERT INTO users (name) VALUES (?)',
            'COMMIT',
            'SELECT id FROM users',
        ], $seen);
    }

    /**
     * #217 — the statement's own NAMED DATABASE reaches the router. The `db` field of the control record
     * is the ONLY thing that decides WHICH registered connection serves the statement.
     *
     * A single-DB fixture cannot tell a honored connection name from a dropped one — which is exactly why
     * the defect survived the single-DB conformance and livedb suites — so this gate registers TWO
     * connections over TWO SEPARATE in-memory sqlite databases whose tables are DISJOINT: `named_users`
     * exists ONLY in "B". A statement that lands on the wrong connection therefore does not return the
     * wrong rows, it cannot see a table at all.
     *
     * The PHP leg of "the same behaviour in all five languages": the twin of the TS `leaves.test.ts` #217
     * tests, the go `TestExecuteSQL_NamedDBRoutesTheStatement`, the rust `named_db_routes_the_statement`
     * and the python `test_named_db_routes_the_statement`.
     */
    /**
     * The TWO-database routed context both named-DB consumers resolve against: DB "A" (the default
     * connection) holds an UNRELATED table, DB "B" holds `named_users`. Returns the ctx plus the log of
     * WHICH connection each acquire drew from.
     *
     * @return array{0: RoutingExecutionContext, 1: \ArrayObject<int,string>}
     */
    private static function namedDbContext(): array
    {
        $open = static function (array $seed): PdoDriver {
            $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
            foreach ($seed as $sql) {
                $pdo->exec($sql);
            }
            return new PdoDriver($pdo);
        };
        // `only_in_a` is also the PARENT page of the cross-DB relation gate below: its rows live on A,
        // their children only on B, so one relation's two halves genuinely straddle two databases.
        $a = $open(['CREATE TABLE only_in_a (id INTEGER PRIMARY KEY)', 'INSERT INTO only_in_a VALUES (1),(2)']);
        $b = $open([
            'CREATE TABLE named_users (id INTEGER PRIMARY KEY, name TEXT)',
            "INSERT INTO named_users VALUES (1,'Ada'),(2,'Bob')",
        ]);
        $log = new \ArrayObject();
        $routing = new RoutingConfig(
            (new ConnectionRegistryBuilder())->add(DEFAULT_CONNECTION, ReaderWriterPools::single(new RecordingPdoPool('A', $a, $log)))
                ->add('B', ReaderWriterPools::single(new RecordingPdoPool('B', $b, $log)))
                ->build(),
        );
        return [new RoutingExecutionContext($a, new MiddlewareChain(), $routing), $log];
    }

    /** Catch a failure's message so several negatives can be asserted in ONE run. */
    private static function failureMessage(callable $fn): string
    {
        try {
            $fn();
        } catch (\Throwable $e) {
            return $e->getMessage();
        }
        return '';
    }

    // @verifies GEN-6-01
    public function testNamedDbRoutesTheStatement(): void
    {
        [$ctx, $log] = self::namedDbContext();
        $executeSQL = self::boundLeaves($ctx, 'sqlite')['executeSQL'];
        $read = static fn (?string $db): array => $executeSQL([
            'sql' => 'SELECT id, name FROM named_users ORDER BY id',
            'params' => [],
            'opts' => (object) ['db' => $db, 'parts' => null, 'guard' => null, 'cast' => null],
        ]);

        // NAMED ⇒ B served it. The rows are unforgeable: `named_users` exists in NO other registered db.
        self::assertSame(
            [['id' => 1, 'name' => 'Ada'], ['id' => 2, 'name' => 'Bob']],
            array_map(static fn ($r): array => (array) $r, $read('B')),
        );
        self::assertSame(['B'], $log->getArrayCopy());

        // NEGATIVE CONTROL — the name DROPPED (`null`, which is exactly the pre-#217 lowering) sends the
        // SAME statement to the DEFAULT connection, where the table does not exist. Measured, not
        // reasoned: this is the failure a cross-DB relation produced before the emitter lowered the name.
        // Both negatives are caught rather than declared, so all three outcomes are asserted in ONE run
        // (an `expectException` would end the test at the first of them).
        self::assertStringContainsString(
            'named_users',
            self::failureMessage(static fn () => $read(null)),
            'a dropped name must land on the DEFAULT connection, where the table does not exist',
        );
        self::assertSame(['B', 'A'], $log->getArrayCopy());

        // An UNREGISTERED name is LOUD, never a silent fall back to the default.
        self::assertStringContainsString(
            "no connection registered under name 'ghost'",
            self::failureMessage(static fn () => $read('ghost')),
        );
    }

    /**
     * A CROSS-DB RELATION through the production path: the parent page reads from the DEFAULT connection
     * and the batched child fetch names the TARGET model's database, so one relation's two statements land
     * on DIFFERENT servers. The emitter bakes that name into the child fetch's `db` control field; here the
     * leaf carries it to `connectionFor` and the ONE ConnectionRegistry resolves it. The tables are
     * DISJOINT, so a mis-routed half sees no table at all.
     */
    // @verifies GEN-6-01, REL-1, FR-037-02
    public function testNamedDbRoutesTheRelationChildFetch_sqlite(): void
    {
        [$ctx, $log] = self::namedDbContext();
        $handlers = self::boundLeaves($ctx, 'sqlite');
        $parentSql = 'SELECT id FROM only_in_a ORDER BY id';
        $childSql = 'SELECT id, name FROM named_users WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id';
        $run = fn (?string $db): array => self::relationThroughLeaves($handlers, $parentSql, $childSql, 'id', 'id', 'kids', $db);

        // NAMED ⇒ B served the child fetch; the nested row proves it (`named_users` is on NO other connection).
        $grouped = $run('B');
        self::assertSame(['Ada'], array_map(static fn (\stdClass $r) => $r->name, $grouped[0]->kids));
        // Parent read on the default connection, child fetch on the named one.
        self::assertSame(['A', 'B'], $log->getArrayCopy());

        // NEGATIVE CONTROL — the SAME relation with the child fetch's name DROPPED (`null`, exactly the
        // pre-#217 lowering) sends it to the DEFAULT connection, where `named_users` does not exist.
        self::assertStringContainsString('named_users', self::failureMessage(static fn () => $run(null)));

        // An UNREGISTERED name is LOUD, never a silent fall back to the parent's database.
        self::assertStringContainsString(
            "no connection registered under name 'ghost'",
            self::failureMessage(static fn () => $run('ghost')),
        );
    }

    /**
     * A named statement on a NON-ROUTED (single-connection) ctx has no registry to resolve the name
     * against, so it must be LOUD. Running it on that one connection anyway is the silent wrong-database
     * execution named-DB lowering exists to prevent — and a single-DB deployment is exactly where it
     * would go unnoticed.
     */
    // @verifies GEN-6-1
    public function testNamedDbOnANonRoutedContextIsLoud(): void
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
        $executeSQL = self::boundLeaves($pdo, 'sqlite')['executeSQL'];
        $ports = static fn (?string $db): array => [
            'sql' => 'SELECT id FROM t',
            'params' => [],
            'opts' => (object) ['db' => $db, 'parts' => null, 'guard' => null, 'cast' => null],
        ];
        // The DEFAULT connection is the single-connection case itself and still runs.
        self::assertSame([], $executeSQL($ports(null)));
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessageMatches("/a statement names connection 'analytics'/");
        $executeSQL($ports('analytics'));
    }

    /**
     * #217 R1 — INSIDE a transaction, a statement's named database must AGREE with the one the transaction
     * opened on, or be LOUD. The pin is resolved BEFORE routing (per-execution ownership depends on it),
     * so `intent->db` used to be dropped unread: a `db:"B"` statement inside a tx on the DEFAULT connection
     * ran on the DEFAULT one, silently, and an UNREGISTERED name never surfaced at all. A transaction is
     * ONE connection on ONE database, so the two cannot both be honored.
     *
     * The whole matrix is asserted, the NORMAL cases included: an unnamed in-body statement, and one naming
     * the tx's OWN database, must NOT become loud. The PHP leg; twins in TS / go / rust / python.
     */
    // @verifies GEN-6
    public function testInsideATransactionAStatementRunsOnItsOwnDatabase(): void
    {
        $open = static function (array $seed): PdoDriver {
            $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
            foreach ($seed as $sql) {
                $pdo->exec($sql);
            }
            return new PdoDriver($pdo);
        };
        $a = $open(['CREATE TABLE only_in_a (id INTEGER PRIMARY KEY)']);
        $b = $open([
            'CREATE TABLE named_users (id INTEGER PRIMARY KEY, name TEXT)',
            "INSERT INTO named_users VALUES (1,'Ada'),(2,'Bob')",
        ]);
        $log = new \ArrayObject();
        $routing = new RoutingConfig(
            (new ConnectionRegistryBuilder())->add(DEFAULT_CONNECTION, ReaderWriterPools::single(new RecordingPdoPool('A', $a, $log)))
                ->add('B', ReaderWriterPools::single(new RecordingPdoPool('B', $b, $log)))
                ->build(),
        );
        $read = static fn (RoutingExecutionContext $ctx, ?string $db): array =>
            self::boundLeaves($ctx, 'sqlite')['executeSQL']([
                'sql' => 'SELECT id, name FROM named_users ORDER BY id',
                'params' => [],
                'opts' => (object) ['db' => $db, 'parts' => null, 'guard' => null, 'cast' => null],
            ]);
        $failure = static function (callable $fn): string {
            try {
                $fn();
            } catch (\Throwable $e) {
                return $e->getMessage();
            }
            return '';
        };

        // A transaction on the DEFAULT connection. `routedTransaction` PINS it and the body's statements
        // resolve through the ambient tx ctx — the production covered-plane path.
        $defaultCtx = new RoutingExecutionContext($a, new MiddlewareChain(), $routing);
        routedTransaction($defaultCtx, function () use ($read, $defaultCtx, $failure): void {
            $tx = currentContext($defaultCtx);
            self::assertInstanceOf(RoutingExecutionContext::class, $tx);
            // A statement naming ANOTHER database runs on that one, outside the transaction.
            self::assertCount(2, $read($tx, 'B'));
            // An UNREGISTERED name is refused.
            self::assertStringContainsString(
                "under name 'ghost'",
                $failure(static fn () => $read($tx, 'ghost')),
            );
        }, null, 'sqlite');
        self::assertSame(['A:tx', 'A', 'B'], $log->getArrayCopy(), 'one checkout of the tx, and one of B for the statement outside it');

        // A transaction on "B": the statement naming "B" runs on the pin — the rows are unforgeable (`named_users` exists in
        // NO other registered db) — and one of the default database, named or not, on that, which has no such table.
        $bCtx = new RoutingExecutionContext($a, new MiddlewareChain(), $routing);
        routedTransaction($bCtx, function () use ($read, $bCtx, $failure): void {
            $tx = currentContext($bCtx);
            self::assertInstanceOf(RoutingExecutionContext::class, $tx);
            self::assertSame(
                [['id' => 1, 'name' => 'Ada'], ['id' => 2, 'name' => 'Bob']],
                array_map(static fn ($r): array => (array) $r, $read($tx, 'B')),
            );
            foreach ([null, 'default'] as $db) {
                self::assertStringContainsString('no such table', $failure(static fn () => $read($tx, $db)));
            }
        }, null, 'sqlite', 'B');
        self::assertSame(['A:tx', 'A', 'B', 'B:tx', 'B', 'A'], $log->getArrayCopy(), 'one checkout of the tx, and one of A for the statements outside it');
    }

    /**
     * #217 R2 — a NON-ROUTED (single-connection) ctx rejects a named statement IDENTICALLY inside a
     * transaction and outside it. The guard used to sit BEFORE the pin here and AFTER it on go/py/rust, so
     * "a named statement in a non-routed tx" threw in two languages and ran silently in three.
     */
    // @verifies GEN-6-1
    public function testNamedDbOnANonRoutedContextIsLoudInsideATransactionToo(): void
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
        $ctx = new ExecutionContext(new PdoDriver($pdo), new MiddlewareChain());
        $ports = static fn (?string $db): array => [
            'sql' => 'SELECT id FROM t',
            'params' => [],
            'opts' => (object) ['db' => $db, 'parts' => null, 'guard' => null, 'cast' => null],
        ];
        $failure = static function (callable $fn): string {
            try {
                $fn();
            } catch (\Throwable $e) {
                return $e->getMessage();
            }
            return '';
        };
        self::assertStringContainsString(
            "names connection 'analytics'",
            $failure(static fn () => self::boundLeaves($ctx, 'sqlite')['executeSQL']($ports('analytics'))),
            'outside a tx',
        );
        transaction($ctx, function () use ($ctx, $ports, $failure): void {
            $tx = currentContext($ctx);
            self::assertNotNull($tx);
            $handler = self::boundLeaves($tx, 'sqlite')['executeSQL'];
            self::assertStringContainsString(
                "names connection 'analytics'",
                $failure(static fn () => $handler($ports('analytics'))),
                'inside a tx (must match the outside outcome)',
            );
            // …and the ordinary unnamed statement still runs on the pin.
            self::assertSame([], $handler($ports(null)));
        }, null, 'sqlite');
    }

    /**
     * #217 (2nd remand) — the READ-ONLY / withWriter DERIVATION of a tx-scoped ctx must carry the
     * transaction's connection NAME.
     *
     * `withReadOnly()` keeps the PIN but used to drop the name, so a tx-scoped ctx derived through it
     * still resolved B's pinned connection while claiming to be on the default: a statement naming the
     * tx's OWN database got a FALSE LOUD, and one naming the DEFAULT ran on B — both halves of #217
     * reopened, on a path production reaches through {@see \LiteDbModel\Runtime\withWriter()}. php was
     * the only language that dropped it (go `exec_context.go:367,378`, python `exec_context.py:322`, rust
     * `exec_context.rs:510,529` all carry it; TS keeps the name in the ALS pin, which derivations cannot
     * touch). The R1 gates missed it because they used the ctx `routedTransaction` hands the body
     * DIRECTLY and never derived from it — so this pins the DERIVED ctx, in all five languages.
     */
    // @verifies GEN-6, RW-3
    public function testTheReadOnlyDerivationOfATxCtxKeepsTheConnectionName(): void
    {
        $open = static function (array $seed): PdoDriver {
            $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
            foreach ($seed as $sql) {
                $pdo->exec($sql);
            }
            return new PdoDriver($pdo);
        };
        $a = $open(['CREATE TABLE only_in_a (id INTEGER PRIMARY KEY)']);
        $b = $open([
            'CREATE TABLE named_users (id INTEGER PRIMARY KEY, name TEXT)',
            "INSERT INTO named_users VALUES (1,'Ada'),(2,'Bob')",
        ]);
        $log = new \ArrayObject();
        $routing = new RoutingConfig(
            (new ConnectionRegistryBuilder())->add(DEFAULT_CONNECTION, ReaderWriterPools::single(new RecordingPdoPool('A', $a, $log)))
                ->add('B', ReaderWriterPools::single(new RecordingPdoPool('B', $b, $log)))
                ->build(),
        );
        $read = static fn (ExecutionContext $ctx, ?string $db): array =>
            self::boundLeaves($ctx, 'sqlite')['executeSQL']([
                'sql' => 'SELECT id, name FROM named_users ORDER BY id',
                'params' => [],
                'opts' => (object) ['db' => $db, 'parts' => null, 'guard' => null, 'cast' => null],
            ]);
        $failure = static function (callable $fn): string {
            try {
                $fn();
            } catch (\Throwable $e) {
                return $e->getMessage();
            }
            return '';
        };

        $ctx = new RoutingExecutionContext($a, new MiddlewareChain(), $routing);
        routedTransaction($ctx, function () use ($ctx, $read, $failure): void {
            $tx = currentContext($ctx);
            self::assertInstanceOf(RoutingExecutionContext::class, $tx);
            self::assertSame('B', $tx->connectionName(), 'the tx ctx names the db it opened on');

            // The DERIVED read-only ctx keeps the pin AND the name.
            $ro = $tx->withReadOnly();
            self::assertInstanceOf(RoutingExecutionContext::class, $ro);
            self::assertTrue($ro->inTransaction(), 'the derivation keeps the pin');
            // The BEHAVIOUR first, because that is the defect. Driven through the SEAM, not the leaf: the
            // leaf resolves the AMBIENT ctx ({@see Leaves} `$active = currentContext($ctx) ?? $ctx`), so a
            // DERIVED ctx handed to it would be shadowed by the ambient tx ctx and prove nothing.
            $sql = 'SELECT id, name FROM named_users ORDER BY id';
            // NO FALSE LOUD: the tx's own database still runs, on the pinned connection.
            self::assertCount(2, execute($ro, $sql, [], new StatementIntent(false, 'B')),
                'the tx\'s own db must NOT be falsely rejected on the DERIVED ctx');
            self::assertCount(2, execute($ro, $sql, [], new StatementIntent(false, null)));
            // …and a DIFFERENT database is still LOUD (it used to RUN, on B's pinned conn).
            self::assertStringContainsString(
                "transaction opened on 'B'",
                $failure(static fn () => execute($ro, $sql, [], new StatementIntent(false, 'default'))),
                'a different db must still be rejected on the DERIVED ctx',
            );
            // …and the mechanism that makes both true.
            self::assertSame('B', $ro->connectionName(), 'the derivation must keep the NAME too');

            // The production entry: withWriter() derives exactly that read-only ctx as the ambient.
            withWriter(function () use ($tx, $read, $failure): void {
                $amb = currentContext($tx);
                self::assertInstanceOf(RoutingExecutionContext::class, $amb);
                self::assertSame('B', $amb->connectionName(), 'withWriter must not lose the name either');
                self::assertCount(2, $read($amb, 'B'));
                // One of the default database runs on that, which has no such table.
                self::assertStringContainsString('no such table', $failure(static fn () => $read($amb, 'default')));
            }, $tx);
        }, null, 'sqlite', 'B');
        // ONE checkout for the whole transaction, on B — `RecordingPdoPool::backingDriver()` records the
        // tx's own acquire and `acquire()` would record any per-statement one. So the derivation did not
        // turn an in-body statement into a second connection. That of A is the statement of the default database.
        self::assertSame(['B:tx', 'B', 'A'], $log->getArrayCopy(), 'the tx pins B and checks out of it ONCE for the whole tx');
    }

    /**
     * A write runs only inside an open transaction of the context it is bound to: outside one it fails before any SQL is
     * issued, whatever it returns.
     */
    // @verifies TX-9-01, RW-3, FR-008-03
    public function testAWriteRequiresATransactionOfItsOwnContext_sqlite(): void
    {
        $open = static function (): \PDO {
            $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
            $pdo->exec('CREATE TABLE t (id INTEGER)');
            return $pdo;
        };
        [$pdo, $other] = [$open(), $open()];
        $count = static fn (): int => (int) $pdo->query('SELECT count(*) FROM t')->fetchColumn();
        foreach ([[false, ''], [true, ' RETURNING id']] as [$returning, $tail]) {
            $ports = [
                'sql' => 'INSERT INTO t (id) VALUES (1)' . $tail,
                'params' => [],
                ...($returning ? ['keys' => null] : []),
            ];
            $write = static fn (): mixed => self::boundLeaves($pdo, 'sqlite')[$returning ? 'writeReturningSQL' : 'writeSQL']($ports);
            $refused = static function (callable $fn): ?string {
                try {
                    $fn();
                } catch (WriteOutsideTransactionError | WriteInReadOnlyContextError $e) {
                    return $e::class;
                }
                return null;
            };
            self::assertSame(WriteOutsideTransactionError::class, $refused($write));
            self::assertSame(WriteOutsideTransactionError::class, $refused(static fn (): mixed => transaction(Context::of($other), $write, null, 'sqlite')));
            self::assertSame(WriteInReadOnlyContextError::class, $refused(static fn (): mixed => withWriter($write, Context::of($pdo))));
            self::assertSame(0, $count());

            // The caller's own transaction on its `\PDO` is one.
            $pdo->beginTransaction();
            $write();
            $pdo->rollBack();
            self::assertSame(0, $count());
        }
    }
}

/**
 * A {@see PdoPool} that records its label on every acquire and delegates to ONE real {@see PdoDriver},
 * so a test can assert WHICH pool (reader vs writer) `resolvePool` selected for a leaf's statement while
 * the SQL really runs. The go/rust/TS/python legs use the same recording-pool instrument.
 */
final class RecordingPdoPool implements PdoPool
{
    public function __construct(
        private readonly string $label,
        private readonly PdoDriver $backing,
        private readonly \ArrayObject $log,
    ) {
    }

    public function acquire(): Connection
    {
        $this->log[] = $this->label;
        return $this->backing->connection();
    }

    public function release(Connection $conn, bool $destroy = false): void
    {
    }

    public function close(): void
    {
    }

    public function driver(): string
    {
        return 'sqlite';
    }

    public function backingDriver(): PdoDriver
    {
        // A TRANSACTION takes its owned connection from the pool's backing driver (the production call
        // `routedTransaction` makes to pin the writer), so recording it is how a test observes WHICH
        // pool a covered transaction opened on.
        $this->log[] = $this->label . ':tx';
        return $this->backing;
    }
}
