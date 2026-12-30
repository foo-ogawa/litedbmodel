/**
 * A batch write of a passthrough column of bytes, some records of which give a text: each is stored as it is when no record
 * gives bytes. A value of another type fails, and nothing is written.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, model, type ColumnsOf } from '../../src';
import { CONFIG, DIALECTS } from '../helpers/bound';

const BYTES = new Uint8Array([1, 2]);

describe.each(DIALECTS)('bytes and other values of one column on %s', (dialect) => {
  @model('mixed_bytes_rows')
  class RowModel extends DBModel {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.passthrough() raw?: unknown;
  }
  const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;
  const given = [BYTES, 'abc', '0a0b', '7', null];
  const want = {
    sqlite: [['blob', '0102'], ['text', 'abc'], ['text', '0a0b'], ['text', '7'], ['null', null]],
    mysql: [['0102'], ['616263'], ['30613062'], ['37'], [null]],
    postgres: [['0102'], ['616263'], ['30613062'], ['37'], [null]],
  }[dialect];
  const stored = async () => {
    const sql = {
      sqlite: "SELECT typeof(raw) AS t, CASE WHEN typeof(raw) = 'blob' THEN lower(hex(raw)) ELSE CAST(raw AS TEXT) END AS v FROM mixed_bytes_rows ORDER BY id",
      mysql: 'SELECT LOWER(HEX(raw)) AS v FROM mixed_bytes_rows ORDER BY id',
      postgres: "SELECT encode(raw, 'hex') AS v FROM mixed_bytes_rows ORDER BY id",
    }[dialect];
    return (await DBModel.execute(sql)).rows.map((r) => (dialect === 'sqlite' ? [r.t, r.v] : [r.v]));
  };

  beforeAll(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    await DBModel.execute('DROP TABLE IF EXISTS mixed_bytes_rows');
    await DBModel.execute(`CREATE TABLE mixed_bytes_rows (id INT PRIMARY KEY, raw ${{ sqlite: 'BLOB', mysql: 'VARBINARY(200)', postgres: 'BYTEA' }[dialect]})`);
  });
  beforeEach(async () => {
    await DBModel.execute('DELETE FROM mixed_bytes_rows');
  });
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS mixed_bytes_rows');
    await closeAllPools();
  });

  it('createMany stores each value', async () => {
    for (const [i, v] of given.entries()) await DBModel.transaction(() => Row.create([[Row.id, BigInt(i + 1)], [Row.raw, v]] as never));
    expect(await stored()).toEqual(want);
    await DBModel.execute('DELETE FROM mixed_bytes_rows');
    await DBModel.transaction(() => Row.createMany(given.map((v, i) => [[Row.id, BigInt(i + 1)], [Row.raw, v]]) as never));
    expect(await stored()).toEqual(want);
  });

  it.each([7, 7n, true, new Date(0), { n: 10n }, [1]])('%s is no value of the column, and no row is written', async (value) => {
    const refused = (write: () => Promise<unknown>) => expect(DBModel.transaction(write)).rejects.toThrow("(in 'raw')");
    await refused(() => Row.create([[Row.id, 1n], [Row.raw, value]]));
    await refused(() => Row.createMany([[[Row.id, 1n], [Row.raw, BYTES]], [[Row.id, 2n], [Row.raw, value]]]));
    expect(await stored()).toEqual([]);
  });

  it('updateMany stores each value', async () => {
    await DBModel.execute('INSERT INTO mixed_bytes_rows (id) VALUES (1), (2), (3), (4), (5)');
    await DBModel.transaction(() => Row.updateMany(given.map((v, i) => [[Row.id, BigInt(i + 1)], [Row.raw, v]]) as never, { keyColumns: Row.id } as never));
    expect(await stored()).toEqual(want);
  });
});
