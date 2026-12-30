/**
 * litedbmodel SCP LIVE-DB orchestrator (#36 WS7g; leaf/emitter cutover #144) — the coordinated
 * cross-language live-DB pass.
 *
 * Runs the live-DB corpus (`conformance/vectors-livedb/livedb.json`) through EACH language leg
 * against a SQLite file of its own and ONE shared dockerized Postgres + MySQL stack, sequentially, and asserts every
 * runtime reproduces what the TS leg captured on the SAME databases (the §10 promise). A leg executes the
 * module bc GENERATED for its language from the SAME declaration — nothing is replayed from a
 * serialized bundle, because a leaf-executed module needs a live in-process handle.
 *
 * ## The legs
 *
 *   - `python` — `python/conformance/livedb_runner.py`          (bc `--lang python-native`)
 *   - `php`  — `php/conformance/livedb_runner.php`            (bc `--lang php-native`)
 *   - `go`   — `go/conformance/livedb/livedb_runner.go`       (bc `--lang go-typed-native`)
 *   - `rust` — `rust/livedb_runner` crate                     (bc `--lang rust-typed-native`)
 *
 * All four run the SAME live-DB corpus. go / rust execute the typed-native module bc generates for
 * their language (the SKIP endpoint's `whereDynamic` port lowers to a `{frags}` plan the leaf
 * transport assembles at execution time, CLAUDE.md §2), the SAME way python / php run their literal
 * module. The TS leg over these same vectors is `test/scp/conformance-vectors.test.ts` (main suite).
 *
 * Prerequisite: the docker stack is UP with host-published ports (docker-compose.livedb.yml) and
 * the corpus + language modules are generated. Typical driver:
 *
 *   npm run docker:livedb:up          # postgres+mysql on host ports 5433/3307
 *   npm run conformance:gen:livedb    # regenerate the language modules + the corpus
 *   npm run conformance:livedb        # run every language leg (`-- --leg go` for one, `-- --junit <path>` for a report)
 *   npm run docker:livedb:down
 *
 * Each leg emits a machine-readable JSON summary as its LAST stdout line:
 *   {"lang":"<x>-livedb","suites":{"livedb-sqlite":{pass,fail},"livedb-pg":{pass,fail},"livedb-mysql":{pass,fail}},...}
 * and exits 0 (all pass) / 1 (any fail) / 2 (corpus mismatch) / 3 (DB unreachable — LOUD, never
 * a silent skip). This orchestrator fails if ANY leg is not all-pass, or any leg is unrunnable.
 *
 * The Python venv / driver install is environment-specific; set LIVEDB_PY to point at the Python
 * interpreter that has psycopg + pymysql + litedbmodel_runtime (defaults to `python3`).
 */
// @verifies COL-5-01, COND-1-01, COND-1-02, COND-3, COND-3-01, COND-4-01, COND-5-01, COND-6, COND-9, COND-11, CONF-1-01, CR-018-01, CRUD-1, CRUD-1-01, CRUD-1-02, CRUD-5-01, CRUD-6-01, CRUD-7-01, CRUD-8-01, FR-001-01, FR-001-03, FR-001-04, FR-001-05, FR-001-06, FR-002-01, FR-002-02, FR-002-03, FR-002-04, FR-002-05, FR-002-06, FR-002-07, FR-002-08, FR-002-09, FR-002-10, FR-003-01, FR-003-03, FR-009-01, FR-009-02, FR-009-03, FR-009-04, FR-009-05, FR-011-01, FR-011-02, FR-013-01, FR-017-02, FR-019-01, FR-019-03, FR-021-01, FR-021-02, FR-022-02, FR-024-01, FR-024-02, FR-024-03, FR-024-04, FR-024-05, FR-024-06, FR-025-01, FR-025-02, FR-025-03, FR-025-05, FR-025-06, FR-025-07, FR-026-01, FR-026-02, FR-026-03, FR-027-01, FR-027-02, FR-027-03, FR-028-01, FR-028-02, FR-028-03, FR-028-04, FR-028-05, FR-029-01, FR-029-02, FR-030-01, FR-030-04, FR-030-05, FR-030-06, FR-030-07, FR-030-10, FR-031-01, FR-031-02, FR-031-03, FR-031-04, FR-031-05, FR-031-06, FR-031-07, FR-035-01, FR-035-02, FR-035-03, FR-038-01, FR-038-02, GEN-2-01, GEN-4-01, GEN-12-02, GEN-12-5, GEN-15-01, GEN-19-02, MODEL-2-01, MODEL-3-01, QM-1-01, RAW-1-01, REL-1-01, REL-2-01, REL-3-01, REL-8-01, WRITE-1-01, FR-001-02, FR-004-01, FR-004-03, FR-030-02, FR-030-03, FR-030-08, MODEL-3-1, RAW-2-3, SEC-1, COL-8-01, COND-10-01, COND-10-1, COND-12, COND-14, COND-2, COND-6-01, COND-7-01, COND-8, COND-8-01, CRUD-2-01, CRUD-3, CRUD-4, CRUD-5-1, CRUD-8, GEN-1-01, GEN-12-01, GEN-12-3, GEN-16-01, GEN-5-01, MODEL-3, QM-1, QM-1-02, SQL-1, SQL-2, COL-9, FR-014-03, MODEL-2-02
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { dirname, join } from 'node:path';
import { runMatrix } from './matrix/run';

// @implements GEN-2
const HERE = dirname(fileURLToPath(import.meta.url));
// @implements GEN-2
const REPO = join(HERE, '..');
// @implements GEN-2, GEN-15
const CORPUS = join(HERE, 'vectors-livedb', 'livedb.json');

// @implements GEN-2, GEN-15
interface SuiteTally {
  pass: number;
  fail: number;
}
// @implements GEN-2, GEN-15
interface Summary {
  lang: string;
  suites: Record<string, SuiteTally>;
  total_pass: number;
  total_fail: number;
  version_mismatch: boolean;
}

// @implements GEN-2, GEN-15
function parseSummary(stdout: string): Summary | null {
  const lines = stdout.trimEnd().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l) continue;
    try {
      const j = JSON.parse(l);
      if (j && typeof j === 'object' && 'lang' in j && 'total_pass' in j) return j as Summary;
    } catch {
      // keep scanning upward
    }
    break;
  }
  return null;
}

// @implements GEN-2, GEN-15
interface LangLeg {
  lang: string;
  cmd: string;
  args: string[];
  cwd?: string;
  /** Set while this language has no live-DB runner yet: the issue that will supply it. */
  blockedBy?: string;
}

/**
 * EVERY language the corpus is supposed to run on — including the ones that cannot yet, each naming
 * the issue that blocks it. Listing only the working legs is how a run of 2 languages came to print
 * "PASS (2 language runtime(s) green)": nothing in the output said four were expected. A leg missing
 * from this list is invisible; a leg present without `blockedBy` that fails to run is a FAILURE.
 */
// @implements GEN-2, GEN-15
const LEGS: LangLeg[] = [
  { lang: 'python', cmd: process.env.LIVEDB_PY || 'python3', args: [join(REPO, 'python', 'conformance', 'livedb_runner.py')] },
  { lang: 'php', cmd: 'php', args: ['-d', 'zend.assertions=1', join(REPO, 'php', 'conformance', 'livedb_runner.php')] },
  { lang: 'go', cmd: 'go', args: ['run', './conformance/livedb'], cwd: join(REPO, 'go') },
  { lang: 'rust', cmd: 'cargo', args: ['run', '--quiet', '-p', 'livedb_runner', '--features', 'livedb'], cwd: join(REPO, 'rust') },
];

/** The databases of a leg: the suite of its summary, and the name of the database in a JUnit result. */
// @implements GEN-2, GEN-15
const DATABASES = [
  { suite: 'livedb-sqlite', name: 'sqlite' },
  { suite: 'livedb-pg', name: 'postgres' },
  { suite: 'livedb-mysql', name: 'mysql' },
] as const;

/** One language on one database; without `failure` it passed. */
// @implements GEN-2, GEN-15
interface Result {
  name: string;
  failure?: string;
}

// The env each leg inherits (host-published docker ports; matches docker-compose.livedb.yml).
// @implements GEN-2, GEN-15
const env = {
  ...process.env,
  LITEDBMODEL_LIVEDB_VECTORS: CORPUS,
  TEST_DB_HOST: process.env.TEST_DB_HOST || 'localhost',
  TEST_DB_PORT: process.env.TEST_DB_PORT || '5433',
  TEST_MYSQL_HOST: process.env.TEST_MYSQL_HOST || '127.0.0.1',
  TEST_MYSQL_PORT: process.env.TEST_MYSQL_PORT || '3307',
};

/** `--leg <language>` runs that language only; `--junit <path>` writes one result for each language and database that ran. */
// @implements GEN-2, GEN-15
function options(): { leg?: string; junit?: string } {
  const { values } = parseArgs({ options: { leg: { type: 'string' }, junit: { type: 'string' } } });
  if (values.leg !== undefined && !LEGS.some((l) => l.lang === values.leg)) {
    throw new Error(`--leg ${values.leg}: one of ${LEGS.map((l) => l.lang).join(', ')}`);
  }
  return values;
}

/** Run one leg, and judge each of its databases. */
// @implements GEN-2, GEN-15
function runLeg(leg: LangLeg): Result[] {
  const every = (failure: string): Result[] => {
    console.error(`  [FAIL] ${leg.lang.padEnd(6)} ${failure}`);
    return DATABASES.map((d) => ({ name: `${leg.lang} ${d.name}`, failure }));
  };
  const proc = spawnSync(leg.cmd, leg.args, {
    cwd: leg.cwd ?? REPO,
    env,
    encoding: 'utf-8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (proc.error) return every(`could not launch: ${proc.error}`);
  if (proc.status === 3) return every('DB UNREACHABLE (exit 3) — start the docker stack first');
  const summary = parseSummary(proc.stdout ?? '');
  if (!summary) return every(`no JSON summary (exit ${proc.status})`);
  const tallies = DATABASES.map((d) => summary.suites[d.suite] ?? { pass: 0, fail: 0 });
  // A failure that is of no database, such as another corpus version, is one of all three.
  const ofNone = tallies.every((t) => t.fail === 0) && (summary.total_fail > 0 || proc.status !== 0);
  // A dialect of the corpus that a leg ran no vector of is a failure, not a shorter green run.
  const results = DATABASES.map((d, i): Result => {
    const { pass, fail } = tallies[i];
    const failure = fail > 0 ? `${fail} of ${pass + fail} vectors failed` : pass === 0 ? 'no vector passed' : ofNone ? `the runner failed (exit ${proc.status})` : undefined;
    return { name: `${leg.lang} ${d.name}`, ...(failure !== undefined ? { failure } : {}) };
  });
  const tag = results.every((r) => r.failure === undefined) ? 'OK  ' : 'FAIL';
  const [sqlite, pg, my] = tallies.map((t) => `${t.pass}/${t.pass + t.fail}`);
  console.log(
    `  [${tag}] ${leg.lang.padEnd(6)} sqlite ${sqlite}, pg ${pg}, mysql ${my} (total ${summary.total_pass}/${summary.total_pass + summary.total_fail}) [exit ${proc.status}]`,
  );
  return results;
}

/** The results as JUnit XML, each of this file. */
// @implements GEN-2, GEN-15
function junit(results: readonly Result[]): string {
  const file = 'conformance/livedb-run.ts';
  const escape = (text: string): string => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const counts = `tests="${results.length}" failures="${results.filter((r) => r.failure !== undefined).length}"`;
  const cases = results.map((r) => {
    const open = `    <testcase classname="${file}" name="${r.name}" file="${file}"`;
    return r.failure === undefined ? `${open}/>` : `${open}>\n      <failure message="${escape(r.failure)}"/>\n    </testcase>`;
  });
  return ['<?xml version="1.0" encoding="UTF-8"?>', `<testsuites ${counts}>`, `  <testsuite name="${file}" ${counts}>`, ...cases, '  </testsuite>', '</testsuites>', ''].join('\n');
}

// @implements GEN-2, GEN-15
function main(): void {
  const { leg: only, junit: report } = options();
  // A report of an earlier run is not one of this run, also when this one stops before it writes.
  if (report !== undefined) rmSync(report, { force: true });
  console.log('conformance(livedb): litedbmodel SCP live-DB corpus × language runtimes (SQLite file + real PG + MySQL)');
  console.log(`conformance(livedb): corpus ${CORPUS}\n`);
  if (!existsSync(CORPUS)) {
    console.error(`conformance(livedb): FAIL — live-DB corpus missing (run: npm run conformance:gen:livedb)`);
    process.exit(2);
  }

  const results: Result[] = [];
  const blocked: LangLeg[] = [];
  let ran = 0;
  for (const leg of LEGS) {
    if (only !== undefined && leg.lang !== only) continue;
    if (leg.blockedBy) {
      blocked.push(leg);
      continue;
    }
    ran++;
    results.push(...runLeg(leg));
  }

  console.log('');
  for (const leg of blocked) {
    console.log(`  [GAP ] ${leg.lang.padEnd(6)} NOT RUN — no live-DB runner yet (${leg.blockedBy})`);
  }
  if (blocked.length) console.log('');
  if (report !== undefined) {
    mkdirSync(dirname(report), { recursive: true });
    writeFileSync(report, junit(results), 'utf8');
  }
  if (results.some((r) => r.failure !== undefined)) {
    console.error('conformance(livedb): FAIL — a language leg did not pass all live-DB vectors');
    process.exit(1);
  }
  // The value round-trip table, when every language was asked for.
  if (only === undefined && !runMatrix()) {
    console.error('conformance(livedb): FAIL — the value round-trip table (conformance/matrix)');
    process.exit(1);
  }
  const gap = blocked.length ? ` — ${blocked.length} NOT RUN: ${blocked.map((l) => `${l.lang} (${l.blockedBy})`).join(', ')}` : '';
  const rest = only === undefined ? '' : ` — only ${only} was asked for (--leg)`;
  console.log(`conformance(livedb): ${ran}/${LEGS.length} language runtimes green on SQLite + live PG + MySQL${gap}${rest}`);
}

// @implements GEN-2, GEN-15
main();
