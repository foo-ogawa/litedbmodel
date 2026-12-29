/**
 * litedbmodel - MySQL Driver
 *
 * Database driver implementation for MySQL using mysql2.
 * The mysql2 package is dynamically loaded to make it an optional dependency.
 */

import type { DBConfig, DBDriver, DBDriverOptions, DBConnection, QueryResult, Logger } from './types';
import { defaultLogger } from './types';
import { isConnectionError, isResendableStatement, acquireCheckedConnection, DEFAULT_RETRY_LIMIT } from '../connection-errors';
import { closeAfterRequestConnections, currentConnectionTable, currentRequestUsedWriter, type ConnectionTable } from '../RequestScope';
import { scopedQuery, scopedConnection, withinConnectWait, type ScopedPools } from './scoped';

// mysql2 types (loaded dynamically)
interface Mysql2Pool {
  getConnection(): Promise<Mysql2PoolConnection>;
  query(sql: string, values?: unknown[]): Promise<[unknown[], unknown]>;
  end(): Promise<void>;
}

interface Mysql2PoolConnection {
  query(sql: string, values?: unknown[]): Promise<[unknown[], unknown]>;
  release(): void;
  destroy(): void;
}

interface Mysql2Module {
  createPool(config: {
    host?: string;
    port?: number;
    database: string;
    user?: string;
    password?: string;
    waitForConnections?: boolean;
    connectionLimit?: number;
    connectTimeout?: number;
    idleTimeout?: number;
    supportBigNumbers?: boolean;
    ssl?: string | object;
    serverPublicKey?: string | Buffer;
    allowPublicKeyRetrieval?: boolean;
  }): Mysql2Pool;
}

// ============================================
// Connection Pool Management
// ============================================

const pools: Map<string, Mysql2Pool> = new Map();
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

/**
 * The options a pool is opened with, read by both the pool and its cache key.
 */
function poolOptions(config: DBConfig): Parameters<Mysql2Module['createPool']>[0] {
  const { ssl, serverPublicKey, allowPublicKeyRetrieval } = config.mysql2 ?? {};
  return {
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    waitForConnections: true,
    connectionLimit: config.max || 10,
    connectTimeout: (config.timeout || 30) * 1000,
    idleTimeout: config.idleTimeoutMillis ?? 10000,
    // An integer that a number does not hold is read as its text, not as its neighbour.
    supportBigNumbers: true,
    // Copied: mysql2 writes `rejectUnauthorized` into the object it is given.
    ...(ssl !== undefined ? { ssl: typeof ssl === 'string' ? ssl : { ...ssl } } : {}),
    ...(serverPublicKey !== undefined ? { serverPublicKey } : {}),
    ...(allowPublicKeyRetrieval !== undefined ? { allowPublicKeyRetrieval } : {}),
  };
}

/**
 * Cache key of a pool: all of its options, so that only configurations opening the same pool share one.
 */
function getPoolKey(config: DBConfig): string {
  return JSON.stringify(poolOptions(config));
}

/**
 * Get or create a connection pool
 */
function getPool(config: DBConfig): Mysql2Pool {
  const key = getPoolKey(config);

  let pool = pools.get(key);
  if (!pool) {
    const mysql2 = getMysql2Module();
    pool = mysql2.createPool(poolOptions(config));
    pools.set(key, pool);
  }

  return pool;
}

/**
 * Close a specific pool (after the current request gave its connections back)
 */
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
export function closeAllMysqlPools(): Promise<void> {
  return closeAfterRequestConnections(async () => {
    for (const pool of pools.values()) {
      await pool.end();
    }
    pools.clear();
  });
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
 * The rows an `INSERT … RETURNING` wrote, which MySQL cannot return itself: those whose AUTO_INCREMENT column,
 * named by the `auto_increment` comment the SQL builder adds (`id` in a statement written by hand), counts up
 * from `insertId`. `undefined` when the INSERT generated no such value.
 */
async function selectInserted(
  query: (sql: string, params: unknown[]) => Promise<[unknown, ...unknown[]]>,
  insertSql: string,
  returning: string,
  result: unknown,
): Promise<QueryResult | undefined> {
  const { insertId = 0, affectedRows = 1 } = result as { insertId?: number | string; affectedRows?: number };
  const table = /^\s*INSERT\s+(?:IGNORE\s+)?INTO\s+([\w.`]+)/i.exec(insertSql)?.[1];
  if (table === undefined || affectedRows <= 0 || Number(insertId) <= 0) return undefined;
  const key = /\/\*auto_increment=(.+)\*\/$/.exec(returning)?.[1] ?? 'id';
  const columns = returning.replace(/\s*\/\*auto_increment=.+\*\/$/, '');
  // mysql2 gives an insertId above 2^53 as a text
  const [first, end] = typeof insertId === 'string' ? [BigInt(insertId), BigInt(insertId) + BigInt(affectedRows)] : [insertId, insertId + affectedRows];
  const [rows] = await query(
    `SELECT ${columns} FROM ${table} WHERE ${key} >= ? AND ${key} < ? ORDER BY ${key}`,
    [first, end],
  );
  return { rows: rows as Record<string, unknown>[], rowCount: (rows as unknown[]).length };
}

/**
 * Remove RETURNING clause from SQL (MySQL doesn't support it). The rows are then re-selected by the
 * inserted AUTO_INCREMENT range, which cannot describe an `ON DUPLICATE KEY UPDATE`: a row it updated is
 * not in that range (it counts 2 in affectedRows), so the range names other rows — another tenant's. Such
 * a statement is refused before it is sent (#367); `create` / `createMany` with `onConflict` re-select an
 * upsert's rows by its conflict key instead.
 */
function removeReturning(sql: string): { sql: string; hasReturning: boolean; returningCols: string } {
  const match = sql.match(/\s+RETURNING\s+(.+)$/i);
  if (match) {
    if (/\bON\s+DUPLICATE\s+KEY\s+UPDATE\b/i.test(sql)) {
      throw new Error('MySQL: RETURNING on INSERT … ON DUPLICATE KEY UPDATE is not supported (the rows it updated cannot be identified); use create/createMany with onConflict and returning: true');
    }
    return {
      sql: sql.replace(/\s+RETURNING\s+.+$/i, ''),
      hasReturning: true,
      returningCols: match[1].trim(),
    };
  }
  return { sql, hasReturning: false, returningCols: '' };
}

// ============================================
// MySQL Connection Wrapper
// ============================================

class MysqlConnection implements DBConnection {
  constructor(private connection: Mysql2PoolConnection) {}

  async query(sql: string, params?: unknown[]): Promise<QueryResult> {
    // Handle MySQL-specific conversions
    const convertedSql = convertOnConflictToMysql(sql);
    
    // Handle RETURNING clause
    const { sql: sqlWithoutReturning, hasReturning, returningCols } = removeReturning(convertedSql);
    
    const convertedParams = convertParams(params || []);
    
    const [result] = await this.connection.query(sqlWithoutReturning, convertedParams);
    
    // Check if this is a SELECT-like query
    if (Array.isArray(result) && result.length > 0 && typeof result[0] === 'object' && result[0] !== null && !('affectedRows' in result[0])) {
      const rowArray = result as unknown as Record<string, unknown>[];
      return {
        rows: rowArray,
        rowCount: rowArray.length,
      };
    }
    
    // For INSERT with RETURNING, fetch the affected rows
    if (hasReturning) {
      const inserted = await selectInserted((s, p) => this.connection.query(s, p), sql, returningCols, result);
      if (inserted) return inserted;
    }
    // Regular write result
    const resultObj = result as unknown as Record<string, unknown>;
    const rowCount = (resultObj.affectedRows as number) ?? 0;
    return {
      rows: [],
      rowCount,
    };
  }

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
export class MysqlDriver implements DBDriver {
  readonly name = 'mysql';

  private pool: Mysql2Pool;
  private writerPool: Mysql2Pool | null;
  private config: DBConfig;
  private writerConfig: DBConfig | null;
  private logger: Logger;
  /** The pools as a request that holds its connections takes them ({@link scopedQuery}). */
  private readonly scoped: ScopedPools<Mysql2Pool>;

  constructor(options: DBDriverOptions) {
    this.config = options.config;
    this.writerConfig = options.writerConfig || null;
    this.pool = getPool(options.config);
    this.writerPool = options.writerConfig ? getPool(options.writerConfig) : null;
    this.logger = options.logger || defaultLogger;
    const readerWait = poolOptions(this.config).connectTimeout as number;
    const writerWait = this.writerConfig ? (poolOptions(this.writerConfig).connectTimeout as number) : readerWait;
    this.scoped = {
      reader: () => this.pool,
      writer: () => this.writerPool || this.pool,
      getConnection: (checkAttempts) => this.getConnection(checkAttempts),
      source: (pool, checkAttempts) => ({
        open: () => withinConnectWait(this.connect(pool, checkAttempts), pool === this.pool ? readerWait : writerWait),
        close: (conn, destroy) => conn.release(destroy || undefined),
        waitMillis: pool === this.pool ? readerWait : writerWait,
      }),
    };
  }

  /**
   * Execute a read query (`onWriter`: on the writer pool, for a read routed to the writer). After a
   * connection error the statement is re-sent once only when `isResendableStatement` allows it
   * (read-only and calls no function), on a connection that passed the probe of {@link connect} (at most
   * `DEFAULT_RETRY_LIMIT` connections are tried); anything else is thrown. Inside a request that holds its
   * connections it runs on the request's connection; a request that used the writer reads from the writer.
   */
  async execute(sql: string, params: unknown[] = [], onWriter = false): Promise<QueryResult> {
    const table = currentConnectionTable();
    if (table !== undefined) return scopedQuery(table, this.scoped, onWriter, sql, params, isResendableStatement(sql), this.logger);
    const pool = onWriter || currentRequestUsedWriter(this.pool) ? this.writerPool || this.pool : this.pool;
    // Handle MySQL-specific conversions
    const convertedSql = convertOnConflictToMysql(sql);
    
    // Handle RETURNING clause (MySQL doesn't support it natively)
    const { sql: sqlWithoutReturning, hasReturning, returningCols } = removeReturning(convertedSql);
    
    const convertedParams = convertParams(params);
    this.logger.debug(`SQL: ${sqlWithoutReturning}`, convertedParams);

    const startTime = Date.now();
    try {
      const [result] = await pool.query(sqlWithoutReturning, convertedParams);
      const duration = Date.now() - startTime;
      
      // Check if this is a SELECT-like query
      if (Array.isArray(result) && result.length > 0 && typeof result[0] === 'object' && result[0] !== null && !('affectedRows' in result[0])) {
        const rowArray = result as unknown as Record<string, unknown>[];
        this.logger.debug(`Query completed in ${duration}ms, rows: ${rowArray.length}`);
        return {
          rows: rowArray,
          rowCount: rowArray.length,
        };
      }
      
      // For INSERT/UPDATE/DELETE with RETURNING, fetch the affected rows
      if (hasReturning) {
        const inserted = await selectInserted((s, p) => pool.query(s, p), sql, returningCols, result);
        if (inserted) {
          this.logger.debug(`Insert completed in ${duration}ms, rows: ${inserted.rowCount}`);
          return inserted;
        }
      }
      
      // Regular write result
      const resultObj = result as unknown as Record<string, unknown>;
      const rowCount = (resultObj.affectedRows as number) ?? 0;
      this.logger.debug(`Query completed in ${duration}ms, affected: ${rowCount}`);
      return {
        rows: [],
        rowCount,
      };
    } catch (error) {
      if (isConnectionError(error as Error) && isResendableStatement(sql)) {
        this.logger.warn(`Connection error, retrying query: ${sqlWithoutReturning}`);
        let conn: MysqlConnection | undefined;
        try {
          conn = await this.connect(pool, DEFAULT_RETRY_LIMIT);
          const result = await conn.query(sql, params);
          conn.release();
          this.logger.debug(`Retry succeeded in ${Date.now() - startTime}ms, rows: ${result.rowCount}`);
          return result;
        } catch (retryError) {
          conn?.release(retryError as Error);
          this.logger.error(`Retry also failed: ${sqlWithoutReturning}`, retryError);
          throw retryError;
        }
      }
      this.logger.error(`Query failed: ${sqlWithoutReturning}`, error);
      throw error;
    }
  }

  /**
   * Execute a write query (uses writer pool if available)
   */
  async executeWrite(sql: string, params: unknown[] = []): Promise<QueryResult> {
    const table = currentConnectionTable();
    if (table !== undefined) return scopedQuery(table, this.scoped, true, sql, params, false, this.logger);
    const conn = this.writerPool || this.pool;
    
    // Handle MySQL-specific conversions
    const convertedSql = convertOnConflictToMysql(sql);
    
    // Handle RETURNING clause
    const { sql: sqlWithoutReturning, hasReturning, returningCols } = removeReturning(convertedSql);
    
    const convertedParams = convertParams(params);
    this.logger.debug(`SQL: ${sqlWithoutReturning}`, convertedParams);

    const startTime = Date.now();
    try {
      const [result] = await conn.query(sqlWithoutReturning, convertedParams);
      const duration = Date.now() - startTime;
      
      // For INSERT/UPDATE/DELETE with RETURNING, fetch the affected rows
      if (hasReturning) {
        const inserted = await selectInserted((s, p) => conn.query(s, p), sql, returningCols, result);
        if (inserted) {
          this.logger.debug(`Insert completed in ${duration}ms, rows: ${inserted.rowCount}`);
          return inserted;
        }
      }
      
      // Regular write result
      const resultObj = result as unknown as Record<string, unknown>;
      const rowCount = (resultObj.affectedRows as number) ?? 0;
      const rows = Array.isArray(result) ? (result as unknown as Record<string, unknown>[]) : [];
      
      this.logger.debug(`Write completed in ${duration}ms, affected: ${rowCount}`);
      return {
        rows,
        rowCount,
      };
    } catch (error) {
      this.logger.error(`Write failed: ${sqlWithoutReturning}`, error);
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
   * The connection a transaction runs on inside a request that holds its connections: the request's
   * connection of the writer pool (the reader pool when there is none), held until release.
   */
  requestConnection(table: ConnectionTable, checkAttempts?: number): Promise<DBConnection> {
    return scopedConnection(table, this.scoped, checkAttempts);
  }

  /**
   * Acquire a connection from `pool` — the one acquisition point of the transaction and of the re-send
   * after a connection error. With `checkAttempts` (a retry after a connection error) each connection is
   * probed and a dead one destroyed and replaced, at most that many ({@link acquireCheckedConnection}).
   */
  private async connect(pool: Mysql2Pool, checkAttempts?: number): Promise<MysqlConnection> {
    const take = async (): Promise<MysqlConnection> => new MysqlConnection(await pool.getConnection());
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
   * Get the underlying pool (for advanced use)
   */
  getPool(): Mysql2Pool {
    return this.pool;
  }

  /**
   * Get the underlying writer pool
   */
  getWriterPool(): Mysql2Pool | null {
    return this.writerPool;
  }
}

/**
 * Create a MySQL driver instance
 */
export function createMysqlDriver(options: DBDriverOptions): MysqlDriver {
  return new MysqlDriver(options);
}

