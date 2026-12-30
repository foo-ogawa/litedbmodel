/**
 * A connection the application opened itself, a transaction that keeps nothing, and a row read again when it is gone, on each
 * database.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import mysql from 'mysql2/promise';
import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, hasMany, Middleware, model, type ColumnsOf } from '../../src';
import { contextForDriver, leafHandlers, leafHandlersAsync, mysqlConnectionPool, pgConnectionPool, PooledAsyncContext, transaction } from '../../src/scp';
import { CONFIG, DIALECTS, type Dialect } from '../helpers/bound';
import { generatedModule, type GeneratedModule } from '../helpers/generated-module';
import { request } from '../helpers/requests';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';
import { Row } from './authored/connection-repo';

const TABLE = ['DROP TABLE IF EXISTS cn_rows', 'CREATE TABLE cn_rows (id BIGINT PRIMARY KEY, name VARCHAR(9) NOT NULL)', "INSERT INTO cn_rows (id, name) VALUES (1, 'a')"];

type Rows = { id: bigint; name: string }[];

/** A row with the rows that have its name, by a relation. */
@model('cn_rows')
class NamesakeModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() name!: string;
  @hasMany(() => [Namesake.name, Row.name], { order: () => Row.id.asc() })
  declare namesakes: Promise<{ id: bigint }[]>;
}
const Namesake = NamesakeModel as typeof NamesakeModel & ColumnsOf<NamesakeModel>;

/** A connection of the application: its settings are not those a connection has by default. */
interface Opened {
  /** What the application sees on the connection: its number, and every setting of it. */
  state(): Promise<unknown>;
  names(): Promise<string[]>;
  rows(): Promise<Rows>;
  /** Add a row in a transaction, which fails with `failure` when there is one. */
  addInTransaction(id: bigint, name: string, failure?: Error): Promise<unknown>;
  close(): Promise<void>;
}

const module = async (dialect: Dialect): Promise<GeneratedModule> =>
  (await generatedModule({ source: resolve(__dirname, 'authored/connection-repo.ts'), behavior: 'ConnectionRepo', dialect })).module;

const open: Record<Dialect, () => Promise<Opened>> = {
  async sqlite() {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = OFF');
    db.pragma('cache_size = 321');
    for (const statement of TABLE) db.exec(statement);
    const exec = contextForDriver(db as never);
    const leaves = leafHandlers({ exec, dialect: 'sqlite' });
    const m = (await module('sqlite')).bindJson(leaves);
    return {
      state: async () => [db.open, db.inTransaction, ...['foreign_keys', 'cache_size', 'journal_mode', 'synchronous'].map((p) => db.pragma(p, { simple: true }))],
      names: async () => db.prepare('SELECT name FROM cn_rows ORDER BY id').pluck().all() as string[],
      rows: async () => m.rows() as Rows,
      addInTransaction: async (id, name, failure) => leaves.transaction(() => { m.add({ id: Number(id), name }); if (failure) throw failure; }, null, null),
      close: async () => { db.close(); },
    };
  },
  async postgres() {
    const pool = new Pool({ ...pgConfig, max: 1 });
    for (const statement of [...TABLE, "SET application_name = 'mine'", "SET TimeZone = 'Asia/Tokyo'", 'SET statement_timeout = 54321']) await pool.query(statement);
    const execAsync = new PooledAsyncContext(pgConnectionPool(pool as never));
    const m = (await module('postgres')).bindJsonAsync(leafHandlersAsync({ execAsync, dialect: 'postgres' }));
    return {
      state: async () => [pool.ended, pool.totalCount, (await pool.query('SELECT pg_backend_pid() AS id')).rows, (await pool.query('SELECT name, setting FROM pg_settings ORDER BY name')).rows],
      names: async () => (await pool.query('SELECT name FROM cn_rows ORDER BY id')).rows.map((row: { name: string }) => row.name),
      rows: async () => (await m.rows()) as Rows,
      addInTransaction: (id, name, failure) => transaction(execAsync, async () => { await m.add({ id: Number(id), name }); if (failure) throw failure; }, {}, 'postgres'),
      close: () => pool.end(),
    };
  },
  async mysql() {
    const { host, port, database, user, password } = mysqlConfig;
    const pool = mysql.createPool({ host, port, database, user, password, allowPublicKeyRetrieval: true, connectionLimit: 1 });
    for (const statement of [...TABLE, "SET SESSION time_zone = '+09:00'", 'SET SESSION lock_wait_timeout = 54321', "SET SESSION sql_mode = 'STRICT_ALL_TABLES'"]) await pool.query(statement);
    const execAsync = new PooledAsyncContext(mysqlConnectionPool(pool as never));
    const m = (await module('mysql')).bindJsonAsync(leafHandlersAsync({ execAsync, dialect: 'mysql' }));
    const all = async (sql: string) => (await pool.query(sql))[0] as Record<string, string>[];
    return {
      state: async () => [await all('SELECT CONNECTION_ID() AS id'), await all("SHOW SESSION VARIABLES WHERE Variable_name NOT IN ('timestamp', 'gtid_executed', 'statement_id')")],
      names: async () => (await all('SELECT name FROM cn_rows ORDER BY id')).map((row) => row.name),
      rows: async () => (await m.rows()) as Rows,
      addInTransaction: (id, name, failure) => transaction(execAsync, async () => { await m.add({ id: Number(id), name }); if (failure) throw failure; }, {}, 'mysql'),
      close: () => pool.end(),
    };
  },
};

// @verifies FR-042-01, FR-042-02
describe.skipIf(skipIntegrationTests).each(DIALECTS)('a connection of the application, on %s', (dialect) => {
  // @verifies FR-042-01, FR-042-02
  it('runs a read, a write and a transaction, and is left open and with its settings', async () => {
    const own = await open[dialect]();
    try {
      const before = await own.state();
      await request(async () => {
        expect(await own.rows()).toMatchObject([{ id: 1n, name: 'a' }]);
        await own.addInTransaction(2n, 'b');
        const undo = new Error('undo');
        await expect(own.addInTransaction(3n, 'c', undo)).rejects.toBe(undo);
        expect(await own.rows()).toMatchObject([{ name: 'a' }, { name: 'b' }]);
      });
      expect(await own.state()).toEqual(before);
      expect(await own.names()).toEqual(['a', 'b']);
    } finally {
      await own.close();
    }
  }, 30_000);
});

// @verifies FR-007-03, FR-043-04, FR-043-05
describe.skipIf(skipIntegrationTests).each(DIALECTS)('the configured connection, on %s', (dialect) => {
  const names = async (): Promise<unknown[]> => (await DBModel.execute('SELECT name FROM cn_rows ORDER BY id')).rows.map((row) => row.name);

  beforeEach(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    await Middleware.run(async () => {
      for (const statement of TABLE) await DBModel.execute(statement);
    });
  });
  afterAll(async () => {
    await Middleware.run(() => DBModel.execute('DROP TABLE IF EXISTS cn_rows'));
    await closeAllPools();
  });

  // @verifies FR-007-03
  it('with rollbackOnly none of the writes is kept, and the value of the function is returned', async () => {
    await Middleware.run(async () => {
      const given = await DBModel.transaction(async () => {
        await Row.create([[Row.id, 2n], [Row.name, 'b']]);
        await Row.update([[Row.id, 1n]], [[Row.name, 'z']]);
        return { inside: await names() };
      }, { rollbackOnly: true });
      expect(given).toEqual({ inside: ['z', 'b'] });
      expect(await names()).toEqual(['a']);
    });
  });

  // @verifies FR-043-05
  it('a row that is gone is null when it is read again', async () => {
    await Middleware.run(async () => {
      const row = (await Row.findOne([[Row.id, 1n]]))!;
      expect(await row.reload()).toBe(row);
      await DBModel.execute('DELETE FROM cn_rows');
      expect(await row.reload()).toBeNull();
    });
  });

  // @verifies FR-043-04
  it('a relation is as it is now when it is read again', async () => {
    const ids = async (row: NamesakeModel): Promise<bigint[]> => (await row.namesakes).map((other) => other.id);
    await Middleware.run(async () => {
      const row = (await Namesake.findOne([[Namesake.id, 1n]]))!;
      expect(await ids(row)).toEqual([1n]);
      await DBModel.execute("INSERT INTO cn_rows (id, name) VALUES (2, 'a')");
      expect(await ids(row)).toEqual([1n]);
      row.clearRelationCache();
      expect(await ids(row)).toEqual([1n, 2n]);
      await DBModel.execute('DELETE FROM cn_rows WHERE id = 2');
      expect(await ids((await Namesake.findOne([[Namesake.id, 1n]]))!)).toEqual([1n]);
    });
  });
});
