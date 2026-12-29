/**
 * SQL (`dbRaw()` and the like) given as a value of a write, a JSON column included, or as a key of `findById()`, is
 * written as SQL. A key of `updateMany()` on PostgreSQL and SQLite, and a key `createMany()` gives back on MySQL, is data:
 * SQL there fails and changes no row. An object of the shape of an SQL value is data everywhere.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, dbRaw, model, sql, type ColumnsOf } from '../../src';
import { CONFIG, DIALECTS } from '../helpers/bound';

describe.each(DIALECTS)('SQL given as a value on %s', (dialect) => {
  @model('sql_value_rows')
  class RowModel extends DBModel {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() n?: string;
    @column.json<Record<string, unknown>>() doc?: Record<string, unknown>;
  }
  const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;
  @model('sql_value_pairs')
  class PairModel extends DBModel {
    @column.bigint({ primaryKey: true }) a?: bigint;
    @column.bigint({ primaryKey: true }) b?: bigint;
  }
  const Pair = PairModel as typeof PairModel & ColumnsOf<PairModel>;
  const one = () => dbRaw('1') as never;
  const stored = async () => (await DBModel.execute('SELECT n FROM sql_value_rows ORDER BY id')).rows.map((r) => r.n);
  const run = <T>(call: () => Promise<T>) => DBModel.transaction(call);
  const documents = async () => (await DBModel.execute('SELECT doc FROM sql_value_rows ORDER BY id')).rows.map((r) => (typeof r.doc === 'string' ? JSON.parse(r.doc) : r.doc));

  beforeAll(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    await DBModel.execute('DROP TABLE IF EXISTS sql_value_pairs');
    await DBModel.execute('CREATE TABLE sql_value_pairs (a INT, b INT, PRIMARY KEY (a, b))');
    await DBModel.execute('INSERT INTO sql_value_pairs VALUES (1, 1), (2, 2)');
    await DBModel.execute('DROP TABLE IF EXISTS sql_value_rows');
    await DBModel.execute(`CREATE TABLE sql_value_rows (id INT PRIMARY KEY, n VARCHAR(20), doc ${{ sqlite: 'TEXT', postgres: 'JSONB', mysql: 'JSON' }[dialect]})`);
  });
  beforeEach(async () => {
    await DBModel.execute('DELETE FROM sql_value_rows');
    await DBModel.execute("INSERT INTO sql_value_rows (id, n) VALUES (1, 'a'), (2, 'b')");
  });
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS sql_value_rows');
    await DBModel.execute('DROP TABLE IF EXISTS sql_value_pairs');
    await closeAllPools();
  });

  it('is written as SQL where it is a value of its own', async () => {
    expect((await run(() => Row.find([[Row.id, one()]]))).map((r) => r.n)).toEqual(['a']);
    await run(() => Row.updateMany([[[Row.id, 1n], [Row.n, dbRaw("'x'")]], [[Row.id, 2n], [Row.n, 'y']]], { keyColumns: Row.id }));
    expect(await stored()).toEqual(['x', 'y']);
  });

  it('names the row by what it gives as a key of findById', async () => {
    const found = async (values: unknown[][]) => (await run(() => Row.findById({ values } as never))).map((r) => r.n).sort();
    expect(await found([[one()]])).toEqual(['a']);
    expect(await found([[one()], [2n]])).toEqual(['a', 'b']);
  });

  it('fails as a fragment of sql given as a key of findById', async () => {
    await expect(run(() => Row.findById({ values: [[sql`1`]] } as never))).rejects.toThrow(/what sql makes is no value.*\(in 'id'\)/);
  });

  it('names the row by what it gives as a key of two columns of findById', async () => {
    expect((await run(() => Pair.findById({ values: [[one(), 1n], [2n, dbRaw('2') as never]] }))).map((r) => [r.a, r.b])).toEqual([[1n, 1n], [2n, 2n]]);
  });

  it('fails as a fragment of sql given as a value or a key of a write', async () => {
    const writes = (f: () => never): (() => Promise<unknown>)[] => [
      () => Row.create([[Row.id, 3n], [Row.doc, f()]]), () => Row.create([[Row.id, 3n], [Row.n, [f()] as never]]),
      () => Row.createMany([[[Row.id, 3n], [Row.doc, f()]], [[Row.id, 4n], [Row.n, 'x']]]), () => Row.createMany([[[Row.id, f()], [Row.n, 'x']]]),
      () => Row.update([[Row.id, 1n]], [[Row.doc, f()]]), () => Row.updateMany([[[Row.id, 1n], [Row.doc, f()]]], { keyColumns: Row.id }),
      () => Row.updateMany([[[Row.id, f()], [Row.n, 'k']]], { keyColumns: Row.id }),
    ];
    for (const part of [() => sql`1`, () => sql.raw('1'), () => sql.ref(Row.id)]) {
      for (const write of writes(part as () => never)) await expect(run(write), `${String(part)} ${String(write)}`).rejects.toThrow(/what sql makes is no value/);
    }
    expect(await stored()).toEqual(['a', 'b']);
  });

  // A fragment written inside a `sql` condition is part of its text.
  it('keeps a fragment written inside an sql condition', async () => {
    expect((await run(() => Row.find([sql`${Row.id} = ${sql`2`}`]))).map((r) => r.n)).toEqual(['b']);
  });

  // MySQL gives the keys of the rows of a list from what the call gave, so SQL there fails before the statement.
  if (dialect === 'mysql') {
    it('fails as a key of createMany that gives the keys back', async () => {
      const rows = [[[Row.id, 3n], [Row.n, 'x']], [[Row.id, dbRaw('4') as never], [Row.n, 'y']]] as never;
      for (const options of [{ returning: true }, { returning: true, onConflict: Row.id, onConflictUpdate: [Row.n] }, { returning: true, onConflict: Row.id, onConflictIgnore: true }]) {
        await expect(run(() => Row.createMany(rows, options as never))).rejects.toThrow("MySQL returns the primary key a create gives: 'id' needs a value, which is not SQL");
      }
      expect(await stored()).toEqual(['a', 'b']);
    });
  }

  // Each write of a JSON column, without a middleware and with one (which takes another way to the statements).
  it.each(['without', 'with'])('is written as SQL into a JSON column by every write, %s a middleware', async (middleware) => {
    const off = middleware === 'with' ? DBModel.use(DBModel.createMiddleware({ execute: async (next, sql, params) => next(sql, params) })) : () => {};
    try {
      const sqlDoc = () => dbRaw(`'{"s": 1}'`) as never;
      await run(() => Row.create([[Row.id, 3n], [Row.doc, sqlDoc()]]));
      await run(() => Row.createMany([[[Row.id, 4n], [Row.doc, sqlDoc()]], [[Row.id, 5n], [Row.doc, { a: 1 }]]]));
      await run(() => Row.update([[Row.id, 1n]], [[Row.doc, sqlDoc()]]));
      await run(() => Row.updateMany([[[Row.id, 2n], [Row.doc, sqlDoc()]], [[Row.id, 5n], [Row.doc, { a: 2 }]]], { keyColumns: Row.id }));
      expect(await documents()).toEqual([{ s: 1 }, { s: 1 }, { s: 1 }, { s: 1 }, { a: 2 }]);
    } finally {
      off();
    }
  });

  // A plain object of the shape of an SQL value, as an input of a user can be, is data.
  it('stores a plain object of the shape of an SQL value as its JSON', async () => {
    const given = { value: "'x'", operator: '=' };
    await run(() => Row.create([[Row.id, 3n], [Row.doc, given]]));
    await run(() => Row.createMany([[[Row.id, 4n], [Row.doc, given]]]));
    await run(() => Row.update([[Row.id, 1n]], [[Row.doc, given]]));
    await run(() => Row.updateMany([[[Row.id, 2n], [Row.doc, given]]], { keyColumns: Row.id }));
    expect(await documents()).toEqual([given, given, given, given]);
  });

  const keyed = () => run(() => Row.updateMany([[[Row.id, one()], [Row.n, 'k']], [[Row.id, 2n], [Row.n, 'l']]], { keyColumns: Row.id }));
  if (dialect === 'mysql') {
    it('names the row of updateMany by what it gives', async () => {
      await keyed();
      expect(await stored()).toEqual(['k', 'l']);
    });
  } else {
    it('fails as a key of updateMany', async () => {
      await expect(keyed()).rejects.toThrow("updateMany: the key 'id' of a row is a value, not SQL");
      expect(await stored()).toEqual(['a', 'b']);
    });
  }
});
