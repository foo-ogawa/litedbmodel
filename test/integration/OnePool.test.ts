/**
 * One database config, one set of connections: `DBModel`, its transactions, `getDBHandler()` and the pool of its driver all run on
 * the pools of the config, with and without a registered middleware.
 */
import 'reflect-metadata';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  DBModel, Middleware, WriteInReadOnlyContextError, closeAllPools, column, getDBHandler, initDBHandler, model, type DBConfig, type DBHandler,
} from '../../src';
import { withReadOnly, withWriter } from '../../src/scp';
import { pgConfig, skipIntegrationTests } from '../helpers/setup';

const mysqlConfig: DBConfig = {
  driver: 'mysql',
  host: process.env.TEST_MYSQL_HOST || '127.0.0.1',
  port: parseInt(process.env.TEST_MYSQL_PORT || '3307', 10),
  database: process.env.TEST_MYSQL_DB || 'testdb',
  user: process.env.TEST_MYSQL_USER || 'testuser',
  password: process.env.TEST_MYSQL_PASSWORD || 'testpass',
};

const KINDS = [
  ['postgres', pgConfig, 'pg_backend_pid()'],
  ['mysql', mysqlConfig, 'CONNECTION_ID()'],
] as const;

@model('one_pool_rows')
class RowModel extends DBModel {
  @column.number({ primaryKey: true }) id?: number;
  @column.text() name?: string;
}
const Row = RowModel.asModel();

/** The pool the driver of a handler runs on. */
const poolOf = (handler: DBHandler): unknown => (handler.getDriver() as unknown as { getPool(): unknown }).getPool();

class Passing extends Middleware {}

afterEach(async () => {
  DBModel.clearMiddlewares();
  await closeAllPools();
});

describe.skipIf(skipIntegrationTests).each(KINDS)('%s', (kind, base, connectionId) => {
  const configure = (config: Partial<DBConfig> = {}, writerConfig?: DBConfig): DBHandler => {
    DBModel.setConfig({ ...base, ...config }, { writerConfig });
    return getDBHandler();
  };
  const ID = `SELECT ${connectionId} AS id`;
  const idOf = async (result: Promise<{ rows: Record<string, unknown>[] }>): Promise<number> => Number((await result).rows[0].id);
  const ofPool = async (handler: DBHandler): Promise<number> => {
    const answer = await (poolOf(handler) as { query(sql: string): Promise<unknown> }).query(ID);
    return Number(((kind === 'postgres' ? (answer as { rows: unknown[] }).rows : (answer as unknown[][])[0])[0] as { id: unknown }).id);
  };
  const names = async (): Promise<unknown[]> => (await DBModel.execute('SELECT name FROM one_pool_rows ORDER BY id')).rows.map((row) => row.name);

  beforeAll(async () => {
    configure();
    await DBModel.execute('DROP TABLE IF EXISTS one_pool_rows');
    await DBModel.execute('CREATE TABLE one_pool_rows (id INT PRIMARY KEY, name VARCHAR(100))');
    await closeAllPools();
  });
  beforeEach(async () => {
    configure();
    await DBModel.execute('DELETE FROM one_pool_rows');
  });
  afterAll(async () => {
    configure();
    await DBModel.execute('DROP TABLE one_pool_rows');
    await closeAllPools();
  });

  it('every way to run a statement takes the connection of the same pool', async () => {
    const handler = configure({ max: 1 });
    const seen = [await ofPool(handler), await idOf(DBModel.execute(ID)), await idOf(handler.execute(ID)), await DBModel.transaction(() => idOf(DBModel.execute(ID)))];
    DBModel.use(Passing);
    seen.push(await idOf(DBModel.execute(ID)), await DBModel.transaction(() => idOf(DBModel.execute(ID))));
    expect(new Set(seen).size).toBe(1);
  });

  it('a change of the options of the pool counts for the next connection of DBModel', async () => {
    const pool = poolOf(configure({ max: 2 })) as { options: { password: string } } & { pool: { config: { connectionConfig: { password: string } } } };
    (kind === 'postgres' ? pool.options : pool.pool.config.connectionConfig).password = 'not the password';
    await expect(DBModel.execute(ID)).rejects.toThrow(/password|Access denied/i);
  });

  describe.each([['no middleware', false], ['a middleware', true]] as const)('with %s', (_, middleware) => {
    beforeEach(() => {
      if (middleware) DBModel.use(Passing);
    });

    // @verifies FR-512
    it('a second connection asked for inside a transaction fails after the timeout, and the transaction is undone', async () => {
      const handler = configure({ max: 1, timeout: 1 });
      const second = [() => handler.execute(ID), () => handler.getConnection()];
      for (const [i, ask] of second.entries()) {
        const started = Date.now();
        await expect(DBModel.transaction(async () => {
          await Row.create([[Row.id, i], [Row.name, 'undone']]);
          await ask();
        })).rejects.toThrow(kind === 'mysql' ? /timeout exceeded.*second connection/ : /timeout exceeded/);
        expect(Date.now() - started).toBeLessThan(3000);
        expect(await names()).toEqual([]);
      }
    });

    it('reads, reads after a commit, transactions and the handler together stay within max', async () => {
      const handler = configure({ max: 3 });
      const seen = await Promise.all(Array.from({ length: 40 }, (_unused, i) => [
        () => idOf(DBModel.execute(ID)),
        () => idOf(handler.execute(ID)),
        () => DBModel.transaction(() => idOf(DBModel.execute(ID))),
        () => Middleware.run(async () => {
          await DBModel.transaction(() => Row.create([[Row.id, i], [Row.name, 'x']]));
          return idOf(DBModel.execute(ID));
        }),
      ][i % 4]()));
      expect(new Set(seen).size).toBeLessThanOrEqual(3);
      expect(await names()).toHaveLength(10);
    });

    it('withWriter() refuses the writes of its own config, and no others', async () => {
      const Base = DBModel.createDBBase(base);
      @model('one_pool_rows')
      class BaseRowModel extends Base {
        @column.number({ primaryKey: true }) id?: number;
        @column.text() name?: string;
      }
      const BaseRow = BaseRowModel.asModel();
      const writes = async (): Promise<void> => {
        await BaseRow.create([[BaseRow.id, 1], [BaseRow.name, 'a']]);
        await BaseRow.create([[BaseRow.id, 2], [BaseRow.name, 'a']]);
        await BaseRow.update([[BaseRow.id, 1]], [[BaseRow.name, 'b']]);
        await BaseRow.delete([[BaseRow.id, 2]]);
      };
      for (const inside of [DBModel.withWriter.bind(DBModel), withWriter, withReadOnly] as ((f: () => Promise<void>) => Promise<void>)[]) {
        await inside(() => Base.transaction(writes));
        expect(await names()).toEqual(['b']);
        await DBModel.execute('DELETE FROM one_pool_rows');
      }
      for (const write of [
        () => BaseRow.create([[BaseRow.id, 1], [BaseRow.name, 'a']]),
        () => BaseRow.update([[BaseRow.id, 1]], [[BaseRow.name, 'b']]),
        () => BaseRow.delete([[BaseRow.id, 1]]),
      ]) {
        await expect(Base.withWriter(() => Base.transaction(write))).rejects.toBeInstanceOf(WriteInReadOnlyContextError);
      }
      expect(await names()).toEqual([]);
    });
  });

  it.each([
    ['only a host', { host: base.host }],
    ['other sizes and time limit', { host: base.host, max: 2, timeout: 5, queryTimeout: 9 }],
  ])('a writerConfig with %s serves DBModel, its transactions and the handler alike', async (_, writerConfig) => {
    const handler = configure({ max: 1, queryTimeout: 7 }, writerConfig as DBConfig);
    const limit = kind === 'mysql' ? 'SELECT @@SESSION.max_execution_time AS id' : "SELECT setting AS id FROM pg_settings WHERE name = 'statement_timeout'";
    const writer = 'queryTimeout' in writerConfig ? 9000 : 7000;
    for (let turn = 0; turn < 2; turn++) {
      expect([
        await idOf(DBModel.execute(limit)), await idOf(handler.execute(limit)),
        await DBModel.transaction(() => idOf(DBModel.execute(limit))), await idOf(handler.executeWrite(limit)), await DBModel.withWriter(() => idOf(DBModel.execute(limit))),
      ]).toEqual([7000, 7000, writer, writer, writer]);
    }
  });

  it('after closeAllPools() DBModel and getDBHandler() open the database again, whichever is first', async () => {
    const add = (id: number): Promise<unknown> => DBModel.transaction(() => Row.create([[Row.id, id], [Row.name, `${id}`]]));
    await add(1);
    await closeAllPools();
    await add(2);
    await closeAllPools();
    expect(await idOf(getDBHandler().execute('SELECT COUNT(*) AS id FROM one_pool_rows'))).toBe(2);
    await add(3);
    expect(await names()).toEqual(['1', '2', '3']);
  });

  it('initDBHandler() after setConfig() changes the connections of DBModel too', async () => {
    const before = await idOf(DBModel.execute(ID));
    const handler = initDBHandler({ ...base, max: 1 });
    expect(await idOf(DBModel.execute(ID))).toBe(await ofPool(handler));
    expect(await ofPool(handler)).not.toBe(before);
  });
});

describe.skipIf(skipIntegrationTests)('postgres only', () => {
  let admin: pg.Client;
  const PREPARED = "SELECT COUNT(*)::int AS n FROM pg_prepared_statements WHERE name LIKE 'ldb%'";
  const prepared = async (): Promise<number> => Number((await DBModel.execute(`${PREPARED} /* ${Math.random()} */`)).rows[0].n);

  beforeAll(async () => {
    admin = new pg.Client({ host: pgConfig.host, port: pgConfig.port, user: pgConfig.user, password: pgConfig.password, database: pgConfig.database });
    await admin.connect();
    await admin.query('DROP TABLE IF EXISTS one_pool_rows');
    await admin.query('CREATE TABLE one_pool_rows (id INT PRIMARY KEY, name VARCHAR(100))');
  });
  afterAll(async () => {
    await admin.query('DROP TABLE one_pool_rows');
    await admin.end();
  });

  it("the pool's own listener hears of the lost connection of a statement of DBModel", async () => {
    DBModel.setConfig({ ...pgConfig, max: 1 });
    const lost = new Promise((resolve) => (poolOf(getDBHandler()) as pg.Pool).on('error', resolve));
    const { rows: [{ id }] } = await DBModel.execute('SELECT pg_backend_pid() AS id');
    await admin.query('SELECT pg_terminate_backend($1)', [id]);
    expect(await lost).toBeInstanceOf(Error);
  });

  const WAYS: [string, () => Promise<unknown>][] = [
    ['a read', () => Row.find([[Row.id, 1]])],
    ['a write in a transaction', () => DBModel.transaction(() => Row.update([[Row.id, 1]], [[Row.name, 'x']]))],
    ['a read on the writer', () => DBModel.withWriter(() => Row.find([[Row.id, 1]]))],
  ];
  describe.each([['no middleware', false], ['a middleware', true]] as const)('with %s', (_, middleware) => {
    it.each(WAYS)('%s is prepared, unless preparedStatements is false', async (_way, run) => {
      if (middleware) DBModel.use(Passing);
      for (const [preparedStatements, expected] of [[undefined, 1], [true, 1], [false, 0]] as const) {
        DBModel.setConfig({ ...pgConfig, max: 1, preparedStatements });
        for (let i = 0; i < 3; i++) await run();
        expect(Math.min(await prepared(), 1)).toBe(expected);
        await closeAllPools();
      }
    });
  });

  it('a statement prepared before its table changed fails as PostgreSQL answers it, and is not sent again', async () => {
    DBModel.setConfig({ ...pgConfig, max: 1 });
    await admin.query('CREATE TABLE one_pool_changing (a INT)');
    try {
      const read = (): Promise<unknown> => DBModel.execute('SELECT * FROM one_pool_changing');
      for (let i = 0; i < 3; i++) await read();
      await admin.query('ALTER TABLE one_pool_changing ADD COLUMN b INT');
      let runs = 0;
      await expect(DBModel.transaction(async () => { runs++; await read(); })).rejects.toThrow('cached plan must not change result type');
      expect(runs).toBe(1);
    } finally {
      await admin.query('DROP TABLE one_pool_changing');
    }
  });

  // Last: it uses up the names this process gives.
  it('a list of ever different length does not add prepared statements without end', async () => {
    DBModel.setConfig({ ...pgConfig, max: 1 });
    for (let n = 1; n <= 1500; n++) {
      for (let twice = 0; twice < 2; twice++) await DBModel.execute(`SELECT 1 /* ${n} */`);
    }
    expect(await prepared()).toBeLessThanOrEqual(1000);
  });
});
