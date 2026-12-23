/**
 * The MySQL RETURNING emulation runs a write in its own transaction. When it cannot end that transaction,
 * the connection is destroyed instead of going back to the pool, and the caller receives the failure of
 * the write itself.
 */
import { describe, it, expect } from 'vitest';
import { mysqlConnectionPool } from '../../src/scp/makesql/pool-executor';
import { PooledAsyncContext, executeAsync } from '../../src/scp/exec-context';

const INSERT = 'INSERT INTO t (name) VALUES (?) RETURNING id, name /*scp:pk=id;ai=id*/';

/** A one-connection pool whose statements matching `failing` are refused. */
function poolRefusing(failing: Record<string, Error>) {
  const log: string[] = [];
  const conn = {
    async query(sql: string): Promise<[unknown, unknown]> {
      const verb = sql.split(' ')[0];
      log.push(verb);
      if (failing[verb] !== undefined) throw failing[verb];
      if (verb === 'SELECT') return [[{ id: 1, name: 'a' }], undefined];
      return [{ affectedRows: 1, insertId: 1, serverStatus: 0 }, undefined];
    },
    release: () => void log.push('release'),
    destroy: () => void log.push('destroy'),
  };
  return { ctx: new PooledAsyncContext(mysqlConnectionPool({ getConnection: async () => conn })), log };
}

describe('a connection whose transaction could not be ended', () => {
  const refused = new Error('the write was refused');

  it('returns to the pool when the ROLLBACK succeeded', async () => {
    const { ctx, log } = poolRefusing({ INSERT: refused });
    await expect(executeAsync(ctx, INSERT, ['a'])).rejects.toBe(refused);
    expect(log).toEqual(['DO', 'BEGIN', 'INSERT', 'ROLLBACK', 'release']);
  });

  it('is destroyed when the ROLLBACK failed, and the write\'s own failure is thrown', async () => {
    const { ctx, log } = poolRefusing({ INSERT: refused, ROLLBACK: new Error('ROLLBACK failed') });
    await expect(executeAsync(ctx, INSERT, ['a'])).rejects.toBe(refused);
    expect(log.slice(0, 5)).toEqual(['DO', 'BEGIN', 'INSERT', 'ROLLBACK', 'destroy']);
  });

  it('is destroyed when the COMMIT failed', async () => {
    const commit = new Error('COMMIT failed');
    const { ctx, log } = poolRefusing({ COMMIT: commit });
    await expect(executeAsync(ctx, INSERT, ['a'])).rejects.toBe(commit);
    expect(log.slice(0, 6)).toEqual(['DO', 'BEGIN', 'INSERT', 'SELECT', 'COMMIT', 'destroy']);
  });
});
