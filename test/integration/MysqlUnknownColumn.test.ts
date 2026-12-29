/**
 * MySQL: a list compared, in a condition written as text, with a column no declaration says the type of — one of a joined table, of an
 * alias or of a subquery — is of the rows its values find one by one, whatever the type of the column.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, model, type ColumnsOf, type SelectOptions } from '../../src';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';

@model('unknown_a')
class RowModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() n?: bigint;
}

const Rows = RowModel as typeof RowModel & ColumnsOf<RowModel>;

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
const PLACES: [string, string, SelectOptions][] = [
  ['an alias of a joined table', 'x.v', { join: 'JOIN unknown_b x ON x.id = unknown_a.id', select: 'unknown_a.id AS id', order: 'unknown_a.id' }],
  ['a joined table', 'unknown_b.v', { join: 'JOIN unknown_b ON unknown_b.id = unknown_a.id', select: 'unknown_a.id AS id', order: 'unknown_a.id' }],
  ['an alias of its own table', 't.v', { tableName: 'unknown_a AS t', select: 't.id AS id', order: 't.id' }],
  ['a subquery', 's.v', { join: 'JOIN (SELECT id, v FROM unknown_b) s ON s.id = unknown_a.id', select: 'unknown_a.id AS id', order: 'unknown_a.id' }],
];

describe.skipIf(skipIntegrationTests)('MySQL: a list and a column of no known type', () => {
  beforeAll(() => DBModel.setConfig(mysqlConfig));
  afterAll(async () => { await DBModel.execute('DROP TABLE IF EXISTS unknown_a, unknown_b'); await closeAllPools(); });

  describe.each(COLUMNS.flatMap(([type, rows, lists]) => ['', ', KEY (v)'].map((index) => [type, index, rows, lists] as const)))('%s%s', (type, index, rows, lists) => {
    beforeAll(async () => {
      for (const table of ['unknown_a', 'unknown_b']) {
        await DBModel.execute(`DROP TABLE IF EXISTS ${table}`);
        await DBModel.execute(`CREATE TABLE ${table} (id BIGINT PRIMARY KEY, v ${type}, n BIGINT DEFAULT 0${index})`);
        await DBModel.execute(`INSERT INTO ${table} (id, v) VALUES ${rows.map((v, i) => `(${i + 1}, '${v}')`).join(', ')}, (99, NULL)`);
      }
    });
    const found = async (condition: unknown[], options: SelectOptions): Promise<string[]> => (await RowModel.find([condition as never], options)).map((r) => String(r.id));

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
          ids = (await DBModel.execute('SELECT id FROM unknown_a WHERE n = 0 ORDER BY id')).rows.map((r) => String(r.id));
          throw new Back();
        }).catch((e: unknown) => { if (!(e instanceof Back)) throw e; });
        return ids;
      };
      for (const list of lists) {
        const [asList, each] = ['x.v IN (?, ?)', '(x.v = ? OR x.v = ?)'].map((of) => [`id IN (SELECT x.id FROM unknown_b x WHERE ${of})`, list] as never);
        expect(await left(() => RowModel.delete([asList]))).toEqual(await left(() => RowModel.delete([each])));
        expect(await left(() => RowModel.update([asList], [[Rows.n, 1n]]))).toEqual(await left(() => RowModel.update([each], [[Rows.n, 1n]])));
      }
    });
  });

  it('is of the column of the table it names, where two tables have one of the name', async () => {
    await DBModel.execute('DROP TABLE IF EXISTS unknown_a, unknown_b');
    await DBModel.execute('CREATE TABLE unknown_a (id BIGINT PRIMARY KEY, v VARCHAR(20), n BIGINT)');
    await DBModel.execute('CREATE TABLE unknown_b (id BIGINT PRIMARY KEY, v DECIMAL(40,20))');
    await DBModel.execute("INSERT INTO unknown_a VALUES (1, '1.5', 0), (2, '1.50', 0)");
    await DBModel.execute('INSERT INTO unknown_b VALUES (1, 1.5), (2, 1.50000000000000001)');
    const join: SelectOptions = { join: 'JOIN unknown_b x ON x.id = unknown_a.id', select: 'unknown_a.id AS id', order: 'unknown_a.id' };
    const found = async (text: string): Promise<string[]> => (await RowModel.find([[text, ['1.5', '9']] as never], join)).map((r) => String(r.id));
    expect(await found('unknown_a.v IN (?, ?)')).toEqual(['1']);
    expect(await found('x.v IN (?, ?)')).toEqual(['1']);
  });
});
