/**
 * The columns `@column.text()` declares — `CHAR(n)`, `ENUM`, `VARCHAR`, `TEXT` — as the keys of relations and of batches, and as
 * the values of batches: called as written, and with the code generated of `conformance/text-keys.ts`.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, DBModel, generateBehaviors, Middleware, type DBConfig } from '../../src';
import { Code, TextKeys } from '../../conformance/text-keys';
import { mysqlConfig, pgConfig } from '../helpers/setup';

const ROOT = resolve(__dirname, '../..');
type Dialect = 'postgres' | 'mysql' | 'sqlite';
const CONFIG: Record<Dialect, DBConfig> = { postgres: pgConfig, mysql: mysqlConfig, sqlite: { driver: 'sqlite', database: ':memory:' } };

const schema = (dialect: Dialect): string[] => {
  const kind = { postgres: 'tk_kind', mysql: "ENUM('new', 'old')", sqlite: 'TEXT' }[dialect];
  const columns = `code CHAR(6), kind ${kind}, name VARCHAR(20), note TEXT`;
  return [
    'DROP TABLE IF EXISTS tk_items',
    'DROP TABLE IF EXISTS tk_codes',
    ...(dialect === 'postgres' ? ['DROP TYPE IF EXISTS tk_kind', "CREATE TYPE tk_kind AS ENUM ('new', 'old')"] : []),
    `CREATE TABLE tk_codes (${columns}, PRIMARY KEY (code))`,
    `CREATE TABLE tk_items (id INT PRIMARY KEY, ${columns})`,
    ...(dialect === 'postgres' ? ['DROP TABLE IF EXISTS tk_tagged', 'CREATE TABLE tk_tagged (id INT, tags TEXT[])', "INSERT INTO tk_tagged VALUES (1, ARRAY['a', 'b'])"] : []),
  ];
};
const SEED = [
  'DELETE FROM tk_items',
  'DELETE FROM tk_codes',
  "INSERT INTO tk_codes VALUES ('AB', 'new', 'a', 'x'), ('CD', 'old', 'b', 'y'), ('ABCDEF', 'new', 'c', 'z')",
  "INSERT INTO tk_items VALUES (1, 'AB', 'new', 'a', 'x'), (2, 'AB', 'old', 'a', 'x'), (3, 'CD', 'old', 'b', 'x'), (4, 'ABCDEF', 'new', 'c', 'z'), (5, 'ABCDEF', 'new', 'c', 'z')",
];

/** A `CHAR(6)` is read with the spaces PostgreSQL fills it with; MySQL and SQLite give it without them. */
const trimmed = (v: unknown): unknown => (typeof v === 'string' ? v.trimEnd() : v);
type Loaded = Record<'byCode' | 'byKind' | 'byBoth' | 'byText' | 'first' | 'firstOfBoth' | 'newItems', Promise<{ id?: bigint }[]>> & { code?: string };

// @verifies REL-1-1, SQL-2, CRUD-6-01, GEN-2, RAW-2-02, FR-028-01
describe.each(['postgres', 'mysql', 'sqlite'] as const)('text() columns (%s)', (dialect) => {
  const run = async (statements: string[]): Promise<void> => Middleware.run(async () => { for (const s of statements) await DBModel.execute(s); });
  beforeAll(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    await run(schema(dialect));
  });
  beforeEach(() => run(SEED));
  afterAll(async () => {
    await run(['DROP TABLE tk_items', 'DROP TABLE tk_codes', ...(dialect === 'postgres' ? ['DROP TYPE tk_kind', 'DROP TABLE tk_tagged'] : [])]);
    await closeAllPools();
  });

  const written = async (): Promise<unknown[][]> =>
    (await Code.find([], { order: Code.code.asc() })).map((c) => [c.code, c.kind, c.name, c.note].map(trimmed));

  const suite = (): void => {
    it('a relation finds the rows of its key', async () => {
      await Middleware.run(async () => {
        const codes = (await TextKeys.load()) as unknown as Loaded[];
        const ids = async (name: Exclude<keyof Loaded, 'code'>, of = codes): Promise<unknown[]> =>
          Promise.all(of.map(async (c) => [trimmed(c.code), (await c[name]).map((i) => i.id)]));
        expect(await ids('byCode')).toEqual([['AB', [1n, 2n]], ['ABCDEF', [4n, 5n]], ['CD', [3n]]]);
        expect(await ids('byKind')).toEqual([['AB', [1n, 4n, 5n]], ['ABCDEF', [1n, 4n, 5n]], ['CD', [2n, 3n]]]);
        expect(await ids('byBoth')).toEqual([['AB', [1n]], ['ABCDEF', [4n, 5n]], ['CD', [3n]]]);
        expect(await ids('byText')).toEqual([['AB', [1n, 2n]], ['ABCDEF', [4n, 5n]], ['CD', []]]);
        expect(await ids('first')).toEqual([['AB', [1n]], ['ABCDEF', [4n]], ['CD', [3n]]]);
        expect(await ids('firstOfBoth')).toEqual([['AB', [1n]], ['ABCDEF', [4n]], ['CD', [3n]]]);
        if (dialect === 'postgres') {
          expect(await ids('newItems', (await TextKeys.loadNew()) as unknown as Loaded[])).toEqual([['AB', [1n]], ['ABCDEF', [4n, 5n]], ['CD', []]]);
          // An array column declared as a text fails where it is read.
          await expect(TextKeys.tagsAsText()).rejects.toThrow("materialize text 'tags': driver returned object for a text column");
        }
      });
    });

    it('a list names its rows', async () => {
      await Middleware.run(async () => {
        const codes = (await Code.find([], { order: Code.code.asc() })).map((c) => c.code!);
        expect((await TextKeys.byCodes(codes.slice(0, 2))).map((c) => c.code)).toEqual(codes.slice(0, 2));
        expect(await TextKeys.byCodes([])).toEqual([]);
        expect((await TextKeys.byKinds(['new'])).map((c) => trimmed(c.code))).toEqual(['AB', 'ABCDEF']);
        expect(await TextKeys.byKinds([])).toEqual([]);
      });
    });

    it('a batch writes its values, to the rows of its keys', async () => {
      await Middleware.run(async () => {
        const [ab] = await Code.find([], { order: Code.code.asc() });
        await DBModel.transaction(async () => {
          await TextKeys.add([{ code: 'EF', kind: 'old', name: 'd', note: 'w' }, { code: 'GH', kind: 'new', name: 'e', note: '' }]);
          await TextKeys.rename([{ code: ab.code!, kind: 'new', name: 'A' }, { code: 'CD', kind: 'new', name: 'not this' }]);
          await TextKeys.setKinds([{ code: ab.code!, kind: 'old' }, { code: 'EF', kind: 'new' }]);
          await TextKeys.add([]);
          await TextKeys.rename([]);
          await TextKeys.setKinds([]);
        });
        expect(await written()).toEqual([
          ['AB', 'old', 'A', 'x'],
          ['ABCDEF', 'new', 'c', 'z'],
          ['CD', 'old', 'b', 'y'],
          ['EF', 'new', 'd', 'w'],
          ['GH', 'new', 'e', ''],
        ]);
      });
    });
  };

  const numbered = (): void => {
    it('a hand-written statement takes its values by number', async () => {
      await Middleware.run(async () => {
        const found = async (name: string, note: string): Promise<unknown[]> => (await TextKeys.numbered(name, note)).map((c) => trimmed(c.code));
        expect(await found('a', 'x')).toEqual(['AB']);
        expect(await found('x', 'a')).toEqual([]);
        await TextKeys.renumber('a', 'n');
        expect(await found('a', 'n')).toEqual(['AB']);
        expect(await written()).toContainEqual(['CD', 'old', 'b', 'y']);
      });
    });
  };

  describe('as written', () => {
    suite();
    if (dialect === 'postgres') numbered();
  });

  describe('the generated code', () => {
    const methods = TextKeys as unknown as Record<string, unknown>;
    const own = Object.fromEntries(['load', 'loadNew', 'tagsAsText', 'byCodes', 'byKinds', 'add', 'rename', 'setKinds', ...(dialect === 'postgres' ? ['numbered', 'renumber'] : [])].map((name) => [name, methods[name]]));
    beforeAll(async () => {
      const out = resolve(ROOT, 'conformance/.generated', `text-keys-${dialect}`, 'text-keys.ts');
      mkdirSync(dirname(out), { recursive: true });
      await generateBehaviors({
        source: resolve(ROOT, 'conformance/text-keys.ts'), behavior: 'TextKeys', dialect, lang: 'typescript', out,
        leafImport: resolve(ROOT, 'src/scp/leaf-transport.js'), runtimeImport: resolve(ROOT, 'src/index.js'),
      });
      await import(out);
      for (const name of Object.keys(own)) expect(methods[name], 'the generated code is in its place').not.toBe(own[name]);
    }, 60_000);
    afterAll(() => { Object.assign(methods, own); });
    suite();
    if (dialect === 'postgres') numbered();
  });
});
