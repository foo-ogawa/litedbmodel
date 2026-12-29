/** Conditions, arguments and columns of every kind of value, as an application writes them. */
import 'reflect-metadata';
import { behavior, type Float } from 'behavior-contracts';
import { column, DBModel, hasMany, model, sql, SKIP, type ColumnsOf } from '../../src';

const AT = '2026-01-02T03:04:05.678Z';

/** `id`, `kind` and `n` hold no null: they are declared without the `?`. */
@model('val_rows')
class RowModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() kind!: string;
  @column.bigint() n!: bigint;
  @column.float() score?: number;
  @column.boolean() flag?: boolean;
  @column.datetime() at?: string;
  @column.date() day?: string;
  @column.text() note!: string | null;
  @column.bigint('__rev') __rev?: bigint;
  @column.text() _mark?: string;
}
export const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;

/** Constants of its own in the conditions of every read: a time, and a list. */
@model('val_rows', { select: 'id, kind, at', filter: () => [[Recent.at, new Date(AT)], [Recent.kind, ['x', 'y']]] })
class RecentModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() kind?: string;
  @column.datetime() at?: string;
}
export const Recent = RecentModel as typeof RecentModel & ColumnsOf<RecentModel>;

@model('val_owners')
class OwnerModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
  /** A list of one constant. */
  @hasMany(() => [Owner.id, Row.n], { order: () => Row.id.asc(), where: () => [[Row.at, new Date(AT)], [Row.kind, ['x']]] })
  declare rows: Promise<RowModel[]>;
}
export const Owner = OwnerModel as typeof OwnerModel & ColumnsOf<OwnerModel>;

/** A query with constants. */
@model('val_view')
class ViewModel extends DBModel {
  @column.bigint() id?: bigint;
  @column.text() label?: string;
  static QUERY = sql`SELECT id, note AS label FROM val_rows WHERE at = ${new Date(AT)} AND kind IN (${['x', 'z']}) AND n >= ${1n}`;
}
export const View = ViewModel as typeof ViewModel & ColumnsOf<ViewModel>;

export class Values {
  // ── what a condition of the method holds for: '' , 0 and null do not, an empty list does ──
  @behavior static async byText(kind: string | null) {
    return await Row.find([kind ? [Row.kind, kind] : SKIP], { order: Row.id.asc() });
  }
  @behavior static async byInteger(n: bigint) {
    return await Row.find([n ? [Row.n, n] : SKIP], { order: Row.id.asc() });
  }
  @behavior static async byFloat(score: Float | null) {
    return await Row.find([score ? [Row.score, score] : SKIP], { order: Row.id.asc() });
  }
  @behavior static async byFlag(flag: boolean | null) {
    return await Row.find([flag ? [Row.flag, flag] : SKIP], { order: Row.id.asc() });
  }
  @behavior static async byList(ids: bigint[]) {
    return await Row.find([ids ? [Row.id, ids] : SKIP], { order: Row.id.asc() });
  }
  @behavior static async bySome(ids: bigint[]) {
    return await Row.find([ids.length > 0 ? [Row.id, ids] : SKIP], { order: Row.id.asc() });
  }
  @behavior static async unless(kind: string, n: bigint, flag: boolean) {
    return await Row.find([!kind ? [Row.kind, 'x'] : SKIP, !n ? [Row.n, 2n] : SKIP, !flag ? [Row.flag, true] : SKIP], { order: Row.id.asc() });
  }
  @behavior static async both(kind: string, n: bigint) {
    return await Row.find([kind && n ? [Row.kind, kind] : SKIP, kind || n ? [Row.n, n] : SKIP], { order: Row.id.asc() });
  }

  // ── constants ──
  @behavior static async recent() {
    return await Recent.find([], { order: Recent.id.asc() });
  }
  @behavior static async owners() {
    const owners = await Owner.find([], { order: Owner.id.asc() });
    for (const owner of owners) await owner.rows;
    return owners;
  }
  @behavior static async view() {
    return await View.find([], { order: View.id.asc() });
  }
  @behavior static async lists() {
    return await Row.find([[Row.score, [1, 1.5]], [Row.kind, ['x', 'y']]], { order: Row.id.asc() });
  }
  @behavior static async noneOf() {
    return await Row.find([[Row.n, []]]);
  }
  @behavior static async notOfNone() {
    return await Row.find(Row.n.notIn([]), { order: Row.id.asc() });
  }

  @behavior static async notOf(ns: bigint[], kinds: string[]) {
    return await Row.find([Row.or(Row.n.notIn(ns), [[sql`${Row.kind} NOT IN (?)`, kinds]])], { order: Row.id.asc() });
  }

  // ── names that start with an underscore ──
  @behavior static async byRevision(rev: bigint, mark: string) {
    return await Row.find([[Row.__rev, rev], [Row._mark, mark]], { order: Row.id.asc() });
  }
  @behavior static async bump(rev: bigint, next: bigint) {
    await Row.update([[Row.__rev, rev]], [[Row.__rev, next], [Row._mark, 'bumped']]);
  }
  @behavior static async removeRevision(rev: bigint) {
    await Row.delete([[Row.__rev, rev]]);
  }
}
