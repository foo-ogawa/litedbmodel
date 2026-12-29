/**
 * The leaves that take the body as a function (`transaction` / `transactionAsync` / `withWriter` /
 * `withWriterAsync`), called as a generated module calls them: the body throws the failure of a leaf it calls as
 * an `OP_FAILED` failure whose `cause` is the leaf's failure. The PostgreSQL and MySQL cases run on the live PG
 * (:5433) and MySQL (:3307).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Database from 'better-sqlite3';
import { Pool, type PoolClient } from 'pg';
import mysql from 'mysql2/promise';
import { PooledAsyncContext, pgConnectionPool, mysqlConnectionPool, contextForDriver } from '../../src/scp';
import { leafHandlers, leafHandlersAsync, transactionOptionsOf } from '../../src/scp/leaves';
import { resolveTxOptions } from '../../src/scp/tx-options';

const PG = {
  host: process.env.TEST_DB_HOST || 'localhost',
  port: parseInt(process.env.TEST_DB_PORT || '5433', 10),
  database: process.env.TEST_DB_NAME || 'testdb',
  user: process.env.TEST_DB_USER || 'testuser',
  password: process.env.TEST_DB_PASSWORD || 'testpass',
};
const MY = {
  host: process.env.TEST_MYSQL_HOST || '127.0.0.1',
  port: parseInt(process.env.TEST_MYSQL_PORT || '3307', 10),
  database: process.env.TEST_MYSQL_DB || 'testdb',
  user: process.env.TEST_MYSQL_USER || 'testuser',
  password: process.env.TEST_MYSQL_PASSWORD || 'testpass',
  connectionLimit: 8,
};
const TBL = 'fn_leaf_ts';

let pgPool: Pool;
let myPool: mysql.Pool;

beforeAll(async () => {
  pgPool = new Pool(PG);
  await pgPool.query('SELECT 1');
  myPool = mysql.createPool(MY);
  await myPool.query('SELECT 1');
});

afterAll(async () => {
  await pgPool?.end().catch(() => undefined);
  await myPool?.end().catch(() => undefined);
}, 20000);


/** The failure a generated module throws for a leaf that failed: `OP_FAILED`, the leaf's failure as the cause. */
function opFailed(e: unknown): Error {
  return Object.assign(new Error(e instanceof Error ? e.message : String(e), { cause: e }), { code: 'OP_FAILED' });
}

const noOptions = { retryDuration: null, retryLimit: null, retryOnError: null, rollbackOnly: null };

/** The other transaction of a deadlock: its own connection, holding rows 2..5 until it writes row 1 and commits. */
interface Other {
  writeRow1(): Promise<void>;
}

/**
 * A deadlock in the first attempt: the body runs again with its argument computed again, and commits. The other
 * transaction holds four rows, so the database undoes the body's transaction, the smaller one.
 */
async function deadlockRetried(
  dialect: 'postgres' | 'mysql',
  ctx: PooledAsyncContext,
  admin: (sql: string) => Promise<Array<Record<string, unknown>>>,
  other: () => Promise<Other>,
): Promise<{ firstFailure: unknown }> {
  for (const sql of [`DROP TABLE IF EXISTS ${TBL}`, `CREATE TABLE ${TBL} (id INT PRIMARY KEY, v INT NOT NULL)`, `INSERT INTO ${TBL} (id, v) VALUES (1, 0), (2, 0), (3, 0), (4, 0), (5, 0)`]) {
    await admin(sql);
  }
  const holder = await other();
  const leaves = leafHandlersAsync({ execAsync: ctx, dialect });
  let attempts = 0;
  let firstFailure: unknown;
  let otherDone: Promise<void> | undefined;
  const value = await leaves.transaction(async () => {
    const by = BigInt(++attempts);
    try {
      await leaves.writeSQL(`UPDATE ${TBL} SET v = v + ? WHERE id = 1`, [by], '', '', 0n, 0n, null);
      if (by === 1n) otherDone = holder.writeRow1();
      await leaves.writeSQL(`UPDATE ${TBL} SET v = v + 1 WHERE id = 2`, [], '', '', 0n, 0n, null);
    } catch (e) {
      firstFailure ??= e;
      throw opFailed(e);
    }
    return by;
  }, null, { ...noOptions, retryDuration: 10n } as never);
  await otherDone;
  expect([attempts, value]).toEqual([2, 2n]);
  const rows = await admin(`SELECT id, v FROM ${TBL} WHERE id IN (1, 2) ORDER BY id`);
  expect(rows.map((r) => Number(r.v))).toEqual([102, 11]);
  await admin(`DROP TABLE IF EXISTS ${TBL}`);
  return { firstFailure };
}

// @verifies GEN-3, TX-10-01, TX-15
describe('the transaction leaf (LIVE)', () => {
  // @verifies FR-032-02
  it('PG: a deadlock (40P01) runs the body again, with its argument computed again', async () => {
    const ctx = new PooledAsyncContext(pgConnectionPool(pgPool as never));
    const { firstFailure } = await deadlockRetried('postgres', ctx, async (sql) => (await pgPool.query(sql)).rows, async () => {
      const client: PoolClient = await pgPool.connect();
      await client.query('BEGIN');
      // PostgreSQL aborts the transaction whose check finds the cycle: only the body's checks in time.
      await client.query("SET LOCAL deadlock_timeout = '10s'");
      await client.query(`UPDATE ${TBL} SET v = v + 10 WHERE id IN (2, 3, 4, 5)`);
      return {
        async writeRow1() {
          try {
            await client.query(`UPDATE ${TBL} SET v = v + 100 WHERE id = 1`);
            await client.query('COMMIT');
          } finally {
            client.release();
          }
        },
      };
    });
    expect((firstFailure as { code?: string }).code).toBe('40P01');
  }, 30000);

  // @verifies FR-032-02
  it('MySQL: a deadlock (1213) runs the body again, with its argument computed again', async () => {
    const ctx = new PooledAsyncContext(mysqlConnectionPool(myPool as never));
    const { firstFailure } = await deadlockRetried('mysql', ctx, async (sql) => (await myPool.query(sql))[0] as Array<Record<string, unknown>>, async () => {
      const conn = await myPool.getConnection();
      await conn.query('BEGIN');
      await conn.query(`UPDATE ${TBL} SET v = v + 10 WHERE id IN (2, 3, 4, 5)`);
      return {
        async writeRow1() {
          try {
            await conn.query(`UPDATE ${TBL} SET v = v + 100 WHERE id = 1`);
            await conn.query('COMMIT');
          } finally {
            conn.release();
          }
        },
      };
    });
    expect((firstFailure as { errno?: number }).errno).toBe(1213);
  }, 30000);

  it('PG: a failure of the body that is not the database\'s comes out as it is, and nothing is saved', async () => {
    for (const sql of [`DROP TABLE IF EXISTS ${TBL}`, `CREATE TABLE ${TBL} (id INT PRIMARY KEY, v INT NOT NULL)`, `INSERT INTO ${TBL} (id, v) VALUES (1, 0)`]) {
      await pgPool.query(sql);
    }
    const ctx = new PooledAsyncContext(pgConnectionPool(pgPool as never));
    const leaves = leafHandlersAsync({ execAsync: ctx, dialect: 'postgres' });
    const overflow = Object.assign(new Error('integer overflow'), { code: 'INT_OVERFLOW' });
    const failure = await leaves.transactionAsync(async () => {
      await leaves.writeSQL(`UPDATE ${TBL} SET v = 5 WHERE id = 1`, [], '', '', 0n, 0n, null);
      throw overflow;
    }, null, null).catch((e: unknown) => e);
    expect(failure).toBe(overflow);
    expect((failure as { code: string }).code).toBe('INT_OVERFLOW');
    expect((await pgPool.query(`SELECT v FROM ${TBL}`)).rows.map((r) => r.v)).toEqual([0]);
    await pgPool.query(`DROP TABLE IF EXISTS ${TBL}`);
  }, 30000);
});

// @verifies GEN-3, TX-10-01
describe('the transaction leaf options', () => {
  it('a field left null (or no record) keeps the default of DBModel.transaction', () => {
    expect(resolveTxOptions(transactionOptionsOf(null))).toEqual(resolveTxOptions({}));
    expect(resolveTxOptions(transactionOptionsOf(noOptions as never))).toEqual({
      isolation: undefined, retryOnError: true, retryLimit: 3, retryDuration: 200, rollbackOnly: false,
    });
    expect(transactionOptionsOf({ ...noOptions, retryLimit: 5n, rollbackOnly: true, useWriterAfterTransaction: false } as never)).toEqual({ retryLimit: 5, rollbackOnly: true });
  });

  it('sync (bind): rollbackOnly yields the body result and saves nothing; withWriter yields the body result', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE ${TBL} (id INTEGER PRIMARY KEY, v INTEGER NOT NULL); INSERT INTO ${TBL} (id, v) VALUES (1, 0)`);
    const leaves = leafHandlers({ exec: contextForDriver(db), dialect: 'sqlite' });
    const write = (): bigint => leaves.writeSQL(`UPDATE ${TBL} SET v = 7 WHERE id = 1`, [], '', '', 0n, 0n, null);
    expect(leaves.transaction(write, null, { ...noOptions, rollbackOnly: true } as never)).toBe(1n);
    expect(db.prepare(`SELECT v FROM ${TBL}`).pluck().get()).toBe(0);
    expect(leaves.transactionAsync(write, null, null)).toBe(1n);
    expect(db.prepare(`SELECT v FROM ${TBL}`).pluck().get()).toBe(7);
    expect(leaves.withWriter(() => 'read')).toBe('read');
    db.close();
  });
});
