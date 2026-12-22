/**
 * How the members of a condition array are combined: every member stays in the WHERE, and each one is
 * ANDed as a unit, whatever SQL it carries.
 */
import 'reflect-metadata';
import { beforeEach, describe, expect, it, afterAll } from 'vitest';
import { DBModel, closeAllPools, column, condsToRecord, dbRaw, hasMany, model, sql } from '../../src';
import type { ColumnsOf } from '../../src';

const Base = DBModel.createDBBase({ database: ':memory:', driver: 'sqlite', max: 1 } as never);

@model('cc_item')
class ItemModel extends Base {
  @column({ primaryKey: true }) id?: number;
  @column() tenant?: number;
  @column() age?: number;
  @column() name?: string;
}
const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

@model('cc_item', { filter: () => [[LiveItem.name, 'live']] })
class LiveItemModel extends Base {
  @column({ primaryKey: true }) id?: number;
  @column() tenant?: number;
  @column() age?: number;
  @column() name?: string;
}
const LiveItem = LiveItemModel as typeof LiveItemModel & ColumnsOf<LiveItemModel>;

@model('cc_link')
class LinkModel extends Base {
  @column({ primaryKey: true }) id?: number;
  @column() item_id?: number;
  @column() item_tenant?: number;
  @column() kind?: string;
}
const Link = LinkModel as typeof LinkModel & ColumnsOf<LinkModel>;

@model('cc_tenant')
class TenantModel extends Base {
  @column({ primaryKey: true }) id?: number;
  @hasMany(() => [Tenant.id, Item.tenant], { where: () => [[Item.tenant, 2]] })
  declare itemsOfTwo: Promise<ItemModel[]>;
  @hasMany(() => [Tenant.id, Item.tenant], { where: () => [[Item.tenant, 2]], limit: 5, order: () => Item.id.asc() })
  declare fewItemsOfTwo: Promise<ItemModel[]>;
}
const Tenant = TenantModel as typeof TenantModel & ColumnsOf<TenantModel>;

const ROWS = [
  [1, 1, 10, 'live'],
  [2, 1, 20, 'gone'],
  [3, 1, 30, 'live'],
  [4, 2, 10, 'live'],
  [5, 2, 30, 'gone'],
] as const;

beforeEach(async () => {
  for (const t of ['cc_item', 'cc_link', 'cc_tenant']) await Base.execute(`DROP TABLE IF EXISTS ${t}`);
  await Base.execute('CREATE TABLE cc_item (id INTEGER PRIMARY KEY, tenant INTEGER, age INTEGER, name TEXT)');
  for (const row of ROWS) await Base.execute('INSERT INTO cc_item VALUES (?, ?, ?, ?)', [...row]);
  await Base.execute('CREATE TABLE cc_link (id INTEGER PRIMARY KEY, item_id INTEGER, item_tenant INTEGER, kind TEXT)');
  await Base.execute("INSERT INTO cc_link VALUES (1, 1, 1, 'a'), (2, 3, 1, 'a'), (3, 3, 1, 'b'), (4, 4, 2, 'b')");
  await Base.execute('CREATE TABLE cc_tenant (id INTEGER PRIMARY KEY)');
  await Base.execute('INSERT INTO cc_tenant VALUES (1), (2)');
});
afterAll(async () => { await closeAllPools(); });

const ids = (rows: { id?: number }[]) => rows.map((r) => r.id).sort((a, b) => a! - b!);
const allIds = ROWS.map((r) => r[0] as number);

/** The rows `conds` selects through each operation that takes conditions. */
async function selectedBy(M: typeof Item, conds: unknown[]): Promise<Record<string, number[] | number>> {
  const c = conds as never;
  const found = ids(await M.find(c));
  const counted = await M.count(c);
  const updated = await Base.transaction(async () => {
    await M.update(c, [[M.age, 99]] as never);
    return ids((await Base.execute('SELECT id FROM cc_item WHERE age = 99')).rows as { id: number }[]) as number[];
  }, { rollbackOnly: true });
  const deleted = await Base.transaction(async () => {
    await M.delete(c);
    const left = ids((await Base.execute('SELECT id FROM cc_item')).rows as { id: number }[]);
    return allIds.filter((id) => !left.includes(id));
  }, { rollbackOnly: true });
  return { found: found as number[], counted, updated: updated!, deleted: deleted! };
}
const everyOperation = (expected: number[]) => ({ found: expected, counted: expected.length, updated: expected, deleted: expected });

describe('members of the same kind are all kept', () => {
  const cases: Record<string, { conds: () => unknown[]; expected: number[] }> = {
    'two or()': {
      conds: () => [Item.or([[Item.tenant, 1]], [[Item.tenant, 99]]), Item.or([[Item.age, 10]], [[Item.age, 30]])],
      expected: [1, 3],
    },
    'two inSubquery': {
      conds: () => [
        Item.inSubquery([[Item.id, Link.item_id]], [[Link.kind, 'a']]),
        Item.inSubquery([[Item.id, Link.item_id]], [[Link.kind, 'b']]),
      ],
      expected: [3],
    },
    'inSubquery and notInSubquery': {
      conds: () => [
        Item.inSubquery([[Item.id, Link.item_id]], [[Link.kind, 'a']]),
        Item.notInSubquery([[Item.id, Link.item_id]], [[Link.kind, 'b']]),
      ],
      expected: [1],
    },
    'exists and notExists': {
      conds: () => [
        Item.exists([[Link.item_id, dbRaw('cc_item.id')], [Link.kind, 'a']]),
        Item.notExists([[Link.item_id, dbRaw('cc_item.id')], [Link.kind, 'b']]),
      ],
      expected: [1],
    },
    'two composite key IN': {
      conds: () => [
        [[Item.tenant, Item.id], [[1, 1], [2, 4]]],
        [[Item.tenant, Item.age], [[1, 30], [2, 10]]],
      ],
      expected: [4],
    },
    'the same column twice': {
      conds: () => [[Item.tenant, 1], [Item.tenant, [1, 2]]],
      expected: [1, 2, 3],
    },
    'the same sql fragment twice': {
      conds: () => [[sql`${Item.age} > ?`, 15], [sql`${Item.age} > ?`, 5]],
      expected: [2, 3, 5],
    },
  };
  it.each(Object.entries(cases))('%s', async (_name, { conds, expected }) => {
    expect(await selectedBy(Item, conds())).toEqual(everyOperation(expected));
  });

  it("a relation's where on the target key is ANDed with the key", async () => {
    const tenants = await Tenant.find([], { order: 'id' } as never);
    for (const rel of ['itemsOfTwo', 'fewItemsOfTwo'] as const) {
      expect(await Promise.all(tenants.map(async (t) => ids(await t[rel])))).toEqual([[], [4, 5]]);
    }
  });
});

describe('a sql condition is ANDed as a unit', () => {
  const cases: Record<string, { conds: () => unknown[]; expected: number[] }> = {
    'bound values': { conds: () => [[Item.tenant, 1], sql`${Item.age} = ${10} OR ${Item.age} = ${30}`], expected: [1, 3] },
    'before the other condition': { conds: () => [sql`${Item.age} = ${10} OR ${Item.age} = ${30}`, [Item.tenant, 1]], expected: [1, 3] },
    'value given apart': { conds: () => [[Item.tenant, 1], [sql`${Item.age} = 30 or age = ?`, 10]], expected: [1, 3] },
    'no value': { conds: () => [[Item.tenant, 1], sql`${Item.age} = 10 OR ${Item.age} = 30`], expected: [1, 3] },
    'groups at both ends': { conds: () => [[Item.tenant, 1], sql`(${Item.age} = 10) OR (${Item.age} = 30)`], expected: [1, 3] },
    'a literal holding a parenthesis': { conds: () => [[Item.tenant, 1], sql`(${Item.name} = ')' OR ${Item.age} = 10) OR (${Item.name} = '(' OR ${Item.age} = 30)`], expected: [1, 3] },
    'already grouped': { conds: () => [[Item.tenant, 1], sql`(${Item.age} = ${10} OR ${Item.age} = ${30})`], expected: [1, 3] },
  };
  it.each(Object.entries(cases))('%s', async (_name, { conds, expected }) => {
    expect(await selectedBy(Item, conds())).toEqual(everyOperation(expected));
  });

  it("is ANDed with the model's filter", async () => {
    const conds = [sql`${LiveItem.age} = ${20} OR ${LiveItem.age} = ${30}`] as never;
    expect(ids(await LiveItem.find(conds))).toEqual([3]);
    expect(await LiveItem.count(conds)).toBe(1);
  });

  it('leaves the SQL of a grouped condition, and of one without OR, as written', () => {
    const where = (c: unknown[]) => Item.buildSelectSQL(condsToRecord(c as never) as never, {}, []).sql.split(' WHERE ')[1];
    expect(where([sql`(${Item.age} = ${10} OR ${Item.age} = ${30})`, [Item.tenant, 1]])).toBe('(age = ? OR age = ?) AND tenant = ?');
    expect(where([sql`${Item.age} BETWEEN ${10} AND ${30}`, [Item.tenant, 1]])).toBe('age BETWEEN ? AND ? AND tenant = ?');
    expect(where([Item.or([[Item.age, 1]], [[Item.age, 2]]), [Item.tenant, 1]])).toBe('((age = ?) OR (age = ?)) AND tenant = ?');
  });
});

describe('values fill the placeholders of their own condition', () => {
  const whereOf = (conds: unknown[]) => {
    const params: unknown[] = [];
    const text = Item.buildSelectSQL(condsToRecord(conds as never) as never, {}, params).sql.split(' WHERE ')[1];
    return { text, params };
  };

  it.each<[string, unknown[]]>([
    ['more values than placeholders', [sql`${Item.age} BETWEEN ? AND ?`, [1, 2, 3]]],
    ['fewer values than placeholders', [sql`${Item.age} BETWEEN ? AND ?`, [1]]],
    ['one value for two placeholders', [sql`${Item.age} BETWEEN ? AND ?`, 1]],
  ])('%s is an error', async (_name, cond) => {
    expect(() => whereOf([cond, [Item.tenant, 1]])).toThrow(/placeholder/);
    await expect((async () => Item.find([cond, [Item.tenant, 1]] as never))()).rejects.toThrow(/placeholder/);
  });

  it('an array for one placeholder is a list', async () => {
    expect(whereOf([[sql`${Item.id} IN (?)`, [1, 4]], [Item.tenant, 1]])).toEqual({ text: 'id IN (?, ?) AND tenant = ?', params: [1, 4, 1] });
    expect(ids(await Item.find([[sql`${Item.id} IN (?)`, [1, 4]], [Item.tenant, 1]] as never))).toEqual([1]);
    expect(await Item.find([[sql`${Item.id} IN (?)`, []]] as never)).toEqual([]);
  });

  it.each([true, false, null])('%s is bound to its placeholder', (value) => {
    expect(whereOf([[sql`${Item.name} = ?`, value], [Item.tenant, 1]])).toEqual({ text: 'name = ? AND tenant = ?', params: [value, 1] });
    // (a `null` interpolated by the tag is written as NULL, not bound)
    if (value !== null) expect(whereOf([sql`${Item.name} = ${value}`, [Item.tenant, 1]])).toEqual({ text: 'name = ? AND tenant = ?', params: [value, 1] });
  });

  describe('a ? inside quotes is text', () => {
    it.each<[string, unknown[], string, unknown[]]>([
      ['no value (text)', [`name LIKE '%?%'`], "name LIKE '%?%'", []],
      ['no value (sql tag)', sql`${Item.name} LIKE '%?%'` as never, "name LIKE '%?%'", []],
      ['no value, quote escaped by a backslash', [String.raw`name = '\'?'`], String.raw`name = '\'?'`, []],
      ['a value beside it', [`name LIKE '%?%' AND age = ?`, 10], "name LIKE '%?%' AND age = ?", [10]],
      ['a list beside it', [`name <> '?' AND age IN (?)`, [10, 20]], "name <> '?' AND age IN (?, ?)", [10, 20]],
      ['a quoted name', [`"a?" = ?`, 10], '"a?" = ?', [10]],
      ['a doubled quote', [`name = 'it''s ?' AND age = ?`, 10], "name = 'it''s ?' AND age = ?", [10]],
    ])('%s', (_name, cond, text, params) => {
      expect(whereOf([cond, [Item.tenant, 1]])).toEqual({ text: `${text} AND tenant = ?`, params: [...params, 1] });
    });

    it('the conditions after it get their own values', async () => {
      await Base.execute("UPDATE cc_item SET name = 'a?b' WHERE id IN (3, 4)");
      expect(await selectedBy(Item, [[`${Item.name} LIKE '%?%'`], [Item.id, 4]])).toEqual(everyOperation([4]));
    });
  });
});
