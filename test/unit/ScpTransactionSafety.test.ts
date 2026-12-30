/**
 * Transaction connection safety — SCP route (`DBModel.transaction` → `withTransactionAsync`, the pg pool
 * adapters in `src/scp/makesql/pool-executor.ts`, the queryTimeout wiring DBModel → scp connection config).
 * The v1 branch is covered in `TransactionSafety.test.ts`. No live DB: fake pools / a stubbed `pg.Pool.connect`.
 *
 * - leased pg client 'error' handling (pgConnectionPool) and idle pool 'error' (pgPoolFactory)
 * - no body re-run after a COMMIT connection error
 * - queries through the pinned tx connection after the body settled are rejected and never sent
 * - BEGIN failure releases (destroys) the connection
 * - DBModel `queryTimeout` (seconds) reaches the scp connection's statement_timeout; default 30 s
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { createRequire } from 'module';
import { PooledAsyncContext, type AsyncExecutionContext, type AsyncConnection, type AsyncConnectionPool } from '../../src/scp';
import { withTransactionAsync, executeAsync } from '../../src/scp/exec-context';
import { resolveConnectionConfig, sessionStatements } from '../../src/scp/connection-routing';
import { isRetryableTxError } from '../../src/scp/tx-options';
import { mysqlConnectionPool, pgConnectionPool, pgPoolFactory } from '../../src/scp/makesql/pool-executor';
import { DBModel } from '../../src/DBModel';
import { defaultLogger } from '../../src/drivers/types';
import { TransactionClosedError } from '../../src/types';

function makeError(message: string, code?: string): Error {
  const err = new Error(message);
  if (code) (err as NodeJS.ErrnoException).code = code;
  return err;
}

/** A fake owned-connection pool recording every statement and every release. */
function makeFakePool(
  behave: (sql: string) => void | Promise<void> = () => {},
  result: { rows?: Record<string, unknown>[]; changes?: number } = {},
) {
  const log: string[] = [];
  const releases: boolean[] = [];
  let acquired = 0;
  const conn: AsyncConnection = {
    async execute(sql) { log.push(sql); await behave(sql); return result.rows ?? []; },
    async run(sql) { log.push(sql); await behave(sql); return { changes: result.changes ?? 0, lastInsertRowid: 0 }; },
  };
  const pool: AsyncConnectionPool = {
    async acquire() { acquired++; return conn; },
    async release(_c, destroy) { releases.push(destroy === true); },
  };
  return { pool, log, releases, acquired: () => acquired };
}

// @verifies TX-5
describe('pgConnectionPool leased client error handling', () => {
  function leasedClient() {
    const client = Object.assign(new EventEmitter(), { query: vi.fn(), release: vi.fn() });
    const pool = pgConnectionPool({ connect: async () => client } as never);
    return { client, pool };
  }

  // #region spec-TX-5
  it('[TX-5] does not crash on client "error" while leased and destroys the connection on release', async () => {
    const { client, pool } = leasedClient();
    const conn = await pool.acquire();

    const error = makeError('Connection terminated unexpectedly');
    expect(() => client.emit('error', error)).not.toThrow();

    await pool.release(conn);
    expect(client.release).toHaveBeenCalledWith(error);
  });
  // #endregion

  it('removes the error listener on release and does not destroy a healthy connection', async () => {
    const { client, pool } = leasedClient();
    const conn = await pool.acquire();
    expect(client.listenerCount('error')).toBe(1);

    await pool.release(conn);
    expect(client.listenerCount('error')).toBe(0);
    expect(client.release.mock.calls[0][0]).toBeFalsy();
  });

  it('starts each lease of a client clean: an error seen in an earlier lease does not reach a later one', async () => {
    const { client, pool } = leasedClient();
    const first = await pool.acquire();
    const error = makeError('Connection terminated unexpectedly');
    client.emit('error', error);
    await pool.release(first);
    expect(client.release).toHaveBeenLastCalledWith(error);

    const second = await pool.acquire();
    expect(client.listenerCount('error')).toBe(1);
    await pool.release(second);
    expect(client.release.mock.calls[1][0]).toBeFalsy();
    expect(client.listenerCount('error')).toBe(0);
  });

  it('gives each client its own connection, and a statement reaches the client it was leased from', async () => {
    const clients = ['a', 'b'].map((name) =>
      Object.assign(new EventEmitter(), { name, query: vi.fn(async () => ({ rows: [{ name }], rowCount: 1 })), release: vi.fn() }),
    );
    let next = 0;
    const pool = pgConnectionPool({ connect: async () => clients[next++ % 2] } as never);
    const [a, b] = [await pool.acquire(), await pool.acquire()];
    expect(a).not.toBe(b);
    expect(await b.execute('SELECT 1', [])).toEqual([{ name: 'b' }]);
    expect(await a.execute('SELECT 1', [])).toEqual([{ name: 'a' }]);
    await pool.release(b);
    expect(clients[1].release).toHaveBeenCalledTimes(1);
    expect(clients[0].release).not.toHaveBeenCalled();
    await pool.release(a);
    expect(clients[0].release).toHaveBeenCalledTimes(1);
  });
});

// @verifies REQ-2
describe('mysqlConnectionPool connections of a server connection', () => {
  /** A server connection, and the pool of mysql2/promise over it: a new wrapper each time it is taken. */
  function servers(names: string[]) {
    const cores = names.map((name) => ({ name, query: vi.fn(async () => [[{ name }], []] as [unknown, unknown]), release: vi.fn(), destroy: vi.fn() }));
    let next = 0;
    const wrappers: unknown[] = [];
    const pool = mysqlConnectionPool({
      getConnection: async () => {
        const core = cores[next++ % cores.length];
        const wrapper = { connection: core, query: core.query, release: () => core.release(wrapper), destroy: () => core.destroy(wrapper) };
        wrappers.push(wrapper);
        return wrapper;
      },
    });
    return { cores, wrappers, pool };
  }

  it('gives each lease of a server connection back by the wrapper of that lease, and destroys only the lease it is told to', async () => {
    const { cores: [core], wrappers, pool } = servers(['a']);
    const first = await pool.acquire();
    await pool.release(first, false);
    const second = await pool.acquire();
    await pool.release(second, true);
    expect(core.release.mock.calls).toEqual([[wrappers[0]]]);
    expect(core.destroy.mock.calls).toEqual([[wrappers[1]]]);
  });

  it('gives each server connection its own connection, and a statement reaches the server connection it was leased from', async () => {
    const { cores, pool } = servers(['a', 'b']);
    const [a, b] = [await pool.acquire(), await pool.acquire()];
    expect(a).not.toBe(b);
    expect(await b.execute('SELECT 1', [])).toEqual([{ name: 'b' }]);
    expect(await a.execute('SELECT 1', [])).toEqual([{ name: 'a' }]);
    await pool.release(b, true);
    expect(cores[1].destroy).toHaveBeenCalledTimes(1);
    expect(cores[0].destroy).not.toHaveBeenCalled();
    await pool.release(a, false);
    expect(cores[0].release).toHaveBeenCalledTimes(1);
  });
});

// @verifies TX-5-1
describe('pgPoolFactory idle pool error handling', () => {
  it('does not crash when an idle client of the pool emits "error"', () => {
    const pools: EventEmitter[] = [];
    class FakePool extends EventEmitter {
      constructor() { super(); pools.push(this); }
      async connect() { return {} as never; }
      async end() {}
    }
    pgPoolFactory({ Pool: FakePool, types: { setTypeParser: () => {}, getTypeParser: () => (v: string) => v } } as never)(resolveConnectionConfig({}), 'reader');
    expect(pools).toHaveLength(1);
    expect(() => pools[0].emit('error', makeError('Connection terminated unexpectedly'))).not.toThrow();
  });
});

// @verifies TX-1, TX-3, TX-15
describe('DBModel.transaction (SCP route)', () => {
  function makeModel(pool: AsyncConnectionPool) {
    const ctx = new PooledAsyncContext(pool);
    class ScpModel extends DBModel {
      protected static _getScpRuntime() {
        return { ctx, dialect: 'postgres', close: async () => {} } as never;
      }
      protected static getHandler(): never {
        throw new Error('the v1 handler must not be used on the SCP route');
      }
    }
    return { ScpModel, ctx };
  }

  // #region spec-TX-1
  it('[TX-1] does not re-run func when COMMIT fails with a connection error', async () => {
    const commitError = makeError('Connection terminated unexpectedly');
    const fake = makeFakePool((sql) => { if (sql === 'COMMIT') throw commitError; });
    const { ScpModel } = makeModel(fake.pool);
    const func = vi.fn(async () => 'done');

    await expect(ScpModel.transaction(func, { retryDuration: 1 })).rejects.toBe(commitError);
    expect(fake.acquired()).toBe(1); // the SCP pool served it (v1 handler would have thrown)
    expect(func).toHaveBeenCalledTimes(1);
    expect(fake.releases).toEqual([true]);
  });

  it('[TX-1] still re-runs func when COMMIT fails with a serialization failure', async () => {
    let commits = 0;
    const fake = makeFakePool((sql) => {
      if (sql === 'COMMIT' && ++commits === 1) throw Object.assign(new Error('could not serialize access'), { code: '40001' });
    });
    const { ScpModel } = makeModel(fake.pool);
    const func = vi.fn(async () => 'ok');

    await expect(ScpModel.transaction(func, { retryDuration: 1 })).resolves.toBe('ok');
    expect(fake.acquired()).toBe(1); // the ROLLBACK went through: the retry runs on the request's same connection
    expect(func).toHaveBeenCalledTimes(2);
  });
  // #endregion

  it('still re-runs func when a connection error occurs inside func', async () => {
    const fake = makeFakePool();
    const { ScpModel } = makeModel(fake.pool);
    const func = vi.fn()
      .mockRejectedValueOnce(makeError('Connection terminated unexpectedly'))
      .mockResolvedValueOnce('ok');

    await expect(ScpModel.transaction(func, { retryDuration: 1 })).resolves.toBe('ok');
    expect(fake.acquired()).toBe(2);
    expect(func).toHaveBeenCalledTimes(2);
  });

  it('getCurrentConnection().query sends the SQL on the transaction connection and returns its result (#331)', async () => {
    const fake = makeFakePool(() => {}, { rows: [{ id: 1 }], changes: 3 });
    const { ScpModel } = makeModel(fake.pool);

    let selected: unknown;
    let updated: unknown;
    await ScpModel.transaction(async () => {
      const conn = ScpModel.getCurrentConnection()!;
      selected = await conn.query('SELECT id FROM t WHERE id = $1', [1]);
      updated = await conn.query('UPDATE t SET a = $1', [2]);
    });

    expect(fake.log).toEqual(['BEGIN', 'SELECT id FROM t WHERE id = $1', 'UPDATE t SET a = $1', 'COMMIT']);
    expect(selected).toEqual({ rows: [{ id: 1 }], rowCount: 1 });
    expect(updated).toEqual({ rows: [], rowCount: 3 });
    expect(fake.acquired()).toBe(1);
  });

  // #region spec-TX-3
  it('[TX-3] getCurrentConnection().query leaked from the transaction is rejected after func settled and not sent (#331)', async () => {
    const fake = makeFakePool();
    const { ScpModel } = makeModel(fake.pool);

    let leaked: ReturnType<typeof ScpModel.getCurrentConnection>;
    await ScpModel.transaction(async () => {
      leaked = ScpModel.getCurrentConnection();
    });
    await expect(leaked!.query('SELECT late')).rejects.toBeInstanceOf(TransactionClosedError);
    expect(fake.log).toEqual(['BEGIN', 'COMMIT']);
  });
  // #endregion

  it('[TX-3] rejects an un-awaited DBModel.execute started in func once func has settled, without sending it', async () => {
    const fake = makeFakePool();
    const { ScpModel } = makeModel(fake.pool);

    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    let pending: Promise<unknown> | undefined;
    await ScpModel.transaction(async () => {
      await ScpModel.execute('SELECT 1');
      pending = gate.then(() => ScpModel.execute('SELECT late'));
    });
    expect(fake.acquired()).toBe(1);

    const callsAfterSettle = fake.log.length;
    openGate();
    await expect(pending).rejects.toBeInstanceOf(TransactionClosedError);
    expect(fake.log).toHaveLength(callsAfterSettle);
    expect(fake.log).toEqual(['BEGIN', 'SELECT 1', 'COMMIT']);
  });
});

// @verifies TX-2-01, TX-3, TX-4-01
// @verifies TX-3-1, TX-2-1
describe('withTransactionAsync pinned connection lifetime', () => {
  it('[TX-3] rejects a query started in the body once the body rejected and ROLLBACK was sent', async () => {
    const fake = makeFakePool();
    const ctx = new PooledAsyncContext(fake.pool);
    const funcError = new Error('body failed');

    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    let pending: Promise<unknown> | undefined;
    await expect(
      withTransactionAsync(ctx, async (txCtx) => {
        await executeAsync(txCtx, 'SELECT 1', []);
        pending = gate.then(() => executeAsync(txCtx, 'SELECT late', []));
        throw funcError;
      }, { retryOnError: false }),
    ).rejects.toBe(funcError);

    const callsAfterRollback = fake.log.length;
    openGate();
    await expect(pending).rejects.toBeInstanceOf(TransactionClosedError);
    expect(fake.log).toHaveLength(callsAfterRollback);
    expect(fake.log).toEqual(['BEGIN', 'SELECT 1', 'ROLLBACK']);
  });

  it('a query issued after the body settled is logged once and does not raise unhandledRejection when not awaited', async () => {
    const fake = makeFakePool();
    const ctx = new PooledAsyncContext(fake.pool);
    const logged = vi.spyOn(defaultLogger, 'error').mockImplementation(() => {});
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      let awaited: Promise<unknown> | undefined;
      await withTransactionAsync(ctx, async (txCtx) => {
        await executeAsync(txCtx, 'SELECT 1', []);
        // started in the body's async scope (the ambient pin applies), reaching the connection after the body settled
        setTimeout(() => { void executeAsync(txCtx, 'SELECT late', []); }, 5); // not awaited
        setTimeout(() => { awaited = executeAsync(txCtx, 'SELECT late 2', []); awaited.catch(() => undefined); }, 5);
      });

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
      expect(logged).toHaveBeenCalledTimes(2);
      expect(String(logged.mock.calls[0][0])).toContain('Query issued after the transaction function settled');
      await expect(awaited).rejects.toBeInstanceOf(TransactionClosedError);
      expect(fake.log).toEqual(['BEGIN', 'SELECT 1', 'COMMIT']);
    } finally {
      process.off('unhandledRejection', unhandled);
      logged.mockRestore();
    }
  });

  describe('a query that had not finished when the body settled', () => {
    const unfinishedMessage =
      'A query started inside the transaction had not finished when the transaction function settled. ' +
      'Await every query started inside DBModel.transaction() before returning.';

    /** A pool whose `SELECT slow` finishes only when `finishSlow()` is called; every statement is logged in send order. */
    function makeSlowPool() {
      let finishSlow!: () => void;
      const slow = new Promise<void>((resolve) => { finishSlow = resolve; });
      const fake = makeFakePool(async (sql) => {
        if (sql === 'SELECT slow') {
          await slow;
          fake.log.push('SELECT slow finished');
        }
      });
      return { ...fake, finishSlow };
    }

    // #region spec-TX-2
    it('[TX-2] fails with TransactionClosedError, sends no COMMIT, and sends ROLLBACK after the query finished', async () => {
      const fake = makeSlowPool();
      const ctx = new PooledAsyncContext(fake.pool);
      const body = vi.fn(async (txCtx: AsyncExecutionContext) => {
        await executeAsync(txCtx, 'INSERT awaited', []);
        void executeAsync(txCtx, 'SELECT slow', []); // started, not awaited, still running when the body returns
        return 'done';
      });

      const settled = withTransactionAsync(ctx, body, { retryDuration: 1 }).then(() => undefined, (e: unknown) => e);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(fake.log).not.toContain('ROLLBACK'); // waits for the unfinished query
      fake.finishSlow();

      const error = await settled;
      expect(error).toBeInstanceOf(TransactionClosedError);
      expect((error as Error).message).toBe(unfinishedMessage);
      expect(fake.log).toEqual(['BEGIN', 'INSERT awaited', 'SELECT slow', 'SELECT slow finished', 'ROLLBACK']);
      expect(fake.log).not.toContain('COMMIT');
      expect(body).toHaveBeenCalledTimes(1); // not retried
      expect(fake.acquired()).toBe(1);
      expect(fake.releases).toEqual([true]);
    });
    // #endregion

    it('fails with TransactionClosedError (cause = the body error) and does not retry when a retryable body error leaves a query unfinished', async () => {
      const fake = makeSlowPool();
      const ctx = new PooledAsyncContext(fake.pool);
      const bodyError = makeError('deadlock detected', '40P01');
      const body = vi.fn(async (txCtx: AsyncExecutionContext) => {
        void executeAsync(txCtx, 'SELECT slow', []); // started, not awaited, still running when the body rejects
        throw bodyError;
      });

      const settled = withTransactionAsync(ctx, body, { retryDuration: 1 }).then(() => undefined, (e: unknown) => e);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(fake.log).not.toContain('ROLLBACK'); // waits for the unfinished query
      fake.finishSlow();

      const error = await settled;
      expect(error).toBeInstanceOf(TransactionClosedError);
      expect((error as Error).message).toBe(unfinishedMessage);
      expect((error as Error).cause).toBe(bodyError);
      expect(fake.log).toEqual(['BEGIN', 'SELECT slow', 'SELECT slow finished', 'ROLLBACK']);
      expect(fake.log).not.toContain('COMMIT');
      expect(body).toHaveBeenCalledTimes(1); // not retried
    });

    it('is not a retryable error', () => {
      expect(isRetryableTxError(new TransactionClosedError(true), () => false)).toBe(false);
    });

    it('COMMITs when the body awaits every query, including through Promise.all', async () => {
      const fake = makeFakePool();
      const ctx = new PooledAsyncContext(fake.pool);
      await expect(withTransactionAsync(ctx, async (txCtx) => {
        await Promise.all([executeAsync(txCtx, 'SELECT a', []), executeAsync(txCtx, 'SELECT b', [])]);
        return 'ok';
      })).resolves.toBe('ok');
      expect(fake.log).toEqual(['BEGIN', 'SELECT a', 'SELECT b', 'COMMIT']);
    });
  });

  it('sends BEGIN, COMMIT and ROLLBACK on the owned connection although the body pin is closed', async () => {
    const fake = makeFakePool();
    const ctx = new PooledAsyncContext(fake.pool);
    await withTransactionAsync(ctx, async (txCtx) => { await executeAsync(txCtx, 'SELECT 1', []); }, { retryOnError: false });
    await expect(withTransactionAsync(ctx, async () => { throw new Error('x'); }, { retryOnError: false })).rejects.toThrow('x');
    expect(fake.log).toEqual(['BEGIN', 'SELECT 1', 'COMMIT', 'BEGIN', 'ROLLBACK']);
  });

  // #region spec-TX-4
  it('[TX-4] releases (destroys) the connection when BEGIN fails', async () => {
    const beginError = new Error('BEGIN failed');
    const fake = makeFakePool((sql) => { if (sql === 'BEGIN') throw beginError; });
    const ctx = new PooledAsyncContext(fake.pool);
    const body = vi.fn(async () => 'never');

    await expect(withTransactionAsync(ctx, body, { retryOnError: false })).rejects.toBe(beginError);
    expect(body).not.toHaveBeenCalled();
    expect(fake.releases).toEqual([true]);
  });
  // #endregion
});

// @verifies TX-6-01
describe('queryTimeout reaches the scp connection (DBModel → pg Pool statement_timeout)', () => {
  const pgModule = createRequire(import.meta.url)('pg') as { Pool: { prototype: { connect: unknown } } };
  const mysqlModule = createRequire(import.meta.url)('mysql2/promise') as { createPool: unknown };
  const originalConnect = pgModule.Pool.prototype.connect;
  const originalCreatePool = mysqlModule.createPool;
  afterEach(() => {
    pgModule.Pool.prototype.connect = originalConnect;
    mysqlModule.createPool = originalCreatePool;
  });

  /** Build the DBModel's scp runtime on a stubbed pg Pool; acquire+release once; return what pg saw. */
  async function viaDbModelPg(config: Record<string, unknown>): Promise<{ poolStatementTimeout: unknown; sent: string[] }> {
    const sent: string[] = [];
    let poolStatementTimeout: unknown;
    pgModule.Pool.prototype.connect = async function (this: { options: Record<string, unknown> }) {
      poolStatementTimeout = this.options.statement_timeout;
      return {
        query: async (text: string) => { sent.push(text); return { rows: [], rowCount: 0 }; },
        on: () => undefined,
        removeListener: () => undefined,
        release: () => undefined,
      };
    };
    const Base = DBModel.createDBBase({ host: 'tx-safety-timeout-host', port: 5432, database: 'tx_safety_db', user: 'u', password: 'p', ...config } as never);
    const rt = (Base as unknown as { _getScpRuntime(): { ctx: PooledAsyncContext; close(): Promise<void> } | null })._getScpRuntime();
    expect(rt).not.toBeNull(); // the SCP runtime (not the v1 driver) was built
    const pool = rt!.ctx.connectionPoolFor();
    const conn = await pool.acquire();
    await pool.release(conn);
    await rt!.close();
    return { poolStatementTimeout, sent };
  }

  /** The same for MySQL: the statements the stubbed mysql2 connection received. */
  async function viaDbModelMysql(config: Record<string, unknown>): Promise<string[]> {
    const sent: string[] = [];
    mysqlModule.createPool = () => ({
      getConnection: async () => ({
        query: async (text: string) => { sent.push(text); return [{ affectedRows: 0, insertId: 0 }, []]; },
        release: () => undefined,
        destroy: () => undefined,
      }),
      end: async () => undefined,
    });
    const Base = DBModel.createDBBase({ driver: 'mysql', host: 'tx-safety-timeout-host', port: 3306, database: 'tx_safety_db', user: 'u', password: 'p', ...config } as never);
    const rt = (Base as unknown as { _getScpRuntime(): { ctx: PooledAsyncContext; close(): Promise<void> } | null })._getScpRuntime();
    expect(rt).not.toBeNull();
    const pool = rt!.ctx.connectionPoolFor();
    const conn = await pool.acquire();
    await pool.release(conn);
    await rt!.close();
    return sent;
  }

  // #region spec-TX-6
  it('[TX-6] pg: DBConfig.queryTimeout (seconds) reaches the pg Pool as statement_timeout (ms); no per-statement SET/RESET', async () => {
    const { poolStatementTimeout, sent } = await viaDbModelPg({ queryTimeout: 7 });
    expect(poolStatementTimeout).toBe(7000);
    expect(sent.filter((s) => /statement_timeout/.test(s))).toEqual([]);
  });

  it('[TX-6] pg: unspecified (and 0) queryTimeout is 30 seconds like the v1 driver', async () => {
    expect((await viaDbModelPg({})).poolStatementTimeout).toBe(30000);
    expect((await viaDbModelPg({ queryTimeout: 0 })).poolStatementTimeout).toBe(30000);
  });

  it('[TX-6] mysql via DBModel: unspecified/0 queryTimeout sends no max_execution_time; an explicit value is applied', async () => {
    expect(await viaDbModelMysql({})).toEqual([]);
    expect(await viaDbModelMysql({ queryTimeout: 0 })).toEqual([]);
    expect(await viaDbModelMysql({ queryTimeout: 7 })).toEqual(['SET SESSION max_execution_time = 7000']);
  });
  // #endregion

  it('direct scp use: the default queryTimeout is 0 (no timeout) for every driver', () => {
    expect(resolveConnectionConfig({}).queryTimeout).toBe(0);
    expect(resolveConnectionConfig({ driver: 'mysql' }).queryTimeout).toBe(0);
    expect(sessionStatements(resolveConnectionConfig({ driver: 'mysql' }))).toEqual([]);
    expect(sessionStatements(resolveConnectionConfig({ driver: 'postgres' }))).toEqual([]);
  });
});

// @verifies CONF-3-01
describe('the configured logger on the SCP route (DBModel.transaction → withTransactionAsync)', () => {
  const pgModule = createRequire(import.meta.url)('pg') as { Pool: { prototype: { connect: unknown } } };
  const originalConnect = pgModule.Pool.prototype.connect;
  afterEach(() => {
    pgModule.Pool.prototype.connect = originalConnect;
  });

  it('receives the failure of a query issued through the transaction connection after func settled', async () => {
    const sent: string[] = [];
    pgModule.Pool.prototype.connect = async function () {
      return {
        query: async (text: string) => { sent.push(text); return { rows: [], rowCount: 0, command: text }; },
        on: () => undefined,
        removeListener: () => undefined,
        release: () => undefined,
      };
    };
    const error = vi.fn();
    const logger = { debug: () => {}, info: () => {}, warn: () => {}, error };
    const Base = DBModel.createDBBase({ host: 'tx-safety-logger-host', port: 5432, database: 'tx_safety_db', user: 'u', password: 'p' } as never, { logger });
    const rt = (Base as unknown as { _getScpRuntime(): { close(): Promise<void> } | null })._getScpRuntime();
    expect(rt).not.toBeNull(); // the SCP runtime (not the v1 driver) runs the transaction
    let leaked: ReturnType<typeof DBModel.getCurrentConnection>;
    await Base.transaction(async () => {
      leaked = Base.getCurrentConnection();
    });
    await expect(leaked!.query('SELECT late')).rejects.toBeInstanceOf(TransactionClosedError);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain('Query issued after the transaction function settled');
    expect(sent).toEqual(['BEGIN', 'COMMIT']);
    await rt!.close();
  });
});
