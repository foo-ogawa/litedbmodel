// The SDK-baseline mode of the TypeScript cell — raw better-sqlite3 / pg / mysql2, no litedbmodel.
//
// The apples-to-apples baseline for the codegen mode: the SAME 19 ops over the SAME fixture and the
// SAME database, with every statement hand-written and issued straight at the driver (#157 invariant
// 6). It honours the #145 fairness invariants: prepared-statement reuse, N+1-free relations (one
// parent read + one batched child read per level, grouped in memory), batch writes as ONE statement,
// and the nested graph MATERIALIZED into typed objects with the children moved into their parent —
// the same object graph the codegen mode assembles, not a grouping that is thrown away.
//
// The ops are written ONCE, async, and the sqlite leg pays the same Promise machinery pg and mysql
// do. Writing them twice to give sqlite a sync path is the duplication this repo forbids; the cost is
// a handful of microtasks per op, and it is paid identically across all three dialects.

import Database from 'better-sqlite3';
import { Pool as PgPool, types as pgTypes, type CustomTypesConfig } from 'pg';
import mysql from 'mysql2/promise';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';

import type { Cell, Dialect, Recovery, Setup } from './cell.js';
import { digest, MYSQL_CONFIG, PG_CONFIG, setupFor } from './cell.js';
import { TX_OPS } from './expectations.js';

// @implements BENCH-1
type Row = Record<string, unknown>;

/**
 * The ONE exec seam. Every statement rides these methods, so the counter (the safety proof) and the
 * dialect divergences each live in exactly one place: placeholder render, upsert tail, composite
 * key-set operand, and insert-id recovery.
 */
// @implements BENCH-1
abstract class Db {
  count = 0;
  /** Rows this driver handed back — the per-row normalization denominator + the fairness proof (#170). */
  rows = 0;
  // @implements BENCH-1
  constructor(readonly dialect: Dialect) {}

  /**
   * The ONE counted read seam — every SELECT (and every RETURNING write) rides it, so statements and
   * rows are each counted in exactly one place. Subclasses supply only the driver call ({@link fetch}).
   */
  // @implements BENCH-1
  async query(sql: string, params: readonly unknown[] = []): Promise<Row[]> {
    this.count++;
    const out = await this.fetch(sql, params);
    this.rows += out.length;
    return out;
  }
  // @implements BENCH-1
  protected abstract fetch(sql: string, params: readonly unknown[]): Promise<Row[]>;
  /** The ONE counted write seam, the twin of {@link query}: the insert id, where the driver reports one. Subclasses supply only the driver call ({@link run}). */
  // @implements BENCH-1
  async exec(sql: string, params: readonly unknown[] = []): Promise<number | undefined> {
    this.count++;
    return this.run(sql, params);
  }
  // @implements BENCH-1
  protected abstract run(sql: string, params: readonly unknown[]): Promise<number | undefined>;
  // @implements BENCH-1
  abstract close(): Promise<void>;

  /**
   * A write that hands back the id of the row it wrote. `sql` is the captured statement, which already
   * declares ` RETURNING id` — the baseline reads the same row back rather than taking a free
   * last-insert-id off the driver's result metadata.
   *
   * `recovery` is the artifact's entry for this statement: null wherever the database executes the
   * RETURNING itself, and on MySQL — which has none — the read beside the write, or the insert id. It is
   * the plan the generated code gives its leaf (`derive-ops.ts`), so the baseline issues exactly what the
   * runtime issues instead of a hand-copied guess at it. The recovery belongs to the SAME logical statement — the
   * runtime's seam counts a MySQL RETURNING write as one and issues the recovery below itself — so its
   * rows are tallied and the statement count is not bumped a second time.
   */
  // @implements BENCH-1
  async writeReturningId(sql: string, params: readonly unknown[], recovery: Recovery | null): Promise<number> {
    if (recovery === null) {
      const rows = await this.query(sql, params);
      return Number(rows[0].id);
    }
    const insertId = await this.exec(recovery.writeSql, params);
    if (recovery.idColumn !== '') {
      this.rows++;
      return insertId!;
    }
    const rows = await this.recoverRows(recovery.selectSql, recovery.binds.map((i) => params[i]));
    return Number(rows[0].id);
  }

  /** A fetch belonging to the logical statement just issued: rows are tallied, the statement count is not. */
  // @implements BENCH-1
  private async recoverRows(sql: string, params: readonly unknown[]): Promise<Row[]> {
    const out = await this.fetch(sql, params);
    this.rows += out.length;
    return out;
  }
}

// @implements BENCH-1
class SqliteDb extends Db {
  private readonly stmts = new Map<string, Database.Statement>();
  // @implements BENCH-1
  constructor(readonly db: Database.Database) {
    super('sqlite');
  }
  // @implements BENCH-1
  private prep(sql: string): Database.Statement {
    let s = this.stmts.get(sql);
    if (!s) this.stmts.set(sql, (s = this.db.prepare(sql)));
    return s;
  }
  // @implements BENCH-1
  protected async fetch(sql: string, params: readonly unknown[]): Promise<Row[]> {
    return this.prep(sql).all(...(params as unknown[])) as Row[];
  }
  // @implements BENCH-1
  protected async run(sql: string, params: readonly unknown[]): Promise<number | undefined> {
    if (params.length === 0 && /^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql)) {
      this.db.exec(sql);
      return undefined;
    }
    const info = this.prep(sql).run(...(params as unknown[]));
    return Number(info.lastInsertRowid);
  }
  // @implements BENCH-1
  async close(): Promise<void> {
    this.db.close();
  }
}

// @implements BENCH-1
class PgDb extends Db {
  // @implements BENCH-1
  constructor(readonly pool: PgPool) {
    super('postgres');
  }
  // @implements BENCH-1
  protected async fetch(sql: string, params: readonly unknown[]): Promise<Row[]> {
    // A named statement is prepared once per connection and reused — the pg twin of a statement
    // cache, so the baseline is not re-parsing every SQL the way an unprepared query would.
    const r = await this.pool.query({ ...statementOf(sql), values: params as unknown[] });
    return r.rows as Row[];
  }
  // @implements BENCH-1
  protected async run(sql: string, params: readonly unknown[]): Promise<number | undefined> {
    await this.pool.query({ ...statementOf(sql), values: params as unknown[] });
    // PostgreSQL has no last-insert-id, and it never needs one — it executes the declared RETURNING itself, so no
    // statement of its artifact carries a recovery.
    return undefined;
  }
  // @implements BENCH-1
  async close(): Promise<void> {
    await this.pool.end();
  }
}

// @implements BENCH-1
class MysqlDb extends Db {
  // @implements BENCH-1
  constructor(readonly pool: mysql.Pool) {
    super('mysql');
  }
  // @implements BENCH-1
  protected async fetch(sql: string, params: readonly unknown[]): Promise<Row[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(sql, params as never[]); // `execute` = server-side prepared + cached
    return rows as Row[];
  }
  // @implements BENCH-1
  protected async run(sql: string, params: readonly unknown[]): Promise<number | undefined> {
    const [header] =
      params.length === 0
        ? await this.pool.query<ResultSetHeader>(sql)
        : await this.pool.execute<ResultSetHeader>(sql, params as never[]);
    return header.insertId;
  }
  // @implements BENCH-1
  async close(): Promise<void> {
    await this.pool.end();
  }
}

/** A statement as pg takes it: `$N` for each `?`, and a name of its own, by which pg prepares it once per connection. */
// @implements BENCH-1
const statements = new Map<string, { readonly text: string; readonly name: string }>();
// @implements BENCH-1
function statementOf(sql: string): { readonly text: string; readonly name: string } {
  let statement = statements.get(sql);
  if (statement === undefined) {
    let n = 0;
    statements.set(sql, (statement = { text: sql.replace(/\?/g, () => `$${++n}`), name: `s${statements.size}` }));
  }
  return statement;
}

/**
 * The key set of one relation level as the params the captured SQL expects: on PostgreSQL an array per key
 * column (`= ANY(?::t[])` / `unnest(?::t[], ?::t[])`), on MySQL and SQLite one JSON array (`JSON_TABLE(?)` /
 * `json_each(?)`), of tuples for a composite key; never N placeholders. The children of one parent, read by
 * `= ?`, take the key itself.
 */
// @implements BENCH-1
function keyParams(rows: readonly Row[], cols: readonly string[], sql: string): unknown[] {
  if (/ = \?/.test(sql)) return [rows[0][cols[0]]];
  // The statement says which encoding it wants: an array cast (`?::int[]`) takes PostgreSQL array literals, the
  // json_each and JSON_TABLE of SQLite and MySQL take JSON.
  if (pgArrayCast(sql)) return cols.map((c) => pgArrayLiteral(rows.map((r) => r[c])));
  return [JSON.stringify(rows.map((r) => (cols.length === 1 ? r[cols[0]] : cols.map((c) => r[c]))))];
}

/** True when the statement casts its param to a PostgreSQL array (`::int[]` / `::text[]`). */
// @implements BENCH-1
function pgArrayCast(sql: string): boolean {
  return /::\w+\[\]/.test(sql);
}

/**
 * A PostgreSQL array literal (`{1,2,3}`). Bound as TEXT and cast by the statement's own `::int[]` /
 * `::text[]`, so it needs no driver-specific array support — the same text every language's cell can send.
 */
// @implements BENCH-1
function pgArrayLiteral(values: readonly unknown[]): string {
  const one = (v: unknown): string =>
    typeof v === 'number' || typeof v === 'bigint' ? String(v) : `"${String(v).replace(/(["\\])/g, '\\$1')}"`;
  return `{${values.map(one).join(',')}}`;
}

/** An integer a call gives: the `bigint` litedbmodel gives, or with `integers: 'number'` the `number` of the driver. */
// @implements BENCH-1
type Integer = bigint | number;
// @implements BENCH-1
let integer: (v: number) => Integer = BigInt;

// What a call gives: the rows in objects of their own, their INTEGER columns as `integer` makes them, children in
// their parent.
// @implements BENCH-1
class User {
  // @implements BENCH-1
  constructor(readonly id: Integer, readonly email: unknown, readonly name: unknown) {}
}
// @implements BENCH-1
class Post {
  // @implements BENCH-1
  constructor(readonly id: Integer, readonly title: unknown, readonly content: unknown, readonly published: Integer | null, readonly author_id: Integer | null, readonly created_at: unknown) {}
}
// @implements BENCH-1
class Comment {
  // @implements BENCH-1
  constructor(readonly id: Integer, readonly body: unknown, readonly post_id: Integer | null) {}
}
// @implements BENCH-1
class UserWithPosts {
  // @implements BENCH-1
  constructor(readonly id: Integer, readonly email: unknown, readonly name: unknown, readonly posts: readonly unknown[]) {}
}
// @implements BENCH-1
class PostWithComments {
  // @implements BENCH-1
  constructor(readonly id: Integer, readonly title: unknown, readonly content: unknown, readonly published: Integer | null, readonly author_id: Integer | null, readonly created_at: unknown, readonly comments: readonly Comment[]) {}
}
// @implements BENCH-1
class TenantComment {
  // @implements BENCH-1
  constructor(readonly tenant_id: Integer, readonly comment_id: Integer, readonly post_id: Integer | null, readonly body: unknown) {}
}
// @implements BENCH-1
class TenantPost {
  // @implements BENCH-1
  constructor(readonly tenant_id: Integer, readonly post_id: Integer, readonly user_id: Integer | null, readonly title: unknown, readonly comments: readonly TenantComment[]) {}
}
// @implements BENCH-1
class TenantUser {
  // @implements BENCH-1
  constructor(readonly tenant_id: Integer, readonly user_id: Integer, readonly name: unknown, readonly posts: readonly TenantPost[]) {}
}

/** The value of a column that holds no null, which `Number` would read as 0: it fails, as in the generated code. */
// @implements BENCH-1
function id(v: unknown): Integer {
  if (v == null) throw new TypeError('the key is null');
  return integer(v as number);
}
// @implements BENCH-1
const int = (v: unknown): Integer | null => (v === null ? null : integer(v as number));
// @implements BENCH-1
const userOf = (r: Row): User => new User(id(r.id), r.email, r.name);
// @implements BENCH-1
const postOf = (r: Row): Post => new Post(id(r.id), r.title, r.content, int(r.published), int(r.author_id), r.created_at);

// @implements BENCH-1
function push<K, T>(into: Map<K, T[]>, key: K, value: T): void {
  const list = into.get(key);
  if (list === undefined) into.set(key, [value]);
  else list.push(value);
}

/** The groups of the first column of a key: a map of each holds those of the second. */
// @implements BENCH-1
function within<T>(into: Map<unknown, Map<unknown, T[]>>, key: unknown): Map<unknown, T[]> {
  let groups = into.get(key);
  if (groups === undefined) into.set(key, (groups = new Map()));
  return groups;
}

/** users → ONE batched posts read, put in their author. */
// @implements BENCH-1
async function attachPosts(db: Db, users: Row[], childSql: string): Promise<UserWithPosts[]> {
  if (users.length === 0) return [];
  const byAuthor = new Map<unknown, Post[]>();
  for (const p of await db.query(childSql, keyParams(users, ['id'], childSql))) push(byAuthor, p.author_id, postOf(p));
  return users.map((u) => new UserWithPosts(id(u.id), u.email, u.name, byAuthor.get(u.id) ?? []));
}

/** users → batched posts → batched comments. */
// @implements BENCH-1
async function attachPostsAndComments(db: Db, users: Row[], postSql: string, commentSql: string): Promise<UserWithPosts[]> {
  if (users.length === 0) return [];
  const posts = await db.query(postSql, keyParams(users, ['id'], postSql));
  const byPost = new Map<unknown, Comment[]>();
  if (posts.length > 0) for (const c of await db.query(commentSql, keyParams(posts, ['id'], commentSql))) push(byPost, c.post_id, new Comment(id(c.id), c.body, int(c.post_id)));
  const byAuthor = new Map<unknown, PostWithComments[]>();
  for (const p of posts) push(byAuthor, p.author_id, new PostWithComments(id(p.id), p.title, p.content, int(p.published), int(p.author_id), p.created_at, byPost.get(p.id) ?? []));
  return users.map((u) => new UserWithPosts(id(u.id), u.email, u.name, byAuthor.get(u.id) ?? []));
}

/** tenant_users → batched tenant_posts → batched tenant_comments, on the FULL key tuple. */
// @implements BENCH-1
async function compositeGraph(db: Db, sql: readonly string[], parents: number): Promise<TenantUser[]> {
  const users = await db.query(sql[0], [parents]);
  if (users.length === 0) return [];
  const posts = await db.query(sql[1], keyParams(users, ['tenant_id', 'user_id'], sql[1]));
  const byPost = new Map<unknown, Map<unknown, TenantComment[]>>();
  if (posts.length > 0) {
    for (const c of await db.query(sql[2], keyParams(posts, ['tenant_id', 'post_id'], sql[2]))) {
      push(within(byPost, c.tenant_id), c.post_id, new TenantComment(id(c.tenant_id), id(c.comment_id), int(c.post_id), c.body));
    }
  }
  const byUser = new Map<unknown, Map<unknown, TenantPost[]>>();
  for (const p of posts) push(within(byUser, p.tenant_id), p.user_id, new TenantPost(id(p.tenant_id), id(p.post_id), int(p.user_id), p.title, byPost.get(p.tenant_id)?.get(p.post_id) ?? []));
  return users.map((u) => new TenantUser(id(u.tenant_id), id(u.user_id), u.name, byUser.get(u.tenant_id)?.get(u.user_id) ?? []));
}

/**
 * A batch write's record set as the param(s) the captured statement expects: ONE JSON array on
 * MySQL/SQLite (`json_each(?)` / `JSON_TABLE(?)`), and one array PER COLUMN on PostgreSQL, whose
 * `UNNEST(?::text[], ?::text[])` form takes column arrays rather than a record array. `updateMany` binds
 * the same payload once per `?` (its SET subquery and its WHERE each read it).
 */
// @implements BENCH-1
function batchParams(db: Db, rows: readonly Row[], sql: string, columns: readonly string[]): unknown[] {
  const one =
    db.dialect === 'postgres'
      ? // One array per column, in the order the statement's own `UNNEST` alias list names them
        // (`setup.batchColumns`, read off the statement by derive-ops.ts). Deriving the order from the
        // record instead is what made go sort its keys and rust pin a tuple position.
        columns.map((c) => pgArrayLiteral(rows.map((r) => r[c])))
      : // A bc `int` input is a BigInt, which `JSON.stringify` refuses; the JSON batch param carries it as
        // a number, exactly as the runtime's own encoder does (src/scp/makesql/json-array.ts).
        [JSON.stringify(rows, (_k, v: unknown) => (typeof v === 'bigint' ? Number(v) : v))];
  const arity = (sql.match(/\?/g) ?? ['?']).length / one.length;
  return Array.from({ length: Math.max(1, Math.round(arity)) }, () => one).flat();
}

/**
 * Run ONE op, issuing the statements the GENERATED module issues for this dialect (`setup.ops[op]`,
 * captured at the runtime seam). The baseline hand-writes no SQL: the ratio the report publishes is
 * `native ÷ sdk`, which only isolates the runtime's cost if both sides send the DB the same statements.
 *
 * What stays hand-written here is what a raw-driver user actually writes: the param binding, the decode,
 * the grouping of children into parents, and the transaction bracket.
 */
// @implements BENCH-1
async function runOp(db: Db, setup: Setup, op: string, input: Record<string, never>): Promise<unknown> {
  if (!TX_OPS.has(op)) return runStatements(db, setup, op, input);
  await db.exec('BEGIN');
  try {
    const given = await runStatements(db, setup, op, input);
    await db.exec('COMMIT');
    return given;
  } catch (e) {
    await db.exec('ROLLBACK').catch(() => {}); // the failure is what the call gives
    throw e;
  }
}

/** The op's statements, without the transaction every write runs in. */
// @implements BENCH-1
async function runStatements(db: Db, setup: Setup, op: string, input: Record<string, never>): Promise<unknown> {
  const sql = setup.ops[op];
  /** This statement's MySQL RETURNING recovery — null wherever the database executes RETURNING itself. */
  const recovery = (i: number): Recovery | null => setup.recover?.[op]?.[i] ?? null;
  /** The columns this batch statement reads, in its own order (PostgreSQL binds one array per column). */
  const columns = (): readonly string[] => {
    const cols = setup.batchColumns?.[op];
    if (cols === undefined) throw new Error(`.setup/${setup.dialect}.json declares no batchColumns for ${op}`);
    return cols;
  };
  switch (op) {
    // A read is only usable as data once its columns are in typed fields, so the baseline materializes the
    // same row objects the native cell de-boxes into; stopping at the driver's row would compare a decode
    // against no decode.
    case 'findAll':
      return (await db.query(sql[0])).map(userOf);
    case 'filterPaginateSort':
      return (await db.query(sql[0], [input.published])).map(postOf);
    case 'findFirst':
      return (await db.query(sql[0], [input.name])).map(userOf);
    case 'findUnique':
      return (await db.query(sql[0], [input.email])).map(userOf);
    case 'nestedFindAll':
      return await attachPosts(db, await db.query(sql[0], [input.parents]), sql[1]);
    case 'nestedFindFirst':
      return await attachPosts(db, await db.query(sql[0], [input.name]), sql[1]);
    case 'nestedFindUnique':
      return await attachPosts(db, await db.query(sql[0], [input.email]), sql[1]);
    case 'nestedRelations':
      return await attachPostsAndComments(db, await db.query(sql[0], [input.parents]), sql[1], sql[2]);
    case 'compositeRelations':
      return await compositeGraph(db, sql, input.parents);
    case 'create':
      await db.exec(sql[0], [input.email, input.name]);
      return;
    case 'update':
      await db.exec(sql[0], [input.name, input.id]);
      return;
    case 'upsert':
      // The generated statement declares ` RETURNING id`, so the baseline reads the id back too.
      return await db.writeReturningId(sql[0], [input.email, input.name], recovery(0));
    case 'createMany':
    case 'upsertMany':
    case 'updateMany':
      // ONE statement for the 10 records, the whole record set as ONE param set — the batch form the
      // generated module uses (json_each / JSON_TABLE / UNNEST), not a multi-row VALUES list.
      await db.exec(sql[0], batchParams(db, input.rows as readonly Row[], sql[0], columns()));
      return;
    case 'nestedCreate':
    case 'nestedUpsert': {
      const uid = await db.writeReturningId(sql[0], [input.email, input.name], recovery(0));
      await db.exec(sql[1], [uid, input.title]);
      return;
    }
    case 'nestedUpdate':
      await db.exec(sql[0], [input.name, input.id]);
      await db.exec(sql[1], [input.title, input.id]);
      return;
    case 'delete': {
      const uid = await db.writeReturningId(sql[0], [input.email, input.name], recovery(0));
      await db.exec(sql[1], [uid]);
      return;
    }
    default:
      throw new Error(`unknown op ${op}`);
  }
}

/** A timestamp stays the text the database sent, as litedbmodel gives it (OID 1114). */
// @implements BENCH-1
const TIMESTAMP_AS_TEXT: CustomTypesConfig = { getTypeParser: ((oid: number, format?: 'text') => (oid === 1114 ? (text: string) => text : pgTypes.getTypeParser(oid, format))) as CustomTypesConfig['getTypeParser'] };

/** `pool`: the pool of `pg` to use in place of its own. `note`: called with each statement SQLite runs. `integers`: see {@link Integer}. */
// @implements BENCH-1
export async function openSdk(dialect: Dialect, given: { pool?: PgPool; note?: (sql: unknown) => void; integers?: 'number' } = {}): Promise<Cell> {
  if (given.integers === 'number') integer = Number;
  const setup = setupFor(dialect);
  let db: Db;
  // ONE connection per dialect, not a pool of four. `exec` sends BEGIN/COMMIT through the pool with no
  // pinned client, so BEGIN, the two body writes and COMMIT could each land on a DIFFERENT connection and
  // the BEGIN'd one went back to the pool holding an open transaction — the four tx ops were not
  // transactions at all, and measured many times the library they are the baseline for.
  //
  // The library itself does this correctly and is NOT affected: `pgConnectionPool`/`mysqlConnectionPool`
  // hand a transaction an OWNED connection (`acquire()` → `connect()`/`getConnection()`,
  // src/scp/makesql/pool-executor.ts:162-171) and `ExecutionContext.withConnection` pins it, which is why
  // the native cell keeps its pool. This cell is the RAW baseline, so it takes the raw fix — which is also
  // what the other three SDK cells already do (rust one `postgres::Client`, python one connection, php one
  // PDO). A serial workload occupies one connection either way.
  if (dialect === 'sqlite') {
    const conn = new Database(':memory:', given.note === undefined ? {} : { verbose: given.note });
    for (const stmt of setup.schema) conn.exec(stmt);
    db = new SqliteDb(conn);
  } else if (dialect === 'postgres') {
    const pool = given.pool ?? new PgPool({ ...PG_CONFIG, max: 1, types: TIMESTAMP_AS_TEXT });
    for (const stmt of setup.schema) await pool.query(stmt);
    db = new PgDb(pool);
  } else {
    const { driver: _litedbmodel, ...config } = MYSQL_CONFIG;
    const pool = mysql.createPool({
      ...config,
      connectionLimit: 1,
      dateStrings: true,
      multipleStatements: false,
    });
    for (const stmt of setup.schema) await pool.query(stmt);
    db = new MysqlDb(pool);
  }
  let last: unknown;
  return {
    dialect,
    sync: false,
    // The raw baseline needs one extra SELECT for nestedUpsert wherever RETURNING is unavailable.
    seed: async () => {
      for (const stmt of [...setup.delete, ...setup.insert]) {
        if (db instanceof SqliteDb) db.db.exec(stmt);
        else if (db instanceof PgDb) await db.pool.query(stmt);
        else await (db as MysqlDb).pool.query(stmt);
      }
    },
    run: async (op, input) => (last = await runOp(db, setup, op, input as Record<string, never>)),
    close: () => db.close(),
    statements: () => db.count,
    rows: () => db.rows,
    returned: () => digest(last),
    written: async () => (await db.query(setup.written)).map((row) => row.line as string),
    resetCounters: () => {
      db.count = 0;
      db.rows = 0;
    },
  };
}
