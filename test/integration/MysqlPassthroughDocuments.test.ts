/**
 * An object or a list given for a column of no declared type, on MySQL: a row written alone stores its JSON text, as
 * createMany does, with a middleware registered and without.
 *
 * Requires live MySQL (:3307): `npm run docker:livedb:up`.
 */

import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, model, type ColumnsOf } from '../../src';
import { CONFIG } from '../helpers/bound';

@model('pt_document_rows')
class RowModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.passthrough() body?: unknown;
}
const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;

/** Each value, and what its JSON text reads as. */
const VALUES: [name: string, value: unknown, read: unknown][] = [
  ['an object', { a: 1 }, { a: 1 }],
  ['a list', ['p'], ['p']],
  ['a list of objects', [{ a: 1 }, { b: 2 }], [{ a: 1 }, { b: 2 }]],
  ['an empty list', [], []],
  ['an object holding bigints', { a: 1n, b: [2n] }, { a: 1, b: [2] }],
  ['an object holding booleans', { a: true, b: [false, { c: true }] }, { a: true, b: [false, { c: true }] }],
  ['a list of booleans', [true, false], [true, false]],
];

describe.each(['VARCHAR(200)', 'JSON'])('a column of no declared type of %s on mysql', (type) => {
  const stored = async () => (await DBModel.execute('SELECT body FROM pt_document_rows ORDER BY id')).rows.map((r) => (typeof r.body === 'string' ? JSON.parse(r.body) : r.body));

  beforeAll(async () => {
    DBModel.setConfig(CONFIG.mysql);
    await DBModel.execute('DROP TABLE IF EXISTS pt_document_rows');
    await DBModel.execute(`CREATE TABLE pt_document_rows (id INT PRIMARY KEY, body ${type})`);
  });
  beforeEach(async () => {
    await DBModel.execute('DELETE FROM pt_document_rows');
  });
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS pt_document_rows');
    await closeAllPools();
  });

  // Bytes in a document are written as `JSON.stringify` writes them, as the other values of the document are.
  it('stores the bytes in a document as JSON writes them', async () => {
    const value = { a: new Uint8Array([1, 2]), list: [new Uint8Array([3])], buffer: Buffer.from([4]) };
    await DBModel.transaction(() => Row.create([[Row.id, 1n], [Row.body, value]]));
    await DBModel.transaction(() => Row.createMany([[[Row.id, 2n], [Row.body, value]]]));
    await DBModel.transaction(() => Row.create([[Row.id, 3n], [Row.body, null]]));
    await DBModel.transaction(() => Row.updateMany([[[Row.id, 3n], [Row.body, value]]], { keyColumns: Row.id }));
    const want = JSON.parse(JSON.stringify(value));
    expect(await stored()).toEqual([want, want, want]);
  });

  // A time in a document is written as `toJSON` writes it, in UTC, whatever the time zone of the process is.
  it.each(['UTC', 'Asia/Tokyo'])('stores the times in a document in UTC, in the time zone %s', async (zone) => {
    const before = process.env.TZ;
    process.env.TZ = zone;
    try {
      const at = new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 678));
      const value = { at, list: [at] };
      await DBModel.transaction(() => Row.create([[Row.id, 1n], [Row.body, value]]));
      await DBModel.transaction(() => Row.createMany([[[Row.id, 2n], [Row.body, value]]]));
      await DBModel.transaction(() => Row.create([[Row.id, 3n], [Row.body, null]]));
      await DBModel.transaction(() => Row.updateMany([[[Row.id, 3n], [Row.body, value]]], { keyColumns: Row.id }));
      const want = { at: '2026-01-02T03:04:05.678Z', list: ['2026-01-02T03:04:05.678Z'] };
      expect(await stored()).toEqual([want, want, want]);
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it.each(VALUES)('stores %s of create, createMany and update as its JSON text', async (_name, value, read) => {
    for (const hooked of [false, true]) {
      await DBModel.execute('DELETE FROM pt_document_rows');
      const off = hooked ? DBModel.use(DBModel.createMiddleware({ execute: (next, sql, params) => next(sql, params) })) : () => {};
      try {
        await DBModel.transaction(() => Row.create([[Row.id, 1n], [Row.body, value]]));
        await DBModel.transaction(() => Row.createMany([[[Row.id, 2n], [Row.body, value]]]));
        await DBModel.transaction(() => Row.create([[Row.id, 3n], [Row.body, null]]));
        await DBModel.transaction(() => Row.update([[Row.id, 3n]], [[Row.body, value]]));
      } finally {
        off();
      }
      expect(await stored(), hooked ? 'with a middleware' : 'without').toEqual([read, read, read]);
    }
  });
});

describe('a column of bytes of no declared type on mysql', () => {
  beforeAll(async () => {
    DBModel.setConfig(CONFIG.mysql);
    await DBModel.execute('DROP TABLE IF EXISTS pt_document_rows');
    await DBModel.execute('CREATE TABLE pt_document_rows (id INT PRIMARY KEY, body VARBINARY(200))');
  });
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS pt_document_rows');
    await closeAllPools();
  });

  // The bytes a condition compares: a row written alone holds what a batch write of the same value holds.
  it.each(['without', 'with'])('holds the same bytes from every write, %s a middleware', async (middleware) => {
    const off = middleware === 'with' ? DBModel.use(DBModel.createMiddleware({ execute: async (next, sql, params) => next(sql, params) })) : () => {};
    try {
      for (const value of [['a', 'b'], { b: true, aa: [null] }]) {
        await DBModel.execute('DELETE FROM pt_document_rows');
        await DBModel.transaction(() => Row.create([[Row.id, 1n], [Row.body, value]]));
        await DBModel.transaction(() => Row.createMany([[[Row.id, 2n], [Row.body, value]]]));
        await DBModel.transaction(() => Row.create([[Row.id, 3n]]));
        await DBModel.transaction(() => Row.update([[Row.id, 3n]], [[Row.body, value]]));
        await DBModel.transaction(() => Row.create([[Row.id, 4n]]));
        await DBModel.transaction(() => Row.updateMany([[[Row.id, 4n], [Row.body, value]]], { keyColumns: Row.id }));
        await DBModel.transaction(() => Row.create([[Row.id, 1n], [Row.body, value]], { onConflict: Row.id, onConflictUpdate: [Row.body] }));
        const texts = (await DBModel.execute('SELECT CAST(body AS CHAR) AS t FROM pt_document_rows ORDER BY id')).rows.map((r) => r.t);
        expect(texts).toEqual(new Array(4).fill(Array.isArray(value) ? '["a", "b"]' : '{"b": true, "aa": [null]}'));
      }
    } finally {
      off();
    }
  });
});
