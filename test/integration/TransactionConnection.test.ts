/**
 * Every statement of a transaction runs on the connection it began on, also when the middlewares of its statements change while it is
 * open. PostgreSQL and MySQL, where a statement with a middleware and one without take their connections from different pools.
 */
import mysql from 'mysql2/promise';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, createMiddleware, DBModel, Middleware, type DBConfig } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

const TABLE = 'tx_connection';
const passing = createMiddleware({ execute: (next, sql, params) => next(sql, params) });

interface Outside {
  readonly name: string;
  readonly config: DBConfig;
  run(sql: string): Promise<{ v: number }[]>;
  close(): Promise<void>;
}

function postgres(): Outside {
  const pool = new Pool({ ...pgConfig, max: 1 });
  return { name: 'postgres', config: pgConfig, run: async (sql) => (await pool.query(sql)).rows as { v: number }[], close: () => pool.end() };
}

function mysqlDb(): Outside {
  const { mysql2, driver: _driver, max: _max, ...where } = mysqlConfig;
  const pool = mysql.createPool({ ...where, ...mysql2, connectionLimit: 1 } as never);
  return { name: 'mysql', config: mysqlConfig, run: async (sql) => (await pool.query(sql))[0] as unknown as { v: number }[], close: () => pool.end() };
}

type Work = () => Promise<void>;
const after = (change: () => unknown) => (rest: Work): Promise<void> => {
  change();
  return rest();
};
/** Is the middleware registered when the transaction begins, and what happens while it is open, around the rest of it. */
const CHANGES: Record<string, readonly [boolean, (rest: Work) => Promise<void>]> = {
  'its last middleware is taken off': [true, after(() => DBModel.removeMiddleware(passing))],
  'all middlewares are taken off': [true, after(() => DBModel.clearMiddlewares())],
  'a middleware is registered': [false, after(() => DBModel.use(passing))],
  'the rest is a request without them': [true, (rest) => Middleware.run(rest, { inherit: false })],
};

// @verifies TX-15, MW-1, MW-2
for (const open of skipIntegrationTests ? [] : [postgres, mysqlDb]) {
  const outside = open();
  describe(`a transaction during which the middlewares change (${outside.name})`, () => {
    const write = (v: number): Promise<unknown> => DBModel.execute(`INSERT INTO ${TABLE} (v) VALUES (${v})`);
    const count = async (): Promise<number> => Number((await DBModel.execute(`SELECT COUNT(*) AS n FROM ${TABLE}`)).rows[0].n);
    const saved = async (): Promise<number[]> => (await outside.run(`SELECT v FROM ${TABLE} ORDER BY v`)).map((r) => Number(r.v));

    beforeAll(async () => {
      await outside.run(`DROP TABLE IF EXISTS ${TABLE}`);
      await outside.run(`CREATE TABLE ${TABLE} (v INTEGER)`);
      DBModel.setConfig(outside.config);
    });
    afterEach(async () => {
      DBModel.clearMiddlewares();
      await outside.run(`DELETE FROM ${TABLE}`);
    });
    afterAll(async () => {
      await closeAllPools();
      await outside.run(`DROP TABLE ${TABLE}`);
      await outside.close();
    });

    it.each(Object.entries(CHANGES))('%s: the ROLLBACK takes back every write', async (_name, [registered, change]) => {
      if (registered) DBModel.use(passing);
      await expect(Middleware.run(() => DBModel.transaction(async () => {
        await write(1);
        await change(async () => {
          await write(2);
          expect(await count()).toBe(2); // it reads what the transaction wrote
        });
        throw new Error('undo');
      }))).rejects.toThrow('undo');
      expect(await saved()).toEqual([]);
    });

    it.each(Object.entries(CHANGES))('%s: the COMMIT saves every write, and nothing is saved before it', async (_name, [registered, change]) => {
      if (registered) DBModel.use(passing);
      await Middleware.run(() => DBModel.transaction(async () => {
        await write(1);
        await change(async () => {
          await write(2);
        });
        expect(await saved()).toEqual([]);
      }));
      expect(await saved()).toEqual([1, 2]);
    });

    it('another request takes the middleware off: the ROLLBACK takes back every write', async () => {
      DBModel.use(passing);
      let opened!: () => void;
      let changed!: () => void;
      const isOpen = new Promise<void>((done) => (opened = done));
      const isChanged = new Promise<void>((done) => (changed = done));
      const first = Middleware.run(() => DBModel.transaction(async () => {
        await write(1);
        opened();
        await isChanged;
        await write(2);
        expect(await count()).toBe(3); // its own two rows, and the one the other request saved
        throw new Error('undo');
      }));
      const second = Middleware.run(async () => {
        await isOpen;
        DBModel.removeMiddleware(passing);
        await DBModel.transaction(() => write(3)); // a transaction of its own, begun without a middleware
        changed();
      });
      await expect(first).rejects.toThrow('undo');
      await second;
      expect(await saved()).toEqual([3]);
    });
  });
}
