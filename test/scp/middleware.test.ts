/**
 * The `execute` hooks of `DBModel.use`, on the statements the leaves run for generated code: there is one table of
 * middlewares, and a generated module called with leaves of its own goes through it as `DBModel` does.
 */

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, Middleware } from '../../src';
import { contextForDriver } from '../../src/scp';
import { PooledAsyncContext, withTransactionAsync, withTransactionSync, type AsyncConnectionPool } from '../../src/scp/exec-context';
import { leafHandlers } from '../../src/scp/leaves';
import { rawExecute } from '../../src/scp/raw';
import { AS_GIVEN, keysOf, nested } from '../helpers/leaf-rows';

let db: Database.Database;
beforeEach(() => {
  db = new Database(':memory:');
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
  db.exec('CREATE TABLE child (id INTEGER PRIMARY KEY, t_id INTEGER)');
});
afterEach(() => {
  DBModel.clearMiddlewares();
  db.close();
});

const leaves = () => {
  const { query, writeSQL, writeReturning } = leafHandlers({ exec: contextForDriver(db as never), dialect: 'sqlite' });
  return {
    read: (sql: string, params: unknown[] = []) => query(sql, params, 'T.find', ' WHERE ', sql.length, params.length, null, ...AS_GIVEN),
    write: (sql: string, params: unknown[] = []) => writeSQL(sql, params, 'T.create', '', 0, 0, null),
    writeReturning: (sql: string, params: unknown[] = []) => writeReturning(sql, params, null, 'T.create', '', 0, 0, null, ...AS_GIVEN),
  };
};
/** A hook that calls what follows it: these leaves are synchronous, and so is what it gives. */
const Seen = (seen: unknown[], tag?: string) =>
  DBModel.createMiddleware({
    execute: (next, sql, params) => {
      seen.push(tag === undefined ? sql : `${tag}: ${sql}`);
      return next(sql, params);
    },
  });

// @verifies MW-1-1, MW-1-01, MW-2
describe('an execute hook, on the statements of the leaves on sqlite', () => {
  // @verifies CRUD-4-1
  it('is given every statement of a read, a write and a relation, and the BEGIN and COMMIT of the transaction', () => {
    const seen: string[] = [];
    DBModel.use(Seen(seen));
    const { read, write, writeReturning } = leaves();
    withTransactionSync(contextForDriver(db as never), () => {
      expect(write('INSERT INTO t (name) VALUES (?)', ['a'])).toBe(1n);
      expect(writeReturning('INSERT INTO t (name) VALUES (?) RETURNING id', ['b'])).toEqual([{ id: 2n }]);
      return { commit: true, value: undefined };
    });
    db.exec('INSERT INTO child VALUES (10, 1), (11, 1), (12, 2)');
    const parents = read('SELECT id, name FROM t ORDER BY id');
    const children = read('SELECT id, t_id FROM child WHERE t_id IN (SELECT value FROM json_each(?)) ORDER BY id', [keysOf(parents, 'id')]);
    expect(nested(parents, children, 'id', 't_id', 'children')).toEqual([
      { id: 1n, name: 'a', children: [{ id: 10n, t_id: 1n }, { id: 11n, t_id: 1n }] },
      { id: 2n, name: 'b', children: [{ id: 12n, t_id: 2n }] },
    ]);
    expect(seen).toEqual([
      'BEGIN',
      'INSERT INTO t (name) VALUES (?)',
      'INSERT INTO t (name) VALUES (?) RETURNING id',
      'COMMIT',
      'SELECT id, name FROM t ORDER BY id',
      'SELECT id, t_id FROM child WHERE t_id IN (SELECT value FROM json_each(?)) ORDER BY id',
    ]);
  });

  // @verifies CRUD-4-1
  it('is given the isolation SET before the BEGIN, and the COMMIT or the ROLLBACK that ends the transaction', async () => {
    const sent: string[] = [];
    const pool: AsyncConnectionPool = {
      async acquire() {
        return {
          async execute(sql) { sent.push(sql); return []; },
          async run(sql) { sent.push(sql); return { changes: 0, lastInsertRowid: 0 }; },
        };
      },
      async release() {},
    };
    const seen: string[] = [];
    DBModel.use(Seen(seen));
    const ctx = new PooledAsyncContext(pool);
    await withTransactionAsync(ctx, async () => undefined, { isolation: 'serializable' }, 'mysql');
    await expect(withTransactionAsync(ctx, async () => { throw new Error('body'); }, {}, 'mysql')).rejects.toThrow('body');
    await withTransactionAsync(ctx, async () => undefined, { rollbackOnly: true }, 'mysql');
    expect(sent).toEqual(['SET TRANSACTION ISOLATION LEVEL SERIALIZABLE', 'BEGIN', 'COMMIT', 'BEGIN', 'ROLLBACK', 'BEGIN', 'ROLLBACK']);
    expect(seen).toEqual(sent);
    // The same on the synchronous connection: a transaction the body ends with a rollback, and one whose body throws
    seen.length = 0;
    const sync = contextForDriver(db as never);
    withTransactionSync(sync, () => ({ commit: false, value: undefined }));
    expect(() => withTransactionSync(sync, () => { throw new Error('body'); })).toThrow('body');
    expect(seen).toEqual(['BEGIN', 'ROLLBACK', 'BEGIN', 'ROLLBACK']);
  });

  // @verifies CRUD-4-1
  it('fails the transaction with what it throws at BEGIN or COMMIT, and leaves no transaction open', () => {
    let refused = '';
    DBModel.use(DBModel.createMiddleware({
      execute: (next, sql, params) => {
        const result = next(sql, params);
        if (sql === refused) throw new Error(`refused ${sql}`);
        return result;
      },
    }));
    const ctx = contextForDriver(db as never);
    let ran = false;
    refused = 'BEGIN';
    expect(() => withTransactionSync(ctx, () => { ran = true; return { commit: true, value: undefined }; })).toThrow('refused BEGIN');
    expect([ran, db.inTransaction]).toEqual([false, false]);
    refused = 'COMMIT';
    expect(() => withTransactionSync(ctx, () => ({ commit: true, value: leaves().write('INSERT INTO t (name) VALUES (?)', ['a']) }))).toThrow('refused COMMIT');
    expect(db.inTransaction).toBe(false);
  });

  it('sees nothing after it was unregistered', () => {
    const seen: string[] = [];
    DBModel.use(Seen(seen))();
    leaves().read('SELECT id FROM t');
    expect(seen).toEqual([]);
  });

  it('may run another statement in the place of the one it is given', () => {
    DBModel.use(DBModel.createMiddleware({ execute: (next, sql, params) => next(sql, sql.startsWith('INSERT') ? ['rewritten'] : params) }));
    withTransactionSync(contextForDriver(db as never), () => ({ commit: true, value: leaves().write('INSERT INTO t (name) VALUES (?)', ['original']) }));
    expect(db.prepare('SELECT name FROM t').all()).toEqual([{ name: 'rewritten' }]);
  });

  it('may give a result of its own, and nothing runs', () => {
    const given = { rows: [{ id: 99n, name: 'its own' }], rowCount: 7 };
    // The BEGIN and the COMMIT of the transaction pass it too, and it lets them run
    DBModel.use(DBModel.createMiddleware({ execute: (next, sql, params) => (sql === 'BEGIN' || sql === 'COMMIT' ? next(sql, params) : given as never) }));
    expect(leaves().read('SELECT id, name FROM t')).toEqual(given.rows);
    withTransactionSync(contextForDriver(db as never), () => {
      expect(leaves().write('INSERT INTO t (name) VALUES (?)', ['a'])).toBe(7n);
      return { commit: true, value: undefined };
    });
    expect(db.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 0 });
  });

  it('may change the rows on their way back', () => {
    db.exec("INSERT INTO t VALUES (1, 'a')");
    DBModel.use(DBModel.createMiddleware({
      execute: (next, sql, params) => {
        const result = next(sql, params) as unknown as { rows: Record<string, unknown>[]; rowCount: number };
        return { ...result, rows: result.rows.map((r) => ({ ...r, name: `${String(r.name)}!` })) } as never;
      },
    }));
    expect(leaves().read('SELECT id, name FROM t')).toEqual([{ id: 1n, name: 'a!' }]);
  });

  // @verifies FR-034-05
  it('registered first is outermost', () => {
    const seen: string[] = [];
    DBModel.use(Seen(seen, 'first'));
    DBModel.use(Seen(seen, 'second'));
    leaves().read('SELECT id FROM t');
    expect(seen).toEqual(['first: SELECT id FROM t', 'second: SELECT id FROM t']);
  });

  it('has the state of the request it is called in', async () => {
    const Count = DBModel.createMiddleware({
      state: { statements: 0 },
      execute: function (next, sql, params) {
        this.statements++;
        return next(sql, params);
      },
    });
    DBModel.use(Count);
    const request = (n: number) => Middleware.run(async () => {
      for (let i = 0; i < n; i++) {
        leaves().read('SELECT id FROM t');
        await Promise.resolve();
      }
      return Count.getCurrentContext().statements;
    });
    expect(await Promise.all([request(1), request(3)])).toEqual([1, 3]);
  });

  it('is given a statement written as text too', () => {
    const seen: string[] = [];
    DBModel.use(Seen(seen));
    const ctx = contextForDriver(db as never);
    expect(rawExecute(ctx, 'INSERT INTO t (name) VALUES (?)', ['a'])).toEqual({ rows: [], rowCount: 1 });
    expect(rawExecute(ctx, 'SELECT name FROM t').rows).toEqual([{ name: 'a' }]);
    expect(seen).toEqual(['INSERT INTO t (name) VALUES (?)', 'SELECT name FROM t']);
  });
});
