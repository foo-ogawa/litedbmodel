/**
 * A connection whose statement took too long, and one that broke, on each server: the scenarios Go, Python, PHP and Rust run too.
 * The database is this file's own.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, DBModel, type DBConfig } from '../../src';
import { request } from '../helpers/requests';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

const DATABASE = 'scp_broken_connections_ts';
const MYSQL: DBConfig = { ...mysqlConfig, user: process.env.TEST_MYSQL_ROOT_USER || 'root', password: process.env.TEST_MYSQL_ROOT_PASSWORD || 'testpass' };
const SERVERS = {
  postgres: {
    config: pgConfig, admin: pgConfig.database, force: ' WITH (FORCE)', session: 'SELECT pg_backend_pid() AS s',
    kill: (id: number) => `SELECT pg_terminate_backend(${id})`, alive: (id: number) => `SELECT pid FROM pg_stat_activity WHERE pid = ${id}`,
    slow: 'SELECT pg_sleep(20)', timedOut: /statement timeout/,
  },
  mysql: {
    config: MYSQL, admin: 'mysql', force: '', session: 'SELECT CONNECTION_ID() AS s',
    kill: (id: number) => `KILL ${id}`, alive: (id: number) => `SELECT id FROM information_schema.processlist WHERE id = ${id}`,
    // The limit is not one of SLEEP().
    slow: "SELECT COUNT(*) AS n FROM information_schema.COLLATIONS a, information_schema.COLLATIONS b, information_schema.COLLATIONS c WHERE SHA2(CONCAT(a.ID, b.ID, c.ID, RAND()), 256) > ''",
    timedOut: /maximum statement execution time exceeded/,
  },
};

// @verifies FR-040-01, FR-040-02, FR-040-03, FR-040-04
describe.skipIf(skipIntegrationTests).each(['postgres', 'mysql'] as const)('a connection of %s', (kind) => {
  const server = SERVERS[kind];
  /** The application's own connections, which are no part of the request of `DBModel`: a pool is that of its settings. */
  let Outside: typeof DBModel;
  const see = async (sql: string): Promise<number[]> => (await request(() => Outside.execute(sql))).rows.map((row) => Number(Object.values(row)[0]));
  const session = async (): Promise<number> => Number((await DBModel.execute(server.session)).rows[0].s);

  beforeEach(async () => {
    const Admin = DBModel.createDBBase({ ...server.config, database: server.admin });
    await request(async () => {
      await Admin.execute(`DROP DATABASE IF EXISTS ${DATABASE}${server.force}`);
      await Admin.execute(`CREATE DATABASE ${DATABASE}`);
    });
    Outside = DBModel.createDBBase({ ...server.config, database: DATABASE, max: 2 });
    await request(() => Outside.execute('CREATE TABLE t (v INTEGER)'));
    DBModel.setConfig({ ...server.config, database: DATABASE, max: 1, queryTimeout: 1 });
  });

  afterEach(() => closeAllPools());

  // @verifies FR-040-02, FR-040-03
  it('is used again after a statement over its time failed', async () => {
    await request(async () => {
      const used = await session();
      const from = performance.now();
      await expect(DBModel.execute(server.slow)).rejects.toThrow(server.timedOut);
      expect(performance.now() - from).toBeLessThan(5000);
      expect(await session()).toBe(used);
      await DBModel.transaction(async () => {
        await DBModel.execute('INSERT INTO t (v) VALUES (1)');
        expect(await session()).toBe(used);
      });
    });
    expect(await see('SELECT v FROM t')).toEqual([1]);
  });

  // @verifies FR-040-01
  it('that broke in a transaction takes the transaction with it, also when the function goes on', async () => {
    const lost: unknown[] = [];
    const broke = request(() => DBModel.transaction(async () => {
      const used = await session();
      await DBModel.execute('INSERT INTO t (v) VALUES (1)');
      await see(server.kill(used));
      await expect.poll(() => see(server.alive(used))).toEqual([]);
      for (const v of [2, 3]) await DBModel.execute(`INSERT INTO t (v) VALUES (${v})`).catch((e: unknown) => lost.push(e));
    }));
    await expect(broke).rejects.toThrow();
    expect(lost).toHaveLength(2);
    expect(await see('SELECT v FROM t')).toEqual([]);
  });

  // @verifies FR-040-01, FR-040-04
  it.each([
    ['read', async () => { expect((await DBModel.execute('SELECT 7 AS v')).rows.map((row) => Number(row.v))).toEqual([7]); }],
    ['write', async () => { await DBModel.transaction(() => DBModel.execute('INSERT INTO t (v) VALUES (7)'), { retryOnError: false }); expect(await see('SELECT v FROM t')).toEqual([7]); }],
  ])('that broke while nobody used it is not the one of the next request, a %s', async (_name, next) => {
    const broken = await request(session);
    await see(server.kill(broken));
    await expect.poll(() => see(server.alive(broken))).toEqual([]);
    await request(async () => {
      await next();
      expect(await session()).not.toBe(broken);
    });
  });

  // @verifies FR-040-01, FR-040-04
  it('that broke with others while nobody used them fails no later request, also of a statement that is not sent again', async () => {
    DBModel.setConfig({ ...server.config, database: DATABASE, max: 3 });
    let resolve!: () => void;
    const together = new Promise<void>((all) => { resolve = all; });
    let waiting = 0;
    const broken = await Promise.all([1, 2, 3].map(() => request(async () => {
      const used = await session();
      if (++waiting === 3) resolve();
      await together;
      return used;
    })));
    expect(new Set(broken).size).toBe(3);
    for (const id of broken) await see(server.kill(id));
    for (const id of broken) await expect.poll(() => see(server.alive(id))).toEqual([]);
    for (const _ of broken) {
      await request(async () => {
        await DBModel.execute('CREATE TABLE IF NOT EXISTS u (v INTEGER)');
        expect(broken).not.toContain(await session());
      });
    }
  });
});
