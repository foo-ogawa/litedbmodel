<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\StaticBundle;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/** The lists of a statement of the generated code on MySQL ({@see StaticBundle::laidOut()}). */
final class ValueListsTest extends TestCase
{
    /** @return list<array{string, list<mixed>, string, list<mixed>}> */
    public static function statements(): array
    {
        return [
            ['SELECT 1 WHERE a IN (?)', [[1]], 'SELECT 1 WHERE a IN (?)', [[1]]],
            ['/*v*/a = ? AND b IN (/*[*/?/*]*/) AND c = ?', [1, [2, 3], 4], 'a = ? AND b IN (?, ?) AND c = ?', [1, 2, 3, 4]],
            ['/*v*/(a, b) IN (/*[*/(?, ?)/*]*/)', [[1, 2], ['x', 'y']], '(a, b) IN ((?, ?), (?, ?))', [1, 'x', 2, 'y']],
            ['/*v*/a NOT IN (/*[*/?/*]*/)', [[]], 'a NOT IN (?)', [null]],
            ['/*v*/(a, b) IN (/*[*/(?, ?)/*]*/) AND c = ?', [null, null, 5], '(a, b) IN ((?, ?)) AND c = ?', [null, null, 5]],
            ["/*v*/a = '?' /* ? */ AND b IN (/*[*/?/*]*/)", [[1, 2]], "a = '?' /* ? */ AND b IN (?, ?)", [1, 2]],
            ['/*v*/a IN (/*[*/CAST(? AS DECIMAL(65,s))/*]*/) AND b = ?', [['1.5', null, '1e-30'], 'z'], 'a IN (CAST(? AS DECIMAL(65,30)), CAST(? AS DECIMAL(65,30)), CAST(? AS DECIMAL(65,30))) AND b = ?', ['1.5', null, '1e-30', 'z']],
            ['/*v*/a IN (/*[*/CAST(? AS DECIMAL(65,s))/*]*/) AND b = ?', [['9999999999999999999999999999999999999999', '9999999999999999999999999999999999999999.25'], 'z'], 'a IN (CAST(? AS DECIMAL(65,0)), CAST(? AS DECIMAL(65,2))) AND b = ?', ['9999999999999999999999999999999999999999', '9999999999999999999999999999999999999999.25', 'z']],
            ['/*v*/a IN (/*[*/CAST(? AS DECIMAL(65,s))/*]*/) AND b = ?', [['999999999999999999999999999999999999999999999999999999999999999999', '1e-31', str_repeat('9', 5000), '1e999999999999999999999999999999'], 'z'], 'a IN (0.0000000000000000000000000000001, 0.0000000000000000000000000000001, 0.0000000000000000000000000000001, 0.0000000000000000000000000000001) AND b = ?', ['z']],
            ['/*v*/a IN (/*[*/CAST(? AS DECIMAL(65,s))/*]*/) AND b = ?', [['1\') OR (\'1\'=\'1', '0) OR (1=1', '１２', '', 'abc', '1 2', '1e', '-', str_repeat('x', 5000)], 'z'], 'a IN (NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) AND b = ?', ['z']],
            ['/*v*/a = ? AND k IN (/*[*/?/*]*/) AND b = ?', [1, ['10:11:12', null, 'x'], 'z'], 'a = ? AND k IN (SELECT JSON_UNQUOTE(v) FROM JSON_TABLE(JSON_ARRAY(?, ?, ?), \'$[*]\' COLUMNS(v JSON PATH \'$\')) _lm_times) AND b = ?', [1, '10:11:12', null, 'x', 'z']],
            ['/*v*/k IN (/*[*/?/*]*/)', [['-100:00:00']], 'k IN (?)', ['-100:00:00']],
            ['/*v*/k IN (/*[*/?/*]*/)', [['2026-01-02 10:11:12', 'a:1', ':1', '1:']], 'k IN (?, ?, ?, ?)', ['2026-01-02 10:11:12', 'a:1', ':1', '1:']],
            ['/*v*/(k IN (/*[*/?/*0*//*]*/) OR /*[*//*1*/?/*]*/) AND b = ?', [['a', null, 'b'], ['a', null, 'b'], 'z'], '(k IN (?, ?) OR NULL) AND b = ?', ['a', 'b', 'z']],
            ['/*v*/(k IN (/*[*/?/*0*//*]*/) OR /*[*//*1*/?/*]*/) AND b = ?', [['a'], ['a'], 'z'], '(k IN (?) OR FALSE) AND b = ?', ['a', 'z']],
            ['/*v*/(k IN (/*[*/?/*0*//*]*/) OR /*[*//*1*/?/*]*/) AND b = ?', [[null], [null], 'z'], '(k IN (?) OR NULL) AND b = ?', [null, 'z']],
            ['/*v*/(k IN (/*[*/?/*0*//*]*/) OR /*[*//*1*/?/*]*/) AND b = ?', [[], [], 'z'], '(k IN (?) OR NULL) AND b = ?', [null, 'z']],
            ['/*v*/k IN (/*[*/CAST(? AS DECIMAL(65,s))/*0*//*]*/)', [['1.5', null]], 'k IN (CAST(? AS DECIMAL(65,30)))', ['1.5']],
            ['/*v*/NOT (k IN (/*[*/?/*0*//*]*/) OR NOT /*[*//*3*/?/*]*/ AND (k, 1) IN (/*[*/(?/*0*//*3*/, 1)/*]*/)) AND b = ?', [['a', '7', null], ['a', '7', null], ['a', '7', null], 'z'], 'NOT (k IN (?, ?) OR NOT TRUE AND (k, 1) IN ((?, 1))) AND b = ?', ['a', '7', null, 'z']],
            ['/*v*/NOT (k IN (/*[*/?/*0*//*]*/) OR NOT /*[*//*3*/?/*]*/ AND (k, 1) IN (/*[*/(?/*0*//*3*/, 1)/*]*/)) AND b = ?', [['10:11:12'], ['10:11:12'], ['10:11:12'], 'z'], 'NOT (k IN (?) OR NOT TRUE AND (k, 1) IN ((?, 1))) AND b = ?', ['10:11:12', null, 'z']],
            ['/*v*/NOT (k IN (/*[*/?/*0*//*]*/) OR NOT /*[*//*3*/?/*]*/ AND (k, 1) IN (/*[*/(?/*0*//*3*/, 1)/*]*/)) AND b = ?', [['a', null, '10:11'], ['a', null, '10:11'], ['a', null, '10:11'], 'z'], 'NOT (k IN (SELECT JSON_UNQUOTE(v) FROM JSON_TABLE(JSON_ARRAY(?, ?), \'$[*]\' COLUMNS(v JSON PATH \'$\')) _lm_times) OR NOT FALSE AND (k, 1) IN ((?, 1), (?, 1))) AND b = ?', ['a', '10:11', 'a', '10:11', 'z']],
            ['/*v*/NOT (k IN (/*[*/?/*0*//*]*/) OR NOT /*[*//*3*/?/*]*/ AND (k, 1) IN (/*[*/(?/*0*//*3*/, 1)/*]*/)) AND b = ?', [[], [], [], 'z'], 'NOT (k IN (?) OR NOT TRUE AND (k, 1) IN ((?, 1))) AND b = ?', [null, null, 'z']],
            ['/*v*/k NOT IN (/*[*/CAST(? AS DATETIME(6))/*]*/) AND b = ?', [['10:11:12'], 'z'], 'k NOT IN (SELECT v FROM JSON_TABLE(JSON_ARRAY(?), \'$[*]\' COLUMNS(v TIME(6) PATH \'$\')) _lm_times) AND b = ?', ['10:11:12', 'z']],
            ['/*v*/k NOT IN (/*[*/CAST(? AS DATETIME(6))/*]*/) AND b = ?', [['08:05:00', null, '-1:00:00.25'], 'z'], 'k NOT IN (SELECT v FROM JSON_TABLE(JSON_ARRAY(?, ?, ?), \'$[*]\' COLUMNS(v TIME(6) PATH \'$\')) _lm_times) AND b = ?', ['08:05:00', null, '-1:00:00.25', 'z']],
            ['/*v*/k NOT IN (/*[*/CAST(? AS DATETIME(6))/*]*/) AND b = ?', [['10:11:12', '2026-01-02 10:11:12'], 'z'], 'k NOT IN (CAST(? AS DATETIME(6)), CAST(? AS DATETIME(6))) AND b = ?', ['10:11:12', '2026-01-02 10:11:12', 'z']],
            ['/*v*/VALUES /*[*/ROW(/*n*/, CAST(? AS DECIMAL(65,s)), ?)/*]*/', [['1', '2'], ['x', 'y']], 'VALUES ROW(1, CAST(? AS DECIMAL(65,30)), ?), ROW(2, CAST(? AS DECIMAL(65,30)), ?)', ['1', 'x', '2', 'y']],
            ['/*v*/a IN (/*[*/CAST(? AS DATETIME(6))/*]*/)', [['2026-01-02 03:04:05.4']], 'a IN (CAST(? AS DATETIME(6)), CAST(? AS DATETIME(6)))', ['2026-01-02 03:04:05.4', '2026-01-02 03:04:05.4']],
            ['/*v*/a IN (/*[*/CAST(? AS DATETIME(6))/*]*/)', [['2026-01-02', '2026-01-03']], 'a IN (CAST(? AS DATETIME(6)), CAST(? AS DATETIME(6)))', ['2026-01-02', '2026-01-03']],
            ['/*v*/a IN (/*[*/CAST(? AS DATETIME(6))/*]*/)', [[]], 'a IN (CAST(? AS DATETIME(6)))', [null]],
        ];
    }

    /**
     * @param list<mixed> $params
     * @param list<mixed> $bound
     */
    // @verifies SQL-2, COND-10
    #[DataProvider('statements')]
    public function testAPartIsWrittenOnceForEachValueOfItsLists(string $sql, array $params, string $text, array $bound): void
    {
        self::assertSame([$text, $bound], StaticBundle::laidOut($sql, $params));
    }
}
