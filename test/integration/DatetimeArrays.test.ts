/** A `@column.datetimeArray()` column holds the instants it is given, on every database and by every write. */
import 'reflect-metadata';
import { afterAll, describe, expect, it } from 'vitest';
import { DBModel, closeAllPools, column, model } from '../../src';
import type { ColumnsOf } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests, sqliteConfig } from '../helpers/setup';

const savedOptions = process.env.PGOPTIONS;
afterAll(async () => {
  await closeAllPools();
  if (savedOptions === undefined) delete process.env.PGOPTIONS;
  else process.env.PGOPTIONS = savedOptions;
});

const lists = [[new Date('2024-06-01T03:00:00.250Z'), null, new Date('9999-12-31T23:59:59.999Z')], [], null, [new Date('2026-11-01T06:30:00Z')]];

describe.skipIf(skipIntegrationTests).each([
  ['sqlite', '', sqliteConfig, 'TEXT'],
  ['mysql', '', mysqlConfig, 'JSON'],
  ['postgres', 'UTC', { ...pgConfig, max: 31 }, 'timestamptz[]'],
  ['postgres', 'Asia/Tokyo', { ...pgConfig, max: 32 }, 'timestamptz[]'],
  ['postgres', 'America/New_York', { ...pgConfig, max: 33 }, 'timestamptz[]'],
] as const)('%s %s', (_db, zone, config, type) => {
  it('by create, createMany, update and updateMany', async () => {
    process.env.PGOPTIONS = `-c timezone=${zone || 'UTC'}`;
    const Base = DBModel.createDBBase(config);
    @model('mda_row')
    class RowModel extends Base {
      @column.number({ primaryKey: true }) id?: number;
      @column.datetimeArray() seenAt?: (Date | null)[];
    }
    const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;
    await Base.execute('DROP TABLE IF EXISTS mda_row');
    // Beside the array, a column no row of a batch names, whose domain is NOT NULL
    if (zone) await Base.execute('DROP DOMAIN IF EXISTS mda_required');
    if (zone) await Base.execute('CREATE DOMAIN mda_required AS int NOT NULL DEFAULT 1');
    await Base.execute(`CREATE TABLE mda_row (id INT PRIMARY KEY, seenAt ${type}${zone ? ', need mda_required' : ''})`);
    try {
      const rows = (from: number, value: (i: number) => unknown) => lists.map((_, i) => [[Row.id, from + i], [Row.seenAt, value(i)]]) as never;
      const text = (i: number) => lists[i]?.map((d) => d && d.toISOString()) ?? null;
      await Base.transaction(async () => {
        for (const row of rows(0, (i) => lists[i]) as never[]) await Row.create(row);
        await Row.createMany(rows(4, (i) => lists[i]));
        await Row.createMany(rows(8, text));
        await Row.createMany([12, 13, 14, 15, 16, 17, 18, 19].map((id) => [[Row.id, id]]));
        for (const i of [0, 1, 2, 3]) await Row.update([[Row.id, 12 + i]], [[Row.seenAt, lists[i]]] as never);
        await Row.updateMany(rows(16, (i) => lists[i]), { keyColumns: Row.id });
      });
      // PostgreSQL folds the unquoted column name, so it is read under the property's own
      const { rows: read } = await Base.execute(`SELECT id, seenAt AS "seenAt" FROM mda_row ORDER BY id`);
      expect(read.map((r) => Row.fromObject(r as never).seenAt)).toEqual([0, 1, 2, 3, 4].flatMap(() => lists));
    } finally {
      await Base.execute('DROP TABLE mda_row');
      if (zone) await Base.execute('DROP DOMAIN mda_required');
    }
  });
});
