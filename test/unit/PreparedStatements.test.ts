/**
 * Which PostgreSQL statements run as named prepared statements: a text that repeats, when the connection asks for
 * it. The v1 driver asks unless its config says `preparedStatements: false`; generated code only on `true`.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { executeAsync, pgConnectionPool, PooledAsyncContext } from '../../src/scp';
import { pgPoolFactory } from '../../src/scp/makesql/pool-executor';
import { resolveConnectionConfig } from '../../src/scp/connection-routing';
import { PostgresDriver, closeAllPools } from '../../src/drivers/postgres';
import { fakePgPool } from '../helpers/fakePools';

type Prepare = { preparedStatements?: boolean };
type Run = (sql: string) => Promise<unknown>;
const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
const pool = () => fakePgPool(query as never) as never;
const nameOf = (sent: unknown) => (typeof sent === 'string' ? undefined : (sent as { name?: string }).name);
/** Run a text three times and another once; the name each was sent with. */
async function names(run: Run): Promise<(string | undefined)[]> {
  query.mockClear();
  const id = Math.random();
  for (const n of [1, 1, 1, 2]) await run(`SELECT ${n} /* ${id} */`);
  return (query.mock.calls as unknown[][]).map(([sent]) => nameOf(sent));
}
const NAMED = [undefined, expect.stringMatching(/^ldb/), expect.stringMatching(/^ldb/), undefined];
const UNNAMED = [undefined, undefined, undefined, undefined];

beforeEach(() => query.mockClear());
afterEach(closeAllPools);

const onPool = (options?: Prepare): Run => {
  const ctx = new PooledAsyncContext(pgConnectionPool(pool(), options));
  return (sql) => executeAsync(ctx, sql, [1]);
};
const fromConfig = (config: Prepare): Run => {
  class Pool { constructor() { return Object.assign(pool() as object, { on: () => undefined }); } }
  const made = pgPoolFactory({ Pool, types: { setTypeParser: () => undefined } } as never)(resolveConnectionConfig(config), 'reader');
  const ctx = new PooledAsyncContext(made.pool);
  return (sql) => executeAsync(ctx, sql, [1]);
};
const v1 = (config: Prepare = {}, writerConfig?: Prepare): Run => {
  const driver = new PostgresDriver({ config: { database: 'd', ...config }, ...(writerConfig ? { writerConfig: { database: 'w', ...writerConfig } } : {}) });
  Object.assign(driver, { pool: pool(), ...(writerConfig ? { writerPool: pool() } : {}) });
  return (sql) => (writerConfig ? driver.executeWrite(sql, [1]) : driver.execute(sql, [1]));
};

// @verifies FR-511
test.each([['a pool of the caller’s', onPool], ['a config', (o: Prepare = {}) => fromConfig(o)]] as const)('generated code on %s: prepares only when asked', async (_on, open) => {
  expect(await names(open())).toEqual(UNNAMED);
  expect(await names(open({ preparedStatements: true }))).toEqual(NAMED);
});

// @verifies FR-511
test('the v1 driver prepares unless preparedStatements is false', async () => {
  expect(await names(v1())).toEqual(NAMED);
  expect(await names(v1({ preparedStatements: false }))).toEqual(UNNAMED);
});

// @verifies FR-509
test('the v1 writer follows the main config unless its own config says', async () => {
  expect(await names(v1({ preparedStatements: false }, {}))).toEqual(UNNAMED);
  expect(await names(v1({ preparedStatements: false }, { preparedStatements: true }))).toEqual(NAMED);
  expect(await names(v1({}, { preparedStatements: false }))).toEqual(UNNAMED);
});

test('a text keeps its name, and several statements in one text are never prepared', async () => {
  const run = onPool({ preparedStatements: true });
  const [, second, third] = await names(run);
  expect(third).toBe(second);
  query.mockClear();
  for (let i = 0; i < 3; i++) await run('SELECT 1; SELECT 2');
  expect((query.mock.calls as unknown[][]).map(([sent]) => sent)).toEqual(Array(3).fill('SELECT 1; SELECT 2'));
});
