/** A SQL middleware that answers the statement ending a transaction instead of passing it on. */
import 'reflect-metadata';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { DBModel, closeAllPools, type DBConfig } from '../../src';
import { PooledAsyncContext, createMiddleware, mysqlConnectionPool, pgConnectionPool, rawExecuteAsync, transaction, use, type AsyncExecutionContext } from '../../src/scp';
import { mysqlConfig, pgConfig } from '../helpers/setup';

type Sql = (text: string) => Promise<{ rows: unknown[] }>;
interface Way { sql: Sql; run(body: () => Promise<unknown>, options?: { rollbackOnly?: boolean }): Promise<unknown>; close(): Promise<unknown> }

const model = (config: DBConfig): Way => {
  DBModel.setConfig({ ...config, max: 1 });
  return { sql: (text) => DBModel.execute(text) as ReturnType<Sql>, run: (body, options) => DBModel.transaction(body, options), close: closeAllPools };
};
const generated = (config: DBConfig): Way => {
  const { host, port, user, password, database } = config;
  const isMysql = config.driver === 'mysql';
  const pool = isMysql ? mysql.createPool({ host, port, user, password, database, connectionLimit: 1 }) : new pg.Pool({ host, port, user, password, database, max: 1 });
  const ctx = new PooledAsyncContext(isMysql ? mysqlConnectionPool(pool as mysql.Pool) : pgConnectionPool(pool as pg.Pool));
  return {
    sql: (text) => rawExecuteAsync(ctx as AsyncExecutionContext, text) as ReturnType<Sql>,
    run: (body, options) => transaction(ctx, body, options, isMysql ? 'mysql' : 'postgres'),
    close: () => pool.end(),
  };
};

describe.each([
  ['postgres, DBModel', model, pgConfig, 'SELECT pg_backend_pid() AS id'],
  ['postgres, generated code', generated, pgConfig, 'SELECT pg_backend_pid() AS id'],
  ['mysql, DBModel', model, mysqlConfig, 'SELECT CONNECTION_ID() AS id'],
  ['mysql, generated code', generated, mysqlConfig, 'SELECT CONNECTION_ID() AS id'],
] as const)('%s', (_name, open, config, connectionId) => {
  let way: Way;
  let other: Way;
  const ids = async (): Promise<number[]> => (await other.sql('SELECT id FROM answered_rows ORDER BY id')).rows.map((row) => Number((row as { id: unknown }).id));
  const connection = async (): Promise<number> => Number(((await way.sql(connectionId)).rows[0] as { id: unknown }).id);
  const during = async (hook: (next: (sql: string, params?: readonly unknown[]) => unknown, sql: string, params: readonly unknown[]) => unknown, run: () => Promise<unknown>): Promise<unknown> => {
    const off = use(createMiddleware({ execute: (next, sql, params) => hook(next, sql, params) }));
    try { return await run(); } finally { off(); }
  };
  beforeAll(async () => {
    other = generated(config);
    await other.sql('DROP TABLE IF EXISTS answered_rows');
    await other.sql('CREATE TABLE answered_rows (id INT PRIMARY KEY)');
  });
  beforeEach(async () => { await other.sql('TRUNCATE TABLE answered_rows'); way = open(config); });
  afterEach(() => way.close());
  afterAll(async () => { await other.sql('DROP TABLE answered_rows'); await other.close(); });

  const unsent = (end: string) => (next: (sql: string, params?: readonly unknown[]) => unknown, sql: string, params: readonly unknown[]): unknown => (sql === end ? { changes: 0, lastInsertRowid: 0 } : next(sql, params));
  const write = (id: number) => (): Promise<unknown> => way.sql(`INSERT INTO answered_rows (id) VALUES (${id})`).then(() => 'done');

  describe.each([['COMMIT', {}], ['ROLLBACK', { rollbackOnly: true }]] as const)('a %s that is not passed on', (end, options) => {
    it('the next transaction does not save what was written', async () => {
      const before = await connection();
      expect(await during(unsent(end), () => way.run(write(1), options))).toBe('done'); // what the middleware answered is believed
      await way.run(write(2));
      expect(await ids()).toEqual([2]);
      expect(await connection()).toBe(before);
    });

    it('a write after it is saved by itself', async () => {
      await during(unsent(end), () => way.run(write(1), options));
      await write(2)();
      expect(await ids()).toEqual([2]);
    });
  });

  it('a ROLLBACK that is not passed on after a failure: nothing is saved, and the failure is thrown', async () => {
    await expect(during(unsent('ROLLBACK'), () => way.run(async () => { await write(1)(); throw new Error('mine'); }))).rejects.toThrow('mine');
    await way.run(write(2));
    expect(await ids()).toEqual([2]);
  });

  it('a COMMIT that is passed on, as it is or changed: the connection is kept', async () => {
    const before = await connection();
    await during((next, sql, params) => next(sql === 'COMMIT' ? 'COMMIT /* traced */' : sql, params), () => way.run(() => way.sql('INSERT INTO answered_rows (id) VALUES (1)')));
    await way.run(() => way.sql('INSERT INTO answered_rows (id) VALUES (2)'));
    expect(await connection()).toBe(before);
    expect(await ids()).toEqual([1, 2]);
  });
});

it.each([['postgres', pgConfig], ['mysql', mysqlConfig]] as const)('%s: a connection of acquireConnection() is given back with no transaction open', async (_name, config) => {
  const other = generated(config);
  await other.sql('DROP TABLE IF EXISTS answered_rows');
  await other.sql('CREATE TABLE answered_rows (id INT PRIMARY KEY)');
  const way = model(config);
  try {
    const mine = await DBModel.acquireConnection();
    const off = use(createMiddleware({ execute: (next, sql, params) => (sql === 'COMMIT' ? { changes: 0, lastInsertRowid: 0 } : next(sql, params)) }));
    try { await DBModel.transaction(() => way.sql('INSERT INTO answered_rows (id) VALUES (1)'), { connection: mine }); } finally { off(); }
    mine.release();
    await way.run(() => way.sql('INSERT INTO answered_rows (id) VALUES (2)'));
    expect((await other.sql('SELECT id FROM answered_rows')).rows.map((row) => Number((row as { id: unknown }).id))).toEqual([2]);
  } finally {
    await way.close();
    await other.sql('DROP TABLE answered_rows');
    await other.close();
  }
});
