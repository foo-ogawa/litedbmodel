/**
 * A transaction whose BEGIN, COMMIT or ROLLBACK an `execute` hook does not simply pass on: what `transaction()` gives, what
 * is saved, and whether the connection it leaves is outside the transaction. `DBModel` and the leaves of generated code,
 * on each database.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import mysql from 'mysql2/promise';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, DBModel, Middleware, type DBConfig } from '../../src';
import { contextForDriver, leafHandlersAsync, mysqlConnectionPool, pgConnectionPool, PooledAsyncContext } from '../../src/scp';
import { leafHandlers } from '../../src/scp/leaves';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

const ACTS = ['does not pass it on', 'throws before it', 'throws after it', 'runs it twice', 'changes the answer'] as const;
type Act = (typeof ACTS)[number];
type Statement = 'BEGIN' | 'INSERT' | 'COMMIT' | 'ROLLBACK' | 'ROLLBACK (rollbackOnly)';
/** What `transaction()` gives (`value`, or what its failure says), and the rows that are saved. */
type Outcome = [gives: string, saved: number[]];

const EXPECTED: Record<Statement, Record<Act, Outcome>> = {
  BEGIN: {
    'does not pass it on': ["did not pass 'BEGIN' on to the database", []],
    'throws before it': ['the hook', []],
    'throws after it': ['the hook', []],
    'runs it twice': ['value', [1]],
    'changes the answer': ['value', [1]],
  },
  INSERT: {
    'does not pass it on': ['value', []],
    'throws before it': ['the hook', []],
    'throws after it': ['the hook', []],
    'runs it twice': ['value', [1, 1]],
    'changes the answer': ['value', [1]],
  },
  COMMIT: {
    'does not pass it on': ["did not pass 'COMMIT' on to the database", []],
    'throws before it': ['the hook', []],
    'throws after it': ['the hook', [1]],
    'runs it twice': ['value', [1]],
    'changes the answer': ['value', [1]],
  },
  ROLLBACK: {
    'does not pass it on': ['the function', []],
    'throws before it': ['the function', []],
    'throws after it': ['the function', []],
    'runs it twice': ['the function', []],
    'changes the answer': ['the function', []],
  },
  'ROLLBACK (rollbackOnly)': {
    'does not pass it on': ['value', []],
    'throws before it': ['the hook', []],
    'throws after it': ['the hook', []],
    'runs it twice': ['value', []],
    'changes the answer': ['value', []],
  },
};
/** SQLite refuses the second one of a BEGIN, a COMMIT or a ROLLBACK, and the hook lets that failure through. */
const SQLITE_TWICE: Partial<Record<Statement, Outcome>> = {
  BEGIN: ['within a transaction', []],
  COMMIT: ['no transaction is active', [1]],
  'ROLLBACK (rollbackOnly)': ['no transaction is active', []],
};

/** The statement the hook acts on, and how. */
let at: { statement: string; act: Act | 'hides its failure' } | undefined;
const then = <T, R>(v: T | Promise<T>, f: (v: T) => R): R | Promise<R> => (v instanceof Promise ? v.then(f) : f(v));
const Hook = DBModel.createMiddleware({
  execute: ((next: (sql: string, params?: unknown[]) => unknown, sql: string, params?: unknown[]) => {
    if (at === undefined || !sql.startsWith(at.statement)) return next(sql, params);
    const answer = { rows: [{ v: 7 }], rowCount: 9 };
    switch (at.act) {
      case 'does not pass it on': return answer;
      case 'throws before it': throw new Error('the hook');
      case 'throws after it': return then(next(sql, params), () => { throw new Error('the hook: Deadlock found'); });
      case 'runs it twice': return then(next(sql, params), () => next(sql, params));
      case 'changes the answer': return then(next(sql, params), () => answer);
      case 'hides its failure': return (next(sql, params) as Promise<unknown>).catch(() => answer);
    }
  }) as never,
});

interface Way {
  readonly name: string;
  transaction(body: () => unknown, rollbackOnly?: boolean): unknown;
  write(v: number): unknown;
}

const dir = mkdtempSync(join(tmpdir(), 'tx-control-'));
const file = join(dir, 'db.sqlite');
const TABLE = 'tx_control_hooks';

const byDBModel: Way = {
  name: 'DBModel',
  transaction: (body, rollbackOnly) => DBModel.transaction(async () => body(), { rollbackOnly, retryDuration: 1 }),
  write: (v) => DBModel.execute(`INSERT INTO ${TABLE} (v) VALUES (${v})`),
};
/** The leaves of generated code. */
const byLeaves = (name: string, leaves: { transactionAsync: unknown; writeSQL: unknown }): Way => ({
  name,
  transaction: (body, rollbackOnly = false) => (leaves.transactionAsync as (body: () => unknown, db: null, options: unknown) => unknown)(body, null, { rollbackOnly, retryDuration: 1 }),
  write: (v) => (leaves.writeSQL as (...args: unknown[]) => unknown)(`INSERT INTO ${TABLE} (v) VALUES (${v})`, [], 'T.create', '', 0, 0, null),
});

interface Db {
  readonly name: string;
  readonly config: DBConfig;
  /** The rows another connection sees. */
  saved(): Promise<number[]>;
  run(sql: string): Promise<unknown>;
  readonly ways: Way[];
  close(): Promise<void>;
}

function postgres(): Db {
  const [own, outside] = [new Pool({ ...pgConfig, max: 1 }), new Pool({ ...pgConfig, max: 1 })];
  return {
    name: 'postgres',
    config: { ...pgConfig, max: 1 },
    saved: async () => (await outside.query(`SELECT v FROM ${TABLE} ORDER BY v`)).rows.map((r) => Number(r.v)),
    run: (sql) => outside.query(sql),
    ways: [byDBModel, byLeaves('generated code', leafHandlersAsync({ execAsync: new PooledAsyncContext(pgConnectionPool(own as never)), dialect: 'postgres' }))],
    close: async () => void (await Promise.all([own.end(), outside.end()])),
  };
}

function mysqlDb(): Db {
  const { mysql2, driver: _driver, max: _max, ...where } = mysqlConfig;
  const open = () => mysql.createPool({ ...where, ...mysql2, connectionLimit: 1 } as never);
  const [own, outside] = [open(), open()];
  return {
    name: 'mysql',
    config: { ...mysqlConfig, max: 1 },
    saved: async () => ((await outside.query(`SELECT v FROM ${TABLE} ORDER BY v`))[0] as { v: number }[]).map((r) => Number(r.v)),
    run: (sql) => outside.query(sql),
    ways: [byDBModel, byLeaves('generated code', leafHandlersAsync({ execAsync: new PooledAsyncContext(mysqlConnectionPool(own as never)), dialect: 'mysql' }))],
    close: async () => void (await Promise.all([own.end(), outside.end()])),
  };
}

function sqlite(): Db {
  const [own, outside] = [new Database(file), new Database(file)];
  return {
    name: 'sqlite',
    config: { driver: 'sqlite', database: file },
    saved: async () => (outside.prepare(`SELECT v FROM ${TABLE} ORDER BY v`).all() as { v: number }[]).map((r) => r.v),
    run: async (sql) => outside.exec(sql),
    ways: [byDBModel, byLeaves('generated code', leafHandlers({ exec: contextForDriver(own as never), dialect: 'sqlite' }))],
    close: async () => void [own.close(), outside.close()],
  };
}

/**
 * A transaction with the hook on the statement `statement`, then one of its own in the same request. What the first gave,
 * what it saved, and how often its function ran.
 */
async function attempt(db: Db, way: Way, statement: string, act: Act | 'hides its failure', body: () => unknown, rollbackOnly = false): Promise<[string, number[], number]> {
  let [given, runs]: [string, number] = ['', 0];
  const rows = await Middleware.run(async () => {
    at = { statement, act };
    try {
      given = String(await way.transaction(() => then(way.write(1), () => (runs++, body())), rollbackOnly));
    } catch (e) {
      given = (e as Error).message;
    }
    const saved = await db.saved();
    at = undefined;
    await way.transaction(() => way.write(5));
    expect(await db.saved(), `${statement}: the hook ${act}, the next transaction`).toEqual([...saved, 5]);
    return saved;
  });
  await db.run(`DELETE FROM ${TABLE}`);
  return [given, rows, runs];
}

// @verifies MW-1-1, MW-1-01, TX-4, TX-10
for (const db of [...(skipIntegrationTests ? [] : [postgres(), mysqlDb()]), sqlite()]) describe(`a transaction whose statement a hook does not simply pass on (${db.name})`, () => {
  beforeAll(async () => {
    await db.run(`DROP TABLE IF EXISTS ${TABLE}`);
    await db.run(`CREATE TABLE ${TABLE} (v INTEGER)`);
    DBModel.setConfig(db.config);
    DBModel.use(Hook);
  });
  afterEach(() => {
    at = undefined;
  });
  afterAll(async () => {
    DBModel.clearMiddlewares();
    await closeAllPools();
    await db.run(`DROP TABLE ${TABLE}`);
    await db.close();
    if (db.name === 'sqlite') rmSync(dir, { recursive: true });
  });

  for (const way of db.ways) {
    it(`${way.name}: every act of the hook on every statement`, async () => {
      for (const statement of Object.keys(EXPECTED) as Statement[]) for (const act of ACTS) {
        const [gives, saved] = (db.name === 'sqlite' && act === 'runs it twice' ? SQLITE_TWICE[statement] : undefined) ?? EXPECTED[statement][act];
        const [given, rows, runs] = await attempt(db, way, statement.split(' ')[0], act, () => {
          if (statement === 'ROLLBACK') throw new Error('the function');
          return 'value';
        }, statement === 'ROLLBACK (rollbackOnly)');
        expect([given.includes(gives) ? gives : given, rows], `${statement}: the hook ${act}`).toEqual([gives, saved]);
        // The failure of the hook is one a transaction is run again for, but not when it is saved
        if (saved.length > 0) expect(runs, `${statement}: the hook ${act}`).toBe(1);
      }
    });

    if (db.name === 'postgres') it(`${way.name}: the failure of the COMMIT is given, when the hook hides it`, async () => {
      await db.run(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${TABLE}_once UNIQUE (v) DEFERRABLE INITIALLY DEFERRED`); // the COMMIT checks it
      try {
        const [given, rows] = await attempt(db, way, 'COMMIT', 'hides its failure', () => way.write(1));
        expect([given.includes(`${TABLE}_once`), rows]).toEqual([true, []]);
      } finally {
        await db.run(`ALTER TABLE ${TABLE} DROP CONSTRAINT ${TABLE}_once`);
      }
    });
  }
});
