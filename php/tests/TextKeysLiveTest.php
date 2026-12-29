<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use BehaviorContractsNative\TextKeys\CodeKind;
use BehaviorContractsNative\TextKeys\CodeName;
use BehaviorContractsNative\TextKeys\NewCode;
use BehaviorContractsNative\TextKeys\NewDoc;
use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\LiveDb;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\transaction;

/**
 * LIVE-DB (PG:5433): a CHAR(n), an ENUM, a VARCHAR and a TEXT column as the keys of relations and of batches, and as the
 * values of batches (`conformance/text-keys.ts`).
 */
final class TextKeysLiveTest extends TestCase
{
    private const DROP = ['DROP TABLE IF EXISTS tk_numbers', 'DROP TYPE IF EXISTS tk_number', 'DROP TABLE IF EXISTS tk_docs', 'DROP TABLE IF EXISTS tk_tagged', 'DROP TABLE IF EXISTS tk_items', 'DROP TABLE IF EXISTS tk_codes', 'DROP TYPE IF EXISTS tk_kind'];
    private const SCHEMA = [
        "CREATE TYPE tk_number AS ENUM ('7', '8')",
        "CREATE TABLE tk_numbers (id INT PRIMARY KEY, kind tk_number, code CHAR(6), name VARCHAR(40), note TEXT)",
        "INSERT INTO tk_numbers VALUES (1, '7', '7', '7', '7'), (2, '8', '7', '7', '7'), (3, '8', '8', '1e+21', '1.5e+21'), (4, '8', '8', '1e-7', '1.5e-7'), (5, '8', '8', '100000000000000000000', '0.000001'), (6, '8', '8', '0.1', '-0.1'), (7, '8', '8', '1', '0'), (8, '8', '8', '621984972275886.2', '9'), (9, '8', '8', '1.0', '0.0')",
        "CREATE TYPE tk_kind AS ENUM ('new', 'old')",
        'CREATE TABLE tk_docs (id BIGINT PRIMARY KEY, doc JSONB)',
        'CREATE TABLE tk_tagged (id INT, tags TEXT[])',
        "INSERT INTO tk_tagged VALUES (1, ARRAY['a', 'b'])",
        'CREATE TABLE tk_codes (code CHAR(6) PRIMARY KEY, kind tk_kind, name VARCHAR(20), note TEXT)',
        'CREATE TABLE tk_items (id INT PRIMARY KEY, code CHAR(6), kind tk_kind, name VARCHAR(20), note TEXT)',
        "INSERT INTO tk_codes VALUES ('AB', 'new', 'a', 'x'), ('CD', 'old', 'b', 'y'), ('ABCDEF', 'new', 'c', 'z')",
        "INSERT INTO tk_items VALUES (1, 'AB', 'new', 'a', 'x'), (2, 'AB', 'old', 'a', 'x'), (3, 'CD', 'old', 'b', 'x'), "
            . "(4, 'ABCDEF', 'new', 'c', 'z'), (5, 'ABCDEF', 'new', 'c', 'z')",
    ];

    private \PDO $db;

    protected function setUp(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB test skipped');
        }
        $this->db = LiveDb::postgres(
            getenv('TEST_DB_HOST') ?: 'localhost',
            (int) (getenv('TEST_DB_PORT') ?: '5433'),
            getenv('TEST_DB_USER') ?: 'testuser',
            getenv('TEST_DB_PASSWORD') ?: 'testpass',
            getenv('TEST_DB_NAME') ?: 'testdb',
        );
        foreach ([...self::DROP, ...self::SCHEMA] as $statement) {
            $this->db->exec($statement);
        }
    }

    protected function tearDown(): void
    {
        if (isset($this->db)) {
            foreach (self::DROP as $statement) {
                $this->db->exec($statement);
            }
        }
    }

    // @verifies REL-1, SQL-2, CRUD-7, COND-10-1, GEN-12-4
    public function testTextColumnsAreKeysAndValues(): void
    {
        $keys = require __DIR__ . '/../conformance/behaviors_text_keys.php';
        $on = fn (callable $fn): mixed => Leaves::withTransport($this->db, 'postgres', $fn);
        $ids = static fn (array $items): array => array_map(static fn (object $i): ?int => $i->id, $items);
        $names = static fn (array $codes): array => array_map(static fn (object $c): string => rtrim($c->code), $codes);

        $codes = $on(static fn (): array => $keys::load());
        self::assertSame([
            ['AB', [1, 2], [1, 4, 5], [1], [1, 2], [1], [1]],
            ['ABCDEF', [4, 5], [1, 4, 5], [4, 5], [4, 5], [4], [4]],
            ['CD', [3], [2, 3], [3], [], [3], [3]],
        ], array_map(static fn (object $c): array => [
            rtrim($c->code), $ids($c->byCode()), $ids($c->byKind()), $ids($c->byBoth()), $ids($c->byText()), $ids($c->first()), $ids($c->firstOfBoth()),
        ], $codes));
        // An array column declared as a text fails where it is read.
        try {
            $on(static fn (): array => $keys::tagsAsText());
            self::fail('an array was read as a text');
        } catch (\BehaviorContractsNative\BehaviorError $e) {
            self::assertStringContainsString('tags: expected string, got arr', $e->getMessage());
        }
        self::assertSame([[1], [4, 5], []], array_map(static fn (object $c): array => $ids($c->newItems()), $on(static fn (): array => $keys::loadNew())));

        $ab = $codes[0]->code;
        self::assertSame(['AB', 'CD'], $names($on(static fn (): array => $keys::byCodes([$ab, 'CD']))));
        self::assertSame([], $on(static fn (): array => $keys::byCodes([])));
        self::assertSame(['AB', 'ABCDEF'], $names($on(static fn (): array => $keys::byKinds(['new']))));
        self::assertSame([], $on(static fn (): array => $keys::byKinds([])));

        $ctx = Context::of($this->db);
        Leaves::withTransport($ctx, 'postgres', static fn (): mixed => transaction($ctx, static function () use ($keys, $ab): void {
            $keys::add([new NewCode(code: 'EF', kind: 'old', name: 'd', note: 'w'), new NewCode(code: 'GH', kind: 'new', name: 'e', note: '')]);
            $keys::rename([new CodeName(code: $ab, kind: 'new', name: 'A'), new CodeName(code: 'CD', kind: 'new', name: 'not this')]);
            $keys::setKinds([new CodeKind(code: $ab, kind: 'old'), new CodeKind(code: 'EF', kind: 'new')]);
            $keys::add([]);
            $keys::rename([]);
            $keys::setKinds([]);
        }, null, 'postgres'));
        self::assertSame([
            ['AB', 'old', 'A', 'x'],
            ['ABCDEF', 'new', 'c', 'z'],
            ['CD', 'old', 'b', 'y'],
            ['EF', 'new', 'd', 'w'],
            ['GH', 'new', 'e', ''],
        ], array_map(static fn (object $c): array => [rtrim($c->code), $c->kind, $c->name, $c->note], $on(static fn (): array => $keys::byKinds(['new', 'old']))));

        // A string argument of a JSON column is written as the text of its document, by a create and by a batch.
        Leaves::withTransport($ctx, 'postgres', static fn (): mixed => transaction($ctx, static fn (): mixed => $keys::addDocs(1, '{"a":1}', [new NewDoc(doc: '{"a":2}', id: 2)]), null, 'postgres'));
        self::assertSame('object:1 object:2', $this->db->query("SELECT string_agg(jsonb_typeof(doc) || ':' || (doc->>'a'), ' ' ORDER BY id) FROM tk_docs")->fetchColumn());
    }

    // @verifies RAW-2-02
    public function testAStatementWithNumberedPlaceholdersTakesItsValuesByNumber(): void
    {
        $keys = require __DIR__ . '/../conformance/behaviors_text_keys.php';
        $on = fn (callable $fn): mixed => Leaves::withTransport($this->db, 'postgres', $fn);
        $found = static fn (string $name, string $note): array => array_map(static fn (object $c): string => rtrim($c->code), $on(static fn (): array => $keys::numbered($name, $note)));

        self::assertSame(['AB'], $found('a', 'x'));
        self::assertSame([], $found('x', 'a'));
        $on(static fn (): mixed => $keys::renumber('a', 'n'));
        self::assertSame(['AB'], $found('a', 'n'));
        self::assertSame(['CD'], $found('b', 'y'));
    }

    // @verifies FR-024-06
    public function testANumberComparedWithATextIsSentAsTheTextJavaScriptHasOfIt(): void
    {
        $keys = require __DIR__ . '/../conformance/behaviors_text_keys.php';
        $ids = fn (callable $fn): array => array_map(static fn (object $r): int => $r->id, Leaves::withTransport($this->db, 'postgres', $fn));

        self::assertSame([1], $ids(static fn (): array => $keys::numbersOf(7)));
        $fractions = [[1e21, 1.5e21], [1e-7, 1.5e-7], [1e20, 1e-6], [0.1, -0.1], [1.0, 0.0], [621984972275886.25, 9.0]];
        self::assertSame([[3], [4], [5], [6], [7], [8]], array_map(static fn (array $of): array => $ids(static fn (): array => $keys::fractionsOf(...$of)), $fractions));
        self::assertSame([3, 4, 5, 6, 7, 8], $ids(static fn (): array => $keys::fractionsIn(array_column($fractions, 0))));
    }
}
