/**
 * litedbmodel - the pooled drivers' statements inside a request that holds its connections
 *
 * The PostgreSQL and MySQL drivers run a statement of such a request on the request's connection of their
 * reader or writer pool ({@link import('../RequestScope').ConnectionTable}), instead of taking one from
 * the pool for it.
 */

import type { DBConnection, Logger, QueryResult } from './types';
import { currentlyHeld, runHolding, type ConnectionSource, type ConnectionTable, type HeldConnection } from '../RequestScope';
import { isConnectionError, acquireCheckedConnection, DEFAULT_RETRY_LIMIT } from '../connection-errors';

/** A driver's reader and writer pools, and how the request's connection of each is taken and given back. */
export interface ScopedPools<P extends object> {
  /** The reader pool (read at each statement: the driver's pool as it is then). */
  reader(): P;
  /** The writer pool (the reader pool when there is none). */
  writer(): P;
  /**
   * A connection of `pool`, taken with the pool's `connect` of that moment and given back to the pool on
   * release; with `checkAttempts`, taken only once it passed the probe ({@link acquireCheckedConnection}).
   */
  source(pool: P, checkAttempts?: number): ConnectionSource<DBConnection>;
  /** The driver's own connection for a transaction (`DBDriver.getConnection`), given back to the pool on release. */
  getConnection(checkAttempts?: number): Promise<DBConnection>;
}

/** The connections {@link scopedConnection} returned for a transaction: the pool, and the hold of the request's connection. */
const requestConnections = new WeakMap<DBConnection, { pool: object; held: HeldConnection<DBConnection> }>();

/** Is `conn` a transaction's hold of the current request's connection ({@link scopedConnection})? */
export function isRequestConnection(conn: DBConnection): boolean {
  return requestConnections.has(conn);
}

/**
 * Run `fn` — the body of a transaction on `conn` — so that, when `conn` holds the request's connection of a
 * pool, every statement of the body's async chain on that pool runs on it (another database on the same
 * pool reads inside the transaction), and a transaction of another database on that pool takes a
 * connection of its own.
 */
export function runInRequestConnection<R>(conn: DBConnection, fn: () => R): R {
  const entry = requestConnections.get(conn);
  return entry === undefined ? fn() : runHolding(entry.pool, entry.held as HeldConnection<unknown>, fn);
}

/**
 * Run `sql` on the request's connection of the driver's reader pool, or of its writer pool when `toWriter`
 * or the request already used the writer. Inside a transaction that holds that connection, it runs on the
 * held connection. After a connection error the connection is dropped; a `resendable` statement is then
 * sent once more, on a connection that passed the probe. A failure is logged to `logger`.
 */
export async function scopedQuery<P extends object>(
  table: ConnectionTable,
  pools: ScopedPools<P>,
  toWriter: boolean,
  sql: string,
  params: unknown[],
  resendable: boolean,
  logger: Logger,
): Promise<QueryResult> {
  const pool = table.route(pools.reader(), pools.reader(), pools.writer(), toWriter);
  const held = currentlyHeld(pool) as HeldConnection<DBConnection> | undefined;
  if (held !== undefined) return held.serial((conn) => conn.query(sql, params));
  try {
    return await table.statement(pool, pools.source(pool), (conn) => conn.query(sql, params));
  } catch (error) {
    if (!resendable || !(error instanceof Error) || !isConnectionError(error)) {
      logger.error(`Query failed: ${sql}`, error);
      throw error;
    }
    logger.warn(`Connection error, retrying query: ${sql}`);
    try {
      return await table.statement(pool, pools.source(pool, DEFAULT_RETRY_LIMIT), (conn) => conn.query(sql, params));
    } catch (retryError) {
      logger.error(`Retry also failed: ${sql}`, retryError);
      throw retryError;
    }
  }
}

/**
 * The connection a transaction runs on: the request's connection of the driver's writer pool, held — its
 * statements run one at a time, `release()` ends the hold and `release(error)` drops the connection. A
 * transaction that starts inside another database's transaction holding that connection takes a
 * connection of its own instead, given back to the pool on release. `checkAttempts`: as
 * {@link import('./types').DBDriver.getConnection}.
 */
export function scopedConnection<P extends object>(table: ConnectionTable, pools: ScopedPools<P>, checkAttempts?: number): Promise<DBConnection> {
  const pool = table.route(pools.reader(), pools.reader(), pools.writer(), true);
  if (currentlyHeld(pool) !== undefined) return pools.getConnection(checkAttempts);
  const source = pools.source(pool);
  const take = async (): Promise<DBConnection> => {
    const held = await table.hold(pool, source);
    const conn: DBConnection = {
      query: (sql, params) => held.serial((c) => c.query(sql, params)),
      release: (error) => {
        void held.release(!!error);
      },
    };
    requestConnections.set(conn, { pool, held });
    return conn;
  };
  if (checkAttempts === undefined) return take();
  return acquireCheckedConnection(take, (conn, probe) => conn.query(probe), (conn) => conn.release(true), checkAttempts);
}

/**
 * Wait at most `waitMillis` for `pending` (a connection being taken from a pool that bounds no such wait
 * itself); a connection that arrives after that is given back. `undefined` or `0` ⇒ no bound.
 */
export function withinConnectWait(pending: Promise<DBConnection>, waitMillis: number | undefined): Promise<DBConnection> {
  if (waitMillis === undefined || waitMillis <= 0) return pending;
  return new Promise<DBConnection>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.then((late) => late.release(), () => undefined);
      reject(new Error(`timeout exceeded when trying to get a connection (${waitMillis} ms)`));
    }, waitMillis);
    pending.then(
      (conn) => { clearTimeout(timer); resolve(conn); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}
