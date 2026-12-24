/** A transaction whose function catches the failure of a statement and goes on: what is reported is what was saved. */
import 'reflect-metadata';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { DBModel, Middleware, TransactionRolledBackError, WriteOutsideTransactionError, closeAllPools, sqlFailureOf, type DBConfig } from '../../src';
import {
  PooledAsyncContext, contextForDriver, createMiddleware, mysqlConnectionPool, pgConnectionPool, rawExecuteAsync, transaction, use, type AsyncExecutionContext,
} from '../../src/scp';
import { mysqlConfig, pgConfig } from '../helpers/setup';
import { syncStatementsOn } from '../helpers/statements';

class Passing extends Middleware {}
interface Way { run<R>(body: (sql: (text: string) => Promise<unknown>) => Promise<R>, options?: { retryOnError?: boolean; rollbackOnly?: boolean }): Promise<R>; close(): Promise<unknown> }

const model = (middleware: boolean) => (config: DBConfig): Way => {
  DBModel.setConfig({ ...config, max: 1 });
  if (middleware) DBModel.use(Passing);
  return {
    run: (body, options) => DBModel.transaction(() => body((text) => DBModel.execute(text)), { retryOnError: false, retryDuration: 1, ...options }),
    close: async () => { DBModel.clearMiddlewares(); await closeAllPools(); },
  };
};
const generated = (config: DBConfig): Way => {
  const { host, port, user, password, database } = config;
  const isMysql = config.driver === 'mysql';
  const pool = isMysql ? mysql.createPool({ host, port, user, password, database, connectionLimit: 1 }) : new pg.Pool({ host, port, user, password, database, max: 1 });
  const ctx = new PooledAsyncContext(isMysql ? mysqlConnectionPool(pool as mysql.Pool) : pgConnectionPool(pool as pg.Pool));
  return {
    run: (body, options) => transaction(ctx, () => body((text) => rawExecuteAsync(ctx as AsyncExecutionContext, text)), { retryOnError: false, retryDuration: 1, ...options }, isMysql ? 'mysql' : 'postgres'),
    close: () => pool.end(),
  };
};
const WAYS: [string, (config: DBConfig) => Way][] = [['DBModel', model(false)], ['DBModel with a middleware', model(true)], ['generated code', generated]];
const outcome = (run: Promise<unknown>): Promise<unknown> => run.then((value) => ({ value }), (error: unknown) => error);
const insert = (id: number): string => `INSERT INTO caught_rows (id, n) VALUES (${id}, 0)`;

describe.each(WAYS)('postgres, %s', (_, open) => {
  const admin = new pg.Pool({ host: pgConfig.host, port: pgConfig.port, user: pgConfig.user, password: pgConfig.password, database: pgConfig.database });
  const ids = async (): Promise<number[]> => (await admin.query('SELECT id FROM caught_rows ORDER BY id')).rows.map((row: { id: number }) => Number(row.id));
  let way: Way;
  beforeAll(async () => {
    await admin.query('DROP TABLE IF EXISTS caught_rows');
    await admin.query('CREATE TABLE caught_rows (id INT PRIMARY KEY, n INT)');
  });
  beforeEach(async () => {
    await admin.query('TRUNCATE caught_rows');
    await admin.query(insert(1));
    way = open(pgConfig);
  });
  afterEach(() => way.close());
  afterAll(async () => {
    await admin.query('DROP TABLE caught_rows');
    await admin.end();
  });

  it('fails when nothing was saved', async () => {
    const failure = await outcome(way.run(async (sql) => {
      await sql(insert(2));
      await sql(insert(1)).catch(() => undefined);
      await sql(insert(4)).catch(() => undefined);
      return 'saved';
    }));
    expect(await ids()).toEqual([1]);
    expect(failure).toBeInstanceOf(TransactionRolledBackError);
    expect(sqlFailureOf(failure)).toEqual({ kind: 'transaction_rolled_back', code: '', cause: failure });
    expect((failure as Error).cause).toMatchObject({ code: '23505' }); // and not that of the statement after it
    expect((failure as Error).message).toContain('savepoint');
    expect(await way.run((sql) => sql(insert(3)).then(() => 'next'))).toBe('next'); // the connection goes on
    expect(await ids()).toEqual([1, 3]);
  });

  it('succeeds when the statement was in a savepoint', async () => {
    expect(await way.run(async (sql) => {
      await sql(insert(2));
      await sql('SAVEPOINT s');
      await sql(insert(1)).catch(() => sql('ROLLBACK TO SAVEPOINT s'));
      return 'saved';
    })).toBe('saved');
    expect(await ids()).toEqual([1, 2]);
  });
});

it('postgres: a middleware that answers the COMMIT itself is believed', async () => {
  const way = generated(pgConfig);
  const off = use(createMiddleware({ execute: async (next: unknown, sql: string, params: unknown) => {
    const answer = await (next as (sql: string, params: unknown) => Promise<unknown>)(sql, params);
    return (sql === 'COMMIT' ? { changes: 0, lastInsertRowid: 0 } : answer) as never;
  } } as never) as never) as unknown as (() => void) | undefined;
  try {
    expect(await way.run(async (sql) => { await sql('SELECT 1 / 0').catch(() => undefined); return 'as before'; })).toBe('as before');
  } finally {
    off?.();
    await way.close();
  }
});

describe.each(WAYS)('mysql, %s', (_, open) => {
  let admin: mysql.Pool;
  let way: Way;
  const ids = async (): Promise<number[]> => ((await admin.query('SELECT id FROM caught_rows WHERE id > 1000 ORDER BY id'))[0] as { id: number }[]).map((row) => row.id);
  beforeAll(async () => {
    admin = mysql.createPool({ host: mysqlConfig.host, port: mysqlConfig.port, user: mysqlConfig.user, password: mysqlConfig.password, database: mysqlConfig.database, connectionLimit: 3 });
    await admin.query('DROP TABLE IF EXISTS caught_rows');
    await admin.query('CREATE TABLE caught_rows (id INT PRIMARY KEY, n INT)');
  });
  beforeEach(async () => {
    await admin.query('TRUNCATE caught_rows');
    await admin.query(`INSERT INTO caught_rows (id, n) VALUES ${Array.from({ length: 200 }, (_unused, i) => `(${i + 1}, 0)`).join(', ')}`);
    way = open(mysqlConfig);
  });
  afterEach(() => way.close());
  afterAll(async () => {
    await admin.query('DROP TABLE caught_rows');
    await admin.end();
  });

  /** Runs `body` in a transaction whose statement `lock` meets a deadlock: the other transaction changed more rows, and stays. */
  async function withDeadlock(body: (sql: (text: string) => Promise<unknown>, lock: (together?: (locked: Promise<unknown>) => Promise<unknown>) => Promise<unknown>, attempt: number) => Promise<unknown>, options?: { retryOnError?: boolean; rollbackOnly?: boolean }): Promise<unknown> {
    const other = await admin.getConnection();
    let waiting: Promise<unknown> = Promise.resolve();
    let attempt = 0;
    await other.query('BEGIN');
    for (const which of ['id = 1', 'id BETWEEN 101 AND 150']) await other.query(`UPDATE caught_rows SET n = 1 WHERE ${which}`);
    try {
      return await outcome(way.run((sql) => {
        attempt++;
        return body(sql, async (together = (locked) => locked) => {
          if (attempt > 1) return together(Promise.resolve());
          await sql('UPDATE caught_rows SET n = 2 WHERE id = 2');
          waiting = other.query('UPDATE caught_rows SET n = 1 WHERE id = 2').then(() => other.query('COMMIT'));
          await new Promise((resolve) => { setTimeout(resolve, 200); });
          return together(sql('UPDATE caught_rows SET n = 2 WHERE id = 1'));
        }, attempt);
      }, options));
    } finally {
      await waiting;
      other.release();
    }
  }

  it('a deadlock ends the transaction: the statements after it are not sent, and it fails', async () => {
    let after: unknown;
    const failure = await withDeadlock(async (sql, lock) => {
      await sql(insert(1001));
      await lock().catch(() => undefined);
      after = await outcome(sql(insert(1002)));
      return 'saved';
    });
    expect(await ids()).toEqual([]);
    expect(failure).toBeInstanceOf(TransactionRolledBackError);
    expect(after).toBeInstanceOf(TransactionRolledBackError);
    expect((failure as Error).cause).toMatchObject({ errno: 1213 });
    expect(sqlFailureOf(failure)?.kind).toBe('retryable');
    expect((failure as Error).message).not.toContain('savepoint');
    expect(await way.run((sql) => sql(insert(1003)).then(() => 'next'))).toBe('next');
    expect(await ids()).toEqual([1003]);
  });

  it('a deadlock the function caught is retried too', async () => {
    expect(await withDeadlock(async (sql, lock, attempt) => {
      await sql(insert(1001));
      await lock().catch(() => undefined);
      await sql(insert(1002)).catch(() => undefined);
      return attempt;
    }, { retryOnError: true })).toEqual({ value: 2 });
    expect(await ids()).toEqual([1001, 1002]);
  });

  describe.each([
    ['Promise.all()', (locked: Promise<unknown>, beside: Promise<unknown>) => Promise.all([locked, beside])],
    ['Promise.allSettled()', (locked: Promise<unknown>, beside: Promise<unknown>) => Promise.allSettled([locked, beside])],
  ] as const)('statements side by side, with %s', (_name, together) => {
    const both = async (sql: (text: string) => Promise<unknown>, lock: (together: (locked: Promise<unknown>) => Promise<unknown>) => Promise<unknown>): Promise<string> => {
      await sql(insert(1001));
      await lock((locked) => together(locked, sql(insert(1002))));
      return 'saved';
    };

    it('nothing is saved when one meets a deadlock', async () => {
      expect(sqlFailureOf(await withDeadlock(both))?.kind).toBe('retryable');
      expect(await ids()).toEqual([]);
    });

    it('all of it is saved once when the transaction is retried', async () => {
      expect(await withDeadlock(both, { retryOnError: true })).toEqual({ value: 'saved' });
      expect(await ids()).toEqual([1001, 1002]);
    });
  });

  it('a transaction that is not to be saved gives what the function returned', async () => {
    expect(await withDeadlock(async (sql, lock) => {
      await sql(insert(1001));
      await lock().catch(() => undefined);
      return outcome(sql(insert(1002)));
    }, { rollbackOnly: true })).toEqual({ value: expect.any(TransactionRolledBackError) });
    expect(await ids()).toEqual([]);
  });

  it('a deadlock that leaves the function is retried, as before', async () => {
    const attempts: number[] = [];
    expect(await withDeadlock(async (sql, lock, attempt) => {
      attempts.push(attempt);
      await sql(insert(1001));
      await lock();
      return 'saved';
    }, { retryOnError: true })).toEqual({ value: 'saved' });
    expect(attempts).toEqual([1, 2]);
    expect(await ids()).toEqual([1001]);
  });

  it('a statement that fails by itself does not end the transaction', async () => {
    expect(await way.run(async (sql) => {
      await sql(insert(1001));
      await sql(insert(1)).catch(() => undefined);
      await sql(insert(1002));
      return 'saved';
    })).toBe('saved');
    expect(await ids()).toEqual([1001, 1002]);
  });
});

describe('sqlite, DBModel', () => {
  beforeEach(async () => {
    DBModel.setConfig({ driver: 'sqlite', database: ':memory:' });
    await DBModel.execute('CREATE TABLE caught_rows (id INTEGER PRIMARY KEY, n INT)');
    await DBModel.execute(insert(1));
  });
  afterEach(() => closeAllPools());
  const ids = async (): Promise<number[]> => (await DBModel.execute('SELECT id FROM caught_rows ORDER BY id')).rows.map((row) => Number(row.id));

  it.each([
    ['one after the other', async () => {
      await DBModel.execute(insert(1).replace('INSERT', 'INSERT OR ROLLBACK')).catch(() => undefined);
      await DBModel.execute(insert(3)).catch(() => undefined);
    }],
    ['side by side', () => Promise.allSettled([DBModel.execute(insert(1).replace('INSERT', 'INSERT OR ROLLBACK')), DBModel.execute(insert(3))])],
  ] as [string, () => Promise<unknown>][])('a failure that undoes the transaction ends it, %s', async (_, statements) => {
    const failure = await outcome(DBModel.transaction(async () => {
      await DBModel.execute(insert(2));
      await statements();
      return 'saved';
    }));
    expect(await ids()).toEqual([1]);
    expect(failure).toBeInstanceOf(TransactionRolledBackError);
    expect(sqlFailureOf(failure)?.kind).toBe('transaction_rolled_back');
    expect((failure as Error).cause).toMatchObject({ code: 'SQLITE_CONSTRAINT_PRIMARYKEY' });
  });

  it('a failure that undoes the transaction and leaves the function is thrown as it is, and the database stays open', async () => {
    const failure = await outcome(DBModel.transaction(async () => {
      await DBModel.execute(insert(2));
      await DBModel.execute(insert(1).replace('INSERT', 'INSERT OR ROLLBACK'));
    }));
    expect(failure).toMatchObject({ code: 'SQLITE_CONSTRAINT_PRIMARYKEY' });
    expect(await ids()).toEqual([1]); // of the same database in memory
    await DBModel.transaction(() => DBModel.execute(insert(3)));
    expect(await ids()).toEqual([1, 3]);
  });

  it('a transaction that is not to be saved gives what the function returned', async () => {
    expect(await DBModel.transaction(async () => {
      await DBModel.execute(insert(1).replace('INSERT', 'INSERT OR ROLLBACK')).catch(() => undefined);
      return 'previewed';
    }, { rollbackOnly: true })).toBe('previewed');
    expect(await ids()).toEqual([1]);
  });

  it('any other failure does not', async () => {
    expect(await DBModel.transaction(async () => {
      await DBModel.execute(insert(2));
      await DBModel.execute(insert(1)).catch(() => undefined);
      return 'saved';
    })).toBe('saved');
    expect(await ids()).toEqual([1, 2]);
  });
});

describe('postgres: a transaction on an acquired connection', () => {
  beforeEach(() => DBModel.setConfig({ ...pgConfig, max: 2 }));
  afterEach(async () => {
    DBModel.clearMiddlewares();
    await closeAllPools();
  });

  it.each([
    ['no middleware', false, false],
    ['a middleware', true, true],
    ['a middleware registered after it was acquired', false, true],
  ])('fails when nothing was saved, with %s', async (_, atAcquire, atTransaction) => {
    if (atAcquire) DBModel.use(Passing);
    const connection = await DBModel.acquireConnection();
    if (atTransaction && !atAcquire) DBModel.use(Passing);
    try {
      expect(await outcome(DBModel.transaction(async () => {
        await DBModel.execute('SELECT 1 / 0').catch(() => undefined);
      }, { connection, retryOnError: false }))).toBeInstanceOf(TransactionRolledBackError);
    } finally {
      connection.release();
    }
  });
});

it('sqlite, generated code: better-sqlite3 owns the transaction, and tells that it is gone', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE caught_rows (id INTEGER PRIMARY KEY, n INT)');
  db.exec(insert(1));
  const runtime = syncStatementsOn(contextForDriver(db), 'sqlite');
  const write = (sql: string): unknown => runtime.exec(runtime.statement(sql, { write: true }), []);
  let after: unknown;
  expect(() => db.transaction(() => {
    write(insert(2));
    try { write(insert(1).replace('INSERT', 'INSERT OR ROLLBACK')); } catch { /* goes on */ }
    try { write(insert(3)); } catch (error) { after = error; }
  })()).toThrow(/no transaction is active/);
  expect(after).toBeInstanceOf(WriteOutsideTransactionError);
  expect(db.prepare('SELECT id FROM caught_rows').pluck().all()).toEqual([1]);
  db.close();
});
