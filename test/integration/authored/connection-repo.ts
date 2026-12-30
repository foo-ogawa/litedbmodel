/** A read, a write and a write of several rows, for a connection the application opened itself. */

import { behavior } from 'behavior-contracts';
import { column, DBModel, model, type ColumnsOf } from '../../../src/index';

@model('cn_rows')
class RowModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() name!: string;
}
export const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;

export class ConnectionRepo {
  @behavior static async rows() {
    return await Row.find([], { order: Row.id.asc() });
  }
  @behavior static async add(id: bigint, name: string) {
    await Row.create([[Row.id, id], [Row.name, name]]);
  }
}
