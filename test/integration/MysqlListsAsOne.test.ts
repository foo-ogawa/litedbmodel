/**
 * MySQL: a list, the keys of a batch and the bounds of a BETWEEN name the rows their values name one by one with `=`, `>=` and `<=`,
 * also where the column is of another type than the declared one. MySQL compares a column of texts with a number, and a column of
 * numbers with several texts, as `DOUBLE`s, which are the same for '001' and '1', and for neighbours of 16 digits.
 *
 * Requires live MySQL (:3307): `npm run docker:livedb:up`.
 */

import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, closeAllPools, column, dbIn, model, sql, type ColumnsOf } from '../../src';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';

@model('list_as_one')
class DecimalModel extends DBModel {
  @column.decimal({ primaryKey: true }) k?: string;
  @column.bigint() n?: bigint;
  @column.text() note?: string | null;
}
@model('list_as_one')
class BigintModel extends DBModel {
  @column.bigint({ primaryKey: true }) k?: bigint;
  @column.bigint() n?: bigint;
  @column.text() note?: string | null;
}
@model('list_as_one')
class FloatModel extends DBModel {
  @column.float({ primaryKey: true }) k?: number;
  @column.bigint() n?: bigint;
  @column.text() note?: string | null;
}
@model('list_as_one')
class BooleanModel extends DBModel {
  @column.boolean({ primaryKey: true }) k?: boolean;
  @column.bigint() n?: bigint;
  @column.text() note?: string | null;
}
@model('list_as_one')
class TextModel extends DBModel {
  @column.text({ primaryKey: true }) k?: string;
  @column.bigint() n?: bigint;
  @column.text() note?: string | null;
}
@model('list_as_one')
class DateModel extends DBModel {
  @column.date({ primaryKey: true }) k?: string;
  @column.bigint() n?: bigint;
  @column.text() note?: string | null;
}
@model('list_as_one')
class DatetimeModel extends DBModel {
  @column.datetime({ primaryKey: true }) k?: string;
  @column.bigint() n?: bigint;
  @column.text() note?: string | null;
}
type Rows = typeof TextModel & ColumnsOf<TextModel>;
const DECLARED = { decimal: DecimalModel, bigint: BigintModel, float: FloatModel, boolean: BooleanModel, text: TextModel, date: DateModel, datetime: DatetimeModel } as unknown as Readonly<Record<string, Rows>>;

const FAR = ['9007199254740992', '9007199254740993', '9007199254740994'];
const TEXTS = ['001', '1', '1.0', '2', ...FAR, '9'.repeat(70), `${'9'.repeat(69)}8`, 'abc', ''];
/** The type of the column, the values it holds and the lists that name some of them. */
const CASES: Readonly<Record<string, readonly [readonly string[], readonly (readonly unknown[])[]]>> = {
  'VARCHAR(80)': [TEXTS, [['001', '2'], ['1'], [1n, 2n], [1.5, 2], [true], ['001', 2n], ['1.0', null], [FAR[1], '2'], ['9'.repeat(70), '2'], ['abc', '001']]],
  'VARBINARY(80)': [TEXTS, [['001', '2'], ['1'], [FAR[1], '2']]],
  'VARCHAR(30)': [['2024-01-04', '2024-01-05', 'abc'], [['20240104100000', 'abc'], ['2024-01-04 10:00:00', '2024-01-04', '10:00:00']]],
  BIGINT: [['1', '2', '7', ...FAR], [['1', '2'], ['7', FAR[1]], [FAR[0], FAR[2]], [7n, BigInt(FAR[1])], [FAR[1], null]]],
  'BIGINT(20) UNSIGNED ZEROFILL': [['1', '2', ...FAR, '18446744073709551615'], [['1', FAR[1]], ['0000000001', '18446744073709551615']]],
  'DECIMAL(65,30)': [
    ['1', '1.5', '0', '0.0000000000000000000000000001', '12345678901234567.1', '12345678901234567.2', '1'.repeat(35)],
    [['1', '1.50'], ['12345678901234567.1', '1'], ['1e-31', '1'], ['1.0000000000000000000000000000001', '1.5'], ['1E-28', '1'], [1e-31, 1], ['1'.repeat(35), '0.0000000000000000000000000001']],
  ],
  DOUBLE: [['1', '1.5', '0', '1e-31', '1234567890123456789'], [['1234567890123456789', '1'], ['1e-31', '1.5'], ['0.0000000000000000000000000000001', '1'], [1.5, 0]]],
  DATE: [['2024-01-04', '2024-01-05', '2024-01-06'], [['240104', '20240105'], ['2024-01-04', '240106'], ['20240104100000', '2024-01-05'], ['2024-01-04 10:00:00', '20240105'], ['240104', null]]],
  DATETIME: [['2024-01-04 00:00:00', '2024-01-05 01:02:03', '2024-01-06 00:00:00'], [['240104', '20240106'], ['240105010203', '2024-01-06'], [null, '240106']]],
  TIMESTAMP: [['2024-01-04 00:00:00', '2024-01-05 00:00:00', '2024-01-06 00:00:00'], [['240104', '20240106'], ['2024-01-04', '240105'], ['240104', null]]],
  'DECIMAL(65,0)': [['7', `1${'0'.repeat(39)}`, `1${'0'.repeat(38)}1`], [[`1${'0'.repeat(38)}1`, '7'], [`1${'0'.repeat(38)}1`, '0.0000000000000000000000000001']]],
};

/** `v` as a value of a column declared `declared`; `undefined` where it has none. A text is one of the numbers of a column that holds them. */
const ofType = (declared: string, type: string, v: unknown): unknown => {
  const number = typeof v === 'string' && type.startsWith(declared === 'float' ? 'DOUBLE' : 'BIGINT') && /^-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(v);
  if (v === null) return v;
  if (declared === 'decimal') return typeof v === 'bigint' || (typeof v === 'string' && /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(v)) ? v : undefined;
  if (declared === 'bigint') return typeof v === 'bigint' ? v : number && /^-?\d+$/.test(v as string) ? BigInt(v as string) : undefined;
  if (declared === 'float') return typeof v === 'number' ? v : number ? Number(v) : undefined;
  if (declared === 'boolean') return typeof v === 'boolean' ? v : undefined;
  return typeof v === 'string' ? v : undefined;
};

/**
 * The lists of a column of `type` a column declared `declared` takes. Not those of a DECIMAL declared a text, whose neighbours of 16
 * digits a list of texts finds; nor, of a column of texts declared a number, 70 digits and a text that is no number, where a write fails.
 */
const listsOf = (declared: string, type: string): unknown[][] => CASES[type][1].map((given) => given.map((v) => ofType(declared, type, v)))
  .filter((list) => !list.includes(undefined) && !(declared === 'text' ? type.startsWith('DECIMAL') : type.startsWith('VAR') && (list.includes('9'.repeat(70)) || list.includes('abc'))));

// @verifies FR-002-01, FR-002-03, FR-028-03, SQL-2, COL-3
describe.skipIf(skipIntegrationTests)('MySQL: a list names the rows its values name one by one', () => {
  let indexed = false;
  const fill = async (type: string): Promise<void> => {
    const [rows] = CASES[type];
    await DBModel.execute('DROP TABLE IF EXISTS list_as_one');
    await DBModel.execute(`CREATE TABLE list_as_one (n INT PRIMARY KEY, k ${type}, note VARCHAR(10)${indexed ? ', KEY (k)' : ''})`);
    await DBModel.execute(`INSERT INTO list_as_one (n, k) VALUES ${rows.map((v, i) => `(${i}, '${v}')`).join(', ')}`);
  };
  const rowsWhere = async (condition: string): Promise<number[]> => (await DBModel.execute(`SELECT n FROM list_as_one WHERE ${condition} ORDER BY n`)).rows.map((r) => Number(r.n));
  /** The rows `list` names, each value alone; `undefined` where MySQL refuses one, as it does to write by a number where a text is no number. */
  const named = async (type: string, T: Rows, list: readonly unknown[]): Promise<number[] | undefined> => {
    try {
      return await noted(type, async () => { for (const v of list) if (v !== null) await T.update([[T.k, v]] as never, [[T.note, 'x']] as never); });
    } catch (e) {
      if (!/^Truncated incorrect/.test((e as Error).message)) throw e;
      return undefined;
    }
  };
  /** The rows a statement that writes a note has written. */
  const noted = async (type: string, write: () => Promise<unknown>): Promise<number[]> => {
    await fill(type);
    await DBModel.transaction(write);
    return rowsWhere('note IS NOT NULL');
  };
  beforeAll(() => DBModel.setConfig(mysqlConfig));
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS list_as_one');
    await closeAllPools();
  });

  describe.each(Object.keys(CASES).flatMap((type) => [[type, false], [type, true]] as const))('a column of %s, indexed: %s', (type, index) => {
    beforeAll(() => { indexed = index; });
    afterAll(() => { indexed = false; });
    it.each(Object.keys(DECLARED).filter((declared) => (/^(?:DATE|TIMESTAMP)/.test(type) || !declared.startsWith('date')) && listsOf(declared, type).length > 0))('declared %s', async (declared) => {
      const T = DECLARED[declared];
      const [rows] = CASES[type];
      const all = rows.map((_, i) => i);
      for (const list of listsOf(declared, type)) {
        const want = await named(type, T, list);
        const what = `${declared} ${JSON.stringify(list, (_, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v))}`;
        const note = [[T.note, 'x']] as never;
        const conditions = { ...(declared === 'text' || !type.startsWith('VAR') ? { 'one of two': [T.or([[T.k, list]] as never, [[T.n, -1n]] as never)] } : {}), list: [[T.k, list]], 'IN (?)': [[sql`${T.k} IN (?)`, list]], 'beside another': [[`${T.n} >= ? AND ${T.k} IN (?)`, [0, list]]], dbIn: [[T.k, dbIn(list as never)]], ...(declared !== 'text' && type.startsWith('VAR') ? {} : { 'a ? of each': [[`${T.k} IN (${list.map(() => '?').join(', ')})`, list]] }) };
        if (want === undefined) {
          // Refused as well, or none but the rows a read finds one by one.
          await noted(type, () => T.delete(conditions.list as never)).catch((e: Error) => expect(e.message, what).toMatch(/^Truncated incorrect/));
          const left = await rowsWhere('1 = 1');
          await fill(type);
          const read = new Set<number>();
          for (const v of list) for (const row of v === null ? [] : (await DBModel.execute('SELECT n FROM list_as_one WHERE k = ?', [v])).rows) read.add(Number(row.n));
          expect(all.filter((n) => !left.includes(n) && !read.has(n)), what).toEqual([]);
          continue;
        }
        for (const [way, condition] of Object.entries(conditions)) {
          expect(await noted(type, () => T.update(condition as never, note)), `update ${way} ${what}`).toEqual(want);
          await DBModel.transaction(() => T.delete(condition as never));
          expect(await rowsWhere('1 = 1'), `delete ${way} ${what}`).toEqual(all.filter((n) => !want.includes(n)));
        }
        // No one type of JSON_TABLE holds every value of these.
        if (list.includes('1.0000000000000000000000000000001') || (type === 'DECIMAL(65,0)' && list.includes('0.0000000000000000000000000001'))) continue;
        const pairs = list.flatMap((v) => all.map((n) => [v, BigInt(n)]));
        expect(await noted(type, () => T.update([[[T.k, T.n], pairs]] as never, note)), `pairs ${what}`).toEqual(want);
        if (list.includes(null)) continue;
        // As the published version: the JOIN with a table of values reads the digits of a day and a time as that day in a DATE.
        const joined = type === 'DATE' && (list.includes('20240104100000') || list.includes('2024-01-04 10:00:00')) ? [0, 1] : want;
        expect(await noted(type, () => T.updateMany(list.map((v) => [[T.k, v], [T.note, 'x']]) as never, { keyColumns: T.k })), `updateMany ${what}`).toEqual(joined);
      }
    });
  });

  it('and NOT IN the others', async () => {
    for (const [type, declared, list] of [
      ['BIGINT', 'bigint', [7n, BigInt(FAR[1])]], ['DECIMAL(65,30)', 'decimal', ['12345678901234567.1', '1']], ['DECIMAL(65,0)', 'decimal', [`1${'0'.repeat(38)}1`, '0.0000000000000000000000000001']],
      ['DECIMAL(65,30)', 'decimal', ['1.0000000000000000000000000000001', '1.5']], ['VARCHAR(80)', 'text', ['9'.repeat(70), FAR[1], '001']],
      ['DOUBLE', 'float', [Number('1234567890123456789'), 1e-31]], ['DECIMAL(65,0)', 'decimal', ['1e-31']], ['DATE', 'decimal', ['240104', '240105']], ['DATETIME', 'bigint', [240104n, 240106n]],
    ] as const) {
      const T = DECLARED[declared];
      const names = await named(type, T, list);
      const want = CASES[type][0].map((_, i) => i).filter((n) => !names!.includes(n));
      const others = async (given: readonly unknown[]): Promise<number[]> => {
        await fill(type);
        await DBModel.execute('INSERT INTO list_as_one (n, k) VALUES (99, NULL)');
        return (await T.find([[sql`${T.k} NOT IN (?)`, given]] as never, { select: 'n', order: 'n' })).map((row) => Number(row.n));
      };
      expect(await others(list), `${type} ${declared}`).toEqual(want);
      expect(await others([...list, null]), `${type} ${declared} and NULL`).toEqual([]);
      expect(await noted(type, () => T.update([[sql`${T.k} NOT IN (?)`, list]] as never, [[T.note, 'x']] as never)), `${type} ${declared}`).toEqual(want);
    }
  });

  it('in a parameter for each of its values, whatever they are', async () => {
    const [day, next] = ['2024-01-04', '2024-01-05'];
    const LISTS: Record<string, unknown[][]> = {
      decimal: [[FAR[1], '2'], ['1e-31', '1'.repeat(66)], ['1'.repeat(40), '0.5', null]], bigint: [[BigInt(FAR[1]), 2n], [1n, 2n, null]], float: [[1.5, 2]], boolean: [[true, false]],
      text: [[FAR[1], 'abc'], ['a', null]], date: [[day, next]], datetime: [[day, next, null]],
    };
    const sent: [string, readonly unknown[]][] = [];
    const Spy = DBModel.createMiddleware({ execute(next, text, params) { sent.push([text, params ?? []]); return next(text, params); } });
    await fill('DECIMAL(65,30)');
    const off = DBModel.use(Spy);
    try {
      for (const [declared, lists] of Object.entries(LISTS)) {
        const T = DECLARED[declared];
        for (const list of lists) {
          for (const condition of ['k IN (?)', 'k NOT IN (?)']) {
            sent.length = 0;
            await T.find([[condition, list]] as never, { select: 'n' });
            expect(sent, `${condition} ${String(list)}`).toHaveLength(1);
            // The texts of numbers are there once more, to be compared exactly.
            expect(sent[0][1].filter((v) => v === list[0]).length, condition).toBeLessThanOrEqual(2);
            expect([sent[0][0].includes('JSON_TABLE'), sent[0][1].length >= list.length]).toEqual([false, true]);
          }
        }
      }
    } finally {
      off();
    }
  });

  it('and nothing else where the list is one of a calculation, or beside other conditions', async () => {
    const T = DECLARED.decimal;
    const list = ['12345678901234567.1', '1'];
    await fill('DECIMAL(65,30)');
    for (const [condition, values, as] of [
      ['n + k IN (?) AND n = ?', [['1', '2.5'], 1], "n + k IN ('1', '2.5') AND n = 1"], ['n - k IN (?) AND n >= ?', [['-1', '-0.5'], 0], "n - k IN ('-1', '-0.5') AND n >= 0"],
      ['n + k IN (?)', [['1', '2.5']], "n + k IN ('1', '2.5')"], ['5 + ? IN (k, n)', [-4], '5 + -4 IN (k, n)'], ['5 + ? IN (k, n) AND n >= ?', [-4, 0], '5 + -4 IN (k, n)'],
      ['n >= 0 AND k IN (?)', [list], 'n IN (0, 4)'], ['n >= 1 AND k IN (?)', [list], 'n = 4'], ['n = 0 OR k IN (?)', [[list[0]]], 'n IN (0, 4)'], ['NOT k IN (?)', [list], 'n NOT IN (0, 4)'],
      ['k IN (?) IS NULL', [list], '1 = 0'], ['k NOT IN (?) IS NULL AND n >= ?', [list, 0], '1 = 0'], ['(k IN (?) AND n > ?) IS FALSE', [list, 0], 'n <> 4'], ['ABS(k) IN (?) AND n >= ?', [['1'], 0], 'n = 0'],
      ['k BETWEEN ? AND ? + 1', ['0', '0.5'], 'k BETWEEN 0 AND 1.5'], ['n + k BETWEEN ? AND ?', ['1', '3'], "n + k BETWEEN '1' AND '3'"], ["note <> 'k IN (?)' OR k IN (?) AND n >= ?", [list, 0], 'n IN (0, 4)'],
      ['note || k IN (?) AND n >= ?', [['1', '2.5'], 0], "note || k IN ('1', '2.5') AND n >= 0"],
    ] as const) {
      const given = (values as readonly unknown[]).length === 1 ? values[0] : values;
      expect((await T.find([[condition, given]] as never, { select: 'n', order: 'n' })).map((row) => Number(row.n)), condition).toEqual(await rowsWhere(as));
    }
  });

  it.each([false, true])('beside fixed numbers, and a value compared with columns, indexed: %s', async (index) => {
    indexed = index;
    for (const [type, declared, near, far] of [['DECIMAL(65,30)', 'decimal', '12345678901234567.1', '7.5'], ['BIGINT', 'bigint', BigInt(FAR[1]), 75n]] as const) {
      const T = DECLARED[declared];
      const at = CASES[type][0].indexOf(String(near));
      const one = CASES[type][0].indexOf('1');
      const all = CASES[type][0].map((_, i) => i);
      for (const [condition, given, want] of [
        ['k IN (?, ?, 1)', [near, far], [one, at]], ['k IN (1, ?)', [near], [one, at]], ['k IN (?, 1)', [[near, far]], [one, at]], ['k IN ( ? , -1, 1.0 )', [near], [one, at]],
        ['n >= 0 AND k IN (?, 1)', [near], [one, at]], ['k NOT IN (?, 1)', [near], all.filter((n) => n !== one && n !== at)], ['NOT k IN (?, 1)', [near], all.filter((n) => n !== one && n !== at)],
        ['? IN (k, note)', [near], [at]], ['n < ? AND ? IN (k)', [99, near], [at]], ['? NOT IN (k)', [near], all.filter((n) => n !== at)], ['? IN (k) OR ? IN (n, k)', [near, '1'], [...new Set([at, 1, one])]],
      ] as const) {
        const sorted = [...want].sort((a, b) => a - b);
        expect(await noted(type, () => T.update([[condition, given.length === 1 ? given[0] : given]] as never, [[T.note, 'x']] as never)), `${type} ${condition}`).toEqual(sorted);
      }
    }
    indexed = false;
  });

  it('and BETWEEN what >= and <= of each bound name', async () => {
    for (const [type, declared, bounds] of [
      ['BIGINT', 'bigint', [BigInt(FAR[1]), BigInt(FAR[1])]], ['BIGINT', 'text', [FAR[1], FAR[1]]], ['VARCHAR(80)', 'text', [FAR[1], FAR[1]]],
      ['DECIMAL(65,30)', 'decimal', ['12345678901234567.1', '12345678901234567.1']], ['DECIMAL(65,30)', 'decimal', ['0', '1']],
    ] as const) {
      const T = DECLARED[declared];
      await fill(type);
      const want = (await DBModel.execute('SELECT n FROM list_as_one WHERE k >= ? AND k <= ? ORDER BY n', [...bounds])).rows.map((r) => Number(r.n));
      const note = [[T.note, 'x']] as never;
      const what = `${type} ${declared} ${bounds.join(' ')}`;
      expect(await noted(type, () => T.update([[sql`${T.k} BETWEEN ? AND ?`, bounds]] as never, note)), what).toEqual(want);
      expect(await noted(type, () => T.update([[`${T.n} >= ? AND (${T.k} NOT BETWEEN ? AND ?)`, [0, ...bounds]]] as never, note)), `NOT ${what}`).toEqual(CASES[type][0].map((_, i) => i).filter((n) => !want.includes(n)));
    }
  });
});
