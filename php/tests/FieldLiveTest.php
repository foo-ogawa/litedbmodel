<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\AbsentColumn;
use LiteDbModel\Runtime\Field;
use LiteDbModel\Runtime\Rt;
use PHPUnit\Framework\TestCase;

/** What each field function reads from the value the database answers. */
final class FieldLiveTest extends TestCase
{
    use LiveDatabases;

    protected function setUp(): void
    {
        self::defineBehaviorError();
    }

    /** The values of one row of `$select`. @return list<mixed> */
    private static function values(\PDO $db, string $dialect, string $select): array
    {
        return self::on($db, $dialect, static fn (): array => Rt::query($select, [], []))[0];
    }

    /** @dataProvider dialects */
    public function testABooleanColumn(string $dialect): void
    {
        $db = self::connect($dialect);
        $t = self::table($db, 'bool', 'a BOOLEAN, b BOOLEAN, c BOOLEAN');
        $db->exec("INSERT INTO {$t} VALUES (TRUE, FALSE, NULL)");
        [$a, $b, $c] = self::values($db, $dialect, "SELECT a, b, c FROM {$t}");
        $read = $dialect === 'postgres' ? 'bool' : 'flag';
        $opt = 'opt' . ucfirst($read);
        self::assertSame([true, false], [Field::$read($a, 'M', 'a'), Field::$read($b, 'M', 'b')]);
        self::assertSame([true, false, null], [Field::$opt($a, 'M', 'a'), Field::$opt($b, 'M', 'b'), Field::$opt($c, 'M', 'c')]);
        self::assertFailure(static fn () => Field::$read($c, 'M', 'c'), 'TYPE_MISMATCH', 'c', 'bool', 'null', 'null');
        self::assertFailure(static fn () => Field::$opt('yes', 'M', 'c'), 'TYPE_MISMATCH', 'c', 'opt(bool)', 'string', 'yes');
    }

    public function testAMysqlBooleanIsTrueForAnyValueButZero(): void
    {
        $db = self::connect('mysql');
        self::assertSame([true, true], array_map(static fn (mixed $v): bool => Field::flag($v, 'M', 'a'), self::values($db, 'mysql', 'SELECT 2 AS a, -1 AS b')));
    }

    public function testAnUnsignedBigintBelowTheSignedRangeIsAnInteger(): void
    {
        $db = self::connect('mysql');
        $t = self::table($db, 'unsigned', 'a BIGINT UNSIGNED, b BIGINT UNSIGNED, c BIGINT UNSIGNED');
        $db->exec("INSERT INTO {$t} VALUES (1, 9223372036854775807, 9223372036854775808)");
        [$a, $b, $c] = self::values($db, 'mysql', "SELECT a, b, c FROM {$t}");
        self::assertSame([1, PHP_INT_MAX], [Field::int($a, 'M', 'a'), Field::optInt($b, 'M', 'b')]);
        self::assertFailure(static fn () => Field::int($c, 'M', 'c'), 'TYPE_MISMATCH', 'c', 'int', 'string', '9223372036854775808');
    }

    public function testATimeIsTheServersText(): void
    {
        self::assertSame(
            ['08:05:00', '-01:00:00', '100:05:00'],
            array_map(static fn (mixed $v): string => Field::string($v, 'M', 'a'), self::values(self::connect('mysql'), 'mysql', "SELECT CAST('08:05:00' AS TIME) AS a, CAST('-01:00:00' AS TIME) AS b, CAST('100:05:00' AS TIME) AS c")),
        );
        self::assertSame(
            ['08:05:00.25', '08:05:00+09'],
            array_map(static fn (mixed $v): string => Field::string($v, 'M', 'a'), self::values(self::connect('postgres'), 'postgres', "SELECT TIME '08:05:00.25' AS a, TIMETZ '08:05:00+09' AS b")),
        );
    }

    /** SQLite keeps a decimal as a number; it is read as the text JavaScript's String() gives it. */
    public function testASqliteDecimalIsText(): void
    {
        $db = self::connect('sqlite');
        $t = self::table($db, 'decimal', 'n NUMERIC(20,2), j JSON');
        $texts = [
            '12.50' => '12.5', '28.00' => '28', '500' => '500', '-3.25' => '-3.25', '0' => '0', '-0.0' => '0', '0.1' => '0.1',
            '1e20' => '100000000000000000000', '1e21' => '1e+21', '1.5e22' => '1.5e+22', '-1.25e300' => '-1.25e+300',
            '0.000001' => '0.000001', '0.0000001' => '1e-7', '0.00000125' => '0.00000125', '1.5e-10' => '1.5e-10', '5e-324' => '5e-324',
            '123456789012345680' => '123456789012345680', '9007199254740993' => '9007199254740993', '0.30000000000000004' => '0.30000000000000004',
            '123456789.123' => '123456789.123', '1.7976931348623157e308' => '1.7976931348623157e+308',
        ];
        $before = ini_set('serialize_precision', '5');
        $locale = setlocale(LC_NUMERIC, '0');
        setlocale(LC_NUMERIC, 'de_DE.UTF-8', 'fr_FR.UTF-8');
        try {
            foreach ($texts as $written => $text) {
                $db->exec("DELETE FROM {$t}");
                $db->exec("INSERT INTO {$t} (n) VALUES ({$written})");
                [$n] = self::values($db, 'sqlite', "SELECT n FROM {$t}");
                self::assertSame((string) $text, Field::numeric($n, 'M', 'n'), "{$written}");
                self::assertSame((string) $text, Field::optNumeric($n, 'M', 'n'), "{$written}");
            }
        } finally {
            ini_set('serialize_precision', (string) $before);
            setlocale(LC_NUMERIC, (string) $locale);
        }
        self::assertSame(['Infinity', '-Infinity', 'NaN', '0'], array_map(static fn (float $v): string => Field::numeric($v, 'M', 'n'), [INF, -INF, NAN, -0.0]));
        // A JSON column that holds only a number, and one that holds an object.
        $db->exec("DELETE FROM {$t}");
        $db->exec("INSERT INTO {$t} (j, n) VALUES (5, NULL), ('{\"a\":1}', NULL)");
        self::assertSame(['5', '{"a":1}'], array_map(static fn (array $r): string => Field::numeric($r[0], 'M', 'j'), self::on($db, 'sqlite', static fn (): array => Rt::query("SELECT j FROM {$t}", [], ['j']))));
        self::assertNull(Field::optNumeric(null, 'M', 'n'));
        self::assertFailure(static fn () => Field::numeric(null, 'M', 'n'), 'TYPE_MISMATCH', 'n', 'string', 'null', 'null');
    }

    public function testAPostgresDecimalIsTheServersText(): void
    {
        self::assertSame(['12.50'], array_map(static fn (mixed $v): string => Field::string($v, 'M', 'a'), self::values(self::connect('postgres'), 'postgres', 'SELECT 12.50::numeric(6,2) AS a')));
    }

    /** PDO_pgsql answers a float as its text before PHP 8.4. ATTR_STRINGIFY_FETCHES answers text on every version. */
    public function testAPostgresFloatIsAFloatInEitherForm(): void
    {
        $finite = ['1.1::float4' => 1.1, "'-2.5'::float8" => -2.5, '1e300::float8' => 1e300, '1e-7::float8' => 1e-7, '3::float8' => 3.0];
        $other = ["'Infinity'::float4" => INF, "'-Infinity'::float8" => -INF, "'NaN'::float8" => NAN];
        $asText = self::connect('postgres');
        $asText->setAttribute(\PDO::ATTR_STRINGIFY_FETCHES, true);
        $db = self::connect('postgres');
        foreach ($finite + $other as $sql => $want) {
            $forms = [self::values($db, 'postgres', "SELECT {$sql} AS a"), self::values($db, 'postgres', "SELECT {$sql}::text AS a")];
            if (is_finite($want)) {
                $forms[] = self::values($asText, 'postgres', "SELECT {$sql} AS a");
                self::assertIsString($forms[2][0]);
            }
            foreach ($forms as [$v]) {
                self::assertSame(var_export($want, true), var_export(Field::pgFloat($v, 'M', 'a'), true), $sql);
                self::assertSame(var_export($want, true), var_export(Field::optPgFloat($v, 'M', 'a'), true), $sql);
            }
        }
        self::assertNull(Field::optPgFloat(null, 'M', 'a'));
        self::assertFailure(static fn () => Field::pgFloat('abc', 'M', 'a'), 'TYPE_MISMATCH', 'a', 'float', 'string', 'abc');
    }

    /** @dataProvider dialects */
    public function testAFloatColumn(string $dialect): void
    {
        $db = self::connect($dialect);
        $t = self::table($db, 'float', 'a DOUBLE PRECISION, b DOUBLE PRECISION, c DOUBLE PRECISION');
        $db->exec("INSERT INTO {$t} VALUES (1.25, 3, NULL)");
        [$a, $b, $c] = self::values($db, $dialect, "SELECT a, b, c FROM {$t}");
        [$read, $opt] = $dialect === 'postgres' ? ['pgFloat', 'optPgFloat'] : ['float', 'optFloat'];
        self::assertSame([1.25, 3.0, null], [Field::$read($a, 'M', 'a'), Field::$opt($b, 'M', 'b'), Field::$opt($c, 'M', 'c')]);
        self::assertFailure(static fn () => Field::float('1.5', 'M', 'a'), 'TYPE_MISMATCH', 'a', 'float', 'string', '1.5');
    }

    public function testAPostgresArray(): void
    {
        $db = self::connect('postgres');
        $arrays = [
            'int' => ["'{1,-2,9223372036854775807}'::int8[]" => [1, -2, PHP_INT_MAX], "'{}'::int4[]" => [], "'[0:1]={7,8}'::int2[]" => [7, 8]],
            'bool' => ["'{t,f}'::bool[]" => [true, false]],
            'float' => ["'{1.5,2,Infinity}'::float8[]" => [1.5, 2.0, INF]],
            'string' => [
                "ARRAY['a', 'b c', '', 'NULL', 'x,y', 'q\"q', E'b\\\\s', '{z}', E'two\\nlines', 'あ']::text[]" => ['a', 'b c', '', 'NULL', 'x,y', 'q"q', 'b\\s', '{z}', "two\nlines", 'あ'],
                "'{12.50,3}'::numeric[]" => ['12.50', '3'],
                "ARRAY['2026-06-01 13:30:00']::timestamp[]" => ['2026-06-01 13:30:00'],
                "ARRAY['3f1c2f0e-0000-4000-8000-000000000001']::uuid[]" => ['3f1c2f0e-0000-4000-8000-000000000001'],
                "ARRAY['{\"a\": [1, 2]}']::jsonb[]" => ['{"a": [1, 2]}'],
            ],
        ];
        foreach ($arrays as $element => $cases) {
            foreach ($cases as $sql => $want) {
                [$v] = self::values($db, 'postgres', "SELECT {$sql} AS v");
                self::assertSame($want, Field::{"{$element}List"}($v, 'M', 'v'), $sql);
                self::assertSame($want, Field::{'opt' . ucfirst($element) . 'List'}($v, 'M', 'v'), $sql);
            }
        }
        self::assertSame([null, null, null, null], [Field::optStringList(null, 'M', 'v'), Field::optIntList(null, 'M', 'v'), Field::optFloatList(null, 'M', 'v'), Field::optBoolList(null, 'M', 'v')]);
        self::assertSame([str_repeat('x', 200000), 'y'], Field::stringList('{"' . str_repeat('x', 200000) . '",y}', 'M', 'v'));

        [$null] = self::values($db, 'postgres', "SELECT ARRAY['a', NULL]::text[] AS v");
        self::assertFailure(static fn () => Field::stringList($null, 'M', 'v'), 'TYPE_MISMATCH', 'v', 'arr(string)', 'string', '{a,NULL}');
        [$nested] = self::values($db, 'postgres', "SELECT '{{1,2},{3,4}}'::int4[] AS v");
        self::assertFailure(static fn () => Field::intList($nested, 'M', 'v'), 'TYPE_MISMATCH', 'v', 'arr(int)', 'string', '{{1,2},{3,4}}');
        self::assertFailure(static fn () => Field::optIntList(5, 'M', 'v'), 'TYPE_MISMATCH', 'v', 'opt(arr(int))', 'int', '5');
        self::assertFailure(static fn () => Field::intList('{1,a}', 'M', 'v'), 'TYPE_MISMATCH', 'v', 'arr(int)', 'string', '{1,a}');
        self::assertFailure(static fn () => Field::optBoolList('{1,2}', 'M', 'v'), 'TYPE_MISMATCH', 'v', 'opt(arr(bool))', 'string', '{1,2}');
    }

    /** The array columns of a table: values, no elements, no array, and an element that is NULL. */
    public function testPostgresArrayColumns(): void
    {
        $db = self::connect('postgres');
        $uuid = '3f1c2f0e-0000-4000-8000-000000000001';
        $columns = [
            'TEXT' => ['string', "{a,\"b,c\",\"\",\"NULL\",\"q\\\"\\\\q\",あ}", ['a', 'b,c', '', 'NULL', 'q"\\q', 'あ']],
            'INT' => ['int', '{1,-2147483648}', [1, -2147483648]],
            'BIGINT' => ['int', '{9223372036854775807,-9223372036854775808}', [PHP_INT_MAX, PHP_INT_MIN]],
            'NUMERIC' => ['string', '{500.00,1.5,NaN}', ['500.00', '1.5', 'NaN']],
            'DOUBLE PRECISION' => ['float', '{1.1,2,-Infinity}', [1.1, 2.0, -INF]],
            'BOOLEAN' => ['bool', '{t,f}', [true, false]],
            'TIMESTAMP' => ['string', '{"2026-06-01 04:30:00.5",infinity}', ['2026-06-01 04:30:00.5', 'infinity']],
            'UUID' => ['string', "{{$uuid}}", [$uuid]],
        ];
        foreach ($columns as $type => [$element, $literal, $want]) {
            $t = self::table($db, 'arrays', "id INT, v {$type}[]");
            $db->prepare("INSERT INTO {$t} VALUES (1, ?), (2, '{}'), (3, NULL), (4, ARRAY[NULL]::{$type}[])")->execute([$literal]);
            [$full, $empty, $none, $null] = array_column(self::on($db, 'postgres', static fn (): array => Rt::query("SELECT v FROM {$t} ORDER BY id", [], ['v'])), 0);
            [$list, $opt] = ["{$element}List", 'opt' . ucfirst($element) . 'List'];
            self::assertSame([$want, []], [Field::$list($full, 'M', 'v'), Field::$list($empty, 'M', 'v')], $type);
            self::assertSame([$want, [], null], [Field::$opt($full, 'M', 'v'), Field::$opt($empty, 'M', 'v'), Field::$opt($none, 'M', 'v')], $type);
            self::assertFailure(static fn () => Field::$list($none, 'M', 'v'), 'TYPE_MISMATCH', 'v', "arr({$element})", 'null', 'null');
            self::assertFailure(static fn () => Field::$opt($null, 'M', 'v'), 'TYPE_MISMATCH', 'v', "opt(arr({$element}))", 'string', '{NULL}');
        }
        self::assertSame('MISSING_PROP', self::errorOf(static fn () => Field::stringList(AbsentColumn::Value, 'M', 'v'))->failureCode);
    }

    // @verifies FR-404
    public function testOtherFieldsFailWithTheirNames(): void
    {
        self::assertSame([3, 3], [Field::int(3.0, 'M', 'a'), Field::optInt(3.0, 'M', 'a')]);
        self::assertSame([null, null], [Field::optInt(null, 'M', 'a'), Field::optString(null, 'M', 'a')]);
        self::assertFailure(static fn () => Field::int(1.5, 'M', 'a'), 'TYPE_MISMATCH', 'a', 'int', 'float', '1.5');
        self::assertFailure(static fn () => Field::int(1e19, 'M', 'a'), 'TYPE_MISMATCH', 'a', 'int', 'float', '1.0e+19');
        self::assertFailure(static fn () => Field::string(1, 'M', 'a'), 'TYPE_MISMATCH', 'a', 'string', 'int', '1');
        self::assertFailure(static fn () => Field::optString(true, 'M', 'a'), 'TYPE_MISMATCH', 'a', 'opt(string)', 'bool', 'true');

        $e = self::errorOf(static fn () => Field::string(AbsentColumn::Value, 'M', 'a'));
        self::assertSame(['MISSING_PROP', "node 'M': a: required field is absent"], [$e->failureCode, $e->getMessage()]);
        self::assertSame(['kind' => 'missingField', 'model' => 'M', 'field' => 'a', 'expectedType' => 'string'], $e->detail);
    }

    /** A middleware may answer rows without a column. */
    public function testANullableColumnTheRowDoesNotHaveIsNull(): void
    {
        foreach (get_class_methods(Field::class) as $function) {
            $read = static fn (): mixed => Field::$function(AbsentColumn::Value, 'M', 'a');
            if (str_starts_with($function, 'opt')) {
                self::assertNull($read(), $function);
            } else {
                self::assertSame('MISSING_PROP', self::errorOf($read)->failureCode, $function);
            }
        }
    }

    public function testAnArrayPcreGivesUpOnIsAFailure(): void
    {
        $limit = ini_set('pcre.backtrack_limit', '100');
        try {
            foreach (['stringList' => 'arr(string)', 'optStringList' => 'opt(arr(string))'] as $function => $expected) {
                $text = '{"' . str_repeat('a\\"', 1000) . '"}';
                self::assertFailure(static fn () => Field::$function($text, 'M', 'a'), 'TYPE_MISMATCH', 'a', $expected, 'string', $text);
            }
        } finally {
            ini_set('pcre.backtrack_limit', $limit);
        }
    }

    private static function assertFailure(callable $fn, string $code, string $field, string $expected, string $wire, string $raw): void
    {
        $e = self::errorOf($fn);
        self::assertInstanceOf(\BehaviorContractsNative\BehaviorError::class, $e);
        self::assertSame([$code, "node 'M': {$field}: expected {$expected}, got {$wire}"], [$e->failureCode, $e->getMessage()]);
        self::assertSame(['kind' => 'typeMismatch', 'model' => 'M', 'field' => $field, 'expectedType' => $expected, 'actualWireType' => $wire, 'rawValue' => $raw], $e->detail);
    }
}
