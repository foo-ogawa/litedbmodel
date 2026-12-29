/** Writes what the published version does with the pairs of `values.ts`. Run by `full/published.sh`, only after a release: made with a later version, it would take in what became worse. */
import { writeFileSync } from 'node:fs';
import { afterAll, it } from 'vitest';
import { closeAllPools, DBModel } from '../../../src';
import { cells, fileOf, short } from '../check-values';
import { outcome, type Dialect } from '../run-values';
import { mysqlConfig, pgConfig } from '../../helpers/setup';

afterAll(async () => { await closeAllPools(); });
it('writes the outcomes', async () => {
  for (const [dialect, config] of Object.entries({ sqlite: { driver: 'sqlite', database: ':memory:' }, postgres: pgConfig, mysql: mysqlConfig }) as [Dialect, never][]) {
    DBModel.setConfig(config);
    const made: Record<string, string> = {};
    for (const { name, place, kind } of cells()) {
      made[name] = short(await outcome(dialect, place, kind, 'with a middleware'));
      const without = short(await outcome(dialect, place, kind, 'without'));
      if (without !== made[name]) made[`${name} / without`] = without;
    }
    writeFileSync(fileOf(dialect), `${JSON.stringify({ version: process.env.PUBLISHED_VERSION, cells: made }, null, 1)}\n`);
  }
}, 300_000);
