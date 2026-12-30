/** Closing the pools of a routing config closes all of them and reports the first failure. */
import { describe, it, expect } from 'vitest';
import { buildRoutingConfig, type AsyncConnectionPool } from '../../src/scp';

// @verifies CONF-4
describe('closing a routing config', () => {
  it('closes every pool and fails with the first failure', async () => {
    const closed: number[] = [];
    let built = 0;
    const poolFactory = () => {
      const n = ++built;
      return {
        pool: {} as AsyncConnectionPool,
        close: async () => {
          closed.push(n);
          if (n < 3) throw new Error(`failure of pool ${n}`);
        },
      };
    };
    const { close } = buildRoutingConfig([{ poolFactory }, { name: 'b', poolFactory }, { name: 'c', poolFactory }]);

    await expect(close()).rejects.toThrow('failure of pool 1');
    expect(closed).toEqual([1, 2, 3]);
  });
});
