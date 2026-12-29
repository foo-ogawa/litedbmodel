import 'reflect-metadata';
import { behavior, type Float } from 'behavior-contracts';
import { DBModel, model, column, sql, type ColumnsOf } from '../../src';

@model('text_numbers')
class LabelModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() label!: string | null;
}
export const Label = LabelModel as typeof LabelModel & ColumnsOf<LabelModel>;

/** Arguments that are numbers and booleans, compared with a column of texts. */
export class TextNumbers {
  @behavior static async one(n: bigint) { return await Label.find([[sql`${Label.label} = ?`, n]], { order: Label.id.asc() }); }
  @behavior static async inSql(n: bigint) { return await Label.find([sql`${Label.id} > ${0} AND ${Label.label} = ${n}`], { order: Label.id.asc() }); }
  @behavior static async inText(n: bigint) { return await Label.find([['text_numbers.label = ?', n]], { order: Label.id.asc() }); }
  @behavior static async oneOf(ns: bigint[]) { return await Label.find([[sql`${Label.label} IN (?)`, ns]], { order: Label.id.asc() }); }
  @behavior static async flag(b: boolean) { return await Label.find([sql`${Label.label} = ${b}`], { order: Label.id.asc() }); }
  @behavior static async both(n: bigint) { return await Label.find([sql`${Label.label} = ${n}`, [Label.id, n]], { order: Label.id.asc() }); }
  @behavior static async fraction(f: Float) { return await Label.find([sql`${Label.label} = ${f}`], { order: Label.id.asc() }); }
}
