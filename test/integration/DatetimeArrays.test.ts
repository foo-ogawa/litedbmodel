/** `@column.datetimeArray()` keeps its values on every database, written one row or many at a time. */
import 'reflect-metadata';
import { afterAll, expect, it } from 'vitest';
import { DBModel, closeAllPools, column, model } from '../../src';
import type { ColumnsOf } from '../../src';
import { mysqlConfig, pgConfig, sqliteConfig } from '../helpers/setup';

const databases = {
  sqlite: [sqliteConfig, 'TEXT'],
  postgres: [{ ...pgConfig, driver: 'postgres' as const }, 'timestamptz[]'],
  mysql: [mysqlConfig, 'JSON'],
} as const;

afterAll(() => closeAllPools());

// @verifies COL-2-01, COL-8
it.each(['sqlite', 'postgres', 'mysql'] as const)('%s', async (db) => {
  const [config, type] = databases[db];
  const Base = DBModel.createDBBase(config);
  @model('dta_row')
  class RowModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.datetimeArray() times?: (string | null)[];
  }
  const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;
  const iso = ['2024-06-01T03:00:00.250Z', null, '2024-12-31T23:59:59.000Z'];
  const instants = (times: (string | null)[] | null | undefined) => times?.map((t) => (t === null ? null : new Date(t).toISOString())) ?? times;
  await Base.execute('DROP TABLE IF EXISTS dta_row');
  await Base.execute(`CREATE TABLE dta_row (id INT PRIMARY KEY, times ${type})`);
  try {
    const dates = iso.map((t) => (t === null ? null : new Date(t)));
    await Base.transaction(async () => {
      await Row.create([[Row.id, 1], [Row.times, dates]] as never);
      await Row.create([[Row.id, 2], [Row.times, iso]] as never);
      await Row.createMany([[[Row.id, 3], [Row.times, dates]], [[Row.id, 4], [Row.times, []]], [[Row.id, 5], [Row.times, null]]] as never);
      await Row.createMany([6, 7].map((id) => [[Row.id, id]]) as never);
      await Row.update([[Row.id, 6]] as never, [[Row.times, iso]] as never);
      await Row.updateMany([[[Row.id, 7], [Row.times, dates]]] as never, { keyColumns: Row.id } as never);
    });
    const rows = await Row.find([], { order: 'id' });
    expect(rows.map((r) => instants(r.times))).toEqual([iso, iso, iso, [], null, iso, iso]);
    // What was read is written back as the same instants
    await Base.transaction(() => Row.update([[Row.id, 4]] as never, [[Row.times, rows[0].times]] as never));
    expect(instants((await Row.findOne([[Row.id, 4]]))!.times)).toEqual(iso);
  } finally {
    await Base.execute('DROP TABLE dta_row');
  }
});
