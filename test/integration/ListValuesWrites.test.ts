/**
 * A list given in place of one value of a key or of a write fails before a statement is sent, and names the column, with a
 * middleware and without one; an array column and a JSON column are written and read as they were given.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import 'reflect-metadata';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, model, type ColumnsOf } from '../../src';
import { CONFIG, DIALECTS } from '../helpers/bound';

describe.each(DIALECTS)('a list in place of one value of a key or a write on %s', (dialect) => {
  @model('list_pair_rows')
  class PairModel extends DBModel {
    @column.bigint({ primaryKey: true }) a?: bigint;
    @column.bigint({ primaryKey: true }) b?: bigint;
    @column.text() name?: string;
    @column.bigint() n?: bigint;
  }
  const Pair = PairModel as typeof PairModel & ColumnsOf<PairModel>;

  @model('list_kept_rows')
  class KeptModel extends DBModel {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.stringArray() tags?: string[];
    @column.json<{ list: number[] }>() doc?: { list: number[] };
    @column.passthrough() free?: unknown;
  }
  const Kept = KeptModel as typeof KeptModel & ColumnsOf<KeptModel>;

  const stored = async () => (await DBModel.execute('SELECT a, b, name FROM list_pair_rows ORDER BY a')).rows.map((r) => `${r.a} ${r.b} ${r.name}`);
  const keys = { keyColumns: [Pair.a, Pair.b] } as never;
  const row = (a: unknown, b: unknown, name: unknown) => [[Pair.a, a], [Pair.b, b], [Pair.name, name]];
  const numbered = (a: unknown, n: unknown) => [[Pair.a, a], [Pair.b, a], [Pair.n, n]];

  /** The call, and the column its failure names. */
  const CALLS: Record<string, [() => Promise<unknown>, string]> = {
    // A column of numbers takes no list of its own accord, as a column of text does.
    'updateMany of a list for a column of numbers': [() => Pair.updateMany([numbered(1n, [1n, 2n]), numbered(2n, 3n)] as never, keys), 'n'],
    'createMany of a list for a column of numbers': [() => Pair.createMany([numbered(4n, [1n, 2n]), numbered(5n, 3n)] as never), 'n'],
    'updateMany of a list for one column of a key': [() => Pair.updateMany([row([1n, 2n], 1n, 'x'), row(2n, 2n, 'y')] as never, keys), 'a'],
    'updateMany of a list for the other column of a key, in one row': [() => Pair.updateMany([row(1n, [1n, 2n], 'x')] as never, keys), 'b'],
    // The text column itself refuses a list, before the row is checked.
    'updateMany of a list of values, in one row': [() => Pair.updateMany([row(1n, 1n, ['x', 'y'])] as never, keys), ''],
    'createMany of rows of other columns, a list for a key': [() => Pair.createMany([row(4n, 4n, 'x'), [[Pair.a, [5n, 6n]], [Pair.b, 5n]]] as never), 'a'],
    'findById of a list for a column of a key of two columns': [() => Pair.findById({ values: [[1n, [1n, 2n]]] } as never), 'b'],
  };

  beforeAll(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    await DBModel.execute('DROP TABLE IF EXISTS list_pair_rows');
    await DBModel.execute('DROP TABLE IF EXISTS list_kept_rows');
    await DBModel.execute('CREATE TABLE list_pair_rows (a INT, b INT, name VARCHAR(20), n INT, PRIMARY KEY (a, b))');
    const [tags, doc] = { sqlite: ['TEXT', 'TEXT'], postgres: ['TEXT[]', 'JSONB'], mysql: ['JSON', 'JSON'] }[dialect];
    await DBModel.execute(`CREATE TABLE list_kept_rows (id INT PRIMARY KEY, tags ${tags}, doc ${doc}, free TEXT)`);
  });
  beforeEach(async () => {
    await DBModel.execute('DELETE FROM list_pair_rows');
    await DBModel.execute('DELETE FROM list_kept_rows');
    await DBModel.execute("INSERT INTO list_pair_rows (a, b, name) VALUES (1, 1, 'a'), (2, 2, 'b')");
  });
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS list_pair_rows');
    await DBModel.execute('DROP TABLE IF EXISTS list_kept_rows');
    await closeAllPools();
  });

  describe.each(['without', 'with'])('%s a middleware', (middleware) => {
    let sent: string[] = [];
    let off = () => {};
    beforeEach(() => {
      sent = [];
      if (middleware === 'with') off = DBModel.use(DBModel.createMiddleware({ execute: async (next, sql, params) => (sent.push(sql), next(sql, params)) }));
    });
    afterEach(() => off());

    it.each(Object.keys(CALLS))('%s fails, names the column, and changes no row', async (name) => {
      const [call, named] = CALLS[name];
      await expect(DBModel.transaction(call)).rejects.toThrow(named === '' ? '@column.text() received' : `a list is no value of a column (in '${named}')`);
      expect(sent.filter((s) => !/^(BEGIN|START TRANSACTION|ROLLBACK|SET)\b/i.test(s))).toEqual([]);
      expect(await stored()).toEqual(['1 1 a', '2 2 b']);
    });

    // A passthrough column takes a list as its JSON text where the database binds none (PostgreSQL binds an array).
    if (dialect !== 'postgres') {
      it('writes a list into a passthrough column by every batch write', async () => {
        const list = ['a', 'b'];
        await DBModel.transaction(() => Kept.createMany([[[Kept.id, 1n], [Kept.free, list]], [[Kept.id, 2n], [Kept.free, list]]]));
        await DBModel.transaction(() => Kept.createMany([[[Kept.id, 3n], [Kept.free, list]]]));
        await DBModel.transaction(() => Kept.updateMany([[[Kept.id, 1n], [Kept.free, ['c']]], [[Kept.id, 2n], [Kept.free, ['d']]]], { keyColumns: Kept.id }));
        await DBModel.transaction(() => Kept.createMany([[[Kept.id, 3n], [Kept.free, ['e']]]], { onConflict: Kept.id, onConflictUpdate: [Kept.free] }));
        const free = (await DBModel.execute('SELECT free FROM list_kept_rows ORDER BY id')).rows.map((r) => JSON.parse(r.free as string));
        expect(free).toEqual([['c'], ['d'], ['e']]);
      });
    }

    it('writes an array column and a JSON column as given', async () => {
      await DBModel.transaction(() => Kept.createMany([[[Kept.id, 1n], [Kept.tags, ['a', 'b']], [Kept.doc, { list: [1] }]], [[Kept.id, 2n], [Kept.tags, []], [Kept.doc, { list: [] }]]]));
      const read = async () => (await Kept.find([], { order: Kept.id.asc() })).map((r) => [r.tags, r.doc]);
      expect(await read()).toEqual([[['a', 'b'], { list: [1] }], [[], { list: [] }]]);
      await DBModel.transaction(() => Kept.updateMany([[[Kept.id, 1n], [Kept.tags, ['c']], [Kept.doc, { list: [2, 3] }]], [[Kept.id, 2n], [Kept.tags, ['d', 'e']], [Kept.doc, { list: [4] }]]], { keyColumns: Kept.id }));
      expect(await read()).toEqual([[['c'], { list: [2, 3] }], [['d', 'e'], { list: [4] }]]);
    });
  });
});
