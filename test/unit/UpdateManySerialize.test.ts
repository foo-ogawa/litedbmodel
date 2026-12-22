/** `updateMany` stores a value as `create` and `update` do: through the column's serializer. */
import 'reflect-metadata';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, SKIP, closeAllPools, column, model } from '../../src';
import type { ColumnsOf } from '../../src';

const Base = DBModel.createDBBase({ database: ':memory:', driver: 'sqlite', max: 1 } as never);
const tagged = (tag: string) => [(v: unknown) => String(v).slice(tag.length), (v: unknown) => `${tag}${String(v)}`] as const;

@model('ums_row')
class RowModel extends Base {
  @column({ primaryKey: true }) id?: number;
  @column.custom(...tagged('k:')) code?: string;
  @column.custom(...tagged('v:')) secret?: string;
  @column.date() day?: string;
}
const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;

const stored = async () => (await Base.execute('SELECT * FROM ums_row ORDER BY id')).rows;

beforeEach(async () => {
  await Base.execute('DROP TABLE IF EXISTS ums_row');
  await Base.execute('CREATE TABLE ums_row (id INTEGER PRIMARY KEY, code TEXT, secret TEXT, day TEXT)');
  await Base.transaction(() => Row.createMany([
    [[Row.id, 1], [Row.code, 'a'], [Row.secret, 'one'], [Row.day, '2024-01-01']],
    [[Row.id, 2], [Row.code, 'b'], [Row.secret, 'two'], [Row.day, '2024-01-01']],
  ] as never));
});
afterAll(async () => { await closeAllPools(); });

describe('updateMany', () => {
  it('stores what update stores', async () => {
    const day = new Date(2024, 0, 2);
    await Base.transaction(() => Row.update([[Row.id, 1]] as never, [[Row.secret, 'new'], [Row.day, day]] as never));
    await Base.transaction(() => Row.updateMany([[[Row.id, 2], [Row.secret, 'new'], [Row.day, day]]] as never, { keyColumns: Row.id as never }));
    const [byUpdate, byUpdateMany] = await stored();
    expect(byUpdate).toMatchObject({ secret: 'v:new' });
    expect({ secret: byUpdateMany.secret, day: byUpdateMany.day }).toEqual({ secret: byUpdate.secret, day: byUpdate.day });
  });

  it('finds the rows by a serialized key column', async () => {
    const result = await Base.transaction(() => Row.updateMany(
      [[[Row.code, 'b'], [Row.secret, 'new']]] as never,
      { keyColumns: Row.code as never, returning: true },
    ));
    expect(result!.values).toEqual([[2]]);
    expect((await stored()).map((r) => r.secret)).toEqual(['v:one', 'v:new']);
  });

  it('leaves a SKIPped value as stored', async () => {
    await Base.transaction(() => Row.updateMany([
      [[Row.id, 1], [Row.secret, SKIP]],
      [[Row.id, 2], [Row.secret, 'new']],
    ] as never, { keyColumns: Row.id as never }));
    expect((await stored()).map((r) => r.secret)).toEqual(['v:one', 'v:new']);
  });
});
