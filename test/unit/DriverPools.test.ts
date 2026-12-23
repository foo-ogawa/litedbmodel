/**
 * The pools a driver builds from its config, and when it opens and closes them. (pg and mysql2 pools connect when they
 * are first used: nothing here opens a connection.)
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DBHandler, type DBConfig } from '../../src';
import { MysqlDriver, PostgresDriver, closeAllMysqlPools, closeAllPools } from '../../src/drivers';

type Driver = PostgresDriver | MysqlDriver;
type Seen = Record<string, unknown>;

/** The options a pool was built with, under one set of names. */
const ofPg = (pool: unknown): Seen => {
  const o = (pool as { options: Seen }).options;
  return { host: o.host, port: o.port, database: o.database, user: o.user, password: o.password, max: o.max, connect: o.connectionTimeoutMillis, keepAlive: o.keepAlive };
};
const ofMysql = (pool: unknown): Seen => {
  const { config } = (pool as { pool: { config: Seen & { connectionConfig: Seen } } }).pool;
  const c = config.connectionConfig;
  return { host: c.host, port: c.port, database: c.database, user: c.user, password: c.password, max: config.connectionLimit, connect: c.connectTimeout, keepAlive: c.enableKeepAlive };
};

const KINDS = [
  ['postgres', PostgresDriver, ofPg, closeAllPools, undefined],
  ['mysql', MysqlDriver, ofMysql, closeAllMysqlPools, true],
] as const;

afterEach(async () => {
  await closeAllPools();
  await closeAllMysqlPools();
});

describe.each(KINDS)('%s', (kind, Kind, seen, closeAll, keptAlive) => {
  const main = { driver: kind, host: 'main.invalid', port: 1111, database: 'd', user: 'u', password: 'p', max: 3, timeout: 4 } as const;
  const open = (config: DBConfig, writerConfig?: DBConfig): Driver => new Kind({ config, writerConfig } as never);
  const isClosed = (pool: unknown): boolean => kind === 'postgres'
    ? (pool as { ending: boolean }).ending
    : (pool as { pool: { _closed: boolean } }).pool._closed;

  it('each driver has its own pools, also for one config', () => {
    expect(open(main).getPool()).not.toBe(open(main).getPool());
  });

  it('0, or no value, is the default number of connections and the default wait', () => {
    for (const given of [{ max: 0, timeout: 0 }, { max: undefined, timeout: undefined }]) {
      expect(seen(open({ ...main, ...given }).getPool())).toMatchObject({ max: 10, connect: 30000 });
    }
  });

  it('keepAlive goes to the pool when it is given, and is the choice of the package when it is not', () => {
    expect(seen(open({ ...main, keepAlive: true }).getPool()).keepAlive).toBe(true);
    expect(seen(open({ ...main, keepAlive: false }).getPool()).keepAlive).toBe(false);
    expect(seen(open(main).getPool()).keepAlive).toBe(keptAlive);
  });

  it.each([
    ['only a host', { host: 'writer.invalid' }],
    ['every value', { host: 'writer.invalid', port: 2222, database: 'w', user: 'wu', password: 'wp', max: 7, timeout: 8 }],
    ['other sizes', { host: 'writer.invalid', max: 7, timeout: 8 }],
    ['only a database', { database: 'w' }],
    ['a value of undefined', { host: 'writer.invalid', user: undefined }],
  ] as [string, Partial<DBConfig>][])('writerConfig with %s: what it leaves out is that of the main config', (_, given) => {
    const driver = open(main, given as DBConfig);
    const expected = { ...main, ...Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)) };
    expect(seen(driver.getWriterPool())).toMatchObject({
      host: expected.host, port: expected.port, database: expected.database, user: expected.user, password: expected.password,
      max: expected.max, connect: expected.timeout * 1000,
    });
    expect(seen(driver.getPool())).toMatchObject({ host: main.host, user: main.user, max: main.max });
  });

  it('close() closes both pools, and the next use opens new ones', async () => {
    const driver = open(main, { host: 'writer.invalid' } as DBConfig);
    const before = [driver.getPool(), driver.getWriterPool()];
    await driver.close();
    await driver.close();
    expect(before.map(isClosed)).toEqual([true, true]);
    const after = [driver.getPool(), driver.getWriterPool()];
    expect(after.map(isClosed)).toEqual([false, false]);
    expect(after.some((pool) => before.includes(pool))).toBe(false);
    expect([driver.getPool(), driver.getWriterPool()]).toEqual(after);
  });

  it('closing every pool closes also the ones opened again, and passes over one its owner has ended', async () => {
    const [ended, again, other] = [open(main), open(main), open(main)];
    await again.close();
    const pools = [again.getPool(), other.getPool()];
    await (ended.getPool() as { end(): Promise<void> }).end();
    await closeAll();
    expect(pools.map(isClosed)).toEqual([true, true]);
    expect(isClosed(ended.getPool())).toBe(false);
  });

  it('a pool that fails to close does not keep the others open', async () => {
    const [failing, other] = [open(main), open(main)];
    const pool = other.getPool();
    const failure = new Error('cannot close');
    (failing.getPool() as { end(): Promise<void> }).end = async () => { throw failure; };
    await expect(closeAll()).rejects.toBe(failure);
    expect(isClosed(pool)).toBe(true);
  });

  it('a handler gives the pools of its driver to DBModel', () => {
    const handler = new DBHandler(main);
    expect(handler.runtime?.dialect).toBe(kind);
    expect(handler.withConnection({} as never).runtime).toBe(handler.runtime);
  });
});

it('SQLite has no pools: DBModel runs on the handler', () => {
  expect(new DBHandler({ driver: 'sqlite', database: ':memory:' }).runtime).toBeNull();
});
