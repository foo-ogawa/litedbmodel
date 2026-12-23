<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\ConnectionConfig;
use LiteDbModel\Runtime\ConnectionRegistry;
use LiteDbModel\Runtime\ConnectionSetup;
use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\ExecutionContext;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\MiddlewareChain;
use LiteDbModel\Runtime\PdoDriver;
use LiteDbModel\Runtime\PdoPoolFactory;
use LiteDbModel\Runtime\PlainPdoPool;
use LiteDbModel\Runtime\ReaderWriterPools;
use LiteDbModel\Runtime\RoutingConfig;
use LiteDbModel\Runtime\RoutingExecutionContext;
use LiteDbModel\Runtime\Rt;
use LiteDbModel\Runtime\SqlFailure;
use LiteDbModel\Runtime\TransactionClosedError;
use LiteDbModel\Runtime\TransactionOptions;
use LiteDbModel\Runtime\WriteInReadOnlyContextError;
use LiteDbModel\Runtime\WriteOutsideTransactionError;
use LiteDbModel\Runtime\WriterStickyClock;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\currentContext;
use function LiteDbModel\Runtime\rawExecute;
use function LiteDbModel\Runtime\routedTransaction;
use function LiteDbModel\Runtime\routingContext;
use function LiteDbModel\Runtime\run;
use function LiteDbModel\Runtime\runGuarded;
use function LiteDbModel\Runtime\runWithPinnedContext;
use function LiteDbModel\Runtime\setConfig;
use function LiteDbModel\Runtime\transaction;
use function LiteDbModel\Runtime\withWriter;

/**
 * A declared write runs only inside a transaction: what refuses it, where its statements go, and what is left behind,
 * on SQLite, PostgreSQL and MySQL.
 */
final class WriteTransactionLiveTest extends TestCase
{
    use LiveDatabases;

    private const COLUMNS = ['id', 'name'];
    private const BEFORE = [[1, 'a'], [2, 'b']];

    protected function setUp(): void
    {
        self::defineBehaviorError();
    }

    /** @return array{0: \PDO, 1: string} a database with rows (1, 'a'), (2, 'b') */
    private static function people(string $dialect): array
    {
        $db = self::connect($dialect);
        $t = self::table($db, 'write', 'id INTEGER PRIMARY KEY, name VARCHAR(40) UNIQUE');
        $db->exec("INSERT INTO {$t} (id, name) VALUES (1, 'a'), (2, 'b')");
        return [$db, $t];
    }

    /**
     * What another connection sees; on SQLite, whose database lives in its one connection, what this one does.
     *
     * @return list<list<mixed>>
     */
    private static function saved(\PDO $db, string $dialect, string $t): array
    {
        $other = $dialect === 'sqlite' ? $db : self::connect($dialect);
        return $other->query("SELECT id, name FROM {$t} ORDER BY id")->fetchAll(\PDO::FETCH_NUM);
    }

    private static function insert(string $t, int $id, ?string $name = null, ?string $db = null): int
    {
        return Rt::exec("INSERT INTO {$t} (id, name) VALUES (?, ?)", [$id, $name ?? "n{$id}"], $db)->changes;
    }

    /** @return list<int> */
    private static function ids(string $t): array
    {
        return array_column(Rt::query("SELECT id FROM {$t} ORDER BY id", [], ['id']), 0);
    }

    /**
     * Each form a generated module writes in, and the guarded seam.
     *
     * @return array<string, callable(): mixed>
     */
    private static function writes(ExecutionContext $ctx, string $dialect, string $t): array
    {
        $hint = $dialect === 'mysql' ? ' /*scp:pk=id;ai=*/' : '';
        $upsert = $dialect === 'mysql' ? 'ON DUPLICATE KEY UPDATE name = VALUES(name)' : 'ON CONFLICT (id) DO UPDATE SET name = excluded.name';
        $insert = "INSERT INTO {$t} (id, name) VALUES (?, ?)";
        $returning = "{$insert} RETURNING id, name{$hint}";
        $leaf = static fn (string $sql, bool $rows): callable => static fn (): array => Leaves::executeSQL([
            'sql' => $sql,
            'params' => [3, 'c'],
            'opts' => (object) ['db' => null, 'write' => (object) ['returning' => $rows], 'whereDynamic' => null, 'guard' => null],
        ]);
        return [
            'insert' => static fn () => Rt::exec($insert, [3, 'c']),
            'update' => static fn () => Rt::exec("UPDATE {$t} SET name = ? WHERE id = ?", ['x', 1]),
            'delete' => static fn () => Rt::exec("DELETE FROM {$t} WHERE id = ?", [1]),
            'upsert' => static fn () => Rt::exec("{$insert} {$upsert}", [1, 'x']),
            'batch' => static fn () => Rt::exec("{$insert}, (?, ?)", [3, 'c', 4, 'd']),
            'returning' => static fn () => Rt::query($returning, [3, 'c'], self::COLUMNS, write: true),
            'returning, one' => static fn () => Rt::queryOne($returning, [3, 'c'], self::COLUMNS, write: true),
            'returning, at most one' => static fn () => Rt::queryOptional($returning, [3, 'c'], self::COLUMNS, write: true),
            'returning, named' => static fn () => Rt::queryNamed($returning, [3, 'c'], $at, write: true),
            'leaf' => $leaf($insert, false),
            'leaf, returning' => $leaf($returning, true),
            'guarded' => static fn () => runGuarded($ctx, $insert, [3, 'c'], 'INSERT', $t),
        ];
    }

    /** @param class-string<\Throwable> $error */
    private static function assertRefused(string $error, callable $write, string $form = ''): void
    {
        $e = self::errorOf(static fn () => self::step('n0', $write));
        self::assertInstanceOf($error, $e->getPrevious(), $form);
        $failure = SqlFailure::of($e);
        self::assertSame([$error::KIND, $e->getPrevious()], [$failure->kind, $failure->wrapped], $form);
        self::assertStringNotContainsString('INSERT INTO', $e->getMessage());
    }

    /** @return array{0: MiddlewareChain, 1: \ArrayObject<int, string>} a chain, and the statements it has seen */
    private static function observed(): array
    {
        $seen = new \ArrayObject();
        return [new MiddlewareChain([static function (string $sql, array $params, callable $next) use ($seen): mixed {
            $seen->append($sql);
            return $next($sql, $params);
        }]), $seen];
    }

    // ── What refuses a write ──────────────────────────────────────────────────

    /** @dataProvider dialects */
    // @verifies FR-305
    public function testAWriteOutsideATransactionIsRefused(string $dialect): void
    {
        [$db, $t] = self::people($dialect);
        [$chain, $seen] = self::observed();
        foreach ([Context::forPdo($db), new ExecutionContext(new PdoDriver($db), $chain)] as $ctx) {
            Leaves::withTransport($ctx, $dialect, static function () use ($ctx, $db, $dialect, $t, $seen): void {
                foreach (self::writes($ctx, $dialect, $t) as $form => $write) {
                    self::assertRefused(WriteOutsideTransactionError::class, $write, $form);
                    self::assertCount(0, $seen, $form);
                }
                self::assertSame(self::BEFORE, self::saved($db, $dialect, $t));
                foreach (self::writes($ctx, $dialect, $t) as $form => $write) {
                    transaction($ctx, $write, new TransactionOptions(rollbackOnly: true), $dialect);
                }
                self::assertSame(self::BEFORE, self::saved($db, $dialect, $t));
            });
        }
    }

    public function testTheErrorSaysWhatToDo(): void
    {
        $what = 'requires a transaction: call it inside transaction(), or start a transaction on your connection first';
        self::assertSame("A write {$what}", (new WriteOutsideTransactionError())->getMessage());
        self::assertSame("Write operation \"INSERT\" on users {$what}", (new WriteOutsideTransactionError('INSERT', 'users'))->getMessage());
        self::assertSame('A write is not allowed in a read-only context', (new WriteInReadOnlyContextError())->getMessage());
    }

    /** @dataProvider dialects */
    // @verifies FR-306
    public function testAWriteInAReadOnlyScopeIsRefused(string $dialect): void
    {
        [$db, $t] = self::people($dialect);
        $ctx = Context::forPdo($db);
        $refused = static fn (callable $write) => self::assertRefused(WriteInReadOnlyContextError::class, $write);
        $inside = static fn (callable $body): mixed => transaction($ctx, $body, null, $dialect);
        Leaves::withTransport($ctx, $dialect, static function () use ($ctx, $db, $dialect, $t, $refused, $inside): void {
            $writes = self::writes($ctx, $dialect, $t);
            foreach ($writes as $write) {
                withWriter(static function () use ($t, $write, $refused): void {
                    self::assertSame([1, 2], self::ids($t));
                    $refused($write);
                });
            }
            $write = $writes['insert'];
            $inside(static fn () => withWriter(static fn () => $refused($write)));
            $inside(static fn () => runWithPinnedContext(currentContext($ctx)->withReadOnly(), static fn () => $refused($write)));
            withWriter(static fn () => $inside(static fn () => $refused($write)));
            $inside(static fn () => Leaves::withTransport($ctx->withReadOnly(), $dialect, static fn () => $refused($write)));
            self::assertSame(self::BEFORE, self::saved($db, $dialect, $t));
            // … and allowed again after it.
            self::errorOf(static fn () => withWriter(static fn () => throw new \RuntimeException('app')));
            $inside(static fn () => self::insert($t, 3));
            self::assertCount(3, self::saved($db, $dialect, $t));
        });
    }

    /** @dataProvider dialects */
    public function testTheTransactionOfAnotherDatabaseIsNotAWritesOwn(string $dialect): void
    {
        [$db, $t] = self::people($dialect);
        $other = self::connect('sqlite');
        $other->exec("CREATE TABLE {$t} (id INTEGER PRIMARY KEY, name TEXT)");
        $refused = static fn (\PDO $on, string $name): mixed => self::on($on, $name, static fn () => self::assertRefused(WriteOutsideTransactionError::class, static fn () => self::insert($t, 8)));
        self::tx($other, 'sqlite', static function () use ($db, $dialect, $other, $t, $refused): void {
            self::on($other, 'sqlite', static fn () => self::insert($t, 9));
            $refused($db, $dialect);
        });
        self::tx($db, $dialect, static fn () => $refused($other, 'sqlite'));
        self::assertSame([self::BEFORE, [[9, 'n9']]], [self::saved($db, $dialect, $t), self::saved($other, 'sqlite', $t)]);
        // A write that names a database its transaction is not on.
        self::on($db, $dialect, static function () use ($db, $dialect, $t): void {
            $e = self::errorOf(static fn () => self::tx($db, $dialect, static fn () => self::insert($t, 3, db: 'other')));
            self::assertStringContainsString("names connection 'other'", $e->getMessage());
        });
        self::assertSame(self::BEFORE, self::saved($db, $dialect, $t));
    }

    /** @dataProvider dialects */
    public function testAWriteThatOutlivesItsTransactionIsRefusedAsThat(string $dialect): void
    {
        [$db, $t] = self::people($dialect);
        $ctx = Context::forPdo($db);
        $leaked = transaction($ctx, static fn () => currentContext($ctx), null, $dialect);
        $e = self::errorOf(static fn () => Leaves::withTransport($leaked, $dialect, static fn () => self::insert($t, 3)));
        self::assertInstanceOf(TransactionClosedError::class, $e);
        self::assertSame(self::BEFORE, self::saved($db, $dialect, $t));
    }

    /** @dataProvider dialects */
    public function testATransactionTheApplicationBeganIsAWritesOwn(string $dialect): void
    {
        [$db, $t] = self::people($dialect);
        self::on($db, $dialect, static function () use ($db, $dialect, $t): void {
            $starts = ['beginTransaction()' => static fn () => $db->beginTransaction(), 'exec()' => static fn () => $db->exec('BEGIN')];
            foreach ($starts as $by => $start) {
                self::assertRefused(WriteOutsideTransactionError::class, static fn () => self::insert($t, 3), $by);
                $start();
                if ($by === 'exec()' && $dialect === 'sqlite' && \PHP_VERSION_ID < 80400) { // PDO does not see that one
                    self::assertRefused(WriteOutsideTransactionError::class, static fn () => self::insert($t, 3), $by);
                    $db->exec('ROLLBACK');
                    continue;
                }
                self::assertSame(1, self::insert($t, 3));
                self::assertSame([1, 2, 3], self::ids($t));
                $by === 'exec()' ? $db->exec('ROLLBACK') : $db->rollBack();
                self::assertSame(self::BEFORE, self::saved($db, $dialect, $t));
            }
            $db->beginTransaction();
            self::insert($t, 3);
            $db->commit();
            self::assertSame([...self::BEFORE, [3, 'n3']], self::saved($db, $dialect, $t));
            self::assertRefused(WriteOutsideTransactionError::class, static fn () => self::insert($t, 4));
        });
    }

    // ── Where the statements go ───────────────────────────────────────────────

    /**
     * The master holds the row 1 and the replica the row 100, each in a database of its own.
     *
     * @dataProvider dialects
     */
    public function testTheStatementsOfATransactionRunOnTheMaster(string $dialect): void
    {
        $t = 'scp_php_split_' . getmypid();
        $admin = self::connect($dialect);
        $spaces = ['master' => "{$t}_m", 'replica' => "{$t}_r"];
        $pools = $pdos = [];
        $clock = 0;
        [$chain, $seen] = self::observed();
        try {
            foreach ($spaces as $role => $space) {
                if ($dialect === 'sqlite') {
                    $pools[$role] = new PlainPdoPool(new PdoDriver(self::connect('sqlite')), 'sqlite');
                } else {
                    $admin->exec('CREATE ' . ($dialect === 'postgres' ? 'SCHEMA' : 'DATABASE') . " {$space}");
                    [$host, $port, $user, $password, $database] = self::server($dialect);
                    $config = new ConnectionConfig(
                        driver: $dialect, host: $host, port: $port, user: $user, password: $password,
                        database: $dialect === 'mysql' ? $space : $database, searchPath: $dialect === 'postgres' ? $space : null,
                    );
                    $pools[$role] = setConfig([new ConnectionSetup(new PdoPoolFactory(), $config)])->routing->registry->pairFor(null)->writer;
                }
                $alone = routingContext(new RoutingConfig(ConnectionRegistry::fromDefault(ReaderWriterPools::single($pools[$role]))->build(), new WriterStickyClock()));
                run($alone, "CREATE TABLE {$t} (id INTEGER PRIMARY KEY, name VARCHAR(40))", []);
                run($alone, "INSERT INTO {$t} (id) VALUES (" . ($role === 'master' ? 1 : 100) . ')', []);
                $pdos[$role] = static fn (): array => Leaves::withTransport($alone, $dialect, static fn (): array => self::ids($t));
            }
            $routing = new RoutingConfig(
                ConnectionRegistry::fromDefault(new ReaderWriterPools($pools['replica'], $pools['master']))->build(),
                new WriterStickyClock(now: static function () use (&$clock): float { return (float) $clock; }),
            );
            $ctx = new RoutingExecutionContext($pools['master']->backingDriver(), $chain, $routing);
            Leaves::withTransport($ctx, $dialect, static function () use ($ctx, $dialect, $t, $pdos, $seen, &$clock): void {
                self::assertRefused(WriteOutsideTransactionError::class, static fn () => self::insert($t, 2));
                self::assertCount(0, $seen);
                self::assertSame([100], self::ids($t));
                $body = static function () use ($t): void {
                    self::assertSame([1], self::ids($t));
                    self::insert($t, 2);
                    self::assertSame([1, 2], self::ids($t));
                    self::insert($t, 3);
                    self::assertSame([1, 2, 3], self::ids($t));
                };
                $failing = static function () use ($body): void {
                    $body();
                    throw new \RuntimeException('app');
                };
                $control = static fn (): array => array_values(array_intersect($seen->getArrayCopy(), ['BEGIN', 'COMMIT', 'ROLLBACK']));

                $seen->exchangeArray([]);
                self::assertSame('app', self::errorOf(static fn () => routedTransaction($ctx, $failing, null, $dialect))->getMessage());
                self::assertSame([['BEGIN', 'ROLLBACK'], [1], [100]], [$control(), $pdos['master'](), self::ids($t)]);

                $seen->exchangeArray([]);
                routedTransaction($ctx, $body, null, $dialect);
                self::assertSame([['BEGIN', 'COMMIT'], [1, 2, 3]], [$control(), $pdos['master']()]);
                self::assertSame([1, 2, 3], self::ids($t)); // a commit makes the reads after it sticky
                $clock += 6000;
                self::assertSame([[100], [100]], [self::ids($t), $pdos['replica']()]);
            });
        } finally {
            foreach ($dialect === 'sqlite' ? [] : $spaces as $space) {
                $admin->exec($dialect === 'postgres' ? "DROP SCHEMA IF EXISTS {$space} CASCADE" : "DROP DATABASE IF EXISTS {$space}");
            }
        }
    }

    /**
     * A transaction the application began on the `\PDO` of one database is not that of a write naming another.
     */
    public function testTheApplicationsTransactionIsThatOfItsOwnDatabase(): void
    {
        $pdos = ['default' => self::connect('sqlite'), 'other' => self::connect('sqlite')];
        $pools = [];
        foreach ($pdos as $name => $pdo) {
            $pdo->exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
            $pools[$name] = ReaderWriterPools::single(new PlainPdoPool(new PdoDriver($pdo), 'sqlite'));
        }
        $ctx = routingContext(new RoutingConfig(ConnectionRegistry::fromDefault($pools['default'])->add('other', $pools['other'])->build(), new WriterStickyClock()));
        Leaves::withTransport($ctx, 'sqlite', static function () use ($pdos): void {
            $pdos['default']->beginTransaction();
            self::assertSame(1, self::insert('t', 1));
            self::assertRefused(WriteOutsideTransactionError::class, static fn () => self::insert('t', 1, db: 'other'));
            $pdos['other']->beginTransaction();
            self::assertSame(1, self::insert('t', 1, db: 'other'));
            $pdos['default']->rollBack();
            $pdos['other']->commit();
        });
        self::assertSame([[], [[1, 'n1']]], [self::saved($pdos['default'], 'sqlite', 't'), self::saved($pdos['other'], 'sqlite', 't')]);
    }

    /** @dataProvider dialects */
    public function testATransactionReadsItsOwnRowsAndNoOneElseDoes(string $dialect): void
    {
        [$db, $t] = self::people($dialect);
        $child = self::table($db, 'write_child', 'id INTEGER PRIMARY KEY, parent INTEGER, below INTEGER');
        [$in, $keys] = [
            'sqlite' => ['IN (SELECT value FROM json_each(?))', '[3]'],
            'postgres' => ['= ANY(?::int[])', '{3}'],
            'mysql' => ["IN (SELECT k FROM JSON_TABLE(?, '$[*]' COLUMNS (k BIGINT PATH '$')) AS j)", '[3]'],
        ][$dialect];
        $children = static fn (string $column): array => Rt::query("SELECT id FROM {$child} WHERE {$column} {$in} ORDER BY id", [$keys], ['id']);
        self::on($db, $dialect, static fn () => self::tx($db, $dialect, static function () use ($db, $dialect, $t, $child, $children): void {
            self::insert($t, 3);
            Rt::exec("INSERT INTO {$child} (id, parent, below) VALUES (?, ?, ?), (?, ?, ?)", [10, 3, null, 11, null, 3]);
            self::assertSame(['n3'], Rt::queryOptional("SELECT name FROM {$t} WHERE id = ?", [3], ['name']));
            self::assertSame([[[10]], [[11]]], [$children('parent'), $children('below')]);
            if ($dialect !== 'sqlite') {
                self::assertSame(self::BEFORE, self::saved($db, $dialect, $t));
            }
            Rt::exec('SAVEPOINT s', []);
            self::insert($t, 4);
            Rt::exec('ROLLBACK TO SAVEPOINT s', []);
            Rt::exec('RELEASE SAVEPOINT s', []);
            self::tx($db, $dialect, static fn () => self::insert($t, 5)); // joins
            self::assertSame([1, 2, 3, 5], self::ids($t));
        }));
        self::assertSame([...self::BEFORE, [3, 'n3'], [5, 'n5']], self::saved($db, $dialect, $t));
    }

    // ── One request after another in one process ──────────────────────────────

    /** @dataProvider dialects */
    public function testNoFailureOfARequestReachesTheNext(string $dialect): void
    {
        [$db, $t] = self::people($dialect);
        $ctx = Context::forPdo($db);
        $failures = [
            'count' => static fn () => Rt::queryOne("SELECT id FROM {$t}", [], ['id']),
            'constraint' => static fn () => self::insert($t, 4, 'a'),
            'read only' => static fn () => withWriter(static fn () => self::insert($t, 4)),
            'nested' => static fn () => transaction($ctx, static fn () => self::insert($t, 4, 'a'), null, $dialect),
            'app' => static fn () => throw new \RuntimeException('app'),
        ];
        $left = self::BEFORE;
        $id = 10;
        foreach ($failures as $name => $failure) {
            self::errorOf(static fn () => self::on($db, $dialect, static fn () => self::tx($db, $dialect, static function () use ($t, $failure): void {
                self::insert($t, 3);
                $failure();
            })));
            self::assertFalse($db->inTransaction(), $name);
            self::assertSame($left, self::saved($db, $dialect, $t), $name);
            // The next request: a write of its own is refused, one in a transaction kept, and one it wrote itself saved.
            self::on($db, $dialect, static function () use ($db, $dialect, $ctx, $t, $id, $name): void {
                self::assertRefused(WriteOutsideTransactionError::class, static fn () => self::insert($t, 3), $name);
                self::tx($db, $dialect, static fn () => self::insert($t, $id));
                rawExecute($ctx, "INSERT INTO {$t} (id, name) VALUES (" . ($id + 1) . ", 'own {$id}')");
            });
            array_push($left, [$id, "n{$id}"], [$id + 1, "own {$id}"]);
            self::assertSame($left, self::saved($db, $dialect, $t), $name);
            $id += 2;
        }
    }

    /** A write whose rows nobody asks for is committed with the last of them: what stops that is an error. */
    public function testAWriteWithRowsThatIsNotCommittedIsAnError(): void
    {
        $file = tempnam(sys_get_temp_dir(), 'scp');
        try {
            $open = static fn (): \PDO => new \PDO("sqlite:{$file}", null, null, [\PDO::ATTR_TIMEOUT => 0]);
            [$db, $reader] = [$open(), $open()];
            $db->exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
            $db->exec("INSERT INTO t VALUES (1, 'a')");
            $reader->beginTransaction();
            $reader->query('SELECT * FROM t')->fetchAll(); // holds the read lock a commit has to wait for
            $write = static fn () => run(Context::forPdo($db), "UPDATE t SET name = 'x' WHERE id = 1 RETURNING id", []);
            self::assertSame(SqlFailure::KIND_RETRYABLE, SqlFailure::of(self::errorOf($write))->kind);
            $reader->commit();
            self::assertSame([[1, 'a']], self::saved($reader, 'sqlite', 't'));
            $write();
            self::assertSame([[1, 'x']], self::saved($reader, 'sqlite', 't'));
        } finally {
            unlink($file);
        }
    }
}
