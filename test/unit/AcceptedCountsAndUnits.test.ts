/** The limit of a relation and the unit of a time take the values of their types only. */
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { closeAllPools, column, type ColumnsOf, DBModel, hasMany, model } from '../../src';
import * as drivers from '../../src/drivers';
import { compileCompositeKeyLimited, compileCompositeKeyStaticLimited, compileSingleKeyLimited } from '../../src/scp/makesql/compile-relation';

const Base = DBModel.createDBBase({ database: ':memory:', driver: 'sqlite', max: 1 } as never);
/** The `limit` the models below are read with. */
const page: { limit: unknown } = { limit: 1 };

@model('inline_child')
class ChildModel extends Base {
  @column.number({ primaryKey: true }) id?: number;
  @column.number() a?: number;
  @column.number() b?: number;
}
const Child = ChildModel as typeof ChildModel & ColumnsOf<ChildModel>;
const options = { order: () => Child.id.asc(), get limit() { return page.limit as number; } };

@model('inline_parent')
class ParentModel extends Base {
  @column.number({ primaryKey: true }) a?: number;
  @column.number() b?: number;
  @hasMany(() => [Parent.a, Child.a], options) declare one: Promise<ChildModel[]>;
  @hasMany(() => [[Parent.a, Child.a], [Parent.b, Child.b]], options) declare both: Promise<ChildModel[]>;
}
const Parent = ParentModel as typeof ParentModel & ColumnsOf<ParentModel>;

const REFUSED: unknown[] = [
  '1', '', "1'", '1)', '１', '1\n',
  '1'.repeat(5000), 1.5, -1, Number.NaN, Infinity, 2 ** 53, 1n, [1], { valueOf: () => 1 },
];
/** The message of what `call` fails with. */
async function failure(call: () => unknown): Promise<string> {
  try { await call(); } catch (e) { return (e as Error).message; }
  throw new Error('it did not fail');
}

describe('the limit of a relation', () => {
  const ids = async (name: 'one' | 'both'): Promise<unknown[]> => {
    await Base.execute('DROP TABLE IF EXISTS inline_child');
    await Base.execute('DROP TABLE IF EXISTS inline_parent');
    await Base.execute('CREATE TABLE inline_child (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER)');
    await Base.execute('CREATE TABLE inline_parent (a INTEGER PRIMARY KEY, b INTEGER)');
    await Base.execute('INSERT INTO inline_child VALUES (1, 1, 1), (2, 1, 1), (3, 1, 1), (4, 2, 1)');
    await Base.execute('INSERT INTO inline_parent VALUES (1, 1), (2, 1)');
    const [parent] = await Parent.find([], { order: 'a' });
    return (await parent[name]).map((c) => c.id);
  };

  it.each(['one', 'both'] as const)('reads as many rows of each parent: %s', async (name) => {
    for (const [limit, rows] of [[0, []], [1, [1]], [2, [1, 2]], [Number.MAX_SAFE_INTEGER, [1, 2, 3]]] as const) {
      page.limit = limit;
      expect(await ids(name)).toEqual(rows);
    }
  });

  it.each(REFUSED.map((limit, i) => [i + 1, limit] as const))('takes no other value (%i)', async (_, limit) => {
    page.limit = limit;
    for (const name of ['one', 'both'] as const) expect(await failure(() => ids(name))).toBe(`LIMIT must be a non-negative integer (got ${typeof limit})`);
    const opts = { tableName: 't', select: '*', order: 'id', limit: limit as number };
    for (const dialect of ['mysql', 'sqlite', 'postgres'] as const) {
      for (const compile of [
        () => compileSingleKeyLimited({ ...opts, dialect, targetKey: 'a', values: [1] } as never),
        () => compileCompositeKeyLimited({ ...opts, dialect, targetKeys: ['a', 'b'], tuples: [[1, 1]] } as never),
        () => compileCompositeKeyStaticLimited({ ...opts, dialect, targetKeys: ['a', 'b'], keyTypes: ['INT', 'INT'] } as never),
      ]) expect(await failure(compile)).toBe(`LIMIT must be a non-negative integer (got ${typeof limit})`);
    }
  });

  it('closes', () => closeAllPools());
});

describe('the unit of a time', () => {
  const HELPERS: [string, (unit: never) => { value: unknown }, string[], (unit: string) => string][] = [
    ['pgTimeAfter', (unit) => drivers.pgTimeAfter(3, unit), ['second', 'minute', 'hour', 'day'], (unit) => `NOW() + INTERVAL '3 ${unit}'`],
    ['sqliteTimeAfter', (unit) => drivers.sqliteTimeAfter(3, unit), ['seconds', 'minutes', 'hours', 'days'], (unit) => `datetime('now', '+3 ${unit}')`],
    ['mysqlTimeAfter', (unit) => drivers.mysqlTimeAfter(3, unit), ['SECOND', 'MINUTE', 'HOUR', 'DAY'], (unit) => `DATE_ADD(NOW(), INTERVAL 3 ${unit})`],
  ];
  it.each(HELPERS)('%s takes its four words, in any case', (_, helper, units, text) => {
    for (const unit of units.flatMap((u) => [u, u.toLowerCase(), u.toUpperCase()])) expect(helper(unit as never).value).toBe(text(unit));
  });

  it.each(HELPERS)('%s takes no other value', async (name, helper, units) => {
    const [word] = units;
    for (const unit of ['', ' ', ` ${word}`, `${word} `, `${word}\n`, `${word}'`, `${word})`, `${word}-`, `Ｓ${word.slice(1)}`, `${word} ${word}`, word.repeat(1000), 'other', undefined, null, 1, [word], { toString: () => word }]) {
      expect(await failure(() => helper(unit as never))).toBe(`TimeAfter interval must be one of ${units.map((u) => u.toLowerCase()).join(', ')}`);
    }
    expect(name).toMatch(/TimeAfter$/);
  });

  it('pgDayAfter takes any interval', () => {
    expect(drivers.pgDayAfter(7).value).toBe("NOW() + INTERVAL '7 day'");
    for (const interval of ['week', 'day 3 hours', "day'", 'day)', '']) {
      const params: unknown[] = [];
      expect(drivers.pgDayAfter(2, interval).compile(params, 'at')).toBe('at = NOW() + ?::interval');
      expect(params).toEqual([`2 ${interval}`]);
    }
  });
});
