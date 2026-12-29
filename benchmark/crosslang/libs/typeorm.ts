// @implements BENCH-3
import 'reflect-metadata';
import { DataSource, Entity, PrimaryGeneratedColumn, PrimaryColumn, Column, ManyToOne, OneToMany, JoinColumn, Like, type EntityManager } from 'typeorm';
import { MYSQL, PG, POOL, SQLITE, type Dialect, type Library } from './library.js';

// @implements BENCH-3
const D = (process.argv[3] ?? 'postgres') as Dialect;
// @implements BENCH-3
const str = D === 'sqlite' ? 'text' : 'varchar';
// @implements BENCH-3
@Entity('benchmark_users')
class User {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: str as any, unique: true }) email!: string;
  @Column({ type: str as any, nullable: true }) name!: string | null;
  @OneToMany(() => Post, (p) => p.author) posts!: any[];
}
// @implements BENCH-3
@Entity('benchmark_posts')
class Post {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: str as any }) title!: string;
  @Column({ type: 'text', nullable: true }) content!: string | null;
  @Column({ type: (D === 'postgres' ? 'smallint' : D === 'mysql' ? 'tinyint' : 'integer') as any, default: 0 }) published!: number;
  @Column({ type: 'int', nullable: true }) author_id!: number;
  @Column({ type: (D === 'sqlite' ? 'text' : 'timestamp') as any, default: () => 'CURRENT_TIMESTAMP' }) created_at!: any;
  @ManyToOne(() => User, (u) => u.posts) @JoinColumn({ name: 'author_id' }) author!: any;
  @OneToMany(() => Comment, (c) => c.post) comments!: any[];
}
// @implements BENCH-3
@Entity('benchmark_comments')
class Comment {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: 'text' }) body!: string;
  @Column({ type: 'int', nullable: true }) post_id!: number;
  @ManyToOne(() => Post, (p) => p.comments) @JoinColumn({ name: 'post_id' }) post!: any;
}
// @implements BENCH-3
@Entity('benchmark_tenant_users')
class TUser {
  @PrimaryColumn({ type: 'int' }) tenant_id!: number;
  @PrimaryColumn({ type: 'int' }) user_id!: number;
  @Column({ type: str as any, nullable: true }) name!: string | null;
  @OneToMany(() => TPost, (p) => p.user) posts!: any[];
}
// @implements BENCH-3
@Entity('benchmark_tenant_posts')
class TPost {
  @PrimaryColumn({ type: 'int' }) tenant_id!: number;
  @PrimaryColumn({ type: 'int' }) post_id!: number;
  @Column({ type: 'int' }) user_id!: number;
  @Column({ type: str as any }) title!: string;
  @ManyToOne(() => TUser, (u) => u.posts) @JoinColumn([{ name: 'tenant_id', referencedColumnName: 'tenant_id' }, { name: 'user_id', referencedColumnName: 'user_id' }]) user!: any;
  @OneToMany(() => TComment, (c) => c.post) comments!: any[];
}
// @implements BENCH-3
@Entity('benchmark_tenant_comments')
class TComment {
  @PrimaryColumn({ type: 'int' }) tenant_id!: number;
  @PrimaryColumn({ type: 'int' }) comment_id!: number;
  @Column({ type: 'int' }) post_id!: number;
  @Column({ type: 'text' }) body!: string;
  @ManyToOne(() => TPost, (p) => p.comments) @JoinColumn([{ name: 'tenant_id', referencedColumnName: 'tenant_id' }, { name: 'post_id', referencedColumnName: 'post_id' }]) post!: any;
}
/** `how`: `relationLoadStrategy`. */
// @implements BENCH-3
export async function open(d: Dialect, how: 'join' | 'query' = 'join', driver?: any): Promise<Library> {
  let lite: any;
  const common = { entities: [User, Post, Comment, TUser, TPost, TComment], synchronize: false, logging: false as const, relationLoadStrategy: how };
  const ds = new DataSource((d === 'postgres' ? { type: 'postgres', ...PG, username: PG.user, extra: { max: POOL }, ...(driver ? { driver } : {}), ...common }
    : d === 'mysql' ? { type: 'mysql', ...MYSQL, username: MYSQL.user, poolSize: POOL, ...common }
    : { type: 'better-sqlite3', database: ':memory:', ...SQLITE, prepareDatabase: (x: any) => { lite = x; }, ...common }) as any);
  await ds.initialize();
  const users = ds.getRepository(User), postsR = ds.getRepository(Post), tusers = ds.getRepository(TUser);
  const nest = { relations: { posts: true } };
  const insert = async (m: EntityManager, i: any): Promise<number> => (await m.insert(User, { email: i.email, name: i.name })).identifiers[0].id;
  const upsert = async (m: EntityManager, i: any): Promise<number> => {
    const r = await m.upsert(User, { email: i.email, name: i.name }, ['email']);
    return d === 'postgres' ? r.identifiers[0].id : (await m.findOneOrFail(User, { select: { id: true }, where: { email: i.email } })).id;
  };
  /** An INSERT that gives nothing back (`insert()` reads the generated values) */
  const add = (m: EntityManager, rows: any) => m.createQueryBuilder().insert().into(User).values(rows).updateEntity(false);
  const addPost = (m: EntityManager, author_id: number, title: string) => m.createQueryBuilder().insert().into(Post).values({ author_id, title }).updateEntity(false).execute();
  const ops: Record<string, (i: any) => Promise<unknown>> = {
    findAll: () => users.find({ order: { id: 'ASC' }, take: 100 }),
    filterPaginateSort: (i) => postsR.find({ where: { published: i.published }, order: { created_at: 'DESC' }, take: 20, skip: 10 }),
    findFirst: (i) => users.find({ where: { name: Like(i.name) }, order: { id: 'ASC' }, take: 1 }),
    findUnique: (i) => users.find({ where: { email: i.email }, take: 1 }),
    nestedFindAll: ({ parents }) => users.find({ ...nest, order: { id: 'ASC' }, take: parents }),
    nestedFindFirst: (i) => users.find({ ...nest, where: { name: Like(i.name) }, order: { id: 'ASC' }, take: 1 }),
    nestedFindUnique: (i) => users.find({ ...nest, where: { email: i.email }, take: 1 }),
    nestedRelations: ({ parents }) => users.find({ relations: { posts: { comments: true } }, order: { id: 'ASC' }, take: parents }),
    compositeRelations: ({ parents }) => tusers.find({ relations: { posts: { comments: true } }, order: { user_id: 'ASC' }, take: parents }),
    create: (i) => ds.transaction((m) => add(m, { email: i.email, name: i.name }).execute()),
    update: (i) => ds.transaction((m) => m.update(User, i.id, { name: i.name })),
    upsert: (i) => ds.transaction((m) => upsert(m, i)),
    createMany: (i) => ds.transaction((m) => add(m, i.rows).execute()),
    upsertMany: (i) => ds.transaction((m) => add(m, i.rows).orUpdate(['name'], ['email']).execute()),
    updateMany: (i) => ds.transaction(async (m) => { for (const r of i.rows) await m.update(User, r.id, { name: r.name }); }),
    nestedCreate: (i) => ds.transaction(async (m) => addPost(m, await insert(m, i), i.title)),
    nestedUpsert: (i) => ds.transaction(async (m) => addPost(m, await upsert(m, i), i.title)),
    nestedUpdate: (i) => ds.transaction(async (m) => { await m.update(User, i.id, { name: i.name }); await m.update(Post, { author_id: i.id }, { title: i.title }); }),
    delete: (i) => ds.transaction(async (m) => m.delete(User, await insert(m, i))),
  };
  return { run: (op, i) => ops[op](i), seed: d === 'sqlite' ? (q) => q.forEach((x) => lite.exec(x)) : undefined, close: () => ds.destroy() };
}
