/**
 * litedbmodel - PostgreSQL Driver
 *
 * Database driver implementation for PostgreSQL using node-postgres (pg).
 * The pg package is dynamically loaded to make it an optional dependency.
 */

import type { DBConfig, DBDriver, DBDriverOptions, DBConnection, QueryResult, Logger } from './types';
import { defaultLogger } from './types';
import { isConnectionError, guardLeasedClient, guardIdlePoolErrors, acquireCheckedConnection } from '../connection-errors';
import { configurePgDeboxTypeParsers, pgConnectionPool } from '../scp/makesql/pool-executor';
import { renderPlaceholders } from '../scp/makesql/handler';
import { PgStatements, type PgStatement } from './pg-statements';
import { PooledDriver, closeDrivers } from './pooled';
import { isResendableStatement } from '../scp/middleware';
import { resolveTxOptions } from '../scp/tx-options';
import type { AsyncConnectionPool } from '../scp/exec-context';

// pg types (loaded dynamically)
type Pool = import('pg').Pool;
type PoolConfig = import('pg').PoolConfig;
type PoolClient = import('pg').PoolClient;

// ============================================
// Connection Pool Management
// ============================================

/** The PostgreSQL drivers whose pools are open. */
const open: Set<PooledDriver<Pool>> = new Set();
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

/** How long a statement may take. */
function queryTimeoutMillis(config: DBConfig): number {
  return (config.queryTimeout || 30) * 1000;
}

/** May the statements of `config` be prepared? */
function prepares(config: DBConfig): boolean {
  return config.preparedStatements ?? true;
}

/**
 * The options a pool is constructed from.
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
    // The server ends the statement, and with it its locks
    statement_timeout: queryTimeoutMillis(config),
    keepAlive: config.keepAlive,
    keepAliveInitialDelayMillis: config.keepAliveInitialDelayMillis,
  };
}

/**
 * Close all connection pools
 */
export async function closeAllPools(): Promise<void> {
  await closeDrivers(open);
  if (open.size === 0) statements.clear();
}

// ============================================
// Statements
// ============================================

/** The `?`-form SQL of this driver, and the names of the texts that repeat. Cleared when the pools close. */
const statements = new PgStatements('ldb_', (sql) => renderPlaceholders(sql, 'postgres'));

/**
 * The request `pg` runs: named when the text repeats and the connection may prepare statements. `query_timeout` stops
 * waiting for a server that no longer answers.
 */
function pgRequest(q: PgStatement, params: unknown[] | undefined, config: DBConfig): { name?: string; text: string; values?: unknown[]; query_timeout: number } {
  return { name: prepares(config) && !q.isMulti ? q.name : undefined, text: q.convertedSql, values: params, query_timeout: queryTimeoutMillis(config) };
}

// ============================================
// PostgreSQL Connection Wrapper
// ============================================

class PostgresConnection implements DBConnection {
  private readonly settle: ReturnType<typeof guardLeasedClient>;

  /** See {@link PostgresDriver.getConnection}: a pooled connection's SQL must reach the logger too. */
  constructor(private client: PoolClient, private logger: Logger, private config: DBConfig) {
    this.settle = guardLeasedClient(client, logger);
  }

  async query(sql: string, params?: unknown[]): Promise<QueryResult> {
    const q = statements.resolve(sql);
    this.logger.debug(`SQL: ${q.convertedSql}`, params ?? []);
    const result = await this.client.query(pgRequest(q, params, this.config));
    const answer: QueryResult = {
      rows: result.rows as Record<string, unknown>[],
      rowCount: result.rowCount ?? 0,
    };
    if (result.command === 'ROLLBACK') answer.command = result.command;
    return answer;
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
export class PostgresDriver extends PooledDriver<Pool> implements DBDriver {
  readonly name = 'postgres';

  private logger: Logger;

  constructor(options: DBDriverOptions) {
    super(options, open);
    this.logger = options.logger || defaultLogger;
  }

  protected createPool(config: DBConfig): Pool {
    const { Pool } = getPgModule();
    const pool = new Pool(poolOptions(config));
    guardIdlePoolErrors(pool, defaultLogger);
    return pool;
  }

  protected isEnded(pool: Pool): boolean {
    return pool.ending;
  }

  protected connectionsOf(pool: () => Pool, config: DBConfig): AsyncConnectionPool {
    return pgConnectionPool({ connect: () => pool().connect() }, { preparedStatements: prepares(config) });
  }

  /**
   * Execute a read query. After a connection error the statement is re-sent once only when
   * `isResendableStatement` allows it (read-only and calls no function), on a connection that passed the
   * probe of {@link connect} (at most the default `retryLimit` connections are tried); anything else is
   * thrown.
   */
  async execute(sql: string, params: unknown[] = [], onWriter = false): Promise<QueryResult> {
    const pool = onWriter ? this.writer() : this.getPool();
    const q = statements.resolve(sql);
    this.logger.debug(`SQL: ${q.convertedSql}`, params);

    const startTime = Date.now();
    try {
      const result = await pool.query(pgRequest(q, params, this.configOf(pool)));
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
    const pool = this.writer();
    const q = statements.resolve(sql);
    this.logger.debug(`SQL: ${q.convertedSql}`, params);

    const startTime = Date.now();
    try {
      const result = await pool.query(pgRequest(q, params, this.configOf(pool)));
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
    return this.connect(this.writer(), checkAttempts);
  }

  /**
   * Acquire a connection from `pool` — the one acquisition point of the transaction and of the re-send
   * after a connection error. With `checkAttempts` (a retry after a connection error) each connection is
   * probed and a dead one destroyed and replaced, at most that many ({@link acquireCheckedConnection}).
   */
  private async connect(pool: Pool, checkAttempts?: number): Promise<PostgresConnection> {
    const take = async (): Promise<PostgresConnection> => new PostgresConnection(await pool.connect(), this.logger, this.configOf(pool));
    if (checkAttempts === undefined) return take();
    return acquireCheckedConnection(take, (conn, probe) => conn.query(probe), (conn) => conn.release(true), checkAttempts);
  }

  /**
   * Set logger
   */
  setLogger(logger: Logger): void {
    this.logger = logger;
  }
}

/**
 * Create a PostgreSQL driver instance
 */
export function createPostgresDriver(options: DBDriverOptions): PostgresDriver {
  return new PostgresDriver(options);
}
