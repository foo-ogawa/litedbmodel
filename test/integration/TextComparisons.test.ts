/**
 * A column of texts takes a text and no number or boolean on MySQL, which would compare the two as
 * numbers, where 'k3f9' is 0 and '7abc' is 7.
 * Live MySQL (:3307); tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, model, column, sql, dbCast, dbCastIn, dbRaw, dbIn, type Conds } from '../../src';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';

// @verifies FR-024-05
describe.skipIf(skipIntegrationTests)('a value for a column of texts on mysql', () => {
  const Base = DBModel.createDBBase(mysqlConfig);
  const TOKENS = `text_tokens_${process.pid}`;

  @model(TOKENS)
  class TokenModel extends Base {
    @column.text({ primaryKey: true }) token?: string;
    @column.bigint() num?: bigint;
  }
  const Token = TokenModel.asModel();

  @model(`${TOKENS}_notes`)
  class NoteModel extends Base {
    @column.bigint({ primaryKey: true }) num2?: bigint;
    @column.text() note?: string;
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
    ['a list of the sql', (v) => found([sql`${Token.token} IN (${['zz', v]})`])],
    ['a list of the sql with SQL in it', (v) => found([sql`${Token.token} IN (${[v, dbRaw("'zz'")] as never})`])],
    ['a joined column, a list of the sql with SQL in it', (v) => joined([sql`${Note.note} IN (${[v, dbRaw("'zz'")] as never})`])],
    ['BETWEEN ? AND ?', (v) => found([[sql`${Token.token} BETWEEN ? AND ?`, [v, v]]])],
    ['a composite key', (v) => found([[[Token.num, Token.token], [[1, v], [3, v], [4, v]]]])],
    ['or()', (v) => found([Token.or([[Token.token, v]], [[Token.num, 99]])])],
    ['inSubquery()', (v) => found([Token.inSubquery([Token.num, Note.num2], [[Note.note, v]])])],
    ['a joined column', (v) => joined([[Note.note, v]])],
    ['a joined column of the sql', (v) => joined([sql`${sql.ref(Note.note)} = ${v} AND ${Token.num} > ${0}`])],
    ['findById()', async (v) => nums(await Token.findById({ values: [[v]] }) as never)],
    ['dbCast()', (v) => found([[Token.token, dbCast(v, 'char')]])],
    ['dbCastIn()', (v) => found([[Token.token, dbCastIn([v], 'char')]])],
  ])('takes a text, and nothing else: %s', async (what, rows) => {
    for (const none of ['0', '70']) expect(await rows(none as never), none).toEqual([]);
    expect(await rows('7' as never)).toEqual([4]);
    // A value that is no text is one where the caller casts it, and fails anywhere else
    for (const [value, casts] of [[7, [4]], [7n, [4]], [0, []], [false, []]] as const) {
      if (what.startsWith('dbCast')) expect(await rows(value as never), String(value)).toEqual(casts);
      else await expect((async () => rows(value as never))(), String(value)).rejects.toThrow(/ is no value of a column declared @column\.text\(\)/);
    }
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

  // @verifies FR-024-07
  it('leaves the type of a value compared with an expression to the caller', async () => {
    expect(await found([['TRIM(token) = ?', 7]])).toEqual([3, 4]); // MySQL compares the two as numbers
    expect(await found([['TRIM(token) = ?', '7']])).toEqual([4]);
    expect(await found([['TRIM(token) = ?', dbCast(7, 'char')]])).toEqual([4]);
    expect(await found([sql`TRIM(${Token.token}) = ${7}`])).toEqual([3, 4]);
  });

  it('reads the condition of a long list', async () => {
    const many = Array.from({ length: 5000 }, (_, i) => i + 4);
    expect(await found([sql`${Token.num} IN (${many}) AND ${Token.token} = ${'7'}`])).toEqual([4]);
    expect(await found([sql`${Token.token} IN (${[...many.slice(4), 0].map(String)})`])).toEqual([]);
  });

  it('updates and deletes the rows of the text', async () => {
    await expect(Base.transaction(async () => {
      await Token.updateMany([[[Token.token, '7'], [Token.num, 40]], [[Token.token, '0'], [Token.num, 50]]], { keyColumns: [Token.token] });
      expect(nums(await Token.find([]))).toEqual([1, 2, 3, 40]);
      await Token.delete([[Token.token, '0']]);
      await Token.delete([[Token.token, '7']]);
      expect(nums(await Token.find([]))).toEqual([1, 2, 3]);
      throw new Error('back');
    })).rejects.toThrow('back');
  });
});
