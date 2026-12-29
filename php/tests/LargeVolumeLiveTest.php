<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\LiveDb;
use PHPUnit\Framework\TestCase;

/** LIVE-DB (PG:5433, MySQL:3307): a large number of rows and of values ({@see LargeVolumeTrait}). */
final class LargeVolumeLiveTest extends TestCase
{
    use LargeVolumeTrait;

    protected function setUp(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB test skipped');
        }
    }

    // @verifies CRUD-1, SQL-2, REL-1, CRUD-5, CRUD-6, GEN-2
    public function testALargeNumberOfRowsAndOfValuesOnPg(): void
    {
        self::checkLargeVolume('postgres', LiveDb::postgres(
            getenv('TEST_DB_HOST') ?: 'localhost',
            (int) (getenv('TEST_DB_PORT') ?: '5433'),
            getenv('TEST_DB_USER') ?: 'testuser',
            getenv('TEST_DB_PASSWORD') ?: 'testpass',
            getenv('TEST_DB_NAME') ?: 'testdb',
        ));
    }

    // @verifies CRUD-1, SQL-2, REL-1, CRUD-5, CRUD-6, GEN-2
    public function testALargeNumberOfRowsAndOfValuesOnMysql(): void
    {
        self::checkLargeVolume('mysql', LiveDb::mysql(
            getenv('TEST_MYSQL_HOST') ?: '127.0.0.1',
            (int) (getenv('TEST_MYSQL_PORT') ?: '3307'),
            getenv('TEST_MYSQL_USER') ?: 'testuser',
            getenv('TEST_MYSQL_PASSWORD') ?: 'testpass',
            getenv('TEST_MYSQL_DB') ?: 'testdb',
        ));
    }
}
