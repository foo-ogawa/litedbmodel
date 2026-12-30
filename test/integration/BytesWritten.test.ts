/**
 * Bytes (`Buffer`, `Uint8Array`) in a column of bytes are read back as they were written, whichever way a row is written.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, closeAllPools, column, model } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests, sqliteConfig } from '../helpers/setup';

const DIALECTS = { mysql: [mysqlConfig, 'BLOB'], postgres: [pgConfig, 'BYTEA'], sqlite: [sqliteConfig, 'BLOB'] } as const;
const EVERY = Uint8Array.from({ length: 256 }, (_, n) => n);
const BYTES = [Buffer.from([12]), Buffer.from(EVERY), EVERY.subarray(100, 110), new Uint8Array(0), Buffer.from('{"type":"Buffer","data":[1]}'), null];

// @verifies SQL-2
describe.skipIf(skipIntegrationTests).each(Object.entries(DIALECTS))('bytes written on %s', (dialect, [config, type]) => {
  const Base = DBModel.createDBBase(config);
  const TABLE = `bytes_written_${process.pid}`;
  @model(TABLE)
  class FileModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.passthrough() body?: unknown;
    @column.text() name?: string | null;
  }
  const File = FileModel.asModel();
  const drop = () => Base.transaction(() => Base.execute(`DROP TABLE IF EXISTS ${TABLE}`));
  beforeAll(async () => {
    await drop();
    await Base.transaction(() => Base.execute(`CREATE TABLE ${TABLE} (id INTEGER PRIMARY KEY, body ${type}, name VARCHAR(20))`));
  });
  beforeEach(() => Base.transaction(() => Base.execute(`DELETE FROM ${TABLE}`)));
  afterAll(async () => {
    await drop();
    await closeAllPools();
  });

  const row = (id: number, body: unknown) => [[File.id, BigInt(id)], [File.body, body], [File.name, `n${id}`]] as never;
  const over = { onConflict: File.id, onConflictUpdate: 'all' } as never;
  const seed = () => Base.execute(`INSERT INTO ${TABLE} (id) VALUES ${BYTES.map((_, n) => `(${n})`).join(', ')}`);
  const saved = async () => (await Base.execute(`SELECT body FROM ${TABLE} ORDER BY id`)).rows.map(({ body }) => (body === null ? null : [...(body as Uint8Array)]));
  const given = BYTES.map((b) => (b === null ? null : [...b]));

  const WAYS: Record<string, () => Promise<unknown>> = {
    create: async () => { for (const [n, b] of BYTES.entries()) await File.create(row(n, b)); },
    'create over a row': async () => { await seed(); for (const [n, b] of BYTES.entries()) await File.create(row(n, b), over); },
    createMany: () => File.createMany(BYTES.map((b, n) => row(n, b))),
    'createMany over the rows': async () => { await seed(); await File.createMany(BYTES.map((b, n) => row(n, b)), over); },
    update: async () => { await seed(); for (const [n, b] of BYTES.entries()) await File.update([[File.id, BigInt(n)]] as never, [[File.body, b]] as never); },
    updateMany: async () => { await seed(); await File.updateMany(BYTES.map((b, n) => row(n, b)), { keyColumns: File.id } as never); },
  };
  it.each(Object.keys(WAYS))('%s', async (way) => {
    await Base.transaction(WAYS[way]);
    expect(await saved()).toEqual(given);
  });

  it('returns the keys of the rows it wrote', async () => {
    const keys = (written: unknown) => (written as { values: unknown[][] }).values.map(([id]) => Number(id));
    await Base.transaction(async () => {
      expect(keys(await File.create(row(7, BYTES[1]), { returning: true } as never))).toEqual([7]);
      expect(keys(await File.createMany([row(8, BYTES[0]), row(9, null)], { returning: true } as never))).toEqual([8, 9]);
      expect(keys(await File.createMany([row(8, BYTES[2]), row(10, BYTES[1])], { ...(over as object), returning: true } as never))).toEqual([8, 10]);
      expect(keys(await File.updateMany([row(9, BYTES[4]), row(10, null)], { keyColumns: File.id, returning: true } as never))).toEqual([9, 10]);
    });
    expect(await saved()).toEqual([given[1], given[2], given[4], null]);
  });

  const TEXTS = ['é"\\', 'a\\101', 'a\\\\b', '\\x4142', ''];
  const bytes = async () => (await Base.execute(`SELECT body FROM ${TABLE} ORDER BY id`)).rows.map(({ body }) => Buffer.from(body as Uint8Array));
  it('a text beside bytes is its UTF-8', async () => {
    const rows = [...TEXTS.map((text, n) => row(n, text)), row(TEXTS.length, Buffer.from([255]))];
    const stored = [...TEXTS.map((text) => Buffer.from(text)), Buffer.from([255])];
    await Base.transaction(() => File.createMany(rows));
    expect(await bytes()).toEqual(stored);
    await Base.transaction(() => Base.execute(`UPDATE ${TABLE} SET body = NULL`));
    await Base.transaction(() => File.updateMany(rows, { keyColumns: File.id } as never));
    expect(await bytes()).toEqual(stored);
  });

  // SQLite keeps a text and its bytes apart.
  if (dialect !== 'sqlite') it('a text beside bytes, as a key, names the row of its UTF-8', async () => {
    @model(TABLE)
    class KeyedModel extends Base {
      @column.bigint() id?: bigint;
      @column.passthrough({ primaryKey: true }) body?: unknown;
      @column.text() name?: string | null;
    }
    const Keyed = KeyedModel.asModel();
    await Base.transaction(() => File.createMany([row(1, Buffer.from('a\\101')), row(2, Buffer.from([255])), row(3, Buffer.from('aA'))]));
    const keys = ['a\\101', Buffer.from([255])];
    await Base.transaction(() => Keyed.updateMany(keys.map((key) => [[Keyed.body, key], [Keyed.name, 'x']]) as never, { keyColumns: Keyed.body } as never));
    expect((await Keyed.find([[Keyed.name, 'x']], { order: 'id' })).map(({ id }) => id)).toEqual([1n, 2n]);
    expect((await Keyed.findById({ values: keys.map((key) => [key]) } as never, { order: 'id' })).map(({ id }) => id)).toEqual([1n, 2n]);
  });
});
