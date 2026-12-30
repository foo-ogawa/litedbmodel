/** `updateMany` writes and matches a value as `update` does: through the column's serializer. */
import 'reflect-metadata';
import { beforeEach, describe, expect, it } from 'vitest';
import { DBModel, SKIP, column, model } from '../../src';
import type { ColumnsOf } from '../../src';

const Base = DBModel.createDBBase({ database: ':memory:', driver: 'sqlite', max: 1 } as never);

@model('um_row')
class RowModel extends Base {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.json<string>() code?: string;
  @column.json<string>() secret?: string;
  @column.datetime() at?: string;
}
const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;
const stored = async () => (await Base.execute('SELECT * FROM um_row ORDER BY id')).rows;
const updateMany = (rows: unknown[], keyColumns: unknown, returning = false) =>
  Base.transaction(() => Row.updateMany(rows as never, { keyColumns, returning } as never));

beforeEach(async () => {
  await Base.execute('DROP TABLE IF EXISTS um_row');
  await Base.execute('CREATE TABLE um_row (id INTEGER PRIMARY KEY, code TEXT, secret TEXT, at TEXT)');
  // A JSON string is stored with its quotes: what is stored is not what is given.
  await Base.execute(`INSERT INTO um_row VALUES (1,'"a"','"one"','2024-01-01 00:00:00'), (2,'"b"','"two"','2024-01-01 00:00:00')`);
});

// @verifies CRUD-6-01, COND-12
describe('updateMany', () => {
  it('stores what update stores', async () => {
    const at = new Date(2024, 0, 2);
    await Base.transaction(() => Row.update([[Row.id, 1]] as never, [[Row.secret, 'new'], [Row.at, at]] as never));
    await updateMany([[[Row.id, 2], [Row.secret, 'new'], [Row.at, at]]], Row.id);
    const [one, many] = await stored();
    expect(one.secret).toBe('"new"');
    expect([many.secret, many.at]).toEqual([one.secret, one.at]);
  });

  it('takes no JSON column as a key', async () => {
    await expect(updateMany([[[Row.code, 'b'], [Row.secret, 'new']]], Row.code)).rejects.toThrow("a column declared @column.json() cannot be used as a key (in 'code')");
    expect((await stored()).map((r) => r.secret)).toEqual(['"one"', '"two"']);
  });

  it('keeps a SKIPped value', async () => {
    await updateMany([[[Row.id, 1], [Row.secret, SKIP]], [[Row.id, 2], [Row.secret, 'new']]], Row.id);
    expect((await stored()).map((r) => r.secret)).toEqual(['"one"', '"new"']);
  });
});
