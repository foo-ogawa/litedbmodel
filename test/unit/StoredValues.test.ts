/** What is written is what is read back, and what is asked for is what is returned (SQLite). */
import 'reflect-metadata';
import { beforeEach, describe, expect, it } from 'vitest';
import { DBModel, belongsTo, column, hasOne, model, sql } from '../../src';
import type { ColumnsOf } from '../../src';
import { postgresTypeCast } from '../../src/drivers/PostgresSqlBuilder';
import { pgArrayParse } from '../../src/drivers/PostgresHelper';

const Base = DBModel.createDBBase({ database: ':memory:', driver: 'sqlite', max: 1 } as never);

@model('sv_row')
class RowModel extends Base {
  @column.number({ primaryKey: true }) id?: number;
  @column.text() name?: string;
  @column.numericArray() ratios?: (number | null)[];
  @column.number() owner?: number;
  @hasOne(() => [Row.id, Log.row_id], { order: () => Log.at.desc() })
  declare latest: Promise<LogModel | null>;
}
const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;

@model('sv_log')
class LogModel extends Base {
  @column.number({ primaryKey: true }) id?: number;
  @column.number() row_id?: number;
  @column.number() at?: number;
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

it('a numeric array keeps its fractions and its nulls', async () => {
  await Base.transaction(() => Row.create([[Row.id, 1], [Row.name, 'a'], [Row.ratios, [1.5, 2.75, null, 3]]] as never));
  expect((await Row.findOne([[Row.id, 1]]))!.ratios).toEqual([1.5, 2.75, null, 3]);
});

it('a to-one relation is the first row of its order', async () => {
  await Base.execute("INSERT INTO sv_row VALUES (1, 'a', NULL, 7), (2, 'b', NULL, 7)");
  await Base.execute('INSERT INTO sv_log VALUES (1, 1, 5), (2, 1, 7), (3, 1, 6)');
  expect((await (await Row.findOne([[Row.id, 1]]))!.latest)!.id).toBe(2);
  expect((await (await Log.findOne([[Log.id, 2]]))!.firstRow)!.id).toBe(1);
});

describe('find with limit 0', () => {
  it('returns nothing, with a hard limit or without', async () => {
    await Base.execute("INSERT INTO sv_row VALUES (1, 'a', NULL, 7), (2, 'b', NULL, 7)");
    expect(await Row.find([], { limit: 0 })).toEqual([]);
    Base.setLimitConfig({ findHardLimit: 10 });
    expect(await Row.find([], { limit: 0 })).toEqual([]);
  });
});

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

// @verifies FR-704
it('a LIKE pattern matches its special characters literally when the condition names the escape', async () => {
  await Base.execute("INSERT INTO sv_row VALUES (1, '50% off', NULL, 7), (2, '500 off', NULL, 7), (3, 'a_b\\c', NULL, 7)");
  const like = async (text: string) => (await Row.find(
    [[sql`${Row.name} LIKE ? ESCAPE '\\'`, DBModel.makeLikeString(text)]] as never,
  )).map((r) => r.id);
  expect(await like('50%')).toEqual([1]);
  expect(await like('_b\\')).toEqual([3]);
});

describe('an undefined condition value', () => {
  class Kinds extends Base {
    @column.number({ primaryKey: true }) id?: number;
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
