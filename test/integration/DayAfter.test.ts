/**
 * `pgDayAfter()` takes any unit PostgreSQL reads.
 *
 * Requires live PG (:5433): `npm run docker:livedb:up`.
 */

import { afterAll, beforeAll, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, Middleware, model } from '../../src';
import { pgDayAfter } from '../../src/drivers';
import { CONFIG } from '../helpers/bound';

@model('da_items')
class ItemModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.datetime() at?: string | null;
}
const Item = ItemModel.asModel();

beforeAll(async () => {
  DBModel.setConfig(CONFIG.postgres);
  await Middleware.run(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS da_items');
    await DBModel.execute('CREATE TABLE da_items (id BIGINT PRIMARY KEY, at TIMESTAMPTZ)');
  });
});
afterAll(async () => {
  await Middleware.run(() => DBModel.execute('DROP TABLE da_items'));
  await closeAllPools();
});

// @verifies SEC-3
it.each(['day', 'week', 'months', 'HOURS', 'day 2 hours'])('writes and compares a time of 2 %s from now', async (unit) => {
  await Middleware.run(async () => {
    const at = [Item.at, pgDayAfter(2, unit)] as never;
    await DBModel.transaction(async () => {
      await Item.create([[Item.id, 1n], at]);
      await Item.createMany([[[Item.id, 2n], at], [[Item.id, 3n], at]]);
      await Item.create([[Item.id, 4n]]);
      await Item.update([[Item.id, 4n]], [at]);
      expect(await Item.count([at])).toBe(4);
      const { rows } = await DBModel.execute('SELECT COUNT(*) AS n FROM da_items WHERE at = NOW() + $1::interval', [`2 ${unit}`]);
      expect(Number(rows[0].n)).toBe(4);
      await Item.delete([at]);
      expect(await Item.count([])).toBe(0);
    });
  });
});

// @verifies SEC-1, SEC-3
it('fails for a unit that PostgreSQL does not read', async () => {
  await Middleware.run(() => expect(Item.count([[Item.at, pgDayAfter(2, 'fortnights')] as never])).rejects.toThrow('interval'));
});
