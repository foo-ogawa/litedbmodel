<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\MethodCall;
use PHPUnit\Framework\Assert;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\clearMiddlewares;
use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\rawQuery;
use function LiteDbModel\Runtime\transaction;
use function LiteDbModel\Runtime\use_;
use function LiteDbModel\Runtime\withMiddlewareScope;

require_once dirname(__DIR__) . '/conformance/corpus.php';

/**
 * What the hooks of a middleware do, written once for the five languages (`conformance/vectors-livedb/hooks.json`): here on the
 * modules generated for PHP. SQLite, PostgreSQL and MySQL; LITEDBMODEL_SKIP_LIVE=1 leaves the two servers out.
 */
final class HooksCorpusTest extends TestCase
{
    /** @var list<array{sql: string, params: list<mixed>}> */
    private array $sent = [];

    private static function read(string $file): \stdClass
    {
        return json_decode((string) file_get_contents(dirname(__DIR__, 2) . "/conformance/vectors-livedb/{$file}"), false, 512, JSON_THROW_ON_ERROR);
    }

    /** @return array<string, array{0: string, 1: callable(): \PDO}> */
    public static function databases(): array
    {
        return ['sqlite' => ['sqlite', static fn (): \PDO => new \PDO('sqlite::memory:')]] + MiddlewareLiveTest::liveDrivers();
    }

    /** @return iterable<string, array{0: string, 1: callable(): \PDO, 2: \stdClass}> */
    public static function scenarios(): iterable
    {
        foreach (self::databases() as $dialect => [, $connect]) {
            foreach (self::read('hooks.json')->scenarios as $scenario) {
                yield "{$dialect}: {$scenario->name}" => [$dialect, $connect, $scenario];
            }
        }
    }

    protected function setUp(): void
    {
        clearMiddlewares();
    }

    protected function tearDown(): void
    {
        clearMiddlewares();
    }

    /** What the hook lets through: `$next` runs, unless the hook fails or does not go on. */
    private static function passed(\stdClass $hook, callable $next, mixed $none): mixed
    {
        if (isset($hook->fail)) {
            throw new \RuntimeException($hook->fail);
        }
        return ($hook->stop ?? false) ? $none : $next();
    }

    /**
     * The middleware of a scenario.
     *
     * @return array<string, callable>
     */
    private static function middleware(\stdClass $hook): array
    {
        if ($hook->on === 'execute') {
            return ['execute' => function (callable $next, string $sql, array $params) use ($hook): mixed {
                if (!str_starts_with($sql, $hook->at)) {
                    return $next($sql, $params);
                }
                $rows = self::passed($hook, static fn (): mixed => $next($sql, $params), []);
                return isset($hook->first) ? array_slice($rows, 1) : $rows;
            }];
        }
        if ($hook->on === 'query') {
            return ['query' => fn (mixed $model, callable $next, string $sql, array $params): mixed => $next(str_replace($hook->text[0], $hook->text[1], $sql), $params)];
        }
        return [$hook->on => function (string $model, callable $next, MethodCall $call) use ($hook): mixed {
            if (isset($hook->model) && $hook->model !== $model) {
                return $next($call);
            }
            if (isset($hook->where)) {
                $call->where(...$hook->where);
            }
            if (isset($hook->was)) {
                Assert::assertSame(array_slice($hook->was, 1), $call->values($hook->was[0]));
            }
            if (isset($hook->set)) {
                $call->set(...$hook->set);
            }
            $result = self::passed($hook, static fn (): mixed => $next($call), 0);
            if (isset($hook->first)) {
                $call->setRows(array_slice($call->rows(), 1));
            }
            return $result;
        }];
    }

    /**
     * Seed, then run `$body($module, $ctx)` with the middlewares registered; {@see self::$sent} has the statements that reached
     * the database.
     *
     * @param callable(): void $register registers the middlewares, in the process
     */
    private function runWith(string $dialect, \PDO $pdo, callable $body, callable $register, bool $inTransaction): mixed
    {
        $corpus = self::read('livedb.json');
        foreach ([...$corpus->schema, ...$corpus->ownSchema->{$dialect}] as $statement) {
            $pdo->exec($statement);
        }
        static $modules = []; // loaded once
        $module = $modules[$dialect] ??= require dirname(__DIR__) . "/conformance/behaviors_{$dialect}.php";
        $ctx = Context::of($pdo);
        $this->sent = [];
        $sent = &$this->sent;
        $recorder = ['execute' => function (callable $next, string $sql, array $params) use (&$sent): mixed {
            $sent[] = ['sql' => $sql, 'params' => array_values($params)];
            return $next($sql, $params);
        }];
        $register();
        return withMiddlewareScope(static function () use ($recorder, $body, $module, $ctx, $dialect, $inTransaction): mixed {
            use_(createMiddleware($recorder));
            $call = static fn (): mixed => $body($module, $ctx);
            return Leaves::withTransport($ctx, $dialect, $inTransaction ? static fn (): mixed => transaction($ctx, $call, null, $dialect) : $call);
        });
    }

    /** Registers the middlewares of a scenario, and takes off those it says. */
    private static function register(\stdClass $scenario): void
    {
        if (isset($scenario->elsewhere)) {
            withMiddlewareScope(static fn () => use_(createMiddleware(self::middleware($scenario->hook))));
            return;
        }
        $off = use_(createMiddleware(self::middleware($scenario->hook)));
        if (isset($scenario->second)) {
            use_(createMiddleware(self::middleware($scenario->second)));
        }
        if (($scenario->off ?? null) === 'first') {
            $off();
        }
        if (($scenario->off ?? null) === 'all') {
            clearMiddlewares();
        }
    }

    /** The id of each row, with those of the rows of its relations. */
    private static function ids(mixed $value, \stdClass $relations): mixed
    {
        if (is_array($value)) {
            return array_map(static fn (mixed $row): mixed => self::ids($row, $relations), $value);
        }
        $below = get_object_vars($relations);
        return $below === [] ? (int) $value->id : [(int) $value->id, ...array_map(static fn (string $name): mixed => self::ids($value->{$name}(), $below[$name]), array_keys($below))];
    }

    private static function connect(string $dialect, callable $connect): \PDO
    {
        if ($dialect !== 'sqlite' && getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            self::markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB integration test skipped');
        }
        return $connect();
    }

    /** @dataProvider scenarios */
    // @verifies GEN-13, MW-2, FR-034-01, FR-034-03, FR-034-04, FR-034-05, FR-034-06, FR-034-07, FR-034-08
    public function testAHook(string $dialect, callable $connect, \stdClass $scenario): void
    {
        $pdo = self::connect($dialect, $connect);
        $failure = null;
        $result = null;
        try {
            $result = $this->runWith($dialect, $pdo, static fn (object $module): mixed => callEntry($module, $scenario->entry, (array) $scenario->input), static fn () => self::register($scenario), isset($scenario->table));
        } catch (\Throwable $e) {
            $failure = $e;
        }
        if (isset($scenario->fails)) {
            self::assertStringContainsString($scenario->fails, (string) $failure?->getMessage());
        } elseif ($failure !== null) {
            throw $failure;
        } elseif (isset($scenario->count)) {
            self::assertSame($scenario->count, $result);
        } elseif (isset($scenario->ids)) {
            self::assertSame($scenario->ids, self::ids($result, $scenario->relations ?? new \stdClass()));
        }
        $words = array_map(static fn (array $s): string => str_replace('WITH', 'SELECT', explode(' ', $s['sql'], 2)[0]), $this->sent);
        self::assertSame($scenario->sent, array_values(array_diff($words, ['BEGIN', 'COMMIT', 'ROLLBACK'])));
        if (isset($scenario->table)) {
            $rows = $pdo->query("SELECT {$scenario->columns} FROM {$scenario->table} ORDER BY id")->fetchAll(\PDO::FETCH_NUM);
            self::assertSame($scenario->rows, array_map(static fn (array $row): array => [(int) $row[0], $row[1]], $rows));
        }
    }

    /** @dataProvider databases */
    // @verifies MW-1-1, FR-034-02
    public function testAHookOfTheStatementsSeesEachOneOfATransactionWithItsParameters(string $dialect, callable $connect): void
    {
        $pdo = self::connect($dialect, $connect);
        $statements = self::read('hooks.json')->statements;
        [$raw, $param] = $statements->raw;
        if ($dialect === 'postgres') {
            $raw = str_replace('?', '$1', $raw); // a statement written by hand is in the words of the driver
        }
        $all = self::read('livedb.json')->vectors;
        $vectors = array_map(static fn (string $name): \stdClass => array_values(array_filter($all, static fn (\stdClass $v): bool => $v->name === "{$name} [{$dialect}]"))[0], $statements->calls);
        $this->runWith($dialect, $pdo, static function (object $module, mixed $ctx) use ($vectors, $raw, $param): void {
            foreach ($vectors as $v) {
                callEntry($module, $v->entry, (array) $v->input);
            }
            rawQuery($ctx, $raw, [$param]);
        }, static fn () => null, true);
        $expected = [['sql' => 'BEGIN', 'params' => []]];
        foreach ($vectors as $v) {
            array_push($expected, ...expectedStatementsFor($dialect, $v->expectedStatements));
        }
        array_push($expected, ['sql' => $raw, 'params' => [$param]], ['sql' => 'COMMIT', 'params' => []]);
        self::assertSame(canonJson(normalizedStatements($expected)), canonJson(normalizedStatements($this->sent)));
    }
}
