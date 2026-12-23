/**
 * `DBConfig.mysql2` (ssl / serverPublicKey / allowPublicKeyRetrieval) reaches `mysql2.createPool` in both
 * ways to open a MySQL pool: the driver, and a config given to `DBModel`.
 */
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { DBModel } from '../../src';
import type { DBConfig } from '../../src/types';
import { MysqlDriver, closeAllMysqlPools } from '../../src/drivers/mysql';

const mysqlModule = createRequire(import.meta.url)('mysql2/promise') as { createPool: unknown };
const originalCreatePool = mysqlModule.createPool;

/** Record the options every pool is created with. `ssl` is written to, as mysql2 does. */
function recordCreatePool(): Record<string, unknown>[] {
  const created: Record<string, unknown>[] = [];
  mysqlModule.createPool = (options: Record<string, unknown>) => {
    created.push({ ...options });
    if (typeof options.ssl === 'object') (options.ssl as Record<string, unknown>).rejectUnauthorized ??= true;
    return { end: async () => undefined };
  };
  return created;
}

const BASE: DBConfig = { driver: 'mysql', host: 'mysql2-options-host', port: 3306, database: 'd', user: 'u', password: 'p' };

/** Open a pool through each path with `config`; return what `createPool` received. */
const PATHS = {
  'the driver': async (config: DBConfig) => {
    const created = recordCreatePool();
    new MysqlDriver({ config }).getPool();
    await closeAllMysqlPools();
    return created;
  },
  DBModel: async (config: DBConfig) => {
    const created = recordCreatePool();
    DBModel.createDBBase(config);
    await closeAllMysqlPools();
    return created;
  },
} as const;

describe.each(Object.entries(PATHS))('DBConfig.mysql2 → createPool (%s)', (_name, open) => {
  afterEach(async () => {
    await closeAllMysqlPools();
    mysqlModule.createPool = originalCreatePool;
  });

  it('passes the three options through', async () => {
    const serverPublicKey = Buffer.from('PEM');
    const [options] = await open({ ...BASE, mysql2: { ssl: { ca: 'CA' }, serverPublicKey, allowPublicKeyRetrieval: true } });
    expect(options).toMatchObject({ host: BASE.host, user: 'u', password: 'p', ssl: { ca: 'CA' }, serverPublicKey, allowPublicKeyRetrieval: true });
  });

  it('passes an ssl profile name as is', async () => {
    const [options] = await open({ ...BASE, mysql2: { ssl: 'Amazon RDS' } });
    expect(options.ssl).toBe('Amazon RDS');
  });

  it('adds none of them when unset, so the mysql2 defaults apply', async () => {
    const [options] = await open(BASE);
    for (const key of ['ssl', 'serverPublicKey', 'allowPublicKeyRetrieval', 'mysql2']) expect(options).not.toHaveProperty(key);
  });

  it("leaves the caller's ssl object untouched", async () => {
    const ssl = { ca: 'CA' };
    await open({ ...BASE, mysql2: { ssl } });
    expect(ssl).toEqual({ ca: 'CA' });
  });
});
