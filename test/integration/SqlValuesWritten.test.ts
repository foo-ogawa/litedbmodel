/**
 * An SQL value (`dbRaw()`) as a value of a write, and as a key of `findById`, is SQL there. As a key of `updateMany` it fails
 * before a statement is sent, but on MySQL. It is never written as a text, nor is a row left out without an error.
 * Live PostgreSQL (:5433) and MySQL (:3307); tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, model, column, dbRaw } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests, sqliteConfig } from '../helpers/setup';

/** A statement is built another way while a middleware is registered. */
const WAYS = [['sqlite', false], ['sqlite', true], ['postgres', false], ['postgres', true], ['mysql', false], ['mysql', true]] as const;
let statements = 0;
const Count = DBModel.createMiddleware({ execute: async function (next, sql, params) { if (!/^\s*(BEGIN|START|SET|SAVEPOINT|RELEASE|COMMIT|ROLLBACK)\b/i.test(sql)) statements++; return next(sql, params); } });

describe.skipIf(skipIntegrationTests).each(WAYS)('an SQL value written on %s, with a middleware: %s', (kind, middleware) => {
  let remove = (): void => {};
  beforeAll(() => { if (middleware) remove = DBModel.use(Count); });
  afterAll(() => remove());

  const Base = DBModel.createDBBase({ sqlite: sqliteConfig, postgres: pgConfig, mysql: mysqlConfig }[kind]);
  const WORDS = `sql_words_${process.pid}`;

  @model(WORDS)
  class WordModel extends Base {
    @column.passthrough({ primaryKey: true }) id?: string;
    @column.passthrough() name?: string;
    @column.json<{ n: number }>() doc?: { n: number };
  }
  const Word = WordModel.asModel();

  const drop = () => Base.execute(`DROP TABLE IF EXISTS ${WORDS}`);
  beforeAll(() => Base.transaction(async () => {
    await drop();
    await Base.execute(`CREATE TABLE ${WORDS} (id VARCHAR(20) PRIMARY KEY, name VARCHAR(90), doc ${{ sqlite: 'TEXT', postgres: 'JSONB', mysql: 'JSON' }[kind]})`);
  }));
  beforeEach(() => Base.transaction(async () => {
    await Base.execute(`DELETE FROM ${WORDS}`);
    await Base.execute(`INSERT INTO ${WORDS} (id, name) VALUES ('a', 'x'), ('b', 'y')`);
  }));
  afterAll(() => Base.transaction(drop));

  /** The types take the values of the column only; an SQL value comes as one of them from outside of them. */
  const raw = (text: string) => dbRaw(text) as never;
  const a = raw("LOWER('A')");
  const ada = raw("UPPER('ada')");
  const names = async () => (await Base.execute(`SELECT id, name FROM ${WORDS} ORDER BY id`)).rows.map((row) => `${row.id} ${row.name}`);
  const refused = async (call: () => Promise<unknown>, columnName: string) => {
    statements = 0;
    const sent = (await Base.transaction(call).then(() => 'written', (error: Error) => error)) as Error;
    expect(sent).toBeInstanceOf(Error);
    expect(sent.message).toContain(`the key '${columnName}' of a row`);
    expect(statements).toBe(0);
    expect(await names()).toEqual(['a x', 'b y']);
  };
  const byKey = (returning: boolean) => () => Word.updateMany([[[Word.id, a], [Word.name, 'k']], [[Word.id, 'b'], [Word.name, 'q']]], { keyColumns: Word.id, returning });
  const values = () => Word.updateMany([[[Word.id, 'a'], [Word.name, ada]], [[Word.id, 'b'], [Word.name, 'q']]], { keyColumns: Word.id });

  it('is SQL as a key of findById', async () => {
    expect((await Word.findById({ values: [[a], ['b']] }, { order: 'id' })).map((word) => word.id)).toEqual(['a', 'b']);
  });

  it('as a key of updateMany that gives the keys is among them, or fails', async () => {
    if (kind !== 'mysql') return refused(byKey(true), 'id');
    const keys = await Base.transaction(byKey(true));
    expect(await names()).toEqual(['a k', 'b q']);
    expect(keys?.values.map(([id]) => id).sort()).toEqual(['a', 'b']);
  });

  it('as a key of updateMany names its row, or fails', async () => {
    if (kind !== 'mysql') return refused(byKey(false), 'id');
    await Base.transaction(byKey(false));
    expect(await names()).toEqual(['a k', 'b q']);
  });

  it('as a value of updateMany is written as SQL', async () => {
    await Base.transaction(values);
    expect(await names()).toEqual(['a ADA', 'b q']);
  });

  it('is written as SQL by create, createMany and update', async () => {
    await Base.transaction(async () => {
      await Word.create([[Word.id, 'c'], [Word.name, ada]]);
      await Word.createMany([[[Word.id, raw("LOWER('D')")], [Word.name, ada]], [[Word.id, 'e'], [Word.name, 'q']]]);
      await Word.update([[Word.id, 'a']], [[Word.name, ada]]);
    });
    expect(await names()).toEqual(['a ADA', 'b y', 'c ADA', 'd ADA', 'e q']);
  });

  it('is written as SQL to a JSON column', async () => {
    const doc = raw(kind === 'postgres' ? `'{"n": 1}'::jsonb` : `'{"n": 1}'`);
    const docs = async () => Object.fromEntries((await Word.find([], { order: 'id' })).map((word) => [word.id, word.doc]));
    await Base.transaction(async () => {
      await Word.create([[Word.id, 'c'], [Word.doc, doc]]);
      await Word.createMany([[[Word.id, 'd'], [Word.doc, doc]], [[Word.id, 'e'], [Word.doc, { n: 2 }]]]);
      await Word.update([[Word.id, 'a']], [[Word.doc, doc]]);
    });
    const each = () => Word.updateMany([[[Word.id, 'b'], [Word.doc, doc]], [[Word.id, 'e'], [Word.doc, { n: 3 }]]], { keyColumns: Word.id });
    await Base.transaction(each);
    expect(await docs()).toEqual({ a: { n: 1 }, b: { n: 1 }, c: { n: 1 }, d: { n: 1 }, e: { n: 3 } });
  });

  // Only what dbRaw() and the like make is SQL. A value from outside of the application can have the same members.
  it.each([
    ['an object', () => ({ value: "UPPER('ada')", operator: '=' })],
    ['a parsed JSON text', () => JSON.parse(JSON.stringify(dbRaw("UPPER('ada')"))) as object],
  ])('of the members of an SQL value, %s is a JSON value and no SQL', async (_what, make) => {
    const doc = make() as never;
    await Base.transaction(async () => {
      await Word.create([[Word.id, 'c'], [Word.doc, doc]]);
      await Word.createMany([[[Word.id, 'd'], [Word.doc, doc]], [[Word.id, 'e'], [Word.doc, doc]]]);
      await Word.update([[Word.id, 'a']], [[Word.doc, doc]]);
      await Word.updateMany([[[Word.id, 'b'], [Word.doc, doc]], [[Word.id, 'e'], [Word.doc, doc]]], { keyColumns: Word.id });
    });
    const stored = await Word.find([], { order: 'id' });
    expect(stored.map((word) => [word.id, word.doc])).toEqual(['a', 'b', 'c', 'd', 'e'].map((id) => [id, { value: "UPPER('ada')", operator: '=' }]));
  });
});
