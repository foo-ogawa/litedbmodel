<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\RowGroup;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\createMiddleware;
use function LiteDbModel\Runtime\use_;
use function LiteDbModel\Runtime\withMiddlewareScope;

/** The relations read when they are used ({@see RowGroup}), by rows written by hand as the generated ones are. */
final class RelationsTest extends TestCase
{
    /** @param callable(callable(): list<string>): void $body given the statements since it last asked */
    private static function on(callable $body): void
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        foreach ([
            'CREATE TABLE rel_users (id INTEGER PRIMARY KEY, name TEXT)', 'CREATE TABLE rel_posts (id INTEGER PRIMARY KEY, user_id INTEGER, title TEXT)', 'CREATE TABLE rel_comments (id INTEGER PRIMARY KEY, post_id INTEGER)',
            "INSERT INTO rel_users VALUES (1, 'a'), (2, 'b'), (3, 'c')", "INSERT INTO rel_posts VALUES (10, 1, 'x'), (11, 1, 'y'), (12, 2, 'z'), (13, NULL, 'n')", 'INSERT INTO rel_comments VALUES (100, 10), (101, 12), (102, 12)',
        ] as $sql) {
            $pdo->exec($sql);
        }
        $log = [];
        $sent = static function () use (&$log): array {
            [$got, $log] = [$log, []];
            return $got;
        };
        withMiddlewareScope(static function () use ($pdo, $body, $sent, &$log): void {
            use_(createMiddleware(['execute' => function (callable $next, string $sql, array $params) use (&$log): mixed {
                $log[] = $sql;
                return $next($sql, $params);
            }]));
            Leaves::withTransport($pdo, 'sqlite', static fn (): mixed => $body($sent));
        });
    }

    /** @param list<RelPost> $posts @return list<string> */
    private static function titles(array $posts): array
    {
        return array_map(static fn (RelPost $p): string => $p->title, $posts);
    }

    // @verifies FR-030-02, FR-030-03, FR-001-02, FR-004-03, FR-030-04, REL-8-01
    public function testARelationIsReadWhenItIsUsedForAllTheRowsReadTogether_sqlite(): void
    {
        self::on(static function (callable $sent): void {
            $users = RelUser::all();
            self::assertCount(1, $sent()); // a relation not used is not read
            $users = array_reverse($users); // the rows are the application's
            self::assertSame([[], ['z'], ['x', 'y']], array_map(static fn (RelUser $u): array => self::titles($u->posts()), $users));
            self::assertCount(1, $sent());
            $counts = [];
            foreach ($users as $user) {
                foreach ($user->posts() as $post) {
                    $counts[$post->id] = count($post->comments());
                }
            }
            self::assertSame([12 => 2, 10 => 1, 11 => 0], $counts);
            self::assertStringContainsString('rel_comments', implode("\n", $statements = $sent()));
            self::assertCount(1, $statements);
            $users[0]->clearRelations();
            self::assertSame(['z'], self::titles($users[1]->posts()));
            self::assertCount(1, $sent());
        });
    }

    // @verifies REL-8, REL-5
    public function testARowTheApplicationMadeReadsForItselfAndANullKeySendsNothing(): void
    {
        self::on(static function (callable $sent): void {
            $user = new RelUser(2);
            self::assertSame([['z'], ['z']], [self::titles($user->posts()), self::titles($user->posts())]);
            self::assertCount(1, $sent());
            self::assertSame([], (new RowGroup())->related('none', ['id'], null, RelPost::of(...), static fn (RelPost $p): ?int => $p->user_id));
            self::assertSame([], $sent());
        });
    }

    // @verifies REL-8
    public function testWhatTheRowsShareIsInNoJsonAndACloneHasIt(): void
    {
        self::on(static function (callable $sent): void {
            $user = RelUser::all()[0];
            self::assertSame(['x', 'y'], self::titles($user->posts()));
            self::assertSame('{"id":1,"name":"a"}', json_encode($user));
            $sent();
            self::assertSame(['x', 'y'], self::titles((clone $user)->posts()));
            self::assertSame([], $sent());
        });
    }

    // @verifies REL-8, FR-004-04
    public function testARelationAMethodReadSendsNothingAndAFailureIsNotKept_sqlite(): void
    {
        self::on(static function (callable $sent): void {
            $key = static fn (RelPost $p): ?int => $p->user_id;
            $posts = RelPost::of([1, 2, 3]);
            $users = Leaves::loadedManyKeyed(RelUser::all(), 'posts', $posts, array_map($key, $posts), [1, 2, 3]);
            $sent();
            self::assertSame([['x', 'y'], ['z'], []], array_map(static fn (RelUser $u): array => self::titles($u->posts()), $users));
            self::assertSame([], $sent());
            // A key the method did not read for is read for.
            $one = Leaves::loadedOneKeyed(RelUser::all(1)[0], 'posts', RelPost::of([1]), 1);
            $sent();
            self::assertSame(['x', 'y'], self::titles($one->posts()));
            self::assertSame([], $sent());
            $one->id = 2;
            self::assertSame(['z'], self::titles($one->posts()));
            self::assertCount(1, $sent());
            $pair = Leaves::loadedManyKeyed(RelUser::all(2), 'posts', RelPost::of([1, 2]), [1, 1, 2], [1, 2]);
            $sent();
            $pair[1]->id = 3;
            self::assertSame([], self::titles($pair[1]->posts()));
            self::assertCount(1, $sent());
            // A row read with them whose key the method did not read for is read for.
            $three = RelUser::all();
            Leaves::loadedManyKeyed([$three[0], $three[1]], 'posts', RelPost::of([1, 2]), [1, 1, 2], [1, 2]);
            $sent();
            self::assertSame([], self::titles($three[2]->posts()));
            self::assertCount(1, $sent());
            $rows = new RowGroup([[1], [2], [3]], ['id' => 0]);
            try {
                $rows->related('other', ['id'], 2, static fn (): array => throw new \RuntimeException('no'), $key);
                self::fail('no failure');
            } catch (\RuntimeException $e) {
                self::assertSame('no', $e->getMessage());
            }
            self::assertSame(['z'], self::titles($rows->related('other', ['id'], 2, RelPost::of(...), $key)));
        });
    }

    // A row saved alone takes the keys of the rows read with it, not their other values.
    // @verifies REL-8
    public function testASerializedRowHasTheKeysAndNoOtherValuesOfTheRowsReadWithIt_sqlite(): void
    {
        self::on(static function (callable $sent): void {
            $saved = serialize(RelUser::all()[0]);
            self::assertStringNotContainsString('s:1:"b"', $saved);
            $again = unserialize($saved);
            $sent();
            self::assertSame(['x', 'y'], self::titles($again->posts()));
            self::assertCount(1, $sent());
            // Nor the children the others have, once a relation is read.
            $used = serialize($again);
            self::assertStringNotContainsString('s:1:"z"', $used);
            $third = unserialize($used);
            $sent();
            self::assertSame(['x', 'y'], self::titles($third->posts()));
            self::assertCount(1, $sent());
        });
    }

    // @verifies FR-030-05, REL-8
    public function testARowWhoseKeyWasChangedHasTheChildrenOfItsKey_sqlite(): void
    {
        self::on(static function (callable $sent): void {
            foreach ([[1, false], [1, true], [3, false], [3, true]] as [$count, $used]) {
                $user = RelUser::all($count)[0];
                if ($used) {
                    self::assertSame(['x', 'y'], self::titles($user->posts()));
                }
                $user->id = 2;
                self::assertSame(['z'], self::titles($user->posts()));
                Leaves::runSQL("INSERT INTO rel_posts VALUES (20, 9, 'nine')", []);
                $user->id = 9;
                self::assertSame(['nine'], self::titles($user->posts()));
                $sent();
                self::assertSame(['nine'], self::titles($user->posts()));
                $user->id = 1;
                self::assertSame(['x', 'y'], self::titles($user->posts()));
                // A row read alone and changed before its relation was used was read for the key it had then.
                self::assertCount($count === 1 && !$used ? 1 : 0, $sent());
                Leaves::runSQL('DELETE FROM rel_posts WHERE id = 20', []);
            }
            $made = new RelUser(1);
            self::assertSame(['x', 'y'], self::titles($made->posts()));
            $made->id = 2;
            self::assertSame(['z'], self::titles($made->posts()));
        });
    }

    // @verifies REL-8, REL-5
    public function testARelationOfTwoColumns(): void
    {
        self::on(static function (callable $sent): void {
            $key = static fn (RelPost $p): ?RelPair => $p->user_id === null ? null : new RelPair($p->user_id, $p->title);
            $read = static fn (array $keys): array => RelPost::where("(user_id, title) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))", Leaves::tuples($keys));
            $posts = RelPost::where('1 = ?', 1);
            $sent();
            self::assertSame([['x'], ['y'], ['z'], []], array_map(static fn (RelPost $p): array => self::titles($p->_row()->related('same', ['user_id', 'title'], $key($p), $read, $key)), $posts));
            self::assertCount(1, $sent());
        });
    }

    /** What was read stays, as the rows do, until clearRelations. */
    // @verifies REL-7
    public function testARelationReadInATransactionStaysAfterItsRollback(): void
    {
        self::on(static function (callable $sent): void {
            $third = RelUser::all()[2];
            try {
                Leaves::runInTransaction(static function () use ($third): void {
                    Leaves::runSQL("INSERT INTO rel_posts VALUES (14, 3, 'w')", []);
                    self::assertSame(['w'], self::titles($third->posts()));
                    throw new \DomainException('undo');
                });
                self::fail('no failure');
            } catch (\DomainException) {
            }
            $sent();
            self::assertSame([['w'], []], [self::titles($third->posts()), $sent()]);
            $third->clearRelations();
            self::assertSame([], $third->posts());
            self::assertCount(1, $sent());
        });
    }

    // @verifies REL-8
    public function testARelationUsedOutsideTheScopeFailsAndIsReadInside(): void
    {
        $first = null;
        self::on(static function () use (&$first): void {
            $first = RelUser::all()[0];
        });
        try {
            $first->posts();
            self::fail('no failure');
        } catch (\RuntimeException | \LogicException $e) {
            self::assertNotSame('', $e->getMessage());
        }
        self::on(static fn () => self::assertSame(['x', 'y'], self::titles($first->posts())));
    }
}

/** A key of two columns, as the generated code has it. */
final class RelPair
{
    public function __construct(public int $a, public string $b)
    {
    }
}

final class RelUser
{
    private ?RowGroup $_row = null;
    public const RELATION_KEYS = ['id'];

    public function __construct(public int $id, public string $name = '')
    {
    }

    /** @return list<self> */
    public static function all(int $count = 3): array
    {
        return Leaves::queryRows("SELECT id, name FROM rel_users ORDER BY id LIMIT {$count}", [], '', '', 0, 0, null, ['model' => 'User', 'columns' => [['id', 'int'], ['name', 'string']]], static fn (array $rows, array $pos): array => array_map(static fn (array $r): self => new self($r[$pos[0]], $r[$pos[1]]), $rows));
    }

    /** @param list<self> $rows */
    public static function _join(array $rows, RowGroup $group): void
    {
        foreach ($rows as $row) {
            $row->_row = $group;
        }
    }

    /** @return list<RelPost> */
    public function posts(): array
    {
        return $this->_row()->related('posts', ['id'], $this->id, RelPost::of(...), static fn (RelPost $p): ?int => $p->user_id);
    }

    public function _row(): RowGroup
    {
        return $this->_row ??= new RowGroup();
    }

    public function clearRelations(): void
    {
        $this->_row?->clearRelations();
    }
}

final class RelPost
{
    private ?RowGroup $_row = null;
    public const RELATION_KEYS = ['id', 'user_id', 'title'];

    public function __construct(public int $id, public ?int $user_id = null, public string $title = '')
    {
    }

    /** @param list<int> $keys @return list<self> */
    public static function of(array $keys): array
    {
        return self::where('user_id IN (SELECT value FROM json_each(?))', $keys);
    }

    /** @return list<self> */
    public static function where(string $where, mixed $param): array
    {
        return Leaves::queryRows("SELECT id, user_id, title FROM rel_posts WHERE {$where} ORDER BY id", [$param], '', '', 0, 0, null, ['model' => 'Post', 'columns' => [['id', 'int'], ['user_id', ['nullable' => 'int', 'optional' => false]], ['title', 'string']]], static fn (array $rows, array $pos): array => array_map(static fn (array $r): self => new self($r[$pos[0]], $r[$pos[1]], $r[$pos[2]]), $rows));
    }

    /** @param list<self> $rows */
    public static function _join(array $rows, RowGroup $group): void
    {
        foreach ($rows as $row) {
            $row->_row = $group;
        }
    }

    public function _row(): RowGroup
    {
        return $this->_row ??= new RowGroup();
    }

    /** @return list<object> */
    public function comments(): array
    {
        return $this->_row()->related('comments', ['id'], $this->id, static fn (array $keys): array => Leaves::query('SELECT id, post_id FROM rel_comments WHERE post_id IN (SELECT value FROM json_each(?)) ORDER BY id', [$keys], '', '', 0, 0, null, ['model' => 'Comment', 'columns' => [['id', 'int'], ['post_id', 'int']]], static fn (array $rows, array $pos): array => array_map(static fn (array $r): object => (object) ['id' => $r[$pos[0]], 'post_id' => $r[$pos[1]]], $rows)), static fn (object $c): int => $c->post_id);
    }
}
