/** Models whose declarations read what may have another value at another call, and methods that use them. */
import 'reflect-metadata';
import { AsyncLocalStorage } from 'node:async_hooks';
import { behavior } from 'behavior-contracts';
import { column, DBModel, hasMany, model, SKIP, sql, type ColumnsOf, type Conds } from '../../src';

/** What is set anew before a call. */
export const current = { group: 1n, desc: false };
export const store = new AsyncLocalStorage<{ group: bigint }>();
const LIVE = 'live';
const live = (): Conds => [[Post.status, LIVE]];

@model('said_posts')
class PostModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.bigint() group_id?: bigint;
  @column.text() status?: string;
}
export const Post = PostModel as typeof PostModel & ColumnsOf<PostModel>;

@model('said_posts', { filter: () => [[Owned.group_id, current.group]] })
class OwnedModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.bigint() group_id?: bigint;
  @column.text() status?: string;
}
export const Owned = OwnedModel as typeof OwnedModel & ColumnsOf<OwnedModel>;

/** A filter that fails where nothing is set. */
@model('said_posts', { filter: () => [[Stored.group_id, store.getStore()!.group]] })
class StoredModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() group_id?: bigint;
  @column.text() status?: string;
}
export const Stored = StoredModel as typeof StoredModel & ColumnsOf<StoredModel>;

@model('said_posts')
class GetterModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() group_id?: bigint;
  static get FIND_FILTER(): Conds {
    return [[Getter.group_id, current.group]];
  }
}
export const Getter = GetterModel as typeof GetterModel & ColumnsOf<GetterModel>;

/** It says nothing itself. */
@model('said_posts')
class InheritingModel extends OwnedModel {}
export const Inheriting = InheritingModel as typeof InheritingModel & ColumnsOf<InheritingModel>;

@model('said_posts', { order: () => (current.desc ? Ordered.id.desc() : Ordered.id.asc()) })
class OrderedModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
}
export const Ordered = OrderedModel as typeof OrderedModel & ColumnsOf<OrderedModel>;

@model('said_mine')
class MineModel extends DBModel {
  @column.bigint() id?: bigint;
  static mine() {
    return this.withQuery(sql`SELECT id FROM said_posts WHERE group_id = ${current.group}`);
  }
}
export const Mine = MineModel;

@model('said_users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @hasMany(() => [User.id, Post.author_id], { order: () => Post.id.asc(), where: () => [[Post.group_id, current.group]] })
  declare bySetting: Promise<PostModel[]>;
  @hasMany(() => [User.id, Post.author_id], { order: () => Post.id.asc(), where: () => [sql`${Post.group_id} = ${store.getStore()?.group ?? 0n}`] })
  declare byStore: Promise<PostModel[]>;
  @hasMany(() => [User.id, Post.author_id], { order: () => (current.desc ? Post.id.desc() : Post.id.asc()) })
  declare ordered: Promise<PostModel[]>;
  @hasMany(() => [User.id, Owned.author_id], { order: () => Owned.id.asc() })
  declare owned: Promise<OwnedModel[]>;
  /** Everything it says stays as it is. */
  @hasMany(() => [User.id, Post.author_id], { order: () => Post.id.asc(), where: live })
  declare live: Promise<PostModel[]>;
}
export const User = UserModel as typeof UserModel & ColumnsOf<UserModel>;

/** It has the column the relation asks for: the column can be in the key. */
@model('said_teams')
class TeamModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() group_id?: bigint;
  @hasMany(() => [Team.id, Post.author_id], { where: () => [[Post.group_id, current.group]] })
  declare posts: Promise<PostModel[]>;
}
export const Team = TeamModel as typeof TeamModel & ColumnsOf<TeamModel>;

export class Changing {
  @behavior static async bySetting() {
    const users = await User.find([]);
    for (const user of users) await user.bySetting;
    return users;
  }
  @behavior static async byTeam() {
    const teams = await Team.find([]);
    for (const team of teams) await team.posts;
    return teams;
  }
  @behavior static async byStore() {
    const users = await User.find([]);
    for (const user of users) await user.byStore;
    return users;
  }
  @behavior static async ordered() {
    const users = await User.find([]);
    for (const user of users) await user.ordered;
    return users;
  }
  @behavior static async owned() {
    const users = await User.find([]);
    for (const user of users) await user.owned;
    return users;
  }
  @behavior static async filtered() {
    return await Owned.find([], { order: Owned.id.asc() });
  }
  @behavior static async counted() {
    return await Owned.count([]);
  }
  @behavior static async stored() {
    return await Stored.find([], { order: Stored.id.asc() });
  }
  @behavior static async byGetter() {
    return await Getter.find([], { order: Getter.id.asc() });
  }
  @behavior static async inherited() {
    return await Inheriting.find([]);
  }
  @behavior static async sorted() {
    return await Ordered.find([]);
  }
  @behavior static async mine() {
    return await Mine.mine().find([]);
  }
  @behavior static async inBody() {
    return await Post.find([[Post.group_id, current.group]], { order: Post.id.asc() });
  }
  @behavior static async renamed(status: string) {
    await Owned.update([[Owned.author_id, 1n]], [[Owned.status, status]]);
  }
  @behavior static async removed(id: bigint) {
    await Owned.delete([[Owned.id, id]]);
  }
}

/** The same models, where nothing of what may change is used. */
export class Steady {
  @behavior static async live() {
    const users = await User.find([]);
    for (const user of users) await user.live;
    return users;
  }
  @behavior static async sorted() {
    return await Ordered.find([], { order: Ordered.id.desc() });
  }
  @behavior static async created(id: bigint, group: bigint) {
    await Owned.create([[Owned.id, id], [Owned.author_id, 1n], [Owned.group_id, group], [Owned.status, LIVE]]);
  }
}

/** Methods of both: one file binds what it can. */
/** The filter is another condition, or none, by what is set. */
@model('said_posts', { filter: () => (current.group === 0n ? [] : current.desc ? [[Varying.group_id, [current.group, 2n]], [Varying.status, 'live']] : [[Varying.group_id, current.group]]) })
class VaryingModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() group_id?: bigint;
  @column.text() status?: string;
}
export const Varying = VaryingModel as typeof VaryingModel & ColumnsOf<VaryingModel>;

export class Mixed {
  @behavior static async live() {
    const users = await User.find([]);
    for (const user of users) await user.live;
    return users;
  }
  @behavior static async filtered(status?: string) {
    return await Owned.find([[Owned.status, status ?? SKIP]], { order: Owned.id.asc() });
  }
  @behavior static async one(id: bigint) {
    return await Owned.findOne([[Owned.id, id]]);
  }
  @behavior static async counted(status: string) {
    return await Owned.count([[Owned.status, status]]);
  }
  @behavior static async varying(status: string) {
    return await Varying.find([[`${Varying.status} <> ?`, status]], { order: Varying.id.asc(), limit: 3 });
  }
  @behavior static async bySetting() {
    const users = await User.find([]);
    for (const user of users) await user.bySetting;
    return users;
  }
  @behavior static async byStore() {
    const users = await User.find([]);
    for (const user of users) await user.byStore;
    return users;
  }
  @behavior static async owned() {
    const users = await User.find([]);
    for (const user of users) await user.owned;
    return users;
  }
  @behavior static async sorted() {
    return await Ordered.find([]);
  }
  @behavior static async renamed(id: bigint, status: string) {
    await Owned.update([[Owned.id, id]], [[Owned.status, status]]);
  }
}

/** Methods that read in their body a value that may change, beside one that reads none. */
export class Outside {
  @behavior static async found() {
    return await Post.find([[Post.group_id, current.group]], { order: Post.id.asc() });
  }
  @behavior static async queried() {
    return await Mine.mine().find([]);
  }
  @behavior static async retitled() {
    await Post.update([[Post.group_id, current.group]], [[Post.status, 'seen']]);
  }
  @behavior static async removed() {
    await Post.delete([[Post.group_id, current.group]]);
  }
  @behavior static async constant() {
    return await Post.find([[Post.group_id, 1n]], { order: Post.id.asc() });
  }
}
