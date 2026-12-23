<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\ExecutionContext;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\LiveDb;
use LiteDbModel\Runtime\MiddlewareChain;
use LiteDbModel\Runtime\PdoDriver;
use LiteDbModel\Runtime\Rt;
use LiteDbModel\Runtime\SqlFailure;
use LiteDbModel\Runtime\TransactionOptions;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\transaction;

/** A `\PDO` the application opened with its own options, on SQLite, PostgreSQL and MySQL. */
final class PlainPdoLiveTest extends TestCase
{
    use LiveDatabases;

    private const COLUMNS = ['name', 'id'];

    protected function setUp(): void
    {
        self::defineBehaviorError();
    }

    /** @return array<string, array{0: string, 1: array<int, mixed>}> */
    public static function connections(): array
    {
        $options = [
            "PDO's defaults" => [],
            'emulated prepares' => [\PDO::ATTR_EMULATE_PREPARES => true],
            'server prepares' => [\PDO::ATTR_EMULATE_PREPARES => false],
            'persistent' => [\PDO::ATTR_PERSISTENT => 'plain'],
            'silent' => [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_SILENT],
            'silent, emulated prepares' => [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_SILENT, \PDO::ATTR_EMULATE_PREPARES => true],
            'another fetch mode' => [\PDO::ATTR_DEFAULT_FETCH_MODE => \PDO::FETCH_COLUMN],
        ];
        $out = [];
        foreach (['sqlite', 'postgres', 'mysql'] as $dialect) {
            foreach ($options as $name => $set) {
                if ($dialect !== 'sqlite' || !isset($set[\PDO::ATTR_EMULATE_PREPARES])) { // PDO_sqlite has no such option
                    $out["{$dialect}, {$name}"] = [$dialect, $set];
                }
            }
        }
        return $out;
    }

    /** @return array<string, array{0: string, 1: array<int, mixed>}> */
    public static function postgresConnections(): array
    {
        return array_filter(self::connections(), static fn (array $set): bool => $set[0] === 'postgres');
    }

    /**
     * @param array<int, mixed> $options
     * @return array{0: \PDO, 1: string} a database with rows (1, 'a'), (2, 'b'), (3, 'c')
     */
    private static function people(string $dialect, array $options): array
    {
        if ($dialect === 'sqlite') {
            $db = new \PDO('sqlite::memory:', null, null, $options);
        } else {
            self::connect($dialect); // skips the test where there is no database
            [$host, $port, $user, $password, $database] = self::server($dialect);
            $scheme = $dialect === 'postgres' ? 'pgsql' : 'mysql';
            $db = new \PDO("{$scheme}:host={$host};port={$port};dbname={$database}", $user, $password, $options);
        }
        $table = self::table($db, 'plain', 'id INTEGER PRIMARY KEY, name VARCHAR(40), ok BOOLEAN');
        $db->exec("INSERT INTO {$table} (id, name) VALUES (1, 'a'), (2, 'b'), (3, 'c')");
        return [$db, $table];
    }

    /** @return list<list<mixed>> */
    private static function rowsOf(\PDO $db, string $table): array
    {
        return $db->query("SELECT name, id FROM {$table} ORDER BY id")->fetchAll(\PDO::FETCH_NUM);
    }

    /**
     * @dataProvider connections
     * @param array<int, mixed> $options
     */
    public function testItsStatementsReceiveTheirValues(string $dialect, array $options): void
    {
        [$db, $t] = self::people($dialect, $options);
        self::on($db, $dialect, static function () use ($db, $dialect, $t): void {
            $find = "SELECT name, id FROM {$t} WHERE id = ? AND name <> '\$1 ?'";
            for ($i = 1; $i <= 3; $i++) { // the statement is kept and runs again
                self::assertSame([[['a', 'b', 'c'][$i - 1], $i]], Rt::query($find, [$i], self::COLUMNS));
            }
            self::assertSame([['b', 2]], Rt::queryNamed($find, [2], $at));
            self::assertSame(1, Rt::exec("INSERT INTO {$t} (id, name, ok) VALUES (?, ?, ?)", [4, 'd', false])->changes);
            self::assertSame(1, Rt::exec("INSERT INTO {$t} (id, name, ok) VALUES (?, ?, ?)", [5, null, true])->changes);
            self::assertSame(1, Rt::exec("UPDATE {$t} SET name = ? WHERE id = ?", ['x', 1])->changes);
            self::assertSame(1, Rt::exec("DELETE FROM {$t} WHERE id = ?", [3])->changes);
            self::assertSame([['x', 1], ['b', 2], ['d', 4], [null, 5]], self::rowsOf($db, $t));
            self::assertSame([[1], [0]], array_map(
                static fn (array $row): array => [(int) $row[0]],
                Rt::query("SELECT ok FROM {$t} WHERE id IN (?, ?) ORDER BY id DESC", [5, 4], ['ok']),
            ));

            $in = ['sqlite' => 'IN (SELECT value FROM json_each(?))', 'postgres' => '= ANY(?::int[])', 'mysql' => "IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS (v INT PATH '$')) j)"][$dialect];
            $rows = Leaves::executeSQL(['sql' => "SELECT id FROM {$t} WHERE id {$in} AND name IS NOT NULL ORDER BY id", 'params' => [[2, 4, 5]]]);
            self::assertSame([2, 4], array_column($rows, 'id'));
        });
    }

    /**
     * @dataProvider connections
     * @param array<int, mixed> $options
     */
    public function testAWriteThatReturnsItsRows(string $dialect, array $options): void
    {
        [$db, $t] = self::people($dialect, $options);
        self::on($db, $dialect, static function () use ($db, $dialect, $t): void {
            $insert = static fn (int $id): array => Rt::queryOne("INSERT INTO {$t} (id, name) VALUES (?, ?) RETURNING name, id", [$id, 'new'], self::COLUMNS, write: true);
            if ($dialect === 'mysql') { // MySQL has no RETURNING; the connection LiveDb::mysql() opens emulates it
                self::assertSame('driver_error', SqlFailure::of(self::errorOf(static fn () => $insert(7)))?->kind);
                self::assertCount(3, self::rowsOf($db, $t));
                return;
            }
            self::assertSame(['new', 7], $insert(7));
            self::assertSame(['new', 8], $insert(8));
            self::assertSame([['z', 7]], Rt::query("UPDATE {$t} SET name = ? WHERE id = ? RETURNING name, id", ['z', 7], self::COLUMNS, write: true));
            self::assertSame([['a', 1], ['b', 2], ['c', 3], ['z', 7], ['new', 8]], self::rowsOf($db, $t));
        });
    }

    /**
     * @dataProvider connections
     * @param array<int, mixed> $options
     */
    public function testItsTransactions(string $dialect, array $options): void
    {
        [$db, $t] = self::people($dialect, $options);
        $ctx = Context::forPdo($db);
        $rename = static function (string $name) use ($t): array {
            Rt::exec("UPDATE {$t} SET name = ? WHERE id = ?", [$name, 1]);
            return Rt::query("SELECT name, id FROM {$t} WHERE id = ?", [1], self::COLUMNS);
        };
        Leaves::withTransport($ctx, $dialect, static function () use ($ctx, $db, $dialect, $t, $rename): void {
            self::assertSame([['undone', 1]], transaction($ctx, static fn (): array => $rename('undone'), new TransactionOptions(rollbackOnly: true), $dialect));
            self::assertSame(['a', 1], self::rowsOf($db, $t)[0]);
            self::assertSame([['kept', 1]], transaction($ctx, static fn (): array => $rename('kept'), null, $dialect));
            self::assertSame(['kept', 1], self::rowsOf($db, $t)[0]);
        });
    }

    /**
     * @dataProvider connections
     * @param array<int, mixed> $options
     */
    public function testAFailureIsThrownAndTheConnectionKeepsItsAttributes(string $dialect, array $options): void
    {
        [$db, $t] = self::people($dialect, $options);
        $attributes = [\PDO::ATTR_ERRMODE, \PDO::ATTR_DEFAULT_FETCH_MODE, \PDO::ATTR_STRINGIFY_FETCHES];
        $set = array_map(static fn (int $a): mixed => $db->getAttribute($a), $attributes);
        $ctx = Context::forPdo($db);
        Leaves::withTransport($ctx, $dialect, static function () use ($ctx, $db, $dialect, $t): void {
            $insert = static fn () => Rt::exec("INSERT INTO {$t} (id, name) VALUES (?, ?)", [1, 'again']);
            self::assertSame('unique', SqlFailure::of(self::errorOf($insert))?->constraint);
            self::assertSame('driver_error', SqlFailure::of(self::errorOf(static fn () => Rt::query('SELECT nothing FROM nowhere_at_all WHERE id = ?', [1], ['nothing'])))?->kind);
            self::errorOf(static fn () => transaction($ctx, static function () use ($insert, $t): void {
                Rt::exec("UPDATE {$t} SET name = ? WHERE id = ?", ['undone', 2]);
                $insert();
            }, null, $dialect));
            self::errorOf(static fn () => $ctx->connectionFor(\LiteDbModel\Runtime\StatementIntent::control())->control('NOT A STATEMENT'));
            // PDO also warns of the mismatch where its error mode is silent.
            // A statement given fewer or more values than it has placeholders is not run.
            foreach ([[], ['z'], ['z', 1, 1]] as $values) {
                self::errorOf(static fn () => @Rt::exec("UPDATE {$t} SET name = ? WHERE id = ?", $values));
                self::errorOf(static fn () => @Rt::query("SELECT name, id FROM {$t} WHERE name = ? AND id = ?", $values, self::COLUMNS));
            }
            self::assertSame([['a', 1], ['b', 2], ['c', 3]], self::rowsOf($db, $t));
        });
        self::assertSame($set, array_map(static fn (int $a): mixed => $db->getAttribute($a), $attributes));
    }

    /** The connections the runtime opens, with an error mode the application set afterwards. */
    public function testAConnectionOfTheRuntimeMadeSilent(): void
    {
        self::connect('mysql'); // skips the test where there is no database
        foreach (['postgres', 'mysql'] as $dialect) {
            $db = self::connect($dialect);
            $t = self::table($db, 'silent', 'id INTEGER PRIMARY KEY, name VARCHAR(40) NOT NULL');
            $db->exec("INSERT INTO {$t} (id, name) VALUES (1, 'a'), (2, 'b')");
            $db->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_SILENT);
            self::on($db, $dialect, static function () use ($t, $dialect): void {
                $hint = $dialect === 'mysql' ? ' /*scp:pk=id;ai=*/' : '';
                $write = static fn (string $sql, array $params): array => Rt::query("{$sql} RETURNING name, id{$hint}", $params, self::COLUMNS, write: true);
                self::assertSame([['c', 3]], $write("INSERT INTO {$t} (id, name) VALUES (?, ?)", [3, 'c']));
                self::assertSame('unique', SqlFailure::of(self::errorOf(static fn () => $write("INSERT INTO {$t} (id, name) VALUES (?, ?)", [1, 'z'])))?->constraint);
                self::assertSame('not_null', SqlFailure::of(self::errorOf(static fn () => $write("UPDATE {$t} SET name = ? WHERE id = ?", [null, 1])))?->constraint);
                self::assertSame('driver_error', SqlFailure::of(self::errorOf(static fn () => $write("DELETE FROM {$t} WHERE nothing = ?", [1])))?->kind);
                self::assertSame('driver_error', SqlFailure::of(self::errorOf(static fn () => $write("UPDATE {$t} SET nothing = ? WHERE id = ?", [1, 1])))?->kind);
            });
            self::assertSame([['a', 1], ['b', 2], ['c', 3]], self::rowsOf($db, $t));
            self::assertFalse($db->inTransaction());
            self::assertSame(\PDO::ERRMODE_SILENT, $db->getAttribute(\PDO::ATTR_ERRMODE));
            $db->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        }
    }

    /**
     * What `$N` is text and what is a placeholder, and the text a middleware sees.
     *
     * @dataProvider postgresConnections
     * @param array<int, mixed> $options
     */
    public function testTheTextOfAPostgresStatement(string $dialect, array $options): void
    {
        [$db] = self::people($dialect, $options);
        $seen = [];
        $middleware = static function (string $sql, array $params, callable $next) use (&$seen): mixed {
            $seen[] = $sql;
            return $next($sql, $params);
        };
        $read = static fn (string $sql, array $params): array => Rt::query($sql, $params, ['v', 'w']);
        self::on($db, $dialect, static function () use ($read): void {
            self::assertSame([['$1', 'p']], $read("SELECT '\$1' AS v, ?::text AS w", ['p']));
            self::assertSame([['a $1 b', 'p']], $read('SELECT $$a $1 b$$ AS v, ?::text AS w', ['p']));
            self::assertSame([['a $2 b', 'p']], $read('SELECT $q$a $2 b$q$ AS v, ?::text AS w /* $1 */', ['p']));
            self::assertSame([['a?', 'p']], $read('SELECT $$a?$$ AS v, ?::text AS w', ['p']));
            self::assertSame([['p', 'a?']], $read('SELECT ?::text AS v, $q$a?$q$ AS w', ['p']));
            self::assertSame([['a?', 'p']], $read("SELECT /* it's ? */ 'a?' AS v, ?::text AS w -- ?", ['p']));
            self::assertSame([[true, 'x?']], $read("SELECT ? LIKE ? ESCAPE '\\' AS v, 'x?' AS w", ['a%', 'a\\%']));
            self::assertSame([['a\\\'?\\', 'pz?']], $read("SELECT 'a\\''?\\' AS v, ?::text || 'z?' AS w", ['p']));
            self::assertSame([['\'?', 'p']], $read("SELECT E'\\'?' AS v, ?::text AS w", ['p']));
            self::assertSame([[true, 'p']], $read("SELECT jsonb_exists('{\"k\": 1}'::jsonb, 'k') AS v, ?::text AS w", ['p']));
            // Outside a text `?` is a placeholder: the jsonb operators spelled with it have functions.
            foreach (['?', '??', '?|', '??|', '?&', '??&'] as $operator) {
                self::errorOf(static fn () => @$read("SELECT '{\"k\": 1}'::jsonb {$operator} array['k'] AS v, ?::text AS w", ['p']));
            }
        });
        Leaves::withTransport(new ExecutionContext(new PdoDriver($db), new MiddlewareChain([$middleware])), $dialect, static function () use ($read): void {
            self::assertSame([['p', 'q']], $read('SELECT ?::text AS v, ?::text AS w', ['p', 'q']));
        });
        self::assertSame(['SELECT $1::text AS v, $2::text AS w'], $seen);
    }
}
