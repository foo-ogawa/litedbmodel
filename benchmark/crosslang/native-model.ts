// ════════════════════════════════════════════════════════════════════════════
// ORM-bench NATIVE model — the models and the declared endpoints of the cross-lang bench.
//
// What a litedbmodel user writes: decorated models and endpoints, no SQL. `emit-native.ts` lowers them with
// `emitBehaviorModule`, once per dialect, and `gen-native.sh` runs bc's own CLI over the result to generate
// the module of every language. The schema and the seed the models describe are `orm-domain.ts`'s.
//
// 15 of the 19 ops are one endpoint of the same name. The other four write twice, the second time by the id
// the first returned, and the cell makes the two calls inside its transaction:
//
//   nestedCreate   createUser → createPost
//   nestedUpsert   upsertUser → createPost
//   nestedUpdate   updateUser → retitlePosts
//   delete         createUser → removeUser
// ════════════════════════════════════════════════════════════════════════════
import 'reflect-metadata';
import type { ColumnsOf } from '../../src';
import { column, hasMany, model } from '../../src/decorators';
import type { DeriveColumnsOptions, EndpointSet, ModelClassLike } from '../../src/scp';

@model('benchmark_users')
class User {
  declare static id: ColumnsOf<User>['id'];
  @column.number({ primaryKey: true, autoIncrement: true }) id?: number;
  @column.text() email?: string;
  @column.text() name?: string;
  @hasMany(() => [User.id, NestedPost.author_id], { order: () => NestedPost.id.asc() }) declare posts: Promise<NestedPost[]>;
}

@model('benchmark_posts')
class Post {
  @column.number({ primaryKey: true, autoIncrement: true }) id?: number;
  @column.text() title?: string;
  @column.text() content?: string;
  @column.number() published?: number;
  @column.number() author_id?: number;
  @column.text() created_at?: string;
}

/** The columns of a post the nested reads select. */
@model('benchmark_posts')
class NestedPost {
  declare static id: ColumnsOf<NestedPost>['id'];
  declare static author_id: ColumnsOf<NestedPost>['author_id'];
  @column.number({ primaryKey: true, autoIncrement: true }) id?: number;
  @column.text() title?: string;
  @column.number() author_id?: number;
  @hasMany(() => [NestedPost.id, Comment.post_id], { order: () => Comment.id.asc() }) declare comments: Promise<Comment[]>;
}

@model('benchmark_comments')
class Comment {
  declare static id: ColumnsOf<Comment>['id'];
  declare static post_id: ColumnsOf<Comment>['post_id'];
  @column.number({ primaryKey: true, autoIncrement: true }) id?: number;
  @column.text() body?: string;
  @column.number() post_id?: number;
}

@model('benchmark_tenant_users')
class TenantUser {
  declare static tenant_id: ColumnsOf<TenantUser>['tenant_id'];
  declare static user_id: ColumnsOf<TenantUser>['user_id'];
  @column.number({ primaryKey: true }) tenant_id?: number;
  @column.number({ primaryKey: true }) user_id?: number;
  @column.text() name?: string;
  @hasMany(() => [[TenantUser.tenant_id, TenantPost.tenant_id], [TenantUser.user_id, TenantPost.user_id]], { order: () => TenantPost.post_id.asc() })
  declare posts: Promise<TenantPost[]>;
}

@model('benchmark_tenant_posts')
class TenantPost {
  declare static tenant_id: ColumnsOf<TenantPost>['tenant_id'];
  declare static post_id: ColumnsOf<TenantPost>['post_id'];
  declare static user_id: ColumnsOf<TenantPost>['user_id'];
  @column.number({ primaryKey: true }) tenant_id?: number;
  @column.number({ primaryKey: true }) post_id?: number;
  @column.number() user_id?: number;
  @column.text() title?: string;
  @hasMany(() => [[TenantPost.tenant_id, TenantComment.tenant_id], [TenantPost.post_id, TenantComment.post_id]], { order: () => TenantComment.comment_id.asc() })
  declare comments: Promise<TenantComment[]>;
}

@model('benchmark_tenant_comments')
class TenantComment {
  declare static tenant_id: ColumnsOf<TenantComment>['tenant_id'];
  declare static comment_id: ColumnsOf<TenantComment>['comment_id'];
  declare static post_id: ColumnsOf<TenantComment>['post_id'];
  @column.number({ primaryKey: true }) tenant_id?: number;
  @column.number({ primaryKey: true }) comment_id?: number;
  @column.number() post_id?: number;
  @column.text() body?: string;
}

const REGISTRY: Record<string, ModelClassLike> = { User, Post, NestedPost, Comment, TenantUser, TenantPost, TenantComment };
export const models = (name: string): ModelClassLike => REGISTRY[name];
/** `id` is a SERIAL primary key; the other integers are declared as the tables declare them. */
export const columnOptions: DeriveColumnsOptions = { columnTypes: { id: 'INTEGER NOT NULL' } };

const USER = ['id', 'email', 'name'];
const byName = [{ column: 'name', op: 'like', param: 'name' }] as const;
const byEmail = [{ column: 'email', op: 'eq', param: 'email' }] as const;
const byId = [{ column: 'id', op: 'eq', param: 'id' }] as const;
const newUser = [{ column: 'email', param: 'email' }, { column: 'name', param: 'name' }];
const posts = ['posts'];

export const endpoints: EndpointSet = {
  findAll: { kind: 'read', model: User, select: USER, order: 'id ASC', limit: 100 },
  filterPaginateSort: { kind: 'read', model: Post, select: ['id', 'title', 'content', 'published', 'author_id', 'created_at'], where: [{ column: 'published', op: 'eq', param: 'published' }], order: 'created_at DESC', limit: 20, offset: 10 },
  findFirst: { kind: 'read', model: User, select: USER, where: byName, order: 'id ASC', limit: 1 },
  findUnique: { kind: 'read', model: User, select: USER, where: byEmail, limit: 1 },
  nestedFindAll: { kind: 'read', model: User, select: USER, order: 'id ASC', limit: 100, with: posts },
  nestedFindFirst: { kind: 'read', model: User, select: USER, where: byName, order: 'id ASC', limit: 1, with: posts },
  nestedFindUnique: { kind: 'read', model: User, select: USER, where: byEmail, limit: 1, with: posts },
  nestedRelations: { kind: 'read', model: User, select: USER, order: 'id ASC', limit: 100, with: [{ name: 'posts', with: ['comments'] }] },
  compositeRelations: { kind: 'read', model: TenantUser, order: 'user_id ASC', limit: 100, with: [{ name: 'posts', with: ['comments'] }] },
  create: { kind: 'create', model: User, values: newUser },
  update: { kind: 'update', model: User, set: [{ column: 'name', param: 'name' }], where: byId },
  upsert: { kind: 'create', model: User, values: newUser, onConflict: ['email'], onConflictAction: 'update' },
  createMany: { kind: 'createMany', model: User, columns: ['email', 'name'], param: 'rows' },
  upsertMany: { kind: 'createMany', model: User, columns: ['email', 'name'], param: 'rows', onConflict: ['email'], onConflictAction: 'update' },
  updateMany: { kind: 'updateMany', model: User, keyColumns: ['id'], columns: ['name'], param: 'rows' },
  // The statements of the four ops that write twice
  createUser: { kind: 'create', model: User, values: newUser, returning: ['id'] },
  upsertUser: { kind: 'create', model: User, values: newUser, onConflict: ['email'], onConflictAction: 'update', returning: ['id'] },
  createPost: { kind: 'create', model: Post, values: [{ column: 'author_id', param: 'authorId' }, { column: 'title', param: 'title' }] },
  updateUser: { kind: 'update', model: User, set: [{ column: 'name', param: 'name' }], where: byId, returning: ['id'] },
  retitlePosts: { kind: 'update', model: Post, set: [{ column: 'title', param: 'title' }], where: [{ column: 'author_id', op: 'eq', param: 'authorId' }] },
  removeUser: { kind: 'delete', model: User, where: byId },
};
