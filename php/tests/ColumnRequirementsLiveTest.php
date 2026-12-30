<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\LiveDb;
use LiteDbModel\Runtime\Middleware;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\use_;
use function LiteDbModel\Runtime\withMiddlewareScope;

/**
 * What a read gives with every condition left out, and of a NULL, on each database, with the module generated for it. The
 * database is this file's own.
 */
final class ColumnRequirementsLiveTest extends TestCase
{
    private const NAME = 'scp_columns_php';

    private object $m;
    /** The application's own connection. */
    private \PDO $outside;
    private ?string $file = null;

    /** @return array<string, array{string}> */
    public static function servers(): array
    {
        return ['postgres' => ['postgres'], 'mysql' => ['mysql']];
    }

    protected function tearDown(): void
    {
        if ($this->file !== null) {
            unlink($this->file);
            $this->file = null;
        }
    }

    private function open(string $kind): void
    {
        if ($kind !== 'sqlite' && getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB integration test skipped');
        }
        $root = dirname(__DIR__, 2);
        static $modules = []; // loaded once
        $this->m = $modules[$kind] ??= require "{$root}/php/conformance/behaviors_{$kind}.php";
        $env = static fn (string $name, string $default): string => getenv($name) ?: $default;
        $config = match ($kind) {
            'sqlite' => ['driver' => 'sqlite', 'database' => $this->file = (string) tempnam(sys_get_temp_dir(), 'lm-')],
            'postgres' => [
                'driver' => 'postgres', 'host' => $env('TEST_DB_HOST', '127.0.0.1'), 'port' => (int) $env('TEST_DB_PORT', '5433'),
                'user' => $env('TEST_DB_USER', 'testuser'), 'password' => $env('TEST_DB_PASSWORD', 'testpass'), 'database' => self::NAME,
            ],
            'mysql' => [
                'driver' => 'mysql', 'host' => $env('TEST_MYSQL_HOST', '127.0.0.1'), 'port' => (int) $env('TEST_MYSQL_PORT', '3307'),
                'user' => $env('TEST_MYSQL_ROOT_USER', 'root'), 'password' => $env('TEST_MYSQL_ROOT_PASSWORD', 'testpass'), 'database' => self::NAME,
            ],
        };
        $connect = static fn (string $name): \PDO => match ($kind) {
            'sqlite' => new \PDO("sqlite:{$name}"),
            'postgres' => LiveDb::postgres($config['host'], $config['port'], $config['user'], $config['password'], $name),
            'mysql' => LiveDb::mysql($config['host'], $config['port'], $config['user'], $config['password'], $name),
        };
        if ($kind !== 'sqlite') {
            $admin = $connect($kind === 'postgres' ? $env('TEST_DB_NAME', 'testdb') : 'mysql');
            $admin->exec('DROP DATABASE IF EXISTS ' . self::NAME . ($kind === 'postgres' ? ' WITH (FORCE)' : ''));
            $admin->exec('CREATE DATABASE ' . self::NAME);
        }
        $this->outside = $connect($config['database']);
        foreach (json_decode((string) file_get_contents("{$root}/conformance/vectors-livedb/livedb.json"))->schema as $statement) {
            $this->outside->exec($statement);
        }
        DBModel::setConfig($config);
    }

    // @verifies FR-013-02
    #[DataProvider('servers')]
    public function testAReadWithEveryConditionLeftOutHasNoWhereAndGivesAllTheRows(string $kind): void
    {
        $this->open($kind);
        $sent = [];
        $rows = Middleware::run(function () use (&$sent): array {
            return withMiddlewareScope(function () use (&$sent): array {
                use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$sent): mixed {
                    $sent[] = [$sql, $params];
                    return $next($sql, $params);
                }]));
                return $this->m::optionalOnlyFeed();
            });
        });
        $this->assertCount(1, $sent);
        $this->assertStringNotContainsStringIgnoringCase('where', $sent[0][0]);
        $this->assertSame([], $sent[0][1]);
        $every = $this->outside->query('SELECT id FROM conf_posts ORDER BY id')->fetchAll(\PDO::FETCH_COLUMN);
        $this->assertCount(3, $every);
        $this->assertSame(array_map(intval(...), $every), array_map(static fn (object $row): int => $row->id, $rows));
    }

    // @verifies FR-013-02
    public function testAReadWithEveryConditionLeftOutHasNoWhereAndGivesAllTheRows_sqlite(): void
    {
        $this->testAReadWithEveryConditionLeftOutHasNoWhereAndGivesAllTheRows('sqlite');
    }

    // @verifies FR-019-02
    #[DataProvider('servers')]
    public function testTheFailureOfANullInAColumnThatHoldsNoneNamesTheColumn(string $kind): void
    {
        $this->open($kind);
        $this->assertCount(1, $this->outside->query('SELECT id FROM conf_names WHERE id = 2 AND name IS NULL')->fetchAll());
        $failure = null;
        try {
            Middleware::run(fn () => $this->m::namesOf(2));
        } catch (\Throwable $e) {
            $failure = $e;
        }
        $this->assertNotNull($failure, 'the read did not fail');
        $this->assertMatchesRegularExpression('/\bname\b/', $failure->getMessage());
    }

    // @verifies FR-019-02
    public function testTheFailureOfANullInAColumnThatHoldsNoneNamesTheColumn_sqlite(): void
    {
        $this->testTheFailureOfANullInAColumnThatHoldsNoneNamesTheColumn('sqlite');
    }

    // @verifies FR-019-03
    #[DataProvider('servers')]
    public function testANullInAColumnThatCanHoldOneIsTheNullOfTheLanguage(string $kind): void
    {
        $this->open($kind);
        $this->outside->exec('UPDATE conf_users SET name = NULL WHERE id = 1');
        $this->outside->exec('UPDATE conf_posts SET status = NULL WHERE id = 10');
        [$user, $rows, $bounds] = Middleware::run(fn () => [$this->m::userWithPosts(1), $this->m::optionalOnlyFeed(1), $this->m::messageBounds(10 ** 15)]);
        $this->assertNull($user->name);
        $this->assertSame([null, 'draft'], array_map(static fn (object $row): ?string => $row->status, $rows));
        $this->assertSame([[0, null, null]], array_map(static fn (object $row): array => [$row->n, $row->first_at, $row->last_at], $bounds));
    }

    // @verifies FR-019-03
    public function testANullInAColumnThatCanHoldOneIsTheNullOfTheLanguage_sqlite(): void
    {
        $this->testANullInAColumnThatCanHoldOneIsTheNullOfTheLanguage('sqlite');
    }

    // @verifies GEN-14-02
    #[DataProvider('servers')]
    public function testAColumnTheTableDoesNotHaveIsTheNullOfTheLanguageInARowOfARelation(string $kind): void
    {
        $this->open($kind);
        $posts = Middleware::run(fn (): array => array_merge(...array_map(static fn (object $user): array => $user->modelSubtitlePosts(), $this->m::usersWithModelSubtitle())));
        $read = array_map(static fn (object $post): array => [$post->id, $post->title, get_object_vars($post)['subtitle'] ?? null, property_exists($post, 'subtitle')], $posts);
        $this->assertSame([[10, 'a1', null, true], [11, 'a2', null, true], [12, 'b1', null, true]], $read);
    }

    // @verifies GEN-14-02
    public function testAColumnTheTableDoesNotHaveIsTheNullOfTheLanguageInARowOfARelation_sqlite(): void
    {
        $this->testAColumnTheTableDoesNotHaveIsTheNullOfTheLanguageInARowOfARelation('sqlite');
    }

    // @verifies FR-011-02
    #[DataProvider('servers')]
    public function testADocumentIsReadAsItWasWrittenAndANullInOneIsNoNullOfTheColumn(string $kind): void
    {
        $this->open($kind);
        if ($kind === 'postgres') { // the type a JSON column has there; the table of the corpus is JSON
            $this->outside->exec('ALTER TABLE conf_papers ALTER COLUMN doc TYPE JSONB');
        }
        // A document of every kind of value. A field with no value is not in it, and one that is null is.
        $paper = [
            'title' => "水 \"a\\b\" 'c'\n🌱", 'part' => ['name' => '', 'notes' => new \stdClass(), 'sizes' => [0.1, -2.5]], 'notes' => new \stdClass(), 'tags' => [],
            'size' => 1234.5678, 'serial' => '9007199254740993', 'shown' => true, 'closed' => false, 'mark' => null,
        ];
        $other = ['notes' => (object) ['body' => 'b'], 'tags' => ['', '水'], 'mark' => 'm'];
        $texts = [7 => json_encode($paper), 8 => '{}', 9 => '[]', 10 => 'null', 11 => '[{"a": [1, null, "null"]}, 9007199254740993]'];
        $names = '\\BehaviorContractsNative\\Conformance\\';
        [$Paper, $Part, $Notes, $Row] = ["{$names}Paper", "{$names}PaperPart", "{$names}PaperNotes", "{$names}PaperRow"];
        $of = static function (array $over = []) use ($paper, $Paper, $Part, $Notes): object {
            $fields = [...$paper, ...$over];
            $part = [...$fields['part'], 'notes' => new $Notes(...(array) $fields['part']['notes'])];
            return new $Paper(...[...$fields, 'notes' => new $Notes(...(array) $fields['notes']), 'part' => new $Part(...$part)]);
        };
        $rows = Middleware::run(fn (): array => DBModel::transaction(function () use ($of, $other, $texts, $Row): array {
            $rows = [new $Row(2, $of()), new $Row(3, null), new $Row(4, $of()), new $Row(5, null)];
            $kept = $this->m::keepPapers(1, $of(), $rows, 4, $of($other));
            array_push($kept, ...array_slice($this->m::keepPapers(6, null, [], 5, $of()), 4));
            foreach ($texts as $id => $text) {
                array_push($kept, ...$this->m::keepPaperText($id, $text));
            }
            return $kept;
        }));
        $docs = array_column($rows, 'doc', 'id');
        $this->assertNull($docs[3]);
        $this->assertNull($docs[6]);
        $plain = static function (mixed $value) use (&$plain): mixed { // the order of the fields is the database's
            if (is_object($value)) {
                $fields = array_map($plain, (array) $value);
                ksort($fields);
                return ['fields' => $fields];
            }
            return is_array($value) ? array_map($plain, $value) : $value;
        };
        $written = [1 => $paper, 2 => $paper, 4 => [...$paper, ...$other], 5 => $paper];
        foreach ($texts + array_map(json_encode(...), $written) as $id => $text) {
            $this->assertIsString($docs[$id], "the document {$id}");
            $this->assertSame($plain(json_decode($text, flags: JSON_THROW_ON_ERROR)), $plain(json_decode($docs[$id], flags: JSON_THROW_ON_ERROR)), "the document {$id}");
        }
        $this->assertCount(11, $docs);
        $none = $this->outside->query('SELECT id FROM conf_papers WHERE doc IS NULL ORDER BY id')->fetchAll(\PDO::FETCH_COLUMN);
        $this->assertSame([3, 6], array_map(intval(...), $none));
    }

    // @verifies FR-011-02
    public function testADocumentIsReadAsItWasWrittenAndANullInOneIsNoNullOfTheColumn_sqlite(): void
    {
        $this->testADocumentIsReadAsItWasWrittenAndANullInOneIsNoNullOfTheColumn('sqlite');
    }
}
