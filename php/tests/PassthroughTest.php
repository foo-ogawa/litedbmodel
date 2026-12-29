<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Leaves;
use PHPUnit\Framework\TestCase;

/**
 * A `passthrough` column (`CastColumns.passthrough`) is read as text on SQLite: a BLOB as its base64 text, an integer as
 * its decimal text, a date and time as the text the database stores, the same text a `datetime()` column reads. A
 * column of no other cast reads as it did.
 */
final class PassthroughTest extends TestCase
{
    private const SQL = 'SELECT b, t, n, ts FROM pt ORDER BY id';

    /** @param list<string>|null $passthrough */
    private static function opts(?array $passthrough): \stdClass
    {
        return (object) ['cast' => (object) ['bool' => null, 'text' => null, 'passthrough' => $passthrough], 'db' => null, 'guard' => null, 'parts' => null];
    }

    // @verifies GEN-12
    public function testAPassthroughColumnReadsAsText(): void
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE pt (id INTEGER PRIMARY KEY, b BLOB, t TEXT, n INTEGER, ts TEXT)');
        $pdo->exec("INSERT INTO pt VALUES (1, X'00FF6162', 'hello', 5, '2024-06-15 10:30:00'), (2, NULL, NULL, NULL, NULL), (3, 'not bytes', X'6869', 7, NULL)");
        $read = static fn (?array $passthrough): array => Leaves::withTransport($pdo, 'sqlite', static fn (): array => Leaves::executeSQL(self::SQL, [], '', '', 0, 0, self::opts($passthrough)));
        $plain = $read(null);
        $this->assertEquals([
            (object) ['b' => 'AP9hYg==', 't' => 'hello', 'n' => '5', 'ts' => $plain[0]->ts],
            (object) ['b' => null, 't' => null, 'n' => null, 'ts' => null],
            // A cell is a BLOB or not for its own row: SQLite has no type for the column.
            (object) ['b' => 'not bytes', 't' => 'aGk=', 'n' => '7', 'ts' => null],
        ], $read(['b', 't', 'n', 'ts']));
        $this->assertEquals((object) ['b' => "\x00\xffab", 't' => 'hello', 'n' => 5, 'ts' => '2024-06-15 10:30:00'], $plain[0]);
    }
}
