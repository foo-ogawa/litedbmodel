/** Reads whose conditions can all be left out, of columns that hold null and of columns that hold none. */

import { behavior } from 'behavior-contracts';
import { belongsTo, column, hasMany, DBModel, model, SKIP, type ColumnsOf } from '../../../src/index';

@model('cl_rows')
class OpenModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() title?: string | null;
  @column.bigint() size?: bigint | null;
  @column.boolean() done?: boolean | null;
  @column.bigint() up!: bigint;
}
export const Open = OpenModel as typeof OpenModel & ColumnsOf<OpenModel>;

/** The same rows, where no column is said to hold null. */
@model('cl_rows')
class FullModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() title!: string;
  @column.bigint() size!: bigint;
  @column.boolean() done!: boolean;
  @column.bigint() up!: bigint;
  @belongsTo(() => [Full.up, Full.id])
  declare parent: Promise<FullModel | null>;
}
export const Full = FullModel as typeof FullModel & ColumnsOf<FullModel>;

/** The same rows by a column the table does not have, and the rows that name each as their `up`. */
@model('cl_rows')
class MoreModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() title?: string | null;
  @column.text() subtitle?: string | null;
  @column.bigint() up!: bigint;
}
export const More = MoreModel as typeof MoreModel & ColumnsOf<MoreModel>;

@model('cl_rows')
class AboveModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @hasMany(() => [Above.id, More.up], { order: () => More.id.asc() })
  declare below: Promise<MoreModel[]>;
}
export const Above = AboveModel as typeof AboveModel & ColumnsOf<AboveModel>;

export class MoreColumnRepo {
  @behavior static async withMore(ids: bigint[]) {
    const rows = await Above.find([[Above.id, ids]], { order: Above.id.asc() });
    for (const row of rows) await row.below;
    return rows;
  }
}

export class ColumnRepo {
  @behavior static async found(title?: string, size?: bigint) {
    return await Open.find([[Open.title, title ?? SKIP], [Open.size, size ?? SKIP]], { order: Open.id.asc() });
  }
  @behavior static async one(title?: string) {
    return await Open.findOne([[Open.title, title ?? SKIP]], { order: Open.id.asc() });
  }
  @behavior static async counted(title?: string) {
    return await Open.count([[Open.title, title ?? SKIP]]);
  }
}

export class FullColumnRepo {
  @behavior static async titles(id: bigint) {
    return await Full.find([[Full.id, id]], { select: 'id, title' });
  }
  @behavior static async sizes(id: bigint) {
    return await Full.find([[Full.id, id]], { select: 'id, size' });
  }
  @behavior static async dones(id: bigint) {
    return await Full.find([[Full.id, id]], { select: 'id, done' });
  }
  @behavior static async title(id: bigint) {
    const row = await Full.findOne([[Full.id, id]], { select: 'id, title' });
    if (!row) return null;
    return row.title;
  }
  @behavior static async withParent(id: bigint) {
    const row = await Full.findOne([[Full.id, id]]);
    if (!row) return null;
    await row.parent;
    return row;
  }
}
