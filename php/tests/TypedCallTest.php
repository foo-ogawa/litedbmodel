<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use PHPUnit\Framework\TestCase;

/** A generated method declares the types of its arguments and of the columns it gives: a `strict_types` caller cannot pass or set another. */
final class TypedCallTest extends TestCase
{
    // @verifies FR-023-02
    public function testACallWithAnotherTypeIsRefused_sqlite(): void
    {
        $this->assertRefused('sqlite');
    }

    // @verifies FR-023-02
    public function testACallWithAnotherTypeIsRefused_postgres(): void
    {
        $this->assertRefused('postgres');
    }

    // @verifies FR-023-02
    public function testACallWithAnotherTypeIsRefused_mysql(): void
    {
        $this->assertRefused('mysql');
    }

    // @verifies FR-019-01
    public function testANullInAColumnThatHoldsNoneIsRefused_sqlite(): void
    {
        $this->assertHoldsNoNull('sqlite');
    }

    // @verifies FR-019-01
    public function testANullInAColumnThatHoldsNoneIsRefused_postgres(): void
    {
        $this->assertHoldsNoNull('postgres');
    }

    // @verifies FR-019-01
    public function testANullInAColumnThatHoldsNoneIsRefused_mysql(): void
    {
        $this->assertHoldsNoNull('mysql');
    }

    /** PHP has no check before the run: the property refuses the null when it is set. */
    private function assertHoldsNoNull(string $dialect): void
    {
        require dirname(__DIR__) . "/conformance/behaviors_{$dialect}.php";
        $row = new ("Conformance\\{$dialect}\\ConfName")(1, 'Ada');
        $this->expectException(\TypeError::class);
        $this->expectExceptionMessageMatches('/^Cannot assign null to property .*::\$name of type string$/');
        $row->name = null;
    }

    private function assertRefused(string $dialect): void
    {
        $repo = require dirname(__DIR__) . "/conformance/behaviors_{$dialect}.php";
        $this->expectException(\TypeError::class);
        $repo::page('1', 0);
    }
}
