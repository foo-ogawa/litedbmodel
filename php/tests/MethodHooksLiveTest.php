<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use BehaviorContractsNative\Conformance\NoteBody;
use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\MethodCall;
use LiteDbModel\Runtime\WhereCall;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\clearMiddlewares;
use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\transaction;
use function LiteDbModel\Runtime\use_;
use function LiteDbModel\Runtime\withMiddlewareScope;

/**
 * The method hooks of each kind, on the modules generated for PostgreSQL and MySQL
 * (`php/conformance/behaviors_<dialect>.php`) over the live-DB corpus schema and seed.
 *
 * A generated method passes its statement leaf the operation (`"ConfPost.find"`), the word that joins a
 * condition, where its WHERE ends and how many params come before that. A hook gets `($model, $next, $call)`;
 * `$call->where()` puts its condition there (or into the last part of a statement with parts), and PostgreSQL
 * numbers the placeholders after that. Set LITEDBMODEL_SKIP_LIVE=1 to run the pure-unit suite.
 */
final class MethodHooksLiveTest extends TestCase
{
    /** @return array<string, array{0: string, 1: callable(): \PDO}> */
    public static function databases(): array
    {
        return MiddlewareLiveTest::liveDrivers();
    }

    private string $dialect;
    private \PDO $pdo;
    private object $module;

    protected function setUp(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB integration test skipped');
        }
        clearMiddlewares();
    }

    /** Open `$connect`, seed it with the corpus schema and load the module generated for `$dialect`. */
    private function open(string $dialect, callable $connect): void
    {
        $root = dirname(__DIR__, 2);
        $this->dialect = $dialect;
        $this->pdo = $connect();
        static $modules = []; // loaded once
        $this->module = $modules[$dialect] ??= require "{$root}/php/conformance/behaviors_{$dialect}.php";
        $corpus = json_decode((string) file_get_contents("{$root}/conformance/vectors-livedb/livedb.json"));
        $this->schema = array_map('strval', $corpus->schema);
    }

    /** @var list<string> */
    private array $schema;

    /**
     * Seed, then run `$call($module)` in a transaction with `$hooks` registered: what it returns, and the statements
     * it ran (SQL and params as the driver got them).
     *
     * @param list<array<string, callable>> $hooks
     * @return array{0: mixed, 1: list<array{0: string, 1: list<mixed>}>}
     */
    private function hooked(callable $call, array $hooks): array
    {
        foreach ($this->schema as $stmt) {
            $this->pdo->exec($stmt);
        }
        $module = $this->module;
        $dialect = $this->dialect;
        $ctx = Context::of($this->pdo);
        $seen = new \ArrayObject();
        $result = withMiddlewareScope(static function () use ($call, $hooks, $module, $dialect, $ctx, $seen): mixed {
            foreach ($hooks as $hook) {
                use_(createMiddleware($hook));
            }
            $body = static function () use ($call, $module, $seen): mixed {
                $undo = use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use ($seen): mixed {
                    $seen[] = [$sql, $params];
                    return $next($sql, $params);
                }]));
                try {
                    return $call($module);
                } finally {
                    $undo(); // before the COMMIT
                }
            };
            return Leaves::withTransport($ctx, $dialect, static fn (): mixed => transaction($ctx, $body, null, $dialect));
        });
        return [$result, $seen->getArrayCopy()];
    }

    /** A hook of a kind that adds `$sql` to the operations on `$model` (every model when null). */
    private static function where(string $sql, mixed $param, ?string $model = null): callable
    {
        return function (string $name, callable $next, WhereCall $call) use ($sql, $param, $model): int {
            if ($model === null || $name === $model) {
                $call->where($sql, $param);
            }
            return $next($call);
        };
    }

    /** `$sql` with its placeholders as this dialect writes them. */
    private function numbered(string $sql): string
    {
        if ($this->dialect !== 'postgres') {
            return $sql;
        }
        $n = 0;
        return (string) preg_replace_callback('/\?/', static function () use (&$n): string {
            return '$' . ++$n;
        }, $sql);
    }

    /** @return list<list<mixed>> */
    private function rows(string $sql): array
    {
        return array_map(static fn (array $r): array => array_values($r), $this->pdo->query($sql)->fetchAll(\PDO::FETCH_ASSOC));
    }

    /** @return list<int> */
    private static function ids(array $rows): array
    {
        return array_map(static fn (object $r): int => $r->id, $rows);
    }

    /** @dataProvider databases */
    // @verifies GEN-13, GEN-13-1
    public function testAConditionIsNumberedBetweenTheParamsOfTheWhereAndThoseAfterIt(string $dialect, callable $connect): void
    {
        $this->open($dialect, $connect);
        // A statement written whole: the condition goes into its text, before LIMIT and OFFSET.
        [$rows, $seen] = $this->hooked(static fn (object $m): array => $m::eitherPage(9, 'live', 2, 10, 0), [['find' => self::where('author_id = ?', 1)]]);
        $this->assertSame([10], self::ids($rows));
        $sql = 'SELECT id FROM conf_posts WHERE id > ? AND ((status = ?) OR (author_id = ?)) AND (author_id = ?) ORDER BY id DESC LIMIT ? OFFSET ?';
        $this->assertSame([[$this->numbered($sql), [9, 'live', 2, 1, 10, 0]]], $seen);

        // A statement with parts: the condition is an item of its last part, before the params of the tail.
        [$rows, $seen] = $this->hooked(static fn (object $m): array => $m::pagedFeed(1, 10, 0, 11), [['find' => self::where('status = ?', 'draft')]]);
        $this->assertSame([11], self::ids($rows));
        $sql = 'SELECT id, author_id, title, status FROM conf_posts WHERE author_id = ? AND id >= ? AND (status = ?) ORDER BY id ASC LIMIT ? OFFSET ?';
        $this->assertSame([[$this->numbered($sql), [1, 11, 'draft', 10, 0]]], $seen);
    }

    /** @dataProvider databases */
    // @verifies GEN-13, GEN-13-1
    public function testAFindHookAddsItsConditionWhereTheWhereOfTheStatementEnds(string $dialect, callable $connect): void
    {
        $this->open($dialect, $connect);
        [$rows, $seen] = $this->hooked(static fn (object $m): array => $m::page(10, 0), [['find' => self::where('author_id = ?', 1)]]);
        $this->assertSame([10, 11], self::ids($rows));
        $this->assertSame([[$this->numbered('SELECT id, title FROM conf_posts WHERE (author_id = ?) ORDER BY id ASC LIMIT ? OFFSET ?'), [1, 10, 0]]], $seen);

        [$rows, $seen] = $this->hooked(static fn (object $m): array => $m::posts(1), [['find' => self::where('status = ?', 'live')]]);
        $this->assertSame([10], self::ids($rows));
        $this->assertStringStartsWith($this->numbered('SELECT * FROM conf_posts WHERE author_id = ? AND (status = ?) ORDER BY'), $seen[0][0]);
        $this->assertSame([1, 'live'], $seen[0][1]);
    }

    /** @dataProvider databases */
    // @verifies GEN-13
    public function testAFindHookAddsItsConditionToTheLastPartOfAStatementWithParts(string $dialect, callable $connect): void
    {
        $this->open($dialect, $connect);
        [$rows] = $this->hooked(static fn (object $m): array => $m::feed(1), [['find' => self::where('status = ?', 'draft')]]);
        $this->assertSame([11], self::ids($rows));
        [$rows, $seen] = $this->hooked(static fn (object $m): array => $m::optionalOnlyFeed(), [['find' => self::where('author_id = ?', 2)]]);
        $this->assertSame([12], self::ids($rows));
        $this->assertSame($this->numbered('SELECT id, author_id, status FROM conf_posts WHERE (author_id = ?) ORDER BY id ASC'), $seen[0][0]);
    }

    /** @dataProvider databases */
    // @verifies GEN-13
    public function testTheExecuteHookDoesNotSeeTheReadOfTheKeysOfAWrite(string $dialect, callable $connect): void
    {
        $this->open($dialect, $connect);
        [$keys, $seen] = $this->hooked(static fn (object $m): array => $m::removePostsByAuthorReturning(1)->values, []);
        $this->assertSame([[10], [11]], $keys);
        $this->assertSame(['DELETE'], array_map(static fn (array $s): string => strtok($s[0], ' '), $seen));
    }

    /** @dataProvider databases */
    // @verifies GEN-13
    public function testTheKindHooksDoNotFireOnARelationRead(string $dialect, callable $connect): void
    {
        $this->open($dialect, $connect);
        $models = new \ArrayObject();
        [$users] = $this->hooked(static fn (object $m): array => $m::usersWithPosts(), [['find' => function (string $name, callable $next, WhereCall $call) use ($models): int {
            $models[] = $name;
            $call->where('id = ?', 1);
            return $next($call);
        }]]);
        $this->assertSame(['ConfUser'], $models->getArrayCopy());
        $this->assertSame([[1, [10, 11]]], array_map(static fn (object $u): array => [$u->id, self::ids($u->posts())], $users));
    }

    /** @dataProvider databases */
    // @verifies GEN-13
    public function testAnUpdateHookAddsItsCondition(string $dialect, callable $connect): void
    {
        $this->open($dialect, $connect);
        $this->hooked(static fn (object $m): mixed => $m::renamePost('x', 10), [['update' => self::where('author_id = ?', 2)]]);
        $this->assertSame([['a1']], $this->rows('SELECT title FROM conf_posts WHERE id = 10'));
        $this->hooked(static fn (object $m): mixed => $m::renamePost('x', 10), [['update' => self::where('author_id = ?', 1)]]);
        $this->assertSame([['x']], $this->rows('SELECT title FROM conf_posts WHERE id = 10'));
    }

    /** @dataProvider databases */
    // @verifies GEN-13
    public function testAnUpdateManyHookAddsItsConditionNextToTheDefaultFilter(string $dialect, callable $connect): void
    {
        $this->open($dialect, $connect);
        $rename = static fn (object $m): mixed => $m::renameNotes([new NoteBody(1, 'z')]);
        $this->hooked($rename, [['updateMany' => self::where('author_id = ?', 2)]]);
        $this->assertSame([['n1']], $this->rows('SELECT body FROM conf_notes WHERE id = 1'));
        $this->hooked($rename, [['updateMany' => self::where('author_id = ?', 1)]]);
        $this->assertSame([['z']], $this->rows('SELECT body FROM conf_notes WHERE id = 1'));
    }

    /** @dataProvider databases */
    // @verifies GEN-13
    public function testADeleteHookAddsItsConditionToTheWriteAndToTheKeysItReturns(string $dialect, callable $connect): void
    {
        $this->open($dialect, $connect);
        [$keys] = $this->hooked(static fn (object $m): array => $m::removePostsByAuthorReturning(1)->values, [['delete' => self::where('status = ?', 'live')]]);
        $this->assertSame([[10]], $keys);
        $this->assertEquals([[11], [12]], $this->rows('SELECT id FROM conf_posts ORDER BY id'));
    }

    /** @dataProvider databases */
    // @verifies GEN-13
    public function testACreateHookSeesTheModelAndTheNumberOfRowsWritten(string $dialect, callable $connect): void
    {
        $this->open($dialect, $connect);
        $seen = new \ArrayObject();
        $this->hooked(static fn (object $m): mixed => $m::createPost(20, 3, 'c1', 'live', '2026-04-01'), [['create' => function (string $name, callable $next, MethodCall $call) use ($seen): int {
            $n = $next($call);
            $seen[] = [$name, $n];
            return $n;
        }]]);
        $this->assertSame([['ConfPost', 1]], $seen->getArrayCopy());
    }
}
