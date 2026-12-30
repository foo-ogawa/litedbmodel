/** What `typed-calls.test.ts` calls with another type, and generates the module of each database from. */
import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, DBModel, model, type ColumnsOf } from '../../src';

@model('tc_items')
class ItemModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
  @column.text() label!: string;
}
export const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

export class ItemRepo {
  @behavior static async byId(id: bigint) {
    return await Item.find([[Item.id, id]]);
  }
}
