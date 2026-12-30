/**
 * How a transaction ends, on each database: the scenarios Go, Python, PHP and Rust run too, as far as their way of running a
 * statement has them. The database is this file's own.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { closeAllPools, DBModel, TransactionClosedError, type DBConfig } from '../../src';
import { request } from '../helpers/requests';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

const DATABASE = 'scp_transaction_end_ts';
const MYSQL: DBConfig = { ...mysqlConfig, user: process.env.TEST_MYSQL_ROOT_USER || 'root', password: process.env.TEST_MYSQL_ROOT_PASSWORD || 'testpass' };

// @verifies FR-039-01, FR-039-02, FR-039-03
describe.skipIf(skipIntegrationTests).each(['sqlite', 'postgres', 'mysql'] as const)('the end of a transaction on %s', (kind) => {
  let dir: string;
  const config = (database: string): DBConfig =>
    ({ sqlite: { driver: 'sqlite' as const, database: join(dir, `${database}.db`) }, postgres: { ...pgConfig, database }, mysql: { ...MYSQL, database } })[kind];

  /** The application's own connections, which are no part of the request of `DBModel`: a pool is that of its settings. */
  let Outside: typeof DBModel;
  const saved = async (): Promise<number[]> => (await request(() => Outside.execute('SELECT v FROM t ORDER BY v'))).rows.map((row) => Number(row.v));
  const insert = (v: number) => DBModel.execute(`INSERT INTO t (v) VALUES (${v})`);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lm-transaction-end-'));
    if (kind !== 'sqlite') {
      const Admin = DBModel.createDBBase(config(kind === 'postgres' ? pgConfig.database : 'mysql'));
      await request(async () => {
        await Admin.execute(`DROP DATABASE IF EXISTS ${DATABASE}${kind === 'postgres' ? ' WITH (FORCE)' : ''}`);
        await Admin.execute(`CREATE DATABASE ${DATABASE}`);
      });
    }
    Outside = DBModel.createDBBase({ ...config(DATABASE), max: 2 });
    await request(() => Outside.execute('CREATE TABLE t (v INTEGER)'));
    DBModel.setConfig(config(DATABASE));
  });

  afterEach(async () => {
    await closeAllPools();
    rmSync(dir, { recursive: true });
  });

  /** Runs `execute` instead of each statement from here to the end of the test. */
  const hook = (execute: (next: () => Promise<unknown>, sql: string) => Promise<unknown>): void => {
    const Hook = DBModel.createMiddleware({ execute: ((next: (sql: string, params?: unknown[]) => Promise<unknown>, sql: string, params?: unknown[]) => execute(() => next(sql, params), sql)) as never });
    DBModel.use(Hook);
    onTestFinished(() => { DBModel.removeMiddleware(Hook); });
  };

  // An INSERT that was sent would be saved: its connection is outside a transaction by then.
  // @verifies FR-039-01, FR-039-02
  it('a statement after the end fails, and is not sent', async () => {
    let end!: () => void;
    const ended = new Promise<void>((resolve) => { end = resolve; });
    await request(async () => {
      let late: Promise<unknown> | undefined;
      await DBModel.transaction(async () => {
        await insert(1);
        late = ended.then(() => insert(2)).then(() => undefined, (e: unknown) => e);
      });
      end();
      expect(await late).toBeInstanceOf(TransactionClosedError);
    });
    expect(await saved()).toEqual([1]);
  });

  // @verifies FR-039-03
  it('a COMMIT that a middleware does not pass on is no success', async () => {
    hook(async (next, sql) => (sql === 'COMMIT' ? { rows: [], rowCount: 0 } : next()));
    await expect(request(() => DBModel.transaction(() => insert(1)))).rejects.toThrow("did not pass 'COMMIT' on to the database");
    expect(await saved()).toEqual([]);
  });

  // A statement of SQLite has finished when its call returns.
  if (kind !== 'sqlite') {
    // @verifies FR-039-01
    it('a transaction with a statement that has not finished fails, and saves nothing', async () => {
      const slow = kind === 'postgres' ? 'INSERT INTO t SELECT 2 FROM pg_sleep(0.3)' : 'INSERT INTO t SELECT 2 + SLEEP(0.3)';
      const unfinished = request(() => DBModel.transaction(async () => {
        await insert(1);
        void DBModel.execute(slow);
      }));
      await expect(unfinished).rejects.toBeInstanceOf(TransactionClosedError);
      expect(await saved()).toEqual([]);
    });
  }
});
