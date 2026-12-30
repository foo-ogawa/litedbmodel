/**
 * Every kind of value, given to a column of every family, for everything that can be done with it: what the table
 * (`src/value-types.ts`) has is sent, and anything else fails with nothing sent. The rows below say it once more, by hand:
 * they are what the table is checked against, and not made from it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, dbIn, dbTrue, type ColumnsOf, Middleware, model, parentRef, sql } from '../../src';

@model('every_family')
class EveryModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() text?: string;
  @column.uuid() uuid?: string;
  @column.bigint() bigint?: bigint;
  @column.float() float?: number;
  @column.decimal() decimal?: string;
  @column.boolean() boolean?: boolean;
  @column.datetime() datetime?: string;
  @column.date() date?: string;
  @column.json<unknown>() json?: unknown;
  @column.passthrough() passthrough?: unknown;
  @column.stringArray() stringArray?: string[];
}
const Every = EveryModel as typeof EveryModel & ColumnsOf<EveryModel>;
type Family = Exclude<keyof EveryModel & string, keyof DBModel | 'id'>;

const VALUES = {
  text: 'a', numeral: '1.5', bigint: 1n, whole: 1, fraction: 1.5, past: 2 ** 53, nan: NaN, infinite: Infinity, boolean: true,
  date: new Date(0), noDate: new Date(NaN), bytes: new Uint8Array([1]), object: { a: 1 }, list: [['a']], fn: () => 1, symbol: Symbol('a'),
} as const satisfies Record<string, unknown>;
type Kind = keyof typeof VALUES;

/** By family, the values that are taken on SQLite. */
const TAKEN: Readonly<Record<Family, readonly Kind[]>> = {
  text: ['text', 'numeral'],
  uuid: ['text', 'numeral'],
  bigint: ['bigint', 'whole'],
  float: ['whole', 'fraction', 'past', 'infinite'],
  decimal: ['numeral', 'bigint'],
  boolean: ['boolean'],
  datetime: ['text', 'numeral', 'date'],
  date: ['text', 'numeral'],
  json: ['text', 'numeral', 'whole', 'fraction', 'past', 'boolean', 'object', 'list'],
  passthrough: ['text', 'numeral', 'bytes'],
  stringArray: [],
};
/** By family, what a value of it can be compared by; each is written. */
const COMPARED: Readonly<Record<Family, readonly string[]>> = {
  text: ['=', 'list', 'tuple', 'range', 'like'],
  uuid: ['=', 'list', 'tuple', 'range'],
  bigint: ['=', 'list', 'tuple', 'range'],
  float: ['=', 'list', 'tuple', 'range'],
  decimal: ['=', 'list', 'tuple', 'range'],
  boolean: ['=', 'list', 'tuple'],
  datetime: ['=', 'list', 'tuple', 'range'],
  date: ['=', 'list', 'tuple', 'range'],
  json: [],
  passthrough: ['=', 'list', 'tuple', 'range'],
  stringArray: [],
};
const FAMILIES = Object.keys(TAKEN) as Family[];

let sent: string[] = [];
let off: () => void;
beforeEach(() => {
  sent = [];
  DBModel.setConfig({ driver: 'sqlite', database: ':memory:' });
  const control = /^(BEGIN|COMMIT|ROLLBACK)\b/;
  off = DBModel.use(DBModel.createMiddleware({
    execute: async (next, text, params) => {
      if (control.test(text)) return next(text, params);
      sent.push(text);
      return { rows: [], rowCount: 0 };
    },
  }));
});
afterEach(async () => {
  off();
  await closeAllPools();
});

/** The failure names one of `columns`. */
const named = (...columns: string[]): RegExp => new RegExp(`'(${columns.join('|')})'`);

/** Is `use` sent (`true`), or does it fail with the name of the column and nothing sent (`false`)? */
async function isSent(columns: RegExp, use: () => Promise<unknown>): Promise<boolean> {
  sent = [];
  try {
    await Middleware.run(async () => use());
    return sent.length > 0;
  } catch (e) {
    expect(sent).toEqual([]);
    expect(e).toBeInstanceOf(TypeError);
    expect((e as Error).message).toMatch(columns);
    return false;
  }
}

/** Every way to do each thing with a value. */
const WRITES = {
  create: (c: any, v: any) => DBModel.transaction(() => Every.create([[c, v]])),
  createMany: (c: any, v: any) => DBModel.transaction(() => Every.createMany([[[c, v]], [[c, v]]])),
  update: (c: any, v: any) => DBModel.transaction(() => Every.update([[Every.id, 1n]], [[c, v]])),
  updateMany: (c: any, v: any) => DBModel.transaction(() => Every.updateMany([[[Every.id, 1n], [c, v]]], { keyColumns: Every.id })),
} as const;
const COMPARISONS: Readonly<Record<string, Readonly<Record<string, (c: any, v: any) => Promise<unknown>>>>> = {
  '=': {
    'a tuple': (c, v) => Every.find([[c, v]]),
    'a text': (c, v) => Every.find([[`${c} = ?`, v]] as never),
    'a sql': (c, v) => Every.find([sql`${c} = ${v}`] as never),
    'a subquery': (c, v) => Every.find([Every.exists([[c, v]] as never)] as never),
    'an update': (c, v) => DBModel.transaction(() => Every.update([[c, v]], [[Every.text, 'x']])),
    'a delete': (c, v) => DBModel.transaction(() => Every.delete([[c, v]])),
  },
  list: {
    'a tuple': (c, v) => Every.find([[c, [v, v]]]),
    'dbIn()': (c, v) => Every.find([[c, dbIn([v, v])]]),
    'a text': (c, v) => Every.find([[`${c} IN (?)`, [v, v]]] as never),
  },
  tuple: { 'a tuple': (c, v) => Every.find([[[Every.id, c], [[1n, v]]]] as never) },
  range: {
    'a text': (c, v) => Every.find([[`${c} > ?`, v]] as never),
    BETWEEN: (c, v) => Every.find([sql`${c} BETWEEN ${v} AND ${v}`] as never),
    'the value first': (c, v) => Every.find([[`? < ${c}`, v]] as never),
  },
  like: { 'a text': (c, v) => Every.find([[`${c} LIKE ?`, v]] as never) },
};

// @verifies COL-4-02
describe.each(FAMILIES)('a column declared @column.%s()', (family) => {
  const col = (Every as unknown as Record<string, unknown>)[family];

  it.each(Object.keys(WRITES) as (keyof typeof WRITES)[])('is written the values of its type and no other by %s', async (way) => {
    const taken: Kind[] = [];
    for (const kind of Object.keys(VALUES) as Kind[]) if (await isSent(named(family), () => WRITES[way](col, VALUES[kind]))) taken.push(kind);
    expect(taken).toEqual((Object.keys(VALUES) as Kind[]).filter((k) => TAKEN[family].includes(k)));
  });

  it.each(Object.entries(COMPARISONS).flatMap(([use, ways]) => Object.keys(ways).map((way) => [use, way] as const)))('is compared with the values of its type and no other: %s, %s', async (use, way) => {
    const taken: Kind[] = [];
    // A list where one value is, is a list of them: its elements are not of the other rows.
    const kinds = (Object.keys(VALUES) as Kind[]).filter((k) => k !== 'list');
    for (const kind of kinds) if (await isSent(named(family), () => COMPARISONS[use][way](col, VALUES[kind]))) taken.push(kind);
    expect(taken).toEqual(COMPARED[family].includes(use) ? kinds.filter((k) => TAKEN[family].includes(k)) : []);
  });
});

// @verifies COL-4-02
describe('two columns', () => {
  it.each(FAMILIES.flatMap((a) => FAMILIES.map((b) => [a, b] as const)))('%s and %s are compared when they are declared alike and can be a key', async (a, b) => {
    const [x, y] = [a, b].map((f) => (Every as unknown as Record<string, any>)[f]);
    const alike = a === b && COMPARED[a].includes('=');
    expect(await isSent(named(a, b), () => Every.find([Every.inSubquery([x, y], [])] as never))).toBe(alike);
    expect(await isSent(named(a, b), () => Every.find([Every.exists([[y, parentRef(x)]] as never)] as never))).toBe(alike);
  });
});

// @verifies COL-4-02
it('takes each element of a list by itself, and a list of texts as the value of a column of lists', async () => {
  expect(await isSent(named('decimal'), () => Every.find([[Every.decimal, ['7', 1.5] as never]]))).toBe(false);
  expect(await isSent(named('text'), () => Every.find([[Every.text, dbTrue()] as never]))).toBe(false);
  expect(await isSent(named('boolean'), () => Every.find([[Every.boolean, dbTrue()]]))).toBe(true);
  expect(await isSent(named('stringArray'), () => WRITES.create(Every.stringArray, ['a', 'b']))).toBe(true);
  expect(await isSent(named('stringArray'), () => WRITES.create(Every.stringArray, ['a', 1]))).toBe(false);
});

// @verifies COL-4-02, FR-024-07
it('leaves a value that is compared with no one column to the caller', async () => {
  expect(await isSent(named('text'), () => Every.find([['LOWER(text) = ?', 1]] as never))).toBe(true);
  expect(await isSent(named('text'), () => Every.find([['COUNT(*) > ?', 1]] as never))).toBe(true);
});

// @verifies COL-4-02, FR-024-07
it.each(['bigint + id = ?', 'id - bigint IN (?)', 'bigint = ? + 1', '? = bigint * 2', 'decimal || text = ?', 'LENGTH(text) = ?', '? IN (bigint, id)'])('leaves a value of %s, which is compared with no column, to the caller', async (condition) => {
  expect(await isSent(named('bigint', 'text', 'decimal'), () => Every.find([[condition, 'a']] as never))).toBe(true);
});

// @verifies COL-4-02
it.each(['bigint = ?', '(bigint = ?)', 'NOT bigint = ?', 'every_family.bigint = ?', '`bigint` = ?', 'id = 1 AND bigint IN (?)', '? = bigint', 'id > 0 OR ? <= bigint'])('checks the value of %s', async (condition) => {
  expect(await isSent(named('bigint'), () => Every.find([[condition, 'a']] as never))).toBe(false);
});

// A name without a table is, in a subquery, a column of what the subquery reads; one after a `::` is a type.
// @verifies COL-4-02, FR-024-07
it.each([
  'id IN (SELECT user_id FROM orders WHERE text = ?)', 'EXISTS (SELECT 1 FROM orders o WHERE o.user_id = every_family.id AND (bigint = ? OR o.n = 1))', "decimal = ')' AND id IN ( select 1 FROM orders WHERE bigint = ?)",
  'id IN (WITH o AS (SELECT 1) SELECT 1 FROM o WHERE bigint IN (?))', '(SELECT 1 FROM orders WHERE ? = bigint) = 1',
  'id::text = ?', 'id::bigint = ?', 'id::date = ?', 'id :: text = ?', 'bigint = ?::bigint', 'bigint = ? ::bigint', 'bigint IN (?::bigint)', '?::bigint = bigint', '? = id::text', "? = date '2026-01-02'",
])('leaves the value of %s to the caller', async (condition) => {
  expect(await isSent(named('bigint', 'text', 'decimal', 'date'), () => Every.find([[condition, true]] as never))).toBe(true);
});

// @verifies COL-4-02
it.each(['id IN (SELECT user_id FROM orders WHERE every_family.bigint = ?)', 'id IN (SELECT user_id FROM orders) AND bigint = ?', "text = '(select' AND bigint = ?", 'bigint = ? AND id IN (SELECT user_id FROM orders)', 'id::text = text AND bigint = ?'])('checks the value of %s', async (condition) => {
  expect(await isSent(named('bigint'), () => Every.find([[condition, 'a']] as never))).toBe(false);
});

// @verifies COL-4-02
it('checks each value of a list, but one that is cast', async () => {
  const sent = (condition: string, values: unknown[]): Promise<boolean> => isSent(named('bigint'), () => Every.find([[condition, values]] as never));
  expect(await sent('bigint IN (?, ?)', [1, 'a'])).toBe(false);
  expect(await sent('bigint IN (?, ?::bigint)', [1, 'a'])).toBe(true);
  expect(await sent('bigint BETWEEN ? AND ?', [1, 'a'])).toBe(false);
  expect(await sent('bigint BETWEEN ? AND ?::bigint', [1, 'a'])).toBe(true);
});
