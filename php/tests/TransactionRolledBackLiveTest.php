<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\ExecutionContext;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\MiddlewareChain;
use LiteDbModel\Runtime\PdoDriver;
use LiteDbModel\Runtime\Rt;
use LiteDbModel\Runtime\SqlFailure;
use LiteDbModel\Runtime\TransactionOptions;
use LiteDbModel\Runtime\TransactionRolledBackError;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\rawExecute;
use function LiteDbModel\Runtime\run;
use function LiteDbModel\Runtime\transaction;

/**
 * A statement of a transaction fails, the body handles the failure and goes on: what is left behind, and what the
 * caller is told, on SQLite, PostgreSQL and MySQL.
 */
final class TransactionRolledBackLiveTest extends TestCase
{
    use LiveDatabases;

    private const SAVED = 'The transaction was rolled back: a statement in it failed, and nothing was saved. Let that error leave the transaction';

    /** @return array{0: \PDO, 1: string} a database with rows 1, 2 */
    private static function rows(string $dialect, ?\PDO $db = null): array
    {
        $db ??= self::connect($dialect);
        $t = self::table($db, 'rolled', 'id INTEGER PRIMARY KEY, name VARCHAR(40) UNIQUE, n INTEGER DEFAULT 0');
        $db->exec("INSERT INTO {$t} (id, name, n) VALUES (1, 'a', 0), (2, 'b', 0)");
        return [$db, $t];
    }

    private static function insert(string $t, int $id, string $verb = 'INSERT'): mixed
    {
        return Rt::exec("{$verb} INTO {$t} (id, name) VALUES (?, ?)", [$id, "n{$id}"]);
    }

    private static function insertReturning(string $dialect, string $t, int $id): mixed
    {
        $hint = $dialect === 'mysql' ? ' /*scp:pk=id;ai=*/' : '';
        return Rt::query("INSERT INTO {$t} (id, name) VALUES (?, ?) RETURNING id{$hint}", [$id, "n{$id}"], ['id'], write: true);
    }

    private static function touch(string $t, int $id): mixed
    {
        return Rt::exec("UPDATE {$t} SET n = n + 1 WHERE id = ?", [$id]);
    }

    private static function written(\PDO $db, string $dialect, callable $body, ?TransactionOptions $options = null): mixed
    {
        return self::on($db, $dialect, static fn () => transaction(Context::forPdo($db), $body, $options, $dialect));
    }

    /**
     * The ids the test's transactions left behind, as another connection sees them.
     *
     * @return list<int>
     */
    private static function added(\PDO $db, string $dialect, string $t): array
    {
        $other = $dialect === 'sqlite' ? $db : self::connect($dialect);
        $ids = $other->query("SELECT id FROM {$t} WHERE id > 2 AND id < 100 ORDER BY id")->fetchAll(\PDO::FETCH_COLUMN);
        return array_map('intval', $ids);
    }

    // ── A failure that undoes the statement alone, or the transaction ─────────

    /** @dataProvider dialects */
    public function testACaughtConstraintViolation(string $dialect): void
    {
        [$db, $t] = self::rows($dialect);
        $body = static function () use ($dialect, $t): string {
            self::insert($t, 3);
            self::errorOf(static fn () => self::insert($t, 1));
            if ($dialect === 'postgres') {
                self::errorOf(static fn () => self::insert($t, 4)); // 25P02, which is not the cause
            }
            return 'value';
        };
        if ($dialect !== 'postgres') {
            self::assertSame('value', self::written($db, $dialect, $body));
            self::assertSame([3], self::added($db, $dialect, $t));
            return;
        }
        $e = self::errorOf(static fn () => self::written($db, $dialect, $body));
        self::assertInstanceOf(TransactionRolledBackError::class, $e);
        self::assertSame([SqlFailure::KIND_ROLLED_BACK, '23505'], [$e->kind, $e->getPrevious()->errorInfo[0]]);
        self::assertSame(self::SAVED . ', or run the statement in a savepoint.', $e->getMessage());
        $failure = SqlFailure::of($e);
        self::assertSame(['transaction_rolled_back', 'fail', $e], [$failure->kind, $failure->policy, $failure->wrapped]);
        self::assertSame([], self::added($db, $dialect, $t));
        self::written($db, $dialect, static fn () => self::insert($t, 5));
        self::assertSame([5], self::added($db, $dialect, $t));
    }

    /** @dataProvider dialects */
    public function testTheFailureItselfLeavesAsItDid(string $dialect): void
    {
        [$db, $t] = self::rows($dialect);
        $e = self::errorOf(static fn () => self::written($db, $dialect, static fn () => [self::insert($t, 3), self::insert($t, 1)]));
        self::assertNotInstanceOf(TransactionRolledBackError::class, $e);
        self::assertSame(SqlFailure::UNIQUE, SqlFailure::of($e)?->constraint);
        self::assertSame([], self::added($db, $dialect, $t));
    }

    /**
     * The inner one is part of the outer: what its failure undid decides, whichever body caught it.
     *
     * @dataProvider dialects
     */
    public function testAnInnerTransactionThatFailed(string $dialect): void
    {
        [$db, $t] = self::rows($dialect);
        $written = static fn () => self::outer($db, $dialect, static function (ExecutionContext $ctx) use ($dialect, $t): string {
            self::insert($t, 3);
            self::errorOf(static fn () => transaction($ctx, static fn () => self::insert($t, 1), null, $dialect));
            return 'value';
        });
        if ($dialect === 'postgres') {
            $e = self::errorOf($written);
            self::assertInstanceOf(TransactionRolledBackError::class, $e);
            self::assertSame('23505', $e->getPrevious()->errorInfo[0]);
            self::assertSame([], self::added($db, $dialect, $t));
        } else {
            self::assertSame('value', $written());
            self::assertSame([3], self::added($db, $dialect, $t));
        }
    }

    /** {@see written()}, with the context for the body: an inner transaction joins one opened on the same context. */
    private static function outer(\PDO $db, string $dialect, callable $body, ?TransactionOptions $options = null): mixed
    {
        $ctx = Context::forPdo($db);
        return Leaves::withTransport($ctx, $dialect, static fn () => transaction($ctx, static fn () => $body($ctx), $options, $dialect));
    }

    /** An earlier failure, of another kind, was undone with a savepoint. */
    public function testTheCauseIsTheFailureThatUndidTheTransaction(): void
    {
        [$db, $t] = self::rows('postgres');
        $e = self::errorOf(static fn () => self::written($db, 'postgres', static function () use ($db, $t): void {
            self::insert($t, 3);
            run(Context::forPdo($db), 'SAVEPOINT s', []);
            self::errorOf(static fn () => self::insert($t, 1));
            run(Context::forPdo($db), 'ROLLBACK TO SAVEPOINT s', []);
            self::insert($t, 4);
            self::errorOf(static fn () => Rt::query('SELECT 1 / 0 AS v', [], ['v']));
            self::errorOf(static fn () => self::insert($t, 5)); // 25P02
        }));
        self::assertInstanceOf(TransactionRolledBackError::class, $e);
        self::assertSame('22012', $e->getPrevious()->errorInfo[0]);
        self::assertSame([], self::added($db, 'postgres', $t));
    }

    public function testAStatementUndoneWithASavepoint(): void
    {
        [$db, $t] = self::rows('postgres');
        self::written($db, 'postgres', static function () use ($db, $t): void {
            self::insert($t, 3);
            run(Context::forPdo($db), 'SAVEPOINT s', []);
            self::errorOf(static fn () => self::insert($t, 1));
            run(Context::forPdo($db), 'ROLLBACK TO SAVEPOINT s', []);
            self::insert($t, 4);
        });
        self::assertSame([3, 4], self::added($db, 'postgres', $t));
    }

    /** @return array<string, array{0: int, 1: bool}> */
    public static function sqliteModes(): array
    {
        $modes = [];
        foreach (['exception' => \PDO::ERRMODE_EXCEPTION, 'silent' => \PDO::ERRMODE_SILENT, 'warning' => \PDO::ERRMODE_WARNING] as $name => $mode) {
            $modes["{$name}, goes on"] = [$mode, true];
            $modes["{$name}, returns"] = [$mode, false];
        }
        return $modes;
    }

    /** @dataProvider sqliteModes */
    public function testAStatementThatRollsTheTransactionBackOnSqlite(int $mode, bool $goOn): void
    {
        [$db, $t] = self::rows('sqlite');
        $db->setAttribute(\PDO::ATTR_ERRMODE, $mode);
        $refused = [];
        $body = static function () use ($t, $goOn, &$refused): void {
            self::insert($t, 3);
            self::errorOf(static fn () => @Rt::query('SELECT 1 FROM missing', [], ['v'])); // undoes nothing, and is not the cause
            self::errorOf(static fn () => @Rt::exec("INSERT OR ROLLBACK INTO {$t} (id, name) VALUES (1, 'x')", []));
            if ($goOn) {
                $refused[] = self::errorOf(static fn () => self::insert($t, 4));
                $refused[] = self::errorOf(static fn () => self::insertReturning('sqlite', $t, 5));
            }
        };
        $e = self::errorOf(static fn () => self::written($db, 'sqlite', $body));
        self::assertCount($goOn ? 2 : 0, $refused);
        self::assertContainsOnlyInstancesOf(TransactionRolledBackError::class, [$e, ...$refused]);
        self::assertSame(self::SAVED . '.', $e->getMessage());
        self::assertSame(SqlFailure::UNIQUE, SqlFailure::of($e->getPrevious())?->constraint);
        self::assertSame([], self::added($db, 'sqlite', $t));
        self::written($db, 'sqlite', static fn () => self::insert($t, 6));
        self::assertSame([6], self::added($db, 'sqlite', $t));
    }

    public function testTheFailureOfARolledBackTransactionLeavesAsItIs(): void
    {
        [$db, $t] = self::rows('sqlite');
        $seen = new \ArrayObject();
        $ctx = new ExecutionContext(new PdoDriver($db), new MiddlewareChain([static function (string $sql, array $params, callable $next) use ($seen): mixed {
            $seen->append($sql);
            return $next($sql, $params);
        }]));
        $e = self::errorOf(static fn () => Leaves::withTransport($ctx, 'sqlite', static fn () => transaction(
            $ctx,
            static fn () => Rt::exec("INSERT OR ROLLBACK INTO {$t} (id, name) VALUES (1, 'x')", []),
            null,
            'sqlite'
        )));
        self::assertNotInstanceOf(TransactionRolledBackError::class, $e);
        self::assertSame(['BEGIN', 'ROLLBACK', 3], [$seen[0], $seen[count($seen) - 1], count($seen)]);
        self::assertSame(0, $db->exec('BEGIN')); // nothing is open
        $db->exec('ROLLBACK');
    }

    // ── A deadlock (MySQL) ────────────────────────────────────────────────────

    /**
     * Another transaction, in a process of its own: it holds row 2 and has written more, so a deadlock ends the test's
     * one; after a line on its input it asks for row 1, and commits.
     *
     * @return array{0: resource, 1: array<int, resource>}
     */
    private static function rival(string $t): array
    {
        [$host, $port, $user, $password, $database] = self::server('mysql');
        $script = '[, $dsn, $user, $password, $t] = $argv;'
            . '$db = new PDO($dsn, $user, $password, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);'
            . '$db->exec("BEGIN"); $db->exec("UPDATE $t SET n = n + 1 WHERE id = 2");'
            . 'for ($i = 100; $i < 150; $i++) { $db->exec("INSERT INTO $t (id, name, n) VALUES ($i, \'n$i\', 0)"); }'
            . 'echo "held\n"; fgets(STDIN); $db->exec("UPDATE $t SET n = n + 1 WHERE id = 1"); $db->exec("COMMIT"); echo "done\n";';
        $dsn = "mysql:host={$host};port={$port};dbname={$database}";
        $process = proc_open([PHP_BINARY, '-r', $script, '--', $dsn, $user, $password, $t], [['pipe', 'r'], ['pipe', 'w'], STDERR], $pipes);
        self::assertSame("held\n", fgets($pipes[1]));
        return [$process, $pipes];
    }

    /** @return array<string, array{0: bool, 1: string}> */
    public static function deadlocks(): array
    {
        $cases = [];
        foreach (['retried' => true, 'not retried' => false] as $how => $retry) {
            foreach (['nothing', 'a write', 'a write that returns its row', 'a write, after an inner transaction'] as $after) {
                $cases["{$how}, {$after}"] = [$retry, $after];
            }
        }
        return $cases;
    }

    /** @dataProvider deadlocks */
    public function testACaughtDeadlock(bool $retry, string $after): void
    {
        [$db, $t] = self::rows('mysql');
        [$process, $pipes] = self::rival($t);
        $goOn = static fn (): mixed => match ($after) {
            'nothing' => null,
            'a write', 'a write, after an inner transaction' => self::insert($t, 4),
            default => self::insertReturning('mysql', $t, 4),
        };
        $attempts = 0;
        $body = static function (ExecutionContext $ctx) use ($db, $t, $pipes, $after, $goOn, &$attempts): int {
            $attempts++;
            self::insert($t, 3);
            self::touch($t, 1);
            if ($attempts > 1) {
                $goOn();
                return $attempts;
            }
            fwrite($pipes[0], "go\n");
            self::errorOf(static fn () => self::insert($t, 1)); // undoes the statement alone, and is not the cause
            $failing = static fn (): mixed => self::touch($t, 2);
            $inner = static fn (): mixed => transaction($ctx, $failing, null, 'mysql');
            $e = SqlFailure::of(self::errorOf(str_contains($after, 'inner') ? $inner : $failing));
            self::assertSame(1213, $e?->wrapped?->errorInfo[1]);
            if ($after !== 'nothing') {
                self::assertInstanceOf(TransactionRolledBackError::class, self::errorOf($goOn));
                self::assertSame([], self::added($db, 'mysql', $t));
            }
            return $attempts;
        };
        try {
            if ($retry) {
                self::assertSame(2, self::outer($db, 'mysql', $body));
            } else {
                $e = self::errorOf(static fn () => self::outer($db, 'mysql', $body, new TransactionOptions(retryOnError: false)));
                self::assertInstanceOf(TransactionRolledBackError::class, $e);
                self::assertSame(['retryable', 1213, self::SAVED . '.'], [$e->kind, $e->getPrevious()->errorInfo[1], $e->getMessage()]);
                self::assertSame('retry', SqlFailure::of($e)?->policy);
            }
            self::assertSame("done\n", fgets($pipes[1]));
        } finally {
            array_map('fclose', $pipes);
            proc_close($process);
        }
        self::assertSame($retry ? ($after === 'nothing' ? [3] : [3, 4]) : [], self::added($db, 'mysql', $t));
    }

    /** SQL the application runs itself, on the context the transaction was opened on. */
    public function testSqlOfTheApplicationIsPartOfTheTransaction(): void
    {
        foreach (['sqlite' => 'INSERT OR ROLLBACK', 'postgres' => 'INSERT'] as $dialect => $verb) {
            [$db, $t] = self::rows($dialect);
            $ctx = Context::forPdo($db);
            $refused = null;
            $body = static function () use ($ctx, $t, $verb, &$refused): void {
                rawExecute($ctx, "INSERT INTO {$t} (id, name) VALUES (3, 'n3')");
                self::errorOf(static fn () => rawExecute($ctx, "{$verb} INTO {$t} (id, name) VALUES (1, 'x')"));
                $refused = self::errorOf(static fn () => rawExecute($ctx, "INSERT INTO {$t} (id, name) VALUES (4, 'n4')"));
            };
            $e = self::errorOf(static fn () => transaction($ctx, $body, null, $dialect));
            self::assertInstanceOf(TransactionRolledBackError::class, $e, $dialect);
            self::assertInstanceOf($dialect === 'sqlite' ? TransactionRolledBackError::class : \PDOException::class, $refused);
            self::assertSame([], self::added($db, $dialect, $t));
            rawExecute($ctx, "INSERT INTO {$t} (id, name) VALUES (6, 'n6')"); // outside a transaction, as before
            self::assertSame([6], self::added($db, $dialect, $t));
        }
    }

    public function testACaughtLockTimeoutUndoesTheStatementAlone(): void
    {
        [$db, $t] = self::rows('mysql');
        [$process, $pipes] = self::rival($t);
        $db->exec('SET innodb_lock_wait_timeout = 1');
        try {
            self::written($db, 'mysql', static function () use ($t): void {
                self::insert($t, 3);
                self::assertSame(1205, self::errorOf(static fn () => self::touch($t, 2))->errorInfo[1]);
                self::insert($t, 4);
            });
            fwrite($pipes[0], "go\n");
            self::assertSame("done\n", fgets($pipes[1]));
        } finally {
            array_map('fclose', $pipes);
            proc_close($process);
        }
        self::assertSame([3, 4], self::added($db, 'mysql', $t));
    }

    // ── A transaction without a failure ───────────────────────────────────────

    /** @dataProvider dialects */
    public function testATransactionWithoutAFailureSendsWhatItSent(string $dialect): void
    {
        [$db, $t] = self::rows($dialect);
        $dsn = 'sqlite::memory:';
        $user = $password = null;
        if ($dialect !== 'sqlite') {
            [$host, $port, $user, $password, $database] = self::server($dialect);
            $dsn = ($dialect === 'postgres' ? 'pgsql' : 'mysql') . ":host={$host};port={$port};dbname={$database}";
        }
        $recorded = new class ($dsn, $user, $password, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]) extends \PDO {
            /** @var list<string> */
            public array $sent = [];

            public function exec(string $statement): int|false
            {
                $this->sent[] = $statement;
                return parent::exec($statement);
            }

            public function prepare(string $query, array $options = []): \PDOStatement|false
            {
                $this->sent[] = $query;
                return parent::prepare($query, $options);
            }
        };
        if ($dialect === 'sqlite') {
            [$db, $t] = self::rows($dialect, $recorded);
        }
        $recorded->sent = [];
        self::written($recorded, $dialect, static fn () => self::insert($t, 3));
        $sent = $recorded->sent;
        self::assertCount(3, $sent);
        self::assertSame(['BEGIN', 'COMMIT'], [$sent[0], $sent[2]]);
        self::assertSame([3], self::added($db, $dialect, $t));
    }
}
