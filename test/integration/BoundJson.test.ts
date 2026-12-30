/**
 * A column declared JSON: the generated code gives what `find` gives, with a middleware and without one. A JSON string
 * stays the string it is, whatever is written in it.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, DBModel, generateBehaviors, Middleware } from '../../src';
import { CONFIG, DIALECTS, type Dialect } from '../helpers/bound';
import { Note, Notes } from '../scp/json-repo';

const TEXT = '{"a":1}';
/** The type of the column, its values in SQL, and what is read of them. */
const CASES: Record<Dialect, readonly (readonly [type: string, values: readonly string[], read: readonly unknown[]])[]> = {
  postgres: [
    ['JSONB', [`'${JSON.stringify(TEXT)}'`, `'${TEXT}'`, `'"abc"'`, "'5'"], [TEXT, { a: 1 }, 'abc', 5]],
    ['JSON', [`'${JSON.stringify(TEXT)}'`, `'${TEXT}'`], [TEXT, { a: 1 }]],
    ['TEXT', [`'${TEXT}'`, "'abc'"], [TEXT, 'abc']],
  ],
  mysql: [
    ['JSON', [`JSON_QUOTE('${TEXT}')`, `'${TEXT}'`, `'"abc"'`, "'5'"], [TEXT, { a: 1 }, 'abc', 5]],
    ['TEXT', [`'${TEXT}'`, "'abc'"], [TEXT, 'abc']],
  ],
  sqlite: [['JSON', [`'${JSON.stringify(TEXT)}'`, `'${TEXT}'`, `'"abc"'`, "'5'", "'abc'"], [TEXT, { a: 1 }, 'abc', 5, null]]],
};
const AT = '2026-01-02 03:04:05';

// @verifies GEN-8-1, COL-8
describe.each(DIALECTS)('%s', (dialect) => {
  const own = { ...Object.fromEntries((['all', 'since'] as const).map((name) => [name, Notes[name]])) };

  beforeAll(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    const root = resolve(__dirname, '../..');
    const out = resolve(root, 'conformance/.generated', `Notes-${dialect}`, 'bound.ts');
    mkdirSync(dirname(out), { recursive: true });
    await generateBehaviors({ source: resolve(root, 'test/scp/json-repo.ts'), behavior: 'Notes', dialect, lang: 'typescript', out, leafImport: resolve(root, 'src/scp/leaf-transport.js'), runtimeImport: resolve(root, 'src/index.js') });
    await import(out);
  }, 120_000);
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS json_rows');
    await closeAllPools();
    Object.assign(Notes, own);
  });

  it.each(CASES[dialect])('%s', async (type, values, read) => {
    await closeAllPools(); // PostgreSQL keeps the plan of a statement, which is of the table before
    DBModel.setConfig(CONFIG[dialect]);
    for (const s of ['DROP TABLE IF EXISTS json_rows', `CREATE TABLE json_rows (id BIGINT PRIMARY KEY, doc ${type}, at VARCHAR(30))`]) await DBModel.execute(s);
    for (const [i, v] of values.entries()) await DBModel.execute(`INSERT INTO json_rows VALUES (${i}, ${v}, '${AT}')`);
    const all = async (): Promise<void> => {
      const docs = (rows: readonly { doc?: unknown }[]): unknown[] => rows.map((r) => r.doc);
      await Middleware.run(async () => {
        expect(docs(await Note.find([], { order: Note.id.asc() })), 'find').toEqual(read);
        expect(docs(await Notes.all()), 'all').toEqual(read);
        // A TEXT column is no JSON document, which a row of the generated code cannot tell.
        if (type !== 'TEXT') expect(docs(await Notes.since(AT)), 'since').toEqual(read);
      });
    };
    await all();
    const off = DBModel.use(DBModel.createMiddleware({ execute: (next, sql, params) => next(sql, params) }));
    try {
      await all();
    } finally {
      off();
    }
  });
});
