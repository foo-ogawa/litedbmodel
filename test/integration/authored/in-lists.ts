/** A list of each type of column, as an application writes it. */
import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, DBModel, model, type ColumnsOf } from '../../../src';

@model('scp_posts')
class PostModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() title?: string;
  @column.uuid() guid?: string;
}
const Post = PostModel as typeof PostModel & ColumnsOf<PostModel>;

@model('scp_typed')
class TypedModel extends DBModel {
  @column.bigint() big?: bigint;
  @column.text() txt?: string;
  @column.boolean() flag?: boolean;
  @column.datetime() ts?: string;
  @column.decimal() amt?: string;
  @column.text() label?: string;
}
const Typed = TypedModel as typeof TypedModel & ColumnsOf<TypedModel>;

export class InLists {
  @behavior static async byIds(ids: bigint[]) {
    return await Post.find([[Post.id, ids]], { select: 'id, title', order: Post.id.asc() });
  }
  @behavior static async byGuids(guids: string[]) {
    return await Post.find([[Post.guid, guids]], { select: 'id, guid', order: Post.id.asc() });
  }
  @behavior static async byBig(keys: bigint[]) {
    return await Typed.find([[Typed.big, keys]], { select: 'label', order: Typed.label.asc() });
  }
  @behavior static async byTxt(keys: string[]) {
    return await Typed.find([[Typed.txt, keys]], { select: 'label', order: Typed.label.asc() });
  }
  @behavior static async byFlag(keys: boolean[]) {
    return await Typed.find([[Typed.flag, keys]], { select: 'label', order: Typed.label.asc() });
  }
  @behavior static async byTs(keys: string[]) {
    return await Typed.find([[Typed.ts, keys]], { select: 'label', order: Typed.label.asc() });
  }
  @behavior static async byAmt(keys: string[]) {
    return await Typed.find([[Typed.amt, keys]], { select: 'label', order: Typed.label.asc() });
  }
}
