/**
 * A list of times or texts that is compared with a column whose type the condition does not say, written as text, finds the rows
 * its values find one by one on MySQL, whatever the type of the column.
 *
 * Requires live MySQL (:3307): `npm run docker:livedb:up`.
 */

import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, closeAllPools, column, model, type ColumnsOf } from '../../src';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';

@model('dates_undeclared')
class UndeclaredModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
  @column.text() code?: string | null;
}
const Undeclared = UndeclaredModel as typeof UndeclaredModel & ColumnsOf<UndeclaredModel>;

// @verifies FR-002-03, FR-002-11, COND-14
describe.skipIf(skipIntegrationTests)('MySQL: a list and a column written as text', () => {
  const [DAY, NOON] = [new Date(2026, 5, 1), new Date(2026, 5, 2, 12)];
  const LISTS: readonly (readonly (Date | string | null)[])[] = [
    [NOON], [DAY], [DAY, NOON], [DAY, null],
    ['2026-06-02 12:00:00'], ['2026-06-02T12:00:00'], ['2026-06-01 00:00:00', '2026-06-02'], ['2026-06-02 12:00:00', null], ['2026-06-02 12:00:00', 'a'], ['A', '7', '1.0'], ['1201010101', '1234-56-78'], ['20260602120000'], ['7', '1.0'],
  ];
  const ROWS: Readonly<Record<string, readonly string[]>> = {
    DATE: ['2026-06-01', '2026-06-02'],
    'DATETIME(6)': ['2026-06-01 00:00:00', '2026-06-02 00:00:00', '2026-06-02 12:00:00', '2026-06-02 12:00:00.5'],
    'VARCHAR(40)': ['2026-06-01', '2026-06-02', '2026-06-02 12:00:00', '2026-06-01 00:00:00.000000', '2026-06-02 12:00:00.000000', 'a', '7', '1.0', '1'],
    'DECIMAL(10,2)': ['7', '1'],
    BIGINT: ['7', '1'],
    "ENUM('a','7')": ['a', '7'],
    'VARBINARY(40)': ['a', 'A', '2026-06-02 12:00:00'],
    'VARCHAR(12)': ['1201010101', '1234-56-78', '2012-01-01'],
  };
  const table = async (type: string): Promise<void> => {
    await DBModel.execute('DROP TABLE IF EXISTS dates_undeclared');
    await DBModel.execute(`CREATE TABLE dates_undeclared (id INT PRIMARY KEY, name VARCHAR(10), due ${type})`);
    await DBModel.execute(`INSERT INTO dates_undeclared VALUES ${ROWS[type].map((v, i) => `(${i}, 'a', '${v}')`).join(', ')}`);
  };
  const where = async (condition: string): Promise<unknown[]> => (await DBModel.execute(`SELECT id FROM dates_undeclared WHERE ${condition} ORDER BY id`)).rows.map((r) => r.id);
  beforeAll(() => DBModel.setConfig(mysqlConfig));
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS dates_undeclared');
    await closeAllPools();
  });

  it.each(Object.keys(ROWS))('finds, updates and deletes the rows of a column of %s that its values find one by one', async (type) => {
    // MySQL refuses to compare a column of times with a text that is none, and in a write a column of numbers with a time.
    const isTime = (v: Date | string | null): boolean => typeof v !== 'string' || /^20\d\d-|^20\d{12}$/.test(v);
    const lists = type.startsWith('DATE') ? LISTS.filter((l) => l.every(isTime)) : type.startsWith('DECIMAL') || type === 'BIGINT' ? LISTS.filter((l) => l.every((v) => typeof v === 'string' && /^\d[\d.]*$/.test(v) && !isTime(v))) : LISTS;
    for (const list of lists) {
      for (const not of ['', 'NOT ']) {
        await table(type);
        const all = ROWS[type].map((_, i) => BigInt(i));
        const one = new Set<unknown>();
        for (const v of list) for (const row of v === null ? [] : await Undeclared.find([['due = ?', v]])) one.add(row.id);
        const want = not === '' ? all.filter((id) => one.has(id)) : list.includes(null) ? [] : all.filter((id) => !one.has(id));
        const condition = [[`due ${not}IN (?)`, list]] as never;
        const what = `${not}IN ${JSON.stringify(list)}`;
        expect((await Undeclared.find(condition, { order: 'id' })).map((row) => row.id), what).toEqual(want);
        if (not === '') expect((await Undeclared.find([['due', list]] as never, { order: 'id' })).map((row) => row.id), what).toEqual(want);
        await DBModel.transaction(() => Undeclared.update(condition, [[Undeclared.name, 'b']]));
        expect(await where("name = 'b'"), `update ${what}`).toEqual(want);
        await DBModel.transaction(() => Undeclared.delete(condition));
        expect(await where('1 = 1'), `delete ${what}`).toEqual(all.filter((id) => !want.includes(id)));
      }
    }
  });
});

// @verifies SQL-2, FR-002-03
describe.skipIf(skipIntegrationTests)('MySQL: NOT IN a list of texts', () => {
  beforeAll(async () => {
    DBModel.setConfig(mysqlConfig);
    await DBModel.execute('DROP TABLE IF EXISTS dates_undeclared');
    await DBModel.execute('CREATE TABLE dates_undeclared (id INT PRIMARY KEY, name VARCHAR(10), code VARCHAR(600) COLLATE utf8mb4_0900_ai_ci)');
    await DBModel.execute("INSERT INTO dates_undeclared VALUES (1, 'a', 'x'), (2, 'a', 'X '), (3, 'a', NULL), (4, 'a', 'y'), (5, 'a', REPEAT('z', 600)), (6, 'a', CONCAT(REPEAT('z', 599), 'w'))");
  });
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS dates_undeclared');
    await closeAllPools();
  });
  const ids = async (condition: unknown): Promise<number[]> => (await Undeclared.find(condition as never, { order: 'id' })).map((row) => Number(row.id));

  it('leaves out the rows of each of its texts, whatever their length, and those of no value', async () => {
    const long = 'z'.repeat(600);
    for (const key of ['code NOT IN (?)', 'dates_undeclared.code NOT IN (?)'] as const) {
      for (const list of [['x'], ['y', 'x'], [long], ['x', null], ['none']]) {
        const plain = list.map((v) => (v === null ? 'NULL' : `'${v}'`)).join(', ');
        const want = (await DBModel.execute(`SELECT id FROM dates_undeclared WHERE code NOT IN (${plain}) ORDER BY id`)).rows.map((r) => Number(r.id));
        expect(await ids([[key, list]]), String(list[0]).slice(0, 8)).toEqual(want);
      }
    }
    expect(await ids(Undeclared.code.notIn(['x', long]))).toEqual([2, 4, 6]);
  });
});

// @verifies SQL-2, FR-002-03
describe.skipIf(skipIntegrationTests)('MySQL: a list and a column of a short name', () => {
  beforeAll(() => DBModel.setConfig(mysqlConfig));
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS dates_undeclared');
    await closeAllPools();
  });

  it.each(['u', 't', 'v', 'k', 'jt', '_item', '_time', '_text'])('is of the column %s of the table', async (name) => {
    await DBModel.execute('DROP TABLE IF EXISTS dates_undeclared');
    await DBModel.execute(`CREATE TABLE dates_undeclared (id INT PRIMARY KEY, \`${name}\` VARCHAR(20))`);
    await DBModel.execute("INSERT INTO dates_undeclared VALUES (1, 'a'), (2, 'b'), (3, NULL)");
    const ids = async (condition: string, list: unknown[]): Promise<number[]> => (await Undeclared.find([[condition, list]] as never, { order: 'id' })).map((row) => Number(row.id));
    expect([await ids(`${name} IN (?)`, ['b']), await ids(`${name} NOT IN (?)`, ['b'])]).toEqual([[2], [1]]);
    await DBModel.execute(`ALTER TABLE dates_undeclared DROP COLUMN \`${name}\`, ADD COLUMN \`${name}\` DATE`);
    await DBModel.execute(`UPDATE dates_undeclared SET \`${name}\` = '2026-06-02'`);
    const noon = ['2026-06-02 12:00:00'];
    expect([await ids(`${name} IN (?)`, noon), await ids(`${name} NOT IN (?)`, noon)]).toEqual([[], [1, 2, 3]]);
  });
});

@model('mysql_time_pairs')
class TimePairModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.datetime() a?: string;
  @column.datetime() b?: string;
  @column.text() c?: string;
}
const TimePair = TimePairModel as typeof TimePairModel & ColumnsOf<TimePairModel>;

// @verifies SQL-2, COND-14
describe.skipIf(skipIntegrationTests).each([false, true])('MySQL: a time with its offset compared with columns, indexed: %s', (indexed) => {
  const ROWS: readonly (readonly [string, string])[] = [
    ['2026-01-02 03:04:05', '2020-01-01 00:00:00'], ['2020-01-02 00:00:00', '2026-01-02 03:04:05'], ['2026-01-02 12:04:05', '2020-01-01 00:00:00'], ['2020-01-03 00:00:00', '2026-01-02 12:04:05'],
  ];
  const ids = async (): Promise<number[]> => (await DBModel.execute('SELECT id FROM mysql_time_pairs ORDER BY id')).rows.map((r) => Number(r.id));
  beforeAll(() => DBModel.setConfig(mysqlConfig));
  beforeEach(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS mysql_time_pairs');
    await DBModel.execute(`CREATE TABLE mysql_time_pairs (id INT PRIMARY KEY, a DATETIME NULL, b TIMESTAMP NULL, c VARCHAR(40)${indexed ? ', KEY (a), KEY (b)' : ''})`);
    await DBModel.execute(`INSERT INTO mysql_time_pairs VALUES ${ROWS.map(([a, b], i) => `(${i + 1}, '${a}', '${b}', 'n')`).join(', ')}`);
  });
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS mysql_time_pairs');
    await closeAllPools();
  });

  it.each(['2026-01-02 12:04:05+09:00', '2026-01-02T03:04:05.000+00:00', '2026-01-01 22:04:05-05:00', '2026-01-02 03:04:05'])('%s is that of the rows = finds in each', async (time) => {
    const named = new Set<number>();
    for (const column of [TimePair.a, TimePair.b]) for (const row of await TimePair.find([[column, time]])) named.add(Number(row.id));
    expect([...named].sort()).toEqual([1, 2]);
    const others = ROWS.map((_, i) => i + 1).filter((id) => !named.has(id));
    for (const [condition, want] of [['? IN (a, b)', [1, 2]], ['? NOT IN (a, b)', others], ['id > 0 AND ? IN (a, b)', [1, 2]], ['? IN (a)', [1]], ['? NOT IN (b)', [1, 3, 4]]] as const) {
      expect((await TimePair.find([[condition, time]] as never, { order: TimePair.id.asc() })).map((r) => Number(r.id)), condition).toEqual(want);
      await DBModel.transaction(() => TimePair.update([[condition, time]] as never, [[TimePair.c, 'x']]));
      expect((await DBModel.execute("SELECT id FROM mysql_time_pairs WHERE c = 'x' ORDER BY id")).rows.map((r) => Number(r.id)), `update ${condition}`).toEqual(want);
      await DBModel.execute("UPDATE mysql_time_pairs SET c = 'n'");
    }
    await DBModel.transaction(() => TimePair.delete([['? NOT IN (a, b)', time]] as never));
    expect(await ids()).toEqual([1, 2]);
  });

  it('and beside a column that is none of times, and for another value, the condition is sent as it is written', async () => {
    const sent: string[] = [];
    const off = DBModel.use(DBModel.createMiddleware({ execute(next, text, params) { sent.push(text); return next(text, params); } }));
    try {
      await TimePair.find([['? IN (a, c)', '2026-01-02 12:04:05+09:00']] as never);
      await TimePair.find([['? IN (a, b)', '2026-01-02 12:04:05']] as never);
      await TimePair.find([['? IN (a, b)', new Date(0)]] as never);
    } finally {
      off();
    }
    expect(sent.map((text) => /WHERE \(?(\? IN \(a, [bc]\))/.exec(text)?.[1])).toEqual(['? IN (a, c)', '? IN (a, b)', '? IN (a, b)']);
  });
});
