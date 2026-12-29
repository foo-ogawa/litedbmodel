import { placeholder, relations, eq, like, desc, asc, inArray, sql, type SQL } from 'drizzle-orm';
import * as P from 'drizzle-orm/pg-core';
import * as M from 'drizzle-orm/mysql-core';
import * as L from 'drizzle-orm/sqlite-core';
import { drizzle as pgDrizzle } from 'drizzle-orm/node-postgres';
import { drizzle as myDrizzle } from 'drizzle-orm/mysql2';
import { drizzle as liteDrizzle } from 'drizzle-orm/better-sqlite3';
import pg from 'pg';
import mysql from 'mysql2/promise';
import Database from 'better-sqlite3';
import { MYSQL, PG, POOL, SQLITE, type Dialect, type Library } from './library.js';

// @implements BENCH-3
function schema(d: Dialect): any {
  let users: any, posts: any, comments: any, tusers: any, tposts: any, tcomments: any;
  if (d === 'postgres') {
    const { pgTable: t, serial, varchar, text, smallint, integer, timestamp, primaryKey } = P;
    users = t('benchmark_users', { id: serial('id').primaryKey(), email: varchar('email', { length: 255 }).notNull().unique(), name: varchar('name', { length: 255 }) });
    posts = t('benchmark_posts', { id: serial('id').primaryKey(), title: varchar('title', { length: 255 }).notNull(), content: text('content'), published: smallint('published').default(0), author_id: integer('author_id'), created_at: timestamp('created_at').defaultNow() });
    comments = t('benchmark_comments', { id: serial('id').primaryKey(), body: text('body').notNull(), post_id: integer('post_id') });
    tusers = t('benchmark_tenant_users', { tenant_id: integer('tenant_id').notNull(), user_id: integer('user_id').notNull(), name: varchar('name', { length: 255 }) }, (x) => [primaryKey({ columns: [x.tenant_id, x.user_id] })]);
    tposts = t('benchmark_tenant_posts', { tenant_id: integer('tenant_id').notNull(), post_id: integer('post_id').notNull(), user_id: integer('user_id').notNull(), title: varchar('title', { length: 255 }).notNull() }, (x) => [primaryKey({ columns: [x.tenant_id, x.post_id] })]);
    tcomments = t('benchmark_tenant_comments', { tenant_id: integer('tenant_id').notNull(), comment_id: integer('comment_id').notNull(), post_id: integer('post_id').notNull(), body: text('body').notNull() }, (x) => [primaryKey({ columns: [x.tenant_id, x.comment_id] })]);
  } else if (d === 'mysql') {
    const { mysqlTable: t, int, varchar, text, tinyint, timestamp, primaryKey } = M;
    users = t('benchmark_users', { id: int('id').autoincrement().primaryKey(), email: varchar('email', { length: 255 }).notNull().unique(), name: varchar('name', { length: 255 }) });
    posts = t('benchmark_posts', { id: int('id').autoincrement().primaryKey(), title: varchar('title', { length: 255 }).notNull(), content: text('content'), published: tinyint('published').default(0), author_id: int('author_id'), created_at: timestamp('created_at').defaultNow() });
    comments = t('benchmark_comments', { id: int('id').autoincrement().primaryKey(), body: text('body').notNull(), post_id: int('post_id') });
    tusers = t('benchmark_tenant_users', { tenant_id: int('tenant_id').notNull(), user_id: int('user_id').notNull(), name: varchar('name', { length: 255 }) }, (x) => [primaryKey({ columns: [x.tenant_id, x.user_id] })]);
    tposts = t('benchmark_tenant_posts', { tenant_id: int('tenant_id').notNull(), post_id: int('post_id').notNull(), user_id: int('user_id').notNull(), title: varchar('title', { length: 255 }).notNull() }, (x) => [primaryKey({ columns: [x.tenant_id, x.post_id] })]);
    tcomments = t('benchmark_tenant_comments', { tenant_id: int('tenant_id').notNull(), comment_id: int('comment_id').notNull(), post_id: int('post_id').notNull(), body: text('body').notNull() }, (x) => [primaryKey({ columns: [x.tenant_id, x.comment_id] })]);
  } else {
    const { sqliteTable: t, integer, text, primaryKey } = L;
    users = t('benchmark_users', { id: integer('id').primaryKey({ autoIncrement: true }), email: text('email').notNull().unique(), name: text('name') });
    posts = t('benchmark_posts', { id: integer('id').primaryKey({ autoIncrement: true }), title: text('title').notNull(), content: text('content'), published: integer('published').default(0), author_id: integer('author_id'), created_at: text('created_at').default(sql`(datetime('now'))`) });
    comments = t('benchmark_comments', { id: integer('id').primaryKey({ autoIncrement: true }), body: text('body').notNull(), post_id: integer('post_id') });
    tusers = t('benchmark_tenant_users', { tenant_id: integer('tenant_id').notNull(), user_id: integer('user_id').notNull(), name: text('name') }, (x) => [primaryKey({ columns: [x.tenant_id, x.user_id] })]);
    tposts = t('benchmark_tenant_posts', { tenant_id: integer('tenant_id').notNull(), post_id: integer('post_id').notNull(), user_id: integer('user_id').notNull(), title: text('title').notNull() }, (x) => [primaryKey({ columns: [x.tenant_id, x.post_id] })]);
    tcomments = t('benchmark_tenant_comments', { tenant_id: integer('tenant_id').notNull(), comment_id: integer('comment_id').notNull(), post_id: integer('post_id').notNull(), body: text('body').notNull() }, (x) => [primaryKey({ columns: [x.tenant_id, x.comment_id] })]);
  }
  return {
    users, posts, comments, tusers, tposts, tcomments,
    usersR: relations(users, ({ many }) => ({ posts: many(posts) })),
    postsR: relations(posts, ({ one, many }) => ({ author: one(users, { fields: [posts.author_id], references: [users.id] }), comments: many(comments) })),
    commentsR: relations(comments, ({ one }) => ({ post: one(posts, { fields: [comments.post_id], references: [posts.id] }) })),
    tusersR: relations(tusers, ({ many }) => ({ posts: many(tposts) })),
    tpostsR: relations(tposts, ({ one, many }) => ({ user: one(tusers, { fields: [tposts.tenant_id, tposts.user_id], references: [tusers.tenant_id, tusers.user_id] }), comments: many(tcomments) })),
    tcommentsR: relations(tcomments, ({ one }) => ({ post: one(tposts, { fields: [tcomments.tenant_id, tcomments.post_id], references: [tposts.tenant_id, tposts.post_id] }) })),
  };
}
/** `named`: the reads of one table are prepared statements. */
// @implements BENCH-3
export async function open(d: Dialect, pool?: any, named = false): Promise<Library> {
  const s = schema(d), { users: U, posts: Po, tusers: TU } = s;
  const lite = d === 'sqlite' ? new Database(':memory:', SQLITE) : null;
  const conn: any = d === 'postgres' ? (pool ?? new pg.Pool({ ...PG, max: POOL })) : d === 'mysql' ? mysql.createPool({ ...MYSQL, connectionLimit: POOL }) : lite;
  const db: any = d === 'postgres' ? pgDrizzle(conn, { schema: s }) : d === 'mysql' ? myDrizzle(conn, { schema: s, mode: 'default' }) : liteDrizzle(conn, { schema: s });
  const user = { id: U.id, email: U.email, name: U.name };
  const uc = { id: true, email: true, name: true };
  const posts = { orderBy: asc(Po.id) };
  const comments = { columns: { id: true, body: true, post_id: true }, orderBy: asc(s.comments.id) } as const;
  const tenantPosts = { orderBy: asc(s.tposts.post_id), with: { comments: { orderBy: asc(s.tcomments.comment_id) } } } as const;
  const on = (q: any, set: any) => (d === 'mysql' ? q.onDuplicateKeyUpdate({ set }) : q.onConflictDoUpdate({ target: U.email, set }));
  const upsert = async (t: any, i: any): Promise<number> => {
    const q = on(t.insert(U).values({ email: i.email, name: i.name }), { name: i.name });
    if (d !== 'mysql') return (await q.returning({ id: U.id }))[0].id;
    await q;
    return (await t.select({ id: U.id }).from(U).where(eq(U.email, i.email)))[0].id;
  };
  const insert = async (t: any, i: any): Promise<number> => {
    const q = t.insert(U).values({ email: i.email, name: i.name });
    return d === 'mysql' ? (await q.$returningId())[0].id : (await q.returning({ id: U.id }))[0].id;
  };
  /** better-sqlite3 takes only a synchronous function */
  const tx = (a: (t: any) => Promise<unknown>, b: (t: any) => unknown) => (d === 'sqlite' ? db.transaction(b) : db.transaction(a));
  /** A write of one statement, in a transaction */
  const w = (f: (t: any) => any) => tx(async (t) => f(t), (t) => f(t).run());
  const newUser = (t: any, i: any) => t.insert(U).values({ email: i.email, name: i.name });
  const ops: Record<string, (i: any) => unknown> = {
    findAll: () => db.select(user).from(U).orderBy(asc(U.id)).limit(100),
    filterPaginateSort: (i) => db.select().from(Po).where(eq(Po.published, i.published)).orderBy(desc(Po.created_at)).limit(20).offset(10),
    findFirst: (i) => db.select(user).from(U).where(like(U.name, i.name)).orderBy(asc(U.id)).limit(1),
    findUnique: (i) => db.select(user).from(U).where(eq(U.email, i.email)).limit(1),
    nestedFindAll: ({ parents }) => db.query.users.findMany({ columns: uc, orderBy: asc(U.id), limit: parents, with: { posts } }),
    nestedFindFirst: (i) => db.query.users.findMany({ columns: uc, where: like(U.name, i.name), orderBy: asc(U.id), limit: 1, with: { posts } }),
    nestedFindUnique: (i) => db.query.users.findMany({ columns: uc, where: eq(U.email, i.email), limit: 1, with: { posts } }),
    nestedRelations: ({ parents }) => db.query.users.findMany({ columns: uc, orderBy: asc(U.id), limit: parents, with: { posts: { ...posts, with: { comments } } } }),
    compositeRelations: ({ parents }) => db.query.tusers.findMany({ orderBy: asc(TU.user_id), limit: parents, with: { posts: tenantPosts } }),
    create: (i) => w((t) => newUser(t, i)),
    update: (i) => w((t) => t.update(U).set({ name: i.name }).where(eq(U.id, i.id))),
    upsert: (i) => tx((t) => upsert(t, i), (t) => on(newUser(t, i), { name: i.name }).returning({ id: U.id }).get().id),
    createMany: (i) => w((t) => t.insert(U).values(i.rows)),
    upsertMany: (i) => w((t) => on(t.insert(U).values(i.rows), { name: d === 'mysql' ? sql`values(${U.name})` : sql`excluded.name` })),
    updateMany: (i) => {
      const c: SQL[] = [sql`(case`];
      for (const r of i.rows) c.push(sql`when ${U.id} = ${r.id} then ${r.name}`);
      c.push(sql`end)`);
      return w((t) => t.update(U).set({ name: sql.join(c, sql.raw(' ')) }).where(inArray(U.id, i.rows.map((r: any) => r.id))));
    },
    nestedCreate: (i) => tx(async (t) => t.insert(Po).values({ author_id: await insert(t, i), title: i.title }), (t) => t.insert(Po).values({ author_id: newUser(t, i).returning({ id: U.id }).get().id, title: i.title }).run()),
    nestedUpsert: (i) => tx(async (t) => t.insert(Po).values({ author_id: await upsert(t, i), title: i.title }), (t) => t.insert(Po).values({ author_id: on(newUser(t, i), { name: i.name }).returning({ id: U.id }).get().id, title: i.title }).run()),
    nestedUpdate: (i) => tx(async (t) => { await t.update(U).set({ name: i.name }).where(eq(U.id, i.id)); await t.update(Po).set({ title: i.title }).where(eq(Po.author_id, i.id)); },
      (t) => { t.update(U).set({ name: i.name }).where(eq(U.id, i.id)).run(); t.update(Po).set({ title: i.title }).where(eq(Po.author_id, i.id)).run(); }),
    delete: (i) => tx(async (t) => t.delete(U).where(eq(U.id, await insert(t, i))), (t) => t.delete(U).where(eq(U.id, newUser(t, i).returning({ id: U.id }).get().id)).run()),
  };
  if (named) {
    const p = (v: string) => placeholder(v);
    const q: Record<string, any> = {
      findAll: db.select(user).from(U).orderBy(asc(U.id)).limit(100).prepare('d_all'),
      filterPaginateSort: db.select().from(Po).where(eq(Po.published, p('published'))).orderBy(desc(Po.created_at)).limit(20).offset(10).prepare('d_page'),
      findFirst: db.select(user).from(U).where(like(U.name, p('name') as any)).orderBy(asc(U.id)).limit(1).prepare('d_first'),
      findUnique: db.select(user).from(U).where(eq(U.email, p('email'))).limit(1).prepare('d_unique'),
      nestedFindAll: db.query.users.findMany({ columns: uc, orderBy: asc(U.id), limit: p('parents'), with: { posts } }).prepare('d_nested_all'),
      nestedFindFirst: db.query.users.findMany({ columns: uc, where: like(U.name, p('name') as any), orderBy: asc(U.id), limit: 1, with: { posts } }).prepare('d_nested_first'),
      nestedFindUnique: db.query.users.findMany({ columns: uc, where: eq(U.email, p('email')), limit: 1, with: { posts } }).prepare('d_nested_unique'),
      nestedRelations: db.query.users.findMany({ columns: uc, orderBy: asc(U.id), limit: p('parents'), with: { posts: { ...posts, with: { comments } } } }).prepare('d_nested_relations'),
      compositeRelations: db.query.tusers.findMany({ orderBy: asc(TU.user_id), limit: p('parents'), with: { posts: tenantPosts } }).prepare('d_composite'),
    };
    for (const [op, s] of Object.entries(q)) ops[op] = (i) => s.execute(i);
  }
  return { run: (op, i) => ops[op](i), seed: lite ? (q) => q.forEach((x) => lite.exec(x)) : undefined, close: () => (lite ? lite.close() : conn.end()) };
}
