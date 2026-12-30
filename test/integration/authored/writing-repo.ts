/** The ways to write a condition, an order and a value besides `[column, value]`, in methods that are generated. */

import { behavior } from 'behavior-contracts';
import { column, dbCast, dbCastIn, dbDynamic, dbIn, dbNotNull, dbNow, dbNull, dbRaw, DBModel, model, SKIP, sql, dbUuid, dbUuidIn, type ColumnsOf } from '../../../src/index';

@model('wr_items')
class ItemModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.bigint() n?: bigint | null;
  @column.text() t?: string | null;
  @column.uuid() u?: string | null;
  @column.boolean() b?: boolean | null;
  @column.datetime() at?: string | null;
}
export const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

export class WritingRepo {
  @behavior static async inRange(min: bigint, max: bigint) {
    return await Item.find({ ...Item.n.gt(min), ...Item.n.lt(max) }, { order: Item.id.asc() });
  }
  @behavior static async constants() {
    return await Item.find({ ...Item.n.gte(10n), ...Item.n.lte(20n), ...Item.b.eq(true), ...Item.t.isNotNull() }, { order: Item.id.asc() });
  }
  @behavior static async byText(pattern: string, not: string) {
    return await Item.findOne({ ...Item.t.like(pattern), ...Item.t.ne(not) }, { order: Item.id.asc() });
  }
  @behavior static async byUuids(ids: string[], not: string) {
    return await Item.count({ ...Item.u.in(ids), ...Item.u.ne(not) });
  }
  @behavior static async byNumbers(ids: bigint[], from: bigint, to: bigint) {
    return await Item.count({ ...Item.n.notIn(ids), ...Item.n.between(from, to) });
  }
  @behavior static async either(n: bigint, u: string) {
    return await Item.count([Item.or(Item.n.eq(n), { ...Item.u.eq(u), ...Item.t.isNull() }, [[Item.id, 1n]])]);
  }
  @behavior static async special(ids: bigint[], text: string) {
    return await Item.find([[Item.n, dbIn(ids)], [Item.t, dbNotNull()], [Item.t, dbDynamic('LOWER(?)', [text])]], { order: Item.id.asc() });
  }
  @behavior static async listInQuery(ts: string[], us: string[]) {
    return await Item.find([sql`${Item.id} IN (SELECT ${Item.id} FROM wr_items WHERE ${Item.t} IN (${ts}) OR ${Item.u} in ( ${us} ))`], { order: Item.id.asc() });
  }
  @behavior static async listLeftOut(us: string[], t: string) {
    return await Item.find([sql`${Item.t} = ${t} OR ${Item.u} NOT IN (${us}) AND ${Item.b} = ${true}`], { order: Item.id.asc() });
  }
  @behavior static async listBeside(ts: string[]) {
    return await Item.find([[sql`${Item.t} IN (?) AND id > 1`, ts]], { order: Item.id.asc() });
  }
  @behavior static async listLeftOutBeside(ts: string[]) {
    return await Item.find([[sql`${Item.t} NOT IN (?) AND id > 1`, ts]], { order: Item.id.asc() });
  }
  @behavior static async renamed(id: bigint, t: string) {
    const done = await DBModel.execute('UPDATE wr_items SET t = ? WHERE id = ?', [t, id]);
    return done.rowCount;
  }
  @behavior static async nulls() {
    return await Item.count([[Item.n, dbNull()]]);
  }
  @behavior static async ascFirst() {
    return await Item.find([], { order: [Item.n.ascNullsFirst(), Item.id.asc()] });
  }
  @behavior static async ascLast() {
    return await Item.find([], { order: [Item.n.ascNullsLast(), Item.id.asc()] });
  }
  @behavior static async descFirst() {
    return await Item.find([], { order: [Item.n.descNullsFirst(), Item.id.asc()] });
  }
  @behavior static async descLast() {
    return await Item.find([], { order: [Item.n.descNullsLast(), Item.id.asc()], limit: 3 });
  }
  @behavior static async increment(id: bigint, by: bigint) {
    await Item.update({ ...Item.id.eq(id) }, [[Item.n, dbDynamic('n + ?', [by])], [Item.t, dbRaw("'raw'")]]);
    return await Item.findById({ values: [[id]] });
  }
  @behavior static async touched(id: bigint) {
    await Item.update([[Item.id, id]], [[Item.at, dbNow()]]);
    return await Item.count([[Item.id, id], sql`${Item.at} IS NOT NULL`]);
  }
  @behavior static async createdNow(id: bigint) {
    await Item.create([[Item.id, id], [Item.at, dbNow()], [Item.n, dbRaw('1 + 1')], [Item.t, dbDynamic('UPPER(?)', ['x'])]]);
    return await Item.count([[Item.id, id], [Item.n, 2n], [Item.t, 'X'], sql`${Item.at} IS NOT NULL`]);
  }
  @behavior static async removed(min: bigint) {
    await Item.delete(Item.n.gt(min));
    return await Item.count({});
  }
}

interface NewItem { id: bigint; t?: string; n?: bigint }

/** A column written twice, and more than one list. */
export class TwiceRepo {
  @behavior static async created(id: bigint, t?: string) {
    await Item.create([[Item.id, id], [Item.t, 'first'], [Item.t, t ?? 'none']]);
    return await Item.findOne([[Item.id, id]], { select: 'id, t' });
  }
  @behavior static async updated(id: bigint, t?: string) {
    await Item.update([[Item.id, id]], [[Item.t, 'first'], [Item.t, t ?? null]]);
    return await Item.findOne([[Item.id, id]], { select: 'id, t' });
  }
  @behavior static async createdMany(items: NewItem[]) {
    await Item.createMany(items.map((i) => [[Item.id, i.id], [Item.t, 'first'], [Item.t, i.t ?? 'none']]));
    return await Item.find([[Item.id, items.map((i) => i.id)]], { select: 'id, t', order: Item.id.asc() });
  }
  @behavior static async updatedMany(items: NewItem[]) {
    await Item.updateMany(items.map((i) => [[Item.id, i.id], [Item.t, SKIP], [Item.t, i.t ?? 'none'], [Item.t, SKIP]]), { keyColumns: Item.id });
    return await Item.find([[Item.id, items.map((i) => i.id)]], { select: 'id, t', order: Item.id.asc() });
  }
  @behavior static async found(n: bigint, m?: bigint) {
    return await Item.find([[Item.n, n], [Item.n, m ?? SKIP]], { select: 'id', order: Item.id.asc() });
  }
  @behavior static async foundBy(n: bigint, m: bigint) {
    return await Item.find({ ...Item.n.eq(n), ...Item.n.eq(m) }, { select: 'id', order: Item.id.asc() });
  }
  @behavior static async within(n: bigint, m: bigint) {
    return await Item.find([[sql`${Item.n} > ?`, n], [sql`${Item.n} > ?`, m]], { select: 'id', order: Item.id.asc() });
  }
  @behavior static async twoCreates(items: NewItem[], others: NewItem[]) {
    await Item.createMany(items.map((i) => [[Item.id, i.id], [Item.t, i.t]]));
    await Item.createMany(others.map((i) => [[Item.id, i.id], [Item.n, i.n], [Item.t, i.t]]));
    return await Item.count([]);
  }
  @behavior static async createAndRemove(items: NewItem[], gone: bigint[]) {
    const created = await Item.createMany(items.map((i) => [[Item.id, i.id], [Item.t, i.t]]), { returning: true });
    const removed = await Item.delete([[Item.id, gone]], { returning: true });
    return { created, removed };
  }
  @behavior static async ofTwoLists(ids: bigint[], ts: string[]) {
    const [a, b] = await Promise.all([Item.find([[Item.id, ids]], { select: 'id', order: Item.id.asc() }), Item.find([[Item.t, ts], [Item.id, ids]], { select: 'id', order: Item.id.asc() })]);
    return { a, b };
  }
}

/** Lists of keys of several columns. */
export class TuplesRepo {
  @behavior static async found(a: bigint, b: bigint, c: bigint, d: bigint) {
    return await Item.find([[[Item.id, Item.n], [[a, b], [c, d]]]], { select: 'id', order: Item.id.asc() });
  }
  @behavior static async foundByMixed(id: bigint, t: string, other: bigint) {
    return await Item.find([[[Item.id, Item.t], [[id, t], [other, 'ab']]]], { select: 'id', order: Item.id.asc() });
  }
  @behavior static async foundByRows(rows: { id: bigint; n: bigint }[]) {
    return await Item.find([[[Item.id, Item.n], rows.map((r) => [r.id, r.n])]], { select: 'id', order: Item.id.asc() });
  }
  @behavior static async foundByMixedRows(rows: { id: bigint; t: string }[]) {
    return await Item.find([[[Item.t, Item.id], rows.map((r) => [r.t, r.id])]], { select: 'id', order: Item.id.asc() });
  }
  @behavior static async foundByConstants() {
    return await Item.find([[[Item.id, Item.t], [[1n, 'a'], [2n, 'none']]]], { select: 'id', order: Item.id.asc() });
  }
  @behavior static async removed(a: bigint, b: bigint, c: bigint, d: bigint) {
    return await Item.delete([[[Item.id, Item.n], [[a, b], [c, d]]]], { returning: true });
  }
  @behavior static async updated(id: bigint, t: string) {
    const keys = [[id, t], [2n, t]] as [bigint, string][];
    await Item.update([[[Item.id, Item.t], keys]], [[Item.t, 'z']]);
    return await Item.count([[Item.t, 'z']]);
  }
  @behavior static async either(id: bigint, t: string, n: bigint) {
    return await Item.find([Item.or([[[Item.id, Item.t], [[id, t]]]], [[Item.n, n]])], { select: 'id', order: Item.id.asc() });
  }
}

/** Values that are given a type, and names the generated code has of its own. */
export class CastsRepo {
  @behavior static async byUuid(u: string) {
    return await Item.find([[Item.u, dbUuid(u)]], { select: 'id', order: Item.id.asc() });
  }
  @behavior static async byUuids(us: string[]) {
    return await Item.find([[Item.u, dbUuidIn(us)]], { select: 'id', order: Item.id.asc() });
  }
  @behavior static async byCast(n: string, above: string) {
    return await Item.find([[Item.n, dbCast(n, 'bigint', '<=')], [Item.id, dbCast(above, 'bigint', '>')]], { select: 'id', order: Item.id.asc() });
  }
  @behavior static async byCasts(ns: string[]) {
    return await Item.find([[Item.n, dbCastIn(ns, 'bigint')]], { select: 'id', order: Item.id.asc() });
  }
  @behavior static async byConstants() {
    return await Item.find([[Item.n, dbCastIn(['10', '30'], 'bigint')], [Item.id, dbCast('1', 'bigint', '>=')]], { select: 'id', order: Item.id.asc() });
  }
  @behavior static async written(id: bigint, u: string, other: string) {
    await Item.create([[Item.id, id], [Item.u, dbUuid(u)]]);
    await Item.update([[Item.u, dbUuid(u)]], [[Item.u, dbUuid(other)], [Item.t, dbCast('z', 'text')]]);
    return await Item.count([[Item.u, other]]);
  }
  @behavior static async named(run: bigint, g: string, v: string, BigInt: bigint, rows: NewItem[], x: string) {
    await Item.createMany(rows.map((r) => [[Item.id, r.id], [Item.t, r.t]]));
    return await Item.find([Item.or([[Item.n, run]], [[Item.t, g]], [[Item.t, v]], [[Item.id, BigInt]], [[Item.t, x]])], { select: 'id', order: Item.id.asc() });
  }
}
