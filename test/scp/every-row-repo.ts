/** Updates and deletes whose conditions can all be left out: none of these is generated. */
import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, DBModel, model, SKIP, type ColumnsOf, type Conds } from '../../src';

@model('every_row_posts')
class PostModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() title?: string;
}
export const Post = PostModel as typeof PostModel & ColumnsOf<PostModel>;

/** A default filter is not a condition of the statement's own. */
@model('every_row_posts')
class OwnedModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() title?: string;
  static get FIND_FILTER(): Conds {
    return [[Owned.id, 1n]];
  }
}
export const Owned = OwnedModel as typeof OwnedModel & ColumnsOf<OwnedModel>;

export class EveryRow {
  @behavior static async deleteBy(title?: string) {
    await Post.delete([[Post.title, title ?? SKIP]]);
  }
  @behavior static async updateBy(title?: string) {
    await Post.update([[Post.title, title ?? SKIP]], [[Post.title, 'changed']]);
  }
  @behavior static async deleteByOr(a?: string, b?: string) {
    await Post.delete([Post.or([[Post.title, a ?? SKIP]], [[Post.title, b ?? SKIP]])]);
  }
  @behavior static async updateByOr(a?: string) {
    await Post.update([Post.or([[Post.title, a ?? SKIP]])], [[Post.title, 'changed']]);
  }
  @behavior static async deleteOwned(title?: string) {
    await Owned.delete([[Owned.title, title ?? SKIP]]);
  }
  @behavior static async updateOwned(title?: string) {
    await Owned.update([[Owned.title, title ?? SKIP]], [[Owned.title, 'changed']]);
  }
}
