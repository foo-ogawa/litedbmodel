<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\LiveDb;
use LiteDbModel\Runtime\RunInfo;
use LiteDbModel\Runtime\TransactionOptions;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\run;
use function LiteDbModel\Runtime\transaction;
use function LiteDbModel\Runtime\use_;
use function LiteDbModel\Runtime\withMiddlewareScope;

/**
 * A transaction whose BEGIN, COMMIT or ROLLBACK a middleware does not simply pass on: what `transaction()` gives, what is
 * saved, and whether the connection it leaves is outside the transaction. The PostgreSQL and MySQL legs need the live PG
 * (:5433) and MySQL (:3307).
 */
final class TransactionControlMiddlewareLiveTest extends TestCase
{
    private const TBL = 'tx_control_middleware_php';
    private const ACTS = ['does not pass it on', 'throws before it', 'throws after it', 'runs it twice', 'changes the answer'];
    /** What `transaction()` gives (its value, or what its failure says) and the rows that are saved, act by act. */
    private const EXPECTED = [
        'BEGIN' => [["did not pass 'BEGIN' on to the database", []], ['the middleware', []], ['the middleware', []], ['value', [1]], ['value', [1]]],
        'INSERT' => [['value', []], ['the middleware', []], ['the middleware', []], ['value', [1, 1]], ['value', [1]]],
        'COMMIT' => [["did not pass 'COMMIT' on to the database", []], ['the middleware', []], ['the middleware', [1]], ['value', [1]], ['value', [1]]],
        'ROLLBACK' => [['the function', []], ['the function', []], ['the function', []], ['the function', []], ['the function', []]],
        'ROLLBACK (rollbackOnly)' => [['value', []], ['the middleware', []], ['the middleware', []], ['value', []], ['value', []]],
    ];
    /** SQLite refuses the second one of a BEGIN, a COMMIT or a ROLLBACK, and the middleware lets that failure through. */
    private const SQLITE_TWICE = [
        'BEGIN' => ['within a transaction', []],
        'COMMIT' => ['no transaction is active', [1]],
        'ROLLBACK (rollbackOnly)' => ['no transaction is active', []],
    ];

    private string $file = '';

    protected function tearDown(): void
    {
        if ($this->file !== '') {
            unlink($this->file);
        }
    }

    // @verifies MW-1-1, MW-1-01, TX-4, TX-10
    public function testWhatAMiddlewareDoesWithAStatementOfTheTransactionSqlite(): void
    {
        $this->file = (string) tempnam(sys_get_temp_dir(), 'tx-control-');
        $this->everyActOnEveryStatement('sqlite', fn (): \PDO => new \PDO("sqlite:{$this->file}", null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]));
    }

    // @verifies MW-1-1, MW-1-01, TX-4, TX-10
    public function testWhatAMiddlewareDoesWithAStatementOfTheTransactionPostgres(): void
    {
        $connect = $this->live('postgres');
        $this->everyActOnEveryStatement('postgres', $connect);
        // The failure of the COMMIT is thrown, when the middleware hides it: this constraint is checked by the COMMIT
        [$own, $outside] = $this->databases($connect);
        $outside->exec('ALTER TABLE ' . self::TBL . ' ADD CONSTRAINT ' . self::TBL . '_once UNIQUE (v) DEFERRABLE INITIALLY DEFERRED');
        [$gives, $saved] = $this->attempt('postgres', $own, $outside, 'COMMIT', 'hides its failure', writes: 2);
        $this->assertStringContainsString(self::TBL . '_once', $gives);
        $this->assertSame([], $saved);
        $outside->exec('DROP TABLE ' . self::TBL);
    }

    // @verifies MW-1-1, MW-1-01, TX-4, TX-10
    public function testWhatAMiddlewareDoesWithAStatementOfTheTransactionMysql(): void
    {
        $this->everyActOnEveryStatement('mysql', $this->live('mysql'));
    }

    /** @return callable(): \PDO */
    private function live(string $dialect): callable
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB test skipped');
        }
        return $dialect === 'postgres'
            ? static fn (): \PDO => LiveDb::postgres(
                getenv('TEST_DB_HOST') ?: 'localhost',
                (int) (getenv('TEST_DB_PORT') ?: '5433'),
                getenv('TEST_DB_USER') ?: 'testuser',
                getenv('TEST_DB_PASSWORD') ?: 'testpass',
                getenv('TEST_DB_NAME') ?: 'testdb',
            )
            : static fn (): \PDO => LiveDb::mysql(
                getenv('TEST_MYSQL_HOST') ?: '127.0.0.1',
                (int) (getenv('TEST_MYSQL_PORT') ?: '3307'),
                getenv('TEST_MYSQL_USER') ?: 'testuser',
                getenv('TEST_MYSQL_PASSWORD') ?: 'testpass',
                getenv('TEST_MYSQL_DB') ?: 'testdb',
            );
    }

    /**
     * A connection for the transactions, and one to look at the database from outside.
     *
     * @return array{\PDO, \PDO}
     */
    private function databases(callable $connect): array
    {
        [$own, $outside] = [$connect(), $connect()];
        $outside->exec('DROP TABLE IF EXISTS ' . self::TBL);
        $outside->exec('CREATE TABLE ' . self::TBL . ' (v INT)');
        return [$own, $outside];
    }

    private function everyActOnEveryStatement(string $dialect, callable $connect): void
    {
        [$own, $outside] = $this->databases($connect);
        foreach (self::EXPECTED as $statement => $outcomes) {
            foreach (self::ACTS as $i => $act) {
                [$gives, $saved] = $dialect === 'sqlite' && $act === 'runs it twice' ? self::SQLITE_TWICE[$statement] ?? $outcomes[$i] : $outcomes[$i];
                $rollbackOnly = str_contains($statement, 'rollbackOnly');
                [$given, $rows, $runs] = $this->attempt($dialect, $own, $outside, explode(' ', $statement)[0], $act, $rollbackOnly, $statement === 'ROLLBACK');
                $case = "[$dialect] $statement: the middleware $act";
                $this->assertStringContainsString($gives, $given, $case);
                $this->assertSame($saved, $rows, $case);
                // The failure of the middleware is one a transaction is run again for, but not when it is saved
                if ($saved !== []) {
                    $this->assertSame(1, $runs, $case);
                }
            }
        }
        $outside->exec('DROP TABLE ' . self::TBL);
    }

    /**
     * A transaction with the middleware on the statement that starts with `$at`, then one of its own on the same connection.
     *
     * @return array{string, list<int>, int} what the first gave, what it saved, and how often its function ran
     */
    private function attempt(string $dialect, \PDO $own, \PDO $outside, string $at, string $act, bool $rollbackOnly = false, bool $fails = false, int $writes = 1): array
    {
        $ctx = Context::forPdo($own);
        $saved = static fn (): array => array_map('intval', $outside->query('SELECT v FROM ' . self::TBL . ' ORDER BY v')->fetchAll(\PDO::FETCH_COLUMN));
        $write = static fn (int $v): RunInfo => run($ctx, 'INSERT INTO ' . self::TBL . " (v) VALUES ($v)", []);
        $armed = true;
        $runs = 0;
        $execute = function (callable $next, string $sql, array $params) use ($at, $act, &$armed): mixed {
            if (!$armed || !str_starts_with($sql, $at)) {
                return $next($sql, $params);
            }
            $failure = new \RuntimeException('the middleware: Deadlock found');
            if ($act === 'does not pass it on') {
                return new RunInfo(9, 0);
            }
            if ($act === 'throws before it') {
                throw $failure;
            }
            try {
                $answer = $next($sql, $params);
            } catch (\Throwable $e) {
                return $act === 'hides its failure' ? new RunInfo(0, 0) : throw $e;
            }
            return match ($act) {
                'throws after it' => throw $failure,
                'runs it twice' => $next($sql, $params),
                default => new RunInfo(9, 0),
            };
        };
        $result = withMiddlewareScope(function () use ($ctx, $dialect, $execute, $saved, $write, $writes, $rollbackOnly, $fails, &$armed, &$runs): array {
            use_(createMiddleware(['execute' => $execute]));
            try {
                $gives = transaction($ctx, function () use ($write, $writes, $fails, &$runs): string {
                    for ($i = 0; $i < $writes; $i++) {
                        $write(1);
                    }
                    $runs++;
                    return $fails ? throw new \RuntimeException('the function') : 'value';
                }, new TransactionOptions(retryDurationMs: 1, rollbackOnly: $rollbackOnly), $dialect);
            } catch (\Throwable $e) {
                $gives = $e->getMessage();
            }
            $rows = $saved();
            $armed = false;
            transaction($ctx, static fn () => $write(5), null, $dialect);
            $this->assertSame([...$rows, 5], $saved(), "[$dialect] $gives: the next transaction");
            return [$gives, $rows, $runs];
        });
        $outside->exec('DELETE FROM ' . self::TBL);
        return $result;
    }
}
