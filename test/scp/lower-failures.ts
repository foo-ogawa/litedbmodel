/** Methods that cannot be generated: each says so with its place and what to write instead. */
import 'reflect-metadata';
import { behavior, type Float } from 'behavior-contracts';
import { column, type ColumnsOf, Conditions, DBModel, dbCast, dbDynamic, dbImmediate, dbIn, dbRaw, dbUuid, hasMany, model, parentRef, SKIP, sql } from '../../src';
import { dbTupleIn } from '../../src/DBValues';
import { DayAfter } from '../../src/drivers/PostgresHelper';
import { Comment, Post, TenantUser, User, User as Person, type UserModel } from './emit-models';

export class Unkeyed {
  @behavior static async one() {
    const users = await User.find([], { select: 'name' });
    for (const user of users) await user.posts;
    return users;
  }
  @behavior static async composite() {
    const users = await TenantUser.find([], { select: 'tenant_id, name' });
    for (const user of users) await user.posts;
    return users;
  }
}

/** A relation of the one row of a relation, used in the method. */
export class OfRelated {
  @behavior static async byAuthor() {
    const posts = await Post.find([], { order: Post.id.asc() });
    for (const post of posts) await (await post.author)?.posts;
    return await Promise.all(posts.map(async (p) => ({ id: p.id, posts: (await (await p.author)?.posts)?.length ?? 0 })));
  }
}

/** Relations keyed by passthrough() columns: of no known type, of bytes and a text, and of a text. */
@model('marks')
class MarkModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.passthrough() any?: unknown;
  @column.passthrough() seal?: Uint8Array | null;
  @column.passthrough() kind?: string;
  @column.text() name?: string;

  @hasMany(() => [Mark.any, Mark.any]) declare sameAny: Promise<MarkModel[]>;
  @hasMany(() => [Mark.seal, Mark.name]) declare named: Promise<MarkModel[]>;
  @hasMany(() => [Mark.kind, Mark.kind]) declare alike: Promise<MarkModel[]>;
}
const Mark = MarkModel as typeof MarkModel & ColumnsOf<MarkModel>;
export class AllDefault {
  @behavior static async one() { return await Mark.create([[Mark.id, dbImmediate('DEFAULT')]]); }
}
export class KeyedByUnknown {
  @behavior static async sameAny() { const marks = await Mark.find([]); for (const mark of marks) await mark.sameAny; return marks; }
}
export class KeyedByBytesAndText {
  @behavior static async named() { const marks = await Mark.find([]); for (const mark of marks) await mark.named; return marks; }
}
export class KeyedByPassthroughText {
  @behavior static async alike() { const marks = await Mark.find([]); for (const mark of marks) await mark.alike; return marks; }
}

/** Two models whose names are one without `Model`: of other columns, and of the same. */
@model('twins') class TwinModel extends DBModel { @column.bigint({ primaryKey: true }) id?: bigint; @column.text() name?: string; }
@model('old_twins') class Twin extends DBModel { @column.bigint({ primaryKey: true }) id?: bigint; @column.text() title?: string; }
@model('pairs') class CoupleModel extends DBModel { @column.bigint({ primaryKey: true }) id?: bigint; }
@model('old_pairs') class Couple extends DBModel { @column.bigint({ primaryKey: true }) id?: bigint; }
export class TwoShapes {
  @behavior static async nested() { const users = await User.find([]); return { n: users.length, users: users.map((u) => ({ id: u.id })) }; }
}
export class OneName {
  @behavior static async twins() { const now = await TwinModel.find([]); const old = await Twin.find([]); return { now, old }; }
  @behavior static async couples() { const now = await CoupleModel.find([]); const old = await Couple.find([]); return { now, old }; }
}

/** One model in several reads, a write and a relation, and by another name it is imported by. */
export class OneModel {
  @behavior static async everywhere(id: bigint, name: string) {
    const first = await User.findOne([[User.id, id]]);
    const people = await Person.find([], { order: Person.id.asc(), limit: 2 });
    const posts = await Post.find([], { order: Post.id.asc() });
    for (const post of posts) await post.author;
    await Person.create([[Person.name, name]]);
    return { first, people, posts };
  }
  @behavior static async again(id: bigint) { return await User.find([[User.id, id]]); }
}

@model('reports')
class ReportModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() title?: string;
  static readonly QUERY = 'SELECT id, title FROM posts';
}
const Report = ReportModel as typeof ReportModel & ColumnsOf<ReportModel>;

export class Refused {
  @behavior static async createsOfQuery(title: string) { await Report.create([[Report.title, title]]); }
  @behavior static async updatesOfQuery(id: bigint, title: string) { await Report.update([[Report.id, id]], [[Report.title, title]]); }
  @behavior static async deletesOfQuery(id: bigint) { await Report.delete([[Report.id, id]]); }
  @behavior static async sqlAlone(names: string[]) {
    await User.createMany(names.map((_name) => [[User.name, dbRaw("'x'")]]));
  }
  @behavior static async sqlOfRow(rows: { readonly id: bigint; readonly name: string }[]) {
    await User.createMany(rows.map((r) => [[User.id, r.id], [User.name, dbDynamic('upper(?)', [r.name])]]));
  }
  @behavior static async sqlOfSome(id: bigint) {
    await User.createMany([[[User.id, id], [User.name, dbRaw("'x'")]], [[User.id, 1n], [User.name, 'y']]]);
  }
  @behavior static async built(name: string) {
    const where = new Conditions<UserModel>();
    where.add(User.name, name);
    return await User.find(where.build());
  }
  @behavior static async negative() { return User.find([], { limit: -1 }); }
  @behavior static async plainNumber(id: number) {
    return await User.find([[User.id, BigInt(id)]]);
  }
  @behavior static async fraction(id: Float) {
    return await User.find([[User.id, id as unknown as bigint]]);
  }
  @behavior static async nullOrUndefined(id: bigint, name?: string | null) {
    await User.update([[User.id, id]], [[User.name, name]]);
  }
  @behavior static async everyRow(title?: string) {
    await Post.delete([[Post.title, title ?? SKIP]]);
  }
  @behavior static async skipsInOr(a?: string, b?: string, c?: string, d?: string, e?: string) {
    return await User.find([User.or([[User.name, a ?? SKIP]], [[User.name, b ?? SKIP]], [[User.name, c ?? SKIP]], [[User.name, d ?? SKIP]], [[User.name, e ?? SKIP]])]);
  }
  @behavior static async deleteOr(name?: string) {
    await User.delete([User.or([[User.name, name ?? SKIP]])]);
  }
  @behavior static async skipWholeSubquery(on: boolean, name?: string) {
    return await User.find([on ? User.inSubquery([[User.id, Post.author_id]], [[Post.title, name ?? SKIP]]) : SKIP]);
  }
  @behavior static async skipInNestedSubquery(name?: string) {
    return await User.find([User.inSubquery([[User.id, Post.author_id]], [User.exists([[Comment.post_id, parentRef(Post.id)], [Comment.body, name ?? SKIP]])] as never)]);
  }
  @behavior static async skipWhereUndefined(name?: string | null) {
    return await User.find([[User.name, name === undefined ? SKIP : name]]);
  }
  @behavior static async skipWhereNotNull(name?: string | null) {
    await User.delete([[User.id, 1n], [User.name, name !== null ? name : SKIP]]);
  }
  @behavior static async skipNullAsUndefined(name: string | null) {
    return await User.find([[User.name, name === undefined ? SKIP : name]]);
  }
  @behavior static async skipUndefinedAsNull(name?: string) {
    await User.delete([[User.id, 1n], [User.name, name === null ? SKIP : name]]);
  }
  @behavior static async skipColumnAsUndefined() {
    const user = await User.findOne([[User.id, 1n]]);
    if (!user) return;
    await User.delete([[User.id, 2n], [User.name, user.name === undefined ? SKIP : user.name]]);
  }
  @behavior static async skipMissingRowColumn() {
    const user = await User.findOne([[User.id, 1n]]);
    await User.delete([[User.id, 2n], [User.name, user?.name === null ? SKIP : 'x']]);
  }
  @behavior static async skipMissingRowAlias(name: string | null) {
    const user = await User.findOne([[User.id, 1n]]);
    const read = user?.name;
    await User.delete([[User.id, 2n], [User.name, read === name ? SKIP : 'x']]);
  }
  @behavior static async nullSameAsUndefined(name: string | null, other?: string) {
    return await User.find([[User.id, name === other ? 1n : SKIP]]);
  }
  @behavior static async perRow(ids: bigint[]) {
    return await Promise.all(ids.map(async (id) => await User.find([[User.id, id]])));
  }
  @behavior static async elsewhere(id: bigint) {
    const user = await User.findOne([[User.id, id]]);
    if (user) await Comment.delete([[Comment.post_id, id]]);
    return user;
  }
  @behavior static async nullOrNoRow(name?: string | null) {
    return await User.find([[User.name, name]]);
  }
  @behavior static async rowOrNoRow(id: bigint) {
    const user = await User.findOne([[User.id, id]]);
    return await User.count([User.or([[User.name, user?.name]], [[User.id, id]])]);
  }
  @behavior static async loadedLate(id: bigint) {
    const user = await User.findOne([[User.id, id]]);
    if (!user) return null;
    await Post.delete([[Post.author_id, id]]);
    return { posts: await user.posts };
  }
  @behavior static async loadedElsewhere(id: bigint) {
    const user = await User.findOne([[User.id, id]]);
    if (!user) return null;
    return await DBModel.withWriter(async () => await user.posts);
  }
  @behavior static async connection(id: bigint, conn: { readonly id: bigint }) {
    await DBModel.transaction(async () => {
      await User.delete([[User.id, id]]);
    }, { connection: conn } as never);
  }
  @behavior static async computed(name: string) {
    return await User.find([[User.name, name.toUpperCase()]]);
  }
}

/** What is written here would be left out of the generated code. */
/** Each has another way to write it, which the message says. */
@model('counted')
class CountedModel extends DBModel {
  @column.bigint() n?: bigint;
  static picked(name: string, all: boolean) {
    return all ? this.withQuery({ sql: 'SELECT COUNT(*) AS n FROM e2e_users', params: [] }) : this.withQuery({ sql: 'SELECT COUNT(*) AS n FROM e2e_users WHERE name = ?', params: [name] });
  }
}
const Counted = CountedModel as typeof CountedModel & ColumnsOf<CountedModel>;

export class Instead {
  @behavior static async conditions(name: string) {
    const where = new Conditions<UserModel>();
    where.add(User.name, name);
    return await User.find(where.build());
  }
  @behavior static async chosenConditions(name: string | null) {
    return await User.find(name === null ? [] : [[User.name, name]]);
  }
  @behavior static async spreadConditions(name: string | null) {
    return await User.find([...(name === null ? [] : [[User.name, name] as const])]);
  }
  @behavior static async chosenOrder(last: boolean) {
    return await Post.find([], { order: last ? Post.id.desc() : Post.id.asc() });
  }
  @behavior static async chosenRead(last: boolean) {
    return last ? await Post.find([], { order: Post.id.desc() }) : await Post.find([], { order: Post.id.asc() });
  }
  @behavior static async chosenQuery(name: string, all: boolean) {
    return await User.withQuery(all ? sql`SELECT id, name FROM e2e_users` : sql`SELECT id, name FROM e2e_users WHERE name = ${name}`).find([]);
  }
  @behavior static async pickedQuery(name: string, all: boolean) { return await Counted.picked(name, all).find([]); }
  @behavior static async orderAsAsked(order: string) { return await Post.find([], { order }); }
  @behavior static async selectJoined() { return await Post.find([], { select: 'id, ' + 'title' }); }
  @behavior static async reloaded(id: bigint) {
    const user = await User.findOne([[User.id, id]]);
    if (!user) return null;
    await user.reload();
    return user;
  }
  @behavior static async filtered(id: bigint) {
    const posts = await Post.find([[Post.author_id, id]]);
    return posts.filter((post) => post.title !== null);
  }
  @behavior static async pairs(keys: [bigint, bigint][]) {
    return await TenantUser.find([[[TenantUser.tenant_id, TenantUser.user_id], keys]]);
  }
  @behavior static async tuple(tenant: bigint, id: bigint) {
    return await TenantUser.find([['key', dbTupleIn(['tenant_id', 'user_id'], [[tenant, id]])]] as never);
  }
  @behavior static async bytes(body: unknown) { return await User.count([[User.name, body as never]]); }
  @behavior static async driverValue() { return await User.count([[User.name, DayAfter(1) as never]]); }
  @behavior static async rawText(id: bigint, column: string) { return await User.find([sql`${sql.raw(column)} > ${id}`]); }
  @behavior static async conflict(id: bigint, name: string) {
    await User.create([[User.id, id], [User.name, name]], { conflict: 'ON CONFLICT DO NOTHING' });
  }
}

export class LeftOut {
  @behavior static async firstOr(id: bigint, other: { readonly id: bigint }) {
    const [user = other] = await User.find([[User.id, id]]);
    return user.id;
  }
  @behavior static async others(id: bigint) {
    const [user, ...rest] = await Promise.all([User.findOne([[User.id, id]]), User.count([]), Post.count([])]);
    return { user, n: rest.length };
  }
  @behavior static async othersUnused(id: bigint) {
    const [n, ..._rest] = await Promise.all([User.count([[User.id, id]]), User.delete([[User.id, id]])]);
    return n;
  }
  @behavior static async nested(id: bigint) {
    const [[_user], n] = await Promise.all([User.find([[User.id, id]]), User.count([])]);
    return n;
  }
  @behavior static async spreadCalls(calls: Promise<number>[]) {
    const [_n] = await Promise.all([...calls]);
    return true;
  }
  @behavior static async resultUnused(id: bigint) {
    const done = await DBModel.execute('DELETE FROM e2e_users WHERE id = ?', [id]);
    return done !== undefined;
  }
  @behavior static async callUnused(id: bigint) {
    const [n, _noted] = await Promise.all([User.count([[User.id, id]]), note(id)]);
    return n;
  }
  @behavior static async loopOverRead() {
    for (const user of await User.find([])) await user.posts;
    return true;
  }
  @behavior static async fromSecond(rows: { readonly name: string }[]) {
    for (let i = 1; i < rows.length; i += 2) {
      const chunk = rows.slice(i, i + 2);
      await User.createMany(chunk.map((r) => [[User.name, r.name]] as const));
    }
  }
  @behavior static async upToTen(rows: { readonly name: string }[]) {
    for (let i = 0; i < 10; i += 2) {
      const chunk = rows.slice(i, i + 2);
      await User.createMany(chunk.map((r) => [[User.name, r.name]] as const));
    }
  }
  @behavior static async gaps(rows: { readonly name: string }[]) {
    for (let i = 0; i < rows.length; i += 3) {
      const chunk = rows.slice(i, i + 2);
      await User.createMany(chunk.map((r) => [[User.name, r.name]] as const));
    }
  }
  @behavior static async chunkUnused(rows: { readonly name: string }[]) {
    for (let i = 0; i < rows.length; i += 2) {
      // @ts-expect-error nothing reads it
      const chunk = rows.slice(i, i + 2);
      await User.createMany(rows.map((r) => [[User.name, r.name]] as const));
    }
  }
  @behavior static async readOnlyAsAsked(id: bigint, readOnly: boolean) {
    return await DBModel.transaction(async () => await User.count([[User.id, id]]), { readOnly } as never);
  }
  @behavior static async defaultCreated(name?: string) {
    await User.create([[User.name, 'none'], [User.name, name]]);
  }
  @behavior static async defaultUpdated(id: bigint, name?: string) {
    await User.update([[User.id, id]], [[User.name, 'none'], [User.name, name ?? SKIP]]);
  }
  @behavior static async defaultInBatch(rows: { readonly name?: string }[]) {
    await User.createMany(rows.map((r) => [[User.name, 'none'], [User.name, r.name]]));
  }
  @behavior static async otherTable(name: string) {
    await User.create([[User.name, name]], { tableName: 'e2e_users_old' });
  }
  @behavior static async otherTableUpdated(id: bigint, name: string) {
    await User.update([[User.id, id]], [[User.name, name]], { tableName: 'e2e_users_old' });
  }
  @behavior static async returnsAsAsked(name: string, returning: boolean) {
    return await User.create([[User.name, name]], { returning });
  }
  @behavior static async locksAsAsked(id: bigint, lock: boolean) {
    return await User.find([[User.id, id]], { forUpdate: lock });
  }
  @behavior static async elementOr(rows: { readonly name: string }[]) {
    await User.createMany(rows.map((r = { name: 'none' }) => [[User.name, r.name]] as const));
  }
}
declare function note(id: bigint): number;

export const HOME = process.env.HOME ?? 'none';
export const STARTED = new Date(Date.now());
export const SETTINGS = { size: 5, name: String(process.pid) } as const;
export const NAMES = ['a', process.platform];
export const PAGE = 2 * 5;
/** What a constant holds is known when the code is generated only when it says it itself. */
export class Kept {
  @behavior static async byEnv() {
    return await User.count([[User.name, HOME]]);
  }
  @behavior static async byTime() {
    return await User.count([[sql`${User.name} > ?`, STARTED]] as never);
  }
  @behavior static async byField() {
    return await User.count([[User.name, SETTINGS.name]]);
  }
  @behavior static async byList() {
    return await User.count([[User.name, NAMES]]);
  }
}
export class KeptWell {
  @behavior static async skipColumnOfRow() {
    const user = await User.findOne([[User.id, 1n]]);
    if (!user) return;
    await User.delete([[User.id, 2n], [User.name, user.name === null ? SKIP : 'x']]);
  }
  @behavior static async page() {
    return await User.find([[User.name, `n${SETTINGS.size}`]], { limit: PAGE });
  }
}

/** The posts, read by a select without the key of the relation below. */
@model('e2e_posts', { select: 'title' })
class TitleOnlyModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() title?: string;
}
const TitleOnly = TitleOnlyModel as typeof TitleOnlyModel & ColumnsOf<TitleOnlyModel>;

@model('e2e_users')
class TitledModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;

  @hasMany(() => [Titled.id, TitleOnly.author_id])
  declare titles: Promise<TitleOnlyModel[]>;
}
const Titled = TitledModel as typeof TitledModel & ColumnsOf<TitledModel>;

export class ChildKeyUnread {
  @behavior static async one() {
    const users = await Titled.find([]);
    for (const user of users) await user.titles;
    return users;
  }
}

/** A select with an expression the model has no column for. */
export class UndeclaredExpression {
  @behavior static async one() {
    return await User.find([], { select: 'id, UPPER(name) AS uname' });
  }
}

/** A select with an expression that has no name. */
export class UnnamedExpression {
  @behavior static async one() {
    return await User.find([], { select: 'id, UPPER(name)' });
  }
}

/** A list where one value is taken: each is refused when the code is generated. */
export class ListAsOneValue {
  @behavior static async between(n: bigint) {
    await Post.delete([[sql`${Post.id} BETWEEN ? AND ?`, [n, dbIn([])]]] as never);
  }

  @behavior static async nested(n: bigint, others: bigint[]) {
    await Post.delete([[sql`${Post.id} BETWEEN ? AND ?`, [n, [n]]]] as never);
    await Post.delete([[sql`${Post.id} < ?`, [others]]] as never);
  }

  @behavior static async inElement(n: bigint, others: bigint[]) {
    return await Post.find([sql`${Post.id} NOT IN (${[n, others] as never})`]);
  }

  @behavior static async cast() {
    return await Post.find([[Post.id, dbCast(dbIn([]) as never, 'bigint')]] as never);
  }

  @behavior static async castOf(names: string[]) {
    await Post.delete([[Post.title, dbCast(names, 'text', '<>')]]);
    await Post.delete([[Post.title, dbUuid(names as never)]]);
  }
}

/** A list beside a text column in a write, which is refused as in a read. */
export class ListInAWrite {
  @behavior static async one(ids: bigint[]) {
    await Post.delete([[sql`${Post.title} <> ?`, [ids]]] as never);
  }

  @behavior static async two(n: bigint, titles: string[]) {
    await Post.delete([sql`${Post.id} > ${n} AND ${Post.title} NOT IN (${['q', titles] as never})`]);
  }
}

/** SQL of `sql` given where a value is taken. */
export class SqlAsAValue {
  @behavior static async one() {
    return await Post.find([[Post.title, sql`'x'`]] as never);
  }
}

/** A column named by a text, with a list: the list of the condition. */
export class NamedByText {
  @behavior static async of(ids: bigint[]) {
    return await Post.find([['id', ids]]);
  }

  @behavior static async given(ids: bigint[]) {
    return await Post.find([['id', dbIn(ids)]] as never);
  }
}

@model('dated') class DatedModel extends DBModel { @column.bigint({ primaryKey: true }) id?: bigint; @column.bigint() n?: bigint; @column.bigint() date?: bigint; }
const Dated = DatedModel as typeof DatedModel & ColumnsOf<DatedModel>;

/** Names of the columns of the model that stand for something else: a column of another table, a type. */
export class NamesOfOthers {
  @behavior static async inner(text: string) {
    return await Dated.find([['id IN (SELECT user_id FROM orders WHERE n = ?)', text]]);
  }

  @behavior static async ofType(day: string) {
    return await Dated.find([['at::date = ?', day]]);
  }

  @behavior static async cast(digits: string) {
    return await Dated.find([['n = ?::bigint', digits]]);
  }
}

/** A value of another type than its column, for everything that is done with one. */
export class OtherTypes {
  @behavior static async equal(n: bigint) {
    return await Post.find([sql`${Post.title} = ${n}`]);
  }

  @behavior static async list(ns: bigint[]) {
    return await Post.find([[sql`${Post.title} IN (?)`, ns]] as never);
  }

  @behavior static async keyed(id: bigint, flag: boolean) {
    return await Post.find([[[Post.id, Post.title], [[id, flag]]]] as never);
  }

  @behavior static async ordered(from: Float) {
    return await Post.find([sql`${Post.id} > ${from}`] as never);
  }

  @behavior static async create(at: Date) {
    await Post.create([[Post.title, at]]);
  }
}
