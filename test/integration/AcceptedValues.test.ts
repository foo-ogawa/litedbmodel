/**
 * The limit of a relation and the unit of a time take their fixed set of values only.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, hasMany, model, type DBConfig } from '../../src';
import * as drivers from '../../src/drivers';
import { mysqlConfig, pgConfig, sqliteConfig, skipIntegrationTests } from '../helpers/setup';

const OTHER_VALUES: readonly unknown[] = ['1', "'", '(', '１', '\n', ' 1', '', 1.5, -1, Number.MAX_SAFE_INTEGER + 2, NaN, 'x'.repeat(1000)];
const OTHER_UNITS: readonly unknown[] = ["'", '(', 'ｄａｙ', 'day\n', ' day', 'day ', '', 'week', 'x'.repeat(1000), 1, null, undefined];

describe('the unit of TimeAfter', () => {
  const calls: Record<string, [(unit: unknown) => unknown, string[]]> = {
    mysql: [(unit) => drivers.mysqlTimeAfter(1, unit as 'DAY'), ['SECOND', 'MINUTE', 'HOUR', 'DAY', 'day']],
    postgres: [(unit) => drivers.pgTimeAfter(1, unit as 'day'), ['second', 'minute', 'hour', 'day', 'DAY']],
    sqlite: [(unit) => drivers.sqliteTimeAfter(1, unit as 'days'), ['seconds', 'minutes', 'hours', 'days', 'DAYS']],
  };
  const OUTSIDE_THE_TYPE: Record<string, string> = { mysql: 'days', postgres: 'days', sqlite: 'day' };

  it.each(Object.entries(calls))('%s takes its four words only', (name, [call, words]) => {
    for (const word of words) expect((call(word) as { value: string }).value).toContain(` ${word}`);
    for (const other of [...OTHER_UNITS, OUTSIDE_THE_TYPE[name]]) expect(() => call(other)).toThrow('TimeAfter interval must be one of the four units of its type');
  });
});

describe('the interval of the DayAfter of PostgreSQL', () => {
  it('takes every interval the database reads', () => {
    for (const interval of ['day', 'week', "'", '(', '１', '\n', '', 'x'.repeat(1000)]) {
      const params: unknown[] = [];
      expect(drivers.pgDayAfter(2, interval).compile(params, 'at')).toBe('at = NOW() + CAST(? AS INTERVAL)');
      expect(params).toEqual([`2 ${interval}`]);
    }
  });

  it.skipIf(skipIntegrationTests)('is read by the database as before', async () => {
    const Base = DBModel.createDBBase(pgConfig);
    const params: unknown[] = [];
    const sql = `SELECT ROUND(EXTRACT(EPOCH FROM (${drivers.pgDayAfter(2, 'week').compile(params)}) - NOW()) / 86400)::int AS days`;
    const found = await Base.execute(sql, params);
    expect(Number((found.rows[0] as { days: number }).days)).toBe(14);
  });
});

afterAll(() => closeAllPools());

const CONFIGS: [string, DBConfig][] = [['mysql', mysqlConfig], ['sqlite', sqliteConfig]];

describe.skipIf(skipIntegrationTests).each(CONFIGS)('the limit of a relation on %s', (_name, config) => {
  const Base = DBModel.createDBBase(config);
  const parents = `words_parents_${process.pid}`;
  const kids = `words_kids_${process.pid}`;
  let limit: unknown = 1;

  @model(kids)
  class KidModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() a?: bigint;
    @column.bigint() b?: bigint;
  }
  const Kid = KidModel.asModel();
  @model(parents)
  class ParentModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() b?: bigint;
    @hasMany(() => [Parent.id, Kid.a], { get limit() { return limit as number; } }) declare kids: Promise<KidModel[]>;
    @hasMany(() => [[Parent.id, Kid.a], [Parent.b, Kid.b]], { get limit() { return limit as number; } }) declare pairs: Promise<KidModel[]>;
  }
  const Parent = ParentModel.asModel();

  beforeAll(() => Base.transaction(async () => {
    for (const table of [parents, kids]) await Base.execute(`DROP TABLE IF EXISTS ${table}`);
    await Base.execute(`CREATE TABLE ${parents} (id BIGINT PRIMARY KEY, b BIGINT)`);
    await Base.execute(`CREATE TABLE ${kids} (id BIGINT PRIMARY KEY, a BIGINT, b BIGINT)`);
    await Base.execute(`INSERT INTO ${parents} VALUES (1, 1), (2, 1)`);
    await Base.execute(`INSERT INTO ${kids} VALUES (1, 1, 1), (2, 1, 1), (3, 2, 1), (4, 2, 1)`);
  }));
  afterAll(async () => {
    await Base.transaction(async () => {
      for (const table of [parents, kids]) await Base.execute(`DROP TABLE IF EXISTS ${table}`);
    });
  });

  const read = async (relation: 'kids' | 'pairs'): Promise<number[]> => {
    const all = await Parent.find([], { order: 'id' });
    return Promise.all(all.map(async (p) => (await p[relation]).length));
  };

  it.each(['kids', 'pairs'] as const)('of %s takes a non-negative safe integer only', async (relation) => {
    for (const [value, found] of [[1, [1, 1]], [0, [0, 0]], [5, [2, 2]]] as const) {
      limit = value;
      expect(await read(relation)).toEqual(found);
    }
    for (const other of OTHER_VALUES) {
      limit = other;
      await expect(read(relation)).rejects.toThrow('LIMIT must be a non-negative integer');
    }
  });
});
