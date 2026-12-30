/**
 * A list of values compared with a DECIMAL or BIGINT column finds the rows of those values only. The values are adjacent
 * 19-digit numbers, which a comparison as DOUBLE takes for one. Each way a list reaches a statement reads, writes or
 * deletes, on a column with and without an index.
 * Live PostgreSQL (:5433) and MySQL (:3307); tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, model, column, sql, dbIn, dbCastIn, hasMany, type ColumnsOf } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

const A = '1234567890123456789';
const B = '1234567890123456790';
const MINE = [A, '1'];
const WIDE = `1${'0'.repeat(39)}`; // 40 digits
const DEEP = `0.${'0'.repeat(27)}1`; // 28 decimals
const WAYS = [['mysql', false], ['mysql', true], ['postgres', false], ['postgres', true]] as const;

/** A test where it is `on`, and none elsewhere: one that is skipped is no passing test. */
const onlyIf = (on: boolean): typeof it => (on ? it : (Object.assign(() => undefined, { each: () => () => undefined }) as unknown as typeof it));

describe.skipIf(skipIntegrationTests).each(WAYS)('lists of numbers on %s, indexed: %s', (kind, indexed) => {
  const Base = DBModel.createDBBase(kind === 'postgres' ? pgConfig : mysqlConfig);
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

  @model(WIDES)
  class WideModel extends Base {
    @column.decimal({ primaryKey: true }) id?: string;
  }
  const Wide = WideModel.asModel() as typeof WideModel & ColumnsOf<WideModel>;

  @model(UNSIGNED)
  class UnsignedModel extends Base {
    @column.bigint({ primaryKey: true }) pk?: bigint;
    @column.bigint() u?: bigint;
  }
  const Unsigned = UnsignedModel.asModel() as typeof UnsignedModel & ColumnsOf<UnsignedModel>;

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

  @model(CODES)
  class CodeModel extends Base {
    @column.text({ primaryKey: true }) code?: string;
    @column.text() note?: string;
  }
  const Code = CodeModel.asModel() as typeof CodeModel & ColumnsOf<CodeModel>;

  @model(GRADES)
  class GradeModel extends Base {
    @column.text({ primaryKey: true }) grade?: string;
    @column.text() note?: string;
  }
  const Grade = GradeModel.asModel() as typeof GradeModel & ColumnsOf<GradeModel>;

  @model(DAYS)
  class DayModel extends Base {
    @column.text({ primaryKey: true }) day?: string;
    @column.text() note?: string;
  }
  const Day = DayModel.asModel() as typeof DayModel & ColumnsOf<DayModel>;

  // A DATE declared as a number: its values are written as numbers, which a date must not be compared with.
  @model(DAYS)
  class MisdeclaredDayModel extends Base {
    @column.decimal({ primaryKey: true }) day?: string;
  }
  const MisdeclaredDay = MisdeclaredDayModel.asModel() as typeof MisdeclaredDayModel & ColumnsOf<MisdeclaredDayModel>;

  @model(SLOTS)
  class SlotModel extends Base {
    @column.text({ primaryKey: true }) day?: string;
    @column.bigint({ primaryKey: true }) seat?: bigint;
    @column.text() note?: string;
  }
  const Slot = SlotModel.asModel() as typeof SlotModel & ColumnsOf<SlotModel>;

  const tables = [ITEMS, KIDS, KEYED, WIDES, UNSIGNED, PAIRS, TAGS, CODES, GRADES, DAYS, SLOTS];
  const drop = async () => { for (const table of tables) await Base.execute(`DROP TABLE IF EXISTS ${table}`); };
  const bound = (values: string[]) => values as unknown as bigint[];

  beforeAll(() => Base.transaction(async () => {
    const [number, text] = kind === 'postgres' ? ['NUMERIC', 'TEXT'] : ['DECIMAL', 'VARCHAR(20)'];
    await drop();
    await Base.execute(`CREATE TABLE ${ITEMS} (pk BIGINT PRIMARY KEY, ref ${number}(20,0), big BIGINT, note ${text})`);
    await Base.execute(`CREATE TABLE ${KIDS} (pk BIGINT PRIMARY KEY, item_ref ${number}(20,0))`);
    await Base.execute(`CREATE TABLE ${KEYED} (id ${number}(20,0) PRIMARY KEY, note ${text})`);
    await Base.execute(`CREATE TABLE ${WIDES} (id ${number}(65,0) PRIMARY KEY)`);
    await Base.execute(`CREATE TABLE ${UNSIGNED} (pk BIGINT PRIMARY KEY, u BIGINT${kind === 'mysql' ? ' UNSIGNED' : ''})`);
    await Base.execute(`CREATE TABLE ${PAIRS} (a ${number}(20,0), b BIGINT, code ${number}(20,0), note ${text}, PRIMARY KEY (a, b))`);
    await Base.execute(`CREATE TABLE ${TAGS} (pk BIGINT PRIMARY KEY, a ${number}(20,0), b BIGINT)`);
    // An ENUM compares with a number by its index, not by its label.
    await Base.execute(`CREATE TABLE ${GRADES} (grade ${kind === 'mysql' ? "ENUM('30', '20', '10')" : 'TEXT'} PRIMARY KEY, note ${text})`);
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
    if (kind === 'mysql') {
      await Base.execute(`INSERT INTO ${UNSIGNED} (pk, u) VALUES (1, 18446744073709551615), (2, 18446744073709551614), (3, 9223372036854775809), (4, 9223372036854775808), (5, 1)`);
    }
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
    ['a BIGINT column, strings', async () => pks(await Item.find([['big', MINE]])), [1, 3]],
    ['findById', async () => (await Keyed.findById({ values: [[A], ['1']] })).map((row) => row.id).sort(), ['1', A]],
    ['a relation', async () => (await Promise.all((await Item.find([[Item.ref, MINE]], { order: Item.pk.asc() })).map((item) => item.kids))).map((kids) => pks(kids)), [[1], [3]]],
    ['a list of keys of one column', async () => pks(await Item.find([[[Item.ref], [[A], ['1']]]] as never)), [1, 3]],
    ['a range of a text and a bigint', async () => pks(await Item.find([[sql`${Item.ref} BETWEEN ? AND ?`, [A, BigInt(A)]]] as never)), [1]],
    ['dbCastIn()', async () => pks(await Item.find([['ref', dbCastIn(MINE, 'decimal')]] as never)), [1, 3]],
    ['a column that is not indexed', async () => (await Pair.find([[Pair.code, MINE]])).map((row) => row.code).sort(), ['1', A]],
    ['keys of two columns', async () => (await Pair.find([[[Pair.a, Pair.b], [[A, A], ['1', '1']]]] as never)).map((row) => row.a).sort(), ['1', A]],
    ['findById of two columns under a name for the table', async () => (await Pair.findById({ values: [[A, A], ['1', '1']] }, { tableName: `${PAIRS} AS x` })).map((row) => row.a).sort(), ['1', A]],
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
    ['updateMany by a BIGINT key, strings', () => mark(Item.big, [[A, 'x']]), '1:x 2:other 3:mine'],
    ['updateMany by a BIGINT key, bigints', () => mark(Item.big, [[BigInt(A) as never, 'x']]), '1:x 2:other 3:mine'],
    ['updateMany by a key of two columns', () => Item.updateMany([[[Item.ref, A], [Item.big, bound([A])[0]], [Item.note, 'x']]], { keyColumns: [Item.ref, Item.big] }), '1:x 2:other 3:mine'],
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
  onlyIf(kind === 'mysql')('returns the keys of a text column written as the texts of numbers', async () => {
    const codes = ['001', '1.0', '1e3', '9'.repeat(70), `1${'0'.repeat(65)}`, '0.0000000000000000000000000000000001', 'abc'];
    await Base.execute(`INSERT INTO ${CODES} (code) VALUES ('1'), ('1000'), ('0')`);
    const records = codes.map((code) => [[Code.code, code], [Code.note, 'x']]) as never;
    for (const options of [{}, { onConflict: Code.code, onConflictUpdate: [Code.note] }]) {
      const written = await Base.transaction(() => Code.createMany(records, { returning: true, ...options } as never));
      expect((written?.values ?? []).map((key) => String(key[0])).sort()).toEqual([...codes].sort());
    }
  });

  onlyIf(kind === 'mysql')('returns the keys of an ENUM column written as the texts of numbers', async () => {
    for (const options of [{}, { onConflict: Grade.grade, onConflictUpdate: [Grade.note] }]) {
      const written = await Base.transaction(() => Grade.createMany([[[Grade.grade, '10'], [Grade.note, 'x']], [[Grade.grade, '30'], [Grade.note, 'x']]] as never, { returning: true, ...options } as never));
      expect((written?.values ?? []).map((key) => String(key[0])).sort()).toEqual(['10', '30']);
      if (!('onConflict' in options)) await Base.execute(`UPDATE ${GRADES} SET note = 'y'`);
    }
  });


  onlyIf(kind === 'mysql')('returns the keys of a DATE column written in different forms', async () => {
    const rows = [[[Day.day, '2024-01-04'], [Day.note, 'x']], [[Day.day, '240105'], [Day.note, 'x']]] as never;
    for (const options of [{}, { onConflict: Day.day, onConflictUpdate: [Day.note] }]) {
      const written = await Base.transaction(() => Day.createMany(rows, { returning: true, ...options } as never));
      expect(written?.values).toHaveLength(2);
      if (!('onConflict' in options)) await Base.execute(`UPDATE ${DAYS} SET note = 'y'`);
    }
    expect((await Base.transaction(() => Day.updateMany(rows, { keyColumns: Day.day, returning: true })))?.values).toHaveLength(2);
  });

  onlyIf(kind === 'mysql')('returns the key of one row of a DATE and a number', async () => {
    const row = [[[Slot.day, '240105'], [Slot.seat, 1], [Slot.note, 'x']]] as never;
    for (const options of [{}, { onConflict: [Slot.day, Slot.seat], onConflictUpdate: [Slot.note] }]) {
      const written = await Base.transaction(() => Slot.createMany(row, { returning: true, ...options } as never));
      expect(written?.values).toHaveLength(1);
    }
  });

  onlyIf(kind === 'mysql')('reads a date of one row of columns declared as numbers as the date it writes', async () => {
    @model(SLOTS)
    class MisdeclaredSlotModel extends Base {
      @column.decimal({ primaryKey: true }) day?: string;
      @column.bigint({ primaryKey: true }) seat?: bigint;
    }
    const MisdeclaredSlot = MisdeclaredSlotModel.asModel() as typeof MisdeclaredSlotModel & ColumnsOf<MisdeclaredSlotModel>;
    await Base.execute(`INSERT INTO ${SLOTS} (day, seat) VALUES ('2024-01-03', 1), ('2024-01-04', 2)`);
    expect(await MisdeclaredSlot.findById({ values: [['240103', 1]] }, { tableName: SLOTS })).toHaveLength(1);
    await Base.execute(`INSERT INTO ${DAYS} (day) VALUES ('2024-01-03'), ('2024-01-04')`);
    expect(await MisdeclaredDay.count([['? IN (day, day)', '240103']] as never)).toBe(1);
  });

  onlyIf(kind === 'mysql')('reads a two-digit year of a YEAR column declared as a number as the year it writes', async () => {
    const years = `num_years_${suffix}`;
    @model(years)
    class YearModel extends Base {
      @column.decimal({ primaryKey: true }) year?: string;
    }
    const Year = YearModel.asModel() as typeof YearModel & ColumnsOf<YearModel>;
    await Base.execute(`DROP TABLE IF EXISTS ${years}`);
    await Base.execute(`CREATE TABLE ${years} (year YEAR PRIMARY KEY)`);
    await Base.execute(`INSERT INTO ${years} (year) VALUES (1970), (2000), (2024)`);
    const found = async (condition: unknown) => (await Year.find([condition] as never)).map((row) => String(row.year)).sort();
    expect(await found([Year.year, ['70', '00']])).toEqual(['1970', '2000']);
    await Base.transaction(() => Year.delete([[sql`${Year.year} NOT IN (?)`, ['70', '00']]] as never));
    expect(Number(((await Base.execute(`SELECT COUNT(*) AS c FROM ${years}`)).rows[0] as { c: unknown }).c)).toBe(2);
    await Base.execute(`DROP TABLE ${years}`);
  });

  onlyIf(kind === 'mysql')('does not read a long number beside a short one as naming a year', async () => {
    const fines = `num_fines_${suffix}`;
    @model(fines)
    class FineModel extends Base {
      @column.decimal({ primaryKey: true }) amount?: string;
    }
    const Fine = FineModel.asModel() as typeof FineModel & ColumnsOf<FineModel>;
    await Base.execute(`DROP TABLE IF EXISTS ${fines}`);
    await Base.execute(`CREATE TABLE ${fines} (amount DECIMAL(40,20) PRIMARY KEY)`);
    await Base.execute(`INSERT INTO ${fines} (amount) VALUES (2024), (5)`);
    expect(await Fine.find([[Fine.amount, ['2024.00000000000000000001', '5']]])).toHaveLength(1);
    await Base.execute(`DROP TABLE ${fines}`);
  });

  onlyIf(kind === 'mysql')('reads a list of a DATE column declared as a number as the dates it writes', async () => {
    await Base.execute(`INSERT INTO ${DAYS} (day) VALUES ('2024-01-03'), ('2024-01-04'), ('2024-01-05')`);
    const days = async (condition: unknown) => (await Day.find([condition] as never)).map((row) => String(row.day).slice(0, 10)).sort();
    const listed = [MisdeclaredDay.day, ['240103', '2024-01-05']];
    expect(await days(listed)).toEqual(['2024-01-03', '2024-01-05']);
    await Base.transaction(() => MisdeclaredDay.delete([[sql`${MisdeclaredDay.day} NOT IN (?)`, ['240103', '2024-01-05']]] as never));
    expect(await days([Day.note, null])).toEqual(['2024-01-03', '2024-01-05']);
  });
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
  onlyIf(kind === 'mysql').each<[string, () => unknown[], number[]]>([
    ['a sum', () => [`${Item.pk} + ${Item.ref} IN (?) AND ${Item.note} = ?`, [['2', '3'], 'mine']], []],
    ['a difference', () => [`${Item.ref} - ${Item.pk} IN (?) AND ${Item.note} = ?`, [['-2', '7'], 'mine']], [3]],
    ['a value in a sum', () => [`5 + ? IN (${Item.pk}, ${Item.big}) AND ${Item.note} = ?`, ['1', 'mine']], []],
    ['a negation of a list, followed by IS', () => [`${Item.ref} NOT IN (?) IS FALSE AND ${Item.note} = ?`, [MINE, 'mine']], [1, 3]],
  ])('reads the rows of the expression only: %s', async (_way, condition, expected) => {
    expect(pks(await Item.find([condition()] as never))).toEqual(expected);
  });

  it('writes no row for an empty list compared with columns, beside another condition', async () => {
    await Base.transaction(() => Item.delete([[`? IN (${Item.ref}, ${Item.big})`, []], [Item.note, 'mine']] as never));
    expect(await notes()).toBe('1:mine 2:other 3:mine');
  });

  // A key compared column with column is rounded to what a DECIMAL holds: digits no column holds name no key.
  onlyIf(kind === 'mysql')('writes and reads no row for a key no DECIMAL column holds', async () => {
    await Base.execute(`INSERT INTO ${PAIRS} (a, b, code, note) VALUES (0, 7, 0, 'zero')`);
    const tiny = `0.${'0'.repeat(30)}1`;
    const nines = '9'.repeat(100);
    const keys = [[tiny, '7'], ['1', '1'], ['0', nines]];
    expect((await Pair.findById({ values: keys })).map((row) => row.code)).toEqual(['1']);
    expect((await Pair.find([[[Pair.a, Pair.b], keys]] as never)).map((row) => row.code)).toEqual(['1']);
    await Base.transaction(() => Pair.updateMany([[[Pair.a, tiny], [Pair.b, '7'], [Pair.note, 'x']], [[Pair.a, '0'], [Pair.b, nines], [Pair.note, 'y']]] as never, { keyColumns: [Pair.a, Pair.b] }));
    await Base.transaction(() => Item.updateMany([[[Item.ref, tiny], [Item.note, 'x']]] as never, { keyColumns: Item.ref }));
    // With an index of the column, MySQL refuses the value.
    await Base.transaction(() => Item.updateMany([[[Item.ref, nines], [Item.note, 'y']]] as never, { keyColumns: Item.ref })).catch((e: Error) => expect(e.message).toContain('Incorrect decimal value'));
    expect((await Pair.find([[Pair.note, ['x', 'y']]])).length).toBe(0);
    expect(await notes()).toBe('1:mine 2:other 3:mine');
  });

  // With a middleware, createMany writes VALUES, and its RETURNING is read back by the list of its keys.
  onlyIf(kind === 'mysql')('returns the keys of the written rows only of a write of VALUES', async () => {
    const remove = DBModel.use(DBModel.createMiddleware({ execute: async function (next, text, params) { return next(text, params); } }));
    try {
      for (const options of [{}, { onConflict: Keyed.id, onConflictUpdate: [Keyed.note] }]) {
        if (!('onConflict' in options)) await Base.transaction(() => Keyed.delete([[Keyed.id, MINE]]));
        const written = await Base.transaction(() => Keyed.createMany([[[Keyed.id, A], [Keyed.note, 'x']], [[Keyed.id, '1'], [Keyed.note, 'x']]], { returning: true, ...options } as never));
        expect((written?.values ?? []).map((key) => String(key[0])).sort()).toEqual(['1', A]);
      }
    } finally {
      remove();
    }
  });

  onlyIf(kind === 'mysql')('reads a list whose text holds parentheses or fixed values, and a value compared with columns', async () => {
    const codes = async (conditions: unknown) => (await Pair.find(conditions as never)).map((row) => row.code).sort();
    expect(await codes([[`(${Pair.code}) IN (?)`, MINE]])).toEqual(['1', A]);
    expect(await codes([[`${Pair.code} IN (?, ?, 0)`, MINE]])).toEqual(['1', A]);
    expect(await codes([[`${Pair.code} IN (?, 0)`, A]])).toEqual([A]);
    expect(await codes([[`? IN (${Pair.code}, ${Pair.a})`, A]])).toEqual([A]);
    expect(await codes([[`? IN (${Pair.code}) OR ? IN (${Pair.a}, ${Pair.code})`, [A, '1']]])).toEqual(['1', A]);
  });

  onlyIf(kind === 'mysql')('reads a list written among other placeholders, and a column of a joined table', async () => {
    expect(pks(await Item.find([[`${Item.ref} IN (?) AND ${Item.note} = ?`, [MINE, 'mine']]] as never))).toEqual([1, 3]);
    expect(pks(await Item.find([[`${Item.note} <> ? AND ${Item.ref} NOT IN (?)`, ['far', MINE]]] as never))).toEqual([2]);
    const joined = { join: `INNER JOIN ${PAIRS} ON ${PAIRS}.a = ${ITEMS}.ref`, select: `${ITEMS}.*` };
    expect(pks(await Item.find([[Pair.code, MINE]] as never, joined))).toEqual([1, 3]);
  });

  onlyIf(kind === 'mysql')('compares a value no column holds with none of the rows', async () => {
    await Base.execute(`INSERT INTO ${WIDES} (id) VALUES (0), (${'9'.repeat(65)})`);
    const ids = async (values: unknown[]) => (await Wide.find([[Wide.id, values as string[]]])).map((row) => row.id).sort();
    for (const none of ['1e-31', `0.${'0'.repeat(100)}1`, `1${'0'.repeat(65)}`, '9'.repeat(100), '1e1000000', 1e-7, 1e66]) {
      expect(await ids([none, '2']), String(none)).toEqual(['2']);
    }
    expect(await ids(['1e39', 1e21, '9'.repeat(65)])).toEqual([WIDE, '9'.repeat(65)].sort());
    expect((await Wide.find([entry(Wide.id.notIn(['1e-31', '9'.repeat(100)]))])).length).toBe(5);
  });

  onlyIf(kind === 'mysql')('finds a value of 40 digits and one of 28 decimals in one list', async () => {
    const ids = (rows: { id?: string }[]) => rows.map((row) => row.id).sort();
    expect(ids(await Wide.find([[Wide.id, [WIDE, DEEP, '1']]]))).toEqual(['1', WIDE]);
    expect(ids(await Wide.find([entry(Wide.id.notIn([WIDE, DEEP]))]))).toEqual(['1', '2']);
  });

  onlyIf(kind === 'mysql')('reads and deletes the rows of BIGINT values among texts, numbers and NULL', async () => {
    const mixed = (big: string) => [big, 1, null] as unknown as bigint[];
    expect(pks(await Item.find([['big', mixed(A)]]))).toEqual([1, 3]);
    const unsigned = mixed('18446744073709551614');
    // 2^63 and above read as no `bigint` column value; only the keys are read.
    const keys = { select: 'pk' };
    expect(pks(await Unsigned.find([[Unsigned.u, unsigned]], keys))).toEqual([2, 5]);
    await Base.transaction(() => Unsigned.delete([[Unsigned.u, mixed('9223372036854775809')]]));
    // 9223372036854775809 and 1 are deleted; 2^63, one below it, stays.
    expect(pks(await Unsigned.find([], keys))).toEqual([1, 2, 4]);
  });

  onlyIf(kind === 'mysql' && indexed)('uses the index of the column', async () => {
    const sent: [string, unknown[]][] = [];
    const remove = DBModel.use(DBModel.createMiddleware({
      execute: async function (next, text, params) {
        sent.push([text, params ?? []]);
        return next(text, params);
      },
    }));
    try {
      await Item.find([[Item.ref, MINE]]);
    } finally {
      remove();
    }
    const [text, params] = sent[sent.length - 1];
    expect(text).toContain('IN (?, ?)');
    const plan = (await Base.execute(`EXPLAIN ${text}`, params)).rows[0] as { key: string; type: string };
    expect([plan.key, plan.type]).toEqual([`${ITEMS}_ref`, 'range']);
  });
});

// A column MySQL holds as a text, declared as a number: a list finds the rows of its texts only, as without the declaration.
const TEXTS = ['001', '1', '1.0', '2', '1e0', ' 1', 'ORD-1'];
const TEXT_TYPES = ['VARCHAR(40)', 'CHAR(40)', 'ENUM(\'001\', \'1\', \'1.0\', \'2\', \'1e0\', \' 1\', \'ORD-1\')'];
const DECLARED = ['decimal', 'bigint'] as const;

describe.skipIf(skipIntegrationTests).each(TEXT_TYPES.flatMap((type) => [false, true].flatMap((indexed) => DECLARED.map((decl) => [type, indexed, decl] as const))))(
  'a text column %s, indexed: %s, declared %s',
  (type, indexed, decl) => {
    const Base = DBModel.createDBBase(mysqlConfig);
    const table = `num_texts_${process.pid}_${TEXT_TYPES.indexOf(type)}_${indexed ? 'i' : 'n'}_${decl}`;
    const declared = column[decl] as typeof column.decimal;

    @model(table)
    class CodeModel extends Base {
      @declared({ primaryKey: true }) code?: never;
      @column.bigint({ primaryKey: true }) g?: bigint;
      @column.bigint() n?: bigint;
      @column.text() note?: string;
    }
    const Code = CodeModel.asModel() as typeof CodeModel & ColumnsOf<CodeModel>;

    beforeAll(() => Base.transaction(async () => {
      await Base.execute(`DROP TABLE IF EXISTS ${table}`);
      await Base.execute(`CREATE TABLE ${table} (code ${type}, g INT, n INT PRIMARY KEY, note VARCHAR(10)${indexed ? ', KEY (code, g)' : ''})`);
    }));
    beforeEach(() => Base.transaction(async () => {
      await Base.execute(`DELETE FROM ${table}`);
      await Base.execute(`INSERT INTO ${table} VALUES ${TEXTS.map(() => '(?, 1, ?, \'-\')').join(', ')}`, TEXTS.flatMap((text, i) => [text, i]));
    }));
    afterAll(() => Base.transaction(() => Base.execute(`DROP TABLE IF EXISTS ${table}`)));

    const texts = async (where: string) => (await Base.execute(`SELECT n FROM ${table} WHERE ${where} ORDER BY n`)).rows.map((row) => TEXTS[Number((row as { n: number }).n)]);
    const all = () => texts('1 = 1');
    const list: never[] = ['001', '2'] as never[];
    const others = ['1', '1.0', '1e0', ' 1', 'ORD-1'];
    const code = () => Code.code as never;

    it.each<[string, () => unknown[], string[]]>([
      ['a list', () => [code(), list], ['001', '2']],
      ['dbIn()', () => [code(), dbIn(list)], ['001', '2']],
      ['IN (?, ?)', () => [`${Code.code} IN (?, ?)`, list], ['001', '2']],
      ['? IN (column, column)', () => [`? IN (${Code.code}, ${Code.code})`, '001'], ['001']],
      ['NOT IN (?)', () => [sql`${Code.code} NOT IN (?)`, list], others],
      ['BETWEEN', () => [sql`${Code.code} BETWEEN ? AND ?`, ['001', '1']], type.startsWith('ENUM') ? ['001', '1'] : ['001', '1']],
      ['a tuple of one column', () => [[Code.code], list.map((v) => [v])], ['001', '2']],
      ['a tuple of two columns', () => [[Code.code, Code.g], list.map((v) => [v, 1])], ['001', '2']],
    ])('deletes the rows of the texts only by %s', async (_way, condition, gone) => {
      await Base.transaction(() => Code.delete([condition()] as never));
      expect(await all()).toEqual(TEXTS.filter((text) => !gone.includes(text)));
    });

    it('writes the rows of the texts only, by an update and by updateMany', async () => {
      await Base.transaction(() => Code.update([[code(), list]], [[Code.note, 'x']]));
      expect(await texts("note = 'x'")).toEqual(['001', '2']);
      await Base.transaction(() => Code.updateMany([[[code(), '1'], [Code.note, 'y']]] as never, { keyColumns: code() }));
      expect(await texts("note = 'y'")).toEqual(['1']);
      await Base.transaction(() => Code.updateMany(list.map((v) => [[code(), v], [Code.g, 1], [Code.note, 'z']]) as never, { keyColumns: [code(), Code.g] as never }));
      expect(await texts("note = 'z'")).toEqual(['001', '2']);
    });

    // A value of another text is no integer, so only a column declared decimal reads these rows.
    onlyIf(decl !== 'bigint')('reads the rows of the texts only, by a list and by their keys', async () => {
      const read = async (rows: Promise<unknown[]>) => (await rows).map((row) => TEXTS[(row as { n: number }).n]).sort();
      expect(await read(Code.find([[code(), list]]))).toEqual(['001', '2']);
      expect(await read(Code.findById({ values: list.map((v) => [v, 1]) }))).toEqual(['001', '2']);
      const written = await Base.transaction(() => Code.update([[code(), list]], [[Code.note, 'x']], { returning: true }));
      expect((written?.values ?? []).map((key) => String(key[0])).sort()).toEqual(['001', '2']);
    });
  },
);

// A BIGINT list of texts, around 2^53, where DOUBLE stops telling integers apart.
describe.skipIf(skipIntegrationTests).each([false, true])('a BIGINT list of texts around 2^53, indexed: %s', (indexed) => {
  const Base = DBModel.createDBBase(mysqlConfig);
  const table = `num_edge_${process.pid}_${indexed ? 'i' : 'n'}`;
  const VALUES = ['1', '7', '-7', '9007199254740991', '9007199254740992', '9007199254740993', '9007199254740994', '-9007199254740992', '-9007199254740993'];

  @model(table)
  class EdgeModel extends Base {
    @column.bigint({ primaryKey: true }) v?: bigint;
  }
  const Edge = EdgeModel.asModel() as typeof EdgeModel & ColumnsOf<EdgeModel>;

  beforeAll(() => Base.transaction(async () => {
    await Base.execute(`DROP TABLE IF EXISTS ${table}`);
    await Base.execute(`CREATE TABLE ${table} (v BIGINT${indexed ? ' PRIMARY KEY' : ''})`);
    await Base.execute(`INSERT INTO ${table} VALUES ${VALUES.map((v) => `(${v})`).join(', ')}`);
  }));
  afterAll(() => Base.transaction(() => Base.execute(`DROP TABLE IF EXISTS ${table}`)));

  it.each<[string[], string[]]>([
    [['1', '007'], ['1', '7']],
    [[' 1', '-7'], ['-7', '1']],
    [['+1', '9007199254740991'], ['1', '9007199254740991']],
    [['9007199254740992', '1'], ['1', '9007199254740992']],
    [['9007199254740993', '1'], ['1', '9007199254740993']],
    [['-9007199254740993', '7'], ['-9007199254740993', '7']],
    [['-9007199254740992', '1.0'], ['-9007199254740992', '1']],
  ])('finds the rows of %j only', async (list, rows) => {
    const found = await Edge.find([[Edge.v, list as never]]);
    expect(found.map((row) => String(row.v)).sort()).toEqual([...rows].sort());
  });
});
