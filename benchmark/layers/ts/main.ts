/**
 * The TypeScript cell of the layered bench: `ts,<layer>,<op>,<side>,<ns>,<allocs>,<bytes>` per line. V8 reports no count
 * of allocations; the bytes are the growth of the heap over calls that no collection interrupts.
 *
 *   tsx --tsconfig benchmark/tsconfig.json --expose-gc --max-semi-space-size=1024 benchmark/layers/ts/main.ts [mysql]
 */

import { deepStrictEqual } from 'node:assert';
import { MYSQL, OPS, sent } from './replay.js';
import * as gen from './gen.js';
import * as hand from './hand.js';

// @implements BENCH-2
type Call = () => Promise<unknown>;
// @implements BENCH-2
const ROUNDS = 21;
// @implements BENCH-2
const BATCH_NS = 10e6;

// @implements BENCH-2
async function timed(call: Call, n: number): Promise<number> {
  const start = process.hrtime.bigint();
  for (let i = 0; i < n; i++) await call();
  return Number(process.hrtime.bigint() - start) / n;
}
/** The number of calls that fill a batch, once the call is compiled. */
// @implements BENCH-2
async function warm(call: Call): Promise<number> {
  let ns = await timed(call, 1);
  for (let i = 0; i < 20; i++) ns = await timed(call, Math.max(1, Math.round(BATCH_NS / ns)));
  return Math.max(1, Math.round(BATCH_NS / ns));
}
// @implements BENCH-2
async function heapGrowth(call: Call): Promise<number> {
  const over = async (n: number): Promise<number> => {
    gc!();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < n; i++) await call();
    return (process.memoryUsage().heapUsed - before) / n;
  };
  return over(Math.min(1000, Math.max(1, Math.round(100e6 / (await over(1))))));
}
// @implements BENCH-2
const median = (xs: number[]): number => xs.sort((a, b) => a - b)[xs.length >> 1];

// @implements BENCH-2
for (const [layer, sides] of [[1, [gen.layer1, hand.layer1]], [2, [gen.layer2, hand.layer2]]] as const) {
  if (MYSQL && layer === 1) continue;
  for (const op of OPS.filter((name) => sides.every((side) => side[name] !== undefined))) {
    const calls = sides.map((side) => side[op]);
    const [a, b] = [[await gen.plain(await calls[0]()), sent.params], [await gen.plain(await calls[1]()), sent.params]];
    deepStrictEqual(JSON.parse(text(a)), JSON.parse(text(b)), `layer ${layer} ${op}`);
    const n = [await warm(calls[0]), await warm(calls[1])];
    const ns: [number[], number[]] = [[], []];
    for (let r = 0; r < ROUNDS; r++) for (const s of [0, 1] as const) ns[s].push(await timed(calls[s], n[s]));
    for (const s of [0, 1] as const) console.log(['ts', layer, op, ['generated', 'hand'][s], median(ns[s]).toFixed(1), '', (await heapGrowth(calls[s])).toFixed(0)].join());
  }
}

// @implements BENCH-2
function text(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));
}
