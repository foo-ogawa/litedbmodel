import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, DBModel, hasMany, model, type ColumnsOf } from '../../src';

@model('probe_rows')
export class ProbeModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() label?: string;
}
const Probe = ProbeModel as typeof ProbeModel & ColumnsOf<ProbeModel>;

export class ProbeReads {
  @behavior static async selected(id: bigint) {
    return await Probe.find([[Probe.id, id]]);
  }
}

@model('probe_children')
export class ProbeChildModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() parent_id?: bigint;
}

const Child = ProbeChildModel as typeof ProbeChildModel & ColumnsOf<ProbeChildModel>;

@model('probe_parents')
export class ProbeParentModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @hasMany(() => [Parent.id, Child.parent_id])
  declare children: Promise<ProbeChildModel[]>;
}
const Parent = ProbeParentModel as typeof ProbeParentModel & ColumnsOf<ProbeParentModel>;

// 関連の読みと、キーを返す書き込み。
export class ProbeMore {
  @behavior static async withChildren(id: bigint) {
    const rows = await Parent.find([[Parent.id, id]]);
    for (const row of rows) await row.children;
    return rows;
  }

  @behavior static async added(id: bigint, label: string) {
    return await Probe.create([[Probe.id, id], [Probe.label, label]], { returning: true });
  }
}
