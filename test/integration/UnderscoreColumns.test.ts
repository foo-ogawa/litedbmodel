/** Columns whose names start with `__`, in conditions: the rows each database returns, updates and deletes. */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DBConditions, DBModel, DBOrConditions, _legacyOr, and, closeAllPools, column, hasMany, model, normalizeConditions,
} from '../../src';
import type { ColumnsOf, Conds, ConditionObject } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests, sqliteConfig } from '../helpers/setup';

const configs = { postgres: pgConfig, mysql: mysqlConfig, sqlite: sqliteConfig };
type Dialect = keyof typeof configs;

function defineModels(Base: typeof DBModel) {
  @model('under_item')
  class ItemModel extends Base {
    @column.number({ columnName: '__id', primaryKey: true }) id?: number;
    @column.number('__v') v?: number;
    @column() name?: string;
    @hasMany(() => [Item.v, Part.owner], { order: () => Part.id.asc(), hardLimit: 2 })
    declare parts: Promise<PartModel[]>;
  }
  const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

  @model('under_part')
  class PartModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column.number('__owner') owner?: number;
  }
  const Part = PartModel as typeof PartModel & ColumnsOf<PartModel>;
  return { Item, Part };
}

type Models = ReturnType<typeof defineModels>;
type Item = Models['Item'];

/** Rows: (`__id`, `__v`) = (1, 10), (2, 20), (3, NULL). */
const tuples: [string, (M: Item) => Conds, number[]][] = [
  ['a value', (M) => [[M.v, 10]], [1]],
  ['a list', (M) => [[M.v, [10, 20]]], [1, 2]],
  ['null', (M) => [[M.v, null]], [3]],
  ['the primary key', (M) => [[M.id, 2]], [2]],
  ['two columns', (M) => [[M.id, 1], [M.v, 10]], [1]],
  ['or()', (M) => [M.or([[M.v, 10]], [[M.v, 20]])], [1, 2]],
];

const objects: [string, (M: Item) => ConditionObject, number[]][] = [
  ['a column name as a key', (M) => ({ [`${M.v}`]: 10 }), [1]],
  ['a list under a column name', (M) => ({ [`${M.v}`]: [20] }), [2]],
  ['eq()', (M) => ({ ...M.v.eq(10) }), [1]],
  ['ne()', (M) => ({ ...M.v.ne(10) }), [2]],
  ['gt()', (M) => ({ ...M.v.gt(10) }), [2]],
  ['gte()', (M) => ({ ...M.v.gte(20) }), [2]],
  ['lt()', (M) => ({ ...M.v.lt(20) }), [1]],
  ['lte()', (M) => ({ ...M.v.lte(10) }), [1]],
  ['between()', (M) => ({ ...M.v.between(15, 25) }), [2]],
  ['in()', (M) => ({ ...M.v.in([20]) }), [2]],
  ['notIn()', (M) => ({ ...M.v.notIn([10]) }), [2]],
  ['isNull()', (M) => ({ ...M.v.isNull() }), [3]],
  ['isNotNull()', (M) => ({ ...M.v.isNotNull() }), [1, 2]],
  ['two columns', (M) => ({ ...M.id.lt(3), ...M.v.gt(10) }), [2]],
];

/** The public ways to make a WHERE clause from a condition object, each given one that names the row `__id` 2. */
const builders: [string, (M: Item) => DBConditions][] = [
  ['normalizeConditions()', (M) => normalizeConditions({ ...M.id.eq(2) })],
  ['and()', (M) => and({ ...M.id.eq(2) })],
  ['or()', (M) => _legacyOr({ ...M.id.eq(2) })],
  ['DBConditions', (M) => new DBConditions({ ...M.id.eq(2) })],
  ['DBConditions.add()', (M) => new DBConditions().add({ ...M.id.eq(2) })],
  ['DBOrConditions', (M) => new DBOrConditions({ ...M.id.eq(2) })],
];

afterAll(async () => {
  await closeAllPools();
});

describe.skipIf(skipIntegrationTests).each(Object.keys(configs) as Dialect[])('columns named with __ (%s)', (dialect) => {
  let Item: Item;

  beforeAll(async () => {
    ({ Item } = defineModels(DBModel.createDBBase(configs[dialect]) as typeof DBModel));
    for (const table of ['under_item', 'under_part']) await Item.execute(`DROP TABLE IF EXISTS ${table}`);
    await Item.execute('CREATE TABLE under_item (__id integer primary key, __v integer, name varchar(16))');
    await Item.execute('CREATE TABLE under_part (id integer primary key, __owner integer)');
    await Item.execute('INSERT INTO under_part (id, __owner) VALUES (1, 10), (2, 20), (3, 10)');
  });
  beforeEach(async () => {
    await Item.execute('DELETE FROM under_item');
    await Item.execute("INSERT INTO under_item (__id, __v, name) VALUES (1, 10, 'a'), (2, 20, 'a'), (3, NULL, 'a')");
  });
  afterAll(async () => {
    for (const table of ['under_item', 'under_part']) await Item.execute(`DROP TABLE IF EXISTS ${table}`);
  });

  /** The ids of the rows now in the table, and of those a write renamed. */
  const stored = async (where = '') => {
    const { rows } = await Item.execute(`SELECT __id AS id FROM under_item ${where} ORDER BY __id`);
    return rows.map((row) => Number((row as { id: number }).id));
  };
  const renamed = () => stored("WHERE name = 'x'");
  const others = (ids: number[]) => [1, 2, 3].filter((id) => !ids.includes(id));

  describe.each(tuples)('[[column, value]]: %s', (_, conditions, ids) => {
    it('find returns the rows', async () => {
      const found = await Item.find(conditions(Item) as never, { order: Item.id.asc() });
      expect(found.map((row) => Number((row as unknown as { __id: number }).__id))).toEqual(ids);
    });

    it.each([false, true])('update changes the rows (returning: %s)', async (returning) => {
      await Item.transaction(async () => {
        await Item.update(conditions(Item) as never, [[Item.name, 'x']], { returning });
      });
      expect(await renamed()).toEqual(ids);
    });

    it.each([false, true])('delete removes the rows (returning: %s)', async (returning) => {
      await Item.transaction(async () => {
        await Item.delete(conditions(Item) as never, { returning });
      });
      expect(await stored()).toEqual(others(ids));
    });
  });

  describe.each(objects)('condition object: %s', (_, conditions, ids) => {
    const where = () => {
      const params: unknown[] = [];
      return { sql: normalizeConditions(conditions(Item)).compile(params), params };
    };

    it('buildSelectSQL returns the rows', async () => {
      const { sql, params } = Item.buildSelectSQL(conditions(Item), { select: '__id AS id', order: '__id' });
      const { rows } = await Item.execute(sql, params);
      expect(rows.map((row) => Number((row as { id: number }).id))).toEqual(ids);
    });

    it('an UPDATE with its WHERE changes the rows', async () => {
      const { sql, params } = where();
      await Item.execute(`UPDATE under_item SET name = 'x' WHERE ${sql}`, params);
      expect(await renamed()).toEqual(ids);
    });

    it('a DELETE with its WHERE removes the rows', async () => {
      const { sql, params } = where();
      await Item.execute(`DELETE FROM under_item WHERE ${sql}`, params);
      expect(await stored()).toEqual(others(ids));
    });
  });

  it.each(builders)('%s keeps the condition', async (_, build) => {
    const params: unknown[] = [];
    const sql = build(Item).compile(params);
    await Item.execute(`DELETE FROM under_item WHERE ${sql}`, params);
    expect(await stored()).toEqual([1, 3]);
  });

  it('a relation on such columns loads the rows of its parent', async () => {
    const [item] = await Item.find([[Item.id, 1]]);
    expect((await item.parts).map((part) => Number(part.id))).toEqual([1, 3]);
  });
});
