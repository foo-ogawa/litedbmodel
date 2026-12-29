/**
 * litedbmodel - Base Model Class
 */

import { AsyncLocalStorage } from 'async_hooks';
import { DBBoolValue, DBNullValue, DBNotNullValue, DBImmediateValue, DBToken, sqlAsValue, UNKNOWN_COLUMN, DBSubquery, DBExists, type SubqueryCondition, type SqlCastFormatter } from './DBValues';
import { getSqlCastFormatter } from './drivers';
import { normalizeConditions, withDefaultFilter, defaultFilterFragment, type ConditionObject } from './DBConditions';
import { initDBHandler, getDBHandler, createHandlerWithConnection, getTypeCastForDriver, DBHandler, type DBConfig, type DBConnection } from './DBHandler';
import type { SelectOptions, InsertOptions, UpdateOptions, DeleteOptions, UpdateManyOptions, TransactionOptions, LimitConfig, DBConfigOptions, PkeyResult, InternalInsertOptions, InternalUpdateOptions, InternalDeleteOptions, ReturningKey } from './types';
import { LimitExceededError, WriteOutsideTransactionError, WriteInReadOnlyContextError } from './types';
import { type Column, type OrderSpec, type CVs, type Conds, type CondsOf, type OrCondOf, type ColumnsOf, createColumn, columnsToNames, pairsToRecord, condsToRecord, serializeCondValue, assertOneEach, asText, orderToString, createOrCond, SKIP, holdsSkip, skipAsValue } from './Column';
import { type SqlFragment, type SqlCondition, type SqlTypedFragment, isAnySqlFragment, assertNoFragment } from './SqlFragment';
import { createMiddleware as createMiddlewareFn, type Middleware, type MiddlewareClass, type MiddlewareConfig, type CreatedMiddlewareClass, type ExecuteResult } from './Middleware';
import { serializeRecord, getColumnMeta, isNumberColumn, isOneValueColumn, isTextColumn, getPrimaryKey, getSqlCastMap, type KeyPair, type CompositeKeyPairs } from './decorators';
import { getTypeCast, getSqlBuilder } from './drivers';
import { castsWrittenValue } from './drivers/pg-array-param';
import { getTypeCast as currentTypeCast, type TypeCastFunctions } from './TypeCast';
import { defaultLogger, takeScope, type DriverTypeCast, type PkeyMatch } from './drivers/types';
import { isConnectionError, isUnretriedConnectionError, assertNestedConnection, createTransactionGuard } from './connection-errors';
import { isRetryableTxError } from './scp/tx-options';

// Import LazyRelation module (static import for Vitest compatibility)
import { LazyRelationContext, type RelationType, type RelationConfig } from './LazyRelation';

// Phase F-2 (#105): the SCP runtime bridge — puts DBModel's pooled execution on the Phase A-E runtime
// (real tx / reader-writer routing / multi-DB / middleware). Wired for the live pg/mysql dialects;
// sqlite + an uninitialized handler keep the v1 in-proc path. Every statement — a v1-built SELECT as
// much as a compiled write bundle — reaches the DB through this ONE ctx seam.
import {
  buildContextFromConfig,
  executeWriteAsync,
  compileCreateBundle,
  renderRawSql,
  scpRuntimeGeneration,
  type RuntimeContext,
  type DeriveColumnsOptions,
  type ModelClassLike as ModelLike,
} from './scp/dbmodel-runtime';
import { mysqlPkHint } from './scp/makesql/mysql-returning';
import {
  transaction as scpTransaction,
  currentPinnedAsyncConnection,
  runWithPinnedAsyncConnection,
  type AsyncConnection,
  type AsyncExecutionContext,
  type PinnedTx,
} from './scp/exec-context';
import { bitColumns, keepBits, readBits } from './scp/coltype';
import { rawExecuteAsync, isReadOnlyStatement, type RawResult } from './scp/middleware';
// The row-lock tail SSoT (` FOR UPDATE` / ` FOR SHARE`) — shared with the SCP `compileSelect`, so the
// imperative builder and the compiled statement render byte-identical locking clauses.
import { lockTail, pageCountText } from './scp/makesql/compile-select';
import { WriterStickyClock, withWriter as scpWithWriter } from './scp/connection-routing';
import type { Scope } from 'behavior-contracts/runtime';

// Transaction context stored in AsyncLocalStorage
interface TransactionContext {
  connection: DBConnection;
  /** The connection the transaction was opened on, when it was given (`connection` is what func sees) */
  opened?: DBConnection;
  handler?: DBHandler;
  /** It was begun on a connection of the driver, with a middleware registered, and not on the pools of the SCP runtime. */
  readonly onDriver?: true;
}

// Has a transaction begun on a connection of the driver? Until then no statement looks for one
let driverTransactions = false;

// SCP-route connections returned by `acquireConnection()` → the SCP pool connection they stand for
const scpAcquired = new WeakMap<DBConnection, AsyncConnection>();

// Writer context for withWriter() (read-only writer access)
interface WriterContext {
  readonly: true;  // Marker to indicate write operations should fail
}

// AsyncLocalStorage for transaction context
const transactionContext = new AsyncLocalStorage<TransactionContext>();

// AsyncLocalStorage for writer context (for withWriter())
const writerContext = new AsyncLocalStorage<WriterContext>();

/**
 * Get current transaction context (if in a transaction)
 */
export function getTransactionContext(): TransactionContext | undefined {
  return transactionContext.getStore();
}

/**
 * Get current transaction connection (if in a transaction)
 */
export function getTransactionConnection(): DBConnection | undefined {
  return transactionContext.getStore()?.connection;
}

/**
 * @deprecated Use getTransactionConnection() instead
 * @internal
 */
export function getTransactionClient(): DBConnection | undefined {
  return getTransactionConnection();
}

// ============================================
// DBModel - Base Model Class
// ============================================

/** The casts of each driver, made once. */
const readTypeCasts: Partial<Record<'postgres' | 'mysql' | 'sqlite', TypeCastFunctions>> = {};
/**
 * The column, bare or in parentheses, of a condition key that compares it with a value, with a list (of `?`s and fixed
 * values) or with the two ends of a range.
 */
const COLUMN_KEY = /^\s*(?:\(\s*)?(?:`?(\w+)`?\.)?`?(\w+)`?(?:\s*\))?(?:\s+NOT)?(?:\s*\bIN\s*\(\s*(?:\?|-?\d+(?:\.\d+)?|NULL|'[^'?\\]*'|\w+\(\s*\))(?:\s*,\s*(?:\?|-?\d+(?:\.\d+)?|NULL|'[^'?\\]*'|\w+\(\s*\)))*\s*\)|\s+BETWEEN\s+\?\s+AND\s+\?)?\s*$/i;
const columnFormatters = new WeakMap<object, SqlCastFormatter>();

/**
 * Base class for all database models in litedbmodel.
 * Provides CRUD operations, relations, transactions, and middleware support.
 * 
 * DBModel is designed for explicit SQL control with type-safe operations:
 * - Condition tuples `[Column, value]` for compile-time validation
 * - Symbol-based columns for IDE refactoring support
 * - Transparent N+1 prevention via automatic batch loading
 * - Reader/writer separation for production deployments
 * 
 * @example
 * ```typescript
 * import { DBModel, model, column } from 'litedbmodel';
 * 
 * // 1. Define model
 * @model('users')
 * class UserModel extends DBModel {
 *   @column.number() id?: number;
 *   @column.text() name?: string;
 *   @column.text() email?: string;
 *   @column.boolean() is_active?: boolean;
 * }
 * export const User = UserModel.asModel();
 * 
 * // 2. Configure database
 * DBModel.setConfig({
 *   host: 'localhost',
 *   database: 'mydb',
 *   user: 'user',
 *   password: 'pass',
 * });
 * 
 * // 3. CRUD operations (writes require transaction)
 * await DBModel.transaction(async () => {
 *   await User.create([
 *     [User.name, 'John'],
 *     [User.email, 'john@example.com'],
 *   ]);
 *   await User.update([[User.id, 1]], [[User.name, 'Jane']]);
 *   await User.delete([[User.is_active, false]]);
 * });
 * 
 * // 4. Read operations
 * const users = await User.find([[User.is_active, true]]);
 * const john = await User.findOne([[User.email, 'john@example.com']]);
 * ```
 * 
 * @category Core
 */
export abstract class DBModel {
  // ============================================
  // Static Table Configuration (Override in derived classes)
  // ============================================

  /** @internal Table name — use getTableName() for external access */
  protected static TABLE_NAME: string = '';

  /**
   * Returns the model class with type-safe column properties.
   * Use this instead of manual casting with `ColumnsOf`.
   * 
   * @example
   * ```typescript
   * @model('users')
   * class UserModel extends DBModel {
   *   @column.number() id?: number;
   *   @column.text() name?: string;
   * }
   * export const User = UserModel.asModel();
   * export type User = UserModel;
   * 
   * // Now you can use User.id, User.name as Column references
   * await User.find([[User.name, 'John']]);
   * ```
   */
  static asModel<T extends typeof DBModel>(this: T): T & ColumnsOf<InstanceType<T>> {
    return this as T & ColumnsOf<InstanceType<T>>;
  }

  /** @internal Table name for UPDATE/DELETE — use getUpdateTableName() for external access */
  protected static UPDATE_TABLE_NAME: string | null = null;

  /** @internal Default SELECT columns — set via @model decorator */
  protected static SELECT_COLUMN: string = '*';

  /** @internal Default ORDER BY — set via @model decorator */
  protected static DEFAULT_ORDER: OrderSpec | null = null;

  /** @internal Default GROUP BY — set via @model decorator */
  protected static DEFAULT_GROUP: Column | Column[] | string | null = null;

  /** @internal Default filter conditions — set via @model decorator */
  protected static FIND_FILTER: Conds | null = null;

  /**
   * SQL query for query-based models (view models, aggregations, etc.)
   * When defined, the model uses this query as a CTE instead of TABLE_NAME.
   * 
   * @example
   * ```typescript
   * // Static query
   * static QUERY = `
   *   SELECT users.id, COUNT(posts.id) as post_count
   *   FROM users LEFT JOIN posts ON users.id = posts.user_id
   *   GROUP BY users.id
   * `;
   * ```
   */
  static QUERY: string | SqlFragment | SqlCondition | SqlTypedFragment | null = null;

  /**
   * Query parameters for QUERY (set via withQuery())
   * @internal
   */
  protected static _queryParams: unknown[] | null = null;

  /** @internal Primary key columns — set via @model decorator */
  protected static PKEY_COLUMNS: Column[] | null = null;

  /** @internal Sequence name — set via @model decorator */
  protected static SEQ_NAME: string | null = null;

  /** @internal ID type — set via @model decorator */
  protected static ID_TYPE: 'serial' | 'uuid' | null = null;

  // ============================================
  // Database Configuration
  // ============================================

  /** Database config */
  protected static _dbConfig: DBConfig | null = null;

  /** Limit config for safety guards */
  protected static _limitConfig: LimitConfig = {};

  /** Configuration options for reader/writer separation */
  protected static _configOptions: DBConfigOptions = {
    useWriterAfterTransaction: true,
    writerStickyDuration: 5000,
  };

  /** Writer-sticky clock of the v1 execution path (the SCP runtime carries its own in its routing). */
  protected static _writerSticky: WriterStickyClock = new WriterStickyClock();

  /**
   * The Phase A-E SCP runtime context (built lazily from `_dbConfig` for the live pg/mysql dialects).
   * `null` when not yet built; `false` when the config is sqlite / uninitialized (⇒ v1 in-proc path,
   * the backward-compat fallback). Rebuilt on `setConfig`. Phase F-2 (#105). @internal
   */
  protected static _scpRuntime: RuntimeContext | null | false = null;

  /**
   * The `scpRuntimeGeneration()` a cached `_scpRuntime` was built at. `closeAllPools()` bumps that
   * generation and closes the pools; a cache from an older generation therefore points at a CLOSED pool
   * and must be rebuilt on next use (#182). `-1` = never built. @internal
   */
  protected static _scpRuntimeGen: number = -1;

  /**
   * Get the SCP runtime context for this model's config (Phase F-2 / #105), lazily built from
   * `_dbConfig`. Returns `null` when the model should use the v1 in-proc path (sqlite, or no live
   * config, or the pg/mysql peer dep is unavailable) — the backward-compat fallback (empty middleware
   * / single-DB / sqlite behavior unchanged). The routed reader/writer pools, writer-sticky, and the
   * ctx seam (middleware + tx-pinning) all come from here. @internal
   */
  protected static _getScpRuntime(): RuntimeContext | null {
    if (this._scpRuntime === false) return null;
    // A cached runtime is reusable only while its pools are still open — i.e. its generation still matches.
    // After a `closeAllPools()` bumped the generation, the cache points at a closed pool; fall through to
    // rebuild rather than hand back a runtime whose `acquire()` throws "pool after end" (#182).
    if (this._scpRuntime !== null && this._scpRuntimeGen === scpRuntimeGeneration()) return this._scpRuntime;
    const config = this._dbConfig;
    const driver = config?.driver ?? (config ? 'postgres' : undefined);
    if (config === null || driver === 'sqlite' || driver === undefined) {
      this._scpRuntime = false;
      return null;
    }
    try {
      const rt = buildContextFromConfig(
        {
          ...(config.host !== undefined ? { host: config.host } : {}),
          ...(config.port !== undefined ? { port: config.port } : {}),
          ...(config.database !== undefined ? { database: config.database } : {}),
          ...(config.user !== undefined ? { user: config.user } : {}),
          ...(config.password !== undefined ? { password: config.password } : {}),
          ...(config.max !== undefined ? { max: config.max } : {}),
          ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
          ...(config.queryTimeout !== undefined ? { queryTimeout: config.queryTimeout } : {}),
          ...(config.idleTimeoutMillis !== undefined ? { idleTimeoutMillis: config.idleTimeoutMillis } : {}),
          ...(config.keepAlive !== undefined ? { keepAlive: config.keepAlive } : {}),
          ...(config.keepAliveInitialDelayMillis !== undefined ? { keepAliveInitialDelayMillis: config.keepAliveInitialDelayMillis } : {}),
          ...(config.mysql2 !== undefined ? { mysql2: config.mysql2 } : {}),
          driver: driver as 'postgres' | 'mysql',
        },
        {
          ...(this._configOptions.writerConfig !== undefined ? { writerConfig: this._configOptions.writerConfig as never } : {}),
          ...(this._configOptions.useWriterAfterTransaction !== undefined ? { useWriterAfterTransaction: this._configOptions.useWriterAfterTransaction } : {}),
          ...(this._configOptions.writerStickyDuration !== undefined ? { writerStickyDuration: this._configOptions.writerStickyDuration } : {}),
        },
      );
      this._scpRuntime = rt;
      this._scpRuntimeGen = scpRuntimeGeneration();
      return rt;
    } catch {
      // The pg/mysql peer dep is unavailable (or pool construction failed) — fall back to the v1 path.
      this._scpRuntime = false;
      return null;
    }
  }

  /**
   * Reset the cached SCP runtime (called on `setConfig`). This clears the CACHE only; it does not close
   * the displaced runtime's pools, because `setConfig` is synchronous and closing is not.
   *
   * It used to say the caller closed them. It did not — `setConfig` only called this — so every
   * reconfigure leaked a routed pool set with no handle left to reach it. The displaced runtime stays in
   * `dbmodel-runtime`'s own registry and is closed by `closeAllPools()`. @internal
   */
  protected static _resetScpRuntime(): void {
    this._scpRuntime = null;
  }

  /** Cached §4.1 column-type overrides for the SCP read/write bundle (per class). @internal */
  private static _scpColumnTypesCache: WeakMap<object, DeriveColumnsOptions> = new WeakMap();

  /**
   * The §4.1 column-type OVERRIDES for the SCP read/write bundle (the F1 `columnTypes` escape hatch).
   * A column whose SQL type cannot be derived from its family — `@column.number()`, whose JS `number`
   * backs an INTEGER just as well as a REAL/DECIMAL (pg returns DECIMAL as a string that an `int32`
   * materialize REJECTS) — would otherwise take the blanket-INTEGER default and THROW. Because
   * the DBModel read path does its OWN v1 de-box (`_createInstance` → `typeCastFromDB`), the SCP typed
   * read only needs a NON-THROWING, passthrough-safe SQL type for such columns: we pin them to `TEXT`
   * (passthrough — the driver value flows through unchanged, then v1 casts it). Columns WITH a derivable
   * type (every family but `@column.number()`) keep it. This preserves the v1 read contract exactly
   * (int→number, string→string) while never throwing on a column whose width the model did not state.
   * @internal
   */
  protected static _scpColumnTypes(): DeriveColumnsOptions | undefined {
    const cached = DBModel._scpColumnTypesCache.get(this);
    if (cached !== undefined) return cached;
    const meta = getColumnMeta(this);
    const columnTypes: Record<string, string> = {};
    if (meta !== undefined) {
      for (const [propKey, m] of meta) {
        const baseSqlType = (m as { baseSqlType?: string }).baseSqlType;
        // A column with an EXPLICIT `@column.*` family (`sqlCast`: boolean / bigint / uuid / jsonb /
        // date / timestamp / *Array) keeps its derived SQL type — that family de-box matches v1's.
        if (m.sqlCast !== undefined) continue;
        // A cast-free family that still DECLARES its SQL type (`@column.text()` → TEXT) is
        // unambiguous — keep it, so the SCP typed de-box fires exactly as the v1 contract.
        if (baseSqlType !== undefined) continue;
        // What remains states no SQL type at all: `@column.number()` (AMBIGUOUS — a JS number backs an
        // INTEGER just as well as a DECIMAL/NUMERIC column, and pg returns DECIMAL as a string that
        // `int32` materialize would REJECT), `@column.passthrough()` and `@column.custom()`. Pin these
        // to `TEXT` = passthrough:
        // the DBModel path does its OWN v1 de-box (`_createInstance` → `typeCastFromDB`), so the SCP
        // read only needs a NON-THROWING passthrough (int→number, decimal→number, string→string — the
        // exact v1 read contract). This is F1's `columnTypes` escape hatch for the un-derivable number.
        columnTypes[propKey] = 'TEXT';
      }
    }
    const result: DeriveColumnsOptions = { columnTypes };
    DBModel._scpColumnTypesCache.set(this, result);
    return result;
  }

  /**
   * Is the SCP execution path usable RIGHT NOW? The v1 method/SQL middleware system
   * (`src/Middleware.ts` + `DBModel.use`) is a SEPARATE registry from the SCP middleware chain, so a
   * registered v1 middleware must keep the v1 execute path (its `execute`/method hooks fire exactly as
   * before — backward-compat). With NO v1 middleware, the SCP path (routing/tx via the ctx seam, plus
   * the SCP middleware chain for `src/scp` `use()`) drives execution. Phase F-2 (#105). @internal
   */
  protected static _scpUsable(): boolean {
    return DBModel._middlewares.length === 0 && !(driverTransactions && this._getTransactionContext().getStore()?.onDriver);
  }

  /**
   * Initialize DBModel with database config.
   * Call this once at application startup.
   * 
   * @example
   * ```typescript
   * import { DBModel } from 'litedbmodel';
   * 
   * // Basic configuration
   * DBModel.setConfig({
   *   host: 'localhost',
   *   port: 5432,
   *   database: 'mydb',
   *   user: 'user',
   *   password: 'pass',
   * });
   * 
   * // With reader/writer separation
   * DBModel.setConfig(
   *   { host: 'reader.db.example.com', database: 'mydb', ... },
   *   {
   *     writerConfig: { host: 'writer.db.example.com', database: 'mydb', ... },
   *     useWriterAfterTransaction: true,  // Keep using writer after transaction
   *     writerStickyDuration: 5000,       // Duration in ms
   *   }
   * );
   * ```
   */
  static setConfig(
    config: DBConfig,
    options?: DBConfigOptions
  ): void {
    initDBHandler(config, { 
      writerConfig: options?.writerConfig, 
      logger: options?.logger,
      useWriterAfterTransaction: options?.useWriterAfterTransaction,
      writerStickyDuration: options?.writerStickyDuration,
    });
    this._dbConfig = config;
    this._limitConfig = {
      findHardLimit: options?.findHardLimit,
      hasManyHardLimit: options?.hasManyHardLimit,
    };
    this._configOptions = {
      ...this._configOptions,
      ...options,
    };
    this._writerSticky = new WriterStickyClock({
      useWriterAfterTransaction: this._configOptions.useWriterAfterTransaction,
      writerStickyDuration: this._configOptions.writerStickyDuration,
    });
    // Phase F-2 (#105): drop the cached SCP runtime so the next op rebuilds it from the new config
    // (new reader/writer pools + routing). The v1 DBHandler above still owns its own pools (used by
    // the v1 fallback path + tx-context bridging); the SCP runtime owns the routed pools for the
    // SCP execution path. Rebuilt lazily on first use.
    this._resetScpRuntime();
  }

  /**
   * Get current limit configuration.
   */
  static getLimitConfig(): LimitConfig {
    return { ...this._limitConfig };
  }

  /**
   * Update limit configuration.
   * @example
   * ```typescript
   * // Set limits after initial config
   * DBModel.setLimitConfig({ findHardLimit: 5000, hasManyHardLimit: 500 });
   * 
   * // Disable limits
   * DBModel.setLimitConfig({ findHardLimit: null, hasManyHardLimit: null });
   * ```
   */
  static setLimitConfig(config: LimitConfig): void {
    this._limitConfig = { ...this._limitConfig, ...config };
  }

  /**
   * Get database config
   */
  static getDBConfig(): DBConfig | null {
    return this._dbConfig;
  }

  /**
   * Get the database driver type.
   * Returns 'postgres', 'mysql', or 'sqlite'.
   */
  static getDriverType(): 'postgres' | 'mysql' | 'sqlite' {
    return this.getHandler().getDriverType();
  }

  /**
   * The casts for the values this model's driver returns; the configured ones where no handler is
   * initialized. Read by the `typeCastFromDB` that `@model` generates. @internal
   */
  static _readTypeCast(): TypeCastFunctions {
    let driver: 'postgres' | 'mysql' | 'sqlite';
    try {
      driver = this.getDriverType();
    } catch {
      return currentTypeCast();
    }
    return readTypeCasts[driver] ??= getTypeCastForDriver(driver);
  }

  /**
   * Get SQL cast formatter for the current driver.
   * Returns undefined if DBHandler is not initialized (safe for tests).
   * @internal
   */
  protected static _getSqlCastFormatter(): SqlCastFormatter | undefined {
    let formatter: SqlCastFormatter;
    try {
      formatter = getSqlCastFormatter(this.getDriverType());
    } catch {
      // DBHandler not initialized - return undefined (no casting)
      return undefined;
    }
    return formatter.listPlaceholder === undefined ? formatter : this._columnFormatter(formatter);
  }

  /** `formatter` that also says the `sqlCast` of the column of this model a condition key names (`col`, `table.col NOT`, `col IN (?)`). */
  private static _columnFormatter(formatter: SqlCastFormatter): SqlCastFormatter {
    let bound = columnFormatters.get(this);
    if (bound === undefined) {
      const casts = getSqlCastMap(this);
      const columnCast = (key: string): string | undefined => {
        const named = COLUMN_KEY.exec(key);
        if (named === null || (named[1] !== undefined && named[1] !== this.getTableName())) return UNKNOWN_COLUMN;
        return casts.get(named[2]);
      };
      bound = Object.assign((placeholder: string, sqlType: string) => formatter(placeholder, sqlType), formatter, { columnCast });
      columnFormatters.set(this, bound);
    }
    return bound;
  }

  /**
   * A subquery's `[column, value]` conditions, each literal value bound the way the column's family
   * writes it (see {@link _getConditionTypeCast}); a correlation reference passes through, and a
   * condition whose value is `SKIP` is left out.
   * @internal
   */
  protected static _subqueryConditions(
    conditions: ReadonlyArray<readonly [Column<any, any>, unknown]>
  ): SubqueryCondition[] {
    const typeCast = this._getConditionTypeCast();
    return conditions
      .filter(([, value]) => value !== SKIP)
      .map(([col, value]) => ({
        column: col,
        value: serializeCondValue(col, value, typeCast),
      }));
  }

  /**
   * The driver's type cast a condition value binds with — the one a create / update serializes with.
   * Returns undefined if DBHandler is not initialized, like {@link _getSqlCastFormatter}.
   * @internal
   */
  protected static _getConditionTypeCast(): DriverTypeCast | undefined {
    try {
      return getTypeCast(this.getDriverType());
    } catch {
      return undefined;
    }
  }

  /**
   * Get a DBHandler instance for this model: the transaction's handler inside a transaction, else the
   * default handler (whose reads `execute()` sends to the writer inside `withWriter()` or while
   * writer-sticky).
   */
  protected static getHandler(): DBHandler {
    const txContext = this._getTransactionContext().getStore();
    if (txContext) {
      if (!txContext.handler) {
        txContext.handler = createHandlerWithConnection(txContext.connection);
      }
      return txContext.handler;
    }
    return getDBHandler();
  }

  /**
   * Check if this async chain should read from the writer because it committed a transaction within
   * `writerStickyDuration` (read-your-writes for the request that wrote).
   */
  protected static _shouldUseWriterSticky(): boolean {
    return this._writerSticky.isSticky();
  }

  /**
   * Get transaction context storage.
   * Override in subclass to use independent transaction context.
   */
  protected static _getTransactionContext(): AsyncLocalStorage<TransactionContext> {
    return transactionContext;
  }

  /**
   * Get writer context storage.
   * Override in subclass to use independent writer context.
   */
  protected static _getWriterContext(): AsyncLocalStorage<WriterContext> {
    return writerContext;
  }

  /**
   * Check if currently in a withWriter context.
   */
  static inWriterContext(): boolean {
    return this._getWriterContext().getStore() !== undefined;
  }

  // ============================================
  // Middleware System
  // ============================================

  /** Middleware class stack */
  private static _middlewares: MiddlewareClass[] = [];

  /**
   * Register a middleware class to intercept DBModel methods.
   * 
   * Each request gets its own middleware instance via AsyncLocalStorage.
   * 
   * @param MiddlewareClass - Middleware class to register
   * @returns Function to unregister the middleware
   * 
   * @example
   * ```typescript
   * class LoggerMiddleware extends Middleware {
   *   logs: string[] = [];
   *   
   *   async execute(next: NextExecute, sql: string, params?: unknown[]) {
   *     this.logs.push(sql);
   *     const start = Date.now();
   *     const result = await next(sql, params);
   *     console.log(`SQL: ${sql} (${Date.now() - start}ms)`);
   *     return result;
   *   }
   *   
   *   getLogs() {
   *     return this.logs;
   *   }
   * }
   * 
   * DBModel.use(LoggerMiddleware);
   * 
   * // One request
   * await Middleware.run(async () => {
   *   await handleRequest();
   *   console.log(LoggerMiddleware.getCurrentContext().getLogs());
   * });
   * ```
   */
  static use(MiddlewareClass: MiddlewareClass): () => void {
    this._middlewares.push(MiddlewareClass);
    
    return () => {
      const index = this._middlewares.indexOf(MiddlewareClass);
      if (index !== -1) {
        this._middlewares.splice(index, 1);
      }
    };
  }

  /**
   * Create a middleware class from a configuration object.
   * 
   * This is a simpler alternative to extending the Middleware class directly.
   * Each request gets its own copy of the state object via AsyncLocalStorage.
   * 
   * @param config - Middleware configuration with state and hook functions
   * @returns A middleware class that can be passed to DBModel.use()
   * 
   * @example
   * ```typescript
   * // Simple logger (no state)
   * const LoggerMiddleware = DBModel.createMiddleware({
   *   execute: async function(next, sql, params) {
   *     console.log('SQL:', sql);
   *     return next(sql, params);
   *   }
   * });
   * 
   * // With per-request state
   * const TenantMiddleware = DBModel.createMiddleware({
   *   state: { tenantId: 0, logs: [] as string[] },
   *   
   *   // Note: hook signature is (model, next, ...args) for method-level hooks
   *   find: async function(model, next, conditions, options) {
   *     // `this` is typed as { tenantId: number; logs: string[] }
   *     this.logs.push(`find on ${model.TABLE_NAME}`);
   *     if (model.tenant_id) {
   *       conditions = [[model.tenant_id, this.tenantId], ...conditions];
   *     }
   *     return next(conditions, options);
   *   }
   * });
   * 
   * // Register
   * DBModel.use(TenantMiddleware);
   * 
   * // Set tenant for the current request (inside Middleware.run at the request entry, type-safe)
   * TenantMiddleware.getCurrentContext().tenantId = 123;
   * ```
   */
  static createMiddleware<S extends object = Record<string, never>>(
    config: MiddlewareConfig<S>
  ): CreatedMiddlewareClass<S> {
    return createMiddlewareFn(config);
  }

  /**
   * Remove a middleware class
   * @param MiddlewareClass - Middleware class to remove
   * @returns true if middleware was found and removed
   */
  static removeMiddleware(MiddlewareClass: MiddlewareClass): boolean {
    const index = this._middlewares.indexOf(MiddlewareClass);
    if (index !== -1) {
      this._middlewares.splice(index, 1);
      return true;
    }
    return false;
  }

  /**
   * Clear all middlewares (useful for testing)
   */
  static clearMiddlewares(): void {
    this._middlewares = [];
  }

  /**
   * Get registered middleware classes
   */
  static getMiddlewares(): readonly MiddlewareClass[] {
    return this._middlewares;
  }

  /**
   * Apply middlewares to a core function (with model context)
   * @internal
   */
  private static _applyMiddleware<Args extends unknown[], R>(
    methodName: 'find' | 'findOne' | 'findById' | 'count' | 'create' | 'createMany' | 'update' | 'updateMany' | 'delete' | 'query',
    core: (...args: Args) => Promise<R>,
    args: Args
  ): Promise<R> {
    // Fast path: no middlewares registered
    if (this._middlewares.length === 0) {
      return core(...args);
    }
    
    let next: (...a: Args) => Promise<R> = core;
    for (let i = this._middlewares.length - 1; i >= 0; i--) {
      const MWClass = this._middlewares[i];
      // The per-request instance, as the registry sees it: a bag of OPTIONAL hooks. Which hooks a
      // middleware implements is its own choice, so the lookup is by name — and a factory-built
      // middleware's state may legitimately shadow a hook of the same name.
      const instance = MWClass.getCurrentContext() as Partial<Middleware>;
      const method = instance[methodName] as ((...a: unknown[]) => Promise<R>) | undefined;
      if (method) {
        const currentNext = next;
        next = (...a: Args) => method.call(instance, this, currentNext, ...a);
      }
    }
    return next(...args);
  }

  /**
   * Apply middlewares to execute (no model context)
   * @internal
   */
  private static _applyExecuteMiddleware(
    core: (sql: string, params?: unknown[]) => Promise<ExecuteResult>,
    sql: string,
    params?: unknown[]
  ): Promise<ExecuteResult> {
    // Fast path: no middlewares registered
    if (this._middlewares.length === 0) {
      return core(sql, params);
    }
    
    let bits: ReturnType<typeof bitColumns>;
    let next: typeof core = async (s, p) => {
      const read = await core(s, p);
      bits = bitColumns(read.rows);
      return read;
    };
    for (let i = this._middlewares.length - 1; i >= 0; i--) {
      const MWClass = this._middlewares[i];
      const instance = MWClass.getCurrentContext() as Partial<Middleware>;
      if (instance.execute) {
        const currentNext = next;
        next = (s, p) => instance.execute!(currentNext, s, p);
      }
    }
    return (async () => {
      const result = await next(sql, params);
      keepBits(bits, result?.rows);
      return result;
    })();
  }

  // ============================================
  // SQL Generation (Internal)
  // ============================================

  /**
   * The `WITH …` in front of a statement that reads this model, its values appended to `params`: the custom
   * CTE first, then the QUERY of a query-based model under the model's name, unless the custom CTE took it.
   * @internal
   */
  private static _withClause(custom: SelectOptions['cte'], params: unknown[], withQuery = true, keys?: PkeyMatch): string {
    if (!custom && this.QUERY === null && keys?.cte === undefined) return '';
    const ctes: string[] = [];
    if (keys?.cte !== undefined) {
      ctes.push(keys.cte);
      params.push(...keys.params);
    }
    if (custom) {
      ctes.push(`${custom.name} AS (${custom.sql})`);
      params.push(...(custom.params ?? []));
    }
    const query = withQuery && custom?.name !== this.getCTEAlias() ? this._resolveQuery() : null;
    if (query) {
      ctes.push(`${this.getCTEAlias()} AS (${query.sql})`);
      params.push(...query.params);
    }
    return ctes.length > 0 ? `WITH ${ctes.join(', ')} ` : '';
  }

  /**
   * A database takes the lock clause of a statement for the tables the statement itself reads, and not for those of a query
   * in its WITH or its FROM: a read `from` such a one would lock no row, without an error. It is told by the first word.
   * @internal
   */
  private static _assertLocksRows(from: string, cte: string | undefined): void {
    const [first] = from.trim().split(/\s/, 1);
    if (!first.startsWith('(') && first !== cte && !(this.isQueryBased() && first === this.getCTEAlias())) return;
    throw new Error(
      `${this.name}: forUpdate and forShare lock the rows of a table, and this read is of a query (a QUERY, a cte or a subquery), whose rows they would leave unlocked. ` +
        'Lock the rows first by a model of the table itself, or write FOR UPDATE in the SQL of the query.',
    );
  }

  /**
   * Build SELECT SQL from conditions and options
   *
   * `keys`: of a `findById`, in place of the conditions. The group and the order the model declares for its `find` are not
   * added, and the default filter names its columns by `ref`.
   * @internal
   */
  protected static _buildSelectSQL<T extends typeof DBModel>(
    this: T,
    conditions: ConditionObject,
    options: SelectOptions = {},
    keys?: PkeyMatch
  ): { sql: string; params: unknown[] } {
    const params: unknown[] = [];
    const tableName = options.tableName || (this.isQueryBased() ? this.getCTEAlias() : this.TABLE_NAME);
    const selectCols = options.select || this.SELECT_COLUMN;
    if (options.forUpdate || options.forShare) this._assertLocksRows(tableName, options.cte?.name);

    // The values are bound in the order of the text: WITH, then JOIN, then WHERE
    let sql = this._withClause(options.cte, params, true, keys);

    // Handle JOIN params (prepended to condition params)
    if (keys?.join !== undefined && keys.cte === undefined) params.push(...keys.params);
    if (options.joinParams && options.joinParams.length > 0) {
      params.push(...options.joinParams);
    }

    // Get formatter for driver-specific SQL type casting (safe for tests)
    let whereClause: string;
    if (keys === undefined) {
      const formatter = this._getSqlCastFormatter();
      whereClause = this._whereClause(conditions, params, formatter);
    } else {
      if (keys.where !== undefined) params.push(...keys.params);
      const filter = takeScope((qualifier) => this._scopeFragment(qualifier), params, keys.ref);
      whereClause = keys.where === undefined || filter === '' ? keys.where ?? filter : `${keys.where} AND ${filter}`;
    }

    sql += `SELECT ${selectCols} FROM ${tableName}`;
    if (keys?.join !== undefined) sql += ` ${keys.join}`;
    
    // Add JOIN clause if provided
    if (options.join) {
      sql += ` ${options.join}`;
    }
    
    if (whereClause) {
      sql += ` WHERE ${whereClause}`;
    }

    const groupClause = options.group || (keys === undefined ? this.getGroupByClause() : null);
    if (groupClause) {
      sql += ` GROUP BY ${groupClause}`;
    }

    const orderClause = options.order || (keys === undefined ? orderToString(this.DEFAULT_ORDER) : null);
    if (orderClause) {
      sql += ` ORDER BY ${orderClause}`;
    }

    if (options.limit !== undefined) {
      sql += ` LIMIT ${pageCountText('LIMIT', options.limit)}`;
    }

    if (options.offset !== undefined) {
      sql += ` OFFSET ${pageCountText('OFFSET', options.offset)}`;
    }

    // Row lock (` FOR UPDATE` / ` FOR SHARE`) — rendered by the ONE `lockTail` aggregation point the
    // SCP `compileSelect` also consumes, so the imperative and the compiled text cannot drift.
    sql += lockTail(options);

    if (options.append) {
      sql += ` ${options.append}`;
    }

    return { sql, params };
  }

  /**
   * Build SELECT SQL without executing.
   * Useful for constructing CTE/subquery SQL fragments.
   * Returns SQL with ? placeholders and params array.
   * 
   * @param conditions - WHERE conditions
   * @param options - SELECT options (order, limit, select, etc.)
   * @param params - Optional parameter array to append to (for joining with outer query)
   * @returns Object with sql and params
   * 
   * @example
   * ```typescript
   * // Build a subquery SQL
   * const { sql, params } = User.buildSelectSQL(
   *   { status: 'active' },
   *   { select: 'id', order: 'created_at DESC', limit: 10 }
   * );
   * // sql: "SELECT id FROM users WHERE status = ? ORDER BY created_at DESC LIMIT 10"
   * // params: ['active']
   * ```
   */
  public static buildSelectSQL<T extends typeof DBModel>(
    this: T,
    conditions: ConditionObject,
    options: SelectOptions = {},
    params: unknown[] = []
  ): { sql: string; params: unknown[] } {
    // Build SQL fragment (without FIND_FILTER for flexibility)
    const tableName = options.tableName || (this.isQueryBased() ? this.getCTEAlias() : this.TABLE_NAME);
    const selectCols = options.select || this.SELECT_COLUMN;

    // A statement that reads the custom CTE itself does not read this model
    let sql = this._withClause(options.cte, params, !options.cte || tableName !== options.cte.name);

    // Handle JOIN params
    if (options.joinParams && options.joinParams.length > 0) {
      params.push(...options.joinParams);
    }

    const normalizedCond = normalizeConditions(conditions);
    // Get formatter for driver-specific SQL type casting (safe for tests)
    const formatter = this._getSqlCastFormatter();
    const whereClause = normalizedCond.compile(params, formatter);

    sql += `SELECT ${selectCols} FROM ${tableName}`;
    
    // Add JOIN clause if provided
    if (options.join) {
      sql += ` ${options.join}`;
    }
    
    if (whereClause) {
      sql += ` WHERE ${whereClause}`;
    }

    if (options.group) {
      sql += ` GROUP BY ${options.group}`;
    }

    if (options.order) {
      const orderStr = typeof options.order === 'string' ? options.order : orderToString(options.order);
      if (orderStr) {
        sql += ` ORDER BY ${orderStr}`;
      }
    }

    if (options.limit !== undefined) {
      sql += ` LIMIT ${pageCountText('LIMIT', options.limit)}`;
    }

    if (options.offset !== undefined) {
      sql += ` OFFSET ${pageCountText('OFFSET', options.offset)}`;
    }

    if (options.append) {
      sql += ` ${options.append}`;
    }

    return { sql, params };
  }

  /**
   * Build SELECT SQL and execute via query()
   * @internal
   */
  private static async _select<T extends typeof DBModel>(
    this: T,
    conditions: ConditionObject,
    options: SelectOptions = {}
  ): Promise<InstanceType<T>[]> {
    // A `find` shape is only known PER REQUEST (`{where:{age:{gt:x}}}`), so it is built imperatively —
    // compile-free — by the v1 builder. It still reaches the DB through the SCP ctx seam: `query` →
    // `execute` → `_scpRawExecute`, so routing, middleware and an ambient transaction pin all apply.
    const { sql, params } = this._buildSelectSQL(conditions, options);
    return this.query(sql, params);
  }

  /**
   * The model's default filter (`@model({ filter })` → FIND_FILTER) as a condition object, or `undefined`
   * when it declares none. The one conversion every read that applies the filter consumes: the select and
   * count builders, and the per-parent window of a `limit`ed relation. @internal
   */
  static _findFilterConditions(qualifier?: string): ConditionObject | undefined {
    if (!this.FIND_FILTER) return undefined;
    return condsToRecord(this.FIND_FILTER, this._getConditionTypeCast(), qualifier) as ConditionObject;
  }

  /**
   * The conditions a statement on this model's rows runs with: its OWN conditions AND the model's
   * default filter as one group after them (`withDefaultFilter`). Every read and write that addresses
   * existing rows — find / findOne / count / findById / update / delete / updateMany / relation loads —
   * applies the filter through this and {@link _scopeFragment}. `qualifier` names the table's alias. @internal
   */
  static _scopedConditions(conditions: ConditionObject | undefined, qualifier?: string): ConditionObject {
    return withDefaultFilter(conditions, this._findFilterConditions(qualifier));
  }

  /**
   * The WHERE text (without `WHERE`) of a statement built from a condition object: the
   * {@link _scopedConditions} compiled once, its values appended to `params`. The ONE WHERE compile of the
   * select, count, update and delete builders. @internal
   */
  protected static _whereClause(conditions: ConditionObject, params: unknown[], formatter?: SqlCastFormatter): string {
    return normalizeConditions(this._scopedConditions(conditions)).compile(params, formatter);
  }

  /**
   * The default filter as a WHERE fragment for a statement whose WHERE a dialect builder assembles as
   * text (findById, updateMany): `(<filter>)` and its values, ANDed AFTER the builder's own predicate.
   * `undefined` when the model declares none. @internal
   */
  protected static _scopeFragment(qualifier?: string): { sql: string; params: unknown[] } | undefined {
    return defaultFilterFragment(this._findFilterConditions(qualifier), this._getSqlCastFormatter());
  }

  /** Build model instances from raw rows, wiring the deferred relation context (v1 `query` parity). @internal */
  protected static _instancesFromRows<T extends typeof DBModel>(this: T, rows: Record<string, unknown>[]): InstanceType<T>[] {
    const instances = rows.map((row) => this._createInstance<T>(row));
    if (instances.length > 1) {
      const deferredRef: [typeof DBModel, DBModel[]] = [this, instances as DBModel[]];
      for (const inst of instances) (inst as DBModel)._deferredContext = deferredRef;
    }
    return instances;
  }

  /**
   * Select for lazy relation loading.
   * Applies hasManyHardLimit check and supports CTE/raw conditions.
   * Can also accept raw SQL for complex queries (LATERAL JOIN, ROW_NUMBER).
   * 
   * @param conditionsOrSql - Condition object or raw SQL string
   * @param optionsOrParams - Select options or raw SQL params (when using raw SQL)
   * @param relationConfig - Relation configuration for limit checking
   * @returns Model instances
   * @internal - Used by LazyRelation
   */
  static async _selectForRelation<T extends typeof DBModel>(
    this: T,
    conditionsOrSql: ConditionObject | string,
    optionsOrParams: SelectOptions | unknown[] = {},
    relationConfig?: {
      hardLimit?: number | null;
      propertyKey?: string;
      sourceModelName?: string;
    }
  ): Promise<InstanceType<T>[]> {
    // Determine effective hardLimit
    // The calling model's own cap (inherited from its createDBBase base / setLimitConfig), never the root's (#354).
    const globalHasManyHardLimit = this._limitConfig.hasManyHardLimit;
    const perRelationHardLimit = relationConfig?.hardLimit;
    
    // null means disabled, undefined means use global
    const effectiveHardLimit = perRelationHardLimit === null
      ? null
      : perRelationHardLimit ?? globalHasManyHardLimit;
    
    let sql: string;
    let params: unknown[];
    let shouldCheckLimit: boolean;
    
    if (typeof conditionsOrSql === 'string') {
      // Raw SQL mode - for complex queries like LATERAL JOIN, ROW_NUMBER
      sql = conditionsOrSql;
      params = optionsOrParams as unknown[];
      // For raw SQL with limit (LATERAL/ROW_NUMBER), skip hardLimit check
      // as limit is already applied at SQL level
      shouldCheckLimit = false;
    } else {
      // Condition object mode
      const options = optionsOrParams as SelectOptions;
      shouldCheckLimit = effectiveHardLimit != null && options.limit === undefined;
      const effectiveOptions = (shouldCheckLimit && effectiveHardLimit != null)
        ? { ...options, limit: effectiveHardLimit + 1 }
        : options;
      
      const built = this._buildSelectSQL(conditionsOrSql, effectiveOptions);
      sql = built.sql;
      params = built.params;
    }
    
    const results = await this.query(sql, params);
    
    // Check if hardLimit was exceeded
    if (shouldCheckLimit && results.length > effectiveHardLimit!) {
      throw new LimitExceededError(
        effectiveHardLimit!,
        results.length,
        'relation',
        relationConfig?.sourceModelName || this.name,
        relationConfig?.propertyKey
      );
    }
    
    return results;
  }

  /**
   * Build COUNT SQL and execute with query middleware
   * @internal
   */
  private static async _count<T extends typeof DBModel>(
    this: T,
    conditions: ConditionObject,
    options: { tableName?: string } = {}
  ): Promise<number> {
    const params: unknown[] = [];
    const tableName = options.tableName || (this.isQueryBased() ? this.getCTEAlias() : this.TABLE_NAME);

    let sql = this._withClause(undefined, params);

    // Get formatter for driver-specific SQL type casting (safe for tests)
    const formatter = this._getSqlCastFormatter();
    const whereClause = this._whereClause(conditions, params, formatter);

    sql += `SELECT COUNT(*) as count FROM ${tableName}`;
    if (whereClause) {
      sql += ` WHERE ${whereClause}`;
    }

    const result = await this.execute(sql, params);
    return parseInt(String((result.rows as Record<string, unknown>[])[0].count), 10);
  }

  /**
   * Check if write operations are allowed in the current context.
   * Throws WriteOutsideTransactionError or WriteInReadOnlyContextError if not allowed.
   * @internal
   */
  protected static _checkWriteAllowed(operation: string): void {
    // Check if in withWriter context (read-only)
    if (this._getWriterContext().getStore()) {
      throw new WriteInReadOnlyContextError(operation, this.name);
    }
    // Check if in transaction
    if (!this._getTransactionContext().getStore()) {
      throw new WriteOutsideTransactionError(operation, this.name);
    }
  }

  /**
   * Build INSERT SQL and execute with query middleware
   * @internal
   */
  private static async _insert<T extends typeof DBModel>(
    this: T,
    values: Record<string, unknown> | Record<string, unknown>[],
    options: InternalInsertOptions<unknown> = {}
  ): Promise<InstanceType<T>[]> {
    // Write operations require a transaction
    this._checkWriteAllowed('INSERT');

    const tableName = options.tableName || this.getUpdateTableName();
    const rawRecords = Array.isArray(values) ? values : [values];

    if (rawRecords.length === 0) {
      return [];
    }

    // Get driver info and SQL builder
    const driverType = this.getDriverType();
    const sqlBuilder = getSqlBuilder(driverType);
    const typeCast = sqlBuilder.typeCast;
    const sqlCastMap = getSqlCastMap(this);

    // Apply serialization based on column metadata
    const records = rawRecords.map(r => serializeRecord(this, r, typeCast));

    // Group records by their column pattern (SKIP pattern grouping)
    // Each group has the same set of columns, enabling batch INSERT without DEFAULT keyword

    // Fast path: single record — skip Map/sort/join overhead
    let groupedByPattern: Map<string, {
      columns: string[];
      records: Record<string, unknown>[];
      rawRecords: Record<string, unknown>[];
    }>;

    if (records.length === 1) {
      const record = records[0];
      const recordColumns: string[] = [];
      for (const key of Object.keys(record)) {
        const val = record[key];
        if (val !== undefined && !(val instanceof DBImmediateValue && val.value === 'DEFAULT')) {
          recordColumns.push(key);
        }
      }
      // v2 (breaking vs v1.x): compiled SQL uses deterministic CANONICAL (alphabetical)
      // column order — language-neutral and required for cross-language byte-identical
      // conformance (WS7). This aligns the imperative single-record path with the
      // multi-record path (below) AND with the SCP Backend-Compile path (bridge.ts, which
      // reads bc-canonical port keys), so "v2 direct execution == SCP" holds by construction.
      recordColumns.sort();
      groupedByPattern = new Map([['_', { columns: recordColumns, records: [record], rawRecords: [rawRecords[0]] }]]);
    } else {
      groupedByPattern = new Map();
      for (let i = 0; i < records.length; i++) {
        const record = records[i];
        const recordColumns: string[] = [];
        for (const key of Object.keys(record)) {
          const val = record[key];
          if (val !== undefined && !(val instanceof DBImmediateValue && val.value === 'DEFAULT')) {
            recordColumns.push(key);
          }
        }
        recordColumns.sort();
        const patternKey = recordColumns.join(',');

        if (!groupedByPattern.has(patternKey)) {
          groupedByPattern.set(patternKey, { columns: recordColumns, records: [], rawRecords: [] });
        }
        const group = groupedByPattern.get(patternKey)!;
        group.records.push(record);
        group.rawRecords.push(rawRecords[i]);
      }
    }

    // Helper to convert Column symbols to strings
    const toColName = (col: unknown): string => 
      typeof col === 'function' || typeof col === 'object' ? String(col) : String(col);

    // Prepare onConflict columns
    const onConflictCols = options.onConflict
      ? (Array.isArray(options.onConflict) ? options.onConflict.map(toColName) : [toColName(options.onConflict)])
      : undefined;
    const onConflictUpdateCols = options.onConflictUpdate === 'all'
      ? 'all' as const
      : options.onConflictUpdate?.map(toColName);

    // Phase F-2 (#105): route the INSERT through the SCP batch-write bundle (compileCreateBundle →
    // executeTransactionAsync on the writer, write=tx guard). `compileInsertMany` reproduces the v1
    // `buildInsert` byte-for-byte (per the parity rule), so the executed SQL is identical; onConflict*
    // ride the build options unchanged. The legacy raw `conflict` string (no structured onConflict) is
    // NOT modeled in the SCP builder — that rare path keeps the v1 execute loop below. Requires the
    // rows to be a SINGLE column-pattern group (the common case); a heterogeneous multi-pattern insert
    // and the legacy conflict path fall through to the v1 loop.
    const rt = this._getScpRuntime();
    const singleGroup = groupedByPattern.size === 1 ? [...groupedByPattern.values()][0] : undefined;
    if (
      rt !== null &&
      this._scpUsable() &&
      singleGroup !== undefined &&
      !(options.conflict && !options.onConflict)
    ) {
      // The SCP MySQL batch INSERT wraps values in a JSON array (`json_each`), so a Date value would
      // be JSON-serialized to an ISO string (`…T…Z`) that MySQL's `CAST(… AS DATETIME)` rejects. The v1
      // direct-param path passes a Date object (mysql2 formats it). For the batch/JSON path, pre-format
      // any Date to the MySQL `YYYY-MM-DD HH:MM:SS.mmm` string the CAST accepts (PG/SQLite pass Date
      // straight through their own binding, so this is mysql-only). Phase F-2 (#105).
      const scpRecords = rt.dialect === 'mysql' ? singleGroup.records.map((r) => this._mysqlDateStrings(r)) : singleGroup.records;
      const bundle = compileCreateBundle(
        this as unknown as ModelLike,
        'create',
        {
          tableName,
          records: scpRecords,
          rawRecords: singleGroup.rawRecords,
          sqlCastMap,
          ...(onConflictCols !== undefined ? { onConflict: onConflictCols } : {}),
          ...(options.onConflictIgnore !== undefined ? { onConflictIgnore: options.onConflictIgnore } : {}),
          ...(onConflictUpdateCols !== undefined ? { onConflictUpdate: onConflictUpdateCols } : {}),
          ...(options.returning !== undefined ? { returning: options.returning } : {}),
          // The model's PK travels with the write so a dialect without native RETURNING can recover
          // the rows it wrote by the REAL key — the auto-increment range, or the values the write
          // itself bound (UUID / client-supplied / composite). Omitting it is what made those
          // models silently return no rows.
          pk: (() => {
            const k = getPrimaryKey(this);
            return { columns: k.columns, autoInc: k.autoInc };
          })(),
        },
        rt.dialect,
        this._scpColumnTypes(),
      );
      const result = await executeWriteAsync(bundle, {} as Scope, rt);
      const rows = this._writeResultRows(result);
      return rows.map((row) => this._createInstance<T>(row));
    }

    // Execute INSERT for each group (v1 path — heterogeneous patterns / legacy conflict / v1 fallback).
    const allResults: InstanceType<T>[] = [];

    for (const { columns, records: groupRecords, rawRecords: groupRawRecords } of groupedByPattern.values()) {
      // Use SqlBuilder to build the INSERT SQL
      const buildResult = sqlBuilder.buildInsert({
        tableName,
        columns,
        records: groupRecords,
        rawRecords: groupRawRecords,
        sqlCastMap,
        onConflict: onConflictCols,
        onConflictIgnore: options.onConflictIgnore,
        onConflictUpdate: onConflictUpdateCols,
        returning: options.returning,
      });

      // Handle legacy conflict option (raw SQL string)
      let sql = buildResult.sql;
      if (!options.onConflict && options.conflict) {
        // Legacy: append raw conflict string
        sql = sql.replace(/ RETURNING.*$/, '');  // Remove RETURNING if present
        sql += ` ${options.conflict}`;
        if (options.returning) {
          sql += ` RETURNING ${options.returning}`;
        }
      }
      // MySQL has no native RETURNING: the SAME strip-before-execute PK / conflict hint the SCP path
      // carries ({@link mysqlPkHint}) tells the driver's emulation which rows this INSERT wrote.
      if (options.returning && this.getDriverType() === 'mysql') {
        const k = getPrimaryKey(this);
        sql = mysqlPkHint(
          { sql, params: buildResult.params, pk: { columns: k.columns, autoInc: k.autoInc } },
          onConflictCols !== undefined && onConflictCols.length > 0 ? onConflictCols.join(',') : undefined,
          options.onConflictIgnore === true ? 'ignore' : undefined,
        ).sql;
      }

      const result = await this.execute(sql, buildResult.params);
      const instances = (result.rows as Record<string, unknown>[]).map((row) => this._createInstance<T>(row));
      allResults.push(...instances);
    }

    return allResults;
  }

  /**
   * Build UPDATE SQL and execute with query middleware
   * @internal
   */
  private static async _update<T extends typeof DBModel>(
    this: T,
    conditions: ConditionObject,
    values: Record<string, unknown>,
    options: InternalUpdateOptions = {}
  ): Promise<InstanceType<T>[]> {
    // Write operations require a transaction
    this._checkWriteAllowed('UPDATE');

    const tableName = options.tableName || this.getUpdateTableName();
    const params: unknown[] = [];
    const driverType = this.getDriverType();
    const typeCast = getTypeCast(driverType);

    // Apply serialization based on column metadata
    const serializedValues = serializeRecord(this, values, typeCast);

    // Get sqlCast map and formatter for type casting in UPDATE
    const sqlCastMap = getSqlCastMap(this);
    const formatter = this._getSqlCastFormatter();

    const setClauses: string[] = [];
    for (const [col, val] of Object.entries(serializedValues)) {
      if (val instanceof DBToken) {
        setClauses.push(`${col} = ${val.compile(params, undefined, formatter)}`);
      } else {
        params.push(val);
        // Apply SQL type cast if defined
        // Skip explicit cast for timestamp/date types - pg driver handles Date objects correctly
        const sqlCast = sqlCastMap.get(col);
        if (formatter && castsWrittenValue(sqlCast)) {
          setClauses.push(`${col} = ${formatter('?', sqlCast)}`);
        } else {
          setClauses.push(`${col} = ?`);
        }
      }
    }

    if (setClauses.length === 0) {
      return [];
    }

    // The statement must carry conditions of its OWN: the default filter alone never selects the rows.
    if (normalizeConditions(conditions).compile([], formatter) === '') {
      throw new Error('UPDATE requires conditions');
    }
    const whereClause = this._whereClause(conditions, params, formatter);

    let sql = `UPDATE ${tableName} SET ${setClauses.join(', ')} WHERE ${whereClause}`;

    if (options.returning) {
      sql = this._withReturning(sql, options.returning, options.returningKey);
    }

    const result = await this.execute(sql, params);
    return (result.rows as Record<string, unknown>[]).map((row) => this._createInstance<T>(row));
  }

  /**
   * Append ` RETURNING <cols>` to a write — and, on MySQL (no native RETURNING), the strip-before-execute
   * PK hint the connection seam's emulation keys the written rows by ({@link mysqlPkHint}).
   * @internal
   */
  private static _withReturning(sql: string, returning: string, key: ReturningKey | undefined): string {
    const withReturning = `${sql} RETURNING ${returning}`;
    if (key === undefined || this.getDriverType() !== 'mysql') return withReturning;
    return mysqlPkHint({ sql: withReturning, params: [], pk: key }).sql;
  }

  /**
   * Build DELETE SQL and execute with query middleware
   * @internal
   */
  private static async _delete<T extends typeof DBModel>(
    this: T,
    conditions: ConditionObject,
    options: InternalDeleteOptions = {}
  ): Promise<InstanceType<T>[]> {
    // Write operations require a transaction
    this._checkWriteAllowed('DELETE');

    const tableName = options.tableName || this.getUpdateTableName();
    const params: unknown[] = [];

    // Get formatter for driver-specific SQL type casting (safe for tests)
    const formatter = this._getSqlCastFormatter();
    // The statement must carry conditions of its OWN: the default filter alone never selects the rows.
    if (normalizeConditions(conditions).compile([], formatter) === '') {
      throw new Error('DELETE requires conditions');
    }
    const whereClause = this._whereClause(conditions, params, formatter);

    let sql = `DELETE FROM ${tableName} WHERE ${whereClause}`;

    if (options.returning) {
      sql = this._withReturning(sql, options.returning, options.returningKey);
    }

    const result = await this.execute(sql, params);
    return (result.rows as Record<string, unknown>[]).map((row) => this._createInstance<T>(row));
  }

  /**
   * Create model instance from raw row data
   * @internal
   */
  protected static _createInstance<T extends typeof DBModel>(
    this: T,
    row: Record<string, unknown>
  ): InstanceType<T> {
    const instance = new (this as unknown as new () => InstanceType<T>)();
    Object.assign(instance, row);
    readBits(row, instance as Record<string, unknown>, (column) => isNumberColumn(this, column));
    instance.typeCastFromDB();
    return instance;
  }

  /**
   * Route a raw `(sql, params)` through the SCP ctx seam (the escape-hatch / Fragment path) via
   * `rawExecuteAsync`: a statement that returns rows runs the READ seam, any other the WRITE seam, and
   * only a certainly read-only statement (`isReadOnlyStatement`) is routed to the reader — `INSERT …
   * RETURNING` goes to the writer. The seam applies the SCP middleware chain + connection routing;
   * inside a SCP `transaction(fn)` the ALS pin resolves the tx connection so the statement joins the
   * transaction. Phase F-2 (#105). @internal
   */
  protected static _scpRawExecute(sql: string, params: unknown[], rt: RuntimeContext): Promise<RawResult> {
    const ctx = rt.ctx as unknown as AsyncExecutionContext;
    // v1-built SQL uses `?` placeholders; the SCP seam passes SQL verbatim, so renumber `?`→`$N` for
    // postgres (mysql keeps `?`) — the conversion v1's DBHandler did on the imperative path.
    return rawExecuteAsync(ctx, renderRawSql(sql, rt.dialect), params);
  }

  /**
   * `DBConnection.query` for an SCP connection: the SQL runs through {@link _scpRawExecute} inside a pin of
   * `conn` (the transaction's guarded pin, or an acquired connection), so it reaches that connection and
   * never a pooled one. @internal
   */
  protected static _scpPinnedQuery(pin: PinnedTx, rt: RuntimeContext): DBConnection['query'] {
    return (sql, params) => runWithPinnedAsyncConnection(rt.ctx, pin, async () => {
      const { rows, rowCount } = await this._scpRawExecute(sql, params ?? [], rt);
      return { rows, rowCount: rowCount ?? rows.length };
    });
  }

  /**
   * Convert any `Date` value in a record to the MySQL `YYYY-MM-DD HH:MM:SS.mmm` string (server-local
   * wall-clock, matching mysql2's own Date→DATETIME formatting) so it survives the SCP MySQL batch
   * INSERT's JSON-array round-trip + `CAST(… AS DATETIME)`. Non-Date values pass through. @internal
   */
  protected static _mysqlDateStrings(record: Record<string, unknown>): Record<string, unknown> {
    let out: Record<string, unknown> | undefined;
    for (const [k, v] of Object.entries(record)) {
      if (v instanceof Date) {
        if (out === undefined) out = { ...record };
        const p = (n: number, w = 2) => String(n).padStart(w, '0');
        out[k] = `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())} ${p(v.getHours())}:${p(v.getMinutes())}:${p(v.getSeconds())}.${p(v.getMilliseconds(), 3)}`;
      }
    }
    return out ?? record;
  }

  /**
   * Flatten a SCP {@link executeWriteAsync} result (a `TransactionResult`) into the RETURNING rows the
   * v1 write path returns: a batch write exposes every group's rows via `returnedRows`; a single-write
   * Command exposes its one row via `entity`. A non-returning write yields `[]`. Phase F-2 (#105). @internal
   */
  protected static _writeResultRows(result: { entity: Record<string, unknown> | null; returnedRows?: readonly (readonly Record<string, unknown>[])[] }): Record<string, unknown>[] {
    if (result.returnedRows !== undefined) {
      const out: Record<string, unknown>[] = [];
      for (const group of result.returnedRows) out.push(...group);
      return out;
    }
    return result.entity !== null ? [result.entity] : [];
  }

  /**
   * Build PkeyResult from rows containing primary key values
   * @internal
   */
  protected static _buildPkeyResult(
    rows: Record<string, unknown>[],
    pkeyColumns?: Column[]
  ): PkeyResult {
    const pkeyCols = pkeyColumns || this._getPkeyColumnsWithDefault();
    const pkeyColumnNames = columnsToNames(pkeyCols);
    const values: unknown[][] = rows.map(row => 
      pkeyColumnNames.map(colName => row[colName])
    );
    return { key: pkeyCols, values };
  }

  // ============================================
  // Static Convenience Values
  // ============================================

  /** Boolean TRUE value */
  static readonly true = new DBBoolValue(true);

  /** Boolean FALSE value */
  static readonly false = new DBBoolValue(false);

  /** NULL value */
  static readonly null = new DBNullValue();

  /** NOT NULL value */
  static readonly notNull = new DBNotNullValue();

  /** NOW() value */
  static readonly now = new DBImmediateValue('NOW()');

  // ============================================
  // Static Subquery Methods
  // ============================================

  /**
   * IN subquery condition.
   * Creates a condition like: column IN (SELECT selectColumn FROM targetModel WHERE ...)
   * Supports composite keys using key pairs (same format as relation decorators).
   * Type-safe: first column in pair must belong to caller model, second to target model.
   *
   * @typeParam T - Parent model class type (inferred from this)
   * @typeParam S - Target model class type
   * @param keyPairs - Key pairs: [[parentCol, targetCol], ...] or single pair [parentCol, targetCol]
   * @param conditions - WHERE conditions for subquery (columns must belong to target model S)
   * @returns Condition tuple for use in find() conditions
   *
   * @example
   * ```typescript
   * import { parentRef } from 'litedbmodel';
   *
   * // Single key: id IN (SELECT user_id FROM orders WHERE status = 'paid')
   * await User.find([
   *   User.inSubquery([[User.id, Order.user_id]], [
   *     [Order.status, 'paid']
   *   ])
   * ]);
   *
   * // Composite key: (id, group_id) IN (SELECT user_id, group_id FROM orders WHERE ...)
   * await User.find([
   *   User.inSubquery([
   *     [User.id, Order.user_id],
   *     [User.group_id, Order.group_id],
   *   ], [[Order.status, 'paid']])
   * ]);
   *
   * // Correlated subquery with parentRef
   * await User.find([
   *   User.inSubquery([[User.id, Order.user_id]], [
   *     [Order.tenant_id, parentRef(User.tenant_id)],
   *     [Order.status, 'paid']
   *   ])
   * ]);
   * ```
   */
  static inSubquery<T extends typeof DBModel, S>(
    this: T,
    keyPairs: KeyPair | CompositeKeyPairs,
    conditions: Array<readonly [Column<any, S>, unknown]> = []
  ): readonly [string, DBSubquery] {
    // Parse key pairs (same logic as relation decorators)
    const pairs = Array.isArray(keyPairs[0]) ? keyPairs as CompositeKeyPairs : [keyPairs as KeyPair];
    const parentColumns = pairs.map(pair => pair[0]);
    const selectColumns = pairs.map(pair => pair[1]);
    
    // Get target table name from selectColumns (they all have same tableName)
    const targetTableName = selectColumns[0]?.tableName ?? '';
    // Column already has tableName, pass directly
    const subqueryConditions = this._subqueryConditions(conditions);
    return ['__subquery__', new DBSubquery(parentColumns, targetTableName, selectColumns, subqueryConditions, 'IN')] as const;
  }

  /**
   * NOT IN subquery condition.
   * Creates a condition like: table.column NOT IN (SELECT table.column FROM targetModel WHERE ...)
   * Supports composite keys using key pairs (same format as relation decorators).
   * Type-safe: first column in pair must belong to caller model, second to target model.
   *
   * @typeParam T - Parent model class type (inferred from this)
   * @typeParam S - Target model class type
   * @param keyPairs - Key pairs: [[parentCol, targetCol], ...] or single pair [parentCol, targetCol]
   * @param conditions - WHERE conditions for subquery (columns must belong to target model S)
   * @returns Condition tuple for use in find() conditions
   *
   * @example
   * ```typescript
   * // users.id NOT IN (SELECT banned_users.user_id FROM banned_users)
   * await User.find([
   *   User.notInSubquery([[User.id, BannedUser.user_id]])
   * ]);
   *
   * // Composite key NOT IN
   * await User.find([
   *   User.notInSubquery([
   *     [User.id, BannedUser.user_id],
   *     [User.tenant_id, BannedUser.tenant_id],
   *   ])
   * ]);
   * ```
   */
  static notInSubquery<T extends typeof DBModel, S>(
    this: T,
    keyPairs: KeyPair | CompositeKeyPairs,
    conditions: Array<readonly [Column<any, S>, unknown]> = []
  ): readonly [string, DBSubquery] {
    // Parse key pairs (same logic as relation decorators)
    const pairs = Array.isArray(keyPairs[0]) ? keyPairs as CompositeKeyPairs : [keyPairs as KeyPair];
    const parentColumns = pairs.map(pair => pair[0]);
    const selectColumns = pairs.map(pair => pair[1]);
    
    // Get target table name from selectColumns (they all have same tableName)
    const targetTableName = selectColumns[0]?.tableName ?? '';
    // Column already has tableName, pass directly
    const subqueryConditions = this._subqueryConditions(conditions);
    return ['__subquery__', new DBSubquery(parentColumns, targetTableName, selectColumns, subqueryConditions, 'NOT IN')] as const;
  }

  /**
   * EXISTS subquery condition.
   * Creates a condition like: EXISTS (SELECT 1 FROM targetModel WHERE table.column = ...)
   * Uses table.column format for unambiguous references.
   * Type-safe: conditions columns must belong to the same target model.
   *
   * @typeParam S - Target model instance type
   * @param conditions - WHERE conditions for subquery (columns determine target table)
   * @returns Condition tuple for use in find() conditions
   *
   * @example
   * ```typescript
   * import { parentRef } from 'litedbmodel';
   *
   * // EXISTS (SELECT 1 FROM orders WHERE orders.user_id = users.id)
   * await User.find([
   *   [User.is_active, true],
   *   User.exists([
   *     [Order.user_id, parentRef(User.id)]
   *   ])
   * ]);
   * ```
   */
  static exists<S>(
    conditions: Array<readonly [Column<any, S>, unknown]>
  ): readonly [string, DBExists] {
    // Get target table name from conditions (they all have same tableName)
    const targetTableName = conditions[0]?.[0]?.tableName ?? '';
    // Column already has tableName, pass directly
    const subqueryConditions = this._subqueryConditions(conditions);
    return ['__exists__', new DBExists(targetTableName, subqueryConditions, false)] as const;
  }

  /**
   * NOT EXISTS subquery condition.
   * Creates a condition like: NOT EXISTS (SELECT 1 FROM targetModel WHERE table.column = ...)
   * Uses table.column format for unambiguous references.
   * Type-safe: conditions columns must belong to the same target model.
   *
   * @typeParam S - Target model instance type
   * @param conditions - WHERE conditions for subquery (columns determine target table)
   * @returns Condition tuple for use in find() conditions
   *
   * @example
   * ```typescript
   * import { parentRef } from 'litedbmodel';
   *
   * // NOT EXISTS (SELECT 1 FROM banned_users WHERE banned_users.user_id = users.id)
   * await User.find([
   *   User.notExists([
   *     [BannedUser.user_id, parentRef(User.id)]
   *   ])
   * ]);
   * ```
   */
  static notExists<S>(
    conditions: Array<readonly [Column<any, S>, unknown]>
  ): readonly [string, DBExists] {
    // Get target table name from conditions (they all have same tableName)
    const targetTableName = conditions[0]?.[0]?.tableName ?? '';
    // Column already has tableName, pass directly
    const subqueryConditions = this._subqueryConditions(conditions);
    return ['__exists__', new DBExists(targetTableName, subqueryConditions, true)] as const;
  }

  // ============================================
  // Static Primary Key Configuration
  // ============================================

  /** Cache for primary key columns detected from @column({ primaryKey: true }) */
  private static _pkeyColumnsCache: WeakMap<object, Column[]> = new WeakMap();

  /**
   * The primary key as v1 `Column` objects. WHICH columns those are is resolved by the ONE
   * derivation ({@link getPrimaryKey}, in the layer that owns column metadata); this method only
   * maps that answer onto the `Column` statics the imperative builders bind against.
   * @internal
   */
  protected static _getPkeyColumnsWithDefault(): Column[] {
    // 1. Explicit PKEY_COLUMNS takes precedence — already Column objects.
    if (this.PKEY_COLUMNS) {
      return this.PKEY_COLUMNS;
    }

    const cached = DBModel._pkeyColumnsCache.get(this);
    if (cached) {
      return cached;
    }

    const pkey = getPrimaryKey(this);
    let pkeyColumns: Column[] = [];
    if (pkey.declared) {
      // The declared PK: take each property's static Column (a callable carrying `columnName`).
      const thisClass = this as unknown as Record<string, unknown>;
      for (const propKey of pkey.propKeys) {
        const col = thisClass[propKey];
        if (col && typeof col === 'function' && 'columnName' in col) {
          pkeyColumns.push(col as Column);
        }
      }
    }
    if (pkeyColumns.length === 0) {
      // The legacy default (or a declared PK with no matching Column static): synthesize it.
      pkeyColumns = pkey.columns.map((c) => createColumn(c, this.TABLE_NAME, this.name));
    }
    DBModel._pkeyColumnsCache.set(this, pkeyColumns);
    return pkeyColumns;
  }

  /**
   * Get GROUP BY clause as string
   * Converts Column or Column[] to comma-separated column names
   * @internal
   */
  static getGroupByClause(): string | null {
    const group = this.DEFAULT_GROUP;
    if (!group) return null;
    if (typeof group === 'string') return group;
    if (Array.isArray(group)) {
      return columnsToNames(group).join(', ');
    }
    // Single Column
    return group.columnName;
  }

  // ============================================
  // Static Table Name Accessors
  // ============================================

  /**
   * Get table name for SELECT queries.
   * For query-based models, returns the CTE alias (TABLE_NAME).
   */
  static getTableName(): string {
    return this.TABLE_NAME;
  }

  /**
   * Get the CTE alias for query-based models.
   * @internal
   */
  static getCTEAlias(): string {
    return this.TABLE_NAME || 'derived';
  }

  /**
   * Resolve QUERY to a SQL string and params.
   * Handles both string and SqlFragment QUERY types.
   * @internal
   */
  static _resolveQuery(): { sql: string; params: unknown[] } | null {
    if (this.QUERY === null) return null;
    if (typeof this.QUERY === 'string') {
      return { sql: this.QUERY, params: this._queryParams ? [...this._queryParams] : [] };
    }
    // SqlFragment: params come from the fragment, plus any _queryParams
    const fragmentParams = [...this.QUERY.params];
    if (this._queryParams) {
      fragmentParams.push(...this._queryParams);
    }
    return { sql: this.QUERY.sql, params: fragmentParams };
  }

  /**
   * Get query parameters (set via withQuery()).
   * @internal
   */
  static getQueryParams(): unknown[] {
    if (this.QUERY !== null && typeof this.QUERY !== 'string' && isAnySqlFragment(this.QUERY)) {
      const fragmentParams = [...this.QUERY.params];
      if (this._queryParams) {
        fragmentParams.push(...this._queryParams);
      }
      return fragmentParams;
    }
    return this._queryParams ? [...this._queryParams] : [];
  }

  /**
   * Check if this model is query-based (uses QUERY instead of TABLE_NAME)
   */
  static isQueryBased(): boolean {
    return this.QUERY !== null;
  }

  /**
   * Create a new model class bound to specific query parameters.
   * Used for parameterized query-based models.
   * Accepts either `{ sql, params }` object or a `SqlFragment` from `sql` tagged template.
   * 
   * @param queryConfig - Query configuration with sql and params, or SqlFragment
   * @returns A new model class with bound parameters
   * 
   * @example
   * ```typescript
   * import { sql } from 'litedbmodel';
   * 
   * class SalesReportModel extends DBModel {
   *   static forPeriod(startDate: string, endDate: string) {
   *     return this.withQuery(sql`
   *       SELECT p.id, SUM(oi.quantity) AS total
   *       FROM products p
   *       JOIN order_items oi ON p.id = oi.product_id
   *       WHERE oi.created_at >= ${startDate} AND oi.created_at < ${endDate}
   *       GROUP BY p.id
   *     `);
   *   }
   * }
   * ```
   */
  static withQuery<T extends typeof DBModel>(
    this: T,
    queryConfig: { sql: string; params?: unknown[] } | SqlFragment | SqlCondition | SqlTypedFragment
  ): T {
    const resolved = isAnySqlFragment(queryConfig)
      ? { sql: queryConfig.sql, params: [...queryConfig.params] }
      : queryConfig;

    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const ParentClass = this;
    const BoundModel = class extends (ParentClass as typeof DBModel) {
      static QUERY = resolved.sql;
      static _queryParams = resolved.params || null;
    };
    
    // Copy static properties (TABLE_NAME, etc.)
    Object.defineProperty(BoundModel, 'TABLE_NAME', {
      value: ParentClass.TABLE_NAME,
      writable: false,
    });
    
    // Copy column properties
     
    const columnMeta = (ParentClass as any)._columnMeta;
    if (columnMeta) {
      Object.defineProperty(BoundModel, '_columnMeta', {
        value: columnMeta,
        writable: false,
      });
      // Copy static Column properties
      for (const [propKey] of columnMeta) {
         
        const col = (ParentClass as any)[propKey];
        if (col) {
          Object.defineProperty(BoundModel, propKey, {
            value: col,
            writable: false,
            enumerable: true,
          });
        }
      }
    }
    
    return BoundModel as unknown as T;
  }

  /**
   * Get table name for UPDATE/DELETE queries.
   * Query-based models cannot be updated/deleted directly.
   */
  static getUpdateTableName(): string {
    if (this.QUERY) {
      throw new Error('Query-based models cannot be updated or deleted directly');
    }
    return this.UPDATE_TABLE_NAME ?? this.TABLE_NAME;
  }

  // ============================================
  // Instance Properties (set by query results)
  // ============================================

  /** Instance reference to the static class */
  protected _modelClass: typeof DBModel;

  /** Per-instance cache for loaded relations (lazy-initialized) */
  protected _relationCache: Map<string, unknown> | null = null;

  /** Reference to the relation context (for batch loading) */
  private _relationContext: LazyRelationContext | null = null;

  /** Deferred context info: [sourceClass, records] set by _select, resolved on first relation access */
  _deferredContext: [typeof DBModel, DBModel[]] | null = null;

  constructor() {
    this._modelClass = this.constructor as typeof DBModel;
  }

  // ============================================
  // Relation Support
  // ============================================

  /**
   * Set the relation context for this record.
   * Called by LazyRelationContext when records are loaded.
   * @internal
   */
  _setRelationContext(context: LazyRelationContext): void {
    this._relationContext = context;
    this._deferredContext = null;
  }

  /**
   * Get the relation context (or create one for single record).
   * @internal
   */
  protected _getRelationContext(): LazyRelationContext {
    if (!this._relationContext) {
      if (this._deferredContext) {
        const [sourceClass, records] = this._deferredContext;
        // Materialize context for all records in the batch
        new LazyRelationContext(sourceClass, records);
        // Constructor calls _setRelationContext on each record, clearing _deferredContext
      } else {
        const ModelClass = this.constructor as typeof DBModel;
        this._relationContext = new LazyRelationContext(ModelClass, [this]);
      }
    }
    return this._relationContext!;
  }

  /**
   * Clear the relation cache for this instance.
   * Also clears the context cache to force reload from DB.
   */
  clearRelationCache(): void {
    if (this._relationCache) {
      this._relationCache.clear();
    }
    if (this._relationContext) {
      this._relationContext.clearCache();
    }
  }

  /**
   * Internal method called by relation decorators (@hasMany, @belongsTo, @hasOne).
   * Loads relation data with batch loading support.
   *
   * @param relationType - The type of relation ('hasMany', 'belongsTo', 'hasOne')
   * @param target - The target's key column, which names the target model
   * @param config - Relation configuration from decorator
   * @returns Promise of related records
   * @internal
   */
  async _loadRelation(
    relationType: RelationType,
    target: Column,
    config: {
      sourceKeys: string[];
      targetKeys: string[];
      order: string | null;
      where?: Conds;
      limit?: number;
      hardLimit?: number | null;
      relationName?: string;
    }
  ): Promise<DBModel | DBModel[] | null> {
    const TargetClass = (target.modelClass as typeof DBModel | undefined) ?? DBModel._getModelByName(target.modelName);
    if (!TargetClass) {
      throw new Error(`Model '${target.modelName}' not found. Ensure it is decorated with @model and imported before use.`);
    }

    // Build RelationConfig
    const relationConfig: RelationConfig = {
      targetClass: TargetClass,
      conditions: config.where
        ? (condsToRecord(config.where, TargetClass._getConditionTypeCast()) as ConditionObject)
        : undefined,
      order: config.order,
      limit: config.limit,
      hardLimit: config.hardLimit,
      relationName: config.relationName,
    };

    // Set keys based on whether composite or single
    if (config.sourceKeys.length === 1) {
      relationConfig.sourceKey = config.sourceKeys[0];
      relationConfig.targetKey = config.targetKeys[0];
    } else {
      relationConfig.sourceKeys = config.sourceKeys;
      relationConfig.targetKeys = config.targetKeys;
    }

    const context = this._getRelationContext();
    const cacheKey = context.getCacheKey(relationType, relationConfig);

    // Return cached value if available
    if (this._relationCache?.has(cacheKey)) {
      const cached = this._relationCache.get(cacheKey);
      if (relationType === 'hasMany') {
        return cached as DBModel[];
      }
      return cached as DBModel | null;
    }

    // Load from context (batch loading)
    const result = await context.getRelation<DBModel>(this, relationType, relationConfig);
    
    // Check hardLimit for hasMany relations
    if (relationType === 'hasMany' && Array.isArray(result)) {
      // Determine effective limit: per-relation hardLimit > global hasManyHardLimit
      // undefined = use global, null = no limit
      const effectiveLimit = config.hardLimit === undefined
        ? TargetClass._limitConfig.hasManyHardLimit // the target model's own cap, as _selectForRelation reads it (#354)
        : config.hardLimit;
      
      if (effectiveLimit != null && result.length > effectiveLimit) {
        throw new LimitExceededError(
          effectiveLimit,
          result.length,
          'relation',
          this.constructor.name,
          config.relationName
        );
      }
    }
    
    if (!this._relationCache) this._relationCache = new Map();
    this._relationCache.set(cacheKey, result);

    if (relationType === 'hasMany') {
      return result as DBModel[];
    }
    return result as DBModel | null;
  }

  // ============================================
  // Model Registry (for relation decorator support)
  // ============================================

  /** Registry of model classes by name */
  private static _modelRegistry: Map<string, typeof DBModel> = new Map();

  /**
   * Register a model class in the registry.
   * Called automatically by @model decorator.
   * @internal
   */
  static _registerModel(name: string, modelClass: typeof DBModel): void {
    DBModel._modelRegistry.set(name, modelClass);
  }

  /**
   * Get a model class by name from the registry.
   * @internal
   */
  static _getModelByName(name: string): typeof DBModel | undefined {
    return DBModel._modelRegistry.get(name);
  }

  // ============================================
  // Instance Methods - Type Casting
  // ============================================

  /**
   * Called after loading from DB to convert types
   * Override in derived class to implement type conversions
   *
   * @example
   * ```typescript
   * typeCastFromDB(): void {
   *   this.created_at = PostgresHelper.castToDatetime(this.created_at);
   *   this.is_active = PostgresHelper.castToBoolean(this.is_active);
   * }
   * ```
   */
  typeCastFromDB(): void {
    // Override in derived class
  }

  // ============================================
  // Instance Methods - Primary Key Operations
  // ============================================

  /**
   * Get primary key as object
   * @returns Object with primary key column names and values, or null if not set
   */
  getPkey(): Record<string, unknown> | null {
    const pkeyColumns = this._modelClass._getPkeyColumnsWithDefault();
    const result: Record<string, unknown> = {};
    let hasValue = false;

    for (const col of pkeyColumns) {
      // Use propertyName to get value from instance, columnName as result key
      const value = (this as Record<string, unknown>)[col.propertyName];
      if (value !== undefined && value !== null) {
        hasValue = true;
      }
      result[col.columnName] = value;
    }

    return hasValue ? result : null;
  }

  /**
   * Set primary key value
   * @param key - Single value for single-column PK, or object for composite PK
   */
  setPkey(key: unknown): void {
    const columnNames = columnsToNames(this._modelClass._getPkeyColumnsWithDefault());

    if (columnNames.length === 1) {
      (this as Record<string, unknown>)[columnNames[0]] = key;
    } else if (typeof key === 'object' && key !== null) {
      const keyObj = key as Record<string, unknown>;
      for (const col of columnNames) {
        if (col in keyObj) {
          (this as Record<string, unknown>)[col] = keyObj[col];
        }
      }
    }
  }

  /**
   * Get primary key as string (for logging, caching, etc.)
   */
  getPkeyString(): string {
    const pkey = this.getPkey();
    if (!pkey) {
      return '';
    }
    return Object.values(pkey).join('-');
  }

  /**
   * Get single-column ID value
   * @returns ID value or undefined
   */
  getSingleColId(): unknown {
    const columnNames = columnsToNames(this._modelClass._getPkeyColumnsWithDefault());
    if (columnNames.length !== 1) {
      throw new Error('getSingleColId() can only be used with single-column primary keys');
    }
    return (this as Record<string, unknown>)[columnNames[0]];
  }

  // ============================================
  // Instance Methods - Cloning and Copying
  // ============================================

  /**
   * Create a shallow copy of the model instance
   */
  clone<T extends DBModel>(this: T): T {
    const copy = Object.create(Object.getPrototypeOf(this));
    return Object.assign(copy, this);
  }

  /**
   * Copy properties from another object
   */
  assign(source: Partial<this>): this {
    return Object.assign(this, source);
  }

  // ============================================
  // Instance Methods - Serialization
  // ============================================

  /**
   * Convert to plain object
   */
  toObject(): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(this)) {
      if (!key.startsWith('_')) {
        result[key] = (this as Record<string, unknown>)[key];
      }
    }
    return result;
  }

  /**
   * Convert to JSON-serializable object
   */
  toJSON(): Record<string, unknown> {
    return this.toObject();
  }

  // ============================================
  // Static Utility Methods
  // ============================================

  /**
   * Create an instance from a plain object
   */
  static fromObject<T extends DBModel>(
    this: new () => T,
    obj: Record<string, unknown>
  ): T {
    const instance = new this();
    Object.assign(instance, obj);
    instance.typeCastFromDB();
    return instance;
  }

  /**
   * Create multiple instances from an array of plain objects
   */
  static fromObjects<T extends DBModel>(
    this: new () => T,
    objs: Record<string, unknown>[]
  ): T[] {
    return objs.map((obj) => (this as any).fromObject(obj));
  }

  /**
   * Get column values from an array of model instances
   */
  static columnList<T extends DBModel>(
    records: T[],
    columnName: string
  ): unknown[] {
    return records.map((r) => (r as Record<string, unknown>)[columnName]);
  }

  /**
   * Create a hash map by property value
   */
  static hashByProperty<T extends DBModel>(
    records: T[],
    propertyKey: string
  ): Record<string, T> {
    // No prototype: a stored value such as `constructor` / `__proto__` is an ordinary key, not an inherited member.
    const result: Record<string, T> = Object.create(null);
    for (const record of records) {
      const key = String((record as Record<string, unknown>)[propertyKey]);
      result[key] = record;
    }
    return result;
  }

  /**
   * Group records by property value
   */
  static groupByProperty<T extends DBModel>(
    records: T[],
    propertyKey: string
  ): Record<string, T[]> {
    // No prototype: a stored value such as `constructor` / `__proto__` is an ordinary key, not an inherited member.
    const result: Record<string, T[]> = Object.create(null);
    for (const record of records) {
      const key = String((record as Record<string, unknown>)[propertyKey]);
      if (!result[key]) {
        result[key] = [];
      }
      result[key].push(record);
    }
    return result;
  }

  /**
   * Get ID list from records
   */
  static idList<T extends DBModel>(records: T[], column?: string): unknown[] {
    const col = column || columnsToNames(this._getPkeyColumnsWithDefault())[0];
    return this.columnList(records, col);
  }

  /**
   * Generate LIKE pattern string
   *
   * On SQLite the condition must name the escape character: [sql`${User.name} LIKE ? ESCAPE '\\'`, pattern]
   */
  static makeLikeString(
    src: string,
    front: boolean = true,
    back: boolean = true
  ): string {
    const escaped = src.replace(/[%_\\]/g, '\\$&');
    const prefix = front ? '%' : '';
    const suffix = back ? '%' : '';
    return `${prefix}${escaped}${suffix}`;
  }

  // ============================================
  // Condition Helpers
  // ============================================

  /**
   * Create a type-safe OR condition for this model.
   * All columns in the conditions must belong to this model.
   *
   * @param condGroups - Arrays of conditions to OR together
   * @returns OR condition that can be used in find(), findOne(), etc.
   *
   * @example
   * ```typescript
   * // (role = 'admin') OR (role = 'moderator')
   * const admins = await User.find([
   *   [User.deleted, false],
   *   User.or(
   *     [[User.role, 'admin']],
   *     [[User.role, 'moderator']],
   *   ),
   * ]);
   *
   * // This will cause a compile error:
   * User.or([[OtherModel.id, 1]]);  // Error: OtherModel.id is not a User column
   * ```
   */
  static or<T extends typeof DBModel>(
    this: T,
    ...condGroups: readonly CondsOf<T>[]
  ): OrCondOf<T> {
    return createOrCond(condGroups);
  }

  // ============================================
  // High-Level Static Query API
  // ============================================

  /**
   * Find all records using type-safe condition tuples.
   * All columns in conditions must belong to this model.
   *
   * @param conditions - Array of condition tuples
   * @param options - Query options (order, limit, offset, etc.)
   * @returns Array of model instances
   *
   * @example
   * ```typescript
   * const users = await User.find([
   *   [User.is_active, true],
   *   [`${User.age} >= ?`, 18],
   * ]);
   *
   * // With OR conditions (use Model.or() for type safety)
   * const admins = await User.find([
   *   [User.deleted, false],
   *   User.or(
   *     [[User.role, 'admin']],
   *     [[User.role, 'moderator']],
   *   ),
   * ]);
   * ```
   */
  static find<T extends typeof DBModel>(
    this: T,
    conditions: CondsOf<T>,
    options?: SelectOptions
  ): Promise<InstanceType<T>[]> {
    const core = async (conds: Conds, opts?: SelectOptions): Promise<InstanceType<T>[]> => {
      const conditionRecord = condsToRecord(conds, this._getConditionTypeCast(), undefined, (name, text) => (text === true ? isTextColumn : isOneValueColumn)(this, name)) as ConditionObject;
      
      // Apply hardLimit + 1 to detect overflow without fetching all records
      const hardLimit = this._limitConfig.findHardLimit; // the calling model's own cap, not the root's (#354)
      const shouldCheckLimit = hardLimit != null && opts?.limit === undefined;
      const effectiveOpts = shouldCheckLimit
        ? { ...opts, limit: hardLimit + 1 }
        : opts;
      
      const results = await this._select(conditionRecord, effectiveOpts);
      
      // Check if hardLimit was exceeded
      if (shouldCheckLimit && results.length > hardLimit) {
        throw new LimitExceededError(
          hardLimit,
          results.length,  // At least this many (actually more may exist)
          'find',
          this.name
        );
      }
      
      return results;
    };
    return this._applyMiddleware('find', core, [conditions, options]);
  }

  /**
   * Find first record using type-safe condition tuples.
   *
   * @param conditions - Array of condition tuples
   * @param options - Query options
   * @returns Model instance or null
   *
   * @example
   * ```typescript
   * const user = await User.findOne([
   *   [User.email, 'test@example.com'],
   * ]);
   * ```
   */
  static findOne<T extends typeof DBModel>(
    this: T,
    conditions: CondsOf<T>,
    options?: SelectOptions
  ): Promise<InstanceType<T> | null> {
    const core = async (conds: Conds, opts?: SelectOptions): Promise<InstanceType<T> | null> => {
      const conditionRecord = condsToRecord(conds, this._getConditionTypeCast(), undefined, (name, text) => (text === true ? isTextColumn : isOneValueColumn)(this, name)) as ConditionObject;
      const results = await this._select(conditionRecord, { ...opts, limit: 1 });
      return results.length > 0 ? results[0] : null;
    };
    return this._applyMiddleware('findOne', core, [conditions, options]);
  }

  /**
   * Find records by primary key using PkeyResult format.
   * Efficiently fetches multiple records by their primary keys.
   *
   * @param pkeyResult - Object with `values` property containing 2D array of PK values
   * @param options - Query options
   * @returns Array of model instances (empty array if no matches)
   *
   * @example
   * ```typescript
   * // Single record
   * const [user] = await User.findById({ values: [[1]] });
   * 
   * // Multiple records
   * const users = await User.findById({ values: [[1], [2], [3]] });
   * 
   * // Composite PK
   * const [entry] = await TenantUser.findById({
   *   values: [[1, 100]]  // [tenant_id, id]
   * });
   * 
   * // Use with write operation result
   * const result = await User.update(..., { returning: true });
   * const users = await User.findById(result);
   * ```
   */
  static findById<T extends typeof DBModel>(
    this: T,
    pkeyResult: Pick<PkeyResult, 'values'>,
    options?: SelectOptions
  ): Promise<InstanceType<T>[]> {
    const core = async (
      input: Pick<PkeyResult, 'values'>,
      opts?: SelectOptions
    ): Promise<InstanceType<T>[]> => {
      const { values } = input;

      if (!values || values.length === 0) {
        return [];
      }

      const pkeyColumns = this._getPkeyColumnsWithDefault();
      const pkeyColumnNames = columnsToNames(pkeyColumns);
      if (values.some(holdsSkip)) throw skipAsValue(`a key of findById(), columns (${pkeyColumnNames.join(', ')})`);
      const typeCast = this._getConditionTypeCast();
      for (const key of values) for (let i = 0; i < key.length; i++) {
        const value = key[i] as unknown;
        if (value === null || (typeof value !== 'object' && typeof value !== 'function')) continue;
        assertNoFragment(value, () => pkeyColumnNames[i]);
        if (value instanceof DBToken) throw sqlAsValue(pkeyColumnNames[i]);
        assertOneEach([value], pkeyColumnNames[i], typeCast, () => pkeyColumns[i].oneValue === true);
      }
      // MySQL compares a column of texts with texts
      const texts = typeCast?.driverName === 'mysql' && pkeyColumns.some((col) => col.text === true);
      const fromQuery = this.isQueryBased();
      const tableName = fromQuery ? this.getCTEAlias() : this.getTableName();
      const driverType = this.getDriverType();
      if (driverType === 'sqlite' && (opts?.forUpdate || opts?.forShare)) {
        throw new Error('findById(): SQLite has no row locks, so it takes no forUpdate and no forShare. Protect a read before a write by how the transaction that writes begins.');
      }
      const sqlBuilder = getSqlBuilder(driverType);

      // Keys that are joined are a table beside the model's, which is called `t` then, unless the options join one. The
      // columns are not qualified beside a `tableName` of the options: it is a text, of one table or of more.
      const alias = !opts?.tableName && !opts?.join && sqlBuilder.joinsCompositePkeys && pkeyColumns.length > 1 ? 't' : undefined;
      const ref = opts?.tableName ? undefined : opts?.join ? tableName : alias;
      const keys = sqlBuilder.buildPkeyMatch({
        tableName,
        fromQuery,
        ref,
        pkeyColumns: pkeyColumnNames,
        pkeyValues: texts ? values.map((key) => key.map((value, i) => asText(pkeyColumns[i], value, typeCast))) : values,
        sqlCastMap: getSqlCastMap(this),
      });
      const select = opts?.select || this.SELECT_COLUMN;
      const { sql, params } = this._buildSelectSQL({}, {
        ...opts,
        tableName: opts?.tableName || (alias === undefined ? tableName : `${tableName} AS ${alias}`),
        select: keys.join !== undefined && select === '*' ? `${ref}.*` : select,
        order: opts?.order === undefined || typeof opts.order === 'string' ? opts?.order : orderToString(opts.order) ?? undefined,
      }, keys);

      const result = await this.execute(sql, params);
      return (result.rows as Record<string, unknown>[]).map(row => this._createInstance<T>(row));
    };
    return this._applyMiddleware('findById', core, [pkeyResult, options]);
  }

  /**
   * Count records using type-safe condition tuples.
   *
   * @param conditions - Array of condition tuples
   * @returns Count
   *
   * @example
   * ```typescript
   * const count = await User.count([[User.is_active, true]]);
   * ```
   */
  static count<T extends typeof DBModel>(
    this: T,
    conditions: CondsOf<T>
  ): Promise<number> {
    const core = async (conds: Conds): Promise<number> => {
      const conditionRecord = condsToRecord(conds, this._getConditionTypeCast(), undefined, (name, text) => (text === true ? isTextColumn : isOneValueColumn)(this, name)) as ConditionObject;
      return this._count(conditionRecord);
    };
    return this._applyMiddleware('count', core, [conditions]);
  }

  /**
   * Create a new record using type-safe column-value tuples.
   * Value types are validated at compile time.
   *
   * @param pairs - Array of [Column, value] tuples
   * @param options - Insert options (returning: true to get PkeyResult)
   * @returns null by default, or PkeyResult if returning: true
   *
   * @example
   * ```typescript
   * // Default: returns null
   * await User.create([
   *   [User.name, 'John'],
   *   [User.email, 'john@test.com'],
   * ]);
   * 
   * // With returning: true → PkeyResult
   * const result = await User.create([
   *   [User.name, 'John'],
   *   [User.email, 'john@test.com'],
   * ], { returning: true });
   * const [user] = await User.findById(result);
   * ```
   */
  static create<
    T extends typeof DBModel,
    P extends readonly (readonly [Column<any, any>, any])[]
  >(
    this: T,
    pairs: P & CVs<P>,
    options?: InsertOptions<InstanceType<T>>
  ): Promise<PkeyResult | null> {
    const core = async (
      p: readonly (readonly [Column<any, any>, any])[],
      opts?: InsertOptions<InstanceType<T>>
    ): Promise<PkeyResult | null> => {
      const values = pairsToRecord(p);
      
      // Build insert options (onConflict, etc.)
      const insertOpts: InternalInsertOptions = {
        onConflict: opts?.onConflict,
        onConflictIgnore: opts?.onConflictIgnore,
        onConflictUpdate: opts?.onConflictUpdate,
        conflict: opts?.conflict,
      };
      
      if (!opts?.returning) {
        // No RETURNING - just insert
        await this._insert(values, insertOpts);
        return null;
      }
      
      // With returning: true - get PkeyResult
      const pkeyColumns = this._getPkeyColumnsWithDefault();
      const pkeyColumnNames = columnsToNames(pkeyColumns);
      insertOpts.returning = pkeyColumnNames.join(', ');
      const instances = await this._insert(values, insertOpts);
      
      if (instances.length === 0) {
        return { key: pkeyColumns, values: [] };
      }
      
      // Extract PK values from returned instances
      const pkeyValues: unknown[][] = instances.map(instance => 
        pkeyColumnNames.map(col => (instance as Record<string, unknown>)[col])
      );
      return { key: pkeyColumns, values: pkeyValues };
    };
    return this._applyMiddleware('create', core, [pairs, options]);
  }

  /**
   * Create multiple records using type-safe column-value tuples.
   *
   * @param pairsArray - Array of tuple arrays
   * @param options - Insert options (returning: true to get PkeyResult)
   * @returns null by default, or PkeyResult if returning: true
   *
   * @example
   * ```typescript
   * // Default: returns null
   * await User.createMany([
   *   [[User.name, 'John'], [User.email, 'john@test.com']],
   *   [[User.name, 'Jane'], [User.email, 'jane@test.com']],
   * ]);
   * 
   * // With returning: true → PkeyResult
   * const result = await User.createMany([
   *   [[User.name, 'John'], [User.email, 'john@test.com']],
   *   [[User.name, 'Jane'], [User.email, 'jane@test.com']],
   * ], { returning: true });
   * const users = await User.findById(result);
   * ```
   */
  static createMany<T extends typeof DBModel>(
    this: T,
    pairsArray: readonly (readonly (readonly [Column<any, any>, any])[])[], 
    options?: InsertOptions<InstanceType<T>>
  ): Promise<PkeyResult | null> {
    const core = async (
      arr: readonly (readonly (readonly [Column<any, any>, any])[])[],
      opts?: InsertOptions<InstanceType<T>>
    ): Promise<PkeyResult | null> => {
      const valuesArray = arr.map(pairs => pairsToRecord(pairs));
      
      // Build insert options (onConflict, etc.)
      const insertOpts: InternalInsertOptions = {
        onConflict: opts?.onConflict,
        onConflictIgnore: opts?.onConflictIgnore,
        onConflictUpdate: opts?.onConflictUpdate,
        conflict: opts?.conflict,
      };
      
      if (!opts?.returning) {
        // No RETURNING - just insert
        await this._insert(valuesArray, insertOpts);
        return null;
      }
      
      // With returning: true - get PkeyResult
      const pkeyColumns = this._getPkeyColumnsWithDefault();
      const pkeyColumnNames = columnsToNames(pkeyColumns);
      insertOpts.returning = pkeyColumnNames.join(', ');
      const instances = await this._insert(valuesArray, insertOpts);
      
      if (instances.length === 0) {
        return { key: pkeyColumns, values: [] };
      }
      
      // Extract PK values from returned instances
      const pkeyValues: unknown[][] = instances.map(instance => 
        pkeyColumnNames.map(col => (instance as Record<string, unknown>)[col])
      );
      return { key: pkeyColumns, values: pkeyValues };
    };
    return this._applyMiddleware('createMany', core, [pairsArray, options]);
  }

  /**
   * Update records using type-safe column-value tuples.
   * Value types are validated at compile time.
   *
   * @param conditions - Array of condition tuples for WHERE clause
   * @param values - Array of [Column, value] tuples for SET clause
   * @param options - Update options (returning: true to get PkeyResult)
   * @returns null by default, or PkeyResult if returning: true
   *
   * @example
   * ```typescript
   * // Default: returns null
   * await User.update(
   *   [[User.id, 1]],
   *   [[User.name, 'Jane']],
   * );
   * 
   * // With returning: true → PkeyResult
   * const result = await User.update(
   *   [[User.status, 'pending']],
   *   [[User.status, 'active']],
   *   { returning: true }
   * );
   * const users = await User.findById(result);
   * ```
   */
  static update<
    T extends typeof DBModel,
    V extends readonly (readonly [Column<any, any>, any])[]
  >(
    this: T,
    conditions: CondsOf<T>,
    values: V & CVs<V>,
    options?: UpdateOptions
  ): Promise<PkeyResult | null> {
    const core = async (
      conds: Conds,
      vals: readonly (readonly [Column<any, any>, any])[],
      opts?: UpdateOptions
    ): Promise<PkeyResult | null> => {
      const conditionRecord = condsToRecord(conds, this._getConditionTypeCast(), undefined, (name, text) => (text === true ? isTextColumn : isOneValueColumn)(this, name)) as ConditionObject;
      const valueRecord = pairsToRecord(vals);
      
      if (!opts?.returning) {
        // No RETURNING - just update
        await this._update(conditionRecord, valueRecord, {});
        return null;
      }
      
      // With returning: true - get PkeyResult. MySQL has no native RETURNING: the connection seam
      // emulates it (src/scp/makesql/mysql-returning.ts — the rows the UPDATE writes are locked and
      // keyed BEFORE it runs), so every dialect asks for the same RETURNING here.
      const pkeyColumns = this._getPkeyColumnsWithDefault();
      const pkeyColumnNames = columnsToNames(pkeyColumns);
      const updateOpts = { returning: pkeyColumnNames.join(', '), returningKey: { columns: pkeyColumnNames, autoInc: null } };
      const instances = await this._update(conditionRecord, valueRecord, updateOpts);
      return this._buildPkeyResult(
        instances.map(i => i as unknown as Record<string, unknown>),
        pkeyColumns
      );
    };
    return this._applyMiddleware('update', core, [conditions, values, options]);
  }

  /**
   * Delete records matching conditions
   * @param conditions - Filter conditions
   * @param options - Delete options (returning: true to get PkeyResult)
   * @returns null by default, or PkeyResult if returning: true
   *
   * @example
   * ```typescript
   * // Default: returns null
   * await User.delete([[User.is_active, false]]);
   * 
   * // With returning: true → PkeyResult
   * const result = await User.delete([[User.is_active, false]], { returning: true });
   * // result: { key: [User.id], values: [[4], [5]] }
   * ```
   */
  static delete<T extends typeof DBModel>(
    this: T,
    conditions: CondsOf<T>,
    options?: DeleteOptions
  ): Promise<PkeyResult | null> {
    const core = async (conds: Conds, opts?: DeleteOptions): Promise<PkeyResult | null> => {
      const conditionRecord = condsToRecord(conds, this._getConditionTypeCast(), undefined, (name, text) => (text === true ? isTextColumn : isOneValueColumn)(this, name)) as ConditionObject;
      
      if (!opts?.returning) {
        // No RETURNING - just delete
        await this._delete(conditionRecord, {});
        return null;
      }
      
      // With returning: true - get PkeyResult. MySQL has no native RETURNING: the connection seam
      // emulates it (src/scp/makesql/mysql-returning.ts — the pre-image is a LOCKING read and the
      // DELETE must remove exactly those rows), so every dialect asks for the same RETURNING here.
      const pkeyColumns = this._getPkeyColumnsWithDefault();
      const pkeyColumnNames = columnsToNames(pkeyColumns);
      const deleteOpts = { returning: pkeyColumnNames.join(', '), returningKey: { columns: pkeyColumnNames, autoInc: null } };
      const instances = await this._delete(conditionRecord, deleteOpts);
      return this._buildPkeyResult(
        instances.map(i => i as unknown as Record<string, unknown>),
        pkeyColumns
      );
    };
    return this._applyMiddleware('delete', core, [conditions, options]);
  }

  /**
   * Update multiple records with different values per row.
   * Uses efficient bulk update strategies (UNNEST for PostgreSQL, VALUES for MySQL/SQLite).
   *
   * @param rows - Array of [Column, value][] tuples, each representing one row's values
   * @param options - Options including keyColumns to identify rows
   * @returns null by default, or PkeyResult if returning: true
   *
   * @example
   * ```typescript
   * // Default: returns null
   * await User.updateMany([
   *   [[User.id, 1], [User.name, 'John'], [User.email, 'john@example.com']],
   *   [[User.id, 2], [User.name, 'Jane'], [User.email, 'jane@example.com']],
   * ], { keyColumns: [User.id] });
   * 
   * // With returning: true → PkeyResult
   * const result = await User.updateMany([
   *   [[User.id, 1], [User.name, 'John']],
   *   [[User.id, 2], [User.name, 'Jane']],
   * ], { keyColumns: [User.id], returning: true });
   * const users = await User.findById(result);
   * ```
   */
  static updateMany<T extends typeof DBModel>(
    this: T,
    rows: readonly (readonly (readonly [Column<any, any>, any])[])[],
    options: UpdateManyOptions
  ): Promise<PkeyResult | null> {
    const core = async (
      rowsInput: readonly (readonly (readonly [Column<any, any>, any])[])[],
      opts: UpdateManyOptions
    ): Promise<PkeyResult | null> => {
      // Write operations require a transaction
      this._checkWriteAllowed('UPDATE');

      if (rowsInput.length === 0) {
        const pkeyColumns = this._getPkeyColumnsWithDefault();
        return opts.returning ? { key: pkeyColumns, values: [] } : null;
      }

      const keyColumnsArray = Array.isArray(opts.keyColumns) 
        ? opts.keyColumns as Column[]
        : [opts.keyColumns as Column];
      const keyColumnNames = columnsToNames(keyColumnsArray);

      // Convert rows to record format
      const rawRecords = rowsInput.map(pairs => pairsToRecord(pairs));
      const driverType = this.getDriverType();
      const sqlBuilder = getSqlBuilder(driverType);
      // Written and matched as create / update store it: through the column's serializer, keys included
      // A key is bound, but in the UPDATE of MySQL; so is every value on PostgreSQL. An SQL value would be bound as a text
      for (const record of rawRecords) {
        for (const col of Object.keys(record)) {
          const bound = driverType === 'postgres' || (keyColumnNames.includes(col) && (driverType === 'sqlite' || opts.returning));
          if (bound && record[col] instanceof DBToken) throw sqlAsValue(col);
        }
      }
      const rowRecords = rawRecords.map(r => serializeRecord(this, r, sqlBuilder.typeCast));
      for (const col of keyColumnsArray) if (col.text === true) for (const record of rowRecords) if (col.columnName in record) record[col.columnName] = asText(col, record[col.columnName], sqlBuilder.typeCast);

      // Get union of all value columns across all records (for SKIP support)
      const valueColumnSet = new Set<string>();
      for (const record of rowRecords) {
        for (const col of Object.keys(record)) {
          if (!keyColumnNames.includes(col)) {
            valueColumnSet.add(col);
          }
        }
      }
      const valueColumnNames = Array.from(valueColumnSet).sort();

      if (valueColumnNames.length === 0) {
        // All columns are SKIPped - nothing to update
        const pkeyColumns = this._getPkeyColumnsWithDefault();
        return opts.returning ? { key: pkeyColumns, values: [] } : null;
      }

      // Validate all rows have key columns
      for (const record of rowRecords) {
        for (const keyCol of keyColumnNames) {
          if (!(keyCol in record)) {
            throw new Error(`updateMany: row missing required key column '${keyCol}'`);
          }
        }
      }

      const tableName = this.getUpdateTableName();
      const pkeyColumns = this._getPkeyColumnsWithDefault();
      const pkeyColumnNames = columnsToNames(pkeyColumns);
      const sqlCastMap = getSqlCastMap(this);

      // Build skipMap for SqlBuilder
      const skipMap = new Map<number, Set<string>>();
      for (let i = 0; i < rowRecords.length; i++) {
        const skippedCols = new Set<string>();
        for (const col of valueColumnNames) {
          if (!(col in rowRecords[i])) {
            skippedCols.add(col);
          }
        }
        if (skippedCols.size > 0) {
          skipMap.set(i, skippedCols);
        }
      }

      // Build RETURNING clause using SqlBuilder
      const returning = opts.returning 
        ? sqlBuilder.buildReturning(tableName, pkeyColumnNames, 't')
        : undefined;

      // Use SqlBuilder to generate SQL
      const buildResult = sqlBuilder.buildUpdateMany({
        tableName,
        keyColumns: keyColumnNames,
        updateColumns: valueColumnNames,
        records: rowRecords,
        rawRecords,
        sqlCastMap,
        skipMap,
        returning,
        scope: (qualifier) => this._scopeFragment(qualifier),
      });

      // Driver doesn't support RETURNING - SELECT the PKs of the rows the UPDATE will write, BEFORE it
      // runs: the same keys AND the same default filter, which the UPDATE may itself change.
      const preImage =
        opts.returning && !sqlBuilder.supportsReturning && sqlBuilder.buildSelectPkeys
          ? sqlBuilder.buildSelectPkeys({
              tableName,
              pkeyColumns: pkeyColumnNames,
              keyColumns: keyColumnNames,
              keyValues: rowRecords.map(r => keyColumnNames.map(col => r[col])),
              sqlCastMap,
              scope: (qualifier) => this._scopeFragment(qualifier),
            })
          : undefined;
      const selectResult = preImage !== undefined ? await this.execute(preImage.sql, preImage.params) : undefined;

      // Execute the update
      const result = await this.execute(buildResult.sql, buildResult.params);

      if (!opts.returning) {
        return null;
      }

      // Build PkeyResult
      if (selectResult !== undefined) {
        return this._buildPkeyResult(selectResult.rows as Record<string, unknown>[], pkeyColumns);
      } else {
        // PostgreSQL/SQLite: Use RETURNING result
        return this._buildPkeyResult(result.rows as Record<string, unknown>[], pkeyColumns);
      }
    };
    return this._applyMiddleware('updateMany', core, [rows, options]);
  }

  // ============================================
  // Low-Level SQL Execution
  // ============================================

  /**
   * Execute raw SQL query.
   * Accepts either a SQL string with params, or a `SqlFragment` from `sql` tagged template.
   * 
   * @param sql - SQL query string or SqlFragment
   * @param params - Query parameters (ignored when SqlFragment is passed)
   * @returns QueryResult with rows, rowCount
   * 
   * @example
   * ```typescript
   * // Traditional
   * const result = await DBModel.execute(
   *   'SELECT * FROM users WHERE id = $1',
   *   [1]
   * );
   * 
   * // With sql tag
   * import { sql } from 'litedbmodel';
   * const result = await DBModel.execute(
   *   sql`SELECT process_daily_aggregates(${targetDate})`
   * );
   * ```
   */
  static execute(sql: string, params?: unknown[]): Promise<ExecuteResult>;
  static execute(fragment: SqlFragment | SqlCondition | SqlTypedFragment): Promise<ExecuteResult>;
  static execute(
    sqlOrFragment: string | SqlFragment | SqlCondition | SqlTypedFragment,
    params?: unknown[]
  ): Promise<ExecuteResult> {
    let sql: string;
    if (typeof sqlOrFragment !== 'string' && isAnySqlFragment(sqlOrFragment)) {
      sql = sqlOrFragment.sql;
      params = [...sqlOrFragment.params];
    } else {
      sql = sqlOrFragment as string;
    }
    const core = async (s: string, p?: unknown[]): Promise<ExecuteResult> => {
      p?.forEach((value, i) => {
        if (holdsSkip(value)) throw skipAsValue(`parameter ${i + 1} of the statement`);
      });
      // Phase F-2 (#105): the ESCAPE-HATCH / Fragment path through the SCP ctx seam. When the SCP
      // runtime is active (and no v1 middleware), route raw execute/query THROUGH the seam so an
      // ambient SCP transaction pin (the tx connection), reader/writer routing, and the SCP middleware
      // chain all apply — the SAME central point every SCP-generated statement uses. A SELECT/RETURNING
      // runs the read seam; any other statement the write seam (writer routing). This is what lets a v1
      // -fallback op (CTE / QUERY view / updateMany / findById) join a `transaction(fn)` correctly.
      const rt = this._getScpRuntime();
      if (rt !== null && this._scpUsable()) {
        const { rows, rowCount } = await this._scpRawExecute(s, p || [], rt);
        return { rows, rowCount: rowCount ?? rows.length };
      }

      const handler = this.getHandler();

      // The writer for any statement that is not certainly read-only (INSERT … RETURNING, SELECT … FOR
      // UPDATE included), inside withWriter, or while writer-sticky.
      const readOnly = isReadOnlyStatement(s);
      const useWriter = !readOnly || this._getWriterContext().getStore() !== undefined || this._shouldUseWriterSticky();
      const result = useWriter
        ? await handler.executeOnWriter(s, p || [], readOnly)
        : await handler.execute(s, p || []);

      return {
        rows: result.rows as Record<string, unknown>[],
        rowCount: result.rowCount,
      };
    };
    return this._applyExecuteMiddleware(core, sql, params);
  }

  /**
   * Execute raw SQL and return model instances.
   * The SQL should return columns matching the model's properties.
   *
   * @param sql - SQL query
   * @param params - Query parameters
   * @returns Model instances
   *
   * @example
   * ```typescript
   * const users = await User.query(
   *   'SELECT * FROM users WHERE is_active = $1',
   *   [true]
   * );
   * 
   * // Complex join query
   * const posts = await Post.query(`
   *   SELECT p.* FROM posts p
   *   JOIN users u ON p.user_id = u.id
   *   WHERE u.email = $1
   * `, ['admin@example.com']);
   * ```
   */
  static query<T extends typeof DBModel>(
    this: T,
    sql: string,
    params?: unknown[]
  ): Promise<InstanceType<T>[]> {
    const core = async (s: string, p?: unknown[]): Promise<InstanceType<T>[]> => {
      // Calls execute() to go through execute middleware
      const result = await this.execute(s, p);
      
      // Create model instances from raw rows
      const instances = result.rows.map((row) => this._createInstance<T>(row));
      
      // Defer relation context setup — only materialized on first relation access
      if (instances.length > 1) {
        const deferredRef: [typeof DBModel, DBModel[]] = [this, instances as DBModel[]];
        for (const inst of instances) {
          (inst as DBModel)._deferredContext = deferredRef;
        }
      }
      
      return instances;
    };
    return this._applyMiddleware('query', core, [sql, params]);
  }

  // ============================================
  // Transaction Support
  // ============================================

  /**
   * Check if currently in a transaction
   */
  static inTransaction(): boolean {
    return this._getTransactionContext().getStore() !== undefined;
  }

  /**
   * Execute a function within a transaction
   * All model operations inside the callback will use the same database connection.
   * Supports automatic retry on deadlock/serialization errors.
   *
   * @param func - Function to execute within transaction
   * @param options - Transaction options (retry settings)
   * @returns Result of the function
   *
   * @example
   * ```typescript
   * // Basic transaction
   * await DBModel.transaction(async () => {
   *   const user = await User.findFirst({ [User.def.id]: 1 });
   *   await Account.updateAll(
   *     { [Account.def.user_id]: user.id },
   *     { [Account.def.balance]: user.balance - 100 }
   *   );
   *   await Transaction.create({ user_id: user.id, amount: -100 });
   * });
   *
   * // Transaction with return value
   * const result = await DBModel.transaction(async () => {
   *   const user = await User.create({ name: 'Alice' });
   *   return user;
   * });
   *
   * // Transaction with options
   * await DBModel.transaction(
   *   async () => { ... },
   *   { retryLimit: 5, retryDuration: 100 }
   * );
   * ```
   */
  static async transaction<R>(
    func: () => Promise<R>,
    options: TransactionOptions = {}
  ): Promise<R> {
    const txContext = this._getTransactionContext();

    // Check if already in a transaction (nested transaction)
    const outer = txContext.getStore();
    if (outer) {
      // A connection given to a nested transaction must be the outer transaction's own connection
      assertNestedConnection(options.connection, outer.opened);
      // Already in a transaction, just execute the function
      return func();
    }

    // Phase F-2 (#105): when the SCP runtime is active (and no v1 middleware), open the transaction on
    // the SCP tx runtime (`scpTransaction` — one owned pooled connection pinned in the SCP ALS, the
    // isolation-aware BEGIN/COMMIT + #81 retry). Every op inside `func` joins it: an SCP write via
    // `executeWriteAsync` (its `executeTransactionAsync` sees the ambient pin → no new BEGIN), an SCP
    // read / a v1-fallback `execute()` via the SCP seam (the ALS pin resolves the tx connection). We
    // ALSO set the v1 `transactionContext` marker (a sentinel connection) so v1 code that checks
    // `inTransaction()` / `_checkWriteAllowed` / `getCurrentConnection()` still sees an active tx.
    const rt = this._getScpRuntime();
    if (rt !== null && this._scpUsable()) {
      // A given connection runs on the SCP pool's connection it was acquired as
      const given = options.connection ? scpAcquired.get(options.connection) : undefined;
      if (options.connection && given === undefined) {
        throw new Error('transaction(): the connection option was not acquired by acquireConnection() on this SCP runtime');
      }
      // The SCP transaction stamps the SCP routing's writer-sticky clock itself.
      return scpTransaction(
        rt.ctx,
        () => {
          // Set the v1 tx marker for the duration of the body (same async scope as the SCP pin). The
          // marker's connection (what `getCurrentConnection()` returns) runs its SQL through the SCP
          // seam inside the transaction's own pin (captured here, so a leaked reference still reaches
          // the pinned connection — rejected by its guard once the body settled — never a pooled one).
          const pin = currentPinnedAsyncConnection(rt.ctx)!;
          const txConnection: DBConnection = {
            query: this._scpPinnedQuery(pin, rt),
            release: () => undefined,
          };
          return txContext.run({ connection: txConnection, opened: options.connection }, func);
        },
        { ...options, connection: given },
        rt.dialect,
      );
    }

    driverTransactions = true;
    // Get handler
    const handler = this.getHandler();

    const retryOnError = options.retryOnError ?? true;
    const retryLimit = options.retryLimit ?? 3;
    const retryDuration = options.retryDuration ?? 200;
    const rollbackOnly = options.rollbackOnly ?? false;
    
    // Determine if we should enable writer sticky after this transaction
    // Per-transaction option overrides global config
    const useWriterAfterTransaction = options.useWriterAfterTransaction ?? 
      this._configOptions.useWriterAfterTransaction ?? true;

    let attempt = 0;
    // Set when the previous attempt failed with a connection error: the pool may still hold dead
    // connections, so this attempt runs only on a connection that passed a probe (at most retryLimit tried).
    let afterConnectionError = false;

    while (true) {
      attempt++;
      // A failure to acquire the connection is this attempt's failure (the go / rust / python / php
      // transaction retry decides it the same way). A given connection is released by whoever acquired it,
      // never here.
      let connection: DBConnection | undefined;
      let begun = false;
      let destroyConnection = false;
      let committing = false;

      try {
        const conn = options.connection ?? await handler.getConnection(afterConnectionError ? retryLimit : undefined);
        connection = conn;
        // func sees the connection only through this guard; BEGIN/COMMIT/ROLLBACK use `conn` directly
        const guard = createTransactionGuard(this._configOptions.logger ?? defaultLogger);
        const guarded: DBConnection = {
          query: (sql, params) => guard.run(() => conn.query(sql, params)),
          release: (error) => conn.release(error),
        };
        await conn.query('BEGIN');
        begun = true;

        const context: TransactionContext = { connection: guarded, opened: conn, onDriver: true };
        const result = await guard.settle(() => txContext.run(context, func));

        if (rollbackOnly) {
          // Rollback instead of commit (for preview/dry-run scenarios)
          await conn.query('ROLLBACK');
        } else {
          committing = true;
          await conn.query('COMMIT');
          if (useWriterAfterTransaction) this._writerSticky.mark();
        }
        return result;
      } catch (error) {
        destroyConnection = true;
        try {
          // Without a BEGIN of ours there is nothing to undo, and the connection may hold a transaction of its owner
          if (begun) await connection?.query('ROLLBACK');
        } catch {
          // ROLLBACK failed — connection is in an unknown state.
          // destroyConnection is already true; original error is preserved.
        }

        // A connection error at COMMIT leaves the outcome unknown (the server may have committed
        // before the response was lost): re-running func could write twice, so throw instead.
        // On a given connection a connection error is thrown too: a new connection cannot be taken.
        if (
          retryOnError &&
          attempt < retryLimit &&
          !isUnretriedConnectionError(error, { committing, givenConnection: options.connection !== undefined }) &&
          isRetryableTxError(error, isConnectionError)
        ) {
          afterConnectionError = isConnectionError(error as Error);
          await this.sleep(retryDuration * Math.pow(2, attempt - 1));
          continue;
        }

        throw error;
      } finally {
        if (!options.connection) connection?.release(destroyConnection || undefined);
      }
    }
  }

  /**
   * Acquire a writer connection (the one `transaction()` takes) and return it. Pass it as
   * `TransactionOptions.connection` to open transactions on it, so that connections can be taken in the
   * same order by every process. The caller releases it with `release()`, which is safe to call twice;
   * `release(error)` destroys the connection instead of returning it to the pool. On the SCP route it is
   * the SCP writer pool's connection (`withTransactionAsync` runs on it); on the v1 branch the handler's.
   */
  static async acquireConnection(): Promise<DBConnection> {
    const rt = this._getScpRuntime();
    let query: DBConnection['query'];
    let free: (error?: Error | boolean) => void;
    let scpConnection: AsyncConnection | undefined;
    if (rt !== null && this._scpUsable()) {
      const pool = rt.ctx.connectionPoolFor({ write: true });
      const conn = await pool.acquire();
      scpConnection = conn;
      query = this._scpPinnedQuery({ conn, db: null, opened: conn }, rt);
      free = (error) => {
        pool.release(conn, !!error).catch((e: unknown) => (this._configOptions.logger ?? defaultLogger).error('Failed to release the acquired connection', e));
      };
    } else {
      const conn = await this.getHandler().getConnection();
      query = (sql, params) => conn.query(sql, params);
      free = (error) => conn.release(error);
    }
    let released = false;
    const connection: DBConnection = {
      query,
      release: (error) => {
        if (released) return;
        released = true;
        free(error);
      },
    };
    if (scpConnection) scpAcquired.set(connection, scpConnection);
    return connection;
  }

  /**
   * Sleep for specified milliseconds
   */
  private static sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Get current transaction connection
   * Use this to execute raw SQL queries within a transaction
   *
   * @returns Current DBConnection if in a transaction, null otherwise
   *
   * @example
   * ```typescript
   * await DBModel.transaction(async () => {
   *   const conn = DBModel.getCurrentConnection();
   *   if (conn) {
   *     await conn.query('SELECT * FROM some_table WHERE ...');
   *   }
   * });
   * ```
   */
  static getCurrentConnection(): DBConnection | null {
    const context = this._getTransactionContext().getStore();
    return context?.connection ?? null;
  }

  /**
   * @deprecated Use getCurrentConnection() instead
   */
  static getCurrentClient(): DBConnection | null {
    return this.getCurrentConnection();
  }

  /**
   * Execute a function with explicit writer connection access.
   * Use this when you need to read from writer to avoid replication lag.
   * Write operations are NOT allowed in this context - use transaction() instead.
   *
   * @param func - Function to execute with writer connection
   * @returns Result of the function
   *
   * @example
   * ```typescript
   * // Read from writer to avoid replication lag
   * const user = await DBModel.withWriter(async () => {
   *   return await User.findOne([[User.id, 1]]);
   * });
   *
   * // Write operations throw an error
   * await DBModel.withWriter(async () => {
   *   await User.create([[User.name, 'Error']]);  // Throws WriteInReadOnlyContextError
   * });
   * ```
   */
  static async withWriter<R>(func: () => Promise<R>): Promise<R> {
    // Check if already in a transaction (transaction takes precedence)
    if (this._getTransactionContext().getStore()) {
      // In transaction, writer is already being used
      return func();
    }

    const wCtx = this._getWriterContext();
    // Check if already in withWriter context
    if (wCtx.getStore()) {
      // Already in withWriter, just execute the function
      return func();
    }

    const context: WriterContext = { readonly: true };
    // The SCP route picks its pool from the SCP writer scope, not this v1 marker, so enter both: without
    // the SCP scope every read inside withWriter went to the reader on the SCP route (#355).
    return wCtx.run(context, () => scpWithWriter(func));
  }

  // ============================================
  // Multi-Database Support
  // ============================================

  /**
   * Create an independent database base class.
   * Use this to connect to multiple databases with isolated configurations.
   *
   * @param config - Database configuration
   * @param options - Configuration options (writerConfig, limits, etc.)
   * @returns A new DBModel subclass with its own connection pool
   *
   * @example
   * ```typescript
   * // Create separate base classes for different databases
   * const BaseDB = DBModel.createDBBase({
   *   host: 'base-db.example.com',
   *   database: 'base_db',
   * }, {
   *   writerConfig: { host: 'base-db-writer.example.com', database: 'base_db' },
   * });
   *
   * const CmsDB = DBModel.createDBBase({
   *   host: 'cms-db.example.com',
   *   database: 'cms_db',
   * });
   *
   * // Define models using appropriate base class
   * @model('users')
   * class UserModel extends BaseDB {
   *   @column.number() id?: number;
   * }
   *
   * @model('articles')
   * class ArticleModel extends CmsDB {
   *   @column.number() id?: number;
   * }
   *
   * // Each base class has independent transactions
   * await BaseDB.transaction(async () => {
   *   await User.create([[User.name, 'John']]);
   * });
   * ```
   */
  static createDBBase(
    config: DBConfig,
    options?: DBConfigOptions
  ): typeof DBModel {
    // Create dedicated AsyncLocalStorage instances for this base class
    const baseTransactionContext = new AsyncLocalStorage<TransactionContext>();
    const baseWriterContext = new AsyncLocalStorage<WriterContext>();

    // Create dedicated handler for this base class
    const handler = new DBHandler(config, {
      writerConfig: options?.writerConfig,
      logger: options?.logger,
      useWriterAfterTransaction: options?.useWriterAfterTransaction,
      writerStickyDuration: options?.writerStickyDuration,
    });

    // Create the base class with minimal overrides
    // Most methods in DBModel use _getTransactionContext() and _getWriterContext()
    // so we only need to override those plus getHandler (which uses its own handler instance)
    class GeneratedDBBase extends DBModel {
      // Override config for this base class
      protected static _dbConfig: DBConfig | null = config;
      protected static _limitConfig: LimitConfig = {
        findHardLimit: options?.findHardLimit,
        hasManyHardLimit: options?.hasManyHardLimit,
      };
      protected static _configOptions: DBConfigOptions = {
        useWriterAfterTransaction: options?.useWriterAfterTransaction ?? true,
        writerStickyDuration: options?.writerStickyDuration ?? 5000,
        ...options,
      };
      protected static _writerSticky: WriterStickyClock = new WriterStickyClock({
        useWriterAfterTransaction: options?.useWriterAfterTransaction ?? true,
        writerStickyDuration: options?.writerStickyDuration ?? 5000,
      });
      // Phase F-2 (#105): this base class gets its OWN SCP runtime slot (built lazily from ITS config),
      // isolated from DBModel's default-config runtime and from other base classes — otherwise a
      // sqlite/mysql base would inherit DBModel's shared pg runtime and route its SQL to the wrong DB.
      protected static _scpRuntime: RuntimeContext | null | false = null;

      // Override to use this base class's transaction context
      protected static _getTransactionContext(): AsyncLocalStorage<TransactionContext> {
        return baseTransactionContext;
      }

      // Override to use this base class's writer context
      protected static _getWriterContext(): AsyncLocalStorage<WriterContext> {
        return baseWriterContext;
      }

      // Override getHandler to use this base class's handler
      protected static getHandler(): DBHandler {
        const txContext = baseTransactionContext.getStore();
        if (txContext) {
          return handler.withConnection(txContext.connection);
        }
        return handler;
      }
    }

    return GeneratedDBBase;
  }

  // ============================================
  // Instance Methods - Persistence
  // ============================================

  /**
   * Reload this instance from the database
   * @param forUpdate - If true, lock the row for update
   * @returns Reloaded instance or null if not found
   *
   * @example
   * ```typescript
   * await user.reload();
   * ```
   */
  async reload(forUpdate: boolean = false): Promise<this | null> {
    const ModelClass = this._modelClass;
    const pkey = this.getPkey();

    if (!pkey) {
      throw new Error('Cannot reload record without primary key');
    }

    const options: SelectOptions = { limit: 1 };
    if (forUpdate) {
      options.forUpdate = true;
    }

    const pkeyConditions = Object.entries(pkey).map(([k, v]) => [k, v] as readonly [string, unknown]);
    const results = await ModelClass.find(pkeyConditions as CondsOf<typeof DBModel>, options);
    if (results.length > 0) {
      Object.assign(this, results[0]);
      return this;
    }
    return null;
  }
}

