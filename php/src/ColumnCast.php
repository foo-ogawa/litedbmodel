<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * The columns a statement's rows declare as a type their database has no value of (the TS `CastColumns`): MySQL and
 * SQLite store a BOOLEAN as `0` / `1`, SQLite a DECIMAL as an integer or a float. They are read as that type here, and
 * a passthrough column as text.
 *
 * @internal
 */
// @implements GEN-12, COL-8
final class ColumnCast
{
    /**
     * Read `$cast`'s columns of `$rows` as their declared type, in place.
     *
     * @param list<\stdClass> $rows
     */
    // @implements GEN-12, COL-8
    public static function apply(array $rows, object $cast): void
    {
        foreach (self::of($cast) as $column => $read) {
            foreach ($rows as $row) {
                if (isset($row->$column)) {
                    $row->$column = $read($row->$column);
                }
            }
        }
    }

    /**
     * {@see apply()} for rows that are lists of cells, `$names` the column of each.
     *
     * @param list<list<mixed>> $rows
     * @param list<int|string> $names
     * @return list<list<mixed>>
     */
    public static function cells(array $rows, array $names, object $cast): array
    {
        $at = array_flip($names);
        foreach (self::of($cast) as $column => $read) {
            $i = $at[$column] ?? null;
            if ($i === null) {
                continue;
            }
            foreach ($rows as &$row) {
                if ($row[$i] !== null) {
                    $row[$i] = $read($row[$i]);
                }
            }
            unset($row);
        }
        return $rows;
    }

    /**
     * What reads each of `$cast`'s columns. A passthrough column is text: its bytes the connection read as base64
     * already, a PostgreSQL boolean is `t` / `f`, a number its decimal text, and any other value the database's text.
     *
     * @return array<string, callable(mixed): mixed>
     */
    private static function of(object $cast): array
    {
        $number = static fn (mixed $v): mixed => is_int($v) || is_float($v) ? self::decimalText($v) : $v;
        return [
            ...array_fill_keys($cast->bool ?? [], static fn (mixed $v): mixed => $v === 0 || $v === 1 ? $v === 1 : $v),
            ...array_fill_keys($cast->text ?? [], $number),
            ...array_fill_keys($cast->passthrough ?? [], static fn (mixed $v): mixed => is_bool($v) ? ($v ? 't' : 'f') : $number($v)),
        ];
    }

    /** The shortest decimal text of a number, without an exponent. */
    // @implements GEN-12
    public static function decimalText(int|float $v): string
    {
        $text = is_float($v) ? strtolower(StaticBundle::floatText($v)) : (string) $v;
        if (preg_match('/^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/', $text, $m) !== 1) {
            return str_ends_with($text, '.0') ? substr($text, 0, -2) : $text;
        }
        $digits = rtrim($m[2] . $m[3], '0');
        $point = 1 + (int) $m[4]; // where the decimal point goes in $digits
        if ($point <= 0) {
            return $m[1] . '0.' . str_repeat('0', -$point) . $digits;
        }
        return $m[1] . (strlen($digits) <= $point ? str_pad($digits, $point, '0') : substr($digits, 0, $point) . '.' . substr($digits, $point));
    }
}
