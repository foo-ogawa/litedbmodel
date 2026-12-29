<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\ConnectionSetup;
use LiteDbModel\Runtime\MysqlReturning;
use LiteDbModel\Runtime\PlainPdoPool;
use LiteDbModel\Runtime\PdoDriver;
use LiteDbModel\Runtime\PoolCloser;
use LiteDbModel\Runtime\PoolFactory;
use LiteDbModel\Runtime\PreparedStatements;
use LiteDbModel\Runtime\ResolvedConnectionConfig;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\setConfig;

/** A failure of the clean-up does not take the place of the first failure. */
final class CleanupFailureTest extends TestCase
{
    // @verifies RAW-2-1
    public function testAFailedRollbackLeavesTheFailureOfTheStatement(): void
    {
        $pdo = new class ('sqlite::memory:') extends \PDO {
            public function exec(string $statement): int|false
            {
                if ($statement === 'ROLLBACK') {
                    throw new \PDOException('the rollback failed');
                }
                return parent::exec($statement);
            }
        };

        $this->expectExceptionMessage('syntax error');
        MysqlReturning::deleted(new PreparedStatements($pdo), 'DELETE FROM missing WHERE id = ? RETURNING id', [1]);
    }

    // @verifies CONF-1-1
    public function testEveryPoolIsClosedAndTheFirstFailureIsThrown(): void
    {
        $factory = new class implements PoolFactory {
            /** @var list<int> */
            public array $closed = [];
            private int $built = 0;

            public function build(ResolvedConnectionConfig $config, string $role): array
            {
                $n = ++$this->built;
                $close = new PoolCloser(function () use ($n): void {
                    $this->closed[] = $n;
                    if ($n < 3) {
                        throw new \RuntimeException("failure of pool $n");
                    }
                });
                return ['pool' => new PlainPdoPool(new PdoDriver(new \PDO('sqlite::memory:')), 'sqlite'), 'close' => $close];
            }
        };
        $setup = setConfig([new ConnectionSetup($factory), new ConnectionSetup($factory, name: 'b'), new ConnectionSetup($factory, name: 'c')]);

        try {
            ($setup->close)();
            $this->fail('close succeeded');
        } catch (\RuntimeException $e) {
            $this->assertSame('failure of pool 1', $e->getMessage());
        }
        $this->assertSame([1, 2, 3], $factory->closed);
    }
}
