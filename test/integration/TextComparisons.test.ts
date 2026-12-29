/**
 * A number or a boolean for a column of texts is compared as a text on MySQL, which would compare the two as
 * numbers, where 'k3f9' is 0 and '7abc' is 7.
 * Live MySQL (:3307); tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, Middleware, model, column, sql, dbCast, dbCastIn, dbRaw, dbIn, type Conds } from '../../src';
import { boundAndDirect } from '../helpers/bound';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';
import { TextNumbers } from '../scp/text-number-models';

// @verifies FR-024-05
describe.skipIf(skipIntegrationTests)('a number for a column of texts on mysql', () => {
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

  it('stores every number of a batch as its text', async () => {
    const numbers = [1.5, 7, 1e21, 1e-7, 18446744073709551615n, true, false];
    const texts = ['1.5', '7', '1e21', '0.0000001', '18446744073709551615', '1', '0'];
    const stored = async () => (await Note.find([[sql`${Note.num2} >= ?`, 300]], { order: 'num2' })).map((note) => note.note);
    const rows = (values: readonly unknown[]) => values.map((v, i) => [[Note.num2, 300 + i], [Note.note, v]]) as never;
    await Base.transaction(() => Note.createMany(rows(numbers)));
    expect(await stored()).toEqual(texts);
    for (const [i, v] of numbers.entries()) expect((await Note.find([[Note.note, v as never]])).map((note) => Number(note.num2)), String(v)).toContain(300 + i);
    await Base.transaction(() => Note.createMany(rows([2.5, 8]), { onConflict: [Note.num2], onConflictUpdate: [Note.note] }));
    expect((await stored()).slice(0, 2)).toEqual(['2.5', '8']);
    await Base.transaction(() => Note.updateMany(rows([3.5, 1e21]), { keyColumns: [Note.num2] }));
    expect((await stored()).slice(0, 2)).toEqual(['3.5', '1e21']);
    await Base.transaction(() => Note.delete([[sql`${Note.num2} >= ?`, 300]]));
  });

  it('stores the numbers of a batch as a record written alone, in columns declared as texts that are of another type', async () => {
    const ITEMS = `${TOKENS}_items`;
    @model(ITEMS)
    class ItemModel extends Base {
      @column.bigint({ primaryKey: true }) id?: bigint;
      @column.text() kind?: string;
      @column.text() bits?: string;
      @column.text() price?: string;
    }
    const Item = ItemModel.asModel();
    const stored = async (from: number) => (await Base.execute(`SELECT kind, bits + 0 AS bits, price FROM ${ITEMS} WHERE id BETWEEN ? AND ? ORDER BY id`, [from, from + 9])).rows.map((row) => [row.kind, Number(row.bits), row.price]);
    const row = (id: number, value: readonly unknown[]) => [[Item.id, id], [Item.kind, value[0]], [Item.bits, value[1]], [Item.price, value[2]]] as never;
    const values = [[1, 5, 1.5], [2, 0, 0.1], [true, false, 7]];
    await Base.transaction(async () => {
      await Base.execute(`DROP TABLE IF EXISTS ${ITEMS}`);
      await Base.execute(`CREATE TABLE ${ITEMS} (id BIGINT PRIMARY KEY, kind ENUM('2','1'), bits BIT(8), price DECIMAL(30,10))`);
      for (const [i, value] of values.entries()) await Item.create(row(i, value));
      await Item.createMany(values.map((value, i) => row(10 + i, value)));
      await Base.execute(`INSERT INTO ${ITEMS} (id) VALUES (20), (21), (22)`);
      await Item.updateMany(values.map((value, i) => row(20 + i, value)), { keyColumns: [Item.id] });
    });
    const alone = await stored(0);
    expect(alone).toEqual([['2', 5, '1.5000000000'], ['1', 0, '0.1000000000'], ['2', 0, '7.0000000000']]);
    expect(await stored(10)).toEqual(alone);
    expect(await stored(20)).toEqual(alone);
    await Base.transaction(() => Base.execute(`DROP TABLE ${ITEMS}`));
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

// @verifies FR-024-05
describe.skipIf(skipIntegrationTests)('a number for a column of texts, in the generated code', () => {
  const { methods, seed } = boundAndDirect({
    source: 'test/scp/text-number-models.ts', behavior: 'TextNumbers', target: TextNumbers, tables: ['text_numbers'],
    schema: () => ['DROP TABLE IF EXISTS text_numbers', 'CREATE TABLE text_numbers (id BIGINT PRIMARY KEY, label VARCHAR(40))', "INSERT INTO text_numbers VALUES (1, 'k3f9'), (2, '7'), (3, '7abc'), (4, '1.5'), (5, '0'), (6, '1')"],
    calls: { one: [[0n], [7n]], inSql: [[0n], [7n]], inText: [[0n], [7n]], oneOf: [[[0n]], [[7n, 1n]]], flag: [[true], [false]], fraction: [[1.5], [0]], both: [[2n], [5n]] },
  }, 'mysql');

  it('finds the rows of the text', async () => {
    await Middleware.run(async () => {
      await seed();
      const ids = async (name: string, value: unknown) => ((await methods[name](value)) as { id: bigint }[]).map((row) => row.id);
      for (const name of ['one', 'inSql', 'inText']) expect([await ids(name, 0n), await ids(name, 7n)], name).toEqual([[5n], [2n]]);
      // The same argument is a number for the other column
      expect(await ids('both', 2n)).toEqual([]);
      expect([await ids('flag', true), await ids('flag', false), await ids('fraction', 1.5)]).toEqual([[6n], [5n], [4n]]);
    });
  });
});
