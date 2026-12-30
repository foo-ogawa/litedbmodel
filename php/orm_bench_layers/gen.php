<?php

declare(strict_types=1);

namespace LiteDbModel\Bench\Layers\Gen;

use LiteDbModel\Bench\Layers\Replay;
use LiteDbModel\Bench\Layers\ReplayMysqlPdo;
use LiteDbModel\Bench\Layers\ReplayPdo;
use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Leaves;

/**
 * The generated side: each operation is the generated function, called as an application calls it. Those of layer 1 are of
 * benchmark/layers/flat.ts; it loads the leaves that answer from memory before the library's are asked for.
 *
 * @return array<string, \Closure(): mixed>
 */
// @implements BENCH-2
function operations(int $layer): array
{
    if ($layer === 1) {
        require __DIR__ . '/leaves.php';
    }
    $bench = require __DIR__ . ($layer === 1 ? '/flat.php' : '/../orm_bench/behaviors_postgres.php');
    $newUser = '\\BehaviorContractsNative\\' . ($layer === 1 ? 'Flat' : 'Bench') . '\\NewUser';
    $email = Replay::input('findUnique')['email'];
    ['email' => $newEmail, 'name' => $newName] = Replay::input('create');
    $rows = array_map(static fn (array $r): object => new $newUser($r['email'], $r['name']), Replay::input('createMany')['rows']);
    $calls = [
        'findUnique' => static fn (): mixed => $bench::findUnique($email),
        'findAll' => static fn (): mixed => $bench::findAll(),
        'create' => static fn (): mixed => $bench::create($newEmail, $newName),
        'createMany' => static fn (): mixed => $bench::createMany($rows),
    ];
    if ($layer === 1) {
        return $calls;
    }
    foreach (['nestedRelations', 'compositeRelations'] as $nested) {
        $calls[$nested] = static function () use ($bench, $nested): array {
            $users = $bench::{$nested}(100);
            foreach ($users as $user) { // the application that asked for the relations reads them
                foreach ($user->posts() as $post) {
                    $post->comments();
                }
            }
            return $users;
        };
    }
    $context = Context::of(new ReplayPdo());
    foreach (['create', 'createMany'] as $write) {
        $calls[$write] = static fn (): mixed => DBModel::transaction($calls[$write]);
    }
    $mysql = Context::of(new ReplayMysqlPdo());
    $benchMysql = require __DIR__ . '/../orm_bench/behaviors_mysql.php';
    ['email' => $userEmail, 'name' => $userName, 'title' => $title] = Replay::input('nestedCreate');
    $nestedCreate = static fn (): mixed => $benchMysql::nestedCreate($userEmail, $userName, $title);
    return array_map(static fn (\Closure $call): \Closure => static fn (): mixed => Leaves::withTransport($context, 'postgres', $call), $calls) + [
        'nestedCreate' => static fn (): mixed => Leaves::withTransport($mysql, 'mysql', static fn (): mixed => DBModel::transaction($nestedCreate)),
    ];
}
