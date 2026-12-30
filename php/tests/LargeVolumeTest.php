<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use PHPUnit\Framework\TestCase;

/** The large-volume test ({@see LargeVolumeTrait}) on SQLite. */
final class LargeVolumeTest extends TestCase
{
    use LargeVolumeTrait;

    // @verifies CRUD-1, SQL-2, REL-1, CRUD-5, CRUD-6, GEN-2
    public function testALargeNumberOfRowsAndOfValues(): void
    {
        self::checkLargeVolume('sqlite', new \PDO('sqlite::memory:'));
    }
}
