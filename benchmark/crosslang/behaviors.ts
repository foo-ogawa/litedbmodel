/**
 * The 19 operations of the cross-language bench, as an application writes them over its models.
 *
 * Every litedbmodel cell runs these: the `runtime` one calls them, and the code of the others is generated of them
 * (`gen-native.ts`). There is no second declaration, and no SQL: the hand-written cells take the statements the generated
 * code runs (`derive-ops.ts`). A write runs in the transaction its cell opens around the call.
 */

// @implements BENCH-1
import 'reflect-metadata';
import { behavior, type Int } from 'behavior-contracts';
import { belongsTo, column, DBModel, hasMany, model, type ColumnsOf } from '../../dist/index.cjs';

// @implements BENCH-1
@model('benchmark_users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
  @column.text() email?: string;
  @column.text() name?: string;

  @hasMany(() => [User.id, Post.author_id], { order: () => Post.id.asc() })
  declare posts: Promise<PostModel[]>;
}
// @implements BENCH-1
const User = UserModel as typeof UserModel & ColumnsOf<UserModel>;

// @implements BENCH-1
@model('benchmark_posts')
class PostModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
  @column.text() title?: string;
  @column.text() content?: string;
  @column.bigint() published?: bigint;
  @column.bigint() author_id?: bigint;
  @column.datetime() created_at?: string;

  @belongsTo(() => [Post.author_id, User.id])
  declare author: Promise<UserModel | null>;

  @hasMany(() => [Post.id, Comment.post_id], { order: () => Comment.id.asc() })
  declare comments: Promise<CommentModel[]>;
}
// @implements BENCH-1
const Post = PostModel as typeof PostModel & ColumnsOf<PostModel>;

// @implements BENCH-1
@model('benchmark_comments')
class CommentModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
  @column.text() body?: string;
  @column.bigint() post_id?: bigint;
}
// @implements BENCH-1
const Comment = CommentModel as typeof CommentModel & ColumnsOf<CommentModel>;

// @implements BENCH-1
@model('benchmark_tenant_users')
class TenantUserModel extends DBModel {
  @column.bigint({ primaryKey: true }) tenant_id?: bigint;
  @column.bigint({ primaryKey: true }) user_id?: bigint;
  @column.text() name?: string;

  @hasMany(() => [[TenantUser.tenant_id, TenantPost.tenant_id], [TenantUser.user_id, TenantPost.user_id]], { order: () => TenantPost.post_id.asc() })
  declare posts: Promise<TenantPostModel[]>;
}
// @implements BENCH-1
const TenantUser = TenantUserModel as typeof TenantUserModel & ColumnsOf<TenantUserModel>;

// @implements BENCH-1
@model('benchmark_tenant_posts')
class TenantPostModel extends DBModel {
  @column.bigint({ primaryKey: true }) tenant_id?: bigint;
  @column.bigint({ primaryKey: true }) post_id?: bigint;
  @column.bigint() user_id?: bigint;
  @column.text() title?: string;

  @hasMany(() => [[TenantPost.tenant_id, TenantComment.tenant_id], [TenantPost.post_id, TenantComment.post_id]], { order: () => TenantComment.comment_id.asc() })
  declare comments: Promise<TenantCommentModel[]>;
}
// @implements BENCH-1
const TenantPost = TenantPostModel as typeof TenantPostModel & ColumnsOf<TenantPostModel>;

// @implements BENCH-1
@model('benchmark_tenant_comments')
class TenantCommentModel extends DBModel {
  @column.bigint({ primaryKey: true }) tenant_id?: bigint;
  @column.bigint({ primaryKey: true }) comment_id?: bigint;
  @column.bigint() post_id?: bigint;
  @column.text() body?: string;
}
// @implements BENCH-1
const TenantComment = TenantCommentModel as typeof TenantCommentModel & ColumnsOf<TenantCommentModel>;

// @implements BENCH-1
interface NewUser { email: string; name: string }
// @implements BENCH-1
interface UserName { id: bigint; name: string }

// @implements BENCH-1
export class Bench {
  // @implements BENCH-1
  @behavior static async findAll() {
    return await User.find([], { order: User.id.asc(), limit: 100 });
  }

  // @implements BENCH-1
  @behavior static async filterPaginateSort(published: bigint) {
    return await Post.find([[Post.published, published]], { order: Post.created_at.desc(), limit: 20, offset: 10 });
  }

  // @implements BENCH-1
  @behavior static async findFirst(name: string) {
    return await User.findOne(User.name.like(name), { order: User.id.asc() });
  }

  // @implements BENCH-1
  @behavior static async findUnique(email: string) {
    return await User.findOne([[User.email, email]]);
  }

  // @implements BENCH-1
  @behavior static async nestedFindAll(parents: Int) {
    const users = await User.find([], { order: User.id.asc(), limit: parents });
    for (const user of users) await user.posts;
    return users;
  }

  // @implements BENCH-1
  @behavior static async nestedFindFirst(name: string) {
    const user = await User.findOne(User.name.like(name), { order: User.id.asc() });
    await user?.posts;
    return user;
  }

  // @implements BENCH-1
  @behavior static async nestedFindUnique(email: string) {
    const user = await User.findOne([[User.email, email]]);
    await user?.posts;
    return user;
  }

  // @implements BENCH-1
  @behavior static async nestedRelations(parents: Int) {
    const users = await User.find([], { order: User.id.asc(), limit: parents });
    for (const user of users) {
      for (const post of await user.posts) await post.comments;
    }
    return users;
  }

  // @implements BENCH-1
  @behavior static async compositeRelations(parents: Int) {
    const users = await TenantUser.find([], { order: TenantUser.user_id.asc(), limit: parents });
    for (const user of users) {
      for (const post of await user.posts) await post.comments;
    }
    return users;
  }

  // @implements BENCH-1
  @behavior static async create(email: string, name: string) {
    await User.create([[User.email, email], [User.name, name]]);
  }

  // @implements BENCH-1
  @behavior static async update(id: bigint, name: string) {
    await User.update([[User.id, id]], [[User.name, name]]);
  }

  // @implements BENCH-1
  @behavior static async upsert(email: string, name: string) {
    return await User.create([[User.email, email], [User.name, name]], { onConflict: User.email, onConflictUpdate: [User.name], returning: true });
  }

  // @implements BENCH-1
  @behavior static async createMany(rows: NewUser[]) {
    await User.createMany(rows.map((r) => [[User.email, r.email], [User.name, r.name]] as const));
  }

  // @implements BENCH-1
  @behavior static async upsertMany(rows: NewUser[]) {
    await User.createMany(rows.map((r) => [[User.email, r.email], [User.name, r.name]] as const), { onConflict: User.email, onConflictUpdate: [User.name] });
  }

  // @implements BENCH-1
  @behavior static async updateMany(rows: UserName[]) {
    await User.updateMany(rows.map((r) => [[User.id, r.id], [User.name, r.name]] as const), { keyColumns: User.id });
  }

  // @implements BENCH-1
  @behavior static async nestedCreate(email: string, name: string, title: string) {
    const created = await User.create([[User.email, email], [User.name, name]], { returning: true });
    await Post.create([[Post.author_id, created!.values[0][0] as bigint], [Post.title, title]]);
    return created;
  }

  // @implements BENCH-1
  @behavior static async nestedUpsert(email: string, name: string, title: string) {
    const upserted = await User.create([[User.email, email], [User.name, name]], { onConflict: User.email, onConflictUpdate: [User.name], returning: true });
    await Post.create([[Post.author_id, upserted!.values[0][0] as bigint], [Post.title, title]]);
    return upserted;
  }

  // @implements BENCH-1
  @behavior static async nestedUpdate(id: bigint, name: string, title: string) {
    await User.update([[User.id, id]], [[User.name, name]]);
    await Post.update([[Post.author_id, id]], [[Post.title, title]]);
  }

  // @implements BENCH-1
  @behavior static async delete(email: string, name: string) {
    const created = await User.create([[User.email, email], [User.name, name]], { returning: true });
    await User.delete([[User.id, created!.values[0][0] as bigint]]);
    return created;
  }
}
