<?php
declare(strict_types=1);
namespace LiteDbModel\Runtime\Tests;
use LiteDbModel\Runtime\{ExecutionContext, Leaves, MiddlewareChain, PdoDriver, Rt, RunInfo};
use PHPUnit\Framework\TestCase;
use function LiteDbModel\Runtime\transaction;
/** A middleware answers a statement that ends the transaction, and does not pass it on. */
final class MiddlewareEndsTransactionLiveTest extends TestCase
{
    use LiveDatabases;
    public static function cases(): array
    {
        $c = [];
        foreach (['sqlite', 'postgres', 'mysql'] as $d) { foreach (['COMMIT', 'ROLLBACK'] as $h) { $c["{$d} {$h}"] = [$d, $h]; } }
        return $c;
    }
    /** @dataProvider cases */
    public function testTheTransactionDoesNotOutliveTransaction(string $dialect, string $held): void
    {
        $db = self::connect($dialect);
        $t = self::table($db, 'mw', 'id INTEGER PRIMARY KEY');
        $seen = new \ArrayObject();
        $ctx = new ExecutionContext(new PdoDriver($db), new MiddlewareChain([static function (string $sql, array $params, callable $next) use ($seen, $held): mixed {
            $seen->append($sql);
            return $sql === $held ? new RunInfo(0, 0) : $next($sql, $params);
        }]));
        $insert = static fn (int $id): mixed => Rt::exec("INSERT INTO {$t} (id) VALUES (?)", [$id]);
        $run = static fn (): mixed => Leaves::withTransport($ctx, $dialect, static fn () => transaction($ctx, static function () use ($insert, $held): string {
            $insert(1);
            return $held === 'COMMIT' ? 'value' : throw new \DomainException('body');
        }, null, $dialect));
        $held === 'COMMIT' ? self::assertSame('value', $run()) : self::assertInstanceOf(\DomainException::class, self::errorOf($run));
        self::assertSame($held, $seen[count($seen) - 1]);
        self::on($db, $dialect, static fn () => self::tx($db, $dialect, static fn () => $insert(2)));
        $other = $dialect === 'sqlite' ? $db : self::connect($dialect);
        self::assertSame([2], array_map('intval', $other->query("SELECT id FROM {$t}")->fetchAll(\PDO::FETCH_COLUMN)));
    }
}
