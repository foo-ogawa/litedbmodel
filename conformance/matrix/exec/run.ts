/**
 * TypeScript の実行役。手順を流し、起きた事を 1 行に 1 件ずつ書き出す（期待値は持たない）。DB ごとに 1 つの bundle
 * （`@entry` = `ts/entry-<dialect>.ts`）。
 *
 *   node run-<dialect>.mjs <出力のフォルダ> <dialect> [create | drop]   create・drop は、server の 2 つの DB の表を作る・消すだけ
 */
import { mkdtempSync, readFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { DBModel } from '@target/src/DBModel';
import { Middleware } from '@target/src/Middleware';
import { generatedRuntime } from '@target/src/behaviors';
import { closeAllPools } from '@target/src/DBHandler';
import * as target from '@target/src/scp/index';
import { gen, leaves, MxValue, results } from '@entry';

// 失敗の分類は、試す相手に在る時だけ使う（無い版では、driver の code と型の名前で記録する）。
const sqlFailureOf = (target as unknown as { sqlFailureOf?: (e: unknown) => { kind?: string; constraint?: string } | undefined }).sqlFailureOf ?? (() => undefined);

type Dialect = 'sqlite' | 'postgres' | 'mysql';
type Step = { do: string; find?: string; sql?: string; entry?: string; input?: Record<string, unknown>; steps?: Step[] };
type Bound = Record<string, (input: Record<string, unknown>) => unknown>;
type Plan = { ddl: string[]; drop: string[]; reset: string[]; cases: { n: number; steps: Step[] }[] };

const out = process.argv[2];
const dialect = process.argv[3] as Dialect;
const plan = JSON.parse(readFileSync(join(out, 'plan.json'), 'utf8')) as Record<Dialect, Plan>;
const env = (k: string, d: string): string => process.env[k] ?? d;
const PG = { host: env('TEST_DB_HOST', 'localhost'), port: Number(env('TEST_DB_PORT', '5433')), user: env('TEST_DB_USER', 'testuser'), password: env('TEST_DB_PASSWORD', 'testpass'), database: env('TEST_DB_NAME', 'testdb') };
const MY = { host: env('TEST_MYSQL_HOST', '127.0.0.1'), port: Number(env('TEST_MYSQL_PORT', '3307')), user: env('TEST_MYSQL_USER', 'testuser'), password: env('TEST_MYSQL_PASSWORD', 'testpass'), database: env('TEST_MYSQL_DB', 'testdb'), allowPublicKeyRetrieval: true, mysql2: { allowPublicKeyRetrieval: true } };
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
  return { e: { code: f === undefined ? x.code ?? x.name : 'OP_FAILED', name: x.name, kind: f?.kind, constraint: f?.constraint, message: x.message } };
}
const attempt = async (f: () => unknown): Promise<unknown> => { try { return { v: wire(await f()) }; } catch (e) { return failure(e); } };

// ── 生成コードの入口 ──
const runtime = generatedRuntime(dialect, {});
const bound = (gen as { bindAsync(h: unknown): Bound }).bindAsync((leaves as (g: unknown) => unknown)(runtime));
type Result = Record<string, (v: unknown) => unknown>;
const shape = { ...runtime, keys: (name: string) => { const convert = runtime.keys(name) as (v: unknown) => { key: unknown[]; values: unknown }; return (v: unknown) => { const k = convert(v); return { key: k.key.map((c) => (typeof c === 'string' ? c : (c as { columnName: string }).columnName)), values: k.values }; }; } };
const made = (results as (g: unknown) => Result)(shape);
/** モデルの実体は、列と読み込んだ関連だけの値にする。 */
function plain(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(plain);
  if (v === undefined) return null;
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof Uint8Array) return v;
  const columns = Object.entries(v).filter(([k, x]) => !k.startsWith('_') && x !== undefined).map(([k, x]) => [k, plain(x)]);
  const loaded = [...((v as { _relationCache?: Map<string, unknown> })._relationCache ?? [])].map(([k, x]) => [k.slice(k.indexOf(':') + 1), plain(x)]);
  return Object.fromEntries([...columns, ...loaded]);
}

const invoke = async (entry: string, input: Record<string, unknown>): Promise<unknown> => plain(made[entry](await bound[entry](input)));

// ── 接続 ──
const sqliteFile = join(mkdtempSync(join(tmpdir(), 'mx-')), 'matrix.db');
const config = (dialect === 'sqlite' ? { driver: 'sqlite', database: sqliteFile } : { driver: dialect, ...(dialect === 'postgres' ? PG : MY) }) as never;
const sql = (text: string): Promise<unknown> => DBModel.execute(text);
// 手で書いた読み取りの列は整数か文字列（ほかの 4 言語の実行役と同じ）。
const query = async (text: string): Promise<unknown> => ((await DBModel.execute(text)).rows as Record<string, unknown>[]).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number.isInteger(v) ? BigInt(v as number) : v])));

async function steps(list: readonly Step[], inTx: boolean): Promise<unknown[]> {
  const got: unknown[] = [];
  const input = (s: Step): Record<string, unknown> => Object.fromEntries(Object.entries(s.input!).map(([k, v]) => [k, read(v)]));
  for (const s of list) {
    if (s.do === 'query') got.push(await attempt(() => query(s.sql!)));
    else if (s.do === 'tx') got.push(await transactionStep(s));
    else {
      let failed: unknown;
      got.push(await attempt(async () => { try { return await invoke(s.entry!, input(s)); } catch (e) { failed = e; throw e; } }));
      // 期待を find() で読んだ値に置く手順は、同じ行を find() でも読む。
      if (s.find !== undefined) {
        const model = MxValue as unknown as { k: unknown; find(where: unknown[], options: object): Promise<unknown> };
        const found = await attempt(async () => plain(await model.find([[model.k, input(s).k]], { select: s.find })));
        got[got.length - 1] = { ...(got[got.length - 1] as object), find: found };
      }
      // 本体の最後の呼び出しの失敗は、本体の外へ出す（本体の途中の失敗は、受け止めて続ける）。
      if (inTx && failed !== undefined && s === list[list.length - 1]) throw Object.assign(new Escaped(), { got, failed });
    }
  }
  return got;
}
class Escaped extends Error { got!: unknown[]; failed!: unknown }
async function transactionStep(s: Step): Promise<unknown> {
  let inner: unknown[] = [];
  try {
    await DBModel.transaction(async () => {
      try { inner = await steps(s.steps!, true); } catch (e) { if (!(e instanceof Escaped)) throw e; inner = e.got; throw e.failed; }
    });
  } catch (e) {
    return { steps: inner, ...(failure(e) as object) };
  }
  return { steps: inner, v: null };
}

/** server の 2 つの DB に流す文。表は、5 言語で同じ物を使う。 */
async function onServers(list: (d: 'postgres' | 'mysql') => string[]): Promise<void> {
  const p = new pg.Client(PG);
  await p.connect();
  for (const s of list('postgres')) await p.query(s);
  await p.end();
  const m = await mysql.createConnection(MY);
  for (const s of list('mysql')) await m.query(s);
  await m.end();
}
async function run(): Promise<void> {
  const mode = process.argv[4];
  if (mode === 'create' || mode === 'drop') {
    await onServers((d) => (mode === 'create' ? plan[d].ddl : plan[d].drop));
    process.exit(0);
  }
  DBModel.setConfig(config);
  await Middleware.run(async () => { if (dialect === 'sqlite') for (const s of plan.sqlite.ddl) await sql(s); });
  for (const c of plan[dialect].cases) {
    await Middleware.run(async () => { for (const s of plan[dialect].reset) await sql(s); });
    // 1 つの手順を、1 つのリクエストとして流す。
    write({ dialect, case: c.n, got: await Middleware.run(() => steps(c.steps, false)) });
  }
  await closeAllPools();
}
void run().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
