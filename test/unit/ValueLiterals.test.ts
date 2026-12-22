/**
 * The driver helpers that write their argument into the SQL text: a string stays inside its literal, and
 * a number argument is a number.
 */
import 'reflect-metadata';
import { afterAll, describe, expect, it } from 'vitest';
import { DBModel, closeAllPools } from '../../src';
import * as drivers from '../../src/drivers';
import { pgNumericArray } from '../../src/drivers/PostgresHelper';

const Base = DBModel.createDBBase({ database: ':memory:', driver: 'sqlite', max: 1 } as never);
afterAll(async () => { await closeAllPools(); });

const TEXTS = ["O'Brien", "''", '\\', "\\'", '日本語', '"', "a'); --"];

describe('SQLite JSON helpers', () => {
  it.each(TEXTS)('read back %j unchanged', async (text) => {
    const read = async (literal: { value: unknown }) =>
      JSON.parse((await Base.execute(`SELECT ${String(literal.value)} AS v`)).rows[0].v as string);
    expect(await read(drivers.jsonStringArray([text]))).toEqual([text]);
    expect(await read(drivers.jsonObject({ [text]: text }))).toEqual({ [text]: text });
  });

  it('write plain values as before', () => {
    expect(drivers.jsonIntArray([1, 2]).value).toBe("'[1,2]'");
    expect(drivers.jsonStringArray(['a']).value).toBe(`'["a"]'`);
  });
});

describe('MySQL JSON helpers', () => {
  const textOf = (literal: { value: unknown }) => {
    const m = /^CAST\(CONVERT\(X'([0-9a-f]*)' USING utf8mb4\) AS JSON\)$/.exec(String(literal.value));
    expect(m).not.toBeNull();
    return JSON.parse(Buffer.from(m![1], 'hex').toString('utf8'));
  };
  it.each(TEXTS)('carry %j unchanged', (text) => {
    expect(textOf(drivers.mysqlJsonStringArray([text]))).toEqual([text]);
    expect(textOf(drivers.mysqlJsonObject({ [text]: text }))).toEqual({ [text]: text });
  });
  it('carry integers', () => expect(textOf(drivers.mysqlJsonIntArray([1, 2]))).toEqual([1, 2]));
});

describe('number arguments', () => {
  const calls: Record<string, (v: number) => unknown> = {
    pgIntArray: (v) => drivers.pgIntArray([1, v]),
    pgNumericArray: (v) => pgNumericArray([null, v === null ? (undefined as never) : v]),
    pgTimeAfter: (v) => drivers.pgTimeAfter(v, 'day'),
    pgDayAfter: (v) => drivers.pgDayAfter(v),
    sqliteTimeAfter: (v) => drivers.sqliteTimeAfter(v, 'days'),
    sqliteDayAfter: (v) => drivers.sqliteDayAfter(v),
    mysqlTimeAfter: (v) => drivers.mysqlTimeAfter(v, 'DAY'),
    mysqlDayAfter: (v) => drivers.mysqlDayAfter(v),
  };
  it.each(Object.entries(calls))('%s takes finite numbers only', (_name, call) => {
    for (const bad of ['1', '1 day', NaN, Infinity, null, undefined]) {
      expect(() => call(bad as number)).toThrow(/must be a finite number/);
    }
    expect(() => call(1.5)).not.toThrow();
  });
});
