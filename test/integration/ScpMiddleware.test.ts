/**
 * The `execute` hooks of `DBModel.use` on the leaves of generated code over a pool of PostgreSQL: the async twin of
 * `test/scp/middleware.test.ts`.
 *
 * Requires live PG (:5433). Bring up: `npm run docker:livedb:up`.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { DBModel } from '../../src';
import { leafHandlersAsync, PooledAsyncContext, pgConnectionPool, transaction, type AsyncConnection, type AsyncConnectionPool } from '../../src/scp';
import { rawExecuteAsync } from '../../src/scp/raw';
import { pgConfig } from '../helpers/setup';
import { AS_GIVEN } from '../helpers/leaf-rows';

const TBL = 'scp_mw';
const pool = new Pool({ ...pgConfig, max: 8 } as never);

beforeAll(async () => {
  await pool.query(`DROP TABLE IF EXISTS ${TBL}`);
  await pool.query(`CREATE TABLE ${TBL} (id INTEGER PRIMARY KEY, val TEXT NOT NULL)`);
});
beforeEach(async () => { await pool.query(`TRUNCATE ${TBL}`); });
afterEach(() => DBModel.clearMiddlewares());
afterAll(async () => {
  await pool.query(`DROP TABLE ${TBL}`);
  await pool.end();
});

const Seen = (seen: string[]) =>
  DBModel.createMiddleware({
    execute: async (next, sql, params) => {
      seen.push(sql);
      return next(sql, params);
    },
  });

// @verifies MW-1-1, REQ-2
describe('an execute hook, on the statements of the leaves over a pool', () => {
  // @verifies CRUD-4-1
  it('is given the statements of a transaction, with its BEGIN and COMMIT', async () => {
    const ctx = new PooledAsyncContext(pgConnectionPool(pool as never));
    const { query, writeSQL } = leafHandlersAsync({ execAsync: ctx, dialect: 'postgres' });
    const seen: string[] = [];
    DBModel.use(Seen(seen));
    await transaction(ctx, async () => {
      expect(await writeSQL(`INSERT INTO ${TBL} (id, val) VALUES (?, ?)`, [1n, 'a'], 'T.create', '', 0, 0, null)).toBe(1n);
    });
    expect(await query(`SELECT val FROM ${TBL} WHERE id = ?`, [1n], 'T.find', ' AND ', 0, 1, null, ...AS_GIVEN)).toEqual([{ val: 'a' }]);
    expect(seen).toEqual(['BEGIN', `INSERT INTO ${TBL} (id, val) VALUES ($1, $2)`, 'COMMIT', `SELECT val FROM ${TBL} WHERE id = $1`]);
  });

  // @verifies CRUD-4-1
  it('is given the ROLLBACK, and what it throws at BEGIN or COMMIT fails the transaction', async () => {
    const ctx = new PooledAsyncContext(pgConnectionPool(pool as never));
    const { writeSQL } = leafHandlersAsync({ execAsync: ctx, dialect: 'postgres' });
    const insert = (id: bigint) => writeSQL(`INSERT INTO ${TBL} (id, val) VALUES (?, ?)`, [id, 'x'], 'T.create', '', 0, 0, null);
    const seen: string[] = [];
    let refused = '';
    DBModel.use(DBModel.createMiddleware({
      execute: async (next, sql, params) => {
        seen.push(sql);
        if (sql === refused) throw new Error(`refused ${sql}`);
        return next(sql, params);
      },
    }));
    await expect(transaction(ctx, async () => { await insert(1n); throw new Error('body'); })).rejects.toThrow('body');
    expect(seen).toEqual(['BEGIN', `INSERT INTO ${TBL} (id, val) VALUES ($1, $2)`, 'ROLLBACK']);
    seen.length = 0;
    await transaction(ctx, () => insert(4n), { rollbackOnly: true });
    expect(seen).toEqual(['BEGIN', `INSERT INTO ${TBL} (id, val) VALUES ($1, $2)`, 'ROLLBACK']);
    seen.length = 0;
    refused = 'BEGIN';
    await expect(transaction(ctx, () => insert(2n))).rejects.toThrow('refused BEGIN');
    expect(seen).toEqual(['BEGIN']);
    seen.length = 0;
    refused = 'COMMIT';
    await expect(transaction(ctx, () => insert(3n))).rejects.toThrow('refused COMMIT');
    expect(seen).toEqual(['BEGIN', `INSERT INTO ${TBL} (id, val) VALUES ($1, $2)`, 'COMMIT', 'ROLLBACK']);
    expect((await pool.query(`SELECT id FROM ${TBL}`)).rows).toEqual([]);
  });

  it('fails the statement with what it throws, which the transaction undoes', async () => {
    const ctx = new PooledAsyncContext(pgConnectionPool(pool as never));
    const { writeSQL } = leafHandlersAsync({ execAsync: ctx, dialect: 'postgres' });
    DBModel.use(DBModel.createMiddleware({
      execute: async (next, sql, params) => {
        await next(sql, params);
        throw new Error('refused');
      },
    }));
    await expect(transaction(ctx, () => writeSQL(`INSERT INTO ${TBL} (id, val) VALUES (?, ?)`, [2n, 'b'], 'T.create', '', 0, 0, null))).rejects.toThrow('refused');
    expect((await pool.query(`SELECT id FROM ${TBL}`)).rows).toEqual([]);
  });

  it('a statement written as text runs on the connection of its request, through the hook', async () => {
    const taken: string[] = [];
    const real = pgConnectionPool(pool as never);
    const writer: AsyncConnectionPool = {
      async acquire() { taken.push('writer'); return real.acquire(); },
      async release(conn: AsyncConnection, destroy?: boolean) { return real.release(conn, destroy); },
    };
    const ctx = new PooledAsyncContext(writer);
    const seen: string[] = [];
    DBModel.use(Seen(seen));
    expect((await rawExecuteAsync(ctx, `INSERT INTO ${TBL} (id, val) VALUES ($1, $2)`, [3, 'c'], { write: true })).rowCount).toBe(1);
    expect((await rawExecuteAsync(ctx, `SELECT val FROM ${TBL} WHERE id = $1`, [3])).rows).toEqual([{ val: 'c' }]);
    expect(seen).toEqual([`INSERT INTO ${TBL} (id, val) VALUES ($1, $2)`, `SELECT val FROM ${TBL} WHERE id = $1`]);
    expect(taken).toEqual(['writer']);
  });
});
