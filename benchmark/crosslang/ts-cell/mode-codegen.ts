// The CODEGEN mode of the TypeScript cell — the TS twin of the go/rust/python/php native cells.
//
// `gen-native.sh` generates `behaviors_<dialect>.ts` from the declarations every other language's module is
// generated from (`native-model.ts`). The module calls litedbmodel's runtime functions directly: the cell binds it
// to a runtime over its own pool (`bindAsync(new AsyncSqlRuntime(…))`), and writes no SQL of its own.

import { Pool as PgPool, types as pgTypes } from 'pg';
import mysql from 'mysql2/promise';
import {
  AsyncSqlRuntime,
  clearMiddlewares,
  configurePgDeboxTypeParsers,
  createMiddleware,
  mysqlConnectionPool,
  mysqlDeboxPoolOptions,
  pgConnectionPool,
  PooledAsyncContext,
  transaction,
  use,
} from '../../../dist/scp/index.mjs';

import { ORM_WRITE_OP_IDS } from '../contract.js';
import type { Cell, Dialect } from './cell.js';
import { MYSQL_CONFIG, PG_CONFIG, resolveInput, setupFor, tallyRows } from './cell.js';
import { mysqlOps, postgresOps, type Ops } from './ops.js';

export async function openCodegen(dialect: Dialect): Promise<Cell> {
  const setup = setupFor(dialect);
  // Count at the runtime's own SQL middleware seam — the same place the go/rust cells count, and the
  // only point every read, write and tx-control statement funnels through.
  let count = 0;
  let rows = 0;
  clearMiddlewares();
  use(
    createMiddleware({
      execute(next: (s: string, p?: readonly unknown[]) => unknown, sql: string, params: readonly unknown[]) {
        count++;
        return tallyRows(next(sql, params), (n) => {
          rows += n;
        });
      },
    }),
  );

  // SQLite has NO codegen path in TypeScript. `buildContextFromConfig` throws for it —
  // "the sqlite dialect is not routed through the async SCP runtime (runtime in-proc path)" — so a TS
  // consumer on SQLite reaches litedbmodel through runtime, and this cell reports that rather than
  // inventing a path the product does not offer.
  if (dialect === 'sqlite') {
    throw new Error(
      'ts-cell: the codegen mode has no SQLite leg — litedbmodel routes SQLite through the runtime in-proc ' +
        'path, not the SCP runtime (src/scp/dbmodel-runtime.ts). Run `runtime` or `sdk` for this dialect.',
    );
  }

  // The read-path de-box knobs the LIBRARY owns (#59): without them `pg` hands back a JS Date and
  // `mysql2` a JS Date for a TIMESTAMP column. They are part of the artifact, not cell convenience —
  // the conformance harness applies exactly these.
  const driverPool =
    dialect === 'postgres'
      ? (configurePgDeboxTypeParsers(pgTypes), new PgPool({ ...PG_CONFIG, max: 4 }))
      : mysql.createPool({ ...MYSQL_CONFIG, ...mysqlDeboxPoolOptions, connectionLimit: 4 });
  const pool =
    dialect === 'postgres'
      ? pgConnectionPool(driverPool as never)
      : mysqlConnectionPool(driverPool as never);
  const rawQuery = (sql: string): Promise<unknown> =>
    dialect === 'postgres' ? (driverPool as PgPool).query(sql) : (driverPool as mysql.Pool).query(sql);
  for (const stmt of setup.schema) await rawQuery(stmt);
  const ctx = new PooledAsyncContext(pool);
  const runtime = new AsyncSqlRuntime({ execAsync: ctx, dialect });
  const ops: Ops =
    dialect === 'postgres'
      ? postgresOps((await import('./behaviors_postgres.js')).bindAsync(runtime))
      : mysqlOps((await import('./behaviors_mysql.js')).bindAsync(runtime));
  return {
    dialect,
    sync: false,
    seed: async () => {
      for (const stmt of [...setup.delete, ...setup.insert]) await rawQuery(stmt);
    },
    run: async (op, it) => {
      const input = resolveInput(setup.inputs, op, it);
      if (!ORM_WRITE_OP_IDS.has(op)) {
        await ops[op](input);
        return;
      }
      await transaction(ctx, () => ops[op](input), {}, dialect);
    },
    close: async () => {
      clearMiddlewares();
      await driverPool.end();
    },
    statements: () => count,
    rows: () => rows,
    resetCounters: () => {
      count = 0;
      rows = 0;
    },
    stopCounting: clearMiddlewares,
  };
}
