<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\ConnectionConfig;
use LiteDbModel\Runtime\ConnectionRegistry;
use LiteDbModel\Runtime\ConnectionRegistryBuilder;
use LiteDbModel\Runtime\PdoPool;
use LiteDbModel\Runtime\PdoPoolFactory;
use LiteDbModel\Runtime\PdoDriver;
use LiteDbModel\Runtime\ReaderWriterPools;
use LiteDbModel\Runtime\RoutingConfig;
use LiteDbModel\Runtime\StatementIntent;
use LiteDbModel\Runtime\Connection;
use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\PlainPdoPool;
use LiteDbModel\Runtime\Middleware;
use LiteDbModel\Runtime\RunInfo;
use LiteDbModel\Runtime\SqlFailure;
use LiteDbModel\Runtime\SqlOutsideScopeError;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\execute;
use function LiteDbModel\Runtime\inWriterScope;
use function LiteDbModel\Runtime\rawExecute;
use function LiteDbModel\Runtime\routedTransaction;
use function LiteDbModel\Runtime\routingContext;
use function LiteDbModel\Runtime\run;
use function LiteDbModel\Runtime\resolveConnectionConfig;
use const LiteDbModel\Runtime\DEFAULT_CONNECTION;

/**
 * Phase C (#91, PHP) — PURE-UNIT tests for the connection routing + config contract (no DB). These
 * pin the parts of the TS contract that are dialect-neutral and connectionless: the C3 config defaults,
 * the per-dialect session-statement mapping (+ reset), the C2 registry loud-fail, the C1 resolvePool
 * priority order and the withWriter scope marker. The LIVE proofs
 * (real PG/MySQL, mutation RED→GREEN) are in {@see ConnectionRoutingLiveTest}.
 */
final class ConnectionRoutingTest extends TestCase
{
    // ── C3 config defaults (mirror the TS resolveConnectionConfig defaults) ──────

    // @verifies CONF-1, CONF-8
    public function testResolveConnectionConfigDefaults(): void
    {
        $r = resolveConnectionConfig();
        $this->assertSame('postgres', $r->driver);
        $this->assertSame(0, $r->queryTimeout);
        $this->assertFalse($r->keepAlive);
        $this->assertSame(10000, $r->keepAliveInitialDelayMillis);
        $this->assertSame(0, $r->minPool);
        $this->assertSame(10, $r->maxPool);
        $this->assertSame(30000, $r->connectTimeoutMillis);
        $this->assertSame(10000, $r->idleTimeoutMillis);
        $this->assertNull($r->searchPath);
        $this->assertNull($r->charset);
    }

    // @verifies CONF-8
    public function testResolveConnectionConfigCarriesOverrides(): void
    {
        $r = resolveConnectionConfig(new ConnectionConfig(
            driver: 'mysql',
            queryTimeout: 250,
            keepAlive: true,
            maxPool: 3,
            connectTimeoutMillis: 1500,
            idleTimeoutMillis: 250,
            searchPath: 'app,public',
            charset: 'utf8mb4',
        ));
        $this->assertSame('mysql', $r->driver);
        $this->assertSame(250, $r->queryTimeout);
        $this->assertTrue($r->keepAlive);
        $this->assertSame(3, $r->maxPool);
        $this->assertSame(1500, $r->connectTimeoutMillis);
        $this->assertSame(250, $r->idleTimeoutMillis);
        $this->assertSame('app,public', $r->searchPath);
        $this->assertSame('utf8mb4', $r->charset);
    }

    /**
     * connectTimeoutMillis bounds opening a PG connection: against a server that completes the TCP
     * handshake and never answers (a listening socket that is never accepted — the kernel still queues
     * the connection), the factory fails after the bound rounded UP to whole seconds (300 ms ⇒ 1 s),
     * instead of pdo_pgsql's own 30 s.
     */
    // @verifies CONF-8, FR-041-06
    public function testConnectTimeoutBoundsAStalledServer_postgres(): void
    {
        $server = stream_socket_server('tcp://127.0.0.1:0');
        $this->assertNotFalse($server);
        $address = (string) stream_socket_get_name($server, false);
        $port = (int) substr($address, (int) strrpos($address, ':') + 1);
        $config = resolveConnectionConfig(new ConnectionConfig(
            driver: 'postgres',
            host: '127.0.0.1',
            port: $port,
            database: 'x',
            user: 'u',
            password: 'p',
            connectTimeoutMillis: 300,
        ));
        $start = microtime(true);
        try {
            (new PdoPoolFactory())->build($config, 'reader')['pool']->backingDriver()->pdo();
            $this->fail('the factory connected to a server that never answers');
        } catch (\PDOException $e) {
            $elapsed = microtime(true) - $start;
            // libpq waits in whole milliseconds, so the 1 s it is given can end a fraction of one early
            $this->assertGreaterThanOrEqual(0.3, $elapsed, 'the bound is never shorter than configured');
            $this->assertLessThan(2.5, $elapsed, "connect gave up after {$elapsed}s, want ~1s: {$e->getMessage()}");
        } finally {
            fclose($server);
        }
    }

    /**
     * connectTimeoutMillis bounds opening a MySQL connection at its TCP connect, which is all `\PDO` can bound
     * there: against a listener whose accept queue is full (the kernel drops the SYNs), the factory fails after
     * the bound rounded UP to whole seconds (300 ms ⇒ 1 s), instead of after `default_socket_timeout`.
     */
    // @verifies FR-041-06
    public function testConnectTimeoutBoundsAnUnansweredConnect_mysql(): void
    {
        $server = stream_socket_server(
            'tcp://127.0.0.1:0',
            $errno,
            $errstr,
            STREAM_SERVER_BIND | STREAM_SERVER_LISTEN,
            stream_context_create(['socket' => ['backlog' => 1]]),
        );
        $this->assertNotFalse($server, $errstr);
        $address = (string) stream_socket_get_name($server, false);
        $port = (int) substr($address, (int) strrpos($address, ':') + 1);
        $queued = [];
        for ($i = 0; $i < 8; $i++) {
            $queued[] = @stream_socket_client("tcp://127.0.0.1:{$port}", $errno, $errstr, 0.2, STREAM_CLIENT_CONNECT | STREAM_CLIENT_ASYNC_CONNECT);
        }
        $config = resolveConnectionConfig(new ConnectionConfig(
            driver: 'mysql',
            host: '127.0.0.1',
            port: $port,
            database: 'x',
            user: 'u',
            password: 'p',
            connectTimeoutMillis: 300,
        ));
        try {
            // The queue is full: without this, a connect that got through would wait for the handshake with no bound.
            $this->assertFalse(@stream_socket_client("tcp://127.0.0.1:{$port}", $errno, $errstr, 0.2));
            $start = microtime(true);
            try {
                (new PdoPoolFactory())->build($config, 'reader')['pool']->backingDriver()->pdo();
                $this->fail('the factory connected to a server that never answers');
            } catch (\PDOException $e) {
                $elapsed = microtime(true) - $start;
                $this->assertGreaterThanOrEqual(0.3, $elapsed, 'the bound is never shorter than configured');
                $this->assertLessThan(2.5, $elapsed, "connect gave up after {$elapsed}s, want ~1s: {$e->getMessage()}");
            }
        } finally {
            foreach ($queued as $q) {
                if (is_resource($q)) {
                    fclose($q);
                }
            }
            fclose($server);
        }
    }

    /**
     * connectTimeoutMillis = 0 is no limit for PG: `ATTR_TIMEOUT = 0` reaches libpq as
     * `connect_timeout=0`, which waits indefinitely. The connect runs in a child process (it does not
     * return on its own) against a server that never answers; two seconds later — past the smallest
     * bound `ATTR_TIMEOUT` can express (1 s) — it is still connecting.
     */
    // @verifies CONF-8
    public function testConnectTimeoutZeroIsNoLimitForPg(): void
    {
        $server = stream_socket_server('tcp://127.0.0.1:0');
        $this->assertNotFalse($server);
        $address = (string) stream_socket_get_name($server, false);
        $port = (int) substr($address, (int) strrpos($address, ':') + 1);
        $code = sprintf(
            'require %s; (new \\LiteDbModel\\Runtime\\PdoPoolFactory())->build(\\LiteDbModel\\Runtime\\resolveConnectionConfig('
            . 'new \\LiteDbModel\\Runtime\\ConnectionConfig(driver: "postgres", host: "127.0.0.1", port: %d, database: "x",'
            . ' user: "u", password: "p", connectTimeoutMillis: 0)), "reader")["pool"]->backingDriver()->pdo();',
            var_export(dirname(__DIR__) . '/vendor/autoload.php', true),
            $port,
        );
        $child = proc_open([PHP_BINARY, '-r', $code], [1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes);
        $this->assertIsResource($child);
        try {
            usleep(2_000_000);
            $status = proc_get_status($child);
            if (!$status['running']) {
                $this->fail("connectTimeoutMillis=0: the connect ended within 2 s (exit {$status['exitcode']}): "
                    . stream_get_contents($pipes[1]) . stream_get_contents($pipes[2]));
            }
            $this->addToAssertionCount(1);
        } finally {
            fclose($server);
            proc_terminate($child, 9); // SIGKILL: libpq's connect does not end on SIGTERM
            proc_close($child);
        }
    }

    /**
     * connectTimeoutMillis = 0 is no limit for MySQL too. pdo_mysql bounds a TCP connect that has no
     * ATTR_TIMEOUT by php.ini `default_socket_timeout`; the factory lifts it for the construction only.
     * The connect runs in a child process started with `default_socket_timeout=1` against a listener
     * whose accept queue is full (the kernel drops the SYNs, so the TCP connect itself waits): two
     * seconds later it is still connecting. When it would end after that is up to the kernel, which sends the SYN
     * again at times of its own, so the child is ended there.
     */
    // @verifies CONF-8
    public function testConnectTimeoutZeroIsNoLimitForMysql(): void
    {
        [$server, $port] = self::listener(['backlog' => 1]);
        $queued = [];
        for ($i = 0; $i < 8; $i++) {
            $queued[] = @stream_socket_client("tcp://127.0.0.1:{$port}", $errno, $errstr, 0.2, STREAM_CLIENT_CONNECT | STREAM_CLIENT_ASYNC_CONNECT);
        }
        [$child, $pipes] = self::connectingToMysql($port);
        try {
            usleep(2_000_000);
            $status = proc_get_status($child);
            if (!$status['running']) {
                $this->fail("connectTimeoutMillis=0: the MySQL connect ended within 2 s (exit {$status['exitcode']}): "
                    . stream_get_contents($pipes[1]) . stream_get_contents($pipes[2]));
            }
            $this->addToAssertionCount(1);
        } finally {
            fclose($server);
            proc_terminate($child, 9);
            proc_close($child);
        }
    }

    /** `default_socket_timeout`, which a connect to MySQL with no limit lifts, is as it was once the connect has failed. */
    // @verifies CONF-8
    public function testConnectTimeoutZeroPutsTheSocketTimeoutBack(): void
    {
        [$server, $port] = self::listener();
        [$child, $pipes] = self::connectingToMysql($port);
        try {
            // The server closes the connection it has taken: the client reads the end of it where the greeting would be.
            $taken = stream_socket_accept($server, 30);
            $this->assertIsResource($taken);
            fclose($taken);
            $out = stream_get_contents($pipes[1]) . stream_get_contents($pipes[2]);
            $this->assertStringContainsString('connect failed:', $out);
            $this->assertStringContainsString("default_socket_timeout=1\n", $out);
        } finally {
            fclose($server);
            proc_terminate($child, 9);
            proc_close($child);
        }
    }

    /**
     * @param array<string, mixed> $options of the socket
     * @return array{resource, int} a listener, and its port
     */
    private static function listener(array $options = []): array
    {
        $server = stream_socket_server('tcp://127.0.0.1:0', $errno, $errstr, STREAM_SERVER_BIND | STREAM_SERVER_LISTEN, stream_context_create(['socket' => $options]));
        self::assertNotFalse($server, $errstr);
        $address = (string) stream_socket_get_name($server, false);
        return [$server, (int) substr($address, (int) strrpos($address, ':') + 1)];
    }

    /** @return array{resource, array<int, resource>} a process that connects to MySQL on `$port` with no limit, and its output */
    private static function connectingToMysql(int $port): array
    {
        $code = sprintf(
            'require %s; try { (new \LiteDbModel\Runtime\PdoPoolFactory())->build(\LiteDbModel\Runtime\resolveConnectionConfig('
            . 'new \LiteDbModel\Runtime\ConnectionConfig(driver: "mysql", host: "127.0.0.1", port: %d, database: "x",'
            . ' user: "u", password: "p", connectTimeoutMillis: 0)), "reader")["pool"]->backingDriver()->pdo(); } catch (\PDOException $e) {'
            . ' echo "connect failed: ", $e->getMessage(), "\n"; } echo "default_socket_timeout=", ini_get("default_socket_timeout"), "\n";',
            var_export(dirname(__DIR__) . '/vendor/autoload.php', true),
            $port,
        );
        $child = proc_open([PHP_BINARY, '-d', 'default_socket_timeout=1', '-r', $code], [1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes);
        self::assertIsResource($child);
        return [$child, $pipes];
    }

    // ── C2 registry loud-fail on an unknown name (never a silent default) ────────

    // @verifies GEN-6-1
    public function testRegistryUnknownNameIsLoud(): void
    {
        $pool = new FakePool('p');
        $registry = new ConnectionRegistry([DEFAULT_CONNECTION => ReaderWriterPools::single($pool)]);
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessageMatches("/no connection registered under name 'ghost'/");
        $registry->pairFor('ghost');
    }

    // @verifies CONF-1
    public function testRegistryBuilderRequiresAtLeastDefault(): void
    {
        $this->expectException(\RuntimeException::class);
        (new ConnectionRegistryBuilder())->build();
    }

    // @verifies MDB-1
    public function testRegistryNames(): void
    {
        $a = new FakePool('A');
        $b = new FakePool('B');
        $registry = new ConnectionRegistry([
            'default' => ReaderWriterPools::single($a),
            'B' => ReaderWriterPools::single($b),
        ]);
        $this->assertSame(['default', 'B'], $registry->names());
    }

    // ── C1 resolvePool priority order (mirror the TS resolvePool) ────────────────

    // @verifies RW-1-01
    public function testResolvePoolReadGoesToReaderWriteToWriter(): void
    {
        $reader = new FakePool('reader');
        $writer = new FakePool('writer');
        $routing = new RoutingConfig(
            (new ConnectionRegistryBuilder())->add(DEFAULT_CONNECTION, new ReaderWriterPools($reader, $writer))->build(),
        );
        $this->assertSame($reader, scopedUnitResolvePool(new StatementIntent(write: false), $routing));
        $this->assertSame($writer, scopedUnitResolvePool(new StatementIntent(write: true), $routing));
    }

    // @verifies GEN-6-01
    public function testResolvePoolNamedDbSelectsThePair(): void
    {
        $aReader = new FakePool('A-reader');
        $bReader = new FakePool('B-reader');
        $routing = new RoutingConfig(
            new ConnectionRegistry([
                'default' => ReaderWriterPools::single($aReader),
                'B' => ReaderWriterPools::single($bReader),
            ]),
        );
        $this->assertSame($aReader, scopedUnitResolvePool(new StatementIntent(write: false), $routing));
        $this->assertSame($bReader, scopedUnitResolvePool(new StatementIntent(write: false, db: 'B'), $routing));
        // An unknown db is loud even through resolvePool.
        $this->expectException(\RuntimeException::class);
        scopedUnitResolvePool(new StatementIntent(write: false, db: 'ghost'), $routing);
    }

    // ── C1 withWriter scope marker (routing half) ────────────────────────────────

    // @verifies RW-3
    public function testWithWriterScopeDivertsReadsToWriter(): void
    {
        $reader = new FakePool('reader');
        $writer = new FakePool('writer');
        $routing = new RoutingConfig(
            (new ConnectionRegistryBuilder())->add(DEFAULT_CONNECTION, new ReaderWriterPools($reader, $writer))->build(),
        );
        $this->assertFalse(inWriterScope());
        // Outside the scope ⇒ reader.
        $this->assertSame($reader, scopedUnitResolvePool(new StatementIntent(write: false), $routing));
        // Inside withWriter ⇒ writer, and the scope marker is active.
        $inside = scopedUnitWithWriter(function () use ($routing, $writer) {
            $this->assertTrue(inWriterScope());
            return scopedUnitResolvePool(new StatementIntent(write: false), $routing);
        });
        $this->assertSame($writer, $inside);
        // The scope is restored on exit ⇒ reader again.
        $this->assertFalse(inWriterScope());
        $this->assertSame($reader, scopedUnitResolvePool(new StatementIntent(write: false), $routing));
    }

    // @verifies RW-3, MDB-1
    public function testWithWriterOfOneDatabaseLeavesTheReadsOfAnotherOnItsReader(): void
    {
        $aReader = new FakePool('A-reader');
        $aWriter = new FakePool('A-writer');
        $bReader = new FakePool('B-reader');
        $bWriter = new FakePool('B-writer');
        $routing = new RoutingConfig(new ConnectionRegistry([
            'default' => new ReaderWriterPools($aReader, $aWriter),
            'B' => new ReaderWriterPools($bReader, $bWriter),
        ]));
        $reads = static fn (): array => [
            \LiteDbModel\Runtime\resolvePool(new StatementIntent(write: false), $routing),
            \LiteDbModel\Runtime\resolvePool(new StatementIntent(write: false, db: 'B'), $routing),
        ];
        // No db: the default database only.
        $this->assertSame([$aWriter, $bReader], \LiteDbModel\Runtime\withMiddlewareScope(static fn () => \LiteDbModel\Runtime\withWriter($reads)));
        $this->assertSame([$aReader, $bWriter], \LiteDbModel\Runtime\withMiddlewareScope(static fn () => \LiteDbModel\Runtime\withWriter($reads, null, 'B')));
    }

    // ── The request scope's connections (Leaves::withTransport) ─────────────────

    /** @return array{0: CountingPool, 1: CountingPool, 2: \LiteDbModel\Runtime\RoutingExecutionContext} */
    private function scopedRouting(): array
    {
        $make = static function (string $label): CountingPool {
            $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
            $pdo->exec('CREATE TABLE t (v TEXT)');
            $pdo->exec("INSERT INTO t VALUES ('$label')");
            return new CountingPool(new PlainPdoPool(new PdoDriver($pdo), 'sqlite'));
        };
        $reader = $make('reader');
        $writer = $make('writer');
        $routing = new RoutingConfig(
            (new ConnectionRegistryBuilder())->add(DEFAULT_CONNECTION, new ReaderWriterPools($reader, $writer))->build(),
        );
        return [$reader, $writer, routingContext($routing)];
    }

    // @verifies REQ-2-01, REQ-4, FR-005-01
    public function testScopeRunsEveryStatementOfAPoolOnOneConnectionAndReturnsItAtTheEnd_sqlite(): void
    {
        [$reader, $writer, $ctx] = $this->scopedRouting();
        $read = static fn (): string => execute($ctx, 'SELECT v FROM t', [], StatementIntent::read())[0]->v;

        Leaves::withTransport($ctx, 'sqlite', function () use ($reader, $writer, $ctx, $read): void {
            $this->assertSame('reader', $read());
            $this->assertSame('reader', $read());
            $this->assertSame('reader', $read());
            // Nested scope: joins the open one and returns nothing when it ends.
            Leaves::withTransport($ctx, 'sqlite', static fn () => null);
            $this->assertSame([1, 0], [$reader->acquired, $reader->released]);
            $this->assertSame([0, 0], [$writer->acquired, $writer->released]); // an unused pool holds nothing
        });
        $this->assertSame([1, 1], [$reader->acquired, $reader->released]);
    }

    // @verifies REQ-2-01, REQ-4
    public function testAMiddlewareRunInsideAMiddlewareRunUsesTheOuterRequestsConnectionGivenBackAtTheOuterEndOnly(): void
    {
        [$reader, $writer, $ctx] = $this->scopedRouting();
        $read = static fn (): string => execute($ctx, 'SELECT v FROM t', [], StatementIntent::read())[0]->v;
        $atTheInnerEnd = [];

        $served = Middleware::run(function () use ($reader, $read, &$atTheInnerEnd): array {
            $served = [$read()];
            $served[] = Middleware::run(static fn (): string => $read());
            $atTheInnerEnd = [$reader->acquired, $reader->released];
            $served[] = $read();
            return $served;
        });
        $this->assertSame(['reader', 'reader', 'reader'], $served);
        // The inner request ran on the connection the outer one took, and its end gave none back.
        $this->assertSame([1, 0], $atTheInnerEnd);
        $this->assertSame([1, 1], [$reader->acquired, $reader->released]);
        $this->assertSame([0, 0], [$writer->acquired, $writer->released]);
    }

    // @verifies REQ-3, REQ-2-01, RW-2-01, FR-005-01, FR-018-01
    public function testScopeKeepsTheWriterAfterATransactionAndReturnsItAtTheEnd_sqlite(): void
    {
        [$reader, $writer, $ctx] = $this->scopedRouting();
        $read = static fn (): string => execute($ctx, 'SELECT v FROM t', [], StatementIntent::read())[0]->v;

        Leaves::withTransport($ctx, 'sqlite', function () use ($reader, $writer, $ctx, $read): void {
            $this->assertSame('reader', $read());
            routedTransaction($ctx, static function () use ($ctx): void {
                run($ctx, "INSERT INTO t VALUES ('x')", [], StatementIntent::write());
            }, null, 'sqlite');
            // Written once ⇒ the database stays on its writer to the end of the scope.
            $this->assertSame('writer', $read());
            routedTransaction($ctx, static fn () => null, null, 'sqlite');
            $this->assertSame('writer', $read());
            $this->assertSame([1, 0], [$reader->acquired, $reader->released]);
            $this->assertSame([1, 0], [$writer->acquired, $writer->released]); // two transactions, one connection
        });
        $this->assertSame([1, 1], [$reader->acquired, $reader->released]);
        $this->assertSame([1, 1], [$writer->acquired, $writer->released]);
    }

    // @verifies TX-9-1, FR-008-05, FR-008-06
    public function testAReadAfterARawWriteOutsideATransactionGoesToTheWriter_sqlite(): void
    {
        [, , $ctx] = $this->scopedRouting();
        // Each database holds one row that names it.
        $values = static fn (): array => array_map(
            static fn (\stdClass $row): string => $row->v,
            rawExecute($ctx, 'SELECT v FROM t')->rows,
        );

        $seen = Middleware::run(static function () use ($ctx, $values): array {
            $before = $values();
            rawExecute($ctx, "INSERT INTO t VALUES ('raw')");
            return [$before, $values()];
        });

        $this->assertSame([['reader'], ['writer', 'raw']], $seen);
    }

    // @verifies TX-9-1
    public function testADdlStatementOutsideATransactionGoesToTheWriter(): void
    {
        [, , $ctx] = $this->scopedRouting();
        $seen = Middleware::run(static function () use ($ctx): array {
            $before = rawExecute($ctx, 'SELECT v FROM t')->rows[0]->v;
            rawExecute($ctx, 'CREATE TABLE u (v TEXT)');
            // Only the writer has the table.
            return [$before, rawExecute($ctx, 'SELECT v FROM u')->rows, rawExecute($ctx, 'SELECT v FROM t')->rows[0]->v];
        });

        $this->assertSame(['reader', [], 'writer'], $seen);
    }

    // @verifies FR-008-01, FR-036-02
    public function testAWriteAndTheReReadOfItsRowInATransactionReachTheWriterOnly_sqlite(): void
    {
        [$reader, $writer, $ctx] = $this->scopedRouting();
        $read = static fn (string $v): array => array_map(
            static fn (\stdClass $row): string => $row->v,
            Leaves::executeSQL('SELECT v FROM t WHERE v = ?', [$v]),
        );

        // README.md@a93f47ca line 1448: inside `transaction()`, the connection is the writer.
        $seen = Leaves::withTransport($ctx, 'sqlite', static fn (): array => routedTransaction($ctx, static function () use ($read): array {
            Leaves::writeSQL('INSERT INTO t VALUES (?)', ['created']);
            $created = $read('created');
            Leaves::writeSQL('UPDATE t SET v = ? WHERE v = ?', ['updated', 'created']);
            return [$created, $read('updated')];
        }, null, 'sqlite'));

        $this->assertSame([['created'], ['updated']], $seen); // only the writer has the row
        $this->assertSame([1, 1], [$writer->acquired, $writer->released]);
        $this->assertSame([0, 0], [$reader->acquired, $reader->released]); // no statement took the reader
    }

    // @verifies TX-4-01, FR-040-01
    public function testFailedBeginDropsTheScopesConnectionButAFailedStatementKeepsIt_sqlite(): void
    {
        $pdo = new class ('sqlite::memory:') extends \PDO {
            public bool $failBegin = false;

            public function exec(string $statement): int|false
            {
                if ($this->failBegin && $statement === 'BEGIN') {
                    throw new \PDOException('BEGIN failed');
                }
                return parent::exec($statement);
            }
        };
        $pdo->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $pdo->exec('CREATE TABLE t (v TEXT PRIMARY KEY)');
        $pool = new CountingPool(new PlainPdoPool(new PdoDriver($pdo), 'sqlite'));
        $ctx = routingContext(new RoutingConfig(new ConnectionRegistry([DEFAULT_CONNECTION => ReaderWriterPools::single($pool)])));

        Leaves::withTransport($ctx, 'sqlite', function () use ($ctx, $pool, $pdo): void {
            run($ctx, "INSERT INTO t VALUES ('a')", [], StatementIntent::write());
            // A failed SQL statement (unique constraint) keeps the same connection.
            try {
                run($ctx, "INSERT INTO t VALUES ('a')", [], StatementIntent::write());
            } catch (\PDOException) {
            }
            run($ctx, "INSERT INTO t VALUES ('b')", [], StatementIntent::write());
            $this->assertSame([1, 0], [$pool->acquired, $pool->destroyed]);
            // A failed BEGIN drops it; the next statement checks out a new one.
            $pdo->failBegin = true;
            try {
                routedTransaction($ctx, static fn () => null, null, 'sqlite');
                $this->fail('BEGIN should have failed');
            } catch (\LiteDbModel\Runtime\SqlFailure) {
            }
            $pdo->failBegin = false;
            $this->assertSame(1, $pool->destroyed);
            run($ctx, "INSERT INTO t VALUES ('c')", [], StatementIntent::write());
            $this->assertSame(2, $pool->acquired);
        });
    }

    // ── DBModel: the second setConfig, createDBBase, the accepted keys ───────────

    /** @param list<string> $files the SQLite files of the databases the test makes; each gets a table `t (v TEXT)` */
    private static function sqliteFiles(int $n): array
    {
        $dir = sys_get_temp_dir() . '/litedbmodel-dbmodel-' . bin2hex(random_bytes(4));
        mkdir($dir);
        $files = [];
        for ($i = 0; $i < $n; $i++) {
            $file = "$dir/db$i.sqlite";
            $pdo = new \PDO("sqlite:$file");
            $pdo->exec('CREATE TABLE t (v TEXT)');
            $files[] = $file;
        }
        return $files;
    }

    private static function removeFiles(array $files): void
    {
        foreach ($files as $f) {
            foreach ([$f, "$f-wal", "$f-shm"] as $g) {
                if (is_file($g)) {
                    unlink($g);
                }
            }
        }
        rmdir(dirname($files[0]));
    }

    private static function opts(?string $db): \stdClass
    {
        return (object) ['db' => $db, 'parts' => null, 'guard' => null, 'cast' => null];
    }

    /** @return list<string> */
    private static function values(?string $db): array
    {
        return array_map(
            static fn ($row) => $row->v,
            \LiteDbModel\Runtime\withMiddlewareScope(static fn () => Leaves::executeSQL('SELECT v FROM t', [], '', '', 0, 0, self::opts($db))),
        );
    }

    private static function insert(string $v, ?string $db = null): void
    {
        DBModel::transaction(static fn () => Leaves::writeSQL('INSERT INTO t VALUES (?)', [$v], '', '', 0, 0, self::opts($db)), [], $db);
    }

    // @verifies CONF-1-1, FR-036-03
    public function testASecondSetConfigReplacesTheFirstEntirely_sqlite(): void
    {
        [$reader1, $writer1, $reader2] = self::sqliteFiles(3);
        try {
            DBModel::setConfig(['driver' => 'sqlite', 'database' => $reader1], ['writerConfig' => ['driver' => 'sqlite', 'database' => $writer1]]);
            self::insert('first');
            DBModel::setConfig(['driver' => 'sqlite', 'database' => $reader2]);
            self::insert('second');
            // The write went to the second database; the first writer holds only its own row.
            $this->assertSame(['second'], self::values(null));
            $count = static fn (string $file): int => (int) (new \PDO("sqlite:$file"))->query('SELECT count(*) FROM t')->fetchColumn();
            $this->assertSame([0, 1, 1], [$count($reader1), $count($writer1), $count($reader2)]);
        } finally {
            self::removeFiles([$reader1, $writer1, $reader2]);
        }
    }

    // @verifies CONF-1-1
    public function testASecondSetConfigLetsGoOfTheFirstConnections(): void
    {
        [$first, $second] = self::sqliteFiles(2);
        try {
            DBModel::setConfig(['driver' => 'sqlite', 'database' => $first]);
            self::insert('a'); // the process's scope now holds a connection of the first database
            $property = new \ReflectionProperty(DBModel::class, 'setup');
            $firstPdo = \WeakReference::create(
                $property->getValue()->routing->registry->pairFor(null)->writer->backingDriver()->pdo(),
            );
            $this->assertNotNull($firstPdo->get());
            DBModel::setConfig(['driver' => 'sqlite', 'database' => $second]);
            gc_collect_cycles();
            $this->assertNull($firstPdo->get(), 'no scope holds the first database connection after a second setConfig');
        } finally {
            self::removeFiles([$first, $second]);
        }
    }

    // @verifies CONF-1
    public function testAWriterConfigWithoutDriverTakesTheDriverOfTheMainConfig(): void
    {
        [$reader, $writer] = self::sqliteFiles(2);
        try {
            DBModel::setConfig(['driver' => 'sqlite', 'database' => $reader], ['writerConfig' => ['database' => $writer]]);
            self::insert('w');
            $count = static fn (string $file): int => (int) (new \PDO("sqlite:$file"))->query('SELECT count(*) FROM t')->fetchColumn();
            $this->assertSame([0, 1], [$count($reader), $count($writer)]);
        } finally {
            self::removeFiles([$reader, $writer]);
        }
    }

    public function testAWriterConfigOfCreateDBBaseTakesWhatItLeavesOutFromItsConfig(): void
    {
        [$main, $other] = self::sqliteFiles(2);
        try {
            DBModel::setConfig(['driver' => 'sqlite', 'database' => $main]);
            DBModel::createDBBase(['driver' => 'sqlite', 'database' => $other], ['connection' => 'other', 'writerConfig' => ['timeout' => 1]]);
            self::insert('w', 'other'); // the writer names no database: it is the one of the base's config
            $this->assertSame(['w'], self::values('other'));
        } finally {
            self::removeFiles([$main, $other]);
        }
    }

    // @verifies FR-018-01
    public function testTheFirstReadOfTheScopeAfterOneThatWroteGoesToTheReader_sqlite(): void
    {
        [$reader, $writer] = self::sqliteFiles(2);
        try {
            DBModel::setConfig(['driver' => 'sqlite', 'database' => $reader], ['writerConfig' => ['driver' => 'sqlite', 'database' => $writer]]);
            $afterTheWrite = \LiteDbModel\Runtime\Middleware::run(static function (): array {
                self::insert('written');
                return self::values(null);
            });
            $this->assertSame(['written'], $afterTheWrite); // the writer, which alone has the row
            // FR-018: the next request does not inherit the writer of the request before it.
            $this->assertSame([], \LiteDbModel\Runtime\Middleware::run(static fn (): array => self::values(null)));
        } finally {
            self::removeFiles([$reader, $writer]);
        }
    }

    // @verifies MDB-1-01, GEN-6
    public function testADatabaseOfCreateDBBaseSurvivesASecondSetConfig(): void
    {
        [$main, $other, $main2] = self::sqliteFiles(3);
        try {
            DBModel::setConfig(['driver' => 'sqlite', 'database' => $main]);
            $base = DBModel::createDBBase(['driver' => 'sqlite', 'database' => $other], ['connection' => 'other']);
            DBModel::setConfig(['driver' => 'sqlite', 'database' => $main2]);
            DBModel::setConfig(['driver' => 'sqlite', 'database' => $main]);
            self::insert('o', 'other');
            $base->transaction(static fn () => Leaves::writeSQL('INSERT INTO t VALUES (?)', ['tx'], '', '', 0, 0, self::opts('other')));
            $this->assertSame(['o', 'tx'], self::values('other'));
            self::insert('m');
            $this->assertSame(['m'], self::values(null));
        } finally {
            self::removeFiles([$main, $other, $main2]);
        }
    }

    /**
     * The built-in server (`php -S`), like FPM, ends the state of a request with it: the process is the request scope,
     * and SQL runs without opening one.
     */
    // @verifies REQ-1, FR-006-01
    public function testInTheBuiltInServerTheProcessIsTheRequestScope_sqlite(): void
    {
        $router = (string) tempnam(sys_get_temp_dir(), 'litedbmodel-router-');
        file_put_contents($router, sprintf(
            '<?php require %s; \\LiteDbModel\\Runtime\\DBModel::setConfig(["driver" => "sqlite", "database" => ":memory:"]);'
            . ' echo PHP_SAPI, " ", \\LiteDbModel\\Runtime\\Leaves::executeSQL("SELECT 1 AS v", [], "", "", 0, 0)[0]->v;',
            var_export(dirname(__DIR__) . '/vendor/autoload.php', true),
        ));
        $probe = stream_socket_server('tcp://127.0.0.1:0');
        $this->assertNotFalse($probe);
        $address = (string) stream_socket_get_name($probe, false);
        fclose($probe);
        $server = proc_open([PHP_BINARY, '-S', $address, $router], [1 => ['file', '/dev/null', 'w'], 2 => ['file', '/dev/null', 'w']], $pipes);
        $this->assertIsResource($server);
        try {
            $deadline = microtime(true) + 10;
            do {
                usleep(50_000);
                $answer = @file_get_contents("http://{$address}/");
            } while ($answer === false && microtime(true) < $deadline);
            $this->assertSame('cli-server 1', $answer);
        } finally {
            proc_terminate($server);
            proc_close($server);
            unlink($router);
        }
    }

    /** SQL runs without a request scope opened under the name of FrankenPHP too; the name is given here, FrankenPHP does not run. */
    // @verifies REQ-1, FR-006-01
    public function testUnderTheNameOfFrankenPhpTheProcessIsTheRequestScope_sqlite(): void
    {
        $script = sprintf(
            'namespace LiteDbModel\\Runtime; define("LiteDbModel\\Runtime\\PHP_SAPI", $argv[1]); require %s; DBModel::setConfig(["driver" => "sqlite", "database" => ":memory:"]);'
            . ' try { echo DBModel::query("SELECT 1 AS v")[0]->v; } catch (SqlOutsideScopeError) { echo "outside"; }',
            var_export(dirname(__DIR__) . '/vendor/autoload.php', true),
        );
        foreach (['frankenphp' => '1', 'cli' => 'outside'] as $sapi => $said) {
            $this->assertSame($said, shell_exec(implode(' ', array_map(escapeshellarg(...), [PHP_BINARY, '-r', $script, $sapi]))));
        }
    }

    /**
     * The cli SAPI, like a worker, serves one unit of work after another: SQL outside a request scope is refused, and
     * runs inside one ({@see Middleware::run()}). A transaction outside a request scope is a scope of its own.
     */
    // @verifies REQ-1-01, FR-006-02
    public function testOnTheCliSqlOutsideARequestScopeIsRefused_sqlite(): void
    {
        $this->assertSame('cli', PHP_SAPI);
        [$file] = self::sqliteFiles(1);
        try {
            DBModel::setConfig(['driver' => 'sqlite', 'database' => $file]);
            try {
                Leaves::executeSQL('SELECT v FROM t', [], '', '', 0, 0, self::opts(null));
                $this->fail('SQL outside a request scope ran');
            } catch (SqlOutsideScopeError $e) {
                $this->assertSame('sql_outside_scope', $e->kind);
            }
            self::insert('a');
            $read = static fn (): array => array_map(static fn ($row) => $row->v, Leaves::executeSQL('SELECT v FROM t', [], '', '', 0, 0, self::opts(null)));
            $this->assertSame(['a'], Middleware::run($read));
            $this->assertSame(['a'], DBModel::withWriter($read));
        } finally {
            self::removeFiles([$file]);
        }
    }

    // @verifies MDB-1-01, GEN-6, FR-037-01, FR-037-03
    public function testTwoDatabasesStayApart_sqlite(): void
    {
        [$main, $other] = self::sqliteFiles(2);
        try {
            DBModel::setConfig(['driver' => 'sqlite', 'database' => $main]);
            $base = DBModel::createDBBase(['driver' => 'sqlite', 'database' => $other], ['connection' => 'other']);
            self::insert('m');
            self::insert('o', 'other');
            $this->assertSame(['m'], self::values(null));
            $this->assertSame(['o'], self::values('other'));

            // A transaction on the other database commits there and rolls back there, and the main one is untouched.
            $base->transaction(static fn () => Leaves::writeSQL('INSERT INTO t VALUES (?)', ['tx'], '', '', 0, 0, self::opts('other')));
            try {
                $base->transaction(static function (): void {
                    Leaves::writeSQL('INSERT INTO t VALUES (?)', ['gone'], '', '', 0, 0, self::opts('other'));
                    throw new \DomainException('rollback');
                }, ['retryOnError' => false]);
            } catch (\DomainException) {
            }
            $this->assertSame(['o', 'tx'], self::values('other'));
            $this->assertSame(['m'], self::values(null));

            // A name that was not registered fails on the first statement and lists the registered names.
            try {
                self::values('ghost');
                $this->fail('an unregistered name must fail');
            } catch (\RuntimeException $e) {
                $this->assertStringContainsString('ghost', $e->getMessage());
                $this->assertStringContainsString("'other'", $e->getMessage());
                $this->assertStringContainsString("'default'", $e->getMessage());
            }
        } finally {
            self::removeFiles([$main, $other]);
        }
    }

    // @verifies CONF-8
    public function testAConfigurationTheDriverCannotHonourFails(): void
    {
        $cases = [
            'bad logger' => [['driver' => 'sqlite', 'database' => ':memory:'], ['logger' => new \stdClass()]],
        ];
        foreach ($cases as $label => [$config, $options]) {
            try {
                DBModel::setConfig($config, $options);
                $this->fail("$label must fail");
            } catch (\InvalidArgumentException) {
                $this->addToAssertionCount(1);
            }
        }
    }

    // Nothing listens on port 1 and the SQLite file has no directory: a configuration that reached the database
    // would fail with a \PDOException, not with the failure of its settings.
    // @verifies CONF-8
    public function testSettingsOfAnotherDatabaseFailBeforeAConnectionOpens(): void
    {
        $at = static fn (string $driver): array => [
            'driver' => $driver, 'host' => '127.0.0.1', 'port' => 1, 'database' => '/nonexistent/db', 'timeout' => 1,
        ];
        $mysqlOnly = static fn (string $driver): string => "litedbmodel: Mysql settings (TLS, public key) apply to MySQL only (driver $driver)";
        $writer = "litedbmodel: writerConfig has another driver than the reader's";
        $mysql2 = 'litedbmodel: the settings of the TypeScript `mysql2` are `mysql` here';
        $tls = ['mysql' => ['ssl' => []]];
        $refused = [
            'mysql on postgres' => [$at('postgres') + $tls, [], $mysqlOnly('postgres')],
            'mysql on sqlite' => [$at('sqlite') + ['mysql' => []], [], $mysqlOnly('sqlite')],
            'mysql on a postgres writer' => [$at('postgres'), ['writerConfig' => $at('postgres') + $tls], $mysqlOnly('postgres')],
            'mysql2 on mysql' => [$at('mysql') + ['mysql2' => ['ssl' => []]], [], $mysql2],
            'mysql2 on a writer' => [$at('sqlite'), ['writerConfig' => ['database' => '/nonexistent/db', 'mysql2' => []]], $mysql2],
            'a postgres writer of mysql' => [$at('mysql'), ['writerConfig' => $at('postgres')], $writer],
            'a mysql writer of postgres' => [$at('postgres'), ['writerConfig' => $at('mysql') + $tls], $writer],
        ];
        DBModel::setConfig(['driver' => 'sqlite', 'database' => ':memory:']);
        foreach ($refused as $label => [$config, $options, $message]) {
            $calls = [
                static fn () => DBModel::setConfig($config, $options),
                static fn () => DBModel::createDBBase($config, $options + ['connection' => 'other']),
            ];
            foreach ($calls as $call) {
                try {
                    $call();
                    $this->fail("$label must fail");
                } catch (SqlFailure $e) {
                    $this->assertSame(['driver_error', 'fail', $message], [$e->kind, $e->policy, $e->getMessage()], $label);
                }
            }
        }
        // The settings of the database itself are taken: the setup opens nothing, and the first use fails to open it.
        foreach ([$at('mysql') + $tls, $at('postgres'), $at('sqlite')] as $config) {
            try {
                DBModel::setConfig($config, ['writerConfig' => $config]);
                Middleware::run(static fn () => DBModel::query('SELECT 1'));
                $this->fail("{$config['driver']}: nothing opens");
            } catch (\PDOException | SqlFailure) {
                $this->addToAssertionCount(1);
            }
        }
    }

    // `postgres.ssl` on another database fails setConfig and createDBBase, on the reader and on the writer.
    public function testPhpPostgresSslOnMysqlOrSqliteFails(): void
    {
        DBModel::setConfig(['driver' => 'sqlite', 'database' => ':memory:']); // createDBBase comes after it
        foreach (['mysql', 'sqlite'] as $driver) {
            $plain = ['driver' => $driver, 'host' => '127.0.0.1', 'port' => 1, 'database' => '/nonexistent/db'];
            $tls = $plain + ['postgres' => ['ssl' => []]];
            $message = "litedbmodel: Postgres settings (TLS) apply to PostgreSQL only (driver $driver)";
            foreach ([[$tls, []], [$plain, ['writerConfig' => $tls]]] as [$config, $options]) {
                $calls = [
                    static fn () => DBModel::setConfig($config, $options),
                    static fn () => DBModel::createDBBase($config, $options + ['connection' => 'other']),
                ];
                foreach ($calls as $call) {
                    try {
                        $call();
                        $this->fail("$driver: postgres.ssl must fail");
                    } catch (SqlFailure $e) {
                        $this->assertSame(['driver_error', 'fail', $message], [$e->kind, $e->policy, $e->getMessage()]);
                    }
                }
            }
        }
    }

    /** `timeout` (seconds) is the wait for a connection: absent ⇒ 30 s, 0 ⇒ no limit. */
    // @verifies CONF-8
    public function testTheTimeoutOfSetConfigAndConnectTimeoutMillis(): void
    {
        $read = new \ReflectionMethod(DBModel::class, 'connectionConfig');
        $wait = static fn (array $c): int => resolveConnectionConfig($read->invoke(null, ['driver' => 'postgres'] + $c, 'setConfig config'))->connectTimeoutMillis;
        $this->assertSame([0, 30000, 5000], [$wait(['timeout' => 0]), $wait([]), $wait(['timeout' => 5])]);
        $this->assertSame(0, resolveConnectionConfig(new ConnectionConfig(driver: 'postgres', connectTimeoutMillis: 0))->connectTimeoutMillis);
    }

    // @verifies CONF-1
    public function testNoConnectionIsOpenedBeforeTheFirstUse(): void
    {
        // Nothing listens on port 1: a setup that opened a connection would fail.
        DBModel::setConfig(['driver' => 'postgres', 'host' => '127.0.0.1', 'port' => 1, 'database' => 'x', 'user' => 'u', 'password' => 'p']);
        try {
            Middleware::run(static fn () => DBModel::query('SELECT 1'));
            $this->fail('the first use did not try to connect');
        } catch (\PDOException | SqlFailure $e) {
            $this->assertStringContainsString('port 1 failed', $e->getMessage());
        }

        // A wrong value of the configuration fails at the setup, as before.
        $this->expectException(\InvalidArgumentException::class);
        DBModel::setConfig(['driver' => 'oracle']);
    }

    // @verifies CONF-8
    public function testSetConfigIgnoresKeysItDoesNotList(): void
    {
        // SQLite has no use for a searchPath; the configuration has no charset.
        DBModel::setConfig(['driver' => 'sqlite', 'database' => ':memory:', 'charset' => 'latin1', 'searchPath' => 'app', 'nope' => 1], ['nope' => 1, 'connection' => 'x']);
        $this->assertSame(1, DBModel::transaction(static fn () => 1));
    }

    // @verifies TX-10-1
    public function testTransactionOptionsAreTheNamedArgumentsOfTransactionOptions(): void
    {
        DBModel::setConfig(['driver' => 'sqlite', 'database' => ':memory:']);
        $this->assertSame(1, DBModel::transaction(static fn () => 1, ['retryLimit' => 1, 'rollbackOnly' => true]));
        // A name TransactionOptions does not have fails.
        $this->expectException(\Error::class);
        DBModel::transaction(static fn () => 1, ['nope' => 1]);
    }

    // @verifies CONF-8
    public function testPoolKeysAreAcceptedAndHaveNoEffect(): void
    {
        DBModel::setConfig([
            'driver' => 'sqlite', 'database' => ':memory:', 'host' => 'h', 'port' => 1, 'queryTimeout' => 5,
            'max' => 3, 'minPool' => 1, 'idleTimeoutMillis' => 100, 'keepAliveInitialDelayMillis' => 100,
        ]);
        $this->assertSame([], \LiteDbModel\Runtime\withMiddlewareScope(static fn () => Leaves::executeSQL('SELECT 1 WHERE 0', [], '', '', 0, 0, self::opts(null))));
    }

    // @verifies CONF-3-01, CONF-3-1
    public function testLoggerReceivesTheStatements(): void
    {
        [$file] = self::sqliteFiles(1);
        try {
            $log = new class () {
                /** @var list<string> */
                public array $lines = [];

                // The methods of a PSR-3 logger (it does not implement LogReceiver).
                public function debug(string|\Stringable $m, array $context = []): void { $this->lines[] = "debug $m"; }
                public function info(string|\Stringable $m, array $context = []): void {}
                public function warning(string|\Stringable $m, array $context = []): void {}
                public function error(string|\Stringable $m, array $context = []): void { $this->lines[] = "error $m"; }
            };
            DBModel::setConfig(['driver' => 'sqlite', 'database' => $file], ['logger' => $log]);
            self::values(null);
            $this->assertContains('debug SQL: SELECT v FROM t', $log->lines);
            DBModel::setConfig(['driver' => 'sqlite', 'database' => $file]);
            $log->lines = [];
            self::values(null);
            $this->assertSame([], $log->lines, 'a second setConfig without a logger drops the first one');
        } finally {
            self::removeFiles([$file]);
        }
    }

    // @verifies CONF-3, CONF-3-1, MW-1-1, FR-022-03
    public function testTheLoggerReportsTheStatementsSentToTheDatabase(): void
    {
        [$file] = self::sqliteFiles(1);
        try {
            $cases = [
                'a middleware does not pass COMMIT on' => [false, '', ['BEGIN', 'SELECT v FROM t', 'ROLLBACK']],
                'a middleware rewrites the SQL' => [true, ' /* mine */', ['BEGIN /* mine */', 'SELECT v FROM t /* mine */', 'COMMIT /* mine */']],
            ];
            foreach ($cases as $label => [$passesCommit, $rewrite, $sent]) {
                $log = new class () {
                    /** @var list<string> */
                    public array $statements = [];

                    public function debug(string $m, array $context = []): void { $this->statements[] = substr($m, strlen('SQL: ')); }
                    public function info(string $m, array $context = []): void {}
                    public function warning(string $m, array $context = []): void {}
                    public function error(string $m, array $context = []): void {}
                };
                DBModel::setConfig(['driver' => 'sqlite', 'database' => $file], ['logger' => $log]);
                $failure = '';
                try {
                    \LiteDbModel\Runtime\withMiddlewareScope(static function () use ($passesCommit, $rewrite): void {
                        \LiteDbModel\Runtime\use_(\LiteDbModel\Runtime\createMiddleware([
                            'execute' => static fn (callable $next, string $sql, array $params): mixed
                                => $sql === 'COMMIT' && !$passesCommit ? null : $next($sql . $rewrite, $params),
                        ]));
                        DBModel::transaction(static fn () => self::values(null));
                    });
                } catch (\RuntimeException $e) {
                    $failure = $e->getMessage();
                }
                $this->assertSame(!$passesCommit, str_contains($failure, "did not pass 'COMMIT' on"), "$label: $failure");
                $this->assertSame($sent, $log->statements, $label);
            }
        } finally {
            self::removeFiles([$file]);
        }
    }
}

/** A {@see PdoPool} that counts the checkouts and returns of the pool it wraps. */
final class CountingPool implements PdoPool
{
    public int $acquired = 0;
    public int $released = 0;
    /** @var int how many of the returns were destroyed ones (the connection was dropped) */
    public int $destroyed = 0;

    public function __construct(private readonly PdoPool $inner)
    {
    }

    public function acquire(): Connection
    {
        $this->acquired++;
        return $this->inner->acquire();
    }

    public function release(Connection $conn, bool $destroy = false): void
    {
        $this->released++;
        if ($destroy) {
            $this->destroyed++;
        }
        $this->inner->release($conn, $destroy);
    }

    public function close(): void
    {
        $this->inner->close();
    }

    public function driver(): string
    {
        return $this->inner->driver();
    }

    public function backingDriver(): PdoDriver
    {
        return $this->inner->backingDriver();
    }
}

/**
 * A minimal in-memory {@see PdoPool} for the pure-unit resolvePool/registry tests — it never touches a
 * `\PDO`. `acquire`/`release` are no-ops; `execute`/`run` are unused (resolvePool returns the pool
 * object, and the unit tests assert on identity, not on running SQL).
 */
final class FakePool implements PdoPool
{
    public function __construct(private readonly string $label)
    {
    }

    public function label(): string
    {
        return $this->label;
    }

    public function acquire(): Connection
    {
        throw new \LogicException('FakePool::acquire not used in unit tests');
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
        throw new \LogicException('FakePool::backingDriver not used in unit tests');
    }
}

// Each call below runs in its own request scope, as one call of a generated function does.

function scopedUnitResolvePool(StatementIntent $intent, RoutingConfig $routing): PdoPool
{
    return \LiteDbModel\Runtime\withMiddlewareScope(static fn () => \LiteDbModel\Runtime\resolvePool($intent, $routing));
}

function scopedUnitWithWriter(callable $fn, ?\LiteDbModel\Runtime\ExecutionContext $ctx = null): mixed
{
    return \LiteDbModel\Runtime\withMiddlewareScope(static fn () => \LiteDbModel\Runtime\withWriter($fn, $ctx));
}
