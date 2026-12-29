import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { belongsTo, column, DBModel, model, type ColumnsOf } from '../../src';

@model('cast_items')
class ItemModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() parent_id?: bigint;
  @column.boolean() active?: boolean;
  @column.decimal() price?: string;
  @belongsTo(() => [Item.parent_id, Item.id])
  declare parent: Promise<ItemModel | null>;
}
const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

export class Items {
  @behavior static async all() {
    return await Item.find([]);
  }
  @behavior static async ids() {
    return await Item.find([], { select: 'id' });
  }
  @behavior static async withParent() {
    const items = await Item.find([], { select: 'id, parent_id' });
    for (const item of items) await item.parent;
    return items;
  }
  @behavior static async create(active: boolean) {
    await Item.create([[Item.active, active]]);
  }
}
