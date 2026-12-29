/**
 * litedbmodel - Type Definitions
 */

import type { SecureContextOptions } from 'node:tls';
import type { Column, OrderSpec, CondObject, Conds } from './Column';
import type { DBConnection } from './drivers/types';

// ============================================
// PkeyResult Type (Write operation return value)
// ============================================

/**
 * Result of write operations when returning: true is specified.
 * Contains primary key column(s) and their values for affected rows.
 * The order is the database's `RETURNING` order, which is not guaranteed. An update returns the rows its
 * conditions matched and a delete the rows it removed, each once; `values` is empty when no row matched.
 * 
 * @category Types
 */
// @implements CRUD-2, CRUD-3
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
// @implements MODEL-2, MODEL-3, GEN-6
export interface ModelOptions {
  /** DEFAULT_ORDER: Returns OrderSpec for default ordering */
  order?: () => OrderSpec;

  /**
   * FIND_FILTER: conditions added to every operation on the model's existing rows (find / findById / count /
   * update / delete / updateMany / relations), not to create / createMany, raw SQL or exists() / inSubquery()
   * subqueries. An update or delete still needs conditions of its own. Name columns without the table
   * (`[Entry.is_deleted, false]`): updateMany aliases the table.
   */
  filter?: () => Conds | CondObject;

  /** SELECT_COLUMN: Column selection string (default: '*') */
  select?: string;

  /** UPDATE_TABLE_NAME: Table name for INSERT/UPDATE operations */
  updateTable?: string;

  /** DEFAULT_GROUP: Returns Column(s) or string for default grouping */
  group?: () => Column | Column[] | string;

  /**
   * CONNECTION: the name of the database this model lives in, when there is more than one. Absent means the
   * default connection. Generated code routes every statement of this model to the driver registered under
   * the name, and refuses a name that is not registered.
   */
  connection?: string;
}

// ============================================
// Database Configuration
// ============================================

/** The `SecureContextOptions` that `mysql2` reads from `ssl`; it ignores the others. */
// @implements CONF-2
type Mysql2SecureContextOption =
  | 'pfx' | 'key' | 'passphrase' | 'cert' | 'ca' | 'crl'
  | 'ciphers' | 'ecdhCurve' | 'sigalgs' | 'secureOptions' | 'minVersion' | 'maxVersion';

/**
 * Connection security options of the `mysql2` driver, passed to `mysql2` as they are. An option that is
 * not set keeps the `mysql2` default. See the `mysql2` documentation for their meaning.
 *
 * MySQL 8 authenticates with `caching_sha2_password` by default. Over a connection without TLS, `mysql2`
 * 3.26.0 and later rejects it unless `serverPublicKey` or `allowPublicKeyRetrieval` is set.
 *
 * To use `verifyIdentity`, write the host as a name: `mysql2` does not check an IP address against the certificate.
 */
// @implements CONF-2, CONF-2-1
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
 * The TLS of a PostgreSQL connection: the fields of `mysql2.ssl`. `ca`, `cert` and `key` are PEM.
 */
// @implements CONF-5
export interface PostgresSslOptions extends Pick<SecureContextOptions, 'ca' | 'cert' | 'key'> {
  /**
   * `false` checks neither the certificate nor the name.
   * @default true
   */
  readonly rejectUnauthorized?: boolean;
  /**
   * Whether the certificate has to name the configured host, a name or an IP address.
   * @default true
   */
  readonly verifyIdentity?: boolean;
}

/** The settings of a PostgreSQL connection that only PostgreSQL has. */
// @implements CONF-5
export interface PostgresConnectionOptions {
  /**
   * Connect over TLS only, whatever `PGSSLMODE` says; a server without TLS fails the connection. Without it `pg`
   * reads `PGSSLMODE`. Without `ca` the certificate is checked against the certificate authorities of Node.js.
   */
  readonly ssl?: PostgresSslOptions;
}

/**
 * Database connection configuration.
 * Passed to `DBModel.setConfig` / `DBModel.createDBBase`, and used as `DBConfigOptions.writerConfig`.
 */
// @implements CONF-1, CONF-8, CONF-11, TX-6, CONF-2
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
  /** Minimum pooled connections kept open (PostgreSQL only; default: 0) */
  minPool?: number;
  /** PostgreSQL `search_path` of every connection, sent when the connection is made (PostgreSQL only; other drivers ignore it) */
  searchPath?: string;
  /**
   * Seconds allowed for getting a connection (default: 30). With PostgreSQL this also bounds the wait
   * for a free connection when the pool is at `max`.
   */
  timeout?: number;
  /**
   * Milliseconds an unused pooled connection stays open before it is closed (default: 10000). On a SQLite file, which has
   * one connection, only when it is written: unused by a request and a transaction for that long, it is closed, and the
   * next statement opens it again, without what was attached to it or set on it (`ATTACH`, `PRAGMA`, temporary tables).
   * 0: it stays open.
   */
  idleTimeoutMillis?: number;
  /** Query timeout in seconds. On SQLite it is not applied, and a warning says so: better-sqlite3 cannot stop a statement. */
  queryTimeout?: number;
  /** Enable TCP keepalive on connections (recommended for serverless/Lambda) */
  keepAlive?: boolean;
  /** Delay in milliseconds before first keepalive probe (default: 10000) */
  keepAliveInitialDelayMillis?: number;
  /**
   * PostgreSQL: whether a statement that repeats is a prepared statement of the connection, which the server parses once.
   * `false` where a pooler gives each transaction another connection.
   * @default true
   */
  preparedStatements?: boolean;
  /** TLS and public key options of the `mysql2` driver (`driver: 'mysql'`; on another driver the configuration fails) */
  mysql2?: Mysql2ConnectionOptions;
  /** TLS of a PostgreSQL connection (`driver: 'postgres'`; `postgres.ssl` on another driver fails the configuration) */
  postgres?: PostgresConnectionOptions;
}

// ============================================
// Query Options
// ============================================

// @implements COND-3, MODEL-2, QM-1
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
   * mutually exclusive with it). On SQLite both lock the writes to the whole database.
   */
  forShare?: boolean;
  /**
   * JOIN clause to add to the query.
   * Can include parameters using ? placeholders.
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
// @implements CRUD-2, CRUD-5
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
   */
  onConflict?: Column<unknown, Model> | Column<unknown, Model>[];
  /**
   * Columns to update on conflict.
   * Can be:
   * - 'all': Update all inserted columns
   * - Array of Column symbols from the same model
   */
  onConflictUpdate?: 'all' | Column<unknown, Model>[];
  /**
   * If true, ignore the insert on conflict (DO NOTHING).
   * Cannot be used with onConflictUpdate.
   */
  onConflictIgnore?: boolean;
}

// @implements CRUD-2
export interface UpdateOptions {
  tableName?: string;
  /**
   * If true, return PkeyResult with affected primary keys.
   * If false (default), return null for better performance.
   */
  returning?: boolean;
}

// @implements CRUD-2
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
// @implements CRUD-6, CRUD-2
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
// @implements CRUD-2, CRUD-5
export interface InternalInsertOptions<Model = unknown> extends Omit<InsertOptions<Model>, 'returning'> {
  returning?: string;
}

/** @internal */
// @implements CRUD-2, CRUD-4
export interface InternalUpdateOptions extends Omit<UpdateOptions, 'returning'> {
  returning?: readonly string[];
}

/** @internal */
// @implements CRUD-2, CRUD-4
export interface InternalDeleteOptions extends Omit<DeleteOptions, 'returning'> {
  returning?: readonly string[];
}

// @implements TX-10, TX-7
export interface TransactionOptions {
  /** Run the function again after a deadlock, a serialization failure or a connection error (default: true) */
  retryOnError?: boolean;
  /** Attempts in total (default: 3) */
  retryLimit?: number;
  /** Milliseconds before the second attempt; each further one waits twice as long (default: 200) */
  retryDuration?: number;
  /** If true, always rollback instead of commit (useful for preview/dry-run) */
  rollbackOnly?: boolean;
  /**
   * A connection acquired with `DBModel.acquireConnection()`. The transaction runs on it instead of
   * taking a new one, and it is not released after COMMIT or ROLLBACK (the caller that acquired it
   * releases it). A connection error is not retried (the connection cannot be taken again); a
   * deadlock or serialization failure is retried on the same connection after ROLLBACK. Inside an
   * enclosing transaction it must be the enclosing transaction's own connection (else an error).
   * One of another database is an error.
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
// @implements CONF-1, RW-1, RW-2, CONF-3, LIMIT-1
export interface DBConfigOptions {
  /** Writer database configuration for reader/writer separation */
  writerConfig?: DBConfig;
  /** Logger instance */
  logger?: Logger;
  /** Hard limit for find() - throws if exceeded */
  findHardLimit?: number | null;
  /** Hard limit for hasMany lazy loading - throws if exceeded */
  hasManyHardLimit?: number | null;
}

// ============================================
// Logger Interface
// ============================================

/** Receives the library's log messages; pass one as `DBConfigOptions.logger`. */
// @implements CONF-3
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
// @implements LIMIT-1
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
// @implements LIMIT-1
export class LimitExceededError extends Error {
  // @implements LIMIT-1
  constructor(
    public readonly limit: number,
    /** 
     * Number of records read: a read over its limit stops at limit + 1, a relation too, so
     * the actual total may be higher.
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
      : `${actualCount}`;     // a relation is read up to N+1 too: at least this many
    super(
      `Query limit exceeded: ${contextMsg} returned ${countMsg} records, ` +
      `but limit is ${limit}. This usually indicates a missing WHERE clause or ` +
      `an N+1 query pattern. Set a higher limit or use pagination.`
    );
    this.name = 'LimitExceededError';
  }

  // The names `litedbmodel/scp` has for them.
  /** {@link actualCount} */
  // @implements LIMIT-1
  get count(): number {
    return this.actualCount;
  }
  /** {@link modelName} */
  // @implements LIMIT-1
  get model(): string | undefined {
    return this.modelName;
  }
  /** {@link relationName} */
  // @implements LIMIT-1
  get relation(): string | undefined {
    return this.relationName;
  }
}

/**
 * Error thrown when a query is issued through a transaction after its function has settled, or when the
 * function settled while a query started inside it had not finished (the transaction is rolled back).
 *
 * @category Errors
 */
// @implements TX-2, TX-3, TX-2-1, TX-3-1
export class TransactionClosedError extends Error {
  /**
   * @param unfinished `true` when the transaction function settled while a query started inside it had not
   *   finished; `false` (default) for a query issued after the function settled.
   * @param options `cause`: the error the function failed with, when it failed while a query was unfinished.
   */
  // @implements TX-2, TX-3, TX-2-1, TX-3-1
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
// @implements TX-13
export class TransactionRolledBackError extends Error {
  /** @param savepoint a savepoint would have kept the transaction (PostgreSQL) */
  // @implements TX-13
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
// @implements TX-9
export class WriteOutsideTransactionError extends Error {
  /** @param ended the transaction function ended its transaction with a COMMIT or a ROLLBACK of its own */
  // @implements TX-9
  constructor(
    public readonly operation: string,
    public readonly modelName?: string,
    ended = false
  ) {
    super(
      `Write operation "${operation}"${modelName ? ` on ${modelName}` : ''} requires a transaction. ` +
      (ended ? 'The function ended its transaction with a COMMIT or a ROLLBACK of its own: open another one. ' : '') +
      `Use DBModel.transaction() to wrap write operations.`
    );
    this.name = 'WriteOutsideTransactionError';
  }
}

/**
 * Error thrown when SQL runs where no request scope holds its connection: outside any request scope,
 * or in a `Middleware.run` scope whose end is not known (its function returned no Promise, outside an
 * HTTP request). The message names the line to add.
 *
 * @category Errors
 */
// @implements REQ-1
export class SqlOutsideScopeError extends Error {
  // @implements REQ-1
  constructor(message: string) {
    super(message);
    this.name = 'SqlOutsideScopeError';
  }
}

/**
 * Error thrown when attempting write operations inside withWriter() context.
 * 
 * @category Errors
 */
// @implements RW-3
export class WriteInReadOnlyContextError extends Error {
  // @implements RW-3
  constructor(
    public readonly operation: string,
    public readonly modelName?: string
  ) {
    super(
      `Write operation "${operation}"${modelName ? ` on ${modelName}` : ''} is not allowed in withWriter() context. ` +
      `Use DBModel.transaction() for write operations.`
    );
    this.name = 'WriteInReadOnlyContextError';
  }
}

// ============================================
// Condition Types (re-exported from DBConditions)
// ============================================

// Note: ConditionValue and ConditionObject are defined in DBConditions.ts
// and exported from index.ts

