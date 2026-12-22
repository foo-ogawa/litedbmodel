/** What SQLite is given is what is read back, and what is asked for is what is returned. */
import 'reflect-metadata';
import { beforeEach, describe, expect, it } from 'vitest';
import { DBModel, column, hasOne, model, sql } from '../../src';
import type { ColumnsOf } from '../../src';
import { pgArrayParse } from '../../src/drivers/PostgresHelper';
import { postgresTypeCast } from '../../src/drivers/PostgresSqlBuilder';

const Base = DBModel.createDBBase({ database: ':memory:', driver: 'sqlite' });

@model('sv_item')
class ItemModel extends Base {
  @column.number({ primaryKey: true }) id?: number;
  @column() name?: string;
  @column.numericArray() ratios?: (number | null)[];
  @column.stringArray() tags?: string[];
  @column.json<unknown>() info?: unknown;
  @column.datetime() at?: Date;
  @column.custom((v) => v, (v) => v) raw?: unknown;
  @hasOne(() => [Item.id, Note.item], { order: () => Note.rank.desc() })
  declare top: Promise<NoteModel | null>;
}
const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

@model('sv_note')
class NoteModel extends Base {
  @column.number({ primaryKey: true }) id?: number;
  @column.number() item?: number;
  @column.number() rank?: number;
}
const Note = NoteModel as typeof NoteModel & ColumnsOf<NoteModel>;

beforeEach(async () => {
  for (const t of ['sv_item', 'sv_note']) await Base.execute(`DROP TABLE IF EXISTS ${t}`);
  await Base.execute('CREATE TABLE sv_item (id INTEGER PRIMARY KEY, name TEXT NOT NULL, ratios TEXT, tags TEXT, info TEXT, at TEXT, raw TEXT)');
  await Base.execute('CREATE TABLE sv_note (id INTEGER PRIMARY KEY, item INTEGER, rank INTEGER)');
  Base.setLimitConfig({ findHardLimit: null });
});
const insert = (id: number, name: string | null) => [[Item.id, id], [Item.name, name]] as never;

it('a numeric array keeps its fractions and nulls', async () => {
  await Base.transaction(() => Item.create([[Item.id, 1], [Item.name, 'a'], [Item.ratios, [0.5, null, 2]]]));
  expect((await Item.findOne([[Item.id, 1]]))!.ratios).toEqual([0.5, null, 2]);
});

it('arrays and JSON are read by the rules of the model\'s own database, whichever was opened last', async () => {
  await Base.transaction(() => Item.create([[Item.id, 1], [Item.name, 'a'], [Item.tags, ['x', 'y']], [Item.info, { k: [1] }]]));
  DBModel.createDBBase({ database: 'unused', driver: 'postgres' }).getDriverType();
  const item = (await Item.findOne([[Item.id, 1]]))!;
  expect([item.tags, item.info]).toEqual([['x', 'y'], { k: [1] }]);
});

it('a custom conversion is given the value alone', () => {
  const seen: unknown[][] = [];
  class Custom extends Base {
    @column.custom((...args: unknown[]) => { seen.push(args); return args[0]; }) c?: unknown;
  }
  model('sv_custom')(Custom);
  const row = new Custom();
  row.c = 1;
  row.typeCastFromDB();
  expect(seen).toEqual([[1]]);
});

it('a hasOne of several rows is the first in its order', async () => {
  await Base.transaction(() => Item.create(insert(1, 'a')));
  await Base.execute('INSERT INTO sv_note VALUES (1, 1, 10), (2, 1, 30), (3, 1, 20)');
  expect((await (await Item.findOne([[Item.id, 1]]))!.top)!.id).toBe(2);
});

it('limit 0 returns nothing under a hard limit', async () => {
  await Base.transaction(() => Item.create(insert(1, 'a')));
  Base.setLimitConfig({ findHardLimit: 5 });
  expect(await Item.find([], { limit: 0 })).toEqual([]);
});

describe('onConflictIgnore', () => {
  const ignore = { onConflict: Item.id, onConflictIgnore: true };
  it('skips the row that conflicts', async () => {
    await Base.transaction(() => Item.create(insert(1, 'a')));
    await Base.transaction(() => Item.createMany([insert(1, 'b'), insert(2, 'c')], ignore));
    expect((await Item.find([], { order: 'id' })).map((i) => i.name)).toEqual(['a', 'c']);
  });
  it('reports any other violation', async () => {
    await expect(Base.transaction(() => Item.createMany([insert(1, null), insert(2, 'c')], ignore))).rejects.toThrow(/NOT NULL/);
  });
});

it('null names the rows whose column is null, undefined names none', async () => {
  await Base.transaction(() => Item.create(insert(1, 'a')));
  for (const col of [Item.at, Item.info, Item.tags, Item.ratios, Item.raw]) {
    await Base.transaction(() => Item.delete([[col, undefined]] as never));
    expect(await Item.count([])).toBe(1);
    expect(await Item.count([[col, null]] as never)).toBe(1);
  }
});

it('a LIKE that names the escape character takes a pattern of makeLikeString', async () => {
  await Base.transaction(() => Item.createMany([insert(1, '5% off'), insert(2, '50 off')]));
  const found = await Item.find([[sql`${Item.name} LIKE ? ESCAPE '\\'`, Item.makeLikeString('5%')]]);
  expect(found.map((i) => i.id)).toEqual([1]);
});

it.each([[['']], [['', 'a']], [['NULL', null]], [[' a', 'b,c', '"', '\\', '{}']]])('the PostgreSQL literal of %j', (values) => {
  expect(pgArrayParse(postgresTypeCast.serializeArray(values) as string)).toEqual(values.map((v) => v ?? 'NULL'));
});
