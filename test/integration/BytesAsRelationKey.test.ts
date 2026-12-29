/**
 * Relations between tables whose key is a column of bytes, on each database. Live PostgreSQL (:5433) and MySQL (:3307).
 */

import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, belongsTo, closeAllPools, column, hasMany, hasOne, model } from '../../src';
import type { DBConfig } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

const DATABASES: [string, DBConfig, string, (bytes: Uint8Array) => string][] = [
  ['PostgreSQL', pgConfig, 'BYTEA', (b) => `'\\x${Buffer.from(b).toString('hex')}'`],
  ['MySQL', mysqlConfig, 'VARBINARY(20)', (b) => `X'${Buffer.from(b).toString('hex')}'`],
  ['SQLite', { driver: 'sqlite', database: ':memory:' }, 'BLOB', (b) => `X'${Buffer.from(b).toString('hex')}'`],
];

/** SQLite keeps a text as it is in any column: `'ff'` is not the byte of these digits. */
describe('SQLite: a text and bytes in the same key column', () => {
  it('are different keys', async () => {
    const Base = DBModel.createDBBase({ driver: 'sqlite', database: ':memory:' });
    @model('mixed_links')
    class LinkModel extends Base {
      @column({ primaryKey: true }) id?: number;
      @column.custom<unknown>((v) => v) digest?: unknown;
    }
    const Link = LinkModel.asModel();
    @model('mixed_files')
    class FileModel extends Base {
      @column({ primaryKey: true }) id?: number;
      @column.custom<unknown>((v) => v) digest?: unknown;
      @hasMany(() => [File.digest, Link.digest], { order: () => Link.id.asc() })
      declare links: Promise<LinkModel[]>;
    }
    const File = FileModel.asModel();
    for (const table of ['mixed_files', 'mixed_links']) {
      await Base.transaction(() => Base.execute(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, digest BLOB)`));
      await Base.transaction(() => Base.execute(`INSERT INTO ${table} VALUES (1, 'ff'), (2, X'ff')`));
    }
    const files = await File.find([], { order: 'id' });
    expect(await Promise.all(files.map(async (file) => (await file.links).map((link) => link.id)))).toEqual([[1], [2]]);
  });
});

/** The first two are the same text when read as UTF-8; the last three differ in where a zero byte is. */
const DIGESTS = [[0xff], [0xfe], [1], [1, 0], [0, 1]].map((bytes) => Buffer.from(bytes));

afterAll(() => closeAllPools());

describe.skipIf(skipIntegrationTests).each(DATABASES)('%s: bytes as the key of a relation', (_name, config, type, literal) => {
  const Base = DBModel.createDBBase(config);
  const FILES = `brk_files_${process.pid}`;
  const LINKS = `brk_links_${process.pid}`;

  @model(LINKS)
  class LinkModel extends Base {
    @column({ primaryKey: true }) id?: number;
    @column() owner?: number;
    @column.custom<unknown>((v) => v) digest?: unknown;
    @belongsTo(() => [Link.digest, File.digest])
    declare file: Promise<FileModel | null>;
  }
  @model(FILES)
  class FileModel extends Base {
    @column({ primaryKey: true }) id?: number;
    @column() owner?: number;
    @column.custom<unknown>((v) => v) digest?: unknown;
    @hasMany(() => [File.digest, Link.digest], { order: () => Link.id.asc() })
    declare links: Promise<LinkModel[]>;
    @hasMany(() => [File.digest, Link.digest], { order: () => Link.id.desc(), limit: 1 })
    declare lastLink: Promise<LinkModel[]>;
    @hasMany(() => [[File.owner, Link.owner], [File.digest, Link.digest]], { order: () => Link.id.asc() })
    declare ownLinks: Promise<LinkModel[]>;
    @hasMany(() => [[File.owner, Link.owner], [File.digest, Link.digest]], { order: () => Link.id.asc(), limit: 1 })
    declare firstOwnLink: Promise<LinkModel[]>;
    @hasOne(() => [File.digest, Link.digest], { order: () => Link.id.asc() })
    declare link: Promise<LinkModel | null>;
  }
  const File = FileModel.asModel();
  const Link = LinkModel.asModel();

  const run = (sql: string) => Base.transaction(() => Base.execute(sql));
  beforeAll(async () => {
    for (const table of [FILES, LINKS]) {
      await run(`DROP TABLE IF EXISTS ${table}`);
      await run(`CREATE TABLE ${table} (id INT PRIMARY KEY, owner INT, digest ${type})`);
    }
    // File n is of owner 1; its links are 10n of owner 1, which the library writes, and 10n + 1 of owner 2
    await run(`INSERT INTO ${FILES} VALUES ${DIGESTS.map((d, n) => `(${n}, 1, ${literal(d)})`).join(', ')}`);
    await run(`INSERT INTO ${LINKS} VALUES ${DIGESTS.map((d, n) => `(${10 * n + 1}, 2, ${literal(d)})`).join(', ')}`);
    await Base.transaction(async () => {
      for (const [n, d] of DIGESTS.entries()) await Link.create([[Link.id, 10 * n], [Link.owner, 1], [Link.digest, d]]);
    });
  });
  afterAll(async () => {
    for (const table of [FILES, LINKS]) await run(`DROP TABLE IF EXISTS ${table}`);
  });

  const relations: ['links' | 'lastLink' | 'ownLinks' | 'firstOwnLink', number[]][] = [
    ['links', [0, 1]],
    ['lastLink', [1]],
    ['ownLinks', [0]],
    ['firstOwnLink', [0]],
  ];
  it.each(relations)('%s', async (relation, links) => {
    const files = await File.find([], { order: 'id' });
    const found = await Promise.all(files.map(async (file) => (await file[relation]).map((link) => Number(link.id) - 10 * Number(file.id))));
    expect(found).toEqual(DIGESTS.map(() => links));
  });

  it('hasOne', async () => {
    const files = await File.find([], { order: 'id' });
    const found = await Promise.all(files.map(async (file) => Number((await file.link)?.id)));
    expect(found).toEqual(DIGESTS.map((_, n) => 10 * n));
  });

  it('belongsTo', async () => {
    const links = await Link.find([], { order: 'id' });
    const found = await Promise.all(links.map(async (link) => (await link.file)?.id));
    expect(found.map(Number)).toEqual(links.map((link) => Math.floor(Number(link.id) / 10)));
  });
});
