/**
 * END-TO-END: the methods an application writes over its models reach a real database as generated code.
 *
 *   `test/scp/emit-models.ts` (models, and `@behavior` methods over them)
 *     → `lowerBehaviors` → `bc generate --lang typescript-native`
 *     → `bindJsonAsync(leafHandlersAsync(ctx))` (the ONLY hand-wiring: the harness calling the method)
 *     → LIVE PostgreSQL
 *
 * The assertions are CONTENT-level, not counts: the #150 defect (a relation returning children with no
 * fields) passed every count-only check, so every relation assertion here compares the child OBJECTS.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { PooledAsyncContext } from '../../src/scp/exec-context';
import { pgConnectionPool } from '../../src/scp/makesql/pool-executor';
import { leafHandlersAsync } from '../../src/scp/leaves';
import { transaction, LimitExceededError } from '../../src/scp';
import { generatedModule } from '../helpers/generated-module';

const PG = {
  host: process.env.TEST_DB_HOST || 'localhost',
  port: parseInt(process.env.TEST_DB_PORT || '5433', 10),
  database: process.env.TEST_DB_NAME || 'testdb',
  user: process.env.TEST_DB_USER || 'testuser',
  password: process.env.TEST_DB_PASSWORD || 'testpass',
};

const BLOG = { source: resolve(__dirname, '../scp/emit-models.ts'), behavior: 'Blog', dialect: 'postgres' } as const;

/** What the generated methods give. */
interface CommentRow { id: bigint; post_id: bigint | null; body: string | null }
interface PostNode { id: bigint; author_id: bigint | null; title: string | null; comments: CommentRow[] }
interface UserGraph { id: bigint; name: string | null; posts: PostNode[] }
interface UserRow { id: bigint; name: string | null }
interface PostRow { id: bigint; author_id: bigint | null; title: string | null }
interface ViewRow { id: bigint | null; title: string | null }
interface TenantPostRow { tenant_id: bigint; user_id: bigint; title: string | null }
interface TenantUserGraph { tenant_id: bigint; user_id: bigint; name: string | null; posts: TenantPostRow[] }

/** The generated methods of `Blog`. */
interface Blog {
  usersWithPosts(): Promise<UserGraph[]>;
  usersByIds(i: { ids: number[] }): Promise<UserRow[]>;
  feed(i: { authorId: number; title?: string | null; minId?: number | null }): Promise<PostRow[]>;
  authorsWithAnyPost(): Promise<UserRow[]>;
  usersWhoWrote(i: { title: string }): Promise<UserRow[]>;
  postsOfAuthorView(i: { author: number }): Promise<ViewRow[]>;
  pagedPosts(i: { limit: number; offset: number }): Promise<ViewRow[]>;
  lockedPosts(i: { authorId: number }): Promise<ViewRow[]>;
  createUser(i: { name: string }): Promise<{ key: string[]; values: bigint[][] }>;
  renameUser(i: { name: string; id: number }): Promise<null>;
  removeUser(i: { id: number }): Promise<null>;
  createComments(i: { rows: { post_id: number; body: string }[] }): Promise<null>;
  retitlePosts(i: { rows: { id: number; title: string }[] }): Promise<null>;
  removeComments(i: { ids: number[] }): Promise<null>;
  tenantPostsByKeys(i: { keys: { tenant_id: number; user_id: number }[] }): Promise<TenantPostRow[]>;
  tenantUsersWithPosts(): Promise<TenantUserGraph[]>;
}

let pool: Pool;
let blog: Blog;
let inTransaction: <R>(fn: () => Promise<R>) => Promise<R>;
let emittedSource: string;

// @verifies REL-1-01, SQL-2, GEN-15, GEN-10-01
describe('#152 end-to-end — the method → bc generate → live PostgreSQL', () => {
  beforeAll(async () => {
    const generated = await generatedModule<Blog>(BLOG);
    emittedSource = generated.source;

    pool = new Pool(PG);
    await pool.query('DROP TABLE IF EXISTS e2e_comments; DROP TABLE IF EXISTS e2e_posts; DROP TABLE IF EXISTS e2e_users');
    await pool.query('CREATE TABLE e2e_users (id SERIAL PRIMARY KEY, name TEXT)');
    await pool.query('CREATE TABLE e2e_posts (id INT PRIMARY KEY, author_id INT, title TEXT)');
    await pool.query('CREATE TABLE e2e_comments (id SERIAL PRIMARY KEY, post_id INT, body TEXT)');
    await pool.query("INSERT INTO e2e_users VALUES (1,'Ada'),(2,'Bob'),(3,'Cy')");
    // The seed uses explicit ids, so advance the SERIAL sequence past them (the write test inserts).
    await pool.query("SELECT setval(pg_get_serial_sequence('e2e_users','id'), 100)");
    await pool.query("SELECT setval(pg_get_serial_sequence('e2e_comments','id'), 1000)");
    await pool.query("INSERT INTO e2e_posts VALUES (10,1,'a1'),(11,1,'a2'),(12,2,'b1')");
    await pool.query("INSERT INTO e2e_comments VALUES (100,10,'c1'),(101,10,'c2'),(102,12,'c3')");
    // #133 / #159 composite-key fixture: two tenants share the user ids, so a per-column IN (or a
    // single-key bind) would over-match across tenants. (1,101) owns TWO posts and (2,102) owns none,
    // so the relation batch has to group by the WHOLE key tuple to be right.
    await pool.query('DROP TABLE IF EXISTS e2e_tenant_posts; DROP TABLE IF EXISTS e2e_tenant_users');
    await pool.query('CREATE TABLE e2e_tenant_posts (tenant_id INT, user_id INT, title TEXT, PRIMARY KEY (tenant_id, user_id, title))');
    await pool.query("INSERT INTO e2e_tenant_posts VALUES (1,100,'t1u100'),(1,101,'t1u101'),(1,101,'t1u101b'),(2,100,'t2u100'),(2,101,'t2u101')");
    await pool.query('CREATE TABLE e2e_tenant_users (tenant_id INT, user_id INT, name TEXT, PRIMARY KEY (tenant_id, user_id))');
    await pool.query("INSERT INTO e2e_tenant_users VALUES (1,100,'Ada'),(1,101,'Alan'),(2,100,'Bob'),(2,102,'Cy')");

    const execAsync = new PooledAsyncContext(pgConnectionPool(pool as never));
    blog = generated.module.bindJsonAsync(leafHandlersAsync({ execAsync, dialect: 'postgres' }));
    inTransaction = (fn) => transaction(execAsync, fn, {}, 'postgres');
  }, 120_000);

  afterAll(async () => {
    if (pool !== undefined) {
      await pool.query('DROP TABLE IF EXISTS e2e_tenant_users; DROP TABLE IF EXISTS e2e_tenant_posts; DROP TABLE IF EXISTS e2e_comments; DROP TABLE IF EXISTS e2e_posts; DROP TABLE IF EXISTS e2e_users');
      await pool.end();
    }
  });

  it('a two-level relation graph returns nested children WITH THEIR FIELDS (#150, content-level)', async () => {
    const rows = await blog.usersWithPosts();
    expect(rows).toEqual([
      {
        id: 1n,
        name: 'Ada',
        posts: [
          { id: 10n, author_id: 1n, title: 'a1', comments: [
            { id: 100n, post_id: 10n, body: 'c1' },
            { id: 101n, post_id: 10n, body: 'c2' },
          ] },
          { id: 11n, author_id: 1n, title: 'a2', comments: [] },
        ],
      },
      {
        id: 2n,
        name: 'Bob',
        posts: [
          { id: 12n, author_id: 2n, title: 'b1', comments: [{ id: 102n, post_id: 12n, body: 'c3' }] },
        ],
      },
      { id: 3n, name: 'Cy', posts: [] },
    ]);
    // Fail loudly on the exact #150 symptom — a nested child object with no keys.
    for (const u of rows) for (const p of u.posts) {
      expect(Object.keys(p).sort()).toEqual(['author_id', 'comments', 'id', 'title']);
      for (const c of p.comments) expect(Object.keys(c).sort()).toEqual(['body', 'id', 'post_id']);
    }
  });

  it('#46 — the PG `= ANY(?)` IN-list binds a whole key set as ONE param (and an EMPTY one is legal)', async () => {
    expect(await blog.usersByIds({ ids: [1, 3] })).toEqual([{ id: 1n, name: 'Ada' }, { id: 3n, name: 'Cy' }]);
    expect(await blog.usersByIds({ ids: [] })).toEqual([]);
  });

  it('SKIP — the leaf assembles the surviving fragments per call (one static base statement)', async () => {
    expect(await blog.feed({ authorId: 1 })).toEqual([
      { id: 10n, author_id: 1n, title: 'a1' },
      { id: 11n, author_id: 1n, title: 'a2' },
    ]);
    expect(await blog.feed({ authorId: 1, title: 'a2' })).toEqual([{ id: 11n, author_id: 1n, title: 'a2' }]);
    expect(await blog.feed({ authorId: 1, minId: 11 })).toEqual([{ id: 11n, author_id: 1n, title: 'a2' }]);
    expect(await blog.feed({ authorId: 1, title: 'a%', minId: 11 })).toEqual([{ id: 11n, author_id: 1n, title: 'a2' }]);
  });

  it('#97 — a correlated EXISTS and a typed IN-subquery both execute', async () => {
    expect(await blog.authorsWithAnyPost()).toEqual([{ id: 1n, name: 'Ada' }, { id: 2n, name: 'Bob' }]);
    expect(await blog.usersWhoWrote({ title: 'b1' })).toEqual([{ id: 2n, name: 'Bob' }]);
  });

  it('#98 — a QUERY view reads through the derived CTE (its own param bound first)', async () => {
    expect(await blog.postsOfAuthorView({ author: 1 })).toEqual([{ id: 10n, title: 'a1' }, { id: 11n, title: 'a2' }]);
  });

  it('#161 — a PAGED read binds its page position: ONE statement, a different window per call', async () => {
    // Three calls, three windows, over the SAME emitted statement — the counts cannot have been baked.
    expect(await blog.pagedPosts({ limit: 2, offset: 0 })).toEqual([{ id: 10n, title: 'a1' }, { id: 11n, title: 'a2' }]);
    expect(await blog.pagedPosts({ limit: 2, offset: 1 })).toEqual([{ id: 11n, title: 'a2' }, { id: 12n, title: 'b1' }]);
    expect(await blog.pagedPosts({ limit: 1, offset: 2 })).toEqual([{ id: 12n, title: 'b1' }]);
    // The emitted text carries `?` (the `?`→`$N` render is the transport's, after final assembly) and
    // NO literal count — PostgreSQL would have rejected an unrendered `?` outright.
    expect(emittedSource).toContain('SELECT id, title FROM e2e_posts ORDER BY id ASC LIMIT ? OFFSET ?", [Db.pageCount("LIMIT", limit), Db.pageCount("OFFSET", offset)]');
  });

  it('#132 — a declared SHARE lock: ` FOR SHARE` is baked in and the locking read runs on live PG', async () => {
    // The generated method carries the row-lock tail and PostgreSQL EXECUTES it (a parse error would
    // fail here) — the rows are the ones the unlocked twin returns, the lock being orthogonal.
    expect(await blog.lockedPosts({ authorId: 1 })).toEqual([{ id: 10n, title: 'a1' }, { id: 11n, title: 'a2' }]);
    expect(emittedSource).toContain('SELECT id, title FROM e2e_posts WHERE author_id = ? ORDER BY id ASC FOR SHARE"');
  });

  it('writes: INSERT…RETURNING, UPDATE, DELETE and a batch INSERT all execute', async () => {
    const created = await inTransaction(() => blog.createUser({ name: 'Dee' }));
    expect(created).toEqual({ key: ['id'], values: [[expect.any(BigInt)]] });
    await inTransaction(() => blog.renameUser({ id: 3, name: 'Cyrus' }));
    expect((await pool.query('SELECT name FROM e2e_users WHERE id = 3')).rows).toEqual([{ name: 'Cyrus' }]);

    await inTransaction(() => blog.createComments({ rows: [{ post_id: 11, body: 'c4' }, { post_id: 11, body: 'c5' }] }));
    const added = (await pool.query('SELECT body FROM e2e_comments WHERE post_id = 11 ORDER BY body')).rows;
    expect(added).toEqual([{ body: 'c4' }, { body: 'c5' }]);

    const ids = (await pool.query('SELECT id FROM e2e_comments WHERE post_id = 11')).rows.map((r: { id: number }) => r.id);
    await inTransaction(() => blog.removeComments({ ids }));
    expect((await pool.query('SELECT count(*)::int AS n FROM e2e_comments WHERE post_id = 11')).rows[0].n).toBe(0);

    const [[dee]] = created.values;
    await inTransaction(() => blog.removeUser({ id: Number(dee) }));
    expect((await pool.query('SELECT count(*)::int AS n FROM e2e_users WHERE id = $1', [dee])).rows[0].n).toBe(0);

    await inTransaction(() => blog.retitlePosts({ rows: [{ id: 10, title: 'A1' }, { id: 12, title: 'B1' }] }));
    expect((await pool.query('SELECT title FROM e2e_posts ORDER BY id')).rows).toEqual([{ title: 'A1' }, { title: 'a2' }, { title: 'B1' }]);
  });

  it('#133 — a composite tuple-IN binds ONE ARRAY PER KEY COLUMN and matches by the WHOLE tuple', async () => {
    // Two tenants share both user ids, so a pair of independent per-column IN-lists would return all
    // four rows. The UNNEST form zips the arrays into TUPLES, so only the two requested pairs match —
    // with a CONSTANT two params, whatever the tuple count (v1 bound 2×N).
    expect(await blog.tenantPostsByKeys({ keys: [{ tenant_id: 1, user_id: 100 }, { tenant_id: 2, user_id: 101 }] })).toEqual([
      { tenant_id: 1n, user_id: 100n, title: 't1u100' },
      { tenant_id: 2n, user_id: 101n, title: 't2u101' },
    ]);
    expect(await blog.tenantPostsByKeys({ keys: [] })).toEqual([]);
  });

  it('#159 — a COMPOSITE-key relation batch nests the right children WITH THEIR FIELDS on live PG', async () => {
    const rows = await blog.tenantUsersWithPosts();
    // CONTENT, not counts: every nested child object is compared field by field. Tenant 1 and tenant 2
    // share user_id 100/101, so any key bind that is not the whole (tenant_id, user_id) tuple
    // cross-hydrates — 't2u100' would appear under (1,100) and vice versa.
    expect(rows).toEqual([
      { tenant_id: 1n, user_id: 100n, name: 'Ada', posts: [{ tenant_id: 1n, user_id: 100n, title: 't1u100' }] },
      {
        tenant_id: 1n,
        user_id: 101n,
        name: 'Alan',
        posts: [
          { tenant_id: 1n, user_id: 101n, title: 't1u101' },
          { tenant_id: 1n, user_id: 101n, title: 't1u101b' },
        ],
      },
      { tenant_id: 2n, user_id: 100n, name: 'Bob', posts: [{ tenant_id: 2n, user_id: 100n, title: 't2u100' }] },
      { tenant_id: 2n, user_id: 102n, name: 'Cy', posts: [] },
    ]);
    // Fail loudly on the #150 symptom — a nested child object with no keys.
    for (const u of rows) for (const p of u.posts) expect(Object.keys(p).sort()).toEqual(['tenant_id', 'title', 'user_id']);
  });

  it('#159 — the composite relation graph stays N+1-free: ONE parent read + ONE batched child fetch', () => {
    // The emitted method IS the query plan: two `query` calls for the whole graph (the parents,
    // then the ONE batched child fetch keyed by the distinct key tuples), never one fetch per parent.
    const method = emittedSource.slice(emittedSource.indexOf('@behavior static tenantUsersWithPosts('));
    const body = method.slice(0, method.indexOf('\n  }'));
    expect(body.match(/Db\.query</g) ?? []).toHaveLength(2);
    expect(body.match(/Db\.distinct</g) ?? []).toHaveLength(1);
    expect(body.match(/Db\.attach</g) ?? []).toHaveLength(1);
  });

  it('findHardLimit: a read of more rows fails, one of as many does not', async () => {
    const capped = (await generatedModule<Blog>({ ...BLOG, findHardLimit: 2 })).module.bindJsonAsync(leafHandlersAsync({ execAsync: new PooledAsyncContext(pgConnectionPool(pool as never)), dialect: 'postgres' }));
    const e = await capped.usersByIds({ ids: [1, 2, 3] }).then(() => undefined, (x: Error) => x.cause as LimitExceededError);
    expect(e).toBeInstanceOf(LimitExceededError);
    expect([e!.limit, e!.count, e!.context, e!.model, e!.relation]).toEqual([2, 3, 'find', e!.modelName, undefined]);
    expect(e!.actualCount).toBe(3);
    expect(await capped.usersByIds({ ids: [1, 2] })).toHaveLength(2);
    // A read with a limit of its own is outside the cap
    expect(await capped.pagedPosts({ limit: 3, offset: 0 })).toHaveLength(3);
  }, 60_000);
});
