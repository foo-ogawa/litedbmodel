/**
 * The tables of the layered bench, of the lines `<lang>,<layer>,<op>,<side>,<ns>,<allocs>,<bytes>` on stdin: the median of
 * the runs, and the range of the ratio over them.
 *
 *   node report.mjs                       # print the tables
 *   node report.mjs --save <file>         # and keep the lines, to compare a later version with
 *   node report.mjs --check <file>        # and fail where a row is worse than in the lines kept
 *
 * Worse is more allocations, which do not vary (Go, Rust, Python), or a ratio to the hand-written function that is higher
 * by more than chance (`slowerThanKept`).
 *
 * After the tables, the gaps that remain: the rows slower than the hand-written function in every run, each with its reason from
 * gaps.json (`contract`: work the contract asks for, `removable`: work that can go). A row that is not slower in every run is
 * within the error of the measurement.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { median, slowerThanKept } from '../stats.mjs';

// @implements BENCH-2
const LANGS = { ts: 'TypeScript', go: 'Go', rust: 'Rust', python: 'Python', php: 'PHP' };

/** `<layer>,<op>,<lang>` → { generated: [[ns, allocs, bytes], …], hand: […] } */
// @implements BENCH-2
function runsOf(text) {
  const runs = new Map();
  for (const line of text.trim().split('\n')) {
    const [lang, layer, op, side, ...numbers] = line.split(',');
    const key = [layer, op, lang].join();
    if (!runs.has(key)) runs.set(key, { generated: [], hand: [] });
    runs.get(key)[side].push(numbers.map((n) => (n === '' ? null : Number(n))));
  }
  return runs;
}
// @implements BENCH-2
const ratiosOf = ({ generated, hand }) => generated.map(([ns], i) => ns / hand[i][0]);
// @implements BENCH-2
const mediansOf = (side) => [0, 1, 2].map((i) => (side[0][i] === null ? null : median(side.map((numbers) => numbers[i]))));

// @implements BENCH-2
const time = (ns) => (ns < 1e3 ? `${ns.toFixed(0)} ns` : ns < 1e6 ? `${(ns / 1e3).toFixed(2)} µs` : `${(ns / 1e6).toFixed(2)} ms`);
// @implements BENCH-2
const count = (n) => (n === null ? 'not measured' : n.toLocaleString('en-US'));

// @implements BENCH-2
const text = readFileSync(0, 'utf8');
// @implements BENCH-2
const runs = runsOf(text);
// @implements BENCH-2
for (const layer of ['1', '2']) {
  console.log(`\n### Layer ${layer}\n`);
  console.log('| Operation | Language | Time: generated | Time: hand | ÷ (range) | Allocations: generated | hand | Bytes: generated | hand | ÷ |');
  console.log('|---|---|--:|--:|--:|--:|--:|--:|--:|--:|');
  for (const [key, row] of runs) {
    const [at, op, lang] = key.split(',');
    if (at !== layer) continue;
    const ratios = ratiosOf(row);
    const [g, h] = [mediansOf(row.generated), mediansOf(row.hand)];
    const range = `${median(ratios).toFixed(2)} (${Math.min(...ratios).toFixed(2)}–${Math.max(...ratios).toFixed(2)})`;
    console.log(`| ${op} | ${LANGS[lang]} | ${time(g[0])} | ${time(h[0])} | ${range} | ${count(g[1])} | ${count(h[1])} | ${count(g[2])} | ${count(h[2])} | ${(g[2] / h[2]).toFixed(2)} |`);
  }
}

/** `<layer>,<op>,<lang>` → why the generated function is slower there: { kind: 'contract' | 'removable', why }. */
// @implements BENCH-2
const REASONS = JSON.parse(readFileSync(new URL('gaps.json', import.meta.url), 'utf8'));
// @implements BENCH-2
const KINDS = { contract: 'Work the contract asks for', removable: 'Can be removed' };
// @implements BENCH-2
const slowerInEveryRun = [...runs].filter(([, row]) => Math.min(...ratiosOf(row)) > 1);
console.log('\n### Gaps that remain\n');
console.log('Whether the generated code is a zero-cost abstraction is judged on Layer 1. Layer 2 adds the runtime and the driver.\n');
console.log('| Layer | Operation | Language | ÷ | Kind | Reason |');
console.log('|--:|---|---|--:|---|---|');
for (const [key, row] of slowerInEveryRun) {
  const [layer, op, lang] = key.split(',');
  const reason = REASONS[key];
  console.log(`| ${layer} | ${op} | ${LANGS[lang]} | ${median(ratiosOf(row)).toFixed(2)} | ${reason ? KINDS[reason.kind] : '**not explained**'} | ${reason?.why ?? ''} |`);
}
console.log(`\nThe other ${runs.size - slowerInEveryRun.length} of ${runs.size} rows are within the error of the measurement, or faster.`);

// @implements BENCH-2
const [mode, file] = process.argv.slice(2);
// @implements BENCH-2
if (mode === '--save') writeFileSync(file, text);
if (mode === '--check') {
  const kept = runsOf(readFileSync(file, 'utf8'));
  const both = [...runs].filter(([key]) => kept.has(key));
  const worse = both.flatMap(([key, row]) => {
    const [now, then] = [mediansOf(row.generated)[1], mediansOf(kept.get(key).generated)[1]];
    return now !== null && then !== null && now > then ? [`${key}: ${then} → ${now} allocations`] : [];
  });
  worse.push(...slowerThanKept(both.map(([key, row]) => [key, ratiosOf(row), ratiosOf(kept.get(key))])));
  console.log(`\n${both.length} rows compared with ${file}: ${worse.length} worse${worse.map((w) => `\n  ${w}`).join('')}`);
  if (both.length === 0 || worse.length > 0) process.exitCode = 1;
}
