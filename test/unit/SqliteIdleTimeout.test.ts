/**
 * The one connection of a SQLite file is closed once no request and no transaction has used it for a written
 * `idleTimeoutMillis`. A temporary table marks the connection: it is gone with it. The clock is a fake one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DBModel, closeAllPools } from '../../src';
import { request } from '../helpers/requests';

const IDLE = 1000;
let dir: string;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  dir = mkdtempSync(join(tmpdir(), 'litedbmodel-idle-'));
});

afterEach(async () => {
  await closeAllPools();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const set = (database: string, idleTimeoutMillis?: number): void => DBModel.setConfig({ driver: 'sqlite', database, ...(idleTimeoutMillis === undefined ? {} : { idleTimeoutMillis }) });
const mark = async (): Promise<void> => { await DBModel.execute('CREATE TEMP TABLE mark (x)'); };
const marked = async (): Promise<boolean> => (await DBModel.execute("SELECT name FROM temp.sqlite_master WHERE name = 'mark'")).rows.length === 1;

// @verifies FR-041-07
describe('TypeScript sqlite: idleTimeoutMillis', () => {
  it('TypeScript sqlite: the connection of a file unused for the idle time is closed, and the next request opens it again', async () => {
    set(join(dir, 'db'), IDLE);
    await request(async () => { await DBModel.execute('CREATE TABLE t (id INTEGER)'); await mark(); });
    vi.advanceTimersByTime(IDLE - 1);
    expect(await request(marked)).toBe(true);
    vi.advanceTimersByTime(IDLE - 1); // the time counts from the last use
    expect(await request(marked)).toBe(true);
    vi.advanceTimersByTime(IDLE);
    expect(await request(marked)).toBe(false);
    expect((await request(() => DBModel.execute('SELECT id FROM t'))).rows).toEqual([]);
  });

  it('TypeScript sqlite: without a written idle time, or with 0, no timer is set', async () => {
    for (const idle of [undefined, 0]) {
      set(join(dir, `db${idle}`), idle);
      await request(mark);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(3_600_000);
      expect(await request(marked)).toBe(true);
    }
  });

  it('TypeScript sqlite: a database in memory is not closed', async () => {
    set(':memory:', IDLE);
    await request(mark);
    vi.advanceTimersByTime(10 * IDLE);
    expect(await request(marked)).toBe(true);
  });

  it('TypeScript sqlite: the connection of a request that runs is not closed', async () => {
    set(join(dir, 'db'), IDLE);
    await request(async () => {
      await mark();
      vi.advanceTimersByTime(10 * IDLE);
      expect(await marked()).toBe(true);
    });
    vi.advanceTimersByTime(IDLE);
    expect(await request(marked)).toBe(false);
  });

  it('TypeScript sqlite: the connection of a transaction is not closed, also one that outlives its request', async () => {
    set(join(dir, 'db'), IDLE);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let done!: Promise<boolean>;
    await request(async () => {
      done = DBModel.transaction(async () => { await mark(); await gate; return marked(); });
    });
    vi.advanceTimersByTime(10 * IDLE);
    release();
    expect(await done).toBe(true);
    vi.advanceTimersByTime(IDLE);
    expect(await request(marked)).toBe(false);
  });

  it('TypeScript sqlite: the connection of a transaction begun by hand is not closed', async () => {
    set(join(dir, 'db'), IDLE);
    await request(async () => { await DBModel.execute('BEGIN'); await mark(); });
    vi.advanceTimersByTime(10 * IDLE);
    expect(await request(marked)).toBe(true);
    await request(() => DBModel.execute('COMMIT'));
  });
});

// @verifies FR-041-07
describe('TypeScript sqlite: a long idle time', () => {
  it('TypeScript sqlite: an idle time past what a timer holds does not close the connection at once', async () => {
    set(join(dir, 'db'), 3_000_000_000);
    await request(mark);
    vi.advanceTimersByTime(IDLE);
    expect(await request(marked)).toBe(true);
  });
});
