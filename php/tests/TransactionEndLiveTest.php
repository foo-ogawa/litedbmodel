<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\ExecutionContext;
use LiteDbModel\Runtime\Middleware;
use LiteDbModel\Runtime\TransactionClosedError;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\execute;
use function LiteDbModel\Runtime\run;
use function LiteDbModel\Runtime\use_;
use function LiteDbModel\Runtime\withMiddlewareScope;
use function LiteDbModel\Runtime\withTransaction;

/**
 * How a transaction ends, on each database: the scenarios the other languages run too. A statement of PHP has finished when its
 * call returns, so no transaction ends before one of its statements.
 */
final class TransactionEndLiveTest extends TestCase
{
    use OwnDatabase;

    private const DATABASE = 'scp_transaction_end_php';

    protected function setUp(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB integration test skipped');
        }
    }

    // An INSERT that was sent would be saved: its connection is outside a transaction by then.
    // @verifies FR-039-01, FR-039-02
    #[DataProvider('servers')]
    public function testAStatementAfterTheEndOfItsTransactionFailsAndIsNotSent(string $kind): void
    {
        $this->aStatementAfterTheEndOfItsTransactionFailsAndIsNotSent($kind);
    }

    // @verifies FR-039-01, FR-039-02
    public function testAStatementAfterTheEndOfItsTransactionFailsAndIsNotSent_sqlite(): void
    {
        $this->aStatementAfterTheEndOfItsTransactionFailsAndIsNotSent('sqlite');
    }

    private function aStatementAfterTheEndOfItsTransactionFailsAndIsNotSent(string $kind): void
    {
        $this->open($kind);
        $ended = withTransaction(Context::forPdo($this->connect()), static function (ExecutionContext $tx): ExecutionContext {
            run($tx, 'INSERT INTO t (v) VALUES (1)', []);
            return $tx;
        });
        foreach (['run' => static fn () => run($ended, 'INSERT INTO t (v) VALUES (2)', []), 'execute' => static fn () => execute($ended, 'SELECT v FROM t', [])] as $name => $late) {
            try {
                $late();
                $this->fail("{$name} ran after the end");
            } catch (TransactionClosedError $failure) {
                $this->assertSame(TransactionClosedError::KIND, $failure->kind);
            }
        }
        $this->assertSame([1], $this->see('SELECT v FROM t'));
    }

    // @verifies FR-039-03
    #[DataProvider('servers')]
    public function testACommitThatAMiddlewareDoesNotPassOnIsNoSuccess(string $kind): void
    {
        $this->aCommitThatAMiddlewareDoesNotPassOnIsNoSuccess($kind);
    }

    // @verifies FR-039-03
    public function testACommitThatAMiddlewareDoesNotPassOnIsNoSuccess_sqlite(): void
    {
        $this->aCommitThatAMiddlewareDoesNotPassOnIsNoSuccess('sqlite');
    }

    private function aCommitThatAMiddlewareDoesNotPassOnIsNoSuccess(string $kind): void
    {
        $this->open($kind);
        Middleware::run(static fn () => withMiddlewareScope(static function (): void {
            use_(createMiddleware(['execute' => fn (callable $next, string $sql, array $params): mixed => $sql === 'COMMIT' ? null : $next($sql, $params)]));
            try {
                DBModel::transaction(static fn () => DBModel::execute('INSERT INTO t (v) VALUES (1)'));
                self::fail('the transaction gave a success');
            } catch (\RuntimeException $failure) {
                self::assertStringContainsString("did not pass 'COMMIT' on to the database", $failure->getMessage());
            }
        }));
        $this->assertSame([], $this->see('SELECT v FROM t'));
    }
}
