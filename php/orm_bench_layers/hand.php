<?php

declare(strict_types=1);

namespace LiteDbModel\Bench\Layers\Hand;

use LiteDbModel\Bench\Layers\Replay;
use LiteDbModel\Bench\Layers\ReplayMysqlPdo;
use LiteDbModel\Bench\Layers\ReplayPdo;

/*
 * The hand-written side: the same statements, results and checks, over the rows of a leaf (layer 1) and over PDO (layer 2).
 * Layer 1 asks for its rows without a function between (`layer1`); `over` has the operations of layer 2. The typed properties check the type of every column.
 */

// @implements BENCH-2
final class User
{
    // @implements BENCH-2
    public function __construct(public int $id, public ?string $email, public ?string $name)
    {
    }
}

// @implements BENCH-2
final class UserWithPosts
{
    /** @var list<Post> */
    public array $posts = [];

    // @implements BENCH-2
    public function __construct(public int $id, public ?string $email, public ?string $name)
    {
    }
}

// @implements BENCH-2
final class Post
{
    /** @var list<Comment> */
    public array $comments = [];

    // @implements BENCH-2
    public function __construct(
        public int $id,
        public ?string $title,
        public ?string $content,
        public ?int $published,
        public ?int $author_id,
        public ?string $created_at,
    ) {
    }
}

// @implements BENCH-2
final class Comment
{
    // @implements BENCH-2
    public function __construct(public int $id, public ?string $body, public ?int $post_id)
    {
    }
}

// @implements BENCH-2
final class TenantUser
{
    /** @var list<TenantPost> */
    public array $posts = [];

    // @implements BENCH-2
    public function __construct(public int $tenant_id, public int $user_id, public ?string $name)
    {
    }
}

// @implements BENCH-2
final class TenantPost
{
    /** @var list<TenantComment> */
    public array $comments = [];

    // @implements BENCH-2
    public function __construct(public int $tenant_id, public int $post_id, public ?int $user_id, public ?string $title)
    {
    }
}

// @implements BENCH-2
final class TenantComment
{
    // @implements BENCH-2
    public function __construct(public int $tenant_id, public int $comment_id, public ?int $post_id, public ?string $body)
    {
    }
}

// @implements BENCH-2
final class Written
{
    /**
     * @param list<string> $key
     * @param list<list<int>> $values
     */
    // @implements BENCH-2
    public function __construct(public array $key, public array $values)
    {
    }
}

/** @param list<string> $texts a PostgreSQL array of them, as PDO binds it */
// @implements BENCH-2
function textArray(array $texts): string
{
    return '{' . implode(',', array_map(static fn (string $t): string => '"' . addcslashes($t, '"\\') . '"', $texts)) . '}';
}

/**
 * @param \Closure(string, list<mixed>): list<list<mixed>> $read
 * @param \Closure(string, list<mixed>): void $write
 * @param \Closure(list<mixed>): mixed $list a list as a parameter
 * @param \Closure(list<string>): mixed $texts a list of texts as a parameter
 * @return array<string, \Closure(): mixed>
 */
// @implements BENCH-2
function over(\Closure $read, \Closure $write, \Closure $list, \Closure $texts): array
{
    $email = Replay::input('findUnique')['email'];
    ['email' => $newEmail, 'name' => $newName] = Replay::input('create');
    $newUsers = Replay::input('createMany')['rows'];
    [[$findUnique], [$findAll], $nested, $composite, [$create], [$createMany]] = array_map(Replay::texts(...), array_keys(Replay::$ops));
    return [
        'findUnique' => static function () use ($read, $findUnique, $email): ?User {
            $row = $read($findUnique, [$email])[0] ?? null;
            return $row === null ? null : new User($row[0], $row[1], $row[2]);
        },
        'findAll' => static function () use ($read, $findAll): array {
            $users = [];
            foreach ($read($findAll, []) as [$id, $email, $name]) {
                $users[] = new User($id, $email, $name);
            }
            return $users;
        },
        'nestedRelations' => static function () use ($read, $list, $nested): array {
            $users = $userIds = $posts = $postIds = $byUser = $byPost = [];
            foreach ($read($nested[0], [100]) as [$id, $email, $name]) {
                $users[] = new UserWithPosts($id, $email, $name);
                $userIds[] = $id;
            }
            foreach ($read($nested[1], [$list($userIds)]) as [$id, $title, $content, $published, $authorId, $createdAt]) {
                $posts[] = $post = new Post($id, $title, $content, $published, $authorId, $createdAt);
                $postIds[] = $id;
                $byUser[$authorId][] = $post;
            }
            foreach ($read($nested[2], [$list($postIds)]) as [$id, $body, $postId]) {
                $byPost[$postId][] = new Comment($id, $body, $postId);
            }
            foreach ($posts as $post) {
                $post->comments = $byPost[$post->id] ?? [];
            }
            foreach ($users as $user) {
                $user->posts = $byUser[$user->id] ?? [];
            }
            return $users;
        },
        'compositeRelations' => static function () use ($read, $list, $composite): array {
            $users = $userTenants = $userIds = $posts = $postTenants = $postIds = $byUser = $byPost = [];
            foreach ($read($composite[0], [100]) as [$tenantId, $userId, $name]) {
                $users[] = new TenantUser($tenantId, $userId, $name);
                $userTenants[] = $tenantId;
                $userIds[] = $userId;
            }
            foreach ($read($composite[1], [$list($userTenants), $list($userIds)]) as [$tenantId, $postId, $userId, $title]) {
                $posts[] = $post = new TenantPost($tenantId, $postId, $userId, $title);
                $postTenants[] = $tenantId;
                $postIds[] = $postId;
                $byUser[$tenantId][$userId][] = $post;
            }
            foreach ($read($composite[2], [$list($postTenants), $list($postIds)]) as [$tenantId, $commentId, $postId, $body]) {
                $byPost[$tenantId][$postId][] = new TenantComment($tenantId, $commentId, $postId, $body);
            }
            foreach ($posts as $post) {
                $post->comments = $byPost[$post->tenant_id][$post->post_id] ?? [];
            }
            foreach ($users as $user) {
                $user->posts = $byUser[$user->tenant_id][$user->user_id] ?? [];
            }
            return $users;
        },
        'create' => static fn (): mixed => $write($create, [$newEmail, $newName]),
        'createMany' => static fn (): mixed => $write($createMany, [$texts(array_column($newUsers, 'email')), $texts(array_column($newUsers, 'name'))]),
    ];
}

/** @return array<string, \Closure(): mixed> */
// @implements BENCH-2
function layer1(): array
{
    [[$findUnique], [$findAll], [$create], [$createMany]] = array_map(Replay::texts(...), ['findUnique', 'findAll', 'create', 'createMany']);
    $email = Replay::input('findUnique')['email'];
    ['email' => $newEmail, 'name' => $newName] = Replay::input('create');
    $newUsers = Replay::input('createMany')['rows'];
    return [
        'findUnique' => static function () use ($findUnique, $email): ?User {
            $row = Replay::cells($findUnique, [$email])[0] ?? null;
            return $row === null ? null : new User($row[0], $row[1], $row[2]);
        },
        'findAll' => static function () use ($findAll): array {
            $users = [];
            foreach (Replay::cells($findAll, []) as [$id, $email, $name]) {
                $users[] = new User($id, $email, $name);
            }
            return $users;
        },
        'create' => static function () use ($create, $newEmail, $newName): void {
            Replay::write($create, [$newEmail, $newName]);
        },
        'createMany' => static function () use ($createMany, $newUsers): void {
            Replay::write($createMany, [array_column($newUsers, 'email'), array_column($newUsers, 'name')]);
        },
    ];
}

/** @return array<string, \Closure(): mixed> */
// @implements BENCH-2
function operations(int $layer): array
{
    if ($layer === 1) {
        return layer1();
    }
    $pdo = new ReplayPdo();
    $statements = [];
    $run = static function (string $sql, array $params) use ($pdo, &$statements): \PDOStatement {
        $statement = $statements[$sql] ??= $pdo->prepare($sql);
        $statement->execute($params);
        return $statement;
    };
    return over(
        static fn (string $sql, array $params): array => $run($sql, $params)->fetchAll(\PDO::FETCH_NUM),
        static function (string $sql, array $params) use ($pdo, $run): void {
            $pdo->exec('BEGIN');
            try {
                $run($sql, $params);
            } catch (\Throwable $e) {
                $pdo->exec('ROLLBACK');
                throw $e;
            }
            $pdo->exec('COMMIT');
        },
        static fn (array $ids): string => '{' . implode(',', $ids) . '}',
        textArray(...),
    ) + ['nestedCreate' => nestedCreate(new ReplayMysqlPdo())];
}

/** @return \Closure(): Written */
// @implements BENCH-2
function nestedCreate(\PDO $pdo): \Closure
{
    ['email' => $email, 'name' => $name, 'title' => $title] = Replay::input('nestedCreate');
    [$insertUser, $insertPost] = array_map(static fn (string $sql): \PDOStatement => $pdo->prepare($sql), Replay::texts('nestedCreate'));
    return static function () use ($pdo, $insertUser, $insertPost, $email, $name, $title): Written {
        $pdo->exec('BEGIN');
        try {
            $insertUser->execute([$email, $name]);
            $id = (int) $pdo->lastInsertId();
            $insertPost->execute([$id, $title]);
        } catch (\Throwable $e) {
            $pdo->exec('ROLLBACK');
            throw $e;
        }
        $pdo->exec('COMMIT');
        return new Written(['id'], [[$id]]);
    };
}
