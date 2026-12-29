/** A relation reads the model its key names, whatever other model shares that model's class name. */
import 'reflect-metadata';
import { beforeAll, describe, expect, it } from 'vitest';
import { DBModel, belongsTo, column, hasMany, hasOne, model } from '../../src';
import { createColumn } from '../../src/Column';
import type { ColumnsOf } from '../../src';

const memory = () => DBModel.createDBBase({ database: ':memory:', driver: 'sqlite', max: 1 } as never);
const Base = memory();
const OtherBase = memory();

/** Two files that each declare an `OwnerModel` and an `ItemModel`, on their own table prefix and database. */
function declareModels(prefix: string, Db: typeof Base) {
  @model(`${prefix}_item`)
  class ItemModel extends Db {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() owner_id?: bigint;
    @column.text() org?: string;
    @column.text() label?: string;
    @belongsTo(() => [Item.owner_id, Owner.id]) declare owner: Promise<OwnerModel | null>;
  }
  const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;
  @model(`${prefix}_owner`)
  class OwnerModel extends Db {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() org?: string;
    @column.text() label?: string;
    @hasMany(() => [Owner.id, Item.owner_id]) declare items: Promise<ItemModel[]>;
    @hasMany(() => [[Owner.id, Item.owner_id], [Owner.org, Item.org]]) declare orgItems: Promise<ItemModel[]>;
    @hasOne(() => [Owner.id, Item.owner_id]) declare item: Promise<ItemModel | null>;
  }
  const Owner = OwnerModel as typeof OwnerModel & ColumnsOf<OwnerModel>;
  return { prefix, Db, Item, Owner };
}

const sets = [declareModels('first', Base), declareModels('second', Base), declareModels('third', OtherBase)];

beforeAll(async () => {
  for (const { prefix, Db } of sets) {
    await Db.execute(`CREATE TABLE ${prefix}_owner (id INTEGER PRIMARY KEY, org TEXT, label TEXT)`);
    await Db.execute(`CREATE TABLE ${prefix}_item (id INTEGER PRIMARY KEY, owner_id INTEGER, org TEXT, label TEXT)`);
    await Db.execute(`INSERT INTO ${prefix}_owner VALUES (1, 'acme', '${prefix} owner')`);
    await Db.execute(`INSERT INTO ${prefix}_item VALUES (1, 1, 'acme', '${prefix} item')`);
  }
});

// @verifies REL-2-01
describe.each(sets)('$prefix', ({ prefix, Item, Owner }) => {
  it.each(['items', 'orgItems', 'item'] as const)('%s', async (relation) => {
    const [owner] = await Owner.find([]);
    const [item] = [await owner[relation]].flat();
    expect(item).toBeInstanceOf(Item);
    expect(item!.label).toBe(`${prefix} item`);
  });

  it('owner', async () => {
    const [item] = await Item.find([]);
    const owner = await item.owner;
    expect(owner).toBeInstanceOf(Owner);
    expect(owner!.label).toBe(`${prefix} owner`);
  });
});

// @verifies REL-2-01
it('a key column made with createColumn names its target by class name', async () => {
  @model('bare_item')
  class BareItemModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() owner_id?: bigint;
  }
  @model('bare_owner')
  class BareOwnerModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @hasMany(() => [(BareOwnerModel as typeof BareOwnerModel & ColumnsOf<BareOwnerModel>).id, createColumn('owner_id', 'bare_item', 'BareItemModel')])
    declare items: Promise<BareItemModel[]>;
  }
  await Base.execute('CREATE TABLE bare_item (id INTEGER PRIMARY KEY, owner_id INTEGER)');
  await Base.execute('CREATE TABLE bare_owner (id INTEGER PRIMARY KEY)');
  await Base.execute('INSERT INTO bare_item VALUES (7, 1)');
  await Base.execute('INSERT INTO bare_owner VALUES (1)');
  const [owner] = await BareOwnerModel.find([]);
  const items = await owner.items;
  expect(items.map((i) => i.id)).toEqual([7n]);
  expect(items[0]).toBeInstanceOf(BareItemModel);
});
