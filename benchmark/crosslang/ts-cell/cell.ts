// What every TypeScript bench mode presents to the runner, and the ONE seed-SSoT reader.
//
// The cell has three modes (#162) because TypeScript is the only language with three real execution
// paths: `codegen` (the bc-generated module over litedbmodel's leaf transport — the twin of the other
// languages' native cells), `runtime` (the imperative DBModel path, which builds its SQL at run time), and
// `sdk` (raw better-sqlite3 / pg / mysql2 — the baseline). `sdk-number` is `sdk` with the integers left as the `number` of the
// driver, where `sdk` makes the `bigint` litedbmodel gives. One `Cell` shape lets the runner time all identically.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

// @implements BENCH-1
export type Dialect = 'sqlite' | 'postgres' | 'mysql';
// @implements BENCH-1
export const DIALECTS: readonly Dialect[] = ['sqlite', 'postgres', 'mysql'];

// @implements BENCH-1
export type Mode = 'codegen' | 'runtime' | 'sdk' | 'sdk-number';
// @implements BENCH-1
export const MODES: readonly Mode[] = ['codegen', 'runtime', 'sdk', 'sdk-number'];

// @implements BENCH-1
export interface Cell {
  readonly dialect: Dialect;
  /**
   * True when `run` returns synchronously. The sqlite legs of codegen and sdk are genuinely sync, and
   * awaiting them would charge the measurement a microtask the real code never pays — the runner
   * keeps a sync loop for those and an async loop for the rest.
   */
  readonly sync: boolean;
  /** Re-apply the canonical fixture. Runs OFF the counted seam, before each op. */
  seed(): void | Promise<void>;
  /** Run an op with its inputs ({@link resolveInput}), which are made before the clock starts: an application has them. */
  run(op: string, input: Record<string, unknown>): unknown;
  close(): void | Promise<void>;
  /** Statements issued since the last {@link resetCounters} — the N+1 / atomic-tx safety proof. */
  statements(): number;
  /**
   * Rows the DB handed back since the last {@link resetCounters}, summed over the op's statements.
   *
   * This is the denominator the report normalizes latency by, and the evidence that every cell — the
   * runtime cells AND the hand-written SDK baselines — really moved the same rows. A baseline that
   * quietly fetched fewer rows would post a flattering ratio; #170 is what happens when nobody looks.
   *
   * `null` means this leg has NO row-observing seam (runtime on SQLite reaches the DB through the in-proc
   * path, whose only hook is a SQL-text logger). The report then renders `—` for it; it never renders a
   * zero, which would read as "moved no rows".
   */
  rows(): number | null;
  /** The {@link digest} of what the read since the last {@link resetCounters} returned. */
  returned(): string;
  /** The lines the `written` statement of {@link Setup} reads: what a write left. */
  written(): Promise<string[]>;
  /** Zero both counters (called off the timed seam, before each measured iteration). */
  resetCounters(): void;
  /**
   * Ops this mode cannot express, with why. The runtime imperative API has no upsert, so its cell declares
   * that rather than reaching for hand-written SQL — which would make it an SDK cell wearing a runtime
   * label. The runner prints these and emits no rows for them.
   */
  readonly unsupported?: Readonly<Record<string, string>>;
}

/**
 * Tally the rows a runtime SQL-middleware `next()` handed back and pass the result through unchanged —
 * the ONE place the codegen and runtime modes derive `Cell.rows` from, since both ride the same seam.
 *
 * The read seam yields the row array; a non-RETURNING write yields a run summary, which contributes
 * nothing. `next` is sync on an in-proc driver and a promise on a pooled one, so both are handled here
 * rather than at each call site.
 */
// @implements BENCH-1
export function tallyRows(result: unknown, add: (n: number) => void): unknown {
  const rowsOf = (r: unknown): number => (Array.isArray(r) ? r.length : 0);
  if (result instanceof Promise) {
    return result.then((r) => {
      add(rowsOf(r));
      return r;
    });
  }
  add(rowsOf(result));
  return result;
}

/** One dialect's setup from the ONE seed SSoT (`.setup/<dialect>.json`, emitted by emit-setup.ts). */
// @implements BENCH-1
export interface Setup {
  readonly dialect: string;
  readonly users: number;
  readonly schema: string[];
  readonly delete: string[];
  readonly insert: string[];
  /** Reads what a write left (emit-setup.ts). */
  readonly written: string;
  /**
   * The statements each op issues, in order, captured from the GENERATED module at the runtime seam
   * (`lm_orm_native sql`). The SDK baseline executes THESE rather than hand-writing its own SQL: the
   * report divides native by sdk, which only isolates the runtime's cost if both send the same
   * statements. SQL is a property of the dialect, not of the language.
   */
  readonly ops: Record<string, string[]>;
  /**
   * The values each op binds, from the axis SSoT (`contract.ts` `ORM_OPS[].input`). Declared rather
   * than captured — they are what the cells SUPPLY — and read here so no cell spells them out: two
   * cells that bind different values are doing different work even when they issue the same SQL, and
   * that is exactly what rows/op parity cannot see (#172).
   *
   * `{it}` inside a string is the iteration number ({@link resolveInput}).
   */
  readonly inputs: Record<string, Record<string, InputValue>>;
  /** The iterations the cells compare the values of besides iteration 0, by operation. */
  readonly compared: Record<string, readonly number[]>;
  /**
   * Per op, one entry per statement in {@link ops}: the MySQL RETURNING recovery, or null when the
   * statement needs none. Absent for PostgreSQL and SQLite, which execute the declared `RETURNING id`
   * as written. Taken from the plan the generated code gives its leaf
   * (`derive-ops.ts` → `src/scp/makesql/mysql-returning.ts`), never hand-copied.
   */
  readonly recover?: Record<string, (Recovery | null)[]>;
  /**
   * Per batch-write op, the columns its statement reads. PostgreSQL's `UNNEST` binds one array PER
   * COLUMN, so the ORDER is the statement's; MySQL and SQLite read one JSON payload by name, so for
   * them it is a set. Read off the statement (`derive-ops.ts`) — guessing it is what made go sort its
   * record keys and rust rely on a tuple position.
   */
  readonly batchColumns?: Record<string, string[]>;
}

/** One declared input value: a scalar, a batch write's record set, or a list of numbers, of which each iteration takes one. */
// @implements BENCH-1
export type InputValue = string | number | readonly number[] | readonly Record<string, string | number>[];

/**
 * How the key of the row a MySQL write wrote is got: run `writeSql`, then `selectSql` with the params of the write at
 * `binds`. With an `idColumn` the insert id is the row — the `OpRecovery` of `derive-ops.ts`.
 */
// @implements BENCH-1
export interface Recovery {
  readonly writeSql: string;
  readonly selectSql: string;
  readonly binds: readonly number[];
  readonly idColumn: string;
}

/**
 * One op's inputs with `{it}` resolved — the ONE substitution the artifact carries, so an op with a
 * UNIQUE column stays insertable across a timed loop.
 *
 * A batch record's INTEGER column comes back as a JS `bigint`: the authored model declares those
 * columns `Int`, and bc's `int` value model on the TypeScript plane is a BigInt — a JS number is
 * classified as a FLOAT and the op fails its outType check (`expected int, got float`). Top-level
 * scalars stay numbers, which is what the typed ports take. The other four languages pass a native
 * int64 already.
 */
// @implements BENCH-1
export function resolveInput(
  inputs: Record<string, Record<string, InputValue>>,
  op: string,
  it: number,
  place = it,
): Record<string, unknown> {
  const declared = inputs[op];
  if (declared === undefined) throw new Error(`no declared inputs for op ${op}`);
  const text = (v: string): string => v.replace(/\{it\}/g, String(it));
  return Object.fromEntries(
    Object.entries(declared).map(([name, value]) => {
      if (typeof value === 'string') return [name, text(value)];
      if (typeof value === 'number') return [name, value];
      if (typeof value[0] === 'number') return [name, value[(((place - 1) % value.length) + value.length) % value.length]];
      return [
        name,
        (value as readonly Record<string, string | number>[]).map((record) =>
          Object.fromEntries(
            Object.entries(record).map(([col, v]) => [col, typeof v === 'string' ? text(v) : BigInt(v)]),
          ),
        ),
      ];
    }),
  );
}

// @implements BENCH-1
const HERE = dirname(fileURLToPath(import.meta.url));

// The bench's connection targets, from the same TEST_* environment the conformance live legs use —
// the TypeScript member of the per-language bench config set (go: `lm_bench/setup/dsn.go`, rust:
// `orm_bench_common`), so each language's cell owns its connection config next to itself.
//
// The cell loads the BUILT ESM bundles (`dist/*.mjs`), not `src/`. The other cells all consume built
// runtimes too (a go module, a crate, an installed package), and here it is also required:
// behavior-contracts publishes only an `import` condition, and `src/` sits under the CJS root package,
// so nothing outside vitest can load it. The bundles are reached by relative path rather than by
// package name because the nearest package.json above this directory is `benchmark/`'s
// (name: orm-benchmark), which puts a self-reference to `litedbmodel` out of reach. Loading the built
// artifact is what surfaced #169 — until it was fixed, the root entry did not load at all.
// @implements BENCH-1
const env = (k: string, d: string): string => process.env[k] || d;

/**
 * `driver` is explicit on every config. `DBModel.setConfig` defaults an unspecified driver to
 * `postgres` (src/DBModel.ts:251), so the runtime cell was opening a PostgreSQL pool against MySQL — its
 * MySQL leg never ran (`received invalid response: 4a`, MySQL's handshake reaching the pg parser).
 */
// @implements BENCH-1
export const PG_CONFIG = {
  driver: 'postgres',
  host: env('TEST_DB_HOST', 'localhost'),
  port: Number(env('TEST_DB_PORT', '5433')),
  database: env('TEST_DB_NAME', 'testdb'),
  user: env('TEST_DB_USER', 'testuser'),
  password: env('TEST_DB_PASSWORD', 'testpass'),
} as const;

// @implements BENCH-1
export const MYSQL_CONFIG = {
  driver: 'mysql',
  host: env('TEST_MYSQL_HOST', '127.0.0.1'),
  port: Number(env('TEST_MYSQL_PORT', '3307')),
  database: env('TEST_MYSQL_DB', 'testdb'),
  user: env('TEST_MYSQL_USER', 'testuser'),
  password: env('TEST_MYSQL_PASSWORD', 'testpass'),
  allowPublicKeyRetrieval: true, // MySQL 8 default auth without TLS, against the local bench server only
} as const;

// @implements BENCH-1
export const SQLITE_CONFIG = { database: ':memory:', driver: 'sqlite' } as const;

/**
 * Walk up from this module to the repo root — the directory that holds the seed SSoT. Anchoring on the
 * repo rather than on this file's own location keeps the path right whether the cell runs from source
 * or from the compiled sibling output, and independent of cwd. Same rule as go's `setup.Load` and
 * rust's `load_setup`.
 */
// @implements BENCH-1
function repoRoot(): string {
  let dir = HERE;
  while (!existsSync(join(dir, 'benchmark', 'crosslang', '.setup'))) {
    const up = dirname(dir);
    if (up === dir) throw new Error('cannot locate benchmark/crosslang/.setup above ' + HERE);
    dir = up;
  }
  return dir;
}

/** The one seed-SSoT path for a dialect — the ONLY place it is spelled (readers and the emitter share it). */
// @implements BENCH-1
export function setupPathFor(dialect: Dialect): string {
  return join(repoRoot(), 'benchmark', 'crosslang', '.setup', `${dialect}.json`);
}

// @implements BENCH-1
export function setupFor(dialect: Dialect): Setup {
  return JSON.parse(readFileSync(setupPathFor(dialect), 'utf8')) as Setup;
}

/** Every column a read of the bench returns, in the order a row is written into its digest. */
// @implements BENCH-1
const DIGEST_COLUMNS = ['tenant_id', 'id', 'comment_id', 'post_id', 'user_id', 'email', 'name', 'title', 'content', 'published', 'author_id', 'body', 'created_at'];

/**
 * The CRC-32 of what a read returned: a line for each row (`name=value`, tab-separated, `\N` for a NULL), followed by those of
 * its relations. Each list is sorted, for a read may leave the order of equal rows to the database. Every cell of every language
 * prints it in its proof line, so run-cells.sh sees that all returned the same values, each under its parent.
 */
// @implements BENCH-1
export function digest(result: unknown): string {
  const text = (row: unknown): string => {
    if (Array.isArray(row)) return row.map(text).sort().join('');
    if (row === null || row === undefined) return '';
    const own = row as Record<string, unknown>;
    const cells = DIGEST_COLUMNS.filter((c) => c in own).map((c) => `${c.replace('_', '')}=${own[c] === null ? '\\N' : String(own[c])}`);
    return `${cells.join('\t')}\n${text(own.posts)}${text(own.comments)}`;
  };
  return crc32(text(result)).toString(16).padStart(8, '0');
}

/** The CRC-32 of what a write left in the database: the lines of {@link Cell.written}, sorted. */
// @implements BENCH-1
export const writtenDigest = (lines: readonly string[]): string => crc32(lines.map((line) => `${line}\n`).sort().join('')).toString(16).padStart(8, '0');
