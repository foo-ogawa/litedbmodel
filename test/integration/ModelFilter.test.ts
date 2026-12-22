/** `@model({ filter })` and `QUERY` hold for every operation on a model's existing rows, on every database. */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, closeAllPools, column, hasMany, model, sql } from '../../src';
import type { ColumnsOf } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests, sqliteConfig } from '../helpers/setup';

const configs = { sqlite: sqliteConfig, postgres: pgConfig, mysql: mysqlConfig };

/** Defined per database: a relation finds its target by class name. */
function defineModels(db: keyof typeof configs) {
  const Base = DBModel.createDBBase(configs[db]);

  @model('mf_doc', { filter: () => [[Doc.deleted, 0]] })
  class DocModel extends Base {
    @column.number({ primaryKey: true }) tenant?: number;
    @column.number({ primaryKey: true }) id?: number;
    @column() title?: string;
    @column.number() deleted?: number;
  }
  const Doc = DocModel as typeof DocModel & ColumnsOf<DocModel>;

  // The same rows by a single key, filtered by a sql condition
  @model('mf_doc', { filter: () => [sql`${Item.deleted} = ${0}`] })
  class ItemModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column() title?: string;
    @column.number() deleted?: number;
  }
  const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

  // Rows a QUERY keeps
  @model('mf_kept')
  class KeptModel extends Base {
    static QUERY = sql`SELECT * FROM mf_doc WHERE deleted = ${0}`;
    @column.number({ primaryKey: true }) id?: number;
    @column.number() tenant?: number;
    @column() title?: string;
  }
  const Kept = KeptModel as typeof KeptModel & ColumnsOf<KeptModel>;

  @model('mf_tenant')
  class TenantModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column() word?: string;
    @hasMany(() => [Tenant.id, Doc.tenant], { order: () => Doc.id.asc() })
    declare docs: Promise<DocModel[]>;
    @hasMany(() => [Tenant.id, Doc.tenant], { limit: 2, order: () => Doc.id.asc() })
    declare fewDocs: Promise<DocModel[]>;
    @hasMany(() => [[Tenant.id, Doc.tenant], [Tenant.word, Doc.title]], { limit: 2, order: () => Doc.id.asc() })
    declare fewNamed: Promise<DocModel[]>;
    @hasMany(() => [Tenant.id, Kept.tenant], { limit: 2, order: () => Kept.id.asc() })
    declare fewKept: Promise<KeptModel[]>;
    @hasMany(() => [[Tenant.id, Kept.tenant], [Tenant.word, Kept.title]], { limit: 2, order: () => Kept.id.asc(), where: () => [[Kept.id, [2, 3, 5]]] })
    declare fewNamedKept: Promise<KeptModel[]>;
  }
  const Tenant = TenantModel as typeof TenantModel & ColumnsOf<TenantModel>;
  return { Base, Doc, Item, Kept, Tenant };
}

afterAll(() => closeAllPools());

describe.skipIf(skipIntegrationTests).each(['sqlite', 'postgres', 'mysql'] as const)('%s', (db) => {
  let m: ReturnType<typeof defineModels>;
  const drop = async () => { for (const t of ['mf_doc', 'mf_tenant']) await m.Base.execute(`DROP TABLE IF EXISTS ${t}`); };
  beforeAll(async () => {
    m = defineModels(db);
    await drop();
    await m.Base.execute('CREATE TABLE mf_doc (tenant INT, id INT, title VARCHAR(20), deleted INT, PRIMARY KEY (tenant, id))');
    await m.Base.execute('CREATE TABLE mf_tenant (id INT PRIMARY KEY, word VARCHAR(20))');
    await m.Base.execute("INSERT INTO mf_tenant VALUES (1, 'x'), (2, 'x')");
    return drop;
  });
  beforeEach(async () => {
    await m.Base.execute('DELETE FROM mf_doc');
    // The deleted row of tenant 1 sorts first
    await m.Base.execute("INSERT INTO mf_doc VALUES (1, 1, 'x', 1), (1, 2, 'x', 0), (1, 3, 'x', 0), (1, 4, 'x', 0), (2, 5, 'x', 0), (2, 6, 'x', 1)");
  });
  const titles = async () => (await m.Base.execute('SELECT id, title FROM mf_doc ORDER BY id')).rows.map((r) => r.title);
  const ids = (rows: { id?: number }[]) => rows.map((r) => Number(r.id));

  it('find, count and findById', async () => {
    const { Doc, Item } = m;
    expect(ids(await Doc.find([], { order: 'id' }))).toEqual([2, 3, 4, 5]);
    expect(await Doc.count([[Doc.tenant, 1]])).toBe(3);
    expect(ids(await Doc.findById({ values: [[1, 1], [1, 2], [2, 6]] }))).toEqual([2]);
    expect(ids(await Item.findById({ values: [[1], [2]] }))).toEqual([2]);
  });

  it('update and delete, whose own conditions are still required', async () => {
    const { Base, Doc } = m;
    await Base.transaction(() => Doc.update([[Doc.tenant, 1]], [[Doc.title, 'y']]));
    expect(await titles()).toEqual(['x', 'y', 'y', 'y', 'x', 'x']);
    const deleted = await Base.transaction(() => Doc.delete([[Doc.tenant, 2]], { returning: true }));
    expect(deleted!.values.map((v) => v.map(Number))).toEqual([[2, 5]]);
    expect(await titles()).toEqual(['x', 'y', 'y', 'y', 'x']);
    await expect(Base.transaction(() => Doc.update([], [[Doc.title, 'z']]))).rejects.toThrow('UPDATE requires conditions');
    await expect(Base.transaction(() => Doc.delete([]))).rejects.toThrow('DELETE requires conditions');
  });

  it('updateMany, also of the column the filter tests', async () => {
    const { Base, Doc, Item } = m;
    const result = await Base.transaction(() => Doc.updateMany(
      [[[Doc.tenant, 1], [Doc.id, 1], [Doc.deleted, 1], [Doc.title, 'y']], [[Doc.tenant, 1], [Doc.id, 2], [Doc.deleted, 1], [Doc.title, 'y']]],
      { keyColumns: [Doc.tenant, Doc.id], returning: true },
    ));
    expect(result!.values.map((v) => v.map(Number))).toEqual([[1, 2]]);
    expect(await titles()).toEqual(['x', 'y', 'x', 'x', 'x', 'x']);
    await Base.transaction(() => Item.updateMany(
      [[[Item.id, 1], [Item.deleted, 0], [Item.title, 'z']], [[Item.id, 3], [Item.deleted, 0], [Item.title, 'z']]],
      { keyColumns: Item.id },
    ));
    expect(await titles()).toEqual(['x', 'y', 'z', 'x', 'x', 'x']);
  });

  it('relations, with a limit or without', async () => {
    const tenants = await m.Tenant.find([], { order: 'id' });
    const load = (name: 'docs' | 'fewDocs' | 'fewNamed' | 'fewKept' | 'fewNamedKept') =>
      Promise.all(tenants.map(async (t) => ids(await t[name] as { id?: number }[])));
    expect(await load('docs')).toEqual([[2, 3, 4], [5]]);
    for (const name of ['fewDocs', 'fewNamed', 'fewKept', 'fewNamedKept'] as const) {
      expect(await load(name)).toEqual([[2, 3], [5]]);
    }
  });

  it('buildSelectSQL of a QUERY model reads the QUERY', async () => {
    const params: unknown[] = [];
    const { sql: text } = m.Kept.buildSelectSQL({ tenant: 1 }, { order: 'id' }, params);
    expect(ids(await m.Kept.query(text, params))).toEqual([2, 3, 4]);
  });
});
