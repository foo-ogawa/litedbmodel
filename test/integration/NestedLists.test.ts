/**
 * A list among the values of a condition, for a column whose values are no lists: the condition would compare the column with
 * the text of the list, and take rows that nobody named. It fails before the statement is sent. An array column is compared
 * with a list on PostgreSQL, and a JSON column with none.
 * Live PostgreSQL (:5433) and MySQL (:3307); tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, model, column, sql, dbCast, dbIn, type Conds } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests, sqliteConfig } from '../helpers/setup';

describe.skipIf(skipIntegrationTests).each(['sqlite', 'postgres', 'mysql'] as const)('a list among the values of a condition on %s', (kind) => {
  const Base = DBModel.createDBBase({ sqlite: sqliteConfig, postgres: pgConfig, mysql: mysqlConfig }[kind]);
  const WORDS = `nested_words_${process.pid}`;

  @model(WORDS)
  class WordModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() name?: string;
    @column.float() age?: number;
    @column.datetime() at?: string;
    @column.stringArray() tags?: string[];
    @column.json<number[]>() doc?: number[];
  }
  const Word = WordModel.asModel();

  @model(`${WORDS}_notes`)
  class NoteModel extends Base {
    @column.bigint({ primaryKey: true }) word_id?: bigint;
    @column.text() note?: string;
    @column.stringArray() kinds?: string[];
  }
  const Note = NoteModel.asModel();

  const drop = async () => { for (const table of [WORDS, `${WORDS}_notes`]) await Base.execute(`DROP TABLE IF EXISTS ${table}`); };
  beforeAll(() => Base.transaction(async () => {
    await drop();
    const [time, tags, doc] = { sqlite: ['TEXT', 'TEXT', 'TEXT'], postgres: ['TIMESTAMP', 'TEXT[]', 'JSONB'], mysql: ['DATETIME', 'JSON', 'JSON'] }[kind];
    await Base.execute(`CREATE TABLE ${WORDS} (id BIGINT PRIMARY KEY, name VARCHAR(20), age INT, at ${time}, tags ${tags}, doc ${doc})`);
    await Base.execute(`CREATE TABLE ${WORDS}_notes (word_id BIGINT PRIMARY KEY, note VARCHAR(20), kinds ${tags})`);
    await Note.createMany([[[Note.word_id, 1n], [Note.note, 'p'], [Note.kinds, ['k']]], [[Note.word_id, 2n], [Note.note, 'q'], [Note.kinds, ['l']]]]);
  }));
  beforeEach(() => Base.transaction(async () => {
    await Word.delete([[Word.id, [1, 2, 3]]] as never);
    await Word.createMany([
      [[Word.id, 1n], [Word.name, 'a'], [Word.age, 5], [Word.tags, ['a', 'b']], [Word.doc, [1]]],
      [[Word.id, 2n], [Word.name, 'b'], [Word.age, 7], [Word.tags, ['c']], [Word.doc, [2]]],
      [[Word.id, 3n], [Word.name, 'c'], [Word.age, 9], [Word.tags, ['d']], [Word.doc, [3]]],
    ]);
  }));
  afterAll(() => Base.transaction(drop));
  const ids = async () => (await Base.execute(`SELECT id FROM ${WORDS} ORDER BY id`)).rows.map((row) => Number(row.id));

  /** A list where the types take one value, as it comes from outside of them. */
  const list = (...values: unknown[]) => values as never;
  it.each<[string, () => Conds]>([
    ['the list of a column', () => [[Word.age, [list(5)]]]],
    ['one ?', () => [[sql`${Word.age} < ?`, [list(5)]]]],
    ['one ? for a text', () => [[sql`${Word.name} <> ?`, [list('a')]]]],
    ['one ? for a time', () => [[sql`${Word.at} <> ?`, [list('2026-01-01')]]]],
    ['a condition written as a string', () => [[`${Word.age} <> ?`, [list(5)]]]],
    ['a column with the name of its table', () => [[`${WORDS}.name <> ?`, [list('a')]]]],
    ['NOT IN (?)', () => [[sql`${Word.name} NOT IN (?)`, [list('a')]]]],
    ['BETWEEN ? AND ?', () => [[sql`${Word.age} BETWEEN ? AND ?`, [5, list(9)]]]],
    ['a value of the sql', () => [sql`${Word.name} <> ${[list('a')]}`]],
    ['one of two values of the sql', () => [sql`${Word.age} > ${0} AND ${Word.name} <> ${[list('a')]}`]],
    ['or()', () => [Word.or([[Word.age, 99]], [[sql`${Word.age} < ?`, [list(5)]]])]],
    ['exists()', () => [Word.exists([[Word.age, [list(5)]]])]],
    ['a composite key', () => [[[Word.id, Word.name], [[1, 'a'], [2, list('b')]]]]],
    ['a composite key of one row', () => [[[Word.id, Word.name], [[2, list('b')]]]]],
  ])('fails, and deletes no row: %s', async (_what, conditions) => {
    await expect(Base.transaction(async () => Word.delete(conditions() as never))).rejects.toThrow(/^a list is no value of a column declared .*\(in '/);
    expect(await ids()).toEqual([1, 2, 3]);
  });

  // An object is what a body of JSON or a query of `name[a]=1` gives in place of a text
  const object = { a: 1 } as never;
  it.each<[string, () => Conds]>([
    ['the value of a column', () => [[Word.name, object]]],
    ['the list of a column', () => [[Word.name, ['a', object]]]],
    ['one ?', () => [[sql`${Word.name} <> ?`, object]]],
    ['NOT IN (?)', () => [[sql`${Word.name} NOT IN (?)`, ['a', object]]]],
    ['a value of the sql', () => [sql`${Word.name} <> ${object}`]],
    ['one of two values of the sql', () => [sql`${Word.age} > ${0} AND ${Word.name} <> ${object}`]],
    ['dbIn()', () => [[Word.name, dbIn(['a', object])]]],
    ['dbCast() of another operator', () => [[Word.name, dbCast(object, 'text', '<>')]]],
    ['a composite key', () => [[[Word.id, Word.name], [[1, object]]]]],
    ['notInSubquery()', () => [Word.notInSubquery([Word.id, Word.id], [[Word.name, object]])]],
    ['dbIn() in notExists()', () => [Word.notExists([[Word.name, dbIn(['x', object])]])]],
  ])('fails, and deletes no row, for an object: %s', async (_what, conditions) => {
    await expect(Base.transaction(async () => Word.delete(conditions() as never))).rejects.toThrow(/^an object is no value of a column .*\(in '/);
    expect(await ids()).toEqual([1, 2, 3]);
  });

  it('is what an operator of JSON takes on PostgreSQL, and nothing a JSON column is compared with', async () => {
    await Base.transaction(() => Word.update([[Word.id, 1]], [[Word.doc, { a: 1 } as never]]));
    if (kind === 'postgres') expect((await Word.find([[sql`${Word.doc} @> ?`, object]])).map((word) => Number(word.id))).toEqual([1]);
    for (const conditions of [[[Word.doc, object]], [[sql`${Word.doc} = ?`, object]], [[Word.doc, [list(1)]]]]) {
      await expect(Word.find(conditions as never)).rejects.toThrow(/^a column declared @column\.json\(\) cannot be compared.* \(in 'doc'\): compare a value inside the document, or declare a column of texts @column\.text\(\)$/);
    }
  });

  // Elsewhere an array is a text of JSON, which one text is equal to and another of the same array is not
  it.each<[string, () => Conds, number[]]>([
    ['the list of an array column', () => [[Word.tags, [list('a', 'b'), list('c')]]], [1, 2]],
    ['one ? for an array column', () => [[sql`${Word.tags} = ?`, [list('a', 'b')]]], [1]],
    ['a condition on an array column written as a string', () => [[`${Word.tags} <> ?`, [list('a', 'b')]]], [2, 3]],
    ['an array column with the name of its table', () => [[`${WORDS}.tags = ?`, [list('a', 'b')]]], [1]],
    ['an array column and another one', () => [[`${Word.tags} = ? AND ${Word.age} = ?`, [list('a', 'b'), 5]]], [1]],
  ])('is what the column is compared with: %s', async (_what, conditions, named) => {
    if (kind !== 'postgres') return expect(Base.transaction(async () => Word.delete(conditions() as never))).rejects.toThrow(`on ${kind} (in 'tags')`);
    await Base.transaction(() => Word.delete(conditions() as never));
    expect(await ids()).toEqual([1, 2, 3].filter((id) => !named.includes(id)));
  });


  // The types of the columns of a joined table are those of their own model, which the columns that sql() is given say
  const joined = { select: `${WORDS}.id`, join: `INNER JOIN ${WORDS}_notes ON ${WORDS}_notes.word_id = ${WORDS}.id`, order: `${WORDS}.id` };
  const found = async (conditions: Conds) => (await Word.find(conditions as never, joined)).map((word) => Number(word.id));
  it.each<[string, (v: never) => Conds]>([
    ['the list of a column', (v) => [[Note.note, ['x', v]]]],
    ['one ?', (v) => [[sql`${Note.note} <> ?`, [v]]]],
    ['a value of the sql', (v) => [sql`${Note.note} NOT IN (${['x', v]})`]],
    ['a value beside a column with its table', (v) => [sql`${sql.ref(Note.note)} NOT IN (${['x', v]})`]],
    ['a value of two', (v) => [sql`${sql.ref(Word.id)} > ${0} AND ${sql.ref(Note.note)} NOT IN (${['x', v]})`]],
    ['a value of or()', (v) => [Word.or([sql`${sql.ref(Note.note)} NOT IN (${['x', v]})`], [sql`${sql.ref(Word.id)} = ${99}`])]],
    ['dbIn()', (v) => [[Note.note, dbIn(['x', v])]]],
    // PostgreSQL takes no key of a joined table
    ...(kind === 'postgres' ? [] : [['a composite key', (v: never) => [[[Note.word_id, Note.note], [[1, v]]]]] as [string, (v: never) => Conds]]),
  ])('fails for a column of a joined table: %s', async (_what, conditions) => {
    expect(await found(conditions('p' as never))).toEqual(expect.any(Array));
    for (const value of [list('p'), { a: 1 } as never]) await expect(found(conditions(value))).rejects.toThrow(/^an? (list|object) is no value of a column/);
  });

  if (kind === 'postgres') it('compares a list with an array column of a joined table', async () => {
    expect(await found([[sql`${Note.kinds} = ?`, [list('k')]]])).toEqual([1]);
  });

  if (kind === 'mysql') it('fills one IN (?) of two on mysql', async () => {
    await Base.transaction(() => Word.delete([[`${Word.id} IN (?) AND ${Word.age} = ?`, [[1, 2], 7]]] as never));
    expect(await ids()).toEqual([1, 3]);
  });
});
