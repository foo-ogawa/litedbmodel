/**
 * The first rows of those a list names (`IN (…) ORDER BY … LIMIT n`) are the first of the whole, in every form of the list,
 * the order and the other conditions.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, Middleware, model, sql, type ColumnsOf } from '../../src';
import { isResendableStatement } from '../../src/scp/raw';
import { CONFIG, DIALECTS } from '../helpers/bound';

const N = 600;
const ROWS = Array.from({ length: N }, (_, i) => ({
  id: BigInt(i + 1),
  owner: i % 11 === 0 ? null : BigInt(i % 7),
  tag: ['a', 'A', 'b', 'c c', "d'"][i % 5],
  n: i % 13 === 0 ? null : BigInt((i * 37) % 50),
  gone: i % 17 === 0,
}));

// @verifies SQL-2
describe.each(DIALECTS)('%s', (dialect) => {
  @model('ll_items', { filter: () => [[Item.gone, false]] })
  class ItemModel extends DBModel {
    @column.bigint({ primaryKey: true }) id!: bigint;
    @column.bigint() owner?: bigint | null;
    @column.text() tag!: string;
    @column.bigint() n?: bigint | null;
    @column.boolean() gone!: boolean;
  }
  const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

  @model('ll_items')
  class PairModel extends DBModel {
    @column.bigint({ primaryKey: true }) id!: bigint;
    @column.text({ primaryKey: true }) tag!: string;
    @column.bigint() owner?: bigint | null;
  }
  const Pair = PairModel as typeof PairModel & ColumnsOf<PairModel>;

  @model('ll_items')
  class KeylessModel extends DBModel {
    @column.bigint() id!: bigint;
    @column.bigint() owner?: bigint | null;
  }
  const Keyless = KeylessModel as typeof KeylessModel & ColumnsOf<KeylessModel>;

  const sent: { sql: string; params: unknown[] }[] = [];
  const Seen = DBModel.createMiddleware({ execute: (next, s, p) => (sent.push({ sql: s, params: p ?? [] }), next(s, p)) });
  beforeAll(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    await Middleware.run(async () => {
      await DBModel.execute('DROP TABLE IF EXISTS ll_items');
      await DBModel.execute('CREATE TABLE ll_items (id BIGINT PRIMARY KEY, owner BIGINT, tag VARCHAR(9) NOT NULL, n BIGINT, gone BOOLEAN NOT NULL)');
      await DBModel.execute('CREATE INDEX ll_owner ON ll_items (owner, n)');
      await DBModel.transaction(() => Item.createMany(ROWS.map((r) => [[Item.id, r.id], [Item.owner, r.owner], [Item.tag, r.tag], [Item.n, r.n], [Item.gone, r.gone]] as const)));
      if (dialect === 'mysql') await DBModel.execute('ANALYZE TABLE ll_items');
    });
    DBModel.use(Seen);
  });
  afterAll(async () => {
    await Middleware.run(() => DBModel.execute('DROP TABLE ll_items'));
    await closeAllPools();
  });

  const order = { id: Item.id.asc(), idDown: Item.id.desc(), n: [Item.n.asc(), Item.id.asc()], nDown: [Item.n.desc(), Item.id.desc()], mixed: [Item.tag.asc(), Item.n.desc(), Item.id.asc()], text: 'owner DESC, id', nulls: [Item.n.ascNullsLast(), Item.id.asc()] };
  const lists: [string, unknown][] = [
    ['a list', [[Item.owner, [1n, 3n, 6n]]]],
    ['one value', [[Item.owner, [2n]]]],
    ['a value twice', [[Item.owner, [3n, 3n, 1n]]]],
    ['a value of no row', [[Item.owner, [99n, 1n]]]],
    ['null in it', [[Item.owner, [1n, null]]]],
    ['none', [[Item.owner, []]]],
    ['texts', [[Item.tag, ['a', 'c c', "d'", 'zz']]]],
    ['texts of one case', [[Item.tag, ['a', 'A']]]],
    ['the key', [[Item.id, ROWS.map((r) => r.id).filter((i) => i % 3n === 0n)]]],
    ['more conditions', [[sql`${Item.n} > ?`, 5n], [Item.owner, [1n, 3n]], [Item.tag, 'b']]],
    ['one of several', [Item.or([[Item.tag, 'a']], [[Item.n, 1n]]), [Item.owner, [1n, 2n, 3n]]]],
    ['two lists', [[Item.owner, [1n, 3n]], [Item.tag, ['a', 'b']]]],
    ['the values it is not', [[sql`${Item.owner} NOT IN (?)`, [1n, 3n]]]],
  ];
  const pages = [{ limit: 1 }, { limit: 20 }, { limit: 5, offset: 7 }, { limit: 1000 }, { limit: 10, offset: 5000 }, { limit: 3_000_000_000, offset: 5 }, { limit: 1, offset: 5_000_000_000 }];

  it.each(lists)('%s', async (_what, conditions) => {
    await Middleware.run(async () => {
      for (const [by, o] of Object.entries(order)) {
        const all = await Item.find(conditions as never, { order: o as never });
        for (const page of pages) {
          const got = await Item.find(conditions as never, { order: o as never, ...page });
          const from = page.offset ?? 0;
          expect(got.map((r) => ({ ...r })), `${by} ${JSON.stringify(page)}`).toEqual(all.slice(from, from + page.limit).map((r) => expect.objectContaining({ id: r.id, owner: r.owner, tag: r.tag, n: r.n, gone: r.gone })));
        }
      }
    });
  });

  it.each([['through a middleware', true], ['with no middleware', false]])('the pages of one size are one text, and their offset its last parameter, %s', async (_how, through) => {
    const hooks = DBModel.createMiddleware({});
    if (through) DBModel.use(hooks);
    else DBModel.clearMiddlewares();
    try {
      await Middleware.run(async () => {
        const page = (options: object) => Keyless.find([[sql`${Keyless.owner} > ?`, 2n]], { order: Keyless.id.asc(), ...options });
        const all = (await page({})).map((r) => r.id);
        sent.length = 0;
        for (const offset of [0, 7, 20]) expect((await page({ limit: 10, offset })).map((r) => r.id)).toEqual(all.slice(offset, offset + 10));
        if (!through) return;
        expect(new Set(sent.map((s) => s.sql))).toEqual(new Set(['SELECT * FROM ll_items WHERE owner > ? ORDER BY id ASC LIMIT 10 OFFSET ?']));
        expect(sent.map((s) => s.params)).toEqual([[2n, 0], [2n, 7], [2n, 20]]);
      });
    } finally {
      if (through) DBModel.removeMiddleware(hooks);
      else DBModel.use(Seen);
    }
  });

  it('is sent once more after a lost connection, as every read is', async () => {
    await Middleware.run(async () => {
      for (const [, conditions] of lists) {
        await Item.find(conditions as never, { order: Item.id.asc(), limit: 5 });
        expect(isResendableStatement(sent[sent.length - 1].sql), sent[sent.length - 1].sql).toBe(true);
      }
      await Pair.find([[[Pair.id, Pair.tag], [[1n, 'a'], [2n, 'A']]]] as never);
      expect(isResendableStatement(sent[sent.length - 1].sql), sent[sent.length - 1].sql).toBe(true);
    });
  });

  it('a few columns, and a key of two', async () => {
    await Middleware.run(async () => {
      expect((await Item.find([[Item.owner, [1n, 3n]]], { select: 'id, n', order: Item.id.desc(), limit: 3 })).map((r) => r.id)).toEqual(ROWS.filter((r) => (r.owner === 1n || r.owner === 3n) && !r.gone).map((r) => r.id).reverse().slice(0, 3));
      expect((await Pair.find([[Pair.owner, [1n, 3n]]], { order: Pair.id.asc(), limit: 3 })).map((r) => [r.id, r.tag])).toEqual(ROWS.filter((r) => r.owner === 1n || r.owner === 3n).map((r) => [r.id, r.tag]).slice(0, 3));
    });
  });
});
