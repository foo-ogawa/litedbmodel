/** A model that declares its key a decimal, whatever the column of the table is. */
import { behavior, type Int } from 'behavior-contracts';
import { column, DBModel, model, type ColumnsOf } from '../../../src/index';

@model('dk_rows')
class DecimalKeyModel extends DBModel {
  @column.decimal({ primaryKey: true }) id?: string;
  @column.text() note?: string | null;
}
const Row = DecimalKeyModel as typeof DecimalKeyModel & ColumnsOf<DecimalKeyModel>;

@model('dk_pairs')
class DecimalPairModel extends DBModel {
  @column.decimal({ primaryKey: true }) a?: string;
  @column.decimal({ primaryKey: true }) b?: string;
  @column.text() note?: string | null;
}
const Pair = DecimalPairModel as typeof DecimalPairModel & ColumnsOf<DecimalPairModel>;

export class DecimalKeysRepo {
  @behavior static async create(rows: { id: string; note: string }[]) {
    return await Row.createMany(rows.map((r) => [[Row.id, r.id], [Row.note, r.note]]), { returning: true });
  }

  @behavior static async upsert(rows: { id: string; note: string }[]) {
    return await Row.createMany(rows.map((r) => [[Row.id, r.id], [Row.note, r.note]]), { onConflict: Row.id, onConflictUpdate: [Row.note], returning: true });
  }

  @behavior static async ignore(rows: { id: string; note: string }[]) {
    return await Row.createMany(rows.map((r) => [[Row.id, r.id], [Row.note, r.note]]), { onConflict: Row.id, onConflictIgnore: true, returning: true });
  }

  @behavior static async rename(rows: { id: string; note: string }[]) {
    return await Row.updateMany(rows.map((r) => [[Row.id, r.id], [Row.note, r.note]]), { keyColumns: Row.id, returning: true });
  }

  @behavior static async among(ids: string[]) {
    return await Row.find([[Row.id, ids]], { order: Row.id.asc() });
  }

  @behavior static async notAmong(ids: string[]) {
    return await Row.find([['id NOT IN (?)', ids]], { order: Row.id.asc() });
  }

  /** A statement with the limit and one without it. */
  @behavior static async firstAmong(ids: string[], limit?: Int) {
    return await Row.find([[Row.id, ids]], { order: Row.id.asc(), limit });
  }

  @behavior static async either(ids: string[], note: string) {
    return await Row.find([Row.or([[Row.id, ids]], [[Row.note, note]])], { order: Row.id.asc() });
  }

  @behavior static async createPairs(rows: { a: string; b: string; note: string }[]) {
    return await Pair.createMany(rows.map((r) => [[Pair.a, r.a], [Pair.b, r.b], [Pair.note, r.note]]), { returning: true });
  }

  @behavior static async upsertPairs(rows: { a: string; b: string; note: string }[]) {
    return await Pair.createMany(rows.map((r) => [[Pair.a, r.a], [Pair.b, r.b], [Pair.note, r.note]]), { onConflict: [Pair.a, Pair.b], onConflictUpdate: [Pair.note], returning: true });
  }
}
