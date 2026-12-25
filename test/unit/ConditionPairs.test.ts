/** Two conditions of different kinds on one column, written as objects: the SQL and the values it binds. */
import { afterAll, describe, expect, it } from 'vitest';
import { DBModel, closeAllPools, createColumn } from '../../src';
import { mysqlConfig, pgConfig, sqliteConfig } from '../helpers/setup';
import {
  columnNames, condition, defineCondModel, kindPairs, kinds, predicate, type Dialect,
} from '../helpers/conditionPairs';

// Building SQL opens no connection
const configs = { postgres: pgConfig, mysql: mysqlConfig, sqlite: sqliteConfig };

afterAll(async () => {
  await closeAllPools();
});

describe.each(Object.keys(configs) as Dialect[])('conditions on one column (%s)', (dialect) => {
  const M = defineCondModel(DBModel.createDBBase(configs[dialect]) as typeof DBModel);
  const where = (cond: Record<string, any>) => M.buildSelectSQL(cond, { select: 'id' });
  const select = 'SELECT id FROM cond_pair WHERE';

  describe.each(columnNames)('column %s', (name) => {
    it.each(kinds)('$name alone', (kind) => {
      const { sql, params } = predicate(name, kind, dialect);
      expect(where(condition(M, name, kind))).toEqual({ sql: `${select} ${sql}`, params });
    });

    it.each(kindPairs.map(([a, b]) => ({ a, b })))('$a.name and $b.name both apply', ({ a, b }) => {
      const first = predicate(name, a, dialect);
      const second = predicate(name, b, dialect);
      expect(where({ ...condition(M, name, a), ...condition(M, name, b) })).toEqual({
        sql: `${select} ${first.sql} AND ${second.sql}`,
        params: [...first.params, ...second.params],
      });
    });

    it('an empty in() matches no row', () => {
      expect(where((M[name] as any).in([]))).toEqual({ sql: `${select} 1 = 0`, params: [] });
    });
  });
});

describe('a column whose name starts with two underscores', () => {
  const col = createColumn<string>('__v', 'items', 'Item');
  const M = defineCondModel(DBModel.createDBBase(sqliteConfig) as typeof DBModel);

  it('keeps isNotNull()', () => {
    expect(M.buildSelectSQL(col.isNotNull(), { select: 'id' }).sql).toBe('SELECT id FROM cond_pair WHERE __v IS NOT NULL');
  });
});
