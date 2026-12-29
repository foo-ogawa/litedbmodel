/**
 * litedbmodel - Database Driver Types
 *
 * Abstract interface for database drivers.
 * Implement this interface to support different database engines.
 */

import type { DBConfig } from '../types';
import type { ConnectionTable } from '../RequestScope';
export type { DBConfig };

/**
 * Logger interface
 * @internal
 */
export interface Logger {
  debug: (message: string, ...args: unknown[]) => void;
  info: (message: string, ...args: unknown[]) => void;
  warn: (message: string, ...args: unknown[]) => void;
  error: (message: string, ...args: unknown[]) => void;
}

/**
 * Query result interface
 * @internal
 */
export interface QueryResult {
  rows: Record<string, unknown>[];
  rowCount: number;
}

/**
 * Database connection interface
 * Represents a single connection (used in transactions)
 * @internal
 */
export interface DBConnection {
  /** Execute a query on this connection */
  query(sql: string, params?: unknown[]): Promise<QueryResult>;
  /**
   * Release this connection back to the pool.
   * When an error is passed, the connection is destroyed instead of
   * being returned to the pool (prevents dirty-state reuse).
   */
  release(error?: Error | boolean): void;
}

/**
 * Database driver interface
 * Implement this to support a new database engine
 * @internal
 */
export interface DBDriver {
  /** Driver name (e.g., 'postgres', 'sqlite') */
  readonly name: string;

  /**
   * Execute a SQL query
   * @param sql - SQL query string
   * @param params - Query parameters
   * @returns Query result
   */
  execute(sql: string, params?: unknown[], onWriter?: boolean): Promise<QueryResult>;

  /**
   * Execute a write query (INSERT/UPDATE/DELETE)
   * May use a different connection pool for write operations
   */
  executeWrite(sql: string, params?: unknown[]): Promise<QueryResult>;

  /**
   * Get a connection from the pool (for transactions). `checkAttempts` is given by a retry after a
   * connection error: each acquired connection is probed and a dead one is destroyed and replaced, at most
   * that many (`acquireCheckedConnection`).
   */
  getConnection(checkAttempts?: number): Promise<DBConnection>;

  /**
   * The connection a transaction runs on inside a request that holds its connections (`table`): the
   * request's connection of the writer pool, held until release. Absent on a driver that keeps no request
   * connections (SQLite: one connection, taken with {@link getConnection}).
   */
  requestConnection?(table: ConnectionTable, checkAttempts?: number): Promise<DBConnection>;

  /**
   * Close all connections
   */
  close(): Promise<void>;

  /**
   * Set logger
   */
  setLogger(logger: Logger): void;
}

/**
 * Database driver constructor options
 * @internal
 */
export interface DBDriverOptions {
  /** Configuration for read operations */
  config: DBConfig;
  /** Optional separate configuration for write operations */
  writerConfig?: DBConfig;
  /** Logger instance */
  logger?: Logger;
}

/**
 * Default no-op logger
 * @internal
 */
export const defaultLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: console.warn,
  error: console.error,
};

// ============================================
// Type Cast Interface for Drivers
// ============================================

/**
 * Interface for driver-specific type casting.
 * Drivers implement this to handle serialization/deserialization of complex types.
 * @internal
 */
export interface DriverTypeCast {
  /**
   * Driver name for identification
   * Used by serialize functions to apply driver-specific formatting
   */
  readonly driverName: 'postgres' | 'mysql' | 'sqlite';

  /**
   * Serialize array to DB format
   * PostgreSQL: '{1,2,3}' native format
   * MySQL/SQLite: '[1,2,3]' JSON format
   */
  serializeArray<T>(val: T[]): unknown;

  /**
   * Deserialize DB value to array
   * PostgreSQL: native array (already converted by driver)
   * MySQL/SQLite: JSON string -> array
   */
  deserializeArray<T>(val: unknown): T[] | null;

  /**
   * Serialize JSON to DB format
   */
  serializeJson(val: unknown): unknown;

  /**
   * Deserialize DB value to JSON
   */
  deserializeJson<T>(val: unknown): T | null;

  /**
   * Serialize boolean array to DB format
   */
  serializeBooleanArray(val: (boolean | null)[]): unknown;

  /**
   * Deserialize DB value to boolean array
   */
  deserializeBooleanArray(val: unknown): (boolean | null)[] | null;

  /**
   * Serialize Date to DB format for datetime/timestamp columns
   * PostgreSQL: ISO 8601 UTC string for explicit timezone
   * MySQL/SQLite: Date object (driver handles conversion)
   */
  serializeDatetime(val: Date): unknown;

  /**
   * Serialize Date to DB format for date-only columns
   * PostgreSQL: UTC date string (YYYY-MM-DD)
   * MySQL/SQLite: Date object (driver handles conversion)
   */
  serializeDate(val: Date): unknown;
}

// ============================================
// SQL Builder Interface
// ============================================

/**
 * ` AND (<the model's default filter>)`, or an empty string for a model that has none.
 * @internal
 */
export type FilterClause = (params: unknown[]) => string;

/**
 * Options for building INSERT SQL
 * @internal
 */
export interface InsertBuildOptions {
  tableName: string;
  columns: string[];
  records: Record<string, unknown>[];
  /** Raw records before serialization (for PostgreSQL UNNEST with arrays) */
  rawRecords?: Record<string, unknown>[];
  /** Map of column name to SQL cast type */
  sqlCastMap?: Map<string, string>;
  /** ON CONFLICT columns */
  onConflict?: string[];
  /** ON CONFLICT DO NOTHING */
  onConflictIgnore?: boolean;
  /** ON CONFLICT DO UPDATE columns ('all' or specific columns) */
  onConflictUpdate?: 'all' | string[];
  /** RETURNING clause */
  returning?: string;
  /** The returned column the database numbers (AUTO_INCREMENT), for a driver without RETURNING to find the rows by */
  autoIncrement?: string;
}

/**
 * Options for building batch UPDATE SQL
 * @internal
 */
export interface UpdateManyBuildOptions {
  tableName: string;
  keyColumns: string[];
  updateColumns: string[];
  records: Record<string, unknown>[];
  /** Raw records before serialization */
  rawRecords?: Record<string, unknown>[];
  /** Map of column name to SQL cast type */
  sqlCastMap?: Map<string, string>;
  /** Map of record index to set of SKIP column names */
  skipMap?: Map<number, Set<string>>;
  /** RETURNING clause */
  returning?: string;
  /** The model's default filter: its values are appended to `params`, its text ANDed after the key predicate */
  filter?: FilterClause;
}

/**
 * Result of SQL building
 * @internal
 */
export interface SqlBuildResult {
  sql: string;
  params: unknown[];
}

/**
 * Options for building SELECT to get affected PKs (for drivers without RETURNING)
 * @internal
 */
export interface SelectPkeysOptions {
  tableName: string;
  pkeyColumns: string[];
  keyColumns: string[];
  keyValues: unknown[][];
  /** Map of column name to SQL cast type */
  sqlCastMap?: Map<string, string>;
  /** The model's default filter: its values are appended to `params`, its text ANDed after the key predicate */
  filter?: FilterClause;
}

/**
 * Options for building findByPkeys query
 * @internal
 */
export interface FindByPkeysOptions {
  tableName: string;
  pkeyColumns: string[];
  pkeyValues: unknown[][];
  selectColumn: string;
  sqlCastMap?: Map<string, string>;
  /** The model's default filter: its values are appended to `params`, its text ANDed after the key predicate */
  filter?: FilterClause;
}

/**
 * The primary keys a findById has, and the table they are of
 * @internal
 */
export interface PkeyMatchOptions {
  /** The model's table, or (`fromQuery`) the name its QUERY is bound to */
  tableName: string;
  fromQuery: boolean;
  /** The name the statement has for it, in front of the key columns. Without one they stand alone, and nothing is joined */
  ref?: string;
  pkeyColumns: string[];
  pkeyValues: unknown[][];
  sqlCastMap?: Map<string, string>;
}

/**
 * How a SELECT finds the rows of some primary keys: by a condition of its WHERE, or by a JOIN, whose values may be a
 * member of the WITH clause. `params` are the values, in the first of the three that is there.
 * @internal
 */
export interface PkeyMatch {
  with?: string;
  join?: string;
  where?: string;
  params: unknown[];
}

/**
 * Interface for driver-specific SQL building.
 * Each driver implements this to generate optimized SQL.
 * @internal
 */
export interface SqlBuilder {
  /** Driver type identifier */
  readonly driverType: 'postgres' | 'sqlite' | 'mysql';

  /** Type cast helper for this driver */
  readonly typeCast: DriverTypeCast;

  /** Whether this driver supports RETURNING clause natively */
  readonly supportsReturning: boolean;

  /**
   * Build INSERT SQL for single or multiple records
   */
  buildInsert(options: InsertBuildOptions): SqlBuildResult;

  /**
   * Build batch UPDATE SQL for multiple records
   */
  buildUpdateMany(options: UpdateManyBuildOptions): SqlBuildResult;

  /**
   * Build SELECT to get affected PKs (for drivers without native RETURNING)
   * Only called if supportsReturning is false
   */
  buildSelectPkeys?(options: SelectPkeysOptions): SqlBuildResult;

  /** The name a JOIN with the values of a composite key gives the table; undefined where they are not joined */
  readonly compositePkeyAlias?: string;

  /**
   * Find the rows of primary keys, in the SELECT of findById
   */
  matchPkeys(options: PkeyMatchOptions): PkeyMatch;

  /**
   * Build SELECT for multiple primary keys
   * @deprecated Not used by findById any more; kept for those who import a builder
   */
  buildFindByPkeys(options: FindByPkeysOptions): SqlBuildResult;

  /**
   * Build RETURNING clause for UPDATE/DELETE
   * @param tableName - Table name
   * @param columns - Column names to return
   * @param alias - Table alias (e.g., 't' for UPDATE ... AS t)
   * @returns Formatted RETURNING clause or undefined if not supported
   */
  buildReturning(tableName: string, columns: string[], alias?: string): string | undefined;
}

/** The SELECT of `buildFindByPkeys`, from what `matchPkeys` of the builder gives. @internal */
export function selectOfPkeys(builder: SqlBuilder, options: FindByPkeysOptions): SqlBuildResult {
  const alias = options.pkeyColumns.length > 1 ? builder.compositePkeyAlias : undefined;
  const found = builder.matchPkeys({ ...options, fromQuery: false, ref: alias });
  const params = [...found.params];
  const filter = options.filter?.(params) ?? '';
  if (!alias) return { sql: `SELECT ${options.selectColumn} FROM ${options.tableName} WHERE ${found.where}${filter}`, params };
  const columns = options.selectColumn === '*' ? `${alias}.*` : options.selectColumn;
  return { sql: `${found.with ? `WITH ${found.with} ` : ''}SELECT ${columns} FROM ${options.tableName} AS ${alias} ${found.join}${filter}`, params };
}
