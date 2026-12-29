<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Middleware;
use function LiteDbModel\Runtime\isConnectionError;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/** A connection whose statement took too long, and one that broke, on each server: the scenarios the other languages run too. */
final class BrokenConnectionsLiveTest extends TestCase
{
    use OwnDatabase;

    private const DATABASE = 'scp_broken_connections_php';

    protected function setUp(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB integration test skipped');
        }
    }

    private function session(): int
    {
        return (int) DBModel::query($this->kind === 'postgres' ? 'SELECT pg_backend_pid() AS s' : 'SELECT CONNECTION_ID() AS s')[0]->s;
    }

    // @verifies FR-040-02, FR-040-03
    #[DataProvider('servers')]
    public function testAConnectionIsUsedAgainAfterAStatementOverItsTimeFailed(string $kind): void
    {
        $this->open($kind, ['queryTimeout' => 1]);
        // The limit of MySQL is not one of SLEEP().
        [$slow, $said] = [
            'postgres' => ['SELECT pg_sleep(20)', 'statement timeout'],
            'mysql' => [
                'SELECT COUNT(*) AS n FROM information_schema.COLLATIONS a, information_schema.COLLATIONS b, information_schema.COLLATIONS c'
                    . " WHERE SHA2(CONCAT(a.ID, b.ID, c.ID, RAND()), 256) > ''",
                'maximum statement execution time exceeded',
            ],
        ][$kind];
        Middleware::run(function () use ($slow, $said): void {
            $used = $this->session();
            $from = hrtime(true);
            try {
                DBModel::query($slow);
                $this->fail('the statement did not fail');
            } catch (\PDOException $failure) {
                $this->assertStringContainsString($said, $failure->getMessage());
            }
            $this->assertLessThan(5e9, hrtime(true) - $from);
            $this->assertSame($used, $this->session());
            DBModel::transaction(function () use ($used): void {
                $this->assertSame($used, $this->session());
                DBModel::execute('INSERT INTO t (v) VALUES (1)');
            });
        });
        $this->assertSame([1], $this->see('SELECT v FROM t'));
    }

    private function kill(int $session): void
    {
        $this->outside->query($this->kind === 'postgres' ? "SELECT pg_terminate_backend({$session})" : "KILL {$session}")->closeCursor();
        $alive = $this->kind === 'postgres' ? 'SELECT pid FROM pg_stat_activity WHERE pid = ' : 'SELECT id FROM information_schema.processlist WHERE id = ';
        for ($until = hrtime(true) + 5e9; $this->see($alive . $session) !== [];) {
            $this->assertLessThan($until, hrtime(true));
        }
    }

    // @verifies FR-040-01
    #[DataProvider('servers')]
    public function testAConnectionThatBrokeInATransactionTakesTheTransactionWithIt(string $kind): void
    {
        $this->open($kind);
        $lost = 0;
        $broke = null;
        try {
            $work = function () use (&$lost): void {
                $used = $this->session();
                DBModel::execute('INSERT INTO t (v) VALUES (1)');
                $this->kill($used);
                foreach ([2, 3] as $v) { // the function goes on after the failures
                    try {
                        DBModel::execute("INSERT INTO t (v) VALUES ({$v})");
                    } catch (\Exception) {
                        $lost++;
                    }
                }
            };
            Middleware::run(static fn () => DBModel::transaction($work));
        } catch (\Exception $broke) {
        }
        $this->assertNotNull($broke);
        $this->assertSame(2, $lost);
        $this->assertSame([], $this->see('SELECT v FROM t'));
    }

    // @verifies FR-040-01, FR-040-04, TX-16
    #[DataProvider('servers')]
    public function testAConnectionKeptForTheNextRequestIsNotUsedWhenItBroke(string $kind): void
    {
        $uses = [
            'a read' => fn () => $this->assertEquals([(object) ['v' => 7]], DBModel::query('SELECT 7 AS v')),
            'a write' => static fn () => DBModel::transaction(static fn () => DBModel::execute('INSERT INTO t (v) VALUES (7)'), ['retryOnError' => false]),
            'raw SQL' => static fn () => DBModel::execute('CREATE TABLE u (v INTEGER)'),
        ];
        $this->open($kind, ['keepAlive' => true]);
        $request = fn () => DBModel::setConfig(['keepAlive' => true] + $this->config(self::DATABASE)); // what a request starts with
        foreach ($uses as $name => $next) {
            $kept = Middleware::run(fn (): int => $this->session());
            $request();
            $this->assertSame($kept, Middleware::run(fn (): int => $this->session()), "{$name}: the connection is kept");
            $request();
            $this->kill($kept); // while no request uses it
            usleep(50_000); // the session of PostgreSQL leaves the list before its socket closes
            Middleware::run(function () use ($kept, $name, $next): void {
                $next();
                $this->assertNotSame($kept, $this->session(), $name);
            });
        }
        $this->assertSame([7], $this->see('SELECT v FROM t'));
    }

    // @verifies FR-040-04, TX-8, TX-16
    #[DataProvider('servers')]
    public function testAConnectionThatBrokeBetweenTwoScopesOfAScriptIsNotTheOneOfTheNext(string $kind): void
    {
        $uses = [
            'a read' => fn () => $this->assertEquals([], DBModel::query('SELECT v FROM t WHERE v IN (?, ?)', [1, 2])),
            'a count' => fn () => $this->assertEquals([(object) ['n' => 0]], DBModel::query('SELECT COUNT(*) AS n FROM t')),
            'a write' => static fn () => DBModel::transaction(static fn () => DBModel::execute('INSERT INTO t (v) VALUES (7)'), ['retryOnError' => false]),
        ];
        $this->open($kind);
        foreach ($uses as $name => $next) {
            $used = Middleware::run(fn (): int => $this->session());
            $this->kill($used);
            usleep(50_000);
            Middleware::run(function () use ($used, $name, $next): void {
                $next();
                $this->assertNotSame($used, $this->session(), $name);
            });
        }
        $this->assertSame([7], $this->see('SELECT v FROM t'));
    }

    // @verifies FR-040-04, TX-8, TX-16
    #[DataProvider('servers')]
    public function testAStatementThatIsNotSentAgainFailsOnceAndWritesNothing(string $kind): void
    {
        $statements = [
            'a read that calls a function' => ['SELECT COALESCE(MAX(v), 0) AS n FROM t', 0],
            'a write outside a transaction' => ['CREATE TABLE u (v INTEGER)', 1],
        ];
        $this->open($kind);
        foreach ($statements as $name => [$sql, $tables]) {
            $made = "SELECT COUNT(*) FROM information_schema.tables WHERE table_name = 'u' AND table_schema = "
                . ($kind === 'postgres' ? 'current_schema()' : 'DATABASE()');
            $this->kill(Middleware::run(fn (): int => $this->session()));
            usleep(50_000);
            Middleware::run(function () use ($name, $sql): void {
                try {
                    DBModel::execute($sql);
                    $this->fail("{$name} did not fail");
                } catch (\Exception $failure) {
                    $this->assertTrue(isConnectionError($failure), "{$name}: {$failure->getMessage()}");
                }
            });
            $this->assertSame([0], $this->see($made), $name);
            Middleware::run(static fn () => DBModel::execute($sql)); // the next request
            $this->assertSame([$tables], $this->see($made), $name);
        }
    }
}
