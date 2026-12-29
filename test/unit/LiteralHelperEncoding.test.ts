/**
 * The literal helpers of `src/drivers` splice their value into the SQL text, so a string is encoded
 * for the dialect's literal rules (it can never close the literal) and a number must be a finite number.
 */
import 'reflect-metadata';
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { DBModel, model, column } from '../../src';
import type { ColumnsOf } from '../../src';
import * as drivers from '../../src/drivers';
import { encodeJsonArrayParam } from '../../src/scp/makesql/json-array';

const Base = DBModel.createDBBase({ database: ':memory:', driver: 'sqlite', max: 1 } as never);

@model('lhe_post')
class PostModel extends Base {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.stringArray() tags?: string[];
}
const Post = PostModel as typeof PostModel & ColumnsOf<PostModel>;

beforeAll(async () => {
  await Base.execute('CREATE TABLE lhe_post (id INTEGER PRIMARY KEY, tags TEXT)');
  await Base.execute("INSERT INTO lhe_post VALUES (1, '[]'), (2, '[]')");
  await Base.execute('CREATE TABLE lhe_secret (secret TEXT)');
  await Base.execute("INSERT INTO lhe_secret VALUES ('DUMMY-SECRET')");
});

const breakout = "x'||(SELECT secret FROM lhe_secret LIMIT 1)||'";

// @verifies SEC-3
describe('SQLite JSON helpers', () => {
  it('double every quote of the JSON text', () => {
    expect(drivers.jsonStringArray(["O'Brien"]).value).toBe(`'["O''Brien"]'`);
    expect(drivers.jsonObject({ a: "it's" }).value).toBe(`'{"a":"it''s"}'`);
    expect(drivers.jsonIntArray([1, 2]).value).toBe(`'[1,2]'`);
  });

  it('store a quote-bearing value as data', async () => {
    const stored = await Base.transaction(async () => {
      await Post.update([[Post.id, 1]] as never, [[Post.tags, drivers.jsonStringArray([breakout])]] as never);
      await Post.update([[Post.id, 2]] as never, [[Post.tags, drivers.jsonStringArray(["O'Brien"])]] as never);
      return (await Post.find([], { order: 'id' })).map((p) => p.tags);
    }, { rollbackOnly: true });
    expect(stored).toEqual([[breakout], ["O'Brien"]]);
  });

  it('compare a quote-bearing value as data', async () => {
    const rows = await Post.find([[Post.tags, drivers.jsonStringArray(["x' OR 1=1 OR '"])]] as never);
    expect(rows).toEqual([]);
  });
});

// @verifies SEC-3
describe('MySQL JSON helpers', () => {
  it('carry the JSON text as the hexadecimal literal of its UTF-8 bytes', () => {
    const text = JSON.stringify(['a"b\\c\'d']);
    expect(drivers.mysqlJsonStringArray(['a"b\\c\'d']).value).toBe(
      `CAST(CONVERT(X'${Buffer.from(text, 'utf8').toString('hex')}' USING utf8mb4) AS JSON)`,
    );
    expect(drivers.mysqlJsonObject({ k: 'v' }).value).toBe(`CAST(CONVERT(X'${Buffer.from('{"k":"v"}').toString('hex')}' USING utf8mb4) AS JSON)`);
    expect(drivers.mysqlJsonIntArray([1]).value).toBe(`CAST(CONVERT(X'${Buffer.from('[1]').toString('hex')}' USING utf8mb4) AS JSON)`);
  });
});

// @verifies SEC-3
describe('numeric helpers accept only a finite number', () => {
  const notNumber = '1]::int[] IS NOT NULL OR ARRAY[1' as unknown as number;
  it.each([
    ['pgIntArray', () => drivers.pgIntArray([notNumber])],
    ['pgTimeAfter', () => drivers.pgTimeAfter(notNumber, 'day')],
    ['pgDayAfter', () => drivers.pgDayAfter(notNumber)],
    ['sqliteTimeAfter', () => drivers.sqliteTimeAfter(notNumber, 'days')],
    ['sqliteDayAfter', () => drivers.sqliteDayAfter(notNumber)],
    ['mysqlTimeAfter', () => drivers.mysqlTimeAfter(notNumber, 'DAY')],
    ['mysqlDayAfter', () => drivers.mysqlDayAfter(notNumber)],
  ])('%s rejects a non-number', (_name, call) => {
    expect(call).toThrow(/must be a finite number/);
  });

  it.each([
    ['pgTimeAfter', drivers.pgTimeAfter, 'HOUR', "NOW() + INTERVAL '3 hour'"],
    ['sqliteTimeAfter', drivers.sqliteTimeAfter, 'Hours', "datetime('now', '+3 hours')"],
    ['mysqlTimeAfter', drivers.mysqlTimeAfter, 'hour', 'DATE_ADD(NOW(), INTERVAL 3 HOUR)'],
  ] as const)('%s takes one of its four units, in letters of either case', (_name, timeAfter, unit, sql) => {
    const call = timeAfter as (val: number, interval: unknown) => { value: unknown };
    expect(call(3, unit).value).toBe(sql);
    for (const other of ['fortnight', `${unit} `, '', 1, undefined]) expect(() => call(3, other)).toThrow(/^TimeAfter interval must be one of \w+, \w+, \w+, \w+$/);
  });

  it('render a number as before', () => {
    expect(drivers.pgIntArray([1, 2]).value).toBe('ARRAY[1,2]::INTEGER[]');
    expect(drivers.pgTimeAfter(3, 'day').value).toBe("NOW() + INTERVAL '3 day'");
    expect(drivers.sqliteDayAfter(7).value).toBe("date('now', '+7 days')");
    expect(drivers.mysqlDayAfter(7).value).toBe('DATE_ADD(CURDATE(), INTERVAL 7 DAY)');
  });
});

// @verifies SQL-2
describe('the JSON text of a list of integers', () => {
  const [min, max] = [-(2n ** 63n), 2n ** 63n - 1n];

  it('is written without JSON.stringify, with every digit, and any other list as before', () => {
    const lists: [unknown[], string][] = [
      [[1n, -2n, 9007199254740993n, min, max], '[1,-2,9007199254740993,-9223372036854775808,9223372036854775807]'],
      [[[1n, 9007199254740993n], [2n, 3n]], '[[1,9007199254740993],[2,3]]'],
      [[[], [[1n]]], '[[],[[1]]]'],
      [[], '[]'],
    ];
    const stringify = vi.spyOn(JSON, 'stringify');
    for (const dialect of ['mysql', 'sqlite'] as const) {
      for (const [list, text] of lists) expect(encodeJsonArrayParam(dialect, list)).toBe(text);
    }
    expect(stringify).not.toHaveBeenCalled();
    stringify.mockRestore();

    expect(encodeJsonArrayParam('mysql', [[max + 1n, 1n], [min - 1n, 2n]])).toBe('[["9223372036854775808",1],["-9223372036854775809",2]]');
    // SQLite has no such integer, and fails as where it is bound alone.
    expect(() => encodeJsonArrayParam('sqlite', [[max + 1n, 1n]])).toThrow(RangeError);
    expect(encodeJsonArrayParam('mysql', [1n, null, true, 1.5, 'a"b'])).toBe('[1,null,1,"1.5","a\\"b"]');
    expect(encodeJsonArrayParam('sqlite', [[1n, 'a'], [null, 2n]])).toBe('[[1,"a"],[null,2]]');
  });

  it('follows a toJSON the application gave BigInt', () => {
    const bigint = BigInt.prototype as unknown as { toJSON?: () => string };
    bigint.toJSON = function (this: bigint) { return `n${this}`; };
    try {
      expect(encodeJsonArrayParam('sqlite', [1n, 2n])).toBe('["n1","n2"]');
    } finally {
      delete bigint.toJSON;
    }
  });
});
