/**
 * A list where one value is taken — a column of a batch write that is no array column, a key of findById() — fails before
 * a statement is sent: PostgreSQL would spread it into the values of the other rows, which the call does not name.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import 'reflect-metadata';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, generateBehaviors, model, sql, type ColumnsOf } from '../../src';
import { CONFIG, DIALECTS } from '../helpers/bound';
import { ArrayBatch, Batch } from '../scp/batch-list-repo';

const ROOT = resolve(__dirname, '../..');

describe.each(DIALECTS)('a list for a column of a batch write on %s', (dialect) => {
  @model('batch_list_rows')
  class RowModel extends DBModel {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() name?: string;
  }
  const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;

  /**
   * `run` fails without a middleware and with one (which takes another way to the statements), and sends no statement but
   * those of its transaction. @returns the other statements it sent.
   */
  const refused = async (run: () => Promise<unknown>): Promise<string[]> => {
    await expect(run()).rejects.toThrow(/is no value of a column|@column\.text\(\) received|Invalid time value/);
    const sent: string[] = [];
    const off = DBModel.use(DBModel.createMiddleware({ execute: async (next, sql, params) => (sent.push(sql), next(sql, params)) }));
    try {
      await expect(run()).rejects.toThrow(/is no value of a column|@column\.text\(\) received|Invalid time value/);
    } finally {
      off();
    }
    return sent.filter((s) => !/^(BEGIN|COMMIT|ROLLBACK|SET)/i.test(s));
  };

  const rows = async () => (await DBModel.execute('SELECT id, name FROM batch_list_rows ORDER BY id')).rows.map((r) => `${r.id} ${r.name}`);
  const update = (given: unknown[][][]) => () => Row.updateMany(given as never, { keyColumns: Row.id } as never);
  const WRITES = {
    'updateMany of a list of keys': update([[[Row.id, [1n, 2n]], [Row.name, 'x']]]),
    'updateMany of lists of keys': update([[[Row.id, [1n, 2n]], [Row.name, 'x']], [[Row.id, [3n, 4n]], [Row.name, 'y']]]),
    'updateMany of lists of values': update([[[Row.id, 1n], [Row.name, ['x', 'y']]], [[Row.id, 2n], [Row.name, ['z', 'w']]]]),
    'createMany of a list of values': () => Row.createMany([[[Row.id, 4n], [Row.name, ['x', 'y']]], [[Row.id, 5n], [Row.name, 'z']]] as never),
    'createMany of a list of keys': () => Row.createMany([[[Row.id, [4n, 5n]], [Row.name, 'x']]] as never),
    'upsert of lists of keys': () =>
      Row.createMany([[[Row.id, [1n, 2n]], [Row.name, 'x']], [[Row.id, 9n], [Row.name, 'y']]] as never, { onConflict: Row.id, onConflictUpdate: [Row.name] } as never),
    'createMany of an object': () => Row.createMany([[[Row.id, 4n], [Row.name, { a: 1 }]]] as never),
    'delete of a list in a list of a condition': () => Row.delete([[Row.id, [[1n, 2n]]]] as never),
    'update of a list in a list of a condition': () => Row.update([[Row.id, [[1n, 2n]]]] as never, [[Row.name, 'x']]),
    'delete of a list in a list of a sql condition': () => Row.delete([sql`${Row.id} IN (${[[1n, 2n]] as never})`] as never),
  };

  beforeAll(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    await DBModel.execute('DROP TABLE IF EXISTS batch_list_rows');
    await DBModel.execute('CREATE TABLE batch_list_rows (id INT PRIMARY KEY, name VARCHAR(20))');
  });
  beforeEach(async () => {
    await DBModel.execute('DELETE FROM batch_list_rows');
    await DBModel.execute("INSERT INTO batch_list_rows VALUES (1, 'a'), (2, 'b'), (3, 'c')");
  });
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS batch_list_rows');
    await closeAllPools();
  });

  it.each(Object.keys(WRITES) as (keyof typeof WRITES)[])('%s fails and changes no row', async (name) => {
    expect(await refused(() => DBModel.transaction(() => WRITES[name]()))).toEqual([]);
    expect(await rows()).toEqual(['1 a', '2 b', '3 c']);
  });

  it('findById of a list in place of a key fails', async () => {
    for (const values of [[[[1n, 2n]]], [[1n], [[2n]]]]) {
      expect(await refused(() => Row.findById({ values } as never))).toEqual([]);
    }
  });

  if (dialect === 'mysql') {
    it('the generated code writes the list of an array column as its value', async () => {
      const out = resolve(ROOT, `conformance/.generated/batch-array-${dialect}/bound.ts`);
      mkdirSync(dirname(out), { recursive: true });
      const own = { createTagged: ArrayBatch.createTagged, retag: ArrayBatch.retag };
      await generateBehaviors({ source: resolve(ROOT, 'test/scp/batch-list-repo.ts'), behavior: 'ArrayBatch', dialect, lang: 'typescript', out, leafImport: resolve(ROOT, 'src/scp/leaf-transport.js'), runtimeImport: resolve(ROOT, 'src/index.js') });
      await import(out);
      await DBModel.execute('DROP TABLE IF EXISTS batch_array_rows');
      await DBModel.execute(`CREATE TABLE batch_array_rows (id INT PRIMARY KEY, tags JSON)`);
      const tags = async () => (await DBModel.execute('SELECT tags FROM batch_array_rows ORDER BY id')).rows.map((r) => (typeof r.tags === 'string' ? JSON.parse(r.tags) : r.tags));
      try {
        await DBModel.transaction(() => ArrayBatch.createTagged([{ id: 1n, tags: ['x', 'y'] }, { id: 2n, tags: [] }]));
        expect(await tags()).toEqual([['x', 'y'], []]);
        await DBModel.transaction(() => ArrayBatch.retag([{ id: 1n, tags: ['z'] }, { id: 2n, tags: ['w'] }]));
        expect(await tags()).toEqual([['z'], ['w']]);
      } finally {
        Object.assign(ArrayBatch, own);
        await DBModel.execute('DROP TABLE IF EXISTS batch_array_rows');
      }
    });
  }

  // PostgreSQL spreads a list into the values of the other rows, so the generated code refuses one there.
  it('the generated code changes no row by a list in place of one value', async () => {
    const out = resolve(ROOT, `conformance/.generated/batch-list-${dialect}/bound.ts`);
    mkdirSync(dirname(out), { recursive: true });
    const own = { updateRows: Batch.updateRows, createRows: Batch.createRows, byKeys: Batch.byKeys, removed: Batch.removed, named: Batch.named };
    await generateBehaviors({ source: resolve(ROOT, 'test/scp/batch-list-repo.ts'), behavior: 'Batch', dialect, lang: 'typescript', out, leafImport: resolve(ROOT, 'src/scp/leaf-transport.js'), runtimeImport: resolve(ROOT, 'src/index.js') });
    await import(out);
    try {
      expect(Batch.updateRows).not.toBe(own.updateRows);
      const writes = [
        () => Batch.updateRows([{ id: [1n, 2n], name: 'x' }, { id: [3n, 4n], name: 'y' }] as never),
        () => Batch.updateRows([{ id: 1n, name: ['x', 'y'] }, { id: 2n, name: ['z', 'w'] }] as never),
        () => Batch.createRows([{ id: [4n, 5n], name: 'x' }] as never),
        () => Batch.createRows([{ id: 4n, name: ['x', 'y'] }, { id: 5n, name: 'z' }] as never),
      ];
      for (const [i, call] of dialect === 'postgres' ? writes.entries() : []) expect(await refused(() => DBModel.transaction(call)), `write ${i}`).toEqual([]);
      // A list in a list of keys: PostgreSQL would spread it, so it fails there; the other databases name no row with it.
      const nested: (() => Promise<unknown>)[] = [() => Batch.byKeys([[1n, 2n]] as never), () => Batch.removed([[1n, 2n]] as never), () => Batch.named([[1n, 2n]] as never)];
      for (const [i, call] of nested.entries()) {
        if (dialect === 'postgres') expect(await refused(() => DBModel.transaction(call)), `nested ${i}`).toEqual([]);
        else await DBModel.transaction(call).then((found) => expect(found ?? [], `nested ${i}`).toEqual([]), () => {});
      }
      expect(await rows()).toEqual(['1 a', '2 b', '3 c']);
      expect((await DBModel.transaction(() => Batch.named([1n, 3n]))).map((r) => r.id).sort()).toEqual([1n, 3n]);
    } finally {
      Object.assign(Batch, own);
    }
  });

  it('takes the list of an array column in a batch write', async () => {
    @model('batch_list_tags')
    class TagModel extends DBModel {
      @column.bigint({ primaryKey: true }) id?: bigint;
      @column.stringArray() tags?: string[];
    }
    const Tag = TagModel as typeof TagModel & ColumnsOf<TagModel>;
    await DBModel.execute('DROP TABLE IF EXISTS batch_list_tags');
    await DBModel.execute(`CREATE TABLE batch_list_tags (id INT PRIMARY KEY, tags ${dialect === 'postgres' ? 'TEXT[]' : dialect === 'mysql' ? 'JSON' : 'TEXT'})`);
    await DBModel.transaction(() => Tag.createMany([[[Tag.id, 1n], [Tag.tags, ['a', 'b']]], [[Tag.id, 2n], [Tag.tags, ['c']]]]));
    await DBModel.transaction(() => Tag.updateMany([[[Tag.id, 1n], [Tag.tags, ['d']]], [[Tag.id, 2n], [Tag.tags, ['e', 'f']]]], { keyColumns: Tag.id }));
    expect((await Tag.find([], { order: Tag.id.asc() })).map((t) => t.tags)).toEqual([['d'], ['e', 'f']]);
    await DBModel.execute('DROP TABLE batch_list_tags');
  });
});
