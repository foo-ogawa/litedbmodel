/** `findById` with each option, and what it shares with `find`, in methods that are generated: of models with one key column and with two. */

import { behavior, type Int } from 'behavior-contracts';
import { column, DBModel, model, sql, type ColumnsOf } from '../../../src/index';

/** The order and the grouping are those of its `find`. */
@model('fo_owners', { order: () => Owner.name.desc(), group: () => 'id, name' })
class OwnerModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string | null;
}
export const Owner = OwnerModel as typeof OwnerModel & ColumnsOf<OwnerModel>;

@model('fo_items')
class ItemModel extends DBModel {
  @column.bigint({ primaryKey: true }) owner?: bigint;
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string | null;
}
export const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

/** There is a table of this name too, with other rows. */
@model('fo_names')
class NameModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string | null;
  static QUERY = 'SELECT id, name FROM fo_owners';
}
export const Name = NameModel as typeof NameModel & ColumnsOf<NameModel>;

@model('fo_named_items')
class NamedItemModel extends DBModel {
  @column.bigint({ primaryKey: true }) owner?: bigint;
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string | null;
  static from(least: bigint) {
    return this.withQuery(sql`SELECT owner, id, name FROM fo_items WHERE owner >= ${least}`);
  }
}
export const NamedItem = NamedItemModel as typeof NamedItemModel & ColumnsOf<NamedItemModel>;

@model('fo_marks')
class MarkModel extends DBModel {
  @column.bigint({ primaryKey: true }) of_owner?: bigint;
  @column.text() mark?: string | null;
}
export const Mark = MarkModel as typeof MarkModel & ColumnsOf<MarkModel>;

/** Both tables have an `id` and a `name`. */
const JOIN = 'INNER JOIN fo_items i ON i.owner = fo_owners.id AND i.name <> ?';

export class FindByIdRepo {
  @behavior static async plain(ids: bigint[]) {
    return await Owner.findById({ values: ids.map((id) => [id]) }, { order: Owner.id.asc() });
  }
  @behavior static async page(ids: bigint[], limit: Int, offset: Int) {
    return await Owner.findById({ values: ids.map((id) => [id]) }, { order: Owner.id.asc(), limit, offset });
  }
  @behavior static async none(id: bigint) {
    return await Owner.findById({ values: [[id]] }, { limit: 0 });
  }
  @behavior static async joined(id: bigint) {
    return await Owner.findById({ values: [[id]] }, { join: JOIN, joinParams: ['z'], select: 'fo_owners.id, i.name', order: 'i.name' });
  }
  @behavior static async joinedMany(ids: bigint[]) {
    return await Owner.findById({ values: ids.map((id) => [id]) }, { join: JOIN, joinParams: ['b'], select: 'fo_owners.id, i.name', order: 'i.name' });
  }
  @behavior static async grouped(ids: bigint[]) {
    return await Owner.findById({ values: ids.map((id) => [id]) }, { join: JOIN, joinParams: ['z'], select: 'fo_owners.id, MAX(i.name) AS name', group: 'fo_owners.id', order: 'fo_owners.id' });
  }
  /** The table is called otherwise, and the joined one has no column of the name of the key. */
  @behavior static async joinedAs(ids: bigint[]) {
    return await Owner.findById({ values: ids.map((id) => [id]) }, { tableName: 'fo_owners o', join: 'INNER JOIN fo_marks m ON m.of_owner = o.id', select: 'o.id, m.mark AS name', order: 'o.id' });
  }
  @behavior static async appended(id: bigint) {
    return await Owner.findById({ values: [[id]] }, { append: 'LIMIT 1' });
  }
  @behavior static async ofCte(ids: bigint[]) {
    return await Owner.findById({ values: ids.map((id) => [id]) }, { cte: { name: 'recent', sql: 'SELECT id, name FROM fo_owners WHERE id > ?', params: [1] }, tableName: 'recent', order: Owner.id.asc() });
  }
  @behavior static async pairs(owner: bigint, id: bigint) {
    return await Item.findById({ values: [[owner, id], [2n, 1n]] }, { tableName: 'fo_items AS x', order: 'x.owner, x.id', limit: 5 });
  }
  @behavior static async pairsJoined(keys: { owner: bigint; id: bigint }[]) {
    return await Item.findById(
      { values: keys.map((k) => [k.owner, k.id]) },
      { join: 'INNER JOIN fo_owners o ON o.id = fo_items.owner', select: 'fo_items.owner, fo_items.id, o.name', order: 'fo_items.owner, fo_items.id' },
    );
  }
  @behavior static async queried(ids: bigint[]) {
    return await Name.findById({ values: ids.map((id) => [id]) }, { order: Name.id.asc() });
  }
  @behavior static async queriedWith(least: bigint, keys: { owner: bigint; id: bigint }[]) {
    return await NamedItem.from(least).findById({ values: keys.map((k) => [k.owner, k.id]) }, { order: [NamedItem.owner.asc(), NamedItem.id.asc()], limit: 5 });
  }
  /** `find` with a list of keys of two columns, from a table called otherwise than by the model. */
  @behavior static async found(keys: { owner: bigint; id: bigint }[]) {
    return await Item.find([[[Item.owner, Item.id], keys.map((k) => [k.owner, k.id])]], { tableName: 'fo_items AS x', order: 'x.owner, x.id' });
  }
  @behavior static async foundEither(owner: bigint, id: bigint, name: string) {
    return await Item.find([Item.or([[[Item.owner, Item.id], [[owner, id]]]], [[Item.name, name]])], { tableName: 'fo_items AS x', order: 'x.owner, x.id' });
  }
  /** One column of the key is of the joined table, which is called as its model does. */
  @behavior static async foundJoined(owner: bigint, mark: string) {
    return await Item.find(
      [[[Item.owner, Mark.mark], [[owner, mark], [2n, 'red']]]],
      { tableName: 'fo_items AS x', join: 'INNER JOIN fo_marks ON fo_marks.of_owner = x.owner', select: 'x.owner, x.id, x.name', order: 'x.owner, x.id' },
    );
  }
  /** The column in the subquery is that of its own table, which has the names of the other. */
  @behavior static async foundWhere(owner: bigint, id: bigint, other: bigint) {
    return await Item.find(
      [[[Item.owner, Item.id], [[owner, id]]], Item.exists([[Item.owner, other]])],
      { tableName: 'fo_items AS x', order: 'x.owner, x.id' },
    );
  }
}
