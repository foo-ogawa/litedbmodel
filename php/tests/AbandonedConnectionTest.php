<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\ConnectionRegistry;
use LiteDbModel\Runtime\PdoDriver;
use LiteDbModel\Runtime\PlainPdoPool;
use LiteDbModel\Runtime\ReaderWriterPools;
use LiteDbModel\Runtime\RoutingConfig;
use LiteDbModel\Runtime\RoutingExecutionContext;
use LiteDbModel\Runtime\StatementIntent;
use LiteDbModel\Runtime\TransactionOptions;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\execute;
use function LiteDbModel\Runtime\routedTransaction;
use function LiteDbModel\Runtime\routingContext;
use function LiteDbModel\Runtime\run;
use function LiteDbModel\Runtime\withMiddlewareScope;
use const LiteDbModel\Runtime\DEFAULT_CONNECTION;

/**
 * A connection whose transaction could not be ended is not used again: the next statement runs on another one, and nothing
 * of that transaction is saved.
 */
final class AbandonedConnectionTest extends TestCase
{
    private string $file;
    /** The statements the first connection refuses. @var list<string> */
    private array $refused = [];
    private int $opened = 0;

    protected function setUp(): void
    {
        $this->file = (string) tempnam(sys_get_temp_dir(), 'abandoned-');
        (new \PDO("sqlite:{$this->file}"))->exec('CREATE TABLE t (v INTEGER)');
    }

    protected function tearDown(): void
    {
        unlink($this->file);
    }

    /** A driver of the file, whose first connection refuses {@see $refused}. */
    private function driver(): PdoDriver
    {
        $open = function (): \PDO {
            $refused = $this->opened++ === 0 ? $this->refused : [];
            return new class ("sqlite:{$this->file}", $refused) extends \PDO {
                /** @param list<string> $refused */
                public function __construct(string $dsn, private readonly array $refused)
                {
                    parent::__construct($dsn, null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION, \PDO::ATTR_TIMEOUT => 0]);
                }

                /** It says it is a MySQL one: a raw `DELETE … RETURNING` then runs in a transaction of its own. */
                public function getAttribute(int $attribute): mixed
                {
                    return $attribute === \PDO::ATTR_DRIVER_NAME ? 'mysql' : parent::getAttribute($attribute);
                }

                public function prepare(string $query, array $options = []): \PDOStatement|false
                {
                    return parent::prepare(str_replace(' FOR UPDATE', '', $query), $options); // SQLite has none
                }

                public function exec(string $statement): int|false
                {
                    return in_array($statement, $this->refused, true) ? throw new \PDOException("$statement refused") : parent::exec($statement);
                }
            };
        };
        return new PdoDriver($open(), $open);
    }

    /** Run `$test` in one request, on a context over {@see driver()}. */
    private function inRequest(callable $test): void
    {
        $ctx = routingContext(new RoutingConfig(new ConnectionRegistry([DEFAULT_CONNECTION => ReaderWriterPools::single(new PlainPdoPool($this->driver(), 'sqlite'))])));
        withMiddlewareScope(static fn () => $test($ctx));
    }

    // @verifies TX-4
    public function testAFailedRollbackOfATransaction(): void
    {
        $this->refused = ['ROLLBACK'];
        $this->inRequest(function (RoutingExecutionContext $ctx): void {
            try {
                routedTransaction($ctx, static function () use ($ctx): void {
                    run($ctx, 'INSERT INTO t VALUES (1)', []);
                    throw new \DomainException('the function');
                }, null, 'sqlite');
                $this->fail('the transaction succeeded');
            } catch (\DomainException $e) {
                $this->assertSame('the function', $e->getMessage());
            }
            routedTransaction($ctx, static fn () => run($ctx, 'INSERT INTO t VALUES (2)', []), null, 'sqlite');
            $this->assertEquals([(object) ['v' => 2]], execute($ctx, 'SELECT v FROM t', []));
        });
        $this->assertSame(2, $this->opened);
    }

    // @verifies TX-4, TX-10
    public function testATransactionIsRunAgainOnAnotherConnection(): void
    {
        $this->refused = ['ROLLBACK'];
        $this->inRequest(function (RoutingExecutionContext $ctx): void {
            $runs = 0;
            routedTransaction($ctx, static function () use ($ctx, &$runs): void {
                run($ctx, 'INSERT INTO t VALUES (' . ++$runs . ')', []);
                if ($runs === 1) {
                    throw new \RuntimeException('Deadlock found');
                }
            }, new TransactionOptions(retryDurationMs: 0), 'sqlite');
            $this->assertEquals([(object) ['v' => 2]], execute($ctx, 'SELECT v FROM t', []));
        });
    }

    // @verifies TX-4
    public function testAConnectionThatEndedItsTransactionIsKept(): void
    {
        $this->inRequest(function (RoutingExecutionContext $ctx): void {
            try {
                routedTransaction($ctx, static fn () => throw new \DomainException('the function'), null, 'sqlite');
            } catch (\DomainException) {
            }
            execute($ctx, 'SELECT v FROM t', []);
        });
        $this->assertSame(1, $this->opened);
    }

    // @verifies RAW-2-1, TX-4
    public function testADeleteReturningWhoseTransactionCouldNotBeEnded(): void
    {
        foreach (['ROLLBACK' => ['DELETE FROM missing WHERE v = ? RETURNING v', 'no such table'], 'COMMIT' => ['DELETE FROM t WHERE v = ? RETURNING v', 'COMMIT refused']] as $refused => [$delete, $failure]) {
            [$this->refused, $this->opened] = [[$refused], 0];
            (new \PDO("sqlite:{$this->file}"))->exec('INSERT INTO t VALUES (1)');
            $this->inRequest(function (RoutingExecutionContext $ctx) use ($delete, $failure): void {
                try {
                    execute($ctx, $delete, [1], StatementIntent::write());
                    $this->fail('the DELETE succeeded');
                } catch (\PDOException $e) {
                    $this->assertStringContainsString($failure, $e->getMessage());
                }
                run($ctx, 'UPDATE t SET v = 2 WHERE v = ?', [1], StatementIntent::write());
                $this->assertEquals([(object) ['v' => 2]], execute($ctx, 'SELECT v FROM t', []), $failure);
            });
            $this->assertSame(2, $this->opened, $refused);
            (new \PDO("sqlite:{$this->file}"))->exec('DELETE FROM t');
        }
    }

    // @verifies TX-8, TX-16
    public function testAReadThatCallsNoFunctionOfTheApplicationIsSentAgain(): void
    {
        $again = [
            'SELECT 1',
            'SELECT a.x FROM t a JOIN u ON (a.id = u.id) WHERE a.id IN (?, ?) AND EXISTS (SELECT 1 FROM v WHERE v.id = a.id)',
            'SELECT * FROM t WHERE id = ANY(?::bigint[])',
            "SELECT * FROM t WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt)",
            "SELECT * FROM t WHERE name IN (SELECT JSON_UNQUOTE(v) FROM JSON_TABLE(?, '$[*]' COLUMNS(v JSON PATH '$')) jt)",
            'SELECT COUNT(*) AS `count` FROM t WHERE id > ?',
            'SELECT * FROM (SELECT t.*, ROW_NUMBER() OVER (PARTITION BY a ORDER BY id) AS rn FROM t) ranked WHERE rn <= ?',
        ];
        $once = [
            'SELECT COUNT(charge(x)) FROM t',
            'SELECT id, name FROM t WHERE id > ? AND charge(?) = 1 ORDER BY id',
            'SELECT billing.charge(?)',
            'SELECT billing.in (?)',
            'SELECT `charge`(?)',
            'SELECT "Charge"(?)',
            'SELECT columns(?)',
            'SELECT charge/* c */(?)',
            'SELECT 1; SELECT 2',
            'SELECT 日本語名(1)',
            'SELECT * FROM t FOR UPDATE',
            'INSERT INTO t (id) VALUES (1)',
        ];
        foreach ($again as $sql) {
            $this->assertTrue(\LiteDbModel\Runtime\isResendableStatement($sql), $sql);
        }
        foreach ($once as $sql) {
            $this->assertFalse(\LiteDbModel\Runtime\isResendableStatement($sql), $sql);
        }
    }

    // @verifies TX-8, TX-16
    public function testOnlyAReadOnAConnectionOfAnEarlierScopeIsSentAgain(): void
    {
        $sent = 0;
        $broken = false;
        $open = function () use (&$sent, &$broken): \PDO {
            $this->opened++;
            return new class ("sqlite:{$this->file}", $sent, $broken) extends \PDO {
                public function __construct(string $dsn, private int &$sent, private bool &$broken)
                {
                    parent::__construct($dsn);
                }

                public function prepare(string $query, array $options = []): \PDOStatement|false
                {
                    $this->sent++;
                    if ($this->broken) {
                        throw new \PDOException('MySQL server has gone away');
                    }
                    return parent::prepare($query, $options);
                }
            };
        };
        $pool = new PlainPdoPool(new PdoDriver(null, $open), 'mysql');
        $registry = new ConnectionRegistry([DEFAULT_CONNECTION => new ReaderWriterPools($pool, $pool)]);
        $ctx = routingContext(new RoutingConfig($registry));
        $read = static fn (string $sql): array => withMiddlewareScope(static fn (): array => execute($ctx, $sql, [], new StatementIntent(false)));
        $fails = function (string $sql) use ($read): void {
            try {
                $read($sql);
                $this->fail('the statement did not fail');
            } catch (\Exception $e) {
                $this->assertStringContainsString('gone away', $e->getMessage());
            }
        };

        $broken = true;
        $fails('SELECT 1 AS a'); // a new connection
        $this->assertSame([1, 1], [$this->opened, $sent]);
        $broken = false;
        $read('SELECT 1 AS a');
        $this->assertSame([2, 2], [$this->opened, $sent]);
        $broken = true;
        $fails('SELECT 2 AS a'); // the kept one, and the one in its place
        $this->assertSame([3, 4], [$this->opened, $sent]);
    }
}
