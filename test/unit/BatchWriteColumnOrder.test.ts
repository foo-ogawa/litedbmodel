/** A batch write binds each value to the column it was written with, whatever order a row lists its columns in. */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { DBModel, column, model } from '../../src';

@model('batch_order_item')
class ItemModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
  @column.text() note?: string;
}
const Item = ItemModel.asModel();

beforeAll(async () => {
  DBModel.setConfig({ driver: 'sqlite', database: ':memory:' });
  await DBModel.execute('CREATE TABLE batch_order_item (id INTEGER PRIMARY KEY, name TEXT, note TEXT)');
});
afterAll(async () => { await (DBModel as unknown as { getHandler(): { close(): Promise<void> } }).getHandler().close(); });

const stored = async () => (await DBModel.execute('SELECT id, name, note FROM batch_order_item ORDER BY id')).rows;

// @verifies WRITE-1-01
it('[WRITE-1] createMany and updateMany write each value into its own column, whatever the order in a row', async () => {
  // #region spec-WRITE-1
  await DBModel.transaction(() => Item.createMany([
    [[Item.id, 1n], [Item.name, 'a'], [Item.note, 'n1']],
    [[Item.note, 'n2'], [Item.name, 'b'], [Item.id, 2n]],
  ]));
  await DBModel.transaction(() => Item.updateMany([
    [[Item.id, 1n], [Item.name, 'A'], [Item.note, 'N1']],
    [[Item.note, 'N2'], [Item.id, 2n], [Item.name, 'B']],
  ], { keyColumns: Item.id }));
  // #endregion
  expect(await stored()).toEqual([
    { id: 1, name: 'A', note: 'N1' },
    { id: 2, name: 'B', note: 'N2' },
  ]);
});
