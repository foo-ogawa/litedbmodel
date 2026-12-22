/** SQLite runs on one connection: transactions take turns on it, and what they read is what they asked. */
import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DBModel } from '../../src';

let Base: typeof DBModel;
beforeEach(async () => {
  Base = DBModel.createDBBase({ database: ':memory:', driver: 'sqlite', timeout: 0.2 } as never) as typeof DBModel;
  await Base.execute('CREATE TABLE st_row (id INTEGER PRIMARY KEY, label TEXT, updated_at TEXT)');
});
afterEach(async () => { await Base.getHandler().close(); });

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
const insert = (id: number, label: string) => Base.execute('INSERT INTO st_row (id, label) VALUES (?, ?)', [id, label]);
const labels = async () => (await Base.execute('SELECT label FROM st_row ORDER BY id')).rows.map((r) => r.label);

describe('overlapping transactions', () => {
  it('both commit, one after the other', async () => {
    const log: string[] = [];
    const run = (id: number, name: string) => Base.transaction(async () => {
      log.push(`${name} starts`);
      await insert(id, `${name}1`);
      await tick();
      await insert(id + 1, `${name}2`);
      log.push(`${name} ends`);
    });
    await Promise.all([run(1, 'a'), run(3, 'b'), run(5, 'c')]);
    expect(await labels()).toEqual(['a1', 'a2', 'b1', 'b2', 'c1', 'c2']);
    expect(log).toEqual(['a starts', 'a ends', 'b starts', 'b ends', 'c starts', 'c ends']);
  });

  it('a failed one leaves nothing, and does not undo the other', async () => {
    const failing = Base.transaction(async () => {
      await insert(1, 'a1');
      await tick();
      await insert(2, 'a2');
      throw new Error('a fails');
    });
    const committing = Base.transaction(async () => { await insert(3, 'b1'); await tick(); await insert(4, 'b2'); });
    await expect(failing).rejects.toThrow('a fails');
    await committing;
    expect(await labels()).toEqual(['b1', 'b2']);
  });

  it('a statement outside is not part of the open one', async () => {
    const failing = Base.transaction(async () => { await insert(1, 'a1'); await tick(); throw new Error('a fails'); });
    await tick(1);
    await insert(2, 'outside');
    await expect(failing).rejects.toThrow('a fails');
    expect(await labels()).toEqual(['outside']);
    await Base.transaction(() => insert(3, 'after'));
    expect(await labels()).toEqual(['outside', 'after']);
  });

  it('waiting is bounded by the connection timeout', async () => {
    let finish!: () => void;
    const holding = Base.transaction(async () => { await insert(1, 'a1'); await new Promise<void>((resolve) => { finish = resolve; }); });
    await tick(1);
    await expect(Base.transaction(async () => { await insert(2, 'b1'); })).rejects.toThrow(/timeout/i);
    // Giving up does not free the connection: whoever asks next still waits for its holder
    await expect(insert(3, 'outside')).rejects.toThrow(/timeout/i);
    finish();
    await holding;
    await Base.transaction(async () => { await insert(4, 'c1'); });
    expect(await labels()).toEqual(['a1', 'c1']);
  });
});

describe('a BEGIN that fails', () => {
  it('does not roll back the transaction already open on the connection', async () => {
    const connection = await Base.acquireConnection();
    await connection.query('BEGIN');
    await connection.query("INSERT INTO st_row (id, label) VALUES (1, 'kept')");
    await expect(Base.transaction(async () => undefined, { connection })).rejects.toThrow(/within a transaction/);
    await connection.query('COMMIT');
    connection.release();
    expect(await labels()).toEqual(['kept']);
  });
});

describe('a statement that returns rows returns them', () => {
  const reads: [string, string][] = [
    ['WITH naming a column updated_at', 'WITH r AS (SELECT id, updated_at FROM st_row) SELECT id FROM r ORDER BY updated_at'],
    ['WITH naming a column deleted_at', "WITH r AS (SELECT id, 'x' AS deleted_at FROM st_row) SELECT id FROM r WHERE deleted_at = 'x'"],
    ['VALUES', 'VALUES (1)'],
    ['a leading comment', '/* c */ SELECT id FROM st_row'],
  ];
  it.each(reads)('%s, inside and outside a transaction', async (_name, text) => {
    await insert(1, 'a');
    expect((await Base.execute(text)).rows).toHaveLength(1);
    expect((await Base.transaction(() => Base.execute(text))).rows).toHaveLength(1);
  });

  it('a write reports the number of rows it changed', async () => {
    await insert(1, "SELECT 'RETURNING'");
    await insert(2, 'b');
    const write = "WITH w AS (SELECT 1) UPDATE st_row SET label = 'RETURNING' WHERE id > 0";
    expect(await Base.execute(write)).toMatchObject({ rows: [], rowCount: 2 });
    expect(await Base.transaction(() => Base.execute(write))).toMatchObject({ rows: [], rowCount: 2 });
  });
});
