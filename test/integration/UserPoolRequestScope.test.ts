/**
 * A pool the application gives to `PooledAsyncContext` is held like a configured one: one request scope runs its
 * statements outside a transaction on one connection of it, also when the application takes another connection of
 * the same pool in between (live PG + MySQL).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import mysql from 'mysql2/promise';
import { Middleware } from '../../src';
import { mysqlConnectionPool, pgConnectionPool, PooledAsyncContext } from '../../src/scp';
import { executeAsync, transaction } from '../../src/scp/exec-context';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

// @verifies REQ-2-01, FR-005-01
describe.skipIf(skipIntegrationTests)("a request scope holds one connection of the application's pool", () => {
  const pg = new Pool({ ...pgConfig, max: 4 });
  const my = mysql.createPool({
    host: mysqlConfig.host,
    port: mysqlConfig.port,
    database: mysqlConfig.database,
    user: mysqlConfig.user,
    password: mysqlConfig.password,
    allowPublicKeyRetrieval: true, // MySQL 8 default auth without TLS, against the local test server only
    connectionLimit: 4,
  });
  afterAll(async () => {
    await pg.end();
    await my.end();
  });

  const [pgPool, myPool] = [pgConnectionPool(pg as never), mysqlConnectionPool(my as never)];
  const cases = [
    { name: 'postgres', pool: pgPool, ctx: new PooledAsyncContext(pgPool), id: 'SELECT pg_backend_pid() AS id', take: async () => { const c = await pg.connect(); return () => c.release(); } },
    { name: 'mysql', pool: myPool, ctx: new PooledAsyncContext(myPool), id: 'SELECT CONNECTION_ID() AS id', take: async () => { const c = await my.getConnection(); return () => c.release(); } },
  ];
  for (const c of cases) {
    // @verifies FR-005-01, FR-042-01
    it(`${c.name}: two statements of one request run on one connection`, async () => {
      const [first, second] = await Middleware.run(async () => {
        const read = async () => String(((await executeAsync(c.ctx, c.id, [])) as { id: unknown }[])[0].id);
        const a = await read();
        const giveBack = await c.take(); // the application's own connection of the same pool
        try {
          return [a, await read()];
        } finally {
          giveBack();
        }
      });
      expect(second).toBe(first);
    });

    // @verifies MDB-1, REQ-2, FR-042-01
    it(`${c.name}: a context runs its statements and transactions inside a transaction of another context of the same pool`, async () => {
      const other = new PooledAsyncContext(c.pool);
      const connection = async (ctx: PooledAsyncContext) => String(((await executeAsync(ctx, c.id, [])) as { id: unknown }[])[0].id);
      const [own, read, written, after] = await Middleware.run(() => transaction(c.ctx, async () => [
        await connection(c.ctx),
        await connection(other),
        await transaction(other, () => connection(other)),
        await connection(c.ctx),
      ]));
      expect(after).toBe(own);
      expect([read, written]).not.toContain(own); // outside the transaction of the first
    });
  }
});
