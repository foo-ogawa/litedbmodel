/** A model whose query takes an argument (`withQuery()`), read by a composite key and by a list, in methods that are generated. */

import { behavior } from 'behavior-contracts';
import { column, DBModel, model, type ColumnsOf } from '../../../src/index';

@model('qm_view')
class ViewModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() name?: string;

  static from(least: bigint) {
    return this.withQuery({ sql: 'SELECT id, name FROM qm_items WHERE id >= ?', params: [least] });
  }
}
export const View = ViewModel as typeof ViewModel & ColumnsOf<ViewModel>;

export class QueryModelRepo {
  @behavior static async keyed(least: bigint, first: bigint, second: bigint, name: string) {
    return await View.from(least).find([[[View.id, View.name], [[first, name], [second, name]]]]);
  }
  @behavior static async named(least: bigint, names: string[]) {
    return await View.from(least).find([[View.name, names]]);
  }
}
