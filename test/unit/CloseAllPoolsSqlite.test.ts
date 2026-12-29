/** `closeAllPools()` on SQLite: the databases of `setConfig` and of `createDBBase` are closed. */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { closeAllPools, DBModel } from '../../src';

const dir = mkdtempSync(join(tmpdir(), 'litedbmodel-close-all-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// @verifies CONF-4-01, CONF-4, FR-041-01
describe('closeAllPools on SQLite', () => {
  it('closes the database of setConfig and the database of createDBBase', async () => {
    const files = [join(dir, 'default.db'), join(dir, 'base.db')];
    DBModel.setConfig({ driver: 'sqlite', database: files[0]! });
    const Base = DBModel.createDBBase({ driver: 'sqlite', database: files[1]! });
    for (const model of [DBModel, Base]) {
      await model.execute('CREATE TABLE t (v TEXT)');
    }
    // The connections are in WAL mode: SQLite removes the -wal file when the last one of the database closes.
    expect(files.map((file) => existsSync(`${file}-wal`))).toEqual([true, true]);

    await closeAllPools();

    expect(files.map((file) => existsSync(`${file}-wal`))).toEqual([false, false]);
    await expect(DBModel.execute('SELECT 1')).rejects.toThrow('DBHandler not initialized');

    DBModel.setConfig({ driver: 'sqlite', database: files[0]! });
    await DBModel.execute('INSERT INTO t (v) VALUES (\'a\')');
    await closeAllPools();
  });
});
