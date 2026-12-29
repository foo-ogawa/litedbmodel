/**
 * Several values in one statement take the rows, and store the values, that each of them does alone: keys of `updateMany()` and
 * tuples that mix texts and numbers, lists beside a null or another condition, ranges between a text and a number, columns whose type the declaration does not say or
 * that holds another one, and the keys of a relation.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, hasMany, Middleware, model } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

type Family = 'bigint' | 'date' | 'datetime' | 'decimal' | 'float' | 'passthrough' | 'text';
/** What a call takes: values of the column, or of it and of `n`, which is 1 in every row, or the ends of a range. */
type Way = 'between' | 'keys' | 'list' | 'other' | 'stored' | 'tuples';

const NEAR = ['1.5', '1.50000000000000001', '7', '7.00000000000000001'];
const TEXTS = ['1.5', '7', '07', '70', '10'];
const LONG = ['7', '9007199254740992', '9007199254740993'];
const NOON = new Date(2026, 0, 2, 12, 4, 5);
const CASES: [dialect: 'mysql' | 'postgres', type: string, family: Family, rows: string[], way: Way, values: unknown[], expected: string][] = [
  ['mysql', 'DECIMAL(40,20)', 'decimal', NEAR, 'keys', ['7', 1.5], '1,3'],
  ['mysql', 'DECIMAL(40,20)', 'text', NEAR, 'keys', [1.5], '1'],
  ['mysql', 'BIGINT', 'bigint', LONG, 'keys', [7n, 9007199254740993n, '9007199254740993'], '1,3'],
  ['mysql', 'BIGINT', 'passthrough', LONG, 'keys', [7n, 9007199254740993n], '1,3'],
  ['mysql', 'VARCHAR(40)', 'text', ['abc', '1.5', "it's", 'x'], 'tuples', ['abc', '1.5', "it's"], '1,2,3'],
  ['mysql', 'DECIMAL(40,20)', 'decimal', NEAR, 'tuples', ['1.5'], '1'],
  ['mysql', 'DECIMAL(40,20)', 'decimal', NEAR, 'tuples', ['1.5', 7n], '1,3'],
  ['mysql', 'DECIMAL(40,20)', 'text', NEAR, 'list', [1.5, null], '1'],
  ['mysql', 'DECIMAL(40,20)', 'text', NEAR, 'other', ['1.5', '7'], '1,3'],
  ['mysql', 'DECIMAL(40,20)', 'float', NEAR, 'other', ['1.5', '7'], '1,3'],
  ['mysql', 'DATETIME', 'text', ['2026-01-02 03:04:05', '2026-01-02 12:04:05'], 'other', ['2026-01-02T12:04:05+09:00', '2020-01-01 00:00:00'], '1'],
  ['mysql', 'DATETIME', 'datetime', ['2026-01-02 03:04:05', '2026-01-02 12:04:05'], 'keys', ['2026-01-02T12:04:05+09:00'], '1'],
  ['mysql', 'TIMESTAMP', 'datetime', ['2026-01-02 03:04:05', '2026-01-02 12:04:05', '2026-01-03 00:00:00'], 'keys', ['2026-01-02T12:04:05+09:00', '2026-01-03 00:00:00'], '1,3'],
  ['mysql', 'DATE', 'date', ['2026-01-02', '2026-01-03'], 'other', [NOON, NOON], '1'],
  ['mysql', 'BIGINT UNSIGNED', 'bigint', ['7', '18446744073709551614', '18446744073709551615'], 'list', ['18446744073709551614', null], '2'],
  ['mysql', 'VARCHAR(40)', 'decimal', TEXTS, 'between', ['7', 7], '2,3'],
  ['mysql', 'VARCHAR(40)', 'decimal', TEXTS, 'between', [1, '7'], '1,2,3'],
  ['mysql', 'VARCHAR(40)', 'decimal', TEXTS, 'between', ['0', 7], '1,2,3'],
  ['mysql', 'VARCHAR(40)', 'passthrough', TEXTS, 'between', ['1.5', 7], '1,2,3'],
  ['mysql', 'DECIMAL(40,20)', 'decimal', NEAR, 'between', ['1.5', 7], '1,2,3'],
  ['mysql', 'BIGINT', 'bigint', LONG, 'between', ['1.5', 9007199254740992n], '1,2'],
  ['mysql', 'BIGINT', 'bigint', LONG, 'between', [9007199254740993n, 1e30], '3'],
  ['mysql', 'BIT(8)', 'passthrough', ['5', '7'], 'list', [5n], '1'],
  ['mysql', 'VARCHAR(40)', 'passthrough', ['7', '07', '8'], 'list', [7], '1,2'],
  ['mysql', "ENUM('a','b','1')", 'text', [], 'stored', ['1', 1, 'a'], '1,1,a'],
  ['postgres', 'REAL', 'float', ['1.5', '0.1', '2'], 'tuples', [1.5, 0.1], '1,2'],
  ['postgres', 'TIMESTAMP(6)', 'passthrough', ['2026-01-02 03:04:05', '2026-01-02 12:04:05'], 'other', [NOON, NOON], '2'],
  ['postgres', 'TIMESTAMP(6)', 'text', ['2026-01-02 03:04:05', '2026-01-02 12:04:05'], 'other', [NOON, NOON], '2'],
];

// @verifies SQL-2, COND-13, COND-14, CRUD-5, CRUD-6
describe.skipIf(skipIntegrationTests).each([['mysql', mysqlConfig], ['postgres', pgConfig]] as const)('values of one statement on %s', (dialect, config) => {
  const Base = DBModel.createDBBase(config);
  const own = CASES.filter(([of]) => of === dialect);
  const table = (i: number): string => `one_by_one_${dialect}_${i}`;
  const drop = async (): Promise<void> => { for (const i of own.keys()) await Base.transaction(() => Base.execute(`DROP TABLE IF EXISTS ${table(i)}`)); };
  beforeAll(drop);
  afterAll(async () => {
    await drop();
    await closeAllPools();
  });

  it.each(own.map(([, type, family, rows, way, values, expected], i) => [`${type} declared ${family}: ${way} ${values.map(String).join(', ')}`, i, type, family, rows, way, values, expected] as const))('%s', async (_name, i, type, family, rows, way, values, expected) => {
    const declared = column[family] as typeof column.passthrough;
    for (const index of [false, true]) await Middleware.run(async () => {
      @model(table(i))
      class RowModel extends Base {
        @column.bigint({ primaryKey: true }) id?: bigint;
        @declared() v?: unknown;
        @column.bigint() n?: bigint;
      }
      @model(table(i))
      class KeyedModel extends Base {
        @column.bigint() id?: bigint;
        @declared({ primaryKey: true }) v?: unknown;
        @column.bigint() n?: bigint;
      }
      const [Row, Keyed] = [RowModel.asModel(), KeyedModel.asModel()];
      const ids = async (condition: string): Promise<string> => (await Base.execute(`SELECT id FROM ${table(i)} WHERE ${condition} ORDER BY id`)).rows.map((r) => String(r.id)).join();
      const seed = (): Promise<unknown> => Base.transaction(async () => {
        await Base.execute(`DROP TABLE IF EXISTS ${table(i)}`);
        await Base.execute(`CREATE TABLE ${table(i)} (id BIGINT PRIMARY KEY, v ${type}, n BIGINT)`);
        if (index) await Base.execute(`CREATE INDEX one_by_one_v_${dialect}_${i} ON ${table(i)} (v)`);
        for (const [at, value] of rows.entries()) await Base.execute(`INSERT INTO ${table(i)} VALUES (${at + 1}, ${type.startsWith('BIT') ? value : `'${value.replaceAll("'", "''")}'`}, 1)`);
      });
      await seed();
      if (way === 'stored') {
        await Base.transaction(() => Row.createMany(values.map((v, at) => [[Row.id, BigInt(at)], [Row.v, v]]) as never));
        expect((await Base.execute(`SELECT v FROM ${table(i)} ORDER BY id`)).rows.map((r) => r.v).join()).toBe(expected);
        return;
      }
      if (way === 'keys') {
        await Base.transaction(() => Keyed.updateMany(values.map((v) => [[Keyed.v, v], [Keyed.n, 9n]]) as never, { keyColumns: Keyed.v } as never));
        expect(await ids('n = 9')).toBe(expected);
        return;
      }
      const condition = (way === 'tuples' ? [[Row.v, Row.n], values.map((v) => [v, 1n])] : way === 'list' ? [Row.v, values] : way === 'between' ? ['v BETWEEN ? AND ?', values] : ['n = ? AND v IN (?, ?)', [1, ...values]]) as never;
      expect((await Row.find([condition], { select: 'id', order: 'id' })).map((r) => String(r.id)).join()).toBe(expected);
      await Base.transaction(() => Row.update([condition], [[Row.n, 9n]] as never));
      expect(await ids('n = 9')).toBe(expected);
      await seed();
      await Base.transaction(() => Row.delete([condition]));
      expect(await ids('1 = 1')).toBe(rows.map((_, at) => String(at + 1)).filter((id) => !expected.split(',').includes(id)).join());
      if (way !== 'other' && way !== 'between') return;
      await seed();
      const not = (way === 'between' ? ['v NOT BETWEEN ? AND ?', values] : ['n = ? AND v NOT IN (?, ?)', [1, ...values]]) as never;
      expect((await Row.find([not], { select: 'id', order: 'id' })).map((r) => String(r.id)).join()).toBe(rows.map((_, at) => String(at + 1)).filter((id) => !expected.split(',').includes(id)).join());
    });
  });

  // A DECIMAL of MySQL writes a number in one way and a column of texts in several, a NUMERIC of PostgreSQL with the zeros it was given.
  const KEYS: [parent: string, child: string, parents: string[], expected: string[]][] = dialect === 'mysql'
    ? [['VARCHAR(40)', 'VARCHAR(40)', ['1.5', '1.50', '1.500', '7'], ['1', '2', '', '3']], ['VARCHAR(40)', 'VARCHAR(40)', ['1.50'], ['2']], ['DECIMAL(10,2)', 'DECIMAL(10,4)', ['1.5', '7'], ['1,2', '3']], ['DECIMAL(10,2)', 'DECIMAL(10,2)', ['1.5'], ['1,2']]]
    : [['NUMERIC', 'NUMERIC', ['1.5', '1.50', '7.0'], ['1,2', '1,2', '3']], ['NUMERIC(10,2)', 'NUMERIC(10,4)', ['1.5'], ['1,2']]];
  it.each(KEYS)('a relation of keys declared decimal, %s to %s, of %j', async (parent, child, parents, expected) => {
    const [of, to] = [`one_by_one_${dialect}_parent`, `one_by_one_${dialect}_child`];
    @model(to)
    class ChildModel extends Base {
      @column.bigint({ primaryKey: true }) id?: bigint;
      @column.decimal() v?: string;
    }
    const Child = ChildModel.asModel();
    @model(of)
    class ParentModel extends Base {
      @column.bigint({ primaryKey: true }) id?: bigint;
      @column.decimal() v?: string;
      @hasMany(() => [Parent.v, Child.v], { order: () => Child.id.asc() }) declare children: Promise<ChildModel[]>;
      @hasMany(() => [Parent.v, Child.v], { order: () => Child.id.asc(), limit: 5 }) declare first: Promise<ChildModel[]>;
    }
    const Parent = ParentModel.asModel();
    await Middleware.run(async () => {
      await Base.transaction(async () => {
        for (const [table, type, values] of [[of, parent, parents], [to, child, ['1.5', '1.50', '7']]] as const) {
          await Base.execute(`DROP TABLE IF EXISTS ${table}`);
          await Base.execute(`CREATE TABLE ${table} (id BIGINT PRIMARY KEY, v ${type})`);
          for (const [i, v] of values.entries()) await Base.execute(`INSERT INTO ${table} VALUES (${i + 1}, '${v}')`);
        }
      });
      const rows = await Parent.find([], { order: 'id' });
      const ids = (some: ChildModel[]): string => some.map((r) => String(r.id)).join();
      expect(await Promise.all(rows.map(async (r) => ids(await r.children)))).toEqual(expected);
      expect(await Promise.all(rows.map(async (r) => ids(await r.first)))).toEqual(expected);
      await Base.transaction(async () => { for (const table of [of, to]) await Base.execute(`DROP TABLE ${table}`); });
    });
  });
});
