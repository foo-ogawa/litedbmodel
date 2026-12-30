/**
 * What the conformance corpus runs: the models and methods an application writes, and nothing else.
 *
 * Every method is generated for the three databases ({@link import('./harness').build}) and, by `gen-livedb.ts`, for
 * go / rust / python / php, so every language runs this one declaration.
 */

// @implements GEN-2
import 'reflect-metadata';
import { behavior, type Float, type Int } from 'behavior-contracts';
import { belongsTo, column, dbCast, dbCastIn, dbDynamic, dbFalse, dbImmediate, dbIn, DBModel, dbNotNull, dbNow, dbNull, dbRaw, dbTrue, hasMany, hasOne, model, parentRef, sql, SKIP, type Column, type ColumnsOf } from '../src';

// @implements GEN-2, REL-2, REL-3, LIMIT-1
@model('conf_users')
class ConfUserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
  @column.bigint() post_count?: bigint;

  @hasMany(() => [ConfUser.id, ConfPost.author_id], { order: () => ConfPost.id.asc() })
  declare posts: Promise<ConfPostModel[]>;

  // The three hard-limit shapes of a relation, on the key pair of `posts`: a cap of its own (which wins over the
  // configured one), no cap, and a `limit` per parent (which bounds the rows without one).
  @hasMany(() => [ConfUser.id, ConfPost.author_id], { order: () => ConfPost.id.asc(), hardLimit: 2 })
  declare cappedPosts: Promise<ConfPostModel[]>;

  @hasMany(() => [ConfUser.id, ConfPost.author_id], { order: () => ConfPost.id.asc(), hardLimit: null })
  declare uncappedPosts: Promise<ConfPostModel[]>;

  @hasMany(() => [ConfUser.id, ConfPost.author_id], { order: () => ConfPost.id.asc(), limit: 1 })
  declare topPosts: Promise<ConfPostModel[]>;

  // A relation's own conditions: a declared `where`, and the default filter of the model it reads (`archived = 0`),
  // without and with a `limit` per parent.
  @hasMany(() => [ConfUser.id, ConfPost.author_id], { order: () => ConfPost.id.asc(), where: () => [[ConfPost.status, 'live']] })
  declare livePosts: Promise<ConfPostModel[]>;

  @hasMany(() => [ConfUser.id, ConfNote.author_id], { order: () => ConfNote.id.asc() })
  declare notes: Promise<ConfNoteModel[]>;

  @hasMany(() => [ConfUser.id, ConfNote.author_id], { order: () => ConfNote.id.desc(), limit: 1 })
  declare latestNote: Promise<ConfNoteModel[]>;

  // The relations of a model with caps of its own ({@link ConfCappedPostModel}: 1 for a relation): the cap as it is, one
  // removed, one raised to the number of all the posts, and a read with a limit per parent.
  @hasMany(() => [ConfUser.id, ConfCappedPost.author_id], { order: () => ConfCappedPost.id.asc() })
  declare limitedPosts: Promise<ConfCappedPostModel[]>;

  @hasMany(() => [ConfUser.id, ConfCappedPost.author_id], { order: () => ConfCappedPost.id.asc(), hardLimit: null })
  declare freedPosts: Promise<ConfCappedPostModel[]>;

  @hasMany(() => [ConfUser.id, ConfCappedPost.author_id], { order: () => ConfCappedPost.id.asc(), hardLimit: 3 })
  declare fittingPosts: Promise<ConfCappedPostModel[]>;

  @hasMany(() => [ConfUser.id, ConfCappedPost.author_id], { order: () => ConfCappedPost.id.asc(), limit: 2 })
  declare perParentPosts: Promise<ConfCappedPostModel[]>;

  // Conditions of a relation that are left out: every one of its `where`, and one alone and one inside an `or()` beside those that stay.
  @hasMany(() => [ConfUser.id, ConfPost.author_id], { order: () => ConfPost.id.asc(), where: () => [[ConfPost.status, SKIP]] })
  declare unnarrowedPosts: Promise<ConfPostModel[]>;

  @hasMany(() => [ConfUser.id, ConfPost.author_id], { order: () => ConfPost.id.asc(), where: () => [[ConfPost.status, SKIP], ConfPost.or([[ConfPost.author_id, SKIP], [ConfPost.title, 'a1']], [[ConfPost.title, 'b1']])] })
  declare namedPosts: Promise<ConfPostModel[]>;
  /** The aggregate row of the author: at most one, none for an author without a post. */
  @hasOne(() => [ConfUser.id, ConfPostCount.author_id])
  declare postCount: Promise<ConfPostCountModel | null>;

  // Read with SELECT * by models that declare fewer and more columns than the table has.
  @hasMany(() => [ConfUser.id, ConfTableTitle.author_id], { order: () => ConfTableTitle.id.asc() })
  declare tableTitlePosts: Promise<ConfTableTitleModel[]>;

  @hasMany(() => [ConfUser.id, ConfModelSubtitle.author_id], { order: () => ConfModelSubtitle.id.asc() })
  declare modelSubtitlePosts: Promise<ConfModelSubtitleModel[]>;
}
// @implements MODEL-1
export const ConfUser = ConfUserModel as typeof ConfUserModel & ColumnsOf<ConfUserModel>;

/** `id` is given by the application, not by the database: MySQL finds the written row by the value the INSERT bound. */
// @implements GEN-2, REL-2
@model('conf_posts')
class ConfPostModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() title?: string;
  @column.text() status?: string;
  @column.text() created_at?: string;

  @hasMany(() => [ConfPost.id, ConfTag.post_id], { order: () => ConfTag.id.asc() })
  declare tags: Promise<ConfTagModel[]>;

  @belongsTo(() => [ConfPost.author_id, ConfUser.id])
  declare author: Promise<ConfUserModel | null>;
}
// @implements MODEL-1
export const ConfPost = ConfPostModel as typeof ConfPostModel & ColumnsOf<ConfPostModel>;

/** The first two posts of a title that is not ` WHERE `: a query with a WHERE, an ORDER BY and a LIMIT of its own. */
// @implements GEN-2, QM-1
@model('derived')
class ConfFirstTwoModel extends DBModel {
  @column.bigint() id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() title?: string;
  @column.text() status?: string;

  static QUERY = "SELECT id, author_id, title, status, created_at FROM conf_posts WHERE title <> ' WHERE ' ORDER BY id ASC LIMIT 2";
}
// @implements MODEL-1
export const ConfFirstTwo = ConfFirstTwoModel as typeof ConfFirstTwoModel & ColumnsOf<ConfFirstTwoModel>;

/** A view of the database, read as a table is. */
// @implements GEN-2, MODEL-1
@model('conf_post_counts')
class ConfPostCountModel extends DBModel {
  @column.bigint({ primaryKey: true }) author_id!: bigint;
  @column.bigint() posts!: bigint;
}
// @implements MODEL-1
export const ConfPostCount = ConfPostCountModel as typeof ConfPostCountModel & ColumnsOf<ConfPostCountModel>;

/** The posts of a period by author: an aggregate over a join, which takes the period as its arguments. */
// @implements GEN-2, QM-1
@model('author_report')
class ConfAuthorReportModel extends DBModel {
  @column.bigint({ primaryKey: true }) author_id!: bigint;
  @column.text() author!: string;
  @column.bigint() posts!: bigint;
  @column.bigint() statuses!: bigint;
  /** The sum of counts, which is no integer type on PostgreSQL and MySQL. */
  @column.bigint() total!: bigint;
  @column.text() first_at!: string;

  static forPeriod(since: string, until: string) {
    return this.withQuery(sql`
      SELECT u.id AS author_id, u.name AS author, COUNT(*) AS posts, COUNT(DISTINCT p.status) AS statuses, SUM(c.posts) AS total, MIN(p.created_at) AS first_at
      FROM conf_users u
      INNER JOIN conf_posts p ON p.author_id = u.id
      INNER JOIN conf_post_counts c ON c.author_id = u.id
      WHERE p.created_at >= ${since} AND p.created_at < ${until}
      GROUP BY u.id, u.name
    `);
  }
}
// @implements MODEL-1
export const ConfAuthorReport = ConfAuthorReportModel as typeof ConfAuthorReportModel & ColumnsOf<ConfAuthorReportModel>;

/** The messages from a time on, by who sent them and to whom. */
// @implements GEN-2, QM-1
@model('message_stats')
class ConfMessageStatModel extends DBModel {
  @column.text() to_box!: string;
  @column.text() from_box!: string;
  @column.bigint() n!: bigint;
  @column.bigint() first_at!: bigint;
  @column.bigint() last_at!: bigint;

  static since(at: bigint) {
    return this.withQuery({
      sql: 'SELECT to_box, from_box, COUNT(*) AS n, MIN(sent_at) AS first_at, MAX(sent_at) AS last_at FROM conf_messages WHERE sent_at >= ? GROUP BY to_box, from_box',
      params: [at],
    });
  }
}
// @implements MODEL-1
export const ConfMessageStat = ConfMessageStatModel as typeof ConfMessageStatModel & ColumnsOf<ConfMessageStatModel>;

/** The messages read from a time on, by whom. */
// @implements GEN-2, QM-1
@model('read_stats')
class ConfReadStatModel extends DBModel {
  @column.text() to_box!: string;
  @column.bigint() n!: bigint;

  static since(at: bigint) {
    return this.withQuery({ sql: 'SELECT to_box, COUNT(*) AS n FROM conf_messages WHERE read_at >= ? GROUP BY to_box', params: [at] });
  }
}
// @implements MODEL-1
export const ConfReadStat = ConfReadStatModel as typeof ConfReadStatModel & ColumnsOf<ConfReadStatModel>;

/** All the messages from a time on in one row, whose times are NULL when there is none. */
// @implements GEN-2, QM-1
@model('message_bounds')
class ConfMessageBoundsModel extends DBModel {
  @column.bigint() n!: bigint;
  @column.bigint() first_at?: bigint;
  @column.bigint() last_at?: bigint;

  static since(at: bigint) {
    return this.withQuery({ sql: 'SELECT COUNT(*) AS n, MIN(sent_at) AS first_at, MAX(sent_at) AS last_at FROM conf_messages WHERE sent_at >= ?', params: [at] });
  }
}
// @implements MODEL-1
export const ConfMessageBounds = ConfMessageBoundsModel as typeof ConfMessageBoundsModel & ColumnsOf<ConfMessageBoundsModel>;

// @implements GEN-2
@model('conf_tags')
class ConfTagModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() post_id?: bigint;
  @column.text() label?: string;
}
// @implements MODEL-1
export const ConfTag = ConfTagModel as typeof ConfTagModel & ColumnsOf<ConfTagModel>;

/** The posts, read under caps the model sets for itself: 2 rows for a `find`, 1 for a relation. */
// @implements GEN-10, LIMIT-1
@model('conf_posts')
class ConfCappedPostModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() title?: string;
}
// @implements MODEL-1
export const ConfCappedPost = ConfCappedPostModel as typeof ConfCappedPostModel & ColumnsOf<ConfCappedPostModel>;
ConfCappedPost.setLimitConfig({ findHardLimit: 2, hasManyHardLimit: 1 });

/** A query with a parameter the call gives. */
// @implements GEN-2, QM-1
@model('derived')
class ConfPostsOfModel extends DBModel {
  @column.bigint() id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() title?: string;

  static of(authorId: bigint) {
    return this.withQuery(sql`SELECT id, author_id, title FROM conf_posts WHERE author_id = ${authorId}`);
  }
}
// @implements MODEL-1
export const ConfPostsOf = ConfPostsOfModel as typeof ConfPostsOfModel & ColumnsOf<ConfPostsOfModel>;

/** Computed columns: each author with the number and the newest of the post ids. Author 3 has no post. */
// @implements QM-1, COL-8
@model('derived')
class ConfAuthorTotalsModel extends DBModel {
  @column.bigint() id?: bigint;
  @column.bigint() posts?: bigint;
  @column.bigint() newest?: bigint;

  static QUERY = 'SELECT u.id, COUNT(p.id) AS posts, MAX(p.id) AS newest FROM conf_users u LEFT JOIN conf_posts p ON p.author_id = u.id GROUP BY u.id';
}
// @implements MODEL-1
export const ConfAuthorTotals = ConfAuthorTotalsModel as typeof ConfAuthorTotalsModel & ColumnsOf<ConfAuthorTotalsModel>;

/** A default filter, on every read and every write of existing rows. The seed archives notes 2 and 4. */
// @implements GEN-2, MODEL-3
@model('conf_notes', { filter: () => [[ConfNote.archived, 0]] })
class ConfNoteModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() body?: string;
  @column.bigint() archived?: bigint;
}
// @implements MODEL-1
export const ConfNote = ConfNoteModel as typeof ConfNoteModel & ColumnsOf<ConfNoteModel>;

/** A user, with the relations of one row that read a model with a default filter ({@link ConfNote}): the note of the user's own id, and the one the user wrote. */
// @implements GEN-2, REL-2, MODEL-3
@model('conf_users')
class ConfReaderModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;

  @belongsTo(() => [ConfReader.id, ConfNote.id])
  declare sameNote: Promise<ConfNoteModel | null>;

  @hasOne(() => [ConfReader.id, ConfNote.author_id])
  declare ownNote: Promise<ConfNoteModel | null>;

  @hasMany(() => [ConfReader.id, ConfNote.author_id], { order: () => ConfNote.id.asc() })
  declare ownNotes: Promise<ConfNoteModel[]>;
}
// @implements MODEL-1
export const ConfReader = ConfReaderModel as typeof ConfReaderModel & ColumnsOf<ConfReaderModel>;

/** Its items are those of its own group: the group is part of the key. */
/** The table of {@link ConfMember}, with no relation declared. */
// @implements GEN-2, REL-8
@model('conf_members')
class ConfPlainMemberModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() group_id?: bigint;
}
// @implements MODEL-1
export const ConfPlainMember = ConfPlainMemberModel as typeof ConfPlainMemberModel & ColumnsOf<ConfPlainMemberModel>;

// @implements GEN-2, REL-2
@model('conf_members')
class ConfMemberModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() group_id?: bigint;
  @hasMany(() => [[ConfMember.group_id, ConfItem.group_id], [ConfMember.id, ConfItem.member_id]], { order: () => ConfItem.id.asc() })
  declare items: Promise<ConfItemModel[]>;
  @hasOne(() => [ConfMember.id, ConfProfile.member_id], { order: () => ConfProfile.id.asc() })
  declare profile: Promise<ConfProfileModel | null>;
  @hasOne(() => [[ConfMember.group_id, ConfItem.group_id], [ConfMember.id, ConfItem.member_id]])
  declare item: Promise<ConfItemModel | null>;
  @hasMany(() => [[ConfMember.group_id, ConfItem.group_id], [ConfMember.id, ConfItem.member_id]], { order: () => ConfItem.id.desc(), limit: 1 })
  declare lastItems: Promise<ConfItemModel[]>;
  @hasMany(() => [ConfMember.id, ConfBadge.member_id], { order: () => ConfBadge.id.asc() })
  declare badges: Promise<ConfBadgeModel[]>;
  @hasMany(() => [ConfMember.id, ConfOtherItem.member_id], { order: () => ConfOtherItem.id.asc() })
  declare otherItems: Promise<ConfOtherItemModel[]>;
}
// @implements MODEL-1
export const ConfMember = ConfMemberModel as typeof ConfMemberModel & ColumnsOf<ConfMemberModel>;

/** A table of another schema: of another database of the server on MySQL, and of an attached one on SQLite. No vector reads it. */
// @implements GEN-2, MODEL-1
@model('scp_other.conf_badges')
class ConfBadgeModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() member_id?: bigint;
  @column.text() label?: string;
}
// @implements MODEL-1
export const ConfBadge = ConfBadgeModel as typeof ConfBadgeModel & ColumnsOf<ConfBadgeModel>;

/** The items in the database of another connection. No vector reads it. */
// @implements GEN-2, MDB-1
@model('conf_items', { connection: 'other' })
class ConfOtherItemModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() member_id?: bigint;
}
// @implements MODEL-1
export const ConfOtherItem = ConfOtherItemModel as typeof ConfOtherItemModel & ColumnsOf<ConfOtherItemModel>;

/** A member may have two: its profile is the first. */
// @implements GEN-2
@model('conf_profiles')
class ConfProfileModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() member_id?: bigint;
  @column.text() bio?: string;
  @column.bigint() mentor_id?: bigint | null;
  @belongsTo(() => [ConfProfile.mentor_id, ConfMember.id])
  declare mentor: Promise<ConfMemberModel | null>;
}
// @implements MODEL-1
export const ConfProfile = ConfProfileModel as typeof ConfProfileModel & ColumnsOf<ConfProfileModel>;

// @implements GEN-2
@model('conf_items')
class ConfItemModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() member_id?: bigint;
  @column.bigint() group_id?: bigint;

  @belongsTo(() => [[ConfItem.group_id, ConfMember.group_id], [ConfItem.member_id, ConfMember.id]])
  declare member: Promise<ConfMemberModel | null>;
}
// @implements MODEL-1
export const ConfItem = ConfItemModel as typeof ConfItemModel & ColumnsOf<ConfItemModel>;

/** A TIMESTAMP and a SMALLINT read back: the value each language's driver gives, as the declared type. */
// @implements GEN-2, COL-8, GEN-12
@model('conf_typed')
class ConfTypedModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.datetime() ts?: string;
  @column.bigint() flag?: bigint;
  @column.text() label?: string;
}
// @implements MODEL-1
export const ConfTyped = ConfTypedModel as typeof ConfTypedModel & ColumnsOf<ConfTypedModel>;

/** A primary key that is a string. */
// @implements GEN-2, GEN-5
@model('conf_docs')
class ConfDocModel extends DBModel {
  @column.text({ primaryKey: true }) doc_id?: string;
  @column.text() title?: string;
}
// @implements MODEL-1
export const ConfDoc = ConfDocModel as typeof ConfDocModel & ColumnsOf<ConfDocModel>;

/** A primary key of two columns. The seed has a line of the same `order_id`, which a half key would also match. */
// @implements GEN-2, GEN-5
@model('conf_lines')
class ConfLineModel extends DBModel {
  @column.bigint({ primaryKey: true }) order_id?: bigint;
  @column.bigint({ primaryKey: true }) line_no?: bigint;
  @column.text() sku?: string;
}
// @implements MODEL-1
export const ConfLine = ConfLineModel as typeof ConfLineModel & ColumnsOf<ConfLineModel>;

/** The lines of `conf_lines` of some keys, by a filter of two columns, of which one is of text. */
@model('conf_lines', { filter: () => [[[ConfPickedLine.order_id, ConfPickedLine.sku], [[10n, 'SKU-1'], [11n, 'SKU-x']]]] })
class ConfPickedLineModel extends DBModel {
  @column.bigint({ primaryKey: true }) order_id?: bigint;
  @column.bigint({ primaryKey: true }) line_no?: bigint;
  @column.text() sku?: string;
}
// @implements MODEL-1
export const ConfPickedLine = ConfPickedLineModel as typeof ConfPickedLineModel & ColumnsOf<ConfPickedLineModel>;

/** The lines as a query gives them: a name that is no table. */
@model('conf_line_views')
class ConfLineViewModel extends DBModel {
  static QUERY = 'SELECT order_id, line_no, sku FROM conf_lines';
  @column.bigint({ primaryKey: true }) order_id?: bigint;
  @column.bigint({ primaryKey: true }) line_no?: bigint;
  @column.text() sku?: string;
}
// @implements MODEL-1
export const ConfLineView = ConfLineViewModel as typeof ConfLineViewModel & ColumnsOf<ConfLineViewModel>;

// @implements GEN-2, COL-8
@model('conf_stamps')
class ConfStampModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.datetime() at?: string;
}
// @implements MODEL-1
export const ConfStamp = ConfStampModel as typeof ConfStampModel & ColumnsOf<ConfStampModel>;

/**
 * Relations keyed by a date-time. The keys of the seed differ only in the milliseconds and below: slots 1 and 2 by a
 * microsecond, slot 3 by a millisecond. All are in one room, so the composite key is told apart by the time alone.
 */
// @implements REL-1, COL-8
@model('conf_slots')
class ConfSlotModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.datetime() at?: string;
  @column.text() room?: string;

  @hasMany(() => [ConfSlot.at, ConfBooking.at], { order: () => ConfBooking.id.asc() })
  declare bookings: Promise<ConfBookingModel[]>;

  @hasMany(() => [[ConfSlot.at, ConfBooking.at], [ConfSlot.room, ConfBooking.room]], { order: () => ConfBooking.id.asc() })
  declare roomBookings: Promise<ConfBookingModel[]>;

  @hasMany(() => [[ConfSlot.at, ConfKeptBooking.at], [ConfSlot.room, ConfKeptBooking.room]], { order: () => ConfKeptBooking.id.asc(), where: () => [[`${ConfKeptBooking.id} < ?`, 13]] })
  declare keptBookings: Promise<ConfKeptBookingModel[]>;

  // Of a model of a query, whose columns have the types of the query: by an integer, a date-time, and that with a text.
  @hasMany(() => [ConfSlot.id, ConfQueriedBooking.slot_id], { order: () => ConfQueriedBooking.id.asc() })
  declare queriedById: Promise<ConfQueriedBookingModel[]>;
  @hasMany(() => [ConfSlot.at, ConfQueriedBooking.at], { order: () => ConfQueriedBooking.id.asc() })
  declare queriedByAt: Promise<ConfQueriedBookingModel[]>;
  @hasMany(() => [[ConfSlot.at, ConfQueriedBooking.at], [ConfSlot.room, ConfQueriedBooking.room]], { order: () => ConfQueriedBooking.id.asc() })
  declare queriedByRoom: Promise<ConfQueriedBookingModel[]>;
  @hasMany(() => [ConfSlot.at, ConfQueriedBooking.at], { order: () => ConfQueriedBooking.id.desc(), limit: 1 })
  declare lastQueriedByAt: Promise<ConfQueriedBookingModel[]>;
  @hasMany(() => [[ConfSlot.at, ConfQueriedBooking.at], [ConfSlot.room, ConfQueriedBooking.room]], { order: () => ConfQueriedBooking.id.desc(), limit: 1 })
  declare lastQueriedByRoom: Promise<ConfQueriedBookingModel[]>;
}
// @implements MODEL-1
export const ConfSlot = ConfSlotModel as typeof ConfSlotModel & ColumnsOf<ConfSlotModel>;

// @implements REL-1, COL-8
@model('conf_bookings')
class ConfBookingModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.datetime() at?: string;
  @column.text() room?: string;
}
// @implements MODEL-1
export const ConfBooking = ConfBookingModel as typeof ConfBookingModel & ColumnsOf<ConfBookingModel>;

/** The bookings with a default filter. */
// @implements REL-1, MODEL-3
@model('conf_bookings', { filter: () => [[`${ConfKeptBooking.id} > ?`, 11]] })
class ConfKeptBookingModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.datetime() at?: string;
  @column.text() room?: string;
}
// @implements MODEL-1
export const ConfKeptBooking = ConfKeptBookingModel as typeof ConfKeptBookingModel & ColumnsOf<ConfKeptBookingModel>;

/** A row whose relations are keyed on a column that is neither an integer nor a text. */
// @implements REL-1, REL-2, REL-8
@model('conf_switches')
class ConfSwitchModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.boolean() lit?: boolean;
  @column.float() level?: number;

  @hasMany(() => [ConfSwitch.lit, ConfLamp.lit], { order: () => ConfLamp.id.asc() })
  declare lampsByLit: Promise<ConfLampModel[]>;
  @hasMany(() => [ConfSwitch.level, ConfLamp.level], { order: () => ConfLamp.id.asc() })
  declare lampsByLevel: Promise<ConfLampModel[]>;
  @hasMany(() => [[ConfSwitch.lit, ConfLamp.lit], [ConfSwitch.level, ConfLamp.level]], { order: () => ConfLamp.id.asc() })
  declare lampsByBoth: Promise<ConfLampModel[]>;
  /** Two lamps are of one key, and the last is read. */
  @hasMany(() => [[ConfSwitch.lit, ConfLamp.lit], [ConfSwitch.level, ConfLamp.level]], { order: () => ConfLamp.id.desc(), limit: 1 })
  declare lastLampByBoth: Promise<ConfLampModel[]>;
}
// @implements MODEL-1
export const ConfSwitch = ConfSwitchModel as typeof ConfSwitchModel & ColumnsOf<ConfSwitchModel>;

// @implements MODEL-1
@model('conf_lamps')
class ConfLampModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.boolean() lit?: boolean;
  @column.float() level?: number;
}
// @implements MODEL-1
export const ConfLamp = ConfLampModel as typeof ConfLampModel & ColumnsOf<ConfLampModel>;

/** Named by words that a language, or the code it calls, has for something else: the model, the table, the columns and the relations. */
// @implements MODEL-1, REL-1, REL-2
@model('func')
class OptionModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() type?: string;
  @column.bigint() fn?: bigint;
  @column.text() self?: string;
  @column.text() class?: string;
  @column.text() def?: string | null;
  @column.text() lambda?: string;
  @column.text() echo?: string;
  @column.text() err?: string;
  @column.text() ctx?: string;

  @hasMany(() => [Option.id, Result.fn], { order: () => Result.id.asc() })
  declare return: Promise<ResultModel[]>;
  @hasMany(() => [[Option.id, Result.fn], [Option.type, Result.nil]], { order: () => Result.id.asc() })
  declare match: Promise<ResultModel[]>;
  @hasOne(() => [Option.fn, Result.id])
  declare async: Promise<ResultModel | null>;
}
// @implements MODEL-1
export const Option = OptionModel as typeof OptionModel & ColumnsOf<OptionModel>;

// @implements MODEL-1, REL-2
@model('impl')
class ResultModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() fn?: bigint;
  @column.text() nil?: string;
  @column.text() super?: string;
  @column.text() this?: string;
  @column.text() params?: string;

  @belongsTo(() => [Result.fn, Option.id])
  declare yield: Promise<OptionModel | null>;
}
// @implements MODEL-1
export const Result = ResultModel as typeof ResultModel & ColumnsOf<ResultModel>;

/** The key, and the keys of the relations, are such words too, and `class_` is not `class`. */
// @implements MODEL-1, REL-1
@model('trait')
class VecModel extends DBModel {
  @column.text({ primaryKey: true }) class?: string;
  @column.text() class_?: string;
  @column.text() class__?: string;
  @column.text() input?: string;
  @column.text() handlers?: string;
  @column.text() global?: string;
  @column.text() property?: string | null;

  @hasMany(() => [Vec.class, List.class], { order: () => List.id.asc() })
  declare import: Promise<ListModel[]>;
  @hasMany(() => [[Vec.class, List.class], [Vec.class_, List.this]], { order: () => List.id.asc() })
  declare from: Promise<ListModel[]>;
}
// @implements MODEL-1
export const Vec = VecModel as typeof VecModel & ColumnsOf<VecModel>;

// @implements MODEL-1, REL-2
@model('pass')
class ListModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() class?: string;
  @column.text() this?: string;

  @belongsTo(() => [List.class, Vec.class])
  declare is: Promise<VecModel | null>;
}
// @implements MODEL-1
export const List = ListModel as typeof ListModel & ColumnsOf<ListModel>;

/** The keys of the JSON column are such words. */
// @implements MODEL-1, GEN-12-4
@model('conf_routes')
class EnumModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.json<Route>() doc?: Route;
}
// @implements MODEL-1
export const Enum = EnumModel as typeof EnumModel & ColumnsOf<EnumModel>;

/** A row whose keys the database takes for those of its children, though the two are not written alike. */
// @implements REL-1, REL-2, REL-8
@model('conf_payers')
class ConfPayerModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.decimal() amount?: string;
  @column.datetime() at?: string;
  @column.text() code?: string;
  @column.uuid() uid?: string;
  @column.text() word?: string;
  @column.text() exact?: string;
  @column.bigint() part?: bigint;

  @hasMany(() => [ConfPayer.amount, ConfPayment.amount], { order: () => ConfPayment.id.asc() })
  declare paidByAmount: Promise<ConfPaymentModel[]>;
  @hasMany(() => [ConfPayer.at, ConfPayment.at], { order: () => ConfPayment.id.asc() })
  declare paidByAt: Promise<ConfPaymentModel[]>;
  @hasMany(() => [ConfPayer.code, ConfPayment.code], { order: () => ConfPayment.id.asc() })
  declare paidByCode: Promise<ConfPaymentModel[]>;
  @hasMany(() => [ConfPayer.uid, ConfPayment.uid], { order: () => ConfPayment.id.asc() })
  declare paidByUid: Promise<ConfPaymentModel[]>;
  @hasMany(() => [ConfPayer.word, ConfPayment.word], { order: () => ConfPayment.id.asc() })
  declare paidByWord: Promise<ConfPaymentModel[]>;
  @hasMany(() => [ConfPayer.exact, ConfPayment.exact], { order: () => ConfPayment.id.asc() })
  declare paidByExact: Promise<ConfPaymentModel[]>;
  @hasMany(() => [[ConfPayer.amount, ConfPayment.amount], [ConfPayer.at, ConfPayment.at]], { order: () => ConfPayment.id.asc() })
  declare paidByAmountAndAt: Promise<ConfPaymentModel[]>;
  @hasMany(() => [[ConfPayer.part, ConfPayment.part], [ConfPayer.word, ConfPayment.word]], { order: () => ConfPayment.id.asc() })
  declare paidByPartAndWord: Promise<ConfPaymentModel[]>;
  @hasMany(() => [ConfPayer.word, ConfPayment.word], { order: () => ConfPayment.id.desc(), limit: 1 })
  declare lastPaidByWord: Promise<ConfPaymentModel[]>;
}
// @implements MODEL-1
export const ConfPayer = ConfPayerModel as typeof ConfPayerModel & ColumnsOf<ConfPayerModel>;

// @implements MODEL-1
@model('conf_payments')
class ConfPaymentModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.decimal() amount?: string;
  @column.datetime() at?: string;
  @column.text() code?: string;
  @column.uuid() uid?: string;
  @column.text() word?: string;
  @column.text() exact?: string;
  @column.bigint() part?: bigint;

  @belongsTo(() => [ConfPayment.word, ConfPayer.word])
  declare payerByWord: Promise<ConfPayerModel | null>;
}
// @implements MODEL-1
export const ConfPayment = ConfPaymentModel as typeof ConfPaymentModel & ColumnsOf<ConfPaymentModel>;

/** The bookings by a query, which binds a value and has the slot of each as its number from 1. */
// @implements REL-1, QM-1
@model('queried_bookings')
class ConfQueriedBookingModel extends DBModel {
  @column.bigint() id?: bigint;
  @column.bigint() slot_id?: bigint;
  @column.datetime() at?: string;
  @column.text() room?: string;

  static QUERY = sql`SELECT id, id - 10 AS slot_id, at, room FROM conf_bookings WHERE id < ${100n}`;
}
// @implements MODEL-1
export const ConfQueriedBooking = ConfQueriedBookingModel as typeof ConfQueriedBookingModel & ColumnsOf<ConfQueriedBookingModel>;

/** Every column but the key has another name than its property. */
// @implements COL-5
@model('conf_accounts')
class ConfAccountModel extends DBModel {
  @column.bigint({ primaryKey: true, columnName: 'account_id' }) id?: bigint;
  @column.text('mail_addr') email?: string;
  @column.text({ columnName: 'display_name' }) name?: string;
  // A column whose name is that of a property every JavaScript object has.
  @column.text('constructor') origin?: string;
}
// @implements MODEL-1
export const ConfAccount = ConfAccountModel as typeof ConfAccountModel & ColumnsOf<ConfAccountModel>;

/** What the conditions are tried on: the seed has rows that hold for all of them, and one for each condition that only it excludes. */
// @implements COND-10, COND-8
@model('conf_parts')
class ConfPartModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() width?: bigint;
  @column.bigint() height?: bigint;
  @column.bigint() depth?: bigint;
  @column.text() name?: string;
  @column.text() kind?: string;
  @column.text() gone?: string;
  @column.text() seen?: string;
  @column.boolean() active?: boolean;
  @column.boolean() archived?: boolean;
}
// @implements MODEL-1
export const ConfPart = ConfPartModel as typeof ConfPartModel & ColumnsOf<ConfPartModel>;

/** Texts that hold `%`, `_` and `\`. The table is empty: a `\` in a SQL string is not the same text on every database. */
// @implements COND-4
@model('conf_phrases')
class ConfPhraseModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() body?: string;
}
// @implements MODEL-1
export const ConfPhrase = ConfPhraseModel as typeof ConfPhraseModel & ColumnsOf<ConfPhraseModel>;

/** Read from one table in an order and with columns of its own, and written to another. */
// @implements MODEL-2
@model('conf_entries', { order: () => ConfEntry.created_at.desc(), select: 'id, title', updateTable: 'conf_entries_written' })
class ConfEntryModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() title?: string;
  @column.text() created_at?: string;
}
// @implements MODEL-1
export const ConfEntry = ConfEntryModel as typeof ConfEntryModel & ColumnsOf<ConfEntryModel>;

/** The authors of the posts, each once. */
// @implements MODEL-2
@model('conf_posts', { select: 'author_id', group: () => ConfPostAuthor.author_id, order: () => ConfPostAuthor.author_id.asc() })
class ConfPostAuthorModel extends DBModel {
  @column.bigint() author_id?: bigint;
}
// @implements MODEL-1
export const ConfPostAuthor = ConfPostAuthorModel as typeof ConfPostAuthorModel & ColumnsOf<ConfPostAuthorModel>;

/** The posts, the newest first. */
// @implements MODEL-2
@model('conf_posts', { select: 'id, author_id', order: () => ConfNewPost.created_at.desc() })
class ConfNewPostModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() created_at?: string;
}
// @implements MODEL-1
export const ConfNewPost = ConfNewPostModel as typeof ConfNewPostModel & ColumnsOf<ConfNewPostModel>;

/** Its relations read models with an order and a group of their own, which a relation has with it unless it writes an order, or a limit. */
// @implements MODEL-2, REL-3
@model('conf_users', { select: 'id' })
class ConfWriterModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;

  @hasMany(() => [ConfWriter.id, ConfNewPost.author_id])
  declare newPosts: Promise<ConfNewPostModel[]>;
  @hasMany(() => [ConfWriter.id, ConfNewPost.author_id], { order: () => ConfNewPost.id.asc() })
  declare oldPosts: Promise<ConfNewPostModel[]>;
  @hasMany(() => [ConfWriter.id, ConfNewPost.author_id], { order: () => ConfNewPost.id.asc(), limit: 1 })
  declare firstPost: Promise<ConfNewPostModel[]>;
  @hasOne(() => [ConfWriter.id, ConfNewPost.author_id])
  declare newPost: Promise<ConfNewPostModel | null>;
  @hasMany(() => [ConfWriter.id, ConfPostAuthor.author_id])
  declare asAuthor: Promise<ConfPostAuthorModel[]>;
  @hasMany(() => [ConfWriter.id, ConfPostAuthor.author_id], { order: () => ConfPostAuthor.author_id.desc() })
  declare asLastAuthor: Promise<ConfPostAuthorModel[]>;
}
// @implements MODEL-1
export const ConfWriter = ConfWriterModel as typeof ConfWriterModel & ColumnsOf<ConfWriterModel>;

/** Its columns but the key are of one type, one has a capital and one is a word of Python: ordered by name, none stays where it is declared. */
// @implements MODEL-1, REL-1, GEN-7, QM-1
@model('queried_shelves')
class ConfShelfModel extends DBModel {
  @column.text() zone?: string | null;
  @column.text() Body?: string;
  @column.bigint() id?: bigint;
  @column.text() class?: string;
  @column.text() area?: string | null;
  @column.text() code?: string;

  static QUERY = sql`SELECT zone, body AS "Body", id, kind AS class, area, code FROM conf_shelves`;

  @hasMany(() => [ConfShelf.id, ConfTag.post_id], { order: () => ConfTag.id.asc() })
  declare labels: Promise<ConfTagModel[]>;
}
// @implements MODEL-1
export const ConfShelf = ConfShelfModel as typeof ConfShelfModel & ColumnsOf<ConfShelfModel>;

/** Two models of the same columns and the same relation, each of a table of its own. */
// @implements MODEL-1, REL-1, GEN-7
@model('conf_mates')
class ConfMateModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() team?: bigint;

  @hasMany(() => [ConfMate.team, ConfMate.team], { order: () => ConfMate.id.asc() })
  declare pals: Promise<ConfMateModel[]>;
}
// @implements MODEL-1
export const ConfMate = ConfMateModel as typeof ConfMateModel & ColumnsOf<ConfMateModel>;

// @implements MODEL-1, REL-1, GEN-7
@model('conf_old_mates')
class ConfOldMateModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() team?: bigint;

  @hasMany(() => [ConfOldMate.team, ConfOldMate.team], { order: () => ConfOldMate.id.asc() })
  declare pals: Promise<ConfOldMateModel[]>;
}
// @implements MODEL-1
export const ConfOldMate = ConfOldMateModel as typeof ConfOldMateModel & ColumnsOf<ConfOldMateModel>;

/** Its key is bytes, which may be null; that of a relation is these, or these and a number. */
// @implements MODEL-1, REL-1, GEN-12-5
@model('conf_tokens')
class ConfTokenModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.passthrough() token?: Uint8Array | null;
  @column.bigint() part?: bigint;

  @hasMany(() => [ConfToken.token, ConfTokenUse.token], { order: () => ConfTokenUse.id.asc() })
  declare tokenUses: Promise<ConfTokenUseModel[]>;
  @hasMany(() => [ConfToken.token, ConfTokenUse.token], { order: () => ConfTokenUse.id.desc(), limit: 1 })
  declare lastTokenUse: Promise<ConfTokenUseModel[]>;
  @hasMany(() => [[ConfToken.token, ConfTokenUse.token], [ConfToken.part, ConfTokenUse.part]], { order: () => ConfTokenUse.id.asc() })
  declare partUses: Promise<ConfTokenUseModel[]>;
  @hasMany(() => [[ConfToken.token, ConfTokenUse.token], [ConfToken.part, ConfTokenUse.part]], { order: () => ConfTokenUse.id.desc(), limit: 1 })
  declare lastPartUse: Promise<ConfTokenUseModel[]>;
}
// @implements MODEL-1
export const ConfToken = ConfTokenModel as typeof ConfTokenModel & ColumnsOf<ConfTokenModel>;

// @implements MODEL-1, REL-2, GEN-12-5
@model('conf_token_uses')
class ConfTokenUseModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.passthrough() token?: Uint8Array | null;
  @column.bigint() part?: bigint;

  @belongsTo(() => [ConfTokenUse.token, ConfToken.token])
  declare tokenOf: Promise<ConfTokenModel | null>;
}
// @implements MODEL-1
export const ConfTokenUse = ConfTokenUseModel as typeof ConfTokenUseModel & ColumnsOf<ConfTokenUseModel>;

// @implements COND-2
const taggedPosts = sql`SELECT ${ConfTag.post_id} FROM ${ConfTag} WHERE ${ConfTag.label} IN (${['greeting', 'first']}) OR ${ConfTag.label} = ${'world'}`;

/** The newest post with a tag, and who wrote it: a query of every kind of value a `sql` template takes. */
// @implements COND-2, QM-1
@model('conf_newest_tagged')
class ConfNewestTaggedModel extends DBModel {
  @column.bigint() id?: bigint;
  @column.text() author?: string;
  @column.text() note?: string;

  static QUERY = sql`SELECT ${sql.ref(ConfPost.id)} AS id, ${sql.ref(ConfUser.name)} AS author, ${null} AS note FROM ${ConfPost} JOIN ${ConfUser} ON ${sql.ref(ConfUser.id)} = ${sql.ref(ConfPost.author_id)} WHERE ${sql.ref(ConfPost.id)} IN (${taggedPosts}) ORDER BY ${sql.ref(ConfPost.id)} ${sql.raw('DESC')} LIMIT 1`;
}
// @implements MODEL-1
export const ConfNewestTagged = ConfNewestTaggedModel as typeof ConfNewestTaggedModel & ColumnsOf<ConfNewestTaggedModel>;

/** `name` is declared to hold no null, and the seed has a row where it does. */
// @implements GEN-16
@model('conf_names')
class ConfNameModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name!: string;
}
// @implements MODEL-1
export const ConfName = ConfNameModel as typeof ConfNameModel & ColumnsOf<ConfNameModel>;

// @implements MODEL-1, GEN-12-4
@model('conf_cards')
class ConfCardModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.json<Card>() doc?: Card;
}
// @implements MODEL-1, GEN-12-4
export const ConfCard = ConfCardModel as typeof ConfCardModel & ColumnsOf<ConfCardModel>;

/** Documents of any kind, and rows without one. */
// @implements MODEL-1, GEN-12-4
@model('conf_papers')
class ConfPaperModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.json<unknown>() doc?: unknown;
}
// @implements MODEL-1, GEN-12-4
export const ConfPaper = ConfPaperModel as typeof ConfPaperModel & ColumnsOf<ConfPaperModel>;

// @implements MODEL-1, GEN-12-5
@model('conf_files')
class ConfFileModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.passthrough() body?: Uint8Array | null;
}
// @implements MODEL-1, GEN-12-5
export const ConfFile = ConfFileModel as typeof ConfFileModel & ColumnsOf<ConfFileModel>;

/** Bytes in the key. */
// @implements MODEL-1, GEN-12-5
@model('conf_blobs')
class ConfBlobModel extends DBModel {
  @column.passthrough({ primaryKey: true }) data?: Uint8Array;
  @column.bigint({ primaryKey: true }) part?: bigint;
  @column.text() note?: string;
}
// @implements MODEL-1, GEN-12-5
export const ConfBlob = ConfBlobModel as typeof ConfBlobModel & ColumnsOf<ConfBlobModel>;

/** Every column but the key has a default of the database, and may be null. */
// @implements COND-6
@model('conf_settings')
class ConfSettingModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() label?: string;
  @column.text() note?: string;
  @column.bigint() amount?: bigint;
}
// @implements MODEL-1
export const ConfSetting = ConfSettingModel as typeof ConfSettingModel & ColumnsOf<ConfSettingModel>;

/** A text that is a primary key, and the key of a relation. */
// @implements COND-1, REL-2
@model('conf_words')
class ConfWordModel extends DBModel {
  @column.text({ primaryKey: true }) word?: string;
  @column.bigint() id?: bigint;
  @column.text() note?: string;
  @hasMany(() => [ConfWord.word, ConfWordUse.word], { order: () => ConfWordUse.id.asc() })
  declare uses: Promise<ConfWordUseModel[]>;
}
// @implements MODEL-1
export const ConfWord = ConfWordModel as typeof ConfWordModel & ColumnsOf<ConfWordModel>;

// @implements REL-2
@model('conf_word_uses')
class ConfWordUseModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() word?: string;
}
// @implements MODEL-1
export const ConfWordUse = ConfWordUseModel as typeof ConfWordUseModel & ColumnsOf<ConfWordUseModel>;

/** The users, with no relation declared. */
// @implements MODEL-1
@model('conf_users')
class ConfPlainUserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
  @column.bigint() post_count?: bigint;
}
// @implements MODEL-1
export const ConfPlainUser = ConfPlainUserModel as typeof ConfPlainUserModel & ColumnsOf<ConfPlainUserModel>;

/** A relation whose key may be null: one of the names is. */
// @implements REL-2
@model('conf_names')
class ConfLinkModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
  @belongsTo(() => [ConfLink.name, ConfUser.name])
  declare user: Promise<ConfUserModel | null>;
}
// @implements MODEL-1
export const ConfLink = ConfLinkModel as typeof ConfLinkModel & ColumnsOf<ConfLinkModel>;

/** The posts without the column `title` of the table. */
// @implements MODEL-1
@model('conf_posts')
class ConfTableTitleModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() status?: string;
  @column.text() created_at?: string;
}
// @implements MODEL-1
export const ConfTableTitle = ConfTableTitleModel as typeof ConfTableTitleModel & ColumnsOf<ConfTableTitleModel>;

/** The posts with a column the table does not have (`subtitle`). */
// @implements MODEL-1
@model('conf_posts')
class ConfModelSubtitleModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() title?: string;
  @column.text() status?: string;
  @column.text() created_at?: string;
  @column.text() subtitle?: string;
}
// @implements MODEL-1
export const ConfModelSubtitle = ConfModelSubtitleModel as typeof ConfModelSubtitleModel & ColumnsOf<ConfModelSubtitleModel>;

/** A column of each kind, all but the key nullable. */
// @implements COL-8, GEN-12
@model('conf_column_samples')
class ConfColumnSampleModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() n?: bigint | null;
  @column.text() body?: string | null;
  @column.float() ratio?: number | null;
  @column.decimal() amount?: string | null;
  @column.boolean() flag?: boolean | null;
  @column.datetime() at?: string | null;
  @column.date() day?: string | null;
  @column.uuid() uid?: string | null;
  @column.json<SampleData>() data?: SampleData | null;
  @column.stringArray() texts?: string[] | null;
  @column.intArray() ints?: number[] | null;
  @column.numericArray() numbers?: (number | null)[] | null;
  @column.booleanArray() flags?: (boolean | null)[] | null;
  @column.datetimeArray() times?: (string | null)[] | null;
  @column.passthrough() raw?: unknown;
}
// @implements MODEL-1
export const ConfColumnSample = ConfColumnSampleModel as typeof ConfColumnSampleModel & ColumnsOf<ConfColumnSampleModel>;

/** A key of a large integer and a time. */
// @implements COL-8, GEN-5
@model('conf_key_samples')
class ConfKeySampleModel extends DBModel {
  @column.bigint({ primaryKey: true }) n?: bigint;
  @column.datetime({ primaryKey: true }) at?: string;
}
// @implements MODEL-1
export const ConfKeySample = ConfKeySampleModel as typeof ConfKeySampleModel & ColumnsOf<ConfKeySampleModel>;

/** A key and a column of 64-bit integers; both columns but the key may be null. */
// @implements CRUD-6, COL-8
@model('conf_bigs')
class ConfBigModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() n?: bigint | null;
  @column.text() body?: string | null;
}
// @implements MODEL-1
export const ConfBig = ConfBigModel as typeof ConfBigModel & ColumnsOf<ConfBigModel>;

/** Every kind of relation, each on a key of one column and on one of two; the columns of the keys may be null. */
// @implements REL-1, REL-2
@model('conf_boxes')
class ConfBoxModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() owner_id?: bigint;
  @column.bigint() room?: bigint;
  @column.bigint() spot?: bigint;

  @belongsTo(() => [ConfBox.owner_id, ConfOwner.id])
  declare owner: Promise<ConfOwnerModel | null>;

  @belongsTo(() => [[ConfBox.room, ConfPlace.room], [ConfBox.spot, ConfPlace.spot]])
  declare place: Promise<ConfPlaceModel | null>;

  @hasOne(() => [ConfBox.owner_id, ConfSeal.owner_id])
  declare ownerSeal: Promise<ConfSealModel | null>;

  @hasOne(() => [[ConfBox.room, ConfSeal.room], [ConfBox.spot, ConfSeal.spot]])
  declare placeSeal: Promise<ConfSealModel | null>;

  @hasMany(() => [ConfBox.owner_id, ConfNote.author_id], { order: () => ConfNote.id.asc() })
  declare ownerNotes: Promise<ConfNoteModel[]>;

  @hasMany(() => [[ConfBox.room, ConfLine.order_id], [ConfBox.spot, ConfLine.line_no]], { order: () => ConfLine.line_no.asc() })
  declare placeLines: Promise<ConfLineModel[]>;
}
// @implements MODEL-1
export const ConfBox = ConfBoxModel as typeof ConfBoxModel & ColumnsOf<ConfBoxModel>;

/** The same table, with no relation. */
// @implements MODEL-1
@model('conf_boxes')
class ConfPlainBoxModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() owner_id?: bigint;
  @column.bigint() room?: bigint;
  @column.bigint() spot?: bigint;
}
// @implements MODEL-1
export const ConfPlainBox = ConfPlainBoxModel as typeof ConfPlainBoxModel & ColumnsOf<ConfPlainBoxModel>;

// @implements REL-2
@model('conf_owners')
class ConfOwnerModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
}
// @implements MODEL-1
export const ConfOwner = ConfOwnerModel as typeof ConfOwnerModel & ColumnsOf<ConfOwnerModel>;

// @implements REL-2
@model('conf_places')
class ConfPlaceModel extends DBModel {
  @column.bigint({ primaryKey: true }) room?: bigint;
  @column.bigint({ primaryKey: true }) spot?: bigint;
  @column.text() name?: string;
}
// @implements MODEL-1
export const ConfPlace = ConfPlaceModel as typeof ConfPlaceModel & ColumnsOf<ConfPlaceModel>;

// @implements REL-2
@model('conf_seals')
class ConfSealModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() owner_id?: bigint;
  @column.bigint() room?: bigint;
  @column.bigint() spot?: bigint;
}
// @implements MODEL-1
export const ConfSeal = ConfSealModel as typeof ConfSealModel & ColumnsOf<ConfSealModel>;

/** How many tags one statement of {@link Conformance.relabelTagsInSlices} writes. */
// @implements CRUD-8
const TAGS_PER_WRITE = 2;

// @implements GEN-11
interface TagRow { id: bigint; post_id: bigint; label: string | null }
// @implements GEN-11
interface TagLabel { id: bigint; label: string }
// @implements GEN-11
interface TagDraft { id: bigint; post_id: bigint | null; label: string }
// @implements GEN-11
interface NoteBody { id: bigint; body: string | null }
// @implements GEN-11
interface NoteMove { author_id: bigint; id?: bigint; archived?: bigint; body: string }
// @implements GEN-11
interface TagMove { label: string; id: bigint }
// @implements GEN-11
interface StampRow { id: bigint; at: string }
// @implements GEN-11
interface LineRow { order_id: bigint; line_no: bigint }
// @implements GEN-11
interface PhraseRow { id: bigint; body: string }
// @implements MODEL-1
interface CountedUser { id: bigint; name: string | null; post_count?: bigint }
// @implements MODEL-1
interface TagChange { id: bigint; label?: string }
// @implements MODEL-1
interface AccountChange { id: bigint; email: string; name?: string; origin?: string }
// @implements MODEL-1
interface SettingRow { id: bigint; label?: string; amount?: bigint }
// @implements MODEL-1
interface SettingChange { id: bigint; note: string | null; label?: string; amount?: bigint }
// @implements MODEL-1
interface WordRow { word: string; id: bigint; note: string }
// @implements MODEL-1
interface WordUseRow { id: bigint; word: string }
// @implements MODEL-1, GEN-12-4
interface Place { city: string; zip?: string }
// @implements MODEL-1, GEN-12-4
interface Card { title: string; phone?: string; mark?: string | null; place?: Place }
// @implements GEN-12-4
interface Route { class: string; from: string | null }
// @implements MODEL-1, GEN-12-4
interface CardRow { id: bigint; doc: Card }
// @implements MODEL-1
interface BigRow { id: bigint; n: bigint | null; body: string | null }
// @implements MODEL-1, GEN-12-4
interface SampleItem { flag?: boolean; label?: string }
// @implements MODEL-1, GEN-12-4
interface SampleData { items?: (SampleItem | null)[] }
// @implements MODEL-1
interface ColumnSampleRow {
  id: bigint;
  n: bigint | null;
  body: string | null;
  ratio: Float | null;
  amount: string | null;
  flag: boolean | null;
  at: string | null;
  day: string | null;
  uid: string | null;
  data: SampleData | null;
  texts: (string | null)[] | null;
  ints: (Int | null)[] | null;
  numbers: (Float | null)[] | null;
  flags: (boolean | null)[] | null;
  times: (string | null)[] | null;
  raw: string | null;
}
// @implements MODEL-1
interface ArraysRow {
  id: bigint;
  texts: string[] | null;
  ints: Int[] | null;
  numbers: (Float | null)[] | null;
  flags: (boolean | null)[] | null;
  times: (string | null)[] | null;
}
// @implements MODEL-1
interface KeyRow { n: bigint; at: string }
// @implements MODEL-1, GEN-12-4
interface PaperNotes { body?: string }
// @implements MODEL-1, GEN-12-4
interface PaperPart { name: string; notes: PaperNotes; sizes: Float[] }
// @implements MODEL-1, GEN-12-4
interface Paper { title: string; part: PaperPart; notes: PaperNotes; tags: string[]; size: Float; serial: string; shown: boolean; closed: boolean; mark: string | null }
// @implements MODEL-1, GEN-12-4
interface PaperRow { id: bigint; doc: Paper | null }

/** Its key is a DECIMAL with a fraction, which every database writes alike; its uses are of one key, two, and the last. */
// @implements SQL-2, REL-1
@model('conf_rate_uses')
class ConfRateUseModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.decimal() rate_k?: string;
  @column.bigint() g?: bigint;
  @column.text() name?: string;
}
// @implements MODEL-1
export const ConfRateUse = ConfRateUseModel as typeof ConfRateUseModel & ColumnsOf<ConfRateUseModel>;

// @implements SQL-2, REL-1
@model('conf_rates')
class ConfRateModel extends DBModel {
  @column.decimal({ primaryKey: true }) k?: string;
  @column.bigint() g?: bigint;
  @column.text() name?: string;
  @hasMany(() => [ConfRate.k, ConfRateUse.rate_k], { order: () => ConfRateUse.id.asc() })
  declare uses: Promise<ConfRateUseModel[]>;
  @hasMany(() => [[ConfRate.g, ConfRateUse.g], [ConfRate.k, ConfRateUse.rate_k]], { order: () => ConfRateUse.id.asc() })
  declare groupUses: Promise<ConfRateUseModel[]>;
  @hasMany(() => [ConfRate.k, ConfRateUse.rate_k], { order: () => ConfRateUse.id.desc(), limit: 1 })
  declare lastUse: Promise<ConfRateUseModel[]>;
}
// @implements MODEL-1
export const ConfRate = ConfRateModel as typeof ConfRateModel & ColumnsOf<ConfRateModel>;

/** Four columns have the names of columns of its notes, which are of other types there. */
// @implements COND-5, SQL-2
@model('conf_lots')
class ConfLotModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() code?: bigint;
  @column.bigint() due?: bigint;
  @column.bigint() at?: bigint;
  @column.bigint() flag?: bigint;
}
// @implements MODEL-1
export const ConfLot = ConfLotModel as typeof ConfLotModel & ColumnsOf<ConfLotModel>;

// @implements COND-5, SQL-2
@model('conf_lot_notes')
class ConfLotNoteModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() lot_id?: bigint;
  @column.text() code?: string;
  @column.date() due?: string;
  @column.datetime() at?: string;
  @column.boolean() flag?: boolean;
}
// @implements MODEL-1
export const ConfLotNote = ConfLotNoteModel as typeof ConfLotNoteModel & ColumnsOf<ConfLotNoteModel>;

/** Texts that are numbers, begin with one or are none, and those a boolean is written as: '1' and '0', 'true' and 'false' on PostgreSQL, and '1.0' and '0.0' by TypeScript on SQLite. */
// @implements COND-1, SQL-2
@model('conf_labels')
class ConfLabelModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() kind?: string;
  @column.text() label?: string;
}
// @implements MODEL-1
export const ConfLabel = ConfLabelModel as typeof ConfLabelModel & ColumnsOf<ConfLabelModel>;

/** Its key is a DECIMAL of more digits than a DECIMAL(65,30) holds. */
// @implements SQL-2, COL-3
@model('conf_sums')
class ConfSumModel extends DBModel {
  @column.decimal({ primaryKey: true }) id?: string;
  @column.text() name?: string;
}
// @implements MODEL-1
export const ConfSum = ConfSumModel as typeof ConfSumModel & ColumnsOf<ConfSumModel>;

// @implements GEN-1, GEN-2
export class Conformance {
  // ── reads ────────────────────────────────────────────────────────────────────────────────────

  // @implements GEN-2, CRUD-1
  @behavior static async posts(authorId: bigint) {
    return await ConfPost.find([[ConfPost.author_id, authorId]], { order: ConfPost.id.asc() });
  }

  /** On SQLite the lock is a statement before the read. */
  // @implements CRUD-9
  @behavior static async postsForUpdate(id: bigint) {
    return await ConfPost.find([[ConfPost.id, id]], { forUpdate: true });
  }
  // @implements CRUD-9
  @behavior static async postsByIdsForUpdate(ids: bigint[]) {
    return await ConfPost.findById({ values: ids.map((id) => [id]) }, { order: ConfPost.id.asc(), forUpdate: true });
  }

  /** On PostgreSQL and MySQL, as postsForUpdate. */
  // @implements CRUD-9
  @behavior static async postsForShare(id: bigint) {
    return await ConfPost.find([[ConfPost.id, id]], { forShare: true });
  }

  /** A `limit` of its own: `findHardLimit` does not apply. */
  // @implements GEN-10, LIMIT-1
  @behavior static async postsTop() {
    return await ConfPost.find([], { order: ConfPost.id.asc(), limit: 2 });
  }

  /** A page written in the method: its two numbers are in the statement, not bound. */
  // @implements COND-3, GEN-10
  @behavior static async postsFrom() {
    return await ConfPost.find([], { order: ConfPost.id.asc(), limit: 2, offset: 1 });
  }

  // @implements COND-3, GEN-11
  @behavior static async page(limit: Int, offset: Int) {
    return await ConfPost.find([], { select: 'id, title', order: ConfPost.id.asc(), limit, offset });
  }

  /** Without a size or a start, its clause is not in the statement; without a size, `findHardLimit` applies. */
  // @implements COND-3, GEN-4, GEN-10
  @behavior static async pageGiven(limit?: Int, offset?: Int) {
    return await ConfPost.find([], { select: 'id, title', order: ConfPost.id.asc(), limit, offset });
  }

  // @implements GEN-14
  @behavior static async selectUpper() {
    return await ConfPost.find([], { select: 'id, UPPER(title) AS title', order: ConfPost.id.asc() });
  }

  // @implements GEN-14
  @behavior static async selectRenamed() {
    return await ConfPost.find([], { select: 'id, status AS title', order: ConfPost.id.asc() });
  }

  // @implements GEN-14
  @behavior static async selectCoalesced() {
    return await ConfPost.find([], { select: 'id, COALESCE(status, title) AS title', order: ConfPost.id.asc() });
  }

  // @implements GEN-14
  @behavior static async selectDistinct() {
    return await ConfPost.find([], { select: 'DISTINCT status', order: ConfPost.status.asc() });
  }

  // @implements GEN-14
  @behavior static async selectTableStar() {
    return await ConfPost.find([], { select: 'conf_posts.*', order: ConfPost.id.asc() });
  }

  // @implements GEN-14
  @behavior static async selectSpaced() {
    return await ConfPost.find([], { select: 'id ,  title', order: ConfPost.id.asc() });
  }

  // @implements GEN-14
  @behavior static async selectJoined() {
    return await ConfPost.find([], { select: 'conf_users.id, conf_posts.id, conf_posts.title', join: 'INNER JOIN conf_users ON conf_users.id = conf_posts.author_id', order: 'conf_posts.id' });
  }

  // @implements SQL-2
  @behavior static async postsByIds(ids: bigint[]) {
    return await ConfPost.find([[ConfPost.id, ids]], { select: 'id, title', order: ConfPost.id.asc() });
  }

  /** `findById` takes the options of `find`; both tables have an `id`. */
  // @implements CRUD-1
  @behavior static async postsByIdsJoined(ids: bigint[], limit: Int) {
    return await ConfPost.findById(
      { values: ids.map((id) => [id]) },
      { select: 'conf_posts.id, conf_posts.title', join: 'INNER JOIN conf_users ON conf_users.id = conf_posts.author_id', order: 'conf_posts.id', limit },
    );
  }

  /** The first rows of a list, in an order. */
  // @implements GEN-2
  @behavior static async pageOfAuthors(authorIds: bigint[], limit: Int, offset: Int, status?: string) {
    return await ConfPost.find([
      [ConfPost.author_id, authorIds],
      [ConfPost.status, status ?? SKIP],
    ], { select: 'id, author_id, title, status', order: [ConfPost.created_at.desc(), ConfPost.id.asc()], limit, offset });
  }

  // @implements GEN-2
  @behavior static async lastOfStatuses(statuses: string[]) {
    return await ConfPost.find([[ConfPost.status, statuses], [sql`${ConfPost.id} > ?`, 9n]], { order: ConfPost.id.desc(), limit: 2 });
  }

  /** The default filter of the model is of the rows of each value, too. */
  // @implements MODEL-3
  @behavior static async firstNotesOf(authorIds: bigint[]) {
    return await ConfNote.find([[ConfNote.author_id, authorIds]], { order: ConfNote.id.asc(), limit: 1 });
  }

  // ── conditions left out per call ─────────────────────────────────────────────────────────────────

  // @implements GEN-4, COND-6
  @behavior static async feed(authorId: bigint, status?: string, since?: string) {
    return await ConfPost.find([
      [ConfPost.author_id, authorId],
      [ConfPost.status, status ?? SKIP],
      [sql`${ConfPost.created_at} >= ?`, since ?? SKIP],
    ], { select: 'id, author_id, title, status', order: ConfPost.id.asc() });
  }

  /** Values before and after the conditions that may be left out: each kind is an integer, so a misplaced one gives other rows. */
  // @implements GEN-15, COND-6
  @behavior static async pagedFeed(authorId: bigint, limit: Int, offset: Int, minId?: bigint, status?: string) {
    return await ConfPost.find([
      [ConfPost.author_id, authorId],
      [sql`${ConfPost.id} >= ?`, minId ?? SKIP],
      [ConfPost.status, status ?? SKIP],
    ], { select: 'id, author_id, title, status', order: ConfPost.id.asc(), limit, offset });
  }

  /** No condition that always stays: the first one left opens the WHERE. */
  // @implements GEN-15, COND-6
  @behavior static async optionalOnlyFeed(authorId?: bigint, status?: string) {
    return await ConfPost.find([
      [ConfPost.author_id, authorId ?? SKIP],
      [ConfPost.status, status ?? SKIP],
    ], { select: 'id, author_id, status', order: ConfPost.id.asc() });
  }

  /** Conditions of an `or()` may be left out one by one, and with all of them the `or()` is. */
  // @implements COND-3, COND-6
  @behavior static async eitherFeed(authorId?: bigint, status?: string, title?: string) {
    return await ConfPost.find([
      ConfPost.or([[ConfPost.author_id, authorId ?? SKIP]], [[ConfPost.status, status ?? SKIP], [ConfPost.title, title ?? SKIP]]),
    ], { select: 'id, author_id, status', order: ConfPost.id.asc() });
  }

  /** A `?` in a string of the ORDER BY binds nothing. */
  // @implements SQL-1, GEN-15
  @behavior static async quotedOrderFeed(authorId: bigint, limit: Int, minId?: bigint) {
    return await ConfPost.find([
      [ConfPost.author_id, authorId],
      [sql`${ConfPost.id} >= ?`, minId ?? SKIP],
    ], { select: 'id, author_id, status, title', order: "CASE WHEN status = '?' THEN 0 ELSE 1 END, id ASC", limit });
  }

  /** A ` WHERE ` in a string of the ORDER BY is not one. */
  // @implements GEN-15
  @behavior static async quotedWhereOrderFeed(status?: string) {
    return await ConfPost.find([[ConfPost.status, status ?? SKIP]], { select: 'id, status, title', order: "CASE WHEN title = ' WHERE ' THEN 0 ELSE 1 END, id ASC" });
  }

  /** The condition is on the rows of the query, not in it: `live` gives one post, not two. */
  // @implements QM-1
  @behavior static async viewFeed(status?: string) {
    return await ConfFirstTwo.find([[ConfFirstTwo.status, status ?? SKIP]], { select: 'id, author_id, status, title', order: ConfFirstTwo.id.asc() });
  }

  // ── a condition left out, by where it is written ──────────────────────────────────────────────────

  /** Inside `inSubquery()`, and below inside each other kind: with both left out, the subquery has the author of every post. */
  // @implements COND-5, COND-6
  @behavior static async usersPosted(status?: string, title?: string) {
    return await ConfUser.find([ConfUser.inSubquery([[ConfUser.id, ConfPost.author_id]], [[ConfPost.status, status ?? SKIP], [ConfPost.title, title ?? SKIP]])], { select: 'id', order: ConfUser.id.asc() });
  }

  // @implements COND-5, COND-6
  @behavior static async usersNotPosted(status?: string, title?: string) {
    return await ConfUser.find([ConfUser.notInSubquery([[ConfUser.id, ConfPost.author_id]], [[ConfPost.status, status ?? SKIP], [ConfPost.title, title ?? SKIP]])], { select: 'id', order: ConfUser.id.asc() });
  }

  // @implements COND-5, COND-6
  @behavior static async usersWithPost(status?: string, title?: string) {
    return await ConfUser.find([ConfUser.exists([[ConfPost.author_id, parentRef(ConfUser.id)], [ConfPost.status, status ?? SKIP], [ConfPost.title, title ?? SKIP]])], { select: 'id', order: ConfUser.id.asc() });
  }

  // @implements COND-5, COND-6
  @behavior static async usersWithoutPost(status?: string, title?: string) {
    return await ConfUser.find([ConfUser.notExists([[ConfPost.author_id, parentRef(ConfUser.id)], [ConfPost.status, status ?? SKIP], [ConfPost.title, title ?? SKIP]])], { select: 'id', order: ConfUser.id.asc() });
  }

  /** Values on both sides of a subquery with a condition that may be left out: a misplaced one gives other rows. */
  // @implements COND-5, COND-6, GEN-15
  @behavior static async someUsersPosted(minId: bigint, limit: Int, name?: string, status?: string) {
    return await ConfUser.find([
      [sql`${ConfUser.id} >= ?`, minId],
      [ConfUser.name, name ?? SKIP],
      ConfUser.inSubquery([[ConfUser.id, ConfPost.author_id]], [[ConfPost.status, status ?? SKIP]]),
    ], { select: 'id', order: ConfUser.id.asc(), limit });
  }

  // @implements QM-1, COND-6
  @behavior static async postsOfQuery(authorId: bigint, limit: Int, title?: string) {
    return await ConfPostsOf.of(authorId).find([[ConfPostsOf.title, title ?? SKIP]], { order: ConfPostsOf.id.asc(), limit });
  }

  // @implements REL-3, COND-6
  @behavior static async usersWithNarrowedPosts() {
    const users = await ConfUser.find([], { order: ConfUser.id.asc() });
    for (const user of users) {
      await user.unnarrowedPosts;
      await user.namedPosts;
    }
    return users;
  }

  // @implements COND-6, GEN-15
  @behavior static async retitlePosts(ids: bigint[], to: string, status?: string) {
    await ConfPost.update([[ConfPost.id, ids], [ConfPost.status, status ?? SKIP]], [[ConfPost.title, to]]);
  }

  // @implements COND-3, COND-6
  @behavior static async retitlePostsOfEither(ids: bigint[], to: string, authorId?: bigint, status?: string) {
    await ConfPost.update([[ConfPost.id, ids], ConfPost.or([[ConfPost.author_id, authorId ?? SKIP]], [[ConfPost.status, status ?? SKIP]])], [[ConfPost.title, to]]);
  }

  // @implements COND-5, COND-6
  @behavior static async renameUsersPosted(to: string, status?: string) {
    await ConfUser.update([ConfUser.inSubquery([[ConfUser.id, ConfPost.author_id]], [[ConfPost.status, status ?? SKIP]])], [[ConfUser.name, to]]);
  }

  // @implements COND-5, COND-6
  @behavior static async renameUsersWithoutPost(to: string, status?: string) {
    await ConfUser.update([ConfUser.notExists([[ConfPost.author_id, parentRef(ConfUser.id)], [ConfPost.status, status ?? SKIP]])], [[ConfUser.name, to]]);
  }

  // @implements COND-6
  @behavior static async removePosts(ids: bigint[], status?: string) {
    await ConfPost.delete([[ConfPost.id, ids], [ConfPost.status, status ?? SKIP]]);
  }

  // @implements COND-3, COND-6
  @behavior static async removePostsOfEither(ids: bigint[], authorId?: bigint, status?: string) {
    await ConfPost.delete([[ConfPost.id, ids], ConfPost.or([[ConfPost.author_id, authorId ?? SKIP]], [[ConfPost.status, status ?? SKIP]])]);
  }

  // @implements COND-5, COND-6
  @behavior static async removeUsersNotPosted(status?: string) {
    await ConfUser.delete([ConfUser.notInSubquery([[ConfUser.id, ConfPost.author_id]], [[ConfPost.status, status ?? SKIP]])]);
  }

  // @implements COND-5, COND-6
  @behavior static async removeUsersWithPost(status?: string) {
    await ConfUser.delete([ConfUser.exists([[ConfPost.author_id, parentRef(ConfUser.id)], [ConfPost.status, status ?? SKIP]])]);
  }

  /** A null in a subquery is compared, beside a condition that is left out. */
  // @implements COND-5, COND-6
  @behavior static async usersOfParts(gone: string | null, kind?: string) {
    return await ConfUser.find([ConfUser.inSubquery([[ConfUser.id, ConfPart.id]], [[ConfPart.gone, gone], [ConfPart.kind, kind ?? SKIP]])], { select: 'id', order: ConfUser.id.asc() });
  }

  // @implements COND-5, COND-6
  @behavior static async usersOfPosts(status: string | null, title?: string) {
    return await ConfUser.find([ConfUser.inSubquery([[ConfUser.id, ConfPost.author_id]], [[ConfPost.status, status], [ConfPost.title, title ?? SKIP]])], { select: 'id', order: ConfUser.id.asc() });
  }

  // @implements COND-6
  @behavior static async changeUser(id: bigint, name: string | null, post_count?: bigint) {
    await ConfUser.update([[ConfUser.id, id]], [[ConfUser.name, name], [ConfUser.post_count, post_count ?? SKIP]]);
  }

  // @implements COND-6, CRUD-5
  @behavior static async createCountedUsers(rows: CountedUser[]) {
    await ConfUser.createMany(rows.map((r) => [[ConfUser.id, r.id], [ConfUser.name, r.name], [ConfUser.post_count, r.post_count ?? SKIP]] as const));
  }
  // ── relations ────────────────────────────────────────────────────────────────────────────────

  // @implements REL-1
  @behavior static async usersWithPosts() {
    const users = await ConfUser.find([], { select: 'id, name', order: ConfUser.id.asc() });
    for (const user of users) for (const post of await user.posts) await post.tags;
    return users;
  }

  /** What the relations it read hold is asked in the method: no statement is sent for them again. */
  // @implements REL-8, GEN-16
  @behavior static async postsRead() {
    const users = await ConfUser.find([], { order: ConfUser.id.asc() });
    for (const user of users) await user.posts;
    return await Promise.all(users.map(async (u) => ({ id: u.id, posts: (await u.posts).length })));
  }

  // @implements REL-8, GEN-16
  @behavior static async members() {
    return await ConfMember.find([], { order: ConfMember.id.asc() });
  }

  // @implements REL-8, GEN-16
  @behavior static async plainMembers() {
    return await ConfPlainMember.find([], { order: ConfPlainMember.id.asc() });
  }

  // The rows of these are given with none of their relations read: the vectors with `uses` read them of the rows.
  // @implements REL-8
  @behavior static async usersIn(ids: bigint[]) {
    return await ConfUser.find([[ConfUser.id, ids]], { order: ConfUser.id.asc() });
  }

  // @implements REL-8
  @behavior static async userOf(id: bigint) {
    return await ConfUser.findOne([[ConfUser.id, id]]);
  }

  // @implements REL-8
  @behavior static async postsIn(ids: bigint[]) {
    return await ConfPost.find([[ConfPost.id, ids]], { order: ConfPost.id.asc() });
  }

  // @implements REL-8
  @behavior static async membersIn(ids: bigint[]) {
    return await ConfMember.find([[ConfMember.id, ids]], { order: ConfMember.id.asc() });
  }

  // @implements REL-8
  @behavior static async slotsIn(ids: bigint[]) {
    return await ConfSlot.find([[ConfSlot.id, ids]], { order: ConfSlot.id.asc() });
  }

  // @implements REL-8
  @behavior static async switchesIn(ids: bigint[]) {
    return await ConfSwitch.find([[ConfSwitch.id, ids]], { order: ConfSwitch.id.asc() });
  }

  // Of names that a language, or the code it calls, has for something else.
  // @implements REL-1, REL-2
  @behavior static async match(ids: bigint[]) {
    return await Option.find([[Option.id, ids]], { order: Option.id.asc() });
  }

  // @implements REL-2
  @behavior static async yield(ids: bigint[]) {
    return await Result.find([[Result.id, ids]], { order: Result.id.asc() });
  }

  // @implements COND-1, COND-4
  @behavior static async lambda(type: string, self?: string) {
    return await Option.find([[Option.type, type], [Option.self, self ?? SKIP]], { order: Option.id.asc() });
  }

  // @implements CRUD-1
  @behavior static async move(id: bigint, type: string, fn: bigint, self: string, def: string | null, err: string, ctx: string) {
    await Option.create([[Option.id, id], [Option.type, type], [Option.fn, fn], [Option.self, self], [Option.class, type], [Option.def, def], [Option.lambda, self], [Option.echo, type], [Option.err, err], [Option.ctx, ctx]]);
  }

  // @implements CRUD-2
  @behavior static async print(rows: { readonly id: bigint; readonly fn: bigint; readonly nil: string; readonly super: string; readonly this: string; readonly params: string }[]) {
    await Result.createMany(rows.map((row) => [[Result.id, row.id], [Result.fn, row.fn], [Result.nil, row.nil], [Result.super, row.super], [Result.this, row.this], [Result.params, row.params]] as const));
  }

  // @implements CRUD-5
  @behavior static async import(sql: bigint, params: string, input: string) {
    await Result.update([[Result.id, sql]], [[Result.params, params], [Result.this, input]]);
  }

  // @implements REL-1, GEN-12-4
  @behavior static async global(words: string[]) {
    return await Vec.find([[Vec.class, words]], { order: Vec.class.asc() });
  }

  // @implements READ-1
  @behavior static async del(words: string[]) {
    return await Vec.find([[Vec.class, words]], { select: 'class, class_', order: Vec.class.asc() });
  }

  // @implements REL-2
  @behavior static async is(ids: bigint[]) {
    return await List.find([[List.id, ids]], { order: List.id.asc() });
  }

  // @implements CRUD-2, GEN-12-4
  @behavior static async except(rows: { readonly class: string; readonly class_: string; readonly class__: string; readonly input: string; readonly handlers: string; readonly global: string }[]) {
    await Vec.createMany(rows.map((r) => [[Vec.class, r.class], [Vec.class_, r.class_], [Vec.class__, r.class__], [Vec.input, r.input], [Vec.handlers, r.handlers], [Vec.global, r.global]] as const));
  }

  // @implements CRUD-2, GEN-12-4
  @behavior static async exec(rows: { readonly id: bigint; readonly doc: Route }[]) {
    await Enum.createMany(rows.map((r) => [[Enum.id, r.id], [Enum.doc, r.doc]] as const));
  }

  // @implements CRUD-6
  @behavior static async raise(rows: { readonly class: string; readonly global: string }[]) {
    await Vec.updateMany(rows.map((r) => [[Vec.class, r.class], [Vec.global, r.global]] as const), { keyColumns: Vec.class });
  }

  // @implements REL-8, MODEL-2
  @behavior static async writersIn(ids: bigint[]) {
    return await ConfWriter.find([[ConfWriter.id, ids]], { order: ConfWriter.id.asc() });
  }

  // @implements REL-8, GEN-7
  @behavior static async shelvesIn(ids: bigint[]) {
    return await ConfShelf.find([[ConfShelf.id, ids]], { order: ConfShelf.id.asc() });
  }

  // @implements REL-8, GEN-7
  @behavior static async matesIn(ids: bigint[]) {
    return await ConfMate.find([[ConfMate.id, ids]], { order: ConfMate.id.asc() });
  }

  // @implements REL-8, GEN-7
  @behavior static async oldMatesIn(ids: bigint[]) {
    return await ConfOldMate.find([[ConfOldMate.id, ids]], { order: ConfOldMate.id.asc() });
  }

  // @implements REL-1, GEN-7
  @behavior static async matesRead() {
    const mates = await ConfMate.find([], { order: ConfMate.id.asc() });
    for (const mate of mates) await mate.pals;
    const olds = await ConfOldMate.find([], { order: ConfOldMate.id.asc() });
    for (const old of olds) await old.pals;
    return { now: await Promise.all(mates.map(async (m) => (await m.pals).length)), old: await Promise.all(olds.map(async (m) => (await m.pals).length)) };
  }

  // @implements REL-8, REL-1, GEN-12-5
  @behavior static async tokensIn(ids: bigint[]) {
    return await ConfToken.find([[ConfToken.id, ids]], { order: ConfToken.id.asc() });
  }

  // @implements REL-8, REL-1, GEN-12-5
  @behavior static async tokenUsesIn(ids: bigint[]) {
    return await ConfTokenUse.find([[ConfTokenUse.id, ids]], { order: ConfTokenUse.id.asc() });
  }

  // @implements REL-1, REL-3, GEN-12-5
  @behavior static async tokensRead() {
    const tokens = await ConfToken.find([], { order: ConfToken.id.asc() });
    for (const token of tokens) {
      await token.tokenUses;
      await token.partUses;
      await token.lastTokenUse;
    }
    return await Promise.all(tokens.map(async (t) => ({ id: t.id, uses: (await t.tokenUses).map((u) => u.id), parts: (await t.partUses).map((u) => u.id), last: (await t.lastTokenUse).map((u) => u.id) })));
  }

  // @implements REL-8, REL-1, MODEL-2
  @behavior static async writersRead() {
    const writers = await ConfWriter.find([], { order: ConfWriter.id.asc() });
    for (const writer of writers) {
      await writer.newPosts;
      await writer.asAuthor;
    }
    return await Promise.all(writers.map(async (w) => ({ id: w.id, posts: (await w.newPosts).map((p) => p.id), authors: (await w.asAuthor).length })));
  }

  // @implements REL-8
  @behavior static async payersIn(ids: bigint[]) {
    return await ConfPayer.find([[ConfPayer.id, ids]], { order: ConfPayer.id.asc() });
  }

  // @implements REL-8, REL-2
  @behavior static async paymentsIn(ids: bigint[]) {
    return await ConfPayment.find([[ConfPayment.id, ids]], { order: ConfPayment.id.asc() });
  }

  /** The relations of a text read in the method. */
  // @implements REL-8, REL-1
  @behavior static async payersRead() {
    const payers = await ConfPayer.find([], { order: ConfPayer.id.asc() });
    for (const payer of payers) await payer.paidByWord;
    return await Promise.all(payers.map(async (p) => ({ id: p.id, paid: (await p.paidByWord).length })));
  }

  // @implements REL-8, REL-1
  @behavior static async paymentsRead() {
    const payments = await ConfPayment.find([], { order: ConfPayment.id.asc() });
    for (const payment of payments) await payment.payerByWord;
    return await Promise.all(payments.map(async (p) => ({ id: p.id, payer: (await p.payerByWord)?.id ?? null })));
  }

  // A float is written, and compared, to its last digit.
  // @implements COL-3, CRUD-1
  @behavior static async createLamp(id: bigint, lit: boolean, level: Float) {
    await ConfLamp.create([[ConfLamp.id, id], [ConfLamp.lit, lit], [ConfLamp.level, level]]);
  }

  // @implements COL-3, CRUD-2
  @behavior static async createLamps(rows: { readonly id: bigint; readonly lit: boolean; readonly level: Float }[]) {
    await ConfLamp.createMany(rows.map((r) => [[ConfLamp.id, r.id], [ConfLamp.lit, r.lit], [ConfLamp.level, r.level]] as const));
  }

  // @implements COL-3, CRUD-6
  @behavior static async relevelLamps(rows: { readonly id: bigint; readonly level: Float }[]) {
    await ConfLamp.updateMany(rows.map((r) => [[ConfLamp.id, r.id], [ConfLamp.level, r.level]] as const), { keyColumns: ConfLamp.id });
  }

  // @implements COL-3, CRUD-6
  @behavior static async switchLampsOfLevels(rows: { readonly level: Float; readonly lit: boolean }[]) {
    await ConfLamp.updateMany(rows.map((r) => [[ConfLamp.level, r.level], [ConfLamp.lit, r.lit]] as const), { keyColumns: ConfLamp.level });
  }

  // @implements COL-3, CRUD-5
  @behavior static async switchLampsAt(level: Float, lit: boolean) {
    await ConfLamp.update([[ConfLamp.level, level]], [[ConfLamp.lit, lit]]);
  }

  // @implements COL-3, CRUD-7
  @behavior static async removeLampsAt(levels: Float[]) {
    await ConfLamp.delete([[ConfLamp.level, levels]]);
  }

  // @implements COL-3, COND-1
  @behavior static async lampsAt(level: Float) {
    return await ConfLamp.find([[ConfLamp.level, level]], { order: ConfLamp.id.asc() });
  }

  // @implements COL-3, COND-1
  @behavior static async lampsAtLevels(levels: Float[]) {
    return await ConfLamp.find([[ConfLamp.level, levels]], { order: ConfLamp.id.asc() });
  }

  // @implements COL-3, COND-1
  @behavior static async lampsOfKeys(keys: { readonly lit: boolean; readonly level: Float }[]) {
    return await ConfLamp.find([[[ConfLamp.lit, ConfLamp.level], keys.map((k) => [k.lit, k.level])]], { order: ConfLamp.id.asc() });
  }

  // @implements REL-8
  @behavior static async itemsIn(ids: bigint[]) {
    return await ConfItem.find([[ConfItem.id, ids]], { order: ConfItem.id.asc() });
  }

  // @implements REL-8
  @behavior static async profilesIn(ids: bigint[]) {
    return await ConfProfile.find([[ConfProfile.id, ids]], { order: ConfProfile.id.asc() });
  }

  // @implements REL-8, GEN-16
  @behavior static async biosRead() {
    const members = await ConfMember.find([], { order: ConfMember.id.asc() });
    for (const member of members) await member.profile;
    return await Promise.all(members.map(async (m) => ({ id: m.id, bio: (await m.profile)?.bio ?? null })));
  }

  // @implements REL-8, GEN-16
  @behavior static async authorsRead() {
    const posts = await ConfPost.find([], { order: ConfPost.id.asc() });
    for (const post of posts) await post.author;
    return await Promise.all(posts.map(async (p) => ({ id: p.id, author: (await p.author)?.name ?? null })));
  }

  /** One user at most: the key of its posts is a value, and that of their tags a list. */
  // @implements REL-1, GEN-2
  @behavior static async userWithPosts(id: bigint) {
    const user = await ConfUser.findOne([[ConfUser.id, id]], { select: 'id, name' });
    if (!user) return null;
    for (const post of await user.posts) await post.tags;
    return user;
  }

  /** One post, its author by the primary key, and the notes of that one author. */
  // @implements REL-1, GEN-2
  @behavior static async postOfAuthor(id: bigint) {
    const posts = await ConfPost.findById({ values: [[id]] });
    for (const post of posts) await (await post.author)?.notes;
    return posts;
  }

  // @implements REL-1
  @behavior static async postsWithAuthor() {
    const posts = await ConfPost.find([], { order: ConfPost.id.asc() });
    for (const post of posts) await post.author;
    return posts;
  }

  // @implements MODEL-3
  @behavior static async notes() {
    return await ConfNote.find([], { order: ConfNote.id.asc() });
  }

  // @implements MODEL-3
  @behavior static async notesByAuthor(authorId: bigint) {
    return await ConfNote.find([[ConfNote.author_id, authorId]], { order: ConfNote.id.asc() });
  }

  // @implements REL-3, MODEL-3
  @behavior static async usersWithFilteredRelations() {
    const users = await ConfUser.find([], { select: 'id, name', order: ConfUser.id.asc() });
    for (const user of users) {
      await user.livePosts;
      await user.notes;
      await user.latestNote;
    }
    return users;
  }

  // @implements REL-2, REL-3
  @behavior static async membersOf(groupId: bigint) {
    const members = await ConfMember.find([[ConfMember.group_id, groupId]], { order: ConfMember.id.asc() });
    for (const member of members) await member.items;
    return members;
  }

  // @implements GEN-2
  @behavior static async itemsOf(memberIds: bigint[], groupId: bigint) {
    return await ConfItem.find([[ConfItem.member_id, memberIds], [ConfItem.group_id, groupId]], { order: ConfItem.id.asc() });
  }

  // @implements LIMIT-1, GEN-10
  @behavior static async usersWithCappedPosts() {
    const users = await ConfUser.find([], { select: 'id, name', order: ConfUser.id.asc() });
    for (const user of users) await user.cappedPosts;
    return users;
  }

  // @implements LIMIT-1, GEN-10
  @behavior static async usersWithUncappedPosts() {
    const users = await ConfUser.find([], { select: 'id, name', order: ConfUser.id.asc() });
    for (const user of users) await user.uncappedPosts;
    return users;
  }

  // @implements REL-3
  @behavior static async usersWithTopPosts() {
    const users = await ConfUser.find([], { select: 'id, name', order: ConfUser.id.asc() });
    for (const user of users) await user.topPosts;
    return users;
  }

  // ── values of each declared type ─────────────────────────────────────────────────────────────────

  // @implements COL-8, GEN-12
  @behavior static async typedRows() {
    return await ConfTyped.find([], { order: ConfTyped.id.asc() });
  }

  // @implements COL-8
  @behavior static async stampsAt(at: string) {
    return await ConfStamp.find([[ConfStamp.at, at]], { select: 'id', order: ConfStamp.id.asc() });
  }

  // @implements COL-8, SQL-2
  @behavior static async stampsIn(times: string[]) {
    return await ConfStamp.find([[ConfStamp.at, times]], { select: 'id', order: ConfStamp.id.asc() });
  }

  // @implements REL-1, COL-8
  @behavior static async slotsWithBookings() {
    const slots = await ConfSlot.find([], { order: ConfSlot.id.asc() });
    for (const slot of slots) {
      await slot.bookings;
      await slot.roomBookings;
    }
    return slots;
  }

  // ── writes ───────────────────────────────────────────────────────────────────────────────────

  // @implements CRUD-2
  @behavior static async createPost(id: bigint, authorId: bigint, title: string, status: string, createdAt: string) {
    await ConfPost.create([[ConfPost.id, id], [ConfPost.author_id, authorId], [ConfPost.title, title], [ConfPost.status, status], [ConfPost.created_at, createdAt]]);
  }

  // @implements CRUD-2
  @behavior static async renamePost(title: string, id: bigint) {
    await ConfPost.update([[ConfPost.id, id]], [[ConfPost.title, title]]);
  }

  /** It opens a transaction, or joins the one it is called in. */
  // @implements GEN-3
  @behavior static async renamePostInTransaction(title: string, id: bigint, tries: Int) {
    const renamed = await DBModel.transaction(async () => {
      const post = await ConfPost.findOne([[ConfPost.id, id]]);
      if (!post) return null;
      await ConfPost.update([[ConfPost.id, post.id], [ConfPost.status, post.status ?? null]], [[ConfPost.title, title]]);
      return await ConfPost.findOne([[ConfPost.id, id]]);
    }, { retryLimit: tries, rollbackOnly: false });
    if (!renamed) return null;
    return await DBModel.withWriter(async () => await ConfPost.find([[ConfPost.author_id, renamed.author_id]], { order: ConfPost.id.asc() }));
  }

  // @implements GEN-4
  @behavior static async renameUnpublished(id: bigint, title: string) {
    await ConfPost.create([[ConfPost.id, id], [ConfPost.author_id, 1n], [ConfPost.title, 'new'], [ConfPost.status, null], [ConfPost.created_at, '2026-04-01']]);
    const post = await ConfPost.findOne([[ConfPost.id, id]]);
    if (!post) return null;
    await ConfPost.update([[ConfPost.id, post.id], [ConfPost.status, post.status ?? null]], [[ConfPost.title, title]]);
    return await ConfPost.find([ConfPost.or([[ConfPost.status, post.status ?? null]], [[ConfPost.id, 10n]])], { order: ConfPost.id.asc() });
  }

  // @implements GEN-2
  @behavior static async removePost(id: bigint) {
    await ConfPost.delete([[ConfPost.id, id]]);
  }

  // @implements SQL-2
  @behavior static async createTags(rows: TagRow[]) {
    await ConfTag.createMany(rows.map((r) => [[ConfTag.id, r.id], [ConfTag.post_id, r.post_id], [ConfTag.label, r.label]] as const));
  }

  /** A column every record writes by one SQL is in the statement, beside the lists of the others. */
  // @implements CRUD-8, COND-8
  @behavior static async createTagsLabelled(rows: { readonly id: bigint; readonly post_id: bigint }[], label: string) {
    return await ConfTag.createMany(rows.map((r) => [[ConfTag.id, r.id], [ConfTag.post_id, r.post_id], [ConfTag.label, dbDynamic('upper(?)', [label])]] as const), { returning: true });
  }

  // @implements CRUD-6, COND-8
  @behavior static async shiftTags(rows: { readonly id: bigint; readonly label: string }[], by: bigint) {
    await ConfTag.updateMany(rows.map((r) => [[ConfTag.id, r.id], [ConfTag.label, r.label], [ConfTag.post_id, dbDynamic('post_id + ?', [by])]] as const), { keyColumns: ConfTag.id });
  }

  /** An argument of bytes is base64 in the other languages. */
  // @implements GEN-12-5
  @behavior static async createFile(id: bigint, body: Uint8Array) {
    await ConfFile.create([[ConfFile.id, id], [ConfFile.body, body]]);
    return await ConfFile.find([[ConfFile.body, body]], { select: 'id' });
  }

  // @implements GEN-12-5, CRUD-8
  @behavior static async createFiles(rows: { readonly id: bigint; readonly body: Uint8Array | null }[], sought: Uint8Array) {
    await ConfFile.createMany(rows.map((r) => [[ConfFile.id, r.id], [ConfFile.body, r.body]] as const));
    return await ConfFile.find([[ConfFile.body, sought]], { select: 'id' });
  }

  // @implements GEN-12-5, CRUD-6
  @behavior static async replaceFiles(id: bigint, body: Uint8Array, rows: { readonly id: bigint; readonly body: Uint8Array }[], sought: Uint8Array) {
    await ConfFile.create([[ConfFile.id, id], [ConfFile.body, body]]);
    await ConfFile.updateMany(rows.map((r) => [[ConfFile.id, r.id], [ConfFile.body, r.body]] as const), { keyColumns: ConfFile.id });
    return await ConfFile.find([[ConfFile.body, sought]], { select: 'id' });
  }

  // @implements SQL-2
  @behavior static async removeTags(ids: bigint[]) {
    await ConfTag.delete([[ConfTag.id, ids]]);
  }

  // The default filter is on every write of existing rows: a key that names an archived note writes nothing.

  // @implements MODEL-3, GEN-4
  @behavior static async renameNote(body: string | null, id: bigint) {
    await ConfNote.update([[ConfNote.id, id]], [[ConfNote.body, body]]);
  }

  // @implements MODEL-3
  @behavior static async removeNote(id: bigint) {
    await ConfNote.delete([[ConfNote.id, id]]);
  }

  // @implements MODEL-3, SQL-2
  @behavior static async removeNotes(ids: bigint[]) {
    await ConfNote.delete([[ConfNote.id, ids]]);
  }

  // @implements MODEL-3, CRUD-6
  @behavior static async renameNotes(rows: NoteBody[]) {
    await ConfNote.updateMany(rows.map((r) => [[ConfNote.id, r.id], [ConfNote.body, r.body]] as const), { keyColumns: ConfNote.id });
  }

  /** The keys given back are of the rows written: none of a row the default filter excludes. */
  // @implements MODEL-3, CRUD-6, GEN-5
  @behavior static async renameNotesReturning(rows: NoteBody[]) {
    return await ConfNote.updateMany(rows.map((r) => [[ConfNote.id, r.id], [ConfNote.body, r.body]] as const), { keyColumns: ConfNote.id, returning: true });
  }

  /** A note is found by its author, so its primary key is written: the keys given back are the new ones, of the rows written. */
  // @implements MODEL-3, CRUD-6, GEN-5, COND-6
  @behavior static async moveNotes(rows: NoteMove[]) {
    return await ConfNote.updateMany(rows.map((r) => [[ConfNote.author_id, r.author_id], [ConfNote.id, r.id ?? SKIP], [ConfNote.archived, r.archived ?? SKIP], [ConfNote.body, r.body]] as const), { keyColumns: ConfNote.author_id, returning: true });
  }

  /** The same with no default filter. */
  // @implements CRUD-6, GEN-5
  @behavior static async moveTags(rows: TagMove[]) {
    return await ConfTag.updateMany(rows.map((r) => [[ConfTag.label, r.label], [ConfTag.id, r.id]] as const), { keyColumns: ConfTag.label, returning: true });
  }

  // @implements COL-8, SQL-2
  @behavior static async createStamps(rows: StampRow[]) {
    await ConfStamp.createMany(rows.map((r) => [[ConfStamp.id, r.id], [ConfStamp.at, r.at]] as const));
  }

  // @implements COL-8, CRUD-6
  @behavior static async moveStamps(rows: StampRow[]) {
    await ConfStamp.updateMany(rows.map((r) => [[ConfStamp.id, r.id], [ConfStamp.at, r.at]] as const), { keyColumns: ConfStamp.id });
  }

  // ── writes that give the primary keys of their rows ──────────────────────────────────────────────

  // @implements GEN-5, CRUD-4
  @behavior static async createPostReturning(id: bigint, authorId: bigint, title: string, status: string, createdAt: string) {
    return await ConfPost.create([[ConfPost.id, id], [ConfPost.author_id, authorId], [ConfPost.title, title], [ConfPost.status, status], [ConfPost.created_at, createdAt]], { returning: true });
  }

  // @implements GEN-5, CRUD-3, CRUD-4
  @behavior static async renamePostReturning(title: string, id: bigint) {
    return await ConfPost.update([[ConfPost.id, id]], [[ConfPost.title, title]], { returning: true });
  }

  // @implements GEN-5, CRUD-3, CRUD-4
  @behavior static async removePostReturning(id: bigint) {
    return await ConfPost.delete([[ConfPost.id, id]], { returning: true });
  }

  /** Two rows: the order they come back in is the same on every database. */
  // @implements GEN-5, CRUD-3
  @behavior static async restatusPostsReturning(status: string, authorId: bigint) {
    return await ConfPost.update([[ConfPost.author_id, authorId]], [[ConfPost.status, status]], { returning: true });
  }

  // @implements GEN-5, CRUD-3
  @behavior static async removePostsByAuthorReturning(authorId: bigint) {
    return await ConfPost.delete([[ConfPost.author_id, authorId]], { returning: true });
  }

  // @implements GEN-5
  @behavior static async createDoc(docId: string, title: string | null) {
    return await ConfDoc.create([[ConfDoc.doc_id, docId], [ConfDoc.title, title]], { returning: true });
  }

  // @implements GEN-5
  @behavior static async createLine(orderId: bigint, lineNo: bigint, sku: string) {
    return await ConfLine.create([[ConfLine.order_id, orderId], [ConfLine.line_no, lineNo], [ConfLine.sku, sku]], { returning: true });
  }

  // @implements GEN-5, SQL-2
  @behavior static async createTagsReturning(rows: TagRow[]) {
    return await ConfTag.createMany(rows.map((r) => [[ConfTag.id, r.id], [ConfTag.post_id, r.post_id], [ConfTag.label, r.label]] as const), { returning: true });
  }

  /** A tag that is there, or comes twice, returns no row. */
  // @implements CRUD-5-1, GEN-5
  @behavior static async createNewTagsReturning(rows: TagRow[]) {
    return await ConfTag.createMany(rows.map((r) => [[ConfTag.id, r.id], [ConfTag.post_id, r.post_id], [ConfTag.label, r.label]] as const), { onConflict: ConfTag.id, onConflictIgnore: true, returning: true });
  }

  // @implements GEN-5, CRUD-3
  @behavior static async relabelTagsReturning(rows: TagLabel[]) {
    return await ConfTag.updateMany(rows.map((r) => [[ConfTag.id, r.id], [ConfTag.label, r.label]] as const), { keyColumns: ConfTag.id, returning: true });
  }

  // @implements GEN-5, SQL-2
  @behavior static async removeTagsReturning(ids: bigint[]) {
    return await ConfTag.delete([[ConfTag.id, ids]], { returning: true });
  }

  // ── columns named otherwise than their properties ────────────────────────────────────────────────

  // @implements COL-5, COND-10
  @behavior static async accountOf(email: string) {
    const account = await ConfAccount.findOne(ConfAccount.email.eq(email));
    if (!account) return null;
    return { id: account.id, email: account.email, name: account.name, origin: account.origin };
  }

  // @implements COL-5
  @behavior static async renameAccount(id: bigint, name: string) {
    await ConfAccount.update([[ConfAccount.id, id]], [[ConfAccount.name, name]]);
  }

  /** An address that is there keeps its row, and gets the name. */
  // @implements CRUD-5, COL-5
  @behavior static async saveAccount(id: bigint, email: string, name: string) {
    await ConfAccount.create([[ConfAccount.id, id], [ConfAccount.email, email], [ConfAccount.name, name]], { onConflict: ConfAccount.email, onConflictUpdate: [ConfAccount.name] });
  }

  // ── the ways to write a condition ────────────────────────────────────────────────────────────────

  // @implements COND-10
  @behavior static async matchingParts(above: bigint, below: bigint, low: bigint, high: bigint, unequal: bigint, pattern: string, unlike: string, kinds: string[], others: string[]) {
    return await ConfPart.find({
      ...ConfPart.width.gt(above),
      ...ConfPart.width.lt(below),
      ...ConfPart.height.gte(low),
      ...ConfPart.height.lte(high),
      ...ConfPart.height.ne(unequal),
      ...ConfPart.depth.between(low, high),
      ...ConfPart.name.like(pattern),
      ...ConfPart.name.notLike(unlike),
      ...ConfPart.kind.in(kinds),
      ...ConfPart.kind.notIn(others),
      ...ConfPart.gone.isNull(),
      ...ConfPart.seen.isNotNull(),
    }, { select: 'id', order: ConfPart.id.asc() });
  }

  // @implements COND-8
  @behavior static async partsByHelpers(kinds: string[]) {
    return await ConfPart.find([
      [ConfPart.active, dbTrue()],
      [ConfPart.archived, dbFalse()],
      [ConfPart.gone, dbNull()],
      [ConfPart.seen, dbNotNull()],
      [ConfPart.kind, dbIn(kinds)],
    ], { select: 'id', order: ConfPart.id.asc() });
  }

  /** The posts with one of two tags, from a tag on, but those of a title. */
  // @implements COND-2, COND-1
  @behavior static async postsTagged(label: string, minTag: bigint, title: string) {
    return await ConfPost.find([
      sql`${ConfPost.id} IN (SELECT ${ConfTag.post_id} FROM ${ConfTag} WHERE ${ConfTag.label} IN (${['world', label]}) AND ${ConfTag.id} >= ${minTag})`,
      [sql`${ConfPost.title} <> ?`, title],
    ], { select: 'id, title', order: ConfPost.id.asc() });
  }

  // @implements COND-2, QM-1
  @behavior static async newestTaggedOf(author: string) {
    return await ConfNewestTagged.find([[ConfNewestTagged.author, author]]);
  }

  // @implements COND-4
  @behavior static async phrasesWith(rows: PhraseRow[], text: string) {
    await ConfPhrase.createMany(rows.map((r) => [[ConfPhrase.id, r.id], [ConfPhrase.body, r.body]] as const));
    return await ConfPhrase.find([[sql`${ConfPhrase.body} LIKE ? ESCAPE ?`, [DBModel.makeLikeString(text), '\\']]], { order: ConfPhrase.id.asc() });
  }

  // @implements COND-3
  @behavior static async eitherPage(above: bigint, status: string, authorId: bigint, limit: Int, offset: Int) {
    return await ConfPost.find([
      [sql`${ConfPost.id} > ?`, above],
      ConfPost.or([[ConfPost.status, status]], [[ConfPost.author_id, authorId]]),
    ], { select: 'id', order: ConfPost.id.desc(), limit, offset });
  }

  // A stamp is found by the Date it was written with.

  // @implements COND-12
  @behavior static async stampsWrittenAt(first: bigint, at: Date, second: bigint, later: Date) {
    await ConfStamp.create([[ConfStamp.id, first], [ConfStamp.at, at]]);
    await ConfStamp.create([[ConfStamp.id, second], [ConfStamp.at, later]]);
    return await ConfStamp.find([[ConfStamp.at, at]], { select: 'id', order: ConfStamp.id.asc() });
  }

  // @implements COND-14
  @behavior static async stampsWrittenAfter(first: bigint, at: Date, second: bigint, later: Date) {
    await ConfStamp.create([[ConfStamp.id, first], [ConfStamp.at, at]]);
    await ConfStamp.create([[ConfStamp.id, second], [ConfStamp.at, later]]);
    return await ConfStamp.find([[`${ConfStamp.at} > ?`, at]], { select: 'id', order: ConfStamp.id.asc() });
  }

  // ── the other reads ──────────────────────────────────────────────────────────────────────────────

  // @implements CRUD-1
  @behavior static async newestPostOf(authorId: bigint) {
    return await ConfPost.findOne([[ConfPost.author_id, authorId]], { select: 'id, title', order: ConfPost.id.desc() });
  }

  // @implements CRUD-1
  @behavior static async postsOfIds(ids: bigint[]) {
    return await ConfPost.findById({ values: ids.map((id) => [id]) }, { select: 'id, title', order: ConfPost.id.asc() });
  }

  // A list whose elements are not one parameter: it holds SQL, or bytes.

  // @implements SQL-2, COND-8
  @behavior static async postsOfIdOrSql(id: bigint) {
    return await ConfPost.find([[ConfPost.id, [id, dbRaw('10 + 2')]]], { select: 'id, title', order: ConfPost.id.asc() });
  }

  // @implements SQL-2, COND-8
  @behavior static async postsOfTitleOrSql(title: string) {
    return await ConfPost.find([[ConfPost.title, [title, dbRaw("LOWER('B1')")]]], { select: 'id, title', order: ConfPost.id.asc() });
  }

  // @implements SQL-2, COND-8
  @behavior static async postsOfNeitherTitle(title: string) {
    return await ConfPost.find([[sql`${ConfPost.title} NOT IN (?)`, [title, dbRaw("LOWER('B1')")]]], { select: 'id, title', order: ConfPost.id.asc() });
  }

  // @implements SQL-2, GEN-12-5
  @behavior static async filesOfBodies(rows: { readonly id: bigint; readonly body: Uint8Array | null }[], bodies: Uint8Array[]) {
    await ConfFile.createMany(rows.map((r) => [[ConfFile.id, r.id], [ConfFile.body, r.body]] as const));
    return await ConfFile.find([[ConfFile.body, bodies]], { select: 'id', order: ConfFile.id.asc() });
  }

  // @implements SQL-2, GEN-12-5
  @behavior static async filesNotOfBodies(rows: { readonly id: bigint; readonly body: Uint8Array | null }[], bodies: Uint8Array[]) {
    await ConfFile.createMany(rows.map((r) => [[ConfFile.id, r.id], [ConfFile.body, r.body]] as const));
    return await ConfFile.find([sql`${ConfFile.body} NOT IN (${bodies})`], { select: 'id', order: ConfFile.id.asc() });
  }

  // @implements SQL-2, GEN-12-5
  @behavior static async removeFilesOfBodies(rows: { readonly id: bigint; readonly body: Uint8Array | null }[], bodies: Uint8Array[]) {
    await ConfFile.createMany(rows.map((r) => [[ConfFile.id, r.id], [ConfFile.body, r.body]] as const));
    await ConfFile.delete([[ConfFile.body, bodies]]);
  }

  // @implements SQL-2, GEN-12-5
  @behavior static async removeFilesNotOfBodies(rows: { readonly id: bigint; readonly body: Uint8Array | null }[], bodies: Uint8Array[]) {
    await ConfFile.createMany(rows.map((r) => [[ConfFile.id, r.id], [ConfFile.body, r.body]] as const));
    await ConfFile.delete([sql`${ConfFile.body} NOT IN (${bodies})`]);
  }

  // A key that holds bytes.

  // @implements SQL-2, GEN-12-5
  @behavior static async blobsOfKeys(keys: { readonly data: Uint8Array; readonly part: bigint }[]) {
    return await ConfBlob.findById({ values: keys.map((k) => [k.data, k.part]) }, { select: 'part, note', order: ConfBlob.note.asc() });
  }

  // A key with a null is of no row.
  // @implements SQL-2, GEN-4-1
  @behavior static async bookingsOfKeys(keys: { readonly at: string | null; readonly room: string | null }[]) {
    return await ConfBooking.find([[[ConfBooking.at, ConfBooking.room], keys.map((k) => [k.at, k.room])]], { order: ConfBooking.id.asc() });
  }

  // @implements SQL-2, GEN-12-5
  @behavior static async blobsOfSomeKeys(keys: { readonly data: Uint8Array | null; readonly part: bigint | null }[]) {
    return await ConfBlob.find([[[ConfBlob.data, ConfBlob.part], keys.map((k) => [k.data, k.part])]], { select: 'part, note', order: ConfBlob.note.asc() });
  }

  // @implements GEN-12-5, CRUD-6
  @behavior static async noteBlobs(rows: { readonly data: Uint8Array; readonly part: bigint; readonly note: string }[]) {
    await ConfBlob.updateMany(rows.map((r) => [[ConfBlob.data, r.data], [ConfBlob.part, r.part], [ConfBlob.note, r.note]] as const), { keyColumns: [ConfBlob.data, ConfBlob.part] });
  }

  // @implements GEN-12-5, CRUD-6, GEN-5
  @behavior static async noteBlobsReturning(rows: { readonly data: Uint8Array; readonly part: bigint; readonly note: string }[]) {
    return await ConfBlob.updateMany(rows.map((r) => [[ConfBlob.data, r.data], [ConfBlob.part, r.part], [ConfBlob.note, r.note]] as const), { keyColumns: [ConfBlob.data, ConfBlob.part], returning: true });
  }

  // A condition written as SQL that holds a list.

  // @implements SQL-2, COND-7
  @behavior static async postsInSql(ids: bigint[]) {
    return await ConfPost.find([sql`${ConfPost.id} IN (${ids})`], { select: 'id, title', order: ConfPost.id.asc() });
  }

  // @implements SQL-2, COND-7
  @behavior static async postsNotInSql(ids: bigint[]) {
    return await ConfPost.find([sql`${ConfPost.id} NOT IN (${ids})`], { select: 'id, title', order: ConfPost.id.asc() });
  }

  // @implements SQL-2, COND-7
  @behavior static async removeTagsInSql(ids: bigint[]) {
    await ConfTag.delete([sql`${ConfTag.id} IN (${ids})`]);
  }

  // @implements SQL-2, COND-7
  @behavior static async removeTagsNotInSql(ids: bigint[]) {
    await ConfTag.delete([sql`${ConfTag.id} NOT IN (${ids})`]);
  }

  // @implements CRUD-1
  @behavior static async countPosts(status: string) {
    return await ConfPost.count([[ConfPost.status, status]]);
  }

  /** The condition, the order and the page are of the two rows of the query. */
  // @implements QM-1
  @behavior static async firstTwoPage(minId: bigint, limit: Int, offset: Int) {
    return await ConfFirstTwo.find([[sql`${ConfFirstTwo.id} >= ?`, minId]], { select: 'id, title', order: ConfFirstTwo.id.desc(), limit, offset });
  }

  /** The arguments of the query come before those of the condition and the page. */
  // @implements QM-1
  @behavior static async authorReport(since: string, until: string, authors: bigint[], limit: Int, offset: Int) {
    return await ConfAuthorReport.forPeriod(since, until).find([[ConfAuthorReport.author_id, authors]], { order: [ConfAuthorReport.posts.desc(), ConfAuthorReport.author_id.asc()], limit, offset });
  }

  /** Composite keys of models of a query, whose types no table of the database has. */
  // @implements QM-1, SQL-2
  @behavior static async firstTwoKeyed(first: bigint, second: bigint, title: string) {
    return await ConfFirstTwo.find([[[ConfFirstTwo.id, ConfFirstTwo.title], [[first, title], [second, title]]]], { select: 'id, title', order: ConfFirstTwo.id.asc() });
  }

  // @implements QM-1, SQL-2
  @behavior static async reportKeyed(since: string, until: string, first: bigint, second: bigint, author: string) {
    return await ConfAuthorReport.forPeriod(since, until).find([[[ConfAuthorReport.author_id, ConfAuthorReport.author], [[first, author], [second, author]]]], { select: 'author_id, author', order: ConfAuthorReport.author_id.asc() });
  }

  // @implements QM-1
  @behavior static async countReported(since: string, until: string, posts: bigint) {
    return await ConfAuthorReport.forPeriod(since, until).count([[ConfAuthorReport.posts, posts]]);
  }

  // @implements QM-1
  @behavior static async messageStats(since: bigint) {
    return await ConfMessageStat.since(since).find([], { order: [ConfMessageStat.from_box.asc(), ConfMessageStat.to_box.asc()] });
  }

  // @implements QM-1
  @behavior static async messageStatsOf(since: bigint, toBox: string, limit: Int, offset: Int) {
    return await ConfMessageStat.since(since).find([[ConfMessageStat.to_box, toBox]], { order: [ConfMessageStat.n.desc(), ConfMessageStat.from_box.asc()], limit, offset });
  }

  // @implements QM-1
  @behavior static async readStats(since: bigint) {
    return await ConfReadStat.since(since).find([], { order: ConfReadStat.to_box.asc() });
  }

  // @implements QM-1
  @behavior static async messageBounds(since: bigint) {
    return await ConfMessageBounds.since(since).find([]);
  }

  // @implements RAW-1
  @behavior static async rawPostCounts(since: string) {
    return await ConfPostCount.query('SELECT author_id, COUNT(*) AS posts FROM conf_posts WHERE created_at >= ? GROUP BY author_id ORDER BY author_id', [since]);
  }

  // @implements MODEL-1
  @behavior static async postCountsOfView(posts: bigint) {
    return await ConfPostCount.find([[ConfPostCount.posts, posts]], { order: ConfPostCount.author_id.asc() });
  }

  // @implements COND-5
  @behavior static async usersBySubqueries(titles: string[], other: string) {
    return await ConfUser.find(
      [ConfUser.inSubquery([[ConfUser.id, ConfPost.author_id]], [[ConfPost.title, titles]]), ConfUser.notInSubquery([[ConfUser.id, ConfPost.author_id]], [[ConfPost.title, other]])],
      { select: 'id', order: ConfUser.id.asc() },
    );
  }

  // @implements COND-5
  @behavior static async usersWithoutNote(body: string) {
    return await ConfUser.find([ConfUser.notExists([[ConfNote.author_id, parentRef(ConfUser.id)], [ConfNote.body, body]])], { select: 'id', order: ConfUser.id.asc() });
  }

  // @implements COND-7, COND-11
  @behavior static async partsBetween(first: bigint, end: bigint) {
    return await ConfPart.find([[sql`${ConfPart.id} >= ?`, first], [sql`${ConfPart.id} < ?`, end]], { select: 'id', order: [ConfPart.gone.ascNullsLast(), ConfPart.seen.ascNullsFirst(), ConfPart.id.asc()] });
  }

  // Each kind of condition by itself, with an order and a page: `eitherPage` is the one of `or()`.

  // @implements COND-1, COND-3
  @behavior static async partsOfKindPage(kind: string, limit: Int, offset: Int) {
    return await ConfPart.find([[ConfPart.kind, kind]], { select: 'id', order: ConfPart.id.desc(), limit, offset });
  }

  // @implements COND-7, COND-3
  @behavior static async partsOfHeightPage(low: bigint, below: bigint, limit: Int, offset: Int) {
    return await ConfPart.find([[sql`${ConfPart.height} >= ?`, low], [sql`${ConfPart.height} < ?`, below]], { select: 'id', order: [ConfPart.height.desc(), ConfPart.id.asc()], limit, offset });
  }

  // @implements COND-7, COND-3
  @behavior static async partsNamedLikePage(pattern: string, limit: Int, offset: Int) {
    return await ConfPart.find([[sql`${ConfPart.name} LIKE ?`, pattern]], { select: 'id', order: ConfPart.id.desc(), limit, offset });
  }

  // @implements COND-7, COND-3
  @behavior static async partsOfDepthPage(low: bigint, high: bigint, limit: Int, offset: Int) {
    return await ConfPart.find([[sql`${ConfPart.depth} BETWEEN ? AND ?`, [low, high]]], { select: 'id', order: ConfPart.id.desc(), limit, offset });
  }

  // @implements COND-8, COND-3
  @behavior static async partsNotGonePage(limit: Int, offset: Int) {
    return await ConfPart.find([[ConfPart.gone, dbNull()]], { select: 'id', order: ConfPart.id.desc(), limit, offset });
  }

  // @implements COND-5, COND-3
  @behavior static async usersWithPostOfStatusPage(status: string, limit: Int, offset: Int) {
    return await ConfUser.find([ConfUser.inSubquery([[ConfUser.id, ConfPost.author_id]], [[ConfPost.status, status]])], { select: 'id', order: ConfUser.id.desc(), limit, offset });
  }

  /** The SQL is sent as it is: the default filter of the model is not in it. */
  // @implements RAW-1, MODEL-3
  @behavior static async rawNotes(minId: bigint) {
    return await ConfNote.query('SELECT id, author_id, body, archived FROM conf_notes WHERE id >= ? ORDER BY id', [minId]);
  }

  /** The default filter of the notes is not in the subquery. */
  // @implements MODEL-3
  @behavior static async usersWithAnyNote() {
    return await ConfUser.find([ConfUser.exists([[ConfNote.author_id, parentRef(ConfUser.id)]])], { select: 'id', order: ConfUser.id.asc() });
  }

  // @implements GEN-16
  @behavior static async namesOf(id: bigint) {
    return await ConfName.find([[ConfName.id, id]]);
  }

  // ── the default options of a model ───────────────────────────────────────────────────────────────

  // @implements MODEL-2
  @behavior static async entries() {
    return await ConfEntry.find([]);
  }

  // @implements MODEL-2
  @behavior static async writeEntries(id: bigint, title: string, createdAt: string, renamedId: bigint, renamed: string) {
    await ConfEntry.create([[ConfEntry.id, id], [ConfEntry.title, title], [ConfEntry.created_at, createdAt]]);
    await ConfEntry.update([[ConfEntry.id, renamedId]], [[ConfEntry.title, renamed]]);
  }

  // @implements MODEL-2
  @behavior static async postAuthors() {
    return await ConfPostAuthor.find([]);
  }

  /** A note the default filter excludes is created. */
  // @implements MODEL-3
  @behavior static async createArchivedNote(id: bigint, authorId: bigint, body: string) {
    await ConfNote.create([[ConfNote.id, id], [ConfNote.author_id, authorId], [ConfNote.body, body], [ConfNote.archived, 1n]]);
  }

  /** A note the default filter excludes is updated. */
  // @implements MODEL-3, CRUD-5
  @behavior static async saveNote(id: bigint, authorId: bigint, body: string) {
    await ConfNote.create([[ConfNote.id, id], [ConfNote.author_id, authorId], [ConfNote.body, body], [ConfNote.archived, 0n]], { onConflict: ConfNote.id, onConflictUpdate: [ConfNote.body] });
  }

  // ── more writes ──────────────────────────────────────────────────────────────────────────────────

  // @implements COND-8
  @behavior static async stampNow(id: bigint, clearedId: bigint) {
    await ConfStamp.create([[ConfStamp.id, id], [ConfStamp.at, dbNow()]]);
    await ConfStamp.update([[ConfStamp.id, clearedId]], [[ConfStamp.at, dbNull()]]);
  }

  /** The two rows list their columns in different orders. */
  // @implements WRITE-1
  @behavior static async createTwoTags(id: bigint, otherId: bigint, postId: bigint, label: string, otherLabel: string) {
    await ConfTag.createMany([
      [[ConfTag.id, id], [ConfTag.post_id, postId], [ConfTag.label, label]],
      [[ConfTag.label, otherLabel], [ConfTag.id, otherId], [ConfTag.post_id, postId]],
    ]);
  }

  // @implements WRITE-1
  @behavior static async relabelTwoTags(id: bigint, otherId: bigint, label: string, otherLabel: string) {
    await ConfTag.updateMany([
      [[ConfTag.id, id], [ConfTag.label, label]],
      [[ConfTag.label, otherLabel], [ConfTag.id, otherId]],
    ], { keyColumns: ConfTag.id });
  }

  /** The tags of a list, and those not of another: relabelled, then removed. */
  // @implements COND-10
  @behavior static async writeByLists(ids: bigint[], others: bigint[], label: string) {
    await ConfTag.update(ConfTag.id.in(ids), [[ConfTag.label, label]]);
    await ConfTag.update(ConfTag.id.notIn(others), [[ConfTag.label, label]]);
    await ConfTag.delete(ConfTag.id.in(ids));
    await ConfTag.delete(ConfTag.id.notIn(others));
  }

  // @implements CRUD-8
  @behavior static async relabelTagsInSlices(rows: TagLabel[]) {
    for (let i = 0; i < rows.length; i += TAGS_PER_WRITE) {
      const slice = rows.slice(i, i + TAGS_PER_WRITE);
      await ConfTag.updateMany(slice.map((r) => [[ConfTag.id, r.id], [ConfTag.label, r.label]] as const), { keyColumns: ConfTag.id });
    }
  }

  /** What changes no value sends nothing and gives no key; a row that changes nothing beside one that does stays as it is. */
  // @implements COND-6, CRUD-7
  @behavior static async relabelTagsGiven(rows: TagChange[]) {
    return await ConfTag.updateMany(rows.map((r) => [[ConfTag.id, r.id], [ConfTag.label, r.label ?? SKIP]] as const), { keyColumns: ConfTag.id, returning: true });
  }

  // @implements COND-6, CRUD-8
  @behavior static async relabelTagsGivenInSlices(rows: TagChange[]) {
    for (let i = 0; i < rows.length; i += TAGS_PER_WRITE) {
      const slice = rows.slice(i, i + TAGS_PER_WRITE);
      await ConfTag.updateMany(slice.map((r) => [[ConfTag.id, r.id], [ConfTag.label, r.label ?? SKIP]] as const), { keyColumns: ConfTag.id });
    }
  }

  /** An account in several slices: the last one stays, whatever columns each leaves out. */
  // @implements COND-6, CRUD-8
  @behavior static async saveAccountsInSlices(rows: AccountChange[]) {
    for (let i = 0; i < rows.length; i += TAGS_PER_WRITE) {
      const slice = rows.slice(i, i + TAGS_PER_WRITE);
      await ConfAccount.createMany(slice.map((r) => [[ConfAccount.id, r.id], [ConfAccount.email, r.email], [ConfAccount.name, r.name ?? SKIP], [ConfAccount.origin, r.origin ?? SKIP]] as const), { onConflict: ConfAccount.id, onConflictUpdate: 'all' });
    }
  }

  /** Two lists in one method, and an object of what two reads gave. */
  // @implements CRUD-6
  @behavior static async createTagsAndRemove(rows: TagRow[], gone: bigint[]) {
    await ConfTag.createMany(rows.map((r) => [[ConfTag.id, r.id], [ConfTag.post_id, r.post_id], [ConfTag.label, r.label]] as const));
    await ConfTag.delete([[ConfTag.id, gone]]);
    const [tags, posts] = await Promise.all([
      ConfTag.find([[ConfTag.id, rows.map((r) => r.id)]], { order: ConfTag.id.asc() }),
      ConfPost.find([[ConfPost.id, gone]], { select: 'id, title', order: ConfPost.id.asc() }),
    ]);
    return { tags, posts };
  }

  /** What each statement of one's own SQL wrote: an UPDATE counts a row it finds, whether it changes or not. */
  // @implements RAW-2-3
  @behavior static async writtenTags(id: bigint, label: string, gone: bigint, absent: bigint) {
    const renamed = await DBModel.execute('UPDATE conf_tags SET label = ? WHERE id = ?', [label, id]);
    const again = await DBModel.execute('UPDATE conf_tags SET label = ? WHERE id = ?', [label, id]);
    const none = await DBModel.execute('DELETE FROM conf_tags WHERE id = ?', [absent]);
    return { renamed: renamed.rowCount, again: again.rowCount, none: none.rowCount, removed: (await DBModel.execute('DELETE FROM conf_tags WHERE id = ?', [gone])).rowCount };
  }

  // @implements RAW-2-3
  @behavior static async writtenByDdl() {
    const dropped = await DBModel.execute('DROP TABLE IF EXISTS conf_absent');
    return dropped.rowCount;
  }

  // ── keys of two columns in a condition ───────────────────────────────────────────────────────────

  // @implements COND-9
  @behavior static async linesOf(orderId: bigint, lineNo: bigint, otherOrderId: bigint, otherLineNo: bigint) {
    return await ConfLine.find([[[ConfLine.order_id, ConfLine.line_no], [[orderId, lineNo], [otherOrderId, otherLineNo]]]], { order: ConfLine.line_no.asc() });
  }

  /** The columns are of two types. */
  // @implements COND-9
  @behavior static async postsOfStatuses(id: bigint, status: string, otherId: bigint) {
    return await ConfPost.find([[[ConfPost.id, ConfPost.status], [[id, status], [otherId, 'live']]]], { select: 'id, status', order: ConfPost.id.asc() });
  }

  // @implements COND-9
  @behavior static async relineLines(lineNo: bigint, sku: string, otherSku: string) {
    await ConfLine.create([[ConfLine.order_id, 10n], [ConfLine.line_no, lineNo], [ConfLine.sku, sku]]);
    await ConfLine.update([[[ConfLine.order_id, ConfLine.line_no], [[10n, lineNo], [11n, 1n]]]], [[ConfLine.sku, otherSku]]);
  }

  // @implements COND-9
  @behavior static async removeLines(rows: LineRow[]) {
    await ConfLine.delete([[[ConfLine.order_id, ConfLine.line_no], rows.map((r) => [r.order_id, r.line_no])]]);
  }

  // The keys are of a number and a text, and written in the method: the table types the list of the texts.
  // @implements COND-9
  @behavior static async relineBySkus(sku: string) {
    await ConfLine.create([[ConfLine.order_id, 10n], [ConfLine.line_no, 2n], [ConfLine.sku, 'SKU-2']]);
    await ConfLine.update([[[ConfLine.order_id, ConfLine.sku], [[10n, 'SKU-2'], [11n, 'SKU-x']]]], [[ConfLine.sku, sku]]);
  }

  // @implements COND-9
  @behavior static async removeBySkus() {
    await ConfLine.create([[ConfLine.order_id, 10n], [ConfLine.line_no, 2n], [ConfLine.sku, 'SKU-2']]);
    await ConfLine.delete([[[ConfLine.order_id, ConfLine.sku], [[10n, 'SKU-1'], [11n, 'SKU-x']]]]);
  }

  // @implements COND-9, COND-6
  @behavior static async linesBySkus(all: string | null) {
    await ConfLine.create([[ConfLine.order_id, 10n], [ConfLine.line_no, 2n], [ConfLine.sku, 'SKU-2']]);
    return await ConfLine.find([[[ConfLine.order_id, ConfLine.sku], all === null ? [[10n, 'SKU-2']] : SKIP]], { order: ConfLine.line_no.asc() });
  }

  // @implements COND-9, MODEL-3
  @behavior static async removePickedLines() {
    await ConfLine.create([[ConfLine.order_id, 10n], [ConfLine.line_no, 2n], [ConfLine.sku, 'SKU-2']]);
    await ConfPickedLine.delete([[ConfPickedLine.order_id, 10n]]);
  }

  // @implements COND-9
  @behavior static async viewedLines() {
    return await ConfLineView.find([[[ConfLineView.order_id, ConfLineView.sku], [[10n, 'SKU-1'], [11n, 'SKU-x']]]]);
  }

  // ── a JSON document of the caller ─────────────────────────────────────────────────────────────────

  /** A field the document does not have is not in the row; one that may be null (`mark`) is null there. */
  // @implements GEN-12
  @behavior static async writeCards(id: bigint, doc: Card, otherId: bigint, other: Card, rows: CardRow[]) {
    await ConfCard.createMany(rows.map((r) => [[ConfCard.id, r.id], [ConfCard.doc, r.doc]] as const));
    await ConfCard.create([[ConfCard.id, id], [ConfCard.doc, doc]]);
    await ConfCard.update([[ConfCard.id, otherId]], [[ConfCard.doc, other]]);
  }

  /** Papers written alone, in a batch and by an update, each a document or none, and all of them read. */
  // @implements GEN-12-4, COL-8
  @behavior static async keepPapers(id: bigint, doc: Paper | null, rows: PaperRow[], changedId: bigint, changed: Paper | null) {
    await ConfPaper.create([[ConfPaper.id, id], [ConfPaper.doc, doc]]);
    await ConfPaper.createMany(rows.map((r) => [[ConfPaper.id, r.id], [ConfPaper.doc, r.doc]] as const));
    await ConfPaper.update([[ConfPaper.id, changedId]], [[ConfPaper.doc, changed]]);
    return await ConfPaper.find([], { order: ConfPaper.id.asc() });
  }

  /** A document given as a string, which is its text in the languages other than TypeScript. */
  // @implements GEN-12-4
  @behavior static async keepPaperText(id: bigint, text: string) {
    await ConfPaper.create([[ConfPaper.id, id], [ConfPaper.doc, text]]);
    return await ConfPaper.find([[ConfPaper.id, id]]);
  }

  // ── duplicates, and other failures of a write ────────────────────────────────────────────────────

  /** A document that is there is left as it is; a title that is null fails the write. */
  // @implements CRUD-5-1
  @behavior static async createNewDoc(docId: string, title: string | null) {
    await ConfDoc.create([[ConfDoc.doc_id, docId], [ConfDoc.title, title]], { onConflict: ConfDoc.doc_id, onConflictIgnore: true });
  }

  /** The same of a list: a post id that is null is no duplicate. */
  // @implements CRUD-5-1
  @behavior static async createNewTagDrafts(rows: TagDraft[]) {
    await ConfTag.createMany(rows.map((r) => [[ConfTag.id, r.id], [ConfTag.post_id, r.post_id], [ConfTag.label, r.label]] as const), { onConflict: ConfTag.id, onConflictIgnore: true });
  }

  /** An address that is there keeps its row: the key given back is that of the row, not the one given. */
  // @implements CRUD-4, CRUD-5
  @behavior static async saveAccountReturning(id: bigint, email: string, name: string) {
    return await ConfAccount.create([[ConfAccount.id, id], [ConfAccount.email, email], [ConfAccount.name, name]], { onConflict: ConfAccount.email, onConflictUpdate: [ConfAccount.name], returning: true });
  }

  /** The keys of the rows inserted and updated. */
  // @implements CRUD-4, CRUD-5
  @behavior static async saveTagsReturning(rows: TagRow[]) {
    return await ConfTag.createMany(rows.map((r) => [[ConfTag.id, r.id], [ConfTag.post_id, r.post_id], [ConfTag.label, r.label]] as const), { onConflict: ConfTag.id, onConflictUpdate: [ConfTag.label], returning: true });
  }

  // ── rows of keys of two columns ──────────────────────────────────────────────────────────────────

  // @implements CRUD-1, COND-9
  @behavior static async linesOfKeys(rows: LineRow[]) {
    return await ConfLine.findById({ values: rows.map((r) => [r.order_id, r.line_no]) }, { order: ConfLine.line_no.asc() });
  }

  // ── caps a model sets for itself ─────────────────────────────────────────────────────────────────

  // @implements GEN-10, LIMIT-1
  @behavior static async cappedPostsOf(authorId: bigint) {
    return await ConfCappedPost.find([[ConfCappedPost.author_id, authorId]], { order: ConfCappedPost.id.asc() });
  }

  /** Without a size, the cap of the model applies; a size of the call is not capped. */
  // @implements GEN-10, LIMIT-1
  @behavior static async cappedPage(limit?: Int) {
    return await ConfCappedPost.find([], { order: ConfCappedPost.id.asc(), limit });
  }

  // @implements GEN-10, LIMIT-1
  @behavior static async usersWithLimitedPosts() {
    const users = await ConfUser.find([], { select: 'id, name', order: ConfUser.id.asc() });
    for (const user of users) await user.limitedPosts;
    return users;
  }

  // @implements GEN-10, LIMIT-1
  @behavior static async usersWithRelationLimits() {
    const users = await ConfUser.find([], { select: 'id, name', order: ConfUser.id.asc() });
    for (const user of users) {
      await user.freedPosts;
      await user.fittingPosts;
      await user.perParentPosts;
    }
    return users;
  }

  // ── a query with a parameter, and computed columns ───────────────────────────────────────────────

  // @implements QM-1
  @behavior static async queryOfAuthor(authorId: bigint, minId: bigint, limit: Int, offset: Int) {
    return await ConfPostsOf.of(authorId).find([[sql`${ConfPostsOf.id} >= ?`, minId]], { order: ConfPostsOf.id.desc(), limit, offset });
  }

  // @implements QM-1, COL-8
  @behavior static async authorTotals(minId: bigint) {
    return await ConfAuthorTotals.find([[sql`${ConfAuthorTotals.id} >= ?`, minId]], { order: ConfAuthorTotals.id.asc() });
  }

  // ── what is left out, and what is null ────────────────────────────────────────────────────────────

  // @implements CRUD-1, COND-8
  @behavior static async createDefaultSetting(id: bigint, note: string) {
    await ConfSetting.create([[ConfSetting.id, id], [ConfSetting.note, note], [ConfSetting.label, dbImmediate('DEFAULT')]]);
  }

  // @implements CRUD-5, COND-8
  @behavior static async createDefaultSettings(rows: { readonly id: bigint; readonly note: string }[]) {
    await ConfSetting.createMany(rows.map((r) => [[ConfSetting.id, r.id], [ConfSetting.note, r.note], [ConfSetting.amount, dbImmediate('DEFAULT')]] as const));
  }

  // @implements COND-6
  @behavior static async createSetting(id: bigint, note: string | null, label?: string, amount?: bigint) {
    await ConfSetting.create([[ConfSetting.id, id], [ConfSetting.note, note], [ConfSetting.label, label ?? SKIP], [ConfSetting.amount, amount ?? SKIP]]);
  }

  // @implements COND-6
  @behavior static async createSettings(rows: SettingRow[]) {
    await ConfSetting.createMany(rows.map((r) => [[ConfSetting.id, r.id], [ConfSetting.label, r.label ?? SKIP], [ConfSetting.amount, r.amount ?? SKIP]] as const));
  }

  /** The same with a column that may be null: a null is written, and only what is left out has its default. */
  // @implements COND-6
  @behavior static async createNotedSettings(rows: SettingChange[]) {
    await ConfSetting.createMany(rows.map((r) => [[ConfSetting.id, r.id], [ConfSetting.note, r.note], [ConfSetting.label, r.label ?? SKIP], [ConfSetting.amount, r.amount ?? SKIP]] as const));
  }

  // @implements COND-6
  @behavior static async changeSetting(id: bigint, note: string | null, label?: string, amount?: bigint) {
    await ConfSetting.update([[ConfSetting.id, id]], [[ConfSetting.note, note], [ConfSetting.label, label ?? SKIP], [ConfSetting.amount, amount ?? SKIP]]);
  }

  // @implements COND-6
  @behavior static async changeSettings(rows: SettingChange[]) {
    await ConfSetting.updateMany(rows.map((r) => [[ConfSetting.id, r.id], [ConfSetting.note, r.note], [ConfSetting.label, r.label ?? SKIP], [ConfSetting.amount, r.amount ?? SKIP]] as const), { keyColumns: ConfSetting.id });
  }

  /** A condition that is null stays, beside one that is left out. */
  // @implements COND-6
  @behavior static async settingsOf(note: string | null, label?: string) {
    return await ConfSetting.find([[ConfSetting.note, note], [ConfSetting.label, label ?? SKIP]], { order: ConfSetting.id.asc() });
  }

  // @implements COND-6
  @behavior static async settingsOfEither(note: string | null, label: string | null) {
    return await ConfSetting.find([ConfSetting.or([[ConfSetting.note, note]], [[ConfSetting.label, label]])], { select: 'id', order: ConfSetting.id.asc() });
  }

  // @implements COND-6
  @behavior static async countSettings(note: string | null) {
    return await ConfSetting.count([[ConfSetting.note, note]]);
  }

  // @implements COND-6
  @behavior static async changeSettingsOf(note: string | null, amount: bigint | null) {
    await ConfSetting.update([[ConfSetting.note, note]], [[ConfSetting.amount, amount]]);
  }

  // @implements COND-6
  @behavior static async removeSettingsOf(note: string | null, label?: string) {
    await ConfSetting.delete([[ConfSetting.note, note], [ConfSetting.label, label ?? SKIP]]);
  }

  // ── every kind of relation ────────────────────────────────────────────────────────────────────────

  // @implements REL-1
  @behavior static async boxesWithAll(ids: bigint[]) {
    const boxes = await ConfBox.find([[ConfBox.id, ids]], { order: ConfBox.id.asc() });
    for (const box of boxes) {
      await box.owner;
      await box.place;
      await box.ownerSeal;
      await box.placeSeal;
      await box.ownerNotes;
      await box.placeLines;
    }
    return boxes;
  }

  // @implements REL-1
  @behavior static async boxesAlone(ids: bigint[]) {
    return await ConfBox.find([[ConfBox.id, ids]], { order: ConfBox.id.asc() });
  }

  // @implements CRUD-1
  @behavior static async plainBoxes(ids: bigint[]) {
    return await ConfPlainBox.find([[ConfPlainBox.id, ids]], { order: ConfPlainBox.id.asc() });
  }

  // ── a value that reads as SQL ─────────────────────────────────────────────────────────────────────

  // @implements COND-1
  @behavior static async wordsLike(word: string, words: string[], unlike: string) {
    return await ConfWord.find([
      ConfWord.or([[ConfWord.word, word]], [[ConfWord.word, words]]),
      [sql`${ConfWord.note} <> ?`, unlike],
      [sql`${ConfWord.note} NOT LIKE ?`, unlike],
    ], { order: ConfWord.id.asc() });
  }

  // @implements COND-1, REL-1
  @behavior static async wordsWithUses(words: string[]) {
    const found = await ConfWord.find([[ConfWord.word, words]], { order: ConfWord.id.asc() });
    for (const word of found) await word.uses;
    return found;
  }

  // @implements COND-2
  @behavior static async wordsByTemplate(word: string, words: string[], use: string) {
    return await ConfWord.find([
      sql`${ConfWord.word} IN (${words}) OR ${ConfWord.word} = ${word} OR ${ConfWord.word} IN (SELECT ${ConfWordUse.word} FROM ${ConfWordUse} WHERE ${ConfWordUse.word} = ${use})`,
    ], { order: ConfWord.id.asc() });
  }

  // @implements CRUD-2, CRUD-3
  @behavior static async writeWord(word: string, id: bigint, note: string, renamed: string, gone: string) {
    await ConfWord.create([[ConfWord.word, word], [ConfWord.id, id], [ConfWord.note, note]]);
    await ConfWord.update([[ConfWord.word, word]], [[ConfWord.word, renamed], [ConfWord.note, word]]);
    await ConfWord.delete([[ConfWord.word, gone]]);
  }

  // @implements CRUD-6
  @behavior static async writeWords(rows: WordRow[], changed: WordRow[], saved: WordRow[], uses: WordUseRow[], gone: string[]) {
    await ConfWord.createMany(rows.map((r) => [[ConfWord.word, r.word], [ConfWord.id, r.id], [ConfWord.note, r.note]] as const));
    await ConfWord.updateMany(changed.map((r) => [[ConfWord.word, r.word], [ConfWord.id, r.id], [ConfWord.note, r.note]] as const), { keyColumns: ConfWord.word });
    await ConfWord.createMany(saved.map((r) => [[ConfWord.word, r.word], [ConfWord.id, r.id], [ConfWord.note, r.note]] as const), { onConflict: ConfWord.word, onConflictUpdate: 'all' });
    await ConfWordUse.updateMany(uses.map((r) => [[ConfWordUse.id, r.id], [ConfWordUse.word, r.word]] as const), { keyColumns: ConfWordUse.id });
    await ConfWord.delete([[ConfWord.word, gone]]);
  }

  // ── a value of a type of its own ──────────────────────────────────────────────────────────────────

  // @implements COND-8
  @behavior static async postsByCasts(id: string, ids: string[], status: string) {
    return await ConfPost.find([[ConfPost.id, dbCast(id, 'bigint')], [ConfPost.id, dbCastIn(ids, 'bigint')], [ConfPost.status, dbCast(status, 'text')]], { select: 'id, status', order: ConfPost.id.asc() });
  }

  // ── relations read after the rows ─────────────────────────────────────────────────────────────────

  // @implements REL-1
  @behavior static async relationUsers() {
    return await ConfUser.find([], { order: ConfUser.id.asc() });
  }

  // @implements REL-1
  @behavior static async plainUsers() {
    return await ConfPlainUser.find([], { order: ConfPlainUser.id.asc() });
  }

  // @implements REL-1, REL-2
  @behavior static async usersWithPostCount(ids: bigint[]) {
    const rows = await ConfUser.find([[ConfUser.id, ids]], { order: ConfUser.id.asc() });
    for (const row of rows) await row.postCount;
    return rows;
  }

  // @implements REL-1, REL-2
  @behavior static async linksWithUser(ids: bigint[]) {
    const rows = await ConfLink.find([[ConfLink.id, ids]], { order: ConfLink.id.asc() });
    for (const row of rows) await row.user;
    return rows;
  }

  // @implements REL-1, REL-2
  @behavior static async memberRelations(ids: bigint[]) {
    const rows = await ConfMember.find([[ConfMember.id, ids]], { order: ConfMember.id.asc() });
    for (const row of rows) {
      await row.items;
      await row.item;
    }
    return rows;
  }

  // @implements REL-1, REL-2
  @behavior static async itemsWithMember(ids: bigint[]) {
    const rows = await ConfItem.find([[ConfItem.id, ids]], { order: ConfItem.id.asc() });
    for (const row of rows) await row.member;
    return rows;
  }

  // @implements REL-1, REL-3
  @behavior static async declaredPosts(ids: bigint[]) {
    const rows = await ConfUser.find([[ConfUser.id, ids]], { order: ConfUser.id.asc() });
    for (const row of rows) {
      await row.posts;
      await row.livePosts;
      await row.topPosts;
    }
    return rows;
  }

  // @implements REL-1
  @behavior static async postsWithAuthorCount(ids: bigint[]) {
    const rows = await ConfPost.find([[ConfPost.id, ids]], { order: ConfPost.id.asc() });
    for (const row of rows) await (await row.author)?.postCount;
    return rows;
  }

  // @implements REL-1
  @behavior static async usersWithTableTitle() {
    const rows = await ConfUser.find([], { order: ConfUser.id.asc() });
    for (const row of rows) await row.tableTitlePosts;
    return rows;
  }

  // @implements REL-1
  @behavior static async usersWithModelSubtitle() {
    const rows = await ConfUser.find([], { order: ConfUser.id.asc() });
    for (const row of rows) await row.modelSubtitlePosts;
    return rows;
  }

  // @implements REL-1, SQL-2
  @behavior static async usersWithPostsByIds(ids: bigint[]) {
    const users = await ConfUser.find([[ConfUser.id, ids]], { select: 'id, name', order: ConfUser.id.asc() });
    for (const user of users) await user.posts;
    return users;
  }

  // ── a column of each kind, and a key of a large integer and a time ────────────────────────────────

  /** One row written and read back with its types. */
  // @implements COL-8, GEN-12
  @behavior static async roundTripColumns(row: ColumnSampleRow) {
    await ConfColumnSample.create([
      [ConfColumnSample.id, row.id], [ConfColumnSample.n, row.n], [ConfColumnSample.body, row.body], [ConfColumnSample.ratio, row.ratio],
      [ConfColumnSample.amount, row.amount], [ConfColumnSample.flag, row.flag], [ConfColumnSample.at, row.at], [ConfColumnSample.day, row.day],
      [ConfColumnSample.uid, row.uid], [ConfColumnSample.data, row.data], [ConfColumnSample.texts, row.texts], [ConfColumnSample.ints, row.ints],
      [ConfColumnSample.numbers, row.numbers], [ConfColumnSample.flags, row.flags], [ConfColumnSample.times, row.times], [ConfColumnSample.raw, row.raw],
    ]);
    return await ConfColumnSample.find([[ConfColumnSample.id, row.id]]);
  }

  /** Rows of arrays written by one statement. */
  // @implements COL-8, CRUD-2
  @behavior static async createArrays(rows: ArraysRow[]) {
    await ConfColumnSample.createMany(rows.map((r) => [[ConfColumnSample.id, r.id], [ConfColumnSample.texts, r.texts], [ConfColumnSample.ints, r.ints], [ConfColumnSample.numbers, r.numbers], [ConfColumnSample.flags, r.flags], [ConfColumnSample.times, r.times]] as const));
    return await ConfColumnSample.find([], { select: 'id, texts, ints, numbers, flags, times', order: ConfColumnSample.id.asc() });
  }

  /** Rows of arrays, each changed by one statement for all. */
  // @implements COL-8, CRUD-6
  @behavior static async changeArrays(rows: ArraysRow[], changes: ArraysRow[]) {
    await ConfColumnSample.createMany(rows.map((r) => [[ConfColumnSample.id, r.id], [ConfColumnSample.texts, r.texts], [ConfColumnSample.ints, r.ints], [ConfColumnSample.numbers, r.numbers], [ConfColumnSample.flags, r.flags], [ConfColumnSample.times, r.times]] as const));
    await ConfColumnSample.updateMany(changes.map((r) => [[ConfColumnSample.id, r.id], [ConfColumnSample.texts, r.texts], [ConfColumnSample.ints, r.ints], [ConfColumnSample.numbers, r.numbers], [ConfColumnSample.flags, r.flags], [ConfColumnSample.times, r.times]] as const), { keyColumns: ConfColumnSample.id });
    return await ConfColumnSample.find([], { select: 'id, texts, ints, numbers, flags, times', order: ConfColumnSample.id.asc() });
  }

  /** The row of one key, found by the key and by conditions on its two columns. */
  // @implements COL-8, GEN-5
  @behavior static async roundTripKeys(rows: KeyRow[], n: bigint, at: string) {
    await ConfKeySample.createMany(rows.map((r) => [[ConfKeySample.n, r.n], [ConfKeySample.at, r.at]] as const));
    const keyed = await ConfKeySample.findById({ values: [[n, at]] });
    const matched = await ConfKeySample.find([[ConfKeySample.n, n], [ConfKeySample.at, at]]);
    return { keyed, matched };
  }

  // ── two conditions on one column ──────────────────────────────────────────────────────────────────

  // @implements COND-7
  @behavior static async postsByTuples(first: bigint, end: bigint) {
    return await ConfPost.find([[sql`${ConfPost.id} >= ?`, first], [sql`${ConfPost.id} < ?`, end]], { select: 'id', order: ConfPost.id.asc() });
  }

  // @implements COND-7, COND-10
  @behavior static async postsByMixedBounds(first: bigint, end: bigint) {
    return await ConfPost.find({ 'id >= ?': first, ...ConfPost.id.lt(end) }, { select: 'id', order: ConfPost.id.asc() });
  }

  // @implements COND-7, COND-10
  @behavior static async countByMixedBounds(first: bigint, end: bigint) {
    return await ConfPost.count({ 'id >= ?': first, ...ConfPost.id.lt(end) });
  }

  // @implements COND-7, COND-10
  @behavior static async updateByMixedBounds(first: bigint, end: bigint, title: string) {
    await ConfPost.update({ 'id >= ?': first, ...ConfPost.id.lt(end) }, [[ConfPost.title, title]]);
  }

  // @implements COND-7, COND-10
  @behavior static async deleteByMixedBounds(first: bigint, end: bigint) {
    await ConfPost.delete({ 'id >= ?': first, ...ConfPost.id.lt(end) });
  }

  // ── each kind of condition with a page ────────────────────────────────────────────────────────────

  /** The conditions of {@link matchingParts}, with a page. */
  // @implements COND-10, COND-3
  @behavior static async matchingPartsPage(above: bigint, below: bigint, low: bigint, high: bigint, unequal: bigint, pattern: string, unlike: string, kinds: string[], others: string[], limit: Int, offset: Int) {
    return await ConfPart.find({
      ...ConfPart.width.gt(above),
      ...ConfPart.width.lt(below),
      ...ConfPart.height.gte(low),
      ...ConfPart.height.lte(high),
      ...ConfPart.height.ne(unequal),
      ...ConfPart.depth.between(low, high),
      ...ConfPart.name.like(pattern),
      ...ConfPart.name.notLike(unlike),
      ...ConfPart.kind.in(kinds),
      ...ConfPart.kind.notIn(others),
      ...ConfPart.gone.isNull(),
      ...ConfPart.seen.isNotNull(),
    }, { select: 'id', order: ConfPart.id.asc(), limit, offset });
  }

  /** The subqueries of {@link usersBySubqueries}, with a page. */
  // @implements COND-5, COND-3
  @behavior static async usersBySubqueriesPage(titles: string[], other: string, limit: Int, offset: Int) {
    return await ConfUser.find(
      [ConfUser.inSubquery([[ConfUser.id, ConfPost.author_id]], [[ConfPost.title, titles]]), ConfUser.notInSubquery([[ConfUser.id, ConfPost.author_id]], [[ConfPost.title, other]])],
      { select: 'id', order: ConfUser.id.asc(), limit, offset },
    );
  }

  // ── large integers and nulls, one at a time and by a list ─────────────────────────────────────────

  // @implements CRUD-1
  @behavior static async bigOf(id: bigint) {
    return await ConfBig.find([[ConfBig.id, id]]);
  }

  // @implements CRUD-1, SQL-2
  @behavior static async bigsOfIds(ids: bigint[]) {
    return await ConfBig.find([[ConfBig.id, ids]], { order: ConfBig.id.asc() });
  }

  // @implements COND-6
  @behavior static async bigsOfN(n: bigint | null) {
    return await ConfBig.find([[ConfBig.n, n]], { order: ConfBig.id.asc() });
  }

  // @implements SQL-2
  @behavior static async bigsOfNs(ns: bigint[]) {
    return await ConfBig.find([[ConfBig.n, ns]], { order: ConfBig.id.asc() });
  }

  // @implements CRUD-2
  @behavior static async createBig(id: bigint, n: bigint | null, body: string | null) {
    await ConfBig.create([[ConfBig.id, id], [ConfBig.n, n], [ConfBig.body, body]]);
  }

  // @implements SQL-2
  @behavior static async createBigs(rows: BigRow[]) {
    await ConfBig.createMany(rows.map((r) => [[ConfBig.id, r.id], [ConfBig.n, r.n], [ConfBig.body, r.body]] as const));
  }

  // @implements CRUD-3
  @behavior static async changeBig(id: bigint, n: bigint | null, body: string | null) {
    await ConfBig.update([[ConfBig.id, id]], [[ConfBig.n, n], [ConfBig.body, body]]);
  }

  // @implements CRUD-6
  @behavior static async changeBigs(rows: BigRow[]) {
    await ConfBig.updateMany(rows.map((r) => [[ConfBig.id, r.id], [ConfBig.n, r.n], [ConfBig.body, r.body]] as const), { keyColumns: ConfBig.id });
  }

  // @implements CRUD-3
  @behavior static async removeBig(id: bigint) {
    await ConfBig.delete([[ConfBig.id, id]]);
  }

  // @implements SQL-2
  @behavior static async removeBigs(ids: bigint[]) {
    await ConfBig.delete([[ConfBig.id, ids]]);
  }

  // ── reads of a model with a default filter and an order of its own ────────────────────────────────

  // @implements MODEL-3
  @behavior static async countNotesOf(authorId: bigint) {
    return await ConfNote.count([[ConfNote.author_id, authorId]]);
  }

  // @implements MODEL-3
  @behavior static async newestNoteOf(authorId: bigint) {
    return await ConfNote.findOne([[ConfNote.author_id, authorId]], { order: ConfNote.id.desc() });
  }

  // @implements MODEL-3
  @behavior static async notesOfIds(ids: bigint[]) {
    return await ConfNote.findById({ values: ids.map((id) => [id]) }, { order: ConfNote.id.asc() });
  }

  /** An order of the call in the place of the model's. */
  // @implements MODEL-2
  @behavior static async entriesInOrder() {
    return await ConfEntry.find([], { order: ConfEntry.id.asc() });
  }

  // @implements MODEL-3, REL-2
  @behavior static async readersWithNotes() {
    const readers = await ConfReader.find([], { order: ConfReader.id.asc() });
    for (const reader of readers) {
      await reader.sameNote;
      await reader.ownNote;
      await reader.ownNotes;
    }
    return readers;
  }

  /** The relations of a parent that is read by itself. */
  // @implements MODEL-3, REL-2
  @behavior static async readerWithNotes(id: bigint) {
    const reader = await ConfReader.findOne([[ConfReader.id, id]]);
    if (!reader) return null;
    await reader.sameNote;
    await reader.ownNote;
    await reader.ownNotes;
    return reader;
  }

  // ── a list for a column of a subquery, where the model outside has a column of the same name and another type ────────

  // ── DECIMAL keys with a fraction ────────────────────────────────────────────────────────────────────────────

  // @implements SQL-2, REL-1
  @behavior static async ratesWithUses() {
    const rates = await ConfRate.find([], { order: ConfRate.k.asc() });
    for (const rate of rates) {
      await rate.uses;
      await rate.groupUses;
      await rate.lastUse;
    }
    return rates;
  }

  // @implements SQL-2, COND-6
  @behavior static async ratesOfKeys(keys?: string[]) {
    return await ConfRate.find([[ConfRate.k, keys]], { select: 'name', order: ConfRate.name.asc() });
  }

  // @implements SQL-2, CRUD-4
  @behavior static async addRates(rows: { readonly k: string; readonly g: bigint; readonly name: string }[]) {
    return await ConfRate.createMany(rows.map((r) => [[ConfRate.k, r.k], [ConfRate.g, r.g], [ConfRate.name, r.name]] as const), { returning: true });
  }

  // @implements SQL-2, CRUD-5
  @behavior static async addRatesOnce(rows: { readonly k: string; readonly g: bigint; readonly name: string }[]) {
    return await ConfRate.createMany(rows.map((r) => [[ConfRate.k, r.k], [ConfRate.g, r.g], [ConfRate.name, r.name]] as const), { onConflict: ConfRate.k, onConflictIgnore: true, returning: true });
  }

  // @implements SQL-2, COND-6, CRUD-4
  @behavior static async renameRates(keys: string[], to: string, g?: bigint) {
    return await ConfRate.update([[ConfRate.k, keys], [ConfRate.g, g ?? SKIP]], [[ConfRate.name, to]], { returning: true });
  }

  // @implements SQL-2, COND-6, CRUD-4
  @behavior static async removeRates(keys: string[], g?: bigint) {
    return await ConfRate.delete([[ConfRate.k, keys], [ConfRate.g, g ?? SKIP]], { returning: true });
  }

  // ── a list of the keys of a DECIMAL column ──────────────────────────────────────────────────────────────────

  // @implements SQL-2, COL-3
  @behavior static async sumsOf(ids: string[]) {
    return await ConfSum.find([[ConfSum.id, ids]], { select: 'name', order: ConfSum.name.asc() });
  }

  // @implements SQL-2, COL-3
  @behavior static async sumsNotOf(ids: string[]) {
    return await ConfSum.find([['conf_sums.id NOT IN (?)', ids]], { select: 'name', order: ConfSum.name.asc() });
  }

  // @implements SQL-2, COL-3
  @behavior static async renameSums(rows: { readonly id: string; readonly name: string }[]) {
    await ConfSum.updateMany(rows.map((r) => [[ConfSum.id, r.id], [ConfSum.name, r.name]] as const), { keyColumns: ConfSum.id });
  }

  // @implements SQL-2, COL-3
  @behavior static async removeSums(ids: string[]) {
    await ConfSum.delete([[ConfSum.id, ids]]);
  }

  // @implements COND-5, SQL-2
  @behavior static async lotsOfCodes(codes: string[]) {
    return await ConfLot.find([ConfLot.inSubquery([[ConfLot.id, ConfLotNote.lot_id]], [[ConfLotNote.code, codes]])], { order: ConfLot.id.asc() });
  }

  // @implements COND-5, SQL-2
  @behavior static async lotsNotOfDays(days: string[]) {
    return await ConfLot.find([ConfLot.notInSubquery([[ConfLot.id, ConfLotNote.lot_id]], [[ConfLotNote.due, days]])], { order: ConfLot.id.asc() });
  }

  // @implements COND-5, SQL-2
  @behavior static async lotsOfTimes(times: string[]) {
    return await ConfLot.find([ConfLot.exists([[ConfLotNote.lot_id, parentRef(ConfLot.id)], [ConfLotNote.at, times]])], { order: ConfLot.id.asc() });
  }

  // @implements COND-5, SQL-2
  @behavior static async lotsNotOfFlags(flags: boolean[]) {
    return await ConfLot.find([ConfLot.notExists([[ConfLotNote.lot_id, parentRef(ConfLot.id)], [ConfLotNote.flag, flags]])], { order: ConfLot.id.asc() });
  }

  // @implements COND-5, COND-6, SQL-2
  @behavior static async lotsOfAny(codes?: string[], days?: string[], times?: string[]) {
    return await ConfLot.find(
      [ConfLot.inSubquery([[ConfLot.id, ConfLotNote.lot_id]], [[ConfLotNote.code, codes ?? SKIP], [ConfLotNote.due, days ?? SKIP], [ConfLotNote.at, times ?? SKIP]])],
      { order: ConfLot.id.asc() },
    );
  }

  /** The same column of a table of a join, written in the condition with its table. */
  // @implements COND-2, SQL-2
  @behavior static async lotsJoinedByCodes(codes: string[]) {
    return await ConfLot.find([['conf_lot_notes.code', codes]], { select: 'conf_lots.*', join: 'INNER JOIN conf_lot_notes ON conf_lot_notes.lot_id = conf_lots.id', order: 'conf_lots.id' });
  }

  /** The same of a column of times, given as `Date`: the note of lot 3 is written at `at`. */
  // @implements COND-2, COND-14, SQL-2
  @behavior static async lotsJoinedByTimes(at: Date, times: Date[]) {
    await ConfLotNote.create([[ConfLotNote.id, 3n], [ConfLotNote.lot_id, 3n], [ConfLotNote.code, 'late'], [ConfLotNote.due, '2027-01-10'], [ConfLotNote.at, at], [ConfLotNote.flag, true]]);
    return await ConfLot.find([['conf_lot_notes.at', times]], { select: 'conf_lots.*', join: 'INNER JOIN conf_lot_notes ON conf_lot_notes.lot_id = conf_lots.id', order: 'conf_lots.id' });
  }

  // @implements COND-2, COND-14, SQL-2
  @behavior static async lotsJoinedNotByTimes(at: Date, times: Date[]) {
    await ConfLotNote.create([[ConfLotNote.id, 3n], [ConfLotNote.lot_id, 3n], [ConfLotNote.code, 'late'], [ConfLotNote.due, '2027-01-10'], [ConfLotNote.at, at], [ConfLotNote.flag, true]]);
    return await ConfLot.find([['conf_lot_notes.at NOT IN (?)', times]], { select: 'conf_lots.*', join: 'INNER JOIN conf_lot_notes ON conf_lot_notes.lot_id = conf_lots.id', order: 'conf_lots.id' });
  }

  /** Lists of `NOT IN` that may be left out; an empty one is none left out, and holds for no row. */
  // @implements COND-2, COND-6, SQL-2
  @behavior static async lotsJoinedButOf(codes?: string[], times?: Date[]) {
    return await ConfLot.find([['conf_lot_notes.code NOT IN (?)', codes ?? SKIP], ['conf_lot_notes.at NOT IN (?)', times ?? SKIP]], { select: 'conf_lots.*', join: 'INNER JOIN conf_lot_notes ON conf_lot_notes.lot_id = conf_lots.id', order: 'conf_lots.id' });
  }

  /** Lists beside another condition of an `or()`. */
  // @implements COND-3, SQL-2
  @behavior static async lotNotesEither(codes: string[], times: string[], id: bigint) {
    return await ConfLotNote.find([ConfLotNote.or([[ConfLotNote.code, codes]], [[ConfLotNote.at, times]], [[ConfLotNote.id, id]])], { select: 'id', order: ConfLotNote.id.asc() });
  }

  // @implements COND-3, SQL-2
  @behavior static async lotNotesEitherNot(codes: string[], id: bigint) {
    return await ConfLotNote.find([ConfLotNote.or([['code NOT IN (?)', codes]], [[ConfLotNote.id, id]])], { select: 'id', order: ConfLotNote.id.asc() });
  }

  // @implements COND-3, SQL-2
  @behavior static async removeLotNotesEither(codes: string[], id: bigint) {
    await ConfLotNote.delete([ConfLotNote.or([[ConfLotNote.code, codes]], [[ConfLotNote.id, id]])]);
  }

  /** A composite key of a column of the model that is read and one of the model of the joined table. */
  // @implements COND-2, SQL-2
  @behavior static async lotsKeyedByCode(first: bigint, second: bigint, code: string) {
    return await ConfLot.find([[[ConfLot.id, ConfLotNote.code as Column<string, any>], [[first, code], [second, code]]]], { select: 'conf_lots.*', join: 'INNER JOIN conf_lot_notes ON conf_lot_notes.lot_id = conf_lots.id', order: 'conf_lots.id' });
  }

  /** A composite key of columns of the model of the joined table only. */
  // @implements COND-2, SQL-2
  @behavior static async lotsKeyedByDay(first: bigint, second: bigint, day: string) {
    return await ConfLot.find([[[ConfLotNote.lot_id as Column<bigint, any>, ConfLotNote.due as Column<string, any>], [[first, day], [second, day]]]], { select: 'conf_lots.*', join: 'INNER JOIN conf_lot_notes ON conf_lot_notes.lot_id = conf_lots.id', order: 'conf_lots.id' });
  }

  // @implements COND-5, SQL-2
  @behavior static async recodeLots(codes: string[], to: bigint) {
    await ConfLot.update([ConfLot.inSubquery([[ConfLot.id, ConfLotNote.lot_id]], [[ConfLotNote.code, codes]])], [[ConfLot.code, to]]);
  }

  // @implements COND-5, SQL-2
  @behavior static async removeLotsNotOfDays(days: string[]) {
    await ConfLot.delete([ConfLot.notInSubquery([[ConfLot.id, ConfLotNote.lot_id]], [[ConfLotNote.due, days]])]);
  }

  // @implements COND-5, SQL-2
  @behavior static async removeLotsOfTimes(times: string[]) {
    await ConfLot.delete([ConfLot.exists([[ConfLotNote.lot_id, parentRef(ConfLot.id)], [ConfLotNote.at, times]])]);
  }

  // ── a number or a boolean for a column of texts ──────────────────────────────────────────────

  // @implements COND-1, SQL-2
  @behavior static async labelsOfNumber(n: bigint) {
    return await ConfLabel.find([sql`${ConfLabel.label} = ${n}`], { order: ConfLabel.id.asc() });
  }

  // @implements COND-1, SQL-2
  @behavior static async labelsOfNumbers(ns: bigint[]) {
    return await ConfLabel.find([[sql`${ConfLabel.label} IN (?)`, ns]], { order: ConfLabel.id.asc() });
  }

  // @implements COND-1, SQL-2
  @behavior static async labelsOfFraction(n: Float) {
    return await ConfLabel.find([sql`${ConfLabel.label} = ${n}`], { select: 'kind', order: ConfLabel.id.asc() });
  }

  /** An integer as a part of the keys of a list. */
  // @implements COND-1, SQL-2
  @behavior static async labelsKeyed(first: bigint, second: bigint, n: bigint) {
    return await ConfLabel.find([[[ConfLabel.id, ConfLabel.label], [[first, n], [second, n]]]], { order: ConfLabel.id.asc() });
  }

  // @implements COND-1, COND-8
  @behavior static async labelsCast(n: bigint) {
    return await ConfLabel.find([[ConfLabel.label, dbCast(n, 'text')]], { order: ConfLabel.id.asc() });
  }

  /** The kind only, which the texts of a boolean have in common, and those of a whole number (`1` and `1.0`). */
  // @implements COND-1, SQL-2
  @behavior static async labelsOfFlag(flag: boolean) {
    return await ConfLabel.find([sql`${ConfLabel.label} = ${flag}`], { select: 'kind', order: ConfLabel.id.asc() });
  }
}
