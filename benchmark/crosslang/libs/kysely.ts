import { sql, Kysely, PostgresDialect, MysqlDialect, SqliteDialect, ParseJSONResultsPlugin, type Generated } from 'kysely';
import { jsonArrayFrom as pgJson } from 'kysely/helpers/postgres';
import { jsonArrayFrom as myJson } from 'kysely/helpers/mysql';
import { jsonArrayFrom as liteJson } from 'kysely/helpers/sqlite';
import pg from 'pg';
import { createPool } from 'mysql2';
import Database from 'better-sqlite3';
import { MYSQL, PG, POOL, SQLITE, type Dialect, type Library } from './library.js';

// @implements BENCH-3
interface DB {
  benchmark_users: { id: Generated<number>; email: string; name: string | null };
  benchmark_posts: { id: Generated<number>; title: string; content: string | null; published: Generated<number>; author_id: number; created_at: Generated<Date> };
  benchmark_comments: { id: Generated<number>; body: string; post_id: number };
  benchmark_tenant_users: { tenant_id: number; user_id: number; name: string | null };
  benchmark_tenant_posts: { tenant_id: number; post_id: number; user_id: number; title: string };
  benchmark_tenant_comments: { tenant_id: number; comment_id: number; post_id: number; body: string };
}
/** Relations with `jsonArrayFrom`, as its guide has them: one statement. */
// @implements BENCH-3
export async function open(d: Dialect, pool?: any): Promise<Library> {
  const lite = d === 'sqlite' ? new Database(':memory:', SQLITE) : null;
  const db = new Kysely<DB>({
    dialect: d === 'postgres' ? new PostgresDialect({ pool: pool ?? new pg.Pool({ ...PG, max: POOL }) })
      : d === 'mysql' ? new MysqlDialect({ pool: createPool({ ...MYSQL, connectionLimit: POOL }) }) : new SqliteDialect({ database: lite! }),
  });
  const arr: typeof pgJson = (d === 'postgres' ? pgJson : d === 'mysql' ? myJson : liteJson) as never;
  const rel = d === 'sqlite' ? db.withPlugin(new ParseJSONResultsPlugin()) : db;
  const users = () => db.selectFrom('benchmark_users').select(['id', 'email', 'name']);
  const usersOf = () => rel.selectFrom('benchmark_users as u').select(['u.id', 'u.email', 'u.name']);
  const postsOf = (eb: any) => arr(eb.selectFrom('benchmark_posts as p').select(['p.id', 'p.title', 'p.content', 'p.published', 'p.author_id', 'p.created_at']).whereRef('p.author_id', '=', 'u.id').orderBy('p.id')).as('posts');
  const upsert = async (t: Kysely<DB>, i: any): Promise<number> => {
    const q = t.insertInto('benchmark_users').values({ email: i.email, name: i.name });
    if (d === 'mysql') {
      await q.onDuplicateKeyUpdate({ name: i.name }).execute();
      return (await t.selectFrom('benchmark_users').select('id').where('email', '=', i.email).executeTakeFirstOrThrow()).id;
    }
    return (await q.onConflict((oc) => oc.column('email').doUpdateSet({ name: i.name })).returning('id').executeTakeFirstOrThrow()).id;
  };
  const insert = async (t: Kysely<DB>, i: any): Promise<number> => {
    const q = t.insertInto('benchmark_users').values({ email: i.email, name: i.name });
    return d === 'mysql' ? Number((await q.executeTakeFirstOrThrow()).insertId) : (await q.returning('id').executeTakeFirstOrThrow()).id;
  };
  const tx = <T>(fn: (t: any) => Promise<T>): Promise<T> => db.transaction().execute(fn);
  const ops: Record<string, (i: any) => Promise<unknown>> = {
    findAll: () => users().orderBy('id').limit(100).execute(),
    filterPaginateSort: (i) => db.selectFrom('benchmark_posts').select(['id', 'title', 'content', 'published', 'author_id', 'created_at']).where('published', '=', i.published).orderBy('created_at', 'desc').limit(20).offset(10).execute(),
    findFirst: (i) => users().where('name', 'like', i.name).orderBy('id').limit(1).execute(),
    findUnique: (i) => users().where('email', '=', i.email).limit(1).execute(),
    nestedFindAll: ({ parents }) => usersOf().select(postsOf).orderBy('u.id').limit(parents).execute(),
    nestedFindFirst: (i) => usersOf().select(postsOf).where('u.name', 'like', i.name).orderBy('u.id').limit(1).execute(),
    nestedFindUnique: (i) => usersOf().select(postsOf).where('u.email', '=', i.email).limit(1).execute(),
    nestedRelations: ({ parents }) => usersOf().select((eb: any) => arr(eb.selectFrom('benchmark_posts as p').select(['p.id', 'p.title', 'p.content', 'p.published', 'p.author_id', 'p.created_at']).select((e2: any) =>
      arr(e2.selectFrom('benchmark_comments as c').select(['c.id', 'c.body', 'c.post_id']).whereRef('c.post_id', '=', 'p.id').orderBy('c.id')).as('comments'),
    ).whereRef('p.author_id', '=', 'u.id').orderBy('p.id')).as('posts')).orderBy('u.id').limit(parents).execute(),
    compositeRelations: ({ parents }) => rel.selectFrom('benchmark_tenant_users as u').select(['u.tenant_id', 'u.user_id', 'u.name']).select((eb: any) =>
      arr(eb.selectFrom('benchmark_tenant_posts as p').select(['p.tenant_id', 'p.post_id', 'p.user_id', 'p.title']).select((e2: any) =>
        arr(e2.selectFrom('benchmark_tenant_comments as c').select(['c.tenant_id', 'c.comment_id', 'c.post_id', 'c.body']).whereRef('c.tenant_id', '=', 'p.tenant_id').whereRef('c.post_id', '=', 'p.post_id').orderBy('c.comment_id')).as('comments'),
      ).whereRef('p.tenant_id', '=', 'u.tenant_id').whereRef('p.user_id', '=', 'u.user_id').orderBy('p.post_id')).as('posts')).orderBy('u.user_id').limit(parents).execute(),
    create: (i) => tx((t) => t.insertInto('benchmark_users').values({ email: i.email, name: i.name }).execute()),
    update: (i) => tx((t) => t.updateTable('benchmark_users').set({ name: i.name }).where('id', '=', i.id).execute()),
    upsert: (i) => tx((t) => upsert(t, i)),
    createMany: (i) => tx((t) => t.insertInto('benchmark_users').values(i.rows).execute()),
    upsertMany: (i) => tx((t) => {
      const q = t.insertInto('benchmark_users').values(i.rows);
      return d === 'mysql' ? q.onDuplicateKeyUpdate((eb: any) => ({ name: eb.fn('values', ['name']) })).execute() : q.onConflict((oc: any) => oc.column('email').doUpdateSet((eb: any) => ({ name: eb.ref('excluded.name') }))).execute();
    }),
    updateMany: (i) => tx((t) => t.updateTable('benchmark_users').set((eb: any) => {
      let c = eb.case();
      for (const r of i.rows) c = c.when('id', '=', r.id).then(r.name);
      return { name: d === 'postgres' ? eb.cast(c.end(), 'text') : c.end() };
    }).where('id', 'in', i.rows.map((r: any) => r.id)).execute()),
    nestedCreate: (i) => db.transaction().execute(async (t) => t.insertInto('benchmark_posts').values({ author_id: await insert(t, i), title: i.title }).execute()),
    nestedUpsert: (i) => db.transaction().execute(async (t) => t.insertInto('benchmark_posts').values({ author_id: await upsert(t, i), title: i.title }).execute()),
    nestedUpdate: (i) => db.transaction().execute(async (t) => {
      await t.updateTable('benchmark_users').set({ name: i.name }).where('id', '=', i.id).execute();
      return t.updateTable('benchmark_posts').set({ title: i.title }).where('author_id', '=', i.id).execute();
    }),
    delete: (i) => db.transaction().execute(async (t) => t.deleteFrom('benchmark_users').where('id', '=', await insert(t, i)).execute()),
  };
  return { run: (op, i) => ops[op](i), seed: lite ? (s) => s.forEach((x) => lite.exec(x)) : undefined, close: () => db.destroy() };
}
