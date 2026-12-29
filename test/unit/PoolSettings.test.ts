/** The pools of a connection setting: what `writerConfig` leaves out, a `max` of 0, and closing every pool. */
import { createServer, type AddressInfo, type Socket } from 'node:net';
import pg from 'pg';
import { describe, it, expect, vi } from 'vitest';
import { closeAllPools } from '../../src';
import { createPostgresDriver } from '../../src/drivers';
import { closeAllMysqlPools, createMysqlDriver } from '../../src/drivers/mysql';
import { buildContextFromConfig, closeAllScpRuntimes, toConnectionConfig } from '../../src/scp/dbmodel-runtime';

type Options = Record<string, unknown>;
type Pooled = { getPool(): { options: Options; ended: boolean; end(): Promise<void> }; getWriterPool(): { options: Options } };

const config = { host: '127.0.0.1', database: 'db', user: 'main', password: 'secret', max: 3, timeout: 5 };

/** The pool of a MySQL driver of the database `database`; it opens no connection. */
const mysqlPool = (database: string): { end(): Promise<void> } =>
  (createMysqlDriver({ config: { ...config, driver: 'mysql', database } } as never) as unknown as { getPool(): { end(): Promise<void> } }).getPool();

// @verifies CONF-8
describe('pool settings', () => {
  it('a writer takes what writerConfig leaves out from the main config', async () => {
    const pg = createPostgresDriver({ config, writerConfig: { database: 'w' } } as never) as unknown as Pooled;
    expect(pg.getWriterPool().options).toMatchObject({ database: 'w', user: 'main', password: 'secret', max: 3, connectionTimeoutMillis: 5000 });
    const mysql = createMysqlDriver({ config: { ...config, driver: 'mysql' }, writerConfig: { database: 'w' } } as never) as unknown as { writerConfig: Options };
    expect(mysql.writerConfig).toMatchObject({ database: 'w', user: 'main', password: 'secret', max: 3, timeout: 5 });
    await closeAllPools();
  });

  it('a max of 0 reaches the pool: no limit for the driver that has none at 0', () => {
    expect(toConnectionConfig({ driver: 'mysql', max: 0 }).maxPool).toBe(0);
  });

  it('a max and a timeout of 0 reach the pools of the drivers, which take them as the pools of the runtime do', async () => {
    const zero = { ...config, max: 0, timeout: 0 };
    const pg = createPostgresDriver({ config: zero } as never) as unknown as Pooled;
    expect(pg.getPool().options).toMatchObject({ max: 10, connectionTimeoutMillis: 0 });
    const mysql = createMysqlDriver({ config: { ...zero, driver: 'mysql' } } as never) as unknown as { getPool(): { pool: { config: Options & { connectionConfig: Options } } } };
    expect(mysql.getPool().pool.config).toMatchObject({ connectionLimit: 0, connectionConfig: { connectTimeout: 0 } });
    await closeAllPools();
  });

  it('closeAllPools closes the other pools when one fails', async () => {
    const first = (createPostgresDriver({ config: { ...config, database: 'a' } } as never) as unknown as Pooled).getPool();
    const second = (createPostgresDriver({ config: { ...config, database: 'b' } } as never) as unknown as Pooled).getPool();
    await first.end();

    await expect(closeAllPools()).rejects.toThrow('end on pool');
    expect(second.ended).toBe(true);
  });

  it('closeAllPools closes the pools of the other drivers when one fails', async () => {
    const postgres = (createPostgresDriver({ config } as never) as unknown as Pooled).getPool();
    const end = vi.spyOn(mysqlPool('a'), 'end');
    await postgres.end();

    await expect(closeAllPools()).rejects.toThrow('end on pool');
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('closeAllMysqlPools closes the other pools when one fails', async () => {
    vi.spyOn(mysqlPool('a'), 'end').mockRejectedValueOnce(new Error('failure of pool a'));
    const end = vi.spyOn(mysqlPool('b'), 'end');

    await expect(closeAllMysqlPools()).rejects.toThrow('failure of pool a');
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('closeAllScpRuntimes closes the other runtimes when one fails', async () => {
    const end = vi.spyOn(pg.Pool.prototype, 'end').mockImplementationOnce(() => Promise.reject(new Error('failure of the first')));
    buildContextFromConfig({ ...config, driver: 'postgres' });
    buildContextFromConfig({ ...config, driver: 'postgres' });

    await expect(closeAllScpRuntimes()).rejects.toThrow('failure of the first');
    expect(end).toHaveBeenCalledTimes(2);
    end.mockRestore();
  });

  it('the writer of the generated-code path takes the timeout that writerConfig leaves out', async () => {
    // It accepts a connection and answers nothing: a connect to it ends only at the time limit of the pool.
    const accepted: Socket[] = [];
    const silent = createServer((socket) => void accepted.push(socket));
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const { port } = silent.address() as AddressInfo;
    const runtime = buildContextFromConfig({ ...config, driver: 'postgres', timeout: 1 }, { writerConfig: { port } });
    try {
      // Without the `timeout` of the main config the limit is 30 s, past the limit of this test.
      await expect(runtime.ctx.connectionFor({ write: true }).run('SELECT 1', [])).rejects.toThrow('timeout');
    } finally {
      for (const socket of accepted) socket.destroy();
      silent.close();
      await runtime.close();
    }
  }, 5000);
});
