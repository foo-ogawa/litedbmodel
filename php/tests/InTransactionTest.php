<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Middleware;
use PHPUnit\Framework\TestCase;

/** `inTransaction`: whether this code is in a transaction of the database, whatever is open on another. */
final class InTransactionTest extends TestCase
{
    // @verifies TX-10, TX-10-02, MDB-1-01
    public function testInTransactionIsOfTheDatabaseAsked(): void
    {
        DBModel::setConfig(['driver' => 'sqlite', 'database' => ':memory:']);
        $a = DBModel::createDBBase(['driver' => 'sqlite', 'database' => ':memory:'], ['connection' => 'a']);
        $seen = [];
        $now = static function () use ($a, &$seen): void {
            $seen[] = [DBModel::inTransaction(), $a->inTransaction()];
        };
        $now(); // outside a request
        Middleware::run(static function () use ($a, $now): void {
            $now();
            DBModel::withWriter($now);
            $a->transaction(static function () use ($now): void {
                $now();
                DBModel::transaction($now);
                $now();
            });
            try {
                DBModel::transaction(static function () use ($now): void {
                    $now();
                    throw new \RuntimeException('undo');
                });
            } catch (\RuntimeException $e) {
                self::assertSame('undo', $e->getMessage());
            }
            $now();
        });
        [$no, $both] = [[false, false], [true, true]];
        self::assertSame([$no, $no, $no, [false, true], $both, [false, true], [true, false], $no], $seen);
    }
}
