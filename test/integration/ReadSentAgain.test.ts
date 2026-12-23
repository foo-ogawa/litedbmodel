/**
 * A read outside a transaction whose connection is lost is sent once more, whichever way it runs, and nothing else is.
 * A proxy cuts the connection after the server has answered: the statement ran, and its answer never arrives.
 */
import 'reflect-metadata';
import * as net from 'node:net';
import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { DBModel, Middleware, closeAllPools, column, getDBHandler, model, type DBConfig } from '../../src';
import { AsyncSqlRuntime, PooledAsyncContext, buildRoutingConfig, mysqlConnectionPool, mysqlPoolFactory, pgConnectionPool, transaction } from '../../src/scp';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

@model('sent_again')
class RowModel extends DBModel {
  @column.number({ primaryKey: true }) id?: number;
  @column.text() name?: string;
}
const Row = RowModel.asModel();
class Passing extends Middleware {}

/** Cuts the connection of the next `times` statements that contain `sent_again`, each at the first byte of its answer. */
async function cuttingProxy(to: { host: string; port: number }) {
  let times = 0;
  let sent = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect(to.port, to.host);
    let cut = false;
    for (const socket of [client, upstream]) sockets.add(socket.on('error', () => undefined));
    client.on('data', (bytes) => {
      if (bytes.includes('sent_again')) {
        sent++;
        if (times > 0) { times--; cut = true; }
      }
      upstream.write(bytes);
    });
    upstream.on('data', (bytes) => {
      if (cut) { client.destroy(); upstream.destroy(); } else client.write(bytes);
    });
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    /** How often `run` sent a statement with the name in it, when the first `cuts` are cut. */
    async count(cuts: number, run: () => Promise<unknown>): Promise<{ sent: number; result: unknown }> {
      [times, sent] = [cuts, 0];
      const result = await run().catch((error: unknown) => error);
      return { sent, result };
    },
    close: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(resolve); }),
  };
}

describe.skipIf(skipIntegrationTests).each([
  ['postgres', pgConfig],
  ['mysql', mysqlConfig],
] as [string, DBConfig][])('%s', (kind, config) => {
  let proxy: Awaited<ReturnType<typeof cuttingProxy>>;
  const through = (): DBConfig => ({ ...config, host: '127.0.0.1', port: proxy.port, max: 1 });

  beforeAll(async () => {
    proxy = await cuttingProxy({ host: config.host!, port: config.port! });
    DBModel.setConfig(config);
    await DBModel.execute('DROP TABLE IF EXISTS sent_again');
    await DBModel.execute('CREATE TABLE sent_again (id INT PRIMARY KEY, name VARCHAR(10))');
    await DBModel.execute("INSERT INTO sent_again VALUES (1, 'a')");
    await closeAllPools();
  });
  afterAll(async () => {
    DBModel.setConfig(config);
    await DBModel.execute('DROP TABLE sent_again');
    await closeAllPools();
    await proxy.close();
  });
  afterEach(async () => {
    DBModel.clearMiddlewares();
    await closeAllPools();
  });

  describe.each([['no middleware', false], ['a middleware', true]] as const)('with %s', (_, middleware) => {
    beforeEach(() => {
      DBModel.setConfig(through());
      if (middleware) DBModel.use(Passing);
    });
    const names = (rows: unknown): unknown => (rows as { name?: string }[]).map((row) => row.name);

    it.each([
      ['find()', () => Row.find([[Row.id, 1]])],
      ['execute()', async () => (await DBModel.execute('SELECT * FROM sent_again')).rows],
      ['find() in withWriter()', () => DBModel.withWriter(() => Row.find([]))],
      ['getDBHandler()', async () => (await getDBHandler().execute('SELECT * FROM sent_again')).rows],
    ] as [string, () => Promise<unknown>][])('%s is sent once more', async (_way, read) => {
      const { sent, result } = await proxy.count(1, read);
      expect(names(result)).toEqual(['a']);
      expect(sent).toBe(2);
    });

    it('it is not sent a third time', async () => {
      const { sent, result } = await proxy.count(2, () => Row.find([]));
      expect(result).toBeInstanceOf(Error);
      expect(sent).toBe(2);
      expect(names(await Row.find([]))).toEqual(['a']); // the pool has its connection back
    });

    it.each([
      ['a write', () => DBModel.execute("UPDATE sent_again SET name = 'a'")],
      ['a function call', () => DBModel.execute('SELECT COUNT(*) FROM sent_again')],
      ['a row lock', () => DBModel.execute('SELECT * FROM sent_again FOR UPDATE')],
      ['a function call with a comment before its parenthesis', () => DBModel.execute('SELECT UPPER /* name */ (name) FROM sent_again')],
      ['a function call in a comment MySQL runs', () => DBModel.execute('SELECT /*! UPPER */ (name) FROM sent_again')],
      ['a call of a function whose name is not ASCII', () => DBModel.execute('SELECT 採番(name) FROM sent_again')],
      ['a call of a function whose name is written in escapes', () => DBModel.execute(`SELECT U&"!007Af" UESCAPE '!' (name) FROM sent_again`)],
      ['a call of a function whose name is $ and a digit', () => DBModel.execute('SELECT $1(name) FROM sent_again')],
      ['a call of a function whose name is a digit and $', () => DBModel.execute('SELECT 1$(name) FROM sent_again')],
      ['two statements', () => DBModel.execute("SELECT * FROM sent_again; UPDATE sent_again SET name = 'a'")],
      ['a function call, by getDBHandler()', () => getDBHandler().execute('SELECT UPPER /* name */ (name) FROM sent_again')],
      ['a read in a transaction', () => DBModel.transaction(() => Row.find([]), { retryOnError: false })],
    ] as [string, () => Promise<unknown>][])('%s is sent once', async (_what, run) => {
      const { sent, result } = await proxy.count(1, run);
      expect(result).toBeInstanceOf(Error);
      expect(sent).toBe(1);
    });
  });

  it('generated code sends a read once', async () => {
    const { host, port, user, password, database } = through();
    const pool = kind === 'postgres'
      ? new pg.Pool({ host, port, user, password, database, max: 1 })
      : mysql.createPool({ host, port, user, password, database, connectionLimit: 1 });
    pool.on('error' as never, () => undefined);
    const execAsync = new PooledAsyncContext(kind === 'postgres' ? pgConnectionPool(pool as pg.Pool) : mysqlConnectionPool(pool as mysql.Pool));
    const runtime = new AsyncSqlRuntime({ execAsync, dialect: kind as 'postgres' | 'mysql' });
    const { sent, result } = await proxy.count(1, () => runtime.query(runtime.statement('SELECT * FROM sent_again'), []));
    expect(result).toBeInstanceOf(Error);
    expect(sent).toBe(1);
    await pool.end();
  });
});

/** Runs statements on a MySQL pool of one connection, made as `idleTimeoutMillis` says. */
interface OnePool { id(): Promise<unknown>; hold(ms: number): Promise<unknown>; close(): Promise<void> }
const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
const ID = 'SELECT CONNECTION_ID() AS id';

describe.skipIf(skipIntegrationTests).each([
  ['DBModel', async (idleTimeoutMillis?: number): Promise<OnePool> => {
    const Base = DBModel.createDBBase({ ...mysqlConfig, max: 1, idleTimeoutMillis });
    return { id: async () => (await Base.execute(ID)).rows[0].id, hold: (ms) => Base.transaction(() => wait(ms)), close: closeAllPools };
  }],
  ['generated code', async (idleTimeoutMillis?: number): Promise<OnePool> => {
    const { host, port, user, password, database } = mysqlConfig;
    const { routing, close } = buildRoutingConfig([{ config: { driver: 'mysql', host, port, user, password, database, maxPool: 1, idleTimeoutMillis }, poolFactory: mysqlPoolFactory(mysql as never) }]);
    const ctx = new PooledAsyncContext(routing);
    const runtime = new AsyncSqlRuntime({ execAsync: ctx, dialect: 'mysql' });
    return { id: async () => (await runtime.query(runtime.statement(ID), []) as { id: unknown }[])[0].id, hold: (ms) => transaction(ctx, () => wait(ms), {}, 'mysql'), close };
  }],
] as [string, (idleTimeoutMillis?: number) => Promise<OnePool>][])('mysql: idleTimeoutMillis of %s', (_, open) => {
  it('closes a connection nobody has used for that long, when it is given', async () => {
    const admin = await mysql.createConnection({ host: mysqlConfig.host, port: mysqlConfig.port, user: mysqlConfig.user, password: mysqlConfig.password, database: mysqlConfig.database });
    const isOpen = async (id: unknown): Promise<boolean> => ((await admin.query('SELECT id FROM information_schema.processlist WHERE id = ?', [String(id)]))[0] as unknown[]).length === 1;
    const [unlimited, limited] = [await open(), await open(300)];
    try {
      const [kept, used] = [await unlimited.id(), await limited.id()];
      await limited.hold(500); // in use for longer than that
      expect(await limited.id()).toBe(used);
      await wait(150);
      expect(await limited.id()).toBe(used);
      await vi.waitFor(async () => expect(await isOpen(used)).toBe(false), 3000);
      expect(await isOpen(kept)).toBe(true);
      expect(await limited.id()).not.toBe(used);
    } finally {
      await unlimited.close();
      await limited.close();
      await admin.end();
    }
  });
});

it('sqlite has no connection to lose: a read that fails is sent once', async () => {
  const debug = vi.fn();
  DBModel.setConfig({ driver: 'sqlite', database: ':memory:' }, { logger: { debug, info: () => undefined, warn: () => undefined, error: () => undefined } });
  await expect(DBModel.execute('SELECT * FROM sent_again')).rejects.toThrow('no such table');
  expect(debug).toHaveBeenCalledTimes(1);
  await closeAllPools();
});
