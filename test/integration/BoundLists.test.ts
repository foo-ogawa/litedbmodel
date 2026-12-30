/**
 * A list column, read by the generated code: a list of the declared type is what `find` gives, and what is no list, or has
 * an element of another type, fails.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, DBModel, generateBehaviors, Middleware } from '../../src';
import { CONFIG, DIALECTS, type Dialect } from '../helpers/bound';
import { Lists, ListValues } from '../scp/list-repo';

type Name = 'texts' | 'ints' | 'numbers' | 'flags' | 'times';
/** The type of the column and its value in SQL, and what each method reads of it: a list, or the type a failure names. */
type Case = readonly [type: string, value: string, reads: Partial<Record<Name, readonly unknown[] | string>>];

const AT = '2026-01-02 03:04:05+00';
const NO_LIST = (got: string): Case[2] => ({ texts: got, ints: got, numbers: got, flags: got, times: got });
const JSON_LISTS = (type: string): Case[] => [
  [type, `'["a","1"]'`, { texts: ['a', '1'], ints: 'non-integer string', numbers: 'returned string', flags: 'type string', times: 'a string that is no time' }],
  [type, `'[1,2]'`, { texts: ['1', '2'], ints: [1, 2], numbers: [1, 2], times: 'type number' }],
  [type, `'[1.5,null]'`, { texts: 'returned null', ints: 'non-integer number', numbers: [1.5, null] }],
  [type, `'[true,null]'`, { texts: 'returned null', ints: 'type boolean', numbers: 'returned boolean', flags: [true, null] }],
  [type, `'["${AT}",null]'`, { ints: 'non-integer string', times: [AT, null] }],
  [type, `'[]'`, { texts: [], ints: [], numbers: [], flags: [], times: [] }],
];
const CASES: Record<Dialect, readonly Case[]> = {
  postgres: [
    ['TEXT[]', `'{a,"1"}'`, { texts: ['a', '1'], ints: 'non-integer string', numbers: 'returned string', flags: 'type string' }],
    ['TEXT[]', `'{a,NULL}'`, { texts: 'returned null' }],
    ['INT[]', `'{1,2}'`, { texts: ['1', '2'], ints: [1, 2], numbers: [1, 2], times: 'type number' }],
    ['INT[]', `'{1,NULL}'`, { ints: 'returned null', numbers: [1, null] }],
    ['NUMERIC[]', `'{1.5,NULL}'`, { ints: 'non-integer number', numbers: [1.5, null] }],
    ['BOOLEAN[]', `'{t,f,NULL}'`, { ints: 'type boolean', flags: [true, false, null] }],
    ['TIMESTAMPTZ[]', `'{"${AT}",NULL}'`, { times: [AT, null] }],
    ['list_kind[]', `'{new,"o ld"}'`, { texts: ['new', 'o ld'] }],
    ['list_kind[]', `'{}'`, { texts: [] }],
    ['JSONB', `'["a"]'`, { texts: ['a'] }],
    ['JSONB', `'{"a":1}'`, NO_LIST('got ')],
    ['TEXT', `'abc'`, NO_LIST('got string')],
    ['TEXT', `'5'`, NO_LIST('got string')],
    ['INT', '5', NO_LIST('got number')],
  ],
  mysql: [...JSON_LISTS('JSON'), ['JSON', `'{"a":1}'`, NO_LIST('got ')], ['VARCHAR(20)', `'abc'`, NO_LIST('got string')], ['VARCHAR(20)', `'5'`, NO_LIST('got string')], ['INT', '5', NO_LIST('got number')]],
  sqlite: [...JSON_LISTS('TEXT'), ['TEXT', `'{"a":1}'`, NO_LIST('got string')], ['TEXT', `'abc'`, NO_LIST('got string')], ['TEXT', `'5'`, NO_LIST('got string')], ['INTEGER', '5', NO_LIST('got number')]],
};
const MODEL: Record<Name, string> = { texts: 'Texts', ints: 'Ints', numbers: 'Numbers', flags: 'Flags', times: 'Times' };

// @verifies COL-8-1
describe.each(DIALECTS)('%s', (dialect) => {
  const own = Object.fromEntries((Object.keys(MODEL) as Name[]).flatMap((name) => ([name, `${name}Of`] as const).map((method) => [method, Lists[method]])));

  const ownValues = ListValues.timesOf;

  beforeAll(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    const root = resolve(__dirname, '../..');
    const out = resolve(root, 'conformance/.generated', `Lists-${dialect}`, 'bound.ts');
    mkdirSync(dirname(out), { recursive: true });
    const outOfValues = resolve(dirname(out), 'values.ts');
    for (const [behavior, file] of [['Lists', out], ['ListValues', outOfValues]] as const) {
      await generateBehaviors({ source: resolve(root, 'test/scp/list-repo.ts'), behavior, dialect, lang: 'typescript', out: file, leafImport: resolve(root, 'src/scp/leaf-transport.js'), runtimeImport: resolve(root, 'src/index.js') });
    }
    if (dialect === 'postgres') for (const s of ['DROP TABLE IF EXISTS list_rows', 'DROP TYPE IF EXISTS list_kind', "CREATE TYPE list_kind AS ENUM ('new', 'o ld')"]) await DBModel.execute(s);
    await import(out);
    await import(outOfValues);
    expect(ListValues.timesOf).not.toBe(ownValues);
  }, 120_000);
  afterAll(async () => {
    for (const s of ['DROP TABLE IF EXISTS list_rows', ...(dialect === 'postgres' ? ['DROP TYPE IF EXISTS list_kind'] : [])]) await DBModel.execute(s);
    await closeAllPools();
    Object.assign(Lists, own);
    ListValues.timesOf = ownValues;
  });

  it.each(CASES[dialect])('%s %s', async (type, value, reads) => {
    await closeAllPools(); // PostgreSQL keeps the plan of a statement, which is of the table before
    DBModel.setConfig(CONFIG[dialect]);
    for (const s of ['DROP TABLE IF EXISTS list_rows', `CREATE TABLE list_rows (v ${type})`, `INSERT INTO list_rows VALUES (${value})`]) await DBModel.execute(s);
    const read = async (method: Name | `${Name}Of`): Promise<unknown> => (await Middleware.run<Promise<{ v?: unknown }[]>>(() => Lists[method]() as Promise<{ v?: unknown }[]>))[0].v;
    const all = async (): Promise<void> => {
      for (const [name, want] of Object.entries(reads) as [Name, readonly unknown[] | string][]) {
        if (typeof want !== 'string') {
          // A time is the text `find` gives, whether the method returns the model or its column.
          if (name === 'times') {
            const [found, value, alone] = [await read('times'), await read('timesOf'), (await Middleware.run(() => ListValues.timesOf()))[0].v];
            expect([value, alone]).toEqual([found, found]);
          }
          for (const method of [name, `${name}Of`] as const) {
            const given = await read(method);
            expect(name === 'times' ? (given as (string | null)[]).map((t) => t && Date.parse(t)) : given, method).toEqual(name === 'times' ? want.map((t) => t && Date.parse(t as string)) : want);
          }
          continue;
        }
        const failed = (method: Name | `${Name}Of`): Promise<string> => read(method).then((v) => `read ${JSON.stringify(v)}`, (e: Error) => e.message);
        const message = await failed(name);
        if (want.startsWith('got ')) {
          expect(message, name).toContain(`${MODEL[name]}: v: expected list, ${want}`);
          expect(await failed(`${name}Of`)).toBe(message);
        } else {
          expect(message, name).toMatch(new RegExp(`'v'.*${want}|: v.*${want.replace(/returned |type /, 'got ')}`));
          expect(await failed(`${name}Of`), name).toMatch(/'v'|: v/);
        }
        expect(message).not.toContain('abc');
      }
    };
    await all();
    // With a middleware a row is read by the names of its columns.
    const off = DBModel.use(DBModel.createMiddleware({ execute: (next, sql, params) => next(sql, params) }));
    try {
      await all();
    } finally {
      off();
    }
  });
});
