/** A SQLite connection prepares a statement once, and what it gives is what a statement prepared anew would. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeAllPools, DBModel, Middleware } from '../../src';
import { connectionForDriver } from '../../src/scp/exec-context';

// @verifies PERF-1, COL-3
describe('the prepared statements of a SQLite connection', () => {
  const BIG = 9007199254740993n;
  const open = () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (${BIG})`);
    return { db, prepare: vi.spyOn(db, 'prepare'), conn: connectionForDriver(db as never) };
  };

  it('a text is prepared once for each way of reading an integer, and neither changes the other', () => {
    const { prepare, conn } = open();
    const sql = 'SELECT n FROM t WHERE n > ?';
    for (let i = 0; i < 3; i++) {
      expect(conn.executeSafeIntegers(sql, [i])).toEqual([{ n: BIG }]);
      expect(conn.execute(sql, [i])).toEqual([{ n: Number(BIG) }]);
    }
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it('a write gives what each run did', () => {
    const { prepare, conn } = open();
    expect([1, 2].map((v) => conn.run('INSERT INTO t VALUES (?)', [v]))).toEqual([{ changes: 1, lastInsertRowid: 2 }, { changes: 1, lastInsertRowid: 3 }]);
    expect(conn.run('DELETE FROM t WHERE n < ?', [9]).changes).toBe(2);
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it('follows the changes of a table', () => {
    const { db, conn } = open();
    const read = () => conn.executeSafeIntegers('SELECT * FROM t', []);
    expect(read()).toEqual([{ n: BIG }]);
    db.exec("ALTER TABLE t ADD COLUMN s TEXT DEFAULT 'a'");
    expect(read()).toEqual([{ n: BIG, s: 'a' }]);
    db.exec('ALTER TABLE t RENAME COLUMN s TO u');
    expect(read()).toEqual([{ n: BIG, u: 'a' }]);
    db.exec('DROP TABLE t');
    expect(read).toThrow('no such table: t');
    db.exec("CREATE TABLE t (z TEXT); INSERT INTO t VALUES ('q')");
    expect(read()).toEqual([{ z: 'q' }]);
  });

  it('goes on after a statement failed, and keeps 128 of them', () => {
    const { db, prepare, conn } = open();
    db.exec('CREATE UNIQUE INDEX once ON t (n)');
    expect(() => conn.run('INSERT INTO t VALUES (?)', [BIG])).toThrow('UNIQUE');
    expect(conn.run('INSERT INTO t VALUES (?)', [1]).changes).toBe(1);
    for (let i = 0; i < 128; i++) conn.execute(`SELECT ${i}`, []);
    prepare.mockClear();
    conn.execute('SELECT 127', []);
    expect(prepare).not.toHaveBeenCalled();
    conn.run('INSERT INTO t VALUES (?)', [2]);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  describe('of DBModel', () => {
    const dir = mkdtempSync(join(tmpdir(), 'statements-'));
    afterEach(async () => {
      await closeAllPools();
      rmSync(dir, { recursive: true, force: true });
    });

    it('are those of the connection: one that was closed leaves none behind', async () => {
      const read = () => Middleware.run(async () => (await DBModel.execute('SELECT * FROM t')).rows);
      for (const v of [1, 2]) {
        DBModel.setConfig({ driver: 'sqlite', database: join(dir, `${v}.sqlite`) });
        await Middleware.run(() => DBModel.transaction(async () => {
          await DBModel.execute('CREATE TABLE t (v INTEGER)');
          await DBModel.execute('INSERT INTO t VALUES (?)', [v]);
        }));
        expect([await read(), await read()]).toEqual([[{ v }], [{ v }]]);
        await closeAllPools();
      }
    });
  });
});
