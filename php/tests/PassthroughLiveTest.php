<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\Leaves;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\transaction;
use function LiteDbModel\Runtime\use_;
use function LiteDbModel\Runtime\withMiddlewareScope;

/**
 * LIVE-DB (PG:5433, MySQL:3307): a `passthrough` column (`CastColumns.passthrough`) is read as text — a BYTEA / BLOB /
 * VARBINARY as its base64 text, an integer as its decimal text, a date and time as the text a `datetime()` column
 * reads, a text column as it is. The server of MySQL is asked once for a statement which of its columns hold bytes.
 * A `TIME` column, of no cast, reads as a text in the form of the database.
 * Set LITEDBMODEL_SKIP_LIVE=1 to run the pure-unit suite.
 */
final class PassthroughLiveTest extends TestCase
{
    private const SQL = 'SELECT b, t, n, ts, vb, vc FROM pt_php ORDER BY id';

    private const SCHEMA = [
        'postgres' => [
            'DROP TABLE IF EXISTS pt_php',
            'CREATE TABLE pt_php (id INT PRIMARY KEY, b BYTEA, t TEXT, n INT, ts TIMESTAMP, vb BYTEA, vc VARCHAR(16))',
            "INSERT INTO pt_php VALUES (1, '\\x00ff6162', 'hello', 5, '2024-06-15 10:30:00', 'ab', 'xy'), (2, NULL, NULL, NULL, NULL, NULL, NULL)",
        ],
        'mysql' => [
            'DROP TABLE IF EXISTS pt_php',
            'CREATE TABLE pt_php (id INT PRIMARY KEY, b BLOB, t TEXT, n INT, ts DATETIME, vb VARBINARY(16), vc VARCHAR(16))',
            "INSERT INTO pt_php VALUES (1, X'00FF6162', 'hello', 5, '2024-06-15 10:30:00', 'ab', 'xy'), (2, NULL, NULL, NULL, NULL, NULL, NULL)",
        ],
    ];

    protected function setUp(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB integration test skipped');
        }
    }

    /** @return array<string, array{0: string, 1: callable(): \PDO}> */
    public static function databases(): array
    {
        return MiddlewareLiveTest::liveDrivers();
    }

    /** @param list<string>|null $passthrough */
    private static function opts(?array $passthrough): \stdClass
    {
        return (object) ['cast' => (object) ['bool' => null, 'text' => null, 'passthrough' => $passthrough], 'db' => null, 'guard' => null, 'parts' => null];
    }

    // @verifies GEN-12
    /**
     * @dataProvider databases
     */
    public function testAPassthroughColumnReadsAsText(string $dialect, callable $connect): void
    {
        $pdo = $connect();
        foreach (self::SCHEMA[$dialect] as $stmt) {
            $pdo->exec($stmt);
        }
        $seen = new \ArrayObject();
        $ctx = Context::of($pdo);
        $read = static fn (?array $passthrough, string $sql = self::SQL): array => withMiddlewareScope(static function () use ($ctx, $dialect, $passthrough, $sql, $seen): array {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use ($seen): mixed {
                $seen[] = $sql;
                return $next($sql, $params);
            }]));
            return Leaves::withTransport($ctx, $dialect, static fn (): array => Leaves::executeSQL($sql, [], '', '', 0, 0, self::opts($passthrough)));
        });
        $datetime = $read(null, 'SELECT ts FROM pt_php ORDER BY id')[0]->ts;
        $passthrough = ['b', 't', 'n', 'ts', 'vb', 'vc'];
        $want = [
            (object) ['b' => 'AP9hYg==', 't' => 'hello', 'n' => '5', 'ts' => $datetime, 'vb' => 'YWI=', 'vc' => 'xy'],
            (object) ['b' => null, 't' => null, 'n' => null, 'ts' => null, 'vb' => null, 'vc' => null],
        ];
        // How many prepared statements the session ran, its own asking included (MySQL counts them; PostgreSQL has
        // no such counter).
        $executed = static fn (): int => $dialect === 'mysql' ? (int) $pdo->query("SHOW SESSION STATUS LIKE 'Com_stmt_execute'")->fetch(\PDO::FETCH_NUM)[1] : 0;
        $counts = [$executed()];
        foreach ([1, 2, 3] as $_) {
            $this->assertEquals($want, $read($passthrough));
            $counts[] = $executed();
        }
        if ($dialect === 'mysql') {
            // The first read of the statement asks the server once more than the later reads; they ask it no more.
            $this->assertSame([1, 0], [($counts[1] - $counts[0]) - ($counts[2] - $counts[1]), ($counts[2] - $counts[1]) - ($counts[3] - $counts[2])]);
        }
        $this->assertSame('2024-06-15 10:30:00', $datetime);
        // The server is asked by the connection, not through the middleware: each read is one statement.
        $this->assertSame(['SELECT ts FROM pt_php ORDER BY id', self::SQL, self::SQL, self::SQL], $seen->getArrayCopy());
        $pdo->exec('DROP TABLE pt_php');
    }

    // @verifies GEN-12
    /** What the bytes of a column are is not of the table its name stands with: a statement can name the table and the column anew. */
    public function testTheBytesOfAColumnAreBase64WhereverItComesFromOnMysql(): void
    {
        [$dialect, $connect] = MiddlewareLiveTest::liveDrivers()['mysql'];
        $pdo = $connect();
        foreach (self::SCHEMA['mysql'] as $stmt) {
            $pdo->exec($stmt);
        }
        $ctx = Context::of($pdo);
        $row = static fn (string $sql, array $params = []): array => get_object_vars(Leaves::withTransport($ctx, $dialect, static fn (): array => Leaves::executeSQL($sql, $params, '', '', 0, 0, self::opts(['b', 't', 'n', 'x'])))[0]);
        $want = ['b' => 'AP9hYg==', 't' => 'hello', 'n' => '5'];

        $this->assertSame($want, $row('SELECT u.b, u.t, u.n FROM pt_php AS u WHERE u.id = ?', [1]));
        $this->assertSame($want, $row('SELECT u.b, u.t, u.n FROM pt_php u JOIN pt_php AS o ON o.id = u.id ORDER BY u.id LIMIT ?', [1]));
        $this->assertSame($want, $row("SELECT * FROM (SELECT b, t, n FROM pt_php WHERE id = ?) AS q -- a note", [1]));
        $this->assertSame($want, $row('WITH k AS (SELECT 1 AS id) SELECT b, t, n FROM pt_php JOIN k USING (id);'));
        $this->assertSame(['x' => 'AP9hYg=='], $row('SELECT b AS x FROM pt_php WHERE id = 1'));
        $this->assertSame(['x' => 'hello'], $row('SELECT t AS x FROM pt_php WHERE id = 1'));
        $this->assertSame(['x' => 'AP9hYjA='], $row("SELECT CONCAT(b, X'30') AS x FROM pt_php WHERE id = 1 UNION ALL SELECT b FROM pt_php WHERE id = 9"));
        $this->assertSame(['x' => 'AP9hYg=='], $row('SELECT t AS x, b AS x FROM pt_php WHERE id = 1 FOR UPDATE'));
        $this->assertSame(['x' => 'AP9hYg=='], $row('SELECT SQL_CALC_FOUND_ROWS u.b AS x FROM pt_php u ORDER BY u.id LIMIT 1'));
        $this->assertSame(['x' => 'AP9hYg=='], $row("SELECT b AS x FROM pt_php /* a ; */ WHERE t <> 'it''s; \\' -- #' ORDER BY id; -- the end"));
        $this->assertSame(['x' => 'AP9hYg=='], $row('SELECT q.b AS x FROM (SELECT b, 1 AS `high_priority` FROM pt_php WHERE id = 1) q WHERE q.`high_priority` = 1 # the end'));
        $this->assertSame(['x' => 'AP9hYg=='], $row("SELECT b AS x FROM pt_php WHERE id = 1 AND t <> '" . str_repeat('x', 200_000) . "'"));
        $this->assertSame('pt_php', array_values(get_object_vars(Leaves::withTransport($ctx, $dialect, static fn (): array => Leaves::executeSQL("SHOW TABLES LIKE 'pt_php'", [], '', '', 0, 0, self::opts(['Tables_in_' . $pdo->query('SELECT DATABASE()')->fetchColumn() . ' (pt_php)'])))[0]))[0]);
        foreach ([\PDO::ERRMODE_SILENT, \PDO::ERRMODE_WARNING] as $mode) { // a connection the application opened
            $pdo->setAttribute(\PDO::ATTR_ERRMODE, $mode);
            $this->assertSame(['x' => 'AP9hYg=='], $row('SELECT u.b AS x FROM pt_php u WHERE u.id = 1 LIMIT 1'));
            $this->assertSame('pt_php', array_values($row("SHOW TABLES LIKE 'pt_php'"))[0]);
        }
        $pdo->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $pdo->exec('DROP TABLE pt_php');
    }

    // @verifies GEN-12-2
    /** A PostgreSQL bytea of no declared type is its base64 text, of an array too, also after a NULL of its column. */
    public function testABytesColumnOfNoTypeReadsAsBase64OnPostgres(): void
    {
        [$dialect, $connect] = MiddlewareLiveTest::liveDrivers()['postgres'];
        $pdo = $connect();
        $ctx = Context::of($pdo);
        $read = static fn (string $sql): array => Leaves::withTransport($ctx, $dialect, static fn (): array => Leaves::executeSQL($sql, [], '', '', 0, 0, null));

        $this->assertEquals(
            [(object) ['a' => 'YWI=', 'b' => '', 'v' => ['/w==', null]]],
            $read("SELECT '\\x6162'::bytea AS a, ''::bytea AS b, ARRAY['\\xff'::bytea, NULL] AS v"),
        );
        $sql = "SELECT v FROM (VALUES (1, NULL::bytea), (2, '\\xff'::bytea)) t(i, v) ORDER BY i";
        $this->assertEquals([(object) ['v' => null], (object) ['v' => '/w==']], $read($sql));
    }

    // @verifies GEN-12
    /**
     * @dataProvider databases
     */
    public function testATimeColumnReadsAsTheDatabasesText(string $dialect, callable $connect): void
    {
        $pdo = $connect();
        // A TIME of MySQL is a span, which may be negative and pass a day.
        $second = $dialect === 'mysql' ? '-26:00:01' : '23:59:59';
        $pdo->exec('DROP TABLE IF EXISTS time_php');
        $pdo->exec('CREATE TABLE time_php (part TIME(2), whole TIME)');
        $pdo->exec("INSERT INTO time_php VALUES ('08:05:00.25', '{$second}')");
        $ctx = Context::of($pdo);

        $rows = withMiddlewareScope(static fn (): array => Leaves::withTransport($ctx, $dialect, static fn (): array => Leaves::executeSQL('SELECT part, whole FROM time_php', [], '', '', 0, 0, null)));

        $this->assertSame([['part' => '08:05:00.25', 'whole' => $second]], array_map('get_object_vars', $rows));
        $pdo->exec('DROP TABLE time_php');
    }

    // @verifies GEN-12, CRUD-4-1
    /**
     * On MySQL a write runs the plan of its keys, and the read of them reads a passthrough key of bytes as its base64
     * text: the statement's read has both. PostgreSQL returns them by RETURNING.
     *
     * @dataProvider databases
     */
    public function testAWriteThatReturnsItsKeysReadsAPassthroughKeyAsText(string $dialect, callable $connect): void
    {
        $pdo = $connect();
        $pdo->exec('DROP TABLE IF EXISTS pt_php_key');
        if ($dialect === 'mysql') {
            $pdo->exec('CREATE TABLE pt_php_key (id VARBINARY(16) PRIMARY KEY, note TEXT)');
            $pdo->exec("INSERT INTO pt_php_key VALUES (X'00FF01', 'a'), (X'02', 'b')");
            $sql = 'DELETE FROM pt_php_key WHERE note = ?';
            $keys = (object) [
                'after' => null, 'anchorSql' => '', 'before' => (object) ['params' => ['a'], 'sql' => 'SELECT id FROM pt_php_key WHERE note = ?', 'tail' => ' ORDER BY id FOR UPDATE'],
                'counted' => true, 'duplicates' => null, 'idColumn' => '', 'skipsDuplicate' => false,
            ];
        } else {
            $pdo->exec('CREATE TABLE pt_php_key (id BYTEA PRIMARY KEY, note TEXT)');
            $pdo->exec("INSERT INTO pt_php_key VALUES ('\\x00ff01', 'a'), ('\\x02', 'b')");
            $sql = 'DELETE FROM pt_php_key WHERE note = ? RETURNING id';
            $keys = null;
        }
        $ctx = Context::of($pdo);
        try {
            $removed = Leaves::withTransport($ctx, $dialect, static fn (): array => transaction($ctx, static fn (): array => Leaves::writeReturningSQL($sql, ['a'], $keys, '', '', 0, 0, self::opts(['id'])), null, $dialect));
            $this->assertEquals([(object) ['id' => 'AP8B']], $removed);
            $this->assertSame([['b']], $pdo->query('SELECT note FROM pt_php_key')->fetchAll(\PDO::FETCH_NUM));
        } finally {
            $pdo->exec('DROP TABLE IF EXISTS pt_php_key');
        }
    }
}
