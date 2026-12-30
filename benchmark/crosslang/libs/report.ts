/**
 * The tables of the libraries, of the lines `run.sh` wrote: for each operation the median of each series, and how many times
 * the hand-written functions' it is. A set is a process; the median of a series is that of the medians of its sets.
 *
 *   tsx report.ts [file ...]    # default: results/libs.*.csv
 *   tsx report.ts --save        # and the numbers of PostgreSQL into ../../results/benchmark-results.csv, of which the documents are made
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { median } from '../../stats.mjs';
import { libsTable, read } from './tables.js';
import { CODEGEN_SERIES, DRIZZLE, KYSELY, PRISMA, RUNTIME_SERIES, TYPEORM, type OrmSeries } from '../../orm-series.js';
import { ORM_OPS } from '../contract.js';

// @implements BENCH-3
const RESULTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'results');
/** The series of the published table, by the name `main.ts` has for each: the usual way of every library. */
// @implements BENCH-3
const PUBLISHED: Readonly<Record<string, OrmSeries>> = { runtime: RUNTIME_SERIES, generated: CODEGEN_SERIES, kysely: KYSELY, drizzle: DRIZZLE, typeorm: TYPEORM, prisma: PRISMA };

// @implements BENCH-3
const args = process.argv.slice(2);
// @implements BENCH-3
const save = args.includes('--save');
// @implements BENCH-3
const given = args.filter((a) => a !== '--save');
// @implements BENCH-3
const files = given.length > 0 ? given : ['postgres', 'mysql', 'sqlite', 'memory'].map((d) => join(RESULTS, `libs.${d}.csv`)).filter((f) => existsSync(f));

// @implements BENCH-3
for (const file of files) {
  console.log(`\n### ${basename(file, '.csv')} (µs; in brackets, times the hand-written functions)\n`);
  console.log(libsTable(file));
}

// @implements BENCH-3
if (save) {
  const { times } = read(join(RESULTS, 'libs.postgres.csv'));
  // The version that was measured, beside its numbers: the documents show this one, whatever package.json says later.
  const { version } = JSON.parse(readFileSync(join(RESULTS, '..', '..', '..', 'package.json'), 'utf8')) as { version: string };
  const rows = ['Operation,ORM,Median,IQR,StdDev,Min,Max,Iterations,Version'];
  for (const { id, label } of ORM_OPS) {
    for (const [name, series] of Object.entries(PUBLISHED)) {
      const ms = [...(times.get(id)?.get(name)?.values() ?? [])].flat().map((us) => us / 1000).sort((a, b) => a - b);
      if (ms.length === 0) throw new Error(`${id}: there is no time of ${name}`);
      const mean = ms.reduce((a, b) => a + b, 0) / ms.length;
      const deviation = Math.sqrt(ms.reduce((a, b) => a + (b - mean) ** 2, 0) / ms.length);
      const quartile = (q: number): number => ms[Math.floor((ms.length - 1) * q)];
      rows.push(`"${label}","${series}",${[median(ms), quartile(0.75) - quartile(0.25), deviation, ms[0], ms[ms.length - 1]].map((n) => n.toFixed(4)).join(',')},${ms.length},${version}`);
    }
  }
  writeFileSync(join(RESULTS, '..', '..', 'results', 'benchmark-results.csv'), rows.join('\n'));
}
