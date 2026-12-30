/**
 * A request (`Middleware.run` with a Promise) holds one connection per pool, from its first statement
 * to its end — on the SCP route (`PooledAsyncContext`) and on the v1 drivers' route (`scopedQuery` /
 * `scopedConnection`). No live DB: fake pools that count acquire / release.
 */
import 'reflect-metadata';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as http from 'node:http';
import { describe, it, expect } from 'vitest';
import { DBModel, Middleware, model, column, SqlOutsideScopeError, TransactionClosedError } from '../../src';
import { PooledAsyncContext, buildRoutingConfig, type AsyncConnection, type AsyncConnectionPool } from '../../src/scp';
import { readerWriterPair } from '../../src/scp/connection-routing';
import { defaultRegistry } from '../helpers/registry';
import { executeAsync } from '../../src/scp/exec-context';
import { scopedQuery, scopedConnection, type ScopedPools } from '../../src/drivers/scoped';
import { currentConnectionTable, requestConnectionTable } from '../../src/RequestScope';
import { MysqlDriver } from '../../src/drivers/mysql';
import { outsideAnyScope, request } from '../helpers/requests';
import type { DBConnection } from '../../src/drivers/types';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const silentLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function connError(): Error {
  return Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' });
}

/** A pool whose connections record what they run, and how many statements ran on each at once. */
function countingPool(name: string) {
  const served: string[] = [];
  const released: boolean[] = [];
  const failures: Error[] = [];
  let acquired = 0;
  let maxInFlight = 0;
  const pool: AsyncConnectionPool = {
    async acquire() {
      const id = ++acquired;
      let inFlight = 0;
      const hit = async (sql: string) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await sleep(2);
          served.push(`${name}#${id}: ${sql}`);
          const failure = failures.shift();
          if (failure) throw failure;
        } finally {
          inFlight--;
        }
      };
      const conn: AsyncConnection = {
        async execute(sql) { await hit(sql); return [{ id: 1, balance: 0 }]; },
        async run(sql) { await hit(sql); return { changes: 1, lastInsertRowid: 0 }; },
      };
      return conn;
    },
    async release(_conn, destroy) {
      released.push(destroy === true);
    },
  };
  return {
    pool,
    served,
    released,
    acquired: () => acquired,
    maxInFlight: () => maxInFlight,
    failNext: (error: Error) => failures.push(error),
  };
}

/** One database on the SCP route: its own runtime and transaction context, like `createDBBase`. */
function makeDb(opts: { split?: boolean; pool?: AsyncConnectionPool } = {}) {
  const reader = countingPool('reader');
  const writer = opts.split ? countingPool('writer') : reader;
  const registry = defaultRegistry(opts.pool ? readerWriterPair(opts.pool, opts.pool) : readerWriterPair(reader.pool, writer.pool));
  const ctx = new PooledAsyncContext({ registry });
  const txStore = new AsyncLocalStorage<never>();
  class Base extends DBModel {
    protected static _getTransactionContext() { return txStore as never; }
    protected static _getScpRuntime() { return { ctx, dialect: 'postgres', close: async () => {} } as never; }
    protected static getHandler(): never { throw new Error('the v1 handler must not be used on the SCP route'); }
  }
  @model('accounts')
  class AccountModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() balance?: bigint;
  }
  return { Account: AccountModel.asModel(), reader, writer };
}

const SELECT = 'SELECT * FROM accounts WHERE id = $1::bigint';
const UPDATE = 'UPDATE accounts SET balance = 1';

// @verifies REQ-1-01, REQ-2-01, REQ-3
describe('a request holds one connection per pool (SCP route)', () => {
  // #region spec-REQ-2
  it('[REQ-2] (a) three statements take one connection, given back after the request settles', async () => {
    const { Account, reader } = makeDb();
    await request(async () => {
      await Account.find([[Account.id, 1]]);
      await Account.find([[Account.id, 1]]);
      await Account.find([[Account.id, 1]]);
      expect(reader.acquired()).toBe(1);
      expect(reader.released).toEqual([]);
    });
    expect(reader.acquired()).toBe(1);
    expect(reader.released).toEqual([false]);
  });
  // #endregion

  it('(a) a rejected request gives its connection back and rejects with the same error', async () => {
    const { Account, reader } = makeDb();
    const failure = new Error('handler failed');
    await expect(request(async () => {
      await Account.find([[Account.id, 1]]);
      throw failure;
    })).rejects.toBe(failure);
    expect(reader.released).toEqual([false]);
  });

  it('[REQ-2] (b) the pool of a database the request does not use is never taken from', async () => {
    const used = makeDb();
    const unused = makeDb({ split: true });
    await request(async () => {
      await used.Account.find([[used.Account.id, 1]]);
      await used.Account.find([[used.Account.id, 1]]);
    });
    expect(used.reader.acquired()).toBe(1);
    expect(unused.reader.acquired()).toBe(0);
    expect(unused.writer.acquired()).toBe(0);
  });

  // #region spec-REQ-3
  it('[REQ-3] (c) after the writer is used, reads go to the same writer connection to the end of the request', async () => {
    const { Account, reader, writer } = makeDb({ split: true });
    await request(async () => {
      await Account.find([[Account.id, 1]]);
      await Account.transaction(async () => {
        await Account.execute(UPDATE);
      });
      await Account.find([[Account.id, 1]]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      await Account.find([[Account.id, 1]]);
    });
    expect(reader.served).toEqual([`reader#1: ${SELECT}`]);
    expect(writer.served).toEqual([
      'writer#1: BEGIN',
      `writer#1: ${UPDATE}`,
      'writer#1: COMMIT',
      `writer#1: ${SELECT}`,
      `writer#1: ${SELECT}`,
    ]);
    expect(reader.acquired()).toBe(1);
    expect(writer.acquired()).toBe(1);
    expect(reader.released).toEqual([false]);
    expect(writer.released).toEqual([false]);
  });
  // #endregion

  // @verifies TX-9-1
  it('[TX-9-1] a read after a raw write outside a transaction goes to the writer', async () => {
    const { Account, reader, writer } = makeDb({ split: true });
    await request(async () => {
      await Account.find([[Account.id, 1]]);
      await Account.execute(UPDATE);
      await Account.find([[Account.id, 1]]);
    });
    expect(reader.served).toEqual([`reader#1: ${SELECT}`]);
    expect(writer.served).toEqual([`writer#1: ${UPDATE}`, `writer#1: ${SELECT}`]);
  });

  it('[REQ-2] (d) statements issued together run one at a time on the connection', async () => {
    const { Account, reader } = makeDb();
    await request(async () => {
      await Promise.all([1, 2, 3].map(() => Account.find([[Account.id, 1]])));
      await Account.transaction(async () => {
        await Promise.all([Account.execute(UPDATE), Account.execute(UPDATE), Account.execute(UPDATE)]);
      });
    });
    expect(reader.acquired()).toBe(1);
    expect(reader.maxInFlight()).toBe(1);
    expect(reader.served).toHaveLength(8);
  });

  it('(d) a statement outside the transaction waits until the transaction ends', async () => {
    const { Account, reader } = makeDb();
    await request(async () => {
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      const tx = Account.transaction(async () => {
        await Account.execute(UPDATE);
        await gate;
      });
      while (!reader.served.includes(`reader#1: ${UPDATE}`)) await sleep(1);
      const read = Account.find([[Account.id, 1]]);
      await sleep(10);
      expect(reader.served).not.toContain(`reader#1: ${SELECT}`);
      open();
      await Promise.all([tx, read]);
    });
    expect(reader.served).toEqual(['reader#1: BEGIN', `reader#1: ${UPDATE}`, 'reader#1: COMMIT', `reader#1: ${SELECT}`]);
    expect(reader.acquired()).toBe(1);
  });

  it('[REQ-1] (e) SQL in a request whose end is not known (done form, outside HTTP) is an SqlOutsideScopeError', async () => {
    const { Account, reader } = makeDb();
    let work!: Promise<unknown>;
    request(() => {
      work = (async () => {
        await null;
        return Account.find([[Account.id, 1]]);
      })();
    });
    await expect(work).rejects.toBeInstanceOf(SqlOutsideScopeError);
    await expect(work).rejects.toThrow('await Middleware.run(async () =>');
    expect(reader.acquired()).toBe(0);
  });

  it('(e) the done form on a Node HTTP server holds one connection until the response closes', async () => {
    const { Account, reader } = makeDb();
    const releasedAtResponse: boolean[][] = [];
    const server = http.createServer((_req, res) => {
      Middleware.run(() => {
        void (async () => {
          await Promise.all([1, 2, 3].map(() => Account.find([[Account.id, 1]])));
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
      expect(reader.acquired()).toBe(1);
      expect(reader.released).toEqual([false]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // #region spec-REQ-1
  it('[REQ-1] (e) a read outside any request scope is an SqlOutsideScopeError that names the line to add', async () => {
    const { Account, reader } = makeDb();
    const read = outsideAnyScope(() => Account.find([[Account.id, 1]]));
    await expect(read).rejects.toBeInstanceOf(SqlOutsideScopeError);
    await expect(read).rejects.toThrow("fastify.addHook('onRequest', (req, reply, done) => Middleware.run(done))");
    expect(reader.acquired()).toBe(0);
  });
  // #endregion

  it('[REQ-1] (e) a transaction outside any request scope is a request scope of its own', async () => {
    const { Account, reader } = makeDb();
    await outsideAnyScope(() => Account.transaction(async () => {
      await Account.execute(UPDATE);
      await Account.find([[Account.id, 1]]);
    }));
    expect(reader.acquired()).toBe(1);
    expect(reader.released).toEqual([false]);
  });

  it('(f) acquireConnection() returns the request\'s connection; release() does not give it back', async () => {
    const { Account, reader } = makeDb();
    await request(async () => {
      const conn = await Account.acquireConnection();
      await conn.query('SELECT 1');
      // the acquired connection is not held: the request's other statements run on it before release()
      await Account.find([[Account.id, 1]]);
      await Account.transaction(async () => {
        await Account.execute(UPDATE);
      }, { connection: conn });
      conn.release();
      expect(reader.released).toEqual([]);
    });
    expect(reader.acquired()).toBe(1);
    expect(reader.released).toEqual([false]);
    expect(reader.served).toEqual([
      'reader#1: SELECT 1',
      `reader#1: ${SELECT}`,
      'reader#1: BEGIN',
      `reader#1: ${UPDATE}`,
      'reader#1: COMMIT',
    ]);
  }, 1000);

  it('(g) after a connection error the next statement takes a new connection', async () => {
    const { Account, reader } = makeDb();
    await request(async () => {
      reader.failNext(connError());
      // calls a function, so it is sent once
      await expect(Account.execute('SELECT COUNT(*) FROM account')).rejects.toThrow('Connection terminated unexpectedly');
      await Account.find([[Account.id, 1]]);
      await Account.find([[Account.id, 1]]);
    });
    expect(reader.acquired()).toBe(2);
    expect(reader.released).toEqual([true, false]);
    expect(reader.served).toEqual(['reader#1: SELECT COUNT(*) FROM account', `reader#2: ${SELECT}`, `reader#2: ${SELECT}`]);
  });

  it('closing the pools inside the request gives the request\'s connection back first and does not wait for the request', async () => {
    const fake = countingPool('reader');
    // like pg / mysql2 `end()`: settles once every connection lent out of the pool is back
    const end = async () => {
      while (fake.acquired() > fake.released.length) await sleep(1);
    };
    const { routing, close } = buildRoutingConfig([{ poolFactory: () => ({ pool: fake.pool, close: end }) }]);
    const ctx = new PooledAsyncContext(routing);
    await request(async () => {
      await executeAsync(ctx, 'SELECT 1', [], { write: false });
      expect(fake.released).toEqual([]);
      await close();
      expect(fake.released).toEqual([false]);
      // a statement after the close takes its own connection
      await executeAsync(ctx, 'SELECT 2', [], { write: false });
      expect(fake.released).toEqual([false, false]);
    });
    expect(fake.acquired()).toBe(2);
  }, 1000);
});

/** A v1 driver's reader / writer pools of fake `DBConnection`s, as the pg / mysql drivers pass them. */
function v1Pools(split: boolean) {
  const served: string[] = [];
  const failures: Error[] = [];
  const counts = new Map<string, { acquired: number; released: boolean[] }>();
  const reader = { name: 'reader' };
  const writer = split ? { name: 'writer' } : reader;
  for (const p of [reader, writer]) counts.set(p.name, { acquired: 0, released: [] });
  const pools: ScopedPools<{ name: string }> = {
    reader: () => reader,
    writer: () => writer,
    source: (pool, checkAttempts) => ({
      async open(): Promise<DBConnection> {
        const count = counts.get(pool.name)!;
        const id = ++count.acquired;
        return {
          async query(sql) {
            served.push(`${pool.name}#${id}${checkAttempts !== undefined ? ' (checked)' : ''}: ${sql}`);
            await sleep(2);
            const failure = failures.shift();
            if (failure) throw failure;
            return { rows: [], rowCount: 0 };
          },
          release() {},
        };
      },
      close: (_conn, destroy) => { counts.get(pool.name)!.released.push(destroy); },
    }),
  };
  return { pools, served, counts, failNext: (e: Error) => failures.push(e) };
}

// @verifies REQ-2-01, REQ-3, TX-8
describe('a request holds one connection per pool (v1 driver route)', () => {
  const driver = {};

  it('(a)(c) reads share the reader connection until the writer is used, then the writer connection', async () => {
    const { pools, served, counts } = v1Pools(true);
    await request(async () => {
      const table = currentConnectionTable()!;
      await scopedQuery(table, driver, pools, false, 'SELECT a', [], true, silentLogger);
      await scopedQuery(table, driver, pools, false, 'SELECT b', [], true, silentLogger);
      const tx = await scopedConnection(table, driver, pools);
      await tx.query('BEGIN');
      await tx.query('UPDATE t');
      await tx.query('COMMIT');
      tx.release();
      await scopedQuery(table, driver, pools, false, 'SELECT c', [], true, silentLogger);
    });
    expect(served).toEqual(['reader#1: SELECT a', 'reader#1: SELECT b', 'writer#1: BEGIN', 'writer#1: UPDATE t', 'writer#1: COMMIT', 'writer#1: SELECT c']);
    expect(counts.get('reader')).toEqual({ acquired: 1, released: [false] });
    expect(counts.get('writer')).toEqual({ acquired: 1, released: [false] });
  });

  it('(g) a resendable statement is re-sent once on a checked new connection after a connection error', async () => {
    const { pools, served, counts, failNext } = v1Pools(false);
    await request(async () => {
      const table = currentConnectionTable()!;
      failNext(connError());
      await scopedQuery(table, driver, pools, false, 'SELECT a', [], true, silentLogger);
      await scopedQuery(table, driver, pools, false, 'SELECT b', [], true, silentLogger);
    });
    expect(served).toEqual(['reader#1: SELECT a', 'reader#2 (checked): SELECT a', 'reader#2 (checked): SELECT b']);
    expect(counts.get('reader')).toEqual({ acquired: 2, released: [true, false] });
  });
});

// @verifies TX-8, TX-11
describe('a read whose connection cannot be taken is re-sent once, on a checked connection', () => {
  const refused = (): Error => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });

  it('v1 driver route', async () => {
    const { pools, served } = v1Pools(false);
    const source = pools.source;
    let refusals = 1;
    pools.source = (pool, checkAttempts) => {
      const real = source(pool, checkAttempts);
      return { ...real, open: () => (refusals-- > 0 ? Promise.reject(refused()) : real.open()) };
    };
    await request(() => scopedQuery(requestConnectionTable(), {}, pools, false, 'SELECT a', [], true, silentLogger));
    expect(served).toEqual(['reader#1 (checked): SELECT a']);
  });

  it('SCP route', async () => {
    const reader = countingPool('reader');
    let refusals = 1;
    const { Account } = makeDb({
      pool: { acquire: () => (refusals-- > 0 ? Promise.reject(refused()) : reader.pool.acquire()), release: reader.pool.release },
    });
    await request(() => Account.find([[Account.id, 1]]));
    expect(reader.served).toEqual(['reader#1: SELECT 1', `reader#1: ${SELECT}`]);
  });
});

// @verifies CONF-8
describe('the request\'s connection of a mysql2 pool (v1 driver route)', () => {
  it('a statement whose connection never arrives fails after config.timeout', async () => {
    // config.timeout is in seconds: 0.05 ⇒ 50 ms
    const driver = new MysqlDriver({ config: { host: 'scope-timeout-mysql-host', port: 3306, database: 'scope_timeout_db', user: 'test', password: 'test', timeout: 0.05 }, logger: silentLogger });
    (driver as unknown as { pool: unknown }).pool = { getConnection: () => new Promise<never>(() => {}), end: async () => {} };
    await expect(driver.execute('SELECT 1')).rejects.toThrow(new Error('timeout exceeded when trying to get a connection (50 ms)'));
  });
});

/** A model on the v1 driver route whose handler takes the request's connections through `scopedConnection` / `scopedQuery`. */
function v1Db() {
  const { pools, served, counts, failNext } = v1Pools(false);
  const driver = {};
  class V1Model extends DBModel {
    protected static getHandler(): never {
      return {
        getConnection: (checkAttempts?: number) => scopedConnection(requestConnectionTable(), driver, pools, checkAttempts),
        executeWrite: (sql: string, params: unknown[] = []) => scopedQuery(requestConnectionTable(), driver, pools, true, sql, params, false, silentLogger),
      } as never;
    }
  }
  const reader = counts.get('reader')!;
  return { Model: V1Model as unknown as typeof DBModel, served, released: reader.released, acquired: () => reader.acquired, failNext };
}

/** A model on the SCP route ({@link makeDb}), seen through the same accessors as {@link v1Db}. */
function scpDb() {
  const { Account, reader } = makeDb();
  return { Model: Account as unknown as typeof DBModel, served: reader.served, released: reader.released, acquired: reader.acquired, failNext: reader.failNext };
}

// @verifies TX-4-01, TX-7, TX-15
describe.each([
  { route: 'v1 driver route', make: v1Db },
  { route: 'SCP route', make: scpDb },
])('a transaction given acquireConnection() inside a request ($route)', ({ make }) => {
  /** Run `body` in a transaction given the request's acquired connection, then one statement after it. */
  async function run(db: ReturnType<typeof make>, body: (q: (sql: string) => Promise<unknown>) => Promise<unknown>): Promise<unknown> {
    let outcome: unknown;
    await request(async () => {
      const conn = await db.Model.acquireConnection();
      const q = (sql: string) => db.Model.getCurrentConnection()!.query(sql);
      outcome = await db.Model.transaction(() => body(q), { connection: conn, retryOnError: false }).catch((error: unknown) => error);
      await conn.query('SELECT next');
    });
    return outcome;
  }

  it('[TX-4] drops the request\'s connection after a failed BEGIN; the next statement takes a new one', async () => {
    const db = make();
    const failure = new Error('begin failed');
    db.failNext(failure);
    expect(await run(db, async () => undefined)).toBe(failure);
    expect(db.served).toEqual(['reader#1: BEGIN', 'reader#2: SELECT next']);
    expect(db.released).toEqual([true, false]);
    expect(db.acquired()).toBe(2);
  });

  it('drops the request\'s connection after a failed ROLLBACK', async () => {
    const db = make();
    const failure = new Error('statement failed');
    expect(await run(db, async (q) => {
      db.failNext(failure);
      db.failNext(new Error('rollback failed'));
      await q('UPDATE t');
    })).toBe(failure);
    expect(db.served).toEqual(['reader#1: BEGIN', 'reader#1: UPDATE t', 'reader#1: ROLLBACK', 'reader#2: SELECT next']);
    expect(db.released).toEqual([true, false]);
  });

  it('drops the request\'s connection after a TransactionClosedError', async () => {
    const db = make();
    const outcome = await run(db, async (q) => {
      void q('UPDATE t').catch(() => undefined);
    });
    expect(outcome).toBeInstanceOf(TransactionClosedError);
    expect(db.served).toEqual(['reader#1: BEGIN', 'reader#1: UPDATE t', 'reader#1: ROLLBACK', 'reader#2: SELECT next']);
    expect(db.released).toEqual([true, false]);
  });

  it('drops the request\'s connection after a connection error', async () => {
    const db = make();
    const outcome = await run(db, async (q) => {
      db.failNext(connError());
      await q('UPDATE t');
    });
    expect((outcome as Error).message).toBe('Connection terminated unexpectedly');
    expect(db.served).toEqual(['reader#1: BEGIN', 'reader#1: UPDATE t', 'reader#1: ROLLBACK', 'reader#2: SELECT next']);
    expect(db.released).toEqual([true, false]);
  });

  it('keeps the request\'s connection after a failed statement and a clean ROLLBACK', async () => {
    const db = make();
    const failure = new Error('statement failed');
    expect(await run(db, async (q) => {
      db.failNext(failure);
      await q('UPDATE t');
    })).toBe(failure);
    expect(db.served).toEqual(['reader#1: BEGIN', 'reader#1: UPDATE t', 'reader#1: ROLLBACK', 'reader#1: SELECT next']);
    expect(db.released).toEqual([false]);
    expect(db.acquired()).toBe(1);
  });
});

/** A pool of at most `max` connections, each answering its own `pid`; a wait for a free one fails after `waitMillis`, as pg-pool's. */
function cappedPool(max: number, waitMillis: number) {
  let created = 0;
  let lent = 0;
  const idle: AsyncConnection[] = [];
  const waiting: ((conn: AsyncConnection) => void)[] = [];
  const connection = (): AsyncConnection => {
    const pid = ++created;
    return {
      async execute() { await sleep(1); return [{ pid }]; },
      async run() { await sleep(1); return { changes: 0, lastInsertRowid: 0 }; },
    };
  };
  const pool: AsyncConnectionPool = {
    acquire() {
      if (lent < max) {
        lent++;
        return Promise.resolve(idle.pop() ?? connection());
      }
      return new Promise<AsyncConnection>((resolve, reject) => {
        const give = (conn: AsyncConnection) => { clearTimeout(timer); resolve(conn); };
        const timer = setTimeout(() => {
          waiting.splice(waiting.indexOf(give), 1);
          reject(new Error('timeout exceeded when trying to get a connection'));
        }, waitMillis);
        waiting.push(give);
      });
    },
    async release(conn) {
      const next = waiting.shift();
      if (next) next(conn);
      else { lent--; idle.push(conn); }
    },
  };
  return { pool, created: () => created };
}

// @verifies REQ-4, REQ-2-01
describe('Middleware.run inside a request that holds its connections', () => {
  it('(h) in a Node HTTP request, SQL → Middleware.run → SQL → Middleware.run (done form) use one connection; two requests on a pool of 2 both finish', async () => {
    const capped = cappedPool(2, 300);
    const { Account } = makeDb({ pool: capped.pool });
    const pid = async () => ((await Account.execute('SELECT pid')).rows[0] as { pid: number }).pid;
    const server = http.createServer((_req, res) => {
      void (async () => {
        try {
          const first = await pid();
          const inRun = await Middleware.run(async () => pid());
          const after = await pid();
          const inDoneForm = await new Promise<number>((resolve, reject) => {
            Middleware.run(() => {
              pid().then(resolve, reject);
            });
          });
          res.end(JSON.stringify([first, inRun, after, inDoneForm]));
        } catch (error) {
          res.statusCode = 500;
          res.end(String(error));
        }
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as { port: number };
      const responses = await Promise.all([1, 2].map(async () => {
        const r = await fetch(`http://127.0.0.1:${port}/`, { headers: { connection: 'close' } });
        return { status: r.status, body: await r.text() };
      }));
      for (const { status, body } of responses) {
        expect({ status, body: status === 200 ? 'ok' : body }).toEqual({ status: 200, body: 'ok' });
        const pids = JSON.parse(body) as number[];
        expect(new Set(pids).size).toBe(1);
      }
      expect(capped.created()).toBeLessThanOrEqual(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('(i) Middleware.run inside a transaction runs its SQL without waiting for the transaction\'s own connection', async () => {
    const { Account, reader } = makeDb();
    await Account.transaction(async () => {
      await Account.execute(UPDATE);
      await Middleware.run(async () => {
        await Account.find([[Account.id, 1]]);
        await Account.execute(UPDATE);
      });
    });
    expect(reader.acquired()).toBe(1);
  }, 1000);

  // #region spec-REQ-4
  it('[REQ-4] (j) Middleware.run(async) inside Middleware.run(async) uses the outer request\'s connection, given back at the outer end only', async () => {
    const { Account, reader } = makeDb();
    const releasedAtInnerEnd: boolean[][] = [];
    await request(async () => {
      await Account.find([[Account.id, 1]]);
      await Middleware.run(async () => {
        await Account.find([[Account.id, 1]]);
      });
      releasedAtInnerEnd.push([...reader.released]);
      await Account.find([[Account.id, 1]]);
    });
    expect(releasedAtInnerEnd).toEqual([[]]);
    expect(reader.acquired()).toBe(1);
    expect(reader.released).toEqual([false]);
    expect(reader.served).toEqual([`reader#1: ${SELECT}`, `reader#1: ${SELECT}`, `reader#1: ${SELECT}`]);
  });
  // #endregion

  it('[REQ-4] (k) Middleware.run started after the enclosing request ended has a request of its own', async () => {
    const { Account, reader } = makeDb();
    let ended!: () => void;
    const outerEnded = new Promise<void>((resolve) => { ended = resolve; });
    let late!: Promise<void>;
    await request(async () => {
      await Account.find([[Account.id, 1]]);
      // started in the outer request's async context, once that request has ended
      late = outerEnded.then(() => Middleware.run(async () => {
        await Account.find([[Account.id, 1]]);
        await Account.find([[Account.id, 1]]);
      }));
    });
    expect(reader.released).toEqual([false]);
    ended();
    await late;
    expect(reader.acquired()).toBe(2);
    expect(reader.released).toEqual([false, false]);
    expect(reader.served).toEqual([`reader#1: ${SELECT}`, `reader#2: ${SELECT}`, `reader#2: ${SELECT}`]);
  });
});

// @verifies RW-1
describe('a write and the re-read of its row inside a transaction (SCP route)', () => {
  // README.md@a93f47ca line 1448 (inside `transaction()`: the writer), lines 225-227 (create → findById of its key)
  it('reach the writer inside BEGIN and COMMIT, and the reader is never taken', async () => {
    const { Account, reader, writer } = makeDb({ split: true });
    // `create` / `update` ask the model for its driver, which `makeDb` leaves to a v1 handler it does not have
    Account.getDriverType = () => 'postgres';
    await request(() => Account.transaction(async () => {
      const created = await Account.create([[Account.balance, 1]], { returning: true });
      await Account.findById(created);
      await Account.update([[Account.id, 1]], [[Account.balance, 2]]);
      await Account.find([[Account.id, 1]]);
    }));
    expect(writer.served.map((s) => s.split(' ', 2).join(' '))).toEqual([
      'writer#1: BEGIN',
      'writer#1: INSERT',
      'writer#1: SELECT',
      'writer#1: UPDATE',
      'writer#1: SELECT',
      'writer#1: COMMIT',
    ]);
    expect(reader.served).toEqual([]);
    expect(reader.acquired()).toBe(0);
  });
});

// @verifies RW-2
describe('the request after one that used the writer (SCP route)', () => {
  // FR-018: a request that used the writer keeps it until it ends; the next one does not inherit it
  it('reads from the reader first', async () => {
    const { Account, reader, writer } = makeDb({ split: true });
    await request(async () => {
      await Account.transaction(() => Account.execute(UPDATE));
      await Account.find([[Account.id, 1]]);
    });
    expect(reader.served).toEqual([]);
    const byTheFirst = [...writer.served];
    expect(byTheFirst.at(-1)).toBe(`writer#1: ${SELECT}`);

    await request(() => Account.find([[Account.id, 1]]));
    expect(reader.served).toEqual([`reader#1: ${SELECT}`]);
    expect(writer.served).toEqual(byTheFirst);
  });
});

// @verifies REQ-1
describe('withWriter outside any request scope (SCP route)', () => {
  // README.md@a93f47ca line 1478 (`withWriter()` called without `Middleware.run`), line 1449 (inside it: the writer)
  it('is a request scope of its own: its reads share one writer connection, given back at its end', async () => {
    const { Account, reader, writer } = makeDb({ split: true });
    const found = await outsideAnyScope(() => Account.withWriter(async () => {
      await Account.find([[Account.id, 1]]);
      const rows = await Account.find([[Account.id, 1]]);
      expect(writer.released).toEqual([]);
      return rows;
    }));
    expect(found).toHaveLength(1);
    expect(writer.served).toEqual([`writer#1: ${SELECT}`, `writer#1: ${SELECT}`]);
    expect(writer.released).toEqual([false]);
    expect(reader.acquired()).toBe(0);
  });
});
