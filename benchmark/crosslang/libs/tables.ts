/**
 * The table of the libraries of one database, of the lines `run.sh` wrote: for each operation the median of each series, and
 * how many times the hand-written functions' it is. A set is a process; the median of a series is that of the medians of its
 * sets. `report.ts` prints it, and the documents embed it.
 */

import { readFileSync } from 'node:fs';
import { median } from '../../stats.mjs';
import { ORM_OPS } from '../contract.js';

/** The columns by what they are, and what each reads relations with. SQL that a user of a library writes by hand is not compared. */
// @implements BENCH-3
const KINDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  Baseline: { hand: 'SQL on the driver' },
  'Query builder': { kysely: 'jsonArrayFrom', drizzle: 'with', 'drizzle-prepared': 'with, prepare' },
  ORM: { runtime: 'DBModel', generated: 'generated code', published: 'DBModel, published', prisma: 'include', 'prisma-named': 'include, named', typeorm: 'relations', 'typeorm-query': 'relations, query' },
};
// @implements BENCH-3
const COLUMNS = Object.entries(KINDS).flatMap(([kind, of]) => Object.entries(of).map(([name, api]) => ({ name, title: `${kind}<br>${name}<br>${api}` })));

/**
 * What is not measured: in TypeORM the children of a relation read by a statement of its own are looked for in a list, 10 seconds
 * and more for 10,000 of them. Every series that is measured runs an operation as many times.
 */
// @implements BENCH-3
export const isTooSlow = (name: string, op: string): boolean => name === 'typeorm-query' && (op === 'nestedRelations' || op === 'compositeRelations');

/** op → series → the times of each set. */
// @implements BENCH-3
export type Times = Map<string, Map<string, Map<number, number[]>>>;

// @implements BENCH-3
export function read(file: string): { times: Times; series: string[] } {
  const times: Times = new Map();
  const series = new Set<string>();
  let set = -1;
  for (const line of readFileSync(file, 'utf8').trim().split('\n')) {
    if (line.startsWith('set,')) { set = Number(line.slice(4)); continue; }
    const [name, , op, , us] = line.split(',');
    series.add(name);
    if (!times.has(op)) times.set(op, new Map());
    const of = times.get(op)!;
    if (!of.has(name)) of.set(name, new Map());
    const sets = of.get(name)!;
    if (!sets.has(set)) sets.set(set, []);
    sets.get(set)!.push(Number(us));
  }
  return { times, series: [...series] };
}

// @implements BENCH-3
const middle = (sets: Map<number, number[]>): number => median([...sets.values()].map((us) => median(us)));
// @implements BENCH-3
const time = (us: number): string => us.toLocaleString('en-US', { maximumSignificantDigits: 3 });

/** The markdown table of the lines of `file` (µs; in brackets, times the hand-written functions), of the series `only` names. */
// @implements BENCH-3
export function libsTable(file: string, only?: readonly string[]): string {
  const { times, series } = read(file);
  const unknown = series.filter((name) => !COLUMNS.some((c) => c.name === name));
  if (unknown.length > 0) throw new Error(`${file}: no column for ${unknown.join(', ')}`);
  const columns = COLUMNS.filter((c) => (c.name === 'hand' || series.includes(c.name)) && (only?.includes(c.name) ?? true));
  const lines = [`| Operation | ${columns.map((c) => c.title).join(' | ')} |`, `|---|${columns.map(() => '--:|').join('')}`];
  for (const { id } of ORM_OPS) {
    const of = times.get(id);
    if (of === undefined) continue;
    const hand = of.has('hand') ? middle(of.get('hand')!) : undefined;
    const cells = columns.map(({ name }) => {
      const sets = of.get(name);
      if (sets === undefined) return '—';
      const us = middle(sets);
      return name === 'hand' || hand === undefined ? time(us) : `${time(us)} (${(us / hand).toFixed(2)})`;
    });
    lines.push(`| ${id} | ${cells.join(' | ')} |`);
  }
  if (columns.some(({ name }) => ORM_OPS.some(({ id }) => times.has(id) && isTooSlow(name, id)))) lines.push('', '—: not measured. TypeORM looks for the children of each row in a list of all of them, and one call takes 10 seconds or more.');
  return lines.join('\n');
}
