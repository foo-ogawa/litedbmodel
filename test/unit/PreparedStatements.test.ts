/**
 * Which PostgreSQL statements run as named prepared statements: a text that repeats, on both the generated
 * code's connection and the v1 driver, unless the connection's `preparedStatements` is false.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { executeAsync, pgConnectionPool, PooledAsyncContext } from '../../src/scp';
import { PostgresDriver, closeAllPools } from '../../src/drivers/postgres';
import { fakePgPool } from '../helpers/fakePools';

type Sent = string | { name?: string; text: string };
const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
const names = (): (string | undefined)[] => (query.mock.calls as unknown as [Sent][]).map(([q]) => (typeof q === 'string' ? undefined : q.name));

beforeEach(() => query.mockClear());
afterEach(closeAllPools);

const generated = (options?: { preparedStatements?: boolean }) => {
  const ctx = new PooledAsyncContext(pgConnectionPool(fakePgPool(query as never) as never, options));
  return (sql: string) => executeAsync(ctx, sql, [1]);
};
const v1 = (options: { preparedStatements?: boolean } = {}) => {
  const driver = new PostgresDriver({ config: { database: 'd', ...options } });
  (driver as unknown as { pool: unknown }).pool = fakePgPool(query as never);
  return (sql: string) => driver.execute(sql, [1]);
};

test.each([['generated', generated], ['v1', v1]] as const)('%s: a text is named from the second time, and keeps its name', async (_path, open) => {
  const run = open();
  for (let i = 0; i < 3; i++) await run(`SELECT 1 /* ${_path} */`);
  await run(`SELECT 2 /* ${_path} */`);
  const [first, second, third, other] = names();
  expect([first, other]).toEqual([undefined, undefined]);
  expect(second).toMatch(/^ldb/);
  expect(third).toBe(second);
});

test.each([['generated', generated], ['v1', v1]] as const)('%s: preparedStatements: false names nothing', async (_path, open) => {
  const run = open({ preparedStatements: false });
  for (let i = 0; i < 3; i++) await run(`SELECT 3 /* ${_path} */`);
  expect(names()).toEqual([undefined, undefined, undefined]);
});

test('several statements in one text are never prepared', async () => {
  const run = generated();
  for (let i = 0; i < 3; i++) await run('SELECT 1; SELECT 2');
  expect(names()).toEqual([undefined, undefined, undefined]);
});
