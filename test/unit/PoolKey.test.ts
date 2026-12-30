/**
 * The v1 drivers cache their pools per configuration: two configurations share a pool only when they
 * would build the same one, so a second user / password on the same host and database gets its own pool
 * with its own credentials. (pg and mysql2 pools connect lazily — nothing here opens a connection.)
 */
import { describe, it, expect, afterAll } from 'vitest';
import { PostgresDriver, closeAllPools } from '../../src/drivers';

afterAll(async () => {
  await closeAllPools();
});

const cfg = (user: string, password: string, port: number) => ({ host: 'pool-key.invalid', port, database: 'd', user, password });

// @verifies CONF-7
describe('pool cache key', () => {
  it('postgres: a different user gets its own pool and credentials', () => {
    const reader = new PostgresDriver({ config: cfg('reader', 'r', 5432) } as never);
    const writer = new PostgresDriver({ config: cfg('writer', 'w', 5432) } as never);
    const again = new PostgresDriver({ config: cfg('reader', 'r', 5432) } as never);
    expect(writer.getPool()).not.toBe(reader.getPool());
    expect((writer.getPool() as unknown as { options: { user: string } }).options.user).toBe('writer');
    expect(again.getPool()).toBe(reader.getPool());
  });

});
