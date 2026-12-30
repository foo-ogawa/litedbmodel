/**
 * Relations of models that name their table with an alias or a schema, and relations keyed by UUID and NUMERIC columns,
 * as an application writes them: read by generated methods.
 */
import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, DBModel, hasMany, hasOne, model, type ColumnsOf } from '../../../src';
import { mysqlConfig } from '../../helpers/setup';

/** Unique per run: other sessions share the databases. */
export const T = `ts_named_${process.pid}`;

/** A child by the columns every one of its names declares. */
abstract class ChildColumns extends DBModel {
  @column.bigint({ primaryKey: true }) tenant_id?: bigint;
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() parent_id?: bigint;
  @column.text() name?: string;
}

@model(`${T}_child AS c`)
class AliasedModel extends ChildColumns {}
const Aliased = AliasedModel as typeof AliasedModel & ColumnsOf<AliasedModel>;

@model(`main.${T}_child`)
class InMainModel extends ChildColumns {}
const InMain = InMainModel as typeof InMainModel & ColumnsOf<InMainModel>;

@model(`public.${T}_child`)
class InPublicModel extends ChildColumns {}
const InPublic = InPublicModel as typeof InPublicModel & ColumnsOf<InPublicModel>;

@model(`${mysqlConfig.database}.${T}_child`)
class InDatabaseModel extends ChildColumns {}
const InDatabase = InDatabaseModel as typeof InDatabaseModel & ColumnsOf<InDatabaseModel>;

// A parent of each name: one key or two, all of its children or two of them

@model(`${T}_parent`)
class AliasedParentModel extends DBModel {
  @column.bigint({ primaryKey: true }) tenant_id?: bigint;
  @column.bigint({ primaryKey: true }) id?: bigint;
  @hasMany(() => [AliasedParent.id, Aliased.parent_id], { order: () => [Aliased.tenant_id.asc(), Aliased.id.asc()] })
  declare one: Promise<AliasedModel[]>;
  @hasMany(() => [[AliasedParent.tenant_id, Aliased.tenant_id], [AliasedParent.id, Aliased.parent_id]], { order: () => [Aliased.tenant_id.asc(), Aliased.id.asc()] })
  declare two: Promise<AliasedModel[]>;
  @hasMany(() => [AliasedParent.id, Aliased.parent_id], { order: () => [Aliased.tenant_id.asc(), Aliased.id.asc()], limit: 2 })
  declare oneLimited: Promise<AliasedModel[]>;
  @hasMany(() => [[AliasedParent.tenant_id, Aliased.tenant_id], [AliasedParent.id, Aliased.parent_id]], { order: () => [Aliased.tenant_id.asc(), Aliased.id.asc()], limit: 2 })
  declare twoLimited: Promise<AliasedModel[]>;
}
const AliasedParent = AliasedParentModel as typeof AliasedParentModel & ColumnsOf<AliasedParentModel>;

@model(`${T}_parent`)
class MainParentModel extends DBModel {
  @column.bigint({ primaryKey: true }) tenant_id?: bigint;
  @column.bigint({ primaryKey: true }) id?: bigint;
  @hasMany(() => [MainParent.id, InMain.parent_id], { order: () => [InMain.tenant_id.asc(), InMain.id.asc()] })
  declare one: Promise<InMainModel[]>;
  @hasMany(() => [[MainParent.tenant_id, InMain.tenant_id], [MainParent.id, InMain.parent_id]], { order: () => [InMain.tenant_id.asc(), InMain.id.asc()] })
  declare two: Promise<InMainModel[]>;
  @hasMany(() => [MainParent.id, InMain.parent_id], { order: () => [InMain.tenant_id.asc(), InMain.id.asc()], limit: 2 })
  declare oneLimited: Promise<InMainModel[]>;
  @hasMany(() => [[MainParent.tenant_id, InMain.tenant_id], [MainParent.id, InMain.parent_id]], { order: () => [InMain.tenant_id.asc(), InMain.id.asc()], limit: 2 })
  declare twoLimited: Promise<InMainModel[]>;
}
const MainParent = MainParentModel as typeof MainParentModel & ColumnsOf<MainParentModel>;

@model(`${T}_parent`)
class PublicParentModel extends DBModel {
  @column.bigint({ primaryKey: true }) tenant_id?: bigint;
  @column.bigint({ primaryKey: true }) id?: bigint;
  @hasMany(() => [PublicParent.id, InPublic.parent_id], { order: () => [InPublic.tenant_id.asc(), InPublic.id.asc()] })
  declare one: Promise<InPublicModel[]>;
  @hasMany(() => [[PublicParent.tenant_id, InPublic.tenant_id], [PublicParent.id, InPublic.parent_id]], { order: () => [InPublic.tenant_id.asc(), InPublic.id.asc()] })
  declare two: Promise<InPublicModel[]>;
  @hasMany(() => [PublicParent.id, InPublic.parent_id], { order: () => [InPublic.tenant_id.asc(), InPublic.id.asc()], limit: 2 })
  declare oneLimited: Promise<InPublicModel[]>;
  @hasMany(() => [[PublicParent.tenant_id, InPublic.tenant_id], [PublicParent.id, InPublic.parent_id]], { order: () => [InPublic.tenant_id.asc(), InPublic.id.asc()], limit: 2 })
  declare twoLimited: Promise<InPublicModel[]>;
}
const PublicParent = PublicParentModel as typeof PublicParentModel & ColumnsOf<PublicParentModel>;

@model(`${T}_parent`)
class DatabaseParentModel extends DBModel {
  @column.bigint({ primaryKey: true }) tenant_id?: bigint;
  @column.bigint({ primaryKey: true }) id?: bigint;
  @hasMany(() => [DatabaseParent.id, InDatabase.parent_id], { order: () => [InDatabase.tenant_id.asc(), InDatabase.id.asc()] })
  declare one: Promise<InDatabaseModel[]>;
  @hasMany(() => [[DatabaseParent.tenant_id, InDatabase.tenant_id], [DatabaseParent.id, InDatabase.parent_id]], { order: () => [InDatabase.tenant_id.asc(), InDatabase.id.asc()] })
  declare two: Promise<InDatabaseModel[]>;
  @hasMany(() => [DatabaseParent.id, InDatabase.parent_id], { order: () => [InDatabase.tenant_id.asc(), InDatabase.id.asc()], limit: 2 })
  declare oneLimited: Promise<InDatabaseModel[]>;
  @hasMany(() => [[DatabaseParent.tenant_id, InDatabase.tenant_id], [DatabaseParent.id, InDatabase.parent_id]], { order: () => [InDatabase.tenant_id.asc(), InDatabase.id.asc()], limit: 2 })
  declare twoLimited: Promise<InDatabaseModel[]>;
}
const DatabaseParent = DatabaseParentModel as typeof DatabaseParentModel & ColumnsOf<DatabaseParentModel>;

// Keys of the types a PostgreSQL array parameter has to name

@model(`${T}_item`)
class ItemModel extends DBModel {
  @column.uuid() owner?: string;
  @column.decimal() amount?: string;
}
const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

@model(`${T}_owner`)
class OwnerModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.uuid() owner?: string;
  @column.decimal() amount?: string;

  @hasMany(() => [Owner.owner, Item.owner])
  declare byUuid: Promise<ItemModel[]>;
  @hasMany(() => [Owner.amount, Item.amount], { order: () => Item.owner.asc(), limit: 1 })
  declare byNumeric: Promise<ItemModel[]>;
  @hasMany(() => [[Owner.owner, Item.owner], [Owner.amount, Item.amount]])
  declare byBoth: Promise<ItemModel[]>;
  @hasOne(() => [Owner.owner, Item.owner])
  declare item: Promise<ItemModel | null>;
}
const Owner = OwnerModel as typeof OwnerModel & ColumnsOf<OwnerModel>;

export class Named {
  @behavior static async aliased() {
    const parents = await AliasedParent.find([], { order: 'tenant_id, id' });
    for (const parent of parents) {
      await parent.one;
      await parent.two;
      await parent.oneLimited;
      await parent.twoLimited;
    }
    return parents;
  }

  @behavior static async inMain() {
    const parents = await MainParent.find([], { order: 'tenant_id, id' });
    for (const parent of parents) {
      await parent.one;
      await parent.two;
      await parent.oneLimited;
      await parent.twoLimited;
    }
    return parents;
  }

  @behavior static async inPublic() {
    const parents = await PublicParent.find([], { order: 'tenant_id, id' });
    for (const parent of parents) {
      await parent.one;
      await parent.two;
      await parent.oneLimited;
      await parent.twoLimited;
    }
    return parents;
  }

  @behavior static async inDatabase() {
    const parents = await DatabaseParent.find([], { order: 'tenant_id, id' });
    for (const parent of parents) {
      await parent.one;
      await parent.two;
      await parent.oneLimited;
      await parent.twoLimited;
    }
    return parents;
  }

  @behavior static async owners() {
    const owners = await Owner.find([], { order: Owner.id.asc() });
    for (const owner of owners) {
      await owner.byUuid;
      await owner.byNumeric;
      await owner.byBoth;
      await owner.item;
    }
    return owners;
  }

  /** The owners of no key: their relations are read for an empty set of keys. */
  @behavior static async keyless(id: bigint) {
    const owners = await Owner.find([[Owner.id, id]]);
    for (const owner of owners) {
      await owner.byUuid;
      await owner.byNumeric;
      await owner.byBoth;
      await owner.item;
    }
    return owners;
  }
}
