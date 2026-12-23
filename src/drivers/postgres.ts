/**
 * litedbmodel - PostgreSQL Driver
 *
 * Database driver implementation for PostgreSQL using node-postgres (pg).
 * The pg package is dynamically loaded to make it an optional dependency.
 */

import type { DBConfig, DBDriver, DBDriverOptions, DBConnection, QueryResult, Logger } from './types';
import { defaultLogger } from './types';
import { isConnectionError, guardLeasedClient, guardIdlePoolErrors, acquireCheckedConnection } from '../connection-errors';
import { configurePgDeboxTypeParsers } from '../scp/makesql/pool-executor';
import { renderPlaceholders } from '../scp/makesql/handler';
import { PgStatements, type PgStatement } from './pg-statements';
import { isResendableStatement } from '../scp/middleware';
import { resolveTxOptions } from '../scp/tx-options';

// pg types (loaded dynamically)
type Pool = import('pg').Pool;
type PoolConfig = import('pg').PoolConfig;
type PoolClient = import('pg').PoolClient;

// ============================================
// Connection Pool Management
// ============================================

const pools: Map<string, Pool> = new Map();
let pgModule: typeof import('pg') | null = null;

/**
 * Load pg module dynamically
 */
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
function poolOptions(config: DBConfig): PoolConfig {
  return {
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    max: config.max || 10,
    connectionTimeoutMillis: (config.timeout || 30) * 1000,
    idleTimeoutMillis: config.idleTimeoutMillis ?? 10000,
    query_timeout: (config.queryTimeout || 30) * 1000,
    // Server-side limit too: query_timeout alone leaves the statement (and its locks) running
    statement_timeout: (config.queryTimeout || 30) * 1000,
    keepAlive: config.keepAlive,
    keepAliveInitialDelayMillis: config.keepAliveInitialDelayMillis,
  };
}

/**
 * Get pool cache key from config: every option the pool is built from (the credentials included), so two
 * configs share a pool only when they would build the same one.
 */
function getPoolKey(config: DBConfig): string {
  return JSON.stringify(poolOptions(config));
}

/**
 * Get or create a connection pool
 */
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
 * Close a specific pool
 */
async function closePool(config: DBConfig): Promise<void> {
  const key = getPoolKey(config);
  const pool = pools.get(key);
  if (pool) {
    await pool.end();
    pools.delete(key);
  }
}

/**
 * Close all connection pools
 */
export async function closeAllPools(): Promise<void> {
  for (const pool of pools.values()) {
    await pool.end();
  }
  pools.clear();
  statements.clear();
}

// ============================================
// Statements
// ============================================

/** The `?`-form SQL of this driver, and the names of the texts that repeat. Cleared when the pools close. */
const statements = new PgStatements('ldb_', (sql) => renderPlaceholders(sql, 'postgres'));

/** The request `pg` runs: named when the text repeats and the connection may prepare statements. */
function pgRequest(q: PgStatement, params: unknown[] | undefined, prepare: boolean): { name?: string; text: string; values?: unknown[] } {
  return { name: prepare ? q.name : undefined, text: q.convertedSql, values: params };
}

// ============================================
// PostgreSQL Connection Wrapper
// ============================================

class PostgresConnection implements DBConnection {
  private readonly settle: ReturnType<typeof guardLeasedClient>;

  /** See {@link PostgresDriver.getConnection}: a pooled connection's SQL must reach the logger too. */
  constructor(private client: PoolClient, private logger: Logger, private prepare: boolean) {
    this.settle = guardLeasedClient(client, logger);
  }

  async query(sql: string, params?: unknown[]): Promise<QueryResult> {
    const q = statements.resolve(sql);
    this.logger.debug(`SQL: ${q.convertedSql}`, params ?? []);
    const result = q.isMulti
      ? await this.client.query(q.convertedSql, params)
      : await this.client.query(pgRequest(q, params, this.prepare));
    return {
      rows: result.rows as Record<string, unknown>[],
      rowCount: result.rowCount ?? 0,
    };
  }

  release(error?: Error | boolean): void {
    this.client.release(this.settle(error));
  }
}

// ============================================
// PostgreSQL Driver
// ============================================

/**
 * PostgreSQL database driver
 * @internal
 */
export class PostgresDriver implements DBDriver {
  readonly name = 'postgres';

  private pool: Pool;
  private writerPool: Pool | null;
  private config: DBConfig;
  private writerConfig: DBConfig | null;
  private logger: Logger;

  constructor(options: DBDriverOptions) {
    this.config = options.config;
    this.writerConfig = options.writerConfig || null;
    this.pool = getPool(options.config);
    this.writerPool = options.writerConfig ? getPool(options.writerConfig) : null;
    this.logger = options.logger || defaultLogger;
  }

  /** Whether statements on `pool` may be prepared. The writer follows the main config unless its own says. */
  private prepares(pool: Pool): boolean {
    const own = pool === this.writerPool ? this.writerConfig?.preparedStatements : undefined;
    return own ?? this.config.preparedStatements ?? true;
  }

  /**
   * Execute a read query. After a connection error the statement is re-sent once only when
   * `isResendableStatement` allows it (read-only and calls no function), on a connection that passed the
   * probe of {@link connect} (at most the default `retryLimit` connections are tried); anything else is
   * thrown.
   */
  async execute(sql: string, params: unknown[] = [], onWriter = false): Promise<QueryResult> {
    const pool = onWriter ? (this.writerPool || this.pool) : this.pool;
    const q = statements.resolve(sql);
    this.logger.debug(`SQL: ${q.convertedSql}`, params);

    const startTime = Date.now();
    try {
      const result = q.isMulti
        ? await pool.query(q.convertedSql, params)
        : await pool.query(pgRequest(q, params, this.prepares(pool)));
      const duration = Date.now() - startTime;
      this.logger.debug(`Query completed in ${duration}ms, rows: ${result.rowCount}`);
      return {
        rows: result.rows as Record<string, unknown>[],
        rowCount: result.rowCount ?? 0,
      };
    } catch (error) {
      if (isConnectionError(error as Error) && isResendableStatement(sql)) {
        this.logger.warn(`Connection error, retrying query: ${q.convertedSql}`);
        let conn: PostgresConnection | undefined;
        try {
          conn = await this.connect(pool, resolveTxOptions().retryLimit);
          const result = await conn.query(sql, params);
          conn.release();
          this.logger.debug(`Retry succeeded in ${Date.now() - startTime}ms, rows: ${result.rowCount}`);
          return result;
        } catch (retryError) {
          conn?.release(retryError as Error);
          this.logger.error(`Retry also failed: ${q.convertedSql}`, retryError);
          throw retryError;
        }
      }
      this.logger.error(`Query failed: ${q.convertedSql}`, error);
      throw error;
    }
  }

  /**
   * Execute a write query (uses writer pool if available)
   */
  async executeWrite(sql: string, params: unknown[] = []): Promise<QueryResult> {
    const conn = this.writerPool || this.pool;
    const q = statements.resolve(sql);
    this.logger.debug(`SQL: ${q.convertedSql}`, params);

    const startTime = Date.now();
    try {
      const result = q.isMulti
        ? await conn.query(q.convertedSql, params)
        : await conn.query(pgRequest(q, params, this.prepares(conn)));
      const duration = Date.now() - startTime;
      this.logger.debug(`Write completed in ${duration}ms, rows: ${result.rowCount}`);
      return {
        rows: result.rows as Record<string, unknown>[],
        rowCount: result.rowCount ?? 0,
      };
    } catch (error) {
      this.logger.error(`Write failed: ${q.convertedSql}`, error);
      throw error;
    }
  }

  /**
   * Get a connection for transaction (uses writer pool if available)
   */
  async getConnection(checkAttempts?: number): Promise<DBConnection> {
    // Transactions always use writer pool for consistency
    return this.connect(this.writerPool || this.pool, checkAttempts);
  }

  /**
   * Acquire a connection from `pool` — the one acquisition point of the transaction and of the re-send
   * after a connection error. With `checkAttempts` (a retry after a connection error) each connection is
   * probed and a dead one destroyed and replaced, at most that many ({@link acquireCheckedConnection}).
   */
  private async connect(pool: Pool, checkAttempts?: number): Promise<PostgresConnection> {
    const take = async (): Promise<PostgresConnection> => new PostgresConnection(await pool.connect(), this.logger, this.prepares(pool));
    if (checkAttempts === undefined) return take();
    return acquireCheckedConnection(take, (conn, probe) => conn.query(probe), (conn) => conn.release(true), checkAttempts);
  }

  /**
   * Close all connections
   */
  async close(): Promise<void> {
    await closePool(this.config);
    if (this.writerConfig) {
      await closePool(this.writerConfig);
    }
  }

  /**
   * Set logger
   */
  setLogger(logger: Logger): void {
    this.logger = logger;
  }

  /**
   * Get the underlying pool (for backward compatibility)
   */
  getPool(): Pool {
    return this.pool;
  }

  /**
   * Get the underlying writer pool
   */
  getWriterPool(): Pool | null {
    return this.writerPool;
  }
}

/**
 * Create a PostgreSQL driver instance
 */
export function createPostgresDriver(options: DBDriverOptions): PostgresDriver {
  return new PostgresDriver(options);
}
