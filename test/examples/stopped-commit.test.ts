/** The COMMIT of a request that was given up is stopped by a middleware: nothing the transaction wrote stays. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, DBModel, Middleware, type DBConfig } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

const StopWhenAborted = DBModel.createMiddleware({
  state: { signal: undefined as AbortSignal | undefined },
  execute: function (next, sql, params) {
    if (sql === 'COMMIT') this.signal?.throwIfAborted();
    return next(sql, params);
  },
});

const databases: readonly (readonly [string, DBConfig])[] = [
  ['sqlite', { driver: 'sqlite', database: ':memory:' }],
  ...(skipIntegrationTests ? [] : [['postgres', pgConfig], ['mysql', mysqlConfig]] as const),
];

// @verifies(ts) GEN-13, TX-1
describe.each(databases)('a COMMIT stopped by a middleware on %s', (_name, config) => {
  const sent: string[] = [];
  const rows = (): Promise<unknown[]> => Middleware.run(async () => (await DBModel.execute('SELECT v FROM stopped_commit')).rows);
  /** A request that writes in a transaction, and is given up by `controller` before the transaction ends. */
  const request = (controller: AbortController, givenUp: boolean): Promise<void> => Middleware.run(async () => {
    StopWhenAborted.getCurrentContext().signal = controller.signal;
    await DBModel.transaction(async () => {
      await DBModel.execute('INSERT INTO stopped_commit (v) VALUES (1)');
      if (givenUp) controller.abort(new Error('the caller has gone'));
    });
  });

  beforeAll(async () => {
    DBModel.setConfig(config);
    await Middleware.run(async () => {
      await DBModel.execute('DROP TABLE IF EXISTS stopped_commit');
      await DBModel.execute('CREATE TABLE stopped_commit (v INTEGER)');
    });
    DBModel.use(StopWhenAborted);
    DBModel.use(DBModel.createMiddleware({ execute: (next, sql, params) => (sent.push(sql), next(sql, params)) }));
  });
  afterEach(() => void (sent.length = 0));
  afterAll(async () => {
    DBModel.clearMiddlewares();
    await Middleware.run(async () => void (await DBModel.execute('DROP TABLE stopped_commit')));
    await closeAllPools();
  });

  it('saves nothing, and fails with the reason; the next request goes on', async () => {
    await expect(request(new AbortController(), true)).rejects.toThrow('the caller has gone');
    expect(sent).not.toContain('COMMIT');
    expect(sent.at(-1)).toBe('ROLLBACK');
    expect(await rows()).toEqual([]);
    await request(new AbortController(), false);
    expect(await rows()).toHaveLength(1);
  });
});
