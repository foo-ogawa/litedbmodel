/** Conditions on a value that may be null, however it is written. */

import { behavior } from 'behavior-contracts';
import { belongsTo, column, DBModel, model, SKIP, sql, type ColumnsOf } from '../../../src/index';

@model('nl_rows')
class RowModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() t?: string | null;
  @column.bigint() n?: bigint | null;
  @column.boolean() b?: boolean | null;
  @column.bigint() up?: bigint | null;
  @belongsTo(() => [Row.up, Row.id])
  declare parent: Promise<RowModel | null>;
}
export const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;

/** The same rows, where no column is said to hold null. */
@model('nl_rows')
class FullModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() t!: string;
  @column.bigint() up!: bigint;
  @belongsTo(() => [Full.up, Full.id])
  declare parent: Promise<FullModel | null>;
}
export const Full = FullModel as typeof FullModel & ColumnsOf<FullModel>;

const first = { order: Row.id.asc() } as const;

export class NullsRepo {
  @behavior static async byArgument(t: string | null, n: bigint | null, b: boolean | null) {
    return await Row.find([[Row.t, t], [Row.n, n], [Row.b, b]], first);
  }
  @behavior static async byOptional(t?: string) {
    return await Row.find([[Row.t, t ?? null]], first);
  }
  /** An argument left out is no row, where the method says that it is there. */
  @behavior static async asserted(t?: string) {
    await Row.delete([[Row.t, t!]]);
    return await Row.count([[Row.t, t as string]]);
  }
  @behavior static async skipped(t?: string) {
    return await Row.find([[Row.t, t !== undefined ? t : SKIP]], first);
  }
  @behavior static async computed(id: bigint) {
    const row = await Row.findOne([[Row.id, id]]);
    if (!row) return null;
    return { next: row.n != null ? row.n + 1n : 0n, own: row.id + 1n };
  }
  @behavior static async chosen(id: bigint) {
    const row = await Row.findOne([[Row.id, id]]);
    return row ? row.t : 'none';
  }
  @behavior static async leftOut(t?: string | null) {
    return await Row.count([[Row.t, t ?? SKIP]]);
  }
  @behavior static async byChoice(t: string, all: boolean) {
    return await Row.count([[Row.t, all ? t : null]]);
  }
  @behavior static async byField(id: bigint) {
    const row = await Row.findOne([[Row.id, id]]);
    if (!row) return null;
    return await Row.find([[Row.t, row.t]], first);
  }
  @behavior static async byFieldOrNull(id: bigint) {
    const row = await Row.findOne([[Row.id, id]]);
    return await Row.find([[Row.t, row?.t ?? null], [Row.n, row?.n ?? null]], first);
  }
  @behavior static async byConst(id: bigint) {
    const row = await Row.findOne([[Row.id, id]]);
    if (!row) return null;
    const t = row.t ?? null;
    return await Row.findOne([[Row.t, t]], first);
  }
  @behavior static async byRelation(id: bigint) {
    const row = await Row.findOne([[Row.id, id]]);
    if (!row) return null;
    const parent = await row.parent;
    return await Row.count([[Row.t, parent?.t ?? null]]);
  }
  @behavior static async byObject(t: string | null) {
    return await Row.count({ ...Row.t.eq(t as string) });
  }
  @behavior static async inOr(t: string | null, id: bigint) {
    return await Row.find([Row.or([[Row.t, t]], [[Row.id, id]])], first);
  }
  @behavior static async inSubquery(t: string | null) {
    return await Row.find([Row.inSubquery([Row.id, Row.up], [[Row.t, t]])], first);
  }
  @behavior static async noneThere(t: string | null) {
    return await Row.count([Row.notExists([[Row.t, t ?? null]])]);
  }
  @behavior static async bound(t: string | null) {
    return await Row.count([[sql`${Row.t} = ?`, t]]);
  }
  @behavior static async rewrite(id: bigint, to: string | null) {
    const row = await Row.findOne([[Row.id, id]]);
    if (!row) return null;
    await Row.update([[Row.id, row.id], [Row.t, row.t ?? null]], [[Row.t, to]]);
    return await Row.update([[Row.n, row.n ?? null]], [[Row.b, null]], { returning: true });
  }
  @behavior static async remove(t: string | null, all: boolean) {
    await Row.delete([[Row.n, all ? null : 1n]]);
    return await Row.delete([[Row.t, t]], { returning: true });
  }
}

export class FullRepo {
  @behavior static async rows(from: bigint) {
    return await Full.find([[sql`${Full.id} >= ?`, from]], { order: Full.id.asc(), select: 'id, t' });
  }
  @behavior static async field(id: bigint) {
    const row = await Full.findOne([[Full.id, id]], { select: 'id, t' });
    if (!row) return null;
    return row.t;
  }
  @behavior static async related(id: bigint) {
    const row = await Full.findOne([[Full.id, id]]);
    if (!row) return null;
    await row.parent;
    return row;
  }
}
