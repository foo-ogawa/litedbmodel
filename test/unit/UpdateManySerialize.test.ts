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
  @column.date() day?: string;
}
const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;
const stored = async () => (await Base.execute('SELECT * FROM um_row ORDER BY id')).rows;
const updateMany = (rows: unknown[], keyColumns: unknown, returning = false) =>
  Base.transaction(() => Row.updateMany(rows as never, { keyColumns, returning } as never));

beforeEach(async () => {
  await Base.execute('DROP TABLE IF EXISTS um_row');
  await Base.execute('CREATE TABLE um_row (id INTEGER PRIMARY KEY, code TEXT, secret TEXT, day TEXT)');
  // A JSON string is stored with its quotes: what is stored is not what is given.
  await Base.execute(`INSERT INTO um_row VALUES (1,'"a"','"one"','2024-01-01'), (2,'"b"','"two"','2024-01-01')`);
});

// @verifies CRUD-6-01, COND-12
describe('updateMany', () => {
  it('stores what update stores', async () => {
    const day = new Date(2024, 0, 2);
    await Base.transaction(() => Row.update([[Row.id, 1]] as never, [[Row.secret, 'new'], [Row.day, day]] as never));
    await updateMany([[[Row.id, 2], [Row.secret, 'new'], [Row.day, day]]], Row.id);
    const [one, many] = await stored();
    expect(one.secret).toBe('"new"');
    expect([many.secret, many.day]).toEqual([one.secret, one.day]);
  });

  it('matches a key column by its stored value, and reports the row', async () => {
    const result = await updateMany([[[Row.code, 'b'], [Row.secret, 'new']]], Row.code, true);
    expect(result!.values.map(([id]) => Number(id))).toEqual([2]);
    expect((await stored()).map((r) => r.secret)).toEqual(['"one"', '"new"']);
  });

  it('keeps a SKIPped value', async () => {
    await updateMany([[[Row.id, 1], [Row.secret, SKIP]], [[Row.id, 2], [Row.secret, 'new']]], Row.id);
    expect((await stored()).map((r) => r.secret)).toEqual(['"one"', '"new"']);
  });
});
