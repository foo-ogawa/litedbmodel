<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Connection;
use LiteDbModel\Runtime\ConnectionRegistry;
use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\ExecutionContext;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\MiddlewareChain;
use LiteDbModel\Runtime\PdoDriver;
use LiteDbModel\Runtime\PdoPool;
use LiteDbModel\Runtime\ReaderWriterPools;
use LiteDbModel\Runtime\RoutingConfig;
use LiteDbModel\Runtime\RoutingExecutionContext;
use LiteDbModel\Runtime\Rt;
use LiteDbModel\Runtime\StatementIntent;
use LiteDbModel\Runtime\WriteOutsideTransactionError;
use LiteDbModel\Runtime\WriterStickyClock;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\currentContext;
use function LiteDbModel\Runtime\execute;
use function LiteDbModel\Runtime\routedTransaction;
use function LiteDbModel\Runtime\transaction;
use function LiteDbModel\Runtime\registerMiddleware;
use function LiteDbModel\Runtime\withMiddlewareScope;
use function LiteDbModel\Runtime\withWriter;

/**
 * Which connection a statement of a generated module runs on: the writer or the reader, the transaction's, or the
 * database its model names.
 *
 * The conformance and live-DB setups have one pool and one database, where each of these answers is the same one, so
 * the pools and the databases are split here.
 */
final class StatementConnectionTest extends TestCase
{
    private const READ = 'SELECT id FROM users';
    private const WRITE = 'INSERT INTO users (name) VALUES (?)';

    private static function memory(string ...$script): PdoDriver
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        foreach ($script as $sql) {
            $pdo->exec($sql);
        }
        return new PdoDriver($pdo);
    }

    /** @return array{0: RoutingExecutionContext, 1: \ArrayObject<int, string>} a context whose reader and writer the log tells apart */
    private static function split(WriterStickyClock $sticky): array
    {
        $driver = self::memory('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
        $log = new \ArrayObject();
        $pools = new ReaderWriterPools(new RecordingPdoPool('reader', $driver, $log), new RecordingPdoPool('writer', $driver, $log));
        $routing = new RoutingConfig(ConnectionRegistry::fromDefault($pools)->build(), $sticky);
        return [new RoutingExecutionContext($driver, Context::ambientChain(), $routing), $log];
    }

    private static function failure(callable $fn): \Throwable
    {
        try {
            $fn();
        } catch (\Throwable $e) {
            return $e;
        }
        self::fail('no failure');
    }

    /** #207 — a statement's intent picks the pool, not whether it gives rows. */
    public function testAWriteThatReturnsRowsGoesToTheWriter(): void
    {
        [$ctx, $log] = self::split(new WriterStickyClock(useWriterAfterTransaction: false));
        $returning = static fn (): array => Rt::query(self::WRITE . ' RETURNING id', ['A'], ['id'], write: true);
        $summary = static fn (): array => (array) Rt::exec(self::WRITE, ['B']);
        Leaves::withTransport($ctx, 'sqlite', static function () use ($ctx, $log, $returning, $summary): void {
            Rt::query(self::READ, [], ['id']);
            self::assertSame(['reader'], $log->getArrayCopy());
            foreach ([$returning, $summary] as $write) {
                self::assertInstanceOf(WriteOutsideTransactionError::class, self::failure($write));
            }
            self::assertNotContains('writer', $log->getArrayCopy());
            $log->exchangeArray([]);
            $results = routedTransaction($ctx, static fn (): array => [$returning(), $summary()], null, 'sqlite');
            self::assertSame([[[1]], ['changes' => 1, 'lastInsertRowid' => 2]], $results);
            self::assertSame(['writer:tx', 'writer'], array_values(array_unique($log->getArrayCopy())));
        });
    }

    /**
     * #215 — a transaction is one connection, the WRITER's; its control statements go through the middleware, and its
     * COMMIT arms writer-sticky.
     */
    public function testATransactionOpensOnTheWriterAndIsSeamVisible(): void
    {
        $clock = 1000000.0;
        [$ctx, $log] = self::split(new WriterStickyClock(
            useWriterAfterTransaction: true,
            writerStickyDuration: 5000,
            now: static function () use (&$clock): float { return $clock; },
        ));
        $seen = [];
        $read = static fn (): array => Rt::query(self::READ, [], ['id']);
        $body = static function () use ($ctx, $read, &$seen, &$clock): void {
            registerMiddleware(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$seen) {
                $seen[] = $sql;
                return $next($sql, $params);
            }]));
            $read();
            routedTransaction($ctx, static function () use ($read): void {
                $read();
                Rt::exec(self::WRITE, ['A']);
            }, null, 'sqlite');
            $clock += 100.0;
            $read();
        };
        withMiddlewareScope(static fn () => Leaves::withTransport($ctx, 'sqlite', $body));
        self::assertSame(['reader', 'writer:tx', 'writer', 'writer'], $log->getArrayCopy());
        self::assertSame([self::READ, 'BEGIN', self::READ, self::WRITE, 'COMMIT', self::READ], $seen);
    }

    // ── #217 the named database ──────────────────────────────────────────────

    private const IN_A = 'SELECT v FROM only_in_a';
    private const IN_B = 'SELECT v FROM only_in_b ORDER BY v';

    /**
     * Two databases, `default` (A) and `B`. Each has a table the other lacks, so a statement on the wrong one sees no
     * table at all.
     *
     * @return array{0: RoutingExecutionContext, 1: \ArrayObject<int, string>}
     */
    private static function named(): array
    {
        $log = new \ArrayObject();
        $a = self::memory('CREATE TABLE only_in_a (v TEXT)', "INSERT INTO only_in_a VALUES ('a')");
        $b = self::memory('CREATE TABLE only_in_b (v TEXT)', "INSERT INTO only_in_b VALUES ('Ada'), ('Bob')");
        $registry = ConnectionRegistry::fromDefault(ReaderWriterPools::single(new RecordingPdoPool('A', $a, $log)))
            ->add('B', ReaderWriterPools::single(new RecordingPdoPool('B', $b, $log)))
            ->build();
        $routing = new RoutingConfig($registry, new WriterStickyClock(useWriterAfterTransaction: false));
        return [new RoutingExecutionContext($a, new MiddlewareChain(), $routing), $log];
    }

    /** @return list<string> */
    private static function read(ExecutionContext $ctx, string $sql, ?string $db): array
    {
        return array_column(Leaves::withTransport($ctx, 'sqlite', static fn (): array => Rt::query($sql, [], ['v'], db: $db)), 0);
    }

    private static function assertLoud(string $message, callable $fn): void
    {
        self::assertStringContainsString($message, self::failure($fn)->getMessage());
    }

    public function testANamedDatabaseServesTheStatement(): void
    {
        [$ctx, $log] = self::named();
        self::assertSame(['Ada', 'Bob'], self::read($ctx, self::IN_B, 'B'));
        self::assertSame(['a'], self::read($ctx, self::IN_A, null));
        self::assertSame(['B', 'A'], $log->getArrayCopy());
        self::assertLoud('only_in_b', static fn () => self::read($ctx, self::IN_B, null));
        self::assertLoud("no connection registered under name 'ghost'", static fn () => self::read($ctx, self::IN_B, 'ghost'));
    }

    /**
     * A transaction is ONE connection on ONE database: a statement that names another is LOUD, and one that names none,
     * or the transaction's own, runs.
     */
    public function testANamedDatabaseInsideATransactionMustAgree(): void
    {
        [$ctx, $log] = self::named();
        routedTransaction($ctx, static function () use ($ctx): void {
            $tx = currentContext($ctx);
            self::assertInstanceOf(RoutingExecutionContext::class, $tx);
            self::assertSame(['a'], self::read($tx, self::IN_A, null));
            self::assertLoud("transaction opened on 'default'", static fn () => self::read($tx, self::IN_B, 'B'));
            self::assertLoud("names connection 'ghost'", static fn () => self::read($tx, self::IN_B, 'ghost'));
        }, null, 'sqlite');
        self::assertSame(['A:tx', 'A'], $log->getArrayCopy());

        routedTransaction($ctx, static function () use ($ctx): void {
            $tx = currentContext($ctx);
            self::assertInstanceOf(RoutingExecutionContext::class, $tx);
            self::assertSame(['Ada', 'Bob'], self::read($tx, self::IN_B, 'B'));
            self::assertSame(['Ada', 'Bob'], self::read($tx, self::IN_B, null));
            self::assertLoud("transaction opened on 'B'", static fn () => self::read($tx, self::IN_A, 'default'));
        }, null, 'sqlite', 'B');
        self::assertSame(['A:tx', 'A', 'B:tx', 'B'], $log->getArrayCopy(), 'one connection per transaction, each on its own database');
    }

    /** A context over one driver has nothing to resolve a name against, inside a transaction and outside it. */
    public function testANameWithoutARegistryIsLoud(): void
    {
        $ctx = new ExecutionContext(self::memory('CREATE TABLE t (v TEXT)'), new MiddlewareChain());
        $check = static function (?ExecutionContext $c): void {
            self::assertNotNull($c);
            self::assertLoud("names connection 'analytics'", static fn () => self::read($c, 'SELECT v FROM t', 'analytics'));
            self::assertSame([], self::read($c, 'SELECT v FROM t', null));
        };
        $check($ctx);
        transaction($ctx, static fn () => $check(currentContext($ctx)), null, 'sqlite');
    }

    /** The contexts derived from a transaction's keep the name of its database along with its connection. */
    public function testTheContextsOfATransactionKeepTheNameOfItsDatabase(): void
    {
        [$ctx, $log] = self::named();
        routedTransaction($ctx, static function () use ($ctx): void {
            $tx = currentContext($ctx);
            self::assertInstanceOf(RoutingExecutionContext::class, $tx);
            $readOnly = $tx->withReadOnly();
            self::assertInstanceOf(RoutingExecutionContext::class, $readOnly);
            self::assertTrue($readOnly->inTransaction());
            self::assertSame(['B', 'B'], [$tx->connectionName(), $readOnly->connectionName()]);
            foreach (['B', null] as $db) {
                self::assertCount(2, execute($readOnly, self::IN_B, [], new StatementIntent(false, $db)));
            }
            self::assertLoud("transaction opened on 'B'", static fn () => execute($readOnly, self::IN_A, [], new StatementIntent(false, 'default')));

            withWriter(static function () use ($tx): void {
                $writer = currentContext($tx);
                self::assertInstanceOf(RoutingExecutionContext::class, $writer);
                self::assertSame('B', $writer->connectionName());
                self::assertSame(['Ada', 'Bob'], self::read($writer, self::IN_B, 'B'));
                self::assertLoud("transaction opened on 'B'", static fn () => self::read($writer, self::IN_A, 'default'));
            }, $tx);
        }, null, 'sqlite', 'B');
        self::assertSame(['B:tx', 'B'], $log->getArrayCopy());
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
