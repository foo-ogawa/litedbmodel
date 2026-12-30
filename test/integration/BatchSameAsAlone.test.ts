/**
 * A batch write stores what a row written alone stores: the numbers of SQLite, whose batch is otherwise read out of JSON, and
 * a document of PostgreSQL that some records leave out. A list of a condition finds the numbers as one value does.
 *
 * Requires live PG (:5433): `npm run docker:livedb:up`.
 */

import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, column, dbRaw, DBModel, model, SKIP, type ColumnsOf } from '../../src';
import { CONFIG } from '../helpers/bound';

/** Numbers of every size, by a fixed seed: `1.234…e-300` to `9.87…e299`, of both signs. */
function numbers(count: number): number[] {
  let seed = 88172645463325252n;
  const next = (): number => {
    seed ^= (seed << 13n) & (2n ** 64n - 1n);
    seed ^= seed >> 7n;
    seed ^= (seed << 17n) & (2n ** 64n - 1n);
    return Number(seed % 2n ** 53n) / 2 ** 53;
  };
  return Array.from({ length: count }, () => (next() < 0.5 ? -1 : 1) * Number(`${1 + next() * 9}e${Math.floor(next() * 600) - 300}`));
}

describe('numbers on sqlite', () => {
  @model('batch_numbers')
  class NumberModel extends DBModel {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.float() real?: number | null;
    @column.decimal() price?: string | null;
    @column.text() note?: string | null;
  }
  const Row = NumberModel as typeof NumberModel & ColumnsOf<NumberModel>;
  const all = async () => (await DBModel.execute('SELECT real, price, note FROM batch_numbers ORDER BY id')).rows;
  const clear = () => DBModel.execute('DELETE FROM batch_numbers');
  const pairs = (real: number, i: number, text: unknown) => [[Row.id, BigInt(i)], [Row.real, real], [Row.price, text], [Row.note, text]] as never;

  beforeAll(async () => {
    DBModel.setConfig(CONFIG.sqlite);
    await DBModel.execute('DROP TABLE IF EXISTS batch_numbers');
    await DBModel.execute('CREATE TABLE batch_numbers (id INTEGER PRIMARY KEY, real REAL, price TEXT, note TEXT)');
  });
  beforeEach(clear);
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS batch_numbers');
    await closeAllPools();
  });

  // @verifies COL-3, SQL-2, FR-002-12
  it('floats of every size are written and found as they are', async () => {
    const given = [5e-324, Number.MAX_VALUE, 1e-83, 1e118, 0, -0.1, ...numbers(1000)];
    const read = async () => (await all()).map((r) => r.real);
    await DBModel.transaction(() => Row.createMany(given.map((v, i) => pairs(v, i, null))));
    expect(await read()).toEqual(given);
    expect(await Row.find([[Row.real, given]])).toHaveLength(given.length);

    await DBModel.execute('UPDATE batch_numbers SET real = 1');
    await DBModel.transaction(() => Row.updateMany(given.map((v, i) => [[Row.id, BigInt(i)], [Row.real, i % 2 === 0 ? v : SKIP]]) as never, { keyColumns: Row.id }));
    expect(await read()).toEqual(given.map((v, i) => (i % 2 === 0 ? v : 1)));

    await DBModel.transaction(() => Row.createMany(given.map((v, i) => pairs(v, i, null)), { onConflict: Row.id, onConflictUpdate: [Row.real] }));
    expect(await read()).toEqual(given);
  });

  // @verifies COL-3, SQL-2
  it('a number of a column of texts is the text a row written alone has, and is found by it', async () => {
    const given = [7, 0, -3, 1.5, 1e20, true, '7', '1.50'];
    for (const [i, v] of given.entries()) await DBModel.transaction(() => Row.create(pairs(0, i, v)));
    const alone = await all();

    await clear();
    await DBModel.transaction(() => Row.createMany(given.map((v, i) => pairs(0, i, v))));
    expect(await all()).toEqual(alone);

    await DBModel.execute("UPDATE batch_numbers SET price = 'x', note = 'x'");
    await DBModel.transaction(() => Row.updateMany(given.map((v, i) => pairs(0, i, v)), { keyColumns: Row.id }));
    expect(await all()).toEqual(alone);

    await DBModel.execute("UPDATE batch_numbers SET price = 'x', note = 'x'");
    await DBModel.transaction(() => Row.createMany(given.map((v, i) => pairs(0, i, v)), { onConflict: Row.id, onConflictUpdate: [Row.price, Row.note] }));
    expect(await all()).toEqual(alone);

    for (const [i, v] of given.entries()) {
      const one = await Row.find([[Row.price, v]] as never, { order: Row.id.asc() });
      expect(one.map((r) => r.id)).toEqual([BigInt(i)]);
      expect((await Row.find([[Row.price, [v]]] as never)).map((r) => r.id)).toEqual([BigInt(i)]);
      expect((await Row.find([[[Row.note, Row.price], [[v, v]]]] as never)).map((r) => r.id)).toEqual([BigInt(i)]);
    }
  });
});

describe('a document some records leave out on postgres', () => {
  @model('batch_documents')
  class DocumentModel extends DBModel {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.json<unknown>() plain?: unknown;
    @column.json<unknown>() packed?: unknown;
  }
  const Row = DocumentModel as typeof DocumentModel & ColumnsOf<DocumentModel>;

  beforeAll(async () => {
    DBModel.setConfig(CONFIG.postgres);
    await DBModel.execute('DROP TABLE IF EXISTS batch_documents');
    await DBModel.execute('CREATE TABLE batch_documents (id BIGINT PRIMARY KEY, plain JSON, packed JSONB)');
  });
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS batch_documents');
    await closeAllPools();
  });

  // @verifies CRUD-6, COND-6
  it('is left as it is, and the others are written, in a json and a jsonb column', async () => {
    const as = '{"b":1,  "a":2, "a":3}';
    await DBModel.execute(`INSERT INTO batch_documents VALUES (1, '${as}', '${as}'), (2, '${as}', '${as}'), (3, '${as}', '${as}')`);
    const [{ packed }] = (await DBModel.execute('SELECT packed::text AS packed FROM batch_documents')).rows;
    const written = { a: [1.5, null, 'é"\\'], n: 0.1 };
    await DBModel.transaction(() => Row.updateMany([
      [[Row.id, 1n], [Row.plain, SKIP], [Row.packed, SKIP]],
      [[Row.id, 2n], [Row.plain, written], [Row.packed, written]],
      [[Row.id, 3n], [Row.plain, null], [Row.packed, null]],
    ] as never, { keyColumns: Row.id }));
    const { rows } = await DBModel.execute('SELECT plain::text AS plain, packed::text AS packed FROM batch_documents ORDER BY id');
    const text = '{"a": [1.5, null, "é\\"\\\\"], "n": 0.1}';
    expect(rows).toEqual([{ plain: as, packed }, { plain: text, packed: text }, { plain: null, packed: null }]);
  });

  // @verifies CRUD-6, COND-6, COND-8
  it('is left as it is beside a value and an SQL value', async () => {
    await DBModel.execute('DELETE FROM batch_documents');
    await DBModel.execute(`INSERT INTO batch_documents SELECT i, '{"n":1.50}', '{"n":1.50}' FROM generate_series(1, 3) AS i`);
    await DBModel.transaction(() => Row.updateMany([
      [[Row.id, 1n], [Row.plain, SKIP], [Row.packed, SKIP]],
      [[Row.id, 2n], [Row.plain, { n: 2 }], [Row.packed, { n: 2 }]],
      [[Row.id, 3n], [Row.plain, dbRaw(`'{"n":3}'::json`)], [Row.packed, dbRaw(`jsonb_set(t.packed, '{m}', '3')`)]],
    ] as never, { keyColumns: Row.id }));
    const { rows } = await DBModel.execute('SELECT plain::text AS plain, packed::text AS packed FROM batch_documents ORDER BY id');
    expect(rows).toEqual([{ plain: '{"n":1.50}', packed: '{"n": 1.50}' }, { plain: '{"n": 2}', packed: '{"n": 2}' }, { plain: '{"n":3}', packed: '{"m": 3, "n": 1.50}' }]);
  });
});
