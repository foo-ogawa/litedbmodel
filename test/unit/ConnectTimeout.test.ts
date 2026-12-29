/**
 * `DBConfig.timeout` (seconds): the wait for a connection of the pools `DBModel.setConfig` builds.
 */
import { describe, it, expect } from 'vitest';
import { toConnectionConfig } from '../../src/scp/dbmodel-runtime';
import { resolveConnectionConfig } from '../../src/scp/connection-routing';

const waitOf = (timeout?: number): number =>
  resolveConnectionConfig({ ...toConnectionConfig({ database: 'd', ...(timeout !== undefined ? { timeout } : {}) }), driver: 'postgres' })
    .connectTimeoutMillis;

// @verifies CONF-8
describe('DBConfig.timeout', () => {
  it('is 30 s when it is not given, and no limit when it is 0', () => {
    expect(waitOf(0)).toBe(0);
    expect(waitOf()).toBe(30000);
  });

  it('is the seconds given otherwise', () => {
    expect(waitOf(5)).toBe(5000);
  });

  it('leaves the statement timeout alone', () => {
    expect(toConnectionConfig({ database: 'd', timeout: 0 }).queryTimeout).toBeUndefined();
  });
});

// @verifies CONF-8
describe('ConnectionConfig.connectTimeoutMillis', () => {
  it('0 is no limit', () => {
    expect(resolveConnectionConfig({ driver: 'postgres', connectTimeoutMillis: 0 }).connectTimeoutMillis).toBe(0);
  });
});
