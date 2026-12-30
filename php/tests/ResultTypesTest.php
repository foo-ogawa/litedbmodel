<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/** The types of a row that was read: of what it relates to, of its key and of a computed column. */
final class ResultTypesTest extends TestCase
{
    /** @return array<string, array{string}> */
    public static function databases(): array
    {
        return ['sqlite' => ['sqlite'], 'postgres' => ['postgres'], 'mysql' => ['mysql']];
    }

    // @verifies FR-010-02
    #[DataProvider('databases')]
    public function testARelationAKeyAndAComputedColumnHaveAnOrdinaryType(string $db): void
    {
        // The modules of the databases declare one class each, and refuse one of another definition.
        require_once __DIR__ . "/../conformance/behaviors_{$db}.php";
        $namespace = "Conformance\\{$db}\\";
        // A list says what it is of beside its type, which is `array` in PHP.
        foreach ([['author', "?{$namespace}ConfUser", ''], ['tags', 'array', 'list<ConfTag>']] as [$name, $type, $of]) {
            $relation = new \ReflectionMethod($namespace . 'ConfPost', $name);
            self::assertSame($type, (string) $relation->getReturnType(), $name);
            self::assertSame($of, preg_match('/@return (\S+)/', (string) $relation->getDocComment(), $found) ? $found[1] : '', $name);
        }
        foreach ([
            [$namespace . 'ConfPost', 'id', 'int', ''],
            ['BehaviorContractsNative\\Conformance\\ConfPostPkeyResult', 'values', 'array', 'list<list<int>>'],
            [$namespace . 'ConfAuthorReport', 'total', 'int', ''],
            [$namespace . 'ConfAuthorReport', 'author', 'string', ''],
            [$namespace . 'ConfMessageBounds', 'first_at', '?int', ''],
        ] as [$row, $name, $type, $of]) {
            $property = new \ReflectionProperty($row, $name);
            self::assertSame($type, (string) $property->getType(), "{$row}.{$name}");
            self::assertSame($of, preg_match('/@var (\S+(?: \S+)*?) \*\//', (string) $property->getDocComment(), $found) ? $found[1] : '', "{$row}.{$name}");
        }
    }
}
