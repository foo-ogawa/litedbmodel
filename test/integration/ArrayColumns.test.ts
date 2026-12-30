/**
 * The array families in generated code: a list is stored as `DBModel` stores it, and is read with the same elements on every
 * database. The values are those the other languages read too (`GEN-12`): an integer is a `bigint`, a time the text of the column.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { closeAllPools, DBModel } from '../../src';
import { getColumnMeta } from '../../src/decorators';
import { configurePgDeboxTypeParsers, contextForConnection, leafHandlers, leafHandlersAsync, mysqlConnectionPool, mysqlDeboxPoolOptions, pgConnectionPool, PooledAsyncContext, transaction } from '../../src/scp';
import { connectionForDriver } from '../../src/scp/exec-context';
import { boundAndDirect, CONFIG, DIALECTS, type Dialect } from '../helpers/bound';
import { generatedModule, type GeneratedModule, type Methods } from '../helpers/generated-module';
import { ArrayColumns, ArrayMethods } from '../scp/array-columns-repo';

const TYPES: Record<Dialect, readonly string[]> = {
  sqlite: ['TEXT', 'TEXT', 'TEXT', 'TEXT', 'TEXT'],
  postgres: ['TEXT[]', 'INT[]', 'NUMERIC[]', 'BOOLEAN[]', 'TIMESTAMP[]'],
  mysql: ['JSON', 'JSON', 'JSON', 'JSON', 'JSON'],
};
const LISTS = {
  texts: ['', '水', 'a"b\\,{}'], ints: [-2147483648, 2147483647], numbers: [-0.25, null, 0.1, 3], flags: [false, null, true],
  times: ['2024-02-29 23:59:59.999', null, '2000-02-29 00:00:00.125'],
};
const READ = { ...LISTS, ints: [-2147483648n, 2147483647n] };
const EMPTY = { texts: [], ints: [], numbers: [], flags: [], times: [] };

interface Seam {
  bind(module: GeneratedModule): Methods;
  inTransaction(write: () => Promise<unknown>): Promise<unknown>;
  rows(sql: string): Promise<unknown[]>;
  close(): Promise<unknown>;
}

/** The generated code on a connection of its own, as an application of another language runs it. */
function seamOf(dialect: Dialect, file: string): Seam {
  if (dialect === 'sqlite') {
    const db = new Database(file);
    const leaves = leafHandlers({ exec: contextForConnection(connectionForDriver(db as never)), dialect });
    const inTransaction = async (write: () => Promise<unknown>): Promise<void> => { db.exec('BEGIN'); await write(); db.exec('COMMIT'); };
    return { bind: (m) => m.bindJson(leaves) as Methods, inTransaction, rows: async (sql) => db.prepare(sql).all(), close: async () => db.close() };
  }
  const { host, port, database, user, password } = CONFIG[dialect];
  const at = { host, port, database, user, password };
  if (dialect === 'postgres') configurePgDeboxTypeParsers(pg.types as never);
  const pool = dialect === 'postgres' ? new pg.Pool(at) : mysql.createPool({ ...at, allowPublicKeyRetrieval: true, ...mysqlDeboxPoolOptions } as never);
  const ctx = new PooledAsyncContext(dialect === 'postgres' ? pgConnectionPool(pool as never) : mysqlConnectionPool(pool as never));
  const leaves = leafHandlersAsync({ execAsync: ctx, dialect });
  const rows = async (sql: string): Promise<unknown[]> => { const r = await (pool as pg.Pool).query(sql); return dialect === 'postgres' ? r.rows : (r as unknown as [unknown[]])[0]; };
  return { bind: (m) => m.bindJsonAsync(leaves), inTransaction: (write) => transaction(ctx, write as () => Promise<unknown>, {}, dialect), rows, close: () => pool.end() };
}

const seams: Seam[] = [];
// A test is a request, which holds its connections to its end.
afterAll(async () => {
  await Promise.all(seams.map((seam) => seam.close()));
  await closeAllPools();
});

// @verifies COL-8-01, FR-011-01
describe.each(DIALECTS)('%s', (dialect) => {
  it('a list is stored as DBModel stores it, and has the same elements on every database', async () => {
    const path = join(tmpdir(), `array-columns-${process.pid}.db`);
    DBModel.setConfig(dialect === 'sqlite' ? { driver: 'sqlite', database: path } : CONFIG[dialect]);
    const source = resolve(__dirname, '../scp/array-columns-repo.ts');
    const { module } = await generatedModule({ source, behavior: 'ArrayMethods', dialect });
    const names = Object.keys(LISTS);
    await DBModel.execute('DROP TABLE IF EXISTS array_columns');
    await DBModel.execute(`CREATE TABLE array_columns (id INT PRIMARY KEY, ${names.map((name, i) => `${name} ${TYPES[dialect][i]}`).join(', ')})`);
    try {
      await DBModel.transaction(() => ArrayColumns.create([[ArrayColumns.id, 0n], ...Object.entries(LISTS).map(([name, list]) => [ArrayColumns[name as 'texts'], list])] as never));
      const seam = seamOf(dialect, path);
      seams.push(seam);
      const { write, change, writeMany, changeMany, writeOwn, read } = seam.bind(module);
      const written = [1, 2, 3, 4, 5, 6];
      await seam.inTransaction(async () => {
        await write({ row: { id: 1, ...LISTS } });
        await write({ row: { id: 2, ...EMPTY } });
        await change({ row: { id: 2, ...LISTS } });
        await write({ row: { id: 9, ...EMPTY } });
        await writeMany({ rows: [{ id: 3, ...LISTS }, { id: 4, ...LISTS }, { id: 5, ...EMPTY }, { id: 6, ...EMPTY }, { id: 10, ...EMPTY }] });
        await changeMany({ rows: [{ id: 5, ...LISTS }, { id: 6, ...LISTS }] });
        await writeOwn({ id: 11, otherId: 12 });
      });
      const text = (name: string): string => ({ sqlite: name, postgres: `${name}::text`, mysql: `CAST(${name} AS CHAR)` })[dialect];
      const stored = async (id: number): Promise<unknown> => (await seam.rows(`SELECT ${names.map((name) => `${text(name)} AS ${name}`).join(', ')} FROM array_columns WHERE id = ${id}`))[0];
      const ofDBModel = await stored(0);
      for (const id of written) expect(await stored(id), `the row ${id}`).toEqual(ofDBModel);
      expect(await read({})).toEqual([...[0, ...written].map((id) => ({ id: BigInt(id), ...READ })), { id: 9n, ...EMPTY }, { id: 10n, ...EMPTY },
        { id: 11n, texts: READ.texts, ints: null, numbers: READ.numbers, flags: null, times: null }, { id: 12n, texts: [], ints: null, numbers: null, flags: null, times: null }]);
    } finally {
      await DBModel.execute('DROP TABLE array_columns');
    }
  }, 120_000);
});

// @verifies GEN-8-1, COL-8-01, FR-011-01
describe.each(DIALECTS)('called by the application, on %s', (dialect) => {
  const names = Object.keys(LISTS);
  const [full, empty] = [LISTS, EMPTY].map((lists) => (id: bigint) => ({ id, ...lists }));
  boundAndDirect({
    source: 'test/scp/array-columns-repo.ts',
    behavior: 'ArrayMethods',
    target: ArrayMethods,
    tables: ['array_columns'],
    schema: () => ['DROP TABLE IF EXISTS array_columns', `CREATE TABLE array_columns (id INT PRIMARY KEY, ${names.map((name, i) => `${name} ${TYPES[dialect][i]}`).join(', ')})`, 'INSERT INTO array_columns (id) VALUES (8), (9)'],
    calls: {
      write: [[full(1n)], [empty(1n)]],
      change: [[full(8n)], [empty(8n)]],
      writeMany: [[[full(1n)]], [[full(1n), empty(2n)]], [[]]],
      changeMany: [[[full(8n), empty(9n)]], [[]]],
      writeOwn: [[1n, 2n]],
    },
  }, dialect);
});

// @verifies GEN-8-1, SQL-2
it('a batch write on PostgreSQL is the statement DBModel sends', async () => {
  DBModel.setConfig(CONFIG.postgres);
  const { source } = await generatedModule({ source: resolve(__dirname, '../scp/array-columns-repo.ts'), behavior: 'ArrayMethods', dialect: 'postgres' });
  const written: string[] = [];
  const answers = DBModel.createMiddleware({ execute: (next, sql, params) => (/^(INSERT|UPDATE) /.test(sql) ? (written.push(sql), Promise.resolve({ rows: [], rowCount: 0 })) : next(sql, params)) });
  const off = DBModel.use(answers);
  try {
    const row = [[ArrayColumns.id, 1n], ...Object.entries(LISTS).map(([name, list]) => [ArrayColumns[name as 'texts'], list])];
    await DBModel.transaction(async () => {
      await ArrayColumns.createMany([row, row] as never);
      await ArrayColumns.updateMany([row, row] as never, { keyColumns: ArrayColumns.id });
    });
  } finally {
    off();
  }
  expect(written).toHaveLength(2);
  for (const sql of written) expect(source).toContain(JSON.stringify(sql));
});

/** The list column of each dialect, with a list of the ends of the safe integers and two of an element past them. */
const RANGE: Record<Dialect, readonly [string, string, string, string]> = {
  postgres: ['BIGINT[]', `'{-9007199254740991,9007199254740991}'`, `'{9007199254740993}'`, `'{9223372036854775807}'`],
  mysql: ['JSON', `'[-9007199254740991,9007199254740991]'`, `'[9007199254740993]'`, `'[1000000000000000000000]'`],
  sqlite: ['TEXT', `'[-9007199254740991,9007199254740991]'`, `'[9007199254740993]'`, `'[1000000000000000000000]'`],
};

// @verifies FR-011-02, COL-2
describe.each(DIALECTS)('intArray() past the safe integers on %s', (dialect) => {
  it('fails on such an element, and does not round it or give an empty list', async () => {
    const [type, within, past, far] = RANGE[dialect];
    DBModel.setConfig(CONFIG[dialect]);
    await DBModel.execute('DROP TABLE IF EXISTS array_columns');
    await DBModel.execute(`CREATE TABLE array_columns (id INT PRIMARY KEY, ${Object.keys(LISTS).map((name) => `${name} ${name === 'ints' ? type : TYPES[dialect][0]}`).join(', ')})`);
    await DBModel.execute(`INSERT INTO array_columns (id, ints) VALUES (1, ${within}), (2, ${past}), (3, ${far})`);
    expect((await ArrayColumns.find([[ArrayColumns.id, 1n]]))[0].ints).toEqual([-9007199254740991, 9007199254740991]);
    for (const id of [2n, 3n]) await expect(ArrayColumns.find([[ArrayColumns.id, id]])).rejects.toThrow(/beyond the safe integers|UNSAFE JS number/);
    await DBModel.execute('DROP TABLE array_columns');
  });
});

// @verifies FR-011-02
it('the converter of an element of the generated rows of intArray() fails as the model does', () => {
  const element = getColumnMeta(ArrayColumns)!.get('ints')!.element!;
  expect(() => element(9007199254740993n, ArrayColumns, 'ints')).toThrow(/beyond the safe integers|UNSAFE JS number/);
});

// @verifies COL-8-1, FR-011-02
describe.each(DIALECTS)('a null element of intArray() and stringArray() on %s', (dialect) => {
  it('fails as the generated rows do, and is no 0 or "null"', async () => {
    const lists = dialect === 'postgres' ? { ints: `'{1,NULL}'`, texts: `'{a,NULL}'` } : { ints: `'[1,null]'`, texts: `'["a",null]'` };
    DBModel.setConfig(CONFIG[dialect]);
    await DBModel.execute('DROP TABLE IF EXISTS array_columns');
    await DBModel.execute(`CREATE TABLE array_columns (id INT PRIMARY KEY, ${Object.keys(LISTS).map((name, i) => `${name} ${TYPES[dialect][i]}`).join(', ')})`);
    await DBModel.execute(`INSERT INTO array_columns (id, ints) VALUES (1, ${lists.ints})`);
    await DBModel.execute(`INSERT INTO array_columns (id, texts) VALUES (2, ${lists.texts})`);
    await expect(ArrayColumns.find([[ArrayColumns.id, 1n]])).rejects.toThrow('null for an element');
    await expect(ArrayColumns.find([[ArrayColumns.id, 2n]])).rejects.toThrow('null for an element');
    if (dialect !== 'postgres') {
      // What the generated rows refuse, find() refuses too: a text, a fraction, a boolean, and a list after a space.
      for (const [at, list] of ['["abc"]', '[1.5]', '[true]', ' [1,null]'].entries()) {
        await DBModel.execute(`INSERT INTO array_columns (id, ints) VALUES (${3 + at}, '${list}')`);
        await expect(ArrayColumns.find([[ArrayColumns.id, BigInt(3 + at)]])).rejects.toThrow();
      }
    }
    await DBModel.execute('DROP TABLE array_columns');
  });
});

// `pg` has no parser for an array of an enum: it is the text of its literal, where a quoted "NULL" is a text.
// @verifies COL-8-1, FR-011-02
describe('stringArray() of an enum[] on postgres', () => {
  it('fails on a null element as of a text[], and gives the text "NULL" as it is', async () => {
    DBModel.setConfig(CONFIG.postgres);
    await DBModel.execute('DROP TABLE IF EXISTS array_columns');
    await DBModel.execute('DROP TYPE IF EXISTS array_columns_word');
    await DBModel.execute(`CREATE TYPE array_columns_word AS ENUM ('a', 'NULL')`);
    await DBModel.execute('CREATE TABLE array_columns (id INT PRIMARY KEY, texts array_columns_word[], ints INT[], numbers NUMERIC[], flags BOOLEAN[], times TIMESTAMP[])');
    const source = resolve(__dirname, '../scp/array-columns-repo.ts');
    const { module } = await generatedModule({ source, behavior: 'ArrayMethods', dialect: 'postgres' });
    const seam = seamOf('postgres', '');
    seams.push(seam);
    const { read } = seam.bind(module);

    await DBModel.execute(`INSERT INTO array_columns (id, texts) VALUES (1, '{a,"NULL"}')`);
    expect((await ArrayColumns.find([[ArrayColumns.id, 1n]]))[0].texts).toEqual(['a', 'NULL']);
    expect(((await read()) as { texts: unknown }[])[0].texts).toEqual(['a', 'NULL']);
    await DBModel.execute(`INSERT INTO array_columns (id, texts) VALUES (2, '{a,NULL}')`);
    await expect(ArrayColumns.find([[ArrayColumns.id, 2n]])).rejects.toThrow('null for an element');
    await expect(read()).rejects.toThrow(/null/);
    await DBModel.execute('DROP TABLE array_columns');
    await DBModel.execute('DROP TYPE array_columns_word');
  });
});
