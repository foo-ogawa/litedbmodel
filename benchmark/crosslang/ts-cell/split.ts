// 生成コード + runtime だけの費用を、同じ SQL を出す手書きと交互に測る（計測用。TypeScript 版）。
//
// go/lm_bench/lm_orm_native/split_test.go の TypeScript 版。同じ 8 ケースを、
//   surface native = bc が生成した `behaviors_postgres.ts` の bindTypedAsync を leafHandlersAsync（litedbmodel の
//                    runtime）で束ねて呼ぶ（mode-codegen.ts と同じ束ね方）
//   surface hand   = 同じ SQL・同じ引数を pg の Pool / Client に直接出す手書き
// で測る。TypeScript の SQLite には codegen の経路が無い（run-cells.sh の注記）ので postgres の生成物を使う。
//
// 層 runtime: DB を通さない。runtime が受ける最も driver に近い口 = pg の Pool / PoolClient（connect / query / release）
//   を stub で実装し、文ごとに決まった行を返す。native は pgConnectionPool(stubPool) 経由、hand は stubPool を直接使う。
//   含まれる: 生成コードの実行・leaf（executeSQL / pluck / group）・execute/run seam・PooledAsyncContext の接続の貸し借り
//     ・transaction()・結果の型の検査と整形。stub の行の生成・pool の貸し借りの本体は native / hand で同一。
//   含まれない: 実 driver（pg）の通信・プロトコルの解析・値の text→JS 型の変換・DB 本体。
//
//   node --expose-gc dist/split-build/ts-cell/split.js           （dist/split-tsconfig.json を tsc でコンパイルした後）
//   環境変数 SPLIT_LAYER=runtime（既定）|postgres, SPLIT_ROUNDS（既定 10）, SPLIT_SCALE（既定 1.0）

import { EventEmitter } from 'node:events';
import { deepStrictEqual } from 'node:assert';
import { PerformanceObserver } from 'node:perf_hooks';
import v8 from 'node:v8';
import { Pool as PgPool, types as pgTypes } from 'pg';
import { PooledAsyncContext, configurePgDeboxTypeParsers, leafHandlersAsync, pgConnectionPool, transaction } from '../../../dist/scp/index.mjs';
import {
  bindTypedAsync,
  type CommentRow,
  type PostRow,
  type PostWithComments,
  type TenantCommentRow,
  type TenantPostWithComments,
  type TenantUserWithPosts,
  type UserRow,
  type UserWithPosts,
  type UserWithPostsAndComments,
  type WriteSummary,
} from './behaviors_postgres.js';
import { PG_CONFIG, setupFor } from './cell.js';

// ── 文（native が実際に出す文面。stub はこの文面で行を引く。違えば stub が落ちる）──
const Q_USERS = 'SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100';
const Q_UNIQUE = 'SELECT id, email, name FROM benchmark_users WHERE email = $1 LIMIT 1';
const Q_POSTS = 'SELECT id, title, author_id FROM benchmark_posts WHERE benchmark_posts.author_id = ANY($1::bigint[]) ORDER BY id ASC';
const Q_COMMENTS = 'SELECT id, body, post_id FROM benchmark_comments WHERE benchmark_comments.post_id = ANY($1::bigint[]) ORDER BY id ASC';
const Q_TUSERS = 'SELECT tenant_id, user_id, name FROM benchmark_tenant_users ORDER BY user_id ASC LIMIT 100';
const Q_TPOSTS =
  'SELECT tenant_id, post_id, user_id, title FROM benchmark_tenant_posts JOIN (SELECT (_t->>0)::int AS key0, (_t->>1)::int AS key1 FROM json_array_elements($1::json) AS _t) AS _keys ON benchmark_tenant_posts.tenant_id = _keys.key0 AND benchmark_tenant_posts.user_id = _keys.key1 ORDER BY post_id ASC';
const Q_TCOMMENTS =
  'SELECT tenant_id, comment_id, post_id, body FROM benchmark_tenant_comments JOIN (SELECT (_t->>0)::int AS key0, (_t->>1)::int AS key1 FROM json_array_elements($1::json) AS _t) AS _keys ON benchmark_tenant_comments.tenant_id = _keys.key0 AND benchmark_tenant_comments.post_id = _keys.key1 ORDER BY comment_id ASC';
const Q_CREATE = 'INSERT INTO benchmark_users (email, name) VALUES ($1, $2)';
const Q_MANY = 'INSERT INTO benchmark_users (email, name) SELECT v.email, v.name FROM UNNEST($1::text[], $2::text[]) AS v(email, name)';
const Q_CREATE_RET = 'INSERT INTO benchmark_users (email, name) VALUES ($1, $2) RETURNING id';
const Q_POST_INS = 'INSERT INTO benchmark_posts (author_id, title) VALUES ($1, $2)';

// ── stub の pg: 文ごとに決まった行を返す ──
type Row = Record<string, unknown>;
interface QueryResult {
  rows: Row[];
  rowCount: number | null;
}
interface Entry {
  n: number;
  make: (i: number) => Row;
  rowCount: number | null;
}
type Rec = [string, readonly unknown[]];

class StubPool {
  readonly tables = new Map<string, Entry>();
  rec: Rec[] | null = null;
  private readonly client = new StubClient(this);
  connect(): Promise<StubClient> {
    return Promise.resolve(this.client);
  }
  // pg の Pool#query と同じ形: 貸し出し → query → 返却
  async query(text: string, values?: readonly unknown[]): Promise<QueryResult> {
    const c = await this.connect();
    try {
      return await c.query(text, values);
    } finally {
      c.release();
    }
  }
  exec(text: string, values: readonly unknown[]): QueryResult {
    if (this.rec !== null) this.rec.push([text, values]);
    const e = this.tables.get(text);
    if (e === undefined) {
      if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [], rowCount: null };
      throw new Error(`stub: 知らない文: ${text}`);
    }
    const rows = new Array<Row>(e.n);
    for (let i = 0; i < e.n; i++) rows[i] = e.make(i);
    return { rows, rowCount: e.rowCount };
  }
}
class StubClient extends EventEmitter {
  constructor(private readonly pool: StubPool) {
    super();
  }
  query(text: string, values: readonly unknown[] = []): Promise<QueryResult> {
    return Promise.resolve(this.pool.exec(text, values));
  }
  release(): void {}
}

function newStub(): StubPool {
  const ids = (n: number, base = 1): bigint[] => Array.from({ length: n }, (_, i) => BigInt(i + base));
  const str = (n: number, f: (i: number) => string): string[] => Array.from({ length: n }, (_, i) => f(i));
  const mod = (n: number, m: number): bigint[] => Array.from({ length: n }, (_, i) => BigInt((i % m) + 1));
  const uid = ids(100), uemail = str(100, (i) => `user${i}@example.com`), uname = str(100, (i) => `User ${i}`);
  const pid = ids(1000), ptitle = str(1000, (i) => `Post title ${i}`), pauthor = mod(1000, 100);
  const cid = ids(10000), cbody = str(10000, (i) => `Comment body ${i}`), cpost = mod(10000, 1000);
  const ttenant = mod(100, 10), tuname = str(100, (i) => `Tenant user ${i}`);
  const tpost = ids(1000), tpuser = mod(1000, 100), tptitle = str(1000, (i) => `Post ${i}`);
  const tptenant = Array.from({ length: 1000 }, (_, i) => BigInt(((i % 100) % 10) + 1));
  const tcid = ids(10000), tcpost = mod(10000, 1000), tcbody = str(10000, (i) => `Comment ${i}`);
  const tctenant = Array.from({ length: 10000 }, (_, i) => BigInt((((i % 1000) % 100) % 10) + 1));
  const s = new StubPool();
  const put = (q: string, n: number, make: (i: number) => Row, rowCount: number | null = null): void => {
    s.tables.set(q, { n, make, rowCount });
  };
  const user = (i: number): Row => ({ id: uid[i], email: uemail[i], name: uname[i] });
  put(Q_USERS, 100, user);
  put(Q_UNIQUE, 1, user);
  put(Q_POSTS, 1000, (i) => ({ id: pid[i], title: ptitle[i], author_id: pauthor[i] }));
  put(Q_COMMENTS, 10000, (i) => ({ id: cid[i], body: cbody[i], post_id: cpost[i] }));
  put(Q_TUSERS, 100, (i) => ({ tenant_id: ttenant[i], user_id: uid[i], name: tuname[i] }));
  put(Q_TPOSTS, 1000, (i) => ({ tenant_id: tptenant[i], post_id: tpost[i], user_id: tpuser[i], title: tptitle[i] }));
  put(Q_TCOMMENTS, 10000, (i) => ({ tenant_id: tctenant[i], comment_id: tcid[i], post_id: tcpost[i], body: tcbody[i] }));
  put(Q_CREATE, 0, () => ({}), 1);
  put(Q_MANY, 0, () => ({}), 10);
  put(Q_CREATE_RET, 1, () => ({ id: 7n }), 1);
  put(Q_POST_INS, 0, () => ({}), 1);
  return s;
}

// ── 手書き: pg の Pool に文を直接出し、行を型付きの object へ直接受ける ──
// 型の検査は生成コードの conform（int=bigint / string / null 可）と同じ範囲。
function bad(f: string, want: string, got: unknown): never {
  throw new Error(`want ${want} for ${f}, got ${typeof got}`);
}
const iv = (v: unknown, f: string): bigint => (typeof v === 'bigint' ? v : bad(f, 'int', v));
const oiv = (v: unknown, f: string): bigint | null => (v === null || v === undefined ? null : typeof v === 'bigint' ? v : bad(f, 'int', v));
const osv = (v: unknown, f: string): string | null => (v === null || v === undefined ? null : typeof v === 'string' ? v : bad(f, 'string', v));

const userRow = (r: Row): UserRow => ({ email: osv(r.email, 'email'), id: iv(r.id, 'id'), name: osv(r.name, 'name') });
const postRow = (r: Row): PostRow => ({ author_id: oiv(r.author_id, 'author_id'), id: iv(r.id, 'id'), title: osv(r.title, 'title') });

function summary(r: QueryResult): WriteSummary[] {
  return [{ changes: BigInt(r.rowCount ?? 0), lastInsertRowid: 0n }];
}

type NewUser = { email: string; name: string };

class Hand {
  constructor(private readonly pool: StubPool) {}

  async users(q: string, params: unknown[] = []): Promise<UserRow[]> {
    const rows = (await this.pool.query(q, params)).rows;
    const out = new Array<UserRow>(rows.length);
    for (let i = 0; i < rows.length; i++) out[i] = userRow(rows[i]);
    return out;
  }

  async nestedFindAll(): Promise<UserWithPosts[]> {
    const urows = (await this.pool.query(Q_USERS, [])).rows;
    const out = new Array<UserWithPosts>(urows.length);
    const ids = new Array<bigint>(urows.length);
    const at = new Map<bigint, UserWithPosts>();
    for (let i = 0; i < urows.length; i++) {
      const u = userRow(urows[i]);
      const o: UserWithPosts = { email: u.email, id: u.id, name: u.name, posts: [] };
      out[i] = o;
      ids[i] = o.id;
      at.set(o.id, o);
    }
    for (const r of (await this.pool.query(Q_POSTS, [ids])).rows) {
      const p = postRow(r);
      if (p.author_id !== null) at.get(p.author_id)?.posts.push(p);
    }
    return out;
  }

  async nestedRelations(): Promise<UserWithPostsAndComments[]> {
    const urows = (await this.pool.query(Q_USERS, [])).rows;
    const out = new Array<UserWithPostsAndComments>(urows.length);
    const ids = new Array<bigint>(urows.length);
    const at = new Map<bigint, UserWithPostsAndComments>();
    for (let i = 0; i < urows.length; i++) {
      const u = userRow(urows[i]);
      const o: UserWithPostsAndComments = { email: u.email, id: u.id, name: u.name, posts: [] };
      out[i] = o;
      ids[i] = o.id;
      at.set(o.id, o);
    }
    const prows = (await this.pool.query(Q_POSTS, [ids])).rows;
    const pids = new Array<bigint>(prows.length);
    const pat = new Map<bigint, PostWithComments>();
    for (let i = 0; i < prows.length; i++) {
      const p = postRow(prows[i]);
      const o: PostWithComments = { author_id: p.author_id, comments: [], id: p.id, title: p.title };
      pids[i] = o.id;
      pat.set(o.id, o);
      if (o.author_id !== null) at.get(o.author_id)?.posts.push(o);
    }
    for (const r of (await this.pool.query(Q_COMMENTS, [pids])).rows) {
      const m: CommentRow = { body: osv(r.body, 'body'), id: oiv(r.id, 'id'), post_id: oiv(r.post_id, 'post_id') };
      if (m.post_id !== null) pat.get(m.post_id)?.comments.push(m);
    }
    return out;
  }

  async compositeRelations(): Promise<TenantUserWithPosts[]> {
    const urows = (await this.pool.query(Q_TUSERS, [])).rows;
    const out = new Array<TenantUserWithPosts>(urows.length);
    const at = new Map<string, TenantUserWithPosts>();
    const keys: string[] = [];
    for (let i = 0; i < urows.length; i++) {
      const r = urows[i];
      const o: TenantUserWithPosts = {
        name: osv(r.name, 'name'),
        posts: [],
        tenant_id: oiv(r.tenant_id, 'tenant_id'),
        user_id: oiv(r.user_id, 'user_id'),
      };
      out[i] = o;
      if (o.tenant_id !== null && o.user_id !== null) {
        const k = `${o.tenant_id},${o.user_id}`;
        if (!at.has(k)) {
          at.set(k, o);
          keys.push(`[${k}]`);
        }
      }
    }
    const prows = (await this.pool.query(Q_TPOSTS, [`[${keys.join(',')}]`])).rows;
    const pat = new Map<string, TenantPostWithComments>();
    const pkeys: string[] = [];
    for (let i = 0; i < prows.length; i++) {
      const r = prows[i];
      const p: TenantPostWithComments = {
        comments: [],
        post_id: oiv(r.post_id, 'post_id'),
        tenant_id: oiv(r.tenant_id, 'tenant_id'),
        title: osv(r.title, 'title'),
        user_id: oiv(r.user_id, 'user_id'),
      };
      if (p.tenant_id === null) continue;
      if (p.post_id !== null) {
        const k = `${p.tenant_id},${p.post_id}`;
        if (!pat.has(k)) {
          pat.set(k, p);
          pkeys.push(`[${k}]`);
        }
      }
      if (p.user_id !== null) at.get(`${p.tenant_id},${p.user_id}`)?.posts.push(p);
    }
    for (const r of (await this.pool.query(Q_TCOMMENTS, [`[${pkeys.join(',')}]`])).rows) {
      const m: TenantCommentRow = {
        body: osv(r.body, 'body'),
        comment_id: oiv(r.comment_id, 'comment_id'),
        post_id: oiv(r.post_id, 'post_id'),
        tenant_id: oiv(r.tenant_id, 'tenant_id'),
      };
      if (m.tenant_id !== null && m.post_id !== null) pat.get(`${m.tenant_id},${m.post_id}`)?.comments.push(m);
    }
    return out;
  }

  async create(email: string, name: string): Promise<WriteSummary[]> {
    return summary(await this.pool.query(Q_CREATE, [email, name]));
  }

  async createMany(rows: readonly NewUser[]): Promise<WriteSummary[]> {
    const emails = new Array<string>(rows.length);
    const names = new Array<string>(rows.length);
    for (let i = 0; i < rows.length; i++) {
      emails[i] = rows[i].email;
      names[i] = rows[i].name;
    }
    return summary(await this.pool.query(Q_MANY, [emails, names]));
  }

  async nestedCreate(email: string, name: string, title: string): Promise<WriteSummary[][]> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const id = iv((await c.query(Q_CREATE_RET, [email, name])).rows[0]?.id, 'id');
      const s = summary(await c.query(Q_POST_INS, [id, title]));
      await c.query('COMMIT');
      return [s];
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }
}

// ── ケース ──
const CASES = ['findAll', 'findUnique', 'nestedFindAll', 'nestedRelations', 'compositeRelations', 'create', 'createMany', 'nestedCreate'] as const;
type Case = (typeof CASES)[number];
type OpFn = (email: string, many: NewUser[]) => Promise<unknown>;

let seq = 0;
const fresh = (): string => `split${++seq}@x.test`;
const freshMany = (base: string): NewUser[] => Array.from({ length: 10 }, (_, i) => ({ email: base + i, name: `Many ${i}` }));

function nativeFn(cs: Case, pool: StubPool): OpFn {
  const ctx = new PooledAsyncContext(pgConnectionPool(pool as never));
  const f = bindTypedAsync(leafHandlersAsync({ execAsync: ctx, dialect: 'postgres' }));
  switch (cs) {
    case 'findAll':
      return () => f.findAll({});
    case 'findUnique':
      return () => f.findUnique({ email: 'user1@example.com' });
    case 'nestedFindAll':
      return () => f.nestedFindAll({});
    case 'nestedRelations':
      return () => f.nestedRelations({});
    case 'compositeRelations':
      return () => f.compositeRelations({});
    case 'create':
      return (email) => f.create({ email, name: 'New User' });
    case 'createMany':
      return (_e, rows) => f.createMany({ rows });
    case 'nestedCreate':
      return (email) => transaction(ctx, () => f.nestedCreate({ email, name: 'New User', title: 'Title' }), {}, 'postgres');
  }
}

function handFn(cs: Case, pool: StubPool): OpFn {
  const h = new Hand(pool);
  switch (cs) {
    case 'findAll':
      return () => h.users(Q_USERS);
    case 'findUnique':
      return () => h.users(Q_UNIQUE, ['user1@example.com']);
    case 'nestedFindAll':
      return () => h.nestedFindAll();
    case 'nestedRelations':
      return () => h.nestedRelations();
    case 'compositeRelations':
      return () => h.compositeRelations();
    case 'create':
      return (email) => h.create(email, 'New User');
    case 'createMany':
      return (_e, rows) => h.createMany(rows);
    case 'nestedCreate':
      return (email) => h.nestedCreate(email, 'New User', 'Title');
  }
}

/** 起動時の検証: 同じ仕事（文・引数・BEGIN/COMMIT の数・結果）であることを確かめ、違えば異常終了する。 */
async function verifySameWork(): Promise<void> {
  const pool = newStub();
  for (const cs of CASES) {
    pool.rec = [];
    const nv = await nativeFn(cs, pool)('a@x', freshMany('m'));
    const nrec = pool.rec;
    pool.rec = [];
    const hv = await handFn(cs, pool)('a@x', freshMany('m'));
    const hrec = pool.rec;
    pool.rec = null;
    try {
      deepStrictEqual(hrec, nrec);
    } catch (e) {
      console.error(`${cs}: 文か引数が違う\n${(e as Error).message.slice(0, 1500)}`);
      process.exit(1);
    }
    try {
      deepStrictEqual(hv, nv);
    } catch (e) {
      console.error(`${cs}: 結果が違う\n${(e as Error).message.slice(0, 1500)}`);
      process.exit(1);
    }
    if (nrec.length === 0) {
      console.error(`${cs}: 文が 1 つも出ていない`);
      process.exit(1);
    }
  }
  console.error('verify: 全ケースで文・引数・結果が native と hand で一致');
}

// ── 計測 ──
// 1 組の回数。基準は Go 版の perCase だが、JS は 1 回あたりの費用が違うので、1 組が native 約 120〜370 ms・
// hand 約 13〜80 ms になる値に決めた。SPLIT_SCALE で縮める。
const PER_CASE: Record<Case, number> = {
  findAll: 30000,
  findUnique: 100000,
  nestedFindAll: 1000,
  nestedRelations: 120,
  compositeRelations: 70,
  create: 60000,
  createMany: 40000,
  nestedCreate: 40000,
};

// 層 postgres の 1 組の回数
const PER_CASE_PG: Record<Case, number> = {
  findAll: 500,
  findUnique: 1000,
  nestedFindAll: 100,
  nestedRelations: 20,
  compositeRelations: 15,
  create: 1000,
  createMany: 500,
  nestedCreate: 300,
};

const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) {
  console.error('--expose-gc が要る: node --expose-gc …');
  process.exit(1);
}

async function timed(n: number, f: OpFn, emails: string[], many: NewUser[][]): Promise<[number, number]> {
  gc!();
  const c0 = process.cpuUsage();
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < n; i++) await f(emails[i], many[i]);
  const wall = process.hrtime.bigint() - t0;
  const cpu = process.cpuUsage(c0);
  return [Number(wall) / n, ((cpu.user + cpu.system) * 1000) / n];
}

let gcCount = 0;
new PerformanceObserver((list) => {
  gcCount += list.getEntries().length;
}).observe({ entryTypes: ['gc'] });
// gc エントリの配達は 1 回の setImmediate では間に合わない（2 回待つと確定する）
const flush = async (): Promise<void> => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
};
const heap = (): number => v8.getHeapStatistics().used_heap_size;

/** gc() 直後から k 回 f を回した heapUsed の差 ÷ k。GC が起きた窓は捨てる（null）。 */
async function heapWindow(k: number, f: OpFn, emails: string[], many: NewUser[][]): Promise<number | null> {
  gc!();
  await flush();
  const g0 = gcCount;
  const h0 = heap();
  for (let i = 0; i < k; i++) await f(emails[i], many[i]);
  const h1 = heap();
  await flush();
  return gcCount === g0 ? (h1 - h0) / k : null;
}

/** 1 回分で大きさを見積もり、約 1 MB を超えない回数 k（GC の起きない小さい回数）で平均する。 */
async function bytesPerOp(f: OpFn, emails: string[], many: NewUser[][]): Promise<number> {
  const one = (await heapWindow(1, f, emails, many)) ?? 0;
  for (let k = Math.max(1, Math.min(emails.length, Math.floor(1_000_000 / Math.max(one, 1)))); k >= 1; k >>= 1) {
    const v = await heapWindow(k, f, emails, many);
    if (v !== null) return v;
  }
  return one;
}

// 層 postgres: 本物の pg の Pool で、fixture を入れた PostgreSQL まで通す（結果の一致だけを確かめる。文と引数は層 runtime で確認済み）。
async function openPostgres(): Promise<{ pool: StubPool; seed: () => Promise<void>; close: () => Promise<void> }> {
  configurePgDeboxTypeParsers(pgTypes);
  const pool = new PgPool({ ...PG_CONFIG, max: 4 });
  const setup = setupFor('postgres');
  for (const s of setup.schema) await pool.query(s);
  return {
    pool: pool as unknown as StubPool,
    seed: async () => {
      for (const s of [...setup.delete, ...setup.insert]) await pool.query(s);
    },
    close: () => pool.end(),
  };
}

async function main(): Promise<void> {
  const layer = process.env.SPLIT_LAYER ?? 'runtime';
  if (layer !== 'runtime' && layer !== 'postgres') {
    console.error(`SPLIT_LAYER=${layer}: runtime か postgres を指定する`);
    process.exit(1);
  }
  const rounds = Number(process.env.SPLIT_ROUNDS ?? 10);
  const scale = Number(process.env.SPLIT_SCALE ?? 1.0);
  await verifySameWork();
  console.log('lib,lang,layer,case,surface,round,wall_ns,cpu_ns,allocs,bytes');
  const pg = layer === 'postgres' ? await openPostgres() : null;
  const pool = pg?.pool ?? newStub();
  for (const cs of CASES) {
    if (pg !== null) await pg.seed();
    const n = Math.max(1, Math.round((pg === null ? PER_CASE[cs] : PER_CASE_PG[cs]) * scale));
    const nat = nativeFn(cs, pool);
    const hand = handFn(cs, pool);
    const ops: [string, OpFn][] = [
      ['native', nat],
      ['hand', hand],
    ];
    if (pg !== null && !['create', 'createMany', 'nestedCreate'].includes(cs)) {
      deepStrictEqual(await nat('', []), await hand('', []), `${cs}: postgres で結果が違う`);
    }
    const prep = (m: number): [string[], NewUser[][]] => {
      const emails = Array.from({ length: m }, fresh);
      return [emails, emails.map(freshMany)];
    };
    const warm = Math.max(Math.ceil(n / 2), 20);
    for (const [, f] of ops) {
      const [e, m] = prep(warm);
      await timed(warm, f, e, m);
    }
    for (let r = 0; r < rounds; r++) {
      for (let k = 0; k < 2; k++) {
        const [name, f] = ops[(k + r) % 2];
        const [e, m] = prep(n);
        const [wall, cpu] = await timed(n, f, e, m);
        const [e2, m2] = pg === null ? prep(n) : [[], []];
        // 層 postgres では bytes を取らない（再試行で同じ行を書いてしまうため。確保量は層 runtime で見る）
        const bytes = pg === null ? (await bytesPerOp(f, e2, m2)).toFixed(1) : '';
        console.log(`litedbmodel,ts,${layer},${cs},${name},${r},${wall.toFixed(1)},${cpu.toFixed(1)},,${bytes}`);
      }
    }
  }
  await pg?.close();
}

await main();
