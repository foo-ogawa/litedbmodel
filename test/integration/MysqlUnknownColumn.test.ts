/**
 * MySQL: a list compared, in a condition the application writes, with a column whose type no declaration says — one of a joined table,
 * of an alias or of a subquery — is of the rows its values find one by one, whatever the type of the column.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, column, type ColumnsOf, DBModel, model, type SelectOptions } from '../../src';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';

@model('unknown_own')
class OwnModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.datetime() at?: string | null;
  @column.bigint() n?: bigint;
}
const Own = OwnModel as typeof OwnModel & ColumnsOf<OwnModel>;

const LONG = '1234567890123456789';
const NOON = '2026-01-02T12:04:05+09:00';
/** The type of the column, its rows, and the lists. */
const COLUMNS: [string, string[], unknown[][]][] = [
  ['DECIMAL(40,20)', ['0.1', '0.10000000000000001', '7', '12345678901.234567', '12345678901.2345671'], [['0.1', '7'], ['12345678901.234567', '0.1'], ['0.1', null], ['0.1', 7]]],
  ['BIGINT', [LONG, '1234567890123456800', '7', '8'], [[LONG, '7'], [LONG, null], [LONG, 7], ['7', '8']]],
  ['DATETIME', ['2026-01-02 03:04:05', '2026-01-02 12:04:05'], [[NOON, '2020-01-01T00:00:00+00:00'], [NOON, null], ['2026-01-02 12:04:05', '2020-01-01 00:00:00']]],
  ['YEAR', ['2024', '1999', '2001'], [['24', '1.5'], ['24', LONG], ['24', '1999']]],
  ['VARCHAR(40)', ['1.50', '1.5', '007', '7', '12345678901234567', '12345678901234568', NOON, '2026-01-02 03:04:05', '3-10:30'], [['1.5', '007'], ['12345678901234567', '7'], [NOON, '1.5'], ['3-10:30', 'x'], ['2026-02-30T00:00:00+09:00', 'x']]],
  [`ENUM('1.5','1.50','${LONG}','${NOON}')`, ['1.5', '1.50', LONG, NOON], [['1.5', '9'], [LONG, NOON]]],
  ['VARBINARY(40)', ['1.50', '1.5', LONG, NOON], [['1.5', LONG], [NOON, '1.5']]],
];
const joined = { select: 'unknown_own.id AS id', order: 'unknown_own.id' };
const PLACES: [string, string, SelectOptions][] = [
  ['an alias of a joined table', 'x.v', { ...joined, join: 'JOIN unknown_other x ON x.id = unknown_own.id' }],
  ['a joined table', 'unknown_other.v', { ...joined, join: 'JOIN unknown_other ON unknown_other.id = unknown_own.id' }],
  ['an alias of its own table', 't.v', { tableName: 'unknown_own AS t', select: 't.id AS id', order: 't.id' }],
  ['a subquery', 's.v', { ...joined, join: 'JOIN (SELECT id, v FROM unknown_other) s ON s.id = unknown_own.id' }],
];

// @verifies SQL-2, COL-3, COND-14
describe.skipIf(skipIntegrationTests)('MySQL: a list and a column of no known type', () => {
  beforeAll(() => DBModel.setConfig(mysqlConfig));
  afterAll(async () => { await DBModel.execute('DROP TABLE IF EXISTS unknown_own, unknown_other'); await closeAllPools(); });

  const found = async (condition: unknown[], options: SelectOptions): Promise<string[]> => (await OwnModel.find([condition as never], options)).map((r) => String(r.id));

  describe.each(COLUMNS.flatMap(([type, rows, lists]) => ['', ', KEY (v)'].map((index) => [type, index, rows, lists] as const)))('%s%s', (type, index, rows, lists) => {
    beforeAll(async () => {
      for (const table of ['unknown_own', 'unknown_other']) {
        await DBModel.execute(`DROP TABLE IF EXISTS ${table}`);
        await DBModel.execute(`CREATE TABLE ${table} (id BIGINT PRIMARY KEY, v ${type}, at DATETIME, n BIGINT DEFAULT 0${index})`);
        await DBModel.execute(`INSERT INTO ${table} (id, v) VALUES ${rows.map((v, i) => `(${i + 1}, '${v}')`).join(', ')}, (99, NULL)`);
      }
    });

    it.each(PLACES)('of %s', async (_, col, options) => {
      for (const list of lists) {
        const each = `(${col} = ? OR ${col} = ?)`;
        expect(await found([`${col} IN (?, ?)`, list], options), `IN ${JSON.stringify(list)}`).toEqual(await found([each, list], options));
        expect(await found([`${col} IN (?)`, list], options)).toEqual(await found([each, list], options));
        expect(await found([`${col} NOT IN (?, ?)`, list], options)).toEqual(await found([`NOT ${each}`, list], options));
        expect(await found([`${col} IN (?, ?) AND 1 = ?`, [...list, 1]], options)).toEqual(await found([each, list], options));
        expect(await found([`${col} BETWEEN ? AND ?`, [list[0], list[0]]], options)).toEqual(await found([`(${col} >= ? AND ${col} <= ?)`, [list[0], list[0]]], options));
      }
    });

    it('of a subquery that an update and a delete are written with', async () => {
      class Back extends Error {}
      const left = async (write: () => Promise<unknown>): Promise<string[]> => {
        let ids: string[] = [];
        await DBModel.transaction(async () => {
          await write();
          ids = (await DBModel.execute('SELECT id FROM unknown_own WHERE n = 0 ORDER BY id')).rows.map((r) => String(r.id));
          throw new Back();
        }).catch((e: unknown) => { if (!(e instanceof Back)) throw e; });
        return ids;
      };
      for (const list of lists) {
        const [asList, each] = ['x.v IN (?, ?)', '(x.v = ? OR x.v = ?)'].map((of) => [`id IN (SELECT x.id FROM unknown_other x WHERE ${of})`, list] as never);
        expect(await left(() => Own.delete([asList]))).toEqual(await left(() => Own.delete([each])));
        expect(await left(() => Own.update([asList], [[Own.n, 1n]]))).toEqual(await left(() => Own.update([each], [[Own.n, 1n]])));
      }
    });
  });

  it('is of the column of the table it names, where two tables have one of the name', async () => {
    await DBModel.execute('DROP TABLE IF EXISTS unknown_own, unknown_other');
    await DBModel.execute('CREATE TABLE unknown_own (id BIGINT PRIMARY KEY, v VARCHAR(20), n BIGINT)');
    await DBModel.execute('CREATE TABLE unknown_other (id BIGINT PRIMARY KEY, v DECIMAL(40,20))');
    await DBModel.execute("INSERT INTO unknown_own VALUES (1, '1.5', 0), (2, '1.50', 0)");
    await DBModel.execute('INSERT INTO unknown_other VALUES (1, 1.5), (2, 1.50000000000000001)');
    const join: SelectOptions = { ...joined, join: 'JOIN unknown_other x ON x.id = unknown_own.id' };
    expect(await found(['unknown_own.v IN (?, ?)', ['1.5', '9']], join)).toEqual(['1']);
    expect(await found(['x.v IN (?, ?)', ['1.5', '9']], join)).toEqual(['1']);
  });

  it('of tuples, and of a value compared with columns', async () => {
    for (const table of ['unknown_own', 'unknown_other']) {
      await DBModel.execute(`DROP TABLE IF EXISTS ${table}`);
      await DBModel.execute(`CREATE TABLE ${table} (id BIGINT PRIMARY KEY, at DATETIME, n BIGINT, v DECIMAL(40,20), s VARCHAR(40))`);
      await DBModel.execute(`INSERT INTO ${table} VALUES (1, '2026-01-02 03:04:05', 1, 0.1, '${NOON}'), (2, '2026-01-02 12:04:05', 1, 0.10000000000000001, '2026-01-02 03:04:05'), (3, '2021-01-01', 1, 5, 'x')`);
    }
    const x: SelectOptions = { ...joined, join: 'JOIN unknown_other x ON x.id = unknown_own.id' };
    const OLD = '2020-01-01T00:00:00+00:00';
    for (const [list, each, values, given, options] of [
      ['(at, n) IN ((?, 1), (?, ?))', '((at = ? AND n = 1) OR (at = ? AND n = ?))', [NOON, OLD, 1], undefined, { order: 'id' }],
      ['n = ? AND (at, id) IN ((?, ?), (?, ?)) AND id < ?', 'n = ? AND ((at = ? AND id = ?) OR (at = ? AND id = ?)) AND id < ?', [1, NOON, 1, OLD, 1, 9], undefined, { order: 'id' }],
      ['? IN (x.at, x.s)', '(x.at = ? OR x.s = ?)', [NOON, NOON], [NOON], x], ['? IN (x.v, x.n)', '(x.v = ? OR x.n = ?)', ['0.1', '0.1'], ['0.1'], x],
    ] as [string, string, unknown[], unknown[] | undefined, SelectOptions][]) {
      expect(await found([list, given ?? values], options), list).toEqual(await found([each, values], options));
      if (!list.startsWith('n = ')) expect(await found([list.replace(' IN ', ' NOT IN '), given ?? values], options), `not ${list}`).toEqual(await found([`NOT ${each}`, values], options));
    }
    expect(await found(['? IN (x.v, x.n)', '0.1'], x)).toEqual(['1']);
  });

  it('a time with an offset in a list written out, of a column declared as one of times', async () => {
    await DBModel.execute('DROP TABLE IF EXISTS unknown_own');
    await DBModel.execute('CREATE TABLE unknown_own (id BIGINT PRIMARY KEY, at DATETIME, n BIGINT)');
    await DBModel.execute("INSERT INTO unknown_own VALUES (1, '2026-01-02 03:04:05', 0), (2, '2026-01-02 12:04:05', 0)");
    const order = { order: 'id' };
    expect(await found(['at IN (?, ?)', [NOON, '2020-01-01 00:00:00']], order)).toEqual(['1']);
    expect(await found(['at NOT IN (?, ?)', [NOON, '2020-01-01 00:00:00']], order)).toEqual(['2']);
    expect(await found(['unknown_own.at IN (?, ?) AND n = ?', [NOON, null, 0]], order)).toEqual(['1']);
  });

  it('a quoted text and a comment beside a list stay as they are written', async () => {
    const TEXTS = ['x AND (v) IN z', '(v) IN (1)', 'a OR (v) BETWEEN b', 'WHERE (v)', "it's AND (v) IN y", 'x\\ AND (v) IN z', "x\\' AND (v) IN z"];
    const quote = (text: string, by: string, escape: string): string => by + text.replaceAll('\\', '\\\\').replaceAll(by, escape + by) + by;
    for (const [i, text] of TEXTS.entries()) {
      await DBModel.execute('DROP TABLE IF EXISTS unknown_own');
      await DBModel.execute('CREATE TABLE unknown_own (id BIGINT PRIMARY KEY, v DECIMAL(40,20), s VARCHAR(40))');
      await DBModel.transaction(() => DBModel.execute('INSERT INTO unknown_own VALUES (1, 1.5, ?), (2, 1.5, ?), (3, 1.50000000000000001, ?)', [text, 'other', text]));
      for (const by of ["'", '"']) for (const escape of [by, '\\']) for (const list of ['v IN (?, ?)', '(v) IN (?, ?)']) {
        const [is, isNot] = ['=', '<>'].map((op) => `s ${op} ${quote(text, by, escape)} AND ${list}`);
        expect(await found([is, ['1.5', '9.25']], { select: 'id', order: 'id' }), `${i} ${is}`).toEqual(['1']);
        expect(await found([isNot, ['1.5', '9.25']], { select: 'id', order: 'id' }), `${i} ${isNot}`).toEqual(['2']);
      }
    }
    for (const comment of ["/* it's AND (v) IN */", '-- AND (v) IN\n', "# it's AND (v) IN\n"]) expect(await found([`s = 'other' AND ${comment} (v) IN (?, ?)`, ['1.5', '9.25']], { select: 'id', order: 'id' }), comment).toEqual(['2']);
  });
});
