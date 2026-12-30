/** Writes whose conditions may be left out of a call. */
import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, DBModel, model, SKIP, type ColumnsOf } from '../../src';

@model('leave_out')
class RowModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() label?: string;
  @column.text() note?: string;
}
export const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;

/** Its filter is on every write, which is no condition of the call. */
@model('leave_out', { filter: () => [[Kept.note, 'kept']] })
class KeptModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() label?: string;
  @column.text() note?: string;
}
export const Kept = KeptModel as typeof KeptModel & ColumnsOf<KeptModel>;

/** Of each, every condition may be left out. */
export class Unconditioned {
  @behavior static async removed(id?: bigint) {
    return await Row.delete([[Row.id, id ?? SKIP]]);
  }
  @behavior static async removedByTwo(id?: bigint, label?: string) {
    return await Row.delete([[Row.id, id ?? SKIP], [Row.label, label ?? SKIP]]);
  }
  @behavior static async removedReturning(id?: bigint) {
    return await Row.delete([[Row.id, id ?? SKIP]], { returning: true });
  }
  @behavior static async changed(label: string, id?: bigint) {
    return await Row.update([[Row.id, id ?? SKIP]], [[Row.label, label]]);
  }
  @behavior static async changedReturning(label: string, id?: bigint) {
    return await Row.update([[Row.id, id ?? SKIP]], [[Row.label, label]], { returning: true });
  }
  @behavior static async removedOfFiltered(id?: bigint) {
    return await Kept.delete([[Kept.id, id ?? SKIP]]);
  }
  @behavior static async changedOfFiltered(label: string, id?: bigint) {
    return await Kept.update([[Kept.id, id ?? SKIP]], [[Kept.label, label]]);
  }
}
