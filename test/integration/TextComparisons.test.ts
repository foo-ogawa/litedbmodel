/**
 * A number or a boolean for a column of texts is compared as a text on MySQL, which would compare the two as
 * numbers, where 'k3f9' is 0 and '7abc' is 7.
 * Live MySQL (:3307); tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, model, column, sql, dbCast, dbCastIn, dbIn, type Conds } from '../../src';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';

describe.skipIf(skipIntegrationTests)('a number for a column of texts on mysql', () => {
  const Base = DBModel.createDBBase(mysqlConfig);
  const TOKENS = `text_tokens_${process.pid}`;

  @model(TOKENS)
  class TokenModel extends Base {
    @Reflect.metadata('design:type', String) @column({ primaryKey: true }) token?: string;
    @column.bigint() num?: bigint;
  }
  const Token = TokenModel.asModel();

  @model(`${TOKENS}_notes`)
  class NoteModel extends Base {
    @column.bigint({ primaryKey: true }) num2?: bigint;
    @Reflect.metadata('design:type', String) @column() note?: string;
  }
  const Note = NoteModel.asModel();

  const drop = async () => { for (const table of [TOKENS, `${TOKENS}_notes`]) await Base.execute(`DROP TABLE IF EXISTS ${table}`); };
  beforeAll(() => Base.transaction(async () => {
    await drop();
    await Base.execute(`CREATE TABLE ${TOKENS} (token VARCHAR(40) PRIMARY KEY, num BIGINT)`);
    await Base.execute(`CREATE TABLE ${TOKENS}_notes (num2 BIGINT PRIMARY KEY, note VARCHAR(40))`);
    await Base.execute(`INSERT INTO ${TOKENS} VALUES ('k3f9', 1), ('xyz', 2), ('7abc', 3), ('7', 4)`);
    await Base.execute(`INSERT INTO ${TOKENS}_notes VALUES (1, 'aa'), (3, '7bb'), (4, '7')`);
  }));
  afterAll(() => Base.transaction(drop));

  const nums = (rows: { num?: bigint }[]) => rows.map((row) => Number(row.num)).sort();
  const found = async (conditions: Conds) => nums(await Token.find(conditions as never));
  const joined = async (conditions: Conds) => nums(await Token.find(conditions as never, { select: `${TOKENS}.*`, join: `INNER JOIN ${TOKENS}_notes ON num2 = num` }));

  it.each<[string, (v: never) => Promise<number[]>]>([
    ['a column', (v) => found([[Token.token, v]])],
    ['a list', (v) => found([[Token.token, ['zz', v]]])],
    ['dbIn()', (v) => found([[Token.token, dbIn(['zz', v])]])],
    ['one ?', (v) => found([[sql`${Token.token} = ?`, v]])],
    ['a value of the sql', (v) => found([sql`${Token.token} = ${v}`])],
    ['a value beside a number', (v) => found([sql`${Token.num} > ${0} AND ${Token.token} = ${v}`])],
    ['a value before the column', (v) => found([sql`${v} = ${sql.ref(Token.token)} AND ${Token.num} > ${0}`])],
    ['the name of a column', (v) => found([['token', v]])],
    ['a condition written as a string', (v) => found([[`num > ? AND ${TOKENS}.token = ?`, [0, v]]])],
    ['IN (?)', (v) => found([[sql`${Token.token} IN (?)`, ['zz', v]]])],
    ['BETWEEN ? AND ?', (v) => found([[sql`${Token.token} BETWEEN ? AND ?`, [v, v]]])],
    ['a composite key', (v) => found([[[Token.num, Token.token], [[1, v], [3, v], [4, v]]]])],
    ['or()', (v) => found([Token.or([[Token.token, v]], [[Token.num, 99]])])],
    ['inSubquery()', (v) => found([Token.inSubquery([Token.num, Note.num2], [[Note.note, v]])])],
    ['a joined column', (v) => joined([[Note.note, v]])],
    ['a joined column of the sql', (v) => joined([sql`${sql.ref(Note.note)} = ${v} AND ${Token.num} > ${0}`])],
    ['findById()', async (v) => nums(await Token.findById({ values: [[v]] }) as never)],
    ['dbCast()', (v) => found([[Token.token, dbCast(v, 'char')]])],
    ['dbCastIn()', (v) => found([[Token.token, dbCastIn([v], 'char')]])],
  ])('is compared as a text: %s', async (_what, rows) => {
    for (const none of [0, 0n, false, 70]) expect(await rows(none as never), String(none)).toEqual([]);
    for (const seven of [7, 7n, '7']) expect(await rows(seven as never), String(seven)).toEqual([4]);
  });

  it('finds the row that the same number was written in', async () => {
    const written = [0, 7, 1.5, -3, 9007199254740993n, true, false];
    await Base.transaction(async () => { for (const [i, v] of written.entries()) await Note.create([[Note.num2, 100 + i], [Note.note, v]] as never); });
    for (const [i, v] of written.entries()) expect((await Note.find([[Note.note, v as never]])).map((note) => Number(note.num2)), String(v)).toContain(100 + i);
    await Base.transaction(() => Note.delete([[sql`${Note.num2} >= ?`, 100]]));
  });

  it('compares what a function gives with a number as before', async () => {
    await Base.transaction(() => Base.execute(`INSERT INTO ${TOKENS}_notes VALUES (201, '{"a": 1}'), (202, '{"a": true}'), (203, '{"a": 2}')`));
    const of = async (conditions: Conds) => (await Note.find([[sql`${Note.num2} > ?`, 200], ...conditions] as never, { order: 'num2' })).map((note) => Number(note.num2));
    expect(await of([[sql`JSON_EXTRACT(${Note.note}, '$.a') = ?`, 1]])).toEqual([201]);
    expect(await of([sql`JSON_EXTRACT(${Note.note}, '$.a') <> ${1}`])).toEqual([202, 203]);
    expect(await of([[sql`JSON_EXTRACT(${Note.note}, '$.a') = ?`, true]])).toEqual([202]);
    expect(await of([[sql`CHAR_LENGTH(${Note.note}) > ?`, 8]])).toEqual([202]);
    await Base.transaction(() => Note.delete([[sql`${Note.num2} > ?`, 200]]));
  });

  it('reads the condition of a long list', async () => {
    const many = Array.from({ length: 5000 }, (_, i) => i + 4);
    expect(await found([sql`${Token.num} IN (${many}) AND ${Token.token} = ${7}`])).toEqual([4]);
    expect(await found([sql`${Token.token} IN (${[...many.slice(4), 0]})`])).toEqual([]);
  });

  it('updates and deletes the rows of the text', async () => {
    await expect(Base.transaction(async () => {
      await Token.updateMany([[[Token.token, 7 as never], [Token.num, 40]], [[Token.token, 0 as never], [Token.num, 50]]], { keyColumns: [Token.token] });
      expect(nums(await Token.find([]))).toEqual([1, 2, 3, 40]);
      await Token.delete([[Token.token, 0 as never]]);
      await Token.delete([[Token.token, 7 as never]]);
      expect(nums(await Token.find([]))).toEqual([1, 2, 3]);
      throw new Error('back');
    })).rejects.toThrow('back');
  });
});
