/** SQLite has one connection: transactions take turns on it, and a statement returns the rows it reads. */
import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DBModel } from '../../src';

let Base: typeof DBModel;
beforeEach(async () => {
  Base = DBModel.createDBBase({ database: ':memory:', driver: 'sqlite', timeout: 0.2 } as never) as typeof DBModel;
  await Base.execute('CREATE TABLE sq_row (id INTEGER PRIMARY KEY, label TEXT, updated_at TEXT)');
});
afterEach(async () => { await (Base as unknown as { getHandler(): { close(): Promise<void> } }).getHandler().close(); });

const pause = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
const add = (id: number, label: string) => Base.execute('INSERT INTO sq_row (id, label) VALUES (?, ?)', [id, label]);
const labels = async () => (await Base.execute('SELECT label FROM sq_row ORDER BY id')).rows.map((r) => r.label);
const failingAfter = (work: () => Promise<unknown>) => Base.transaction(async () => { await work(); await pause(); throw new Error('undone'); });

// @verifies TX-12-01
describe('overlapping transactions', () => {
  it('run one after the other and all commit', async () => {
    const order: string[] = [];
    await Promise.all(['a', 'b', 'c'].map((name, i) => Base.transaction(async () => {
      order.push(name);
      await add(2 * i, `${name}1`);
      await pause();
      await add(2 * i + 1, `${name}2`);
      order.push(name);
    })));
    expect(order).toEqual(['a', 'a', 'b', 'b', 'c', 'c']);
    expect(await labels()).toEqual(['a1', 'a2', 'b1', 'b2', 'c1', 'c2']);
  });

  it('are undone alone', async () => {
    const [failed] = await Promise.allSettled([
      failingAfter(() => add(1, 'a')),
      Base.transaction(async () => { await add(2, 'b1'); await pause(); await add(3, 'b2'); }),
    ]);
    expect(failed).toMatchObject({ status: 'rejected', reason: { message: 'undone' } });
    expect(await labels()).toEqual(['b1', 'b2']);
  });

  it('do not take in a statement from outside, which then gives its turn back', async () => {
    const failed = failingAfter(() => add(1, 'a')).catch((e: Error) => e.message);
    await pause(1);
    await add(2, 'outside');
    expect(await failed).toBe('undone');
    await Base.transaction(() => add(3, 'after'));
    expect(await labels()).toEqual(['outside', 'after']);
  });

  it('wait no longer than the connection timeout', async () => {
    let end!: () => void;
    const long = Base.transaction(async () => { await add(1, 'long'); await new Promise<void>((resolve) => { end = resolve; }); });
    await pause(1);
    await expect(Base.transaction(() => add(2, 'late'))).rejects.toThrow(/timeout/);
    await expect(add(3, 'late')).rejects.toThrow(/timeout/);
    end();
    await long;
    await Base.transaction(() => add(4, 'next'));
    expect(await labels()).toEqual(['long', 'next']);
  });
});

// @verifies TX-12
it('a BEGIN that fails does not undo the transaction already open on the connection', async () => {
  const connection = await Base.acquireConnection();
  await connection.query('BEGIN');
  await connection.query("INSERT INTO sq_row (id, label) VALUES (1, 'kept')");
  await expect(Base.transaction(async () => undefined, { connection })).rejects.toThrow(/within a transaction/);
  await connection.query('COMMIT');
  connection.release();
  expect(await labels()).toEqual(['kept']);
});

// @verifies RAW-2-01, SQL-3
describe('inside and outside a transaction', () => {
  it.each([
    ['WITH r AS (SELECT id, updated_at FROM sq_row) SELECT id FROM r ORDER BY updated_at'],
    ["WITH r AS (SELECT id, 'x' AS deleted_at FROM sq_row) SELECT id FROM r WHERE deleted_at = 'x'"],
    ['VALUES (1)'],
    ['/* c */ SELECT id FROM sq_row'],
  ])('%s returns its row', async (text) => {
    await add(1, 'a');
    expect((await Base.execute(text)).rows).toHaveLength(1);
    expect((await Base.transaction(() => Base.execute(text))).rows).toHaveLength(1);
  });

  it('a write naming RETURNING in a literal runs as a write', async () => {
    await add(1, 'a');
    const write = "WITH w AS (SELECT 1) UPDATE sq_row SET label = 'RETURNING'";
    expect((await Base.execute(write)).rows).toEqual([]);
    expect((await Base.transaction(() => Base.execute(write))).rows).toEqual([]);
  });
});
