/**
 * An SQL value (`dbRaw()`, `dbDynamic()`, `dbCast()`) among the values of a condition: it is SQL there, as it is alone, and the
 * condition finds, changes and deletes the rows it names on each database.
 * Live PostgreSQL (:5433) and MySQL (:3307); tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, model, column, sql, dbCast, dbDynamic, dbIn, dbTupleIn, dbRaw, parentRef, type Conds } from '../../src';
import { conditionsFor } from '../../src/scp/makesql';
import { mysqlConfig, pgConfig, skipIntegrationTests, sqliteConfig } from '../helpers/setup';

/** A statement is built another way while a middleware is registered. */
const WAYS = [['sqlite', false], ['sqlite', true], ['postgres', false], ['postgres', true], ['mysql', false], ['mysql', true]] as const;
const Pass = DBModel.createMiddleware({ execute: async function (next, sql, params) { return next(sql, params); } });

describe.skipIf(skipIntegrationTests).each(WAYS)('an SQL value in a list on %s, with a middleware: %s', (kind, middleware) => {
  let remove = (): void => {};
  beforeAll(() => { if (middleware) remove = DBModel.use(Pass); });
  afterAll(() => remove());

  const Base = DBModel.createDBBase({ sqlite: sqliteConfig, postgres: pgConfig, mysql: mysqlConfig }[kind]);
  const [WORDS, TAGS] = [`list_words_${process.pid}`, `list_tags_${process.pid}`];

  @model(WORDS)
  class WordModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() name?: string;
    @column.uuid() code?: string;
    @column.bigint() seen?: bigint;
  }
  const Word = WordModel.asModel();

  @model(TAGS)
  class TagModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() word_id?: bigint;
    @column.text() tag?: string;
  }
  const Tag = TagModel.asModel();

  const code = (n: number) => `00000000-0000-0000-0000-00000000000${n}`;
  const drop = async () => { for (const table of [WORDS, TAGS]) await Base.execute(`DROP TABLE IF EXISTS ${table}`); };
  beforeAll(() => Base.transaction(async () => {
    await drop();
    await Base.execute(`CREATE TABLE ${WORDS} (id BIGINT PRIMARY KEY, name VARCHAR(20), code ${kind === 'postgres' ? 'UUID' : 'CHAR(36)'}, seen BIGINT)`);
    await Base.execute(`CREATE TABLE ${TAGS} (id BIGINT PRIMARY KEY, word_id BIGINT, tag VARCHAR(20))`);
    await Base.execute(`INSERT INTO ${TAGS} VALUES (1, 1, 'x'), (2, 2, 'ADA'), (3, 3, 'z')`);
  }));
  beforeEach(() => Base.transaction(async () => {
    await Base.execute(`DELETE FROM ${WORDS}`);
    await Base.execute(`INSERT INTO ${WORDS} VALUES (1, 'x', '${code(1)}', 0), (2, 'ADA', '${code(2)}', 0), (3, 'z', '${code(3)}', 0)`);
  }));
  afterAll(() => Base.transaction(drop));

  const ada = dbRaw("UPPER('ada')");
  const second = dbRaw(kind === 'postgres' ? `'${code(2)}'::uuid` : `'${code(2)}'`);
  /** The types of `sql` take the values of the column only; an SQL value comes as one of them from outside of them. */
  const among = (...values: unknown[]) => values as string[];
  const list = among('x', ada);
  const ids = async (where = '1 = 1') => (await Base.execute(`SELECT id FROM ${WORDS} WHERE ${where} ORDER BY id`)).rows.map((row) => Number(row.id));

  it.each<[string, () => Conds, number[]]>([
    ['the list of a column', () => [[Word.name, list]], [1, 2]],
    ['a list of nothing else', () => [[Word.name, [ada]]], [2]],
    ['a value with parameters, and a condition after it', () => [[Word.name, ['x', dbDynamic('UPPER(?)', ['ada']), 'z']], [Word.id, 2]], [2]],
    ['a value with a cast', () => [[Word.name, ['x', dbCast('ADA', kind === 'mysql' ? 'CHAR' : 'text')]]], [1, 2]],
    ['the value of a cast in a list', () => [[Word.name, ['x', dbCast(ada, kind === 'mysql' ? 'CHAR' : 'text')]]], [1, 2]],
    ['the value of a cast', () => [[Word.name, dbCast(ada, kind === 'mysql' ? 'CHAR' : 'text', '<>')]], [1, 3]],
    ['a column whose values are cast', () => [[Word.code, [code(1), second]]], [1, 2]],
    ['a column of numbers', () => [[Word.id, [1, dbRaw('1 + 1')]]], [1, 2]],
    ['the list for IN (?)', () => [[sql`${Word.name} IN (?)`, list]], [1, 2]],
    ['the list for NOT IN (?)', () => [[sql`${Word.name} NOT IN (?)`, list]], [3]],
    ['the list in the sql of IN', () => [sql`${Word.name} IN (${list})`], [1, 2]],
    ['the list in the sql of NOT IN', () => [sql`${Word.name} NOT IN (${list})`], [3]],
    ['one value in the sql of NOT IN', () => [sql`${Word.name} NOT IN (${among(ada)})`], [1, 3]],
    ['one value in the sql', () => [sql`${Word.name} <> ${among(ada)[0]}`], [1, 3]],
    ['the values for BETWEEN ? AND ?', () => [[sql`${Word.name} BETWEEN ? AND ?`, [ada, 'b']]], [2]],
    ['the values in the sql of BETWEEN', () => [sql`${Word.name} BETWEEN ${among(ada)[0]} AND ${'b'}`], [2]],
    ['a composite key', () => [[[Word.id, Word.name], [[1, 'x'], [2, ada], [3, ada]]]], [1, 2]],
    ['a list in or()', () => [Word.or([[Word.name, list]], [[Word.id, 9]])], [1, 2]],
    ['a list in exists()', () => [Word.exists([[Tag.word_id, parentRef(Word.id)], [Tag.tag, list]])], [1, 2]],
    ['a list in notInSubquery()', () => [Word.notInSubquery([Word.id, Tag.word_id], [[Tag.tag, list]])], [3]],
  ])('%s: the rows found, changed and deleted', async (_what, conditions, named) => {
    expect((await Word.find(conditions() as never, { order: 'id' })).map((word) => Number(word.id))).toEqual(named);
    await Base.transaction(() => Word.update(conditions() as never, [[Word.seen, 1n]]));
    expect(await ids('seen = 1')).toEqual(named);
    await Base.transaction(() => Word.delete(conditions() as never));
    expect(await ids()).toEqual([1, 2, 3].filter((id) => !named.includes(id)));
  });

  // Only what dbRaw() and the like make is SQL. A value from outside of the application can have the same members.
  it('of the members of an SQL value, an object in a list is no SQL', async () => {
    const same = JSON.parse(JSON.stringify(dbRaw("UPPER('ada')"))) as string;
    for (const [conditions, named] of [
      [[[sql`${Word.name} IN (?)`, ['x', same]]], [1]],
      [[sql`${Word.name} NOT IN (${['x', same]})`], [2, 3]],
      [[[sql`${Word.name} NOT IN (?)`, [same]]], [1, 2, 3]],
    ] as [Conds, number[]][]) expect((await Word.find(conditions as never, { order: 'id' })).map((word) => Number(word.id))).toEqual(named);
  });

  it('is SQL in the list that MySQL and SQLite take as one JSON parameter', async () => {
    const params: unknown[] = [];
    const where = conditionsFor({ name: list }, kind).compile(params);
    expect(params).toEqual(['x']);
    expect(await ids(where.replace('?', "'x'"))).toEqual([1, 2]);
  });

  // An empty dbIn() is the condition 1 = 0, which MySQL finds equal to nearly every text: every row would be named.
  it.each<[string, () => unknown]>([
    ['an empty dbIn()', () => dbIn([])],
    ['dbIn()', () => dbIn(['x', 'z'])],
    ['a cast of an empty dbIn()', () => dbCast(dbIn([]), 'text')],
    ['a cast of a list', () => dbCast(['x', 'z'], 'text')],
    ['a composite key', () => dbTupleIn(['id'], [])],
    ['a condition on a subquery', () => Word.inSubquery([Word.id, Tag.word_id], [[Tag.tag, 'none']])[1]],
  ])('%s is no one value: the condition fails, and deletes no row', async (_what, make) => {
    const value = among(make())[0];
    const failure = "a list is no value of a column (in 'dbIn()')";
    for (const conditions of [
      () => [[Word.name, among('x', value)]],
      () => [[sql`${Word.name} NOT IN (?)`, among(value)]],
      () => [[sql`${Word.name} BETWEEN ? AND ?`, among('x', value)]],
      () => [sql`(${Word.name} = ${'x'} OR ${Word.name} = ${value})`],
      () => [[[Word.id, Word.name], [[1, value]]]],
    ] as (() => Conds)[]) {
      await expect(Base.transaction(async () => Word.delete(conditions() as never))).rejects.toThrow(new TypeError(failure));
    }
    expect(await ids()).toEqual([1, 2, 3]);
  });
});
