/** MySQL: a condition the application writes of one tuple, `(a, b) IN ((?, ?))`, is of the rows whose columns are its values. */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, column, type ColumnsOf, DBModel, model } from '../../src';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';

@model('tuple_list')
class TupleModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() a?: bigint;
  @column.bigint() b?: bigint;
  @column.text() note?: string | null;
}
const Tuples = TupleModel as typeof TupleModel & ColumnsOf<TupleModel>;

const LONG = '1234567890123456789';
const NEAR = '1234567890123456800'; // The DOUBLE of both
const ROWS: [string, string][] = [[NEAR, '1'], [LONG, '1'], ['5', '1'], ['5', LONG], ['5', NEAR]];

// @verifies SQL-2, COL-3
describe.skipIf(skipIntegrationTests)('MySQL: a list of one tuple', () => {
  beforeAll(() => DBModel.setConfig(mysqlConfig));
  afterAll(async () => { await DBModel.execute('DROP TABLE IF EXISTS tuple_list'); await closeAllPools(); });

  const TUPLES: [string, unknown[][]][] = [
    ['a long number', [[LONG, 1]]], ['a long number of the second column', [['5', LONG]]], ['one with a fraction', [[`${LONG}.5`, 1]]],
    ['a bigint', [[BigInt(LONG), 1n]]], ['a short number', [['5', 1]]], ['two tuples', [[LONG, 1], ['5', LONG]]], ['three tuples', [[LONG, 1], ['5', LONG], ['-7', 1]]],
  ];
  describe.each(['BIGINT', 'BIGINT UNSIGNED', 'DECIMAL(30,0)', 'VARCHAR(40)'])('and a column of %s', (type) => {
    beforeEach(async () => {
      await DBModel.execute('DROP TABLE IF EXISTS tuple_list');
      await DBModel.execute(`CREATE TABLE tuple_list (id BIGINT PRIMARY KEY, a ${type}, b BIGINT, note VARCHAR(9), KEY (a, b))`);
      await DBModel.execute(`INSERT INTO tuple_list (id, a, b) VALUES ${ROWS.map(([a, b], i) => `(${i + 1}, '${a}', '${b}')`).join(', ')}`);
    });
    const ids = async (where: string, params: unknown[] = []): Promise<string[]> => (await DBModel.execute(`SELECT id FROM tuple_list WHERE ${where} ORDER BY id`, params)).rows.map((r) => String(r.id));

    it.each(TUPLES)('%s: finds, updates and deletes the rows of it', async (_, tuples) => {
      for (const not of ['', 'NOT ']) {
        const condition = [`(a, b) ${not}IN (${tuples.map(() => '(?, ?)').join(', ')})`, tuples.flat()] as never;
        const expected = await ids(`${not}(${tuples.map(() => '(a = ? AND b = ?)').join(' OR ')})`, tuples.flat());
        expect((await Tuples.find([condition], { order: 'id' })).map((r) => String(r.id))).toEqual(expected);
        await DBModel.transaction(() => Tuples.update([condition], [[Tuples.note, not]]));
        expect(await ids('note = ?', [not])).toEqual(expected);
        await DBModel.execute('UPDATE tuple_list SET note = NULL');
      }
      const [condition] = [[`(a, b) IN (${tuples.map(() => '(?, ?)').join(', ')})`, tuples.flat()]] as never[];
      const rest = await ids(`NOT (${tuples.map(() => '(a = ? AND b = ?)').join(' OR ')})`, tuples.flat());
      await DBModel.transaction(() => Tuples.delete([condition]));
      expect(await ids('TRUE')).toEqual(rest);
    });
  });

  describe('and columns of BIGINT', () => {
    const rowsOf = async (condition: unknown): Promise<string[]> => (await Tuples.find([condition as never], { order: 'id' })).map((r) => String(r.id));
    beforeEach(async () => {
      await DBModel.execute('DROP TABLE IF EXISTS tuple_list');
      await DBModel.execute('CREATE TABLE tuple_list (id BIGINT PRIMARY KEY, a BIGINT, b BIGINT, note VARCHAR(9), KEY (a, b))');
      await DBModel.execute(`INSERT INTO tuple_list VALUES (1, ${NEAR}, 1, 'x?'), (2, ${LONG}, 1, 'x?'), (3, NULL, ${LONG}, NULL), (4, ${LONG}, NULL, NULL), (5, NULL, NULL, NULL), (6, 5, ${LONG}, NULL)`);
    });

    it.each([
      ['NULL and a long number', '(a, b)', [null, LONG]], ['a long number and NULL', '(a, b)', [LONG, null]],
      ['three values, the first long', '(a, b, id)', [LONG, '1', '2']], ['three values, the last long', '(id, a, b)', ['6', '5', LONG]], ['three values and NULL', '(id, a, b)', ['3', null, LONG]],
    ] as [string, string, (string | null)[]][])('%s: is of the rows of `=` of each column', async (_, columns, tuple) => {
      const names = columns.slice(1, -1).split(', ') as ('id' | 'a' | 'b')[];
      const each = async (not: string): Promise<string[]> => (await DBModel.execute(`SELECT id FROM tuple_list WHERE ${not}(${names.map((c) => `${c} = ?`).join(' AND ')}) ORDER BY id`, tuple)).rows.map((r) => String(r.id));
      const list = `((${names.map(() => '?').join(', ')}))`;
      expect(await rowsOf([names.map((c) => Tuples[c]), [tuple.map((v) => (v === null ? v : BigInt(v)))]])).toEqual(await each(''));
      expect(await rowsOf([`${columns} IN ${list}`, tuple])).toEqual(await each(''));
      expect(await rowsOf([`${columns} NOT IN ${list}`, tuple])).toEqual(await each('NOT '));
    });

    it('written with a number, a name or a text beside the `?`, and beside other conditions', async () => {
      expect(await rowsOf(['(a, b) IN ((?, 1))', LONG])).toEqual(['2']);
      expect(await rowsOf(['(a, b) IN ((?, b))', LONG])).toEqual(['2']);
      expect(await rowsOf(["(b, a) IN (('1', ?))", LONG])).toEqual(['2']);
      expect(await rowsOf(["note = 'x?' AND (tuple_list.a, `b`) IN ((?, ?))", [LONG, 1]])).toEqual(['2']);
      expect(await rowsOf(['id IN (SELECT x.id FROM tuple_list x WHERE (x.a, x.b) IN ((?, ?)))', [LONG, 1]])).toEqual(['2']);
      expect(await rowsOf(['id IN (SELECT x.id FROM tuple_list y JOIN tuple_list x ON (x.a, x.b) IN ((?, ?)))', [LONG, 1]])).toEqual(['2']);
      expect(await rowsOf(['id IN (SELECT id FROM (SELECT id, a, b FROM tuple_list HAVING (a, b) IN ((?, ?))) x)', [LONG, 1]])).toEqual(['2']);
      expect(await rowsOf(['CASE WHEN (a, b) IN ((?, ?)) THEN 1 ELSE 0 END = 1', [LONG, 1]])).toEqual(['2']);
      expect(await rowsOf(['id > ? AND NOT (a, b) IN ((?, ?)) AND id IN (?, ?)', [0, LONG, 1, 1, 2]])).toEqual(['1']);
    });
  });
});
