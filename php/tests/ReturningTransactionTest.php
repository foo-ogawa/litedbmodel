<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\MysqlLivePdo;
use LiteDbModel\Runtime\MysqlReturningStatement;
use PHPUnit\Framework\TestCase;

/** The MySQL RETURNING emulation runs a write in its own transaction; the write's own failure reaches the caller. */
final class ReturningTransactionTest extends TestCase
{
    public function testTheWritesOwnFailureIsThrownWhenTheRollbackFailsToo(): void
    {
        $pdo = new MysqlLivePdo('sqlite::memory:');
        $statement = (new \ReflectionClass(MysqlReturningStatement::class))->newInstanceWithoutConstructor();
        (new \ReflectionProperty(MysqlReturningStatement::class, 'pdo'))->setValue($statement, $pdo);
        $refused = new \RuntimeException('the write was refused');

        // The step ends the transaction itself, so the ROLLBACK that follows it fails.
        $step = static function () use ($pdo, $refused): array {
            $pdo->rollBack();
            throw $refused;
        };
        try {
            (new \ReflectionMethod(MysqlReturningStatement::class, 'atomically'))->invoke($statement, $step);
            self::fail('expected the failure of the write');
        } catch (\RuntimeException $e) {
            self::assertSame($refused, $e);
        }
    }
}
