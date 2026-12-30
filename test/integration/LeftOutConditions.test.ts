/** An update or a delete of which every condition is left out fails, and no row is changed. */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, SKIP, closeAllPools, column, model } from '../../src';
import type { ColumnsOf } from '../../src';
import { mysqlConfig, pgConfig, sqliteConfig } from '../helpers/setup';

const configs = { sqlite: sqliteConfig, postgres: { ...pgConfig, driver: 'postgres' as const }, mysql: mysqlConfig };

function defineModels(db: keyof typeof configs) {
  const Base = DBModel.createDBBase(configs[db]);
  @model('left_out_row')
  class RowModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() label?: string;
    @column.text() note?: string;
  }
  const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;
  @model('left_out_row', { filter: () => [[Kept.note, 'kept']] })
  class KeptModel extends RowModel {}
  const Kept = KeptModel as typeof KeptModel & ColumnsOf<KeptModel>;
  return { Base, Row, Kept };
}

afterAll(() => closeAllPools());

// @verifies FR-025-04
describe.each(['sqlite', 'postgres', 'mysql'] as const)('%s', (db) => {
  const { Base, Row, Kept } = defineModels(db);
  beforeAll(async () => {
    await Base.execute('DROP TABLE IF EXISTS left_out_row');
    await Base.execute('CREATE TABLE left_out_row (id INT PRIMARY KEY, label VARCHAR(20), note VARCHAR(20))');
    return async () => { await Base.execute('DROP TABLE IF EXISTS left_out_row'); };
  });
  const rows = async () => (await Base.execute('SELECT id, label, note FROM left_out_row ORDER BY id')).rows;
  beforeEach(async () => {
    await Base.execute('DELETE FROM left_out_row');
    await Base.execute("INSERT INTO left_out_row (id, label, note) VALUES (1, 'a', 'kept'), (2, 'b', 'kept'), (3, 'c', NULL)");
  });

  const none = { 'one that is SKIP': [[Row.id, SKIP]], 'two that are SKIP': [[Row.id, SKIP], [Row.label, SKIP]], 'none at all': [], 'an or() of SKIP': [Row.or([[Row.id, SKIP]], [[Row.label, SKIP]])] };
  const writes = {
    delete: (M: typeof Row, conditions: unknown) => M.delete(conditions as never),
    'delete with returning': (M: typeof Row, conditions: unknown) => M.delete(conditions as never, { returning: true }),
    update: (M: typeof Row, conditions: unknown) => M.update(conditions as never, [[M.label, 'new']] as never),
    'update with returning': (M: typeof Row, conditions: unknown) => M.update(conditions as never, [[M.label, 'new']] as never, { returning: true }),
  };
  describe.each(Object.keys(writes) as (keyof typeof writes)[])('%s', (write) => {
    it.each(Object.keys(none) as (keyof typeof none)[])('fails with %s, and changes no row', async (conditions) => {
      for (const M of [Row, Kept as unknown as typeof Row]) {
        const before = await rows();
        await expect(Base.transaction(() => writes[write](M, none[conditions]))).rejects.toThrow(/condition/);
        expect(await rows()).toEqual(before);
      }
    });
  });
});
