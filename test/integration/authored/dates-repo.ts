/** A `Date` written to, and compared with, a column of times, and the text of a day with one of days, in methods that are generated. */

import { behavior } from 'behavior-contracts';
import { column, DBModel, model, sql, type ColumnsOf } from '../../../src/index';

@model('wd_items')
class DayModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.date() d?: string | null;
  @column.datetime() at?: string | null;

  /** A day for the column of days, and a time for the one of times. */
  static from(d: string, at: Date) {
    return [[sql`${Day.d} >= ?`, d], [sql`${Day.at} >= ?`, at]];
  }
}
export const Day = DayModel as typeof DayModel & ColumnsOf<DayModel>;

export class DatesRepo {
  @behavior static async create(id: bigint, d: string, at: Date) {
    await Day.create([[Day.id, id], [Day.d, d], [Day.at, at]]);
  }
  @behavior static async upsert(id: bigint, d: string, at: Date) {
    await Day.create([[Day.id, id], [Day.d, d], [Day.at, at]], { onConflict: Day.id, onConflictUpdate: [Day.d, Day.at] });
  }
  @behavior static async createMany(rows: { id: bigint; d: string; at: Date }[]) {
    await Day.createMany(rows.map((r) => [[Day.id, r.id], [Day.d, r.d], [Day.at, r.at]]));
  }
  @behavior static async update(id: bigint, d: string, at: Date) {
    await Day.update([[Day.id, id]], [[Day.d, d], [Day.at, at]]);
  }
  @behavior static async updateMany(rows: { id: bigint; d: string; at: Date }[]) {
    await Day.updateMany(rows.map((r) => [[Day.id, r.id], [Day.d, r.d], [Day.at, r.at]]), { keyColumns: Day.id });
  }
  @behavior static async on(d: string) {
    return await Day.find([[Day.d, d]], { order: Day.id.asc() });
  }
  @behavior static async at(at: Date) {
    return await Day.find([[Day.at, at]], { order: Day.id.asc() });
  }
  @behavior static async since(d: string, at: Date) {
    return await Day.find([[sql`${Day.d} >= ?`, d], [sql`${Day.at} >= ?`, at]], { order: Day.id.asc() });
  }
  @behavior static async sinceByModel(d: string, at: Date) {
    return await Day.find(Day.from(d, at) as never, { order: Day.id.asc() });
  }
  @behavior static async between(from: string, to: string) {
    return await Day.find([sql`${Day.d} BETWEEN ${from} AND ${to}`], { order: Day.id.asc() });
  }
  @behavior static async asText(d: string, at: Date) {
    return await Day.find([[`${Day.d} >= ?`, d], [`${Day.at} >= ?`, at]], { order: Day.id.asc() });
  }
  @behavior static async among(days: string[]) {
    return await Day.find([[Day.d, days]], { order: Day.id.asc() });
  }
  @behavior static async constant() {
    return await Day.find([[Day.at, new Date('2024-01-01T20:00:00.000Z')]], { order: Day.id.asc() });
  }
}
