/** Writes and reads whose values and conditions are left out in some calls, in methods that are generated. */

import { behavior } from 'behavior-contracts';
import { column, DBModel, model, parentRef, SKIP, sql, type ColumnsOf } from '../../../src/index';

@model('sk_items')
class ItemModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id!: bigint;
  @column.text() code?: string | null;
  @column.text() name?: string | null;
  @column.bigint() n?: bigint | null;
}
export const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

@model('sk_tags')
class TagModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.bigint() item_id!: bigint;
  @column.text() label?: string | null;
}
export const Tag = TagModel as typeof TagModel & ColumnsOf<TagModel>;

export interface Row { code?: string; name?: string; n?: bigint }
export interface Keyed { id: bigint; name?: string; n?: bigint }

export class SkipsRepo {
  @behavior static async create(code: string, name?: string, n?: bigint) {
    return await Item.create([[Item.code, code], [Item.name, name ?? SKIP], [Item.n, n ?? SKIP]], { returning: true });
  }
  @behavior static async createQuietly(code: string, name?: string, n?: bigint) {
    await Item.create([[Item.name, name ?? SKIP], [Item.code, code], [Item.n, n ?? SKIP]]);
  }
  @behavior static async createWithId(id?: bigint, code?: string) {
    return await Item.create([[Item.id, id ?? SKIP], [Item.code, code ?? 'made']], { returning: true });
  }
  @behavior static async upsertAll(code: string, name?: string, n?: bigint) {
    return await Item.create([[Item.code, code], [Item.name, name ?? SKIP], [Item.n, n ?? SKIP]], { onConflict: Item.code, onConflictUpdate: 'all', returning: true });
  }
  @behavior static async upsertSome(code: string, name?: string, n?: bigint) {
    await Item.create([[Item.code, code], [Item.name, name ?? SKIP], [Item.n, n ?? SKIP]], { onConflict: Item.code, onConflictUpdate: [Item.name] });
  }
  @behavior static async ignored(code: string, name?: string) {
    return await Item.create([[Item.code, code], [Item.name, name ?? SKIP]], { onConflict: Item.code, onConflictIgnore: true, returning: true });
  }
  @behavior static async createMany(rows: Row[]) {
    return await Item.createMany(rows.map((r) => [[Item.code, r.code ?? SKIP], [Item.name, r.name ?? SKIP], [Item.n, r.n ?? SKIP]] as const), { returning: true });
  }
  @behavior static async createManyQuietly(rows: Row[]) {
    await Item.createMany(rows.map((r) => [[Item.n, 7n], [Item.code, r.code ?? SKIP], [Item.name, r.name ?? SKIP]] as const));
  }
  @behavior static async createManyWithIds(rows: { id?: bigint; code: string }[]) {
    return await Item.createMany(rows.map((r) => [[Item.id, r.id ?? SKIP], [Item.code, r.code]] as const), { returning: true });
  }
  @behavior static async upsertMany(rows: { code: string; name?: string; n?: bigint }[]) {
    return await Item.createMany(rows.map((r) => [[Item.code, r.code], [Item.name, r.name ?? SKIP], [Item.n, r.n ?? SKIP]] as const), { onConflict: Item.code, onConflictUpdate: 'all', returning: true });
  }
  @behavior static async ignoreMany(rows: { code: string; name?: string }[]) {
    return await Item.createMany(rows.map((r) => [[Item.code, r.code], [Item.name, r.name ?? SKIP]] as const), { onConflict: Item.code, onConflictIgnore: true, returning: true });
  }
  @behavior static async createInSlices(rows: { code: string; name?: string }[]) {
    for (let i = 0; i < rows.length; i += 2) {
      const slice = rows.slice(i, i + 2);
      await Item.createMany(slice.map((r) => [[Item.code, r.code], [Item.name, r.name ?? SKIP]] as const));
    }
  }
  @behavior static async upsertInSlices(rows: { code: string; name?: string; n: bigint }[]) {
    for (let i = 0; i < rows.length; i += 2) {
      const slice = rows.slice(i, i + 2);
      await Item.createMany(slice.map((r) => [[Item.code, r.code], [Item.name, r.name ?? SKIP], [Item.n, r.n]] as const), { onConflict: Item.code, onConflictUpdate: 'all' });
    }
  }
  @behavior static async createTwo(code: string, name: string | undefined, other: string, n: bigint | undefined) {
    return await Item.createMany([[[Item.code, code], [Item.name, name ?? SKIP]], [[Item.code, other], [Item.n, n ?? SKIP]]], { returning: true });
  }
  @behavior static async update(id: bigint, name?: string, n?: bigint) {
    return await Item.update([[Item.id, id]], [[Item.name, name ?? SKIP], [Item.n, n ?? SKIP]], { returning: true });
  }
  @behavior static async updateQuietly(id: bigint, name?: string, n?: bigint) {
    await Item.update([[Item.id, id]], [[Item.name, name ?? SKIP], [Item.n, n ?? SKIP]]);
  }
  @behavior static async updateWhere(least: bigint, code?: string, name?: string) {
    return await Item.update([[sql`${Item.id} >= ?`, least], [Item.code, code ?? SKIP]], [[Item.n, 9n], [Item.name, name ?? SKIP]], { returning: true });
  }
  @behavior static async updateMany(rows: Keyed[]) {
    return await Item.updateMany(rows.map((r) => [[Item.id, r.id], [Item.name, r.name ?? SKIP], [Item.n, r.n ?? SKIP]] as const), { keyColumns: Item.id, returning: true });
  }
  @behavior static async delete(least: bigint, code?: string) {
    return await Item.delete([[sql`${Item.id} >= ?`, least], [Item.code, code ?? SKIP]], { returning: true });
  }
  @behavior static async find(least?: bigint, code?: string, name?: string) {
    return await Item.find([[sql`${Item.id} >= ?`, least ?? SKIP], [Item.code, code ?? SKIP], [sql`${Item.name} <> ?`, name ?? SKIP]], { order: Item.id.asc() });
  }
  @behavior static async count(code?: string, codes?: string[]) {
    return await Item.count([[Item.code, code ?? SKIP], [Item.code, codes ?? SKIP]]);
  }
  // A condition inside a subquery that may be left out: of each kind of subquery, with and without conditions that stay.
  @behavior static async inTagged(label?: string) {
    return await Item.find([Item.inSubquery([[Item.id, Tag.item_id]], [[Tag.label, label ?? SKIP]])], { order: Item.id.asc() });
  }
  @behavior static async notInTagged(label?: string) {
    return await Item.find([Item.notInSubquery([[Item.id, Tag.item_id]], [[Tag.label, label ?? SKIP]])], { order: Item.id.asc() });
  }
  @behavior static async withTag(label?: string) {
    return await Item.find([Item.exists([[Tag.item_id, parentRef(Item.id)], [Tag.label, label ?? SKIP]])], { order: Item.id.asc() });
  }
  @behavior static async anyTag(label?: string) {
    return await Item.count([Item.exists([[Tag.label, label ?? SKIP]])]);
  }
  @behavior static async untagged(label?: string, id?: bigint) {
    return await Item.count([Item.notExists([[Tag.item_id, parentRef(Item.id)], [Tag.label, label ?? SKIP], [Tag.id, id ?? SKIP]])]);
  }
  @behavior static async twoSubqueries(least?: bigint, label?: string, other?: string) {
    return await Item.find([[sql`${Item.id} >= ?`, least ?? SKIP], Item.inSubquery([[Item.id, Tag.item_id]], [[Tag.label, label ?? SKIP]]), Item.notInSubquery([[Item.id, Tag.item_id]], [[Tag.label, other ?? SKIP], [Tag.id, 2n]])], { order: Item.id.asc() });
  }
  // Beside a condition whose value may be null, which is written with an OR; the second reads the table of the statement itself.
  @behavior static async taggedOrNot(label: string | null, id?: bigint) {
    return await Item.find([Item.inSubquery([[Item.id, Tag.item_id]], [[Tag.label, label], [Tag.id, id ?? SKIP]])], { order: Item.id.asc() });
  }
  @behavior static async numbered(name: string | null, code?: string) {
    return await Item.find([Item.notInSubquery([[Item.n, Item.id]], [[Item.name, name], [Item.code, code ?? SKIP]])], { order: Item.id.asc() });
  }
  @behavior static async updateTaggedOrNot(label: string | null, id?: bigint) {
    return await Item.update([Item.exists([[Tag.item_id, parentRef(Item.id)], [Tag.label, label], [Tag.id, id ?? SKIP]])], [[Item.n, 7n]], { returning: true });
  }
  @behavior static async updateTagged(label?: string) {
    return await Item.update([Item.inSubquery([[Item.id, Tag.item_id]], [[Tag.label, label ?? SKIP]])], [[Item.n, 7n]], { returning: true });
  }
  @behavior static async deleteUntagged(label?: string, least?: bigint) {
    return await Item.delete([[sql`${Item.id} >= ?`, least ?? SKIP], Item.notInSubquery([[Item.id, Tag.item_id]], [[Tag.label, label ?? SKIP]])], { returning: true });
  }
}
