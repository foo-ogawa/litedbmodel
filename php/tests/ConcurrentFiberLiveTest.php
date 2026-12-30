<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\ConcurrentFiberError;
use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\Middleware;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\use_;

/**
 * A Fiber that stops in a transaction, a `withWriter` or a request scope: nothing else runs in it meanwhile, and nothing of it is left
 * behind. One that does not stop is part of what it was started in.
 */
final class ConcurrentFiberLiveTest extends TestCase
{
    /** @var list<string> */
    private array $files = [];
    /** @var \ArrayObject<int, string> the statements sent, in their order */
    private \ArrayObject $sent;

    protected function setUp(): void
    {
        $this->sent = new \ArrayObject();
    }

    /** @return array<string, array{string}> */
    public static function servers(): array
    {
        return ['postgres' => ['postgres'], 'mysql' => ['mysql']];
    }

    protected function tearDown(): void
    {
        DBModel::closeAllPools();
        foreach ($this->files as $file) {
            unlink($file);
        }
        $this->files = [];
    }

    /** @return array<string, mixed> */
    private function config(string $kind): array
    {
        if ($kind === 'sqlite') {
            return ['driver' => 'sqlite', 'database' => $this->files[] = (string) tempnam(sys_get_temp_dir(), 'lm-')];
        }
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB integration test skipped');
        }
        $env = static fn (string $name, string $default): string => getenv($name) ?: $default;
        return $kind === 'postgres'
            ? [
                'driver' => 'postgres', 'host' => $env('TEST_DB_HOST', '127.0.0.1'), 'port' => (int) $env('TEST_DB_PORT', '5433'),
                'user' => $env('TEST_DB_USER', 'testuser'), 'password' => $env('TEST_DB_PASSWORD', 'testpass'), 'database' => $env('TEST_DB_NAME', 'testdb'),
            ]
            : [
                'driver' => 'mysql', 'host' => $env('TEST_MYSQL_HOST', '127.0.0.1'), 'port' => (int) $env('TEST_MYSQL_PORT', '3307'),
                'user' => $env('TEST_MYSQL_USER', 'testuser'), 'password' => $env('TEST_MYSQL_PASSWORD', 'testpass'), 'database' => $env('TEST_MYSQL_DATABASE', 'testdb'),
            ];
    }

    /** Run `$body` in a request on `$kind`, with an empty table, and the statements it sends in `$sent`. */
    private function request(string $kind, callable $body): void
    {
        DBModel::setConfig($this->config($kind));
        Middleware::run(function () use ($body): void {
            DBModel::execute('DROP TABLE IF EXISTS fiber_rows');
            DBModel::execute('CREATE TABLE fiber_rows (id INT PRIMARY KEY)');
            try {
                $sent = $this->sent;
                $off = use_(createMiddleware(['execute' => static function (callable $next, string $sql, array $params) use ($sent): mixed {
                    $sent[] = $sql;
                    return $next($sql, $params);
                }]));
                $body();
                $off();
            } finally {
                DBModel::execute('DROP TABLE fiber_rows');
            }
        });
    }

    private static function insert(int $id, ?string $db = null): void
    {
        DBModel::execute("INSERT INTO fiber_rows VALUES ({$id})", [], $db);
    }

    /** @return list<int> */
    private static function ids(): array
    {
        return array_map(static fn (object $row): int => (int) $row->id, DBModel::query('SELECT id FROM fiber_rows ORDER BY id'));
    }

    /** A Fiber that runs `$body` in a transaction, and stops in it once; `$undo` rolls it back. */
    private static function inTransaction(callable $body, bool $undo = false): \Fiber
    {
        $fiber = new \Fiber(static function () use ($body, $undo): void {
            try {
                DBModel::transaction(static function () use ($body, $undo): void {
                    $body();
                    \Fiber::suspend();
                    $undo && throw new \DomainException('undo');
                });
            } catch (\DomainException) {
            }
        });
        $fiber->start();
        return $fiber;
    }

    /** @param callable(): mixed $call */
    private function assertRefused(string $open, callable $call, int $sent = 0): void
    {
        $before = count($this->sent);
        try {
            $call();
        } catch (ConcurrentFiberError $e) {
            $this->assertSame('concurrent_fiber', $e->kind);
            $this->assertStringContainsString($open, $e->getMessage());
            $this->assertCount($before + $sent, $this->sent, 'the statement is not sent');
            return;
        }
        $this->fail('it ran beside the other Fiber');
    }

    // @verifies TX-10, FR-005-04
    #[DataProvider('servers')]
    public function testNothingRunsInTheTransactionOfAStoppedFiber(string $kind): void
    {
        $this->request($kind, function (): void {
            $stopped = self::inTransaction(static fn () => self::insert(1), undo: true);
            $this->assertRefused('a transaction', static fn () => self::insert(2));
            $this->assertRefused('a transaction', static fn () => self::ids());
            $this->assertRefused('a transaction', static fn () => (new \Fiber(static fn () => self::insert(3)))->start());
            $this->assertRefused('a transaction', static fn () => self::inTransaction(static fn () => self::insert(3)));
            $this->assertRefused('a transaction', static fn () => DBModel::transaction(static fn () => null));
            $this->assertRefused('a transaction', static fn () => DBModel::withWriter(static fn () => null));
            $stopped->resume();
            self::insert(4);
            $this->assertSame([4], self::ids());
            $this->assertSame(['BEGIN', 'INSERT INTO fiber_rows VALUES (1)', 'ROLLBACK', 'INSERT INTO fiber_rows VALUES (4)'], array_slice($this->sent->getArrayCopy(), 0, 4));
        });
    }

    // @verifies TX-10, FR-005-04
    public function testNothingRunsInTheTransactionOfAStoppedFiber_sqlite(): void
    {
        $this->testNothingRunsInTheTransactionOfAStoppedFiber('sqlite');
    }

    // @verifies TX-10, FR-005-04
    #[DataProvider('servers')]
    public function testAFiberGoesOnInItsTransaction(string $kind): void
    {
        $this->request($kind, function (): void {
            $stopped = self::inTransaction(static function (): void {
                self::insert(1);
                \Fiber::suspend();
                self::insert(2);
            });
            $this->assertRefused('a transaction', static fn () => self::insert(3));
            $stopped->resume();
            $stopped->resume();
            $this->assertTrue($stopped->isTerminated());
            self::inTransaction(static fn () => self::insert(4))->resume();
            $this->assertSame([1, 2, 4], self::ids());
        });
    }

    // @verifies TX-10, FR-005-04
    public function testAFiberGoesOnInItsTransaction_sqlite(): void
    {
        $this->testAFiberGoesOnInItsTransaction('sqlite');
    }

    /** A Fiber given up in its transaction is destroyed: the transaction is undone, and the next statements run. */
    // @verifies TX-10
    #[DataProvider('servers')]
    public function testTheTransactionOfAFiberGivenUpIsUndone(string $kind): void
    {
        $this->request($kind, function (): void {
            $stopped = self::inTransaction(static fn () => self::insert(1));
            unset($stopped);
            gc_collect_cycles();
            self::insert(2);
            $this->assertSame([2], self::ids());
        });
    }

    // @verifies TX-10
    public function testTheTransactionOfAFiberGivenUpIsUndone_sqlite(): void
    {
        $this->testTheTransactionOfAFiberGivenUpIsUndone('sqlite');
    }

    // @verifies TX-10
    #[DataProvider('servers')]
    public function testAFiberThatDoesNotStopIsPartOfTheTransactionItWasStartedIn(string $kind): void
    {
        $this->request($kind, function (): void {
            $run = static function (callable $body): void {
                (new \Fiber($body))->start();
            };
            DBModel::transaction(static function () use ($run): void {
                $run(static fn () => self::insert(1));
                $run(static fn () => DBModel::transaction(static fn () => self::insert(2)));
                self::insert(3);
            });
            try {
                DBModel::transaction(static function () use ($run): void {
                    $run(static fn () => self::insert(4));
                    throw new \DomainException('undo');
                });
            } catch (\DomainException) {
            }
            // The Fiber of the transaction runs another, and does not stop itself.
            self::inTransaction(static fn () => $run(static fn () => self::insert(5)))->resume();
            $this->assertSame([1, 2, 3, 5], self::ids());
        });
    }

    // @verifies TX-10
    public function testAFiberThatDoesNotStopIsPartOfTheTransactionItWasStartedIn_sqlite(): void
    {
        $this->testAFiberThatDoesNotStopIsPartOfTheTransactionItWasStartedIn('sqlite');
    }

    /** The one around it is rolled back, for its COMMIT is refused; the Fiber fails when it goes on, and the next statements run. */
    // @verifies TX-10
    #[DataProvider('servers')]
    public function testATransactionDoesNotEndWhileAFiberIsStoppedInOneInside(string $kind): void
    {
        $this->request($kind, function (): void {
            $inner = null;
            $child = null;
            $this->assertRefused('a transaction', static function () use (&$inner, &$child): void {
                DBModel::transaction(static function () use (&$inner, &$child): void {
                    $inner = self::inTransaction(static function () use (&$child): void {
                        \Fiber::suspend();
                        try {
                            (new \Fiber(static fn () => self::insert(5)))->start();
                        } catch (ConcurrentFiberError $e) {
                            $child = $e->getMessage();
                        }
                        self::insert(1);
                    });
                });
            }, sent: 2); // the BEGIN and the ROLLBACK
            $this->assertRefused('a transaction', static fn () => self::insert(2));
            $this->assertRefused('ended meanwhile', static fn () => $inner->resume());
            $this->assertStringContainsString('ended meanwhile', (string) $child, 'in a Fiber it starts, too');
            self::insert(3);
            $this->assertSame([3], self::ids());
            DBModel::transaction(static fn () => self::insert(4));
            $this->assertSame([3, 4], self::ids());
        });
    }

    // @verifies TX-10
    public function testATransactionDoesNotEndWhileAFiberIsStoppedInOneInside_sqlite(): void
    {
        $this->testATransactionDoesNotEndWhileAFiberIsStoppedInOneInside('sqlite');
    }

    // @verifies TX-10, RW-3
    public function testNothingRunsInTheWithWriterOfAStoppedFiber_sqlite(): void
    {
        $this->request('sqlite', function (): void {
            $reads = new \Fiber(static fn () => DBModel::withWriter(static function (): array {
                \Fiber::suspend();
                return self::ids();
            }));
            $reads->start();
            $this->assertRefused('a withWriter', static fn () => DBModel::transaction(static fn () => self::insert(1)));
            $reads->resume();
            $this->assertSame([], $reads->getReturn());
            DBModel::transaction(static fn () => self::insert(1));
            $this->assertSame([1], self::ids());
        });
    }

    /** A Fiber of a request is part of it, and may stop outside a transaction. */
    // @verifies REQ-2
    public function testAFiberOfARequestRunsItsStatements_sqlite(): void
    {
        $this->request('sqlite', function (): void {
            $child = new \Fiber(static function (): array {
                self::insert(1);
                \Fiber::suspend();
                return self::ids();
            });
            $child->start();
            self::insert(2);
            $child->resume();
            $this->assertSame([1, 2], $child->getReturn());
        });
    }

    /** @return array<string, array{string}> */
    public static function scopes(): array
    {
        return ['run' => ['run'], 'withTransport' => ['withTransport']];
    }

    // @verifies REQ-2
    #[DataProvider('scopes')]
    public function testARequestDoesNotJoinThatOfAStoppedFiber_sqlite(string $scope): void
    {
        DBModel::setConfig($this->config('sqlite'));
        $ran = new \ArrayObject();
        $open = $scope === 'run'
            ? Middleware::run(...)
            : static fn (callable $body): mixed => Leaves::withTransport(new \PDO('sqlite::memory:'), 'sqlite', $body);
        $request = static fn (string $name): \Fiber => new \Fiber(static fn (): array => $open(static function () use ($name, $ran): array {
            $ran[] = $name;
            DBModel::execute('CREATE TEMP TABLE mine (name TEXT)'); // of the connection
            DBModel::execute('INSERT INTO mine VALUES (?)', [$name]);
            \Fiber::suspend();
            return array_map(static fn (object $row): string => $row->name, DBModel::query('SELECT name FROM mine'));
        }));
        $first = $request('first');
        $first->start();
        $this->assertRefused('a request scope', static fn () => $request('second')->start());
        $this->assertRefused('a request scope', static fn () => $open(static fn () => null));
        $this->assertRefused('a request scope', static fn () => DBModel::execute('SELECT 1'));
        $first->resume();
        $this->assertSame(['first'], $first->getReturn());
        $this->assertSame(['first'], $ran->getArrayCopy());
        $this->assertSame(1, $open(static fn () => $open(static fn () => 1)), 'one inside the other');
        $inside = new \Fiber(static fn () => $open(static fn () => 2));
        $open(static fn () => $inside->start());
        $this->assertSame(2, $inside->getReturn(), 'in a Fiber that does not stop');
    }

    /** What the scope around it set is put back once, and what it set itself is not left behind. */
    // @verifies REQ-2
    public function testARequestThatEndsAroundAStoppedFiberLeavesNothingBehind_sqlite(): void
    {
        DBModel::setConfig($this->config('sqlite'));
        Middleware::run(static fn () => DBModel::execute('CREATE TABLE fiber_rows (id INT PRIMARY KEY)'));
        $other = new \PDO('sqlite::memory:');
        $other->exec('CREATE TABLE fiber_rows (id INT PRIMARY KEY)');
        $stopped = new \Fiber(static fn () => Leaves::withTransport($other, 'sqlite', static function (): void {
            self::insert(1);
            \Fiber::suspend();
            self::insert(2);
        }));
        Leaves::withTransport(new \PDO('sqlite::memory:'), 'sqlite', static fn () => $stopped->start());
        $this->assertRefused('a request scope', static fn () => Middleware::run(static fn () => self::insert(3)));
        $this->assertRefused('ended meanwhile', static fn () => $stopped->resume());
        Middleware::run(function (): void {
            self::insert(4);
            $this->assertSame([4], self::ids());
        });
        $this->assertSame([1], $other->query('SELECT id FROM fiber_rows')->fetchAll(\PDO::FETCH_COLUMN));
    }
}
