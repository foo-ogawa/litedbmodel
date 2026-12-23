/**
 * `setConfig` called again builds the configuration from the defaults and that call alone: the writer and the limits of
 * the earlier call are gone. Fake pools: no database.
 */
import { describe, it, expect, vi } from 'vitest';
import { DBModel, type DBHandler } from '../../src';
import { fakePgPool } from '../helpers/fakePools';

const MAIN = { driver: 'postgres' as const, host: 'main.invalid', database: 'd', user: 'u', password: 'p' };

/** Where one write of `model` went, its pools replaced by fakes. */
async function written(model: typeof DBModel): Promise<'main' | 'writer'> {
  const [main, writer] = [vi.fn(async () => ({ rows: [], rowCount: 0 })), vi.fn(async () => ({ rows: [], rowCount: 0 }))];
  const handler = (model as unknown as { _handler: DBHandler })._handler;
  Object.assign(handler.getDriver(), { pool: fakePgPool(main as never), writerPool: fakePgPool(writer as never) });
  await model.execute('UPDATE t SET n = 1');
  expect(main.mock.calls.length + writer.mock.calls.length).toBe(1);
  return writer.mock.calls.length === 1 ? 'writer' : 'main';
}

describe('setConfig called again', () => {
  // @verifies FR-309
  it('writes to the database of the new call, not to the writer of the earlier one, and keeps no earlier limit', async () => {
    const Base = DBModel.createDBBase(MAIN, { writerConfig: { ...MAIN, host: 'writer.invalid' }, findHardLimit: 10 });
    expect(await written(Base)).toBe('writer');

    Base.setConfig(MAIN);
    expect(await written(Base)).toBe('main');
    expect(Base.getLimitConfig().findHardLimit).toBeUndefined();
  });
});
