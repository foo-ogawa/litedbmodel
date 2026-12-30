/** Lists of a condition written as a text that names more than its column. */
import { behavior } from 'behavior-contracts';
import { column, DBModel, hasMany, model, parentRef, sql, type ColumnsOf } from '../../../src/index';

const FAR = ['12345678901234567890.0000000001', '1'];

@model('nl_rows')
class NlRowModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() code?: string | null;
  @column.decimal() price?: string | null;
  @column.bigint() n?: bigint | null;
  @column.datetime() at?: string | null;

  @hasMany(() => [NlRow.id, NlOther.row_id], { order: () => NlOther.id.asc(), where: () => [[NlOther.price, FAR]] })
  declare byColumn: Promise<NlOtherModel[]>;

  @hasMany(() => [NlRow.id, NlOther.row_id], { order: () => NlOther.id.asc(), where: () => [['price IN (?)', FAR]] })
  declare byText: Promise<NlOtherModel[]>;

  @hasMany(() => [NlRow.id, NlOther.row_id], { order: () => NlOther.id.asc(), where: () => [['id > 0 AND price IN (?)', FAR]] })
  declare byLater: Promise<NlOtherModel[]>;

  @hasMany(() => [NlRow.id, NlOther.row_id], { order: () => NlOther.id.asc(), where: () => [['PRICE IN (?)', FAR]] })
  declare byUpper: Promise<NlOtherModel[]>;

  @hasMany(() => [NlRow.id, NlOther.row_id], { order: () => NlOther.id.asc(), where: () => [['id > 0 AND price IN (?)', FAR.slice(0, 1)]] })
  declare byOne: Promise<NlOtherModel[]>;

  @hasMany(() => [NlRow.id, NlOther.row_id], { order: () => NlOther.id.asc(), where: () => [['id > 0 AND price NOT IN (?)', FAR]] })
  declare byNeither: Promise<NlOtherModel[]>;

  @hasMany(() => [NlRow.id, NlOther.row_id], { order: () => NlOther.id.asc(), where: () => [NlOther.or([['price IN (?)', FAR]], [['id > 0 AND price IN (?)', FAR]])] })
  declare byEither: Promise<NlOtherModel[]>;

  @hasMany(() => [NlRow.id, NlOther.row_id], { order: () => NlOther.id.asc(), where: () => [['id > 0 AND price IN (?)', FAR]], limit: 5 })
  declare byLimited: Promise<NlOtherModel[]>;
}
const NlRow = NlRowModel as typeof NlRowModel & ColumnsOf<NlRowModel>;

@model('nl_others')
class NlOtherModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() row_id?: bigint | null;
  @column.decimal() price?: string | null;
}
const NlOther = NlOtherModel as typeof NlOtherModel & ColumnsOf<NlOtherModel>;

export class NamedListsRepo {
  @behavior static async findAfter(prices: string[]) {
    return await NlRow.find([['id > 0 AND price IN (?)', prices]], { order: NlRow.id.asc() });
  }

  @behavior static async renameAfter(prices: string[]) {
    await NlRow.update([['id > 0 AND price IN (?)', prices]], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeAfter(prices: string[]) {
    await NlRow.delete([['id > 0 AND price IN (?)', prices]]);
  }

  @behavior static async findAfterNot(prices: string[]) {
    return await NlRow.find([['id > 0 AND price NOT IN (?)', prices]], { order: NlRow.id.asc() });
  }

  @behavior static async renameAfterNot(prices: string[]) {
    await NlRow.update([['id > 0 AND price NOT IN (?)', prices]], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeAfterNot(prices: string[]) {
    await NlRow.delete([['id > 0 AND price NOT IN (?)', prices]]);
  }

  @behavior static async findAny(prices: string[]) {
    return await NlRow.find([NlRow.or([['price IN (?)', prices]], [[NlRow.code, 'zz']])], { order: NlRow.id.asc() });
  }

  @behavior static async renameAny(prices: string[]) {
    await NlRow.update([NlRow.or([['price IN (?)', prices]], [[NlRow.code, 'zz']])], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeAny(prices: string[]) {
    await NlRow.delete([NlRow.or([['price IN (?)', prices]], [[NlRow.code, 'zz']])]);
  }

  @behavior static async findAnyNot(prices: string[]) {
    return await NlRow.find([NlRow.or([['price NOT IN (?)', prices]], [[NlRow.code, 'zz']])], { order: NlRow.id.asc() });
  }

  @behavior static async renameAnyNot(prices: string[]) {
    await NlRow.update([NlRow.or([['price NOT IN (?)', prices]], [[NlRow.code, 'zz']])], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeAnyNot(prices: string[]) {
    await NlRow.delete([NlRow.or([['price NOT IN (?)', prices]], [[NlRow.code, 'zz']])]);
  }

  @behavior static async findAnyAfter(prices: string[]) {
    return await NlRow.find([NlRow.or([['id > 0 AND price IN (?)', prices]], [[NlRow.code, 'zz']])], { order: NlRow.id.asc() });
  }

  @behavior static async renameAnyAfter(prices: string[]) {
    await NlRow.update([NlRow.or([['id > 0 AND price IN (?)', prices]], [[NlRow.code, 'zz']])], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeAnyAfter(prices: string[]) {
    await NlRow.delete([NlRow.or([['id > 0 AND price IN (?)', prices]], [[NlRow.code, 'zz']])]);
  }

  @behavior static async findUpper(prices: string[]) {
    return await NlRow.find([['PRICE IN (?)', prices]], { order: NlRow.id.asc() });
  }

  @behavior static async renameUpper(prices: string[]) {
    await NlRow.update([['PRICE IN (?)', prices]], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeUpper(prices: string[]) {
    await NlRow.delete([['PRICE IN (?)', prices]]);
  }

  @behavior static async findUpperAfter(prices: string[]) {
    return await NlRow.find([['ID > 0 AND nl_rows.PRICE IN (?)', prices]], { order: NlRow.id.asc() });
  }

  @behavior static async renameUpperAfter(prices: string[]) {
    await NlRow.update([['ID > 0 AND nl_rows.PRICE IN (?)', prices]], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeUpperAfter(prices: string[]) {
    await NlRow.delete([['ID > 0 AND nl_rows.PRICE IN (?)', prices]]);
  }

  @behavior static async findAnyUpper(prices: string[]) {
    return await NlRow.find([NlRow.or([['PRICE IN (?)', prices]], [[NlRow.code, 'zz']])], { order: NlRow.id.asc() });
  }

  @behavior static async renameAnyUpper(prices: string[]) {
    await NlRow.update([NlRow.or([['PRICE IN (?)', prices]], [[NlRow.code, 'zz']])], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeAnyUpper(prices: string[]) {
    await NlRow.delete([NlRow.or([['PRICE IN (?)', prices]], [[NlRow.code, 'zz']])]);
  }

  @behavior static async findAlone(prices: string[]) {
    return await NlRow.find([['price IN (?)', prices]], { order: NlRow.id.asc() });
  }

  @behavior static async renameAlone(prices: string[]) {
    await NlRow.update([['price IN (?)', prices]], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeAlone(prices: string[]) {
    await NlRow.delete([['price IN (?)', prices]]);
  }

  @behavior static async findBefore(prices: string[]) {
    return await NlRow.find([['price IN (?) AND id > 0', prices]], { order: NlRow.id.asc() });
  }

  @behavior static async renameBefore(prices: string[]) {
    await NlRow.update([['price IN (?) AND id > 0', prices]], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeBefore(prices: string[]) {
    await NlRow.delete([['price IN (?) AND id > 0', prices]]);
  }

  @behavior static async findTagged(prices: string[]) {
    return await NlRow.find([sql`id > ${0n} AND price IN (${prices})`], { order: NlRow.id.asc() });
  }

  @behavior static async renameTagged(prices: string[]) {
    await NlRow.update([sql`id > ${0n} AND price IN (${prices})`], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeTagged(prices: string[]) {
    await NlRow.delete([sql`id > ${0n} AND price IN (${prices})`]);
  }

  @behavior static async findTaggedNot(prices: string[]) {
    return await NlRow.find([sql`id > ${0n} AND price NOT IN (${prices})`], { order: NlRow.id.asc() });
  }

  @behavior static async renameTaggedNot(prices: string[]) {
    await NlRow.update([sql`id > ${0n} AND price NOT IN (${prices})`], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeTaggedNot(prices: string[]) {
    await NlRow.delete([sql`id > ${0n} AND price NOT IN (${prices})`]);
  }

  @behavior static async findTaggedOther(prices: string[]) {
    return await NlRow.find([sql`${NlRow.id} > 0 AND price IN (${prices})`], { order: NlRow.id.asc() });
  }

  @behavior static async renameTaggedOther(prices: string[]) {
    await NlRow.update([sql`${NlRow.id} > 0 AND price IN (${prices})`], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeTaggedOther(prices: string[]) {
    await NlRow.delete([sql`${NlRow.id} > 0 AND price IN (${prices})`]);
  }

  @behavior static async findTaggedColumn(prices: string[]) {
    return await NlRow.find([sql`id > ${0n} AND ${NlRow.price} IN (${prices})`], { order: NlRow.id.asc() });
  }

  @behavior static async renameTaggedColumn(prices: string[]) {
    await NlRow.update([sql`id > ${0n} AND ${NlRow.price} IN (${prices})`], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeTaggedColumn(prices: string[]) {
    await NlRow.delete([sql`id > ${0n} AND ${NlRow.price} IN (${prices})`]);
  }

  @behavior static async findAnyTagged(prices: string[]) {
    return await NlRow.find([NlRow.or([sql`id > ${0n} AND price IN (${prices})`], [[NlRow.code, 'zz']])], { order: NlRow.id.asc() });
  }

  @behavior static async renameAnyTagged(prices: string[]) {
    await NlRow.update([NlRow.or([sql`id > ${0n} AND price IN (${prices})`], [[NlRow.code, 'zz']])], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeAnyTagged(prices: string[]) {
    await NlRow.delete([NlRow.or([sql`id > ${0n} AND price IN (${prices})`], [[NlRow.code, 'zz']])]);
  }

  @behavior static async findWhole(wholes: bigint[]) {
    return await NlRow.find([['id > 0 AND n IN (?)', wholes]], { order: NlRow.id.asc() });
  }

  @behavior static async renameWhole(wholes: bigint[]) {
    await NlRow.update([['id > 0 AND n IN (?)', wholes]], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeWhole(wholes: bigint[]) {
    await NlRow.delete([['id > 0 AND n IN (?)', wholes]]);
  }

  @behavior static async findAnyWhole(wholes: bigint[]) {
    return await NlRow.find([NlRow.or([['n IN (?)', wholes]], [[NlRow.code, 'zz']])], { order: NlRow.id.asc() });
  }

  @behavior static async renameAnyWhole(wholes: bigint[]) {
    await NlRow.update([NlRow.or([['n IN (?)', wholes]], [[NlRow.code, 'zz']])], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeAnyWhole(wholes: bigint[]) {
    await NlRow.delete([NlRow.or([['n IN (?)', wholes]], [[NlRow.code, 'zz']])]);
  }

  @behavior static async findAnyWholeNot(wholes: bigint[]) {
    return await NlRow.find([NlRow.or([['n NOT IN (?)', wholes]], [[NlRow.code, 'zz']])], { order: NlRow.id.asc() });
  }

  @behavior static async renameAnyWholeNot(wholes: bigint[]) {
    await NlRow.update([NlRow.or([['n NOT IN (?)', wholes]], [[NlRow.code, 'zz']])], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeAnyWholeNot(wholes: bigint[]) {
    await NlRow.delete([NlRow.or([['n NOT IN (?)', wholes]], [[NlRow.code, 'zz']])]);
  }

  @behavior static async findAloneWhole(wholes: bigint[]) {
    return await NlRow.find([['n IN (?)', wholes]], { order: NlRow.id.asc() });
  }

  @behavior static async renameAloneWhole(wholes: bigint[]) {
    await NlRow.update([['n IN (?)', wholes]], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeAloneWhole(wholes: bigint[]) {
    await NlRow.delete([['n IN (?)', wholes]]);
  }

  @behavior static async findTaggedWhole(wholes: bigint[]) {
    return await NlRow.find([sql`id > ${0n} AND n IN (${wholes})`], { order: NlRow.id.asc() });
  }

  @behavior static async renameTaggedWhole(wholes: bigint[]) {
    await NlRow.update([sql`id > ${0n} AND n IN (${wholes})`], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeTaggedWhole(wholes: bigint[]) {
    await NlRow.delete([sql`id > ${0n} AND n IN (${wholes})`]);
  }

  @behavior static async findTime(times: Date[]) {
    return await NlRow.find([['id > 0 AND at IN (?)', times]], { order: NlRow.id.asc() });
  }

  @behavior static async renameTime(times: Date[]) {
    await NlRow.update([['id > 0 AND at IN (?)', times]], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeTime(times: Date[]) {
    await NlRow.delete([['id > 0 AND at IN (?)', times]]);
  }

  @behavior static async findAnyTime(times: Date[]) {
    return await NlRow.find([NlRow.or([['at IN (?)', times]], [[NlRow.code, 'zz']])], { order: NlRow.id.asc() });
  }

  @behavior static async renameAnyTime(times: Date[]) {
    await NlRow.update([NlRow.or([['at IN (?)', times]], [[NlRow.code, 'zz']])], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeAnyTime(times: Date[]) {
    await NlRow.delete([NlRow.or([['at IN (?)', times]], [[NlRow.code, 'zz']])]);
  }

  @behavior static async findTaggedTime(times: Date[]) {
    return await NlRow.find([sql`id > ${0n} AND at IN (${times})`], { order: NlRow.id.asc() });
  }

  @behavior static async renameTaggedTime(times: Date[]) {
    await NlRow.update([sql`id > ${0n} AND at IN (${times})`], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeTaggedTime(times: Date[]) {
    await NlRow.delete([sql`id > ${0n} AND at IN (${times})`]);
  }

  @behavior static async findWithin(prices: string[]) {
    return await NlRow.find([NlRow.inSubquery([NlRow.id, NlOther.id], [[NlOther.price, prices]])], { order: NlRow.id.asc() });
  }

  @behavior static async renameWithin(prices: string[]) {
    await NlRow.update([NlRow.inSubquery([NlRow.id, NlOther.id], [[NlOther.price, prices]])], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeWithin(prices: string[]) {
    await NlRow.delete([NlRow.inSubquery([NlRow.id, NlOther.id], [[NlOther.price, prices]])]);
  }

  @behavior static async findExists(prices: string[]) {
    return await NlRow.find([NlRow.exists([[NlOther.id, parentRef(NlRow.id)], [NlOther.price, prices]])], { order: NlRow.id.asc() });
  }

  @behavior static async renameExists(prices: string[]) {
    await NlRow.update([NlRow.exists([[NlOther.id, parentRef(NlRow.id)], [NlOther.price, prices]])], [[NlRow.code, 'hit']]);
  }

  @behavior static async removeExists(prices: string[]) {
    await NlRow.delete([NlRow.exists([[NlOther.id, parentRef(NlRow.id)], [NlOther.price, prices]])]);
  }

  @behavior static async related(ids: bigint[]) {
    const rows = await NlRow.find([[NlRow.id, ids]], { order: NlRow.id.asc() });
    return await Promise.all(rows.map(async (r) => ({ id: r.id, byColumn: (await r.byColumn).map((o) => o.id), byText: (await r.byText).map((o) => o.id), byLater: (await r.byLater).map((o) => o.id), byUpper: (await r.byUpper).map((o) => o.id), byOne: (await r.byOne).map((o) => o.id), byNeither: (await r.byNeither).map((o) => o.id), byEither: (await r.byEither).map((o) => o.id), byLimited: (await r.byLimited).map((o) => o.id) })));
  }

  @behavior static async findJoined(prices: string[]) {
    return await NlRow.find([['nl_rows.id > 0 AND nl_rows.price IN (?)', prices]], { select: 'nl_rows.*', join: 'JOIN nl_others o ON o.id = nl_rows.id', order: NlRow.id.asc() });
  }

  @behavior static async findAlias(prices: string[]) {
    return await NlRow.find([['amount IN (?)', prices]], { tableName: '(SELECT id, price AS amount FROM nl_rows) nl_rows', select: 'id', order: 'id' });
  }

  @behavior static async findAliasNot(prices: string[]) {
    return await NlRow.find([['id > 0 AND amount NOT IN (?)', prices]], { tableName: '(SELECT id, price AS amount FROM nl_rows) nl_rows', select: 'id', order: 'id' });
  }
}
