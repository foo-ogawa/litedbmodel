/**
 * The reads whose columns the table and the declaration do not agree on, in methods that are generated: of the model's and
 * the call's `select`, of relations, of SQL written by hand and of a query-based model (GEN-14).
 */

import { behavior } from 'behavior-contracts';
import { column, DBModel, hasMany, model, type ColumnsOf } from '../../../src/index';

@model('sx_posts')
class PostModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() user_id?: bigint;
  @column.text() title?: string | null;
}
export const Post = PostModel as typeof PostModel & ColumnsOf<PostModel>;

@model('sx_posts', { select: 'id, user_id, title' })
class ChildModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() user_id?: bigint;
  @column.text() title?: string | null;
  @column.text() created_at?: string | null;
}
export const Child = ChildModel as typeof ChildModel & ColumnsOf<ChildModel>;

/** Its select does not read the key of the relation that reads it. */
@model('sx_posts', { select: 'title' })
class TitledModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() user_id?: bigint;
  @column.text() title?: string | null;
}
export const Titled = TitledModel as typeof TitledModel & ColumnsOf<TitledModel>;

@model('sx_users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string | null;
  @column.text() email?: string | null;
  @hasMany(() => [User.id, Post.user_id], { order: () => Post.id.asc() }) declare posts: Promise<PostModel[]>;
  @hasMany(() => [User.id, Child.user_id], { order: () => Child.id.asc() }) declare narrow: Promise<ChildModel[]>;
  @hasMany(() => [User.id, Titled.user_id], { order: () => Titled.title.asc() }) declare titles: Promise<TitledModel[]>;
  @hasMany(() => [User.id, Post.user_id], { order: () => Post.id.asc(), limit: 1 }) declare first: Promise<PostModel[]>;
}
export const User = UserModel as typeof UserModel & ColumnsOf<UserModel>;

/** The table has a document it does not declare, beside one it does. */
@model('sx_notes')
class NoteModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.datetime() at?: string | null;
  @column.json<{ a: number }>() doc?: { a: number } | null;
}
export const Note = NoteModel as typeof NoteModel & ColumnsOf<NoteModel>;

/** A column it declares that the table does not have. */
@model('sx_users')
class MissingModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string | null;
  @column.text() gone?: string | null;
}
export const Missing = MissingModel as typeof MissingModel & ColumnsOf<MissingModel>;

@model('sx_view')
class ViewModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string | null;
  static QUERY = 'SELECT * FROM sx_users';
}
export const View = ViewModel as typeof ViewModel & ColumnsOf<ViewModel>;

export class SelectRepo {
  /** The method reads a column of the row, and gives the row. */
  @behavior static async readFirst(id: bigint) {
    const note = await Note.findOne([[Note.id, id]]);
    if (!note) return null;
    await Note.find([[Note.at, note.at]], { order: Note.id.asc() });
    return note;
  }
  @behavior static async limited() {
    const users = await User.find([], { order: User.id.asc() });
    for (const user of users) await user.first;
    return users;
  }
  @behavior static async find() {
    return await User.find([], { order: User.id.asc() });
  }
  @behavior static async findOne(id: bigint) {
    return await User.findOne([[User.id, id]]);
  }
  @behavior static async findById(id: bigint) {
    return await User.findById({ values: [[id]] });
  }
  @behavior static async withPosts() {
    const users = await User.find([], { order: User.id.asc() });
    for (const user of users) await user.posts;
    return users;
  }
  @behavior static async withNarrow() {
    const users = await User.find([], { order: User.id.asc() });
    for (const user of users) await user.narrow;
    return users;
  }
  @behavior static async keyedSelect() {
    const users = await User.find([], { select: 'id, name', order: User.id.asc() });
    for (const user of users) await user.posts;
    return users;
  }
  /** The select of the child, or of the parent, leaves out the key: the relation is read by the caller, not by the method. */
  @behavior static async childKeyUnread() {
    return await User.find([], { order: User.id.asc() });
  }
  @behavior static async parentKeyUnread() {
    return await User.find([], { select: 'name', order: User.name.asc() });
  }
  @behavior static async missing() {
    return await Missing.find([], { order: Missing.id.asc() });
  }
  @behavior static async star() {
    return await User.find([], { select: '*', order: User.id.asc() });
  }
  @behavior static async alias() {
    return await User.find([], { select: 'id, name AS alias_name', order: User.id.asc() });
  }
  @behavior static async queried() {
    return await User.query('SELECT * FROM sx_users ORDER BY id');
  }
  @behavior static async view() {
    return await View.find([], { order: View.id.asc() });
  }
  @behavior static async joined() {
    return await User.find([], { join: 'INNER JOIN sx_posts ON sx_posts.user_id = sx_users.id', order: 'sx_posts.id' });
  }
  @behavior static async byIdsWithPosts(ids: bigint[]) {
    const users = await User.findById({ values: ids.map((id) => [id]) });
    for (const user of users) await user.posts;
    return users;
  }
  // More rows than keys
  @behavior static async byIdJoined(id: bigint) {
    return await User.findById({ values: [[id]] }, { join: 'INNER JOIN sx_posts ON sx_posts.user_id = sx_users.id', order: 'sx_posts.id' });
  }
  // `id` is a column of both tables: the statement of a list with elements is refused by the database
  @behavior static async joinedIds(ids: bigint[]) {
    return await User.find([[User.id, ids]], { join: 'INNER JOIN sx_posts ON sx_posts.user_id = sx_users.id' });
  }
}

/** Selects with expressions, each with the name it gives. */
export class ExpressionRepo {
  @behavior static async upperAsName() {
    return await User.find([], { select: 'id, UPPER(name) AS name', order: User.id.asc() });
  }
  @behavior static async upperAsOther() {
    return await User.find([], { select: 'id, UPPER(name) AS uname', order: User.id.asc() });
  }
  @behavior static async upperCaseAlias() {
    return await User.find([], { select: 'id, name AS NAME', order: User.id.asc() });
  }
  @behavior static async coalesce() {
    return await User.find([], { select: 'id, COALESCE(name, email) AS c', order: User.id.asc() });
  }
  @behavior static async distinct() {
    return await User.find([], { select: 'DISTINCT name', order: User.name.asc() });
  }
  @behavior static async tableStar() {
    return await User.find([], { select: 'sx_users.*', order: User.id.asc() });
  }
  @behavior static async counted() {
    return await User.find([], { select: 'name, COUNT(*) AS n', group: 'name', order: User.name.asc() });
  }
}
