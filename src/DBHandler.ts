/**
 * litedbmodel - Database Handler
 *
 * Database engine abstraction layer.
 * This module provides the interface between DBModel and database drivers.
 *
 * Responsibilities:
 * - Driver management
 * - Global configuration
 * - Transaction support
 *
 * Supported drivers:
 * - PostgreSQL (via pg package - optional)
 * - SQLite (via better-sqlite3 package - optional)
 * - MySQL (via mysql2 package - optional)
 */

import type { DBDriver, DBConnection, QueryResult, Logger } from './drivers/types';
import type { DBConfig } from './types';
import { defaultLogger } from './drivers/types';
import { defaultTypeCast, setTypeCastImpl, type TypeCastFunctions } from './TypeCast';
import { currentConnectionTable } from './RequestScope';

// Static imports for drivers (pg/better-sqlite3/mysql2 are still optional at runtime)
import { PostgresDriver, closeAllPools as closeAllPostgresPools } from './drivers/postgres';
import { SqliteDriver } from './drivers/sqlite';
import { MysqlDriver, closeAllMysqlPools } from './drivers/mysql';
import * as PostgresHelper from './drivers/PostgresHelper';
import * as SqliteHelper from './drivers/SqliteHelper';
import * as MysqlHelper from './drivers/MysqlHelper';

// Re-export for backward compatibility
export type { QueryResult, Logger, DBConnection, DBConfig };

// ============================================
// Driver Factory (Lazy Loading)
// ============================================

/**
 * Create a database driver instance based on config.
 */
function createDriver(config: DBConfig, options?: DBHandlerOptions): DBDriver {
  const driverType = config.driver || 'postgres';

  if (driverType === 'sqlite') {
    return new SqliteDriver({
      config,
      logger: options?.logger || defaultLogger,
    });
  } else if (driverType === 'mysql') {
    return new MysqlDriver({
      config,
      writerConfig: options?.writerConfig,
      logger: options?.logger || defaultLogger,
    });
  } else {
    // PostgreSQL (default)
    return new PostgresDriver({
      config,
      writerConfig: options?.writerConfig,
      logger: options?.logger || defaultLogger,
    });
  }
}

/** How the values of each kind of database are read. */
const READ_CASTS: Record<'postgres' | 'sqlite' | 'mysql', TypeCastFunctions> = {
  sqlite: {
    castToDatetime: SqliteHelper.castToDatetime,
    castToBoolean: SqliteHelper.castToBoolean,
    castToIntegerArray: SqliteHelper.castToIntegerArray,
    castToNumericArray: defaultTypeCast.castToNumericArray,
    castToStringArray: SqliteHelper.castToStringArray,
    castToBooleanArray: (val: unknown) => {
      const arr = SqliteHelper.castToStringArray(val);
      return arr.map((v: string) => SqliteHelper.castToBoolean(v));
    },
    castToDatetimeArray: (val: unknown) => {
      const arr = SqliteHelper.castToStringArray(val);
      return arr.map((v: string) => SqliteHelper.castToDatetime(v));
    },
    castToJson: SqliteHelper.castToJson,
  },
  mysql: {
    castToDatetime: MysqlHelper.castToDatetime,
    castToBoolean: MysqlHelper.castToBoolean,
    castToIntegerArray: MysqlHelper.castToIntegerArray,
    castToNumericArray: defaultTypeCast.castToNumericArray,
    castToStringArray: MysqlHelper.castToStringArray,
    castToBooleanArray: (val: unknown) => {
      const arr = MysqlHelper.castToStringArray(val);
      return arr.map((v: string) => MysqlHelper.castToBoolean(v));
    },
    castToDatetimeArray: (val: unknown) => {
      const arr = MysqlHelper.castToStringArray(val);
      return arr.map((v: string) => MysqlHelper.castToDatetime(v));
    },
    castToJson: MysqlHelper.castToJson,
  },
  postgres: {
    castToDatetime: PostgresHelper.castToDatetime,
    castToBoolean: PostgresHelper.castToBoolean,
    castToIntegerArray: PostgresHelper.castToIntegerArray,
    castToNumericArray: PostgresHelper.castToNumericArray,
    castToStringArray: PostgresHelper.castToStringArray,
    castToBooleanArray: PostgresHelper.castToBooleanArray,
    castToDatetimeArray: PostgresHelper.castToDatetimeArray,
    castToJson: PostgresHelper.castToJson,
  },
};

/**
 * Get type cast functions for the specified driver.
 */
export function getTypeCastForDriver(driverType: 'postgres' | 'sqlite' | 'mysql'): TypeCastFunctions {
  return READ_CASTS[driverType];
}

// ============================================
// DBHandler Class
// ============================================

export interface DBHandlerOptions {
  writerConfig?: DBConfig;
  logger?: Logger;
  /** Existing connection for transaction */
  connection?: DBConnection;
  /** Keep using writer after transaction (default: true) */
  useWriterAfterTransaction?: boolean;
  /** Duration to keep using writer after transaction (ms, default: 5000) */
  writerStickyDuration?: number;
}

/**
 * Database handler - wraps a driver and provides a unified interface.
 *
 * @example
 * ```typescript
 * // PostgreSQL
 * const handler = new DBHandler({ host: 'localhost', port: 5432, database: 'mydb', ... });
 *
 * // SQLite
 * const handler = new DBHandler({ database: './mydb.sqlite', driver: 'sqlite' });
 *
 * const result = await handler.execute('SELECT * FROM users WHERE id = $1', [1]);
 * ```
 */
export class DBHandler {
  private driver: DBDriver;
  private connection: DBConnection | null = null;
  private logger: Logger;
  private driverType: 'postgres' | 'sqlite' | 'mysql';

  constructor(config: DBConfig, options?: DBHandlerOptions) {
    this.logger = options?.logger || defaultLogger;
    this.connection = options?.connection || null;
    this.driverType = config.driver || 'postgres';

    // Create driver
    this.driver = createDriver(config, options);

    // Set type cast implementation for this driver
    const typeCast = getTypeCastForDriver(this.driverType);
    if (typeCast) {
      setTypeCastImpl(typeCast);
    }
  }

  /**
   * Get the driver type
   */
  getDriverType(): 'postgres' | 'sqlite' | 'mysql' {
    return this.driverType;
  }

  /**
   * Get the logger
   */
  getLogger(): Logger {
    return this.logger;
  }

  /**
   * Get the underlying driver
   */
  getDriver(): DBDriver {
    return this.driver;
  }

  /**
   * Execute a SQL query
   */
  async execute(sql: string, params: unknown[] = []): Promise<QueryResult> {
    if (this.connection) {
      return this.connection.query(sql, params);
    }
    return this.driver.execute(sql, params);
  }

  /**
   * Execute a write query (INSERT/UPDATE/DELETE)
   */
  async executeWrite(sql: string, params: unknown[] = []): Promise<QueryResult> {
    if (this.connection) {
      return this.connection.query(sql, params);
    }
    return this.driver.executeWrite(sql, params);
  }

  /**
   * Execute a query on writer pool (for withWriter context). `isRead` is true for a read-only statement
   * routed to the writer: it runs through the driver's `execute`, which decides whether it may be re-sent
   * after a connection error; any other statement runs through `executeWrite` and is never re-sent.
   */
  async executeOnWriter(sql: string, params: unknown[] = [], isRead = false): Promise<QueryResult> {
    if (this.connection) {
      return this.connection.query(sql, params);
    }
    return isRead ? this.driver.execute(sql, params, true) : this.driver.executeWrite(sql, params);
  }

  /**
   * Check if writer pool is configured
   */
  hasWriterPool(): boolean {
    return 'getWriterPool' in this.driver && (this.driver as { getWriterPool: () => unknown }).getWriterPool() !== null;
  }

  /**
   * Get the connection a transaction runs on: inside a request that holds its connections, the request's
   * connection, held until release (on a driver that keeps request connections); else one from the pool.
   * `checkAttempts`: a retry after a connection error
   * takes only a connection that passed a `SELECT 1` probe, trying at most that many.
   */
  async getConnection(checkAttempts?: number): Promise<DBConnection> {
    const table = currentConnectionTable();
    if (table !== undefined && this.driver.requestConnection !== undefined) return this.driver.requestConnection(table, checkAttempts);
    return this.driver.getConnection(checkAttempts);
  }

  /**
   * Create handler with specific connection (for transaction)
   */
  withConnection(connection: DBConnection): DBHandler {
    const handler = Object.create(DBHandler.prototype) as DBHandler;
    handler.driver = this.driver;
    handler.connection = connection;
    handler.logger = this.logger;
    handler.driverType = this.driverType;
    return handler;
  }

  /**
   * Close all connections
   */
  async close(): Promise<void> {
    return this.driver.close();
  }

  /**
   * Set logger
   */
  setLogger(logger: Logger): void {
    this.logger = logger;
    this.driver.setLogger(logger);
  }

  /**
   * Get the underlying PostgreSQL pool (for backward compatibility)
   * @deprecated Use driver-specific methods instead
   */
  getPool(): unknown {
    if (this.driverType !== 'postgres' && this.driverType !== 'mysql') {
      throw new Error('getPool() is only available for PostgreSQL and MySQL drivers');
    }
    return (this.driver as unknown as { getPool: () => unknown }).getPool();
  }
}

// ============================================
// Global Handler Singleton
// ============================================

let globalHandler: DBHandler | null = null;
let globalConfig: DBConfig | null = null;

/**
 * Initialize global handler with config
 */
export function initDBHandler(config: DBConfig, options?: DBHandlerOptions): DBHandler {
  globalConfig = config;
  globalHandler = new DBHandler(config, options);
  return globalHandler;
}

/**
 * Get global handler
 * @throws Error if not initialized
 */
export function getDBHandler(): DBHandler {
  if (!globalHandler) {
    throw new Error('DBHandler not initialized. Call initDBHandler() first.');
  }
  return globalHandler;
}

/**
 * Get global config
 */
export function getDBConfig(): DBConfig | null {
  return globalConfig;
}

/**
 * Create handler with transaction connection
 * @internal
 */
export function createHandlerWithConnection(connection: DBConnection): DBHandler {
  if (!globalHandler) {
    throw new Error('DBHandler not initialized. Call initDBHandler() first.');
  }
  return globalHandler.withConnection(connection);
}

/**
 * Close all connection pools
 */
export async function closeAllPools(): Promise<void> {
  if (globalHandler) {
    await globalHandler.close();
    globalHandler = null;
  }
  // Also close any remaining pools from all drivers
  await closeAllPostgresPools();
  await closeAllMysqlPools();
}

// Backward compatibility alias
export { createHandlerWithConnection as createHandlerWithClient };
