/**
 * A user's module whose exports take their types from litedbmodel by inference. ConsumerDeclarations.test.ts compiles it
 * with `declaration: true` against the packed package: each of these types has to be nameable from there.
 */
import { belongsTo, column, Conditions, DBModel, hasMany, hasOne, model, Values, type ColumnsOf, type CondsOf } from 'litedbmodel';

@model('posts')
class PostModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
}
export const Post = PostModel as typeof PostModel & ColumnsOf<PostModel>;

@model('users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
  @hasMany(() => [User.id, Post.author_id]) declare posts: Promise<PostModel[]>;
}
export const User = UserModel as typeof UserModel & ColumnsOf<UserModel>;

function passOn<A extends unknown[], R>(f: (...args: A) => R) {
  return (...args: A): R => f(...args);
}

// The relation decorators handed on: `KeysFactory`, `RelationDecoratorOptions`
export const many = passOn(hasMany);
export const owner = passOn(belongsTo);
export const one = passOn(hasOne);
export function relationKeys(...args: Parameters<typeof hasMany>) { return args[0]; }

// The subquery conditions handed on: `KeyPair`, `CompositeKeyPairs`
export const postsOf = User.inSubquery.bind(User);
export const notPostsOf = User.notInSubquery.bind(User);
export function subqueryKeys(...args: Parameters<typeof User.inSubquery>) { return args[0]; }

// `ConditionObject`
export function userFilter() { return User._findFilterConditions(); }

// The methods that check values, handed on
export const findUsers = User.find.bind(User);
export const findUser = User.findOne.bind(User);
export const countUsers = User.count.bind(User);
export const createUser = User.create.bind(User);
export const createUsers = User.createMany.bind(User);
export const updateUsers = User.update.bind(User);
export const updateEachUser = User.updateMany.bind(User);
export const deleteUsers = User.delete.bind(User);
export const usersExist = User.exists.bind(User);
export const anyUser = User.or.bind(User);
export const addCondition = new Conditions<UserModel>().add;
export const addSqlCondition = new Conditions<UserModel>().addSql;
export const addValue = new Values<UserModel>().add;
export function userConditions(conditions: Parameters<typeof User.find>[0]) { return conditions; }

// Conditions a user's own function takes: `CondsOf`
export function filteredUsers(conditions: CondsOf<typeof DBModel>) { return User.find(conditions); }
