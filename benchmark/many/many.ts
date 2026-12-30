/**
 * The TypeScript cell of the bench of many rows. A process runs one side: what the compiler learnt of one would tell on another.
 *
 *   many.js check <postgres|mysql> <rows>                          # do the sides give the same rows
 *   many.js time <postgres|mysql> <side> <op> <rows> <set> <reps>  # typescript,<side>,<op>,<rows>,<set>,<us>,<bytes>,,<gcs>
 *   many.js peak <postgres|mysql> <side> <op> <rows>               # typescript,<side>,<op>,<rows>,<the most memory of the process, kB>
 *
 * The bytes are the growth of the heap over a call, which a collection in it makes smaller. Sides: hand, generated, dbmodel.
 */

import { deepStrictEqual } from 'node:assert';
import { readFileSync } from 'node:fs';
import { PerformanceObserver } from 'node:perf_hooks';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { closeAllPools, DBModel, Middleware } from '../../dist/index.cjs';
import { MYSQL_CONFIG, PG_CONFIG } from '../crosslang/ts-cell/cell.js';
import { Rows } from './rows.js';

// @implements BENCH-1
type Read = (rows: number) => Promise<unknown[]>;
// @implements BENCH-1
const [mode, dialect, ...rest] = process.argv.slice(2);
// @implements BENCH-1
const COLUMNS = { narrow: 'id, group_id, title, note', wide: 'id, group_id, title, note, big, body, amount, score, flag, at' } as const;
// @implements BENCH-1
const OPS = ['narrow', 'wide'] as const;

// @implements BENCH-1
class Narrow {
  // @implements BENCH-1
  constructor(readonly id: bigint, readonly group_id: bigint, readonly title: string, readonly note: string | null) {}
}
// @implements BENCH-1
class Wide {
  // @implements BENCH-1
  constructor(
    readonly id: bigint, readonly group_id: bigint, readonly title: string, readonly note: string | null, readonly big: bigint,
    readonly body: string, readonly amount: string, readonly score: number, readonly flag: boolean, readonly at: string,
  ) {}
}
// @implements BENCH-1
const OF = {
  narrow: (r: any): Narrow => new Narrow(BigInt(r.id), BigInt(r.group_id), r.title, r.note),
  wide: (r: any): Wide => new Wide(BigInt(r.id), BigInt(r.group_id), r.title, r.note, BigInt(r.big), r.body, r.amount, r.score, Boolean(r.flag), r.at),
};
// @implements BENCH-1
const statement = (op: 'narrow' | 'wide', mark: string): string => `SELECT ${COLUMNS[op]} FROM rows_bench ORDER BY id ASC LIMIT ${mark}`;

/** Closes what the side opened. */
// @implements BENCH-1
let close = (): Promise<unknown> => closeAllPools();

// @implements BENCH-1
function hand(op: 'narrow' | 'wide'): Read {
  if (dialect === 'postgres') {
    // An int8 and a timestamp are taken as the text the server sends.
    const types = { getTypeParser: (oid: number, format?: string) => (oid === 20 || oid === 1114 ? (v: string) => v : pg.types.getTypeParser(oid as never, format as never)) };
    const pool = new pg.Pool({ ...PG_CONFIG, max: 1, types } as never);
    close = () => pool.end();
    return async (n) => (await pool.query({ name: op, text: statement(op, '$1'), values: [n] })).rows.map(OF[op]);
  }
  const { host, port, database, user, password } = MYSQL_CONFIG;
  const pool = mysql.createPool({ host, port, database, user, password, connectionLimit: 1, supportBigNumbers: true, dateStrings: true });
  close = () => pool.end();
  return async (n) => ((await pool.execute(statement(op, '?'), [String(n)]))[0] as never[]).map(OF[op]);
}

// @implements BENCH-1
async function side(name: string, op: 'narrow' | 'wide'): Promise<Read> {
  if (name === 'hand') return hand(op);
  if (name === 'generated') await import(`./gen/rows_${dialect}.js`);
  const { allowPublicKeyRetrieval, ...mysqlConfig } = MYSQL_CONFIG;
  DBModel.setConfig(dialect === 'postgres' ? PG_CONFIG : { ...mysqlConfig, mysql2: { allowPublicKeyRetrieval } });
  return (n) => Middleware.run(() => Rows[op](n));
}

/** The columns of the rows, as plain values. */
// @implements BENCH-1
const plain = (rows: unknown[], op: 'narrow' | 'wide'): unknown[] => rows.map((r) => COLUMNS[op].split(', ').map((c) => (r as Record<string, unknown>)[c]));

// @implements BENCH-1
let sink: unknown;
// @implements BENCH-1
const collect = (globalThis as { gc?: () => void }).gc ?? ((): void => {});

if (mode === 'check') {
  const rows = Number(rest[0]);
  for (const op of OPS) {
    const want = plain(await (await side('hand', op))(rows), op);
    await close();
    close = () => closeAllPools();
    for (const name of ['dbmodel', 'generated']) {
      deepStrictEqual(plain(await (await side(name, op))(rows), op), want, `${dialect} ${name} ${op}`);
      console.log(`${dialect} ${name} ${op}: ${want.length} rows, those of the hand-written function`);
    }
  }
} else {
  const [name, op, rows, set, reps] = [rest[0], rest[1] as 'narrow' | 'wide', Number(rest[2]), rest[3], Number(rest[4])];
  const read = await side(name, op);
  if (mode === 'peak') {
    for (let i = 0; i < 20; i++) sink = await read(rows);
    console.log(['typescript', name, op, rows, /VmHWM:\s+(\d+)/.exec(readFileSync('/proc/self/status', 'utf8'))![1]].join());
  } else {
    let collections = 0;
    const observer = new PerformanceObserver((list) => { collections += list.getEntries().length; });
    observer.observe({ entryTypes: ['gc'] });
    const flush = (): Promise<void> => new Promise((done) => setTimeout(done, 20));
    for (let i = Math.max(3, Math.min(3000, Math.ceil(60_000 / rows))); i > 0; i--) sink = await read(rows);
    sink = null;
    collect();
    const before = process.memoryUsage().heapUsed;
    sink = await read(rows);
    const bytes = process.memoryUsage().heapUsed - before;
    sink = null;
    collect();
    await flush();
    collections = 0;
    const us: number[] = [];
    for (let i = 0; i < reps; i++) {
      const from = process.hrtime.bigint();
      sink = await read(rows);
      us.push(Number(process.hrtime.bigint() - from) / 1e3);
    }
    await flush();
    us.sort((a, b) => a - b);
    console.log(['typescript', name, op, rows, set, us[reps >> 1].toFixed(1), bytes, '', (collections / reps).toFixed(2)].join());
  }
}
await close();
if (sink === undefined && mode !== 'check') throw new Error('nothing was read');
