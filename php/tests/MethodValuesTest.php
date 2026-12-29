<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\MethodCall;
use LiteDbModel\Runtime\MiddlewareHandle;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\clearMiddlewares;
use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\rawQuery;
use function LiteDbModel\Runtime\transaction;
use function LiteDbModel\Runtime\use_;
use function LiteDbModel\Runtime\withMiddlewareScope;

/**
 * What a method hook reads and sets of a statement — the values it writes, the rows it gave — and how a middleware is taken off.
 */
final class MethodValuesTest extends TestCase
{
    private const INSERT = 'INSERT INTO t (id, name) VALUES (?, ?)';
    private const INSERT_MANY = "INSERT INTO t (id, name) SELECT json_extract(value, '$.id'), json_extract(value, '$.name') FROM json_each(?)";

    private \PDO $db;

    protected function setUp(): void
    {
        clearMiddlewares();
        $this->db = new \PDO('sqlite::memory:');
        $this->db->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $this->db->exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
    }

    protected function tearDown(): void
    {
        clearMiddlewares();
    }

    /** @return list<string> */
    private function names(): array
    {
        return $this->db->query('SELECT name FROM t ORDER BY id')->fetchAll(\PDO::FETCH_COLUMN);
    }

    /** @return list<\stdClass> */
    private static function records(int $count): array
    {
        return array_map(static fn (int $i): \stdClass => (object) ['id' => $i, 'name' => chr(96 + $i)], range(1, $count));
    }

    /**
     * Run one write in a transaction with a hook of `$kind`.
     *
     * @param list<mixed> $params
     * @return array{0: ?string, 1: list<string>} its failure, and the statements sent
     */
    private function written(string $kind, callable $hook, string $statement, array $params, string $call, ?\stdClass $opts = null): array
    {
        $failed = null;
        $sent = [];
        $ctx = Context::of($this->db);
        withMiddlewareScope(function () use ($ctx, $kind, $hook, $statement, $params, $call, $opts, &$failed, &$sent): void {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $p) use (&$sent): mixed {
                $sent[] = $sql;
                return $next($sql, $p);
            }]));
            use_(createMiddleware([$kind => $hook]));
            $write = static function () use ($statement, $params, $call, $opts, &$failed): void {
                try {
                    Leaves::writeSQL($statement, $params, $call, '', 0, 0, $opts);
                } catch (\LogicException $e) {
                    $failed = $e->getMessage(); // the transaction commits whatever it wrote
                }
            };
            Leaves::withTransport($ctx, 'sqlite', static fn () => transaction($ctx, $write, null, 'sqlite'));
        });
        return [$failed, $sent];
    }

    /** A method hook that does `$change` before `$next`. */
    private static function setting(callable $change): \Closure
    {
        return function (mixed $model, callable $next, MethodCall $call) use ($change): mixed {
            $change($call);
            return $next($call);
        };
    }

    // @verifies GEN-13
    public function testAMethodHookSetsTheValuesAWriteStores(): void
    {
        $many = self::records(2);
        $places = 'T.createMany:id,name;id=@,name=@';
        foreach ([
            ['create', self::INSERT, [1, 'a'], 'T.create:id,name;id=0,name=1', static fn (MethodCall $c) => $c->set('name', 'x'), ['x']],
            ['createMany', self::INSERT_MANY, [$many], $places, static fn (MethodCall $c) => $c->set('name', 'x'), ['x', 'x']],
            ['createMany', self::INSERT_MANY, [$many], $places, static fn (MethodCall $c) => $c->set('name', ...array_map(static fn (string $v): string => "$v!", $c->values('name'))), ['a!', 'b!']],
        ] as [$kind, $statement, $params, $call, $change, $want]) {
            $this->db->exec('DELETE FROM t');
            self::assertNull($this->written($kind, self::setting($change), $statement, $params, $call)[0]);
            self::assertSame($want, $this->names());
        }
        self::assertEquals(self::records(2), $many, 'the records of the caller stay as they are');
    }

    /** @return iterable<string, array{0: string, 1: string, 2: list<mixed>, 3: string, 4: callable, 5: string}> */
    public static function refused(): iterable
    {
        yield 'a column the statement does not write' => ['T.create:id,name,tenant_id;id=0,name=1', self::INSERT, [1, 'a'], 'create', static fn (MethodCall $c) => $c->set('tenant_id', 7), 'cannot set tenant_id: the statement has no value of the column'];
        yield 'a value that is read only' => ['T.create:id,name;id!0,name=1', self::INSERT, [1, 'a'], 'create', static fn (MethodCall $c) => $c->set('id', 7), 'cannot set id: the value is a key'];
        yield 'another number of values' => ['T.createMany:id,name;id=@,name=@', self::INSERT_MANY, [self::records(3)], 'createMany', static fn (MethodCall $c) => $c->set('name', 'x', 'y'), 'cannot set name: 2 values for 3 records'];
        yield 'the rows of a write that gives none' => ['T.create:id,name;id=0,name=1', self::INSERT, [1, 'a'], 'create', static fn (MethodCall $c) => $c->setRows([]), 'gives back no rows'];
    }

    /** @param list<mixed> $params */
    // @verifies GEN-13
    #[DataProvider('refused')]
    public function testWhatAMethodHookCannotSetFailsTheWrite(string $call, string $statement, array $params, string $kind, callable $change, string $want): void
    {
        $without = function (mixed $model, callable $next, MethodCall $c) use ($change): void {
            $change($c);
        };
        foreach ([self::setting($change), $without] as $hook) {
            [$failed, $sent] = $this->written($kind, $hook, $statement, $params, $call);
            self::assertStringContainsString($want, (string) $failed);
            self::assertSame([], $this->names());
            self::assertSame([], array_values(array_filter($sent, static fn (string $sql): bool => str_contains($sql, 'INSERT'))));
        }
    }

    // @verifies GEN-13, GEN-13-1
    public function testAMethodHookSetsAValueInAPartOfTheStatement(): void
    {
        $part = static fn (string $tail, array ...$items): \stdClass => (object) [
            'lead' => '', 'join' => ', ', 'tail' => $tail, 'tailParams' => [], 'needed' => false,
            'items' => array_map(static fn (array $i): \stdClass => (object) ['skipped' => $i[0], 'sql' => $i[1], 'params' => $i[2]], $items),
        ];
        foreach ([false, true] as $skipped) {
            $this->db->exec('DELETE FROM t');
            $opts = (object) ['db' => null, 'guard' => null, 'cast' => null, 'parts' => [
                $part(') VALUES (', [$skipped, 'id', []], [false, 'name', []]),
                $part(')', [$skipped, '?', [5]], [false, '?', ['a']]),
            ]];
            $ids = [];
            [$failed] = $this->written('create', self::setting(static function (MethodCall $c) use (&$ids): void {
                $ids = $c->values('id');
                $c->set('name', 'x');
            }), 'INSERT INTO t (', [], 'T.create:id,name;id=0,name=1', $opts);
            self::assertNull($failed);
            self::assertSame(['x'], $this->names());
            self::assertSame($skipped ? null : [5], $ids);
            self::assertSame(['a'], $opts->parts[1]->items[1]->params, 'the parts of the caller stay as they are');
        }
    }

    // @verifies GEN-13, CRUD-4-1
    public function testAMethodHookSetsTheValuesOfABatchInEachDialect(): void
    {
        // On PostgreSQL a param is the list of a column's values.
        $call = new MethodCall('id,name', 'T.updateMany', 'id!0,name=1', [[1, 2], ['a', 'b']]);
        $call->set('name', 'x', null);
        self::assertSame(['x', null], $call->values('name'));
        // On MySQL the reads of the keys take the records too.
        $records = self::records(1);
        $call = new MethodCall('id,name', 'T.createMany', 'id=@,name=@', [$records, 0]);
        $call->set('id', 9);
        [$params, $keys] = $call->statement((object) ['before' => null, 'after' => (object) ['params' => [$records, 0]], 'duplicates' => null], null);
        self::assertEquals([[(object) ['id' => 9, 'name' => 'a']], 0], $params);
        self::assertEquals($params, $keys->after->params);
    }

    // @verifies GEN-13
    public function testAMethodHookReplacesTheRowsOfARead(): void
    {
        $this->db->exec("INSERT INTO t VALUES (1, 'a'), (2, 'b')");
        $sent = [];
        $read = function (string $kind, callable $hook, string $sql, int $at) use (&$sent): array {
            return withMiddlewareScope(function () use ($kind, $hook, $sql, $at, &$sent): array {
                use_(createMiddleware(['execute' => function (callable $next, string $s, array $p) use (&$sent): mixed {
                    $sent[] = $s;
                    return $next($s, $p);
                }]));
                use_(createMiddleware([$kind => $hook]));
                return Leaves::withTransport($this->db, 'sqlite', static fn (): array => Leaves::executeSQL($sql, [], "T.$kind", ' WHERE ', $at, 0));
            });
        };
        $find = ['SELECT id, name FROM t ORDER BY id', 22];
        $masked = $read('find', function (mixed $model, callable $next, MethodCall $call): void {
            $next($call);
            $call->setRows(array_map(static fn (\stdClass $row): \stdClass => (object) ['id' => $row->id, 'name' => "{$row->name}*"], $call->rows()));
        }, ...$find);
        self::assertSame(['a*', 'b*'], array_column($masked, 'name'));

        $sent = [];
        $kept = $read('find', function (mixed $model, callable $next, MethodCall $call): void {
            $call->setRows([(object) ['id' => 9, 'name' => 'kept']]);
        }, ...$find);
        self::assertSame(['kept'], array_column($kept, 'name'));
        self::assertSame([], $sent);

        $count = $read('count', function (mixed $model, callable $next, MethodCall $call): void {
            $next($call);
            $call->setRows([(object) ['count' => $call->rows()[0]->count + 38]]);
        }, 'SELECT COUNT(*) as count FROM t', 31);
        self::assertSame(40, $count[0]->count);
    }

    /** What is no closure, or a static one, has no `$this`; a closure of a class calls its private methods. */
    // @verifies GEN-13
    public function testEveryCallableIsAHook(): void
    {
        $seen = [];
        $warned = [];
        $see = static function (callable $next, string $sql, array $p) use (&$seen): mixed {
            $seen[] = 'static';
            return $next($sql, $p);
        };
        $own = function (callable $next, string $sql, array $p) use (&$seen): mixed {
            $seen[] = self::nameOf($this->name);
            return $next($sql, $p);
        };
        $other = new class () {
            /** @var list<string> */
            public array $called = [];

            public function pass(callable $next, string $sql, array $p): mixed
            {
                $this->called[] = $sql;
                return $next($sql, $p);
            }
        };
        set_error_handler(static function (int $_level, string $text) use (&$warned): bool {
            $warned[] = $text;
            return true;
        });
        try {
            withMiddlewareScope(function () use ($see, $own, $other): void {
                use_(createMiddleware(['execute' => $see]));
                use_(createMiddleware(['state' => ['name' => 'state'], 'execute' => $own]));
                use_(createMiddleware(['execute' => [$other, 'pass']]));
                use_(createMiddleware(['execute' => $other->pass(...)]));
                rawQuery(Context::of($this->db), 'SELECT 1');
            });
        } finally {
            restore_error_handler();
        }
        self::assertSame([['static', '<state>'], ['SELECT 1', 'SELECT 1'], []], [$seen, $other->called, $warned]);
    }

    private static function nameOf(string $name): string
    {
        return "<{$name}>";
    }

    // @verifies GEN-13, MW-2, FR-034-06
    public function testAMiddlewareIsTakenOffAloneOrWithAll_sqlite(): void
    {
        $ran = [];
        $named = static function (string $name) use (&$ran): MiddlewareHandle {
            return createMiddleware(['execute' => function (callable $next, string $sql, array $p) use ($name, &$ran): mixed {
                $ran[] = $name;
                return $next($sql, $p);
            }]);
        };
        $read = function () use (&$ran): array {
            $ran = [];
            rawQuery(Context::of($this->db), 'SELECT 1');
            return $ran;
        };
        $off = use_($named('a'));
        use_($named('b'));
        self::assertSame(['a', 'b'], $read());
        self::assertSame([[], ['own']], withMiddlewareScope(static function () use ($read, $named): array {
            $none = $read();
            use_($named('own'));
            return [$none, $read()];
        }, inherit: false));
        $off();
        self::assertSame(['b'], $read());
        clearMiddlewares();
        self::assertSame([], $read());
    }

    // @verifies CONF-3, MW-2
    public function testTheLoggerOfTheConfigurationStays(): void
    {
        $log = new class {
            /** @var list<string> */
            public array $lines = [];

            public function debug(string|\Stringable $message, array $context = []): void
            {
                $this->lines[] = (string) $message;
            }

            public function info(string|\Stringable $message, array $context = []): void
            {
                $this->debug($message);
            }

            public function warning(string|\Stringable $message, array $context = []): void
            {
                $this->debug($message);
            }

            public function error(string|\Stringable $message, array $context = []): void
            {
                $this->debug($message);
            }
        };
        DBModel::setConfig(['driver' => 'sqlite', 'database' => ':memory:'], ['logger' => $log]);
        try {
            clearMiddlewares();
            withMiddlewareScope(static fn () => Leaves::executeSQL('SELECT 1 AS n', []), inherit: false);
            self::assertContains('SQL: SELECT 1 AS n', $log->lines);
        } finally {
            DBModel::setConfig(['driver' => 'sqlite', 'database' => ':memory:']);
        }
    }
}
