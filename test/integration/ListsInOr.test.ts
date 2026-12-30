/**
 * A list beside another condition of an OR finds the rows its values find one by one, in a read and in a write. On MySQL `DBModel`
 * sends a parameter for each of its values, by which the rows are found by an index and only they are locked, and so does the
 * generated code.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, Middleware, closeAllPools, column, model, parentRef, type ColumnsOf } from '../../src';
import { boundAndDirect, CONFIG, DIALECTS } from '../helpers/bound';
import { OrListsRepo } from './authored/or-lists-repo';

const LONG = 'z'.repeat(600);
const TEXTS = ['a', 'A', 'a ', 'á', '', 'null', '7', 'ß', LONG, `${LONG}y`, null];
const DAYS = ['2026-06-01', '2026-06-02', null];

afterAll(() => closeAllPools());

// @verifies SQL-2, COND-3, COND-10-1
describe.each(DIALECTS)('a list in an OR (%s)', (dialect) => {
  const Base = DBModel.createDBBase(CONFIG[dialect]);
  @model('or_lists')
  class RowModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() code?: string | null;
    @column.text() plain?: string | null;
    @column.bigint() n?: bigint | null;
    @column.date() day?: string | null;
    @column.datetime() at?: string | null;
    @column.text() seen?: string;
  }
  const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;
  const LISTS: [string, { readonly col: () => (typeof Row)['code']; readonly lists: unknown[][] }][] = [
    ['code', { col: () => Row.code, lists: [['a'], ['A', 'á'], ['', 'null'], [LONG], [`${LONG}y`, 'a'], ['none'], ['7'], ['a', null], []] }],
    ['plain', { col: () => Row.plain, lists: [['a', '7'], ['none']] }],
    ['n', { col: () => Row.n as never, lists: [[1n, 3n], [99n], [2n, null]] }],
    ['day', { col: () => Row.day as never, lists: [['2026-06-01'], ['2026-06-02', '2026-06-01'], [null]] }],
    ['at', { col: () => Row.at as never, lists: [[new Date(2026, 5, 1, 12)], [new Date(2026, 5, 1, 12), new Date(2026, 5, 2)]] }],
  ];
  const types = dialect === 'postgres' ? ['TEXT', 'TIMESTAMP'] : ['TEXT', 'TEXT'];
  const request = <T>(f: () => Promise<T>): Promise<T> => Middleware.run(f);
  const ids = async (condition: unknown[]): Promise<bigint[]> => (await Row.find(condition as never, { order: Row.id.asc() })).map((row) => row.id!);

  beforeAll(() => request(async () => {
    await Base.execute('DROP TABLE IF EXISTS or_lists');
    await Base.execute(`CREATE TABLE or_lists (id BIGINT PRIMARY KEY, code ${'TEXT'}, plain ${types[0]}, n BIGINT, day DATE, at ${types[1]}, seen VARCHAR(9))`);
  }));
  beforeEach(() => request(async () => {
    await Base.transaction(async () => {
      await Base.execute('DELETE FROM or_lists');
      await Row.createMany(TEXTS.map((code, i) => [
        [Row.id, BigInt(i)], [Row.code, code], [Row.plain, code !== null && code.length < 9 && /^[ -~]*$/.test(code) ? code : null], [Row.n, i % 5 === 4 ? null : BigInt(i % 5)],
        [Row.day, DAYS[i % 3]], [Row.at, i % 4 === 3 ? null : new Date(2026, 5, 1 + (i % 2), i % 2 === 0 ? 12 : 0)], [Row.seen, 'no'],
      ]) as never);
    });
  }));
  afterAll(() => request(() => Base.execute('DROP TABLE IF EXISTS or_lists')));

  it.each(LISTS)('finds, updates and deletes by one of %s', async (_name, { col, lists }) => {
    for (const list of lists) {
      await request(async () => {
        const all = await ids([]);
        const column = col();
        const known = new Set((await Row.find(column.isNotNull() as never)).map((row) => row.id));
        const one = new Set<bigint>();
        for (const v of list) if (v !== null) for (const id of await ids([[`${column} = ?`, typeof v === 'number' ? String(v) : v]])) one.add(id);
        const none = (id: bigint): boolean => list.length > 0 && !list.includes(null) && known.has(id) && !one.has(id);
        const what = JSON.stringify(list, (_k, v) => (typeof v === 'bigint' ? Number(v) : typeof v === 'string' ? v.slice(0, 9) : v));
        const either = [Row.or([[column, list]] as never, [[Row.id, 2n]])];
        const other = [Row.or([[Row.id, 2n]], [[`${column} NOT IN (?)`, list]] as never)];
        const want = all.filter((id) => one.has(id) || id === 2n);
        expect(await ids(either), what).toEqual(want);
        expect(await ids(other), `NOT ${what}`).toEqual(all.filter((id) => none(id) || id === 2n));
        await Base.transaction(() => Row.update(either as never, [[Row.seen, 'yes']]));
        expect(await ids([[Row.seen, 'yes']]), `update ${what}`).toEqual(want);
        await Base.transaction(() => Row.update([[Row.seen, 'yes']], [[Row.seen, 'no']]));
        await Base.transaction(async () => {
          await Row.delete(either as never);
          expect(await ids([]), `delete ${what}`).toEqual(all.filter((id) => !want.includes(id)));
          throw new Error('undone');
        }).catch((error: Error) => { if (error.message !== 'undone') throw error; });
      });
    }
  });

  it('finds the rows of a query, and of another table', () => request(async () => {
    const either = [Row.or([[Row.code, ['a']]], [[Row.id, 5n]])] as never;
    const order = { order: 'id' };
    const want = await ids(either);
    @model('or_lists_none')
    class NoneModel extends Base {
      @column.bigint({ primaryKey: true }) id?: bigint;
      @column.text() code?: string | null;
    }
    const None = NoneModel as typeof NoneModel & ColumnsOf<NoneModel>;
    const other = [None.or([[None.code, ['a']]], [[None.id, 5n]])] as never;
    expect((await None.withQuery({ sql: 'SELECT * FROM or_lists', params: [] }).find(other, order)).map((row) => row.id)).toEqual(want);
    expect((await None.find(other, { ...order, tableName: 'or_lists' })).map((row) => row.id)).toEqual(want);
    expect((await None.find(other, { ...order, cte: { name: 'or_lists_none', sql: 'SELECT * FROM or_lists', params: [] } })).map((row) => row.id)).toEqual(want);
  }));

  it('sends one parameter for the list', () => request(async () => {
    await Base.execute('DROP TABLE IF EXISTS or_others');
    await Base.execute('CREATE TABLE or_others AS SELECT id, code FROM or_lists');
    @model('or_others')
    class OtherModel extends Base {
      @column.bigint({ primaryKey: true }) id?: bigint;
      @column.text() code?: string | null;
    }
    const Other = OtherModel as typeof OtherModel & ColumnsOf<OtherModel>;
    const sent: [string, unknown[]][] = [];
    const off = Base.use(Base.createMiddleware({ execute: (next, sql, params) => (sent.push([sql, params ?? []]), next(sql, params)) }));
    const list = ['a', 'b', 'c'];
    await ids([Row.or([[Row.code, list]], [[Row.id, 2n]])]);
    await ids([Row.or([[Row.id, 2n]], [Row.or([[Row.n, 1n]], [['code NOT IN (?)', list]] as never)] as never)]);
    await ids([Row.or([[[Row.code, Row.n], [['a', 1n], ['b', 2n]]]] as never, [[Row.id, 2n]])]);
    await ids([[Row.code, list]]);
    // MySQL reads the list of a subquery that is read for each row again for each, too.
    const has = Row.exists([[Other.id, parentRef(Row.id)], [Other.code, list]]);
    await ids([Row.or([has], [[Row.id, 2n]])] as never);
    expect(await ids([has] as never)).toEqual(await ids([[Row.code, list]]));
    off();
    await Base.execute('DROP TABLE or_others');
    expect(sent.map(([, params]) => params.length)).toEqual(dialect === 'postgres' ? [2, 3, 3, 1, 2, 1, 1] : [2, 3, 2, 1, 2, 1, 1]);

  }));

  it('finds the rows of key tuples', () => request(async () => {
    const tuples = [['a', 0n], ['á', 3n], ['none', 1n], [LONG, null]];
    const want = await ids([[[Row.code, Row.n], tuples]]);
    expect(want.length).toBeGreaterThan(0);
    const either = [Row.or([[[Row.code, Row.n], tuples]] as never, [[Row.id, 10n]])] as never;
    expect(await ids(either)).toEqual([...want, 10n]);
  }));
});

// @verifies SQL-2, COND-3, COL-3

// @verifies FR-002-13, FR-002-14
describe.each(DIALECTS)('a list of a condition written as text (%s)', (dialect) => {
  const Base = DBModel.createDBBase(CONFIG[dialect]);
  @model('or_texts')
  class TextModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() code?: string;
    @column.decimal() price?: string;
  }
  const Text = TextModel as typeof TextModel & ColumnsOf<TextModel>;
  beforeAll(() => Middleware.run(async () => {
    await Base.execute('DROP TABLE IF EXISTS or_texts');
    await Base.execute(`CREATE TABLE or_texts (id BIGINT PRIMARY KEY, code VARCHAR(40), price ${dialect === 'sqlite' ? 'TEXT' : 'DECIMAL(40,2)'})`);
    await Base.execute("INSERT INTO or_texts VALUES (1, 'a', '1.25'), (2, 'b', '12345678901234567.25'), (3, 'c', '12345678901234567.5'), (4, 'd', '0')");
  }));
  afterAll(() => Middleware.run(() => Base.execute('DROP TABLE IF EXISTS or_texts')));

  // The number of the parameters of a list of three values: one, unless more is written after the list or around it; on MySQL three.
  const one = 1;
  it.each<[string, number, unknown[]]>([
    ['code IN (?)', one, [1n, 2n]], ['id > 1 AND code IN (?)', one, [2n]], ["code <> ' or ' AND code IN (?)", one, [1n, 2n]], ['id = 4 OR code IN (?)', one, [1n, 2n, 4n]],
    ['code IN (?) AND id > 1', 3, [2n]], ['(code IN (?))', 3, [1n, 2n]], ['code IN (?) OR id = 4', 3, [1n, 2n, 4n]],
  ])('%s', (text, count, rows) => Middleware.run(async () => {
    let sent: readonly unknown[] = [];
    const off = Base.use(Base.createMiddleware({ execute: (next, sql, params) => ((sent = params ?? []), next(sql, params)) }));
    const found = await Text.find([[text, ['a', 'b', 'none']]] as never, { order: 'id' }).finally(off);
    expect([found.map((row) => row.id), sent.length]).toEqual([rows, count]);
  }));

});

// @verifies SQL-2, FR-002-13

// The generated code does not know the values when its statement is written: what stands for each is written at the call, and a
// number no column holds is none of its values.
// @verifies SQL-2, COL-3, COND-3, COND-10

// @verifies SQL-2, COND-3, GEN-4-01
describe.each(DIALECTS)('a list in an OR of generated code (%s)', (dialect) => {
  const time = new Date(2026, 5, 1, 12);
  const { methods, seed } = boundAndDirect({
    source: 'test/integration/authored/or-lists-repo.ts',
    behavior: 'OrListsRepo',
    target: OrListsRepo,
    tables: ['ol_rows', 'ol_others'],
    schema: (of) => [
      'DROP TABLE IF EXISTS ol_rows',
      `CREATE TABLE ol_rows (id BIGINT PRIMARY KEY, code ${'TEXT'}, n BIGINT, price ${of === 'sqlite' ? 'TEXT' : 'DECIMAL(40,10)'}, at ${of === 'postgres' ? 'TIMESTAMPTZ' : 'TEXT'})`,
      `INSERT INTO ol_rows VALUES (1, 'a', 1, '1.5', NULL), (2, 'b', 2, '12345678901234567.25', ${`'${time.toISOString()}'`}), (3, NULL, 3, NULL, NULL), (4, 'c', NULL, '12345678901234567.5', NULL)`,
      'DROP TABLE IF EXISTS ol_others',
      'CREATE TABLE ol_others AS SELECT id, code, price FROM ol_rows',
    ],
    calls: {
      eitherHas: [[['a', 'x'], ['12345678901234567.5'], 3n], [[], [], 3n]],
      either: [[['a', 'x'], 3n], [[], 3n]], eitherNot: [[['a'], 1n], [[], 1n]], eitherNumber: [[[1n, 2n], 4n]], eitherPrice: [[['1.5', '12345678901234567.5'], 3n], [[], 3n]], eitherTime: [[[time], 1n]], byTime: [[[time]]], byPrice: [[['1.5', '12345678901234567.5']]],
      renameEither: [[['a', 'c'], 3n]], removeEither: [[['a'], [time]]],
    },
  }, dialect);

  it('gives the rows of each side', () => Middleware.run(async () => {
    await seed();
    const ids = async (rows: Promise<unknown>): Promise<unknown[]> => ((await rows) as { id: unknown }[]).map((row) => row.id);
    expect(await ids(methods.either(['a', 'x'], 3n))).toEqual([1n, 3n]);
    expect(await ids(methods.eitherNot(['a'], 1n))).toEqual([1n, 2n, 4n]);
    expect(await ids(methods.eitherTime([time], 1n))).toEqual([1n, 2n]);
    // A list that no other condition stands beside finds the same, whatever way its times are written.
    for (const text of [time.toISOString(), '2026-06-01T12:00:00', '2026-06-01 12:00:00', '2026-06-01']) {
      const alone = await ids(methods.byTime([text]).catch((error: Error) => [{ id: error.name }]));
      expect(await ids(methods.eitherTime([text], 99n).catch((error: Error) => [{ id: error.name }])), text).toEqual(alone);
    }
    if (dialect !== 'sqlite') expect(await ids(methods.eitherPrice(['1.5', '12345678901234567.5'], 3n))).toEqual([1n, 3n, 4n]);
    for (const text of ['none', '1abc']) for (const found of [methods.eitherPrice([text], 99n), methods.byPrice([text])]) await expect(found).rejects.toThrow(/a text that writes (a|no) number|invalid input syntax for type numeric/);
  }));
});
