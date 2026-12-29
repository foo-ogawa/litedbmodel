<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\Middleware;
use LiteDbModel\Runtime\WriteOutsideTransactionError;
use PHPUnit\Framework\TestCase;

/**
 * Inside a transaction of one database, a transaction of another opens on that one and ends by itself; one of a database
 * that has a transaction open joins it.
 */
final class NestedDatabasesTest extends TestCase
{
    /** @var list<string> */
    private array $files = [];

    protected function tearDown(): void
    {
        foreach ($this->files as $file) {
            unlink($file);
        }
        $this->files = [];
    }

    /** @return array<string, string> the configuration of a new SQLite file with an empty table */
    private function database(): array
    {
        $file = $this->files[] = (string) tempnam(sys_get_temp_dir(), 'lm-nested-');
        (new \PDO("sqlite:{$file}"))->exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
        return ['driver' => 'sqlite', 'database' => $file];
    }

    private static function opts(?string $db): \stdClass
    {
        return (object) ['db' => $db, 'parts' => null, 'guard' => null, 'cast' => null];
    }

    private static function write(int $id, ?string $db = null): void
    {
        Leaves::writeSQL('INSERT INTO t (id) VALUES (?)', [$id], '', '', 0, 0, self::opts($db));
    }

    /** @return list<int> */
    private static function ids(?string $db = null): array
    {
        return array_map(static fn (\stdClass $r): int => $r->id, Leaves::executeSQL('SELECT id FROM t ORDER BY id', [], '', '', 0, 0, self::opts($db)));
    }

    // @verifies MDB-1-01, TX-10-2, GEN-6
    public function testTheTransactionsOfTwoDatabasesNest(): void
    {
        DBModel::setConfig($this->database());
        $bases = [];
        foreach (['a', 'b'] as $name) {
            $bases[$name] = DBModel::createDBBase($this->database(), ['connection' => $name]);
        }
        [$a, $b] = [$bases['a'], $bases['b']];
        $all = static fn (): array => [self::ids(), self::ids('a'), self::ids('b')];
        Middleware::run(function () use ($a, $b, $all): void {
            $a->transaction(static function () use ($b): void {
                self::write(1, 'a');
                $b->transaction(static function (): void {
                    self::write(2, 'b');
                    self::write(3, 'a');
                });
                self::write(4, 'a');
            });
            $this->assertSame([[], [1, 3, 4], [2]], $all());
            $undone = null;
            try {
                $a->transaction(static function () use ($b): void {
                    self::write(11, 'a');
                    $b->transaction(static fn () => self::write(12, 'b'));
                    throw new \DomainException('undo');
                });
            } catch (\DomainException $undone) {
            }
            $this->assertSame('undo', $undone?->getMessage());
            $this->assertSame([[], [1, 3, 4], [2, 12]], $all());
            $a->transaction(static fn () => $b->transaction(static fn () => $a->transaction(static function (): void {
                self::write(5, 'a');
                self::write(6, 'b');
            })));
            $this->assertSame([[], [1, 3, 4, 5], [2, 6, 12]], $all());
            $a->transaction(static fn () => DBModel::transaction(static fn () => self::write(7)));
            $this->assertSame([[7], [1, 3, 4, 5], [2, 6, 12]], $all());
        });
    }

    /** In the transaction open on its database; outside any when there is none, where a write is refused. */
    // @verifies MDB-1-01, GEN-6, TX-9, FR-037-01
    public function testAStatementInATransactionOfAnotherDatabaseRunsOnItsOwn_sqlite(): void
    {
        DBModel::setConfig($this->database());
        $a = DBModel::createDBBase($this->database(), ['connection' => 'a']);
        $b = DBModel::createDBBase($this->database(), ['connection' => 'b']);
        DBModel::transaction(static fn () => self::write(1));
        $b->transaction(static fn () => self::write(2, 'b'));
        $all = static fn (): array => [self::ids(), self::ids('a'), self::ids('b')];
        Middleware::run(function () use ($a, $all): void {
            $a->transaction(function () use ($all): void {
                $this->assertSame([[1], [], [2]], $all());
                foreach ([null, 'b'] as $db) {
                    try {
                        self::write(9, $db);
                        $this->fail('a write outside a transaction');
                    } catch (WriteOutsideTransactionError) {
                    }
                }
                self::write(9, 'a');
            });
            DBModel::transaction(static fn () => $a->transaction(static fn () => self::write(9)));
            $this->assertSame([[1, 9], [9], [2]], $all());
        });
    }
}
