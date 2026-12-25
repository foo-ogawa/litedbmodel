/**
 * A request scope (`Middleware.run`, an HTTP request) holds one connection per database, from its first
 * statement to its end. A real DBHandler on fake pg pools that count `connect` / `query` / `release`. No live DB.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import * as http from 'node:http';
import { describe, it, expect } from 'vitest';
import { DBModel, Middleware } from '../../src';
import { DBHandler } from '../../src/DBHandler';
import { WriterStickyClock } from '../../src/WriterStickyClock';
import type { Logger } from '../../src/drivers/types';

const silentLogger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function connError(): Error {
  return Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' });
}

/** A pg `Pool` stand-in: `query` (a statement on a pooled connection of its own) and `connect` (a client). */
function fakePgPool(name: string) {
  const served: string[] = [];
  const released: boolean[] = [];
  const failures: Error[] = [];
  const failOn = new Map<string, Error>();
  let connects = 0;
  let queries = 0;
  let maxInFlight = 0;
  const textOf = (q: unknown) => (typeof q === 'string' ? q : (q as { text: string }).text);
  const pool = {
    async query(q: unknown) {
      queries++;
      served.push(`${name}(pool): ${textOf(q)}`);
      return { rows: [{ x: 1 }], rowCount: 1 };
    },
    async connect() {
      const id = ++connects;
      let inFlight = 0;
      return Object.assign(new EventEmitter(), {
        async query(q: unknown) {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            await sleep(2);
            served.push(`${name}#${id}: ${textOf(q)}`);
            const failure = failOn.get(textOf(q)) ?? failures.shift();
            failOn.delete(textOf(q));
            if (failure) throw failure;
            return { rows: [{ x: 1 }], rowCount: 1 };
          } finally {
            inFlight--;
          }
        },
        release(destroy?: unknown) {
          released.push(!!destroy);
        },
      });
    },
  };
  return {
    pool,
    served,
    released,
    connects: () => connects,
    queries: () => queries,
    maxInFlight: () => maxInFlight,
    failNext: (error: Error) => failures.push(error),
    failOn: (sql: string, error: Error) => failOn.set(sql, error),
  };
}

/** One database (a DB base) on a real DBHandler whose pg pools are fakes. */
function makeDb(opts: { split?: boolean; now?: () => number; sticky?: boolean } = {}) {
  const config = { host: 'scope.invalid', port: 5432, database: 'scope', user: 'u', password: 'p' };
  const handler = new DBHandler(config, {
    ...(opts.split ? { writerConfig: { ...config, host: 'scope-writer.invalid' } } : {}),
    logger: silentLogger,
  });
  const realPool = (handler.getDriver() as unknown as { pool: { end: () => Promise<void> } }).pool;
  const reader = fakePgPool('reader');
  const writer = opts.split ? fakePgPool('writer') : reader;
  Object.assign(handler.getDriver(), { pool: reader.pool, writerPool: opts.split ? writer.pool : null });
  const txStore = new AsyncLocalStorage<never>();
  class Db extends DBModel {
    protected static _writerSticky = new WriterStickyClock({ writerStickyDuration: 100, useWriterAfterTransaction: opts.sticky ?? true, ...(opts.now ? { now: opts.now } : {}) });
    protected static _getTransactionContext() { return txStore as never; }
    protected static getHandler(): DBHandler {
      const tx = (txStore as AsyncLocalStorage<{ connection: never }>).getStore();
      return tx ? handler.withConnection(tx.connection) : handler;
    }
  }
  return { Db, handler, reader, writer, realPool };
}

const READ = 'SELECT 1';
const WRITE = 'UPDATE t SET a = 1';

/** Run `fn` in the async context of the module load: outside any request scope. */
const outsideAnyScope: <R>(fn: () => R) => R = AsyncLocalStorage.snapshot();

describe('a request holds one connection per database', () => {
  it('three statements take one connection, given back after the request settles', async () => {
    const { Db, reader } = makeDb();
    await Middleware.run(async () => {
      await Db.execute(READ);
      await Db.execute(READ);
      await Db.execute(READ);
      expect(reader.connects()).toBe(1);
      expect(reader.released).toEqual([]);
    });
    expect(reader.connects()).toBe(1);
    expect(reader.queries()).toBe(0);
    expect(reader.released).toEqual([false]);
  });

  it('a database the request does not use takes no connection', async () => {
    const used = makeDb();
    const unused = makeDb({ split: true });
    await Middleware.run(async () => {
      await used.Db.execute(READ);
      await used.Db.execute(READ);
    });
    expect(used.reader.connects()).toBe(1);
    expect(unused.reader.connects() + unused.reader.queries()).toBe(0);
    expect(unused.writer.connects() + unused.writer.queries()).toBe(0);
  });

  it('after the writer is used, reads go to the same writer connection, also after writerStickyDuration', async () => {
    let clock = 0;
    const { Db, reader, writer } = makeDb({ split: true, now: () => clock });
    await Middleware.run(async () => {
      await Db.execute(READ);
      await Db.transaction(async () => {
        await Db.execute(WRITE);
      });
      await Db.execute(READ);
      clock += 1000; // well past writerStickyDuration
      await Db.execute(READ);
    });
    expect(reader.served).toEqual([`reader#1: ${READ}`]);
    expect(writer.served).toEqual(['writer#1: BEGIN', `writer#1: ${WRITE}`, 'writer#1: COMMIT', `writer#1: ${READ}`, `writer#1: ${READ}`]);
    expect(reader.connects()).toBe(1);
    expect(writer.connects()).toBe(1);
    expect(reader.released).toEqual([false]);
    expect(writer.released).toEqual([false]);
  });

  it('statements issued together run one at a time on the connection', async () => {
    const { Db, reader } = makeDb();
    await Middleware.run(async () => {
      await Promise.all([1, 2, 3].map(() => Db.execute(READ)));
      await Db.transaction(async () => {
        const conn = Db.getCurrentConnection()!;
        await Promise.all([conn.query(WRITE), conn.query(WRITE), conn.query(WRITE)]);
      });
    });
    expect(reader.connects()).toBe(1);
    expect(reader.maxInFlight()).toBe(1);
    expect(reader.served).toHaveLength(8);
  });

  it('a statement outside the transaction waits until the transaction ends', async () => {
    const { Db, reader } = makeDb();
    await Middleware.run(async () => {
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      const tx = Db.transaction(async () => {
        await Db.execute(WRITE);
        await gate;
      });
      while (!reader.served.includes(`reader#1: ${WRITE}`)) await sleep(1);
      const read = Db.execute(READ);
      await sleep(10);
      expect(reader.served).not.toContain(`reader#1: ${READ}`);
      open();
      await Promise.all([tx, read]);
    });
    expect(reader.served).toEqual(['reader#1: BEGIN', `reader#1: ${WRITE}`, 'reader#1: COMMIT', `reader#1: ${READ}`]);
    expect(reader.connects()).toBe(1);
  });

  it('the done form outside an HTTP request takes a connection per statement, as outside any request', async () => {
    const { Db, reader } = makeDb();
    let work!: Promise<void>;
    Middleware.run(() => {
      work = (async () => {
        await null;
        await Db.execute(READ);
        await Db.execute(READ);
        await Db.execute(READ);
      })();
    });
    await work;
    expect(reader.queries()).toBe(3);
    expect(reader.connects()).toBe(0);
  });

  it('outside any request scope each statement takes its own connection', async () => {
    const { Db, reader } = makeDb();
    await outsideAnyScope(async () => {
      await Db.execute(READ);
      await Db.execute(READ);
      await Db.execute(READ);
    });
    expect(reader.queries()).toBe(3);
    expect(reader.connects()).toBe(0);
  });

  it('the done form on a Node HTTP server holds one connection until the response closes', async () => {
    const { Db, reader } = makeDb();
    const releasedAtResponse: boolean[][] = [];
    const server = http.createServer((_req, res) => {
      Middleware.run(() => {
        void (async () => {
          await Promise.all([1, 2, 3].map(() => Db.execute(READ)));
          releasedAtResponse.push([...reader.released]);
          res.end('ok');
        })();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as { port: number };
      const closed = new Promise<void>((resolve) => server.once('request', (_req, res) => res.once('close', () => setImmediate(resolve))));
      expect(await fetch(`http://127.0.0.1:${port}/`, { headers: { connection: 'close' } }).then((r) => r.text())).toBe('ok');
      await closed;
      expect(releasedAtResponse).toEqual([[]]);
      expect(reader.connects()).toBe(1);
      expect(reader.released).toEqual([false]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('acquireConnection() returns the request\'s connection: release() does not give it back, a transaction given it runs on it', async () => {
    const { Db, reader } = makeDb();
    await Middleware.run(async () => {
      const conn = await Db.acquireConnection();
      await conn.query(READ);
      // not held: the request's other statements run on it before release()
      await Db.execute(READ);
      await Db.transaction(async () => {
        await Db.getCurrentConnection()!.query(WRITE);
      }, { connection: conn });
      conn.release();
      expect(reader.released).toEqual([]);
    });
    expect(reader.connects()).toBe(1);
    expect(reader.released).toEqual([false]);
    expect(reader.served).toEqual([`reader#1: ${READ}`, `reader#1: ${READ}`, 'reader#1: BEGIN', `reader#1: ${WRITE}`, 'reader#1: COMMIT']);
  }, 2000);

  it('after a connection error the next statement takes a new connection', async () => {
    const { Db, reader } = makeDb();
    await Middleware.run(async () => {
      reader.failNext(connError());
      await expect(Db.execute(WRITE)).rejects.toThrow('Connection terminated unexpectedly');
      await Db.execute(WRITE);
      await Db.execute(WRITE);
    });
    expect(reader.connects()).toBe(2);
    expect(reader.released).toEqual([true, false]);
    expect(reader.served).toEqual([`reader#1: ${WRITE}`, `reader#2: ${WRITE}`, `reader#2: ${WRITE}`]);
  });

  it('a failed statement whose ROLLBACK went through keeps the request\'s connection', async () => {
    const { Db, reader } = makeDb();
    await Middleware.run(async () => {
      await expect(Db.transaction(async () => { throw Object.assign(new Error('unique violation'), { code: '23505' }); })).rejects.toThrow('unique violation');
      await Db.execute(READ);
    });
    expect(reader.connects()).toBe(1);
    expect(reader.released).toEqual([false]);
  });

  it('a statement still running after the end of a request that used the writer takes its own connection of the writer', async () => {
    // writer-sticky off: the request's use of the writer alone sends the late read there
    const { Db, reader, writer } = makeDb({ split: true, sticky: false });
    let late!: Promise<unknown>;
    await Middleware.run(async () => {
      await Db.transaction(async () => {
        await Db.execute(WRITE);
      });
      late = sleep(20).then(() => Db.execute(READ));
    });
    await late;
    expect(writer.released).toEqual([false]);
    expect(writer.served.at(-1)).toBe(`writer(pool): ${READ}`);
    expect(reader.connects() + reader.queries()).toBe(0);
  });

  it('a Middleware.run inside a request uses the request\'s connection and does not give it back at its own end', async () => {
    const { Db, reader } = makeDb();
    await Middleware.run(async () => {
      await Db.execute(READ);
      await Middleware.run(async () => {
        await Db.execute(READ);
      });
      expect(reader.released).toEqual([]);
      await Db.execute(READ);
    });
    expect(reader.connects()).toBe(1);
    expect(reader.released).toEqual([false]);
    expect(reader.served).toEqual([`reader#1: ${READ}`, `reader#1: ${READ}`, `reader#1: ${READ}`]);
  });

  it('a Middleware.run inside a transaction runs a statement on the connection the transaction holds', async () => {
    const { Db, handler, reader } = makeDb();
    await Middleware.run(async () => {
      await Db.transaction(async () => {
        // a statement through the driver (not the transaction's connection), inside a new Middleware.run
        await Middleware.run(() => handler.execute(READ));
      });
    });
    expect(reader.connects()).toBe(1);
    expect(reader.served).toEqual(['reader#1: BEGIN', `reader#1: ${READ}`, 'reader#1: COMMIT']);
  }, 2000);

  it('on MySQL, taking the request\'s connection waits at most the configured timeout', async () => {
    const config = { host: 'scope-mysql.invalid', port: 3306, database: 'scope', user: 'u', password: 'p', driver: 'mysql' as const, timeout: 0.2 };
    const handler = new DBHandler(config, { logger: silentLogger });
    // a pool with no free connection: getConnection never settles
    Object.assign(handler.getDriver(), { pool: { getConnection: () => new Promise(() => undefined), query: () => new Promise(() => undefined) }, writerPool: null });
    class MyDb extends DBModel {
      protected static getHandler(): DBHandler { return handler; }
    }
    await Middleware.run(async () => {
      await expect(MyDb.execute(READ)).rejects.toThrow('timeout exceeded when trying to get a connection (200 ms)');
    });
  }, 2000);

  it('closing the pools inside the request gives the request\'s connection back first and does not wait for the request', async () => {
    const { Db, handler, reader, realPool } = makeDb();
    let releasedAtEnd: boolean[] | undefined;
    realPool.end = async () => { releasedAtEnd = [...reader.released]; };
    await Middleware.run(async () => {
      await Db.execute(READ);
      expect(reader.released).toEqual([]);
      await handler.close();
      expect(releasedAtEnd).toEqual([false]);
      // a statement after the close takes its own connection
      await Db.execute(READ);
    });
    expect(reader.queries()).toBe(1);
  }, 2000);
});

describe('a transaction given the request\'s connection from acquireConnection()', () => {
  /** Run `body` as a transaction given the acquired connection, then one more statement; report what the pool saw. */
  async function given(setup: (reader: ReturnType<typeof fakePgPool>) => void, body: (db: typeof DBModel) => Promise<unknown>) {
    const { Db, reader } = makeDb();
    let failure: unknown;
    let releasedAfterTx: boolean[] = [];
    await Middleware.run(async () => {
      const conn = await Db.acquireConnection();
      setup(reader);
      await Db.transaction(() => body(Db), { connection: conn }).catch((e: unknown) => { failure = e; });
      releasedAfterTx = [...reader.released];
      await Db.execute(READ);
    });
    return { failure, releasedAfterTx, connects: reader.connects() };
  }

  it('a failed BEGIN drops the request\'s connection; the next statement takes a new one', async () => {
    const r = await given((reader) => reader.failOn('BEGIN', new Error('begin failed')), async () => undefined);
    expect((r.failure as Error).message).toBe('begin failed');
    expect(r.releasedAfterTx).toEqual([true]);
    expect(r.connects).toBe(2);
  });

  it('a failed ROLLBACK drops the request\'s connection; the next statement takes a new one', async () => {
    const r = await given((reader) => reader.failOn('ROLLBACK', new Error('rollback failed')), async () => { throw new Error('body failed'); });
    expect((r.failure as Error).message).toBe('body failed');
    expect(r.releasedAfterTx).toEqual([true]);
    expect(r.connects).toBe(2);
  });

  it('a query left unfinished (TransactionClosedError) drops the request\'s connection; the next statement takes a new one', async () => {
    const r = await given(() => undefined, async (db) => {
      void db.getCurrentConnection()!.query(READ).catch(() => undefined);
    });
    expect((r.failure as Error).name).toBe('TransactionClosedError');
    expect(r.releasedAfterTx).toEqual([true]);
    expect(r.connects).toBe(2);
  });

  it('a connection error drops the request\'s connection (not retried); the next statement takes a new one', async () => {
    const r = await given((reader) => reader.failOn(READ, connError()), async (db) => db.getCurrentConnection()!.query(READ));
    expect((r.failure as Error).message).toBe('Connection terminated unexpectedly');
    expect(r.releasedAfterTx).toEqual([true]);
    expect(r.connects).toBe(2);
  });

  it('a failed statement whose ROLLBACK went through keeps the request\'s connection', async () => {
    const r = await given(() => undefined, async () => { throw Object.assign(new Error('unique violation'), { code: '23505' }); });
    expect((r.failure as Error).message).toBe('unique violation');
    expect(r.releasedAfterTx).toEqual([]);
    expect(r.connects).toBe(1);
  });
});
