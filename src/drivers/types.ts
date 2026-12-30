/**
 * litedbmodel - Database Driver Types
 *
 * Abstract interface for database drivers.
 * Implement this interface to support different database engines.
 */

import { append } from '../append';
import type { MysqlKeys } from '../scp/makesql/mysql-returning';
import { DBToken, type SqlCastFormatter } from '../DBValues';
import type { ListItem, StatementShape } from './statement-shape';
import type { DBConfig, Logger } from '../types';
import type { TransactionConnection } from '../connection-errors';
export type { DBConfig, Logger };

/**
 * Query result interface
 * @internal
 */
// @implements RAW-2
export interface QueryResult {
  rows: Record<string, unknown>[];
  rowCount: number;
  /** `ROLLBACK` on the answer to a COMMIT that saved nothing (PostgreSQL). @internal */
  command?: string;
}

/**
 * A database connection.
 * One connection, as `acquireConnection()` returns it and `transaction()` takes it as `connection`.
 */
// @implements TX-7, TX-7-2, REQ-2
export interface DBConnection extends TransactionConnection {
  /** Execute a query on this connection. `keys`: on MySQL, what gives the primary keys of the rows it writes ({@link import('../scp/exec-context').StatementIntent.keys}). `exact`: for one who knows the type of each column. On SQLite an integer is a `bigint`; without it, a `number`, or its digits when a `number` does not hold it. On PostgreSQL and MySQL a JSON document is its text; without it, its value. */
  query(sql: string, params?: unknown[], keys?: MysqlKeys, exact?: boolean): Promise<QueryResult>;
  /**
   * Release this connection back to the pool.
   * When an error is passed, the connection is destroyed instead of
   * being returned to the pool (prevents dirty-state reuse).
   */
  release(error?: Error | boolean): void;
  /** Run `fn`, the body of a transaction on this connection, when it is the request's ({@link import('../RequestScope').runHolding}). @internal */
  holding?<R>(fn: () => R): R;
}

/**
 * Database driver interface
 * Implement this to support a new database engine
 * @internal
 */
// @implements CONF-1, RW-1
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
  execute(sql: string, params?: unknown[], onWriter?: boolean, exact?: boolean): Promise<QueryResult>;

  /**
   * Execute a write query (INSERT/UPDATE/DELETE)
   * May use a different connection pool for write operations. `keys`, `exact`: as {@link DBConnection.query}.
   */
  executeWrite(sql: string, params?: unknown[], keys?: MysqlKeys, exact?: boolean): Promise<QueryResult>;

  /**
   * Get a connection from the pool (for transactions). `checkAttempts` is given by a retry after a
   * connection error: each acquired connection is probed and a dead one is destroyed and replaced, at most
   * that many (`acquireCheckedConnection`).
   */
  getConnection(checkAttempts?: number): Promise<DBConnection>;

  /**
   * The current request's connection of the writer pool, held for a transaction until release (the
   * request keeps it to its end). Absent on a driver that keeps no request connections (SQLite: one
   * connection, taken with {@link getConnection}).
   */
  getRequestConnection?(checkAttempts?: number): Promise<DBConnection>;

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
// @implements CONF-1, RW-1, CONF-3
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
// @implements CONF-3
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
// @implements COL-2, COL-6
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
}

// ============================================
// SQL Builder Interface
// ============================================

/**
 * Options for building INSERT SQL
 * @internal
 */
// @implements CRUD-5, CRUD-2
export interface InsertBuildOptions {
  tableName: string;
  columns: string[];
  records: Record<string, unknown>[];
  /** The records are a list, however many they are: PostgreSQL has a parameter per column. Default: when there are two or more. */
  batch?: boolean;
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
  /** Of a list: the columns every record writes by one SQL (`dbNow()`), which the list has no value of. */
  made?: ReadonlyMap<string, ListItem>;
}

/**
 * The model's default filter as a WHERE fragment, for the table alias the statement uses (if any).
 * @internal
 */
// @implements MODEL-3
export type ScopeFragment = (qualifier?: string) => SqlBuildResult | undefined;

/**
 * Options for building batch UPDATE SQL
 * @internal
 */
// @implements CRUD-6, COND-6, MODEL-3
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
// @implements GEN-15
export interface SqlBuildResult {
  sql: string;
  params: unknown[];
  /** The statement taken apart at its lists, where the builder makes it from them. */
  shape?: StatementShape;
}

/**
 * Interface for driver-specific SQL building.
 * Each driver implements this to generate optimized SQL.
 * @internal
 */
// @implements CRUD-5, CRUD-2
export interface SqlBuilder {
  /** Driver type identifier */
  readonly driverType: 'postgres' | 'sqlite' | 'mysql';

  /** Type cast helper for this driver */
  readonly typeCast: DriverTypeCast;

  /**
   * Build INSERT SQL for single or multiple records
   */
  buildInsert(options: InsertBuildOptions): SqlBuildResult;

  /**
   * Build RETURNING clause for UPDATE/DELETE
   * @param tableName - Table name
   * @param columns - Column names to return
   * @param alias - Table alias (e.g., 't' for UPDATE ... AS t)
   * @returns Formatted RETURNING clause or undefined if not supported
   */
  buildReturning(tableName: string, columns: string[], alias?: string): string | undefined;

}


/** What a batch sets a column to, when records give SQL for it (`dbNow()`, `dbRaw('n + 1')`). @internal */
// @implements COND-8, CRUD-6
export interface WrittenSql {
  /** Every record does: the batch has no value of the column. */
  readonly all: boolean;
  /** The expression, over the row being updated. `value` is that of the records that give a value, and `cast` makes the SQL of the others of its type. */
  readonly set: (value: string, cast?: (sql: string) => string) => SqlBuildResult;
}

/**
 * The columns of `records` some record gives SQL for, each with what the SET clause takes: the one text of all records, or
 * the one of the record whose key the row has. `table` is what the statement calls the table.
 * @internal
 */
// @implements COND-8, CRUD-6
export function writtenSql(records: readonly Record<string, unknown>[], columns: readonly string[], keys: readonly string[], table: string, formatter: SqlCastFormatter): Map<string, WrittenSql> {
  const written = new Map<string, WrittenSql>();
  for (const column of columns) {
    const each = records.filter((r) => r[column] instanceof DBToken).map((r) => {
      const params: unknown[] = [];
      return { sql: (r[column] as DBToken).compile(params, undefined, formatter), params, key: keys.map((k) => r[k]) };
    });
    if (each.length === 0) continue;
    const all = each.length === records.length;
    const [first] = each;
    const same = all && each.every((x) => x.sql === first.sql && x.params.every((p, i) => p === first.params[i]));
    const key = keys.map((k) => `${table}.${k} = ?`).join(' AND ');
    written.set(column, {
      all,
      set: (value, cast = (sql) => sql) => same ? first : {
        sql: `CASE ${each.map((x) => `WHEN ${key} THEN ${cast(x.sql)}`).join(' ')}${all ? '' : ` ELSE ${value}`} END`,
        params: each.flatMap((x) => [...x.key, ...x.params]),
      },
    });
  }
  return written;
}

/**
 * Take a statement's default-filter fragment: its values appended to `params` (AFTER the statement's
 * own, which is where its text goes), its text returned — `''` when the model declares no filter. The
 * caller joins it after its own predicate (` AND `) or opens a WHERE with it.
 * @internal
 */
// @implements MODEL-3
export function takeScope(scope: ScopeFragment | undefined, params: unknown[], qualifier?: string): string {
  const fragment = scope?.(qualifier);
  if (fragment === undefined) return '';
  append(params, fragment.params);
  return fragment.sql;
}

// @implements MODEL-1, REL-1
const NAME = '(?:"(?:[^"]|"")*"|`[^`]*`|[^\\s"`.]+)';
// @implements MODEL-1, REL-1
const TABLE_NAME_FORM = new RegExp(`^\\s*((?:${NAME}\\.)*(${NAME}))(?:\\s+(?:AS\\s+)?(${NAME}))?\\s*$`, 'i');

/** The parts of each table name {@link tableOf} has been asked for: a name is taken apart once. */
// @implements MODEL-1, REL-1
const tableNames = new Map<string, { table: string; ref: string; alias?: string }>();

/**
 * What a model names as its table (`t`, `schema.t`, `t AS x`), taken apart: the `table`, its `alias` if it has one,
 * and the name `ref` by which a statement that reads it qualifies its columns.
 * @internal
 */
// @implements MODEL-1, REL-1
export function tableOf(name: string): Readonly<{ table: string; ref: string; alias?: string }> {
  let parts = tableNames.get(name);
  if (parts === undefined) {
    const [, table = name, last = name, alias] = TABLE_NAME_FORM.exec(name) ?? [];
    tableNames.set(name, (parts = { table, ref: alias ?? last, alias }));
  }
  return parts;
}

/**
 * The names a statement gives the keys it joins with the table `ref`: the name of the key rows, and of their columns,
 * none of which a column of the table has.
 * @internal
 */
// @implements REL-1-1
export function keyNames(ref: string, columns: readonly string[]): { rows: string; columns: string[] } {
  const identifier = (name: string): string => name.replace(/[^\p{L}\p{N}_$]/gu, '_');
  const rows = `_unnest_${identifier(ref)}`;
  return { rows, columns: columns.map((column) => `${rows}_${identifier(column)}`) };
}

/**
 * `select` for a statement that joins `table` with rows of its own (the keys it looks for): a `*` there is the
 * columns of `table` only.
 * @internal
 */
// @implements MODEL-2, REL-1
export function selectOf(table: string, select: string): string {
  return select.replace(/(^|,)(\s*)\*(?=\s*(?:,|$))/g, (_match, before: string, space: string) => `${before}${space}${table}.*`);
}
