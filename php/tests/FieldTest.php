<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Field;
use PHPUnit\Framework\TestCase;

/** What the generated code relies on when it leaves out the call of a {@see Field} function (no database). */
final class FieldTest extends TestCase
{
    public function testAValueOfTheDeclaredTypeComesBackAsItIs(): void
    {
        $values = [
            'int' => [PHP_INT_MAX, PHP_INT_MIN, 0, -1],
            'float' => [1.1, 0.0, -0.0, INF, -INF, PHP_FLOAT_MIN, PHP_FLOAT_MAX],
            'string' => ['', '0', 'text', '日本語', "\0"],
            'bool' => [true, false],
        ];
        foreach (['int' => 'int', 'float' => 'float', 'pgFloat' => 'float', 'string' => 'string', 'numeric' => 'string', 'bool' => 'bool'] as $reader => $type) {
            foreach ([$reader => $values[$type], 'opt' . ucfirst($reader) => [...$values[$type], null]] as $function => $given) {
                foreach ($given as $value) {
                    $read = Field::$function($value, 'Row', 'field');
                    self::assertSame($value, $read, $function);
                    self::assertSame(var_export($value, true), var_export($read, true), "{$function}: the sign of a zero");
                }
            }
        }
    }
}
