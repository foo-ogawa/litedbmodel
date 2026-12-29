/**
 * PostgreSQL statements that repeat run as prepared statements — for `DBModel` and for generated code alike — and a
 * change to a table's column type costs one failed run, not every later one (live PG).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { closeAllPools, DBModel, Middleware, type DBConfig } from '../../src';
import { pgConnectionPool, PooledAsyncContext } from '../../src/scp';
import { executeAsync } from '../../src/scp/exec-context';
import { pgConfig, skipIntegrationTests } from '../helpers/setup';

type Run = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

// @verifies PERF-1-1, SQL-4
describe.skipIf(skipIntegrationTests)('prepared statements (PG)', () => {
  const pool = new Pool({ ...pgConfig, max: 1 });
  const ctx = new PooledAsyncContext(pgConnectionPool(pool as never));
  const own = new Pool({ ...pgConfig, max: 1 });
  const unnamed = new PooledAsyncContext(pgConnectionPool(own as never, undefined, { preparedStatements: false }));
  const paths: [string, Run][] = [
    ['generated code', (sql, params = []) => Middleware.run(() => executeAsync(ctx, sql, params)) as never],
    ['DBModel', (sql, params) => Middleware.run(async () => (await DBModel.execute(sql, params)).rows)],
  ];

  beforeAll(() => {
    DBModel.setConfig({ ...pgConfig, max: 1 });
    DBModel.use(DBModel.createMiddleware({})); // takes DBModel through its own driver
  });
  afterAll(async () => {
    DBModel.clearMiddlewares();
    await closeAllPools();
    await pool.end();
    await own.end();
  });

  for (const [path, run] of paths) {
    it(`${path}: a text is prepared when it repeats, and prepared anew after a column type changed`, async () => {
      const table = `pg_statements_${path.replace(' ', '_')}`;
      await run(`DROP TABLE IF EXISTS ${table}`);
      await run(`CREATE TABLE ${table} (v int)`);
      await run(`INSERT INTO ${table} VALUES (1)`);
      const query = `SELECT v FROM ${table} WHERE v = $1 OR v IS NOT NULL`;
      const prepared = async () => (await run('SELECT statement FROM pg_prepared_statements')).filter((r) => r.statement === query).length;
      try {
        await run(query, [1]);
        expect(await prepared()).toBe(0);
        await run(query, [1]);
        await run(query, [1]);
        expect(await prepared()).toBe(1);

        await run(`ALTER TABLE ${table} ALTER COLUMN v TYPE text`);
        for (let i = 0; i < 4; i++) expect(await run(query, ['1'])).toEqual([{ v: '1' }]);
        await run(`ALTER TABLE ${table} ALTER COLUMN v TYPE varchar(5)`);
        for (let i = 0; i < 4; i++) expect(await run(query, ['1'])).toEqual([{ v: '1' }]);
      } finally {
        await run(`DROP TABLE ${table}`);
      }
    });
  }

  /** How many statements the connection has prepared after a text ran three times, on every way to it. */
  const preparedOn = async (config: Partial<DBConfig>, writerConfig?: Partial<DBConfig>): Promise<Record<string, number>> => {
    await closeAllPools();
    DBModel.setConfig({ ...pgConfig, max: 1, ...config }, writerConfig && { writerConfig: { ...pgConfig, max: 1, ...writerConfig } });
    const count = async (): Promise<number> => {
      for (let i = 0; i < 3; i++) await DBModel.execute('SELECT $1::int AS n', [i]);
      return Number((await DBModel.execute("SELECT count(*) AS n FROM pg_prepared_statements WHERE statement LIKE '%::int AS n'")).rows[0].n);
    };
    const all = {
      request: await Middleware.run(count),
      transaction: await Middleware.run(() => DBModel.transaction(count)),
      writer: await Middleware.run(() => DBModel.withWriter(count)),
    };
    await closeAllPools();
    return all;
  };

  // @verifies PERF-1-1, CONF-8
  it.each([['through a middleware', true], ['with no middleware', false]] as const)('preparedStatements: false prepares none, DBModel %s', async (_way, through) => {
    DBModel.clearMiddlewares();
    if (through) DBModel.use(DBModel.createMiddleware({}));
    const [some, none] = [{ request: 1, transaction: 1, writer: 1 }, { request: 0, transaction: 0, writer: 0 }];
    expect(await preparedOn({})).toEqual(some);
    expect(await preparedOn({ preparedStatements: true })).toEqual(some);
    expect(await preparedOn({ preparedStatements: false })).toEqual(none);
    expect(await preparedOn({ preparedStatements: false }, {})).toEqual(none);
    expect(await preparedOn({ preparedStatements: false }, { preparedStatements: true })).toEqual({ ...some, request: 0 });
  });

  // @verifies PERF-1-1, CONF-8
  it('preparedStatements: false prepares none on a pool of the application, and a changed table fails no statement', async () => {
    const run = (sql: string, params: unknown[] = []) => executeAsync(unnamed, sql, params);
    await Middleware.run(async () => {
      await run('CREATE TEMP TABLE pg_unnamed (v int)');
      await run('INSERT INTO pg_unnamed VALUES (1)');
      for (let i = 0; i < 3; i++) expect(await run('SELECT v FROM pg_unnamed WHERE v::text <> $1', ['x'])).toEqual([{ v: 1n }]);
      await run('ALTER TABLE pg_unnamed ALTER COLUMN v TYPE text');
      expect(await run('SELECT v FROM pg_unnamed WHERE v::text <> $1', ['x'])).toEqual([{ v: '1' }]);
      expect(await run('SELECT count(*) AS n FROM pg_prepared_statements')).toEqual([{ n: 0n }]);
    });
  });
});
