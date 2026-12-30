/** The hand-written side: the same statements, results and checks, written over the rows (layer 1) and over `pg` or `mysql2` (layer 2). */

import { input, MYSQL, mysqlPool, OPS, pgTexts, Pool, read, texts, write, type Row } from './replay.js';

// @implements BENCH-2
const { email } = (MYSQL ? {} : input('findUnique')) as { email: string };
// @implements BENCH-2
const created = (MYSQL ? input('nestedCreate') : input('create')) as { email: string; name: string; title: string };
// @implements BENCH-2
const { rows: newUsers } = (MYSQL ? { rows: [] } : input('createMany')) as { rows: { email: string; name: string }[] };

/** `rows` by the key `keyOf` gives. */
// @implements BENCH-2
function groupBy<R, K>(rows: readonly R[], keyOf: (row: R) => K): Map<K, R[]> {
  const groups = new Map<K, R[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [row]);
    else group.push(row);
  }
  return groups;
}

/** `rows` by a key of two columns: a map of the first holds those of the second. */
// @implements BENCH-2
function groupByTwo<R>(rows: readonly R[], first: (row: R) => bigint | null, second: (row: R) => bigint | null): Map<bigint | null, Map<bigint | null, R[]>> {
  const groups = new Map<bigint | null, Map<bigint | null, R[]>>();
  for (const row of rows) {
    const [a, b] = [first(row), second(row)];
    let own = groups.get(a);
    if (own === undefined) groups.set(a, (own = new Map()));
    const group = own.get(b);
    if (group === undefined) own.set(b, [row]);
    else group.push(row);
  }
  return groups;
}

// ── layer 1: the rows as records, with their children under them ──

// @implements BENCH-2
const sql = Object.fromEntries(OPS.map((op) => [op, texts(op)]));

/** The value of a column that holds no null: a null, and a row without the column, is a failure. */
// @implements BENCH-2
function present<T>(v: T | null | undefined, column: string): T {
  if (v == null) throw new TypeError(`${column}: expected a value, got ${v === undefined ? 'no column' : 'null'}`);
  return v;
}
/** A row of the declared columns, as the generated code makes one: it reads the types of the values as declared. */
// @implements BENCH-2
const userOf = (r: Row): { id: bigint; email: string | null; name: string | null } => ({ id: present(r.id as bigint | null, 'id'), email: (r.email ?? null) as string | null, name: (r.name ?? null) as string | null });

// @implements BENCH-2
export const layer1: Record<string, () => Promise<unknown>> = {
  findUnique: async () => (await read(sql.findUnique[0], [email])).map(userOf)[0] ?? null,
  findAll: async () => (await read(sql.findAll[0], [])).map(userOf),
  create: async () => void (await write(sql.create[0], [created.email, created.name])),
  createMany: async () => void (await write(sql.createMany[0], [newUsers.map((u) => u.email), newUsers.map((u) => u.name)])),
};

// ── layer 2: classes, made of the cells of `pg`, which are texts ──

/** The cells of a row, by position. */
// @implements BENCH-2
type Cells = readonly (string | null)[];
// @implements BENCH-2
const int = (cell: string | null, column: string): bigint => BigInt(present(cell, column));
// @implements BENCH-2
const optInt = (cell: string | null): bigint | null => (cell === null ? null : BigInt(cell));

// @implements BENCH-2
class User {
  readonly id: bigint; readonly email: string | null; readonly name: string | null; posts?: Post[];
  // @implements BENCH-2
  constructor(r: Cells) { this.id = int(r[0], 'id'); this.email = r[1]; this.name = r[2]; }
}
// @implements BENCH-2
class Post {
  readonly id: bigint; readonly title: string | null; readonly content: string | null; readonly published: bigint | null; readonly author_id: bigint | null; readonly created_at: string | null; comments?: Comment[];
  // @implements BENCH-2
  constructor(r: Cells) {
    this.id = int(r[0], 'id'); this.title = r[1]; this.content = r[2];
    this.published = optInt(r[3]); this.author_id = optInt(r[4]); this.created_at = r[5];
  }
}
// @implements BENCH-2
class Comment {
  readonly id: bigint; readonly body: string | null; readonly post_id: bigint | null;
  // @implements BENCH-2
  constructor(r: Cells) { this.id = int(r[0], 'id'); this.body = r[1]; this.post_id = optInt(r[2]); }
}
// @implements BENCH-2
class TenantUser {
  readonly tenant_id: bigint; readonly user_id: bigint; readonly name: string | null; posts?: TenantPost[];
  // @implements BENCH-2
  constructor(r: Cells) { this.tenant_id = int(r[0], 'tenant_id'); this.user_id = int(r[1], 'user_id'); this.name = r[2]; }
}
// @implements BENCH-2
class TenantPost {
  readonly tenant_id: bigint; readonly post_id: bigint; readonly user_id: bigint | null; readonly title: string | null; comments?: TenantComment[];
  // @implements BENCH-2
  constructor(r: Cells) { this.tenant_id = int(r[0], 'tenant_id'); this.post_id = int(r[1], 'post_id'); this.user_id = optInt(r[2]); this.title = r[3]; }
}
// @implements BENCH-2
class TenantComment {
  readonly tenant_id: bigint; readonly comment_id: bigint; readonly post_id: bigint | null; readonly body: string | null;
  // @implements BENCH-2
  constructor(r: Cells) { this.tenant_id = int(r[0], 'tenant_id'); this.comment_id = int(r[1], 'comment_id'); this.post_id = optInt(r[2]); this.body = r[3]; }
}

// @implements BENCH-2
const pg = MYSQL ? {} : Object.fromEntries(Object.keys(sql).map((op) => [op, pgTexts(op).map((text, i) => ({ name: `${op}_${i}`, text }))]));
// @implements BENCH-2
const pool = new Pool();
// @implements BENCH-2
const rowsOf = async (statement: { name: string; text: string }, values: unknown[]): Promise<Cells[]> => (await pool.query({ ...statement, values, rowMode: 'array' })).rows;

// @implements BENCH-2
async function inTransaction(statement: { name: string; text: string }, values: unknown[]): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query({ ...statement, values });
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// @implements BENCH-2
export const layer2: Record<string, () => Promise<unknown>> = {
  findUnique: async () => {
    const [row] = await rowsOf(pg.findUnique[0], [email]);
    return row === undefined ? null : new User(row);
  },
  findAll: async () => (await rowsOf(pg.findAll[0], [])).map((r) => new User(r)),
  nestedRelations: async () => {
    const users = (await rowsOf(pg.nestedRelations[0], [100])).map((r) => new User(r));
    const posts = (await rowsOf(pg.nestedRelations[1], [users.map((u) => u.id)])).map((r) => new Post(r));
    const comments = groupBy((await rowsOf(pg.nestedRelations[2], [posts.map((p) => p.id)])).map((r) => new Comment(r)), (c) => c.post_id);
    for (const p of posts) p.comments = comments.get(p.id) ?? [];
    const nested = groupBy(posts, (p) => p.author_id);
    for (const u of users) u.posts = nested.get(u.id) ?? [];
    return users;
  },
  compositeRelations: async () => {
    const users = (await rowsOf(pg.compositeRelations[0], [100])).map((r) => new TenantUser(r));
    const posts = (await rowsOf(pg.compositeRelations[1], [users.map((u) => u.tenant_id), users.map((u) => u.user_id)])).map((r) => new TenantPost(r));
    const comments = groupByTwo((await rowsOf(pg.compositeRelations[2], [posts.map((p) => p.tenant_id), posts.map((p) => p.post_id)])).map((r) => new TenantComment(r)), (c) => c.tenant_id, (c) => c.post_id);
    for (const p of posts) p.comments = comments.get(p.tenant_id)?.get(p.post_id) ?? [];
    const nested = groupByTwo(posts, (p) => p.tenant_id, (p) => p.user_id);
    for (const u of users) u.posts = nested.get(u.tenant_id)?.get(u.user_id) ?? [];
    return users;
  },
  create: () => inTransaction(pg.create[0], [created.email, created.name]),
  nestedCreate: async () => {
    const [user, post] = texts('nestedCreate');
    const conn = await mysqlPool.getConnection();
    try {
      await conn.query('BEGIN');
      const [{ insertId }] = (await conn.query(user, [created.email, created.name])) as unknown as [{ insertId: number }];
      const id = BigInt(insertId);
      await conn.query(post, [id, created.title]);
      await conn.query('COMMIT');
      return { key: ['id'], values: [[id]] };
    } catch (e) {
      await conn.query('ROLLBACK');
      throw e;
    } finally {
      conn.release();
    }
  },
  createMany: () => inTransaction(pg.createMany[0], [newUsers.map((u) => u.email), newUsers.map((u) => u.name)]),
};
