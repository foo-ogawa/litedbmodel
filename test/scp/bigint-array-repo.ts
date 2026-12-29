/** Methods that write and read a row with a `bigintArray()` column. */
import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, DBModel, model, type ColumnsOf } from '../../src';

@model('bigint_arrays')
class BigintArraysModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigintArray() ids?: (bigint | null)[] | null;
}
export const BigintArrays = BigintArraysModel as typeof BigintArraysModel & ColumnsOf<BigintArraysModel>;

export interface BigintRow {
  readonly id: bigint;
  readonly ids: (bigint | null)[];
}

export class BigintMethods {
  @behavior static async write(row: BigintRow) {
    await BigintArrays.create([[BigintArrays.id, row.id], [BigintArrays.ids, row.ids]]);
  }
  @behavior static async change(row: BigintRow) {
    await BigintArrays.update([[BigintArrays.id, row.id]], [[BigintArrays.ids, row.ids]]);
  }
  @behavior static async writeMany(rows: BigintRow[]) {
    await BigintArrays.createMany(rows.map((r) => [[BigintArrays.id, r.id], [BigintArrays.ids, r.ids]]));
  }
  @behavior static async changeMany(rows: BigintRow[]) {
    await BigintArrays.updateMany(rows.map((r) => [[BigintArrays.id, r.id], [BigintArrays.ids, r.ids]]), { keyColumns: BigintArrays.id });
  }
  @behavior static async read() {
    return await BigintArrays.find([], { order: BigintArrays.id.asc() });
  }
}
