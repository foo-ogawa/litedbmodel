// The TypeScript ORM-bench cell (#162) — the harness. It opens one mode against one dialect, proves
// the statement counts, and times each op into the flat CSV the collector aggregates.
//
//   tsx benchmark/crosslang/ts-cell/main.ts <mode> <dialect> [reps] [warmup]
//   tsx benchmark/crosslang/ts-cell/main.ts safety <mode> <dialect>
//
// <mode> = codegen | runtime | sdk | sdk-number   <dialect> = sqlite | postgres | mysql
//
// TypeScript is the only language with three real execution paths, so the CSV's `cell` column carries
// the mode: `native` for codegen (the same surface the other languages' native cells measure), `runtime`
// for the imperative DBModel path, `sdk` for the raw-driver baseline. Connection targets come from the
// TEST_* environment, like every other cell.

import { ORM_OPS } from '../contract.js';
import { EXPECTED_STATEMENTS, TX_OPS } from './expectations.js';
import { DIALECTS, MODES, setupFor, writtenDigest, type Cell, type Dialect, type Mode, resolveInput } from './cell.js';
import { openLibrary } from './mode-library.js';
import { openSdk } from './mode-sdk.js';

// @implements BENCH-1
const OPS: readonly string[] = ORM_OPS.map((o) => o.id);
/** The CSV `cell` label per mode — `native` keeps codegen comparable with the other languages' rows. */
// @implements BENCH-1
const CSV_CELL: Readonly<Record<Mode, string>> = { codegen: 'native', runtime: 'runtime', sdk: 'sdk', 'sdk-number': 'sdk-number' };

// @implements BENCH-1
function open(mode: Mode, dialect: Dialect): Promise<Cell> {
  switch (mode) {
    case 'codegen':
      return openLibrary(dialect, true);
    case 'runtime':
      return openLibrary(dialect, false);
    case 'sdk':
      return openSdk(dialect);
    case 'sdk-number':
      return openSdk(dialect, { integers: 'number' });
  }
}

/** Run one op. A sync cell is called directly so its measurement is not charged a microtask. */
// @implements BENCH-1
async function step(cell: Cell, op: string, input: Record<string, unknown>): Promise<void> {
  if (cell.sync) cell.run(op, input);
  else await cell.run(op, input);
}

// @implements BENCH-1
async function safety(mode: Mode, dialect: Dialect): Promise<number> {
  const cell = await open(mode, dialect);
  const { inputs, compared } = setupFor(dialect);
  let failed = 0;
  try {
    for (const op of OPS) {
      if (cell.unsupported?.[op]) {
        console.log(`${op.padEnd(20)} NOT SUPPORTED — ${cell.unsupported[op]}`);
        continue;
      }
      await cell.seed();
      cell.resetCounters();
      await step(cell, op, resolveInput(inputs, op, 0));
      const got = cell.statements();
      const want = EXPECTED_STATEMENTS[op];
      const kind = TX_OPS.has(op) ? 'statements (BEGIN + body + COMMIT)' : 'statements';
      const rows = cell.rows();
      const values = [TX_OPS.has(op) ? writtenDigest(await cell.written()) : cell.returned()];
      for (const it of compared[op] ?? []) {
        cell.resetCounters();
        await step(cell, op, resolveInput(inputs, op, it));
        values.push(cell.returned());
      }
      // The machine-readable half, in the ONE format every cell prints, so `run-cells.sh` can hold the
      // ten cells to the same statements and rows per op instead of ten human tables being eyeballed.
      console.log(`proof,${CSV_CELL[mode]},${dialect},${op},${got},${rows ?? ''},${values.join('/')}`);
      const rowNote = `rows=${rows ?? '—'}`;
      if (got !== want) {
        console.log(`${op.padEnd(20)} ${kind}=${got} MISMATCH (expect ${want})  ${rowNote}`);
        failed++;
      } else {
        console.log(`${op.padEnd(20)} ${kind}=${got} (expect ${want})  ${rowNote}`);
      }
    }
  } finally {
    await cell.close();
  }
  return failed;
}

// @implements BENCH-1
async function measure(mode: Mode, dialect: Dialect, reps: number, warmup: number): Promise<void> {
  const cell = await open(mode, dialect);
  const { inputs } = setupFor(dialect);
  const label = CSV_CELL[mode];
  try {
    console.log('cell,dialect,op,iter,us,rows');
    for (const op of OPS) {
      if (cell.unsupported?.[op]) {
        console.error(`  skipping ${op}: ${cell.unsupported[op]}`);
        continue;
      }
      await cell.seed(); // clean fixture per op (as every other cell does)
      // One UN-TIMED probe per op measures the rows it moves — the report's per-row denominator (#170).
      // Off the timed seam by construction, so observing it costs the published latency nothing. It is
      // iteration 0, and warmup/timed start at 1: an op with a UNIQUE column must never see an id twice.
      cell.resetCounters();
      await step(cell, op, resolveInput(inputs, op, 0));
      const rows = cell.rows() ?? '';
      for (let it = 0; it < warmup; it++) await step(cell, op, resolveInput(inputs, op, it + 1));
      for (let it = 0; it < reps; it++) {
        const input = resolveInput(inputs, op, it + warmup + 1);
        const t = process.hrtime.bigint();
        await step(cell, op, input);
        const us = (Number(process.hrtime.bigint() - t) / 1000).toFixed(3);
        console.log(`${label},${dialect},${op},${it},${us},${rows}`);
      }
    }
  } finally {
    await cell.close();
  }
}

// @implements BENCH-1
function parseMode(v: string | undefined): Mode {
  if (!v || !MODES.includes(v as Mode)) throw new Error(`mode must be one of ${MODES.join(' | ')} (got ${v ?? 'nothing'})`);
  return v as Mode;
}
// @implements BENCH-1
function parseDialect(v: string | undefined): Dialect {
  if (!v || !DIALECTS.includes(v as Dialect))
    throw new Error(`dialect must be one of ${DIALECTS.join(' | ')} (got ${v ?? 'nothing'})`);
  return v as Dialect;
}

// @implements BENCH-1
const argv = process.argv.slice(2);
// @implements BENCH-1
if (argv[0] === 'safety') {
  const failed = await safety(parseMode(argv[1]), parseDialect(argv[2]));
  if (failed > 0) {
    console.error(`\nFAILED: ${failed} op(s) mismatched.`);
    process.exit(1);
  }
  console.error('\nOK: statement counts exact — relations N+1-free, batch writes one statement, tx atomic.');
} else {
  await measure(parseMode(argv[0]), parseDialect(argv[1]), Number(argv[2] ?? 300), Number(argv[3] ?? 30));
}
