/**
 * `bigintArray()`: the elements of a `BIGINT[]` column are `bigint`s, exact past the safe integers of a `number`, on every
 * database and in `DBModel` and the generated code alike.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { closeAllPools, DBModel } from '../../src';
import { configurePgDeboxTypeParsers, contextForConnection, leafHandlers, leafHandlersAsync, mysqlConnectionPool, mysqlDeboxPoolOptions, pgConnectionPool, PooledAsyncContext, transaction } from '../../src/scp';
import { connectionForDriver } from '../../src/scp/exec-context';
import { boundAndDirect, CONFIG, DIALECTS, type Dialect } from '../helpers/bound';
import { generatedModule, type Methods } from '../helpers/generated-module';
import { BigintArrays, BigintMethods } from '../scp/bigint-array-repo';

const TYPE: Record<Dialect, string> = { sqlite: 'TEXT', postgres: 'BIGINT[]', mysql: 'JSON' };
const ENDS = [-9223372036854775808n, -9007199254740993n, -1n, 0n, 9007199254740993n, 9223372036854775807n, null];
const SMALL = [1n, 2n];

async function seamOf(dialect: Dialect, file: string): Promise<{ methods: Methods; inTransaction(write: () => Promise<unknown>): Promise<unknown>; close(): Promise<unknown> }> {
  const source = resolve(__dirname, '../scp/bigint-array-repo.ts');
  const { module } = await generatedModule({ source, behavior: 'BigintMethods', dialect });
  if (dialect === 'sqlite') {
    const db = new Database(file);
    const methods = module.bind(leafHandlers({ exec: contextForConnection(connectionForDriver(db as never)), dialect })) as Methods;
    return { methods, inTransaction: async (write) => { db.exec('BEGIN'); await write(); db.exec('COMMIT'); }, close: async () => db.close() };
  }
  const { host, port, database, user, password } = CONFIG[dialect];
  const at = { host, port, database, user, password };
  if (dialect === 'postgres') configurePgDeboxTypeParsers(pg.types as never);
  const pool = dialect === 'postgres' ? new pg.Pool(at) : mysql.createPool({ ...at, allowPublicKeyRetrieval: true, ...mysqlDeboxPoolOptions } as never);
  const ctx = new PooledAsyncContext(dialect === 'postgres' ? pgConnectionPool(pool as never) : mysqlConnectionPool(pool as never));
  const methods = module.bindAsync(leafHandlersAsync({ execAsync: ctx, dialect })) as Methods;
  return { methods, inTransaction: (write) => transaction(ctx, write as () => Promise<unknown>, {}, dialect), close: () => pool.end() };
}

const closing: (() => Promise<unknown>)[] = [];
afterAll(async () => {
  await Promise.all(closing.map((close) => close()));
  await closeAllPools();
});

// @verifies COL-8-01, FR-011-01
describe.each(DIALECTS)('bigintArray() on %s', (dialect) => {
  it('writes and reads the ends of the 64-bit integers as they are, in DBModel and in the generated code', async () => {
    const path = join(tmpdir(), `bigint-array-${process.pid}.db`);
    DBModel.setConfig(dialect === 'sqlite' ? { driver: 'sqlite', database: path } : CONFIG[dialect]);
    await DBModel.execute('DROP TABLE IF EXISTS bigint_arrays');
    await DBModel.execute(`CREATE TABLE bigint_arrays (id INT PRIMARY KEY, ids ${TYPE[dialect]})`);
    try {
      await DBModel.transaction(async () => {
        await BigintArrays.create([[BigintArrays.id, 1n], [BigintArrays.ids, ENDS]]);
        await BigintArrays.create([[BigintArrays.id, 2n], [BigintArrays.ids, SMALL]]);
        await BigintArrays.update([[BigintArrays.id, 2n]], [[BigintArrays.ids, ENDS]]);
        await BigintArrays.createMany([[[BigintArrays.id, 3n], [BigintArrays.ids, ENDS]], [[BigintArrays.id, 4n], [BigintArrays.ids, SMALL]]]);
        await BigintArrays.updateMany([[[BigintArrays.id, 4n], [BigintArrays.ids, ENDS]]], { keyColumns: BigintArrays.id });
      });
      const seam = await seamOf(dialect, path);
      closing.push(seam.close);
      const { write, change, writeMany, changeMany, read } = seam.methods;
      await seam.inTransaction(async () => {
        await write({ row: { id: 5n, ids: ENDS } });
        await write({ row: { id: 6n, ids: SMALL } });
        await change({ row: { id: 6n, ids: ENDS } });
        await writeMany({ rows: [{ id: 7n, ids: ENDS }, { id: 8n, ids: SMALL }] });
        await changeMany({ rows: [{ id: 8n, ids: ENDS }] });
      });
      const expected = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => ({ id: BigInt(id), ids: ENDS }));
      const found = await BigintArrays.find([], { order: BigintArrays.id.asc() });
      expect(found.map((row) => ({ id: row.id, ids: row.ids }))).toEqual(expected);
      expect(await read({})).toEqual(expected);
      // A 64-bit value in a condition.
      if (dialect === 'postgres') expect((await BigintArrays.find([['? = ANY(ids)', 9223372036854775807n]])).length).toBe(expected.length);
    } finally {
      await DBModel.execute('DROP TABLE bigint_arrays');
    }
  }, 120_000);
});

// The methods called as the application wrote them, and with the generated code in their place, with a middleware and without one.
// @verifies GEN-8-1, COL-8-01
describe.each(DIALECTS)('bigintArray() called by the application, on %s', (dialect) => {
  const row = (id: bigint, ids: (bigint | null)[] = ENDS) => ({ id, ids });
  const past = { sqlite: `'[9223372036854775807,-9223372036854775808,null]'`, postgres: `'{9223372036854775807,-9223372036854775808,NULL}'`, mysql: `'[9223372036854775807,-9223372036854775808,null]'` }[dialect];
  boundAndDirect({
    source: 'test/scp/bigint-array-repo.ts',
    behavior: 'BigintMethods',
    target: BigintMethods,
    tables: ['bigint_arrays'],
    schema: () => ['DROP TABLE IF EXISTS bigint_arrays', `CREATE TABLE bigint_arrays (id INT PRIMARY KEY, ids ${TYPE[dialect]})`, `INSERT INTO bigint_arrays (id, ids) VALUES (8, ${past}), (9, NULL)`],
    calls: {
      read: [[]],
      write: [[row(1n)]],
      change: [[row(8n)], [row(8n, SMALL)]],
      writeMany: [[[row(1n), row(2n, SMALL)]]],
      changeMany: [[[row(8n), row(9n)]]],
    },
  }, dialect);
});

// A read outside a transaction takes a connection of the pool, where the rows are made as the generated code reads them.
// @verifies GEN-8-1, COL-8-01
describe.each(DIALECTS)('bigintArray() read outside a transaction, on %s', (dialect) => {
  const past = { sqlite: `'[9223372036854775807,-9223372036854775808,null]'`, postgres: `'{9223372036854775807,-9223372036854775808,NULL}'`, mysql: `'[9223372036854775807,-9223372036854775808,null]'` }[dialect];
  boundAndDirect({
    source: 'test/scp/bigint-array-repo.ts',
    behavior: 'BigintMethods',
    target: BigintMethods,
    tables: ['bigint_arrays'],
    schema: () => ['DROP TABLE IF EXISTS bigint_arrays', `CREATE TABLE bigint_arrays (id INT PRIMARY KEY, ids ${TYPE[dialect]})`, `INSERT INTO bigint_arrays (id, ids) VALUES (8, ${past})`],
    calls: { read: [[]] },
    outside: true,
  }, dialect);
});
