/**
 * The settings of the connections, given to `DBModel.setConfig` and seen from the database: the number of connections, the time
 * to wait for one, those a writer has, and the logger. Go, Python, PHP and Rust have the same scenarios.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, DBModel, Middleware, type DBConfig } from '../../src';
import { request } from '../helpers/requests';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

const TABLE = 'connection_settings_ts';

/** The statements go to the pools another way while a middleware is registered. */
const HOW = [['', false], [' under a middleware', true]] as const;
const Pass = DBModel.createMiddleware({ execute: async (next, sql, params) => next(sql, params) });
const under = async (middleware: boolean, body: () => Promise<void>): Promise<void> => {
  const remove = middleware ? DBModel.use(Pass) : () => {};
  await body().finally(remove);
};

// @verifies CONF-3-01, FR-041-04
describe.skipIf(skipIntegrationTests).each(['sqlite', 'postgres', 'mysql'] as const)('the logger on %s', (kind) => {
  let dir: string;
  let config: DBConfig;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lm-settings-'));
    config = { sqlite: { driver: 'sqlite' as const, database: join(dir, 'db.sqlite') }, postgres: pgConfig, mysql: mysqlConfig }[kind];
    DBModel.setConfig(config);
    await Middleware.run(async () => {
      await DBModel.execute(`DROP TABLE IF EXISTS ${TABLE}`);
      await DBModel.execute(`CREATE TABLE ${TABLE} (v INT)`);
    });
  });
  afterEach(async () => {
    DBModel.setConfig(config);
    await Middleware.run(() => DBModel.execute(`DROP TABLE IF EXISTS ${TABLE}`));
    await closeAllPools();
    rmSync(dir, { recursive: true });
  });

  // @verifies FR-041-04, CONF-3-01
  it('gets each statement, the end of each transaction, and each failure', async () => {
    const statements: string[] = [];
    const failures: string[] = [];
    const note = (message: string) => { if (message.startsWith('SQL: ')) statements.push(message.slice(5)); };
    DBModel.setConfig(config, { logger: { debug: note, info: () => {}, warn: () => {}, error: (message: string) => { failures.push(message); } } });
    const insert = (v: number) => `INSERT INTO ${TABLE} (v) VALUES (${v})`;
    const missing = `SELECT v FROM ${TABLE}_none`;
    const undo = new Error('undo');
    await Middleware.run(async () => {
      await DBModel.transaction(() => DBModel.execute(insert(1)));
      await expect(DBModel.transaction(async () => { await DBModel.execute(insert(2)); throw undo; })).rejects.toBe(undo);
      expect(failures).toEqual([]);
      await expect(DBModel.transaction(() => DBModel.execute(missing))).rejects.toThrow();
      await expect(DBModel.execute(missing)).rejects.toThrow();
    });
    expect(statements).toEqual(['BEGIN', insert(1), 'COMMIT', 'BEGIN', insert(2), 'ROLLBACK', 'BEGIN', missing, 'ROLLBACK', missing]);
    expect(failures).toEqual([1, 2].map(() => expect.stringContaining(missing)));
  });
});

// @verifies FR-041-03, FR-041-05, FR-041-06, TX-12, TX-12-01
describe('the connections on sqlite', () => {
  let dir: string;
  const file = (name: string, settings: Partial<DBConfig> = {}): DBConfig => ({ driver: 'sqlite', database: join(dir, name), ...settings });
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lm-settings-')); });
  afterEach(async () => { await closeAllPools(); rmSync(dir, { recursive: true }); });

  /** Two transactions at the same time, each in a request of its own: how the second ends while the first goes on. */
  const second = async (): Promise<unknown> => {
    let begun!: () => void;
    let end!: () => void;
    const [open, ended] = [new Promise<void>((resolve) => { begun = resolve; }), new Promise<void>((resolve) => { end = resolve; })];
    const first = request(() => DBModel.transaction(async () => { begun(); await ended; }));
    await open;
    const late = setTimeout(end, 2000);
    const outcome = await request(() => DBModel.transaction(async () => 'ran')).catch((e: Error) => e.message);
    clearTimeout(late);
    end();
    await first;
    return outcome;
  };
  const TOO_LONG = expect.stringContaining('timeout after 0.2s') as unknown;

  // @verifies FR-041-06, TX-12-01
  it.each(HOW)('a request waits for one no longer than the time that is set%s', (_, middleware) => under(middleware, async () => {
    DBModel.setConfig(file('main.db', { timeout: 0.2 }));
    expect(await second()).toEqual(TOO_LONG);
  }));

  // @verifies FR-041-03, TX-12
  it.each(HOW)('of the writer have the settings of the main configuration that writerConfig leaves out%s', (_, middleware) => under(middleware, async () => {
    DBModel.setConfig(file('main.db', { timeout: 0.2 }), { writerConfig: file('writer.db') });
    expect(await second()).toEqual(TOO_LONG);
    DBModel.setConfig(file('main.db', { timeout: 30 }), { writerConfig: file('writer.db', { timeout: 0.2 }) });
    expect(await second()).toEqual(TOO_LONG);
  }));

  // @verifies FR-041-05
  it.each(HOW)('requests at the same time use no more than the one that is set%s', (_, middleware) => under(middleware, async () => {
    DBModel.setConfig(file('main.db', { max: 1 }));
    // A temporary table is of the connection that made it.
    await request(() => DBModel.execute('CREATE TEMP TABLE own AS SELECT 7 AS v'));
    const read = () => request(() => DBModel.transaction(async () => Number((await DBModel.execute('SELECT v FROM temp.own')).rows[0].v)));
    expect(await Promise.all([read(), read(), read()])).toEqual([7, 7, 7]);
  }));
});

// @verifies CONF-8, FR-041-01, FR-041-03, FR-041-05, FR-041-06
describe.skipIf(skipIntegrationTests).each(['postgres', 'mysql'] as const)('the connections on %s', (kind) => {
  const config: DBConfig = kind === 'postgres' ? pgConfig : mysqlConfig;
  /** A request of its own that keeps its connection for `seconds`; gives the number the server has for the connection. */
  const hold = (seconds: number) => request(async () => {
    const { rows } = await DBModel.execute(kind === 'postgres' ? `SELECT pg_backend_pid() AS id, pg_sleep(${seconds})` : `SELECT CONNECTION_ID() AS id, SLEEP(${seconds})`);
    return Number(rows[0].id);
  });
  afterEach(() => closeAllPools());

  // @verifies FR-041-03, CONF-8
  it('of the writer have the settings of the main configuration that writerConfig leaves out', async () => {
    // The writer is on a database every server has; a session of it says what its settings are.
    const [database, settings, queryTime] = {
      postgres: ['postgres', "SELECT current_database()::text AS db, current_user::text AS usr, current_setting('statement_timeout') AS time", '7s'],
      mysql: ['information_schema', "SELECT DATABASE() AS db, SUBSTRING_INDEX(CURRENT_USER(), '@', 1) AS usr, CAST(@@SESSION.max_execution_time AS CHAR) AS time", '7000'],
    }[kind];
    DBModel.setConfig({ ...config, max: 1, timeout: 1, queryTimeout: 7 }, { writerConfig: { database } });
    const onWriter = (then?: () => Promise<void>) => request(() => DBModel.transaction(async () => {
      const { rows } = await DBModel.execute(settings);
      await then?.();
      return rows[0];
    }));

    const row = await onWriter(async () => {
      // The writer has one connection too, and a request waits for it as long.
      const start = Date.now();
      await expect(onWriter()).rejects.toThrow();
      const waited = Date.now() - start;
      expect(waited).toBeGreaterThanOrEqual(900);
      expect(waited).toBeLessThan(3000);
    });
    expect(row).toEqual({ db: database, usr: config.user, time: queryTime });
  }, 20000);

  // @verifies CONF-8
  it('of the writer under a middleware take the queryTimeout of writerConfig, and that of the main configuration for 0', async () => {
    const statement = kind === 'postgres'
      ? "SELECT current_setting('statement_timeout') AS time"
      : 'SELECT CAST(@@SESSION.max_execution_time AS CHAR) AS time';
    const seen = async (queryTimeout: number) => {
      DBModel.setConfig({ ...config, queryTimeout: 7 }, { writerConfig: { database: config.database, queryTimeout } });
      return request(() => DBModel.transaction(async () => (await DBModel.execute(statement)).rows[0].time));
    };
    const remove = DBModel.use(class extends Middleware {});
    try {
      expect([await seen(3), await seen(0)]).toEqual(kind === 'postgres' ? ['3s', '7s'] : ['3000', '7000']);
    } finally {
      remove();
    }
  });

  // @verifies FR-041-05
  it('are no more than max', async () => {
    DBModel.setConfig({ ...config, max: 2 });
    expect(new Set(await Promise.all([1, 2, 3, 4, 5].map(() => hold(0.2)))).size).toBe(2);
    DBModel.setConfig({ ...config, max: 5 });
    expect(new Set(await Promise.all([1, 2, 3, 4, 5].map(() => hold(0.2)))).size).toBe(5);
  }, 20000);

  // @verifies CONF-8
  it.each(HOW)(`are ${kind === 'postgres' ? 'ten' : 'as many as are needed'} for a max of 0%s`, (_how, middleware) => under(middleware, async () => {
    DBModel.setConfig({ ...config, max: 0 });
    expect(new Set(await Promise.all(Array.from({ length: 12 }, () => hold(0.3)))).size).toBe(kind === 'postgres' ? 10 : 12);
  }), 20000);

  // @verifies FR-041-06
  it.each(HOW)('fail a transaction that waits for one longer than timeout after the request closed its pools%s', (_how, middleware) => under(middleware, async () => {
    const waited: number[] = [];
    await request(async () => {
      DBModel.setConfig(config);
      await DBModel.execute('SELECT 1');
      await closeAllPools();
      DBModel.setConfig({ ...config, max: 1, timeout: 1 });
      const start = Date.now();
      const run = () => DBModel.transaction(() => DBModel.execute(kind === 'postgres' ? 'SELECT pg_sleep(1.6)' : 'SELECT SLEEP(1.6)'))
        .catch(() => { waited.push(Date.now() - start); });
      await Promise.all([1, 2, 3, 4].map(run));
    });
    expect(waited).toHaveLength(3);
    expect(Math.min(...waited)).toBeGreaterThanOrEqual(900);
    expect(Math.max(...waited)).toBeLessThan(1500);
    await hold(0); // The connections the three did not wait for are back in the pool.
  }), 20000);

  // @verifies FR-041-06
  it.each(HOW)('fail a request that waits for one longer than timeout%s', (_how, middleware) => under(middleware, async () => {
    DBModel.setConfig({ ...config, max: 1, timeout: 1 });
    const first = hold(2.5);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const start = Date.now();
    await expect(hold(0)).rejects.toThrow();
    const waited = Date.now() - start;
    expect(waited).toBeGreaterThanOrEqual(900);
    expect(waited).toBeLessThan(2000);
    await first;
    await hold(0);
  }), 20000);

  // @verifies FR-041-01
  it('are all closed by closeAllPools', async () => {
    DBModel.setConfig({ ...config, max: 3 });
    const Other = DBModel.createDBBase({ ...config, max: 2 });
    const id = kind === 'postgres' ? 'SELECT pg_backend_pid() AS id' : 'SELECT CONNECTION_ID() AS id';
    const ids = [...await Promise.all([1, 2, 3].map(() => hold(0.1))), Number((await request(() => Other.execute(id))).rows[0].id)];
    expect(new Set(ids).size).toBe(4);
    await closeAllPools();
    DBModel.setConfig({ ...config, max: 1 });
    const open = kind === 'postgres' ? 'SELECT pid FROM pg_stat_activity WHERE pid' : 'SELECT id FROM information_schema.processlist WHERE id';
    // The server ends a session a moment after its connection is closed.
    await expect.poll(async () => (await request(() => DBModel.execute(`${open} IN (${ids.join(', ')})`))).rows, { timeout: 3000 }).toEqual([]);
  }, 20000);
});
