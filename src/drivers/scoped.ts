/**
 * litedbmodel - the pooled drivers' statements
 *
 * The PostgreSQL and MySQL drivers run every statement on the current request's connection of their
 * reader or writer pool ({@link import('../RequestScope').ConnectionTable}).
 */

import type { MysqlKeys } from '../scp/makesql/mysql-returning';
import type { DBConnection, Logger, QueryResult } from './types';
import { runHolding, type ConnectionSource, type ConnectionTable } from '../RequestScope';
import { isConnectionError, acquireCheckedConnection } from '../connection-errors';
import { isResendableStatement } from '../scp/raw';
import { resolveTxOptions } from '../scp/tx-options';

/** A driver's reader and writer pools, and how the request's connection of each is taken and given back. */
// @implements RW-1, REQ-2
export interface ScopedPools<P extends object> {
  /** The reader pool (read at each statement: the driver's pool as it is then). */
  reader(): P;
  /** The writer pool (the reader pool when there is none). */
  writer(): P;
  /** The request's connection of `pool`; with `checkAttempts`, taken only once it passed the probe ({@link acquireCheckedConnection}). */
  source(pool: P, checkAttempts?: number): ConnectionSource<DBConnection>;
}

/**
 * Run `sql` on the request's connection of the driver's reader, or of its writer when `toWriter` or the
 * request already used the writer (after the end of the request, on a connection of its own). After a
 * connection error the connection is dropped; a `read` that {@link isResendableStatement} allows is then
 * sent once more, on a connection that passed the probe. A failure is logged to `logger`. `keys`, `exact`: as
 * {@link import('./types').DBConnection.query}.
 */
// @implements RW-1, RW-2, REQ-2, TX-8, TX-11
export async function scopedQuery<P extends object>(
  table: ConnectionTable,
  driver: object,
  pools: ScopedPools<P>,
  toWriter: boolean,
  sql: string,
  params: unknown[],
  read: boolean,
  logger: Logger,
  keys?: MysqlKeys,
  exact?: boolean,
): Promise<QueryResult> {
  const pool = table.route(driver, pools.reader(), pools.writer(), toWriter);
  try {
    return await table.statement(pool, pools.source(pool), sql, (conn) => conn.query(sql, params, keys, exact));
  } catch (error) {
    if (!(error instanceof Error) || !isConnectionError(error) || !read || !isResendableStatement(sql)) {
      logger.error(`Query failed: ${sql}`, error);
      throw error;
    }
    logger.warn(`Connection error, retrying query: ${sql}`);
    try {
      return await table.statement(pool, pools.source(pool, resolveTxOptions().retryLimit), sql, (conn) => conn.query(sql, params, keys, exact));
    } catch (retryError) {
      logger.error(`Retry also failed: ${sql}`, retryError);
      throw retryError;
    }
  }
}

/**
 * The request's connection of the driver's writer, held for a transaction: its statements run one at a
 * time, `release()` ends the hold and `release(error)` drops the connection. `checkAttempts`: as
 * {@link import('./types').DBDriver.getConnection}.
 */
// @implements REQ-2, TX-7-2, TX-11
export function scopedConnection<P extends object>(
  table: ConnectionTable,
  driver: object,
  pools: ScopedPools<P>,
  checkAttempts?: number,
): Promise<DBConnection> {
  const pool = table.route(driver, pools.reader(), pools.writer(), true);
  const source = pools.source(pool);
  const take = async (): Promise<DBConnection> => {
    const held = await table.hold(pool, source);
    const ended = held.conn.transactionEnded;
    return {
      query: (sql, params, keys, exact) => held.serial((conn) => conn.query(sql, params, keys, exact)),
      ...(ended === undefined ? {} : { transactionEnded: (error: unknown) => held.serial(async (conn) => ended.call(conn, error)) }),
      release: (error) => {
        void held.release(!!error);
      },
      holding: (fn) => runHolding(pool, fn),
      commitsFirst: held.conn.commitsFirst,
      inTransaction: () => held.conn.inTransaction?.(),
      kept: held.kept,
    };
  };
  if (checkAttempts === undefined) return take();
  return acquireCheckedConnection(take, (conn, probe) => conn.query(probe), (conn) => conn.release(true), checkAttempts);
}
