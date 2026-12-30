import { expect, it } from 'vitest';
import { laidOut } from '../../src/scp/makesql/value-lists';

// @verifies SQL-2, COND-10
it.each([
  ['SELECT 1 WHERE a IN (?)', [[1]], 'SELECT 1 WHERE a IN (?)', [[1]]],
  ['/*v*/a = ? AND b IN (/*[*/?/*]*/) AND c = ?', [1, [2, 3], 4], 'a = ? AND b IN (?, ?) AND c = ?', [1, 2, 3, 4]],
  ['/*v*/(a, b) IN (/*[*/(?, ?)/*]*/)', [[1, 2], ['x', 'y']], '(a, b) IN ((?, ?), (?, ?))', [1, 'x', 2, 'y']],
  ['/*v*/a NOT IN (/*[*/?/*]*/)', [[]], 'a NOT IN (?)', [null]],
  ['/*v*/(a, b) IN (/*[*/(?, ?)/*]*/) AND c = ?', [null, null, 5], '(a, b) IN ((?, ?)) AND c = ?', [null, null, 5]],
  ["/*v*/a = '?' /* ? */ AND b IN (/*[*/?/*]*/)", [[1, 2]], "a = '?' /* ? */ AND b IN (?, ?)", [1, 2]],
])('%s: a part is written once for each value of its lists', (sql, params, text, bound) => {
  expect(laidOut(sql, params)).toEqual({ sql: text, params: bound });
});

// @verifies SQL-2, COND-10
it.each([
  ["/*v*/(k IN (/*[*/?/*0*//*]*/) OR /*[*//*1*/?/*]*/) AND b = ?",[["a",null,"b"],["a",null,"b"],"z"],"(k IN (?, ?) OR NULL) AND b = ?",["a","b","z"]],
  ["/*v*/(k IN (/*[*/?/*0*//*]*/) OR /*[*//*1*/?/*]*/) AND b = ?",[["a"],["a"],"z"],"(k IN (?) OR FALSE) AND b = ?",["a","z"]],
  ["/*v*/(k IN (/*[*/?/*0*//*]*/) OR /*[*//*1*/?/*]*/) AND b = ?",[[null],[null],"z"],"(k IN (?) OR NULL) AND b = ?",[null,"z"]],
  ["/*v*/(k IN (/*[*/?/*0*//*]*/) OR /*[*//*1*/?/*]*/) AND b = ?",[[],[],"z"],"(k IN (?) OR NULL) AND b = ?",[null,"z"]],
  ["/*v*/k IN (/*[*/CAST(? AS DECIMAL(65,s))/*0*//*]*/)",[["1.5",null]],"k IN (CAST(? AS DECIMAL(65,30)))",["1.5"]],
  ["/*v*/NOT (k IN (/*[*/?/*0*//*]*/) OR NOT /*[*//*3*/?/*]*/ AND (k, 1) IN (/*[*/(?/*0*//*3*/, 1)/*]*/)) AND b = ?",[["a","7",null],["a","7",null],["a","7",null],"z"],"NOT (k IN (?, ?) OR NOT TRUE AND (k, 1) IN ((?, 1))) AND b = ?",["a","7",null,"z"]],
  ["/*v*/NOT (k IN (/*[*/?/*0*//*]*/) OR NOT /*[*//*3*/?/*]*/ AND (k, 1) IN (/*[*/(?/*0*//*3*/, 1)/*]*/)) AND b = ?",[["10:11:12"],["10:11:12"],["10:11:12"],"z"],"NOT (k IN (?) OR NOT TRUE AND (k, 1) IN ((?, 1))) AND b = ?",["10:11:12",null,"z"]],
  ["/*v*/NOT (k IN (/*[*/?/*0*//*]*/) OR NOT /*[*//*3*/?/*]*/ AND (k, 1) IN (/*[*/(?/*0*//*3*/, 1)/*]*/)) AND b = ?",[["a",null,"10:11"],["a",null,"10:11"],["a",null,"10:11"],"z"],"NOT (k IN (?, ?) OR NOT FALSE AND (k, 1) IN ((?, 1), (?, 1))) AND b = ?",["a","10:11","a","10:11","z"]],
  ["/*v*/NOT (k IN (/*[*/?/*0*//*]*/) OR NOT /*[*//*3*/?/*]*/ AND (k, 1) IN (/*[*/(?/*0*//*3*/, 1)/*]*/)) AND b = ?",[[],[],[],"z"],"NOT (k IN (?) OR NOT TRUE AND (k, 1) IN ((?, 1))) AND b = ?",[null,null,"z"]],
  ["/*v*/k NOT IN (/*[*/CAST(? AS DATETIME(6))/*]*/) AND b = ?",[["10:11:12"],"z"],"k NOT IN (SELECT v FROM JSON_TABLE(JSON_ARRAY(?), '$[*]' COLUMNS(v TIME(6) PATH '$')) _lm_times) AND b = ?",["10:11:12","z"]],
  ["/*v*/k NOT IN (/*[*/CAST(? AS DATETIME(6))/*]*/) AND b = ?",[["08:05:00",null,"-1:00:00.25"],"z"],"k NOT IN (SELECT v FROM JSON_TABLE(JSON_ARRAY(?, ?, ?), '$[*]' COLUMNS(v TIME(6) PATH '$')) _lm_times) AND b = ?",["08:05:00",null,"-1:00:00.25","z"]],
  ["/*v*/k NOT IN (/*[*/CAST(? AS DATETIME(6))/*]*/) AND b = ?",[["10:11:12","2026-01-02 10:11:12"],"z"],"k NOT IN (CAST(? AS DATETIME(6)), CAST(? AS DATETIME(6))) AND b = ?",["10:11:12","2026-01-02 10:11:12","z"]],
])('%s of %j: what a list has is told of by itself', (sql, params, text, bound) => {
  expect(laidOut(sql as string, params as unknown[])).toEqual({ sql: text, params: bound });
});

// @verifies SQL-2, COL-3
it('a value of a DECIMAL column is a parameter, of as many digits as it has, and none that no column holds is one', () => {
  const [n40, n66] = ['9'.repeat(40), '9'.repeat(66)];
  const never = `0.${'0'.repeat(30)}1`;
  const of = (list: unknown[]) => laidOut('/*v*/a IN (/*[*/CAST(? AS DECIMAL(65,s))/*]*/) AND b = ?', [list, 'z']);
  const common = 'CAST(? AS DECIMAL(65,30))';
  expect(of(['1.5', null, '1e-30'])).toEqual({ sql: `a IN (${common}, ${common}, ${common}) AND b = ?`, params: ['1.5', null, '1e-30', 'z'] });
  expect(of([n40, `${n40}.25`])).toEqual({ sql: 'a IN (CAST(? AS DECIMAL(65,0)), CAST(? AS DECIMAL(65,2))) AND b = ?', params: [n40, `${n40}.25`, 'z'] });
  expect(of([n66, '1e-31', `${n40}.${'1'.repeat(26)}`, '9'.repeat(5000)])).toEqual({ sql: `a IN (${never}, ${never}, ${never}, ${never}) AND b = ?`, params: ['z'] });
  const texts = ["1') OR ('1'='1", '0) OR (1=1', '１２', '', 'abc', '1 2', 'x'.repeat(5000)];
  expect(of(texts)).toEqual({ sql: `a IN (${texts.map(() => 'NULL').join(', ')}) AND b = ?`, params: ['z'] });
});

// @verifies SQL-2, REL-1, COND-14
it('a value has its number, a key has a list for each column, and one time alone is written twice', () => {
  expect(laidOut('/*v*/VALUES /*[*/ROW(/*n*/, CAST(? AS DECIMAL(65,s)), ?)/*]*/', [['1', '2'], ['x', 'y']])).toEqual({ sql: 'VALUES ROW(1, CAST(? AS DECIMAL(65,30)), ?), ROW(2, CAST(? AS DECIMAL(65,30)), ?)', params: ['1', 'x', '2', 'y'] });
  const time = 'CAST(? AS DATETIME(6))';
  expect(laidOut(`/*v*/a IN (/*[*/${time}/*]*/)`, [['2026-01-02 03:04:05.4']])).toEqual({ sql: `a IN (${time}, ${time})`, params: Array(2).fill('2026-01-02 03:04:05.4') });
  expect(laidOut(`/*v*/a IN (/*[*/${time}/*]*/)`, [['2026-01-02', '2026-01-03']]).params).toEqual(['2026-01-02', '2026-01-03']);
});
