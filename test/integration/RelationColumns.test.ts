/**
 * A related row is what a find() of its model reads: the columns of the model and those its SELECT adds, and none that
 * the statement uses to find it.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, closeAllPools, column, hasMany, model, sql, type DBConfig } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

const CHILDREN = 'rel_columns_children';
const PARENTS = 'rel_columns_parents';

@model(CHILDREN)
class WholeModel extends DBModel {
  @column.number({ primaryKey: true }) tenant_id?: number;
  @column.number({ primaryKey: true }) id?: number;
  @column.number() parent_id?: number;
  @column.text() name?: string;
  @column.bigint() big?: bigint;
  @column.datetime() at?: string;
  @column.json() data?: Record<string, unknown> | null;
}

@model(CHILDREN, { select: 'tenant_id, parent_id, id' })
class ListedModel extends DBModel {
  @column.number() tenant_id?: number;
  @column.number() parent_id?: number;
  @column.number() id?: number;
}

@model(CHILDREN, { select: '*, big AS copied' })
class ExtendedModel extends DBModel {
  @column.number({ primaryKey: true }) tenant_id?: number;
  @column.number({ primaryKey: true }) id?: number;
  @column.number() parent_id?: number;
  @column.bigint() copied?: bigint;
}

@model('rel_columns_query')
class QueryModel extends DBModel {
  static QUERY = sql`SELECT c.*, c.id + 1 AS following FROM rel_columns_children c WHERE c.name <> ${'z'}`;
  @column.number() tenant_id?: number;
  @column.number() id?: number;
  @column.number() parent_id?: number;
  @column.number() following?: number;
}

class ParentModel extends DBModel {
  @column.number({ primaryKey: true }) tenant_id?: number;
  @column.number({ primaryKey: true }) id?: number;
}
const Parent = ParentModel.asModel();

type Child = typeof DBModel & Record<'tenant_id' | 'parent_id' | 'id', never>;
const TARGETS = [['whole', WholeModel], ['listed', ListedModel], ['extended', ExtendedModel], ['query', QueryModel]] as unknown as [string, Child][];
const WAYS = [['one key', false, undefined], ['two keys', true, undefined], ['one key and a limit', false, 2], ['two keys and a limit', true, 2]] as const;
const CASES = TARGETS.flatMap(([target, Target]) => WAYS.map(([way, pair, limit], i) => ({ target, Target, way, pair, limit, name: `${target}${i}` })));
for (const { Target, pair, limit, name } of CASES) {
  const keys = () => (pair ? [[Parent.tenant_id, Target.tenant_id], [Parent.id, Target.parent_id]] : [Parent.id, Target.parent_id]);
  (hasMany as (...args: unknown[]) => (prototype: object, name: string) => void)(keys, { order: () => 'tenant_id, id', limit })(ParentModel.prototype, name);
}
model(PARENTS)(ParentModel);

const INTERNAL = new Set(['_modelClass', '_relationCache', '_relationContext', '_deferredContext']);
const columnsOf = (row: object): [string, unknown][] => Object.entries(row).filter(([name]) => !INTERNAL.has(name));

describe.skipIf(skipIntegrationTests).each([
  ['postgres', pgConfig],
  ['mysql', mysqlConfig],
  ['sqlite', { driver: 'sqlite', database: ':memory:' }],
] as [string, DBConfig][])('%s', (_, config) => {
  beforeAll(async () => {
    DBModel.setConfig(config);
    for (const table of [CHILDREN, PARENTS]) await DBModel.execute(`DROP TABLE IF EXISTS ${table}`);
    await DBModel.execute(`CREATE TABLE ${PARENTS} (tenant_id INT, id INT, PRIMARY KEY (tenant_id, id))`);
    await DBModel.execute(`CREATE TABLE ${CHILDREN} (tenant_id INT, id INT, parent_id INT, name VARCHAR(10), big BIGINT, at TIMESTAMP NULL, data ${config.driver === 'sqlite' ? 'TEXT' : 'JSON'}, undeclared INT, PRIMARY KEY (tenant_id, id))`);
    await DBModel.execute(`INSERT INTO ${PARENTS} VALUES (1, 1), (1, 2), (2, 1)`);
    await DBModel.execute(`INSERT INTO ${CHILDREN} VALUES
      (1, 1, 1, 'a', 9007199254740993, '2024-02-29 12:34:56', '{"k":[1]}', 7), (1, 2, 1, 'b', NULL, NULL, NULL, NULL), (1, 3, 1, 'c', 1, NULL, NULL, 8),
      (2, 1, 1, 'd', 2, NULL, NULL, 9)`);
  });
  afterAll(async () => {
    for (const table of [CHILDREN, PARENTS]) await DBModel.execute(`DROP TABLE ${table}`);
    await closeAllPools();
  });

  it.each(CASES)('$target model, $way', async ({ Target, name, pair, limit }) => {
    for (const parent of await Parent.find([], { order: 'tenant_id, id' })) {
      const related = await (parent as unknown as Record<string, Promise<object[]>>)[name];
      const same = [[Target.parent_id, parent.id], ...(pair ? [[Target.tenant_id, parent.tenant_id]] : [])] as never;
      const read = (await Target.find(same, { order: 'tenant_id, id', limit })) as object[];
      expect(related.map(columnsOf)).toEqual(read.map(columnsOf));
      expect(related.length).toBe(parent.id === 2 ? 0 : Math.min(limit ?? 4, pair ? (parent.tenant_id === 1 ? 3 : 1) : 4));
    }
  });
});
