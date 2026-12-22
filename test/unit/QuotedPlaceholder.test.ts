/** A `?` inside quotes is text: it takes no value, and the conditions after it keep theirs. */
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { DBModel, column, condsToRecord, model, sql } from '../../src';
import type { ColumnsOf } from '../../src';
import { DBConditions } from '../../src/DBConditions';

const Base = DBModel.createDBBase({ database: ':memory:', driver: 'sqlite', max: 1 } as never);
@model('qp_item')
class ItemModel extends Base {
  @column.number({ primaryKey: true }) id?: number;
  @column.text() name?: string;
}
const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

describe('a ? inside quotes', () => {
  it.each<[string, unknown, string, unknown[]]>([
    ['text without a value', [`name LIKE '%?%'`], "name LIKE '%?%'", []],
    ['sql tag without a value', sql`${Item.name} LIKE '%?%'`, "name LIKE '%?%'", []],
    ['a quote escaped by a backslash (MySQL)', [String.raw`name = '\'?'`], String.raw`name = '\'?'`, []],
    ['a value beside it', [`name LIKE '%?%' AND age = ?`, 10], "name LIKE '%?%' AND age = ?", [10]],
    ['a list beside it', [`name <> '?' AND age IN (?)`, [10, 20]], "name <> '?' AND age IN (?, ?)", [10, 20]],
    ['a quoted name', [`"a?" = ?`, 10], '"a?" = ?', [10]],
  ])('%s', (_name, cond, text, bound) => {
    const params: unknown[] = [];
    const where = new DBConditions(condsToRecord([cond, [Item.id, 1]] as never) as never).compile(params);
    expect({ where, params }).toEqual({ where: `${text} AND id = ?`, params: [...bound, 1] });
  });

  it('leaves the rows of the next condition right', async () => {
    await Base.execute('CREATE TABLE qp_item (id INTEGER PRIMARY KEY, name TEXT)');
    await Base.execute("INSERT INTO qp_item VALUES (1, 'a?'), (2, 'b?')");
    expect((await Item.find([[`${Item.name} LIKE '%?%'`], [Item.id, 2]] as never)).map((r) => r.id)).toEqual([2]);
  });
});
