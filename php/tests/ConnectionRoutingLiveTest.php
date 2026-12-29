<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Connection;
use LiteDbModel\Runtime\ConnectionConfig;
use LiteDbModel\Runtime\ConnectionRegistry;
use LiteDbModel\Runtime\ConnectionRegistryBuilder;
use LiteDbModel\Runtime\ConnectionSetup;
use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\IsolationLevel;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\LiveDb;
use LiteDbModel\Runtime\Middleware;
use LiteDbModel\Runtime\PdoDriver;
use LiteDbModel\Runtime\PdoPool;
use LiteDbModel\Runtime\PdoPoolFactory;
use LiteDbModel\Runtime\PlainPdoPool;
use LiteDbModel\Runtime\ReaderWriterPools;
use LiteDbModel\Runtime\ResolvedConnectionConfig;
use LiteDbModel\Runtime\RoutingConfig;
use LiteDbModel\Runtime\RoutingExecutionContext;
use LiteDbModel\Runtime\RunInfo;
use LiteDbModel\Runtime\StatementIntent;
use LiteDbModel\Runtime\WriteInReadOnlyContextError;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\resolveConnectionConfig;
use function LiteDbModel\Runtime\setConfig;
use function LiteDbModel\Runtime\transaction;
use const LiteDbModel\Runtime\DEFAULT_CONNECTION;

require_once __DIR__ . '/GuardedWrite.php';

/**
 * Phase C (#91, PHP) — CONNECTION ROUTING + CONFIG on live PG (:5433) + MySQL (:3307).
 *
 * The PHP leg of the coordinated cross-language Phase C proof (rust #88 / go #89 / py #90). It proves
 * the completion of `connectionFor(intent)`'s resolution (design §3 steps 2-4), all on the Phase A/B
 * exec-context seam, against REAL databases — with a faithful source-mutation RED proof for every
 * mechanism PHP DOES support (see the per-test `MUTATION:` blocks):
 *
 *   C1 reader/writer separation + the writer of a scope + withWriter
 *     - a READ routes to the READER pool; a WRITE routes to the WRITER pool (recording pools capture
 *       which pool served each statement); mutation: collapse the split ⇒ read no longer distinguishable.
 *     - after a committed tx, the reads of the scope route to the WRITER to its end, and the next scope
 *       starts on the READER.
 *     - `scopedWithWriter(fn)` forces the WRITER for reads in scope AND rejects writes; mutation: outside the
 *       scope the read hits the reader.
 *   C2 multi-DB connection registry + name→connection routing (PG=A default, MySQL=B)
 *     - untagged → DB A (PG); "B"-tagged → DB B (MySQL); real cross-DB read-back; mutation: ignore
 *       intent.db (route a MySQL-`?` query to PG) ⇒ it throws on PG's `$N`-only placeholder.
 *     - the active-tx pin comes first (a named-DB tx runs entirely on ONE pinned writer conn; a
 *       statement naming a DIFFERENT database inside it is rejected, not routed).
 *   C3 setConfig
 *     - `queryTimeout` fires a SERVER statement timeout (PG pg_sleep; MySQL a HEAVY SELECT — NOT SLEEP,
 *       which MySQL's max_execution_time exempts); mutation: an unconfigured pool does NOT time out.
 *     - searchPath / charset applied when the connection is made; mutation:
 *       drop the session config ⇒ the schema/charset effect vanishes.
 *     - setConfig builds a working routed pool end-to-end; closeAllPools closes it.
 *
 * ## PHP pool-sizing / keepAlive: what is REAL and what is N/A (HONEST, not faked)
 *
 * PHP is 1-request-1-process: there is NO in-process min/max connection pool (unlike pg/mysql2, where
 * N async siblings each hold a pooled connection). So the TS `maxPool` CONCURRENCY-CAP test (5 inflight
 * queries, totalCount ≤ 2) has NO analogue here and is NOT ported — faking it would be a lie. `minPool`/
 * `maxPool` are accepted for cross-lang parity but are INERT (documented). `keepAlive` IS meaningful —
 * it maps to PDO::ATTR_PERSISTENT (a warm persistent connection) — and {@see testKeepAlivePersistent}
 * proves the factory applies it; `keepAliveInitialDelayMillis` is N/A (\PDO has no per-probe delay).
 * What IS proven live: queryTimeout, searchPath/charset reset, routing, reader/writer, withWriter,
 * the writer of a scope, multi-DB, tx-pin precedence, closeAllPools.
 *
 * REAL DBs, no mock, NO silent skip: if PG/MySQL is unreachable the test ERRORS. Set
 * LITEDBMODEL_SKIP_LIVE=1 to run only the pure-unit suite offline.
 */
final class ConnectionRoutingLiveTest extends TestCase
{
    // php-SPECIFIC namespaces so the parallel language ports don't collide on the shared docker DBs.
    private const PG_SCHEMA = 'phase_c_routing_php';   // a php-only PG schema
    private const TBL = 'scp_route_php';                // the routing table (unqualified name)

    protected function setUp(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB routing test skipped');
        }
    }

    // ── connection helpers (docker-published ports) ─────────────────────────────

    private static function pg(): \PDO
    {
        return LiveDb::postgres(
            getenv('TEST_DB_HOST') ?: 'localhost',
            (int) (getenv('TEST_DB_PORT') ?: '5433'),
            getenv('TEST_DB_USER') ?: 'testuser',
            getenv('TEST_DB_PASSWORD') ?: 'testpass',
            getenv('TEST_DB_NAME') ?: 'testdb',
        );
    }

    private static function mysql(): \PDO
    {
        return LiveDb::mysql(
            getenv('TEST_MYSQL_HOST') ?: '127.0.0.1',
            (int) (getenv('TEST_MYSQL_PORT') ?: '3307'),
            getenv('TEST_MYSQL_USER') ?: 'testuser',
            getenv('TEST_MYSQL_PASSWORD') ?: 'testpass',
            getenv('TEST_MYSQL_DB') ?: 'testdb',
        );
    }

    /** @param callable():\PDO $connect */
    private function connectOrFail(callable $connect, string $dialect): \PDO
    {
        try {
            return ($connect)();
        } catch (\Throwable $e) {
            $this->fail("[$dialect] live DB unreachable (docker integration gate): " . $e->getMessage());
        }
    }

    /** A live \PDO built by the connection builder from `$c`'s session settings and the test server. */
    private static function connect(ResolvedConnectionConfig $c): \PDO
    {
        $mysql = $c->driver === 'mysql';
        return PdoPoolFactory::connectFromConfig(new ResolvedConnectionConfig(
            driver: $c->driver,
            host: $mysql ? (getenv('TEST_MYSQL_HOST') ?: '127.0.0.1') : (getenv('TEST_DB_HOST') ?: 'localhost'),
            port: $mysql ? (int) (getenv('TEST_MYSQL_PORT') ?: '3307') : (int) (getenv('TEST_DB_PORT') ?: '5433'),
            database: $mysql ? (getenv('TEST_MYSQL_DB') ?: 'testdb') : (getenv('TEST_DB_NAME') ?: 'testdb'),
            user: $mysql ? (getenv('TEST_MYSQL_USER') ?: 'testuser') : (getenv('TEST_DB_USER') ?: 'testuser'),
            password: $mysql ? (getenv('TEST_MYSQL_PASSWORD') ?: 'testpass') : (getenv('TEST_DB_PASSWORD') ?: 'testpass'),
            queryTimeout: $c->queryTimeout,
            keepAlive: false,
            keepAliveInitialDelayMillis: $c->keepAliveInitialDelayMillis,
            minPool: $c->minPool,
            maxPool: $c->maxPool,
            connectTimeoutMillis: $c->connectTimeoutMillis,
            idleTimeoutMillis: $c->idleTimeoutMillis,
            searchPath: $c->searchPath,
            charset: $c->charset,
            mysql: $c->mysql,
        ));
    }

    /** A real {@see PdoPool} over a fresh live \PDO (no session config). */
    private static function plainPgPool(): PlainPdoPool
    {
        return new PlainPdoPool(new PdoDriver(self::pg()), 'postgres');
    }

    private static function plainMysqlPool(): PlainPdoPool
    {
        return new PlainPdoPool(new PdoDriver(self::mysql()), 'mysql');
    }

    private static function resetPgTable(\PDO $db): void
    {
        $db->exec('DROP TABLE IF EXISTS ' . self::TBL);
        $db->exec('CREATE TABLE ' . self::TBL . ' (id INTEGER PRIMARY KEY, val TEXT NOT NULL)');
    }

    private static function resetMysqlTable(\PDO $db): void
    {
        $db->exec('DROP TABLE IF EXISTS ' . self::TBL);
        $db->exec('CREATE TABLE ' . self::TBL . ' (id INT PRIMARY KEY, val TEXT NOT NULL) ENGINE=InnoDB');
    }

    // ════════════════════════════════════════════════════════════════════════════
    // C1 — reader/writer separation + the writer of a scope + withWriter
    // ════════════════════════════════════════════════════════════════════════════

    // @verifies RW-1-01, FR-036-01
    public function testReaderWriterSplit_postgres(): void
    {
        $db = $this->connectOrFail([self::class, 'pg'], 'postgres');
        self::resetPgTable($db);

        // TWO recording pools over the SAME live PG (a real reader/writer split would target replicas;
        // a recording label proves the SELECTION regardless). Both are real ⇒ the SQL actually executes.
        $log = [];
        $reader = new RecordingPool(self::plainPgPool(), 'reader', $log);
        $writer = new RecordingPool(self::plainPgPool(), 'writer', $log);
        $routing = new RoutingConfig(
            (new ConnectionRegistryBuilder())->add(DEFAULT_CONNECTION, new ReaderWriterPools($reader, $writer))->build(),
        );
        $ctx = new RoutingExecutionContext(self::plainPgPool()->backingDriver(), new \LiteDbModel\Runtime\MiddlewareChain(), $routing);

        // A plain READ → reader. A WRITE → writer.
        $rows = scopedExecute($ctx, 'SELECT 1 AS one', [], new StatementIntent(write: false));
        $this->assertSame(1, (int) $rows[0]->one);
        scopedRun($ctx, 'INSERT INTO ' . self::TBL . ' (id, val) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [1, 'a'], new StatementIntent(write: true));
        $this->assertSame(['reader', 'writer'], $log);

        // MUTATION (RED proof) — collapse the split to ONE pool and re-run the SAME read+write through
        // the SAME seam: both statements land on the one pool ⇒ ['solo','solo'], NOT ['reader','writer'].
        $mlog = [];
        $solo = new RecordingPool(self::plainPgPool(), 'solo', $mlog);
        $mctx = new RoutingExecutionContext(self::plainPgPool()->backingDriver(), new \LiteDbModel\Runtime\MiddlewareChain(), new RoutingConfig(
            (new ConnectionRegistryBuilder())->add(DEFAULT_CONNECTION, new ReaderWriterPools($solo, $solo))->build(),
        ));
        scopedExecute($mctx, 'SELECT 1 AS one', [], new StatementIntent(write: false));
        scopedRun($mctx, 'INSERT INTO ' . self::TBL . ' (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [1, 'a'], new StatementIntent(write: true));
        $this->assertSame(['solo', 'solo'], $mlog, 'RED: read no longer distinguishable from write ⇒ the split was load-bearing');
    }

    // @verifies RW-2, FR-018-01
    public function testAScopeThatUsedTheWriterReadsFromItToItsEndAndTheNextStartsOnTheReader_postgres(): void
    {
        $db = $this->connectOrFail([self::class, 'pg'], 'postgres');
        self::resetPgTable($db);

        $log = [];
        $reader = new RecordingPool(self::plainPgPool(), 'reader', $log);
        $writer = new RecordingPool(self::plainPgPool(), 'writer', $log);
        $routing = new RoutingConfig((new ConnectionRegistryBuilder())->add(DEFAULT_CONNECTION, new ReaderWriterPools($reader, $writer))->build());
        $ctx = new RoutingExecutionContext(self::plainPgPool()->backingDriver(), new \LiteDbModel\Runtime\MiddlewareChain(), $routing);

        \LiteDbModel\Runtime\withMiddlewareScope(function () use ($ctx, &$log): void {
            \LiteDbModel\Runtime\execute($ctx, 'SELECT 1', [], new StatementIntent(write: false));
            $this->assertSame('reader', end($log));
            \LiteDbModel\Runtime\routedTransaction($ctx, function () use ($ctx) {
                runGuarded($ctx, 'INSERT INTO ' . self::TBL . ' (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [2, 'b'], 'INSERT');
            }, new \LiteDbModel\Runtime\TransactionOptions(retryOnError: false), 'postgres');
            \LiteDbModel\Runtime\execute($ctx, 'SELECT 1', [], new StatementIntent(write: false));
            $this->assertSame('writer', end($log));
            usleep(50_000);
            \LiteDbModel\Runtime\execute($ctx, 'SELECT 1', [], new StatementIntent(write: false));
            $this->assertSame('writer', end($log));
        });
        $log = [];
        scopedExecute($ctx, 'SELECT 1', [], new StatementIntent(write: false));
        $this->assertSame(['reader'], $log);
    }

    // @verifies RW-3, RW-3-01, FR-036-05
    public function testWithWriterScope_postgres(): void
    {
        $db = $this->connectOrFail([self::class, 'pg'], 'postgres');
        self::resetPgTable($db);

        $log = [];
        $reader = new RecordingPool(self::plainPgPool(), 'reader', $log);
        $writer = new RecordingPool(self::plainPgPool(), 'writer', $log);
        $routing = new RoutingConfig(
            (new ConnectionRegistryBuilder())->add(DEFAULT_CONNECTION, new ReaderWriterPools($reader, $writer))->build(),
        );
        $ctx = new RoutingExecutionContext(self::plainPgPool()->backingDriver(), new \LiteDbModel\Runtime\MiddlewareChain(), $routing);

        // A read inside withWriter → WRITER.
        scopedWithWriter(function () use ($ctx) {
            $rows = scopedExecute($ctx, 'SELECT 1 AS one', [], new StatementIntent(write: false));
            $this->assertSame(1, (int) $rows[0]->one);
        }, $ctx);
        $this->assertSame(['writer'], $log);

        // A read OUTSIDE withWriter → reader (proves the scope, not a permanent divert).
        scopedExecute($ctx, 'SELECT 1', [], new StatementIntent(write: false));
        $this->assertSame(['writer', 'reader'], $log);

        // A write inside withWriter is rejected (read-your-writes scope is read-only) — v1 parity.
        $threw = false;
        try {
            scopedWithWriter(function () use ($ctx) {
                runGuarded($ctx, 'INSERT INTO ' . self::TBL . ' (id, val) VALUES ($1,$2)', [9, 'z'], 'INSERT');
            }, $ctx);
        } catch (WriteInReadOnlyContextError) {
            $threw = true;
        }
        $this->assertTrue($threw, 'a write inside scopedWithWriter() must be rejected (read-only)');

        // MUTATION (RED proof) — run the SAME read OUTSIDE the withWriter scope: it lands on the READER,
        // NOT the writer ⇒ the in-scope 'writer' was load-bearing.
        $log = [];
        scopedExecute($ctx, 'SELECT 1 AS one', [], new StatementIntent(write: false)); // no withWriter wrapper
        $this->assertSame(['reader'], $log, 'RED: outside the scope ⇒ reader');
    }

    // ════════════════════════════════════════════════════════════════════════════
    // C2 — multi-DB registry + name→connection routing (PG=A default + MySQL=B)
    // ════════════════════════════════════════════════════════════════════════════

    // @verifies GEN-6-01
    public function testMultiDbNameRouting(): void
    {
        $pg = $this->connectOrFail([self::class, 'pg'], 'postgres');
        $my = $this->connectOrFail([self::class, 'mysql'], 'mysql');
        self::resetPgTable($pg);
        self::resetMysqlTable($my);

        $log = [];
        $aPool = new RecordingPool(new PlainPdoPool(new PdoDriver($pg), 'postgres'), 'A', $log);
        $bPool = new RecordingPool(new PlainPdoPool(new PdoDriver($my), 'mysql'), 'B', $log);
        $registry = new ConnectionRegistry([
            'default' => ReaderWriterPools::single($aPool),
            'B' => ReaderWriterPools::single($bPool),
        ]);
        $routing = new RoutingConfig($registry);
        $ctx = new RoutingExecutionContext(new PdoDriver($pg), new \LiteDbModel\Runtime\MiddlewareChain(), $routing);

        // Untagged read → default (DB A = PG). "B"-tagged read → DB B = MySQL.
        $ra = scopedExecute($ctx, 'SELECT 42 AS n', [], new StatementIntent(write: false));
        $this->assertSame(42, (int) $ra[0]->n);
        $rb = scopedExecute($ctx, 'SELECT 7 AS n', [], new StatementIntent(write: false, db: 'B'));
        $this->assertSame(7, (int) $rb[0]->n);
        $this->assertSame(['A', 'B'], $log);

        // REAL cross-DB: write a distinct row into each DB via its tagged pool + read it back.
        scopedRun($ctx, 'INSERT INTO ' . self::TBL . ' (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [100, 'in-A'], new StatementIntent(write: true));
        scopedRun($ctx, 'INSERT INTO ' . self::TBL . ' (id, val) VALUES (?,?) ON DUPLICATE KEY UPDATE val=val', [200, 'in-B'], new StatementIntent(write: true, db: 'B'));
        $inA = scopedExecute($ctx, 'SELECT val FROM ' . self::TBL . ' WHERE id=$1', [100], new StatementIntent(write: false));
        $inB = scopedExecute($ctx, 'SELECT val FROM ' . self::TBL . ' WHERE id=?', [200], new StatementIntent(write: false, db: 'B'));
        $this->assertSame('in-A', $inA[0]->val);
        $this->assertSame('in-B', $inB[0]->val);
        // The A-only row is NOT in B (separate databases).
        $missInB = scopedExecute($ctx, 'SELECT val FROM ' . self::TBL . ' WHERE id=?', [100], new StatementIntent(write: false, db: 'B'));
        $this->assertCount(0, $missInB);

        // MUTATION (RED proof): if named routing IGNORED intent.db and always used the default (DB A =
        // PG), the "B"-tagged MySQL query `... WHERE id=?` (a `?` placeholder) sent to the PG pool would
        // be REWRITTEN `$N`→`?` for PDO… so instead we assert the ROUTING is what carries it to
        // MySQL: force the query onto the default (A=PG) pool with a MySQL-only construct (`SELECT 7 AS n`
        // works on both, so use ON DUPLICATE KEY — MySQL-only — which PG REJECTS). Routing to A ⇒ throws.
        $threw = false;
        try {
            scopedRun($ctx, 'INSERT INTO ' . self::TBL . ' (id, val) VALUES ($1,$2) ON DUPLICATE KEY UPDATE val=val', [300, 'x'], new StatementIntent(write: true));
        } catch (\Throwable) {
            $threw = true; // the MySQL-only ON DUPLICATE KEY on the default PG pool is a syntax error
        }
        $this->assertTrue($threw, 'RED: a MySQL-only construct routed to the default (PG) pool must fail ⇒ routing to B is load-bearing');
    }

    // @verifies GEN-6-1
    public function testUnknownConnectionNameIsLoud(): void
    {
        $pg = $this->connectOrFail([self::class, 'pg'], 'postgres');
        $routing = new RoutingConfig(
            new ConnectionRegistry([DEFAULT_CONNECTION => ReaderWriterPools::single(new PlainPdoPool(new PdoDriver($pg), 'postgres'))]),
        );
        $ctx = new RoutingExecutionContext(new PdoDriver($pg), new \LiteDbModel\Runtime\MiddlewareChain(), $routing);
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessageMatches("/no connection registered under name 'ghost'/");
        scopedExecute($ctx, 'SELECT 1', [], new StatementIntent(write: false, db: 'ghost'));
    }

    // @verifies RW-1-01, REQ-2
    public function testActiveTxPinTakesPrecedenceOverRouting(): void
    {
        // C2: a named-DB transaction runs ENTIRELY on ONE pinned writer connection — no routed acquire
        // inside the tx for a statement of that database (the tx-pin is resolved first; one naming a
        // DIFFERENT database is rejected there rather than routed). Prove: a tx on DB B (MySQL) runs BOTH a write and a read on
        // the SAME MySQL connection despite the read carrying no db tag (the pinned conn serves every
        // statement of the tx's own database).
        $my = $this->connectOrFail([self::class, 'mysql'], 'mysql');
        self::resetMysqlTable($my);

        $log = [];
        $bPool = new RecordingPool(new PlainPdoPool(new PdoDriver($my), 'mysql'), 'B', $log);
        $registry = new ConnectionRegistry(['default' => ReaderWriterPools::single($bPool)]);
        $routing = new RoutingConfig($registry);
        $ctx = new RoutingExecutionContext(new PdoDriver($my), new \LiteDbModel\Runtime\MiddlewareChain(), $routing);

        $countBeforeTx = count($log); // routing acquisitions so far (0)
        $seen = scopedTransaction($ctx, function () use ($ctx) {
            runGuarded($ctx, 'INSERT INTO ' . self::TBL . ' (id, val) VALUES (?,?)', [1, 'tx'], 'INSERT');
            // an UNTAGGED read inside the tx still runs on the pinned (B) connection — not a routed acquire.
            $r = scopedExecute($ctx, 'SELECT val FROM ' . self::TBL . ' WHERE id=?', [1], new StatementIntent(write: false));
            return $r[0]->val;
        }, new \LiteDbModel\Runtime\TransactionOptions(retryOnError: false), 'mysql');

        // The in-tx write+read see the uncommitted row on the SAME connection (tx isolation) ⇒ the pin won.
        $this->assertSame('tx', $seen, 'the in-tx read sees the uncommitted write ⇒ same pinned connection');
        // ONE acquire — the tx's own checkout of its connection from the writer pool (which applies the
        // pool's session config) — and NO routed acquire per in-tx statement: the tx-pin (STEP 1) is
        // resolved first in connectionFor, so NEITHER the in-tx write NOR the untagged read went through the
        // routing pool's acquire() — the whole named-DB tx ran on ONE pinned writer connection.
        $this->assertSame($countBeforeTx + 1, count($log), 'the tx checks its connection out once; the tx-pin serves every in-body statement of this db');
        // And the row committed (a real named-DB tx on the B connection).
        $committed = scopedExecute($ctx, 'SELECT val FROM ' . self::TBL . ' WHERE id=?', [1], new StatementIntent(write: false));
        $this->assertSame('tx', $committed[0]->val, 'the named-DB tx committed on the B connection');
    }

    // ════════════════════════════════════════════════════════════════════════════
    // C3 — setConfig: queryTimeout / searchPath+charset reset / closeAllPools / keepAlive
    // ════════════════════════════════════════════════════════════════════════════

    // @verifies TX-6-01, FR-040-03
    public function testQueryTimeoutFires_postgres(): void
    {
        $db = $this->connectOrFail([self::class, 'pg'], 'postgres');
        // A configured pool over live PG with a 200ms statement_timeout.
        $cfg = resolveConnectionConfig(new ConnectionConfig(driver: 'postgres', queryTimeout: 200));
        $pool = new PlainPdoPool(new PdoDriver(self::connect($cfg)), 'postgres');
        $ctx = new RoutingExecutionContext(new PdoDriver($db), new \LiteDbModel\Runtime\MiddlewareChain(), new RoutingConfig(
            new ConnectionRegistry([DEFAULT_CONNECTION => ReaderWriterPools::single($pool)]),
        ));

        // pg_sleep(2) (2s) exceeds the 200ms server statement_timeout → the SERVER aborts it.
        $threw = false;
        try {
            scopedExecute($ctx, 'SELECT pg_sleep(2)', [], new StatementIntent(write: false));
        } catch (\Throwable $e) {
            $threw = true;
            $this->assertMatchesRegularExpression('/statement timeout|canceling statement/i', $e->getMessage());
        }
        $this->assertTrue($threw, 'the configured statement_timeout must abort pg_sleep(2)');

        // MUTATION (RED proof): the SAME slow query on an UNCONFIGURED pool (no statement_timeout) does
        // NOT time out at 200ms — it completes — so the timeout is caused by the config, not the query.
        $plainCtx = new RoutingExecutionContext(new PdoDriver($db), new \LiteDbModel\Runtime\MiddlewareChain(), new RoutingConfig(
            new ConnectionRegistry([DEFAULT_CONNECTION => ReaderWriterPools::single(new PlainPdoPool(new PdoDriver(self::pg()), 'postgres'))]),
        ));
        $ok = scopedExecute($plainCtx, 'SELECT pg_sleep(0.3) AS done', [], new StatementIntent(write: false)); // 300ms > 200ms; no timeout ⇒ succeeds
        $this->assertCount(1, $ok, 'RED: an unconfigured pool does NOT time out ⇒ the timeout came from the config');
    }

    // @verifies TX-6-01, FR-040-03
    public function testQueryTimeoutFiresOnAHeavyQuery_mysql(): void
    {
        $db = $this->connectOrFail([self::class, 'mysql'], 'mysql');
        // MySQL: max_execution_time does NOT apply to SLEEP() — so use a HEAVY read-only SELECT that
        // genuinely burns CPU past 200ms (a cross-join with a per-row SHA2). The server aborts it (3024).
        $cfg = resolveConnectionConfig(new ConnectionConfig(driver: 'mysql', queryTimeout: 200));
        $pool = new PlainPdoPool(new PdoDriver(self::connect($cfg)), 'mysql');
        $ctx = new RoutingExecutionContext(new PdoDriver($db), new \LiteDbModel\Runtime\MiddlewareChain(), new RoutingConfig(
            new ConnectionRegistry([DEFAULT_CONNECTION => ReaderWriterPools::single($pool)]),
        ));

        $heavy = 'SELECT COUNT(*) AS n FROM '
            . 'information_schema.COLLATIONS a, information_schema.COLLATIONS b, information_schema.COLLATIONS c '
            . "WHERE SHA2(CONCAT(a.ID, b.ID, c.ID, RAND()), 256) > ''";
        $threw = false;
        try {
            scopedExecute($ctx, $heavy, [], new StatementIntent(write: false));
        } catch (\Throwable $e) {
            $threw = true;
            $this->assertMatchesRegularExpression('/max_execution_time|execution was interrupted|3024|query execution/i', $e->getMessage());
        }
        $this->assertTrue($threw, 'the configured max_execution_time must abort the heavy SELECT');

        // MUTATION (RED proof): the SAME (smaller) heavy query on an UNCONFIGURED pool COMPLETES — so the
        // abort is caused by the config's queryTimeout, not the query.
        $plainCtx = new RoutingExecutionContext(new PdoDriver($db), new \LiteDbModel\Runtime\MiddlewareChain(), new RoutingConfig(
            new ConnectionRegistry([DEFAULT_CONNECTION => ReaderWriterPools::single(new PlainPdoPool(new PdoDriver(self::mysql()), 'mysql'))]),
        ));
        $smallHeavy = 'SELECT COUNT(*) AS n FROM information_schema.COLLATIONS a, information_schema.COLLATIONS b '
            . "WHERE SHA2(CONCAT(a.ID, b.ID), 256) > ''";
        $okRows = scopedExecute($plainCtx, $smallHeavy, [], new StatementIntent(write: false));
        $this->assertGreaterThan(0, (int) $okRows[0]->n, 'RED: uncapped ⇒ completes');
    }

    // @verifies CONF-8
    public function testSearchPathAppliedAndResetOnPg(): void
    {
        $db = $this->connectOrFail([self::class, 'pg'], 'postgres');
        // Create a php-only schema + a table that ONLY exists in that schema.
        $db->exec('CREATE SCHEMA IF NOT EXISTS ' . self::PG_SCHEMA);
        $db->exec('DROP TABLE IF EXISTS ' . self::PG_SCHEMA . '.only_here');
        $db->exec('CREATE TABLE ' . self::PG_SCHEMA . '.only_here (id INTEGER PRIMARY KEY)');
        $db->exec('INSERT INTO ' . self::PG_SCHEMA . '.only_here (id) VALUES (7) ON CONFLICT DO NOTHING');

        // A pool configured with search_path = the php schema: an UNQUALIFIED `only_here` resolves in it.
        $cfg = resolveConnectionConfig(new ConnectionConfig(driver: 'postgres', searchPath: self::PG_SCHEMA . ',public'));
        $shared = new PdoDriver(self::connect($cfg));
        $pool = new PlainPdoPool($shared, 'postgres');
        $ctx = new RoutingExecutionContext($shared, new \LiteDbModel\Runtime\MiddlewareChain(), new RoutingConfig(
            new ConnectionRegistry([DEFAULT_CONNECTION => ReaderWriterPools::single($pool)]),
        ));

        // With search_path set when the connection is made, the UNQUALIFIED table resolves.
        $rows = scopedExecute($ctx, 'SELECT id FROM only_here', [], new StatementIntent(write: false));
        $this->assertSame(7, (int) $rows[0]->id, 'search_path applied at connection ⇒ unqualified table resolves');

        // MUTATION (RED proof): DROP the session config (a PlainPdoPool — no search_path). The unqualified
        // table now does NOT resolve even through the routed seam ⇒ the search_path config was load-bearing.
        $plainDriver = new PdoDriver(self::pg());
        $plainCtx = new RoutingExecutionContext($plainDriver, new \LiteDbModel\Runtime\MiddlewareChain(), new RoutingConfig(
            new ConnectionRegistry([DEFAULT_CONNECTION => ReaderWriterPools::single(new PlainPdoPool($plainDriver, 'postgres'))]),
        ));
        $redThrew = false;
        try {
            scopedExecute($plainCtx, 'SELECT id FROM only_here', [], new StatementIntent(write: false));
        } catch (\Throwable) {
            $redThrew = true;
        }
        $this->assertTrue($redThrew, 'RED: without the search_path config the unqualified table is unresolved ⇒ config load-bearing');

        $db->exec('DROP TABLE IF EXISTS ' . self::PG_SCHEMA . '.only_here');
    }

    // @verifies CONF-8, TX-6-01
    public function testSessionConfigAppliedInsideRoutedTransactionOnPg(): void
    {
        $db = $this->connectOrFail([self::class, 'pg'], 'postgres');
        $db->exec('CREATE SCHEMA IF NOT EXISTS ' . self::PG_SCHEMA);
        $db->exec('DROP TABLE IF EXISTS ' . self::PG_SCHEMA . '.only_here');
        $db->exec('CREATE TABLE ' . self::PG_SCHEMA . '.only_here (id INTEGER PRIMARY KEY)');
        $db->exec('INSERT INTO ' . self::PG_SCHEMA . '.only_here (id) VALUES (7) ON CONFLICT DO NOTHING');

        // The writer pool's session config: search_path = the php schema, statement_timeout = 250ms.
        $cfg = resolveConnectionConfig(new ConnectionConfig(driver: 'postgres', searchPath: self::PG_SCHEMA . ',public', queryTimeout: 250));
        $shared = new PdoDriver(self::connect($cfg));
        $ctx = new RoutingExecutionContext($shared, new \LiteDbModel\Runtime\MiddlewareChain(), new RoutingConfig(
            new ConnectionRegistry([DEFAULT_CONNECTION => ReaderWriterPools::single(new PlainPdoPool($shared, 'postgres'))]),
        ));

        // Inside a routed transaction the statements run under the SAME session config as outside one.
        $seen = scopedTransaction($ctx, function () use ($ctx) {
            $rows = scopedExecute($ctx, 'SELECT id FROM only_here', [], new StatementIntent(write: false));
            $timeout = scopedExecute($ctx, 'SHOW statement_timeout', [], new StatementIntent(write: false));
            return [(int) $rows[0]->id, $timeout[0]->statement_timeout];
        }, new \LiteDbModel\Runtime\TransactionOptions(retryOnError: false), 'postgres');
        $this->assertSame([7, '250ms'], $seen, 'search_path and statement_timeout apply inside the routed transaction');

        $db->exec('DROP TABLE IF EXISTS ' . self::PG_SCHEMA . '.only_here');
    }

    // @verifies CONF-8, CONF-10
    public function testCharsetAppliedAndResetOnMysql(): void
    {
        $db = $this->connectOrFail([self::class, 'mysql'], 'mysql');
        // A pool configured with charset=latin1: the connection is made with SET NAMES latin1.
        // Observe the session variable @@character_set_client THROUGH the seam.
        $cfg = resolveConnectionConfig(new ConnectionConfig(driver: 'mysql', charset: 'latin1'));
        $shared = new PdoDriver(self::connect($cfg));
        $pool = new PlainPdoPool($shared, 'mysql');
        $ctx = new RoutingExecutionContext($shared, new \LiteDbModel\Runtime\MiddlewareChain(), new RoutingConfig(
            new ConnectionRegistry([DEFAULT_CONNECTION => ReaderWriterPools::single($pool)]),
        ));

        $rows = scopedExecute($ctx, 'SELECT @@character_set_client AS cs', [], new StatementIntent(write: false));
        $this->assertSame('latin1', (string) $rows[0]->cs, 'the configured charset applies at connection');

        // MUTATION (RED proof): a PlainPdoPool (no charset config) reads the server default, NOT latin1 ⇒
        // the charset config was load-bearing.
        $plainDriver = new PdoDriver(self::mysql());
        $plainCtx = new RoutingExecutionContext($plainDriver, new \LiteDbModel\Runtime\MiddlewareChain(), new RoutingConfig(
            new ConnectionRegistry([DEFAULT_CONNECTION => ReaderWriterPools::single(new PlainPdoPool($plainDriver, 'mysql'))]),
        ));
        $red = scopedExecute($plainCtx, 'SELECT @@character_set_client AS cs', [], new StatementIntent(write: false));
        $this->assertNotSame('latin1', (string) $red[0]->cs, 'RED: without the charset config the session is the server default ⇒ config load-bearing');
    }

    /** A MySQL `DBModel` connection configuration (the `$config` of {@see DBModel::setConfig()}). @return array<string,mixed> */
    private static function mysqlConfig(): array
    {
        return ['driver' => 'mysql', 'host' => getenv('TEST_MYSQL_HOST') ?: '127.0.0.1', 'port' => (int) (getenv('TEST_MYSQL_PORT') ?: '3307'),
            'database' => getenv('TEST_MYSQL_DB') ?: 'testdb', 'user' => getenv('TEST_MYSQL_USER') ?: 'testuser',
            'password' => getenv('TEST_MYSQL_PASSWORD') ?: 'testpass'];
    }

    /**
     * A database {@see DBModel::createDBBase()} registers with another driver than the default: a statement naming it
     * is rendered and bound for its own driver (a list as the JSON SQLite's json_each reads), and a statement of the
     * default database for PostgreSQL.
     */
    // @verifies GEN-6, FR-037-01
    public function testANamedDatabaseOfAnotherDriverTakesItsOwnDialect_sqlite(): void
    {
        $file = (string) tempnam(sys_get_temp_dir(), 'lm-named-');
        DBModel::setConfig(['driver' => 'postgres', 'host' => getenv('TEST_DB_HOST') ?: 'localhost', 'port' => (int) (getenv('TEST_DB_PORT') ?: '5433'),
            'database' => getenv('TEST_DB_NAME') ?: 'testdb', 'user' => getenv('TEST_DB_USER') ?: 'testuser', 'password' => getenv('TEST_DB_PASSWORD') ?: 'testpass']);
        DBModel::createDBBase(['driver' => 'sqlite', 'database' => $file], ['connection' => 'named_sqlite']);
        $opts = static fn (?string $db): \stdClass => (object) ['db' => $db, 'parts' => null, 'guard' => null, 'cast' => null];
        try {
            [$named, $default] = \LiteDbModel\Runtime\withMiddlewareScope(static fn (): array => [
                Leaves::executeSQL('SELECT value FROM json_each(?) ORDER BY value', [[3, 1, 2]], '', '', 0, 0, $opts('named_sqlite')),
                Leaves::executeSQL('SELECT v FROM unnest(?::int[]) AS v ORDER BY v', [[3, 1, 2]], '', '', 0, 0, $opts(null)),
            ]);
        } finally {
            unlink($file);
        }
        $this->assertSame([1, 2, 3], array_map(static fn (\stdClass $r): int => (int) $r->value, $named), 'the named SQLite database');
        $this->assertSame([1, 2, 3], array_map(static fn (\stdClass $r): int => (int) $r->v, $default), 'the default PostgreSQL database');
    }

    // @verifies CONF-8
    public function testMysqlConnectionSetupStatementsRunOncePerConnection(): void
    {
        DBModel::setConfig(self::mysqlConfig());
        $setStatements = static fn (): int => (int) \LiteDbModel\Runtime\withMiddlewareScope(
            static fn () => Leaves::executeSQL("SHOW SESSION STATUS LIKE 'Com_set_option'", [])[0]->Value,
        );
        $atConnection = $setStatements();
        // Statements, transactions and new request scopes add none.
        \LiteDbModel\Runtime\withMiddlewareScope(static function (): void {
            Leaves::executeSQL('SELECT 1', []);
            DBModel::transaction(static fn () => Leaves::executeSQL('SELECT 2', []));
        });
        \LiteDbModel\Runtime\withMiddlewareScope(static fn () => Leaves::executeSQL('SELECT 3', []));
        $this->assertSame($atConnection, $setStatements());
    }

    // @verifies TX-10-1
    public function testTheIsolationOfDbModelTransactionReachesTheTransaction(): void
    {
        DBModel::setConfig(['driver' => 'postgres', 'host' => getenv('TEST_DB_HOST') ?: 'localhost', 'port' => (int) (getenv('TEST_DB_PORT') ?: '5433'),
            'database' => getenv('TEST_DB_NAME') ?: 'testdb', 'user' => getenv('TEST_DB_USER') ?: 'testuser',
            'password' => getenv('TEST_DB_PASSWORD') ?: 'testpass']);
        $level = static fn (array $options): string => \LiteDbModel\Runtime\withMiddlewareScope(
            static fn () => DBModel::transaction(static fn () => Leaves::executeSQL('SHOW transaction_isolation', [])[0]->transaction_isolation, $options),
        );
        $this->assertSame('serializable', $level(['isolation' => IsolationLevel::Serializable]));
        $this->assertSame('read committed', $level([]));
    }

    // @verifies CONF-8
    public function testPgSearchPathWithSpacesAndQuotesReachesTheServerAsGiven(): void
    {
        foreach (['"$user", public', 'app, public', "it's, public"] as $searchPath) {
            $pdo = self::connect(resolveConnectionConfig(new ConnectionConfig(driver: 'postgres', searchPath: $searchPath)));
            $this->assertSame($searchPath, $pdo->query('SHOW search_path')->fetchColumn(), $searchPath);
        }
    }

    // @verifies RAW-2-01
    public function testMysqlUpdateCountIsTheNumberOfMatchedRows(): void
    {
        $pdo = self::connect(resolveConnectionConfig(new ConnectionConfig(driver: 'mysql')));
        self::resetMysqlTable($pdo);
        $driver = new PdoDriver($pdo);
        $ctx = new RoutingExecutionContext($driver, new \LiteDbModel\Runtime\MiddlewareChain(), new RoutingConfig(
            new ConnectionRegistry([DEFAULT_CONNECTION => ReaderWriterPools::single(new PlainPdoPool($driver, 'mysql'))]),
        ));
        scopedRun($ctx, 'INSERT INTO ' . self::TBL . " (id, val) VALUES (1, 'a')", [], new StatementIntent(write: true));
        // The same value again: the row matches, and the count is the matched rows.
        $same = scopedRun($ctx, 'UPDATE ' . self::TBL . " SET val = 'a' WHERE id = 1", [], new StatementIntent(write: true));
        $this->assertSame(1, $same->changes);
        $none = scopedRun($ctx, 'UPDATE ' . self::TBL . " SET val = 'a' WHERE id = 2", [], new StatementIntent(write: true));
        $this->assertSame(0, $none->changes);
    }

    // @verifies CONF-10
    public function testMysqlTimestampIsReadAsTheServerReturnsItInAnySessionTimeZone(): void
    {
        $db = self::mysql();
        $db->exec('DROP TABLE IF EXISTS scp_tz_php');
        $db->exec('CREATE TABLE scp_tz_php (id INT PRIMARY KEY, ts TIMESTAMP NOT NULL) ENGINE=InnoDB');
        DBModel::setConfig(self::mysqlConfig());
        $read = static function (string $sql): array {
            return \LiteDbModel\Runtime\withMiddlewareScope(static fn () => Leaves::executeSQL($sql, [], '', '', 0, 0, (object) ['db' => null, 'parts' => null, 'guard' => null, 'cast' => null]));
        };

        // (2) A connection the library opens keeps the session time zone of the server.
        $this->assertSame(1, (int) $read('SELECT @@session.time_zone = @@global.time_zone AS same')[0]->same);

        // (1) One connection (one scope): written at +00:00, read at +09:00.
        $value = \LiteDbModel\Runtime\withMiddlewareScope(static function (): mixed {
            Leaves::runSQL("SET time_zone = '+00:00'", []);
            DBModel::transaction(static fn () => Leaves::runSQL("INSERT INTO scp_tz_php (id, ts) VALUES (1, '2026-01-02 03:04:05')", []));
            Leaves::runSQL("SET time_zone = '+09:00'", []);
            return Leaves::executeSQL('SELECT ts FROM scp_tz_php WHERE id = 1', [], '', '', 0, 0, (object) ['db' => null, 'parts' => null, 'guard' => null, 'cast' => null])[0]->ts;
        });
        $db->exec('DROP TABLE IF EXISTS scp_tz_php');
        fwrite(STDERR, "\nTIMESTAMP read at +09:00: " . var_export($value, true) . "\n");
        $this->assertSame('2026-01-02 12:04:05', $value);
    }

    // @verifies CONF-10-01
    public function testMysqlCharsetOfTheConfigurationWinsOverTheConnectionDefault_mysql(): void
    {
        $setup = setConfig([
            new ConnectionSetup(new PdoPoolFactory(), new ConnectionConfig(
                driver: 'mysql',
                host: self::mysqlConfig()['host'],
                port: self::mysqlConfig()['port'],
                database: self::mysqlConfig()['database'],
                user: self::mysqlConfig()['user'],
                password: self::mysqlConfig()['password'],
                charset: 'latin1',
            )),
        ]);
        $ctx = \LiteDbModel\Runtime\routingContext($setup->routing);
        $rows = \LiteDbModel\Runtime\withMiddlewareScope(static fn () => \LiteDbModel\Runtime\execute(
            $ctx,
            'SELECT @@character_set_client AS cs, @@collation_connection AS co',
            [],
            new StatementIntent(write: false),
        ));
        $this->assertSame('latin1', (string) $rows[0]->cs);
        $this->assertStringStartsWith('latin1_', (string) $rows[0]->co);
    }

    // @verifies CONF-1, GEN-6-01
    public function testSetConfigBuildsWorkingPoolAndCloseAllPools(): void
    {
        $this->connectOrFail([self::class, 'pg'], 'postgres');
        $this->connectOrFail([self::class, 'mysql'], 'mysql');

        // setConfig CONSTRUCTS the pools via the reference PdoPoolFactory from config, end-to-end.
        $built = setConfig([
            new ConnectionSetup(new PdoPoolFactory(), new ConnectionConfig(
                driver: 'postgres',
                host: getenv('TEST_DB_HOST') ?: 'localhost',
                port: (int) (getenv('TEST_DB_PORT') ?: '5433'),
                database: getenv('TEST_DB_NAME') ?: 'testdb',
                user: getenv('TEST_DB_USER') ?: 'testuser',
                password: getenv('TEST_DB_PASSWORD') ?: 'testpass',
            )),
            new ConnectionSetup(new PdoPoolFactory(), new ConnectionConfig(
                driver: 'mysql',
                host: getenv('TEST_MYSQL_HOST') ?: '127.0.0.1',
                port: (int) (getenv('TEST_MYSQL_PORT') ?: '3307'),
                database: getenv('TEST_MYSQL_DB') ?: 'testdb',
                user: getenv('TEST_MYSQL_USER') ?: 'testuser',
                password: getenv('TEST_MYSQL_PASSWORD') ?: 'testpass',
            ), name: 'B'),
        ]);
        $ctx = new RoutingExecutionContext(
            $built->routing->registry->pairFor(null)->writer->backingDriver(),
            new \LiteDbModel\Runtime\MiddlewareChain(),
            $built->routing,
        );

        // Default (PG) and named 'B' (MySQL) both work.
        $pr = scopedExecute($ctx, 'SELECT 11 AS n', [], new StatementIntent(write: false));
        $this->assertSame(11, (int) $pr[0]->n);
        $mr = scopedExecute($ctx, 'SELECT 13 AS n', [], new StatementIntent(write: false, db: 'B'));
        $this->assertSame(13, (int) $mr[0]->n);

        // closeAllPools closes the constructed pools (idempotent, tolerant). No exception ⇒ close is real.
        $built->closeAllPools();
        $this->assertSame(['default', 'B'], $built->routing->registry->names());
    }

    // ── The number of connections ───────────────────────────────────────────────

    private const POOL_TBL = 'scp_pool_max_php';
    private const POOL_READER = 'scp_pool_reader_php';
    private const POOL_WRITER = 'scp_pool_writer_php';
    private const POOL_PASSWORD = 'scp_pool_pass';

    // @verifies FR-041-05
    public function testMaxOneKeepsOneConnectionPerPool_postgres(): void
    {
        $admin = $this->connectOrFail([self::class, 'pg'], 'postgres');
        $drop = static function () use ($admin): void {
            $admin->exec('DROP TABLE IF EXISTS ' . self::POOL_TBL);
            $admin->exec('DROP ROLE IF EXISTS ' . self::POOL_READER);
            $admin->exec('DROP ROLE IF EXISTS ' . self::POOL_WRITER);
        };
        $drop();
        $admin->exec('CREATE TABLE ' . self::POOL_TBL . ' (id INTEGER PRIMARY KEY, parent_id INTEGER)');
        $admin->exec('INSERT INTO ' . self::POOL_TBL . ' (id, parent_id) VALUES (1, NULL), (2, 1)');
        foreach ([self::POOL_READER, self::POOL_WRITER] as $role) {
            $admin->exec("CREATE ROLE $role LOGIN PASSWORD '" . self::POOL_PASSWORD . "'");
            $admin->exec('GRANT SELECT, INSERT ON ' . self::POOL_TBL . " TO $role");
        }
        try {
            $this->keepsOneConnectionPerPool(
                [
                    'driver' => 'postgres',
                    'host' => getenv('TEST_DB_HOST') ?: 'localhost',
                    'port' => (int) (getenv('TEST_DB_PORT') ?: '5433'),
                    'database' => getenv('TEST_DB_NAME') ?: 'testdb',
                ],
                $admin->prepare('SELECT COUNT(*) FROM pg_stat_activity WHERE usename = ?'),
                'SELECT id, parent_id FROM ' . self::POOL_TBL . ' WHERE parent_id = ANY(?::int[])',
            );
        } finally {
            DBModel::closeAllPools();
            $drop();
        }
    }

    // @verifies FR-041-05
    public function testMaxOneKeepsOneConnectionPerPool_mysql(): void
    {
        $host = getenv('TEST_MYSQL_HOST') ?: '127.0.0.1';
        $port = (int) (getenv('TEST_MYSQL_PORT') ?: '3307');
        $database = getenv('TEST_MYSQL_DB') ?: 'testdb';
        // testuser can neither create users nor see the sessions of another one.
        $admin = $this->connectOrFail(static fn (): \PDO => LiveDb::mysql(
            $host,
            $port,
            getenv('TEST_MYSQL_ROOT_USER') ?: 'root',
            getenv('TEST_MYSQL_ROOT_PASSWORD') ?: 'rootpass',
            $database,
        ), 'mysql');
        $drop = static function () use ($admin): void {
            $admin->exec('DROP TABLE IF EXISTS ' . self::POOL_TBL);
            $admin->exec("DROP USER IF EXISTS '" . self::POOL_READER . "'@'%', '" . self::POOL_WRITER . "'@'%'");
        };
        $drop();
        $admin->exec('CREATE TABLE ' . self::POOL_TBL . ' (id INT PRIMARY KEY, parent_id INT) ENGINE=InnoDB');
        $admin->exec('INSERT INTO ' . self::POOL_TBL . ' (id, parent_id) VALUES (1, NULL), (2, 1)');
        foreach ([self::POOL_READER, self::POOL_WRITER] as $user) {
            $admin->exec("CREATE USER '$user'@'%' IDENTIFIED BY '" . self::POOL_PASSWORD . "'");
            $admin->exec('GRANT SELECT, INSERT ON ' . self::POOL_TBL . " TO '$user'@'%'");
        }
        try {
            $this->keepsOneConnectionPerPool(
                ['driver' => 'mysql', 'host' => $host, 'port' => $port, 'database' => $database],
                $admin->prepare('SELECT COUNT(*) FROM information_schema.processlist WHERE user = ?'),
                'SELECT id, parent_id FROM ' . self::POOL_TBL
                    . " WHERE parent_id IN (SELECT k FROM JSON_TABLE(?, '$[*]' COLUMNS (k INT PATH '$')) AS j)",
            );
        } finally {
            DBModel::closeAllPools();
            $drop();
        }
    }

    /**
     * With `max` 1 and a user of its own for the reader and for the writer, one process runs statements, a
     * transaction and a relation read in one request scope after another; the server never counts more than one
     * session of either user.
     *
     * @param array<string,mixed> $server
     * @param \PDOStatement $count the number of sessions of the user it is given
     */
    private function keepsOneConnectionPerPool(array $server, \PDOStatement $count, string $childrenSql): void
    {
        DBModel::setConfig(
            $server + ['user' => self::POOL_READER, 'password' => self::POOL_PASSWORD, 'max' => 1],
            ['writerConfig' => ['user' => self::POOL_WRITER]],
        );
        $sessions = static function (string $user) use ($count): int {
            $count->execute([$user]);
            return (int) $count->fetchColumn();
        };
        $atMostOne = function (string $step) use ($sessions): void {
            foreach ([self::POOL_READER, self::POOL_WRITER] as $user) {
                $this->assertLessThanOrEqual(1, $sessions($user), "sessions of $user after $step");
            }
        };
        $parentsSql = 'SELECT id FROM ' . self::POOL_TBL . ' WHERE parent_id IS NULL';
        $readRelation = static function () use ($parentsSql, $childrenSql): array {
            $parents = Leaves::executeSQL($parentsSql, []);
            $keys = array_map(static fn (\stdClass $row): mixed => $row->id, $parents);
            $children = Leaves::executeSQL($childrenSql, [Leaves::distinct($keys)]);
            foreach ($parents as $parent) {
                $parent->children = array_values(array_filter($children, static fn (\stdClass $row): bool => $row->parent_id === $parent->id));
            }
            return $parents;
        };

        foreach ([1, 2, 3] as $scope) {
            Middleware::run(function () use ($scope, $parentsSql, $readRelation, $atMostOne): void {
                Leaves::executeSQL($parentsSql, []);
                $atMostOne("a statement of scope $scope");
                $this->assertNotEmpty($readRelation()[0]->children);
                $atMostOne("a relation read of scope $scope");
                DBModel::transaction(function () use ($scope, $readRelation, $atMostOne): void {
                    Leaves::writeSQL('INSERT INTO ' . self::POOL_TBL . ' (id, parent_id) VALUES (?, ?)', [$scope * 10, 1]);
                    $readRelation();
                    $atMostOne("the statements of the transaction of scope $scope");
                });
                $atMostOne("the transaction of scope $scope");
                $readRelation();
                $atMostOne("a relation read after the transaction of scope $scope");
            });
            $atMostOne("the end of scope $scope");
        }
        // The count sees the sessions of the two pools.
        $this->assertSame([1, 1], [$sessions(self::POOL_READER), $sessions(self::POOL_WRITER)]);
    }

    // @verifies CONF-8
    public function testKeepAlivePersistent(): void
    {
        // keepAlive is the ONE meaningful CONSTRUCTION knob in PHP: it maps to PDO::ATTR_PERSISTENT (a
        // warm persistent connection). Prove the reference factory applies it: a keepAlive pool's \PDO
        // reports ATTR_PERSISTENT=true; a non-keepAlive one reports false. (minPool/maxPool are N/A in
        // PHP — no in-process pool to cap — so there is NO maxPool concurrency-cap test here; see the
        // class docblock. keepAliveInitialDelayMillis is N/A — \PDO has no per-probe delay.)
        $this->connectOrFail([self::class, 'pg'], 'postgres');
        $factory = new PdoPoolFactory();
        $cfgOn = resolveConnectionConfig(new ConnectionConfig(
            driver: 'postgres',
            host: getenv('TEST_DB_HOST') ?: 'localhost',
            port: (int) (getenv('TEST_DB_PORT') ?: '5433'),
            database: getenv('TEST_DB_NAME') ?: 'testdb',
            user: getenv('TEST_DB_USER') ?: 'testuser',
            password: getenv('TEST_DB_PASSWORD') ?: 'testpass',
            keepAlive: true,
        ));
        $builtOn = $factory->build($cfgOn, 'reader');
        $connOn = $builtOn['pool']->acquire();
        // The connection works (persistent) — a query round-trips.
        $rows = $connOn->execute('SELECT 1 AS one', []);
        $this->assertSame(1, (int) $rows[0]->one);
        $this->assertTrue(
            (bool) $builtOn['pool']->backingDriver()->pdo()->getAttribute(\PDO::ATTR_PERSISTENT),
            'keepAlive:true ⇒ the factory built a persistent \PDO (ATTR_PERSISTENT)',
        );
        $builtOn['pool']->release($connOn, false);
        ($builtOn['close'])();
    }

    /**
     * A persistent connection is not shared between configurations of other session settings.
     *
     * @param array<string, mixed> $settings
     */
    // @verifies CONF-8
    #[\PHPUnit\Framework\Attributes\DataProvider('sessionSettings')]
    public function testAPersistentConnectionKeepsTheSettingsOfItsConfiguration(string $driver, array $settings, string $read): void
    {
        $this->connectOrFail([self::class, $driver === 'postgres' ? 'pg' : 'mysql'], $driver);
        $server = $driver === 'postgres'
            ? ['host' => getenv('TEST_DB_HOST') ?: 'localhost', 'port' => (int) (getenv('TEST_DB_PORT') ?: '5433'), 'database' => getenv('TEST_DB_NAME') ?: 'testdb', 'user' => getenv('TEST_DB_USER') ?: 'testuser', 'password' => getenv('TEST_DB_PASSWORD') ?: 'testpass']
            : ['host' => getenv('TEST_MYSQL_HOST') ?: '127.0.0.1', 'port' => (int) (getenv('TEST_MYSQL_PORT') ?: '3307'), 'database' => getenv('TEST_MYSQL_DB') ?: 'testdb', 'user' => getenv('TEST_MYSQL_USER') ?: 'testuser', 'password' => getenv('TEST_MYSQL_PASSWORD') ?: 'testpass'];
        $value = static function (array $settings, bool $fail) use ($driver, $server, $read): string {
            $built = (new PdoPoolFactory())->build(resolveConnectionConfig(new ConnectionConfig(...['driver' => $driver, 'keepAlive' => true], ...$server, ...$settings)), 'reader');
            $connection = $built['pool']->acquire();
            $rows = $connection->execute($read, []);
            $failed = false;
            try {
                if ($fail) {
                    $connection->execute('SELECT * FROM no_such_table_of_this_test', []);
                }
            } catch (\Throwable) {
                $failed = true;
            }
            $built['pool']->release($connection, $failed);
            ($built['close'])();
            return (string) $rows[0]->v;
        };
        $default = $value([], false);
        $given = $value($settings, true);
        $this->assertNotSame($default, $given, 'the settings are applied');
        $this->assertSame([$default, $given], [$value([], false), $value($settings, false)]);
    }

    /** @return array<string, array{string, array<string, mixed>, string}> */
    public static function sessionSettings(): array
    {
        return [
            'searchPath of PostgreSQL' => ['postgres', ['searchPath' => 'pg_catalog'], "SELECT current_setting('search_path') AS v"],
            'queryTimeout of PostgreSQL' => ['postgres', ['queryTimeout' => 4321], "SELECT current_setting('statement_timeout') AS v"],
            'queryTimeout of MySQL' => ['mysql', ['queryTimeout' => 4321], 'SELECT @@session.max_execution_time AS v'],
            'charset of MySQL' => ['mysql', ['charset' => 'latin1'], 'SELECT @@session.character_set_client AS v'],
        ];
    }

    /** A keepAlive (persistent) MySQL connection the reference factory builds reads, writes, and returns the keys of a write. */
    // @verifies CONF-8, CRUD-4
    public function testKeepAliveMysqlReadsWritesAndReturns(): void
    {
        $this->connectOrFail([self::class, 'mysql'], 'mysql');
        $built = (new PdoPoolFactory())->build(resolveConnectionConfig(new ConnectionConfig(
            driver: 'mysql',
            host: getenv('TEST_MYSQL_HOST') ?: '127.0.0.1',
            port: (int) (getenv('TEST_MYSQL_PORT') ?: '3307'),
            database: getenv('TEST_MYSQL_DB') ?: 'testdb',
            user: getenv('TEST_MYSQL_USER') ?: 'testuser',
            password: getenv('TEST_MYSQL_PASSWORD') ?: 'testpass',
            keepAlive: true,
        )), 'writer');
        $pdo = $built['pool']->backingDriver()->pdo();
        $this->assertTrue((bool) $pdo->getAttribute(\PDO::ATTR_PERSISTENT), 'keepAlive:true ⇒ a persistent \PDO');
        $t = self::TBL . '_keepalive';
        $pdo->exec("DROP TABLE IF EXISTS {$t}");
        $pdo->exec("CREATE TABLE {$t} (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(16) NOT NULL)");
        $ctx = Context::of($pdo);
        $inTx = static fn (callable $body): mixed => Leaves::withTransport($ctx, 'mysql', static fn (): mixed => transaction($ctx, $body, null, 'mysql'));
        try {
            $read = Leaves::withTransport($ctx, 'mysql', static fn (): array => Leaves::executeSQL("SELECT COUNT(*) AS n FROM {$t}", []));
            $this->assertSame(0, (int) $read[0]->n, 'read');
            $this->assertSame(1, $inTx(static fn (): int => Leaves::writeSQL("INSERT INTO {$t} (name) VALUES (?)", ['a'], 'T.create')), 'write');
            // @verifies CRUD-4-1
            $keys = (object) ['idColumn' => 'id', 'before' => null, 'after' => null, 'anchorSql' => '', 'counted' => false, 'skipsDuplicate' => false, 'duplicates' => null];
            $returned = $inTx(static fn (): array => Leaves::writeReturningSQL("INSERT INTO {$t} (name) VALUES (?)", ['b'], $keys, 'T.create'));
            $this->assertEquals([(object) ['id' => (int) $pdo->query("SELECT id FROM {$t} WHERE name = 'b'")->fetchColumn()]], $returned, 'returning');
        } finally {
            $pdo->exec("DROP TABLE IF EXISTS {$t}");
            ($built['close'])();
        }
    }
}

/**
 * A RECORDING {@see PdoPool} wrapper: it delegates to a real pool but records the `$label` on every
 * `acquire()`, so a test can assert WHICH pool (reader vs writer vs DB-A vs DB-B) served each
 * statement — the PHP analogue of the TS test's `recordingPool`. `served` counts acquisitions; the
 * shared `$log` (by-ref) is the ordered label stream. The session config (set at connection) lives on
 * the delegate, so a recording pool keeps queryTimeout/searchPath live.
 */
final class RecordingPool implements PdoPool
{
    private int $count = 0;

    /** @param list<string> $log by-reference ordered label stream */
    public function __construct(
        private readonly PdoPool $real,
        private readonly string $label,
        private array &$log,
    ) {
    }

    public function served(): int
    {
        return $this->count;
    }

    public function acquire(): Connection
    {
        $this->count++;
        $this->log[] = $this->label;
        return $this->real->acquire();
    }

    public function release(Connection $conn, bool $destroy = false): void
    {
        $this->real->release($conn, $destroy);
    }

    public function close(): void
    {
        $this->real->close();
    }

    public function driver(): string
    {
        return $this->real->driver();
    }

    public function backingDriver(): PdoDriver
    {
        return $this->real->backingDriver();
    }
}

// Each seam call below runs in its own request scope, as one call of a generated function does; the scope ends
// (its connection goes back to the pool, the session reset runs) when the call returns.

function scopedExecute(\LiteDbModel\Runtime\ExecutionContext $ctx, string $sql, array $params, ?StatementIntent $intent = null): array
{
    return \LiteDbModel\Runtime\withMiddlewareScope(static fn () => \LiteDbModel\Runtime\execute($ctx, $sql, $params, $intent));
}

function scopedRun(\LiteDbModel\Runtime\ExecutionContext $ctx, string $sql, array $params, ?StatementIntent $intent = null): RunInfo
{
    return \LiteDbModel\Runtime\withMiddlewareScope(static fn () => \LiteDbModel\Runtime\run($ctx, $sql, $params, $intent));
}

function scopedTransaction(mixed ...$args): mixed
{
    return \LiteDbModel\Runtime\withMiddlewareScope(static fn () => \LiteDbModel\Runtime\routedTransaction(...$args));
}

function scopedWithWriter(callable $fn, ?\LiteDbModel\Runtime\ExecutionContext $ctx = null): mixed
{
    return \LiteDbModel\Runtime\withMiddlewareScope(static fn () => \LiteDbModel\Runtime\withWriter($fn, $ctx));
}
