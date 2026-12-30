/** Lists of keys of two columns, in reads that join a table with columns of the same names, in methods that are generated. */

import { behavior } from 'behavior-contracts';
import { column, DBModel, model, type ColumnsOf } from '../../../src/index';

@model('jk_orders')
class OrderModel extends DBModel {
  @column.bigint({ primaryKey: true }) shop?: bigint;
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.datetime() at?: string;
  @column.text() ref?: string | null;
}
export const Order = OrderModel as typeof OrderModel & ColumnsOf<OrderModel>;

/** Each of its columns has the name of one of the orders. */
@model('jk_lines')
class LineModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() shop?: bigint;
  @column.datetime() at?: string;
  @column.text() ref?: string | null;
}
export const Line = LineModel as typeof LineModel & ColumnsOf<LineModel>;

@model('jk_orders', { filter: () => [[[OpenOrder.shop, OpenOrder.id], [[1n, 1n], [2n, 1n]]]] })
class OpenOrderModel extends DBModel {
  @column.bigint({ primaryKey: true }) shop?: bigint;
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() ref?: string | null;
}
export const OpenOrder = OpenOrderModel as typeof OpenOrderModel & ColumnsOf<OpenOrderModel>;

const JOIN = 'INNER JOIN jk_lines ON jk_lines.shop = jk_orders.shop AND jk_lines.id > ?';
const COLUMNS = 'jk_orders.shop, jk_orders.id, jk_orders.ref';
const BY = 'jk_orders.shop, jk_orders.id, jk_lines.id';

export class JoinedKeysRepo {
  @behavior static async found(keys: { shop: bigint; id: bigint }[]) {
    return await Order.find([[[Order.shop, Order.id], keys.map((k) => [k.shop, k.id])]], { join: JOIN, joinParams: [0], select: COLUMNS, order: BY });
  }
  @behavior static async first(shop: bigint, id: bigint) {
    return await Order.findOne([[[Order.shop, Order.id], [[shop, id]]]], { join: JOIN, joinParams: [0], select: COLUMNS, order: BY });
  }
  @behavior static async either(shop: bigint, id: bigint, line: bigint) {
    return await Order.find([Order.or([[[Order.shop, Order.id], [[shop, id]]]], [['jk_lines.id', line]])], { join: JOIN, joinParams: [0], select: COLUMNS, order: BY });
  }
  @behavior static async byTime(shop: bigint, at: string) {
    return await Order.find([[[Order.shop, Order.at], [[shop, at]]]], { join: JOIN, joinParams: [0], select: COLUMNS, order: BY });
  }
  /** One column of the key is of the joined table. */
  @behavior static async ofBoth(id: bigint, line: bigint) {
    return await Order.find([[[Order.id, Line.id], [[id, line]]]], { join: JOIN, joinParams: [0], select: COLUMNS, order: BY });
  }
  @behavior static async byId(keys: { shop: bigint; id: bigint }[]) {
    return await Order.findById({ values: keys.map((k) => [k.shop, k.id]) }, { join: JOIN, joinParams: [0], select: COLUMNS, order: BY });
  }
  /** The list of keys is in the default filter. */
  @behavior static async open(ref: string) {
    return await OpenOrder.find([['jk_orders.ref <> ?', ref]], { join: JOIN, joinParams: [0], select: COLUMNS, order: BY });
  }
  /** The keys are known where it is written. */
  @behavior static async known() {
    return await Order.find([[[Order.shop, Order.id], [[1n, 2n], [2n, 1n]]]], { join: JOIN, joinParams: [0], select: COLUMNS, order: BY });
  }
  /** Without a join. */
  @behavior static async alone(keys: { shop: bigint; id: bigint }[]) {
    return await Order.find([[[Order.shop, Order.id], keys.map((k) => [k.shop, k.id])]], { order: 'shop, id' });
  }
}
