/** `initDBHandler` and `createSqliteDriver` run statements on the database of the configuration they are given (SQLite). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeAllPools, createSqliteDriver, getDBHandler, initDBHandler, type DBConfig } from '../../src';

let dir: string;
let config: DBConfig;

/** The rows of the configured file, read without the library. */
function onFile(): unknown[] {
  const db = new Database(config.database, { readonly: true });
  try {
    return db.prepare('SELECT name FROM df_items ORDER BY name').all();
  } finally {
    db.close();
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'litedbmodel-factories-'));
  config = { driver: 'sqlite', database: join(dir, 'items.sqlite') };
  const db = new Database(config.database);
  db.exec("CREATE TABLE df_items (name TEXT); INSERT INTO df_items VALUES ('a')");
  db.close();
});

afterEach(async () => {
  await closeAllPools();
  rmSync(dir, { recursive: true, force: true });
});

// @verifies CONF-6-01
describe('initDBHandler', () => {
  // docs/api/functions/initDBHandler.md@a93f47ca ("Initialize global handler with config") and getDBHandler.md ("Get global handler")
  it('makes the global handler, which reads and writes the configured database', async () => {
    const handler = initDBHandler(config);
    expect(getDBHandler()).toBe(handler);
    expect((await handler.execute('SELECT name FROM df_items')).rows).toEqual([{ name: 'a' }]);
    await handler.executeWrite('INSERT INTO df_items VALUES (?)', ['b']);
    expect(onFile()).toEqual([{ name: 'a' }, { name: 'b' }]);
  });
});

// @verifies CONF-9-01, CONF-14
describe('createSqliteDriver', () => {
  // docs/api-guide.md@a93f47ca lines 38-40 (the options of a driver factory) and 575 ("Create SQLite driver")
  it('makes a driver that reads and writes the configured database', async () => {
    const driver = createSqliteDriver({ config });
    try {
      expect((await driver.execute('SELECT name FROM df_items')).rows).toEqual([{ name: 'a' }]);
      await driver.executeWrite('INSERT INTO df_items VALUES (?)', ['b']);
      expect(onFile()).toEqual([{ name: 'a' }, { name: 'b' }]);
    } finally {
      await driver.close();
    }
  });

  // src/drivers/sqlite.ts@a93f47ca line 166 (each driver opens its own database) and lines 268-273 (`getDatabase()` gives it)
  it('has a database of its own, which getDatabase() gives', async () => {
    const memory: DBConfig = { driver: 'sqlite', database: ':memory:' };
    const [one, other] = [createSqliteDriver({ config: memory }), createSqliteDriver({ config: memory })];
    const tables = 'SELECT name FROM sqlite_master';
    try {
      await one.executeWrite('CREATE TABLE df_own (id INTEGER)');
      expect(one.getDatabase()!.prepare(tables).all()).toEqual([{ name: 'df_own' }]);
      expect((await other.execute(tables)).rows).toEqual([]);
    } finally {
      await one.close();
      await other.close();
    }
  });
});

// @verifies CONF-14
describe('DBHandler.getPool() of SQLite', () => {
  // src/DBHandler.ts@a93f47ca lines 261-266: only a PostgreSQL or a MySQL driver has a pool
  it('fails', () => {
    expect(() => initDBHandler(config).getPool()).toThrow();
  });
});
