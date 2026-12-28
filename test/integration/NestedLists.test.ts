/**
 * A list among the values of a condition, for a column whose values are no lists: the condition would compare the column with
 * the text of the list, and take rows that nobody named. It fails before the statement is sent. A column of an array or JSON
 * type is compared with a list, as before.
 * Live PostgreSQL (:5433) and MySQL (:3307); tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, DBToken, model, column, sql, dbCast, dbCastIn, dbIn, dbTupleIn, dbUuid, type Conds } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests, sqliteConfig } from '../helpers/setup';

describe.skipIf(skipIntegrationTests).each(['sqlite', 'postgres', 'mysql'] as const)('a list among the values of a condition on %s', (kind) => {
  const Base = DBModel.createDBBase({ sqlite: sqliteConfig, postgres: pgConfig, mysql: mysqlConfig }[kind]);
  const WORDS = `nested_words_${process.pid}`;

  @model(WORDS)
  class WordModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @Reflect.metadata('design:type', String) @column() name?: string;
    @column.number() age?: number;
    @column.datetime() at?: string;
    @column.stringArray() tags?: string[];
    @column.json<number[]>() doc?: number[];
  }
  const Word = WordModel.asModel();

  @model(`${WORDS}_notes`)
  class NoteModel extends Base {
    @column.bigint({ primaryKey: true }) word_id?: bigint;
    @Reflect.metadata('design:type', String) @column() note?: string;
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
    ['dbIn() in exists()', () => [Word.exists([[Word.age, dbIn([5, list(7)])]])]],
    ['dbIn() in notExists()', () => [Word.notExists([[Word.age, dbIn([list(5)])]])]],
    ['dbIn() in inSubquery()', () => [Word.inSubquery([Word.id, Word.id], [[Word.age, dbIn([5, list(7)])]])]],
    ['dbIn() in notInSubquery()', () => [Word.notInSubquery([Word.id, Word.id], [[Word.name, dbIn(['a', list('b')])]])]],
    ['dbCastIn() in inSubquery()', () => [Word.inSubquery([Word.id, Word.id], [[Word.name, dbCastIn(['a', list('b')], 'text')]])]],
    ['dbCast()', () => [[Word.name, dbCast(list('a'), 'text')]]],
    ['dbCast() of another operator', () => [[Word.name, dbCast(list('a'), 'text', '<>')]]],
    ['dbCast() for a ?', () => [[sql`${Word.name} <> ?`, dbCast(list('a'), 'text')]]],
    ['dbCast() in the sql', () => [sql`${Word.name} <> ${dbCast(list('a'), 'text')}`]],
    ['dbCast() in or()', () => [Word.or([[Word.age, 99]], [[Word.name, dbCast(list('a'), 'text', '<>')]])]],
    ['dbCast() in notInSubquery()', () => [Word.notInSubquery([Word.id, Word.id], [[Word.name, dbCast(list('a'), 'text')]])]],
    ['dbUuid()', () => [[Word.name, dbUuid(list('a'))]]],
    ['dbUuid() of another operator', () => [[Word.name, dbUuid(list('a'), '<>')]]],
    ['a composite key', () => [[[Word.id, Word.name], [[1, 'a'], [2, list('b')]]]]],
    ['dbTupleIn()', () => [[Word.name, dbTupleIn(['id', 'name'], [[1, list('a')]])]]],
    ['a token of another operator', () => [[Word.name, new DBToken(list('a'), '<>')]]],
    ...(kind === 'mysql' ? [['dbCast() to an array type', () => [[Word.name, dbCast(list('a'), 'text[]')]]] as [string, () => Conds]] : []),
  ])('fails, and deletes no row: %s', async (_what, conditions) => {
    await expect(Base.transaction(async () => Word.delete(conditions() as never))).rejects.toThrow(/^a list is no value of a column \(in '/);
    expect(await ids()).toEqual([1, 2, 3]);
  });

  // An object is what a body of JSON or a query of `name[a]=1` gives in place of a text
  const object = { a: 1 } as never;
  it.each<[string, () => Conds]>([
    ['an object: one ?', () => [[sql`${Word.name} <> ?`, [object]]]],
    ['an object: a value of the sql', () => [sql`${Word.name} <> ${object}`]],
    ['an object: one of two values of the sql', () => [sql`${Word.age} > ${0} AND ${Word.name} <> ${object}`]],
    ['an object: dbIn()', () => [[Word.name, dbIn(['a', object])]]],
    ['an object: dbCast()', () => [[Word.name, dbCast(object, 'text', '<>')]]],
    ['an object: a composite key', () => [[[Word.id, Word.name], [[1, object]]]]],
    ['a function: a value of the sql', () => [sql`${Word.name} <> ${(() => 'a') as never}`]],
    ['a function: dbCast()', () => [[Word.name, dbCast(() => 'a', 'text', '<>')]]],
  ])('fails, and deletes no row, for %s', async (_what, conditions) => {
    await expect(Base.transaction(async () => Word.delete(conditions() as never))).rejects.toThrow(/ is no value of a column \(in '| received an object/);
    expect(await ids()).toEqual([1, 2, 3]);
  });

  it('is no value that dbCast() writes', async () => {
    const cast = () => dbCast(list('x'), 'text');
    for (const write of [
      () => Word.create([[Word.id, 4n], [Word.name, cast()]] as never),
      () => Word.createMany([[[Word.id, 4n], [Word.name, cast()]], [[Word.id, 5n], [Word.name, 'e']]] as never),
      () => Word.update([[Word.id, 1n]], [[Word.name, cast()]] as never),
      () => Word.updateMany([[[Word.id, 1n], [Word.name, cast()]]] as never, { keyColumns: [Word.id] }),
    ]) await expect(Base.transaction(async () => write())).rejects.toThrow(TypeError);
    expect((await Base.execute(`SELECT name FROM ${WORDS} ORDER BY id`)).rows.map((row) => row.name)).toEqual(['a', 'b', 'c']);
  });

  // mysql2 writes a list as its elements, so MySQL compares no column with one
  if (kind !== 'mysql') it.each<[string, () => Conds, number[]]>([
    ['the list of an array column', () => [[Word.tags, [list('a', 'b'), list('c')]]], [1, 2]],
    ['one ? for an array column', () => [[sql`${Word.tags} = ?`, [list('a', 'b')]]], [1]],
    ['a condition on an array column written as a string', () => [[`${Word.tags} <> ?`, [list('a', 'b')]]], [2, 3]],
    ['an array column with the name of its table', () => [[`${WORDS}.tags = ?`, [list('a', 'b')]]], [1]],
    ['an array column and another one', () => [[`${Word.tags} = ? AND ${Word.age} = ?`, [list('a', 'b'), 5]]], [1]],
    ['the list of a JSON column', () => [[Word.doc, [list(1)]]], [1]],
    ['dbCast() to an array type', () => [[Word.tags, dbCast(list('a', 'b'), 'text[]')]], [1]],
  ])('is what the column is compared with: %s', async (_what, conditions, named) => {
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
    ['a composite key', (v) => [[[Note.word_id, Note.note], [[1, v]]]]],
  ])('fails for a column of a joined table: %s', async (_what, conditions) => {
    expect(await found(conditions('p' as never))).toEqual(expect.any(Array));
    for (const value of [list('p'), { a: 1 } as never]) await expect(found(conditions(value))).rejects.toThrow(/ is no value of a column( \(in '|$)| received an object/);
  });

  if (kind !== 'mysql') it('compares a list with an array column of a joined table', async () => {
    expect(await found([[sql`${Note.kinds} = ?`, [list('k')]]])).toEqual([1]);
  });

  if (kind === 'mysql') it('fills one IN (?) of two on mysql', async () => {
    await Base.transaction(() => Word.delete([[`${Word.id} IN (?) AND ${Word.age} = ?`, [[1, 2], 7]]] as never));
    expect(await ids()).toEqual([1, 3]);
  });
});
