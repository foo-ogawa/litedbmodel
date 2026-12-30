/**
 * Every kind of value in every place, on SQLite: what the specification says of the pair (`EXPECTED`), and of a pair it says
 * nothing of, what the published version does. What is another than in the published version is in the list of `published/changed.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, DBModel } from '../../src';
import { checkValues } from './check-values';

// @verifies GEN-4
describe('every kind of value in every place, on sqlite', () => {
  beforeAll(() => { DBModel.setConfig({ driver: 'sqlite', database: ':memory:' }); });
  afterAll(async () => { await closeAllPools(); });
  it('does what the specification says, or what the published version does', async () => {
    const { wrong, told } = await checkValues('sqlite');
    console.log(told);
    expect(wrong.join('\n')).toBe('');
  }, 60_000);
});
