import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import type { PrismaClient } from './generated/postgresql/client.js';
import { MYSQL, note, PG, POOL, sent, type Dialect, type Library } from './library.js';

/** A name for each statement: the setting of the adapter that keeps them prepared. */
// @implements BENCH-3
const names = new Map<string, string>();
// @implements BENCH-3
const nameOf = (sql: string): string => { let n = names.get(sql); if (n === undefined) names.set(sql, (n = `p${names.size}`)); return n; };
/** `named`: its statements stay prepared. */
// @implements BENCH-3
export async function open(d: Dialect, pool?: any, named = false): Promise<Library> {
  // The clients of the three databases have the same methods for the same models.
  const provider: string = d === 'postgres' ? 'postgresql' : d;
  const { PrismaClient: Client } = await import(`./generated/${provider}/client.js`);
  const prisma: PrismaClient = new Client({
    log: sent === undefined ? [] : [{ emit: 'event', level: 'query' }],
    adapter: d === 'postgres' ? new PrismaPg(pool ?? { ...PG, max: POOL }, named ? { statementNameGenerator: (query) => nameOf(query.sql) } : undefined)
      : d === 'mysql' ? new PrismaMariaDb({ ...MYSQL, connectionLimit: POOL, allowPublicKeyRetrieval: true })
      : new PrismaBetterSqlite3({ url: ':memory:' }),
  });
  if (sent !== undefined) prisma.$on('query' as never, (event: { query: string }) => note(event.query));
  // On SQLite, 1,000 keys and an order go over the parameters Prisma sends in a statement.
  const by = (k: string): any => (d === 'sqlite' ? {} : { orderBy: { [k]: 'asc' } });
  const posts = { orderBy: { id: 'asc' as const } };
  const ops: Record<string, (i: any) => Promise<unknown>> = {
    findAll: () => prisma.user.findMany({ orderBy: { id: 'asc' }, take: 100 }),
    filterPaginateSort: (i) => prisma.post.findMany({ where: { published: i.published }, orderBy: { created_at: 'desc' }, take: 20, skip: 10 }),
    findFirst: (i) => prisma.user.findFirst({ where: { name: { startsWith: i.name.slice(0, -1) } }, orderBy: { id: 'asc' } }).then((r) => [r]),
    findUnique: (i) => prisma.user.findUnique({ where: { email: i.email } }).then((r) => [r]),
    nestedFindAll: ({ parents }) => prisma.user.findMany({ orderBy: { id: 'asc' }, take: parents, include: { posts } }),
    nestedFindFirst: (i) => prisma.user.findFirst({ where: { name: { startsWith: i.name.slice(0, -1) } }, orderBy: { id: 'asc' }, include: { posts } }).then((r) => [r]),
    nestedFindUnique: (i) => prisma.user.findUnique({ where: { email: i.email }, include: { posts } }).then((r) => [r]),
    nestedRelations: ({ parents }) => prisma.user.findMany({ orderBy: { id: 'asc' }, take: parents, include: { posts: { ...posts, include: { comments: d === 'sqlite' ? true : by('id') } } } }),
    compositeRelations: ({ parents }) => prisma.tenantUser.findMany({ orderBy: { user_id: 'asc' }, take: parents, include: { posts: { orderBy: { post_id: 'asc' }, include: { comments: d === 'sqlite' ? true : { orderBy: { comment_id: 'asc' as const } } } } } }),
    create: (i) => prisma.$transaction((t) => t.user.createMany({ data: { email: i.email, name: i.name } })),
    update: (i) => prisma.$transaction((t) => t.user.updateMany({ where: { id: i.id }, data: { name: i.name } })),
    upsert: (i) => prisma.$transaction((t) => t.user.upsert({ where: { email: i.email }, update: { name: i.name }, create: { email: i.email, name: i.name }, select: { id: true } })),
    createMany: (i) => prisma.$transaction((t) => t.user.createMany({ data: i.rows })),
    upsertMany: (i) => prisma.$transaction(i.rows.map((r: any) => prisma.user.upsert({ where: { email: r.email }, update: { name: r.name }, create: r, select: { id: true } }))),
    updateMany: (i) => prisma.$transaction(i.rows.map((r: any) => prisma.user.updateMany({ where: { id: r.id }, data: { name: r.name } }))),
    nestedCreate: (i) => prisma.user.create({ data: { email: i.email, name: i.name, posts: { create: { title: i.title } } }, select: { id: true } }),
    nestedUpsert: (i) => prisma.user.upsert({ where: { email: i.email }, update: { name: i.name, posts: { create: { title: i.title } } }, create: { email: i.email, name: i.name, posts: { create: { title: i.title } } }, select: { id: true } }),
    nestedUpdate: (i) => prisma.user.update({ where: { id: i.id }, data: { name: i.name, posts: { updateMany: { where: {}, data: { title: i.title } } } }, select: { id: true } }),
    delete: (i) => prisma.$transaction(async (t) => { const u = await t.user.create({ data: { email: i.email, name: i.name }, select: { id: true } }); return t.user.deleteMany({ where: { id: u.id } }); }),
  };
  return { run: (op, i) => ops[op](i), seed: d === 'sqlite' ? async (q) => { for (const x of q) await prisma.$executeRawUnsafe(x); } : undefined, close: () => prisma.$disconnect() };
}
