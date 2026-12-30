/** MySQL: a condition of one tuple, of columns of the model or written as text, is of the rows whose columns are its values. */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, column, type ColumnsOf, DBModel, model } from '../../src';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';

@model('one_tuple')
class ExactModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() a?: bigint;
  @column.bigint() b?: bigint;
  @column.text() note?: string | null;
}
@model('one_tuple')
class TextModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() a?: string;
  @column.text() b?: string;
  @column.text() note?: string | null;
}
@model('one_tuple')
class DecimalModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.decimal() a?: string;
  @column.decimal() b?: string;
  @column.text() note?: string | null;
}
type Model = typeof ExactModel & ColumnsOf<ExactModel>;
const MODELS = { bigint: ExactModel as unknown as Model, text: TextModel as unknown as Model, decimal: DecimalModel as unknown as Model };

const LONG = '1234567890123456789';
const NEAR = '1234567890123456800'; // The DOUBLE of both
const ROWS: [string, string][] = [[NEAR, '1'], [LONG, '1'], ['5', '1'], ['5', LONG], ['5', NEAR]];
const TUPLES: Record<string, string[][]> = {
  'a long number': [[LONG, '1']], 'a long number of the second column': [['5', LONG]], 'a short number': [['5', '1']],
  'two tuples': [[LONG, '1'], ['5', LONG]], 'three tuples': [[LONG, '1'], ['5', LONG], ['-7', '1']],
};

describe.skipIf(skipIntegrationTests)('MySQL: a condition of one tuple', () => {
  beforeAll(() => DBModel.setConfig(mysqlConfig));
  afterAll(async () => { await DBModel.execute('DROP TABLE IF EXISTS one_tuple'); await closeAllPools(); });

  const ids = async (where: string, params: unknown[] = []): Promise<string[]> => (await DBModel.execute(`SELECT id FROM one_tuple WHERE ${where} ORDER BY id`, params)).rows.map((r) => String(r.id));
  const fill = async (): Promise<unknown> => {
    await DBModel.execute('DELETE FROM one_tuple');
    return DBModel.execute(`INSERT INTO one_tuple (id, a, b) VALUES ${ROWS.map(([a, b], i) => `(${i + 1}, '${a}', '${b}')`).join(', ')}`);
  };

  for (const type of ['BIGINT', 'BIGINT UNSIGNED', 'DECIMAL(30,0)']) for (const index of ['', ', KEY (a, b)']) {
    describe(`and a column of ${type}${index === '' ? '' : ' with an index'}`, () => {
      beforeAll(async () => {
        await DBModel.execute('DROP TABLE IF EXISTS one_tuple');
        await DBModel.execute(`CREATE TABLE one_tuple (id BIGINT PRIMARY KEY, a ${type}, b BIGINT, note VARCHAR(9)${index})`);
      });
      const cases = Object.keys(MODELS).flatMap((said) => ['text', 'bigint'].filter((given) => said === 'decimal' || said === given).flatMap((given) => Object.keys(TUPLES).map((name) => [said, given, name] as const)));
      it.each(cases)('declared %s, of a %s, %s: finds, updates and deletes the rows of it', async (said, given, name) => {
        const T = MODELS[said as keyof typeof MODELS];
        const tuples = TUPLES[name].map((t) => (given === 'bigint' ? t.map(BigInt) : t));
        const list = tuples.map(() => '(?, ?)').join(', ');
        const each = TUPLES[name].map(() => '(a = ? AND b = ?)').join(' OR ');
        for (const [not, condition] of [['', [[T.a, T.b], tuples]], ['', [`(a, b) IN (${list})`, tuples.flat()]], ['NOT ', [`(a, b) NOT IN (${list})`, tuples.flat()]]] as [string, never][]) {
          await fill();
          const expected = await ids(`${not}(${each})`, TUPLES[name].flat());
          const rest = await ids(`NOT (${not}(${each}))`, TUPLES[name].flat());
          expect((await T.find([condition], { order: 'id' })).map((r) => String(r.id))).toEqual(expected);
          await DBModel.transaction(() => T.update([condition], [[T.note, 'x']]));
          expect(await ids("note = 'x'")).toEqual(expected);
          await DBModel.transaction(() => T.delete([condition]));
          expect(await ids('TRUE')).toEqual(rest);
        }
      });
    });
  }

  it('written with a text, a number, a name or a Column beside the `?`: is of the rows of that tuple', async () => {
    await DBModel.execute('DROP TABLE IF EXISTS one_tuple');
    await DBModel.execute('CREATE TABLE one_tuple (id BIGINT PRIMARY KEY, a BIGINT, b BIGINT, note VARCHAR(9), KEY (a, b))');
    await fill();
    await DBModel.execute("UPDATE one_tuple SET note = 'x?'");
    const T = MODELS.bigint;
    const found = async (condition: unknown): Promise<string[]> => (await T.find([condition as never], { order: 'id' })).map((r) => String(r.id));
    expect(await found(['(a, b) IN ((?, 1))', LONG])).toEqual(['2']);
    expect(await found(['(a, b) IN ((?, b))', LONG])).toEqual(['2']);
    expect(await found(["(b, a) IN (('1', ?))", LONG])).toEqual(['2']);
    expect(await found(["note = 'x?' AND (one_tuple.a, `b`) IN ((?, ?))", [LONG, 1]])).toEqual(['2']);
    expect(await found([`(${T.a}, ${T.b}) IN ((?, ?))`, [LONG, 1]])).toEqual(['2']);
    expect(await found(['id > ? AND NOT (a, b) IN ((?, ?)) AND id IN (?, ?)', [0, LONG, 1, 1, 2]])).toEqual(['1']);
  });

  it.each([
    ['NULL and a long number', '(a, b)', [null, LONG]], ['a long number and NULL', '(a, b)', [LONG, null]], ['NULL and a short number', '(a, b)', [null, '1']],
    ['three columns, the first a long number', '(a, b, id)', [LONG, '1', '2']], ['three columns, the last a long number', '(id, a, b)', ['4', '5', LONG]], ['three columns and NULL', '(id, a, b)', ['4', null, LONG]],
  ] as [string, string, (string | null)[]][])('of %s: IN and NOT IN are of the rows of `=` of each column', async (_, columns, tuple) => {
    await DBModel.execute('DROP TABLE IF EXISTS one_tuple');
    await DBModel.execute('CREATE TABLE one_tuple (id BIGINT PRIMARY KEY, a BIGINT, b BIGINT, note VARCHAR(9), KEY (a, b))');
    await fill();
    await DBModel.execute(`INSERT INTO one_tuple (id, a, b) VALUES (6, NULL, '${LONG}'), (7, '${LONG}', NULL), (8, NULL, NULL)`);
    const T = MODELS.bigint;
    const names = columns.slice(1, -1).split(', ') as ('id' | 'a' | 'b')[];
    const each = names.map((c) => `${c} = ?`).join(' AND ');
    const marks = `(${names.map(() => '?').join(', ')})`;
    for (const [not, condition] of [['', [names.map((c) => T[c]), [tuple.map((v) => (v === null ? v : BigInt(v)))]]], ['', [`${columns} IN (${marks})`, tuple]], ['NOT ', [`${columns} NOT IN (${marks})`, tuple]]] as [string, never][]) {
      const expected = await ids(`${not}(${each})`, tuple);
      expect((await T.find([condition], { order: 'id' })).map((r) => String(r.id))).toEqual(expected);
      await DBModel.transaction(() => T.update([condition], [[T.note, 'x']]));
      expect(await ids("note = 'x'")).toEqual(expected);
      await DBModel.execute('UPDATE one_tuple SET note = NULL');
    }
  });
});
