<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\SqlFailure;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\rawExecute;
use function LiteDbModel\Runtime\rawQuery;
use function LiteDbModel\Runtime\transaction;

/**
 * Error-mapping tests (WS7d, #33): the PHP port of src/scp/errors.ts. The frozen vector corpus's
 * commit + gate-short-circuit paths never hit a driver error, so the mapping is proven directly:
 * a real PDO constraint violation maps to the SAME kind/policy the TS reference assigns.
 */
final class SqlFailureTest extends TestCase
{
    // @verifies TX-14
    public function testUniqueConstraintMapsToConstraintViolationFail(): void
    {
        $db = new \PDO('sqlite::memory:');
        $db->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $db->exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
        $db->exec('INSERT INTO t (id) VALUES (1)');
        try {
            $db->exec('INSERT INTO t (id) VALUES (1)'); // duplicate PK
            $this->fail('expected a PDOException');
        } catch (\PDOException $e) {
            $f = SqlFailure::fromPdo($e);
            $this->assertSame(SqlFailure::KIND_CONSTRAINT, $f->kind);
            $this->assertSame('fail', $f->policy);
            $this->assertStringContainsString('SQLITE_CONSTRAINT', $f->getMessage());
        }
    }

    // @verifies TX-14
    public function testForeignKeyViolationMapsToFkKind(): void
    {
        $db = new \PDO('sqlite::memory:');
        $db->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $db->exec('PRAGMA foreign_keys = ON');
        $db->exec('CREATE TABLE u (id INTEGER PRIMARY KEY)');
        $db->exec('CREATE TABLE p (id INTEGER PRIMARY KEY, uid INTEGER REFERENCES u(id))');
        try {
            $db->exec('INSERT INTO p (id, uid) VALUES (1, 999)'); // no such parent
            $this->fail('expected a PDOException');
        } catch (\PDOException $e) {
            $f = SqlFailure::fromPdo($e);
            $this->assertSame(SqlFailure::KIND_FOREIGN_KEY, $f->kind);
            $this->assertSame('SQLITE_CONSTRAINT_FOREIGNKEY', $f->sqliteCode);
        }
    }

    /** A statement that failed runs again with other values, outside a transaction and in one. */
    // @verifies SQL-4
    public function testAStatementThatFailedRunsAgain(): void
    {
        foreach ([\PDO::ERRMODE_EXCEPTION, \PDO::ERRMODE_SILENT] as $mode) {
            $db = new \PDO('sqlite::memory:', options: [\PDO::ATTR_ERRMODE => $mode]);
            $db->exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
            $ctx = Context::forPdo($db);
            $twice = function (string $sql, int $id) use ($ctx): void {
                rawExecute($ctx, $sql, [$id], true);
                try {
                    rawExecute($ctx, $sql, [$id], true);
                    $this->fail('expected a duplicate key: ' . $sql);
                } catch (\PDOException $e) {
                    $this->assertSame(SqlFailure::KIND_CONSTRAINT, SqlFailure::fromPdo($e)->kind);
                }
                rawExecute($ctx, $sql, [$id + 1], true);
            };
            $twice('INSERT INTO t (id) VALUES (?)', 1);
            $twice('INSERT INTO t (id) VALUES (?) RETURNING id', 11);
            transaction($ctx, static function () use ($twice): void {
                $twice('INSERT INTO t (id) VALUES (?)', 21);
                $twice('INSERT INTO t (id) VALUES (?) RETURNING id', 31);
            }, null, 'sqlite');
            $ids = array_column(rawQuery($ctx, 'SELECT id FROM t ORDER BY id'), 'id');
            $this->assertEquals([1, 2, 11, 12, 21, 22, 31, 32], $ids);
        }
    }

    // @verifies TX-14
    public function testBusyMapsToRetryable(): void
    {
        // Direct code mapping (the boundary re-map path from a wrapped OP_FAILED message).
        $f = SqlFailure::fromCode('SQLITE_BUSY', 'database is locked');
        $this->assertSame(SqlFailure::KIND_RETRYABLE, $f->kind);
        $this->assertSame('retry', $f->policy);
    }

    // @verifies TX-14
    public function testUnknownCodeMapsToDriverErrorFail(): void
    {
        $f = SqlFailure::fromCode('SQLITE_IOERR', 'disk I/O error');
        $this->assertSame(SqlFailure::KIND_DRIVER, $f->kind);
        $this->assertSame('fail', $f->policy);
    }

    // @verifies TX-14
    public function testPostgresAndMysqlFailuresMapByTheirNumber(): void
    {
        // The errorInfo pdo_pgsql / pdo_mysql give a duplicate key, a missing parent, a deadlock and a missing table.
        $cases = [
            [['23505', 7, 'ERROR:  duplicate key value violates unique constraint "t_pkey"'], SqlFailure::KIND_CONSTRAINT, 'fail'],
            [['23503', 7, 'ERROR:  insert or update on table "p" violates foreign key constraint'], SqlFailure::KIND_FOREIGN_KEY, 'fail'],
            [['40P01', 7, 'ERROR:  deadlock detected'], SqlFailure::KIND_RETRYABLE, 'retry'],
            [['42P01', 7, 'ERROR:  relation "nope" does not exist'], SqlFailure::KIND_DRIVER, 'fail'],
            [['23000', 1062, "Duplicate entry '1' for key 't.PRIMARY'"], SqlFailure::KIND_CONSTRAINT, 'fail'],
            [['23000', 1452, 'Cannot add or update a child row'], SqlFailure::KIND_FOREIGN_KEY, 'fail'],
            [['40001', 1213, 'Deadlock found when trying to get lock'], SqlFailure::KIND_RETRYABLE, 'retry'],
            [['42S02', 1146, "Table 'testdb.nope' doesn't exist"], SqlFailure::KIND_DRIVER, 'fail'],
        ];
        foreach ($cases as [$info, $kind, $policy]) {
            $e = new \PDOException("SQLSTATE[{$info[0]}]: {$info[1]} {$info[2]}");
            $e->errorInfo = $info;
            $f = SqlFailure::fromPdo($e);
            $this->assertSame([$kind, $policy, null], [$f->kind, $f->policy, $f->sqliteCode], $info[2]);
            $this->assertSame($e->getMessage(), $f->getMessage(), 'the message is the driver\'s');
        }
    }
}
