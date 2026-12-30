/**
 * A list in a condition, a set of keys and the keys of a relation are ONE parameter of a statement whose text does not depend
 * on how long they are on PostgreSQL and SQLite, and a parameter for each value on MySQL. They name the same rows as a comparison with each value does: for a column of every type a key has, on
 * the three databases.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, dbCast, dbCastIn, dbDynamic, dbIn, dbRaw, hasMany, belongsTo, Middleware, model, sql, type ColumnsOf } from '../../src';
import { CONFIG, DIALECTS } from '../helpers/bound';

const N = 1200;
const big = 9_007_199_254_740_993n;
const pad = (n: number, w = 4): string => String(n).padStart(w, '0');
/** The row `i` has: keys of every type, and a parent of ten rows. */
const rowOf = (i: number) => ({
  id: BigInt(i),
  b: big + BigInt(i),
  s: i % 7 === 0 ? null : `S${pad(i)}'"\\`,
  c: `C${pad(i)}`,
  u: `00000000-0000-4000-8000-00000000${pad(i)}`,
  at: `2024-01-02 03:${pad(Math.floor(i / 60) % 60, 2)}:${pad(i % 60, 2)}`,
  d: `20${pad(10 + Math.floor(i / 336), 2)}-${pad(1 + (Math.floor(i / 28) % 12), 2)}-${pad(1 + (i % 28), 2)}`,
  f: i % 2 === 0,
  m: `${i}.50`,
  parent: BigInt(Math.floor((i - 1) / 10)),
});
type Key = 'id' | 'b' | 's' | 'c' | 'u' | 'at' | 'd' | 'f' | 'm';
const KEYS: readonly Key[] = ['id', 'b', 's', 'c', 'u', 'at', 'd', 'm'];
const ROWS = Array.from({ length: N }, (_, i) => rowOf(i + 1));

// @verifies SQL-2, FR-002-01
describe.each(DIALECTS)('lists (%s)', (dialect) => {
  @model('li_items')
  class ItemModel extends DBModel {
    @column.bigint({ primaryKey: true }) id!: bigint;
    @column.bigint() b!: bigint;
    @column.text() s?: string | null;
    @column.text() c!: string;
    @column.uuid() u!: string;
    @column.datetime() at!: string;
    @column.date() d!: string;
    @column.boolean() f!: boolean;
    @column.decimal() m!: string;
    @column.bigint() parent!: bigint;
    @hasMany(() => [Item.id, Item.parent], { order: () => Item.id.asc() }) declare children: Promise<ItemModel[]>;
    @hasMany(() => [Item.id, Item.parent], { order: () => Item.id.desc(), limit: 2 }) declare last: Promise<ItemModel[]>;
    @hasMany(() => [[Item.b, Item.b], [Item.at, Item.at], [Item.u, Item.u]]) declare same: Promise<ItemModel[]>;
    @hasMany(() => [[Item.s, Item.s], [Item.d, Item.d]], { order: () => Item.id.asc(), limit: 3 }) declare sameText: Promise<ItemModel[]>;
    @belongsTo(() => [Item.c, Item.c]) declare self: Promise<ItemModel | null>;
  }
  const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

  @model('li_pairs')
  class PairModel extends DBModel {
    @column.bigint({ primaryKey: true }) a!: bigint;
    @column.text({ primaryKey: true }) t!: string;
  }
  const Pair = PairModel as typeof PairModel & ColumnsOf<PairModel>;

  const statements: { sql: string; params: number }[] = [];
  let off = (): void => {};

  beforeAll(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    const [uuid, time, text] = { postgres: ['UUID', 'TIMESTAMP', 'TEXT'], mysql: ['CHAR(36)', 'DATETIME', 'VARCHAR(40)'], sqlite: ['TEXT', 'TEXT', 'TEXT'] }[dialect];
    for (const t of ['li_items', 'li_pairs']) await DBModel.execute(`DROP TABLE IF EXISTS ${t}`);
    await DBModel.execute(`CREATE TABLE li_items (id BIGINT PRIMARY KEY, b BIGINT NOT NULL, s ${text}, c CHAR(5) NOT NULL, u ${uuid} NOT NULL, at ${time} NOT NULL, d DATE NOT NULL, f BOOLEAN NOT NULL, m DECIMAL(12,2) NOT NULL, parent BIGINT NOT NULL)`);
    await DBModel.execute(`CREATE TABLE li_pairs (a BIGINT, t ${text}, PRIMARY KEY (a, t))`);
    for (const k of KEYS.filter((k) => k !== 'id')) await DBModel.execute(`CREATE INDEX li_${k} ON li_items (${k})`);
    await DBModel.transaction(async () => {
      await Item.createMany(ROWS.map((r) => (Object.keys(r) as (keyof typeof r)[]).map((k) => [Item[k], r[k]] as never)));
      await Pair.createMany([1n, 2n].flatMap((a) => ['x', 'y'].map((t) => [[Pair.a, a], [Pair.t, t]] as const)));
    });
    off = DBModel.use(DBModel.createMiddleware({
      execute: async function (next, text_, params) {
        statements.push({ sql: text_, params: params?.length ?? 0 });
        return next(text_, params);
      },
    }));
  });
  afterAll(async () => {
    off();
    for (const t of ['li_items', 'li_pairs']) await DBModel.execute(`DROP TABLE ${t}`);
    await closeAllPools();
  });

  /** The ids a read gives, and the one statement it runs. */
  async function read(run: () => Promise<readonly ItemModel[]>): Promise<{ ids: bigint[]; sql: string; params: number }> {
    statements.length = 0;
    const ids = (await run()).map((r) => r.id).sort((x, y) => Number(x - y));
    expect(statements).toHaveLength(1);
    return { ids, ...statements[0] };
  }

  // @verifies FR-002-02, FR-002-03
  it.each(KEYS)('a list of %s names its rows', async (key) => {
    const texts = new Set<string>();
    for (const n of [1, 3, 1000]) {
      const chosen = ROWS.filter((_, i) => i % Math.floor(N / n) === 0).slice(0, n);
      const values = chosen.map((r) => r[key]);
      const wanted = ROWS.filter((r) => r[key] !== null && values.includes(r[key])).map((r) => r.id);
      const lists = [
        [[Item[key], values]],
        [[Item[key], dbIn(values)]],
        [[sql`${Item[key]} IN (?)`, values]],
        Item[key].in(values as never),
        [Item.or([[Item[key], values]], [[Item.id, -1n]])],
      ];
      for (const conditions of lists) {
        const got = await read(() => Item.find(conditions as never));
        expect(got.ids, `${key} × ${n}: ${got.sql.slice(0, 200)}`).toEqual(wanted);
        texts.add(got.sql);
      }
      const others = await read(() => Item.find(Item[key].notIn(values.filter((v) => v !== null) as never)));
      expect(others.ids, `not ${key} × ${n}`).toEqual(ROWS.filter((r) => r[key] !== null && !values.includes(r[key])).map((r) => r.id));
      expect(await Item.count([[Item[key], values]])).toBe(wanted.length);
    }
    // One text for each way of writing it, whatever the length; on MySQL one for each length.
    expect(texts.size).toBeLessThanOrEqual(dialect === 'mysql' ? 15 : 5);
  });

  it('a list of booleans, of no value, and with NULL in it', async () => {
    expect(await Item.count([[Item.f, [true]]])).toBe(N / 2);
    expect(await Item.count([[Item.f, [true, false]]])).toBe(N);
    for (const key of KEYS) {
      expect(await Item.count([[Item[key], [ROWS[0][key], null]]])).toBe(1);
      expect(await Item.count([[sql`${Item[key]} NOT IN (?)`, [ROWS[0][key], null]]] as never)).toBe(0);
    }
  });

  // A list where one value is taken is refused before anything is sent, unless the column holds lists.
  // @verifies SQL-2
  it('a list where one value is taken is refused, unless the column holds lists', async () => {
    @model('li_nest')
    class NestModel extends DBModel {
      @column.bigint({ primaryKey: true }) id!: bigint;
      @column.bigint() num!: bigint;
      @column.stringArray() tags?: string[] | null;
      @column.text() title?: string;
    }
    const Nest = NestModel as typeof NestModel & ColumnsOf<NestModel>;
    const tagType = { postgres: 'TEXT[]', mysql: 'JSON', sqlite: 'TEXT' }[dialect];
    await DBModel.execute('DROP TABLE IF EXISTS li_nest');
    await DBModel.execute(`CREATE TABLE li_nest (id BIGINT PRIMARY KEY, num BIGINT, tags ${tagType}, title TEXT)`);
    try {
      await DBModel.transaction(() => Nest.createMany([[[Nest.id, 1n], [Nest.num, 5n]], [[Nest.id, 2n], [Nest.num, 7n]]] as never));
      const ids = async (conditions: unknown): Promise<bigint[]> => (await Nest.find(conditions as never, { order: Nest.id.asc() })).map((r) => r.id);
      const lists: unknown[] = [[5, 7], [], dbIn([5]), dbCastIn([5], 'bigint'), dbCast([5], 'bigint')];
      for (const list of lists) {
        for (const conditions of [
          [[Nest.num, [5n, list]]],
          [sql`${Nest.num} IN (${[list] as never})`],
          [[sql`${Nest.num} BETWEEN ? AND ?`, [5n, list]]],
          [[sql`${Nest.num} < ?`, [list]]],
          [sql`${Nest.id} > ${0n} AND ${Nest.num} NOT IN (${[list] as never})`],
        ]) {
          if (dialect === 'postgres' && Array.isArray(list)) continue; // PostgreSQL takes a list as an array, and refuses it for a number.
          await expect(ids(conditions)).rejects.toThrow();
          await expect(DBModel.transaction(() => Nest.delete(conditions as never))).rejects.toThrow();
        }
      }
      expect(await ids([])).toEqual([1n, 2n]);
      expect(await ids([['num', [5n]]])).toEqual([1n]);
      expect(await ids([['num', dbIn([7])]])).toEqual([2n]);
      // The list of an `IN (?)` among other placeholders is its values, which mysql2 writes.
      if (dialect === 'mysql') expect(await ids([[`${Nest.id} IN (?) AND ${Nest.num} = ?`, [[1, 2], 5n]]])).toEqual([1n]);
      await expect((async () => ids([Nest.exists([[Nest.num, [5n, ['y']]]] as never)]))()).rejects.toThrow('a list is no value of a column');
      // Two columns are named, and neither holds lists.
      await expect(DBModel.transaction(() => Nest.delete([sql`${Nest.id} > ${0n} AND ${Nest.title} NOT IN (${['q', ['r']] as never})`] as never))).rejects.toThrow('a list is no value of a column');
      // SQL of `sql`, `sql.raw` and `sql.ref` is no value, whatever the column; inside `sql` it is written.
      for (const part of [sql`1`, sql.raw('1'), sql.ref(Nest.num)]) {
        for (const conditions of [[[Nest.id, part]], [[`${Nest.id} < ?`, part]], [[Nest.id, [part, 2n]]], [[sql`${Nest.title} <> ?`, part]], [[`${Nest.id} > ? AND ${Nest.num} < ?`, [0n, part]]]]) {
          await expect(ids(conditions)).rejects.toThrow('what sql makes is no value');
          await expect(DBModel.transaction(() => Nest.delete(conditions as never))).rejects.toThrow('what sql makes is no value');
        }
      }
      expect(await ids([sql`${Nest.num} < ${sql.raw('6')}`])).toEqual([1n]);
      if (dialect === 'postgres') {
        await DBModel.transaction(() => Nest.update([[Nest.id, 1n]], [[Nest.tags, ['a', 'b']]]));
        expect(await ids([[sql`${Nest.tags} = ?`, [['a', 'b']]]])).toEqual([1n]);
      }
      if (dialect === 'postgres') {
        expect(await ids([[sql`${Nest.tags} && ?`, [['b']]]])).toEqual([1n]);
        expect(await ids([[sql`${Nest.id} = ANY(?)`, [[1, 2]]]])).toEqual([1n, 2n]);
      }
    } finally {
      await DBModel.execute('DROP TABLE li_nest');
    }
  });

  // SQL in a list is written where it stands, and each other value is bound by itself.
  // @verifies SQL-2, FR-002-05
  it('a list that holds SQL names the rows of the SQL and of the values', async () => {
    @model('li_names')
    class NameModel extends DBModel {
      @column.bigint({ primaryKey: true }) id!: bigint;
      @column.text() name!: string;
      @column.passthrough() raw?: unknown;
    }
    const Name = NameModel as typeof NameModel & ColumnsOf<NameModel>;
    await DBModel.execute('DROP TABLE IF EXISTS li_names');
    await DBModel.execute(`CREATE TABLE li_names (id BIGINT PRIMARY KEY, name VARCHAR(20), raw VARCHAR(20))`);
    try {
      await DBModel.transaction(() => Name.createMany(['ADA', 'bob', 'cat'].map((n, i) => [[Name.id, BigInt(i + 1)], [Name.name, n], [Name.raw, n]] as never)));
      const ids = async (conditions: unknown): Promise<bigint[]> => (await Name.find(conditions as never, { order: Name.id.asc() })).map((r) => r.id);
      for (const column of [Name.name, Name.raw]) {
        expect(await ids([[column, ['bob', dbRaw("UPPER('ada')")]]])).toEqual([1n, 2n]);
        expect(await ids([[column, ['bob', dbDynamic('UPPER(?)', ['ada'])]]])).toEqual([1n, 2n]);
        expect(await ids(column.notIn(['bob', dbRaw("UPPER('ada')")] as never))).toEqual([3n]);
      }
      expect(await ids([[[Name.id, Name.name], [[1n, dbRaw("UPPER('ada')")], [2n, 'bob']]]])).toEqual([1n, 2n]);
      const type = dialect === 'mysql' ? 'char' : 'text';
      // SQL as one value of a condition.
      for (const column of [Name.name, Name.raw]) {
        expect(await ids([[column, dbRaw("UPPER('ada')")]])).toEqual([1n]);
        expect(await ids(column.between(dbRaw("UPPER('ada')"), 'bob'))).toEqual([1n, 2n]);
        expect(await ids([[column, dbCast(dbRaw("UPPER('ada')"), type)]])).toEqual([1n]);
        expect(await ids([[column, dbCast(dbRaw("UPPER('ada')"), type, '<>')]])).toEqual([2n, 3n]);
        // A list is no value of a column: nothing is sent.
        await expect(ids([[column, ['bob', dbIn([])]]])).rejects.toThrow("a list is no value of a column (in 'dbIn()')");
        await expect(ids([[column, ['bob', dbCast(['x', 'z'], type)]]])).rejects.toThrow("a list is no value of a column (in 'dbIn()')");
        await expect(DBModel.transaction(() => Name.delete(column.notIn([dbCast(['x', 'z'], type)] as never) as never))).rejects.toThrow("a list is no value of a column (in 'dbIn()')");
        await expect(ids([[column, dbCast(dbIn([]) as never, type)]])).rejects.toThrow("a list is no value of a column (in 'dbIn()')");
        await expect(DBModel.transaction(() => Name.delete([[column, ['bob', dbIn([])]]]))).rejects.toThrow("a list is no value of a column (in 'dbIn()')");
        // Nor is a list cast to the type of one value, wherever it stands.
        for (const conditions of [[[column, dbCast(['bob'], type)]], [[sql`${column} <> ?`, dbCast(['bob'], type)]], [sql`${column} <> ${dbCast(['bob'], type)}`], [sql`${Name.id} > ${0n} AND ${column} <> ${dbCast(['bob'], type) as never}`], [Name.or([[column, dbCast(['bob'], type, '<>')]], [[Name.id, 9n]])]]) {
          await expect(DBModel.transaction(() => Name.delete(conditions as never))).rejects.toThrow(/^a list is no value of a column \(in '/);
        }
        await expect(DBModel.transaction(() => Name.update([[Name.id, 1n]], [[column, dbCast(['bob'], type)]] as never))).rejects.toThrow(/^a list is no value of a column \(in '/);
        // mysql2 writes a list as its values: one of a single value would pass as that value.
        for (const of of dialect === 'mysql' ? ['text[]', 'jsonb'] : []) {
          await expect(ids([[column, dbCast(['bob'], of)]])).rejects.toThrow(/^a list is no value of a column \(in '/);
          await expect(DBModel.transaction(() => Name.update([[Name.id, 1n]], [[column, dbCast(['bob'], of)]] as never))).rejects.toThrow(/^a list is no value of a column \(in '/);
        }
        expect(await ids([[column, ['bob', dbCast(dbRaw("UPPER('ada')"), type)]]])).toEqual([1n, 2n]);
        expect(await ids([[column, dbCastIn(['bob', dbRaw("UPPER('ada')")], type)]])).toEqual([1n, 2n]);
        expect(await ids([sql`${column} = ${dbRaw("UPPER('ada')")}`])).toEqual([1n]);
        expect(await ids([sql`${column} <> ${dbRaw("UPPER('ada')")}`])).toEqual([2n, 3n]);
        expect(await ids([[sql`${column} = ?`, dbRaw("UPPER('ada')")]])).toEqual([1n]);
        expect(await ids([sql`${column} IN (${['bob', 'cat']})`])).toEqual([2n, 3n]);
        expect(await ids([sql`${column} NOT IN (${['bob', 'cat']})`])).toEqual([1n]);
      }
      await DBModel.transaction(() => Name.update([[Name.raw, ['bob', dbRaw("UPPER('ada')")]]], [[Name.name, 'x']]));
      expect(await ids([[Name.name, 'x']])).toEqual([1n, 2n]);
      await DBModel.transaction(() => Name.delete([[Name.raw, [dbRaw("UPPER('ada')")]]]));
      expect(await ids([])).toEqual([2n, 3n]);
    } finally {
      await DBModel.execute('DROP TABLE li_names');
    }
  });

  // A list of byte strings is one parameter, and its values are compared as their bytes.
  // @verifies SQL-2, FR-002-05
  it('byte strings are written, and name their rows, as their bytes', async () => {
    @model('li_bytes')
    class BytesModel extends DBModel {
      @column.bigint({ primaryKey: true }) id!: bigint;
      @column.passthrough() raw!: unknown;
    }
    const Bytes = BytesModel as typeof BytesModel & ColumnsOf<BytesModel>;
    // A Buffer or another Uint8Array, with the bytes 0x00 and 0xff, and one of no byte.
    const values = [new Uint8Array([0x00, 0xff]), Buffer.from([0x00, 0xff, 0x01]), Buffer.alloc(0), Buffer.from('ab'), new Uint8Array([0x61, 0x62, 0x63])];
    const hex = { postgres: "encode(raw, 'hex')", mysql: 'HEX(raw)', sqlite: 'hex(raw)' }[dialect];
    await DBModel.execute('DROP TABLE IF EXISTS li_bytes');
    await DBModel.execute(`CREATE TABLE li_bytes (id BIGINT PRIMARY KEY, raw ${dialect === 'postgres' ? 'BYTEA' : 'BLOB'})`);
    try {
      await DBModel.transaction(async () => {
        await Bytes.create([[Bytes.id, 1n], [Bytes.raw, values[0]]] as never);
        await Bytes.create([[Bytes.id, 2n]]);
        await Bytes.update([[Bytes.id, 2n]], [[Bytes.raw, values[1]]] as never);
        await Bytes.createMany(values.slice(2).map((raw, i) => [[Bytes.id, BigInt(i + 3)], [Bytes.raw, raw]] as never));
      });
      const stored = (await DBModel.execute(`SELECT ${hex} AS h FROM li_bytes ORDER BY id`)).rows.map((r) => String(r.h).toLowerCase());
      expect(stored).toEqual(values.map((v) => Buffer.from(v).toString('hex')));

      const ids = async (conditions: unknown): Promise<bigint[]> => (await Bytes.find(conditions as never, { order: Bytes.id.asc() })).map((r) => r.id);
      for (const [i, v] of values.entries()) expect(await ids([[Bytes.raw, v]]), `= ${i}`).toEqual([BigInt(i + 1)]);
      statements.length = 0;
      expect(await ids([[Bytes.raw, [values[0], values[2], values[4], Buffer.from('no')]]])).toEqual([1n, 3n, 5n]);
      expect(await ids(Bytes.raw.in([values[1], values[3]] as never))).toEqual([2n, 4n]);
      expect(await ids(Bytes.raw.notIn([values[0], values[1]] as never))).toEqual([3n, 4n, 5n]);
      expect(statements.map((s) => s.params)).toEqual(dialect === 'mysql' ? [4, 2, 2] : [1, 1, 1]);

      // One text for a list of 1, 2 and 100 but on MySQL, with nulls as `IN` and `NOT IN` of SQL take them.
      const many = Array.from({ length: 100 }, (_, i) => values[i % 2]);
      statements.length = 0;
      expect(await ids([[Bytes.raw, [values[0]]]])).toEqual([1n]);
      expect(await ids([[Bytes.raw, [values[0], values[1]]]])).toEqual([1n, 2n]);
      expect(await ids([[Bytes.raw, many]])).toEqual([1n, 2n]);
      expect(new Set(statements.map((s) => s.sql)).size).toBe(dialect === 'mysql' ? 3 : 1);
      expect(await ids([[Bytes.raw, [values[0], null]]])).toEqual([1n]);
      expect(await ids(Bytes.raw.notIn([values[0], null] as never))).toEqual([]);
      statements.length = 0;
      expect(await ids([[[Bytes.id, Bytes.raw], [[1n, values[0]], [3n, values[2]]]]])).toEqual([1n, 3n]);
      expect(await ids([[[Bytes.id, Bytes.raw], [[2n, values[1]], [3n, values[0]]]]])).toEqual([2n]);
      expect(new Set(statements.map((s) => s.sql)).size).toBe(1);
      await DBModel.transaction(() => Bytes.delete(Bytes.raw.notIn([values[0], values[1]] as never) as never));
      expect(await ids([])).toEqual([1n, 2n]);
    } finally {
      await DBModel.execute('DROP TABLE li_bytes');
    }
  });

  // @verifies SQL-2, REL-1
  it('byte strings are written and compared as their bytes as keys: of upserts, updateMany, key lists and relations', async () => {
    @model('li_bytekeys')
    class KeyModel extends DBModel {
      @column.passthrough({ primaryKey: true }) k!: unknown;
      @column.bigint({ primaryKey: true }) n!: bigint;
      @column.passthrough() raw?: unknown;
      @hasMany(() => [Key.k, Key.k], { order: () => Key.n.asc() }) declare alike: Promise<KeyModel[]>;
      @hasMany(() => [Key.k, Key.k], { order: () => Key.n.asc(), limit: 1 }) declare first: Promise<KeyModel[]>;
      @hasMany(() => [[Key.k, Key.k], [Key.n, Key.n]]) declare self: Promise<KeyModel[]>;
    }
    const Key = KeyModel as typeof KeyModel & ColumnsOf<KeyModel>;
    // Two keys whose UTF-8 text is the same.
    const [one, two] = [Buffer.from([0xfe]), Buffer.from([0xff])];
    const raw = (byte: number): Buffer => Buffer.from([byte, 0x00]);
    const type = { postgres: 'BYTEA', mysql: 'VARBINARY(16)', sqlite: 'BLOB' }[dialect];
    await DBModel.execute('DROP TABLE IF EXISTS li_bytekeys');
    await DBModel.execute(`CREATE TABLE li_bytekeys (k ${type}, n BIGINT, raw ${type}, PRIMARY KEY (k, n))`);
    try {
      const row = (k: Buffer, n: bigint, byte: number) => [[Key.k, k], [Key.n, n], [Key.raw, raw(byte)]] as never;
      const stored = async (): Promise<string[]> => (await Key.find([], { order: Key.n.asc() })).map((r) => Buffer.from(r.raw as Uint8Array).toString('hex'));
      const keys = [Key.k, Key.n] as never;
      await DBModel.transaction(async () => {
        await Key.createMany([row(one, 1n, 1), row(two, 2n, 2), row(two, 3n, 3)]);
        await Key.updateMany([row(one, 1n, 0x11), row(two, 3n, 0x13)], { keyColumns: keys });
        await Key.create(row(two, 2n, 0x22), { onConflict: keys, onConflictUpdate: [Key.raw] } as never);
      });
      expect(await stored()).toEqual(['1100', '2200', '1300']);
      await DBModel.transaction(() => Key.createMany([row(one, 1n, 0x31), row(two, 3n, 0x33)], { onConflict: keys, onConflictUpdate: [Key.raw] } as never));
      expect(await stored()).toEqual(['3100', '2200', '3300']);
      await DBModel.transaction(() => Key.updateMany([[[Key.k, one], [Key.raw, raw(0x41)]], [[Key.k, two], [Key.raw, raw(0x42)]]] as never, { keyColumns: Key.k }));
      expect(await stored()).toEqual(['4100', '4200', '4200']);

      const numbers = (rows: readonly KeyModel[]): bigint[] => rows.map((r) => r.n).sort((x, y) => Number(x - y));
      expect(numbers(await Key.find([[[Key.k, Key.n], [[one, 1n], [two, 3n]]]] as never))).toEqual([1n, 3n]);
      expect(numbers(await Key.findById({ values: [[one, 1n], [two, 3n]] }))).toEqual([1n, 3n]);
      await Middleware.run(async () => {
        const rows = await Key.find([], { order: Key.n.asc() });
        const of = (load: (r: KeyModel) => Promise<KeyModel[]>): Promise<bigint[][]> => Promise.all(rows.map(async (r) => numbers(await load(r))));
        expect(await of((r) => r.alike)).toEqual([[1n], [2n, 3n], [2n, 3n]]);
        expect(await of((r) => r.first)).toEqual([[1n], [2n], [2n]]);
        expect(await of((r) => r.self)).toEqual([[1n], [2n], [3n]]);
      });
    } finally {
      await DBModel.execute('DROP TABLE li_bytekeys');
    }
  });

  // @verifies COND-10-1
  it('an empty list holds for no row, NOT IN included', async () => {
    for (const key of KEYS) {
      const none = [[[Item[key], []]], Item[key].in([]), Item[key].notIn([]), [[sql`${Item[key]} IN (?)`, []]], [[sql`${Item[key]} NOT IN (?)`, []]], [sql`${Item[key]} NOT IN (${[]})`], [[Item[key], dbIn([])]]];
      for (const conditions of none) {
        expect(await Item.count(conditions as never), key).toBe(0);
        expect(await Item.find(conditions as never, { limit: 2 }), key).toEqual([]);
      }
    }
  });

  it('what stands before the column stays outside of the NOT', async () => {
    for (const options of [{}, { limit: 5 }]) expect(await Item.find([[sql`id = 1 AND ${Item.id} NOT IN (?)`, [2]]] as never, options)).toHaveLength(1);
  });

  it('a list in a subquery, and of a column no type is declared for', async () => {
    expect(await Item.count([Item.exists([[Item.id, [1n, 2n]]])])).toBe(N);
    expect(await Item.count([Item.inSubquery([[Item.parent, Item.id]], [[Item.c, ['C0001', 'C0002']]])])).toBe(20);
    expect(await Item.count([['LOWER(c) IN (?)', ['c0001', 'c0002']]])).toBe(2);
    expect(await Item.count([['id + 0 IN (?)', [1, 2]]])).toBe(2);
    // SQLite compares an expression with a text as they are: a number is no text.
    expect(await Item.count([['b + 0 IN (?)', [String(big + 1n)]]])).toBe(dialect === 'sqlite' ? 0 : 1);
  });

  it('a set of keys, single and composite', async () => {
    for (const n of [1, 1000]) {
      const { ids, params } = await read(() => Item.findById({ values: ROWS.slice(0, n).map((r) => [r.id]) }));
      expect(ids).toEqual(ROWS.slice(0, n).map((r) => r.id));
      expect(params).toBe(dialect === 'mysql' ? n : 1);
    }
    const found = async (values: unknown[][]): Promise<unknown[]> => (await Pair.findById({ values })).map((p) => `${p.a}${p.t}`).sort();
    expect(await found([[1n, 'y'], [2n, 'x']])).toEqual(['1y', '2x']);
    expect(await found([[1n, 'y'], [1n, 'y'], [3n, 'x'], [1n, null]])).toEqual(['1y']);
    expect((await Pair.find([[[Pair.a, Pair.t], [[1n, 'y'], [2n, 'z']]]])).map((p) => p.t)).toEqual(['y']);
  });

  it('of 130,000 values is written', async () => {
    const keys = Array.from({ length: 130_000 }, (_, i) => BigInt(i + 1));
    const lists: unknown[] = [[[Item.id, keys]], [Item.or([[Item.id, keys]], [[Item.id, -1n]])]];
    // Several parameters of a text are written one by one on every database, and the two others take no more than 65,535 and 32,766.
    if (dialect === 'mysql') lists.push([['id IN (?) AND id > ?', [keys, 0n]]]);
    for (const conditions of lists) expect(await Item.find(conditions as never, { select: 'id' })).toHaveLength(N);
    expect(await Item.find([[[Item.id, Item.c], keys.map((id) => [id, `C${pad(Number(id))}`])]] as never, { select: 'id' })).toHaveLength(N);
    expect(await Item.findById({ values: keys.map((id) => [id]) })).toHaveLength(N);
  });

  it('writes 130,000 rows and gives their keys', { timeout: 60_000 }, async () => {
    const rows = Array.from({ length: 130_000 }, (_, i) => [[Pair.a, BigInt(i + 10)], [Pair.t, 'w']] as const);
    await DBModel.transaction(async () => {
      expect((await Pair.createMany(rows, { returning: true }))?.values).toHaveLength(130_000);
      await Pair.delete([[Pair.t, 'w']]);
    });
  });

  // @verifies REL-1-1, FR-001-01, FR-001-02, FR-004-01
  it('the keys of a relation are one parameter, or one per key column', async () => {
    await Middleware.run(async () => {
      const parents = await Item.find([[Item.id, ROWS.slice(0, 1000).map((r) => r.id)]], { order: Item.id.asc() });
      const loaded = async <T>(load: (p: ItemModel) => Promise<T>): Promise<T[]> => {
        statements.length = 0;
        const all = await Promise.all(parents.map(load));
        expect(statements).toHaveLength(1);
        if (dialect !== 'mysql') expect(statements[0].params).toBeLessThanOrEqual(3);
        return all;
      };
      const children = (p: { id: bigint }): bigint[] => ROWS.filter((r) => r.parent === p.id).map((r) => r.id);
      expect((await loaded((p) => p.children)).map((c) => c.map((r) => r.id))).toEqual(parents.map(children));
      expect((await loaded((p) => p.last)).map((c) => c.map((r) => r.id))).toEqual(parents.map((p) => children(p).reverse().slice(0, 2)));
      expect((await loaded((p) => p.same)).map((c) => c.map((r) => r.id))).toEqual(parents.map((p) => [p.id]));
      expect((await loaded((p) => p.sameText)).map((c) => c.map((r) => r.id))).toEqual(parents.map((p) => (p.s === null ? [] : [p.id])));
      expect((await loaded((p) => p.self)).map((r) => r?.id)).toEqual(parents.map((p) => p.id));
    });
  });

  it('uses the index of its column', async () => {
    // How this database takes the statistics of the table and shows a plan, and what a plan names the primary key.
    const { analyze, explain, primaryKey } = {
      postgres: { analyze: 'ANALYZE li_items', explain: 'EXPLAIN', primaryKey: /li_items_pkey/ },
      mysql: { analyze: 'ANALYZE TABLE li_items', explain: 'EXPLAIN FORMAT=TREE', primaryKey: /PRIMARY/ },
      sqlite: { analyze: undefined, explain: 'EXPLAIN QUERY PLAN', primaryKey: /autoindex/ },
    }[dialect];
    if (analyze) await DBModel.execute(analyze);
    for (const key of KEYS) {
      const { sql: text, params } = Item.buildSelectSQL({ [Item[key].columnName]: [ROWS[0][key], ROWS[1][key]] } as never);
      const plan = (await DBModel.execute(`${explain} ${text}`, params)).rows.map((r) => JSON.stringify(r)).join('\n');
      expect(plan, key).toMatch(key === 'id' ? primaryKey : new RegExp(`li_${key}\\b`));
    }
  });
});
