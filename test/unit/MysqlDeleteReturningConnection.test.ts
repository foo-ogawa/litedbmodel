/**
 * A `DELETE … RETURNING` on MySQL runs in a transaction of its own when there is none. A connection on which that one could
 * not be ended is closed, and the caller is given the failure of the statement.
 */
import { describe, expect, it } from 'vitest';
import { Middleware } from '../../src';
import { mysqlConnectionPool, PooledAsyncContext } from '../../src/scp';
import { executeAsync } from '../../src/scp/exec-context';

/** A pool of one connection, which refuses the statements that start with a key of `refused`. */
function poolRefusing(refused: Record<string, Error>) {
  const log: string[] = [];
  const conn = {
    async query(given: string | { sql: string }): Promise<[unknown, unknown]> {
      const verb = (typeof given === 'string' ? given : given.sql).split(' ')[0];
      log.push(verb);
      if (refused[verb] !== undefined) throw refused[verb];
      if (verb === 'SELECT') return [[{ id: 1 }], undefined];
      return [{ affectedRows: 1, insertId: 0, serverStatus: 2 }, undefined];
    },
    release: () => void log.push('release'),
    destroy: () => void log.push('destroy'),
  };
  const ctx = new PooledAsyncContext(mysqlConnectionPool({ getConnection: async () => conn } as never));
  return { log, run: () => Middleware.run(() => executeAsync(ctx, 'DELETE FROM t WHERE id = ? RETURNING id', [1])) };
}

// @verifies RAW-2-1, TX-4
describe('the connection a DELETE … RETURNING ran on (MySQL)', () => {
  const refused = new Error('the write was refused');

  it('goes back to the pool when the ROLLBACK succeeded', async () => {
    const { log, run } = poolRefusing({ DELETE: refused });
    await expect(run()).rejects.toBe(refused);
    expect(log.slice(0, 5)).toEqual(['DO', 'BEGIN', 'SELECT', 'DELETE', 'ROLLBACK']);
    expect(log).not.toContain('destroy');
  });

  it('is closed when the ROLLBACK failed, and the failure of the write is given', async () => {
    const { log, run } = poolRefusing({ DELETE: refused, ROLLBACK: new Error('no ROLLBACK') });
    await expect(run()).rejects.toBe(refused);
    expect(log.slice(0, 6)).toEqual(['DO', 'BEGIN', 'SELECT', 'DELETE', 'ROLLBACK', 'destroy']);
  });

  it('is closed when the COMMIT failed', async () => {
    const commit = new Error('no COMMIT');
    const { log, run } = poolRefusing({ COMMIT: commit });
    await expect(run()).rejects.toBe(commit);
    expect(log.slice(0, 6)).toEqual(['DO', 'BEGIN', 'SELECT', 'DELETE', 'COMMIT', 'destroy']);
  });
});
