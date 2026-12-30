/** What is written is what is read back, and what is asked for is what is returned (SQLite). */
import 'reflect-metadata';
import { beforeEach, describe, expect, it } from 'vitest';
import { DBModel, belongsTo, column, formatLocalDate, hasOne, model, sql } from '../../src';
import type { ColumnsOf } from '../../src';
import { postgresTypeCast } from '../../src/drivers/PostgresSqlBuilder';
import { pgArrayParse } from '../../src/drivers/PostgresHelper';

const Base = DBModel.createDBBase({ database: ':memory:', driver: 'sqlite', max: 1 } as never);

@model('sv_row')
class RowModel extends Base {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
  @column.numericArray() ratios?: (number | null)[];
  @column.bigint() owner?: bigint;
  @hasOne(() => [Row.id, Log.row_id], { order: () => Log.at.desc() })
  declare latest: Promise<LogModel | null>;
}
const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;

@model('sv_log')
class LogModel extends Base {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() row_id?: bigint;
  @column.bigint() at?: bigint;
  @belongsTo(() => [Log.at, Row.owner], { order: () => Row.id.asc() })
  declare firstRow: Promise<RowModel | null>;
}
const Log = LogModel as typeof LogModel & ColumnsOf<LogModel>;

beforeEach(async () => {
  for (const t of ['sv_row', 'sv_log']) await Base.execute(`DROP TABLE IF EXISTS ${t}`);
  await Base.execute('CREATE TABLE sv_row (id INTEGER PRIMARY KEY, name TEXT NOT NULL, ratios TEXT, owner INTEGER)');
  await Base.execute('CREATE TABLE sv_log (id INTEGER PRIMARY KEY, row_id INTEGER, at INTEGER)');
  Base.setLimitConfig({ findHardLimit: null, hasManyHardLimit: null });
});

// @verifies COL-2-01
it('a numeric array keeps its fractions and its nulls', async () => {
  await Base.transaction(() => Row.create([[Row.id, 1], [Row.name, 'a'], [Row.ratios, [1.5, 2.75, null, 3]]] as never));
  expect((await Row.findOne([[Row.id, 1]]))!.ratios).toEqual([1.5, 2.75, null, 3]);
});

// @verifies REL-2, REL-3-01
it('a to-one relation is the first row of its order', async () => {
  await Base.execute("INSERT INTO sv_row VALUES (1, 'a', NULL, 7), (2, 'b', NULL, 7)");
  await Base.execute('INSERT INTO sv_log VALUES (1, 1, 5), (2, 1, 7), (3, 1, 6)');
  expect((await (await Row.findOne([[Row.id, 1]]))!.latest)!.id).toBe(2n);
  expect((await (await Log.findOne([[Log.id, 2]]))!.firstRow)!.id).toBe(1n);
});

// @verifies COND-3-01, LIMIT-1
describe('find with limit 0', () => {
  it('returns nothing, with a hard limit or without', async () => {
    await Base.execute("INSERT INTO sv_row VALUES (1, 'a', NULL, 7), (2, 'b', NULL, 7)");
    expect(await Row.find([], { limit: 0 })).toEqual([]);
    Base.setLimitConfig({ findHardLimit: 10 });
    expect(await Row.find([], { limit: 0 })).toEqual([]);
  });
});

// @verifies CRUD-5-01
describe('onConflictIgnore', () => {
  const ignore = { onConflict: Row.id, onConflictIgnore: true } as never;
  it('skips the conflicting row only', async () => {
    await Base.transaction(() => Row.createMany([[[Row.id, 1], [Row.name, 'a']]] as never));
    await Base.transaction(() => Row.createMany([[[Row.id, 1], [Row.name, 'x']], [[Row.id, 2], [Row.name, 'b']]] as never, ignore));
    await Base.transaction(() => Row.create([[Row.id, 1], [Row.name, 'y']] as never, ignore));
    expect((await Row.find([], { order: 'id' })).map((r) => r.name)).toEqual(['a', 'b']);
  });
  it('does not hide another violation', async () => {
    await expect(Base.transaction(() => Row.create([[Row.id, 3], [Row.name, null]] as never, ignore))).rejects.toThrow(/NOT NULL/);
    await expect(Base.transaction(() => Row.createMany(
      [[[Row.id, 3], [Row.name, null]], [[Row.id, 4], [Row.name, null]]] as never, ignore,
    ))).rejects.toThrow(/NOT NULL/);
  });
});

// @verifies COL-2-01
describe('a PostgreSQL array literal', () => {
  it.each([
    [['']], [['a', '']], [['null', 'NULL', 'Null']], [[' a ', '\tb\n']], [['a,b', '{c}', '"d"', '\\e', "f'g"]], [['plain']],
  ])('holds the strings %j', (values) => {
    const literal = postgresTypeCast.serializeArray(values) as string;
    expect(pgArrayParse(literal)).toEqual(values);
    // Every string element is quoted, so none is read as NULL or trimmed
    expect(literal.startsWith('{"')).toBe(true);
  });
  it('keeps null, numbers and booleans as they were', () => {
    expect(postgresTypeCast.serializeArray([null, 1.5, true])).toBe('{NULL,1.5,true}');
  });
});

// @verifies COND-4-01
it('a LIKE pattern matches its special characters literally when the condition names the escape', async () => {
  await Base.execute("INSERT INTO sv_row VALUES (1, '50% off', NULL, 7), (2, '500 off', NULL, 7), (3, 'a_b\\c', NULL, 7)");
  const like = async (text: string) => (await Row.find(
    [[sql`${Row.name} LIKE ? ESCAPE '\\'`, DBModel.makeLikeString(text)]] as never,
  )).map((r) => r.id);
  expect(await like('50%')).toEqual([1n]);
  expect(await like('_b\\')).toEqual([3n]);
});

// @verifies COND-6-01
describe('an undefined condition value', () => {
  class Kinds extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() t?: string;
    @column.datetime() at?: string;
    @column.date() d?: string;
    @column.uuid() u?: string;
    @column.boolean() b?: boolean;
    @column.bigint() n?: bigint;
    @column.decimal() m?: string;
    @column.json<unknown>() j?: unknown;
  }
  model('sv_kinds')(Kinds);
  const cols = Kinds as unknown as Record<string, never>;
  it.each(['t', 'at', 'd', 'u', 'b', 'n', 'm', 'j'])('names no row of a %s column that is null; null names it', async (name) => {
    await Base.execute('DROP TABLE IF EXISTS sv_kinds');
    await Base.execute('CREATE TABLE sv_kinds (id INTEGER PRIMARY KEY, t TEXT, at TEXT, d TEXT, u TEXT, b INTEGER, n INTEGER, m TEXT, j TEXT)');
    await Base.execute('INSERT INTO sv_kinds (id) VALUES (1)');
    await Base.transaction(() => Kinds.delete([[cols[name], undefined]] as never));
    expect(await Kinds.count([])).toBe(1);
    expect(await Kinds.count([[cols[name], null]] as never)).toBe(1);
  });
});

// @verifies COL-10
describe('a value that a text column refuses', () => {
  class Texts extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() t?: string;
    @column.uuid() u?: string;
  }
  model('sv_texts')(Texts);
  const { id, t, u } = Texts as unknown as ColumnsOf<Texts>;
  const at = new Date('2024-06-15T10:30:00.000Z');

  // COL-10: the failure names the family of the column and what it takes. The table is not made, so a statement that is sent fails otherwise
  it.each([
    ['a Date', 'text', t, at, '@column.text(), which takes a text'],
    ['an object', 'text', t, { a: 1 }, '@column.text(), which takes a text'],
    ['a Date', 'uuid', u, at, '@column.uuid(), which takes a text'],
    ['an object', 'uuid', u, { a: 1 }, '@column.uuid(), which takes a text'],
  ])('%s in a %s column fails before the statement is sent, whichever way it is written', async (_kind, _family, col, value, instead) => {
    const row = [[id, 1], [col, value]];
    const writes: (() => Promise<unknown>)[] = [
      () => Texts.create(row as never),
      () => Texts.createMany([row] as never),
      () => Texts.update([[id, 1]] as never, [[col, value]] as never),
      () => Texts.updateMany([row] as never, { keyColumns: id }),
    ];
    for (const write of writes) await expect(Base.transaction(write)).rejects.toThrow(instead);
  });
});

// @verifies COL-8-1
describe('a value of another type than the column declares', () => {
  class Odd extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() n?: bigint;
    @column.datetime() at?: string;
    @column.date() d?: string;
    @column.boolean() b?: boolean;
    @column.text() t?: string;
    @column.passthrough() p?: unknown;
  }
  model('sv_odd')(Odd);
  const { id } = Odd as unknown as ColumnsOf<Odd>;
  // The columns of the table have no type, so SQLite keeps a value as it is given.
  beforeEach(async () => {
    await Base.execute('DROP TABLE IF EXISTS sv_odd');
    await Base.execute('CREATE TABLE sv_odd (id INTEGER PRIMARY KEY, n, at, d, b, t, p)');
    await Base.execute("INSERT INTO sv_odd VALUES (1, 7, '2024-06-15 10:30:00', '2024-06-15', 1, 'x', 'y')");
  });

  // src/scp/coltype.ts@a93f47ca lines 274-320: an integer, a datetime and a boolean column throw
  it.each([['n', "'abc'"], ['at', '1.5'], ['b', "'maybe'"]])('fails in the column %s', async (name, value) => {
    await Base.execute(`INSERT INTO sv_odd (id, ${name}) VALUES (2, ${value})`);
    expect(await Odd.findOne([[id, 1]] as never)).toMatchObject({ n: 7n, at: '2024-06-15 10:30:00', d: '2024-06-15', b: true });
    await expect(Odd.findOne([[id, 2]] as never)).rejects.toThrow(/materialize/);
  });

  // src/decorators.ts@a93f47ca lines 425-428 (a text), 725-728 (a date: the day of the milliseconds) and 901 (passthrough)
  it.each([['t', '1.5', '1.5'], ['d', '1718452800000.0', formatLocalDate(new Date(1718452800000))], ['p', '1.5', 1.5]])(
    'is read as %s holds it', async (name, value, read) => {
      await Base.execute(`INSERT INTO sv_odd (id, ${name}) VALUES (2, ${value})`);
      expect(await Odd.findOne([[id, 2]] as never)).toMatchObject({ [name]: read });
    });
});
