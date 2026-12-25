/** Two conditions of different kinds on one column, written as objects: the rows each database returns. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, closeAllPools } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests, sqliteConfig } from '../helpers/setup';
import {
  columnNames, condition, defineCondModel, expectedIds, kindPairs, kinds, tableStatements, type Dialect,
} from '../helpers/conditionPairs';

const configs = { postgres: pgConfig, mysql: mysqlConfig, sqlite: sqliteConfig };

afterAll(async () => {
  await closeAllPools();
});

describe.skipIf(skipIntegrationTests).each(Object.keys(configs) as Dialect[])('conditions on one column (%s)', (dialect) => {
  let M: ReturnType<typeof defineCondModel>;

  beforeAll(async () => {
    M = defineCondModel(DBModel.createDBBase(configs[dialect]) as typeof DBModel);
    for (const statement of tableStatements(dialect)) await M.execute(statement);
  });
  afterAll(async () => {
    await M.execute('DROP TABLE IF EXISTS cond_pair');
  });

  const ids = async (cond: Record<string, any>) => {
    const { sql, params } = M.buildSelectSQL(cond, { select: 'id', order: 'id' });
    return (await M.execute(sql, params)).rows.map((row) => Number((row as { id: number }).id));
  };

  describe.each(columnNames)('column %s', (name) => {
    it.each(kinds)('$name alone', async (kind) => {
      expect(await ids(condition(M, name, kind))).toEqual(expectedIds(name, kind));
    });

    it.each(kindPairs.map(([a, b]) => ({ a, b })))('$a.name and $b.name both apply', async ({ a, b }) => {
      expect(await ids({ ...condition(M, name, a), ...condition(M, name, b) })).toEqual(expectedIds(name, a, b));
    });
  });
});
