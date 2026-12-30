<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\StaticBundle;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/** A value that is not of its type fails with the type expected and the one received, and with the column where it is known. */
final class ConversionFailuresTest extends TestCase
{
    /** @return array<string, array{callable(string): mixed, string}> */
    public static function conversions(): array
    {
        return [
            'a time' => [static fn (string $v): string => Leaves::dateText($v, 'utcDate'), 'expected ISO 8601 text, got a string of another form'],
            'an array' => [static fn (string $v): array => StaticBundle::pgArrayValue('{"' . $v, 'text', 'tags'), "column 'tags': expected text array, got a string of another form"],
        ];
    }

    /** @param callable(string): mixed $convert */
    // @verifies SEC-4
    #[DataProvider('conversions')]
    public function testTheFailureNamesTheType(callable $convert, string $message): void
    {
        try {
            $convert('MARK-7391');
        } catch (\Exception $e) {
            self::assertStringContainsString($message, $e->getMessage());
            self::assertStringNotContainsString('MARK', $e->getMessage());
            self::assertNull($e->getPrevious());
            return;
        }
        self::fail('it did not fail');
    }
}
