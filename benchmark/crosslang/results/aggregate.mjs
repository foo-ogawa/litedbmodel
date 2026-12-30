// Aggregate the committed raw per-iteration CSVs into the report. Reads ONLY the committed raw data —
// every printed number traces to a saved CSV line (reproducible, non-fabricated).
//
//   node benchmark/crosslang/results/aggregate.mjs
//   node benchmark/crosslang/results/aggregate.mjs --check <directory>   # and fail where an operation is slower than in the
//                                                                        # results kept there (`slowerThanKept`)
//
// Layout: `<lang>.<surface>.<dialect>.csv` at this directory's root is the scale-1 fixture (the one the
// ORM-vs-ORM bench measures against). A subdirectory named `scale-<factor>` holds the same files
// re-measured over a re-scaled fixture (`emit-setup.ts <factor>`); with two or more scales present, the
// per-op latency is regressed on the measured row count to split the FIXED per-call overhead (the
// intercept) from the PER-ROW cost (the slope) — #170.
//
// CSV rows: `cell,dialect,op,iter,us,rows`. `rows` is the number of rows the op moved across the
// DB→client boundary, measured by each cell at its own exec seam. It is the per-row normalization
// denominator, and — because every cell of every language runs byte-identical SQL over one shared
// fixture — cells that disagree on it are doing DIFFERENT work, which the fairness section reports
// loudly instead of averaging away.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { slowerThanKept } from '../../stats.mjs';

// @implements BENCH-1
const HERE = dirname(fileURLToPath(import.meta.url));
// @implements BENCH-1
const OUT_MD = resolve(HERE, '../../CROSS-LANG.md');

// Every rendered line goes to the report file as well as stdout — the committed report and what this
// prints can never disagree.
// @implements BENCH-1
const out = [];
// @implements BENCH-1
const console_log = console.log;
// @implements BENCH-1
const log = (line = '') => { out.push(line); console_log(line); };
/** The operations by what decides their time: the call, the rows of a list, the rows of relations, the write. */
// @implements BENCH-1
const GROUPS = [
  ['Reads of a few rows', ['findFirst', 'findUnique', 'nestedFindFirst', 'nestedFindUnique'], 'The time of one call: a difference of less than 20 % is within what the runs vary by.'],
  ['Lists', ['findAll', 'filterPaginateSort', 'nestedFindAll'], '20 to 1,650 rows.'],
  ['Large reads of relations', ['nestedRelations', 'compositeRelations'], '50 to 150 parents, another number each time, each with 10 children and 100 grandchildren.'],
  ['Writes', ['create', 'update', 'upsert', 'createMany', 'upsertMany', 'updateMany', 'nestedCreate', 'nestedUpsert', 'nestedUpdate', 'delete'], 'Each in a transaction, `BEGIN` and `COMMIT` included.'],
];
// @implements BENCH-1
const OPS = GROUPS.flatMap(([, ops]) => ops);
// @implements BENCH-1
const LANGS = ['typescript','go','rust','python','php'];
// @implements BENCH-1
const DIALECTS = ['sqlite','postgres','mysql'];
// @implements BENCH-1
const FILE_RE = /^([a-z]+)\.(native|sdk|sdk-number|runtime)\.(sqlite|postgres|mysql)\.csv$/;

// @implements BENCH-1
function p50(nums){ if(!nums.length) return null; const s=[...nums].sort((a,b)=>a-b); const m=Math.floor(s.length/2); return s.length%2? s[m] : (s[m-1]+s[m])/2; }

// key: scale|lang|surface|dialect|op -> {us:[…], rows:Set}
// @implements BENCH-1
const data = new Map();
// @implements BENCH-1
const scales = new Set();

// @implements BENCH-1
function readDir(dir, scale, data) {
  for (const f of readdirSync(dir)) {
    const path = join(dir, f);
    if (statSync(path).isDirectory()) {
      const m = f.match(/^scale-([0-9.]+)$/);
      if (m) readDir(path, Number(m[1]), data);
      continue;
    }
    const m = f.match(FILE_RE);
    if (!m) continue;
    const [, lang, surface, dialect] = m;
    scales.add(scale);
    for (const line of readFileSync(path, 'utf8').trim().split('\n')) {
      if (line.startsWith('cell,')) continue;
      const c = line.split(',');
      if (c.length < 5) continue;
      const [, dcol, op, , us, rows] = c;
      if (dcol !== dialect) continue; // guard: the CSV's own dialect column must match the filename
      const key = `${scale}|${lang}|${surface}|${dialect}|${op}`;
      let e = data.get(key);
      if (!e) data.set(key, (e = { us: [], rows: new Set() }));
      e.us.push(Number(us));
      // An empty `rows` field means the cell has no row-observing seam (TS runtime on SQLite reaches the DB
      // through the in-proc path, whose only hook carries the SQL text). Recorded as unknown, never 0.
      if (rows !== undefined && rows !== '') e.rows.add(Number(rows));
    }
  }
}
// @implements BENCH-1
readDir(HERE, 1, data);

/** How many statements an operation sends on a database (run-cells.sh), by `<dialect>|<op>`. */
// @implements BENCH-1
const statements = new Map(DIALECTS.flatMap((dialect) => {
  const file = join(HERE, `statements.${dialect}.csv`);
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').slice(1).map((line) => line.split(',')).map(([op, n]) => [`${dialect}|${op}`, n]) : [];
}));
// @implements BENCH-1
const at = (scale, lang, surface, dialect, op) => data.get(`${scale}|${lang}|${surface}|${dialect}|${op}`);
/**
 * The rows an op moved: a number when the cell reported ONE value, `null` when it has no row-observing
 * seam, and the SET when the cell reported several across its own iterations.
 *
 * Those last two were both `null`, which classified a cell whose own row count FLUCTUATES as "no seam" —
 * printed as a dash and passed over by the exit code. A cell that moves a different number of rows on
 * different iterations of one op is the most serious thing this gate can find, not the least.
 */
// @implements BENCH-1
function rowsOf(e){
  if (!e || e.rows.size === 0) return null;
  if (e.rows.size > 1) return e.rows;   // unstable within the cell — a disagreement with ITSELF
  return [...e.rows][0];
}
// @implements BENCH-1
const fmt = (n, d = 0) => n == null ? '—' : n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });


// ── the report file: methodology, then the rendered tables ─────────────────────────────────────────
// @implements BENCH-1
const PREAMBLE = `# Cross-language ORM benchmark

Each language runs the SAME 19 ORM-comparison ops through TWO surfaces against the same database:
**native** = the litedbmodel-generated module over the shipped runtime; **sdk** = the same logical
operation hand-written against the raw driver, litedbmodel not in the path. Both bind params for reads
and writes alike and reuse their prepared statements. The native modules of all five languages are
generated from one TypeScript model declaration.

What the hand-written \`sdk\` functions do, the same in every language: they send the statements the generated code sends,
one for each level of a relation and one for a batch; they make an object of a declared class of each row, as one reads
rows over that driver; and they group the children by the key of the parent in a map. There are no hooks and no replicas.

Only the hand-written driver columns (\`sdk\`) contain SQL. Every other column is written with its library's own
calls, relations included; an op a library has no call for is written with the calls it has, and says so.

The fixture is that of \`orm-domain.ts\` — 1,000 users, 10,000 posts,
100,000 comments, plus the composite-key tenant graph (10 tenants, 1,000 tenant_users, 10,000 tenant_posts,
100,000 tenant_comments), 222,010 rows in all. It is re-applied before every op. A relation op
of many parents reads another number of them each time, 50 to 150, in one order that every cell shares
(\`parents.ts\`); each parent has 10 children and 100 grandchildren.

**rows/op is measured, per cell, at that cell's own exec seam** — the total rows the op moved across the
DB→client boundary, summed over its statements. Every cell runs over the one shared fixture, so cells that
disagree on rows/op are doing different work; the fairness section reports that rather than averaging it
away. A cell with no row-observing seam reports a dash, never a zero.
Latency is p50 over the timed iterations; the row count comes from one un-timed probe per op (of 100 parents), so the
published latencies do not pay for the observation.

Each language uses its own real driver per dialect (TypeScript: better-sqlite3 / pg / mysql2; Python:
sqlite3 / psycopg 3 / PyMySQL; PHP: PDO; Rust: rusqlite / tokio-postgres / sqlx, its sdk cell rusqlite /
postgres / mysql; Go: modernc.org/sqlite / pgx / go-sql-driver). Cross-language absolute times therefore carry
a driver caveat; within a language the native and sdk columns run the same driver, except Rust on PostgreSQL
and MySQL.

Reproduce: run \`benchmark/crosslang/emit-setup.ts\`, then \`benchmark/crosslang/run-cells.sh <dialect>\`, then
\`benchmark/crosslang/results/aggregate.mjs\`.
`;

// ── ① absolute p50 + the native÷sdk ratio, with the rows each op moved ─────────────────────────────
// @implements BENCH-1
for (const dialect of DIALECTS) {
  const present = LANGS.filter((l) => OPS.some((op) => at(1,l,'native',dialect,op) || at(1,l,'sdk',dialect,op)));
  if (!present.length) continue;
  log(`\n### ${dialect} — native_p50µs / sdk_p50µs (native÷sdk)\n`);
  for (const [group, ops, note] of GROUPS) {
  log(`\n**${group}** — ${note}\n`);
  log('| op | statements | rows/op | ' + present.join(' | ') + ' |');
  log('|----|--------:|--------:|' + present.map(()=>'----').join('|') + '|');
  for (const op of ops) {
    const rowSet = new Set(present.flatMap((l) => ['native','sdk'].map((s) => rowsOf(at(1,l,s,dialect,op)))).filter((r) => r !== null));
    const cells = present.map((l) => {
      const n = p50(at(1,l,'native',dialect,op)?.us ?? []);
      const s = p50(at(1,l,'sdk',dialect,op)?.us ?? []);
      if (n == null && s == null) return 'SKIP';
      const r = (n != null && s != null && s > 0) ? (n/s).toFixed(2)+'×' : '—';
      return `${n==null?'—':n.toFixed(0)}/${s==null?'—':s.toFixed(0)} (${r})`;
    });
    // More than one distinct value = the cells did different work; show them all rather than one of them.
    const rows = rowSet.size === 0 ? '—' : [...rowSet].sort((a,b)=>a-b).map((r)=>fmt(r)).join(' / ');
    log(`| ${op} | ${statements.get(`${dialect}|${op}`) ?? '—'} | ${rows} | ` + cells.join(' | ') + ' |');
  }
  }
}

// TypeScript alone has two integers to choose from: a hand-written function often leaves the driver's `number`.
// @implements BENCH-1
if (DIALECTS.some((dialect) => OPS.some((op) => at(1,'typescript','sdk-number',dialect,op)))) {
  log('\n### TypeScript — the hand-written functions with `bigint` and with `number` (p50 µs, native÷sdk)\n');
  log('> litedbmodel gives a `bigint`, which holds every value of an integer column; a `number` does not above 2^53.\n');
  log('| op | ' + DIALECTS.map((d) => `${d}: native | with bigint | with number`).join(' | ') + ' |');
  log('|----|' + DIALECTS.map(() => '---:|---:|---:').join('|') + '|');
  for (const op of OPS) {
    const cells = DIALECTS.flatMap((dialect) => {
      const [n, ...hands] = ['native','sdk','sdk-number'].map((s) => p50(at(1,'typescript',s,dialect,op)?.us ?? []));
      return [n == null ? '—' : n.toFixed(0), ...hands.map((h) => h == null ? '—' : `${h.toFixed(0)}${n == null || h <= 0 ? '' : ` (${(n/h).toFixed(2)}×)`}`)];
    });
    log(`| ${op} | ${cells.join(' | ')} |`);
  }
}

// ── ② per-row cost — the signal a 700-row fixture could not carry (#170) ───────────────────────────
// @implements BENCH-1
for (const dialect of DIALECTS) {
  const present = LANGS.filter((l) => OPS.some((op) => at(1,l,'native',dialect,op)));
  if (!present.length) continue;
  log(`\n### ${dialect} — per-row cost, native / sdk (ns per row)\n`);
  log('> Only ops that move rows. A write that returns nothing has no per-row cost and reads `—`;');
  log('> its cost is entirely the fixed per-call overhead of the latency table.\n');
  log('| op | rows/op | ' + present.join(' | ') + ' |');
  log('|----|--------:|' + present.map(()=>'----').join('|') + '|');
  for (const op of OPS) {
    const perRow = (l, s) => {
      const e = at(1,l,s,dialect,op);
      const rows = rowsOf(e);
      const us = p50(e?.us ?? []);
      if (!rows || us == null) return null;
      return (us * 1000) / rows;
    };
    const anyRows = present.some((l) => rowsOf(at(1,l,'native',dialect,op)) || rowsOf(at(1,l,'sdk',dialect,op)));
    if (!anyRows) continue;
    const rowSet = new Set(present.flatMap((l) => ['native','sdk'].map((s) => rowsOf(at(1,l,s,dialect,op)))).filter((r) => r !== null));
    const cells = present.map((l) => {
      const n = perRow(l,'native'), s = perRow(l,'sdk');
      if (n == null && s == null) return 'SKIP';
      return `${n==null?'—':fmt(n)}/${s==null?'—':fmt(s)}`;
    });
    log(`| ${op} | ${[...rowSet].sort((a,b)=>a-b).map((r)=>fmt(r)).join(' / ')} | ` + cells.join(' | ') + ' |');
  }
}

// ── ③ fixed overhead vs per-row cost, from the scale sweep ─────────────────────────────────────────
// With the fixture measured at 2+ scales, latency regressed on the MEASURED row count separates the two:
// intercept = the per-call cost an op pays at zero rows, slope = what each additional row costs. A
// single scale cannot do this, which is exactly why the old fixture hid a per-row regression (#170).
// @implements BENCH-1
const sweep = [...scales].sort((a,b)=>a-b);
// @implements BENCH-1
if (sweep.length >= 2) {
  log(`\n### fixed overhead vs per-row cost — regressed over scales ${sweep.join(', ')}\n`);
  log('| dialect | lang | surface | op | points (rows→p50µs) | fixed µs | µs per 1k rows |');
  log('|---------|------|---------|----|--------------------|---------:|---------------:|');
  for (const dialect of DIALECTS) for (const lang of LANGS) for (const surface of ['native','sdk']) for (const op of OPS) {
    const pts = sweep.map((sc) => { const e = at(sc,lang,surface,dialect,op); const r = rowsOf(e); const u = p50(e?.us ?? []); return (r && u != null) ? [r,u] : null; }).filter(Boolean);
    if (pts.length < 2) continue;
    const n = pts.length;
    const sx = pts.reduce((a,[x])=>a+x,0), sy = pts.reduce((a,[,y])=>a+y,0);
    const sxx = pts.reduce((a,[x])=>a+x*x,0), sxy = pts.reduce((a,[x,y])=>a+x*y,0);
    const den = n*sxx - sx*sx;
    if (den === 0) continue;
    const slope = (n*sxy - sx*sy)/den;
    const intercept = (sy - slope*sx)/n;
    const shown = pts.map(([x,y])=>`${fmt(x)}→${y.toFixed(0)}`).join(', ');
    log(`| ${dialect} | ${lang} | ${surface} | ${op} | ${shown} | ${intercept.toFixed(1)} | ${(slope*1000).toFixed(1)} |`);
  }
} else {
  log(`\n### fixed overhead vs per-row cost\n`);
  log(`Not separable from ONE scale (${sweep.join(', ')}). Re-emit the fixture at another scale and`);
  log('re-run the cells into `results/scale-<factor>/` (`emit-setup.ts 0.1`, then the cells).');
}

// ── ④ fairness — the cells must move the SAME rows, and be honest where they cannot say ────────────
// @implements BENCH-1
log('\n### fairness — rows/op agreement across cells\n');
// @implements BENCH-1
const disagree = [];
// @implements BENCH-1
const unmeasured = [];
// @implements BENCH-1
for (const dialect of DIALECTS) for (const op of OPS) {
  const seen = new Map(); // rows -> [cell…]
  for (const lang of LANGS) for (const surface of ['native','sdk','sdk-number','runtime']) {
    const e = at(1,lang,surface,dialect,op);
    if (!e) continue;
    const r = rowsOf(e);
    if (r === null) { unmeasured.push(`${dialect}/${op}: ${lang}.${surface}`); continue; }
    if (r instanceof Set) {
      // The cell contradicts itself across iterations. Recorded as its own disagreement row so it both
      // prints and fails, instead of hiding behind the unmeasured dash.
      const label = `${[...r].map((n)=>fmt(n)).join('/')} (varies within the cell)`;
      if (!seen.has(label)) seen.set(label, []);
      seen.get(label).push(`${lang}.${surface}`);
      continue;
    }
    if (!seen.has(r)) seen.set(r, []);
    seen.get(r).push(`${lang}.${surface}`);
  }
  if (seen.size > 1) disagree.push({ dialect, op, seen });
}
if (!disagree.length) log('Every cell that can observe rows reports the SAME rows/op for every op × dialect.');
else {
  log('CELLS DISAGREE on the rows an op moves — they are NOT running the same work:\n');
  log('| dialect | op | rows → cells |');
  log('|---------|----|--------------|');
  for (const d of disagree) log(`| ${d.dialect} | ${d.op} | ` + [...d.seen].map(([r,cs])=>`**${fmt(r)}**: ${cs.join(', ')}`).join('; ') + ' |');
}
if (unmeasured.length) log(`\nNo row-observing seam (reported as \`—\`, never as 0): ${[...new Set(unmeasured.map((u)=>u.split(': ')[1]))].join(', ')}`);

// ── ⑤ coverage: which (lang, surface, dialect) actually have data ──────────────────────────────────
// @implements BENCH-1
log('\n### coverage (rows collected)\n');
// @implements BENCH-1
const seenCells = new Map();
// @implements BENCH-1
for (const key of data.keys()){ const [scale,lang,surface,dialect]=key.split('|'); const k=`${lang}.${surface}.${dialect} @scale ${scale}`; seenCells.set(k,(seenCells.get(k)||0)+data.get(key).us.length); }
for (const scale of sweep) for (const lang of LANGS) for (const dialect of DIALECTS) for (const surface of ['native','sdk']){
  const k=`${lang}.${surface}.${dialect} @scale ${scale}`; const v=seenCells.get(k);
  log(`${k.padEnd(40)} ${v?('samples='+v):'SKIP (no data)'}`);
}

// @implements BENCH-1
writeFileSync(OUT_MD, PREAMBLE + out.join('\n') + '\n');
process.stderr.write(`\nWrote ${OUT_MD}\n`);

// rows/op is the fairness invariant: identical SQL over one shared fixture MUST move identical rows. A
// disagreement means the cells are not comparable, so it fails the run rather than sitting in a table.
// @implements BENCH-1
if (disagree.length) {
  process.stderr.write(`\n✗ ${disagree.length} op×dialect disagree on rows/op — the cells are not running the same work.\n`);
  process.exit(1);
}

/** The ratio to the hand-written function in every set, by `<lang>,<dialect>,<op>`. */
// @implements BENCH-2
function ratiosIn(dir) {
  const cells = new Map();
  readDir(dir, 1, cells);
  const { sets } = JSON.parse(readFileSync(join(dir, 'measured.json'), 'utf8'));
  return new Map([...cells].flatMap(([key, native]) => {
    const [scale, lang, surface, dialect, op] = key.split('|');
    const hand = cells.get([scale, lang, 'sdk', dialect, op].join('|'));
    if (scale !== '1' || surface !== 'native' || hand === undefined) return [];
    const ofSet = (us, set) => p50(us.slice((us.length / sets) * set, (us.length / sets) * (set + 1)));
    return [[[lang, dialect, op].join(), Array.from({ length: sets }, (_, set) => ofSet(native.us, set) / ofSet(hand.us, set))]];
  }));
}
// @implements BENCH-2
const [mode, kept] = process.argv.slice(2);
if (mode === '--check') {
  const [now, then] = [ratiosIn(HERE), ratiosIn(kept)];
  const both = [...now].filter(([key]) => then.has(key)).map(([key, ratios]) => [key, ratios, then.get(key)]);
  const slower = slowerThanKept(both);
  process.stderr.write(`\n${both.length} rows compared with ${kept}: ${slower.length} slower${slower.map((w) => `\n  ${w}`).join('')}\n`);
  if (both.length === 0 || slower.length > 0) process.exitCode = 1;
}
