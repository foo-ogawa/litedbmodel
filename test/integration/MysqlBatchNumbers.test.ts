/**
 * MySQL: `create`, `createMany` and their upserts send the rows as ONE JSON param. A number has to arrive as it is, or be
 * refused as the same number bound to a `?` is: never another number, and never NULL.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, closeAllPools, column, model, type ColumnsOf } from '../../src';
import { mysqlUpdateManyJson } from '../../src/scp/makesql/json-batch';
import { columnSqlType } from '../../src/scp/decorator-adapter';
import { compileWriteNode } from '../../src/scp/makesql/tx';
import { prepareSql } from '../../src/scp/leaves';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';

@model('mysql_batch_numbers')
class NumberModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.number() d?: number | null;
  @column.number() f?: number | null;
  @column.decimal() w?: string | null;
  @column.bigint() i?: bigint | null;
  @column.bigint() u?: bigint | null;
  @column.text() s?: string | null;
  @column.bigint() bits?: bigint | null;
}
const Row = NumberModel as typeof NumberModel & ColumnsOf<NumberModel>;
const COLUMNS = ['d', 'f', 'w', 'i', 'u', 's', 'bits'] as const;
type Column = (typeof COLUMNS)[number];

/** Fractions of every kind, the same on every run (xorshift). */
function fractions(count: number): number[] {
  let x = 88172645463325252n;
  const next = (): number => {
    x ^= BigInt.asUintN(64, x << 13n);
    x ^= x >> 7n;
    x ^= BigInt.asUintN(64, x << 17n);
    return Number(x % 2n ** 53n) / 2 ** 53;
  };
  return Array.from({ length: count }, (_, n) => (n % 2 === 0 ? next() : next() * 10 ** Math.floor(next() * 40 - 20)));
}

/** Whole numbers at the edges of the types, and past them. */
const WHOLE: (bigint | number)[] = [
  0, 7, -7, 2 ** 53, 9007199254740993n, 2n ** 63n - 1n, 2n ** 63n, 2n ** 64n - 2n, 2n ** 64n - 1n, 2n ** 64n, -(2n ** 63n), -(2n ** 63n) - 1n, -(2n ** 64n),
  2 ** 63, -(2 ** 63), 1e18, 1e19, 1e20, -1e20, 123456789012345680000, 1e21, 1e34, 1e35, 1e40, 1e300, -1e300, 10n ** 40n,
];
const SMALL = [1.5, 0.1, 0.1 + 0.2, 1e-13, 1e-30, 1e-31, 5e-324];

// @verifies SQL-2
describe.skipIf(skipIntegrationTests)('MySQL: numbers in a batch write', () => {
  const raw = (sql: string, params: unknown[] = []) => DBModel.transaction(async () => (await DBModel.execute(sql, params)).rows as Record<string, unknown>[]);
  beforeAll(async () => {
    DBModel.setConfig(mysqlConfig);
    await raw('DROP TABLE IF EXISTS mysql_batch_numbers');
    await raw('CREATE TABLE mysql_batch_numbers (id BIGINT PRIMARY KEY, d DOUBLE, f FLOAT, w DECIMAL(65,30), i BIGINT, u BIGINT UNSIGNED, s VARCHAR(400), bits BIT(8))');
  });
  beforeEach(() => raw('DELETE FROM mysql_batch_numbers'));
  afterAll(async () => {
    await raw('DROP TABLE IF EXISTS mysql_batch_numbers');
    await closeAllPools();
  });

  const text = (c: Column): string => `CAST(${c === 'bits' ? 'bits + 0' : c} AS CHAR(500))`;
  const at = (id: number, c: Column, v: unknown) => [[Row.id, BigInt(id)], [Row[c], v]] as never;
  const upsert = { onConflict: Row.id, onConflictUpdate: 'all' } as never;

  it.each(['d', 'f', 'w', 's'] as const)('saves each fraction of a list as a `?` does, in %s', async (c) => {
    const values = fractions(600);
    const [bound, wrote, over] = [0, 1000, 2000];
    await raw(`INSERT INTO mysql_batch_numbers (id, ${c}) VALUES ${values.map(() => '(?, ?)').join(', ')}`, values.flatMap((v, n) => [bound + n, v]));
    await raw(`INSERT INTO mysql_batch_numbers (id) VALUES ${values.map(() => '(?)').join(', ')}`, values.map((_, n) => over + n));
    await DBModel.transaction(async () => {
      await Row.createMany(values.map((v, n) => at(wrote + n, c, v)));
      await Row.createMany(values.map((v, n) => at(over + n, c, v)), upsert);
    });
    const saved = await raw(`SELECT id, ${c} + 0 AS v FROM mysql_batch_numbers ORDER BY id`);
    const from = (first: number) => saved.filter((r) => Number(r.id) >= first && Number(r.id) < first + 1000).map((r) => String(r.v));
    expect(from(wrote)).toEqual(from(bound));
    expect(from(over)).toEqual(from(bound));
  });

  it.each(COLUMNS)('saves a number, or refuses it, as a `?` does, in %s', async (c) => {
    const literal = (v: bigint | number) => (typeof v === 'bigint' ? raw(`INSERT INTO mysql_batch_numbers (id, ${c}) VALUES (0, ${v})`) : raw(`INSERT INTO mysql_batch_numbers (id, ${c}) VALUES (0, ?)`, [v]));
    const WAYS: Record<string, (v: unknown) => Promise<unknown>> = {
      create: (v) => Row.create(at(0, c, v)),
      'create over a row': (v) => Row.create(at(0, c, v), upsert),
      'createMany with a whole number': (v) => Row.createMany([at(1, c, 1), at(0, c, v)]),
      'createMany with a fraction': (v) => Row.createMany([at(1, c, 1.5), at(0, c, v)]),
      'createMany with a null': (v) => Row.createMany([at(1, c, null), at(0, c, v)]),
      // The statement of a batch update whose caller has no declared types; one row leaves the column out.
      'update of a batch': async (v) => {
        await DBModel.execute('INSERT INTO mysql_batch_numbers (id) VALUES (0), (1), (2)');
        const records = [{ id: 0n, [c]: v }, { id: 1n, [c]: 1 }, { id: 2n }];
        const { sql, params } = mysqlUpdateManyJson({ tableName: 'mysql_batch_numbers', keyColumns: ['id'], updateColumns: [c], records, skipMap: new Map([[2, new Set([c])]]) });
        await DBModel.execute(sql, params);
      },
    };
    const outcome = async (write: () => Promise<unknown>): Promise<string> => {
      await raw('DELETE FROM mysql_batch_numbers');
      try {
        await write();
      } catch {
        return 'refused';
      }
      const [row] = await raw(`SELECT ${text(c)} AS v FROM mysql_batch_numbers WHERE id = 0`);
      return row === undefined ? 'no row' : row.v === null ? 'NULL' : String(row.v).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
    };
    for (const v of [...WHOLE, ...SMALL, -0]) {
      const bound = await outcome(() => literal(v));
      const wrote: Record<string, string> = {};
      for (const [name, write] of Object.entries(WAYS)) wrote[name] = await outcome(() => DBModel.transaction(() => write(v)));
      expect(wrote, String(v)).toEqual(Object.fromEntries(Object.keys(WAYS).map((name) => [name, bound])));
    }
  });

  it('a fraction in a column of text has no more zeros than it was written with', async () => {
    const values = [1.5, -0.1, 0.1 + 0.2, 1e-13, 123456.789, 1e20];
    for (const [n, v] of values.entries()) await DBModel.transaction(() => Row.create(at(n, 's', v)));
    expect((await raw('SELECT s FROM mysql_batch_numbers ORDER BY id')).map(({ s }) => s)).toEqual(['1.5', '-0.1', '0.30000000000000004', '0.0000000000001', '123456.789', '100000000000000000000']);
  });

  it('updateMany keeps an integer past 2^53 beside a number with an exponent', async () => {
    const values = [2n ** 64n - 2n, 1e-7, 1e30, -(2n ** 63n), null, 7];
    await raw('INSERT INTO mysql_batch_numbers (id) VALUES (0), (1), (2), (3), (4), (5)');
    await DBModel.transaction(() => Row.updateMany(values.map((v, n) => at(n, 'w', v)), { keyColumns: Row.id } as never));
    const saved = await raw('SELECT CAST(w AS CHAR) AS w FROM mysql_batch_numbers ORDER BY id');
    expect(saved.map(({ w }) => (w === null ? null : String(w).replace(/\.0+$|(\.\d*[1-9])0+$/, '$1')))).toEqual(['18446744073709551614', '0.0000001', '1' + '0'.repeat(30), '-9223372036854775808', null, '7']);
  });

  it.each([NaN, Infinity, -Infinity])('refuses %s, which MySQL has no value for', async (v) => {
    await expect(DBModel.transaction(() => Row.createMany([at(0, 'd', v), at(1, 'd', 1)]))).rejects.toThrow(`MySQL has no value for ${v}`);
    await expect(DBModel.transaction(() => Row.create(at(0, 's', v)))).rejects.toThrow(`MySQL has no value for ${v}`);
  });

  /** What a decorator declares, the values of it, and the columns it is put on. `@column.number()` states no SQL type. */
  const NUMBERS = [0, 5, -7, 1.5, 2.5, 0.1, 0.1 + 0.2, 1 / 3, 1e-20 / 3, 983677.3516303403, 2 ** 53, 9007199254740993n, 2n ** 63n - 1n, 1e20, 1e34, 1e36, 1e300];
  const NUMERIC = ['BIGINT', 'INT', 'DOUBLE', 'FLOAT', 'DECIMAL(65,30)', 'DECIMAL(65,0)', 'DECIMAL(20,10)'];
  const DECLARED: [name: string, type: string, values: unknown[], on: string[]][] = [
    ['number', columnSqlType('v', {} as never), NUMBERS, NUMERIC],
    ['bigint', 'BIGINT', [0n, 5n, 53n, -7n, 9007199254740993n, 2n ** 63n - 1n, -(2n ** 63n)], [...NUMERIC, 'BIT(8)', 'VARCHAR(400)']],
    ['bigint', 'BIGINT', [0n, 5n, 53n, 9007199254740993n, 2n ** 63n - 1n], ['BIT(64)']],
    ['boolean', 'BOOLEAN', [true, false], [...NUMERIC, 'BIT(1)', 'VARCHAR(400)']],
    ['decimal', 'DECIMAL', ['0', '-1.5', '9'.repeat(35) + '.' + '1'.repeat(30), '9'.repeat(36), '9'.repeat(65), `0.${'0'.repeat(29)}1`], ['DECIMAL(65,30)', 'DECIMAL(65,0)', 'VARCHAR(400)']],
    ['text', 'TEXT', ['', '5', '1.50', 'é"\\'], ['VARCHAR(400)']],
  ];
  const GENERATED = DECLARED.flatMap(([name, type, values, on]) => on.map((physical) => ({ name, physical, type, values })));
  it.each(GENERATED)('the generated code saves a $name in a $physical, or refuses it, as a `?` does', async ({ physical, type, values }) => {
    const key = (_table: string, c: string) => (c === 'id' ? 'BIGINT' : type);
    const node = (component: string, ports: Record<string, string>) => compileWriteNode({ component, ports: { table: 'mysql_generated', batch: 'true', ...ports } } as never, 'mysql', key).sql;
    const insert = { 'values.id': 'id', 'values.v': 'v' };
    const statements = {
      createMany: node('Insert', insert),
      upsert: node('Insert', { ...insert, onConflict: 'id', onConflictAction: 'update' }),
      updateMany: node('Update', { 'key.id': 'id', 'set.v': 'v' }),
    };
    await raw('DROP TABLE IF EXISTS mysql_generated');
    await raw(`CREATE TABLE mysql_generated (id BIGINT PRIMARY KEY, v ${physical})`);
    const read = `SELECT CAST(${physical.startsWith('BIT') ? 'v + 0' : 'v'} AS CHAR(500)) AS v FROM mysql_generated`;
    const saved = async (write: () => Promise<unknown>): Promise<string> => {
      try {
        await write();
        // An integer updateMany writes to a column of text has the 30 zeros of its decimals.
        return String((await raw(read))[0].v).replace(/\.0{30}$/, '');
      } catch {
        return 'refused';
      }
    };
    for (const v of values) {
      await raw('DELETE FROM mysql_generated');
      const bound = await saved(() => raw('INSERT INTO mysql_generated VALUES (1, ?)', [v]));
      for (const [way, sql] of Object.entries(statements)) {
        await raw('DELETE FROM mysql_generated');
        if (way !== 'createMany') await raw('INSERT INTO mysql_generated (id) VALUES (1)');
        const sent = prepareSql({ sql, params: [[{ id: 1n, v }]], write: true } as never, 'mysql');
        expect([way, v, await saved(() => raw(sent.sql, sent.bound as unknown[]))]).toEqual([way, v, bound]);
      }
    }
    await raw('DROP TABLE mysql_generated');
  });

  it.each(['BIT(8)', 'BIT(64)'])('a %s whose column states no type refuses a batch update, and stores no character codes', async (physical) => {
    const { sql } = compileWriteNode({ component: 'Update', ports: { table: 'mysql_generated', batch: 'true', 'key.id': 'id', 'set.v': 'v' } } as never, 'mysql', (_table, c) => (c === 'id' ? 'BIGINT' : columnSqlType('v', {} as never)));
    await raw('DROP TABLE IF EXISTS mysql_generated');
    await raw(`CREATE TABLE mysql_generated (id BIGINT PRIMARY KEY, v ${physical})`);
    await raw('INSERT INTO mysql_generated VALUES (1, 9)');
    for (const v of [0, 5, 53, 1.5, 9007199254740993n, 1e-7, -1e-7, 1e21, 1.5e300]) {
      const sent = prepareSql({ sql, params: [[{ id: 1n, v }]], write: true } as never, 'mysql');
      await expect(raw(sent.sql, sent.bound as unknown[])).rejects.toThrow('Data too long');
    }
    await raw('DROP TABLE mysql_generated');
  });

  it('returns the keys it wrote, of many digits and with a fraction', async () => {
    @model('mysql_batch_keys')
    class KeyModel extends DBModel {
      @column.bigint({ primaryKey: true }) u?: bigint;
      @column.decimal({ primaryKey: true }) w?: string;
      @column.number() d?: number;
    }
    const Key = KeyModel as typeof KeyModel & ColumnsOf<KeyModel>;
    await raw('DROP TABLE IF EXISTS mysql_batch_keys');
    await raw('CREATE TABLE mysql_batch_keys (u BIGINT UNSIGNED, w DECIMAL(65,30), d DOUBLE, PRIMARY KEY (u, w))');
    const keys: [bigint, string][] = [[1n, '-0.000000000000000000000000000001'], [9007199254740993n, '12345678901234567890.5'], [2n ** 63n - 2n, '0.1'], [2n ** 63n - 1n, '0.1']];
    const written = await DBModel.transaction(() => Key.createMany(keys.map(([u, w], n) => [[Key.u, u], [Key.w, w], [Key.d, n + 0.1]]), { returning: true }));
    await raw('DROP TABLE mysql_batch_keys');
    expect(written?.values.map(([u, w]) => [BigInt(u as never), String(w).replace(/0+$/, '')])).toEqual(keys);
  });
});
