/** One of two modules with a model of the same name, and of the same columns ({@link ../same-name.test.ts}). */
import { behavior } from 'behavior-contracts';
import { column, DBModel, model, type ColumnsOf } from '../../../src';

@model('same_name_items')
class ItemModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  where(): string { return 'a'; }
}
export const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

export class ItemsA {
  @behavior static async all() {
    return await Item.find([], { order: Item.id.asc() });
  }
}
