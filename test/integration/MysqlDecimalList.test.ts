/**
 * MySQL reads a list compared with a DECIMAL column at the decimals of its values, so that every value the column holds is
 * found: 40 digits before the point and 30 after it, which no one type of JSON_TABLE holds together.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, column, ColumnsOf, DBModel, model, sql } from '../../src';
import { mysqlConfig } from '../helpers/setup';

const BIG = `1${'0'.repeat(39)}`; // 40 digits
const BIG1 = `1${'0'.repeat(38)}1`;

@model('dec_list')
class ItemModel extends DBModel {
  @column.decimal({ primaryKey: true }) id?: string;
  @column.decimal() rate?: string | null;
  @column.text() name?: string | null;
}
const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

@model('dec_note')
class NoteModel extends DBModel {
  @column.decimal({ primaryKey: true }) item_id?: string;
  @column.decimal() factor?: string;
}
const Note = NoteModel as typeof NoteModel & ColumnsOf<NoteModel>;

const ids = (rows: { id?: string }[]): string[] => rows.map((r) => r.id!).sort();

describe('MySQL: lists of DECIMAL values', () => {
  beforeAll(async () => {
    DBModel.setConfig(mysqlConfig);
    await DBModel.execute('DROP TABLE IF EXISTS dec_note, dec_list');
    await DBModel.execute('CREATE TABLE dec_list (id DECIMAL(65,0) PRIMARY KEY, rate DECIMAL(65,30), name VARCHAR(20))');
    await DBModel.execute('CREATE TABLE dec_note (item_id DECIMAL(65,0) PRIMARY KEY, factor DECIMAL(30,17))');
  });
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS dec_note, dec_list');
    await closeAllPools();
  });
  beforeEach(async () => {
    await DBModel.execute('DELETE FROM dec_note');
    await DBModel.execute('DELETE FROM dec_list');
    await DBModel.execute(
      `INSERT INTO dec_list (id, rate) VALUES (${BIG}, 0.1), (${BIG1}, 0.10000000000000001), (-${BIG}, 12345.000000000000000000000000000001), (5, NULL)`,
    );
    await DBModel.execute(`INSERT INTO dec_note (item_id, factor) VALUES (${BIG}, 0.1), (${BIG1}, 0.10000000000000001)`);
  });

  it('IN and NOT IN of 40 digits', async () => {
    expect(ids(await Item.find([[Item.id, [BIG, `-${BIG}`]]]))).toEqual([`-${BIG}`, BIG].sort());
    expect(ids(await Item.find(Item.id.notIn([BIG, `-${BIG}`])))).toEqual([BIG1, '5'].sort());
  });

  it('IN of 30 decimals', async () => {
    expect(ids(await Item.find([[Item.rate, ['0.1', '12345.000000000000000000000000000001']]]))).toEqual([`-${BIG}`, BIG].sort());
  });

  it('findById of several keys', async () => {
    expect(ids(await Item.findById({ values: [[BIG1], [`-${BIG}`]] }))).toEqual([`-${BIG}`, BIG1].sort());
  });

  it('updateMany of 40-digit keys', async () => {
    await DBModel.transaction(() => Item.updateMany([[[Item.id, BIG], [Item.name, 'u']], [[Item.id, BIG1], [Item.name, 'v']]], { keyColumns: [Item.id] }));
    const rows = await Item.find([[Item.id, [BIG, BIG1, `-${BIG}`]]], { order: Item.name.asc() });
    expect(rows.map((r) => [r.id, r.name])).toEqual([[`-${BIG}`, null], [BIG, 'u'], [BIG1, 'v']]);
  });

  it('createMany returning 41-digit keys', async () => {
    const [a, b] = [`2${'0'.repeat(40)}`, `3${'0'.repeat(40)}`];
    const made = await DBModel.transaction(() => Item.createMany([[[Item.id, a], [Item.name, 'a']], [[Item.id, b], [Item.name, 'b']]], { returning: true }));
    expect((made?.values ?? []).map((v) => String(v[0])).sort()).toEqual([a, b]);
  });

  it('delete by a list', async () => {
    await DBModel.transaction(() => Item.delete([[Item.id, [BIG1, `-${BIG}`]]]));
    expect(ids(await Item.find([]))).toEqual([BIG, '5'].sort());
  });

  it('IN of a subquery the application writes, after WHERE, ON, HAVING and WHEN', async () => {
    const [near, other] = ['0.1', '7'];
    for (const written of [
      'id IN (SELECT id FROM dec_list WHERE rate IN (?, ?))', 'id IN (SELECT dec_list.id FROM dec_note y JOIN dec_list ON dec_list.rate IN (?, ?))',
      'id IN (SELECT id FROM (SELECT id, rate FROM dec_list HAVING rate IN (?, ?)) x)', 'CASE WHEN rate IN (?, ?) THEN 1 ELSE 0 END = 1',
    ]) expect(ids(await Item.find([[written, [near, other]]]))).toEqual([BIG]);
  });

  it('a Column of a joined table is read at its own type', async () => {
    const join = 'JOIN dec_note ON dec_note.item_id = dec_list.id';
    expect(ids(await Item.find([[Note.factor, ['0.1']]], { join }))).toEqual([BIG]);
    expect(ids(await Item.find([[sql`${Note.factor} IN (?)`, ['0.1']]], { join }))).toEqual([BIG]);
  });
});
