<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\AbsentColumn;
use LiteDbModel\Runtime\ConnectionConfig;
use LiteDbModel\Runtime\ConnectionSetup;
use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\ExecutionContext;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\LimitExceededError;
use LiteDbModel\Runtime\MiddlewareChain;
use LiteDbModel\Runtime\PdoDriver;
use LiteDbModel\Runtime\PdoPoolFactory;
use LiteDbModel\Runtime\RowCountError;
use LiteDbModel\Runtime\Rt;
use LiteDbModel\Runtime\SqlFailure;
use LiteDbModel\Runtime\StatementIntent;
use LiteDbModel\Runtime\TransactionClosedError;
use LiteDbModel\Runtime\TransactionOptions;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\execute;
use function LiteDbModel\Runtime\routedTransaction;
use function LiteDbModel\Runtime\routingContext;
use function LiteDbModel\Runtime\run;
use function LiteDbModel\Runtime\runControl;
use function LiteDbModel\Runtime\setConfig;
use function LiteDbModel\Runtime\transaction;
use function LiteDbModel\Runtime\withTransaction;

/** The statement functions of a generated module, on real SQLite, PostgreSQL and MySQL. */
final class RtLiveTest extends TestCase
{
    use LiveDatabases;

    private const COLUMNS = ['name', 'id'];

    protected function setUp(): void
    {
        self::defineBehaviorError();
    }

    /** @return array{0: \PDO, 1: string} a database with rows (1, 'a'), (2, 'b'), (3, 'c') */
    private static function people(string $dialect): array
    {
        $db = self::connect($dialect);
        $table = self::table($db, 'rt', 'id INTEGER PRIMARY KEY, name VARCHAR(40) NOT NULL');
        $db->exec("INSERT INTO {$table} (id, name) VALUES (1, 'a'), (2, 'b'), (3, 'c')");
        return [$db, $table];
    }

    /** @dataProvider dialects */
    public function testRowsAreListsInColumnOrder(string $dialect): void
    {
        [$db, $t] = self::people($dialect);
        self::on($db, $dialect, static function () use ($t): void {
            $sql = "SELECT name, id FROM {$t} WHERE id >= ? ORDER BY id";
            self::assertSame([['b', 2], ['c', 3]], Rt::query($sql, [2], self::COLUMNS));
            self::assertSame([], Rt::query($sql, [9], self::COLUMNS));
        });
    }

    /** @dataProvider dialects */
    // @verifies FR-101, FR-102, FR-104
    public function testTheRowCountIsTheDeclaredOne(string $dialect): void
    {
        [$db, $t] = self::people($dialect);
        self::on($db, $dialect, static function () use ($t): void {
            $sql = "SELECT name, id FROM {$t} WHERE id >= ? ORDER BY id";
            self::assertSame(['c', 3], Rt::queryOptional($sql, [3], self::COLUMNS));
            self::assertNull(Rt::queryOptional($sql, [9], self::COLUMNS));
            self::assertSame(['c', 3], Rt::queryOne($sql, [3], self::COLUMNS));

            $failures = [
                'expected at most 1 row, got more' => static fn () => Rt::queryOptional($sql, [2], self::COLUMNS),
                'expected 1 row, got more' => static fn () => Rt::queryOne($sql, [2], self::COLUMNS),
                'expected 1 row, got none (the row may have been written)' => static fn () => Rt::queryOne($sql, [9], self::COLUMNS),
            ];
            foreach ($failures as $message => $fn) {
                $e = self::errorOf($fn);
                self::assertSame([RowCountError::class, $message], [$e::class, $e->getMessage()]);
                $e = self::errorOf(static fn () => self::step('n1', $fn));
                self::assertSame(['OP_FAILED', "operation 'n1' failed under 'fail' policy: {$message}"], [$e->failureCode, $e->getMessage()]);
            }

            self::assertCount(2, Rt::queryRelation($sql, [2], self::COLUMNS, 2, $t, 'children'));
            $e = self::errorOf(static fn () => Rt::queryRelation($sql, [1], self::COLUMNS, 2, $t, 'children'));
            self::assertInstanceOf(LimitExceededError::class, $e);
            self::assertSame([2, 3, 'relation', $t, 'children'], [$e->limit, $e->count, $e->context, $e->model, $e->relation]);
        });
    }

    /** @dataProvider dialects */
    public function testAWriteAnswersItsSummaryOrItsRows(string $dialect): void
    {
        [$db, $t] = self::people($dialect);
        self::on($db, $dialect, static fn () => self::tx($db, $dialect, static function () use ($t, $dialect): void {
            $summary = Rt::exec("UPDATE {$t} SET name = ? WHERE id >= ?", ['z', 2]);
            self::assertSame(2, $summary->changes);
            self::assertSame(['changes', 'lastInsertRowid'], array_keys(get_object_vars($summary)));
            // The rows an UPDATE matched, whether or not it changed them.
            self::assertSame(2, Rt::exec("UPDATE {$t} SET name = ? WHERE id >= ?", ['z', 2])->changes);
            self::assertSame(0, Rt::exec("UPDATE {$t} SET name = ? WHERE id = ?", ['z', 99])->changes);

            $hint = $dialect === 'mysql' ? ' /*scp:pk=id;ai=*/' : '';
            $insert = "INSERT INTO {$t} (id, name) VALUES (?, ?) RETURNING name, id{$hint}";
            self::assertSame(['new', 7], Rt::queryOne($insert, [7, 'new'], self::COLUMNS, write: true));
            self::assertSame([['new', 8]], Rt::query($insert, [8, 'new'], self::COLUMNS, write: true));
        }));
    }

    /** @dataProvider dialects */
    // @verifies FR-708
    public function testOptionalPredicatesAreAssembledPerCall(string $dialect): void
    {
        [$db, $t] = self::people($dialect);
        $find = static function (?int $from, ?string $name) use ($t): array {
            $params = [];
            $sql = Rt::where("SELECT name, id FROM {$t}", $params, 'WHERE', [
                [$from === null, 'id >= ?', [$from]],
                [$name === null, "name = ?", [$name]],
            ], ' ORDER BY id LIMIT ?', [2]);
            return array_column(Rt::query($sql, $params, self::COLUMNS), 1);
        };
        self::on($db, $dialect, static function () use ($find): void {
            self::assertSame([1, 2], $find(null, null));
            self::assertSame([2, 3], $find(2, null));
            self::assertSame([3], $find(null, 'c'));
            self::assertSame([], $find(3, 'b'));
        });
    }

    /** @dataProvider dialects */
    public function testAListParamIsBoundAsOneValue(string $dialect): void
    {
        [$db, $t] = self::people($dialect);
        $in = [
            'sqlite' => 'id IN (SELECT value FROM json_each(?))',
            'postgres' => 'id = ANY(?::bigint[])',
            'mysql' => "id IN (SELECT v FROM JSON_TABLE(?, '\$[*]' COLUMNS(v BIGINT PATH '\$')) AS k)",
        ][$dialect];
        $pairs = [
            'sqlite' => "(id, name) IN (SELECT value ->> 0, value ->> 1 FROM json_each(?))",
            'postgres' => "(id, name) IN (SELECT (k ->> 0)::int, k ->> 1 FROM json_array_elements(?::json) AS k)",
            'mysql' => "(id, name) IN (SELECT a, b FROM JSON_TABLE(?, '\$[*]' COLUMNS(a BIGINT PATH '\$[0]', b VARCHAR(40) PATH '\$[1]')) AS k)",
        ][$dialect];
        $array = $dialect === 'postgres' ? Rt::pgArray(...) : Rt::jsonArray(...);
        $read = static fn (string $sql, string $keys): array => Rt::query($sql, [$keys], self::COLUMNS);
        self::on($db, $dialect, static function () use ($t, $in, $pairs, $read, $array): void {
            foreach ([[[1, 3], [1, 3]], [[], []]] as [$keys, $ids]) {
                self::assertSame($ids, array_column($read("SELECT name, id FROM {$t} WHERE {$in} ORDER BY id", $array($keys)), 1));
            }
            foreach ([[[[1, 'a'], [2, 'x'], [3, 'c']], [1, 3]], [[], []]] as [$keys, $ids]) {
                self::assertSame($ids, array_column($read("SELECT name, id FROM {$t} WHERE {$pairs} ORDER BY id", Rt::jsonArray($keys)), 1));
            }
        });
    }

    /**
     * PDO binds a float as a text of 14 digits, and MySQL rounds the last digit of some it reads out of JSON as numbers.
     *
     * @dataProvider dialects
     */
    public function testAFloatKeepsEveryDigit(string $dialect): void
    {
        $db = self::connect($dialect);
        $t = self::table($db, 'float', 'id INTEGER PRIMARY KEY, name DOUBLE PRECISION, n INTEGER');
        $floats = [0.1 + 0.2, 123456789012345.67, 1 / 3, -1.7976931348623157e308, 5e-324, 2.0];
        $list = ['sqlite' => Rt::jsonArray(...), 'postgres' => Rt::pgArray(...), 'mysql' => Rt::jsonArrayFractions(...)][$dialect];
        $in = [
            'sqlite' => 'name IN (SELECT value FROM json_each(?))',
            'postgres' => 'name = ANY(?::float8[])',
            'mysql' => "name IN (SELECT v FROM JSON_TABLE(?, '\$[*]' COLUMNS(v DOUBLE PATH '\$')) AS k)",
        ][$dialect];
        self::on($db, $dialect, static fn () => self::tx($db, $dialect, static function () use ($t, $dialect, $floats, $list, $in): void {
            $saved = static fn (): array => array_map(floatval(...), array_column(Rt::query("SELECT name, id FROM {$t} ORDER BY id", [], self::COLUMNS), 0));
            foreach ($floats as $id => $float) {
                Rt::exec("INSERT INTO {$t} (id, name) VALUES (?, ?)", [$id, $float]);
                self::assertSame([$id], array_column(Rt::query("SELECT name, id FROM {$t} WHERE name = ?", [$float], self::COLUMNS), 1));
                Rt::exec("UPDATE {$t} SET n = ? WHERE name = ?", [1, $float]);
            }
            self::assertSame($floats, $saved());
            self::assertCount(count($floats), Rt::query("SELECT name, id FROM {$t} WHERE {$in} AND n = 1", [$list($floats)], self::COLUMNS));
            if ($dialect === 'mysql') {
                Rt::exec("DELETE FROM {$t}", []);
                $rows = array_map(static fn (int $id): array => ['id' => $id, 'name' => $floats[$id]], array_keys($floats));
                Rt::exec("INSERT INTO {$t} (id, name) SELECT jt.id, JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '\$[*]' COLUMNS(id BIGINT PATH '\$.id', name JSON PATH '\$.name')) jt", [Rt::jsonArrayFractions($rows)]);
                self::assertSame($floats, $saved());
                $hint = '/*scp:pk=name;ai=*/';
                self::assertSame([[$floats[1], 1]], Rt::query("UPDATE {$t} SET n = 2 WHERE name = ? RETURNING name, id {$hint}", [$floats[1]], self::COLUMNS, write: true));
            }
        }));
    }

    /** @dataProvider dialects */
    public function testAFloatIsTheSameTextWhateverTheSettingsAre(string $dialect): void
    {
        $db = self::connect($dialect);
        $t = self::table($db, 'float_settings', 'id INTEGER PRIMARY KEY, name VARCHAR(40), n BIGINT, d DOUBLE PRECISION');
        $texts = ['1' => 1.0, '1.5' => 1.5, '0.1' => 0.1, '0.30000000000000004' => 0.1 + 0.2, '1.0E+25' => 1e25, '-0' => -0.0, '5.0E-324' => 5e-324, '1000000000000000' => 1e15];
        $before = array_map(ini_get(...), ['precision' => 'precision', 'serialize_precision' => 'serialize_precision']);
        $locale = setlocale(LC_NUMERIC, '0');
        setlocale(LC_NUMERIC, 'de_DE.UTF-8', 'fr_FR.UTF-8');
        try {
            foreach (['-1', '5', '14', '17'] as $digits) {
                ini_set('precision', $digits);
                ini_set('serialize_precision', $digits);
                self::on($db, $dialect, static fn () => self::tx($db, $dialect, static function () use ($t, $texts, $digits): void {
                    foreach ($texts as $text => $float) {
                        Rt::exec("DELETE FROM {$t}", []);
                        Rt::exec("INSERT INTO {$t} (id, name, d) VALUES (?, ?, ?)", [1, $float, $float]);
                        [[$name, $d]] = Rt::query("SELECT name, d FROM {$t}", [], ['name', 'd']);
                        self::assertSame([(string) $text, $float === 0.0 ? 0.0 : $float], [$name, (float) $d === 0.0 ? 0.0 : (float) $d], "{$digits}: {$text}");
                    }
                    // A whole one is what a column of integers takes.
                    Rt::exec("UPDATE {$t} SET n = ?", [2.0]);
                    self::assertSame([[2]], Rt::query("SELECT n FROM {$t} WHERE n = ?", [2.0], ['n']));
                }));
                $list = [0.1 + 0.2, ['f' => 1e25, 'n' => 1, 's' => '0.1', 'z' => null], [2.5]];
                self::assertContains(Rt::jsonArray($list), ['[0.30000000000000004,{"f":1.0e+25,"n":1,"s":"0.1","z":null},[2.5]]', '[0.30000000000000004,{"f":1.0E+25,"n":1,"s":"0.1","z":null},[2.5]]']);
                self::assertSame('["0.30000000000000004",{"f":"1.0E+25","n":1,"s":"0.1","z":null},["2.5"]]', Rt::jsonArrayFractions($list));
                // A record may be an object, which stays as it is.
                $record = (object) ['f' => 0.1 + 0.2, 'n' => 1, 'g' => 1.5];
                self::assertSame(['[{"f":"0.30000000000000004","n":1,"g":"1.5"}]', '[{"f":0.30000000000000004,"n":1,"g":1.5}]', 0.1 + 0.2], [Rt::jsonArrayFractions([$record]), Rt::jsonArray([$record]), $record->f]);
                self::assertSame('{0.30000000000000004,1.0E+25,2,"0.1"}', Rt::pgArray([0.1 + 0.2, 1e25, 2.0, '0.1']));
            }
        } finally {
            foreach ($before as $setting => $value) {
                ini_set($setting, (string) $value);
            }
            setlocale(LC_NUMERIC, (string) $locale);
        }
        self::assertSame(['', ''], [Rt::jsonArray([NAN]), Rt::jsonArrayFractions([INF])]); // no JSON: the statement fails
    }

    public function testMySqlRefusesNanAndTheInfinities(): void
    {
        $db = self::connect('mysql');
        $t = self::table($db, 'nan', 'id INTEGER PRIMARY KEY, d DOUBLE');
        $batch = "INSERT IGNORE INTO {$t} (id, d) SELECT jt.id, JSON_UNQUOTE(jt.d) FROM JSON_TABLE(?, '\$[*]' COLUMNS(id BIGINT PATH '\$.id', d JSON PATH '\$.d')) jt";
        foreach ([NAN, INF, -INF] as $float) {
            foreach ([["INSERT INTO {$t} (id, d) VALUES (?, ?)", [1, $float]], [$batch, [Rt::jsonArrayFractions([['id' => 1, 'd' => $float]])]]] as [$sql, $params]) {
                try {
                    self::on($db, 'mysql', static fn () => self::tx($db, 'mysql', static fn () => Rt::exec($sql, $params)));
                    self::fail("{$sql} takes {$float}");
                } catch (SqlFailure $e) {
                    self::assertSame(0, (int) $db->query("SELECT COUNT(*) FROM {$t}")->fetchColumn(), $e->getMessage());
                }
            }
        }
    }

    /** A BIT column stores the text `0` as its byte, 48; a text compared with the integer 0 is equal to it without a number. */
    public function testMySqlWritesAFalseThatABitColumnTakesAndComparesATextWithNoZero(): void
    {
        $db = self::connect('mysql');
        $t = self::table($db, 'false_bit', "id INTEGER PRIMARY KEY, b1 BIT(1), b8 BIT(8), t1 TINYINT(1), name VARCHAR(9), e ENUM('0','1')");
        self::on($db, 'mysql', static fn () => self::tx($db, 'mysql', static function () use ($t): void {
            $columns = ['b1', 'b8', 't1', 'name'];
            $saved = static fn (int $id): array => array_map(strval(...), Rt::queryOne("SELECT b1 + 0 AS b1, b8 + 0 AS b8, t1, name FROM {$t} WHERE id = ?", [$id], $columns));
            Rt::exec("INSERT INTO {$t} (id, b1, b8, t1, name) VALUES (?, ?, ?, ?, ?)", [1, false, false, false, false]);
            Rt::exec("INSERT INTO {$t} (id) VALUES (?), (?), (?), (?)", [2, 3, 6, 7]);
            Rt::exec("UPDATE {$t} SET b1 = ?, b8 = ?, t1 = ?, name = ? WHERE id = ?", [false, false, false, false, 2]);
            Rt::exec("INSERT INTO {$t} (id, b1, b8, t1, name) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE b1 = VALUES(b1), b8 = VALUES(b8), t1 = VALUES(t1), name = VALUES(name)", [3, false, false, false, false]);
            Rt::exec("UPDATE {$t} SET name = '0', t1 = ABS(0), b8 = ?, b1 = ? WHERE id = ?", [false, false, 6]);
            Rt::exec("INSERT INTO {$t} (id, name, t1) VALUES (?, '0', ?) ON DUPLICATE KEY UPDATE name = '0', t1 = VALUES(t1), b8 = ?, b1 = ?", [7, false, false, false]);
            $hint = '/*scp:pk=id;ai=*/';
            self::assertSame([[4]], Rt::query("INSERT INTO {$t} (id, b1, b8, t1, name) VALUES (?, ?, ?, ?, ?) RETURNING id {$hint}", [4, false, false, false, false], ['id'], write: true));
            foreach ([1, 2, 3, 4, 6, 7] as $id) {
                self::assertSame(['0', '0', '0', '0'], $saved($id), "row {$id}");
            }
            Rt::exec("INSERT INTO {$t} (id, name, e) VALUES (?, ?, ?)", [5, 'abc', true]);
            self::assertSame([['1']], Rt::query("SELECT e FROM {$t} WHERE id = 5", [], ['e']));
            self::assertSame(0, Rt::exec("UPDATE {$t} SET t1 = ? WHERE name = ? AND id = ?", [false, false, 5])->changes);
        }));
    }

    /** @dataProvider dialects */
    public function testFalseIsSentAsAFalseTheColumnTakes(string $dialect): void
    {
        $db = self::connect($dialect);
        $t = self::table($db, 'false', 'id INTEGER PRIMARY KEY, flag BOOLEAN, n INTEGER');
        self::on($db, $dialect, static fn () => self::tx($db, $dialect, static function () use ($t, $dialect): void {
            Rt::exec("INSERT INTO {$t} (id, flag) VALUES (?, ?), (?, ?)", [1, false, 2, true]);
            if ($dialect !== 'postgres') {
                Rt::exec("UPDATE {$t} SET n = ? WHERE id = ?", [false, 1]);
                self::assertSame([[0]], Rt::query("SELECT n FROM {$t} WHERE id = 1", [], ['n']));
            }
            self::assertSame([[1]], Rt::query("SELECT id FROM {$t} WHERE flag = ?", [false], ['id']));
            self::assertSame([[2]], Rt::query("SELECT id FROM {$t} WHERE flag = ?", [true], ['id']));
            self::assertSame([[1]], Rt::query("SELECT id FROM {$t} WHERE NOT flag", [], ['id']));
        }));
    }

    /** @dataProvider dialects */
    public function testAStatementRunsAgainAfterItFailed(string $dialect): void
    {
        [$db, $t] = self::people($dialect);
        $insert = "INSERT INTO {$t} (id, name) VALUES (?, ?)";
        self::on($db, $dialect, static function () use ($db, $dialect, $insert, $t): void {
            $e = self::errorOf(static fn () => self::tx($db, $dialect, static fn () => Rt::exec($insert, [1, 'again'])));
            self::assertInstanceOf(\PDOException::class, $e->getPrevious());
            self::assertSame(1, self::tx($db, $dialect, static fn (): int => Rt::exec($insert, [4, 'd'])->changes));
            self::assertSame([[4]], Rt::query("SELECT COUNT(*) FROM {$t}", [], ['c']));
        });
    }

    /** @dataProvider dialects */
    public function testAMiddlewaresRowsArePutBackInColumnOrder(string $dialect): void
    {
        [$db, $t] = self::people($dialect);
        $seen = [];
        $answer = static fn (array $rows): array => $rows;
        $middleware = static function (string $sql, array $params, callable $next) use (&$seen, &$answer): mixed {
            $seen[] = [$sql, $params];
            $result = $next($sql, $params);
            return is_array($result) ? $answer($result) : $result;
        };
        $ctx = new ExecutionContext(new PdoDriver($db), new MiddlewareChain([$middleware]));
        Leaves::withTransport($ctx, $dialect, static function () use ($ctx, $t, $dialect, &$seen, &$answer): void {
            $sql = "SELECT name, id FROM {$t} WHERE id = ?";
            $answer = static fn (array $rows): array => array_map(static fn (\stdClass $r): \stdClass => (object) ['id' => $r->id * 10, 'extra' => 1, 'name' => $r->name], $rows);
            self::assertSame([['b', 20]], Rt::query($sql, [2], self::COLUMNS));
            self::assertSame([[str_replace('?', $dialect === 'postgres' ? '$1' : '?', $sql), [2]]], $seen);
            self::assertSame([[20, 1, 'b']], Rt::query($sql, [2], ['id', 'extra', 'name']));

            $answer = static fn (array $rows): array => array_map(static fn (\stdClass $r): \stdClass => (object) ['name' => null], $rows);
            self::assertSame([[null, AbsentColumn::Value]], Rt::query($sql, [2], self::COLUMNS));
            self::assertSame(1, transaction($ctx, static fn (): int => Rt::exec("UPDATE {$t} SET name = ? WHERE id = ?", ['q', 2])->changes, null, $dialect));
            self::assertCount(6, $seen); // … with its BEGIN and COMMIT
        });
    }

    /** @dataProvider dialects */
    public function testAStatementJoinsTheOpenTransaction(string $dialect): void
    {
        [$db, $t] = self::people($dialect);
        $ctx = Context::forPdo($db);
        $names = static fn (): array => array_column(Rt::query("SELECT name, id FROM {$t} ORDER BY id", [], self::COLUMNS), 0);
        Leaves::withTransport($ctx, $dialect, static function () use ($ctx, $dialect, $t, $names): void {
            $inside = transaction($ctx, static function () use ($t, $names): array {
                Rt::exec("UPDATE {$t} SET name = ? WHERE id = ?", ['tx', 1]);
                return $names();
            }, new TransactionOptions(rollbackOnly: true), $dialect);
            self::assertSame(['tx', 'b', 'c'], $inside);
            self::assertSame(['a', 'b', 'c'], $names());
        });
    }

    /** @dataProvider dialects */
    public function testATransactionsContextIsClosedWithIt(string $dialect): void
    {
        [$db, $t] = self::people($dialect);
        $ctx = Context::forPdo($db);
        $insert = "INSERT INTO {$t} (id, name) VALUES (9, 'late')";
        $kept = withTransaction($ctx, static fn (ExecutionContext $tx): ExecutionContext => $tx);
        $late = [
            static fn () => run($kept, $insert, []),
            static fn () => execute($kept, "SELECT id FROM {$t}", []),
            static fn () => $kept->connectionFor(StatementIntent::read())->rows("SELECT id FROM {$t}", [], ['id']),
            static fn () => runControl($kept, 'BEGIN'),
            // Another transaction on the same connection does not open it again.
            static fn () => withTransaction($ctx, static fn () => run($kept, $insert, [])),
        ];
        foreach ($late as $fn) {
            $e = self::errorOf($fn);
            self::assertInstanceOf(TransactionClosedError::class, $e);
            self::assertSame('Query issued after the transaction function settled.', $e->getMessage());
        }
        self::assertSame([1, 2, 3], array_map(static fn (\stdClass $r): int => $r->id, execute($ctx, "SELECT id FROM {$t} ORDER BY id", [])));
    }

    public function testAStatementOutsideABoundContextIsAnError(): void
    {
        $e = self::errorOf(static fn () => Rt::query('SELECT 1', [], ['a']));
        self::assertInstanceOf(\LogicException::class, $e);
        self::assertStringContainsString('ran with no bound execution context', $e->getMessage());
    }

    /**
     * Every kind of statement on a connection `setConfig()` makes, with and without keepAlive.
     *
     * @dataProvider routed
     */
    public function testRoutedConnections(string $dialect, bool $keepAlive): void
    {
        $db = self::connect($dialect);
        $t = self::table($db, 'routed', $dialect === 'mysql' ? 'id INTEGER AUTO_INCREMENT PRIMARY KEY, name VARCHAR(40) NOT NULL' : 'id SERIAL PRIMARY KEY, name VARCHAR(40) NOT NULL');
        [$host, $port, $user, $password, $database] = self::server($dialect);
        $config = new ConnectionConfig(driver: $dialect, host: $host, port: $port, user: $user, password: $password, database: $database, keepAlive: $keepAlive, queryTimeout: 20000);
        $setup = setConfig([new ConnectionSetup(new PdoPoolFactory(), $config), new ConnectionSetup(new PdoPoolFactory(), $config, 'named')]);
        $ctx = routingContext($setup->routing);
        $hint = $dialect === 'mysql' ? ' /*scp:pk=id;ai=id*/' : '';
        Leaves::withTransport($ctx, $dialect, static function () use ($ctx, $dialect, $t, $hint): void {
            foreach ([null, 'named'] as $connection) {
                $step = static function () use ($t, $hint, $connection): void {
                    [$name, $id] = Rt::queryOne("INSERT INTO {$t} (name) VALUES (?) RETURNING name, id{$hint}", ['new'], self::COLUMNS, write: true, db: $connection);
                    self::assertSame('new', $name);
                    self::assertSame([['new', $id]], Rt::query("SELECT name, id FROM {$t} WHERE id = ?", [$id], self::COLUMNS, db: $connection));
                    self::assertSame([['upd', $id]], Rt::query("UPDATE {$t} SET name = ? WHERE id = ? RETURNING name, id{$hint}", ['upd', $id], self::COLUMNS, write: true, db: $connection));
                    self::assertSame(1, Rt::exec("UPDATE {$t} SET name = ? WHERE id = ?", ['upd', $id], db: $connection)->changes);
                    self::assertSame([['upd', $id]], Rt::query("DELETE FROM {$t} WHERE id = ? RETURNING name, id{$hint}", [$id], self::COLUMNS, write: true, db: $connection));
                };
                routedTransaction($ctx, $step, null, $dialect, $connection);
                self::assertSame([], Rt::query("SELECT name, id FROM {$t} WHERE id > ?", [0], self::COLUMNS, db: $connection));
                self::assertSame([[0]], Rt::query("SELECT COUNT(*) AS n FROM {$t}", [], ['n'], db: $connection));
            }
        });
        $setup->closeAllPools();
    }

    /** @return array<string, array{0: string, 1: bool}> */
    public static function routed(): array
    {
        return ['postgres' => ['postgres', false], 'postgres keepAlive' => ['postgres', true], 'mysql' => ['mysql', false], 'mysql keepAlive' => ['mysql', true]];
    }

    public function testASqliteConnectionTheRuntimeMakesEnforcesForeignKeys(): void
    {
        $setup = setConfig([new ConnectionSetup(new PdoPoolFactory(), new ConnectionConfig(driver: 'sqlite', database: ':memory:'))]);
        $pdo = $setup->routing->registry->pairFor(null)->writer->backingDriver()->pdo();
        $pdo->exec('CREATE TABLE parent (id INTEGER PRIMARY KEY)');
        $pdo->exec('CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id))');
        $ctx = routingContext($setup->routing);
        Leaves::withTransport($ctx, 'sqlite', static function () use ($ctx): void {
            $insert = 'INSERT INTO child (id, parent_id) VALUES (?, ?)';
            self::assertStringContainsString('FOREIGN KEY constraint failed', self::errorOf(static fn () => routedTransaction($ctx, static fn () => Rt::exec($insert, [1, 99]), null, 'sqlite'))->getMessage());
            self::assertSame(1, routedTransaction($ctx, static fn (): int => Rt::exec($insert, [1, null])->changes, null, 'sqlite'));
        });
    }

    /** SQLite computes the rows as they are read: a failure past the first one is an error, not a shorter list. */
    public function testAReadThatFailsPartwayIsAnError(): void
    {
        $db = self::connect('sqlite');
        $t = self::table($db, 'partway', 'id INTEGER PRIMARY KEY, j TEXT');
        $db->exec("INSERT INTO {$t} VALUES (1, '{\"a\":1}'), (2, '{\"a\":2}'), (3, 'bad'), (4, '{\"a\":4}')");
        $sql = "SELECT id, json_extract(j, '\$.a') AS a FROM {$t} WHERE id <> ? ORDER BY id";
        self::on($db, 'sqlite', static function () use ($sql): void {
            $e = self::errorOf(static fn () => Rt::query($sql, [9], ['id', 'a']));
            self::assertStringContainsString('SQLSTATE[HY000]: 1 malformed JSON', $e->getMessage());
            self::assertSame('SQLITE_ERROR', SqlFailure::of($e)->sqliteCode);
            self::assertSame([[1, 1], [2, 2], [4, 4]], Rt::query($sql, [3], ['id', 'a']));
        });
    }

    /** A MySQL write that changes nothing still answers the row its RETURNING names. */
    public function testMysqlReturningOfAWriteThatChangesNothing(): void
    {
        $db = self::connect('mysql');
        foreach (['ai' => 'id INTEGER AUTO_INCREMENT PRIMARY KEY', 'own' => 'id INTEGER PRIMARY KEY'] as $kind => $key) {
            $t = self::table($db, "same_{$kind}", "{$key}, email VARCHAR(40) NOT NULL UNIQUE, name VARCHAR(40)");
            $db->exec("INSERT INTO {$t} (id, email, name) VALUES (5, 'a@x', 'same')");
            $hint = '/*scp:pk=id;ai=' . ($kind === 'ai' ? 'id' : '') . ';conflict=email*/';
            self::on($db, 'mysql', static fn () => self::tx($db, 'mysql', static function () use ($t, $hint): void {
                $upsert = "INSERT INTO {$t} (id, email, name) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name) RETURNING name, id {$hint}";
                self::assertSame(['same', 5], Rt::queryOne($upsert, [5, 'a@x', 'same'], self::COLUMNS, write: true));
                self::assertSame(['same', 6], Rt::queryOne($upsert, [6, 'b@x', 'same'], self::COLUMNS, write: true));
                self::assertSame(['same', 5], Rt::queryOne("UPDATE {$t} SET name = ? WHERE id = ? RETURNING name, id {$hint}", ['same', 5], self::COLUMNS, write: true));
                self::assertSame([], Rt::query("UPDATE {$t} SET name = ? WHERE id = ? RETURNING name, id {$hint}", ['same', 99], self::COLUMNS, write: true));
                $many = "INSERT INTO {$t} (id, email, name) SELECT jt.id, JSON_UNQUOTE(jt.email), JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '\$[*]' COLUMNS(id BIGINT PATH '\$.id', email JSON PATH '\$.email', name JSON PATH '\$.name')) jt ON DUPLICATE KEY UPDATE name = VALUES(name) RETURNING name, id {$hint}";
                $rows = [['id' => 5, 'email' => 'a@x', 'name' => 'same'], ['id' => 6, 'email' => 'b@x', 'name' => 'same'], ['id' => 7, 'email' => 'c@x', 'name' => 'same']];
                self::assertSame([['same', 5], ['same', 6], ['same', 7]], Rt::query($many, [json_encode($rows)], self::COLUMNS, write: true));
                self::assertSame([['same', 5]], Rt::query("DELETE FROM {$t} WHERE id = ? RETURNING name, id {$hint}", [5], self::COLUMNS, write: true));
            }));
        }
    }
}
