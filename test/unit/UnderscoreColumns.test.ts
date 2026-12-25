/** Columns whose names start with `__`, in conditions: the SQL and the values it binds. */
import { describe, expect, it } from 'vitest';
import { DBConditions, condsToRecord, createColumn } from '../../src';

const col = createColumn<number>('__v', 'items', 'Item');
const compile = (conditions: Record<string, unknown>) => {
  const params: unknown[] = [];
  return { sql: new DBConditions(conditions as never).compile(params), params };
};

describe('a column whose name starts with __', () => {
  it.each<[string, unknown, string, unknown[]]>([
    ['a value', 1, '__v = ?', [1]],
    ['a list', [1, 2], '__v IN (?, ?)', [1, 2]],
    ['null', null, '__v IS NULL', []],
    ['true', true, '__v = TRUE', []],
  ])('[[column, value]]: %s', (_, value, sql, params) => {
    expect(compile(condsToRecord([[col, value]]))).toEqual({ sql, params });
  });

  it.each<[string, Record<string, unknown>, string, unknown[]]>([
    ['eq()', col.eq(1), '__v = ?', [1]],
    ['ne()', col.ne(1), '__v != ?', [1]],
    ['gt()', col.gt(1), '__v > ?', [1]],
    ['between()', col.between(1, 2), '__v BETWEEN ? AND ?', [1, 2]],
    ['in()', col.in([1]), '__v IN (?)', [1]],
    ['notIn()', col.notIn([1]), '__v NOT IN (?)', [1]],
    ['isNull()', col.isNull(), '__v IS NULL', []],
    ['isNotNull()', col.isNotNull(), '__v IS NOT NULL', []],
  ])('%s', (_, conditions, sql, params) => {
    expect(compile(conditions)).toEqual({ sql, params });
  });
});

describe('the keys the library writes itself', () => {
  it.each(['__or__', '__exists__', '__subquery__', '__tuple__', '__filter__', '__and_1__'])(
    '%s without a value of its kind adds nothing',
    (key) => {
      expect(compile({ [key]: 1 })).toEqual({ sql: '', params: [] });
    },
  );
});
