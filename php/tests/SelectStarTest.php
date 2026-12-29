<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use BehaviorContractsNative\BehaviorError;
use BehaviorContractsNative\SelectStar\Account;
use BehaviorContractsNative\SelectStar\Flag;
use Conformance\sqlite\ConfPost;
use Conformance\sqlite\ConfUser;
use LiteDbModel\Runtime\Leaves;
use PHPUnit\Framework\TestCase;

/**
 * A row is read by column name: a table's column order, and a column the declared row does not have, change
 * nothing. Runs the generated hand-written `SELECT *` reads (`conformance/select-star.ts`); a row is an instance of
 * the declared class.
 */
final class SelectStarTest extends TestCase
{
    // @verifies GEN-14-01, GEN-12-01
    public function testSelectStarReadsRowsByColumnName(): void
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE accounts_reversed (name TEXT, email TEXT, id INTEGER)');
        $pdo->exec("INSERT INTO accounts_reversed VALUES ('n1', 'e1', 1), (NULL, 'e2', 2)");
        $pdo->exec('CREATE TABLE accounts_extra (id INTEGER, email TEXT, name TEXT, note TEXT)');
        $pdo->exec("INSERT INTO accounts_extra VALUES (1, 'e1', 'n1', 'x'), (2, 'e2', NULL, 'y')");
        $pdo->exec('CREATE TABLE flags (id INTEGER, active BOOLEAN, price DECIMAL(12,2))');
        $pdo->exec('INSERT INTO flags VALUES (1, 1, 500), (2, 0, 0.1), (3, NULL, 0.0000001), (4, 1, 1234567890.12), (5, 0, NULL)');
        $selectStar = require __DIR__ . '/../conformance/behaviors_select_star.php';
        $want = [new Account(id: 1, email: 'e1', name: 'n1'), new Account(id: 2, email: 'e2', name: null)];
        self::assertEquals($want, Leaves::withTransport($pdo, 'sqlite', static fn (): array => $selectStar::reversed()));
        self::assertEquals($want, Leaves::withTransport($pdo, 'sqlite', static fn (): array => $selectStar::extra()));
        // `cast`: a BOOLEAN and a DECIMAL column read as declared.
        self::assertEquals([
            new Flag(id: 1, active: true, price: '500'),
            new Flag(id: 2, active: false, price: '0.1'),
            new Flag(id: 3, active: null, price: '0.0000001'),
            new Flag(id: 4, active: true, price: '1234567890.12'),
            new Flag(id: 5, active: false, price: null),
        ], Leaves::withTransport($pdo, 'sqlite', static fn (): array => $selectStar::declared()));
    }

    // @verifies FR-010-01, REL-7
    public function testAFindAndItsRelationReturnInstancesOfTheDeclaredClasses_sqlite(): void
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE conf_users (id INTEGER PRIMARY KEY, name TEXT, post_count INTEGER)');
        $pdo->exec("INSERT INTO conf_users VALUES (7, 'Ann', 1)");
        $pdo->exec('CREATE TABLE conf_posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT, status TEXT, created_at TEXT)');
        $pdo->exec("INSERT INTO conf_posts VALUES (3, 7, 'first', NULL, '2026-02-01')");
        $behaviors = require __DIR__ . '/../conformance/behaviors_sqlite.php';
        // The models and their columns: ConfPostModel / ConfUserModel of conformance/declarations.ts.
        [$post] = Leaves::withTransport($pdo, 'sqlite', static fn (): array => $behaviors::posts(7));
        self::assertInstanceOf(ConfPost::class, $post);
        self::assertSame([3, 7, 'first', null, '2026-02-01'], [$post->id, $post->author_id, $post->title, $post->status, $post->created_at]);
        [$loaded] = Leaves::withTransport($pdo, 'sqlite', static fn (): array => $behaviors::postsWithAuthor());
        self::assertInstanceOf(ConfPost::class, $loaded);
        self::assertInstanceOf(ConfUser::class, $loaded->author());
        self::assertSame([3, 7, 'Ann', 1], [$loaded->id, $loaded->author()->id, $loaded->author()->name, $loaded->author()->post_count]);
        // REL-7: what was read stays until it is asked for again.
        $pdo->exec("UPDATE conf_users SET name = 'Eve'");
        self::assertSame('Ann', $loaded->author()->name);
        $loaded->clearRelations();
        self::assertSame('Eve', Leaves::withTransport($pdo, 'sqlite', static fn (): ?ConfUser => $loaded->author())?->name);
    }

    /**
     * CHANGELOG.md@a93f47ca lines 505-507: a value of another type than the declared one is the failure TYPE_MISMATCH. `id`
     * is declared an integer, and the row holds a text.
     */
    // @verifies COL-8-1
    public function testAValueOfAnotherTypeIsATypeMismatch(): void
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE conf_posts (id, author_id INTEGER, title TEXT, status TEXT, created_at TEXT)');
        $pdo->exec("INSERT INTO conf_posts VALUES ('abc', 7, 'first', NULL, '2026-02-01')");
        $behaviors = require __DIR__ . '/../conformance/behaviors_sqlite.php';
        $failure = null;
        try {
            Leaves::withTransport($pdo, 'sqlite', static fn (): array => $behaviors::posts(7));
        } catch (BehaviorError $e) {
            $failure = $e;
        }
        self::assertInstanceOf(BehaviorError::class, $failure);
        self::assertSame(['TYPE_MISMATCH', 'id'], [$failure->failureCode, $failure->detail['field'] ?? null]);
    }
}
