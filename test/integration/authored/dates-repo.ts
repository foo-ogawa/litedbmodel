/** A `Date` written to, and compared with, a column of dates and one of times, in methods that are generated. */

import { behavior } from 'behavior-contracts';
import { column, DBModel, model, sql, type ColumnsOf } from '../../../src/index';

@model('wd_items')
class DayModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.date() d?: string | null;
  @column.datetime() at?: string | null;

  /** One argument, for a column of dates and one of times. */
  static from(at: Date) {
    return [[sql`${Day.d} >= ?`, at], [sql`${Day.at} >= ?`, at]];
  }
}
export const Day = DayModel as typeof DayModel & ColumnsOf<DayModel>;

export class DatesRepo {
  @behavior static async create(id: bigint, at: Date) {
    await Day.create([[Day.id, id], [Day.d, at], [Day.at, at]]);
  }
  @behavior static async upsert(id: bigint, at: Date) {
    await Day.create([[Day.id, id], [Day.d, at], [Day.at, at]], { onConflict: Day.id, onConflictUpdate: [Day.d, Day.at] });
  }
  @behavior static async createMany(rows: { id: bigint; d: Date }[]) {
    await Day.createMany(rows.map((r) => [[Day.id, r.id], [Day.d, r.d], [Day.at, r.d]]));
  }
  @behavior static async update(id: bigint, at: Date) {
    await Day.update([[Day.id, id]], [[Day.d, at], [Day.at, at]]);
  }
  @behavior static async updateMany(rows: { id: bigint; d: Date }[]) {
    await Day.updateMany(rows.map((r) => [[Day.id, r.id], [Day.d, r.d], [Day.at, r.d]]), { keyColumns: Day.id });
  }
  @behavior static async on(d: Date) {
    return await Day.find([[Day.d, d]], { order: Day.id.asc() });
  }
  @behavior static async at(at: Date) {
    return await Day.find([[Day.at, at]], { order: Day.id.asc() });
  }
  @behavior static async since(d: Date) {
    return await Day.find([[sql`${Day.d} >= ?`, d], [sql`${Day.at} >= ?`, d]], { order: Day.id.asc() });
  }
  @behavior static async sinceByModel(d: Date) {
    return await Day.find(Day.from(d) as never, { order: Day.id.asc() });
  }
  @behavior static async between(from: Date, to: Date) {
    return await Day.find([sql`${Day.d} BETWEEN ${from as never} AND ${to as never}`], { order: Day.id.asc() });
  }
  @behavior static async asText(d: Date) {
    return await Day.find([[`${Day.d} >= ?`, d], [`${Day.at} >= ?`, d]], { order: Day.id.asc() });
  }
  @behavior static async ofTwo(at: Date) {
    return await Day.find([[`COALESCE(${Day.at}, ${Day.d}) = ?`, at]], { order: Day.id.asc() });
  }
  @behavior static async among(days: Date[]) {
    return await Day.find([[Day.d, days]], { order: Day.id.asc() });
  }
  @behavior static async constant() {
    return await Day.find([[Day.d, new Date('2024-01-01T20:00:00.000Z')]], { order: Day.id.asc() });
  }
}
