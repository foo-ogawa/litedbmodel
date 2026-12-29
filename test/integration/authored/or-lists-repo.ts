/** Lists beside another condition of an `or()`. */
import { behavior } from 'behavior-contracts';
import { column, DBModel, model, parentRef, type ColumnsOf } from '../../../src/index';

@model('ol_rows')
class OrRowModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() code?: string | null;
  @column.bigint() n?: bigint | null;
  @column.decimal() price?: string | null;
  @column.datetime() at?: string | null;
}
const OrRow = OrRowModel as typeof OrRowModel & ColumnsOf<OrRowModel>;

@model('ol_others')
class OrOtherModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() code?: string | null;
  @column.decimal() price?: string | null;
}
const OrOther = OrOtherModel as typeof OrOtherModel & ColumnsOf<OrOtherModel>;

export class OrListsRepo {
  @behavior static async eitherHas(codes: string[], prices: string[], id: bigint) {
    return await OrRow.find([OrRow.or([OrRow.exists([[OrOther.id, parentRef(OrRow.id)], [OrOther.code, codes]])], [OrRow.exists([[OrOther.id, parentRef(OrRow.id)], [OrOther.price, prices]])], [[OrRow.id, id]])], { order: OrRow.id.asc() });
  }

  @behavior static async either(codes: string[], id: bigint) {
    return await OrRow.find([OrRow.or([[OrRow.code, codes]], [[OrRow.id, id]])], { order: OrRow.id.asc() });
  }

  @behavior static async eitherNot(codes: string[], id: bigint) {
    return await OrRow.find([OrRow.or([['code NOT IN (?)', codes]], [[OrRow.id, id]])], { order: OrRow.id.asc() });
  }

  @behavior static async eitherNumber(numbers: bigint[], id: bigint) {
    return await OrRow.find([OrRow.or([[OrRow.n, numbers]], [[OrRow.id, id]])], { order: OrRow.id.asc() });
  }

  @behavior static async eitherPrice(prices: string[], id: bigint) {
    return await OrRow.find([OrRow.or([[OrRow.price, prices]], [[OrRow.id, id]])], { order: OrRow.id.asc() });
  }

  @behavior static async eitherTime(times: Date[], id: bigint) {
    return await OrRow.find([OrRow.or([[OrRow.at, times]], [[OrRow.id, id]])], { order: OrRow.id.asc() });
  }

  @behavior static async byPrice(prices: string[]) {
    return await OrRow.find([[OrRow.price, prices]], { order: OrRow.id.asc() });
  }

  @behavior static async byTime(times: Date[]) {
    return await OrRow.find([[OrRow.at, times]], { order: OrRow.id.asc() });
  }

  @behavior static async renameEither(codes: string[], id: bigint) {
    await OrRow.update([OrRow.or([[OrRow.code, codes]], [[OrRow.id, id]])], [[OrRow.n, 9n]]);
  }

  @behavior static async removeEither(codes: string[], times: Date[]) {
    await OrRow.delete([OrRow.or([[OrRow.code, codes]], [[OrRow.at, times]])]);
  }
}
