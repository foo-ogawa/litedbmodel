/** Methods that write and read a row with a column of each array family. */
import 'reflect-metadata';
import { behavior, type Float, type Int } from 'behavior-contracts';
import { column, DBModel, model, type ColumnsOf } from '../../src';

@model('array_columns')
class ArrayColumnsModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.stringArray() texts?: string[] | null;
  @column.intArray() ints?: number[] | null;
  @column.numericArray() numbers?: (number | null)[] | null;
  @column.booleanArray() flags?: (boolean | null)[] | null;
  @column.datetimeArray() times?: (string | null)[] | null;
}
export const ArrayColumns = ArrayColumnsModel as typeof ArrayColumnsModel & ColumnsOf<ArrayColumnsModel>;

export interface ArrayRow {
  readonly id: bigint;
  readonly texts: string[];
  readonly ints: Int[];
  readonly numbers: (Float | null)[];
  readonly flags: (boolean | null)[];
  readonly times: (string | null)[];
}

export class ArrayMethods {
  @behavior static async write(row: ArrayRow) {
    await ArrayColumns.create([[ArrayColumns.id, row.id], [ArrayColumns.texts, row.texts], [ArrayColumns.ints, row.ints], [ArrayColumns.numbers, row.numbers], [ArrayColumns.flags, row.flags], [ArrayColumns.times, row.times]]);
  }
  @behavior static async change(row: ArrayRow) {
    await ArrayColumns.update([[ArrayColumns.id, row.id]], [[ArrayColumns.texts, row.texts], [ArrayColumns.ints, row.ints], [ArrayColumns.numbers, row.numbers], [ArrayColumns.flags, row.flags], [ArrayColumns.times, row.times]]);
  }
  @behavior static async writeMany(rows: ArrayRow[]) {
    await ArrayColumns.createMany(rows.map((r) => [[ArrayColumns.id, r.id], [ArrayColumns.texts, r.texts], [ArrayColumns.ints, r.ints], [ArrayColumns.numbers, r.numbers], [ArrayColumns.flags, r.flags], [ArrayColumns.times, r.times]]));
  }
  @behavior static async changeMany(rows: ArrayRow[]) {
    await ArrayColumns.updateMany(rows.map((r) => [[ArrayColumns.id, r.id], [ArrayColumns.texts, r.texts], [ArrayColumns.ints, r.ints], [ArrayColumns.numbers, r.numbers], [ArrayColumns.flags, r.flags], [ArrayColumns.times, r.times]]), { keyColumns: ArrayColumns.id });
  }
  /** Lists the method writes itself, and a column that is null in every row. */
  @behavior static async writeOwn(id: bigint, otherId: bigint) {
    await ArrayColumns.createMany([
      [[ArrayColumns.id, id], [ArrayColumns.texts, ['', '水', 'a"b\\,{}']], [ArrayColumns.numbers, [-0.25, null, 0.1, 3]], [ArrayColumns.times, null]],
      [[ArrayColumns.id, otherId], [ArrayColumns.texts, []], [ArrayColumns.numbers, null], [ArrayColumns.times, null]],
    ]);
  }
  @behavior static async read() {
    return await ArrayColumns.find([], { order: ArrayColumns.id.asc() });
  }
}
