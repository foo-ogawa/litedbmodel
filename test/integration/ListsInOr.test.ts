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
import { inListPredicate, listFormatter } from '../../src/scp/makesql/json-array';
import { laidOut, LIST_MARK, LIST_START } from '../../src/scp/makesql/value-lists';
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
  const types = dialect === 'mysql' ? ['VARCHAR(20) CHARACTER SET ascii', 'DATETIME(6)'] : dialect === 'postgres' ? ['TEXT', 'TIMESTAMP'] : ['TEXT', 'TEXT'];
  const request = <T>(f: () => Promise<T>): Promise<T> => Middleware.run(f);
  const ids = async (condition: unknown[]): Promise<bigint[]> => (await Row.find(condition as never, { order: Row.id.asc() })).map((row) => row.id!);

  beforeAll(() => request(async () => {
    await Base.execute('DROP TABLE IF EXISTS or_lists');
    await Base.execute(`CREATE TABLE or_lists (id BIGINT PRIMARY KEY, code ${dialect === 'mysql' ? 'VARCHAR(700)' : 'TEXT'}, plain ${types[0]}, n BIGINT, day DATE, at ${types[1]}, seen VARCHAR(9))`);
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

  it('sends a parameter for each value on MySQL, and one for the list elsewhere', () => request(async () => {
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
    expect(sent.map(([, params]) => params.length)).toEqual(dialect === 'mysql' ? [4, 5, 5, 3, 4, 3, 3] : dialect === 'postgres' ? [2, 3, 3, 1, 2, 1, 1] : [2, 3, 2, 1, 2, 1, 1]);
    if (dialect === 'mysql') expect(sent[0][0]).toContain('code IN (?, ?, ?)');
  }));

  if (dialect === 'mysql') it('finds the rows of an unsigned column, whatever stands in the list beside them', () => request(async () => {
    await Base.execute('DROP TABLE IF EXISTS or_unsigned');
    await Base.execute('CREATE TABLE or_unsigned (id BIGINT PRIMARY KEY, n BIGINT UNSIGNED)');
    await Base.execute("INSERT INTO or_unsigned VALUES (1, 12345678901234567890), (2, 18446744073709551615), (3, 5), (4, 12345678901234567891)");
    @model('or_unsigned')
    class UnsignedModel extends Base {
      @column.bigint({ primaryKey: true }) id?: bigint;
      @column.bigint() n?: bigint;
    }
    const Unsigned = UnsignedModel as typeof UnsignedModel & ColumnsOf<UnsignedModel>;
    const found = async (condition: unknown[]): Promise<unknown[]> => (await Unsigned.find(condition as never, { order: 'id', select: 'id' })).map((row) => row.id);
    for (const beside of ['1234567890'.repeat(4), '-1', '1.5', 'none', '18446744073709551616', null]) {
      const list = [beside, 12345678901234567890n, 5n];
      for (const condition of [[Unsigned.or([[Unsigned.n, list]] as never, [[Unsigned.id, 2n]])], [['id = ? OR n IN (?)', [2n, list]]]]) expect(await found(condition), String(beside)).toEqual([1n, 2n, 3n]);
      expect(await found([['id <> ? AND n NOT IN (?)', [2n, list]]]), `NOT ${beside}`).toEqual(beside === null ? [] : [4n]);
      expect(await found([Unsigned.or([[[Unsigned.id, Unsigned.n], [[1n, 12345678901234567890n], [3n, beside]]]] as never, [[Unsigned.id, 2n]])]), `tuples ${beside}`).toEqual([1n, 2n]);
    }
    // A fraction is no integer's.
    for (const n of [5.4, '5.4', '1e-31']) expect(await found([[[Unsigned.id, Unsigned.n], [[3n, n], [1n, 12345678901234567890n]]]])).toEqual([1n]);
    await Base.execute('DROP TABLE or_unsigned');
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
describe('a list of texts of numbers in an OR (mysql)', () => {
  const Base = DBModel.createDBBase(CONFIG.mysql);
  @model('or_numbers')
  class NumberModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() a_text?: string | null;
    @column.decimal() a_decimal?: string | null;
  }
  const Num = NumberModel as typeof NumberModel & ColumnsOf<NumberModel>;
  const VALUES = ['0', '1', '1.5', '7', '-3', '9007199254740992', '9007199254740993', '1234567890123456', null];
  const LISTS = [['9007199254740993'], ['1.5', '9007199254740993'], ['1234567890123456', null], ['7', '1.50'], ['-3', '0'], ['12345678901234567890']];
  const request = <T>(f: () => Promise<T>): Promise<T> => Middleware.run(f);
  afterAll(() => request(() => Base.execute('DROP TABLE IF EXISTS or_numbers')));

  it.each(['BIGINT', 'DECIMAL(40,10)', 'DOUBLE', 'VARCHAR(40)', 'VARCHAR(40) CHARACTER SET ascii'])('finds and writes the rows of a column of %s, declared as any', (type) => request(async () => {
    await Base.execute('DROP TABLE IF EXISTS or_numbers');
    await Base.execute(`CREATE TABLE or_numbers (id BIGINT PRIMARY KEY, a_text ${type}, a_decimal ${type}, not_declared ${type}, seen INT)`);
    const held = type.startsWith('BIGINT') ? VALUES.map((v) => (v === '1.5' ? '15' : v)) : VALUES;
    for (const [i, v] of held.entries()) await Base.execute('INSERT INTO or_numbers VALUES (?, ?, ?, ?, 0)', [i, v, v, v]);
    const all = held.map((_, i) => BigInt(i));
    const ids = async (sql: string): Promise<unknown[]> => (await Base.execute(`SELECT id FROM or_numbers WHERE ${sql} ORDER BY id`)).rows.map((row) => row.id);
    for (const name of ['a_text', 'a_decimal', 'not_declared']) {
      for (const list of LISTS) {
        const one = new Set(await ids(list.map((v) => (v === null ? 'FALSE' : `${name} = '${v}'`)).join(' OR ')));
        const what = `${name} ${JSON.stringify(list)}`;
        const either = [Num.or([[`${name} IN (?)`, list]] as never, [[Num.id, 2n]])] as never;
        const want = all.filter((id) => one.has(id) || id === 2n);
        expect((await Num.find(either, { order: 'id', select: 'id' })).map((row) => row.id), what).toEqual(want);
        for (const text of [`(${name} IN (?) OR id = 2)`, `(id = 2 OR ${name} IN (?))`, `id = 2 OR ${name} IN (?)`, `${name} IN (?) OR id = 2`]) {
          expect((await Num.find([[text, list]] as never, { order: 'id', select: 'id' })).map((row) => row.id), `${text} ${JSON.stringify(list)}`).toEqual(want);
        }
        // A `NOT` before the column is of the whole comparison.
        for (const [text, other] of [[`NOT ${name} IN (?)`, `${name} NOT IN (?)`], [`id > 0 AND NOT ${name} IN (?)`, `id > 0 AND ${name} NOT IN (?)`], [`NOT ${name} NOT IN (?)`, `${name} IN (?)`]]) {
          const rows = async (condition: string): Promise<unknown[]> => (await Num.find([[condition, list]] as never, { order: 'id', select: 'id' })).map((row) => row.id);
          expect(await rows(text), `${text} ${JSON.stringify(list)}`).toEqual(await rows(other));
        }
        const none = [Num.or([[`${name} NOT IN (?)`, list]] as never, [[Num.id, 2n]])] as never;
        expect((await Num.find(none, { order: 'id', select: 'id' })).map((row) => row.id), `NOT ${what}`).toEqual(all.filter((id) => id === 2n || (!list.includes(null) && held[Number(id)] !== null && !one.has(id))));
        await Base.transaction(async () => {
          await Num.delete(either);
          expect(await ids('TRUE'), `delete ${what}`).toEqual(all.filter((id) => !want.includes(id)));
          throw new Error('undone');
        }).catch((error: Error) => { if (error.message !== 'undone') throw error; });
      }
    }
    // Of a few rows MySQL may choose to look at the list for each.
    await Base.execute(`INSERT INTO or_numbers (id) VALUES ${Array.from({ length: 300 }, (_, n) => `(${n + 100})`).join(', ')}`);
    await Base.execute('ANALYZE TABLE or_numbers');
    for (const name of ['a_text', 'a_decimal', 'not_declared']) {
      const sent: [string, unknown[]][] = [];
      const off = Base.use(Base.createMiddleware({ execute: (next, sql, params) => (sent.push([sql, params ?? []]), next(sql, params)) }));
      await Num.find([Num.or([[`${name} IN (?)`, LISTS[0]]] as never, [['seen = ?', 9]])] as never);
      off();
      const { rows } = await Base.execute(`EXPLAIN ${sent[0][0]}`, sent[0][1] as never);
      expect(rows.map((row) => String(row.select_type)).filter((of) => of.startsWith('DEPENDENT')), sent[0][0]).toEqual([]);
    }
  }));
});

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
  const one = dialect === 'mysql' ? 3 : 1;
  it.each<[string, number, unknown[]]>([
    ['code IN (?)', one, [1n, 2n]], ['id > 1 AND code IN (?)', one, [2n]], ["code <> ' or ' AND code IN (?)", one, [1n, 2n]], ['id = 4 OR code IN (?)', one, [1n, 2n, 4n]],
    ['code IN (?) AND id > 1', 3, [2n]], ['(code IN (?))', 3, [1n, 2n]], ['code IN (?) OR id = 4', 3, [1n, 2n, 4n]],
  ])('%s', (text, count, rows) => Middleware.run(async () => {
    let sent: readonly unknown[] = [];
    const off = Base.use(Base.createMiddleware({ execute: (next, sql, params) => ((sent = params ?? []), next(sql, params)) }));
    const found = await Text.find([[text, ['a', 'b', 'none']]] as never, { order: 'id' }).finally(off);
    expect([found.map((row) => row.id), sent.length]).toEqual([rows, count]);
  }));

  if (dialect === 'mysql') it.each(['id = ? OR price IN (?)', '(price IN (?)) AND id <> ?', 'price IN (?) AND id <> ?'])('%s of texts of numbers', (text) => Middleware.run(async () => {
    const list = ['12345678901234567.25', '1.25'];
    const found = await Text.find([[text, text.startsWith('id') ? [4n, list] : [list, 4n]]] as never, { order: 'id' });
    expect(found.map((row) => row.id)).toEqual(text.startsWith('id') ? [1n, 2n, 4n] : [1n, 2n]);
  }));
});

// @verifies SQL-2, FR-002-13
describe('a write with a list in an OR (mysql)', () => {
  const Base = DBModel.createDBBase(CONFIG.mysql);
  const Other = DBModel.createDBBase(CONFIG.mysql);
  @model('or_locks')
  class LockModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() code?: string;
    @column.decimal() price?: string;
    @column.bigint() seen?: bigint;
  }
  const Lock = LockModel as typeof LockModel & ColumnsOf<LockModel>;
  beforeAll(() => Middleware.run(async () => {
    await Base.execute('DROP TABLE IF EXISTS or_locks');
    await Base.execute('CREATE TABLE or_locks (id BIGINT PRIMARY KEY, code VARCHAR(40), price DECIMAL(40,2), seen BIGINT, KEY (code), KEY (price))');
    await Base.execute(`INSERT INTO or_locks VALUES ${Array.from({ length: 2000 }, (_, n) => `(${n}, 'c${n}', ${n}.25, 0)`).join(', ')}`);
    await Base.execute('ANALYZE TABLE or_locks');
  }));
  afterAll(() => Middleware.run(() => Base.execute('DROP TABLE IF EXISTS or_locks')));

  it.each<[string, () => unknown[]]>([
    ['or()', () => [Lock.or([[Lock.code, ['c1', 'c2']]], [[Lock.id, 5n]])]],
    ['or() of texts of numbers', () => [Lock.or([[Lock.price, ['1.25', '12345678901234567890.25']]], [[Lock.id, 5n]])]],
    ['a condition written as text', () => [['(id = ? OR code IN (?))', [5n, ['c1', 'c2']]]]],
    ['one whose list is its only `?`', () => [['id = 5 OR code IN (?)', ['c1', 'c2']]]],
    ['one of texts of numbers', () => [['(id = ? OR price IN (?))', [5n, ['1.25', '12345678901234567890.25']]]]],
  ])('locks no other row: %s', async (_name, condition) => {
    const blocked = await Middleware.run(() => Base.transaction(async () => {
      await Lock.update(condition() as never, [[Lock.seen, 1n]]);
      return Other.transaction(async () => {
        await Other.execute('SET SESSION innodb_lock_wait_timeout = 1');
        await Other.execute('UPDATE or_locks SET seen = 2 WHERE id = 1500');
        return false;
      }, { retryOnError: false }).catch((error: Error) => error.message);
    }));
    expect(blocked).toBe(false);
  });
});

// The generated code does not know the values when its statement is written: what stands for each is written at the call, and a
// number no column holds is none of its values.
// @verifies SQL-2, COL-3, COND-3, COND-10
describe.each(['STRICT_TRANS_TABLES', ''])('a value of a list of generated code is the value DBModel finds (mysql, sql_mode %j)', (mode) => {
  const Base = DBModel.createDBBase(CONFIG.mysql);
  const kept = 'z'.repeat(512);
  const types: Record<string, string> = { code: 'TEXT', plain: 'TEXT', price: 'DECIMAL', day: 'DATE', at: 'DATETIME', time: 'DATETIME' };
  const removed = (condition: string, params: unknown[]): Promise<unknown> => Middleware.run(async () => {
    let gone: unknown = 'fails';
    await Base.transaction(async () => {
      await Base.execute(`SET SESSION sql_mode = '${mode}'`);
      await Base.execute(`DELETE FROM or_kept WHERE (${condition} OR id = 9)`, params);
      const left = (await Base.execute('SELECT id FROM or_kept')).rows.map((row) => Number(row.id));
      gone = [1, 2, 3, 4, 5].filter((id) => !left.includes(id));
      throw new Error('undone');
    }, { retryOnError: false }).catch(() => undefined);
    return gone;
  });
  const generated = (column: string, list: unknown[], not = false): Promise<unknown> => {
    const predicate = inListPredicate('mysql', column, types[column], not, 'text');
    const { sql, params } = laidOut(LIST_MARK + predicate, Array.from({ length: predicate.split(LIST_START).length - 1 }, () => list));
    return removed(sql, params);
  };
  beforeAll(() => Middleware.run(async () => {
    await Base.execute('DROP TABLE IF EXISTS or_kept');
    await Base.execute('CREATE TABLE or_kept (id INT PRIMARY KEY, code VARCHAR(700), plain VARCHAR(20) CHARACTER SET ascii, price DECIMAL(65,2), day DATE, at DATETIME(6), time TIME(3))');
    await Base.execute(`INSERT INTO or_kept VALUES (1, '${kept}', '?', 1.5, '2026-06-01', '2026-06-01 12:00:00.4', '10:11:12'), (2, '${kept}y', 'a', 7, '2026-06-02', '2026-06-01 12:00:00', '08:05:00'), (3, 'é', NULL, ${'9'.repeat(35)}, NULL, NULL, '08:05:00.25'), (4, "1') OR ('1'='1", NULL, 0, NULL, NULL, '-01:00:00'), (5, NULL, NULL, NULL, NULL, NULL, NULL)`);
  }));
  afterAll(() => Middleware.run(() => Base.execute('DROP TABLE IF EXISTS or_kept')));

  it('finds the rows of its values, and in a NOT IN those of none', async () => {
    const [n40, far] = ['1'.repeat(40), '1'.repeat(66)];
    for (const [column, list, found, others] of [
      ['price', ['1.50', '7', '0e-3'], [1, 2, 4], [3]],
      ['price', ['9'.repeat(35)], [3], [1, 2, 4]],
      // Beside a value that leaves no place for its digits, and one no column holds
      ['price', [n40, `0.${'0'.repeat(29)}1`, '7'], [2], [1, 3, 4]],
      ['price', ['1e-31', `1.5${'0'.repeat(30)}1`, far], [], [1, 2, 3, 4]],
      ['price', ['1e-31', null], [], []],
      ['price', [far, '1.5', null], [1], []],
      ['code', ['é', `${kept}y`], [2, 3], [1, 4]],
      ['code', ["1') OR ('1'='1", '１２', '', 'a\nb'], [4], [1, 2, 3]],
      ['code', [kept, null], [1], []],
      ['day', ['2026-06-01', null], [1], []],
      ['at', ['2026-06-01 12:00:00.4'], [1], [2]],
      ['price', [], [], []],
      // A time of no day, of which one may be read as a day and another may not
      ['time', ['10:11:12'], [1], [2, 3, 4]],
      ['time', ['08:05:00'], [2], [1, 3, 4]],
      ['time', ['08:05:00', '08:05:00.25'], [2, 3], [1, 4]],
      ['time', ['-1:00:00', '10:11:12', null], [1, 4], []],
    ] as const) {
      expect([await generated(column, [...list]), await generated(column, [...list], true)], `${column} ${JSON.stringify(list).slice(0, 80)}`).toEqual([found, others]);
    }
  });

  it('is none of a column of numbers where it is no number', async () => {
    for (const [list, found] of [[['none'], []], [['12abc', '１２'], []], [['', '7'], [2]], [['x', '1.5', '7'], [1, 2]]] as const) {
      // The database refuses some of them in a write.
      expect([found, 'fails'], list.join()).toContainEqual(await generated('price', [...list]));
      expect([[], 'fails'], list.join()).toContainEqual(await generated('price', [...list], true));
    }
  });

  it('is the value DBModel finds', async () => {
    const { member } = listFormatter('mysql', 'or_kept', types);
    const lists: Record<string, unknown[][]> = {
      price: [['1'.repeat(40), `0.${'0'.repeat(29)}1`], ['1e-31'], ['1'.repeat(66)], [null, '7']],
      code: [[kept, 'É'], ['é ', '日'], [null]],
      plain: [['日'], ['？', 'A']],
      day: [['2026-06-01 00:00:00', '2026-06-02 01:00:00']],
      at: [['2026-06-01 21:00:00+09:00'], ['2026-06-01', '2026-06-01 12:00:00']],
    };
    for (const [column, ofColumn] of Object.entries(lists)) {
      for (const list of ofColumn) {
        for (const not of [false, true]) {
          const direct = member!(column, list, undefined, not)!;
          expect(await generated(column, list, not), `${column} ${not} ${JSON.stringify(list).slice(0, 80)}`).toEqual(await removed(direct.sql, direct.params));
        }
      }
    }
  });
});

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
      `CREATE TABLE ol_rows (id BIGINT PRIMARY KEY, code ${of === 'mysql' ? 'VARCHAR(20) CHARACTER SET ascii' : 'TEXT'}, n BIGINT, price ${of === 'sqlite' ? 'TEXT' : 'DECIMAL(40,10)'}, at ${of === 'mysql' ? 'DATETIME' : of === 'postgres' ? 'TIMESTAMPTZ' : 'TEXT'})`,
      `INSERT INTO ol_rows VALUES (1, 'a', 1, '1.5', NULL), (2, 'b', 2, '12345678901234567.25', ${of === 'mysql' ? "'2026-06-01 12:00:00'" : `'${time.toISOString()}'`}), (3, NULL, 3, NULL, NULL), (4, 'c', NULL, '12345678901234567.5', NULL)`,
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
    if (dialect === 'mysql') for (const text of ['none', '1abc']) expect([await ids(methods.eitherPrice([text], 99n)), await ids(methods.byPrice([text]))]).toEqual([[], []]);
  }));
});
