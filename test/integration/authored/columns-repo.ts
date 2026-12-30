/** Models with a column of every kind, read by methods that are generated: whole, a few columns of them, and with a relation. */

import { behavior } from 'behavior-contracts';
import { belongsTo, column, DBModel, hasMany, model, type ColumnsOf } from '../../../src/index';

@model('ck_items')
class ItemModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.boolean() b?: boolean | null;
  @column.decimal() m?: string | null;
  @column.float() f?: number | null;
  @column.text() t?: string | null;
  @column.uuid() u?: string | null;
  @column.datetime() at?: string | null;
  @column.date() d?: string | null;
  @column.json<unknown>() j?: unknown;
  @column.stringArray() ts?: string[] | null;
  @column.bigint() owner?: bigint | null;
  /** What the driver gives: an integer here, and bytes. */
  @column.passthrough() x?: unknown;
  @column.passthrough() raw?: unknown;
  @belongsTo(() => [Item.owner, Owner.id]) declare of: Promise<OwnerModel | null>;
}
export const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

/** It converts its rows itself, too. */
@model('ck_owners')
class OwnerModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() name?: string | null;
  @hasMany(() => [Owner.id, Item.owner], { order: () => Item.id.asc() }) declare items: Promise<ItemModel[]>;
  typeCastFromDB(): void {
    this.name = this.name?.toUpperCase();
  }
}
export const Owner = OwnerModel as typeof OwnerModel & ColumnsOf<OwnerModel>;

export class ColumnsRepo {
  @behavior static async all() {
    return await Item.find([], { order: Item.id.asc() });
  }
  @behavior static async some() {
    return await Item.find([], { select: 'id, j', order: Item.id.asc() });
  }
  @behavior static async withOwner() {
    const items = await Item.find([], { order: Item.id.asc() });
    for (const item of items) await item.of;
    return items;
  }
  @behavior static async add(id: bigint) {
    return await Item.create([[Item.id, id]], { returning: true });
  }
  @behavior static async owners() {
    const owners = await Owner.find([], { order: Owner.id.asc() });
    for (const owner of owners) await owner.items;
    return owners;
  }
}
