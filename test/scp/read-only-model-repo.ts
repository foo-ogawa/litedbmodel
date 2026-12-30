/** Writes to a model that is defined by SQL: none of these is generated. */
import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, DBModel, model, sql, type ColumnsOf } from '../../src';

@model('read_only_view')
class ListedModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() title?: string;
  static QUERY = sql`SELECT id, title FROM read_only_rows`;
}
export const Listed = ListedModel as typeof ListedModel & ColumnsOf<ListedModel>;

export class ReadOnly {
  @behavior static async createOne(title: string) {
    await Listed.create([[Listed.title, title]]);
  }
  @behavior static async createRows(titles: string[]) {
    await Listed.createMany(titles.map((t) => [[Listed.title, t]] as const));
  }
  @behavior static async updateOne(id: bigint, title: string) {
    await Listed.update([[Listed.id, id]], [[Listed.title, title]]);
  }
  @behavior static async updateRows(rows: { id: bigint; title: string }[]) {
    await Listed.updateMany(rows.map((r) => [[Listed.id, r.id], [Listed.title, r.title]] as const), { keyColumns: Listed.id });
  }
  @behavior static async deleteOne(id: bigint) {
    await Listed.delete([[Listed.id, id]]);
  }
}
