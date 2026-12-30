/** A relation, as an application writes it. */
import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, DBModel, hasMany, model, type ColumnsOf } from '../../../src';

@model('p150_users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;

  @hasMany(() => [User.id, Post.author_id], { order: () => Post.id.asc() })
  declare posts: Promise<PostModel[]>;
}
const User = UserModel as typeof UserModel & ColumnsOf<UserModel>;

@model('p150_posts')
class PostModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() title?: string;
  @column.bigint() author_id?: bigint;
}
const Post = PostModel as typeof PostModel & ColumnsOf<PostModel>;

export class Rel {
  @behavior static async usersWithPosts() {
    const users = await User.find([], { order: User.id.asc() });
    for (const user of users) await user.posts;
    return users;
  }
}
