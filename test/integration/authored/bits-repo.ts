/** The columns of bits of PostgreSQL, read by `@behavior` methods. */

import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, DBModel, hasMany, model, type ColumnsOf } from '../../../src';

@model('pg_bits')
export class BitsModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.boolean() flag?: boolean | null;
  @column.bigint() bits?: bigint | null;
  @column.bigint() wide?: bigint | null;
  @column.text() digits?: string | null;
  @hasMany(() => [Bits.id, Bits.id]) declare same: Promise<BitsModel[]>;
}
export const Bits = BitsModel as typeof BitsModel & ColumnsOf<BitsModel>;

export class BitsRepo {
  @behavior static async all() {
    return await Bits.find([], { order: Bits.id.asc() });
  }

  @behavior static async numbers() {
    const rows = await Bits.find([], { order: Bits.id.asc() });
    return rows.map((r) => ({ id: r.id, flag: r.flag ?? null, bits: r.bits ?? null, digits: r.digits ?? null }));
  }

  /** The method reads the values before it gives the rows. */
  @behavior static async readFirst() {
    const rows = await Bits.find([], { order: Bits.id.asc() });
    const values = rows.map((r) => r.bits ?? null);
    return { rows, values };
  }
}
