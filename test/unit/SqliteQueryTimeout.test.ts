/** better-sqlite3 cannot stop a statement: `queryTimeout` on SQLite is accepted, and one warning says it is not applied. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DBModel, closeAllPools } from '../../src';

/** Counts for several seconds. */
const LONG = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 30000000) SELECT count(*) AS n FROM c';

afterEach(async () => { await closeAllPools(); });

// @verifies FR-040-07
describe('TypeScript sqlite: queryTimeout', () => {
  it('TypeScript sqlite: queryTimeout is warned once, and a statement over it runs to its end', async () => {
    const warn = vi.fn();
    DBModel.setConfig({ driver: 'sqlite', database: ':memory:', queryTimeout: 1 }, { logger: { debug: () => {}, info: () => {}, warn, error: () => {} } });
    const start = Date.now();
    const { rows } = await DBModel.execute(LONG);
    expect(Date.now() - start).toBeGreaterThan(1000);
    expect(Number(rows[0].n)).toBe(30000000);
    await DBModel.execute('SELECT 1');
    expect(warn.mock.calls).toEqual([['litedbmodel: queryTimeout is not applied to SQLite: better-sqlite3 cannot stop a statement']]);
  }, 120_000);
});
