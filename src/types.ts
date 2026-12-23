/**
 * litedbmodel - Type Definitions
 */

import type { SecureContextOptions } from 'node:tls';
import type { Column, OrderSpec, Conds } from './Column';
import type { DBConnection } from './drivers/types';

// ============================================
// PkeyResult Type (Write operation return value)
// ============================================

/**
 * Result of write operations when returning: true is specified.
 * Contains primary key column(s) and their values for affected rows.
 * 
 * @example
 * ```typescript
 * // Single PK
 * { key: [User.id], values: [[1], [2], [3]] }
 * 
 * // Composite PK
 * { key: [TenantUser.tenant_id, TenantUser.id], values: [[1, 100], [1, 101]] }
 * ```
 * 
 * @category Types
 */
export interface PkeyResult {
  /** Primary key column(s) */
  key: Column[];
  /** 2D array of primary key values (each inner array is one row's PK values) */
  values: unknown[][];
}

// ============================================
// Model Options (for @model decorator)
// ============================================

/**
 * Options for the @model decorator.
 * All options use lazy evaluation (functions) to support forward references.
 * 
 * @category Types
 */
export interface ModelOptions {
  /** DEFAULT_ORDER: Returns OrderSpec for default ordering */
  order?: () => OrderSpec;

  /** FIND_FILTER: Returns Conds applied to every operation on the model's existing rows (find / findById / count / update / delete / updateMany / relations) */
  filter?: () => Conds;

  /** SELECT_COLUMN: Column selection string (default: '*') */
  select?: string;

  /** UPDATE_TABLE_NAME: Table name for INSERT/UPDATE operations */
  updateTable?: string;

  /** DEFAULT_GROUP: Returns Column(s) or string for default grouping */
  group?: () => Column | Column[] | string;

  /**
   * CONNECTION: the NAME of the database this model lives in (multi-DB). Absent ⇒ the default
   * connection. This is the SAME authority v1 gives the model — a v1 model picks its database by
   * extending a `DBModel.createDBBase(config)` base class, whose handler owns the connection, and a
   * relation is batch-loaded on the TARGET model's (`LazyRelation.ts:236`
   * `TargetClass.getDriverType()`). Naming it makes that authority READABLE at emit time, which is
   * what the codegen path needs: the emitter bakes the name onto every statement of every endpoint
   * declared over this model, and onto the child fetch of every relation whose TARGET is this model,
   * so a per-language runtime routes the statement to the pooled driver registered under it
   * (`ConnectionRegistry`). Unregistered ⇒ LOUD, never a silent run against the wrong database.
   */
  connection?: string;
}

// ============================================
// Database Configuration
// ============================================

/** The `SecureContextOptions` that `mysql2` reads from `ssl`; it ignores the others. */
type Mysql2SecureContextOption =
  | 'pfx' | 'key' | 'passphrase' | 'cert' | 'ca' | 'crl'
  | 'ciphers' | 'ecdhCurve' | 'sigalgs' | 'secureOptions' | 'minVersion' | 'maxVersion';

/**
 * Connection security options of the `mysql2` driver, passed to `mysql2` as they are. An option that is
 * not set keeps the `mysql2` default. See the `mysql2` documentation for their meaning.
 *
 * MySQL 8 authenticates with `caching_sha2_password` by default. Over a connection without TLS, `mysql2`
 * 3.26.0 and later rejects it unless `serverPublicKey` or `allowPublicKeyRetrieval` is set.
 */
export interface Mysql2ConnectionOptions {
  /** TLS options, or the name of a `mysql2` SSL profile. Prefer TLS over the two options below. */
  readonly ssl?: string | (Pick<SecureContextOptions, Mysql2SecureContextOption> & { rejectUnauthorized?: boolean; verifyIdentity?: boolean });
  /**
   * The server's trusted RSA public key (PEM), used to encrypt the password without TLS.
   * Effective with `mysql2` 3.26.0 or later: 3.25.x ignores it with a warning and requests the key from
   * the server, so the key is NOT pinned there.
   */
  readonly serverPublicKey?: string | Buffer;
  /**
   * Allow requesting the server's RSA public key without TLS. The key cannot be verified: anyone on the
   * network path can substitute their own and recover the password.
   * Effective with `mysql2` 3.26.0 or later: 3.25.x ignores it with a warning and always requests the key.
   */
  readonly allowPublicKeyRetrieval?: boolean;
}

/**
 * Database connection configuration.
 * Used in `DBConfigOptions.config` and `DBConfigOptions.writerConfig`.
 * 
 * @example
 * ```typescript
 * const config: DBConfig = {
 *   driver: 'postgres',
 *   host: 'localhost',
 *   port: 5432,
 *   database: 'mydb',
 *   user: 'user',
 *   password: 'pass',
 * };
 * ```
 */
export interface DBConfig {
  /** Database driver: 'postgres' (default), 'sqlite', or 'mysql' */
  driver?: 'postgres' | 'sqlite' | 'mysql';
  /** Database host (for server-based DBs like PostgreSQL) */
  host?: string;
  /** Database port */
  port?: number;
  /** Database name or file path (for SQLite) */
  database: string;
  /** Username */
  user?: string;
  /** Password */
  password?: string;
  /** Maximum pool size */
  max?: number;
  /**
   * Seconds allowed for getting a connection (default: 30). With PostgreSQL this also bounds the wait
   * for a free connection when the pool is at `max`.
   */
  timeout?: number;
  /**
   * Milliseconds an unused pooled connection stays open before it is closed (PostgreSQL: 10000 by default;
   * MySQL: it stays open unless this is given)
   */
  idleTimeoutMillis?: number;
  /** Query timeout in seconds */
  queryTimeout?: number;
  /** Enable TCP keepalive on connections (recommended for serverless/Lambda) */
  keepAlive?: boolean;
  /** Delay in milliseconds before first keepalive probe (default: 10000) */
  keepAliveInitialDelayMillis?: number;
  /**
   * Run a PostgreSQL statement that repeats as a prepared statement, which PostgreSQL parses once per
   * connection. The model API does unless this is `false`; generated code does only when this is `true`.
   */
  preparedStatements?: boolean;
  /** TLS and public key options of the `mysql2` driver (`driver: 'mysql'` only) */
  mysql2?: Mysql2ConnectionOptions;
}

// ============================================
// Query Options
// ============================================

export interface SelectOptions {
  /** Order by clause. Accepts OrderSpec (Column.asc()/desc()) or raw string. */
  order?: import('./Column').OrderSpec | string;
  limit?: number;
  offset?: number;
  select?: string;
  group?: string;
  tableName?: string;
  append?: string;
  /** Lock the selected rows EXCLUSIVELY (` FOR UPDATE`). Mutually exclusive with {@link forShare}. */
  forUpdate?: boolean;
  /**
   * Lock the selected rows for SHARE (` FOR SHARE`): concurrent readers may take the same shared
   * lock, writers block until this transaction ends. The read-side twin of {@link forUpdate} (and
   * mutually exclusive with it). PostgreSQL / MySQL only — SQLite parses no locking clause.
   */
  forShare?: boolean;
  /**
   * JOIN clause to add to the query.
   * Can include parameters using ? placeholders.
   * @example
   * join: 'JOIN unnest(?::int[]) AS _keys(id) ON t.id = _keys.id'
   */
  join?: string;
  /**
   * Parameters for the JOIN clause (prepended to condition params).
   */
  joinParams?: unknown[];
  /**
   * CTE (Common Table Expression) to prepend to the query.
   * Used for window functions like ROW_NUMBER() or complex subqueries.
   * The SQL should use ? placeholders for parameters.
   * @example
   * cte: {
   *   name: 'ranked',
   *   sql: 'SELECT *, ROW_NUMBER() OVER (PARTITION BY user_id) AS _rn FROM posts WHERE user_id IN (?, ?)',
   *   params: [1, 2]
   * }
   */
  cte?: {
    name: string;
    sql: string;
    params: unknown[];
  };
}

/**
 * Insert options with type-safe column references.
 * @typeParam Model - The model class for type-safe column constraints
 */
export interface InsertOptions<Model = unknown> {
  tableName?: string;
  /**
   * If true, return PkeyResult with affected primary keys.
   * If false (default), return null for better performance.
   */
  returning?: boolean;
  /** @deprecated Use onConflict instead */
  conflict?: string;
  /**
   * Columns for ON CONFLICT clause (unique constraint columns).
   * Must be Column symbols from the same model for type safety.
   * @example
   * // Single column
   * onConflict: User.email
   * // Multiple columns (composite unique constraint)
   * onConflict: [UserPref.user_id, UserPref.key]
   */
  onConflict?: Column<unknown, Model> | Column<unknown, Model>[];
  /**
   * Columns to update on conflict.
   * Can be:
   * - 'all': Update all inserted columns
   * - Array of Column symbols from the same model
   * @example
   * // Update all columns
   * onConflictUpdate: 'all'
   * // Update specific columns
   * onConflictUpdate: [User.name, User.updated_at]
   */
  onConflictUpdate?: 'all' | Column<unknown, Model>[];
  /**
   * If true, ignore the insert on conflict (DO NOTHING).
   * Cannot be used with onConflictUpdate.
   */
  onConflictIgnore?: boolean;
}

export interface UpdateOptions {
  tableName?: string;
  /**
   * If true, return PkeyResult with affected primary keys.
   * If false (default), return null for better performance.
   */
  returning?: boolean;
}

export interface DeleteOptions {
  tableName?: string;
  /**
   * If true, return PkeyResult with affected primary keys.
   * If false (default), return null for better performance.
   */
  returning?: boolean;
}

/**
 * Options for updateMany operation.
 */
export interface UpdateManyOptions {
  /**
   * Columns that identify each row (used in WHERE/JOIN clause).
   * Must uniquely identify rows (primary key or unique constraint).
   */
  keyColumns: Column | Column[];
  /**
   * If true, return PkeyResult with affected primary keys.
   * If false (default), return null for better performance.
   */
  returning?: boolean;
}

// ============================================
// Internal Options (with raw RETURNING string)
// ============================================

/** @internal */
export interface InternalInsertOptions<Model = unknown> extends Omit<InsertOptions<Model>, 'returning'> {
  returning?: string;
}

/**
 * The primary key a RETURNING write's rows are keyed by — what a dialect without native RETURNING
 * (MySQL) needs to recover them (`src/scp/makesql/mysql-returning.ts`).
 * @internal
 */
export interface ReturningKey {
  columns: readonly string[];
  autoInc: string | null;
}

/** @internal */
export interface InternalUpdateOptions extends Omit<UpdateOptions, 'returning'> {
  returning?: string;
  /** The key {@link returning}'s rows are recovered by on MySQL. */
  returningKey?: ReturningKey;
}

/** @internal */
export interface InternalDeleteOptions extends Omit<DeleteOptions, 'returning'> {
  returning?: string;
  /** The key {@link returning}'s rows are recovered by on MySQL. */
  returningKey?: ReturningKey;
}

export interface TransactionOptions {
  retryOnError?: boolean;
  retryLimit?: number;
  retryDuration?: number;
  /** If true, always rollback instead of commit (useful for preview/dry-run) */
  rollbackOnly?: boolean;
  /** 
   * Override global useWriterAfterTransaction for this transaction.
   * If true, subsequent reads will use writer connection for writerStickyDuration.
   * @default Uses global setting (true by default)
   */
  useWriterAfterTransaction?: boolean;
  /**
   * A connection acquired with `DBModel.acquireConnection()`. The transaction runs on it instead of
   * taking a new one, and it is not released after COMMIT or ROLLBACK (the caller that acquired it
   * releases it). A connection error is not retried (the connection cannot be taken again); a
   * deadlock or serialization failure is retried on the same connection after ROLLBACK. Inside an
   * enclosing transaction it must be the enclosing transaction's own connection (else an error).
   */
  connection?: DBConnection;
}

// ============================================
// Database Configuration Options
// ============================================

/**
 * Options for database configuration.
 * Used with DBModel.setConfig() and DBModel.createDBBase().
 * 
 * @category Types
 */
export interface DBConfigOptions {
  /** Writer database configuration for reader/writer separation */
  writerConfig?: DBConfig;
  /** Logger instance */
  logger?: Logger;
  /** Hard limit for find() - throws if exceeded */
  findHardLimit?: number | null;
  /** Hard limit for hasMany lazy loading - throws if exceeded */
  hasManyHardLimit?: number | null;
  /**
   * Keep using writer connection after transaction completes.
   * Helps avoid stale reads due to replication lag.
   * @default true
   */
  useWriterAfterTransaction?: boolean;
  /**
   * Duration (in milliseconds) to keep using writer after transaction.
   * Only applies when useWriterAfterTransaction is true.
   * @default 5000
   */
  writerStickyDuration?: number;
}

// ============================================
// Query Result Types
// ============================================

export interface QueryExecuteResult {
  rows: Record<string, unknown>[];
  rowCount: number;
  command: string;
}

// ============================================
// Logger Interface
// ============================================

/** @internal */
export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

// ============================================
// Limit Configuration
// ============================================

/**
 * Configuration for query result limits.
 * Used to prevent accidentally loading too many records.
 * 
 * @category Types
 */
export interface LimitConfig {
  /**
   * Hard limit for find() queries.
   * If a query returns more than this many records, an exception is thrown.
   * Set to null to disable.
   * @default null (no limit)
   */
  findHardLimit?: number | null;

  /**
   * Hard limit for hasMany relation loading (batch total).
   * If a hasMany batch load returns more than this many records in total,
   * an exception is thrown.
   * Set to null to disable.
   * @default null (no limit)
   */
  hasManyHardLimit?: number | null;
}

/**
 * Error thrown when a query exceeds the configured limit.
 * 
 * @category Errors
 */
export class LimitExceededError extends Error {
  constructor(
    public readonly limit: number,
    /** 
     * Number of records returned. For find() with findHardLimit, this is limit+1 
     * (actual total may be higher). For relation loading, this is the exact count.
     */
    public readonly actualCount: number,
    public readonly context: 'find' | 'relation',
    public readonly modelName?: string,
    public readonly relationName?: string
  ) {
    const contextMsg = context === 'find'
      ? `find() on ${modelName || 'unknown'}`
      : `relation '${relationName}' on ${modelName || 'unknown'}`;
    const countMsg = context === 'find'
      ? `more than ${limit}`  // find() uses LIMIT N+1, so we only know it exceeded
      : `${actualCount}`;     // relation loading fetches N+1, so we know at least this many
    super(
      `Query limit exceeded: ${contextMsg} returned ${countMsg} records, ` +
      `but limit is ${limit}. This usually indicates a missing WHERE clause or ` +
      `an N+1 query pattern. Set a higher limit or use pagination.`
    );
    this.name = 'LimitExceededError';
  }
}

/**
 * Error thrown when a query is issued through a transaction after its function has settled, or when the
 * function settled while a query started inside it had not finished (the transaction is rolled back).
 *
 * @category Errors
 */
export class TransactionClosedError extends Error {
  /**
   * @param unfinished `true` when the transaction function settled while a query started inside it had not
   *   finished; `false` (default) for a query issued after the function settled.
   * @param options `cause`: the error the function failed with, when it failed while a query was unfinished.
   */
  constructor(unfinished = false, options?: { cause: unknown }) {
    super(
      (unfinished
        ? 'A query started inside the transaction had not finished when the transaction function settled. '
        : 'Query issued after the transaction function settled. ') +
      'Await every query started inside DBModel.transaction() before returning.',
      options
    );
    this.name = 'TransactionClosedError';
  }
}

/**
 * Error thrown when the database undid a transaction whose function caught the failure of a statement and went on.
 * Nothing the function wrote was saved. The failure is its `cause`; when that one can be retried, so can the transaction.
 *
 * @category Errors
 */
export class TransactionRolledBackError extends Error {
  /** @param savepoint a savepoint would have kept the transaction (PostgreSQL) */
  constructor(cause: unknown, savepoint = false) {
    super(
      'The transaction was rolled back: a statement in it failed, and nothing was saved. Let that error leave the transaction' +
        (savepoint ? ', or run the statement in a savepoint.' : '.'),
      { cause },
    );
    this.name = 'TransactionRolledBackError';
  }
}

/**
 * Error thrown when attempting write operations outside a transaction.
 * 
 * @category Errors
 */
export class WriteOutsideTransactionError extends Error {
  constructor(
    public readonly operation: string,
    public readonly modelName?: string
  ) {
    super(
      `Write operation "${operation}"${modelName ? ` on ${modelName}` : ''} requires a transaction. ` +
      `Call it inside transaction().`
    );
    this.name = 'WriteOutsideTransactionError';
  }
}

/**
 * Error thrown when attempting write operations inside withWriter() context.
 * 
 * @category Errors
 */
export class WriteInReadOnlyContextError extends Error {
  constructor(
    public readonly operation: string,
    public readonly modelName?: string
  ) {
    super(
      `Write operation "${operation}"${modelName ? ` on ${modelName}` : ''} is not allowed in withWriter() context. ` +
      `Call it inside transaction(), outside withWriter().`
    );
    this.name = 'WriteInReadOnlyContextError';
  }
}

// ============================================
// Column Definition Types
// ============================================

/**
 * ColumnDefs type - Maps property names to column name strings
 * Used for type-safe column references
 */
export type ColumnDefs<T> = {
  readonly [K in keyof T as T[K] extends Function ? never : K]: K & string;
};

// ============================================
// Condition Types (re-exported from DBConditions)
// ============================================

// Note: ConditionValue and ConditionObject are defined in DBConditions.ts
// and exported from index.ts

// ============================================
// Model Class Type
// ============================================

export interface DBModelStatic<T extends DBModelInstance = DBModelInstance> {
  new (): T;
  getTableName(): string;
  getUpdateTableName(): string;
  getGroupByClause(): string | null;
}

export interface DBModelInstance {
  typeCastFromDB(): void;
  getPkey(): Record<string, unknown> | null;
  setPkey(key: unknown): void;
  getPkeyString(): string;
  getSingleColId(): unknown;
}
