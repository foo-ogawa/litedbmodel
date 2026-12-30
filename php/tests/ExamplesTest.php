<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

// #region readme-imports
use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Middleware;
// #endregion
use PHPUnit\Framework\TestCase;

/**
 * The examples of php/README.md (the `readme-*` regions are inserted there by `npm run docs`): the
 * application's entry points, called on the module generated from the benchmark model.
 */
final class ExamplesTest extends TestCase
{
    private string $file;

    protected function setUp(): void
    {
        $this->file = tempnam(sys_get_temp_dir(), 'lm');
        (new \PDO("sqlite:{$this->file}"))->exec(
            'CREATE TABLE benchmark_users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT)',
        );
    }

    protected function tearDown(): void
    {
        unlink($this->file);
    }

    /** @return list<string> read through another connection */
    private function names(): array
    {
        return (new \PDO("sqlite:{$this->file}"))->query('SELECT name FROM benchmark_users ORDER BY id')->fetchAll(\PDO::FETCH_COLUMN);
    }

    // @verifies GEN-3-01, FR-007-01
    public function testAUnitOfWorkWritesInATransactionAndReads_sqlite(): void
    {
        $file = $this->file;
        // #region readme-config
        // once, at start-up
        DBModel::setConfig(['driver' => 'sqlite', 'database' => $file]);
        $repo = require __DIR__ . '/../orm_bench/behaviors_sqlite.php'; // your generated module
        // #endregion

        // #region readme-run
        $user = Middleware::run(static function () use ($repo) { // one connection for the whole unit of work
            // a write runs inside a transaction: COMMIT when the closure returns, ROLLBACK when it throws
            DBModel::transaction(static fn () => $repo::create('ann@example.com', 'Ann'));

            return $repo::findUnique('ann@example.com');
        });
        // #endregion
        $this->assertSame(['ann@example.com', 'Ann'], [$user->email, $user->name]);
        $this->assertSame(['Ann'], $this->names());

        // #region readme-transaction
        DBModel::transaction(static function () use ($repo): void {
            $user = $repo::findUnique('ann@example.com');
            $repo::update($user->id, 'Anne');
        });
        // #endregion
        $this->assertSame(['Anne'], $this->names());

        try {
            DBModel::transaction(static function () use ($repo): void {
                $repo::update(1, 'Bob');
                throw new \RuntimeException('cancel');
            });
            $this->fail('the transaction did not rethrow');
        } catch (\RuntimeException $e) {
            $this->assertSame('cancel', $e->getMessage());
        }
        $this->assertSame(['Anne'], $this->names());
    }

    // @verifies CONF-13, FR-042-01
    public function testAConnectionYouOpenedRunsTheGeneratedCalls_sqlite(): void
    {
        $file = $this->file;
        (new \PDO("sqlite:{$file}"))->exec("INSERT INTO benchmark_users (email, name) VALUES ('ann@example.com', 'Ann')");
        $repo = require __DIR__ . '/../orm_bench/behaviors_sqlite.php';

        // #region readme-connection
        $pdo = new \PDO("sqlite:{$file}"); // a connection you opened
        $user = \LiteDbModel\Runtime\Leaves::withTransport($pdo, 'sqlite', static fn () => $repo::findUnique('ann@example.com'));
        // #endregion
        $this->assertSame('Ann', $user->name);
    }

    // @verifies REL-8
    public function testARelationIsReadFromAReturnedRow_sqlite(): void
    {
        $file = $this->file;
        $pdo = new \PDO("sqlite:{$file}");
        $pdo->exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
        $pdo->exec('CREATE TABLE posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT)');
        $pdo->exec("INSERT INTO users VALUES (1, 'Alice')");
        $pdo->exec("INSERT INTO posts VALUES (1, 1, 'First'), (2, 1, 'Second'), (3, 2, 'Other')");
        DBModel::setConfig(['driver' => 'sqlite', 'database' => $file]);
        $repo = require __DIR__ . '/userrepo/user_repo.php'; // generated from the class of the README

        $titles = Middleware::run(static function () use ($repo) {
            // #region readme-relation
            $user = $repo::withPosts(1);
            $titles = array_map(static fn ($post) => $post->title, $user?->posts() ?? []);
            // #endregion
            return $titles;
        });
        $this->assertSame(['First', 'Second'], $titles);
    }
}
