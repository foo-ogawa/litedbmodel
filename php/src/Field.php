<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * Reads ONE field of a row as its declared type, for a generated module: a value the driver answered in the
 * declared type is returned as it is, one it answers in another form is converted, and any other fails with
 * the field's name. The `opt…` functions also accept NULL.
 *
 * The functions of a single value, but `flag`, give a value of the declared type back as it is (the `opt…` ones NULL too),
 * and do nothing else: the generated code relies on it, and calls them only for another value.
 *
 * The generated module picks the function from the dialect and the declared type:
 *
 *   | declared            | PostgreSQL           | MySQL    | SQLite    |
 *   |---------------------|----------------------|----------|-----------|
 *   | int                 | `int`                | `int`    | `int`     |
 *   | float               | `pgFloat`            | `float`  | `float`   |
 *   | bool                | `bool`               | `flag`   | `flag`    |
 *   | string              | `string`             | `string` | `string`  |
 *   | string (a decimal or JSON column) | `string` | `string` | `numeric` |
 *   | an array            | `stringList` …       |          |           |
 */
// @implements FR-204
final class Field
{
    public static function int(mixed $v, string $model, string $field): int
    {
        return \is_int($v) ? $v : self::integral($v) ?? throw self::failure($v, $model, $field, 'int');
    }

    public static function optInt(mixed $v, string $model, string $field): ?int
    {
        return $v === null || \is_int($v) ? $v : self::integral($v) ?? self::orAbsent($v, $model, $field, 'opt(int)');
    }

    public static function float(mixed $v, string $model, string $field): float
    {
        return \is_float($v) ? $v : (\is_int($v) ? (float) $v : throw self::failure($v, $model, $field, 'float'));
    }

    public static function optFloat(mixed $v, string $model, string $field): ?float
    {
        return $v === null || \is_float($v) ? $v : (\is_int($v) ? (float) $v : self::orAbsent($v, $model, $field, 'opt(float)'));
    }

    /** A PostgreSQL float: PDO_pgsql answers it as text before PHP 8.4. */
    public static function pgFloat(mixed $v, string $model, string $field): float
    {
        return \is_float($v) ? $v : self::pgNumber($v) ?? throw self::failure($v, $model, $field, 'float');
    }

    public static function optPgFloat(mixed $v, string $model, string $field): ?float
    {
        return $v === null || \is_float($v) ? $v : self::pgNumber($v) ?? self::orAbsent($v, $model, $field, 'opt(float)');
    }

    public static function string(mixed $v, string $model, string $field): string
    {
        return \is_string($v) ? $v : throw self::failure($v, $model, $field, 'string');
    }

    public static function optString(mixed $v, string $model, string $field): ?string
    {
        return $v === null || \is_string($v) ? $v : self::orAbsent($v, $model, $field, 'opt(string)');
    }

    /** A SQLite column that holds a number as a number though it is declared as text (a decimal, a JSON value). */
    public static function numeric(mixed $v, string $model, string $field): string
    {
        return \is_string($v) ? $v : self::numberText($v) ?? throw self::failure($v, $model, $field, 'string');
    }

    public static function optNumeric(mixed $v, string $model, string $field): ?string
    {
        return $v === null || \is_string($v) ? $v : self::numberText($v) ?? self::orAbsent($v, $model, $field, 'opt(string)');
    }

    public static function bool(mixed $v, string $model, string $field): bool
    {
        return \is_bool($v) ? $v : throw self::failure($v, $model, $field, 'bool');
    }

    public static function optBool(mixed $v, string $model, string $field): ?bool
    {
        return $v === null || \is_bool($v) ? $v : self::orAbsent($v, $model, $field, 'opt(bool)');
    }

    /** A MySQL or SQLite boolean, which the column holds as an integer: 0 is false, any other is true. */
    public static function flag(mixed $v, string $model, string $field): bool
    {
        return \is_int($v) ? $v !== 0 : (\is_bool($v) ? $v : throw self::failure($v, $model, $field, 'bool'));
    }

    public static function optFlag(mixed $v, string $model, string $field): ?bool
    {
        return \is_int($v) ? $v !== 0 : ($v === null || \is_bool($v) ? $v : self::orAbsent($v, $model, $field, 'opt(bool)'));
    }

    /**
     * A one-dimensional PostgreSQL array, which PDO answers as its `{…}` text. The elements of a `stringList` are text:
     * text, decimals, times, UUIDs, JSON. An element that is NULL is not one of the declared type.
     *
     * @return list<string>
     */
    public static function stringList(mixed $v, string $model, string $field): array
    {
        return self::elements($v, 'string', $model, $field) ?? throw self::failure($v, $model, $field, 'arr(string)');
    }

    /** @return list<string>|null */
    public static function optStringList(mixed $v, string $model, string $field): ?array
    {
        return $v === null ? null : self::elements($v, 'string', $model, $field) ?? self::orAbsent($v, $model, $field, 'opt(arr(string))');
    }

    /** @return list<int> */
    public static function intList(mixed $v, string $model, string $field): array
    {
        return self::elements($v, 'int', $model, $field) ?? throw self::failure($v, $model, $field, 'arr(int)');
    }

    /** @return list<int>|null */
    public static function optIntList(mixed $v, string $model, string $field): ?array
    {
        return $v === null ? null : self::elements($v, 'int', $model, $field) ?? self::orAbsent($v, $model, $field, 'opt(arr(int))');
    }

    /** @return list<float> */
    public static function floatList(mixed $v, string $model, string $field): array
    {
        return self::elements($v, 'float', $model, $field) ?? throw self::failure($v, $model, $field, 'arr(float)');
    }

    /** @return list<float>|null */
    public static function optFloatList(mixed $v, string $model, string $field): ?array
    {
        return $v === null ? null : self::elements($v, 'float', $model, $field) ?? self::orAbsent($v, $model, $field, 'opt(arr(float))');
    }

    /** @return list<bool> */
    public static function boolList(mixed $v, string $model, string $field): array
    {
        return self::elements($v, 'bool', $model, $field) ?? throw self::failure($v, $model, $field, 'arr(bool)');
    }

    /** @return list<bool>|null */
    public static function optBoolList(mixed $v, string $model, string $field): ?array
    {
        return $v === null ? null : self::elements($v, 'bool', $model, $field) ?? self::orAbsent($v, $model, $field, 'opt(arr(bool))');
    }

    /** A float that is an integer in the 64-bit range is that integer. */
    private static function integral(mixed $v): ?int
    {
        return \is_float($v) && $v === \floor($v) && $v >= -9223372036854775808.0 && $v < 9223372036854775808.0 ? (int) $v : null;
    }

    private static function pgNumber(mixed $v): ?float
    {
        return match (true) {
            \is_int($v), \is_numeric($v) => (float) $v,
            $v === 'NaN' => \NAN,
            $v === 'Infinity' => \INF,
            $v === '-Infinity' => -\INF,
            default => null,
        };
    }

    /** A number as JavaScript's `String()` writes it: `12.5`, `28`, `1e+21`, `1e-7`. */
    private static function numberText(mixed $v): ?string
    {
        if (\is_int($v)) {
            return (string) $v;
        }
        if (!\is_float($v)) {
            return null;
        }
        if ($v === 0.0) {
            return '0';
        }
        if (!\is_finite($v)) {
            return \is_nan($v) ? 'NaN' : ($v > 0 ? 'Infinity' : '-Infinity');
        }
        // The shortest digits that read back as $v, whatever the serialize_precision setting is.
        $text = \sprintf('%.*h', -1, \abs($v));
        [$mantissa, $exponent] = \explode('e', $text) + [1 => '0'];
        [$whole, $fraction] = \explode('.', $mantissa) + [1 => ''];
        $digits = \ltrim($whole . $fraction, '0');
        // $v = 0.$digits × 10^$point
        $point = \strlen($whole) + (int) $exponent - (\strlen($whole . $fraction) - \strlen($digits));
        $digits = \rtrim($digits, '0');
        $count = \strlen($digits);
        $sign = $v < 0 ? '-' : '';
        if ($point > 21 || $point < -5) {
            $power = $point - 1;
            return $sign . $digits[0] . ($count > 1 ? '.' . \substr($digits, 1) : '') . 'e' . ($power < 0 ? '-' : '+') . \abs($power);
        }
        return $sign . match (true) {
            $point <= 0 => '0.' . \str_repeat('0', -$point) . $digits,
            $point >= $count => \str_pad($digits, $point, '0'),
            default => \substr($digits, 0, $point) . '.' . \substr($digits, $point),
        };
    }

    /**
     * The elements of a `{…}` text, or null when it is not the text of a one-dimensional array.
     *
     * @return list<mixed>|null
     */
    private static function elements(mixed $v, string $element, string $model, string $field): ?array
    {
        if (!\is_string($v)) {
            return null;
        }
        // An array whose first index is not 1 starts with its bounds: [0:1]={…}
        $text = \str_starts_with($v, '[') ? \substr($v, (int) \strpos($v, '=') + 1) : $v;
        if (!\str_starts_with($text, '{') || \str_starts_with($text, '{{')) {
            return null;
        }
        if ($text === '{}') {
            return [];
        }
        if (\preg_match_all('/"((?:[^"\\\\]++|\\\\.)*+)"|[^,"{}]++/s', $text, $found, \PREG_SET_ORDER) === false) {
            return null;
        }
        $out = [];
        foreach ($found as $one) {
            // A quoted element is text whatever it spells; an unquoted NULL is a null.
            $item = isset($one[1]) ? \preg_replace('/\\\\(.)/s', '$1', $one[1]) : ($one[0] === 'NULL' ? null : $one[0]);
            $out[] = match ($element) {
                'string' => $item,
                'int' => (string) (int) $item === $item ? (int) $item : null,
                'float' => self::pgNumber($item),
                'bool' => match ($item) {
                    't' => true,
                    'f' => false,
                    default => null,
                },
            } ?? throw self::failure($item, $model, $field, $element);
        }
        return $out;
    }

    /** What a nullable column reads as when it is of no declared type: NULL when the row does not have it, else a failure. */
    private static function orAbsent(mixed $v, string $model, string $field, string $expected): mixed
    {
        return $v === AbsentColumn::Value ? null : throw self::failure($v, $model, $field, $expected);
    }

    private static function failure(mixed $v, string $model, string $field, string $expected): \Throwable
    {
        if ($v === AbsentColumn::Value) {
            return new \BehaviorContractsNative\BehaviorError(
                'MISSING_PROP',
                "node '{$model}': {$field}: required field is absent",
                ['kind' => 'missingField', 'model' => $model, 'field' => $field, 'expectedType' => $expected],
            );
        }
        $wire = match (true) {
            $v === null => 'null',
            \is_bool($v) => 'bool',
            \is_int($v) => 'int',
            \is_float($v) => 'float',
            \is_string($v) => 'string',
            \is_array($v) => 'arr',
            default => 'obj',
        };
        $raw = \is_string($v) ? $v : (string) \json_encode($v, \JSON_UNESCAPED_UNICODE | \JSON_UNESCAPED_SLASHES | \JSON_PRESERVE_ZERO_FRACTION | \JSON_PARTIAL_OUTPUT_ON_ERROR);
        return new \BehaviorContractsNative\BehaviorError(
            'TYPE_MISMATCH',
            "node '{$model}': {$field}: expected {$expected}, got {$wire}",
            ['kind' => 'typeMismatch', 'model' => $model, 'field' => $field, 'expectedType' => $expected, 'actualWireType' => $wire, 'rawValue' => $raw],
        );
    }
}
