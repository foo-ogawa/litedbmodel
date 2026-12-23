/** Closing a routing setup closes every pool it opened, then reports the first one that did not close. */
import { describe, it, expect } from 'vitest';
import { buildRoutingConfig } from '../../src/scp/connection-routing';
import type { AsyncConnectionPool } from '../../src/scp/exec-context';

describe('closing a routing setup', () => {
  it('closes every pool and throws the first failure', async () => {
    const closed: string[] = [];
    const { close } = buildRoutingConfig([{
      config: { driver: 'postgres' },
      separateWriter: true,
      poolFactory: (_config, role) => ({
        pool: {} as AsyncConnectionPool,
        close: async () => {
          closed.push(role);
          throw new Error(`${role} did not close`);
        },
      }),
    }]);
    await expect(close()).rejects.toThrow('reader did not close');
    expect(closed).toEqual(['reader', 'writer']);
  });
});
