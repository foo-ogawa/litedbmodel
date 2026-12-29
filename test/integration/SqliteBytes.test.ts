/**
 * SQLite: a Buffer or a Uint8Array is saved as its bytes, not as a JSON text of them.
 */

import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, closeAllPools, column, model } from '../../src';
import type { ColumnsOf } from '../../src';

const SqliteBase = DBModel.createDBBase({ driver: 'sqlite', database: ':memory:' });

@model('files')
class FileModel extends SqliteBase {
  @column({ primaryKey: true }) id?: number;
  @column.custom<unknown>((v) => v, (v) => v) content?: unknown;
}
const File = FileModel as typeof FileModel & ColumnsOf<FileModel>;

const ALL_BYTES = Uint8Array.from({ length: 256 }, (_, i) => i);
const CONTENTS: [string, Uint8Array][] = [
  ['a Buffer', Buffer.from([0, 34, 92, 200, 255])],
  ['a Uint8Array', ALL_BYTES],
  ['a part of a larger buffer', ALL_BYTES.subarray(40, 50)],
  ['no bytes', new Uint8Array(0)],
];

describe('SQLite: bytes', () => {
  const run = (sql: string) => SqliteBase.transaction(() => SqliteBase.execute(sql));
  beforeAll(() => run('CREATE TABLE files (id INTEGER PRIMARY KEY, content BLOB)'));
  beforeEach(() => run('DELETE FROM files'));
  afterAll(() => closeAllPools());

  const contents = async () => (await SqliteBase.execute('SELECT typeof(content) AS type, content FROM files ORDER BY id')).rows;
  const blob = (bytes: Uint8Array) => ({ type: 'blob', content: Buffer.from(bytes) });

  it.each(CONTENTS)('create, update and find with %s', async (_name, bytes) => {
    await SqliteBase.transaction(() => File.create([[File.id, 1], [File.content, bytes]]));
    expect(await contents()).toEqual([blob(bytes)]);
    await run('UPDATE files SET content = NULL');
    await SqliteBase.transaction(() => File.update([[File.id, 1]], [[File.content, bytes]]));
    expect(await contents()).toEqual([blob(bytes)]);
    expect((await File.find([[File.content, bytes]])).map((file) => file.id)).toEqual([1]);
  });

  it('createMany and updateMany', async () => {
    const rows = (list: Uint8Array[]) => list.map((bytes, id) => [[File.id, id], [File.content, bytes]] as never);
    const bytes = CONTENTS.map(([, value]) => value);
    await SqliteBase.transaction(() => File.createMany(rows(bytes)));
    expect(await contents()).toEqual(bytes.map(blob));
    bytes.reverse();
    await SqliteBase.transaction(() => File.updateMany(rows(bytes), { keyColumns: [File.id] }));
    expect(await contents()).toEqual(bytes.map(blob));
  });

  it('an object is still saved as its JSON text', async () => {
    await SqliteBase.transaction(() => File.create([[File.id, 1], [File.content, { a: [1] }]]));
    expect(await contents()).toEqual([{ type: 'text', content: '{"a":[1]}' }]);
  });
});
