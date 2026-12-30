/** Models over PostgreSQL `BIT` columns, and the `@behavior` methods over them that the BIT tests generate. */

import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, DBModel, model, type ColumnsOf } from '../../src';

@model('scp_bit')
export class BitModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.boolean() flag?: boolean | null;
  @column.bigint() bits?: bigint | null;
  @column.bigint() wide?: bigint | null;
}
export const Bit = BitModel as typeof BitModel & ColumnsOf<BitModel>;

export class Bits {
  @behavior static async all() {
    return await Bit.find([], { order: Bit.id.asc() });
  }

  @behavior static async matching(flag: boolean, bits: bigint) {
    return await Bit.find([[Bit.flag, flag], [Bit.bits, bits]], { order: Bit.id.asc() });
  }
}
