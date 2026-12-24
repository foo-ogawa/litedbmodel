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
  buildRoutingConfig, connectionForDriver, ConnectionRegistry, contextForConnection, createMiddleware, executeAsync, executeSafe,
  mysqlConnectionPool, mysqlPoolFactory, pgConnectionPool, pgPoolFactory, PooledAsyncContext, runAsync, sqlFailureOf, transaction, use, withAmbientContext, WriterStickyClock,
} from '../../../src/scp/index';
import { Middleware } from '../../../src/Middleware';
import { run } from '../../../src/scp/exec-context';

type Step = { field?: string; column?: string; do: string; sql?: string; entry?: string; input?: Record<string, unknown>; end?: string; connection?: string | null; refuse?: string | null; steps?: Step[]; calls?: Step[] };
type Facade = Record<string, (input: Record<string, unknown>) => unknown>;
/** 手順 `share`: 1 行目の子を書き換えて、2 行目の子を読む。 */
function share(rows: unknown, s: Step): unknown {
  const [a, b] = rows as Record<string, Record<string, unknown>>[];
  a[s.field!][s.column!] = 'changed';
  return b[s.field!][s.column!];
}
/** 手順 `watch`: 通った文の最初の語を書き留める middleware。 */
function watching(refuse: string | null | undefined): { sees: string[]; stop: () => void } {
  const sees: string[] = [];
  const stop = use(createMiddleware({ execute(next: (sql: string, params?: readonly unknown[]) => unknown, sql: string, params: readonly unknown[]) {
    const word = sql.trim().split(/\s+/)[0].toUpperCase();
    sees.push(word);
    if (word === refuse) throw new Error('refused');
    return next(sql, params);
  } }));
  return { sees, stop };
}
interface Db {
  facade: Facade;
  sql(text: string): unknown;
  query(text: string): unknown;
  tx(body: () => unknown, connection?: string): unknown;
  /** 終わったトランザクションの本体に渡された ctx で呼ぶ。 */
  late?: (call: () => unknown) => unknown;
  /** 利用者が、自分の接続で流す文。 */
  own?: (text: string) => void;
  close(): unknown;
}

type PlanCase = { n: number; except: string[]; maxPool: number | null; routes: boolean; plain: boolean; steps: Step[] };
const out = process.argv[2];
const modules = process.argv[3];
const plan = JSON.parse(readFileSync(join(out, 'plan.json'), 'utf8')) as Record<string, { ddl: string[]; drop: string[]; reset: string[]; cases: PlanCase[] }>;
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
  if (typeof v === 'number') return { f: Object.is(v, -0) ? '-0' : String(v) };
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
    else if (s.do === 'watch') {
      const { sees, stop } = watching(s.refuse);
      try { got.push({ steps: await steps(db, s.steps!, false), sees }); } finally { stop(); }
    }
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
    }, s.connection ?? undefined);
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
    else if (s.do === 'watch') {
      const { sees, stop } = watching(s.refuse);
      try { got.push({ steps: syncSteps(db, s.steps!, false), sees }); } finally { stop(); }
    }
    else if (s.do === 'ownTx') {
      db.own!('BEGIN');
      const inner = syncSteps(db, s.steps!, false);
      got.push({ steps: inner, ...(tryIt(() => { db.own!(s.end!); return null; }) as object) });
    } else if (s.do === 'tx') {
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

type Module = Record<string, (...args: unknown[]) => unknown>;
const load = async (dialect: string): Promise<Module> => (await import(join(modules, `${dialect}.mjs`))) as Module;

/** 生成コードの入口。入力は、引数の順に全部が在る（`build.ts`）。 */
const facadeOf = (mod: Module, ctx: Parameters<typeof withAmbientContext>[0]): Facade =>
  Object.fromEntries(Object.entries(mod).map(([entry, f]) => [entry, (input) => withAmbientContext(ctx, () => f(...Object.values(input)))]));

type Server = 'postgres' | 'mysql';
async function onServer(dialect: Server, ctx: PooledAsyncContext, close: () => unknown): Promise<Db> {
  const mod = await load(dialect);
  const db: Db = {
    facade: facadeOf(mod, ctx),
    sql: (t) => runAsync(ctx, t, []),
    query: (t) => executeAsync(ctx, t, []),
    tx: (body, connection) => transaction(ctx, async () => { db.late = AsyncResource.bind((call: () => unknown) => call()); await body(); }, {}, dialect, undefined, connection),
    close,
  };
  return db;
}
/** runtime が作る pool。`at` は、つなぐ先を替える欄。 */
const routing = (dialect: Server, maxPool: number | null, at: object = {}) => buildRoutingConfig([{
  config: { driver: dialect, ...(dialect === 'postgres' ? PG : MY), ...(maxPool === null ? {} : { maxPool }), ...at },
  poolFactory: dialect === 'postgres' ? pgPoolFactory(pg as never) : mysqlPoolFactory(mysql as never),
}] as never);
function openServer(dialect: Server, maxPool: number | null): Promise<Db> {
  const built = routing(dialect, maxPool);
  return onServer(dialect, new PooledAsyncContext(built.routing), () => built.close());
}
/** 4 つの DB を、既定と main の、読み取り用と書き込み用にする。 */
function openRoutes(dialect: Server): Promise<Db> {
  const [dr, dw, mr, mw] = ['dr', 'dw', 'mr', 'mw'].map((s) => routing(dialect, null, dialect === 'postgres' ? { searchPath: `confm_${s}` } : { database: `scp_confm_${s}` }));
  const pool = (b: typeof dr) => b.routing.registry.pairFor(undefined).writer;
  const registry = ConnectionRegistry.fromDefault({ reader: pool(dr), writer: pool(dw) }).add('main', { reader: pool(mr), writer: pool(mw) }).build();
  return onServer(dialect, new PooledAsyncContext({ registry, sticky: new WriterStickyClock({}) }), () => Promise.all([dr, dw, mr, mw].map((b) => b.close())));
}
/** 利用者が driver の普通の作り方で開いた pool。 */
function openPlain(dialect: Server): Promise<Db> {
  const pool = dialect === 'postgres' ? new pg.Pool(PG) : mysql.createPool(MY);
  return onServer(dialect, new PooledAsyncContext(dialect === 'postgres' ? pgConnectionPool(pool as never) : mysqlConnectionPool(pool as never)), () => pool.end());
}
async function openSqlite(): Promise<Db> {
  const mod = await load('sqlite');
  const raw = new Database(':memory:');
  for (const s of plan.sqlite.ddl) raw.exec(s);
  const ctx = contextForConnection(connectionForDriver(raw as never));
  const db: Db = {
    facade: facadeOf(mod, ctx),
    sql: (t) => run(ctx, t, []),
    query: (t) => executeSafe(ctx, t, []),
    // 生成コードの同期の入口には、ライブラリのトランザクションの口が無い。利用者が流す BEGIN・COMMIT と同じ形にする。
    tx: (body) => {
      run(ctx, 'BEGIN', []);
      try { body(); } catch (e) { run(ctx, 'ROLLBACK', []); throw e; }
      run(ctx, 'COMMIT', []);
      return undefined;
    },
    own: (t) => { raw.exec(t); },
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
  const runCase = async (db: Db, c: PlanCase, reset: Db): Promise<void> => {
    for (const s of plan[dialect].reset) await reset.sql(s);
    // 1 つの手順を、1 つのリクエストとして流す（書き込んだ直後の読み取りの行き先は、リクエストごとに決まる）。
    write({ dialect, case: c.n, got: dialect === 'sqlite' ? syncSteps(db, c.steps, false) : await Middleware.run(() => steps(db, c.steps, false)) });
  };
  const cases = plan[dialect].cases.filter((c) => !c.except.includes('ts'));
  // 普通の接続を先に流す。runtime が pool を作ると、pg の型の変換の設定が、処理全体で変わるため。
  if (dialect !== 'sqlite') {
    const plain = await openPlain(dialect);
    for (const c of cases.filter((x) => x.plain)) await runCase(plain, c, plain);
    await plain.close();
  }
  const main = dialect === 'sqlite' ? await openSqlite() : await openServer(dialect, null);
  const [{ v }] = (await main.query(dialect === 'sqlite' ? 'SELECT sqlite_version() AS v' : 'SELECT version() AS v')) as { v: string }[];
  write({ dialect, driver: `${DRIVER[dialect]} ${version(DRIVER[dialect])}`, db: v, runtime: `node ${process.version}` });
  for (const c of cases.filter((x) => dialect === 'sqlite' || !x.plain)) {
    const db = dialect === 'sqlite' || (c.maxPool === null && !c.routes) ? main : c.routes ? await openRoutes(dialect) : await openServer(dialect, c.maxPool);
    await runCase(db, c, main);
    if (db !== main) await db.close();
  }
  await main.close();
}
