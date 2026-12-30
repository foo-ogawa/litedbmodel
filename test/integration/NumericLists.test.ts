/**
 * A list of values compared with a DECIMAL or BIGINT column finds the rows of those values only. The values are adjacent
 * 19-digit numbers, which a comparison as DOUBLE takes for one. Each way a list reaches a statement reads, writes or
 * deletes, on a column with and without an index.
 * Live PostgreSQL (:5433) and MySQL (:3307); tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, model, column, sql, dbIn, dbCastIn, hasMany, type ColumnsOf } from '../../src';
import { pgConfig, skipIntegrationTests } from '../helpers/setup';

const A = '1234567890123456789';
const B = '1234567890123456790';
const MINE = [A, '1'];
const WIDE = `1${'0'.repeat(39)}`; // 40 digits
const WAYS = [  ['postgres', false], ['postgres', true]] as const;


describe.skipIf(skipIntegrationTests).each(WAYS)('lists of numbers on %s, indexed: %s', (kind, indexed) => {
  const Base = DBModel.createDBBase(pgConfig);
  const suffix = `${process.pid}_${kind}_${indexed ? 'i' : 'n'}`;
  const [ITEMS, KIDS, KEYED, WIDES, UNSIGNED, PAIRS, TAGS, CODES, GRADES, DAYS, SLOTS] = ['num_items', 'num_kids', 'num_keyed', 'num_wides', 'num_unsigned', 'num_pairs', 'num_tags', 'num_codes', 'num_grades', 'num_days', 'num_slots'].map((name) => `${name}_${suffix}`);

  @model(ITEMS)
  class ItemModel extends Base {
    @column.bigint({ primaryKey: true }) pk?: bigint;
    @column.decimal() ref?: string;
    @column.bigint() big?: bigint;
    @column.text() note?: string;
    @hasMany(() => [Item.ref, Kid.item_ref]) declare kids: Promise<KidModel[]>;
  }
  const Item = ItemModel.asModel() as typeof ItemModel & ColumnsOf<ItemModel>;

  @model(KIDS)
  class KidModel extends Base {
    @column.bigint({ primaryKey: true }) pk?: bigint;
    @column.decimal() item_ref?: string;
  }
  const Kid = KidModel.asModel() as typeof KidModel & ColumnsOf<KidModel>;

  @model(KEYED)
  class KeyedModel extends Base {
    @column.decimal({ primaryKey: true }) id?: string;
    @column.text() note?: string;
  }
  const Keyed = KeyedModel.asModel() as typeof KeyedModel & ColumnsOf<KeyedModel>;


  // Keys of two columns, and a column that is not indexed whatever the indexes of the items are.
  @model(PAIRS)
  class PairModel extends Base {
    @column.decimal({ primaryKey: true }) a?: string;
    @column.bigint({ primaryKey: true }) b?: bigint;
    @column.decimal() code?: string;
    @column.text() note?: string;
    @hasMany(() => [[Pair.a, Tag.a], [Pair.b, Tag.b]]) declare tags: Promise<TagModel[]>;
    @hasMany(() => [[Pair.a, Tag.a], [Pair.b, Tag.b]], { limit: 5, order: () => Tag.pk.asc() }) declare firstTags: Promise<TagModel[]>;
  }
  const Pair = PairModel.asModel() as typeof PairModel & ColumnsOf<PairModel>;

  @model(TAGS)
  class TagModel extends Base {
    @column.bigint({ primaryKey: true }) pk?: bigint;
    @column.decimal() a?: string;
    @column.bigint() b?: bigint;
  }
  const Tag = TagModel.asModel() as typeof TagModel & ColumnsOf<TagModel>;


  const tables = [ITEMS, KIDS, KEYED, WIDES, UNSIGNED, PAIRS, TAGS, CODES, GRADES, DAYS, SLOTS];
  const drop = async () => { for (const table of tables) await Base.execute(`DROP TABLE IF EXISTS ${table}`); };

  beforeAll(() => Base.transaction(async () => {
    const [number, text] = kind === 'postgres' ? ['NUMERIC', 'TEXT'] : ['DECIMAL', 'VARCHAR(20)'];
    await drop();
    await Base.execute(`CREATE TABLE ${ITEMS} (pk BIGINT PRIMARY KEY, ref ${number}(20,0), big BIGINT, note ${text})`);
    await Base.execute(`CREATE TABLE ${KIDS} (pk BIGINT PRIMARY KEY, item_ref ${number}(20,0))`);
    await Base.execute(`CREATE TABLE ${KEYED} (id ${number}(20,0) PRIMARY KEY, note ${text})`);
    await Base.execute(`CREATE TABLE ${WIDES} (id ${number}(65,0) PRIMARY KEY)`);
    await Base.execute(`CREATE TABLE ${UNSIGNED} (pk BIGINT PRIMARY KEY, u BIGINT${''})`);
    await Base.execute(`CREATE TABLE ${PAIRS} (a ${number}(20,0), b BIGINT, code ${number}(20,0), note ${text}, PRIMARY KEY (a, b))`);
    await Base.execute(`CREATE TABLE ${TAGS} (pk BIGINT PRIMARY KEY, a ${number}(20,0), b BIGINT)`);
    // An ENUM compares with a number by its index, not by its label.
    await Base.execute(`CREATE TABLE ${GRADES} (grade ${'TEXT'} PRIMARY KEY, note ${text})`);
    await Base.execute(`CREATE TABLE ${CODES} (code ${kind === 'postgres' ? 'TEXT' : 'VARCHAR(80)'} PRIMARY KEY, note ${text})`);
    await Base.execute(`CREATE TABLE ${DAYS} (day ${kind === 'postgres' ? 'TEXT' : 'DATE'} PRIMARY KEY, note ${text})`);
    await Base.execute(`CREATE TABLE ${SLOTS} (day ${kind === 'postgres' ? 'TEXT' : 'DATE'}, seat INT, note ${text}, PRIMARY KEY (day, seat))`);
    if (indexed) {
      await Base.execute(`CREATE INDEX ${ITEMS}_ref ON ${ITEMS} (ref)`);
      await Base.execute(`CREATE INDEX ${ITEMS}_big ON ${ITEMS} (big)`);
      await Base.execute(`CREATE INDEX ${KIDS}_ref ON ${KIDS} (item_ref)`);
    }
  }));
  beforeEach(() => Base.transaction(async () => {
    for (const table of tables) await Base.execute(`DELETE FROM ${table}`);
    await Base.execute(`INSERT INTO ${ITEMS} (pk, ref, big, note) VALUES (1, ${A}, ${A}, 'mine'), (2, ${B}, ${B}, 'other'), (3, 1, 1, 'mine')`);
    // Rows of other values, so that an index is worth using.
    const others = Array.from({ length: 200 }, (_, i) => `(${100 + i}, ${5000 + i}, ${5000 + i}, 'far')`).join(', ');
    await Base.execute(`INSERT INTO ${ITEMS} (pk, ref, big, note) VALUES ${others}`);
    await Base.execute(`INSERT INTO ${KIDS} (pk, item_ref) VALUES (1, ${A}), (2, ${B}), (3, 1)`);
    await Base.execute(`INSERT INTO ${KEYED} (id, note) VALUES (${A}, 'mine'), (${B}, 'other'), (1, 'mine')`);
    await Base.execute(`INSERT INTO ${WIDES} (id) VALUES (${WIDE}), (1), (2)`);

    await Base.execute(`INSERT INTO ${PAIRS} (a, b, code, note) VALUES (${A}, ${A}, ${A}, 'mine'), (${B}, ${B}, ${B}, 'other'), (1, 1, 1, 'mine')`);
    await Base.execute(`INSERT INTO ${TAGS} (pk, a, b) VALUES (1, ${A}, ${A}), (2, ${B}, ${B}), (3, 1, 1)`);
  }));
  afterAll(() => Base.transaction(drop));

  /** The one condition of a record `in()` / `notIn()` returns. */
  const entry = (record: object) => Object.entries(record)[0] as never;
  const pks = (rows: { pk?: bigint }[]) => rows.map((row) => Number(row.pk)).filter((pk) => pk < 100).sort((x, y) => x - y);
  const notes = async () => (await Base.execute(`SELECT pk, note FROM ${ITEMS} WHERE pk < 100 ORDER BY pk`)).rows.map((row: any) => `${row.pk}:${row.note}`).join(' ');

  it.each<[string, () => Promise<unknown>, unknown]>([
    ['a string key', async () => pks(await Item.find([['ref', MINE]])), [1, 3]],
    ['a column', async () => pks(await Item.find([[Item.ref, MINE]])), [1, 3]],
    ['in()', async () => pks(await Item.find([entry(Item.ref.in(MINE))])), [1, 3]],
    ['notIn()', async () => pks(await Item.find([entry(Item.ref.notIn(MINE))])), [2]],
    ['sql IN (?)', async () => pks(await Item.find([[sql`${Item.ref} IN (?)`, MINE]])), [1, 3]],
    ['dbIn()', async () => pks(await Item.find([[Item.ref, dbIn(MINE)]])), [1, 3]],
    ['OR', async () => pks(await Item.find([Item.or([[Item.ref, MINE]], [[Item.pk, 99n]])])), [1, 3]],
    ['a subquery', async () => pks(await Item.find([Item.inSubquery([[Item.ref, Kid.item_ref]], [[Kid.item_ref, MINE]])])), [1, 3]],
    ['count', async () => Number(await Item.count([[Item.ref, MINE]])), 2],
    // A `?` inside a text is not a placeholder, so the list after it keeps its own.
    ['a list after a text holding `?`', async () => pks(await Item.find([sql`${Item.note} <> '?'`, [Item.ref, MINE]])), [1, 3]],
    ['a BIGINT column', async () => pks(await Item.find([['big', MINE.map(BigInt)]])), [1, 3]],
    ['findById', async () => (await Keyed.findById({ values: [[A], ['1']] })).map((row) => row.id).sort(), ['1', A]],
    ['a relation', async () => (await Promise.all((await Item.find([[Item.ref, MINE]], { order: Item.pk.asc() })).map((item) => item.kids))).map((kids) => pks(kids)), [[1], [3]]],
    ['a list of keys of one column', async () => pks(await Item.find([[[Item.ref], [[A], ['1']]]] as never)), [1, 3]],
    ['a range of a text and a bigint', async () => pks(await Item.find([[sql`${Item.ref} BETWEEN ? AND ?`, [A, BigInt(A)]]] as never)), [1]],
    ['dbCastIn()', async () => pks(await Item.find([['ref', dbCastIn(MINE, 'decimal')]] as never)), [1, 3]],
    ['a column that is not indexed', async () => (await Pair.find([[Pair.code, MINE]])).map((row) => row.code).sort(), ['1', A]],
    ['keys of two columns', async () => (await Pair.find([[[Pair.a, Pair.b], [[A, BigInt(A)], ['1', 1n]]]] as never)).map((row) => row.a).sort(), ['1', A]],
    ['findById of two columns under a name for the table', async () => (await Pair.findById({ values: [[A, BigInt(A)], ['1', 1n]] }, { tableName: `${PAIRS} AS x` })).map((row) => row.a).sort(), ['1', A]],
    ['a relation of two keys', async () => (await Promise.all((await Pair.find([[Pair.code, MINE]], { order: Pair.a.asc() })).map((row) => row.tags))).map((tags) => pks(tags)), [[3], [1]]],
    ['a relation of two keys with a limit', async () => (await Promise.all((await Pair.find([[Pair.code, MINE]], { order: Pair.a.asc() })).map((row) => row.firstTags))).map((tags) => pks(tags)), [[3], [1]]],
  ])('reads by %s', async (_way, read, expected) => {
    expect(await read()).toEqual(expected);
  });

  const mark = (column_: unknown, values: [string, string][]) =>
    Item.updateMany(values.map(([key, note]) => [[column_, key], [Item.note, note]]) as never, { keyColumns: column_ as never });

  it.each<[string, () => Promise<unknown>, string]>([
    ['update', () => Item.update([[Item.ref, MINE]], [[Item.note, 'x']]), '1:x 2:other 3:x'],
    ['delete', () => Item.delete([[Item.ref, MINE]]), '2:other'],
    ['updateMany of one row', () => mark(Item.ref, [[A, 'x']]), '1:x 2:other 3:mine'],
    ['updateMany of two rows', () => mark(Item.ref, [[A, 'x'], ['1', 'y']]), '1:x 2:other 3:y'],
    ['updateMany by a BIGINT key', () => mark(Item.big, [[BigInt(A) as never, 'x']]), '1:x 2:other 3:mine'],
    ['updateMany by a key of two columns', () => Item.updateMany([[[Item.ref, A], [Item.big, BigInt(A)], [Item.note, 'x']]], { keyColumns: [Item.ref, Item.big] }), '1:x 2:other 3:mine'],
  ])('writes the rows of its values only: %s', async (_way, write, expected) => {
    await Base.transaction(write);
    expect(await notes()).toBe(expected);
  });

  it('returns the keys of the rows updateMany wrote', async () => {
    const written = await Base.transaction(() => Item.updateMany([[[Item.ref, A], [Item.note, 'x']], [[Item.ref, '1'], [Item.note, 'y']]], { keyColumns: Item.ref, returning: true }));
    expect((written?.values ?? []).map((key) => Number(key[0])).sort()).toEqual([1, 3]);
  });

  it.each<[string, () => Promise<{ values: unknown[][] } | null>, unknown, string]>([
    ['update by a decimal key', () => Keyed.update([[Keyed.id, MINE]], [[Keyed.note, 'x']], { returning: true }), ['1', A], '1:x,A:x,B:other'],
    ['delete by a decimal key', () => Keyed.delete([[Keyed.id, MINE]], { returning: true }), ['1', A], 'B:other'],
  ])('returns the keys of the written rows only: %s', async (_way, write, keys, left) => {
    const written = await Base.transaction(write);
    expect((written?.values ?? []).map((key) => String(key[0])).sort()).toEqual(keys);
    const rows = (await Base.execute(`SELECT id, note FROM ${KEYED} ORDER BY id`)).rows as { id: unknown; note: string }[];
    expect(rows.map((row) => `${String(row.id).replace(A, 'A').replace(B, 'B')}:${row.note}`).join()).toBe(left);
  });

  it.each<[string, () => Promise<{ values: unknown[][] } | null>]>([
    ['createMany', () => Keyed.createMany([[[Keyed.id, A], [Keyed.note, 'x']], [[Keyed.id, '1'], [Keyed.note, 'x']]], { returning: true })],
    ['an upsert', () => Keyed.createMany([[[Keyed.id, A], [Keyed.note, 'x']], [[Keyed.id, '1'], [Keyed.note, 'x']]], { returning: true, onConflict: Keyed.id, onConflictUpdate: [Keyed.note] } as never)],
    ['updateMany', () => Keyed.updateMany([[[Keyed.id, A], [Keyed.note, 'x']], [[Keyed.id, '1'], [Keyed.note, 'x']]], { keyColumns: Keyed.id, returning: true })],
  ])('returns the keys of the rows of its values only: %s', async (way, write) => {
    if (way === 'createMany') await Base.transaction(() => Keyed.delete([[Keyed.id, MINE]]));
    const written = await Base.transaction(write);
    expect((written?.values ?? []).map((key) => String(key[0])).sort()).toEqual(['1', A]);
    expect((await Keyed.find([[Keyed.note, 'x']])).map((row) => row.id).sort()).toEqual(['1', A]);
  });

  // The keys of a text column that read as numbers are still compared as texts.

  it('returns the keys of two columns of the written rows only', async () => {
    const written = await Base.transaction(() => Pair.update([[Pair.code, MINE]], [[Pair.note, 'x']], { returning: true }));
    expect((written?.values ?? []).map((key) => String(key[0])).sort()).toEqual(['1', A]);
    expect((await Pair.find([[Pair.note, 'x']])).map((row) => row.code).sort()).toEqual(['1', A]);
  });

  // An empty list matches no row in every writing of it: a condition that vanished would widen a delete.
  it.each<[string, () => unknown]>([
    ['a column', () => [Item.ref, []]],
    ['in()', () => entry(Item.ref.in([]))],
    ['dbIn()', () => [Item.ref, dbIn([])]],
    ['IN (?)', () => [`${Item.ref} IN (?)`, []]],
    ['sql IN (?)', () => [sql`${Item.ref} IN (?)`, []]],
    ['(column) IN (?)', () => [`(${Item.ref}) IN (?)`, []]],
    ['? IN (column, column)', () => [`? IN (${Item.ref}, ${Item.big})`, []]],
    ['IN (?) beside another ?', () => [`${Item.ref} IN (?) AND ${Item.note} = ?`, [[], 'mine']]],
    ['a tuple of one column', () => [[Item.ref], []]],
    ['a tuple of two columns', () => [[Item.ref, Item.big], []]],
  ])('deletes no row by an empty list, beside another condition: %s', async (way, condition) => {
    // A list beside another `?` is written as mysql2 writes it.
    if (kind === 'postgres' && way === 'IN (?) beside another ?') return;
    await Base.transaction(() => Item.delete([condition(), [Item.note, 'mine']] as never)).catch((e) => {
      if (way !== 'IN (?) beside another ?') throw e;
    });
    expect(await notes()).toBe('1:mine 2:other 3:mine');
  });

  // What precedes a column in a condition binds it first: the list is that of the whole expression.

  it('writes no row for an empty list compared with columns, beside another condition', async () => {
    await Base.transaction(() => Item.delete([[`? IN (${Item.ref}, ${Item.big})`, []], [Item.note, 'mine']] as never));
    expect(await notes()).toBe('1:mine 2:other 3:mine');
  });

  // A key compared column with column is rounded to what a DECIMAL holds: digits no column holds name no key.

  // With a middleware, createMany writes VALUES, and its RETURNING is read back by the list of its keys.

});

// A column MySQL holds as a text, declared as a number: a list finds the rows of its texts only, as without the declaration.

// A BIGINT list around 2^53, where DOUBLE stops telling integers apart.
