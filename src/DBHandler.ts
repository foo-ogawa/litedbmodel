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

import type { MysqlKeys } from './scp/makesql/mysql-returning';
import type { DBDriver, DBConnection, QueryResult, Logger } from './drivers/types';
import type { DBConfig } from './types';
import { defaultLogger } from './drivers/types';
import { defaultTypeCast, setTypeCastImpl, type TypeCastFunctions } from './TypeCast';

// Static imports for drivers (pg/better-sqlite3/mysql2 are still optional at runtime)
import { PostgresDriver, closeAllPools as closeAllPostgresPools } from './drivers/postgres';
import { SqliteDriver, closeAllSqlitePools } from './drivers/sqlite';
import { MysqlDriver, closeAllMysqlPools } from './drivers/mysql';
import { closeAllScpRuntimes } from './scp/dbmodel-runtime';
import { checkDriverSettings, closeEach } from './scp/connection-routing';
import * as PostgresHelper from './drivers/PostgresHelper';
import * as SqliteHelper from './drivers/SqliteHelper';
import * as MysqlHelper from './drivers/MysqlHelper';

// Re-export for backward compatibility
export type { QueryResult, Logger, DBConnection, DBConfig };

// ============================================
// Driver Factory (Lazy Loading)
// ============================================

/**
 * Create a database driver instance based on config. The writer is of the driver of `config`; a driver
 * `writerConfig` names is not used.
 */
// @implements CONF-1, CONF-6, TX-6-1
function createDriver(config: DBConfig, options?: DBHandlerOptions): DBDriver {
  const driverType = config.driver || 'postgres';
  checkDriverSettings(config, driverType, 'DBConfig');
  if (options?.writerConfig !== undefined) checkDriverSettings(options.writerConfig, driverType, 'writerConfig');

  if (driverType === 'sqlite') {
    if (config.queryTimeout || options?.writerConfig?.queryTimeout) {
      (options?.logger || defaultLogger).warn('litedbmodel: queryTimeout is not applied to SQLite: better-sqlite3 cannot stop a statement');
    }
    return new SqliteDriver({
      config,
      writerConfig: options?.writerConfig,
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

/**
 * Get type cast functions for the specified driver.
 */
// @implements COL-2, COL-8
export function getTypeCastForDriver(driverType: 'postgres' | 'sqlite' | 'mysql'): TypeCastFunctions {
  if (driverType === 'sqlite') {
    return {
      castToDatetime: SqliteHelper.castToDatetime,
      castToBoolean: SqliteHelper.castToBoolean,
      castToIntegerArray: SqliteHelper.castToIntegerArray,
      castToNumericArray: defaultTypeCast.castToNumericArray,
      castToStringArray: SqliteHelper.castToStringArray,
      castToBooleanArray: (val: unknown) => {
        const arr = SqliteHelper.castToStringArray(val);
        return arr.map((v: string) => SqliteHelper.castToBoolean(v));
      },
      castToJson: SqliteHelper.castToJson,
    };
  } else if (driverType === 'mysql') {
    return {
      castToDatetime: MysqlHelper.castToDatetime,
      castToBoolean: MysqlHelper.castToBoolean,
      castToIntegerArray: MysqlHelper.castToIntegerArray,
      castToNumericArray: defaultTypeCast.castToNumericArray,
      castToStringArray: MysqlHelper.castToStringArray,
      castToBooleanArray: (val: unknown) => {
        const arr = MysqlHelper.castToStringArray(val);
        return arr.map((v: string) => MysqlHelper.castToBoolean(v));
      },
      castToJson: MysqlHelper.castToJson,
    };
  } else {
    // PostgreSQL (default)
    return {
      castToDatetime: PostgresHelper.castToDatetime,
      castToBoolean: PostgresHelper.castToBoolean,
      castToIntegerArray: PostgresHelper.castToIntegerArray,
      castToNumericArray: PostgresHelper.castToNumericArray,
      castToStringArray: PostgresHelper.castToStringArray,
      castToBooleanArray: PostgresHelper.castToBooleanArray,
      castToJson: PostgresHelper.castToJson,
    };
  }
}

// ============================================
// DBHandler Class
// ============================================

// @implements CONF-6, RW-1
export interface DBHandlerOptions {
  writerConfig?: DBConfig;
  logger?: Logger;
  /** Existing connection for transaction */
  connection?: DBConnection;
}

/**
 * Database handler - wraps a driver and provides a unified interface.
 */
// @implements CONF-6
export class DBHandler {
  private driver: DBDriver;
  private connection: DBConnection | null = null;
  private logger: Logger;
  private driverType: 'postgres' | 'sqlite' | 'mysql';

  // @implements CONF-6, CONF-1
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
  // @implements CONF-6
  getDriverType(): 'postgres' | 'sqlite' | 'mysql' {
    return this.driverType;
  }

  /**
   * Get the underlying driver
   */
  // @implements CONF-6
  getDriver(): DBDriver {
    return this.driver;
  }

  /**
   * Execute a SQL query
   */
  // @implements CONF-6
  execute(sql: string, params: unknown[] = [], exact = false): Promise<QueryResult> {
    if (this.connection) {
      return this.connection.query(sql, params, undefined, exact);
    }
    return this.driver.execute(sql, params, false, exact);
  }

  /**
   * Execute a write query (INSERT/UPDATE/DELETE). `keys`, `exact`: as {@link DBConnection.query}.
   * @internal
   */
  // @implements CONF-6, RW-1, TX-8, CRUD-4-1
  executeWrite(sql: string, params: unknown[] = [], keys?: MysqlKeys, exact = false): Promise<QueryResult> {
    if (this.connection) {
      return this.connection.query(sql, params, keys, exact);
    }
    return this.driver.executeWrite(sql, params, keys, exact);
  }

  /**
   * Execute a query on the writer pool (for withWriter context / writes).
   * `read`: the statement is read-only (it runs through the driver's `execute`, which decides whether it
   * may be re-sent after a connection error); otherwise it runs through `executeWrite` (never re-sent). `keys`: as
   * {@link DBConnection.query}.
   * @internal
   */
  // @implements RW-1, TX-8, CRUD-4-1
  executeOnWriter(sql: string, params: unknown[] = [], read = false, keys?: MysqlKeys, exact = false): Promise<QueryResult> {
    if (this.connection) {
      return this.connection.query(sql, params, keys, exact);
    }
    return read ? this.driver.execute(sql, params, true, exact) : this.driver.executeWrite(sql, params, keys, exact);
  }

  /**
   * Check if writer pool is configured
   */
  // @implements RW-1
  hasWriterPool(): boolean {
    return 'getWriterPool' in this.driver && (this.driver as { getWriterPool: () => unknown }).getWriterPool() !== null;
  }

  /**
   * Get the connection a transaction runs on: the current request's connection, held until release, on a
   * driver that keeps request connections; else one from the driver. `checkAttempts`: a retry after a connection error
   * takes only a connection that passed a `SELECT 1` probe, trying at most that many.
   */
  // @implements REQ-2, TX-11
  async getConnection(checkAttempts?: number): Promise<DBConnection> {
    return this.driver.getRequestConnection !== undefined ? this.driver.getRequestConnection(checkAttempts) : this.driver.getConnection(checkAttempts);
  }

  /**
   * Create handler with specific connection (for transaction)
   * @internal
   */
  // @implements CONF-6, RW-1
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
  // @implements CONF-4, CONF-6
  async close(): Promise<void> {
    return this.driver.close();
  }

  /**
   * Set logger
   */
  // @implements CONF-3
  setLogger(logger: Logger): void {
    this.logger = logger;
    this.driver.setLogger(logger);
  }

  /**
   * Get the underlying PostgreSQL pool (for backward compatibility)
   * @deprecated Use driver-specific methods instead
   * @internal
   */
  // @implements CONF-14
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

// @implements CONF-6
let globalHandler: DBHandler | null = null;

/**
 * Initialize global handler with config
 */
// @implements CONF-6
export function initDBHandler(config: DBConfig, options?: DBHandlerOptions): DBHandler {
  globalHandler = new DBHandler(config, options);
  return globalHandler;
}

/**
 * Get global handler
 * @throws Error if not initialized
 */
// @implements CONF-6
export function getDBHandler(): DBHandler {
  if (!globalHandler) {
    throw new Error('DBHandler not initialized. Call initDBHandler() first.');
  }
  return globalHandler;
}

/**
 * Create handler with transaction connection
 * @internal
 */
// @implements CONF-6, RW-1
export function createHandlerWithConnection(connection: DBConnection): DBHandler {
  if (!globalHandler) {
    throw new Error('DBHandler not initialized. Call initDBHandler() first.');
  }
  return globalHandler.withConnection(connection);
}

/**
 * Close all connection pools
 */
// @implements CONF-4, CONF-6
export async function closeAllPools(): Promise<void> {
  const handler = globalHandler;
  globalHandler = null;
  // One that fails does not keep the others open; the first failure is thrown.
  await closeEach([
    async () => handler?.close(),
    // Also close any remaining pools from all drivers
    closeAllPostgresPools,
    closeAllMysqlPools,
    closeAllSqlitePools,
    // …and the ROUTED pools the SCP execution path builds (`buildContextFromConfig`). Those live in their
    // own registry, not in the per-driver caches above, so this call is what makes `closeAllPools` mean
    // what its name says: without it the function resolved in 0ms with the SCP sockets still open, and a
    // consumer's process could not exit.
    closeAllScpRuntimes,
  ]);
}

// Backward compatibility alias
export { createHandlerWithConnection as createHandlerWithClient };
