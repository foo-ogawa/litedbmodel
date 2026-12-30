/** The two reads of the bench of many rows: 4 columns, and 10 of every common type. How many rows is an argument. */

// @implements BENCH-1
import 'reflect-metadata';
import { behavior, type Int } from 'behavior-contracts';
import { column, DBModel, model, type ColumnsOf } from '../../dist/index.cjs';

// @implements BENCH-1
@model('rows_bench')
class NarrowModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() group_id?: bigint;
  @column.text() title?: string;
  @column.text() note?: string | null;
}
// @implements BENCH-1
const Narrow = NarrowModel as typeof NarrowModel & ColumnsOf<NarrowModel>;

// @implements BENCH-1
@model('rows_bench')
class WideModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() group_id?: bigint;
  @column.text() title?: string;
  @column.text() note?: string | null;
  @column.bigint() big?: bigint;
  @column.text() body?: string;
  @column.decimal() amount?: string;
  @column.float() score?: number;
  @column.boolean() flag?: boolean;
  @column.datetime() at?: string;
}
// @implements BENCH-1
const Wide = WideModel as typeof WideModel & ColumnsOf<WideModel>;

// @implements BENCH-1
export class Rows {
  // @implements BENCH-1
  @behavior static async narrow(n: Int) {
    return await Narrow.find([], { order: Narrow.id.asc(), limit: n });
  }

  // @implements BENCH-1
  @behavior static async wide(n: Int) {
    return await Wide.find([], { order: Wide.id.asc(), limit: n });
  }
}
