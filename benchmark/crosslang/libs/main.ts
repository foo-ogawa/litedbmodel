/**
 * litedbmodel and other libraries at the operations of `contract.ts`, side by side in one process (`run.sh`):
 *
 *   main.js bench <dialect> <set>    # the time of each call against the database: `series,dialect,op,iter,us`
 *   main.js memory                   # the same, `pg` answering from memory: the time in the library alone
 *   main.js check <dialect>          # what each gives, writes and sends, beside the hand-written functions
 *   main.js texts <dialect>          # a table of how many texts the statements of each read have, over every number of parents
 *
 * SERIES and OPS, lists with commas, choose of them.
 */

import { createRequire } from 'node:module';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { ORM_OPS, ORM_WRITE_OP_IDS } from '../contract.js';
import { PARENTS } from '../parents.js';
import { resolveInput, setupFor } from '../ts-cell/cell.js';
import { openSdk } from '../ts-cell/mode-sdk.js';
import * as drizzle from './drizzle.js';
import * as kysely from './kysely.js';
import { MYSQL, note, PG, POOL, prepared, sent, watch, type Dialect, type Input, type Library } from './library.js';
import * as litedbmodel from './litedbmodel.js';
import * as prisma from './prisma.js';
import { replayPool } from './replay.js';
import { isTooSlow } from './tables.js';
import * as typeorm from './typeorm.js';

// @implements BENCH-3
const [mode, dialectName = 'postgres', set = '0'] = process.argv.slice(2);
// @implements BENCH-3
const dialect = dialectName as Dialect;
// @implements BENCH-3
const setup = setupFor(dialect);
// @implements BENCH-3
const list = (name: string, all: readonly string[]): readonly string[] => process.env[name]?.split(',') ?? all;

// @implements BENCH-3
const roots = { generated: process.env.GENERATED_ROOT!, runtime: process.env.RUNTIME_ROOT!, published: process.env.PUBLISHED_ROOT };
// @implements BENCH-3
const loaders = [createRequire(import.meta.url), ...Object.values(roots).filter((root) => root !== undefined).map((root) => createRequire(`${root}/dist/index.cjs`))];
// @implements BENCH-3
for (const load of loaders) watch(load);

// `memory`: the pools of `pg` are replaced before a library opens one. Each build of litedbmodel has a `pg` of its own.
// @implements BENCH-3
const replays = mode === 'memory' ? loaders.map((load) => (load('pg').Pool = replayPool(load('pg')))) : [];
// @implements BENCH-3
const Replay = replays[0];
// @implements BENCH-3
const pool = (options = {}): any => (Replay === undefined ? undefined : new Replay({ ...PG, max: POOL, ...options }));

// @implements BENCH-3
const openers: Readonly<Record<string, () => Promise<Library>>> = {
  hand: async () => {
    const cell = await openSdk(dialect, { pool: pool({ max: 1 }), note: sent === undefined ? undefined : note });
    return { run: (op, input) => cell.run(op, input), seed: dialect === 'sqlite' ? () => cell.seed() : undefined, close: () => cell.close() };
  },
  generated: () => litedbmodel.open(roots.generated, dialect, true),
  runtime: () => litedbmodel.open(roots.runtime, dialect, false),
  ...(roots.published === undefined ? {} : { published: () => litedbmodel.open(roots.published!, dialect, false) }),
  kysely: () => kysely.open(dialect, pool()),
  drizzle: () => drizzle.open(dialect, pool()),
  'drizzle-prepared': () => drizzle.open(dialect, pool(), true),
  typeorm: () => typeorm.open(dialect, 'join', Replay && { ...pg, Pool: Replay }),
  'typeorm-query': () => typeorm.open(dialect, 'query', Replay && { ...pg, Pool: Replay }),
  prisma: () => prisma.open(dialect, pool()),
  'prisma-named': () => prisma.open(dialect, pool(), true),
};
// @implements BENCH-3
/** They keep statements prepared, which on the other databases their usual way does too, or they do not have. */
// @implements BENCH-3
const ONLY_POSTGRES = ['drizzle-prepared', 'prisma-named'];
// @implements BENCH-3
const names = list('SERIES', Object.keys(openers).filter((name) => dialect === 'postgres' || !ONLY_POSTGRES.includes(name)));
// @implements BENCH-3
const ops = list('OPS', ORM_OPS.map((o) => o.id));

/** What the operation is called with: the hand-written functions and litedbmodel take a `bigint`. */
// @implements BENCH-3
function inputOf(name: string, op: string, it: number, place = it): Input {
  const input = resolveInput(setup.inputs, op, it, place) as Record<string, unknown>;
  return name === 'hand' || name in roots ? input : JSON.parse(JSON.stringify(input, (_, v) => (typeof v === 'bigint' ? Number(v) : v)));
}

// @implements BENCH-3
const raw: any = dialect === 'postgres' ? new pg.Pool({ ...PG, max: 1 }) : dialect === 'mysql' ? mysql.createPool({ ...MYSQL, connectionLimit: 1 }) : undefined;
// @implements BENCH-3
const query = async (statement: string): Promise<unknown> => {
  const result = await raw.query(statement);
  return dialect === 'mysql' ? result[0] : result.rows;
};
// @implements BENCH-3
if (raw !== undefined) for (const statement of setup.schema) await query(statement);
// @implements BENCH-3
const libraries: [name: string, library: Library][] = [];
// @implements BENCH-3
for (const name of names) {
  const library = await openers[name]();
  if (name !== 'hand') await library.seed?.(setup.schema);
  libraries.push([name, library]);
}
// @implements BENCH-3
const fixture = [...setup.delete, ...setup.insert];
// @implements BENCH-3
const seed = async (library: Library): Promise<void> => {
  if (library.seed !== undefined) await library.seed(fixture);
  else for (const statement of fixture) await query(statement);
};

// @implements BENCH-3
const micros = (from: bigint): number => Number(process.hrtime.bigint() - from) / 1000;
// @implements BENCH-3
const line = (name: string, op: string, it: number, us: number): void => console.log(`${name},${dialect},${op},${it},${us.toFixed(3)}`);
// @implements BENCH-3
const [WARMUP, WARMUP_MANY] = (process.env.WARMUP ?? '3000,300').split(',').map(Number);
// @implements BENCH-3
const REPS = Number(process.env.REPS ?? 100);

// @implements BENCH-3
async function bench(): Promise<void> {
  let next = 1;
  for (const op of ops) {
    for (let k = 0; k < libraries.length; k++) {
      const [name, library] = libraries[(k + Number(set)) % libraries.length];
      if (isTooSlow(name, op)) continue;
      await seed(library);
      const warmup = /^nested(Find|Relations)|^composite|Many$/.test(op) ? WARMUP_MANY : WARMUP;
      const inputs = Array.from({ length: warmup + REPS }, (_, i) => inputOf(name, op, next++, i - warmup + 1));
      const times: number[] = [];
      for (let i = 0; i < inputs.length; i++) {
        const from = process.hrtime.bigint();
        await library.run(op, inputs[i]);
        if (i >= warmup) times.push(micros(from));
      }
      times.forEach((us, i) => line(name, op, Number(set) * times.length + i, us));
    }
  }
}

/** Each time is of as many calls as run in a tenth of a second, the series taking turns. */
// @implements BENCH-3
async function memory(): Promise<void> {
  const time = async (library: Library, op: string, input: Input, calls: number): Promise<number> => {
    const from = process.hrtime.bigint();
    for (let i = 0; i < calls; i++) await library.run(op, input);
    return micros(from) / calls;
  };
  for (const op of ops) {
    const timed = libraries.filter(([name]) => !isTooSlow(name, op));
    for (const { state } of replays) state.replay = false;
    for (const [name, library] of timed) {
      await seed(library);
      await library.run(op, inputOf(name, op, 1));
    }
    for (const { state } of replays) state.replay = true;
    const calls: number[] = [];
    for (const [name, library] of timed) {
      const input = inputOf(name, op, 1);
      await time(library, op, input, Math.ceil(Math.min(WARMUP, 300_000 / (await time(library, op, input, 20)))));
      calls.push(Math.max(2, Math.ceil(100_000 / (await time(library, op, input, 10)))));
    }
    for (let round = 0; round < 21; round++) {
      for (let k = 0; k < timed.length; k++) {
        const [name, library] = timed[k];
        line(name, op, round, await time(library, op, inputOf(name, op, 1), calls[k]));
      }
    }
  }
}

// @implements BENCH-3
const isRead = (op: string): boolean => !ORM_WRITE_OP_IDS.has(op);

/** The result in one form for all: numbers for `bigint`, the text of a date, the children of a row in the order of their id. */
// @implements BENCH-3
function normal(v: any, nested = false): any {
  if (typeof v === 'bigint') return Number(v);
  if (v instanceof Date) return v.toISOString().slice(0, 19).replace('T', ' ');
  if (typeof v === 'string' && /^\d{4}-\d\d-\d\d[ T]\d\d:/.test(v)) return v.slice(0, 19).replace('T', ' ');
  if (Array.isArray(v)) {
    const rows = v.map((x) => normal(x, true));
    if (rows[0]?.tenant_id !== undefined && rows[0].posts !== undefined) return rows.sort((a, b) => a.user_id - b.user_id || a.tenant_id - b.tenant_id);
    const id = nested && typeof rows[0] === 'object' ? ['comment_id', 'id', 'post_id'].find((column) => rows[0] !== null && column in rows[0]) : undefined;
    return id === undefined ? rows : rows.sort((a, b) => a[id] - b[id]);
  }
  if (v === null || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).filter(([k, x]) => typeof x !== 'function' && !k.startsWith('_')).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, normal(x, true)]));
}

// @implements BENCH-3
const WRITTEN = [
  'SELECT email, name FROM benchmark_users ORDER BY email',
  'SELECT p.title, u.email FROM benchmark_posts p JOIN benchmark_users u ON u.id = p.author_id ORDER BY p.id',
];
/** The rows a write left. On SQLite each library has a database of its own, and this is not compared. */
// @implements BENCH-3
const written = async (): Promise<string> => JSON.stringify(await Promise.all(WRITTEN.map(query)));

// @implements BENCH-3
async function check(): Promise<boolean> {
  let same = true;
  const isControl = (statement: string): boolean => /^\s*(BEGIN|START|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|SET )/i.test(statement);
  for (const op of ops) {
    let want: string | undefined;
    for (const [name, library] of libraries) {
      await seed(library);
      let result: any;
      let says: string;
      try {
        const read: string[] = [];
        for (const it of [setup.compared[op] === undefined ? 1 : 0, ...(setup.compared[op] ?? [])]) {
          result = await library.run(op, inputOf(name, op, it));
          if (library.plain !== undefined) result = await library.plain(result);
          if (/First|Unique/.test(op) && Array.isArray(result)) [result] = result;
          if (isRead(op)) read.push(JSON.stringify(normal(result)));
        }
        const got = isRead(op) ? read.join('\n') : raw === undefined ? '' : await written();
        want ??= got;
        says = got === want ? 'same' : 'DIFFERENT';
        same &&= got === want;
        // The later calls of a prepared statement send no PREPARE.
        for (let it = 2; it < 4; it++) await library.run(op, inputOf(name, op, it));
        sent!.length = 0;
        await library.run(op, inputOf(name, op, 4));
        const own = sent!.filter((statement) => !isControl(statement)).length;
        says += ` ${own} statements, ${sent!.length - own} of the transaction`;
      } catch (error) {
        says = `FAILED ${String(error).trim().split('\n').pop()!.slice(0, 160)}`;
        same = false;
      }
      console.log(`${op} ${name} ${says}`);
    }
  }
  return same;
}

/**
 * For each read, the texts of the statements a series sends in the course of every number of parents (`parents.ts`), and whether it
 * sent them prepared. A statement can stay prepared where its text does not change; Kysely and TypeORM have no way to ask for it.
 */
// @implements BENCH-3
async function texts(): Promise<void> {
  console.log(`| ${dialect} | ${libraries.map(([name]) => name).join(' | ')} |\n|---|${'---|'.repeat(libraries.length)}`);
  const cells = new Map<string, string[]>();
  for (const [name, library] of libraries) {
    await seed(library);
    for (const op of ops.filter(isRead)) {
      if (isTooSlow(name, op)) {
        cells.set(op, [...(cells.get(op) ?? []), '—']);
        continue;
      }
      sent!.length = 0;
      prepared.clear();
      for (let it = 1; it <= (setup.compared[op] === undefined ? 3 : PARENTS.length); it++) await library.run(op, inputOf(name, op, it));
      const kinds = new Set(sent);
      const held = [...kinds].every((text) => prepared.has(text)) ? 'prepared' : [...kinds].some((text) => prepared.has(text)) ? 'some prepared' : /^(kysely|typeorm)/.test(name) ? 'no way to prepare' : 'not prepared';
      cells.set(op, [...(cells.get(op) ?? []), `${kinds.size} text${kinds.size === 1 ? '' : 's'}, ${dialect === 'sqlite' ? 'in the process' : held}`]);
    }
  }
  for (const [op, row] of cells) console.log(`| ${op} | ${row.join(' | ')} |`);
}

/** What a value is: the class of an object, or its type. */
// @implements BENCH-3
const kindOf = (v: any): string => (v === null ? 'null' : typeof v !== 'object' ? typeof v : (Object.getPrototypeOf(v)?.constructor?.name ?? 'Object'));

/**
 * A table of what each series gives its caller, taken from the results of the functions that are timed: the class of a row, the
 * type of an integer, of a text and of a time, and what a parent holds its children as.
 */
// @implements BENCH-3
async function returns(): Promise<void> {
  const first = (v: any): any => (Array.isArray(v) ? v[0] : v);
  console.log(`| ${dialect} | a row | an integer | a text | a time | the children in their parent | a child |\n|---|---|---|---|---|---|---|`);
  for (const [name, library] of libraries) {
    await seed(library);
    const post = first(await library.run('filterPaginateSort', inputOf(name, 'filterPaginateSort', 1)));
    const user = first(await library.run('nestedFindUnique', inputOf(name, 'nestedFindUnique', 1)));
    const children = await user.posts;
    console.log(`| ${[name, kindOf(post), kindOf(post.id), kindOf(post.title), kindOf(post.created_at), kindOf(user.posts) + (children === user.posts ? '' : ` of ${kindOf(children)}`), kindOf(children[0])].join(' | ')} |`);
  }
}

// @implements BENCH-3
if (mode === 'bench') await bench();
else if (mode === 'memory') await memory();
else if (mode === 'check') process.exitCode = (await check()) ? 0 : 1;
else if (mode === 'returns') await returns();
else if (mode === 'texts') await texts();
else throw new Error(`mode must be bench, memory, check, texts or returns (got ${mode})`);
if (mode !== 'memory') for (const [, library] of libraries) await library.close();
await raw?.end();
process.exit();
