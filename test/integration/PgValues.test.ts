/** Values, counts and retries on a live PostgreSQL. */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, closeAllPools, column, hasMany, model, sql } from '../../src';
import { request } from '../helpers/requests';
import type { ColumnsOf } from '../../src';
import { pgConfig } from '../helpers/setup';

const Base = DBModel.createDBBase({ ...pgConfig, driver: 'postgres' });

@model('pgv_row')
class RowModel extends Base {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.decimal() amount?: string;
  @column.stringArray() tags?: string[];
  @hasMany(() => [Row.id, Child.row_id], { order: () => Child.id.asc() })
  declare children: Promise<ChildModel[]>;
  @hasMany(() => [Row.id, Child.row_id], { limit: 2, order: () => Child.id.asc() })
  declare fewChildren: Promise<ChildModel[]>;
}
const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;

@model('pgv_child')
class ChildModel extends Base {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() row_id?: bigint;
}
const Child = ChildModel as typeof ChildModel & ColumnsOf<ChildModel>;

const BIG = 5_000_000_000;

beforeAll(async () => {
  for (const t of ['pgv_child', 'pgv_row']) await Base.execute(`DROP TABLE IF EXISTS ${t}`);
  await Base.execute('CREATE TABLE pgv_row (id bigint PRIMARY KEY, amount numeric, tags text[])');
  await Base.execute('CREATE TABLE pgv_child (id int PRIMARY KEY, row_id bigint)');
});
beforeEach(async () => { await Base.execute('TRUNCATE pgv_row, pgv_child'); });
afterAll(async () => {
  for (const t of ['pgv_child', 'pgv_row']) await Base.execute(`DROP TABLE IF EXISTS ${t}`);
  await closeAllPools();
});

// @verifies COL-3-01
describe('integers past 32 bits', () => {
  it('are batch-written, looked up and followed', async () => {
    await Base.transaction(async () => {
      await Row.createMany([[[Row.id, 1], [Row.amount, '1']], [[Row.id, BIG], [Row.amount, '2.5']], [[Row.id, BIG + 1], [Row.amount, String(BIG)]]] as never);
      await Row.updateMany([[[Row.id, BIG + 1], [Row.amount, '7.25']], [[Row.id, 1], [Row.amount, '3']]] as never, { keyColumns: Row.id } as never);
      await Child.createMany([[[Child.id, 1], [Child.row_id, BIG]], [[Child.id, 2], [Child.row_id, 1]]] as never);
    });
    const { rows } = await Base.execute('SELECT id::text, amount::text FROM pgv_row ORDER BY id');
    expect(rows).toEqual([{ id: '1', amount: '3' }, { id: String(BIG), amount: '2.5' }, { id: String(BIG + 1), amount: '7.25' }]);
    const found = await Row.findById({ values: [[1], [BIG]] }, { order: 'id' });
    expect(found.map((r) => Number(r.id))).toEqual([1, BIG]);
    for (const rel of ['children', 'fewChildren'] as const) {
      expect(await Promise.all(found.map(async (r) => (await r[rel]).map((c) => Number(c.id))))).toEqual([[2], [1]]);
    }
  });
});

// @verifies COL-2-01, SQL-2
it('a text array column keeps every string, written one row or many at a time', async () => {
  const tags = ['', 'null', ' padded ', 'a,b', '{c}', '"d"', '\\', 'line\nbreak'];
  await Base.transaction(async () => {
    await Row.create([[Row.id, 1], [Row.tags, tags]] as never);
    await Row.createMany([[[Row.id, 2], [Row.tags, tags]], [[Row.id, 3], [Row.tags, []]]] as never);
  });
  const rows = await Row.find([], { order: 'id' });
  expect(rows.map((r) => r.tags)).toEqual([tags, tags, []]);
});

// @verifies RAW-2-01, FR-022-01
it('execute reports the rows a write changed on postgres', async () => {
  await Base.execute('INSERT INTO pgv_row (id) VALUES (1), (2), (3)');
  expect((await Base.execute('UPDATE pgv_row SET amount = 1 WHERE id < 3')).rowCount).toBe(2);
  expect((await Base.execute('DELETE FROM pgv_row')).rowCount).toBe(3);
  expect((await Base.execute('SELECT * FROM pgv_row')).rowCount).toBe(0);
});

// @verifies TX-1, TX-10-01
describe('a deadlock is retried', () => {
  it.each(['without', 'with'] as const)('%s a middleware', async (middleware) => {
    if (middleware === 'with') DBModel.use(DBModel.createMiddleware({ execute: async function (next: (...a: unknown[]) => unknown, ...args: unknown[]) { return next(...args); } } as never) as never);
    try {
      await Base.execute('INSERT INTO pgv_row (id, amount) VALUES (1, 0), (2, 0)');
      const attempts = { a: 0, b: 0 };
      const cross = (name: 'a' | 'b', first: number, second: number) => Base.transaction(async () => {
        attempts[name]++;
        await Base.execute('UPDATE pgv_row SET amount = amount + 1 WHERE id = ?', [first]);
        await new Promise((resolve) => setTimeout(resolve, 100));
        await Base.execute('UPDATE pgv_row SET amount = amount + 1 WHERE id = ?', [second]);
      }, { retryDuration: 10 });
      // each transaction is a request of its own (a request runs its transactions one after the other)
      await Promise.all([request(() => cross('a', 1, 2)), request(() => cross('b', 2, 1))]);
      expect(attempts.a + attempts.b).toBeGreaterThan(2);
      const { rows } = await Base.execute('SELECT amount::int AS n FROM pgv_row ORDER BY id');
      expect(rows.map((r) => Number(r.n))).toEqual([2, 2]);
    } finally {
      DBModel.clearMiddlewares();
    }
  }, 20000);
});

// @verifies COND-6-01
it('a column no row of a batch gives a value is written as NULL, whatever its type', async () => {
  @model('pgv_any')
  class AnyModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() n?: bigint;
    @column.passthrough() list?: unknown;
    @column.passthrough() doc?: unknown;
    @column.json<string>() kept?: string;
  }
  const Any = AnyModel as typeof AnyModel & ColumnsOf<AnyModel>;
  await Base.execute('DROP TABLE IF EXISTS pgv_any');
  await Base.execute(`CREATE TABLE pgv_any (id serial PRIMARY KEY, n int DEFAULT 7, list int[] DEFAULT '{1}', doc jsonb DEFAULT '1', kept jsonb DEFAULT '"d"')`);
  try {
    const none = [[Any.n, null], [Any.list, null], [Any.doc, null], [Any.kept, null]];
    const empty = { n: null, list: null, doc: null, kept: null };
    await Base.transaction(() => Any.createMany([none, none] as never));
    await Base.transaction(() => Any.createMany([3, 4, 5].map((id) => [[Any.id, id]]) as never));
    await Base.transaction(() => Any.updateMany([[[Any.id, 3], ...none], [[Any.id, 4], [Any.kept, 'x'], [Any.n, null]]] as never, { keyColumns: Any.id } as never));
    const { rows } = await Base.execute('SELECT n, list, doc, kept FROM pgv_any ORDER BY id');
    expect(rows.slice(0, 3)).toEqual([empty, empty, empty]);
    expect(rows.slice(3).map((r) => [r.n === null, r.list !== null, r.doc !== null, r.kept])).toEqual([[true, true, true, 'x'], [false, true, true, 'd']]);
  } finally {
    await Base.execute('DROP TABLE pgv_any');
  }
});

// @verifies SQL-1-1
it('the functions called in place of the JSONB operators with a question mark run', async () => {
  @model('pgv_doc')
  class DocModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.json<Record<string, number>>() doc?: Record<string, number>;
  }
  const Doc = DocModel as typeof DocModel & ColumnsOf<DocModel>;
  await Base.execute('DROP TABLE IF EXISTS pgv_doc');
  await Base.execute('CREATE TABLE pgv_doc (id bigint PRIMARY KEY, doc jsonb)');
  try {
    await Base.execute(`INSERT INTO pgv_doc VALUES (1, '{"a": 1, "b": 2}'), (2, '{"b": 1}'), (3, '{"c": 1}')`);
    // README.md@a93f47ca lines 664-666
    expect((await Doc.find([[sql`jsonb_exists(${Doc.doc}, ?)`, 'a']] as never)).map((r) => r.id)).toEqual([1n]);
    const ids = async (where: string, keys: string[]) => (await Base.execute(`SELECT id FROM pgv_doc WHERE ${where} ORDER BY id`, keys)).rows.map((r) => Number(r.id));
    expect(await ids('jsonb_exists(doc, ?)', ['a'])).toEqual([1]);
    expect(await ids('jsonb_exists_any(doc, ARRAY[?, ?])', ['a', 'c'])).toEqual([1, 3]);
    expect(await ids('jsonb_exists_all(doc, ARRAY[?, ?])', ['a', 'b'])).toEqual([1]);
  } finally {
    await Base.execute('DROP TABLE pgv_doc');
  }
});
