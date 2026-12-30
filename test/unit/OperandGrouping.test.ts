/**
 * A condition is ANDed as a unit whatever SQL it carries: next to the other conditions, next to the
 * model's default filter, and in the statement a declared relation bakes into the generated module.
 */
import 'reflect-metadata';
import { beforeAll, describe, expect, it } from 'vitest';
import { DBModel, column, hasMany, model, sql } from '../../src';
import { condsToRecord } from '../../src/Column';
import type { ColumnsOf } from '../../src';
import { DBConditions } from '../../src/DBConditions';
import { compileWhere } from '../../src/scp/makesql/compile';

const Base = DBModel.createDBBase({ database: ':memory:', driver: 'sqlite', max: 1 } as never);

@model('og_item', { filter: () => [[Item.state, 'live']] })
class ItemModel extends Base {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() tenant?: bigint;
  @column.bigint() age?: bigint;
  @column.text() state?: string;
}
const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

@model('og_tenant')
class TenantModel extends Base {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @hasMany(() => [Tenant.id, Item.tenant], { where: () => [sql`${Item.age} = ${10} OR ${Item.age} = ${20}`] })
  declare items: Promise<ItemModel[]>;
}
const Tenant = TenantModel as typeof TenantModel & ColumnsOf<TenantModel>;

beforeAll(async () => {
  await Base.execute('CREATE TABLE og_item (id INTEGER PRIMARY KEY, tenant INTEGER, age INTEGER, state TEXT)');
  await Base.execute("INSERT INTO og_item VALUES (1,1,10,'live'), (2,1,20,'gone'), (3,1,30,'live'), (4,2,10,'live'), (5,2,20,'live'), (6,1,10,'gone')");
  await Base.execute('CREATE TABLE og_tenant (id INTEGER PRIMARY KEY)');
  await Base.execute('INSERT INTO og_tenant VALUES (1), (2)');
});

const either = () => sql`${Item.age} = ${10} OR ${Item.age} = ${20}`;
const ids = (rows: { id?: bigint | number }[]) => rows.map((r) => r.id).sort();

// @verifies COND-3, MODEL-3, COND-7
describe('an OR inside one condition', () => {
  it('does not reach past the other conditions or the filter', async () => {
    const conds = [[Item.tenant, 1], either()] as never;
    expect(ids(await Item.find(conds))).toEqual([1n]);
    expect(await Item.count(conds)).toBe(1);
    expect(ids(await Item.find([either()] as never))).toEqual([1n, 4n, 5n]);
  });

  it('does not widen update and delete', async () => {
    const conds = [either(), [Item.tenant, 1]] as never;
    const written = await Base.transaction(async () => {
      await Item.update(conds, [[Item.age, 99]] as never);
      return ids((await Base.execute('SELECT id FROM og_item WHERE age = 99')).rows as never);
    }, { rollbackOnly: true });
    const left = await Base.transaction(async () => {
      await Item.delete(conds);
      return ids((await Base.execute('SELECT id FROM og_item')).rows as never);
    }, { rollbackOnly: true });
    expect({ written, left }).toEqual({ written: [1], left: [2, 3, 4, 5, 6] });
  });

  it("does not reach past a relation's key", async () => {
    const tenants = await Tenant.find([], { order: 'id' });
    expect(await Promise.all(tenants.map(async (t) => ids(await t.items)))).toEqual([[1n], [4n, 5n]]);
  });

  it.each(['sqlite', 'mysql', 'postgres'] as const)('is grouped in the WHERE compiled for a generated module (%s)', (dialect) => {
    const where = compileWhere(condsToRecord([[Item.tenant, 1], either()] as never) as never, dialect);
    expect(where.sql).toMatch(/\(age = \? OR age = \?\)/);
  });
});

// @verifies COND-3, COND-7
describe('what is written around a condition', () => {
  const text = (key: string) => new DBConditions({ [key]: true, tenant: 1 }).compile([]);
  it.each([
    ['a = 1 OR b = 2', '(a = 1 OR b = 2)'],
    ['a = 1 or b = 2', '(a = 1 or b = 2)'],
    ['a = 1 XOR b = 2', '(a = 1 XOR b = 2)'],
    ['a = 1 || b = 2', '(a = 1 || b = 2)'],
    ['(a = 1) OR (b = 2)', '((a = 1) OR (b = 2))'],
    ["(a = ')' OR b = 1) OR (c = '(' OR d = 1)", "((a = ')' OR b = 1) OR (c = '(' OR d = 1))"],
    ['(a = 1 OR b = 2)', '(a = 1 OR b = 2)'],
    ['((a = 1) OR (b = 2))', '((a = 1) OR (b = 2))'],
    ['a IS NOT NULL', 'a IS NOT NULL'],
    ['a BETWEEN 1 AND 2', 'a BETWEEN 1 AND 2'],
    ['order_id IS NULL', 'order_id IS NULL'],
  ])('%s', (key, written) => {
    expect(text(key)).toBe(`${written} AND tenant = ?`);
  });
});
