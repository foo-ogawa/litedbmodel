/**
 * The text of a statement mysql2 is given for a list compared with a column declared DECIMAL. The list of the values as
 * given is kept, and in a number column the rows it finds are narrowed to those the numbers name, so no column type
 * finds a row the values as given do not. Only the text of a number is written unquoted.
 */
import { describe, expect, it } from 'vitest';
import { format } from 'mysql2';
import { listPlaceholder, numbersWritten, unknownCast } from '../../src/drivers/MysqlHelper';
import { UNKNOWN_COLUMN } from '../../src/DBValues';

/** What a list holding a text a YEAR column reads as another year keeps as given in `column`: the four digits of a year. */
const year = (column: string): string => `(${column} + 0 BETWEEN 1901 AND 2155 AND ${column} + 0 = FLOOR(${column} + 0)) OR `;

/** `x IN (…)` of the text `given`, whose number is `digits`. */
const both = (given: string, digits: string): string => {
  const quoted = format('?', [given]);
  const short = /^\s*\+?\d{1,2}(\.\d*)?\s*$/.test(given);
  return `(x IN (${quoted}) AND (COERCIBILITY(x) < 5 OR COERCIBILITY(IFNULL(x, x)) < 5 OR ${short ? year('x') : ''}x IN (${digits})))`;
};

/** What mysql2 is given for `sql` of `values`. */
async function statement(sql: string, values: unknown[]): Promise<string> {
  let text = '';
  const target = {
    query: async (sql: string, values?: unknown[]): Promise<[unknown, unknown]> => {
      text = format(sql, values as never);
      return [[], []];
    },
  };
  await numbersWritten(target).query(sql, values);
  return text;
}

/** What mysql2 writes for `x IN (…)` of `value`, `given` being what reaches the driver in its place. */
const written = (value: unknown, given = value): Promise<string> => statement(`x IN (${listPlaceholder(value, 'numeric')})`, [given]);

describe('a number of a list is written as a number literal', () => {
  it.each<[string, string]>([
    ['1', 'x IN (1)'],
    ['1234567890123456789', 'x IN (1234567890123456789)'],
    [' 1.50 ', 'x IN (1.50)'],
    ['\t1\n', 'x IN (1)'],
    ['　1', 'x IN (1)'],
    ['+1', 'x IN (+1)'],
    ['-0.5', 'x IN (-0.5)'],
    ['.5', 'x IN (.5)'],
    ['5.', 'x IN (5.)'],
    ['0x10', "x IN ('0x10')"],
    ['１２', "x IN ('１２')"],
    ['1 OR 1=1', "x IN ('1 OR 1=1')"],
    ['1) OR 1=1 -- ', "x IN ('1) OR 1=1 -- ')"],
    ["1'", "x IN ('1\\'')"],
    ['--1', "x IN ('--1')"],
    ['1.2.3', "x IN ('1.2.3')"],
    ['', "x IN ('')"],
  ])('%j', async (value, expected) => {
    const digits = /^x IN \(([^']*)\)$/.exec(expected)?.[1];
    expect(await written(value)).toBe(digits === undefined ? expected : both(value, digits));
  });

  const zeros = (n: number) => '0'.repeat(n);
  const nines = (n: number) => '9'.repeat(n);

  it.each<[string | number | bigint, string]>([
    ['1e3', '1000'],
    ['-1.5E+2', '-150'],
    ['12e-1', '1.2'],
    ['0e99', '0'],
    ['1e-31', `0.${zeros(30)}1`],
    ['1.5e-31', `0.${zeros(30)}1`],
    ['-1e-1000000', `-0.${zeros(30)}1`],
    [`0.${zeros(100)}1`, `0.${zeros(30)}1`],
    [`1.${zeros(40)}1`, `1.${zeros(30)}1`],
    ['1e36', `1${zeros(36)}`],
    ['1e1000000', `1${zeros(65)}`],
    [`-${nines(100)}`, `-1${zeros(65)}`],
    [nines(65), nines(65)],
    [`${nines(65)}.5`, `${nines(65)}.1`],
    [`${zeros(40)}7`, '7'],
    [`${nines(40)}.${nines(30)}`, `${nines(40)}.${nines(25)}1`],
    [1e21, `1${zeros(21)}`],
    [1e-7, '0.0000001'],
    [10n ** 70n, `1${zeros(65)}`],
  ])('writes the digits of %s in their places', async (value, digits) => {
    expect(await written(value)).toBe(typeof value === 'string' ? both(value, digits) : `x IN (${digits})`);
  });

  it.each<[unknown]>([[1], [1.5], [123n], ['e5'], ['.'], ['1e'], [Number.NaN]])('leaves %s as mysql2 writes it', async (value) => {
    expect(await written(value)).toBe(format('x IN (?)', [value] as never));
  });

  const n = listPlaceholder('1', 'numeric');

  it.each<[string, string, unknown[], string]>([
    ['NOT IN', `x NOT IN (${n}, ${n})`, ['1', '2'], `(NOT (x IN ('1', '2') AND (COERCIBILITY(x) < 5 OR COERCIBILITY(IFNULL(x, x)) < 5 OR ${year('x')}x IN (1, 2))))`],
    ['a text that is no number', `t.x IN (${n}, ?)`, ['1', 'a'], `(t.x IN ('1', 'a') AND (COERCIBILITY(t.x) < 5 OR COERCIBILITY(IFNULL(t.x, t.x)) < 5 OR ${year('t.x')}t.x IN (1, 'a')))`],
    ['items written in the condition', `x IN (${n}, 5, NULL, 'b')`, ['1'], `(x IN ('1', 5, NULL, 'b') AND (COERCIBILITY(x) < 5 OR COERCIBILITY(IFNULL(x, x)) < 5 OR ${year('x')}x IN (1, 5, NULL, 'b')))`],
    ['a number beside a text', `x IN (${n}, ?)`, ['1', 2], `(x IN ('1', 2) AND (COERCIBILITY(x) < 5 OR COERCIBILITY(IFNULL(x, x)) < 5 OR ${year('x')}x IN (1, 2)))`],
    ['a value compared with columns', `${n} IN (a, t.b)`, ['1'], "('1' IN (a, t.b) AND ('1' IN (CONCAT(a), CONCAT(t.b)) OR 1 = a OR 1 = t.b))"],
    ['two lists and a placeholder between them', `? = y AND x IN (${n}) AND z = ? AND w IN (${n}) AND ? = v`, [0, '1', 'z?', '2', 3],
      `0 = y AND (x IN ('1') AND (COERCIBILITY(x) < 5 OR COERCIBILITY(IFNULL(x, x)) < 5 OR ${year('x')}x IN (1))) AND z = 'z?' AND (w IN ('2') AND (COERCIBILITY(w) < 5 OR COERCIBILITY(IFNULL(w, w)) < 5 OR ${year('w')}w IN (2))) AND 3 = v`],
    ['a range of two texts', `x BETWEEN ${n} AND ${n}`, ['1', '2'], `(x BETWEEN '1' AND '2' AND (COERCIBILITY(x) < 5 OR COERCIBILITY(IFNULL(x, x)) < 5 OR ${year('x')}x BETWEEN 1 AND 2))`],
    ['a range of a text and a number, negated', `x NOT BETWEEN ${n} AND ?`, ['1', 2], `(NOT (x BETWEEN '1' AND 2 AND (COERCIBILITY(x) < 5 OR COERCIBILITY(IFNULL(x, x)) < 5 OR ${year('x')}x BETWEEN 1 AND 2)))`],
    ['a range of numbers', `x BETWEEN ${listPlaceholder(10n ** 40n, 'numeric')} AND ?`, [10n ** 40n, 2], `x BETWEEN 1${'0'.repeat(40)} AND 2`],
    ['a part of another form, as given', `LOWER(x) = ${n}`, ['1'], "LOWER(x) = '1'"],
  ])('writes %s', async (_form, sql, values, expected) => {
    expect(await statement(sql, values)).toBe(expected);
  });

  // A part after an operator that binds its first name is not an operand of its own: the statement stays as given.
  it.each<[string, string]>([
    ['a sum', `p + t IN (${n}, ${n}) AND g = 0`],
    ['a difference', `a - b IN (${n}, ${n}) AND g = 0`],
    ['a product under a name', `a * t.b NOT IN (${n}, ${n})`],
    ['a sum before a value', `5 + ${n} IN (a, b) AND g = ${n}`],
    ['a comparison', `a = b IN (${n}, ${n})`],
    ['a unary operator', `!b IN (${n}, ${n})`],
    ['a word operator', `BINARY b IN (${n}, ${n})`],
    ['a concatenation under PIPES_AS_CONCAT', `a || b IN (${n}, ${n})`],
    ['an exclusive or', `a XOR b IN (${n}, ${n})`],
    ['a negation before the column', `NOT b IN (${n}, ${n})`],
    ['an operator after a range', `x BETWEEN ${n} AND ${n} + 1`],
  ])('leaves a list after %s as given', async (_form, sql) => {
    const values = (sql.match(/\?/g) as string[]).map((_, i) => String(i + 1));
    expect(await statement(sql, values)).toBe(format(sql.split('/*n*/').join(''), values));
  });

  it.each<[string]>([['SELECT * FROM t WHERE '], ['a = 1 AND '], ['a = 1 OR '], ['('], ['f(a, '], ['ON '], ['CASE WHEN ']])('writes a list that starts after %j', async (before) => {
    expect(await statement(`${before}x IN (${n})`, ['1'])).toBe(`${before}(x IN ('1') AND (COERCIBILITY(x) < 5 OR COERCIBILITY(IFNULL(x, x)) < 5 OR ${year('x')}x IN (1)))`);
  });

  // Below 2^53 DOUBLE tells an integer apart from every other, so a BIGINT list of these is the statement as given.
  it.each<[string]>([['1'], ['-1'], ['+1'], ['007'], [' 1 '], ['9007199254740991'], ['-9007199254740991']])('leaves a BIGINT list of %j as given', (value) => {
    expect(listPlaceholder(value, 'bigint')).toBe('?');
    expect(listPlaceholder(value, 'decimal')).not.toBe('?');
  });

  it.each<[string]>([['9007199254740992'], ['9007199254740993'], ['-9007199254740992'], ['1.0'], ['1e3'], ['\t1'], ['　1']])('marks %j in a BIGINT list', (value) => {
    expect(listPlaceholder(value, 'bigint')).not.toBe('?');
  });

  it('writes a list longer than the arguments of a call can be', async () => {
    const values = Array.from({ length: 200_000 }, (_, i) => String(i));
    const text = await statement(`y = ? AND x IN (${values.map(() => n).join(', ')})`, [0, ...values]);
    expect(text.endsWith('199998, 199999)))')).toBe(true);
  });

  it('keeps quoted a value put in the place of a number on the way to the driver', async () => {
    expect(await written('1', '1 OR 1=1')).toBe("x IN ('1 OR 1=1')");
    expect(await written('1', 'abc')).toBe("x IN ('abc')");
  });
});

describe('a YEAR reads a short number, or a text of no number, as another year', () => {
  const n = listPlaceholder('1', 'numeric');

  it.each<[unknown[], boolean]>([
    [['70', '2000'], true],
    [['+24', '2000'], true],
    [['100', '2024-01-02'], true],
    [['100', '2000'], false],
    [['100', 2], false],
    [['5', '2024.00000000000000000001'], false],
    [['5', '2024.000000000001'], true],
    [['5', '1234567890123456'], true],
    [['5', '123456789012345'], true],
  ])('keeps the four digits of a year as given for %j: %s', async (values, kept) => {
    expect((await statement(`x IN (${n}, ${n})`, values)).includes(year('x'))).toBe(kept);
  });
});

describe('a list and a column of no known type', () => {
  it.each<[unknown[], string | undefined]>([
    [['0.1', 7], 'decimal'], [['1234567890123456', null], 'decimal'], [['1e-1'], 'decimal'],
    [['2026-01-02T03:04:05+09:00', '1.5'], UNKNOWN_COLUMN], [['2026-01-02 03:04:05.5-05:30'], UNKNOWN_COLUMN],
    [['7', '123456789012345'], undefined], [['a', 'b.c'], undefined], [[1.5, 1e20], undefined], [[null], undefined], [['3-10:30'], undefined],
    [['2026-02-30T03:04:05+09:00'], undefined], [['2026-01-02T24:04:05+09:00'], undefined], [['2026-01-02 03:04:05'], undefined],
  ])('compares %j as %s', (values, cast) => {
    expect(unknownCast(values)).toBe(cast);
  });
});
