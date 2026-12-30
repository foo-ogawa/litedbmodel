/**
 * What an application writes: models, and `@behavior` methods over them. The tests of `lowerBehaviors` generate these.
 *
 * There is no SQL here but in the raw-SQL features (a query-based model, `` sql`…` ``).
 */

import 'reflect-metadata';
import { behavior, type Int } from 'behavior-contracts';
import { belongsTo, column, DBModel, hasMany, model, parentRef, sql, SKIP, type ColumnsOf } from '../../src';

@model('e2e_users')
export class UserModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
  @column.text() name?: string;

  @hasMany(() => [User.id, Post.author_id], { order: () => Post.id.asc() })
  declare posts: Promise<PostModel[]>;
}
export const User = UserModel as typeof UserModel & ColumnsOf<UserModel>;

@model('e2e_posts')
export class PostModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() title?: string;

  @hasMany(() => [Post.id, Comment.post_id], { order: () => Comment.id.asc() })
  declare comments: Promise<CommentModel[]>;

  @belongsTo(() => [Post.author_id, User.id])
  declare author: Promise<UserModel | null>;
}
export const Post = PostModel as typeof PostModel & ColumnsOf<PostModel>;

@model('e2e_comments')
export class CommentModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
  @column.bigint() post_id?: bigint;
  @column.text() body?: string;
}
export const Comment = CommentModel as typeof CommentModel & ColumnsOf<CommentModel>;

/** A key of two columns. */
@model('e2e_tenant_users')
export class TenantUserModel extends DBModel {
  @column.bigint({ primaryKey: true }) tenant_id?: bigint;
  @column.bigint({ primaryKey: true }) user_id?: bigint;
  @column.text() name?: string;

  @hasMany(() => [[TenantUser.tenant_id, TenantPost.tenant_id], [TenantUser.user_id, TenantPost.user_id]], { order: () => TenantPost.title.asc() })
  declare posts: Promise<TenantPostModel[]>;
}
export const TenantUser = TenantUserModel as typeof TenantUserModel & ColumnsOf<TenantUserModel>;

@model('e2e_tenant_posts')
export class TenantPostModel extends DBModel {
  @column.bigint({ primaryKey: true }) tenant_id?: bigint;
  @column.bigint({ primaryKey: true }) user_id?: bigint;
  @column.text() title?: string;
}
export const TenantPost = TenantPostModel as typeof TenantPostModel & ColumnsOf<TenantPostModel>;

/** The posts of an author, from a query with a parameter. */
@model('derived')
export class AuthorPostModel extends DBModel {
  @column.bigint() id?: bigint;
  @column.text() title?: string;

  static of(author: bigint) {
    return this.withQuery({ sql: 'SELECT id, title FROM e2e_posts WHERE author_id = ?', params: [author] });
  }
}
export const AuthorPost = AuthorPostModel as typeof AuthorPostModel & ColumnsOf<AuthorPostModel>;

export class Blog {
  /** Two levels of relations: three statements, however many users there are. */
  @behavior static async usersWithPosts() {
    const users = await User.find([], { order: User.id.asc() });
    for (const user of users) for (const post of await user.posts) await post.comments;
    return users;
  }

  @behavior static async usersByIds(ids: bigint[]) {
    return await User.find([[User.id, ids]], { order: User.id.asc() });
  }

  @behavior static async feed(authorId: bigint, title?: string, minId?: bigint) {
    return await Post.find([
      [Post.author_id, authorId],
      [sql`${Post.title} LIKE ?`, title ?? SKIP],
      [sql`${Post.id} >= ?`, minId ?? SKIP],
    ], { order: Post.id.asc() });
  }

  @behavior static async authorsWithAnyPost() {
    return await User.find([User.exists([[Post.author_id, parentRef(User.id)]])], { order: User.id.asc() });
  }

  @behavior static async usersWhoWrote(title: string) {
    return await User.find([User.inSubquery([[User.id, Post.author_id]], [[Post.title, title]])], { order: User.id.asc() });
  }

  @behavior static async postsOfAuthorView(author: bigint) {
    return await AuthorPost.of(author).find([], { order: AuthorPost.id.asc() });
  }

  @behavior static async pagedPosts(limit: Int, offset: Int) {
    return await Post.find([], { select: 'id, title', order: Post.id.asc(), limit, offset });
  }

  @behavior static async lockedPosts(authorId: bigint) {
    return await Post.find([[Post.author_id, authorId]], { select: 'id, title', order: Post.id.asc(), forShare: true });
  }

  @behavior static async tenantPostsByKeys(keys: { tenant_id: bigint; user_id: bigint }[]) {
    return await TenantPost.findById({ values: keys.map((k) => [k.tenant_id, k.user_id]) }, { order: 'tenant_id ASC, user_id ASC' });
  }

  @behavior static async tenantUsersWithPosts() {
    const users = await TenantUser.find([], { order: [TenantUser.tenant_id.asc(), TenantUser.user_id.asc()] });
    for (const user of users) await user.posts;
    return users;
  }

  @behavior static async createUser(name: string) {
    return await User.create([[User.name, name]], { returning: true });
  }

  @behavior static async renameUser(name: string, id: bigint) {
    await User.update([[User.id, id]], [[User.name, name]]);
  }

  @behavior static async removeUser(id: bigint) {
    await User.delete([[User.id, id]]);
  }

  @behavior static async createComments(rows: { post_id: bigint | null; body: string | null }[]) {
    await Comment.createMany(rows.map((r) => [[Comment.post_id, r.post_id], [Comment.body, r.body]] as const));
  }

  @behavior static async retitlePosts(rows: { id: bigint; title: string | null }[]) {
    await Post.updateMany(rows.map((r) => [[Post.id, r.id], [Post.title, r.title]] as const), { keyColumns: Post.id });
  }

  @behavior static async removeComments(ids: bigint[]) {
    await Comment.delete([[Comment.id, ids]]);
  }
}

// ── Two databases ───────────────────────────────────────────────────────────────────────────────
//
// `NamedUser` is in the database called `analytics`, `NamedPost` in the default one, and each table is in its own
// database only: a statement sent to the wrong one finds no table.

export const NAMED_DB = 'analytics';

@model('scp217_users', { connection: NAMED_DB })
export class NamedUserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
}
export const NamedUser = NamedUserModel as typeof NamedUserModel & ColumnsOf<NamedUserModel>;

@model('scp217_posts')
export class NamedPostModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() title?: string;

  /** The author is in the other database. */
  @belongsTo(() => [NamedPost.author_id, NamedUser.id])
  declare author: Promise<NamedUserModel | null>;
}
export const NamedPost = NamedPostModel as typeof NamedPostModel & ColumnsOf<NamedPostModel>;

export class NamedDb {
  @behavior static async postsWithAuthor() {
    const posts = await NamedPost.find([], { order: NamedPost.id.asc() });
    for (const post of posts) await post.author;
    return posts;
  }

  @behavior static async usersOnB() {
    return await NamedUser.find([], { order: NamedUser.id.asc() });
  }

  @behavior static async renameUserOnB(name: string, id: bigint) {
    await NamedUser.update([[NamedUser.id, id]], [[NamedUser.name, name]]);
  }
}
