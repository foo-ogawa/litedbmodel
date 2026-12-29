/**
 * litedbmodel - Database Driver Types
 *
 * Abstract interface for database drivers.
 * Implement this interface to support different database engines.
 */

import type { DBConfig } from '../types';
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
   * @param onWriter - Run on the writer pool (a read routed to the writer); a connection error is retried once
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
}

/**
 * The model's default filter as a WHERE fragment, for the table alias the statement uses (if any).
 * @internal
 */
export type ScopeFragment = (qualifier?: string) => SqlBuildResult | undefined;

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
  /**
   * The model's default filter as a WHERE fragment (`(<filter>)` + its values) the statement ANDs AFTER
   * its own predicate; the builder passes the alias it gives the table, if any, so the filter's columns
   * are qualified by it. Absent / `undefined` result ⇒ no filter.
   */
  scope?: ScopeFragment;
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
  /**
   * The model's default filter as a WHERE fragment (`(<filter>)` + its values) the statement ANDs AFTER
   * its own predicate; the builder passes the alias it gives the table, if any, so the filter's columns
   * are qualified by it. Absent / `undefined` result ⇒ no filter.
   */
  scope?: ScopeFragment;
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
  /**
   * The model's default filter as a WHERE fragment (`(<filter>)` + its values) the statement ANDs AFTER
   * its own predicate; the builder passes the alias it gives the table, if any, so the filter's columns
   * are qualified by it. Absent / `undefined` result ⇒ no filter.
   */
  scope?: ScopeFragment;
}

/**
 * Which rows a findById looks for
 * @internal
 */
export interface PkeyMatchOptions {
  /** The table the keys are of, or (`fromQuery`) the CTE of a query-based model. */
  tableName: string;
  fromQuery: boolean;
  /** What the statement calls it: the key columns are qualified with this. Absent: they are written alone, and nothing is joined. */
  ref?: string;
  pkeyColumns: string[];
  pkeyValues: unknown[][];
  sqlCastMap?: Map<string, string>;
}

/**
 * The rows of some primary keys, as a part of a SELECT: `cte` is one of its WITH, `join` follows its table and `where` is
 * the first of its WHERE. `params` are the values of `cte` if there is one, else of the only other part.
 * @internal
 */
export interface PkeyMatch {
  cte?: string;
  join?: string;
  where?: string;
  params: unknown[];
  /** What the statement calls the table, where it is given to the builder */
  ref?: string;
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

  /** Whether a key of several columns is matched by a JOIN, where there is a `ref` for the table */
  readonly joinsCompositePkeys: boolean;

  /**
   * Match the rows of the primary keys of a findById
   */
  buildPkeyMatch(options: PkeyMatchOptions): PkeyMatch;

  /**
   * Build a whole SELECT of the rows of primary keys
   * @deprecated `findById` does not use it. It is here for a caller that imports the builder.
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


/**
 * Take a statement's default-filter fragment: its values appended to `params` (AFTER the statement's
 * own, which is where its text goes), its text returned — `''` when the model declares no filter. The
 * caller joins it after its own predicate (` AND `) or opens a WHERE with it.
 * @internal
 */
export function takeScope(scope: ScopeFragment | undefined, params: unknown[], qualifier?: string): string {
  const fragment = scope?.(qualifier);
  if (fragment === undefined) return '';
  params.push(...fragment.params);
  return fragment.sql;
}

/** {@link SqlBuilder.buildFindByPkeys} of each builder. @internal */
export function selectByPkeys(builder: SqlBuilder, { tableName, pkeyColumns, pkeyValues, selectColumn, sqlCastMap, scope }: FindByPkeysOptions): SqlBuildResult {
  const ref = builder.joinsCompositePkeys && pkeyColumns.length > 1 ? 't' : undefined;
  const match = builder.buildPkeyMatch({ tableName, fromQuery: false, ref, pkeyColumns, pkeyValues, sqlCastMap });
  const params = [...match.params];
  const filter = takeScope(scope, params, ref);
  const where = [match.where, filter].filter(Boolean).join(' AND ');
  return {
    sql:
      `${match.cte === undefined ? '' : `WITH ${match.cte} `}SELECT ${ref !== undefined && selectColumn === '*' ? 't.*' : selectColumn} FROM ${tableName}` +
      `${ref === undefined ? '' : ` AS t ${match.join}`}${where === '' ? '' : ` WHERE ${where}`}`,
    params,
  };
}
