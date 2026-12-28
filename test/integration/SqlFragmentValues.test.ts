/**
 * What the `sql` tag makes, given as a value, a key or a value of a condition: it is no value, and its members would be bound as
 * the text of an object. It fails before a statement is sent. In an `sql` it is SQL, as before.
 * Live PostgreSQL (:5433) and MySQL (:3307); tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, model, column, sql, dbCast, dbIn, type Conds } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests, sqliteConfig } from '../helpers/setup';

describe.skipIf(skipIntegrationTests).each(['sqlite', 'postgres', 'mysql'] as const)('an sql fragment as a value on %s', (kind) => {
  const Base = DBModel.createDBBase({ sqlite: sqliteConfig, postgres: pgConfig, mysql: mysqlConfig }[kind]);
  const WORDS = `fragment_words_${process.pid}`;

  @model(WORDS)
  class WordModel extends Base {
    @column.custom((value) => value, (value) => value, { primaryKey: true }) id?: string;
    @column.text() name?: string;
    @column.json<object>() doc?: object;
  }
  const Word = WordModel.asModel();

  const drop = () => Base.execute(`DROP TABLE IF EXISTS ${WORDS}`);
  beforeAll(() => Base.transaction(async () => {
    await drop();
    await Base.execute(`CREATE TABLE ${WORDS} (id VARCHAR(20) PRIMARY KEY, name VARCHAR(20), doc ${{ sqlite: 'TEXT', postgres: 'JSONB', mysql: 'JSON' }[kind]})`);
  }));
  beforeEach(() => Base.transaction(async () => {
    await Base.execute(`DELETE FROM ${WORDS}`);
    await Base.execute(`INSERT INTO ${WORDS} (id, name) VALUES ('a', 'x'), ('b', 'ADA'), ('c', 'z')`);
  }));
  afterAll(() => Base.transaction(drop));
  const names = async () => (await Base.execute(`SELECT id, name FROM ${WORDS} ORDER BY id`)).rows.map((row) => `${row.id} ${row.name}`);

  const ada = sql`UPPER('ada')` as never;
  it.each<[string, () => Conds]>([
    ['the value of a column', () => [[Word.id, ada]]],
    ['the list of a column', () => [[Word.name, ['x', ada]]]],
    ['the value of a ?', () => [[sql`${Word.name} <> ?`, ada]]],
    ['the list of a ?', () => [[sql`${Word.name} NOT IN (?)`, ['x', ada]]]],
    ['a value of BETWEEN ? AND ?', () => [[sql`${Word.name} BETWEEN ? AND ?`, ['a', ada]]]],
    ['a list in the sql', () => [sql`${Word.name} NOT IN (${['x', ada]})`]],
    ['the list of dbIn()', () => [[Word.name, dbIn(['x', ada])]]],
    ['the value of dbCast()', () => [[Word.name, dbCast(ada, 'text', '<>')]]],
    ['a composite key', () => [[[Word.id, Word.name], [['a', ada]]]]],
    ['a column of an sql', () => [[Word.name, sql`${Word.id}`]]],
  ])('fails in a condition, and deletes no row: %s', async (_what, conditions) => {
    await expect(Base.transaction(async () => Word.delete(conditions() as never))).rejects.toThrow(/^what sql makes is no value: /);
    expect(await names()).toEqual(['a x', 'b ADA', 'c z']);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['create', () => Word.create([[Word.id, 'd'], [Word.name, ada]])],
    ['createMany', () => Word.createMany([[[Word.id, 'd'], [Word.name, 'q']], [[Word.id, ada], [Word.name, 'q']]])],
    ['update', () => Word.update([[Word.id, 'a']], [[Word.doc, ada]])],
    ['updateMany', () => Word.updateMany([[[Word.id, 'a'], [Word.name, ada]], [[Word.id, 'b'], [Word.name, 'q']]], { keyColumns: Word.id })],
    ['the key of updateMany', () => Word.updateMany([[[Word.id, ada], [Word.name, 'q']]], { keyColumns: Word.id })],
    ['findById', () => Word.findById({ values: [[ada]] })],
  ])('fails, and writes no row: %s', async (_what, call) => {
    await expect(Base.transaction(async () => call())).rejects.toThrow(/^what sql makes is no value: /);
    expect(await names()).toEqual(['a x', 'b ADA', 'c z']);
  });

  it('is SQL in an sql', async () => {
    expect((await Word.find([sql`${Word.name} <> ${ada}`], { order: 'id' })).map((word) => word.id)).toEqual(['a', 'c']);
    await Base.transaction(() => Word.delete([sql`${Word.id} > ${'a'} AND ${Word.name} <> ${ada}`] as never));
    expect(await names()).toEqual(['a x', 'b ADA']);
  });

  // A value from outside of the application can have the same members
  it('is not what has its members only', async () => {
    const same = JSON.parse(JSON.stringify(ada)) as object;
    await Base.transaction(() => Word.create([[Word.id, 'd'], [Word.doc, same]]));
    expect((await Word.findOne([[Word.id, 'd']]))?.doc).toEqual({ _tag: 'SqlFragment', sql: "UPPER('ada')", params: [] });
  });
});
