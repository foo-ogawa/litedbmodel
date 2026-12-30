/** A read that asks for a lock on SQLite: what the connections of two processes see of it. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeAllPools, column, DBModel, model } from '../../src';

@model('locked_rows')
class LockedRowModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() name!: string;
}
const LockedRow = LockedRowModel.asModel();

@model('locked_view', { updateTable: 'locked_rows' })
class LockedViewModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() name!: string;
}
const LockedView = LockedViewModel.asModel();

class LockedQueryModel extends LockedRowModel {
  static QUERY = 'SELECT id, name FROM locked_rows';
}
const LockedQuery = LockedQueryModel.asModel();

/** The statements `run` sends. */
async function sent(run: () => Promise<unknown>): Promise<string[]> {
  const statements: string[] = [];
  const off = DBModel.use(DBModel.createMiddleware({
    execute: async function (next, sql, params) {
      statements.push(sql);
      return next(sql, params);
    },
  }));
  try {
    await run();
  } finally {
    off();
  }
  return statements;
}

// @verifies CRUD-9-01, CRUD-9-02, FR-043-01
describe('a row lock on sqlite', () => {
  let dir: string;
  let other: Database.Database;
  /** A write of the other connection, which waits for no lock. */
  const rename = (id: number) => other.prepare("UPDATE locked_rows SET name = 'other' WHERE id = ?").run(id);
  const busy = expect.objectContaining({ code: 'SQLITE_BUSY' });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'row-lock-'));
    const database = join(dir, 'app.db');
    other = new Database(database, { timeout: 0 });
    other.pragma('journal_mode = WAL');
    other.exec("CREATE TABLE locked_rows (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO locked_rows VALUES (1, 'one'), (2, 'two'); CREATE VIEW locked_view AS SELECT * FROM locked_rows");
    DBModel.setConfig({ driver: 'sqlite', database });
  });

  afterEach(async () => {
    other.close();
    await closeAllPools();
    rmSync(dir, { recursive: true });
  });

  // @verifies FR-043-01, CRUD-9-01, CRUD-9-02
  it.each(['forUpdate', 'forShare'] as const)('the rows read with %s on sqlite are not written by another connection until the transaction ends', async (lock) => {
    await DBModel.transaction(async () => {
      expect((await LockedRow.find([[LockedRow.id, 1n]], { [lock]: true })).map((row) => row.name)).toEqual(['one']);
      expect(() => rename(1)).toThrow(busy);
      expect(other.prepare('SELECT name FROM locked_rows WHERE id = 1').pluck().get()).toBe('one'); // a read does not wait
      await LockedRow.update([[LockedRow.id, 1n]], [[LockedRow.name, 'mine']]);
    });
    rename(2);
    expect(other.prepare('SELECT name FROM locked_rows ORDER BY id').pluck().all()).toEqual(['mine', 'other']);
  });

  // @verifies FR-043-01, CRUD-9-01
  it('an instance read again with a lock on sqlite is not written by another connection', async () => {
    const row = (await LockedRow.findOne([[LockedRow.id, 1n]]))!;
    rename(1);
    await DBModel.transaction(async () => {
      expect((await row.reload(true))?.name).toBe('other');
      expect(() => rename(1)).toThrow(busy);
    });
  });

  // @verifies FR-043-01, CRUD-9-01
  it.each(['is writing', 'has written'])('the lock on sqlite is refused at once in a transaction that has read, when another connection %s', async (state) => {
    await expect(DBModel.transaction(async () => {
      await LockedRow.find([[LockedRow.id, 2n]]);
      if (state === 'is writing') other.exec('BEGIN IMMEDIATE');
      rename(1);
      await LockedRow.find([[LockedRow.id, 1n]], { forUpdate: true });
    })).rejects.toMatchObject({ code: expect.stringMatching(/^SQLITE_BUSY/) });
    if (other.inTransaction) other.exec('COMMIT');
  });

  // @verifies FR-043-01, CRUD-9-01
  it('the model of a view locks the table it names, and a query-based one fails, on sqlite', async () => {
    await DBModel.transaction(async () => {
      expect(await LockedView.find([[LockedView.id, 1n]], { forUpdate: true })).toHaveLength(1);
      expect(() => rename(1)).toThrow(busy);
    });
    await expect(DBModel.transaction(() => LockedQuery.find([[LockedQuery.id, 1n]], { forUpdate: true }))).rejects.toThrow('forUpdate and forShare lock the rows of a table');
  });

  // @verifies FR-043-01, CRUD-9-01
  it.each(['forUpdate', 'forShare'] as const)('the rows findById reads with %s on sqlite are not written by another connection until the transaction ends', async (lock) => {
    const keys = { values: [[1n], [2n]] };
    await DBModel.transaction(async () => {
      expect(await LockedRow.findById(keys, { [lock]: true })).toHaveLength(2);
      expect(() => rename(1)).toThrow(busy);
    });
    rename(1);
    const one = { values: [[1n]] };
    expect(await sent(() => DBModel.transaction(() => LockedRow.findById(one, { [lock]: true })))).toHaveLength(4); // BEGIN, the lock, the read, COMMIT
    expect(await sent(() => LockedRow.findById(one))).toHaveLength(1);
  });

  // @verifies FR-043-01, CRUD-9-01
  it('a read on sqlite sends one statement, unless it asks for a lock in a transaction', async () => {
    const read = 'SELECT * FROM locked_rows WHERE id = ?';
    const lock = { forUpdate: true } as const;
    expect(await sent(() => LockedRow.find([[LockedRow.id, 1n]], lock))).toEqual([read]);
    await DBModel.transaction(async () => {
      expect(await sent(() => LockedRow.find([[LockedRow.id, 1n]]))).toEqual([read]);
      expect(await sent(() => LockedRow.find([[LockedRow.id, 1n]], lock))).toEqual(['DELETE FROM locked_rows WHERE 0', read]);
    });
  });
});
