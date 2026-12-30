/** The relations of a model whose rows are capped by `hasManyHardLimit`, in methods that are generated. */

import { behavior } from 'behavior-contracts';
import { belongsTo, column, DBModel, hasMany, hasOne, model, type ColumnsOf } from '../../../src/index';

@model('rl_parents')
class ParentModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string | null;
  @hasMany(() => [Parent.id, Child.parent_id], { order: () => Child.id.asc() }) declare children: Promise<ChildModel[]>;
  @hasOne(() => [Parent.id, Child.parent_id], { order: () => Child.id.asc() }) declare first: Promise<ChildModel | null>;
}
export const Parent = ParentModel as typeof ParentModel & ColumnsOf<ParentModel>;

@model('rl_children')
class ChildModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() parent_id?: bigint;
  @belongsTo(() => [Child.parent_id, Parent.id]) declare parent: Promise<ParentModel | null>;
}
export const Child = ChildModel as typeof ChildModel & ColumnsOf<ChildModel>;

for (const each of [Parent, Child]) each.setLimitConfig({ hasManyHardLimit: 1 });

export class RelationLimitsRepo {
  @behavior static async withChildren() {
    const parents = await Parent.find([], { order: Parent.id.asc() });
    for (const parent of parents) await parent.children;
    return parents;
  }
  @behavior static async withFirst() {
    const parents = await Parent.find([], { order: Parent.id.asc() });
    for (const parent of parents) await parent.first;
    return parents;
  }
  @behavior static async withParent() {
    const children = await Child.find([], { order: Child.id.asc() });
    for (const child of children) await child.parent;
    return children;
  }
}
