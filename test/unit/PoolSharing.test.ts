/** A pool is shared by the configurations that would open the same one, and by no other. */
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import type { DBConfig } from '../../src';
import { MysqlDriver, PostgresDriver, closeAllMysqlPools, closeAllPools } from '../../src/drivers';

const base: DBConfig = { host: 'pool-sharing.invalid', port: 1, database: 'd', user: 'u', password: 'p' };
const poolOf = {
  postgres: (config: DBConfig) => new PostgresDriver({ config }).getPool(),
  mysql: (config: DBConfig) => new MysqlDriver({ config: { ...config, driver: 'mysql' } }).getPool(),
};
afterEach(async () => { await closeAllPools(); await closeAllMysqlPools(); });

describe.each(Object.entries(poolOf))('%s', (_name, pool) => {
  it('shares the pool of an equal configuration', () => {
    expect(pool({ ...base })).toBe(pool({ ...base }));
  });
  it.each<[string, Partial<DBConfig>]>([
    ['user', { user: 'other' }],
    ['password', { password: 'other' }],
    ['max', { max: 3 }],
    ['timeout', { timeout: 7 }],
  ])('opens another pool for another %s', (_field, change) => {
    expect(pool({ ...base, ...change })).not.toBe(pool(base));
  });
});

describe('DBConfig.mysql2', () => {
  const mysqlModule = createRequire(import.meta.url)('mysql2/promise') as { createPool: unknown };
  const original = mysqlModule.createPool;
  afterEach(async () => { await closeAllMysqlPools(); mysqlModule.createPool = original; });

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

  it('reaches createPool, and only the options that are set', () => {
    const created = recordCreatePool();
    const serverPublicKey = Buffer.from('PEM');
    poolOf.mysql({ ...base, mysql2: { ssl: { ca: 'CA' }, serverPublicKey, allowPublicKeyRetrieval: true } });
    poolOf.mysql({ ...base, mysql2: { ssl: 'Amazon RDS' } });
    poolOf.mysql(base);
    expect(created[0]).toMatchObject({ user: 'u', ssl: { ca: 'CA' }, serverPublicKey, allowPublicKeyRetrieval: true });
    expect(created[1].ssl).toBe('Amazon RDS');
    for (const key of ['ssl', 'serverPublicKey', 'allowPublicKeyRetrieval', 'mysql2']) expect(created[2]).not.toHaveProperty(key);
  });

  it("shares one pool per ssl configuration and leaves the caller's object untouched", () => {
    const created = recordCreatePool();
    const ssl = { ca: 'CA' };
    poolOf.mysql({ ...base, mysql2: { ssl } });
    poolOf.mysql({ ...base, mysql2: { ssl } });
    expect(created).toHaveLength(1);
    expect(ssl).toEqual({ ca: 'CA' });
  });
});
