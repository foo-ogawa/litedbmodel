/**
 * litedbmodel - PostgreSQL Driver
 *
 * Database driver implementation for PostgreSQL using node-postgres (pg).
 * The pg package is dynamically loaded to make it an optional dependency.
 */

import type { DBConfig, DBDriver, DBDriverOptions, DBConnection, QueryResult, Logger } from './types';
import { defaultLogger } from './types';
import { LeasedClientGuard, guardIdlePoolErrors, acquireCheckedConnection, pgInTransaction } from '../connection-errors';
import { configurePgDeboxTypeParsers, pgConnectionOptions, pgJsonAsText, type PgPoolClientLike } from '../scp/makesql/pool-executor';
import { closeEach, writerConfigOf } from '../scp/connection-routing';
import { renderPlaceholders } from '../scp/makesql/handler';
import { closeAfterRequestConnections, requestConnectionTable } from '../RequestScope';
import { scopedQuery, scopedConnection, type ScopedPools } from './scoped';
import { clearPgStatements, PREPARES, queryPg } from './pg-statement';

// pg types (loaded dynamically)
// @implements CONF-8
type Pool = import('pg').Pool;
// @implements CONF-8
type PoolConfig = import('pg').PoolConfig;
// @implements REQ-2, TX-5
type PoolClient = import('pg').PoolClient;

// ============================================
// Connection Pool Management
// ============================================

// @implements CONF-8
const pools: Map<string, Pool> = new Map();
// @implements CONF-7
let pgModule: typeof import('pg') | null = null;

/**
 * Load pg module dynamically
 */
// @implements CONF-7, COL-2
function getPgModule(): typeof import('pg') {
  if (!pgModule) {
    try {
      pgModule = require('pg');
    } catch (_err) {
      throw new Error(
        'PostgreSQL driver requires pg package. Install it with: npm install pg'
      );
    }
    // Read de-box (issue #9): register pg type parsers so the DATE/TIMESTAMP/TIMESTAMPTZ/TIME family
    // arrives as its NATIVE TEXTUAL string (carrying TZ) instead of a TZ-shifted JS Date — the form
    // `materializeCell(_, 'date')` needs. int8 (BIGINT) already arrives as a string on pg. This is a
    // process-global pg setting (pg exposes parsers only at module scope); set ONCE at module load,
    // mirroring the v2 SCP `configurePgDeboxTypeParsers`. Idempotent.
    configurePgDeboxTypeParsers(pgModule!.types);
  }
  return pgModule!;
}

/**
 * The options a pool is constructed from — the ONE derivation both the pool and its cache key read.
 */
// @implements CONF-8, TX-6, CONF-11, CONF-5-1, CONF-5
function poolOptions(config: DBConfig): PoolConfig {
  return {
    // The connection target and the search_path, as the v2 SCP pool-executor sets them.
    ...pgConnectionOptions(config),
    max: config.max ?? 10,
    min: config.minPool ?? 0,
    connectionTimeoutMillis: (config.timeout ?? 30) * 1000,
    idleTimeoutMillis: config.idleTimeoutMillis ?? 10000,
    query_timeout: (config.queryTimeout || 30) * 1000,
    // Server-side limit too: query_timeout alone leaves the statement (and its locks) running
    statement_timeout: (config.queryTimeout || 30) * 1000,
    keepAlive: config.keepAlive,
    keepAliveInitialDelayMillis: config.keepAliveInitialDelayMillis,
  };
}

/**
 * Get pool cache key from config: every option the pool is built from (the credentials included), and whether its
 * connections prepare, so two configs share a pool only when they would build the same one.
 */
// @implements CONF-8
function getPoolKey(config: DBConfig): string {
  // `verifyIdentity` is a function among the options, which JSON leaves out: it is written here.
  return JSON.stringify([poolOptions(config), config.preparedStatements ?? PREPARES, config.postgres?.ssl?.verifyIdentity]);
}

/**
 * Get or create a connection pool
 */
// @implements CONF-8, TX-5-1
function getPool(config: DBConfig): Pool {
  const key = getPoolKey(config);

  let pool = pools.get(key);
  if (!pool) {
    const { Pool } = getPgModule();
    pool = new Pool(poolOptions(config));
    guardIdlePoolErrors(pool, defaultLogger);
    pools.set(key, pool);
  }

  return pool;
}

/**
 * Close a specific pool (after the current request gave its connections back)
 */
// @implements CONF-4
async function closePool(config: DBConfig): Promise<void> {
  const key = getPoolKey(config);
  const pool = pools.get(key);
  if (pool) {
    await closeAfterRequestConnections(() => pool.end());
    pools.delete(key);
  }
}

/**
 * Close all connection pools (after the current request gave its connections back)
 */
// @implements CONF-4
export function closeAllPools(): Promise<void> {
  return closeAfterRequestConnections(async () => {
    const open = [...pools.values()];
    pools.clear();
    clearPgStatements();
    await closeEach(open.map((pool) => () => pool.end()));
  });
}

// ============================================
// PostgreSQL Connection Wrapper
// ============================================

// @implements TX-5, REQ-2
class PostgresConnection implements DBConnection {
  private readonly guard: LeasedClientGuard;

  /** See {@link PostgresDriver.getConnection}: a pooled connection's SQL must reach the logger too. */
  // @implements TX-5, CONF-3
  constructor(private client: PoolClient, private logger: Logger, private readonly prepares: boolean) {
    this.guard = new LeasedClientGuard(client, logger);
    this.guard.lease();
  }

  // @implements SQL-1, TX-13, CONF-3
  async query(sql: string, params?: unknown[], _keys?: undefined, exact = false): Promise<QueryResult> {
    const text = renderPlaceholders(sql, 'postgres');
    this.logger.debug(`SQL: ${text}`, params ?? []);
    const result = await queryPg(this.client, text, params, this.prepares, exact ? pgJsonAsText(this.client) : undefined);
    const answer: QueryResult = {
      rows: result.rows as Record<string, unknown>[],
      rowCount: result.rowCount ?? 0,
    };
    if (result.command === 'ROLLBACK') answer.command = result.command;
    return answer;
  }

  // @implements TX-10-3
  inTransaction(): boolean | undefined {
    return pgInTransaction(this.client as PgPoolClientLike);
  }

  // @implements TX-5, TX-7-2
  release(error?: Error | boolean): void {
    this.client.release(this.guard.settle(error));
  }
}

// ============================================
// PostgreSQL Driver
// ============================================

/**
 * PostgreSQL database driver
 * @internal
 */
// @implements CONF-7, RW-1
export class PostgresDriver implements DBDriver {
  readonly name = 'postgres';

  private pool: Pool;
  private writerPool: Pool | null;
  private config: DBConfig;
  private writerConfig: DBConfig | null;
  private logger: Logger;
  /** The pools as a request that holds its connections takes them ({@link scopedQuery}). */
  private readonly scoped: ScopedPools<Pool>;

  // @implements CONF-7, RW-1, CONF-8
  constructor(options: DBDriverOptions) {
    this.config = options.config;
    this.writerConfig = options.writerConfig ? writerConfigOf(options.config, options.writerConfig) : null;
    this.pool = getPool(options.config);
    this.writerPool = this.writerConfig ? getPool(this.writerConfig) : null;
    this.logger = options.logger || defaultLogger;
    const readerWait = poolOptions(this.config).connectionTimeoutMillis;
    const writerWait = this.writerConfig ? poolOptions(this.writerConfig).connectionTimeoutMillis : readerWait;
    this.scoped = {
      reader: () => this.pool,
      writer: () => this.writerPool || this.pool,
      source: (pool, checkAttempts) => ({
        open: () => this.connect(pool, checkAttempts),
        close: (conn, destroy) => conn.release(destroy || undefined),
        waitMillis: pool === this.pool ? readerWait : writerWait,
      }),
    };
  }

  /**
   * Execute a read query on the current request's connection of the reader pool — of the writer pool
   * with `onWriter`, and once the request used the writer. After a connection error the statement is
   * re-sent once only when `isResendableStatement` allows it (read-only and calls no function), on a
   * connection that passed the probe of {@link connect} (at most the default `retryLimit` connections are
   * tried); anything else is thrown. Outside any request scope it is an `SqlOutsideScopeError`.
   */
  // @implements RW-1, RW-2, TX-8, REQ-1
  async execute(sql: string, params: unknown[] = [], onWriter = false, exact = false): Promise<QueryResult> {
    return scopedQuery(requestConnectionTable(), this, this.scoped, onWriter, sql, params, true, this.logger, undefined, exact);
  }

  /**
   * Execute a write query on the current request's connection of the writer pool (the reader pool when
   * there is no writer pool)
   */
  // @implements RW-1, TX-8
  async executeWrite(sql: string, params: unknown[] = [], _keys?: undefined, exact = false): Promise<QueryResult> {
    return scopedQuery(requestConnectionTable(), this, this.scoped, true, sql, params, false, this.logger, undefined, exact);
  }

  /**
   * Get a connection for transaction (uses writer pool if available)
   */
  // @implements RW-1, TX-11
  async getConnection(checkAttempts?: number): Promise<DBConnection> {
    // Transactions always use writer pool for consistency
    return this.connect(this.writerPool || this.pool, checkAttempts);
  }

  /**
   * The current request's connection of the writer pool (the reader pool when there is no writer pool),
   * held for a transaction until release; the request keeps it to its end. Outside any request scope it
   * is an `SqlOutsideScopeError`.
   */
  // @implements REQ-2, RW-1
  async getRequestConnection(checkAttempts?: number): Promise<DBConnection> {
    return scopedConnection(requestConnectionTable(), this, this.scoped, checkAttempts);
  }

  /**
   * Acquire a connection from `pool` — the one acquisition point of the transaction and of the re-send
   * after a connection error. With `checkAttempts` (a retry after a connection error) each connection is
   * probed and a dead one destroyed and replaced, at most that many ({@link acquireCheckedConnection}).
   */
  // @implements TX-11
  private async connect(pool: Pool, checkAttempts?: number): Promise<PostgresConnection> {
    const { preparedStatements: prepares = PREPARES } = pool === this.pool ? this.config : (this.writerConfig ?? this.config);
    const take = async (): Promise<PostgresConnection> => new PostgresConnection(await pool.connect(), this.logger, prepares);
    if (checkAttempts === undefined) return take();
    return acquireCheckedConnection(take, (conn, probe) => conn.query(probe), (conn) => conn.release(true), checkAttempts);
  }

  /**
   * Close all connections
   */
  // @implements CONF-4
  async close(): Promise<void> {
    await closePool(this.config);
    if (this.writerConfig) {
      await closePool(this.writerConfig);
    }
  }

  /**
   * Set logger
   */
  // @implements CONF-3
  setLogger(logger: Logger): void {
    this.logger = logger;
  }

  /**
   * Get the underlying pool (for backward compatibility)
   */
  // @implements CONF-14
  getPool(): Pool {
    return this.pool;
  }

  /**
   * Get the underlying writer pool
   */
  // @implements RW-1
  getWriterPool(): Pool | null {
    return this.writerPool;
  }
}

/**
 * Create a PostgreSQL driver instance
 */
// @implements CONF-7
export function createPostgresDriver(options: DBDriverOptions): PostgresDriver {
  return new PostgresDriver(options);
}
