<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\ConnectionScope;
use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\Middleware;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\ResponseInterface;
use Psr\Http\Message\ServerRequestInterface;
use Slim\Factory\AppFactory;
use Slim\Psr7\Factory\ServerRequestFactory;

/** Stands for a generated module: its entries call the leaf transport. */
final class SlimRepo
{
    public static function count(): int
    {
        return (int) Leaves::executeSQL(...['sql' => 'SELECT count(*) AS n FROM t', 'params' => []])[0]->n;
    }

    public static function add(string $v): void
    {
        Leaves::writeSQL(...[
            'sql' => 'INSERT INTO t VALUES (?)',
            'params' => [$v],
            'opts' => null,
        ]);
    }
}

/**
 * A Slim application written as the README's first example: DBModel::setConfig at startup, a generated
 * function and DBModel::transaction in the handler. The cli SAPI serves one request after another, so each
 * request runs in a scope of its own ({@see Middleware::run()}), as a worker does.
 */
final class SlimRequestTest extends TestCase
{
    // @verifies FR-006-01, REQ-2, FR-005-01
    public function testARequestRunsItsReadAndTransactionOnOneConnection_sqlite(): void
    {
        $file = tempnam(sys_get_temp_dir(), 'lm');
        $pdo = new \PDO("sqlite:$file");
        $pdo->exec('CREATE TABLE t (v TEXT)');
        DBModel::setConfig(['driver' => 'sqlite', 'database' => $file]);

        $held = new \ReflectionProperty(ConnectionScope::class, 'held');
        $connections = [];

        $app = AppFactory::create();
        $app->get('/items', static function (ServerRequestInterface $req, ResponseInterface $res) use ($held, &$connections): ResponseInterface {
            $n = SlimRepo::count();
            DBModel::transaction(static function (): void {
                SlimRepo::add('x');
            });
            $res->getBody()->write($n . ',' . SlimRepo::count());
            $connections[] = count($held->getValue(ConnectionScope::current()));
            return $res;
        });

        $factory = new ServerRequestFactory();
        $handle = static fn (): string => (string) Middleware::run(static fn () => $app->handle($factory->createServerRequest('GET', '/items')))->getBody();
        $this->assertSame('0,1', $handle());
        $this->assertSame('1,2', $handle());

        // The read, the transaction and the read of each request ran on the one connection its scope holds.
        $this->assertSame([1, 1], $connections);
    }

    // @verifies CONF-1
    public function testSqlBeforeSetConfigFailsWithTheLineToWrite(): void
    {
        $this->expectException(\LogicException::class);
        $this->expectExceptionMessage('DBModel::setConfig');
        $configured = new \ReflectionProperty(DBModel::class, 'ctx');
        $configured->setValue(null, null);
        SlimRepo::count();
    }
}
