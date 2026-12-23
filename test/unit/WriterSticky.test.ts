/** Reads after a commit go to the writer as the config says: the one in use, with and without a middleware. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DBModel, Middleware, closeAllPools, getDBHandler, initDBHandler } from '../../src';
import { fakePgPool } from '../helpers/fakePools';

class Passing extends Middleware {}
const READER = { host: 'reader.invalid', database: 'd', user: 'u', password: 'p' };
const writerConfig = { ...READER, host: 'writer.invalid' };

beforeEach(() => DBModel.clearMiddlewares());
afterEach(async () => {
  DBModel.clearMiddlewares();
  await closeAllPools();
});

/** Whether a read after a commit went to the writer. */
async function readsWriter(transactionOption?: boolean): Promise<boolean> {
  const [reader, writer] = [vi.fn(async () => ({ rows: [], rowCount: 0 })), vi.fn(async () => ({ rows: [], rowCount: 0 }))];
  Object.assign(getDBHandler().getDriver(), { pool: fakePgPool(reader as never), writerPool: fakePgPool(writer as never) });
  await Middleware.run(async () => {
    await DBModel.transaction(async () => undefined, { useWriterAfterTransaction: transactionOption });
    writer.mockClear();
    await DBModel.execute('SELECT 1');
  });
  expect(reader.mock.calls.length + writer.mock.calls.length).toBe(1);
  return writer.mock.calls.length === 1;
}

it.each([['no middleware', false], ['a middleware', true]] as const)('with %s', async (_, middleware) => {
  if (middleware) DBModel.use(Passing);
  for (const [first, second] of [[true, false], [false, true]]) {
    DBModel.setConfig(READER, { writerConfig, useWriterAfterTransaction: first });
    expect(await readsWriter()).toBe(first);
    expect(await readsWriter(false)).toBe(false);
    initDBHandler(READER, { writerConfig, useWriterAfterTransaction: second });
    expect(await readsWriter()).toBe(second);
  }
});
