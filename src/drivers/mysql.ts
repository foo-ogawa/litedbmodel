/**
 * litedbmodel - MySQL Driver
 *
 * Database driver implementation for MySQL using mysql2.
 * The mysql2 package is dynamically loaded to make it an optional dependency.
 */

import type { DBConfig, DBDriver, DBDriverOptions, DBConnection, QueryResult, Logger } from './types';
import { defaultLogger } from './types';
import { acquireCheckedConnection, waitForConnection } from '../connection-errors';
import { mysqlConnectionOptions, mysqlReader, mysqlStatement, mysqlTransactionEnded, closeWhenIdle, takeMysqlConnection, type MysqlQueryConfig, type MysqlQueryLike } from '../scp/makesql/pool-executor';
import type { MysqlKeys } from '../scp/makesql/mysql-returning';
import { closeEach, resolveConnectionConfig, sessionStatements, writerConfigOf } from '../scp/connection-routing';
import { toConnectionConfig } from '../scp/dbmodel-runtime';
import { closeAfterRequestConnections, requestConnectionTable } from '../RequestScope';
import { scopedQuery, scopedConnection, type ScopedPools } from './scoped';

// mysql2 types (loaded dynamically)
// @implements CONF-8, CONF-11
interface Mysql2Pool {
  getConnection(): Promise<Mysql2PoolConnection>;
  end(): Promise<void>;
  on(event: 'release' | 'acquire', listener: (conn: { destroy(): void }) => void): unknown;
}

// @implements REQ-2
interface Mysql2PoolConnection {
  /** The server connection behind this handle. */
  readonly connection?: object;
  query(sql: string | MysqlQueryConfig, values?: unknown[]): Promise<[unknown[], unknown]>;
  release(): void;
  destroy(): void;
}

// @implements CONF-1
interface Mysql2Module {
  createPool(config: Record<string, unknown>): Mysql2Pool;
}

// ============================================
// Connection Pool Management
// ============================================

// @implements CONF-8
const pools: Map<string, Mysql2Pool> = new Map();
// @implements CONF-1
let mysql2Module: Mysql2Module | null = null;

/**
 * Load mysql2 module dynamically
 */
// @implements CONF-1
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

/**
 * The options a pool is constructed from — the ONE derivation both the pool and its cache key read.
 */
// @implements CONF-8, CONF-2
function poolOptions(config: DBConfig): Record<string, unknown> {
  return {
    // The connection target, `DBConfig.mysql2` and the read de-box, as the v2 SCP pool-executor sets them.
    ...mysqlConnectionOptions(config),
    waitForConnections: true,
    connectionLimit: config.max ?? 10,
    connectTimeout: (config.timeout ?? 30) * 1000,
  };
}

/** The milliseconds an unused connection of the pool stays open (`DBConfig.idleTimeoutMillis`, 10000 by default; 0: it stays open). */
// @implements CONF-11
function idleMillis(config: DBConfig): number {
  return config.idleTimeoutMillis ?? 10000;
}

/**
 * Get pool cache key from config: every option the pool is built from (the credentials included), its idle
 * timeout and the statements its sessions run, so two configs share a pool only when they would build the
 * same one.
 */
// @implements CONF-8, CONF-11
function getPoolKey(config: DBConfig, session: readonly string[]): string {
  return JSON.stringify([poolOptions(config), idleMillis(config), session]);
}

/**
 * Get or create a connection pool
 */
// @implements CONF-8, CONF-11
function getPool(config: DBConfig, session: readonly string[]): Mysql2Pool {
  const key = getPoolKey(config, session);

  let pool = pools.get(key);
  if (!pool) {
    const mysql2 = getMysql2Module();
    pool = mysql2.createPool(poolOptions(config));
    const idle = idleMillis(config);
    if (idle > 0) closeWhenIdle(pool, idle);
    pools.set(key, pool);
  }

  return pool;
}

/**
 * Close a specific pool (after the current request gave its connections back)
 */
// @implements CONF-4
async function closePool(config: DBConfig, session: readonly string[]): Promise<void> {
  const key = getPoolKey(config, session);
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
export function closeAllMysqlPools(): Promise<void> {
  return closeAfterRequestConnections(async () => {
    const open = [...pools.values()];
    pools.clear();
    await closeEach(open.map((pool) => () => pool.end()));
  });
}

// ============================================
// Parameter Conversion
// ============================================

/**
 * Convert parameters to MySQL-compatible types
 * - boolean -> 0/1 (MySQL doesn't have true boolean type in older versions)
 */
// @implements COL-8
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
// @implements CRUD-5, CRUD-5-1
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
 * Run one statement on a mysql2 connection and shape its result, through the statement sender the SCP connection
 * adapter uses too ({@link mysqlStatement}). `keys`: as {@link DBConnection.query}.
 */
// @implements RAW-2, RAW-2-2, CRUD-4-1
async function runMysql(sql: string, params: unknown[], conn: MysqlQueryLike, keys: MysqlKeys | undefined): Promise<QueryResult> {
  const answer = await mysqlStatement(sql, params, keys, conn);
  if ('rows' in answer) {
    const rows = answer.rows as Record<string, unknown>[];
    return { rows, rowCount: rows.length };
  }
  return { rows: [], rowCount: answer.changes };
}

// ============================================
// MySQL Connection Wrapper
// ============================================

// @implements TX-7, REQ-2
class MysqlConnection implements DBConnection {
  // @implements TX-10-3
  readonly commitsFirst = true;

  /** See {@link MysqlDriver.getConnection}: a pooled connection's SQL must reach the logger too. */
  // @implements TX-7, CONF-3
  constructor(private connection: Mysql2PoolConnection, private logger: Logger) {}

  // @implements TX-7, CONF-3
  async query(sql: string, params?: unknown[], keys?: MysqlKeys, exact = false): Promise<QueryResult> {
    // Handle MySQL-specific conversions
    const convertedSql = convertOnConflictToMysql(sql);
    this.logger.debug(`SQL: ${convertedSql}`, params ?? []);
    return runMysql(convertedSql, convertParams(params || []), mysqlReader(this.connection, exact), keys);
  }

  // @implements TX-13
  transactionEnded(error: unknown): Promise<boolean> {
    return mysqlTransactionEnded(this.connection, error);
  }

  // @implements TX-7-2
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
// @implements CONF-1, RW-1
export class MysqlDriver implements DBDriver {
  readonly name = 'mysql';

  private pool: Mysql2Pool;
  private writerPool: Mysql2Pool | null;
  private config: DBConfig;
  private writerConfig: DBConfig | null;
  private logger: Logger;
  /** The statements a session of each pool runs: the ones the SCP pool of the same config runs. */
  private readonly session: readonly string[];
  private readonly writerSession: readonly string[];
  /** The milliseconds a wait for a connection of each pool lasts at most; 0: no limit. */
  private readonly wait: number;
  private readonly writerWait: number;
  /** The pools as a request that holds its connections takes them ({@link scopedQuery}). */
  private readonly scoped: ScopedPools<Mysql2Pool>;

  // @implements RW-1, CONF-8, CONF-10
  constructor(options: DBDriverOptions) {
    this.config = options.config;
    this.writerConfig = options.writerConfig ? writerConfigOf(options.config, options.writerConfig) : null;
    const sessionOf = (config: DBConfig) => sessionStatements(resolveConnectionConfig({ ...toConnectionConfig(config), driver: 'mysql' }));
    this.session = sessionOf(options.config);
    this.writerSession = this.writerConfig ? sessionOf(this.writerConfig) : this.session;
    this.wait = poolOptions(this.config).connectTimeout as number;
    this.writerWait = this.writerConfig ? (poolOptions(this.writerConfig).connectTimeout as number) : this.wait;
    this.pool = getPool(options.config, this.session);
    this.writerPool = this.writerConfig ? getPool(this.writerConfig, this.writerSession) : null;
    this.logger = options.logger || defaultLogger;
    this.scoped = {
      reader: () => this.pool,
      writer: () => this.writerPool || this.pool,
      source: (pool, checkAttempts) => ({
        open: () => this.connect(pool, checkAttempts),
        close: (conn, destroy) => conn.release(destroy || undefined),
        waitMillis: pool === this.pool ? this.wait : this.writerWait,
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
   * there is no writer pool). `keys`: as {@link DBConnection.query}.
   */
  // @implements RW-1, TX-8, CRUD-4-1
  async executeWrite(sql: string, params: unknown[] = [], keys?: MysqlKeys, exact = false): Promise<QueryResult> {
    return scopedQuery(requestConnectionTable(), this, this.scoped, true, sql, params, false, this.logger, keys, exact);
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
   * Acquire a connection from `pool` — the one acquisition point of the requests, of the transaction and of the
   * re-send after a connection error. mysql2 waits for a free connection without limit: the wait is bounded here.
   * With `checkAttempts` (a retry after a connection error) each connection is probed and a dead one destroyed and
   * replaced, at most that many ({@link acquireCheckedConnection}).
   */
  // @implements TX-11, CONF-8
  private async connect(pool: Mysql2Pool, checkAttempts?: number): Promise<MysqlConnection> {
    const take = async (): Promise<MysqlConnection> => {
      const [session, wait] = pool === this.pool ? [this.session, this.wait] : [this.writerSession, this.writerWait];
      return new MysqlConnection(await waitForConnection(takeMysqlConnection(pool, session), wait, (late) => late.release()), this.logger);
    };
    if (checkAttempts === undefined) return take();
    return acquireCheckedConnection(take, (conn, probe) => conn.query(probe), (conn) => conn.release(true), checkAttempts);
  }

  /**
   * Close all connections
   */
  // @implements CONF-4
  async close(): Promise<void> {
    await closePool(this.config, this.session);
    if (this.writerConfig) {
      await closePool(this.writerConfig, this.writerSession);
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
   * Get the underlying pool (for advanced use)
   */
  // @implements CONF-14
  getPool(): Mysql2Pool {
    return this.pool;
  }

  /**
   * Get the underlying writer pool
   */
  // @implements RW-1
  getWriterPool(): Mysql2Pool | null {
    return this.writerPool;
  }
}

/**
 * Create a MySQL driver instance
 */
// @implements CONF-1
export function createMysqlDriver(options: DBDriverOptions): MysqlDriver {
  return new MysqlDriver(options);
}

