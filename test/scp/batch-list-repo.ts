/** Writes and reads of lists the application passes, generated: a list in place of one value of a key fails, and the values of a batch. */
import 'reflect-metadata';
import { behavior, type Float } from 'behavior-contracts';
import { column, DBModel, model, SKIP, type ColumnsOf } from '../../src';

@model('batch_list_rows')
class RowModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
}
export const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;

export class Batch {
  @behavior static async updateRows(rows: { id: bigint; name: string }[]) {
    await Row.updateMany(rows.map((r) => [[Row.id, r.id], [Row.name, r.name]] as const), { keyColumns: Row.id });
  }
  @behavior static async createRows(rows: { id: bigint; name: string }[]) {
    await Row.createMany(rows.map((r) => [[Row.id, r.id], [Row.name, r.name]] as const));
  }
  @behavior static async byKeys(ids: bigint[]) {
    return await Row.findById({ values: ids.map((id) => [id]) });
  }
  @behavior static async removed(ids: bigint[]) {
    await Row.delete([[Row.id, ids]]);
  }
  @behavior static async named(ids: bigint[]) {
    return await Row.find([[Row.id, ids]]);
  }
}

@model('batch_array_rows')
class ArrayRowModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.stringArray() tags?: string[];
}
export const ArrayRow = ArrayRowModel as typeof ArrayRowModel & ColumnsOf<ArrayRowModel>;

/** Batch writes of an array column, which MySQL holds as JSON: the list of a row is its value. */
export class ArrayBatch {
  @behavior static async createTagged(rows: { id: bigint; tags: string[] }[]) {
    await ArrayRow.createMany(rows.map((r) => [[ArrayRow.id, r.id], [ArrayRow.tags, r.tags]] as const));
  }
  @behavior static async retag(rows: { id: bigint; tags: string[] }[]) {
    await ArrayRow.updateMany(rows.map((r) => [[ArrayRow.id, r.id], [ArrayRow.tags, r.tags]] as const), { keyColumns: ArrayRow.id });
  }
}

export interface Doc { text: string; flags: boolean[]; big: Float | null }
@model('batch_values')
class ValueModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() n?: bigint | null;
  @column.float() score?: number | null;
  @column.decimal() price?: string | null;
  @column.boolean() flag?: boolean | null;
  @column.text() note?: string | null;
  @column.datetime() at?: string | null;
  @column.json<Doc>() doc?: Doc | null;
}
export const Value = ValueModel as typeof ValueModel & ColumnsOf<ValueModel>;

/** Every column of a row but the id, which the database gives: the ids tell the order the rows were written in. Of bytes there is no generated code in TypeScript. */
export interface ValueRow { n: bigint | null; score: Float | null; price: string | null; flag: boolean | null; note: string | null; at: string | null; doc: Doc | null }

export class Values {
  @behavior static async create(rows: ValueRow[]) {
    await Value.createMany(rows.map((r) => [[Value.n, r.n], [Value.score, r.score], [Value.price, r.price], [Value.flag, r.flag], [Value.note, r.note], [Value.at, r.at], [Value.doc, r.doc]] as const));
  }
  /** Some of the columns, in another order than the table has them. */
  @behavior static async createSome(rows: { note: string; n: bigint }[]) {
    await Value.createMany(rows.map((r) => [[Value.note, r.note], [Value.n, r.n]] as const));
  }
  @behavior static async save(rows: { id: bigint; note: string | null; n: bigint | null }[]) {
    await Value.createMany(rows.map((r) => [[Value.id, r.id], [Value.note, r.note], [Value.n, r.n]] as const), { onConflict: Value.id, onConflictUpdate: [Value.note, Value.n] });
  }
  /** A record leaves out the note where it has none. */
  @behavior static async change(rows: { id: bigint; n: bigint | null; note: string | null; leaves: boolean }[]) {
    await Value.updateMany(rows.map((r) => [[Value.id, r.id], [Value.n, r.n], [Value.note, r.leaves ? SKIP : r.note]] as const), { keyColumns: Value.id });
  }
}
