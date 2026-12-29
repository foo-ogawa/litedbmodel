<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Leaves;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\use_;
use function LiteDbModel\Runtime\withMiddlewareScope;

/** SQLite keeps no list of the statements it ran, so what it is sent is what PDO is given. */
final class SqliteStatementsTest extends TestCase
{
    // @verifies FR-022-03
    public function testTheStatementAHookAndTheLoggerAreGivenIsTheOneSent_sqlite(): void
    {
        $pdo = new class ('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]) extends \PDO {
            /** @var list<string> */
            public array $sent = [];

            public function prepare(string $query, array $options = []): \PDOStatement|false
            {
                $this->sent[] = $query;
                return parent::prepare($query, $options);
            }
        };
        $pdo->exec('CREATE TABLE conf_posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT, status TEXT, created_at TEXT)');
        $pdo->exec("INSERT INTO conf_posts VALUES (10, 1, 'a', NULL, 'x'), (11, 2, 'b', NULL, 'x')");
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
        $behaviors = require __DIR__ . '/../conformance/behaviors_sqlite.php';
        DBModel::setConfig(['driver' => 'sqlite', 'database' => ':memory:'], ['logger' => $logger]);
        try {
            Leaves::withTransport($pdo, 'sqlite', fn () => withMiddlewareScope(function () use ($pdo, $logger, $behaviors): void {
                $hooked = [];
                use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$hooked): mixed {
                    $hooked = [$sql, $params];
                    return $next($sql, $params);
                }]));
                foreach ([[fn () => $behaviors::posts(1), [10]], [fn () => $behaviors::postsByIds([11]), [11]]] as [$call, $ids]) {
                    $pdo->sent = [];
                    $logger->lines = [];
                    // The rows are those of the values the hook is given.
                    $this->assertSame($ids, array_map(static fn (object $post): int => $post->id, $call()));
                    [$sql, $params] = $hooked;
                    $this->assertCount(1, $params);
                    $this->assertSame([$sql], $pdo->sent);
                    $this->assertSame(["SQL: {$sql} " . json_encode(['params' => $params])], $logger->lines);
                }
            }));
        } finally {
            DBModel::setConfig(['driver' => 'sqlite', 'database' => ':memory:']);
        }
    }
}
