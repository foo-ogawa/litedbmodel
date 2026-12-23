/**
 * TypeScript の実行役。手順を流し、起きた事を 1 行に 1 件ずつ書き出す（期待値は持たない）。
 *
 *   node run.mjs <出力のフォルダ> <生成コードのフォルダ> [create | drop]   create・drop は、server の 2 つの DB の表を作る・消すだけ
 */
import { AsyncResource } from 'node:async_hooks';
import { readFileSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import mysql from 'mysql2/promise';
import pg from 'pg';
import {
  buildRoutingConfig, connectionForDriver, contextForConnection, executeAsync, executeSafe, leafHandlers, leafHandlersAsync,
  mysqlPoolFactory, pgPoolFactory, PooledAsyncContext, runAsync, sqlFailureOf, transaction,
} from '../../../src/scp/index';
import { run } from '../../../src/scp/exec-context';

type Step = { field?: string; column?: string; do: string; sql?: string; entry?: string; input?: Record<string, unknown>; end?: string; steps?: Step[]; calls?: Step[] };
type Facade = Record<string, (input: Record<string, unknown>) => unknown>;
/** 手順 `share`: 1 行目の子を書き換えて、2 行目の子を読む。 */
function share(rows: unknown, s: Step): unknown {
  const [a, b] = rows as Record<string, Record<string, unknown>>[];
  a[s.field!][s.column!] = 'changed';
  return b[s.field!][s.column!];
}
interface Db {
  facade: Facade;
  sql(text: string): unknown;
  query(text: string): unknown;
  tx(body: () => unknown): unknown;
  /** 終わったトランザクションの本体に渡された ctx で呼ぶ。 */
  late?: (call: () => unknown) => unknown;
  close(): unknown;
}

const out = process.argv[2];
const modules = process.argv[3];
const plan = JSON.parse(readFileSync(join(out, 'plan.json'), 'utf8')) as Record<string, { ddl: string[]; drop: string[]; reset: string[]; cases: { n: number; except: string[]; maxPool: number | null; steps: Step[] }[] }>;
const env = (k: string, d: string): string => process.env[k] ?? d;
const PG = { host: env('TEST_DB_HOST', 'localhost'), port: Number(env('TEST_DB_PORT', '5433')), user: env('TEST_DB_USER', 'testuser'), password: env('TEST_DB_PASSWORD', 'testpass'), database: env('TEST_DB_NAME', 'testdb') };
const MY = { host: env('TEST_MYSQL_HOST', '127.0.0.1'), port: Number(env('TEST_MYSQL_PORT', '3307')), user: env('TEST_MYSQL_USER', 'testuser'), password: env('TEST_MYSQL_PASSWORD', 'testpass'), database: env('TEST_MYSQL_DB', 'testdb') };
const write = (line: unknown): void => { writeSync(1, `${JSON.stringify(line)}\n`); };

function read(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(read);
  if (v === null || typeof v !== 'object') return v;
  const t = v as { i?: string; f?: string; o?: Record<string, unknown> };
  if (t.i !== undefined) return BigInt(t.i);
  if (t.f !== undefined) return Number(t.f);
  return Object.fromEntries(Object.entries(t.o!).map(([k, x]) => [k, read(x)]));
}
function wire(v: unknown): unknown {
  if (typeof v === 'bigint') return { i: String(v) };
  if (typeof v === 'number') return { f: String(v) };
  if (v === undefined) return { type: 'undefined' };
  if (Array.isArray(v)) return v.map(wire);
  if (v instanceof Date || Buffer.isBuffer(v)) return { type: v.constructor.name };
  if (v !== null && typeof v === 'object') return { o: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, wire(x)])) };
  return v;
}
function failure(e: unknown): unknown {
  const f = sqlFailureOf(e);
  const x = e as { code?: string; name?: string; message?: string };
  // 生成コードの失敗は code、ほかは型の名前。driver の code は種類（kind）の側で見る。
  return { e: { code: f === undefined ? x.code ?? x.name : 'OP_FAILED', name: x.name, kind: f?.kind, constraint: f?.constraint, message: x.message } };
}
const attempt = async (f: () => unknown): Promise<unknown> => { try { return { v: wire(await f()) }; } catch (e) { return failure(e); } };

class Rollback extends Error {}
async function steps(db: Db, list: readonly Step[], inTx: boolean): Promise<unknown[]> {
  const got: unknown[] = [];
  const input = (s: Step): Record<string, unknown> => Object.fromEntries(Object.entries(s.input!).map(([k, v]) => [k, read(v)]));
  for (const s of list) {
    if (s.do === 'sql') got.push(await attempt(async () => { await db.sql(s.sql!); return null; }));
    else if (s.do === 'query') got.push(await attempt(() => db.query(s.sql!)));
    else if (s.do === 'share') got.push(await attempt(async () => share(await db.facade[s.entry!](input(s)), s)));
    else if (s.do === 'together') got.push(await Promise.all(s.calls!.map((c) => attempt(() => db.facade[c.entry!](input(c))))));
    else if (s.do === 'after') got.push(await attempt(() => db.late!(() => db.facade[s.entry!](input(s)))));
    else if (s.do === 'tx') got.push(await transactionStep(db, s));
    else {
      let failed: unknown;
      got.push(await attempt(async () => { try { return await db.facade[s.entry!](input(s)); } catch (e) { failed = e; throw e; } }));
      // 本体の最後の呼び出しの失敗は、本体の外へ出す（本体の途中の失敗は、受け止めて続ける）。
      if (inTx && failed !== undefined && s === list[list.length - 1]) throw Object.assign(new Escaped(), { got, failed });
    }
  }
  return got;
}
class Escaped extends Error { got!: unknown[]; failed!: unknown }
async function transactionStep(db: Db, s: Step): Promise<unknown> {
  let inner: unknown[] = [];
  try {
    await db.tx(async () => {
      try { inner = await steps(db, s.steps!, true); } catch (e) { if (!(e instanceof Escaped)) throw e; inner = e.got; throw e.failed; }
      if (s.end === 'rollback') throw new Rollback('rollback');
    });
  } catch (e) {
    if (!(e instanceof Rollback)) return { steps: inner, ...(failure(e) as object) };
  }
  return { steps: inner, v: null };
}

/** SQLite の入口は同期。手順の中の待ちは、同期のトランザクションの中でも順に進むように、本体を先に組み立てる。 */
function syncSteps(db: Db, list: readonly Step[], inTx: boolean): unknown[] {
  const input = (s: Step): Record<string, unknown> => Object.fromEntries(Object.entries(s.input!).map(([k, v]) => [k, read(v)]));
  const tryIt = (f: () => unknown): unknown => { try { return { v: wire(f()) }; } catch (e) { return failure(e); } };
  const got: unknown[] = [];
  for (const s of list) {
    if (s.do === 'sql') got.push(tryIt(() => { db.sql(s.sql!); return null; }));
    else if (s.do === 'query') got.push(tryIt(() => db.query(s.sql!)));
    else if (s.do === 'share') got.push(tryIt(() => share(db.facade[s.entry!](input(s)), s)));
    else if (s.do === 'together') got.push(s.calls!.map((c) => tryIt(() => db.facade[c.entry!](input(c)))));
    else if (s.do === 'tx') {
      let inner: unknown[] = [];
      try {
        db.tx(() => {
          try { inner = syncSteps(db, s.steps!, true); } catch (e) { if (!(e instanceof Escaped)) throw e; inner = e.got; throw e.failed; }
          if (s.end === 'rollback') throw new Rollback('rollback');
        });
        got.push({ steps: inner, v: null });
      } catch (e) {
        got.push(e instanceof Rollback ? { steps: inner, v: null } : { steps: inner, ...(failure(e) as object) });
      }
    } else {
      let failed: unknown;
      got.push(tryIt(() => { try { return db.facade[s.entry!](input(s)); } catch (e) { failed = e; throw e; } }));
      if (inTx && failed !== undefined && s === list[list.length - 1]) throw Object.assign(new Escaped(), { got, failed });
    }
  }
  return got;
}

interface Module { bindTyped(h: unknown): Facade; bindTypedAsync(h: unknown): Facade }
const load = async (dialect: string): Promise<Module> => (await import(join(modules, `${dialect}.mjs`))) as Module;

async function openServer(dialect: 'postgres' | 'mysql', maxPool: number | null): Promise<Db> {
  const mod = await load(dialect);
  const built = buildRoutingConfig([{
    config: { driver: dialect, ...(dialect === 'postgres' ? PG : MY), ...(maxPool === null ? {} : { maxPool }) },
    poolFactory: dialect === 'postgres' ? pgPoolFactory(pg as never) : mysqlPoolFactory(mysql as never),
  }] as never);
  const ctx = new PooledAsyncContext(built.routing);
  const db: Db = {
    facade: mod.bindTypedAsync(leafHandlersAsync({ execAsync: ctx, dialect })),
    sql: (t) => runAsync(ctx, t, []),
    query: (t) => executeAsync(ctx, t, []),
    tx: (body) => transaction(ctx, async () => { db.late = AsyncResource.bind((call: () => unknown) => call()); await body(); }, {}, dialect),
    close: () => built.close(),
  };
  return db;
}
async function openSqlite(): Promise<Db> {
  const mod = await load('sqlite');
  const raw = new Database(':memory:');
  for (const s of plan.sqlite.ddl) raw.exec(s);
  const ctx = contextForConnection(connectionForDriver(raw as never));
  const facade = mod.bindTyped(leafHandlers({ exec: ctx, dialect: 'sqlite' }));
  const db: Db = {
    facade,
    sql: (t) => run(ctx, t, []),
    query: (t) => executeSafe(ctx, t, []),
    // 生成コードの同期の入口には、ライブラリのトランザクションの口が無い。利用者が流す BEGIN・COMMIT と同じ形にする。
    tx: (body) => {
      run(ctx, 'BEGIN', []);
      try { body(); } catch (e) { run(ctx, 'ROLLBACK', []); throw e; }
      run(ctx, 'COMMIT', []);
      return undefined;
    },
    close: () => raw.close(),
  };
  return db;
}

const version = (name: string): string => (JSON.parse(readFileSync(createRequire(join(process.cwd(), 'package.json')).resolve(`${name}/package.json`), 'utf8')) as { version: string }).version;
const DRIVER = { sqlite: 'better-sqlite3', postgres: 'pg', mysql: 'mysql2' } as const;
/** server の 2 つの DB に流す文。表は、5 言語で同じ物を使う。 */
async function onServers(list: (dialect: 'postgres' | 'mysql') => string[]): Promise<void> {
  const p = new pg.Client(PG);
  await p.connect();
  for (const s of list('postgres')) await p.query(s);
  await p.end();
  const m = await mysql.createConnection(MY);
  for (const s of list('mysql')) await m.query(s);
  await m.end();
}
const mode = process.argv[4];
if (mode === 'create' || mode === 'drop') {
  await onServers((d) => (mode === 'create' ? plan[d].ddl : plan[d].drop));
  process.exit(0);
}
for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
  const main = dialect === 'sqlite' ? await openSqlite() : await openServer(dialect, null);
  const [{ v }] = (await main.query(dialect === 'sqlite' ? 'SELECT sqlite_version() AS v' : 'SELECT version() AS v')) as { v: string }[];
  write({ dialect, driver: `${DRIVER[dialect]} ${version(DRIVER[dialect])}`, db: v, runtime: `node ${process.version}` });
  for (const c of plan[dialect].cases) {
    if (c.except.includes('ts')) continue;
    for (const s of plan[dialect].reset) await main.sql(s);
    const db = c.maxPool === null || dialect === 'sqlite' ? main : await openServer(dialect, c.maxPool);
    write({ dialect, case: c.n, got: dialect === 'sqlite' ? syncSteps(db, c.steps, false) : await steps(db, c.steps, false) });
    if (db !== main) await db.close();
  }
  await main.close();
}
