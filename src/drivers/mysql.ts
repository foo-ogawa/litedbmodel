/**
 * litedbmodel - MySQL Driver
 *
 * Database driver implementation for MySQL using mysql2.
 * The mysql2 package is dynamically loaded to make it an optional dependency.
 */

import type { DBConfig, DBDriver, DBDriverOptions, DBConnection, QueryResult, Logger } from './types';
import { defaultLogger } from './types';
import { acquireCheckedConnection } from '../connection-errors';
import { resolveTxOptions } from '../scp/tx-options';
import { closeWhenIdle, mysqlConnectionOptions, mysqlConnectionPool, mysqlTransactionEnded, runMysqlStatement, takeMysqlConnection, type MysqlQueryLike } from '../scp/makesql/pool-executor';
import { buildMysqlReselect } from '../scp/makesql/mysql-returning';
import { resolveConnectionConfig, sessionStatements } from '../scp/connection-routing';
import { PooledDriver, closeDrivers, maySendAgain } from './pooled';
import type { AsyncConnectionPool } from '../scp/exec-context';

// mysql2 types (loaded dynamically)
interface Mysql2Pool {
  getConnection(): Promise<Mysql2PoolConnection>;
  query(sql: string, values?: unknown[]): Promise<[unknown[], unknown]>;
  end(): Promise<void>;
  /** A connection became idle, or stopped being idle. */
  on(event: 'release' | 'acquire', listener: (conn: { destroy(): void }) => void): unknown;
  /** The pool behind the promise API. */
  readonly pool?: { readonly _closed?: boolean };
}

interface Mysql2PoolConnection {
  /** The server connection behind this handle. */
  readonly connection?: object;
  query: MysqlQueryLike['query'];
  release(): void;
  destroy(): void;
}

interface Mysql2Module {
  createPool(config: Record<string, unknown>): Mysql2Pool;
}

// ============================================
// Connection Pool Management
// ============================================

/** The MySQL drivers whose pools are open. */
const open: Set<PooledDriver<Mysql2Pool>> = new Set();
let mysql2Module: Mysql2Module | null = null;

/**
 * Load mysql2 module dynamically
 */
function getMysql2Module(): Mysql2Module {
  if (!mysql2Module) {
    try {
      // Use mysql2/promise for async/await support
      mysql2Module = require('mysql2/promise') as Mysql2Module;
    } catch (_err) {
      throw new Error(
        'MySQL driver requires mysql2 package. Install it with: npm install mysql2'
      );
    }
  }
  return mysql2Module;
}

/** How long getting a connection may take. */
function connectTimeoutMillis(config: DBConfig): number {
  return (config.timeout || 30) * 1000;
}

/**
 * The options a pool is constructed from.
 */
function poolOptions(config: DBConfig): Record<string, unknown> {
  return {
    // The connection target, `DBConfig.mysql2` and the read de-box, as the v2 SCP pool-executor sets them.
    ...mysqlConnectionOptions(config),
    waitForConnections: true,
    connectionLimit: config.max || 10,
    connectTimeout: connectTimeoutMillis(config),
    // mysql2 keeps connections alive unless it is told otherwise
    ...(config.keepAlive !== undefined ? { enableKeepAlive: config.keepAlive } : {}),
    ...(config.keepAliveInitialDelayMillis !== undefined ? { keepAliveInitialDelay: config.keepAliveInitialDelayMillis } : {}),
  };
}

/**
 * Close all connection pools
 */
export async function closeAllMysqlPools(): Promise<void> {
  await closeDrivers(open);
}

// ============================================
// Parameter Conversion
// ============================================

/**
 * Convert parameters to MySQL-compatible types
 * - boolean -> 0/1 (MySQL doesn't have true boolean type in older versions)
 */
function convertParams(params: unknown[]): unknown[] {
  return params.map((param) => {
    if (param === undefined) {
      return null;
    }
    // MySQL handles boolean as TINYINT(1), but node mysql2 converts automatically
    // Keep boolean as is for mysql2
    return param;
  });
}

/**
 * Convert ON CONFLICT syntax to MySQL ON DUPLICATE KEY syntax
 */
function convertOnConflictToMysql(sql: string): string {
  // Convert: ON CONFLICT (col) DO NOTHING
  // To: ON DUPLICATE KEY UPDATE col = col (no-op)
  const doNothingMatch = sql.match(/ON CONFLICT\s*\(([^)]+)\)\s*DO NOTHING/i);
  if (doNothingMatch) {
    const conflictCol = doNothingMatch[1].trim().split(',')[0].trim();
    return sql.replace(doNothingMatch[0], `ON DUPLICATE KEY UPDATE ${conflictCol} = ${conflictCol}`);
  }

  // Convert: ON CONFLICT (col) DO UPDATE SET col1 = EXCLUDED.col1, col2 = EXCLUDED.col2
  // To: ON DUPLICATE KEY UPDATE col1 = VALUES(col1), col2 = VALUES(col2)
  const doUpdateMatch = sql.match(/ON CONFLICT\s*\([^)]+\)\s*DO UPDATE SET\s+(.+?)(?:\s+RETURNING|$)/i);
  if (doUpdateMatch) {
    const setClause = doUpdateMatch[1];
    // Replace EXCLUDED.column with VALUES(column)
    const mysqlSetClause = setClause.replace(/EXCLUDED\.(\w+)/g, 'VALUES($1)');
    const fullMatch = sql.match(/ON CONFLICT\s*\([^)]+\)\s*DO UPDATE SET\s+.+?(?=\s+RETURNING|$)/i);
    if (fullMatch) {
      return sql.replace(fullMatch[0], `ON DUPLICATE KEY UPDATE ${mysqlSetClause}`);
    }
  }

  return sql;
}

/**
 * Run one statement on one connection and shape its result. A write that declares a `RETURNING`, which
 * MySQL does not parse, runs through the emulation of the SCP connection adapter ({@link runMysqlStatement}).
 */
async function runMysql(conn: MysqlQueryLike, sql: string, params: unknown[]): Promise<QueryResult> {
  const result = await runMysqlStatement(conn, sql, params, buildMysqlReselect(sql));
  if (Array.isArray(result)) {
    const rows = result as Record<string, unknown>[];
    return { rows, rowCount: rows.length };
  }
  return { rows: [], rowCount: (result as { affectedRows?: number } | undefined)?.affectedRows ?? 0 };
}

/** The server connections whose session carries the settings of their pool. */
const configured = new WeakSet<object>();

/** The likely reason that no connection of a pool becomes free. */
const SECOND_CONNECTION = 'A transaction may be waiting for a second connection of the same pool.';

/** Take a connection of `pool`, whose session carries the settings of `config`. */
function takeConnection(pool: Mysql2Pool, config: DBConfig): Promise<Mysql2PoolConnection> {
  const taken = takeMysqlConnection(pool, connectTimeoutMillis(config), SECOND_CONNECTION);
  return config.queryTimeout ? taken.then((conn) => limitStatements(conn, config.queryTimeout! * 1000)) : taken;
}

/** Give the session of a connection its statement limit, once per server connection. */
async function limitStatements(conn: Mysql2PoolConnection, queryTimeout: number): Promise<Mysql2PoolConnection> {
  // mysql2 wraps the server connection anew each time it is taken
  const server = conn.connection ?? conn;
  if (configured.has(server)) return conn;
  try {
    for (const statement of sessionStatements(resolveConnectionConfig({ driver: 'mysql', queryTimeout }))) await conn.query(statement);
  } catch (error) {
    conn.destroy();
    throw error;
  }
  configured.add(server);
  return conn;
}

// ============================================
// MySQL Connection Wrapper
// ============================================

class MysqlConnection implements DBConnection {
  /** See {@link MysqlDriver.getConnection}: a pooled connection's SQL must reach the logger too. */
  constructor(private connection: Mysql2PoolConnection, private logger: Logger) {}

  async query(sql: string, params?: unknown[]): Promise<QueryResult> {
    // Handle MySQL-specific conversions
    const convertedSql = convertOnConflictToMysql(sql);
    this.logger.debug(`SQL: ${convertedSql}`, params ?? []);
    return runMysql(this.connection, convertedSql, convertParams(params || []));
  }

  transactionEnded(error: unknown): Promise<boolean> {
    return mysqlTransactionEnded(this.connection, error);
  }

  // @implements FR-503
  release(error?: Error | boolean): void {
    if (error) {
      this.connection.destroy();
    } else {
      this.connection.release();
    }
  }
}

// ============================================
// MySQL Driver
// ============================================

/**
 * MySQL database driver
 */
export class MysqlDriver extends PooledDriver<Mysql2Pool> implements DBDriver {
  readonly name = 'mysql';

  private logger: Logger;

  constructor(options: DBDriverOptions) {
    super(options, open);
    this.logger = options.logger || defaultLogger;
  }

  protected createPool(config: DBConfig): Mysql2Pool {
    const pool = getMysql2Module().createPool(poolOptions(config));
    if (config.idleTimeoutMillis) closeWhenIdle(pool, config.idleTimeoutMillis);
    return pool;
  }

  protected isEnded(pool: Mysql2Pool): boolean {
    return pool.pool?._closed === true;
  }

  protected connectionsOf(pool: () => Mysql2Pool, config: DBConfig): AsyncConnectionPool {
    return mysqlConnectionPool({ getConnection: () => takeConnection(pool(), config) });
  }

  /**
   * Execute a read query. After a connection error the statement is re-sent once only when
   * {@link maySendAgain} allows it (read-only and calls no function), on a connection that passed the
   * probe of {@link connect} (at most the default `retryLimit` connections are tried); anything else is
   * thrown.
   */
  async execute(sql: string, params: unknown[] = [], onWriter = false): Promise<QueryResult> {
    const pool = onWriter ? this.writer() : this.getPool();
    // Handle MySQL-specific conversions
    const convertedSql = convertOnConflictToMysql(sql);
    const convertedParams = convertParams(params);
    this.logger.debug(`SQL: ${convertedSql}`, convertedParams);

    const startTime = Date.now();
    try {
      const result = await this.runOnPool(pool, convertedSql, convertedParams);
      this.logger.debug(`Query completed in ${Date.now() - startTime}ms, rows: ${result.rows.length}, affected: ${result.rowCount}`);
      return result;
    } catch (error) {
      if (maySendAgain(error, sql)) {
        this.logger.warn(`Connection error, retrying query: ${convertedSql}`);
        let conn: MysqlConnection | undefined;
        try {
          conn = await this.connect(pool, resolveTxOptions().retryLimit);
          const result = await conn.query(sql, params);
          conn.release();
          this.logger.debug(`Retry succeeded in ${Date.now() - startTime}ms, rows: ${result.rows.length}, affected: ${result.rowCount}`);
          return result;
        } catch (retryError) {
          conn?.release(retryError as Error);
          this.logger.error(`Retry also failed: ${convertedSql}`, retryError);
          throw retryError;
        }
      }
      this.logger.error(`Query failed: ${convertedSql}`, error);
      throw error;
    }
  }

  /**
   * Execute a write query (uses writer pool if available)
   */
  async executeWrite(sql: string, params: unknown[] = []): Promise<QueryResult> {
    const pool = this.writer();
    // Handle MySQL-specific conversions
    const convertedSql = convertOnConflictToMysql(sql);
    const convertedParams = convertParams(params);
    this.logger.debug(`SQL: ${convertedSql}`, convertedParams);

    const startTime = Date.now();
    try {
      const result = await this.runOnPool(pool, convertedSql, convertedParams);
      this.logger.debug(`Write completed in ${Date.now() - startTime}ms, rows: ${result.rows.length}, affected: ${result.rowCount}`);
      return result;
    } catch (error) {
      this.logger.error(`Write failed: ${convertedSql}`, error);
      throw error;
    }
  }

  /**
   * Run one statement on a connection of `pool` and give it back.
   */
  private async runOnPool(pool: Mysql2Pool, sql: string, params: unknown[]): Promise<QueryResult> {
    const conn = await takeConnection(pool, this.configOf(pool));
    try {
      return await runMysql(conn, sql, params);
    } finally {
      conn.release();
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
  private async connect(pool: Mysql2Pool, checkAttempts?: number): Promise<MysqlConnection> {
    const take = async (): Promise<MysqlConnection> => new MysqlConnection(await takeConnection(pool, this.configOf(pool)), this.logger);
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
 * Create a MySQL driver instance
 */
export function createMysqlDriver(options: DBDriverOptions): MysqlDriver {
  return new MysqlDriver(options);
}
