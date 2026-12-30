import 'reflect-metadata';
import { behavior, type Int } from 'behavior-contracts';
import { DBModel, model, column, hasMany, belongsTo, sql, SKIP, parentRef, formatLocalDate, type ColumnsOf } from '../../src';
import { env } from 'node:process';
import byDefault, * as C from './constants';
import { absent, ENTRY, FROZEN, Kind, LIST, Names, NESTED, PLAIN, SPREAD, Static, TAKEN } from './constants';

@model('repo_users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
  @column.text() name?: string;
  @column.text() email?: string;
  @column.text() status?: string;
  @column.date() birth_date?: string;
  @column.datetime() updated_at?: string;
  @hasMany(() => [User.id, Post.author_id], { order: () => Post.id.asc() })
  declare posts: Promise<PostModel[]>;
  @hasMany(() => [User.id, Post.author_id], { order: () => Post.id.asc(), hardLimit: 500 })
  declare cappedPosts: Promise<PostModel[]>;
  @hasMany(() => [User.id, Titled.author_id], { order: () => Titled.id.desc() })
  declare titled: Promise<TitledModel[]>;
  @hasMany(() => [[User.id, Titled.author_id], [User.status, Titled.kind]], { order: () => Titled.id.asc(), limit: 1, where: () => [[Titled.kind, ['a', 'b']]] })
  declare firstTitled: Promise<TitledModel[]>;
}
export const User = UserModel as typeof UserModel & ColumnsOf<UserModel>;

@model('repo_seats')
class SeatModel extends DBModel {
  @column.bigint({ primaryKey: true }) hall?: bigint;
  @column.bigint({ primaryKey: true }) row?: bigint;
  @column.bigint({ primaryKey: true }) no?: bigint;
  @hasMany(() => [[Seat.hall, SeatNote.hall], [Seat.row, SeatNote.row], [Seat.no, SeatNote.no]], { order: () => SeatNote.id.asc() })
  declare notes: Promise<SeatNoteModel[]>;
  @hasMany(() => [[Seat.hall, SeatNote.hall], [Seat.no, SeatNote.no]], { where: () => [[SeatNote.body, '[null]']] })
  declare nullNotes: Promise<SeatNoteModel[]>;
  @hasMany(() => [Seat.no, SeatNote.no], { where: () => [[SeatNote.body, '[null]']] })
  declare nullNotesOfNo: Promise<SeatNoteModel[]>;
}
const Seat = SeatModel as typeof SeatModel & ColumnsOf<SeatModel>;

@model('repo_seat_notes')
class SeatNoteModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() hall?: bigint;
  @column.bigint() row?: bigint;
  @column.bigint() no?: bigint;
  @column.text() body?: string;
  @belongsTo(() => [[SeatNote.hall, Seat.hall], [SeatNote.row, Seat.row], [SeatNote.no, Seat.no]])
  declare seat: Promise<SeatModel | null>;
}
const SeatNote = SeatNoteModel as typeof SeatNoteModel & ColumnsOf<SeatNoteModel>;

export class SeatRepo {
  @behavior static async all() {
    const seats = await Seat.find([]);
    for (const seat of seats) await seat.notes;
    return seats;
  }
  @behavior static async one(id: bigint) {
    const note = await SeatNote.findOne([[SeatNote.id, id]]);
    await note?.seat;
    return note;
  }
  @behavior static async nulls() {
    const seats = await Seat.find([]);
    for (const seat of seats) {
      await seat.nullNotes;
      await seat.nullNotesOfNo;
    }
    return seats;
  }
}

@model('repo_posts')
class PostModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() title?: string;
  @belongsTo(() => [Post.author_id, User.id])
  declare author: Promise<UserModel | null>;
  @hasMany(() => [Post.id, Comment.post_id], { order: () => Comment.id.asc() })
  declare comments: Promise<CommentModel[]>;
}
export const Post = PostModel as typeof PostModel & ColumnsOf<PostModel>;

/** A query, not a table. */
@model('titled')
class TitledModel extends DBModel {
  @column.bigint() id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() title?: string;
  @column.text() kind?: string;
  static QUERY = sql`SELECT id, author_id, title, CASE WHEN author_id = 1 THEN 'a' ELSE 'b' END AS kind FROM repo_posts WHERE title <> ${'a1'}`;
}
export const Titled = TitledModel as typeof TitledModel & ColumnsOf<TitledModel>;

@model('repo_comments')
class CommentModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
  @column.bigint() post_id?: bigint;
  @column.text() body?: string;
}
export const Comment = CommentModel as typeof CommentModel & ColumnsOf<CommentModel>;

@model('repo_events')
class EventModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() kind?: string;
}
export const Event = EventModel as typeof EventModel & ColumnsOf<EventModel>;
/** Finds of more rows than this fail. */
Event.setLimitConfig({ findHardLimit: 1000 });

/** A key of a number and a text. */
@model('repo_invites')
class InviteModel extends DBModel {
  @column.bigint({ primaryKey: true }) group_id?: bigint;
  @column.text({ primaryKey: true }) email?: string;
}
export const Invite = InviteModel as typeof InviteModel & ColumnsOf<InviteModel>;

@model('repo_members')
class MemberModel extends DBModel {
  @column.bigint({ primaryKey: true }) tenant_id?: bigint;
  @column.bigint({ primaryKey: true }) user_id?: bigint;
  @column.text() role?: string;
}
export const Member = MemberModel as typeof MemberModel & ColumnsOf<MemberModel>;

/** Reads of one row at most, and of more. */
export class OneRepo {
  @behavior static async first(email: string) {
    const user = await User.findOne([[User.email, email]]);
    await user?.posts;
    return user;
  }
  @behavior static async byId(id: bigint) {
    const posts = await Post.findById({ values: [[id]] });
    for (const post of posts) await (await post.author)?.posts;
    return posts;
  }
  @behavior static async byTwoIds(a: bigint, b: bigint) {
    const posts = await Post.findById({ values: [[a], [b]] });
    for (const post of posts) await post.comments;
    return posts;
  }
  @behavior static async byIds(ids: bigint[]) {
    const posts = await Post.findById({ values: ids.map((id) => [id]) });
    for (const post of posts) await post.comments;
    return posts;
  }
  @behavior static async two() {
    const users = await User.find([], { limit: 2 });
    for (const user of users) await user.posts;
    return users;
  }
  @behavior static async limited(id: bigint) {
    const user = await User.findOne([[User.id, id]]);
    await user?.firstTitled;
    return user;
  }
}

/** A page whose size and start may be left out: the clause is, too. */
export class PageRepo {
  @behavior static async page(limit?: Int, offset?: Int) {
    return await User.find([], { select: 'id, name', order: User.id.asc(), limit, offset });
  }
  @behavior static async sized(limit: Int, offset?: Int) {
    return await User.find([], { select: 'id, name', order: User.id.asc(), limit, offset });
  }
  /** With conditions that may be left out as well, and the statement MySQL takes of a list. */
  @behavior static async ofStatuses(statuses: string[], name?: string, limit?: Int) {
    return await User.find([[User.status, statuses], [User.name, name ?? SKIP]], { select: 'id, name', order: User.id.asc(), limit });
  }
  /** Without a size, the cap of the model holds. */
  @behavior static async events(limit?: Int) {
    return await Event.find([], { order: Event.id.asc(), limit });
  }
  @behavior static async withPosts(limit?: Int) {
    const users = await User.find([], { order: User.id.asc(), limit });
    for (const user of users) await user.posts;
    return users;
  }
}

const BATCH_SIZE = 1000;

export class Repo {
  // ── reads ──
  @behavior static async findByEmail(email: string) {
    return await User.findOne([[User.email, email]]);
  }
  @behavior static async search(name: string | null, limit: Int, status?: string) {
    return await User.find([
      name ? [sql`${User.name} LIKE ?`, `%${name}%`] : SKIP,
      [User.status, status ?? SKIP],
    ], { order: User.id.asc(), limit });
  }
  /** null is IS NULL, as when it is called directly. */
  @behavior static async byStatus(status: string | null) {
    return await User.find([[User.status, status]]);
  }
  @behavior static async bornToday() {
    return await User.find([[User.birth_date, formatLocalDate(new Date())]]);
  }
  @behavior static async matching(text: string) {
    return await User.find([[sql`${User.name} LIKE ?`, DBModel.makeLikeString(text)]]);
  }
  @behavior static async byIds(ids: bigint[]) {
    return await User.findById({ values: ids.map((id) => [id]) });
  }
  /** A statement for each argument that is left out: the list is one of its column in all of them. */
  @behavior static async pageOf(ids: bigint[], limit?: Int, offset?: Int) {
    return await User.find([[User.id, ids]], { order: User.id.asc(), limit, offset });
  }
  @behavior static async pageOfNames(names: string[], limit?: Int) {
    return await User.find([[User.name, names]], { order: User.id.asc(), limit });
  }
  @behavior static async pageBut(ids: bigint[], limit?: Int) {
    return await User.find([[`${User.id} NOT IN (?)`, ids]], { order: User.id.asc(), limit });
  }
  @behavior static async counted(status: string) {
    return await User.count([[User.status, status]]);
  }
  @behavior static async withPosts() {
    return await User.find([User.exists([[Post.author_id, parentRef(User.id)]]), User.or([[User.status, 'a']], [[User.status, 'b']])]);
  }
  @behavior static async titles() {
    const posts = await Post.find([], { limit: 10 });
    return posts.map((p) => ({ id: p.id, label: p.title }));
  }
  /** More than 1,000 events fail. */
  @behavior static async events(kind: string) {
    return await Event.find([[Event.kind, kind]]);
  }
  @behavior static async members(role: string) {
    return await Member.find([[Member.role, role]], { order: [Member.tenant_id.asc(), Member.user_id.asc()] });
  }
  @behavior static async named(name: string) {
    return await User.query('SELECT id, name, email, status, birth_date, updated_at FROM repo_users WHERE name = ? ORDER BY id', [name]);
  }

  // ── the conditions of the sql tag ──
  @behavior static async sqlRange(from: string, to: string) {
    return await User.find([[sql`${User.birth_date} BETWEEN ? AND ?`, [from, to]], [sql`${User.id} BETWEEN ? AND ?`, [1n, 100n]]]);
  }
  @behavior static async sqlIn(statuses: string[]) {
    return await User.find([[sql`${User.status} IN (?)`, statuses], [sql`${User.name} IN (?)`, ['a', 'b']]]);
  }
  @behavior static async sqlNull() {
    return await User.find([sql`${User.updated_at} IS NULL`]);
  }
  @behavior static async sqlInside(id: bigint, text: string, ids: bigint[]) {
    return await User.find([sql`${User.id} > ${id}`, sql`${User.name} LIKE ${text}`, sql`${User.id} < ${50n}`, sql`${User.id} IN (${ids})`, sql`${User.status} IN (${['a', 'b']})`]);
  }
  @behavior static async sqlEscape(text: string) {
    return await User.find([[sql`${User.name} LIKE ? ESCAPE '\\'`, User.makeLikeString(text)]]);
  }

  // ── relations ──
  @behavior static async usersWithPosts() {
    const users = await User.find([], { order: User.id.asc(), limit: 100 });
    for (const user of users) await user.posts;
    return users;
  }
  @behavior static async usersWithComments() {
    const users = await User.find([], { order: User.id.asc(), limit: 100 });
    for (const user of users) {
      for (const post of await user.posts) await post.comments;
    }
    return users;
  }
  @behavior static async usersWithTitled() {
    const users = await User.find([], { order: User.id.asc(), limit: 100 });
    for (const user of users) {
      await user.titled;
      await user.firstTitled;
    }
    return users;
  }
  /** More than 500 posts in all fail. */
  @behavior static async usersWithCappedPosts() {
    const users = await User.find([], { order: User.id.asc(), limit: 100 });
    for (const user of users) await user.cappedPosts;
    return users;
  }
  @behavior static async postDetail(id: bigint) {
    const post = await Post.findOne([[Post.id, id]]);
    if (!post) return null;
    const author = await post.author;
    const comments = await post.comments;
    return { title: post.title, author, comments };
  }

  // ── writes ──
  @behavior static async create(email: string, name: string) {
    return await User.create([[User.email, email], [User.name, name]], { returning: true });
  }
  @behavior static async createWithPost(email: string, name: string, title: string) {
    const created = await User.create([[User.email, email], [User.name, name]], { returning: true });
    await Post.create([[Post.author_id, created!.values[0][0] as bigint], [Post.title, title]]);
    const [user] = await User.findById(created!);
    return user;
  }
  @behavior static async join(tenantId: bigint, userId: bigint, role: string) {
    return await Member.create([[Member.tenant_id, tenantId], [Member.user_id, userId], [Member.role, role]], { returning: true });
  }
  @behavior static async invite(groupId: bigint, email: string) {
    return await Invite.create([[Invite.group_id, groupId], [Invite.email, email]], { returning: true });
  }
  /** null is written. */
  @behavior static async setStatus(id: bigint, status: string | null) {
    await User.update([[User.id, id]], [[User.status, status]]);
  }
  @behavior static async remove(id: bigint) {
    await User.delete([[User.id, id]]);
  }
  /** An argument left out is not written. */
  @behavior static async patch(id: bigint, name?: string, email?: string) {
    await User.update([[User.id, id]], [[User.name, name ?? SKIP], [User.email, email], [User.updated_at, new Date()]]);
  }
  @behavior static async upsert(email: string, name?: string) {
    await User.create([[User.email, email], [User.name, name ?? SKIP]], { onConflict: User.email, onConflictUpdate: 'all' });
  }
  /** A missing row ends the method: the update runs only when it is there. */
  @behavior static async rename(id: bigint, name: string) {
    const user = await User.findOne([[User.id, id]], { forUpdate: true });
    if (!user) return null;
    await Post.update([[Post.author_id, user.id]], [[Post.title, name]]);
    return user;
  }
  /** Without the 'if', a missing row fails before the update. */
  @behavior static async retitle(id: bigint, name: string) {
    const user = await User.findOne([[User.id, id]]);
    await Post.update([[Post.author_id, user!.id]], [[Post.title, name]]);
  }
  /** No user, no update of the posts. */
  @behavior static async nestedUpdate(id: bigint, name: string, title: string) {
    const updated = await User.update([[User.id, id]], [[User.name, name]], { returning: true });
    if (updated!.values.length === 0) return null;
    await Post.update([[Post.author_id, id]], [[Post.title, title]]);
    return updated;
  }
  @behavior static async createMany(rows: { email: string; name: string }[]) {
    await User.createMany(rows.map((r) => [[User.email, r.email], [User.name, r.name]] as const));
  }
  /** One INSERT per set of columns. */
  @behavior static async createSome(rows: { email: string; name?: string }[]) {
    return await User.createMany(rows.map((r) => [[User.email, r.email], [User.name, r.name ?? SKIP]] as const), { returning: true });
  }
  /** One UPDATE: a name left out stays as it is. */
  @behavior static async updateSome(rows: { id: bigint; name?: string; status: string }[]) {
    await User.updateMany(rows.map((r) => [[User.id, r.id], [User.name, r.name ?? SKIP], [User.status, r.status]] as const), { keyColumns: User.id });
  }
  @behavior static async updateChunks(rows: { id: bigint; name: string }[]) {
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
      const chunk = rows.slice(i, i + BATCH_SIZE);
      await User.updateMany(chunk.map((r) => [[User.id, r.id], [User.name, r.name]] as const), { keyColumns: [User.id] });
    }
  }
  @behavior static async refresh() {
    await DBModel.execute('VACUUM ANALYZE repo_users');
  }
}

export interface CardDoc { title: string; phone?: string; note?: string | null; place?: { city: string; zip?: string } }
@model('repo_cards')
class CardModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() title?: string;
  @column.json<CardDoc>() doc?: CardDoc;
  @column.json<string>() remark?: string;
  @column.passthrough() scan?: unknown;
}
export const Cards = CardModel as typeof CardModel & ColumnsOf<CardModel>;
export class CardRepo {
  @behavior static async one(id: bigint, doc: CardDoc) {
    await Cards.create([[Cards.id, id], [Cards.doc, doc]]);
  }
  @behavior static async all(rows: { id: bigint; doc: CardDoc | null }[]) {
    await Cards.createMany(rows.map((r) => [[Cards.id, r.id], [Cards.doc, r.doc]] as const));
  }
  @behavior static async text(id: bigint, title: string) {
    await Cards.update([[Cards.id, id]], [[Cards.remark, title], [Cards.title, title]]);
  }
  @behavior static async copied(id: bigint, to: bigint) {
    const card = await Cards.findOne([[Cards.id, id]]);
    if (!card) return;
    await Cards.create([[Cards.id, to], [Cards.doc, card.doc], [Cards.title, card.title]]);
    await Cards.update([[Cards.id, to]], [[Cards.remark, card.title]]);
  }
}
export class ScanRepo {
  @behavior static async scans() {
    return await Cards.find([], { select: 'id, scan' });
  }
  @behavior static async titles() {
    return await Cards.find([], { select: 'id, title' });
  }
}
export class ScanCopyRepo {
  @behavior static async copied(id: bigint, to: bigint) {
    const card = await Cards.findOne([[Cards.id, id]], { select: 'id, scan' });
    if (!card) return;
    await Cards.update([[Cards.id, to]], [[Cards.scan, card.scan]]);
  }
}

/** A constant of another module, by every way to name it. */
export class ConstantsRepo {
  @behavior static async c0() {
    return await User.count([[User.name, C.TAKEN]]);
  }
  @behavior static async c1() {
    return await User.count([[User.name, C.Kind.Old]]);
  }
  @behavior static async c2() {
    return await User.count([[User.name, C.NESTED.deep.b]]);
  }
  @behavior static async c3() {
    return await User.count([[User.name, byDefault]]);
  }
  @behavior static async c4() {
    return await User.count([[User.name, Kind.New]]);
  }
  @behavior static async c5() {
    return await User.count([[User.name, Kind['Old']]]);
  }
  @behavior static async c6() {
    return await User.count([[User.name, Names.FIRST]]);
  }
  @behavior static async c7() {
    return await User.count([[User.name, NESTED.a]]);
  }
  @behavior static async c8() {
    return await User.count([[User.name, NESTED['a']]]);
  }
  @behavior static async c9() {
    return await User.count([[User.name, FROZEN.c]]);
  }
  @behavior static async c10() {
    return await User.count([[User.name, LIST[1]]]);
  }
  @behavior static async c11() {
    return await User.count([[User.name, TAKEN]]);
  }
  @behavior static async c12() {
    return await User.count([[User.name, ENTRY]]);
  }
  @behavior static async c13() {
    return await User.count([[User.name, SPREAD.a]]);
  }
  @behavior static async c14() {
    return await User.count([[User.name, SPREAD.own]]);
  }
  @behavior static async c15() {
    return await User.count([[User.name, PLAIN.a]]);
  }
  @behavior static async c16() {
    return await User.count([[User.name, PLAIN.deep.b]]);
  }
  @behavior static async c17() {
    return await User.count([[User.name, C.PLAIN.a]]);
  }
  @behavior static async c18() {
    return await User.count([[User.name, absent]]);
  }
  @behavior static async c19() {
    return await User.count([[User.name, Static.NAME]]);
  }
}
const OPEN = [[User.status, 'open'], [sql`${User.name} <> ?`, 'x']] as const;
const PAGED = { order: User.id.asc(), limit: 3 } as const;
/** Conditions and options that are constants. */
export class HeldRepo {
  @behavior static async open() {
    return await User.find(OPEN, PAGED);
  }
}
/** A `SKIP` in the conditions of a subquery leaves that condition out of the statement. */
export class SkippedInSubquery {
  @behavior static async wrote() {
    return await User.find([User.inSubquery([[User.id, Post.author_id]], [[Post.title, SKIP], [Post.author_id, 1n]])]);
  }
}
/** What can change says nothing of the call. */
export class ChangingRepo {
  @behavior static async x0() {
    return await User.count([[User.name, C.changing]]);
  }
  @behavior static async x1() {
    return await User.find([], { limit: C.Computed.At });
  }
  @behavior static async x2() {
    return await User.count([[User.name, C.region]]);
  }
  @behavior static async x3() {
    return await User.count([[User.name, C.home]]);
  }
  @behavior static async x4() {
    return await User.count([[User.name, C.INDEXED[0]]]);
  }
  @behavior static async x5() {
    return await User.count([[User.name, C.INDEXED]]);
  }
  @behavior static async x6() {
    return await User.count([[User.name, C.FIELD.a]]);
  }
  @behavior static async x7() {
    return await User.count([[User.name, C.ASSIGNED.a]]);
  }
  @behavior static async x8() {
    return await User.count([[User.name, C.ALIASED.a]]);
  }
  @behavior static async x9() {
    return await User.count([[User.name, C.NESTED_ALIAS.deep.b]]);
  }
  @behavior static async x10() {
    return await User.count([[User.name, C.GROWING[0]]]);
  }
  @behavior static async x11() {
    return await User.count([[User.name, C.Mutable.NAME]]);
  }
  @behavior static async x12() {
    return await User.count([[User.name, env.HOME ?? 'dev']]);
  }
  @behavior static async x13() {
    return await User.find([], C.OPTIONS);
  }
  @behavior static async x14() {
    return await User.find([], { ...C.OPTIONS });
  }
  @behavior static async x15() {
    return await User.find([], { limit: C.CONFIG.page.limit });
  }
  @behavior static async x16() {
    return await User.find([], { limit: C.KEYED.limit });
  }
  @behavior static async x17() {
    return await User.count([[User.name, C.WRITABLE.a]]);
  }
  @behavior static async x18() {
    return await User.count([[User.name, C.HALF_FROZEN.deep.b]]);
  }
  @behavior static async x19() {
    return await User.count([[sql`${User.name} > ?`, C.MOMENT]] as never);
  }
}
