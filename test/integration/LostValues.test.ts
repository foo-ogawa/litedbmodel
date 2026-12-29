/**
 * A value a column cannot hold fails, and is never written as NULL: a row written alone and those written together, which on
 * SQLite and MySQL go as one JSON parameter, are the same.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, dbRaw, Middleware, model, SKIP, type ColumnsOf } from '../../src';
import { CONFIG, DIALECTS } from '../helpers/bound';

@model('lv_items')
class ItemModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.float() f?: number | null;
  @column.datetime() d?: string | null;
  @column.bigint() i?: bigint | null;
  @column.passthrough() p?: unknown;
}
const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

@model('lv_items')
class TextModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() t?: string | null;
}
const Text = TextModel as typeof TextModel & ColumnsOf<TextModel>;

@model('lv_items')
class ListedModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.stringArray() s?: string[] | null;
  @column.json<number[]>() j?: number[] | null;
}
const Listed = ListedModel as typeof ListedModel & ColumnsOf<ListedModel>;

// @verifies SQL-2, COL-3, COL-10-01, CRUD-1, COND-6
describe.each(DIALECTS)('%s', (dialect) => {
  const [float, time] = dialect === 'postgres' ? ['DOUBLE PRECISION', 'TIMESTAMPTZ'] : ['DOUBLE', 'DATETIME(3)'];
  beforeAll(() => DBModel.setConfig(CONFIG[dialect]));
  afterAll(async () => {
    await Middleware.run(() => DBModel.execute('DROP TABLE lv_items'));
    await closeAllPools();
  });
  beforeEach(() => Middleware.run(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS lv_items');
    await DBModel.execute(`CREATE TABLE lv_items (id BIGINT PRIMARY KEY, f ${float}, d ${time}, i BIGINT, p ${time})`);
    await DBModel.execute("INSERT INTO lv_items VALUES (1, 1.5, '2024-01-02 03:04:05', 7, '2024-01-02 03:04:05'), (2, 2.5, '2024-01-02 03:04:05', 8, '2024-01-02 03:04:05')");
  }));

  /** Every way to write `value` into `of`: the row of the id 1, or new ones. */
  const writes = (of: 'f' | 'd' | 'i' | 'p', value: unknown): Record<string, () => Promise<unknown>> => {
    const pair = [Item[of], value] as never;
    return {
      create: () => Item.create([[Item.id, 9n], pair]),
      createMany: () => Item.createMany([[[Item.id, 9n], pair], [[Item.id, 8n], pair]]),
      update: () => Item.update([[Item.id, 1n]], [pair]),
      updateMany: () => Item.updateMany([[[Item.id, 1n], pair], [[Item.id, 2n], pair]], { keyColumns: Item.id }),
    };
  };
  const rows = async () => (await DBModel.execute('SELECT id, f, i, d IS NULL OR p IS NULL AS lost FROM lv_items ORDER BY id')).rows.map((r) => [Number(r.id), Number(r.f), Number(r.i), Number(r.lost)]);
  const before = [[1, 1.5, 7, 0], [2, 2.5, 8, 0]];

  it.each([['a time that is none', 'd', new Date(NaN)], ['a time that is none, in a column of any type,', 'p', new Date(NaN)], ['an integer over 64 bits', 'i', 2n ** 63n]] as const)('%s fails, however it is written', async (_what, of, value) => {
    await Middleware.run(async () => {
      for (const [name, write] of Object.entries(writes(of, value))) {
        const done = DBModel.transaction(write, { retryOnError: false });
        // The published version writes NULL here, and so does this one.
        if (dialect === 'mysql' && of !== 'i' && name === 'update') {
          await done;
          expect((await rows())[0], name).toEqual([1, 1.5, 7, 1]);
          await DBModel.execute("UPDATE lv_items SET d = '2024-01-02 03:04:05', p = '2024-01-02 03:04:05' WHERE id = 1");
          continue;
        }
        await expect(done, name).rejects.toThrow();
        expect(await rows(), name).toEqual(before);
      }
    });
  });

  it.each([Infinity, -Infinity])('%s is written and found, or fails', async (value) => {
    await Middleware.run(async () => {
      for (const [name, write] of Object.entries(writes('f', value))) {
        const done = DBModel.transaction(write, { retryOnError: false });
        if (dialect === 'mysql') { // it has no such number
          await expect(done, name).rejects.toThrow();
          expect(await rows(), name).toEqual(before);
          continue;
        }
        await done;
        const found = await Item.find([[Item.f, [value, 0.25]]], { order: Item.id.asc() });
        expect(found.map((r) => r.f), name).toEqual(found.map(() => value));
        expect(found.length, name).toBeGreaterThan(0);
        await DBModel.execute('DELETE FROM lv_items WHERE id > 2');
        await DBModel.execute('UPDATE lv_items SET f = 0');
      }
    });
  });

  it.each([['a function', () => 1], ['a Symbol', Symbol('x')]] as const)('%s is no value of a batch, of a list or of a key', async (_what, value) => {
    await Middleware.run(async () => {
      const calls: Record<string, () => Promise<unknown>> = {
        ...writes('i', value),
        list: () => Item.find([[Item.i, [value] as never]]),
        key: () => Item.findById({ values: [[value as never]] }),
      };
      for (const [name, call] of Object.entries(calls)) {
        await expect(DBModel.transaction(call, { retryOnError: false }), name).rejects.toThrow();
        expect(await rows(), name).toEqual(before);
      }
    });
  });

  // COND-6: it fails before anything is sent, so a middleware does not see the statement.
  it('SKIP among the parameters of SQL written by hand fails before a middleware sees it', async () => {
    await Middleware.run(async () => {
      const sent: string[] = [];
      const off = DBModel.use(DBModel.createMiddleware({ execute: async (next, sql, params) => { sent.push(sql); return next(sql, params); } }));
      try {
        await expect(Item.query('SELECT * FROM lv_items WHERE id = ?', [SKIP])).rejects.toThrow('SKIP is not a value');
        await expect(DBModel.execute('SELECT * FROM lv_items WHERE id = ?', [SKIP])).rejects.toThrow('SKIP is not a value');
        expect(sent).toEqual([]);
      } finally {
        off();
      }
    });
  });
});

// @verifies SQL-2, COL-3
describe('a list of a time that is none, on mysql', () => {
  beforeAll(() => DBModel.setConfig(CONFIG.mysql));
  afterAll(async () => {
    await Middleware.run(() => DBModel.execute('DROP TABLE lv_items'));
    await closeAllPools();
  });

  // The published version writes NULL here; `create()` with no middleware fails.
  it('is written as NULL by an INSERT of one\'s own and under a middleware, as the published version does', async () => {
    await Middleware.run(async () => {
      await DBModel.execute('DROP TABLE IF EXISTS lv_items');
      await DBModel.execute('CREATE TABLE lv_items (id BIGINT PRIMARY KEY, d DATETIME(3))');
      await DBModel.transaction(() => DBModel.execute('INSERT INTO lv_items (id, d) VALUES (?, ?)', [1n, new Date(NaN)]));
      const off = DBModel.use(DBModel.createMiddleware({ execute: async (next, sql, params) => next(sql, params) }));
      try {
        await DBModel.transaction(() => Item.create([[Item.id, 2n], [Item.d, new Date(NaN)]]));
      } finally {
        off();
      }
      expect((await DBModel.execute('SELECT id FROM lv_items WHERE d IS NULL ORDER BY id')).rows.map((r) => Number(r.id))).toEqual([1, 2]);
    });
  });

  it('finds the rows of the other times, as the published version does', async () => {
    await Middleware.run(async () => {
      await DBModel.execute('DROP TABLE IF EXISTS lv_items');
      await DBModel.execute('CREATE TABLE lv_items (id BIGINT PRIMARY KEY, d DATETIME(3))');
      await DBModel.execute("INSERT INTO lv_items VALUES (1, '2024-01-02 03:04:05')");
      const found = await Item.find([[Item.d, [new Date(NaN), new Date(2024, 0, 2, 3, 4, 5)] as never]]);
      expect(found.map((r) => r.id)).toEqual([1n]);
    });
  });
});

// Those that take the rows together as one JSON parameter, and have a NUL in a text.
// @verifies SQL-2, COL-3
describe.each(['sqlite', 'mysql'] as const)('a text that has the mark of an integer, on %s', (dialect) => {
  beforeAll(() => DBModel.setConfig(CONFIG[dialect]));
  afterAll(async () => {
    await Middleware.run(() => DBModel.execute('DROP TABLE lv_items'));
    await closeAllPools();
  });

  it('is written as it is', async () => {
    await Middleware.run(async () => {
      await DBModel.execute('DROP TABLE IF EXISTS lv_items');
      await DBModel.execute('CREATE TABLE lv_items (id BIGINT PRIMARY KEY, t TEXT)');
      const texts = ['\u0000int:5', '\u0000int:9e999'];
      await DBModel.transaction(() => Text.createMany(texts.map((t, i) => [[Text.id, BigInt(i + 9)], [Text.t, t]])));
      expect((await Text.find([[Text.id, [9n, 10n]]], { order: Text.id.asc() })).map((r) => r.t)).toEqual(texts);
    });
  });
});

// @verifies SQL-2, COND-10-1
describe('a key tuple with a list, on sqlite', () => {
  beforeAll(() => DBModel.setConfig(CONFIG.sqlite));
  afterAll(async () => {
    await Middleware.run(() => DBModel.execute('DROP TABLE lv_items'));
    await closeAllPools();
  });

  it('finds, counts and updates the rows, as the published version does', async () => {
    await Middleware.run(async () => {
      await DBModel.execute('DROP TABLE IF EXISTS lv_items');
      await DBModel.execute('CREATE TABLE lv_items (id INTEGER PRIMARY KEY, s TEXT, j TEXT)');
      await DBModel.transaction(() => Listed.createMany([
        [[Listed.id, 1n], [Listed.s, ['x', 'y']], [Listed.j, [1, 2]]],
        [[Listed.id, 2n], [Listed.s, []], [Listed.j, []]],
      ]));
      const tuples: [bigint, string[]][] = [[1n, ['x', 'y']], [2n, []]];
      expect((await Listed.find([[[Listed.id, Listed.s], tuples]], { order: Listed.id.asc() })).map((r) => r.id)).toEqual([1n, 2n]);
      expect(await Listed.count([[[Listed.id, Listed.s], tuples]])).toBe(2);
      expect((await Listed.find([[[Listed.id, Listed.j], [[1n, [1, 2]], [2n, []]]]])).map((r) => r.id)).toEqual([2n]);
      await DBModel.transaction(() => Listed.update([[[Listed.id, Listed.s], tuples]], [[Listed.j, [0]]]));
      expect((await Listed.find([], { order: Listed.id.asc() })).map((r) => r.j)).toEqual([[0], [0]]);
    });
  });
});

// @verifies SQL-2, CRUD-1
describe('a key of updateMany that is SQL, on postgres', () => {
  beforeAll(() => DBModel.setConfig(CONFIG.postgres));
  afterAll(async () => {
    await Middleware.run(() => DBModel.execute('DROP TABLE lv_items'));
    await closeAllPools();
  });

  // The published version fails; SQLite and MySQL write no row, as it does there.
  it('fails, rather than writing no row', async () => {
    await Middleware.run(async () => {
      await DBModel.execute('DROP TABLE IF EXISTS lv_items');
      await DBModel.execute('CREATE TABLE lv_items (id BIGINT PRIMARY KEY, i BIGINT)');
      await DBModel.execute('INSERT INTO lv_items VALUES (1, 7)');
      const write = DBModel.transaction(() => Item.updateMany([[[Item.id, dbRaw('1')], [Item.i, 8n]]] as never, { keyColumns: Item.id }), { retryOnError: false });
      await expect(write).rejects.toThrow('a value, not SQL');
      expect((await DBModel.execute('SELECT i FROM lv_items')).rows.map((r) => Number(r.i))).toEqual([7]);
    });
  });
});

// @verifies SQL-2, CRUD-6, CRUD-4-1
describe('a key of updateMany that is SQL, on mysql', () => {
  beforeAll(() => DBModel.setConfig(CONFIG.mysql));
  afterAll(async () => {
    await Middleware.run(() => DBModel.execute('DROP TABLE lv_items'));
    await closeAllPools();
  });

  it('writes the rows it gives, and returns their keys, as the published version does', async () => {
    await Middleware.run(async () => {
      await DBModel.execute('DROP TABLE IF EXISTS lv_items');
      await DBModel.execute('CREATE TABLE lv_items (id BIGINT PRIMARY KEY, i BIGINT)');
      await DBModel.execute('INSERT INTO lv_items VALUES (1, 7), (2, 8), (3, 9)');
      const written = await DBModel.transaction(() => Item.updateMany(
        [[[Item.id, dbRaw('0+1')], [Item.i, 10n]], [[Item.id, 2n], [Item.i, 20n]]] as never,
        { keyColumns: Item.id, returning: true },
      ), { retryOnError: false });
      expect((await DBModel.execute('SELECT i FROM lv_items ORDER BY id')).rows.map((r) => Number(r.i))).toEqual([10, 20, 9]);
      expect(written?.values.map((v) => Number(v[0])).sort()).toEqual([1, 2]);
    });
  });
});

