<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use BehaviorContractsNative\Conformance\NoteBody;
use BehaviorContractsNative\Conformance\TagMove;
use BehaviorContractsNative\Conformance\TagRow;
use BehaviorContractsNative\SelectStar\Account;
use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Grouping;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\LiveDb;
use LiteDbModel\Runtime\Middleware;
use LiteDbModel\Runtime\SqlFailure;
use LiteDbModel\Runtime\SqlOutsideScopeError;
use LiteDbModel\Runtime\WriteInReadOnlyContextError;
use LiteDbModel\Runtime\TransactionRolledBackError;
use LiteDbModel\Runtime\WriteOutsideTransactionError;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\Attributes\TestWith;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\use_;
use function LiteDbModel\Runtime\withMiddlewareScope;

/**
 * What a request, a transaction and a writer do, on each database, with the module generated for it and the configuration of
 * {@see DBModel}. The databases are this file's own: a writer, and a reader that never gets its writes.
 */
final class RequestRequirementsLiveTest extends TestCase
{
    private const WRITER = 'scp_requirements_php';
    private const READER = 'scp_requirements_php_reader';

    /** The failure of a deadlock, given by a statement. */
    private const DEADLOCK = [
        'postgres' => "DO $$ BEGIN RAISE EXCEPTION 'again' USING ERRCODE = '40P01'; END $$",
        'mysql' => "SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO = 1213, MESSAGE_TEXT = 'again'",
    ];

    private string $kind;
    private object $m;
    /** @var array<string, object> the generated module of each kind of database, loaded once */
    private static array $modules = [];
    /** The application's own connection to the writer. */
    private \PDO $outside;
    /** @var list<string> */
    private array $files = [];

    /** @return array<string, array{string}> */
    public static function databases(): array
    {
        return ['sqlite' => ['sqlite'], ...self::servers()];
    }

    /** @return array<string, array{string}> */
    public static function servers(): array
    {
        return ['postgres' => ['postgres'], 'mysql' => ['mysql']];
    }

    protected function tearDown(): void
    {
        unset($this->outside); // the trace of a failure may hold the test
        foreach ($this->files as $file) {
            unlink($file);
        }
        $this->files = [];
    }

    private function open(string $kind): void
    {
        if ($kind !== 'sqlite' && getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB integration test skipped');
        }
        $root = dirname(__DIR__, 2);
        $this->kind = $kind;
        $this->m = self::$modules[$kind] ??= require "{$root}/php/conformance/behaviors_{$kind}.php";
        if ($kind === 'sqlite') {
            $this->files = [self::WRITER => (string) tempnam(sys_get_temp_dir(), 'lm-'), self::READER => (string) tempnam(sys_get_temp_dir(), 'lm-')];
        } else {
            $admin = $this->connect($kind === 'postgres' ? (getenv('TEST_DB_NAME') ?: 'testdb') : 'mysql');
            foreach ([self::READER, self::WRITER] as $name) {
                $admin->exec("DROP DATABASE IF EXISTS {$name}" . ($kind === 'postgres' ? ' WITH (FORCE)' : ''));
                $admin->exec("CREATE DATABASE {$name}");
            }
        }
        $corpus = json_decode((string) file_get_contents("{$root}/conformance/vectors-livedb/livedb.json"));
        foreach (['reader' => self::READER, 'writer' => self::WRITER] as $word => $name) {
            $this->outside = $this->connect($name);
            foreach ([...$corpus->schema, "UPDATE conf_users SET name = '{$word}'", "UPDATE conf_posts SET title = '{$word}'"] as $statement) {
                $this->outside->exec($statement);
            }
        }
        DBModel::setConfig($this->config(self::WRITER));
    }

    /** @return array<string, mixed> */
    private function config(string $name): array
    {
        return match ($this->kind) {
            'sqlite' => ['driver' => 'sqlite', 'database' => $this->files[$name]],
            'postgres' => [
                'driver' => 'postgres', 'host' => getenv('TEST_DB_HOST') ?: '127.0.0.1', 'port' => (int) (getenv('TEST_DB_PORT') ?: '5433'),
                'user' => getenv('TEST_DB_USER') ?: 'testuser', 'password' => getenv('TEST_DB_PASSWORD') ?: 'testpass', 'database' => $name,
            ],
            default => [
                'driver' => 'mysql', 'host' => getenv('TEST_MYSQL_HOST') ?: '127.0.0.1', 'port' => (int) (getenv('TEST_MYSQL_PORT') ?: '3307'),
                'user' => getenv('TEST_MYSQL_ROOT_USER') ?: 'root', 'password' => getenv('TEST_MYSQL_ROOT_PASSWORD') ?: 'testpass', 'database' => $name,
            ],
        };
    }

    private function connect(string $name): \PDO
    {
        $c = $this->config($name);
        return match ($this->kind) {
            'sqlite' => new \PDO("sqlite:{$c['database']}"),
            'postgres' => LiveDb::postgres($c['host'], $c['port'], $c['user'], $c['password'], $name),
            default => LiveDb::mysql($c['host'], $c['port'], $c['user'], $c['password'], $name),
        };
    }

    /** @return list<mixed> the first column of the rows, as another connection sees them */
    private function see(string $sql): array
    {
        return $this->outside->query($sql)->fetchAll(\PDO::FETCH_COLUMN);
    }

    /** @return list<int> */
    private function tags(): array
    {
        return array_map(intval(...), $this->see('SELECT id FROM conf_tags WHERE id >= 900 ORDER BY id'));
    }

    /** @return list<int> the new tags, as the request reads them with the relations of a user */
    private function ownTags(): array
    {
        $ids = array_map(static fn (object $t): int => $t->id, $this->m::userWithPosts(1)->posts()[0]->tags());
        return array_values(array_filter($ids, static fn (int $id): bool => $id >= 900));
    }

    private function tag(int $id): void
    {
        $this->m::createTags([new TagRow($id, 10, 'new')]);
    }

    private function undone(callable $work): void
    {
        $undo = new \DomainException('undo');
        try {
            DBModel::transaction(static function () use ($work, $undo): void {
                $work();
                throw $undo;
            });
            $this->fail('the transaction did not fail');
        } catch (\DomainException $failure) {
            $this->assertSame($undo, $failure);
        }
    }

    /**
     * The name and the new tags of the user 1, as another request reads them: PHP has a process for each.
     *
     * @param array<string, mixed> $config
     * @param array<string, mixed> $options
     * @return array{string, list<int>}
     */
    private function otherRequest(array $config, array $options = []): array
    {
        $code = <<<'PHP'
            [, $root, $kind, $config, $options] = $argv;
            require "{$root}/vendor/autoload.php";
            $m = require "{$root}/conformance/behaviors_{$kind}.php";
            LiteDbModel\Runtime\DBModel::setConfig(json_decode($config, true), json_decode($options, true));
            $user = LiteDbModel\Runtime\Middleware::run(static fn () => $m::userWithPosts(1));
            echo json_encode([$user->name, array_values(array_filter(array_column($user->posts()[0]->tags(), 'id'), static fn ($id) => $id >= 900))]);
            PHP;
        $process = proc_open([PHP_BINARY, '-r', $code, dirname(__DIR__), $this->kind, json_encode($config), json_encode((object) $options)], [1 => ['pipe', 'w']], $pipes);
        $out = stream_get_contents($pipes[1]);
        $this->assertSame(0, proc_close($process), (string) $out);
        return json_decode((string) $out, true);
    }

    /** @param class-string $class */
    private function assertFailsWith(string $class, callable $work): void
    {
        try {
            $work();
        } catch (\RuntimeException $failure) {
            for ($cause = $failure; $cause !== null && !$cause instanceof $class; $cause = $cause->getPrevious());
            $this->assertNotNull($cause, $failure->getMessage());
            return;
        }
        $this->fail("no {$class}");
    }

    /** End the session the statements of the request run on, from outside. */
    private function breaks(): void
    {
        [$ask, $end] = $this->kind === 'postgres' ? ['SELECT pg_backend_pid() AS id', 'SELECT pg_terminate_backend(%d, 5000)'] : ['SELECT CONNECTION_ID() AS id', 'KILL %d'];
        $this->outside->exec(sprintf($end, ((array) DBModel::execute($ask)->rows[0])['id']));
        usleep(100_000);
    }

    // @verifies TX-4, FR-040
    #[DataProvider('servers')]
    public function testAConnectionThatBrokeBeforeTheBeginIsReplacedAndOneThatBreaksLaterIsNot(string $kind): void
    {
        $this->open($kind);
        Middleware::run(function (): void {
            $runs = 0;
            $this->breaks();
            DBModel::transaction(function () use (&$runs): void {
                $runs++;
                $this->tag(900);
            }, ['retryOnError' => false, 'retryLimit' => 1]);
            $this->assertSame([1, [900]], [$runs, $this->tags()]);
            $failure = null;
            try {
                DBModel::transaction(function () use (&$runs): void {
                    $runs++;
                    $this->tag(901);
                    $this->breaks();
                    $this->tag(902);
                }, ['retryOnError' => false, 'retryLimit' => 1]);
            } catch (\Exception $failure) {
            }
            $this->assertNotNull($failure);
            $this->assertSame([2, [900]], [$runs, $this->tags()]);
        });
    }

    // @verifies FR-042-02
    #[DataProvider('servers')]
    public function testATransactionWhoseGivenConnectionBreaksFailsAndRunsOnNoOther(string $kind): void
    {
        $this->open($kind);
        [$ask, $end] = $kind === 'postgres' ? ['SELECT pg_backend_pid() AS id', 'SELECT pg_terminate_backend(%d, 5000)'] : ['SELECT CONNECTION_ID() AS id', 'KILL %d'];
        $runs = 0;
        $breaks = function () use ($ask, $end, &$runs): void {
            $runs++;
            $this->tag(900);
            $this->outside->exec(sprintf($end, ((array) DBModel::execute($ask)->rows[0])['id']));
            usleep(100_000);
            $this->tag(901);
        };
        $failed = Leaves::withTransport($this->connect(self::WRITER), $kind, static function () use ($ask, $breaks): int {
            $failed = 0;
            foreach ([static fn () => DBModel::transaction($breaks), static fn () => DBModel::execute($ask)] as $call) {
                try {
                    $call();
                } catch (\Exception) {
                    $failed++;
                }
            }
            return $failed;
        });
        $this->assertSame([2, 1, []], [$failed, $runs, $this->tags()]);
    }

    // @verifies TX-4, FR-033-03
    #[DataProvider('servers')]
    public function testAConnectionThatWasGivenIsNotReplacedWhenItBreaks(string $kind): void
    {
        $this->open($kind);
        $runs = 0;
        $on = function (callable $before, callable $inside) use (&$runs): void {
            $conn = DBModel::acquireConnection();
            $before();
            $failed = false;
            try {
                DBModel::transaction(function () use (&$runs, $inside): void {
                    $runs++;
                    $this->tag(900);
                    $inside();
                    $this->tag(901);
                }, ['connection' => $conn]);
            } catch (\Exception) {
                $failed = true;
            }
            $this->assertTrue($failed);
        };
        $stays = static fn () => null;
        Middleware::run(function () use ($on, $stays, &$runs): void {
            $on($this->breaks(...), $stays);
            $on(function (): void {
                $this->breaks();
                try {
                    DBModel::execute('SELECT 1 AS one');
                } catch (\Exception) { // the request has another one by now
                    return;
                }
                $this->fail('a statement on a connection that broke ended with success');
            }, $stays);
            $this->assertSame(0, $runs);
            $on($stays, $this->breaks(...));
            $this->assertSame(1, $runs);
            $on($stays, function (): void { // it breaks, and the ROLLBACK shows it
                $this->breaks();
                throw new \RuntimeException('deadlock detected');
            });
            $this->assertSame(2, $runs);
        });
        $this->assertSame([], $this->tags());
    }

    // @verifies MDB-1-01, FR-037-01, FR-037-03
    #[DataProvider('databases')]
    public function testATransactionOfAnotherDatabaseEndsByItself(string $kind): void
    {
        $this->open($kind);
        $other = DBModel::createDBBase($this->config(self::READER), ['connection' => 'other']);
        $inOther = static fn () => $other->transaction(static fn () => $other->execute("INSERT INTO conf_tags (id, label, post_id) VALUES (901, 'other', 10)"));
        Middleware::run(fn () => $this->undone(function () use ($inOther): void {
            $this->tag(900);
            $inOther();
            $this->tag(902);
        }));
        $read = Middleware::run(static fn (): array => $other->query('SELECT id FROM conf_tags WHERE id >= 900'));
        $this->assertCount(1, $read);
        $this->assertSame([], $this->tags());
    }

    // @verifies CONF-8, CONF-10
    public function testTextGoesInUtf8WhateverEncodingTheDatabaseGivesItsClients(): void
    {
        $this->open('postgres');
        $this->outside->exec('ALTER DATABASE ' . self::WRITER . " SET client_encoding = 'LATIN1'");
        DBModel::setConfig($this->config(self::WRITER)); // a connection made anew
        $text = '日本語é𠮷';
        $write = static fn () => DBModel::execute('UPDATE conf_posts SET title = ? WHERE id = 10 RETURNING title', [$text])->rows;
        $rows = Middleware::run(static fn () => DBModel::transaction($write));
        $this->assertSame($text, ((array) $rows[0])['title']);
        $this->assertSame([bin2hex($text)], $this->see("SELECT encode(convert_to(title, 'UTF8'), 'hex') FROM conf_posts WHERE id = 10"));
    }

    // @verifies FR-008-02, FR-008-04, TX-9-01
    #[DataProvider('databases')]
    public function testAWriteOutsideATransactionFailsAndSendsNothing(string $kind): void
    {
        $this->open($kind);
        $writes = [
            'create' => fn () => $this->m::createPost(900, 1, 't', 'live', '2024-01-01'),
            'createMany' => fn () => $this->tag(900),
            'update' => fn () => $this->m::renamePost('t', 10),
            'updateMany' => fn () => $this->m::moveTags([new TagMove(1, 'moved')]),
            'delete' => fn () => $this->m::removePost(10),
        ];
        $sent = [];
        Middleware::run(static function () use ($writes, &$sent): void { withMiddlewareScope(static function () use ($writes, &$sent): void {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$sent): mixed {
                $sent[] = $sql;
                return $next($sql, $params);
            }]));
            foreach ($writes as $name => $write) {
                try {
                    $write();
                    self::fail("{$name} did not fail");
                } catch (\RuntimeException $failure) {
                    self::assertStringContainsString('requires a transaction', $failure->getMessage(), $name);
                    for ($cause = $failure; $cause !== null && !$cause instanceof WriteOutsideTransactionError; $cause = $cause->getPrevious());
                    self::assertNotNull($cause, $name);
                }
            }
        }); });
        $this->assertSame([], $sent);
    }

    // @verifies FR-008-03
    #[DataProvider('databases')]
    public function testAWriteAmongTheReadsThatGoToTheWriterFailsAndSendsNothing(string $kind): void
    {
        $this->open($kind);
        $sent = [];
        Middleware::run(function () use (&$sent): void { withMiddlewareScope(function () use (&$sent): void {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$sent): mixed {
                $sent[] = $sql;
                return $next($sql, $params);
            }]));
            $this->assertFailsWith(WriteInReadOnlyContextError::class, fn () => DBModel::withWriter(fn () => $this->tag(900)));
        }); });
        $this->assertSame([[], []], [$sent, $this->tags()]);
    }

    // @verifies FR-008-01
    #[DataProvider('databases')]
    public function testAWriteAndTheReadsOfWhatItWroteGoToTheWriterInTheTransaction(string $kind): void
    {
        $this->open($kind);
        DBModel::setConfig($this->config(self::READER), ['writerConfig' => $this->config(self::WRITER)]);
        $work = function (): void {
            $this->tag(900);
            $user = $this->m::userWithPosts(1);
            $this->assertSame(['writer', 'writer', [900]], [$user->name, $user->posts()[0]->title, $this->ownTags()]);
        };
        Middleware::run(function () use ($work): void {
            $this->undone($work);
            $this->assertSame([], $this->tags()); // it was in the transaction
            DBModel::transaction($work);
        });
        $this->assertSame([900], $this->tags());
        $this->assertSame(0, (int) $this->connect(self::READER)->query('SELECT COUNT(*) FROM conf_tags WHERE id >= 900')->fetchColumn());
    }

    // @verifies FR-007-03
    #[DataProvider('databases')]
    public function testWithRollbackOnlyTheValueIsGivenAndNoWriteIsKept(string $kind): void
    {
        $this->open($kind);
        $given = Middleware::run(fn () => DBModel::transaction(function (): array {
            $this->tag(900);
            return $this->ownTags();
        }, ['rollbackOnly' => true]));
        $this->assertSame([[900], []], [$given, $this->tags()]);
    }

    /** The built-in server, like FPM, has a process state for each request: the request is the scope, and no code opens one. */
    // @verifies FR-006-01, FR-006-04
    #[DataProvider('databases')]
    public function testARequestOfAWebServerIsAScope(string $kind): void
    {
        $this->open($kind);
        $router = (string) tempnam(sys_get_temp_dir(), 'lm-');
        file_put_contents($router, '<?php require ' . var_export(dirname(__DIR__) . '/vendor/autoload.php', true) . ';'
            . ' $m = require ' . var_export(dirname(__DIR__) . "/conformance/behaviors_{$kind}.php", true) . ';'
            . ' LiteDbModel\Runtime\DBModel::setConfig(' . var_export($this->config(self::WRITER), true) . ');'
            . ' LiteDbModel\Runtime\DBModel::transaction(static fn () => $m::createTags([new BehaviorContractsNative\Conformance\TagRow(900, 10, "new")]));'
            . ' $user = $m::userWithPosts(1); echo $user->name, " ", max(array_map(static fn ($t) => $t->id, $user->posts()[0]->tags()));');
        $probe = stream_socket_server('tcp://127.0.0.1:0');
        $address = (string) stream_socket_get_name($probe, false);
        fclose($probe);
        $server = proc_open([PHP_BINARY, '-S', $address, $router], [1 => ['file', '/dev/null', 'w'], 2 => ['file', '/dev/null', 'w']], $pipes);
        try {
            $deadline = microtime(true) + 10;
            do {
                usleep(50_000);
                $answer = @file_get_contents("http://{$address}/");
            } while ($answer === false && microtime(true) < $deadline);
            $this->assertSame('writer 900', $answer);
            $this->assertSame([900], $this->tags());
        } finally {
            proc_terminate($server);
            proc_close($server);
            unlink($router);
        }
    }

    // @verifies FR-006-02, FR-006-04
    #[DataProvider('databases')]
    public function testSqlOutsideARequestIsAnErrorAndATransactionIsARequestOfItsOwn(string $kind): void
    {
        $this->open($kind);
        $insert = "INSERT INTO conf_tags (id, post_id, label) VALUES (900, 10, 'new')";
        foreach ([fn () => $this->m::posts(1), static fn () => DBModel::query('SELECT 1 AS one'), static fn () => DBModel::execute($insert)] as $run) {
            $this->assertFailsWith(SqlOutsideScopeError::class, $run);
        }
        $this->assertSame([], $this->tags());
        DBModel::transaction(fn () => $this->tag(900));
        $this->assertSame([900], $this->tags());
    }

    // @verifies FR-037-01, FR-037-03, FR-006-04
    #[DataProvider('databases')]
    public function testTwoDatabasesHaveConnectionsAndTransactionsOfTheirOwn(string $kind): void
    {
        $this->open($kind);
        $other = DBModel::createDBBase($this->config(self::READER), ['connection' => 'other']);
        [$insert, $read] = ["INSERT INTO conf_tags (id, post_id, label) VALUES (?, 10, 'new')", 'SELECT id FROM conf_tags WHERE id >= 900 ORDER BY id'];
        $session = ['postgres' => 'SELECT pg_backend_pid() AS s', 'mysql' => 'SELECT CONNECTION_ID() AS s'][$kind] ?? null;
        $ids = static fn (array $rows): array => array_map(static fn ($row): int => (int) ((array) $row)['id'], $rows);
        $both = static fn (): array => [$ids(DBModel::query($read)), $ids($other->query($read))];
        Middleware::run(function () use ($other, $insert, $session, $both): void {
            if ($session !== null) {
                $this->assertNotEquals(((array) DBModel::query($session)[0])['s'], ((array) $other->query($session)[0])['s']);
            }
            DBModel::transaction(static fn () => DBModel::execute($insert, [900]));
            $this->assertSame([[900], []], $both());
            $other->transaction(static fn () => $other->execute($insert, [901]));
            $this->assertSame([[900], [901]], $both());
            $undo = static fn () => throw new \DomainException('undo');
            foreach ([
                static fn () => $other->transaction(static fn () => [$other->execute($insert, [902]), $undo()]),
                static fn () => DBModel::transaction(static fn () => [DBModel::execute($insert, [903]), $undo()]),
            ] as $undone) {
                try {
                    $undone();
                    $this->fail('the transaction did not fail');
                } catch (\DomainException) {
                }
                $this->assertSame([[900], [901]], $both());
            }
        });
        $this->assertSame([900], $this->tags());
        $this->assertSame([901], array_map(intval(...), $this->connect(self::READER)->query($read)->fetchAll(\PDO::FETCH_COLUMN)));
    }

    // @verifies FR-030-08, FR-037-02
    #[DataProvider('databases')]
    public function testARelationToATableOfAnotherSchemaAndToOneOfAnotherDatabaseGivesItsRows(string $kind): void
    {
        $this->open($kind);
        DBModel::createDBBase($this->config(self::READER), ['connection' => 'other']);
        $this->connect(self::READER)->exec('UPDATE conf_items SET id = id + 100');
        $file = '';
        if ($kind === 'sqlite') {
            $this->files[] = $file = (string) tempnam(sys_get_temp_dir(), 'lm-');
        }
        if ($kind === 'mysql') {
            $this->outside->exec('DROP DATABASE IF EXISTS scp_other');
        }
        $make = ['sqlite' => "ATTACH DATABASE '{$file}' AS scp_other", 'postgres' => 'CREATE SCHEMA scp_other', 'mysql' => 'CREATE DATABASE scp_other'][$kind];
        foreach ([
            $make,
            'CREATE TABLE scp_other.conf_badges (id INT PRIMARY KEY, member_id INT NOT NULL, label TEXT)',
            "INSERT INTO scp_other.conf_badges (id, member_id, label) VALUES (1, 1, 'gold'), (2, 2, 'tin'), (3, 1, 'iron')",
        ] as $statement) {
            $this->outside->exec($statement);
        }
        $rows = Middleware::run(function () use ($kind, $make): array {
            if ($kind === 'sqlite') {
                DBModel::execute($make); // a database is attached to a connection
            }
            return array_map(static fn (object $member): array => [array_column($member->badges(), 'label'), array_column($member->otherItems(), 'id')], $this->m::membersIn([1, 2]));
        });
        $this->assertSame([[['gold', 'iron'], [101, 102]], [['tin'], [103, 104]]], $rows);
    }

    // @verifies FR-004-01, FR-004-04, FR-001-02
    #[DataProvider('databases')]
    public function testARelationThatFailsIsReadAgainByTheNextUse(string $kind): void
    {
        $this->open($kind);
        $sent = 0;
        withMiddlewareScope(function () use (&$sent): void {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$sent): mixed {
                $sent += (int) str_contains($sql, 'conf_posts');
                return $next($sql, $params);
            }]));
            Middleware::run(function () use (&$sent): void {
                $users = $this->m::usersIn([1, 2, 3]);
                $this->outside->exec('ALTER TABLE conf_posts RENAME TO conf_posts_away');
                foreach ([1, 2] as $times) {
                    try {
                        $users[$times]->livePosts();
                        $this->fail('no failure');
                    } catch (\RuntimeException $failure) {
                        $this->assertStringContainsString('conf_posts', $failure->getMessage());
                    }
                    $this->assertSame($times, $sent);
                }
                $this->outside->exec('ALTER TABLE conf_posts_away RENAME TO conf_posts');
                foreach ([1, 2] as $_) {
                    $this->assertSame([['writer'], ['writer'], []], array_map(static fn (object $user): array => array_column($user->livePosts(), 'title'), $users));
                    $this->assertSame(3, $sent);
                }
            });
        });
    }

    // @verifies FR-037-02
    #[DataProvider('databases')]
    public function testARelationToAModelOfAnotherDatabaseGivesItsRows(string $kind): void
    {
        $this->open($kind);
        DBModel::createDBBase($this->config(self::READER), ['connection' => 'other']);
        $keys = [
            'sqlite' => 'IN (SELECT value FROM json_each(?))',
            'postgres' => '= ANY(?::bigint[])',
            'mysql' => "IN (SELECT j.v FROM JSON_TABLE(?, '$[*]' COLUMNS(v BIGINT PATH '$')) j)",
        ][$kind];
        // The posts of the users of the default database, as a generated method reads them: in one statement that names `$of`.
        $children = static function (?string $of) use ($keys): array {
            $users = Leaves::executeSQL('SELECT id, name FROM conf_users ORDER BY id', [], '', '', 0, 0);
            $ids = array_map(static fn (object $u): int => (int) $u->id, $users);
            $posts = Leaves::executeSQL("SELECT id, author_id, title FROM conf_posts WHERE author_id {$keys} ORDER BY id", [Leaves::distinct($ids)], '', '', 0, 0, (object) ['db' => $of, 'parts' => null, 'guard' => null, 'cast' => null]);
            $byKey = Grouping::byKey($posts, array_map(static fn (object $p): int => (int) $p->author_id, $posts));
            return array_map(static fn (object $u): array => [$u->name, array_map(static fn (object $p): string => $p->title, $byKey[Grouping::identity((int) $u->id)] ?? [])], $users);
        };
        $ofEach = static fn (string $name): array => [['writer', [$name, $name]], ['writer', [$name]], ['writer', []]];
        $this->assertSame([$ofEach('reader'), $ofEach('writer')], Middleware::run(static fn (): array => [$children('other'), $children(null)]));
    }

    // @verifies FR-007-01, FR-007-05, FR-007-06, FR-036-03
    #[DataProvider('databases')]
    public function testAnotherConnectionSeesTheRowsOfATransactionFromItsCommitOn(string $kind): void
    {
        $this->open($kind);
        Middleware::run(function (): void {
            DBModel::transaction(function (): void {
                $this->tag(900);
                $this->assertSame([900], $this->ownTags());
                $this->assertSame([], $this->tags());
            });
            $this->assertSame([900], $this->tags());
            $this->assertSame([900], $this->ownTags());
        });
    }

    // @verifies FR-007-02, FR-007-04
    #[DataProvider('databases')]
    public function testTheWritesOfAnInnerTransactionGoWhenTheOuterOneFails(string $kind): void
    {
        $this->open($kind);
        $nested = function (): void {
            $this->tag(900);
            DBModel::transaction(fn () => $this->tag(901));
        };
        Middleware::run(function () use ($nested): void {
            $this->undone($nested);
            $this->assertSame([], $this->tags());
            DBModel::transaction($nested);
            $this->assertSame([900, 901], $this->tags());
        });
    }

    // @verifies FR-018-01, FR-018-02, FR-036-01, FR-036-02, FR-036-05, FR-008-06
    #[DataProvider('databases')]
    public function testOnceTheWriterWasUsedTheReadsOfTheRequestGoToIt(string $kind): void
    {
        $this->open($kind);
        DBModel::setConfig($this->config(self::READER), ['writerConfig' => $this->config(self::WRITER)]);
        $read = function (): array {
            $user = $this->m::userWithPosts(1);
            return [$user->name, $user->posts()[0]->title];
        };
        $uses = [
            'a transaction' => fn () => $this->assertSame(['writer', 'writer'], DBModel::transaction($read)),
            'a read sent to the writer' => fn () => $this->assertSame(['writer', 'writer'], DBModel::withWriter($read)),
            'raw SQL that may write' => static fn () => DBModel::execute("UPDATE conf_posts SET status = 'live' WHERE id = 10"),
        ];
        foreach ($uses as $name => $use) {
            Middleware::run(function () use ($name, $use, $read): void {
                $this->assertSame(['reader', 'reader'], $read(), "before {$name}");
                $use();
                $this->assertSame(['writer', 'writer'], $read(), "after {$name}");
            });
        }
    }

    // @verifies FR-005-01, FR-005-02
    #[DataProvider('servers')]
    public function testTheRelationsTheTransactionsAndTheRawSqlOfARequestUseOneConnection(string $kind): void
    {
        $this->open($kind);
        [$session, $sessions] = [
            'postgres' => ['SELECT pg_backend_pid() AS s', "SELECT pid FROM pg_stat_activity WHERE datname = '" . self::WRITER . "' AND pid <> pg_backend_pid()"],
            'mysql' => ['SELECT CONNECTION_ID() AS s', "SELECT id FROM information_schema.processlist WHERE db = '" . self::WRITER . "' AND id <> CONNECTION_ID()"],
        ][$kind];
        Middleware::run(function () use ($session, $sessions): void {
            $used = [];
            $note = function () use ($session, &$used): void {
                $this->m::userWithPosts(1);
                $used[] = DBModel::query($session)[0]->s;
            };
            $note();
            DBModel::transaction(function () use ($note): void {
                $note();
                $this->tag(900);
            });
            $note();
            $this->assertSame([$used[0], $used[0], $used[0]], $used);
            $this->assertEquals([$used[0]], $this->see($sessions));
        });
    }

    // @verifies FR-032-04, TX-10
    #[DataProvider('servers')]
    public function testADeadlockIsTriedTheTimesThatAreSetAndItsFailureIsGiven(string $kind): void
    {
        $this->open($kind);
        $deadlock = self::DEADLOCK[$kind];
        $tried = function (array $options) use ($deadlock): array {
            $at = [];
            try {
                $work = static function () use ($deadlock, &$at): void {
                    $at[] = hrtime(true) / 1e6;
                    DBModel::execute($deadlock);
                };
                Middleware::run(static fn () => DBModel::transaction($work, $options));
                $this->fail('the transaction did not fail');
            } catch (SqlFailure $failure) {
                $this->assertStringContainsString('again', $failure->getMessage());
            }
            return $at;
        };
        $at = $tried(['retryLimit' => 3, 'retryDurationMs' => 40]);
        $this->assertCount(3, $at);
        $this->assertGreaterThanOrEqual(40, $at[1] - $at[0]);
        $this->assertGreaterThanOrEqual(80, $at[2] - $at[1]);
        $this->assertCount(1, $tried(['retryOnError' => false]));
    }

    // @verifies FR-022-03
    #[DataProvider('databases')]
    public function testTheStatementAHookAndTheLoggerAreGivenIsTheOneTheDatabaseGets(string $kind): void
    {
        $this->open($kind);
        $last = [
            'postgres' => "SELECT query FROM pg_stat_activity WHERE datname = '" . self::WRITER . "' AND pid <> pg_backend_pid()",
            'mysql' => 'SELECT p.sql_text FROM performance_schema.prepared_statements_instances p JOIN performance_schema.threads t ON t.thread_id = p.owner_thread_id'
                . " WHERE t.processlist_db = '" . self::WRITER . "' AND t.processlist_id <> CONNECTION_ID()",
        ][$kind] ?? null;
        $logger = new class () {
            /** @var list<string> */
            public array $lines = [];

            /** @param array<string, mixed> $context */
            public function debug(string|\Stringable $message, array $context = []): void
            {
                $this->lines[] = $message . ' ' . json_encode($context);
            }

            public function info(): void
            {
            }

            public function warning(): void
            {
            }

            public function error(): void
            {
            }
        };
        DBModel::setConfig($this->config(self::WRITER), ['logger' => $logger]);
        Middleware::run(fn () => withMiddlewareScope(function () use ($last, $logger, $kind): void {
            $hooked = [];
            if ($last === null) { // SQLite has no list of the statements: they are taken where PDO gives them to it
                SentStatement::$sent = [];
                DBModel::getPdo()->setAttribute(\PDO::ATTR_STATEMENT_CLASS, [SentStatement::class]);
            }
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$hooked): mixed {
                $hooked = [$sql, $params];
                return $next($sql, $params);
            }]));
            // A list is one parameter, and on MySQL one for each value.
            foreach ([[1, fn () => $this->m::posts(1)], [$kind === 'mysql' ? 2 : 1, fn () => $this->m::postsByIds([10, 11])]] as [$count, $call]) {
                $logger->lines = [];
                $call();
                [$sql, $params] = $hooked;
                $this->assertCount($count, $params);
                if ($last === null) {
                    $this->assertSame([$sql, $params], end(SentStatement::$sent));
                } else {
                    $this->assertContains($sql, $this->see($last));
                }
                $this->assertSame(["SQL: {$sql} " . json_encode(['params' => $params])], $logger->lines);
            }
        }));
    }

    // @verifies RAW-1-01, RAW-2-01, FR-008-05, FR-022-01, TX-9-1
    #[DataProvider('databases')]
    public function testSqlWrittenByHandRunsAsAPartOfTheTransactionItIsIn(string $kind): void
    {
        $this->open($kind);
        $insert = 'INSERT INTO conf_tags (id, post_id, label) VALUES (?, ?, ?)';
        $count = 'SELECT COUNT(*) AS n FROM conf_tags WHERE id >= ?';
        Middleware::run(function () use ($insert, $count): void {
            $work = function () use ($insert, $count): void {
                $this->assertSame(1, DBModel::execute($insert, [900, 10, 'new'])->rowCount);
                $this->assertEquals([(object) ['n' => 1]], DBModel::query($count, [900]));
                $this->assertSame([], $this->tags());
            };
            $this->undone($work);
            $this->assertSame([], $this->tags());
            DBModel::transaction($work);
            $this->assertSame([900], $this->tags());
            $outside = DBModel::execute($insert, [901, 10, 'new']);
            $this->assertSame([[], 1], [$outside->rows, $outside->rowCount]);
            $read = DBModel::execute($count, [900]);
            $this->assertEquals([[(object) ['n' => 2]], 1], [$read->rows, $read->rowCount]);
            $this->assertSame([900, 901], $this->tags());
        });
    }

    // @verifies FR-043-03, FR-043-05
    #[DataProvider('databases')]
    public function testARowReadAgainIsAsItIsNow(string $kind): void
    {
        $this->open($kind);
        Middleware::run(function (): void {
            foreach (['writer', 'changed'] as $name) {
                $this->outside->exec("UPDATE conf_users SET name = '{$name}' WHERE id = 1");
                $this->assertSame($name, $this->m::userWithPosts(1)->name);
            }
            $this->outside->exec('DELETE FROM conf_users WHERE id = 1');
            $this->assertNull($this->m::userWithPosts(1));
        });
    }

    // @verifies FR-043-04
    #[DataProvider('databases')]
    public function testARelationIsAsItIsNowWhenItIsReadAgain(string $kind): void
    {
        $this->open($kind);
        Middleware::run(function (): void {
            [$post] = $this->m::postsByIds([10]);
            $new = static fn (): array => array_values(array_filter(array_column($post->tags(), 'id'), static fn (int $id): bool => $id >= 900));
            $this->assertSame([], $new());
            $this->outside->exec("INSERT INTO conf_tags (id, post_id, label) VALUES (900, 10, 'new')");
            $this->assertSame([], $new());
            $post->clearRelations();
            $this->assertSame([900], $new());
        });
    }

    // @verifies FR-006-03, FR-018-03
    #[DataProvider('databases')]
    public function testTwoRequestsAtTheSameTimeAreApart(string $kind): void
    {
        $this->open($kind);
        [$reader, $writer] = [$this->config(self::READER), $this->config(self::WRITER)];
        Middleware::run(fn () => DBModel::transaction(function () use ($writer): void {
            $this->tag(900);
            $this->assertSame(['writer', []], $this->otherRequest($writer));
        }));
        $this->assertSame(['writer', [900]], $this->otherRequest($writer));
        DBModel::setConfig($reader, ['writerConfig' => $writer]);
        Middleware::run(function () use ($reader, $writer): void {
            $other = fn (): array => $this->otherRequest($reader, ['writerConfig' => $writer]);
            $this->assertSame(['reader', []], DBModel::transaction($other));
            $this->assertSame(['reader', []], $other());
            $this->assertSame('writer', $this->m::userWithPosts(1)->name);
        });
    }

    // @verifies FR-032-05
    #[DataProvider('databases')]
    public function testADuplicateKeyIsNotTriedAgain(string $kind): void
    {
        $this->open($kind);
        $tries = 0;
        try {
            $work = function () use (&$tries): void {
                $tries++;
                $this->tag(900);
                DBModel::execute("INSERT INTO conf_tags (id, post_id, label) VALUES (900, 10, 'again')");
            };
            Middleware::run(static fn () => DBModel::transaction($work));
            $this->fail('the transaction did not fail');
        } catch (SqlFailure $failure) {
            $this->assertMatchesRegularExpression('/unique|duplicate/i', $failure->getMessage());
        }
        $this->assertSame([1, []], [$tries, $this->tags()]);
    }

    /** The columns change between two reads of one request, which are one prepared statement. */
    // @verifies GEN-14-04, PERF-1-2
    #[TestWith(['SELECT * FROM moving'])]
    #[TestWith(['TABLE moving'])]
    public function testTwoReadsOfARequestHaveTheColumnsOfTheirTime_mysql(string $sql): void
    {
        $this->open('mysql');
        DBModel::setConfig([...$this->config(self::WRITER), 'max' => 1]);
        $this->outside->exec('CREATE TABLE moving (id INT, a INT, b INT)');
        $this->outside->exec('INSERT INTO moving VALUES (1, 10, 20)');
        $prepared = fn (): int => (int) $this->outside->query("SHOW GLOBAL STATUS LIKE 'Com_stmt_prepare'")->fetch(\PDO::FETCH_NUM)[1];
        $read = static fn (): array => array_map(get_object_vars(...), DBModel::query($sql));
        Middleware::run(function () use ($read): void {
            $this->assertSame([['id' => 1, 'a' => 10, 'b' => 20]], $read());
            foreach ([
                'MODIFY b INT AFTER id' => ['id' => 1, 'b' => 20, 'a' => 10],
                'RENAME COLUMN a TO c' => ['id' => 1, 'b' => 20, 'c' => 10],
                'ADD COLUMN d INT DEFAULT 30 FIRST' => ['d' => 30, 'id' => 1, 'b' => 20, 'c' => 10],
                'DROP COLUMN b' => ['d' => 30, 'id' => 1, 'c' => 10],
            ] as $change => $row) {
                $this->outside->exec("ALTER TABLE moving {$change}");
                $this->assertSame([$row], $read(), $change);
                $this->assertSame([$row], $read(), $change);
            }
            // A failure is not told to the reads after it, which have the columns of their time too.
            $this->outside->exec('ALTER TABLE moving RENAME TO moved');
            try {
                $read();
                $this->fail('the table is not there');
            } catch (\PDOException | \RuntimeException $failure) {
                $this->assertStringContainsString('1146', $failure->getMessage());
            }
            $this->outside->exec('ALTER TABLE moved RENAME COLUMN c TO e, RENAME TO moving');
            $this->assertSame([['d' => 30, 'id' => 1, 'e' => 10]], $read());
        });
        // A further request runs the same statement: the one prepared since is that of the count.
        $before = $prepared();
        Middleware::run($read);
        $this->assertSame($before + 1, $prepared());
    }

    /** The limit of PDO SQLite: a request keeps the names its statement had at first, over the values of the columns now. */
    // @verifies GEN-14-04
    public function testARequestKeepsTheNamesOfItsFirstRead_sqlite(): void
    {
        $this->open('sqlite');
        $this->outside->exec('CREATE TABLE moving (id INT, a INT, b INT)');
        $this->outside->exec('INSERT INTO moving VALUES (1, 10, 20)');
        $read = static fn (): array => array_map(get_object_vars(...), DBModel::query('SELECT * FROM moving'));
        Middleware::run(function () use ($read): void {
            $this->assertSame([['id' => 1, 'a' => 10, 'b' => 20]], $read());
            foreach (['CREATE TABLE moved AS SELECT id, b, a FROM moving', 'DROP TABLE moving', 'ALTER TABLE moved RENAME TO moving'] as $change) {
                $this->assertNotFalse($this->outside->exec($change));
            }
            $this->assertSame([['id' => 1, 'a' => 20, 'b' => 10]], $read());
        });
        $this->assertSame([['id' => 1, 'b' => 20, 'a' => 10]], Middleware::run($read));
    }

    /** In a transaction the server would refuse the statement kept from before the change, and abort all of it. */
    // @verifies GEN-14-04
    #[TestWith(['SELECT * FROM moving'])]
    #[TestWith(['TABLE moving'])]
    public function testATransactionReadsTheColumnsOfItsTime_postgres(string $sql): void
    {
        $this->open('postgres');
        DBModel::setConfig([...$this->config(self::WRITER), 'max' => 1]);
        $this->outside->exec('CREATE TABLE moving (id INT)');
        $this->outside->exec('INSERT INTO moving VALUES (1)');
        $read = static fn (): array => DBModel::transaction(static fn (): array => array_map(get_object_vars(...), DBModel::query($sql)));
        Middleware::run(function () use ($read): void {
            $this->assertSame([['id' => 1]], $read());
            $this->outside->exec('ALTER TABLE moving ADD COLUMN a INT DEFAULT 10');
            $this->assertSame([['id' => 1, 'a' => 10]], $read());
        });
    }

    // @verifies GEN-14-04
    #[DataProvider('databases')]
    public function testAGeneratedReadKeepsEachValueUnderItsNameWhenTheColumnsMove(string $kind): void
    {
        $this->open($kind);
        DBModel::setConfig([...$this->config(self::WRITER), 'max' => 1]);
        $selectStar = require dirname(__DIR__) . '/conformance/behaviors_select_star.php';
        $this->outside->exec('CREATE TABLE accounts_extra (id INT, email VARCHAR(9), name VARCHAR(9), note VARCHAR(9))');
        $this->outside->exec("INSERT INTO accounts_extra VALUES (1, 'e1', 'n1', 'x')");
        $want = [new Account(id: 1, email: 'e1', name: 'n1')];
        // `email` goes to the end, and the columns after it move to the front; then a column goes first (MySQL), and one goes.
        $moves = [['DROP COLUMN email', 'ADD COLUMN email VARCHAR(9)']];
        if ($kind === 'mysql') {
            $moves[] = ["ADD COLUMN early VARCHAR(9) DEFAULT 'early' FIRST"];
        }
        $moves[] = ['DROP COLUMN note'];
        $read = static fn (): array => $selectStar::extra();
        // The columns change between requests.
        $check = function (string $move) use ($read, $want): void {
            Middleware::run(function () use ($read, $want, $move): void {
                for ($i = 0; $i < 8; $i++) {
                    $this->assertEquals($want, $read(), $move);
                    $this->assertEquals($want, DBModel::transaction($read), $move);
                }
            });
        };
        $check('as created');
        foreach ($moves as $move) {
            foreach ($move as $change) {
                $this->outside->exec("ALTER TABLE accounts_extra {$change}");
            }
            $this->outside->exec("UPDATE accounts_extra SET email = 'e1'");
            $check(implode(', ', $move));
        }
    }

    // @verifies SQL-4, PERF-1-1
    #[DataProvider('databases')]
    public function testTheReadsGoOnWhileColumnsAreAddedAndDropped(string $kind): void
    {
        $this->open($kind);
        $read = static fn (): array => (array) DBModel::query('SELECT * FROM conf_users WHERE name = ? AND id = ?', ['writer', 1])[0];
        foreach ([static fn (): array => $read(), static fn (): array => DBModel::transaction($read)] as $run) {
            Middleware::run(function () use ($read, $run): void {
                $first = $read();
                foreach (['ADD COLUMN extra INT' => [...$first, 'extra' => null], 'DROP COLUMN extra' => $first] as $change => $row) {
                    $this->outside->exec("ALTER TABLE conf_users {$change}");
                    for ($i = 0; $i < 3; $i++) {
                        $this->assertSame($row, $run());
                    }
                }
            });
        }
    }

    // @verifies TX-10-4, TX-1, TX-10
    #[DataProvider('databases')]
    public function testAFunctionThatSavedItsWritesItselfIsNotRunAgain(string $kind): void
    {
        // Of the two tables MySQL saves before, the second is there already.
        foreach (['COMMIT', "-- app\nCOMMIT /* go to end */", ...($kind === 'mysql' ? ['CREATE TABLE own_t (id INT)', 'CREATE TABLE conf_tags (id INT)'] : [])] as $saves) {
            $this->open($kind);
            $runs = 0;
            $work = function () use ($saves, &$runs): void {
                $runs++;
                $this->tag(900);
                try {
                    DBModel::execute($saves);
                } catch (\Exception) {
                }
                throw new \DomainException('deadlock detected');
            };
            try {
                Middleware::run(static fn () => DBModel::transaction($work, ['retryDurationMs' => 1]));
                $this->fail('the transaction did not fail');
            } catch (\DomainException $failure) {
                $this->assertSame('deadlock detected', $failure->getMessage());
            }
            $this->assertSame([1, [900]], [$runs, $this->tags()], $saves);
        }
    }

    /** PostgreSQL undoes the whole transaction on the failure of a statement; the others undo the statement alone. */
    // @verifies TX-10-4, TX-13, FR-007-01
    #[DataProvider('databases')]
    public function testAFailureHandledBeforeACommitOfItsOwnIsToldThatNothingWasSaved(string $kind): void
    {
        $fails = function (): void {
            try {
                $this->tag(900);
            } catch (\Exception) {
                return;
            }
            $this->fail('the second write of a key did not fail');
        };
        foreach (['COMMIT', '/* app */ COMMIT', ...($kind === 'sqlite' ? [] : ['COMMIT AND CHAIN'])] as $end) {
            $this->open($kind);
            Middleware::run(function () use ($kind, $end, $fails): void {
                $runs = 0;
                $work = function () use ($end, $fails, &$runs): string {
                    $runs++;
                    $this->tag(900);
                    $fails();
                    DBModel::execute($end);
                    return 'value';
                };
                try {
                    $told = DBModel::transaction($work);
                } catch (TransactionRolledBackError) {
                    $told = 'nothing was saved';
                }
                $lost = $kind === 'postgres';
                $this->assertSame([$lost ? 'nothing was saved' : 'value', 1, $lost ? [] : [900]], [$told, $runs, $this->tags()], $end);
                DBModel::execute('DELETE FROM conf_tags WHERE id >= 900');
                // A savepoint keeps the transaction
                DBModel::transaction(function () use ($end, $fails): void {
                    $this->tag(900);
                    DBModel::execute('SAVEPOINT s');
                    $fails();
                    DBModel::execute('ROLLBACK TO SAVEPOINT s');
                    DBModel::execute($end);
                });
                $this->assertSame([900], $this->tags(), $end);
            });
        }
    }

    // @verifies TX-8, SQL-4
    public function testAProcedureThatSavedAPartAndFailedIsNotCalledAgain(): void
    {
        $this->open('postgres');
        $this->outside->exec("CREATE PROCEDURE own_p() LANGUAGE plpgsql AS \$\$ BEGIN INSERT INTO conf_tags (id, post_id, label) SELECT COALESCE(MAX(id), 899) + 1, 10, 'p' FROM conf_tags WHERE id >= 900; COMMIT; PERFORM * FROM no_such_table; END \$\$");
        Middleware::run(function (): void {
            for ($i = 0; $i < 3; $i++) {
                try {
                    DBModel::execute('CALL own_p()');
                    $this->fail('the call did not fail');
                } catch (\RuntimeException $failure) {
                    $this->assertStringContainsString('no_such_table', $failure->getMessage());
                }
            }
        });
        $this->assertSame([900, 901, 902], $this->tags());
    }

    // @verifies FR-036-04
    #[DataProvider('databases')]
    public function testRawSqlReachesTheReaderWhenItHasTheFormOfAReadAndTheWriterWhenItMayWrite(string $kind): void
    {
        $this->open($kind);
        DBModel::setConfig($this->config(self::READER), ['writerConfig' => $this->config(self::WRITER)]);
        $of = 'FROM conf_users WHERE id = 1';
        $reads = ["SELECT name AS n {$of}", "SELECT LOWER(name) AS n {$of}", "WITH u AS (SELECT name {$of}) SELECT name AS n FROM u"];
        $locks = $kind === 'sqlite' ? [] : ["SELECT name AS n {$of} FOR UPDATE", "SELECT name AS n {$of} FOR SHARE"];
        foreach (['reader' => $reads, 'writer' => [...$locks, "DELETE {$of} RETURNING name AS n"]] as $word => $sent) {
            foreach ($sent as $sql) {
                $this->assertEquals([(object) ['n' => $word]], Middleware::run(static fn (): array => DBModel::query($sql)), $sql);
            }
        }
    }

    // @verifies FR-036-04
    #[DataProvider('servers')]
    public function testASelectWithIntoReachesTheWriter(string $kind): void
    {
        $this->open($kind);
        DBModel::setConfig($this->config(self::READER), ['writerConfig' => $this->config(self::WRITER)]);
        [$into, $kept] = $kind === 'postgres'
            ? ['SELECT name AS n INTO TEMP own_into FROM conf_users WHERE id = 1', 'SELECT n FROM own_into']
            : ['SELECT name INTO @own_into FROM conf_users WHERE id = 1', 'SELECT @own_into AS n'];
        $rows = Middleware::run(static function () use ($into, $kept): array {
            DBModel::execute($into);
            return DBModel::query($kept);
        });
        $this->assertEquals([(object) ['n' => 'writer']], $rows);
    }

    // @verifies FR-032-01
    #[DataProvider('servers')]
    public function testAWriteWhoseConnectionIsLostIsNotSentAgain(string $kind): void
    {
        $this->open($kind);
        [$ask, $end, $sleep] = $kind === 'postgres'
            ? ['SELECT pg_backend_pid() AS id', 'SELECT pg_terminate_backend(%d, 5000)', 'pg_sleep(1)']
            : ['SELECT CONNECTION_ID() AS id', 'KILL %d', '(SELECT SLEEP(1)) AS s'];
        // The write holds this process: another one ends its connection meanwhile.
        $code = <<<'PHP'
            [, $root, $config, $end] = $argv;
            require "{$root}/vendor/autoload.php";
            usleep(300_000);
            LiteDbModel\Runtime\DBModel::setConfig(json_decode($config, true));
            LiteDbModel\Runtime\Middleware::run(static fn () => LiteDbModel\Runtime\DBModel::execute($end));
            PHP;
        $failure = null;
        Middleware::run(function () use ($ask, $end, $sleep, $code, &$failure): void {
            $id = ((array) DBModel::execute($ask)->rows[0])['id'];
            $other = proc_open([PHP_BINARY, '-r', $code, dirname(__DIR__), json_encode($this->config(self::WRITER)), sprintf($end, $id)], [1 => ['pipe', 'w']], $pipes);
            try {
                DBModel::execute("INSERT INTO conf_tags (id, post_id, label) SELECT 900, 10, 'w' FROM {$sleep}");
            } catch (\PDOException $failure) {
            }
            $out = stream_get_contents($pipes[1]);
            $this->assertSame(0, proc_close($other), (string) $out);
        });
        $this->assertNotNull($failure);
        $this->assertSame([], $this->tags()); // sent again, it would have been saved
    }

    // @verifies FR-043-01, CRUD-9-01
    #[DataProvider('databases')]
    public function testARowReadWithForUpdateIsLockedUntilTheTransactionEnds(string $kind): void
    {
        foreach ([fn (): array => $this->m::postsForUpdate(10), fn (): array => $this->m::postsByIdsForUpdate([10])] as $read) {
            $this->rowIsLocked($kind, $read);
        }
    }

    /** @param \Closure(): list<object> $read */
    private function rowIsLocked(string $kind, \Closure $read): void
    {
        $this->open($kind);
        $rename = "UPDATE conf_posts SET title = 'other' WHERE id = ";
        // The transaction holds this process: another one writes the row meanwhile.
        $code = <<<'PHP'
            [, $root, $config, $write] = $argv;
            require "{$root}/vendor/autoload.php";
            LiteDbModel\Runtime\DBModel::setConfig(json_decode($config, true));
            LiteDbModel\Runtime\Middleware::run(static function () use ($write): void {
                LiteDbModel\Runtime\DBModel::execute('SELECT 1');
                echo "connected\n";
                LiteDbModel\Runtime\DBModel::execute($write);
            });
            echo 'written';
            PHP;
        [$other, $out] = Middleware::run(fn (): array => DBModel::transaction(function () use ($kind, $read, $rename, $code): array {
            $this->assertSame(['writer'], array_column($read(), 'title'));
            $other = proc_open([PHP_BINARY, '-r', $code, dirname(__DIR__), json_encode($this->config(self::WRITER)), "{$rename}10"], [1 => ['pipe', 'w']], $pipes);
            $this->assertSame("connected\n", fgets($pipes[1]));
            if ($kind !== 'sqlite') { // which locks the writes to every row
                $this->outside->exec("{$rename}12"); // a row that was not read
            }
            usleep(300_000);
            $this->assertTrue(proc_get_status($other)['running'], 'another connection wrote the row before the transaction ended');
            return [$other, $pipes[1]];
        }));
        $this->assertSame('written', stream_get_contents($out));
        $this->assertSame(0, proc_close($other));
        $this->assertSame(['other'], $this->see('SELECT title FROM conf_posts WHERE id = 10'));
    }

    // @verifies FR-043-01, CRUD-9-01, TX-14
    public function testALockIsRefusedAtOnceInATransactionThatHasRead_sqlite(): void
    {
        $this->open('sqlite');
        $this->outside->exec('PRAGMA journal_mode = WAL');
        $failure = null;
        try {
            Middleware::run(fn () => DBModel::transaction(function (): void {
                $this->m::posts(1);
                $this->outside->exec("UPDATE conf_posts SET title = 'other' WHERE id = 10");
                $this->m::postsForUpdate(10);
            }));
        } catch (\Exception $failure) {
        }
        $this->assertInstanceOf(\PDOException::class, $failure?->getPrevious());
        $this->assertSame(SqlFailure::KIND_RETRYABLE, SqlFailure::fromPdo($failure->getPrevious())->kind);
    }

    // @verifies FR-043-01, CRUD-9-02
    #[DataProvider('servers')]
    public function testARowReadWithForShareIsSharedWithAnotherReadAndAWriteOfItWaits(string $kind): void
    {
        $this->open($kind);
        // The transaction holds this process: another one reads with its own shared lock, then writes the row.
        $code = <<<'PHP'
            [, $root, $config] = $argv;
            require "{$root}/vendor/autoload.php";
            LiteDbModel\Runtime\DBModel::setConfig(json_decode($config, true));
            LiteDbModel\Runtime\Middleware::run(static function (): void {
                LiteDbModel\Runtime\DBModel::execute('SELECT id FROM conf_posts WHERE id = 10 FOR SHARE');
                echo "shared\n";
                LiteDbModel\Runtime\DBModel::execute("UPDATE conf_posts SET title = 'other' WHERE id = 10");
            });
            echo 'written';
            PHP;
        [$other, $out] = Middleware::run(fn (): array => DBModel::transaction(function () use ($code): array {
            $this->assertSame(['writer'], array_column($this->m::postsForShare(10), 'title'));
            $other = proc_open([PHP_BINARY, '-r', $code, dirname(__DIR__), json_encode($this->config(self::WRITER))], [1 => ['pipe', 'w']], $pipes);
            $read = [$pipes[1]];
            $none = null;
            $this->assertSame(1, stream_select($read, $none, $none, 10), 'another shared lock waited');
            $this->assertSame("shared\n", fgets($pipes[1]));
            usleep(300_000);
            $this->assertTrue(proc_get_status($other)['running'], 'another connection wrote the row before the transaction ended');
            return [$other, $pipes[1]];
        }));
        $this->assertSame('written', stream_get_contents($out));
        $this->assertSame(0, proc_close($other));
        $this->assertSame(['other'], $this->see('SELECT title FROM conf_posts WHERE id = 10'));
    }

    // @verifies CRUD-2, CRUD-2-01
    #[DataProvider('databases')]
    public function testAWriteReturnsNothingUnlessItIsAsked(string $kind): void
    {
        $this->open($kind);
        Middleware::run(fn () => DBModel::transaction(function (): void {
            $this->assertNull($this->m::createPost(900, 1, 't', 'live', '2024-01-01'));
            $this->assertNull($this->m::createTags([new TagRow(900, 900, 'new')]));
            $this->assertNull($this->m::renamePost('u', 900));
            $this->assertNull($this->m::renameNotes([new NoteBody(999, 'x')]));
            $this->assertNull($this->m::removePost(10));
        }));
    }

    // @verifies RAW-2-2
    public function testRawSqlSetsAndReleasesASavepointOnMysql(): void
    {
        $this->open('mysql');
        Middleware::run(fn () => DBModel::transaction(function (): void {
            $this->tag(900);
            DBModel::execute('SAVEPOINT s');
            $this->tag(901);
            DBModel::execute('RELEASE SAVEPOINT s');
        }));
        $this->assertSame([900, 901], $this->tags());
    }

    // @verifies CRUD-4-1
    public function testAMiddlewareIsGivenTheWriteMysqlIsSentWithoutReturning(): void
    {
        $this->open('mysql');
        $sent = [];
        Middleware::run(function () use (&$sent): void { withMiddlewareScope(function () use (&$sent): void {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$sent): mixed {
                $sent[] = $sql;
                return $next($sql, $params);
            }]));
            $this->undone(fn () => $this->m::removePostsByAuthorReturning(1));
        }); });
        $writes = array_values(array_filter($sent, static fn (string $sql): bool => str_starts_with($sql, 'DELETE')));
        $this->assertCount(1, $writes, implode("\n", $sent));
        $this->assertStringNotContainsString('RETURNING', $writes[0]);
    }

    // @verifies SEC-2
    public function testAFailureOnMysqlHoldsNeitherTheStatementNorItsValues(): void
    {
        $this->open('mysql');
        try {
            Middleware::run(static fn () => DBModel::query('SELECT nope_column FROM conf_tags WHERE label = ?', ['a-secret-value']));
            $this->fail('the statement did not fail');
        } catch (\PDOException $failure) {
            $text = $failure->getMessage() . json_encode($failure->errorInfo) . json_encode(get_object_vars($failure));
            $this->assertStringContainsString("Unknown column 'nope_column'", $text);
            $this->assertStringNotContainsString('a-secret-value', $text);
            $this->assertStringNotContainsString('conf_tags', $text);
        }
    }

    // @verifies TX-10-4, TX-1, TX-13
    #[DataProvider('servers')]
    public function testAFunctionThatSavedAPartAndHandledADeadlockAfterItIsNotRunAgain(string $kind): void
    {
        foreach ([null, 'COMMIT'] as $last) {
            $this->open($kind);
            $runs = 0;
            $work = function () use ($kind, $last, &$runs): void {
                $runs++;
                $this->tag(900);
                DBModel::execute('COMMIT AND CHAIN');
                $this->tag(901);
                try {
                    DBModel::execute(self::DEADLOCK[$kind]);
                } catch (\Exception $failure) {
                    $this->assertStringContainsString('again', $failure->getMessage());
                }
                if ($last !== null) {
                    DBModel::execute($last);
                }
            };
            $failure = null;
            try {
                Middleware::run(static fn () => DBModel::transaction($work, ['retryDurationMs' => 1]));
            } catch (TransactionRolledBackError $failure) {
            }
            $this->assertNotNull($failure);
            $this->assertSame([1, [900]], [$runs, $this->tags()]);
        }
    }

    // @verifies TX-1, FR-007-01
    #[DataProvider('databases')]
    public function testARollbackToASavepointOfItsOwnLeavesTheTransactionOpen(string $kind): void
    {
        $this->open($kind);
        Middleware::run(fn () => DBModel::transaction(function (): void {
            $this->tag(900);
            DBModel::execute('SAVEPOINT s');
            $this->tag(901);
            DBModel::execute("ROLLBACK\nTO SAVEPOINT s");
            $this->tag(902);
            $this->assertSame([], $this->tags());
        }));
        $this->assertSame([900, 902], $this->tags());
    }

    // @verifies TX-10-4, TX-9-01, TX-10, FR-008-02
    #[DataProvider('databases')]
    public function testAfterAnEndOfItsOwnTheFunctionWritesInNoTransactionButTheNextOne(string $kind): void
    {
        foreach (['COMMIT' => [900], '/* app */ ROLLBACK' => []] as $end => $saved) {
            $this->open($kind);
            $ended = function () use ($end): string {
                $this->tag(900);
                DBModel::execute($end);
                return 'value';
            };
            Middleware::run(function () use ($ended, $saved): void {
                $forget = static fn () => DBModel::execute('DELETE FROM conf_tags WHERE id >= 900');
                foreach ([fn () => $this->tag(901), static fn () => DBModel::execute('DELETE FROM conf_tags')] as $write) {
                    try {
                        DBModel::transaction(static function () use ($ended, $write): void {
                            $ended();
                            $write();
                        });
                        $failure = null;
                    } catch (\RuntimeException $failure) {
                    }
                    $this->assertStringContainsString('requires a transaction. The function ended its transaction', (string) $failure?->getMessage());
                    $this->assertSame($saved, $this->tags());
                    $forget();
                }
                $this->assertSame($saved, DBModel::transaction(function () use ($ended): array {
                    $ended();
                    return $this->ownTags();
                }));
                $forget();
                $this->undone(function () use ($ended): void {
                    $ended();
                    DBModel::execute('BEGIN');
                    $this->tag(901);
                });
                $this->assertSame($saved, $this->tags());
                $forget();
                $this->assertSame('value', DBModel::transaction($ended));
                $this->assertSame($saved, $this->tags());
                DBModel::transaction(fn () => $this->tag(901));
                $this->assertSame([...$saved, 901], $this->tags());
            });
        }
    }

    /** A temporary table is of the connection that made it, and hides the table of its name. */
    // @verifies FR-005-01, FR-005-02
    public function testTheRelationsTheTransactionsAndTheRawSqlUseOneConnection_sqlite(): void
    {
        $this->open('sqlite');
        $read = fn (): array => [$this->ownTags(), DBModel::query('SELECT id FROM conf_tags')[0]->id];
        [$outside, $inside] = Middleware::run(static function () use ($read): array {
            DBModel::execute("CREATE TEMP TABLE conf_tags AS SELECT 950 AS id, 10 AS post_id, 'temp' AS label");
            return [$read(), DBModel::transaction($read)];
        });
        $this->assertSame([[[950], 950], [[950], 950]], [$outside, $inside]);
        $this->assertSame([], $this->tags());
    }

    /** No connection can be opened to the other database: a request that asked for one would fail. */
    // @verifies FR-005-03
    #[DataProvider('databases')]
    public function testADatabaseARequestDoesNotUseIsNotConnectedTo(string $kind): void
    {
        $this->open($kind);
        $none = $kind === 'sqlite' ? ['driver' => 'sqlite', 'database' => sys_get_temp_dir() . '/no-such-directory/none.db'] : $this->config('scp_requirements_php_none');
        $name = fn (): string => $this->m::userWithPosts(1)->name;
        DBModel::setConfig($this->config(self::READER), ['writerConfig' => $none]);
        $this->assertSame('reader', Middleware::run($name));
        DBModel::setConfig($none, ['writerConfig' => $this->config(self::WRITER)]);
        $this->assertSame('writer', Middleware::run(static fn (): string => DBModel::transaction($name)));
        $this->expectException(\Exception::class);
        Middleware::run($name);
    }

    /** The one connection of a process serves its requests in turn: a request that kept it, or a transaction on it, would show. */
    // @verifies FR-005-05
    #[DataProvider('databases')]
    public function testTheConnectionOfARequestIsFreeAfterItsEnd(string $kind): void
    {
        $this->open($kind);
        $session = ['sqlite' => 'SELECT v AS id FROM temp.own_session', 'postgres' => 'SELECT pg_backend_pid() AS id', 'mysql' => 'SELECT CONNECTION_ID() AS id'][$kind];
        if ($kind === 'sqlite') {
            Middleware::run(static fn () => DBModel::execute('CREATE TEMP TABLE own_session AS SELECT 7 AS v'));
        }
        $ask = static fn (): mixed => DBModel::query($session)[0]->id;
        $first = Middleware::run($ask);
        foreach ([$ask, static fn (): mixed => DBModel::transaction($ask)] as $use) {
            try {
                Middleware::run(static function () use ($use): void {
                    $use();
                    throw new \DomainException('undo');
                });
            } catch (\DomainException) {
            }
            $this->assertSame($first, Middleware::run($use));
        }
        $this->undoneRequest();
        Middleware::run(fn () => DBModel::transaction(fn () => $this->tag(901)));
        $this->assertSame([901], $this->tags());
    }

    /** A request that fails inside its transaction. */
    private function undoneRequest(): void
    {
        Middleware::run(fn () => $this->undone(fn () => $this->tag(900)));
    }

    // @verifies FR-032-03
    #[DataProvider('servers')]
    public function testAConnectionLostAtTheCommitIsNotTriedAgain(string $kind): void
    {
        $this->open($kind);
        [$ask, $end] = $kind === 'postgres' ? ['SELECT pg_backend_pid() AS id', 'SELECT pg_terminate_backend(%d, 5000)'] : ['SELECT CONNECTION_ID() AS id', 'KILL %d'];
        [$runs, $id, $failed, $outside] = [0, 0, false, $this->outside];
        try {
            withMiddlewareScope(function () use ($ask, $end, $outside, &$runs, &$id): void {
                use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use ($end, $outside, &$id): mixed {
                    if ($sql === 'COMMIT') {
                        $outside->exec(sprintf($end, $id));
                    }
                    return $next($sql, $params);
                }]));
                DBModel::transaction(function () use ($ask, &$runs, &$id): void {
                    $runs++;
                    $id = DBModel::query($ask)[0]->id;
                    $this->tag(900);
                }, ['retryDurationMs' => 1]);
            });
        } catch (\Exception) {
            $failed = true;
        }
        $this->assertSame([true, 1, []], [$failed, $runs, $this->tags()]);
    }

    // @verifies TX-10-3, TX-10-03
    #[DataProvider('databases')]
    public function testATransactionAfterABeginOfTheApplicationIsNotBegunAndThatTransactionStays(string $kind): void
    {
        $this->open($kind);
        $runs = 0;
        $work = function () use (&$runs): void {
            $runs++;
            $this->tag(901);
        };
        // Before PHP 8.4, PDO does not tell of such a transaction of SQLite, which refuses the BEGIN itself.
        $says = $kind === 'sqlite' && \PHP_VERSION_ID < 80400 ? 'cannot start a transaction within a transaction' : 'has a transaction open that transaction() did not start';
        $refused = function (array $options = []) use ($work, $says): void {
            $failure = null;
            try {
                DBModel::transaction($work, $options);
            } catch (\LogicException | SqlFailure $failure) {
            }
            $this->assertStringContainsString($says, (string) $failure?->getMessage());
        };
        Middleware::run(function () use ($kind, $refused, $work, &$runs): void {
            DBModel::execute('/* app */ begin');
            DBModel::execute("INSERT INTO conf_tags (id, label, post_id) VALUES (900, 'x', 10)");
            $refused();
            $this->assertSame([900], $this->ownTags());
            DBModel::execute('ROLLBACK');
            $this->assertSame([0, []], [$runs, $this->tags()]);

            $connection = DBModel::acquireConnection();
            DBModel::execute('BEGIN');
            $refused();
            $refused(['connection' => $connection]);
            DBModel::execute('COMMIT');
            DBModel::transaction($work, ['connection' => $connection]);
            $this->assertSame([1, [901]], [$runs, $this->tags()]);

            // MySQL ends it before it creates a table
            DBModel::execute('BEGIN');
            DBModel::execute('CREATE TABLE conf_own (id INT)');
            if ($kind === 'mysql') {
                DBModel::transaction(static fn () => null);
            } else {
                $refused();
            }
            DBModel::execute('COMMIT');
        });
    }

    // @verifies TX-10-3
    #[DataProvider('databases')]
    public function testATransactionTheApplicationLeftOpenEndsWithItsRequest(string $kind): void
    {
        $this->open($kind);
        Middleware::run(static function (): void {
            DBModel::execute('BEGIN');
            DBModel::execute("INSERT INTO conf_tags (id, label, post_id) VALUES (900, 'x', 10)");
        });
        Middleware::run(fn () => DBModel::transaction(fn () => $this->tag(901)));
        $this->assertSame([901], $this->tags());
    }
}

/** A statement of PDO that keeps its text and the values it is given when it runs. */
final class SentStatement extends \PDOStatement
{
    /** @var list<array{string, list<mixed>}> */
    public static array $sent = [];

    /** @var array<int, mixed> */
    private array $bound = [];

    protected function __construct()
    {
    }

    public function bindValue(int|string $param, mixed $value, int $type = \PDO::PARAM_STR): bool
    {
        $this->bound[$param] = $value;
        return parent::bindValue($param, $value, $type);
    }

    public function execute(?array $params = null): bool
    {
        self::$sent[] = [$this->queryString, $params ?? array_values($this->bound)];
        return parent::execute($params);
    }
}
