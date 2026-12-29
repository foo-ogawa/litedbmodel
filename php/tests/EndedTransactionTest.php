<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\ConnectionConfig;
use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\ExecutionContext;
use LiteDbModel\Runtime\PdoPoolFactory;
use LiteDbModel\Runtime\TransactionClosedError;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\execute;
use function LiteDbModel\Runtime\resolveConnectionConfig;
use function LiteDbModel\Runtime\run;
use function LiteDbModel\Runtime\withTransaction;

/** A context of a transaction that has ended runs nothing, and a SQLite connection of the library checks foreign keys. */
final class EndedTransactionTest extends TestCase
{
    // @verifies TX-3, FR-039-01
    public function testAStatementOnTheContextOfAnEndedTransactionFails_sqlite(): void
    {
        $db = new \PDO('sqlite::memory:');
        $db->exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
        $kept = withTransaction(Context::forPdo($db), static fn (ExecutionContext $tx): ExecutionContext => $tx);

        foreach (['run' => static fn () => run($kept, 'INSERT INTO t VALUES (1)', []), 'execute' => static fn () => execute($kept, 'SELECT id FROM t', [])] as $name => $statement) {
            try {
                $statement();
                $this->fail("$name ran after the transaction had ended");
            } catch (TransactionClosedError $e) {
                $this->assertSame(TransactionClosedError::KIND, $e->kind);
            }
        }
        $this->assertSame(0, (int) $db->query('SELECT count(*) FROM t')->fetchColumn());
    }

    // @verifies CONF-10
    public function testASqliteConnectionOfTheLibraryChecksForeignKeys(): void
    {
        $pool = (new PdoPoolFactory())->build(resolveConnectionConfig(new ConnectionConfig(driver: 'sqlite', database: ':memory:')), 'writer')['pool'];

        $this->assertSame(1, (int) $pool->acquire()->execute('PRAGMA foreign_keys', [])[0]->foreign_keys);
    }
}
