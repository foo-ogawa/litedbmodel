/** The statements of a transaction run where it was opened, whatever middleware comes and goes while it is open. */
import 'reflect-metadata';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, Middleware, closeAllPools, column, model, type DBConfig } from '../../src';
import { mysqlConfig, pgConfig } from '../helpers/setup';

@model('route_rows')
class RouteRow extends DBModel {
  @column.number({ primaryKey: true }) id?: number;
  @column.text() name?: string;
}
const Row = RouteRow.asModel();
class Passing extends Middleware {}

const WRITES: [string, () => Promise<unknown>][] = [
  ['create', () => Row.create([[Row.id, 10], [Row.name, 'x']])],
  ['createMany', () => Row.createMany([[[Row.id, 10], [Row.name, 'x']], [[Row.id, 11], [Row.name, 'x']]])],
  ['createMany of different columns', () => Row.createMany([[[Row.id, 10]], [[Row.id, 11], [Row.name, 'x']]])],
  ['update', () => Row.update([[Row.id, 1]], [[Row.name, 'x']])],
  ['updateMany', () => Row.updateMany([[[Row.id, 1], [Row.name, 'x']], [[Row.id, 2], [Row.name, 'x']]], { keyColumns: Row.id })],
  ['delete', () => Row.delete([[Row.id, 1]])],
  ['execute', () => DBModel.execute("UPDATE route_rows SET name = 'x' WHERE id = 1")],
];
/** Prepare the registry before the transaction; what it returns changes it while the transaction is open. */
const CHANGES: [string, () => () => unknown][] = [
  ['what use() returned is called', () => DBModel.use(Passing)],
  ['removeMiddleware()', () => { DBModel.use(Passing); return () => DBModel.removeMiddleware(Passing); }],
  ['clearMiddlewares()', () => { DBModel.use(Passing); return () => DBModel.clearMiddlewares(); }],
  ['another request removes it', () => {
    DBModel.use(Passing);
    let go!: () => void;
    const other = Middleware.run(() => new Promise<void>((resolve) => { go = resolve; }).then(() => DBModel.clearMiddlewares()));
    return () => { go(); return other; };
  }],
  ['use()', () => () => DBModel.use(Passing)],
];

type Observer = { rows(): Promise<string[]>; close(): Promise<unknown> };
const LIST = 'SELECT id, name FROM route_rows ORDER BY id';
const text = (rows: unknown): string[] => (rows as { id: unknown; name: unknown }[]).map((row) => `${Number(row.id)}${row.name}`);
const folder = mkdtempSync(join(tmpdir(), 'route-'));
const file = join(folder, 'route.db');
afterAll(() => rmSync(folder, { recursive: true }));

describe.each([
  ['postgres', pgConfig, async ({ host, port, user, password, database }) => {
    const client = new pg.Client({ host, port, user, password, database });
    await client.connect();
    return { rows: async () => text((await client.query(LIST)).rows), close: () => client.end() };
  }],
  ['mysql', mysqlConfig, async ({ host, port, user, password, database }) => {
    const client = await mysql.createConnection({ host, port, user, password, database });
    return { rows: async () => text((await client.query(LIST))[0]), close: () => client.end() };
  }],
  ['sqlite', { driver: 'sqlite', database: file }, async () => {
    const db = new Database(file);
    return { rows: async () => text(db.prepare(LIST).all()), close: async () => db.close() };
  }],
] as [string, DBConfig, (config: DBConfig) => Promise<Observer>][])('%s', (_, config, observe) => {
  let observer: Observer;
  beforeAll(async () => {
    DBModel.setConfig({ ...config, timeout: 3 });
    await DBModel.execute('DROP TABLE IF EXISTS route_rows');
    await DBModel.execute('CREATE TABLE route_rows (id INT PRIMARY KEY, name VARCHAR(10))');
    observer = await observe(config);
  });
  beforeEach(async () => {
    await DBModel.execute('DELETE FROM route_rows');
    await DBModel.execute("INSERT INTO route_rows VALUES (1, 'a'), (2, 'b')");
  });
  afterEach(() => DBModel.clearMiddlewares());
  afterAll(async () => {
    await observer.close();
    await DBModel.execute('DROP TABLE route_rows');
    await closeAllPools();
  });

  describe.each(CHANGES)('%s inside', (_change, prepare) => {
    it.each(WRITES)('%s is undone with the transaction', async (_write, write) => {
      const change = prepare();
      let seen: unknown[] = [];
      await expect(DBModel.transaction(async () => {
        await Row.create([[Row.id, 3], [Row.name, 'c']]);
        await change();
        seen = [text(await Row.find([], { order: 'id' })), text((await DBModel.execute(LIST)).rows)];
        await write();
        throw new Error('undo');
      })).rejects.toThrow('undo');
      expect(await observer.rows()).toEqual(['1a', '2b']);
      expect(seen).toEqual([['1a', '2b', '3c'], ['1a', '2b', '3c']]); // it sees its own row
    });

    it('its writes are committed with it', async () => {
      const change = prepare();
      await DBModel.transaction(async () => {
        await Row.create([[Row.id, 3], [Row.name, 'c']]);
        await change();
        await Row.create([[Row.id, 4], [Row.name, 'd']]);
        expect(await observer.rows()).toEqual(['1a', '2b']);
      });
      expect(await observer.rows()).toEqual(['1a', '2b', '3c', '4d']);
    });
  });
});
