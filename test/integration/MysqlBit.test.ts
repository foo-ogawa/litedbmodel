/**
 * A MySQL `BIT(1)` column declared boolean, and a `BIT(n)` column declared an integer, hold the value that is read and
 * written: by `DBModel` and by the generated code.
 */
import 'reflect-metadata';
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as mysql from 'mysql2/promise';
import { DBModel, closeAllPools, column, model } from '../../src';
import { PooledAsyncContext, mysqlConnectionPool, mysqlDeboxPoolOptions } from '../../src/scp';
import { executeAsync } from '../../src/scp/exec-context';
import { leafHandlersAsync } from '../../src/scp/leaves';
import { generatedModule } from '../helpers/generated-module';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';
import { request } from '../helpers/requests';
import { Bit } from '../scp/bit-models';

const pool = mysql.createPool({ ...mysqlConfig, ...mysqlDeboxPoolOptions } as never);
afterAll(async () => { await Promise.all([pool.end(), closeAllPools()]); });

const raw = async (sql: string): Promise<Record<string, unknown>[]> => (await pool.query(sql))[0] as Record<string, unknown>[];

const saved = async (): Promise<unknown[]> =>
  (await raw('SELECT flag + 0 AS flag, bits + 0 AS bits, CAST(wide + 0 AS CHAR) AS wide FROM scp_bit ORDER BY id'))
    .map((r) => [r.flag, r.bits, r.wide].map((v) => (v === null ? null : BigInt(v as number))));

const values = (rows: { flag?: boolean | null; bits?: bigint | null; wide?: bigint | null }[]): unknown[] =>
  rows.map((r) => [r.flag, r.bits, r.wide]);

const LARGEST = 2n ** 63n - 1n;
const SEEDED = [[true, 5n, LARGEST], [false, 0n, 0n], [null, null, null], [true, 255n, 1n]];

async function seed(): Promise<void> {
  await raw('DROP TABLE IF EXISTS scp_bit');
  await raw('CREATE TABLE scp_bit (id INT PRIMARY KEY, flag BIT(1), bits BIT(8), wide BIT(64))');
  await raw(`INSERT INTO scp_bit VALUES (1, b'1', 5, ${LARGEST}), (2, b'0', 0, 0), (3, NULL, NULL, NULL), (4, b'1', 255, 1)`);
}

@model('scp_bit_binary')
class BinaryAsNumberModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() code?: bigint | null;
}

@model('scp_bit_binary')
class BinaryAsBooleanModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.boolean() code?: boolean | null;
}

// @verifies COL-8
describe.skipIf(skipIntegrationTests)('MySQL: BIT columns by DBModel', () => {
  beforeAll(() => DBModel.setConfig(mysqlConfig));
  beforeEach(seed);
  afterAll(async () => { await raw('DROP TABLE IF EXISTS scp_bit'); });

  // The columns of a result are read one by one, and not all are those of its rows.
  it('reads each column as its own type, with two of one name and of the results of a procedure', async () => {
    await raw('DROP PROCEDURE IF EXISTS scp_bit_results');
    await raw("CREATE PROCEDURE scp_bit_results() BEGIN SELECT id, bits FROM scp_bit WHERE id = 1; SELECT 1.5 AS v, 'x' AS w UNION SELECT NULL, NULL; END");
    try {
      const read = (sql: string): Promise<unknown> => request(() => executeAsync(new PooledAsyncContext(mysqlConnectionPool(pool as never)), sql, []));
      expect(await read("SELECT id AS v, 1.5 AS v, bits AS w, 'x' AS w FROM scp_bit WHERE id = 1")).toEqual([{ v: '1.5', w: 'x' }]);
      expect(await read("SELECT 'x' AS v, id AS v, NULL AS w, bits AS w FROM scp_bit WHERE id = 1")).toEqual([{ v: 1n, w: Buffer.of(5) }]);
      expect((await read('CALL scp_bit_results()') as unknown[]).slice(0, 2)).toEqual([[{ id: 1n, bits: Buffer.of(5) }], [{ v: '1.5', w: 'x' }, { v: null, w: null }]]);
    } finally {
      await raw('DROP PROCEDURE scp_bit_results');
    }
  });

  it('reads an integer over 2^53 as it is on a pool the application opened without the options for it', async () => {
    const plain = mysql.createPool({ ...mysqlConfig } as never);
    try {
      const sql = 'SELECT 9007199254740993 AS v, 18446744073709551615 AS w';
      const conn = await mysqlConnectionPool(plain as never).acquire();
      for (const as of [undefined, { json: 'text' }] as const) expect(await conn.execute(sql, [], as as never)).toEqual([{ v: 9007199254740993n, w: 18446744073709551615n }]);
      const made = { ofCells: (_: string[], parse: ((cell: never) => unknown)[]) => (cells: never[]) => cells.map((cell, i) => parse[i](cell)) };
      expect(await conn.execute(sql, [], { record: made } as never)).toEqual([[9007199254740993n, 18446744073709551615n]]);
      expect(await request(() => executeAsync(new PooledAsyncContext(mysqlConnectionPool(plain as never)), sql, []))).toEqual([{ v: 9007199254740993n, w: 18446744073709551615n }]);
    } finally {
      await plain.end();
    }
  });

  it('reads the values they hold', async () => {
    expect(values(await Bit.find([], { order: Bit.id.asc() }))).toEqual(SEEDED);
    expect(values([(await Bit.findOne([[Bit.id, 1n]]))!])).toEqual([SEEDED[0]]);
  });

  it('finds by the values they hold', async () => {
    expect((await Bit.find([[Bit.flag, true]], { order: Bit.id.asc() })).map((r) => r.id)).toEqual([1n, 4n]);
    expect((await Bit.find([[Bit.flag, false], [Bit.bits, 0n]])).map((r) => r.id)).toEqual([2n]);
    expect((await Bit.find([[Bit.bits, [5n, 255n]]], { order: Bit.id.asc() })).map((r) => r.id)).toEqual([1n, 4n]);
    expect((await Bit.find([[Bit.wide, LARGEST]])).map((r) => r.id)).toEqual([1n]);
  });

  it('writes the values they are given', async () => {
    await Bit.transaction(async () => {
      await Bit.create([[Bit.id, 5n], [Bit.flag, true], [Bit.bits, 7n], [Bit.wide, LARGEST]]);
      await Bit.createMany([
        [[Bit.id, 6n], [Bit.flag, false], [Bit.bits, 1n], [Bit.wide, 7n]],
        [[Bit.id, 7n], [Bit.flag, true], [Bit.bits, 200n], [Bit.wide, 0n]],
      ]);
      await Bit.update([[Bit.id, 1n]], [[Bit.flag, false], [Bit.bits, 7n], [Bit.wide, 9n]]);
      await Bit.updateMany([[[Bit.id, 2n], [Bit.flag, true], [Bit.bits, 8n]], [[Bit.id, 4n], [Bit.flag, false], [Bit.bits, 9n]]], { keyColumns: Bit.id });
    });
    expect(await saved()).toEqual([
      [0n, 7n, 9n], [1n, 8n, 0n], [null, null, null], [0n, 9n, 1n],
      [1n, 7n, LARGEST], [0n, 1n, 7n], [1n, 200n, 0n],
    ]);
  });

  it('fails for a value past the int range', async () => {
    await raw("UPDATE scp_bit SET wide = b'1111111111111111111111111111111111111111111111111111111111111111' WHERE id = 1");
    await expect(Bit.find([[Bit.id, 1n]])).rejects.toThrow();
  });

  it('a BINARY column declared an integer or a boolean still fails', async () => {
    await raw('DROP TABLE IF EXISTS scp_bit_binary');
    await raw("CREATE TABLE scp_bit_binary (id INT PRIMARY KEY, code BINARY(1))");
    await raw("INSERT INTO scp_bit_binary VALUES (1, x'01')");
    await expect(BinaryAsNumberModel.find([])).rejects.toThrow('unexpected driver JS type object');
    await expect(BinaryAsBooleanModel.find([])).rejects.toThrow('unexpected driver JS type object');
    await raw('DROP TABLE scp_bit_binary');
  });
});

interface BitRow { id: bigint; flag: boolean | null; bits: bigint | null; wide: bigint | null }
interface Bits {
  all(): Promise<BitRow[]>;
  matching(i: { flag: boolean; bits: number }): Promise<BitRow[]>;
}

// @verifies COL-8
describe.skipIf(skipIntegrationTests)('MySQL: BIT columns by the generated code', () => {
  let bits: Bits;
  beforeAll(async () => {
    const { module } = await generatedModule<Bits>({ source: resolve(__dirname, '../scp/bit-models.ts'), behavior: 'Bits', dialect: 'mysql' });
    const methods = module.bindJsonAsync(leafHandlersAsync({ execAsync: new PooledAsyncContext(mysqlConnectionPool(pool as never)), dialect: 'mysql' }));
    bits = { all: () => request(() => methods.all()), matching: (i) => request(() => methods.matching(i)) };
  }, 120_000);
  beforeEach(seed);
  afterAll(async () => { await raw('DROP TABLE IF EXISTS scp_bit'); });

  it('reads the values they hold', async () => {
    expect(values(await bits.all())).toEqual(SEEDED);
  });

  it('finds by the values they hold', async () => {
    expect((await bits.matching({ flag: true, bits: 255 })).map((r) => r.id)).toEqual([4n]);
  });
});
