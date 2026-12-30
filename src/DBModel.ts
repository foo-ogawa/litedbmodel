/**
 * litedbmodel - Base Model Class
 */

import { append } from './append';
import { AsyncSlot } from './AsyncSlot';
import { assertTime, encodeJsonParam } from './scp/makesql/json-array';
import { assertValue } from './one-value';
import { DBBoolValue, DBNullValue, DBNotNullValue, DBToken, DBSubquery, DBExists, dbDynamic, dbNow, type SubqueryCondition, type SqlCastFormatter, makeLikeString, typeHoldsList } from './DBValues';
import { type DriverType } from './drivers';
import { normalizeConditions, withDefaultFilter, defaultFilterFragment, type ConditionObject } from './DBConditions';
import { initDBHandler, getDBHandler, createHandlerWithConnection, getTypeCastForDriver, DBHandler, type DBConfig, type DBConnection } from './DBHandler';
import type { SelectOptions, InsertOptions, UpdateOptions, DeleteOptions, UpdateManyOptions, TransactionOptions, LimitConfig, DBConfigOptions, PkeyResult, InternalInsertOptions, InternalUpdateOptions, InternalDeleteOptions } from './types';
import { LimitExceededError, WriteOutsideTransactionError, WriteInReadOnlyContextError, TransactionClosedError } from './types';
import { type Column, type OrderSpec, type CVs, type CondObject, type Conds, type CondsOf, type OrCondOf, type ColumnsOf, type WriteValue, type Widened, createColumn, columnsToNames, pairsToRecord, condsToRecord, comparedTime, serializeCondValue, orderToString, createOrCond, SKIP, holdsSkip, skipAsValue } from './Column';
import { type SqlFragment, type SqlCondition, type SqlTypedFragment, isAnySqlFragment } from './SqlFragment';
import { createMiddleware as createMiddlewareFn, registeredHere, type Middleware, type MiddlewareClass, type MiddlewareConfig, type CreatedMiddlewareClass, type ExecuteResult } from './Middleware';
import { bitsAs, serializeRecord, getColumnMeta, getPrimaryKey, getSqlCastMap, type KeyPair, type CompositeKeyPairs } from './decorators';
import { bitColumns, keepBits, readBits } from './scp/coltype';
import { getTypeCast, getSqlBuilder } from './drivers';
import { castsWrittenValue } from './drivers/pg-array-param';
import { besideBytes } from './drivers/PostgresSqlBuilder';
import { getTypeCast as currentTypeCast, type TypeCastFunctions } from './TypeCast';
import { defaultLogger, selectOf, tableOf, type DriverTypeCast, type Logger } from './drivers/types';
import { isConnectionError, isUnretriedConnectionError, assertNestedConnection, assertNoneBegun, createTransactionGuard, failedByHand, ranByHand, TransactionControl } from './connection-errors';
import { isRetryableTxError } from './scp/tx-options';

// Import LazyRelation module (static import for Vitest compatibility)
import { LazyRelationContext, type RelationType, type RelationConfig } from './LazyRelation';

// Phase F-2 (#105): the SCP runtime bridge — puts DBModel's pooled execution on the Phase A-E runtime
// (real tx / reader-writer routing / multi-DB / middleware). Wired for the live pg/mysql dialects;
// sqlite + an uninitialized handler keep the v1 in-proc path. Every statement — a v1-built SELECT as
// much as a compiled write bundle — reaches the DB through this ONE ctx seam.
import {
  buildContextFromConfig,
  renderRawSql,
  scpRuntimeGeneration,
  type RuntimeContext,
} from './scp/dbmodel-runtime';
import { whereKeys, withWhere, writtenRows, type KeysOf, type MysqlKeys } from './scp/makesql/mysql-returning';
import {
  transaction as scpTransaction,
  currentPinnedAsyncConnection,
  runWithPinnedAsyncConnection,
  reportGivenConnectionOutcome,
  MiddlewareChain,
  type AsyncConnection,
  type AsyncExecutionContext,
  type PinnedTx,
} from './scp/exec-context';
import { rawExecuteAsync, isReadOnlyStatement, isResendableStatement, type RawResult } from './scp/raw';
// The row-lock tail SSoT (` FOR UPDATE` / ` FOR SHARE`) — shared with the SCP `compileSelect`, so the
// imperative builder and the compiled statement render byte-identical locking clauses.
import { boundCount, lockStatement, lockTail, pageCountText } from './scp/makesql/compile-select';
import { withWriter as scpWithWriter } from './scp/connection-routing';
import { connectionOf, deriveModelColumns, tableNameOf, uncastColumns, type ModelClassLike } from './scp/decorator-adapter';
import type { STATICS } from './scp/said';
import { compileInsertMany, compileUpdateMany } from './scp/makesql/compile-crud';
import { assertOneValue, isListOrObject, listFormatter, type ColumnTypes } from './scp/makesql/json-array';
import { currentConnectionTable, currentRequestScope, openRequestScope } from './RequestScope';

// ── The checks of the values of a condition against its columns ──────────────────
// Not exported: a user's declarations (`declaration: true`) print them expanded, with exported names only.


/** The object form of conditions, which the columns make and check. */
// @implements COL-4, COND-13
type CondsByColumn = Readonly<Record<string, unknown>>;

/** What a condition compares a column of value type `V` with: what a write takes, or a list of those. `symbol` is `SKIP`, read so in a list an array method builds. */
// @implements COL-4, COND-13
type CondValue<V> = WriteValue<V> | null | undefined | symbol | readonly (WriteValue<V> | null | undefined)[];

/** One key tuple of a composite-key condition, checked column by column; `R` is the tuple given. */
// @implements COL-4, COND-13
type KeyRow<K, R = never> = { readonly [I in keyof K]: K[I] extends Column<infer V, any> ? WriteValue<V> | null | undefined | (I extends keyof R ? Widened<V, R[I]> : never) : never };

/** {@link Widened} of each of the columns `C`. */
// @implements COL-4, COND-13
type WidenedOf<C, X> = C extends Column<infer V, any> ? Widened<V, X> : never;

/**
 * A row of a composite key that does not fit: a tuple is checked column by column; an array of no known length (what
 * `map` builds) fits when it holds values of the columns, whichever its place.
 */
// @implements COL-4, COND-13
type MisfitRow<K, R> = R extends readonly unknown[]
  ? number extends R['length']
    ? R extends readonly ((KeyRow<K> extends readonly (infer V)[] ? V : never) | WidenedOf<K extends readonly (infer C)[] ? C : never, R[number]>)[] ? never : R
    : R extends KeyRow<K, R> ? never : R
  : R;

/** The rows `X` of a composite key as they are when every one fits; else what they are checked against. */
// @implements COL-4, COND-13
type CheckedRows<K, X> = X extends readonly (infer R)[]
  ? [MisfitRow<K, R>] extends [never] ? X : readonly KeyRow<K>[]
  : readonly KeyRow<K>[];

/** A value itself, or what a list (of lists) of them holds. */
// @implements COL-4, COND-13
type Leaf<X> = X extends readonly (infer Y)[] ? (Y extends readonly (infer Z)[] ? Z : Y) : X;

/** {@link CondValue}, and the wider value {@link Widened} takes, or a list of those. */
// @implements COL-4, COND-13
type ComparedWith<V, X> = CondValue<V> | Widened<V, Leaf<X>> | readonly (Widened<V, Leaf<X>> | null | undefined)[];

/**
 * One condition, its value checked against the column it names: a `[column, value]`, a composite key, or a `sql` tag of
 * one column with its value beside it. Anything else (a condition in text, a fragment, an `or()`) names no one column.
 * A value whose type is not known (`PkeyResult.values`, a row of `execute()`) is taken as it is.
 */
// @implements COL-4, COND-13
type CheckedCond<E> = E extends readonly [infer K, infer X]
  ? unknown extends Leaf<X>
    ? E
    : [K] extends [Column<infer V, any>]
      ? readonly [K, ComparedWith<V, X>]
      : [K] extends [readonly Column<any, any>[]]
        ? readonly [K, CheckedRows<K, X> | symbol]
        : [K] extends [SqlTypedFragment<infer V, any>]
          ? readonly [K, ComparedWith<V, X>]
          : E
  : E;

/** {@link CheckedCond} of each condition of a list. */
// @implements COL-4, COND-13
type CheckedConds<C> = { readonly [I in keyof C]: CheckedCond<C[I]> };

/** {@link CheckedConds} of each group of an `or()`. */
// @implements COL-4, COND-13
type CheckedGroups<G> = { readonly [I in keyof G]: CheckedConds<G[I]> };

/**
 * The conditions a method takes: a list `C`, each value checked against its column, or an object `O` the columns make.
 * The two are inferred apart: with one type for both, the list an array method builds would not be read as tuples.
 */
// A column named by a type parameter (`User[k]`) leaves the conditional checks unresolved; its value is taken here by the
// column's own parameter type, for conditions of one such column.
// @implements COL-4, COND-13
type KeyedValue<K extends Column<any, any>> = Parameters<K['eq']>[0] | null | undefined | symbol;
// @implements COL-4, COND-13
type KeyedList<K extends Column<any, any>> = readonly (readonly [K, KeyedValue<K> | readonly (Parameters<K['eq']>[0] | null | undefined)[]])[];
// @implements COL-4, COND-13
type KeyedRows<K extends Column<any, any>> = readonly (readonly (readonly [K, KeyedValue<K>])[])[];

/**
 * Lets `T` be read from a typed argument as well as from `this`: `Parameters<typeof User.find>` gives conditions typed for
 * any model, and `User.find` takes them back. Conditions written in place do not carry it, so `T` is the model called.
 * It checks nothing by itself, so the conditions are not checked twice.
 */
// @implements COL-4, COND-13
type ConditionsOfModel<T> = { readonly __conditionsOf?: T };
// @implements COL-4, COND-13
type CondsArg<C, O, K extends Column<any, any>, T> = (((C & CheckedConds<C>) | KeyedList<K>) & ConditionsOfModel<T>) | O | RootConds;

/**
 * Conditions typed for `DBModel` itself (`CondsOf<typeof DBModel>`), as code over any model passes them on. `DBModel` is
 * abstract, so their columns are of no model's instance: no column of a model is one of them, and conditions written in
 * place are still checked.
 */
// @implements COL-4, COND-13
type RootConds = CondsOf<typeof DBModel>;

/** The `[column, value]` conditions of a subquery on the model `S`, each value checked against its column. */
// @implements COL-4, COND-13
type SubqueryArg<S, Q, K extends Column<any, any>> = (Q & CheckedConds<Q> & Array<readonly [Column<any, S>, unknown]>) | KeyedList<K>;

/** {@link CVs} of each row of a list of rows. */
// @implements COL-4, COND-13
type CVRows<R> = { [I in keyof R]: R[I] extends readonly unknown[] ? RowCVs<R[I]> : never };

/** {@link CVs} of a row, each pair also in the wider forms a row written in a list of rows has. */
// @implements COL-4, COND-13
type RowCVs<P extends readonly unknown[]> = { [J in keyof P]: CVs<[P[J]]>[0] | RowPair<P[J]> };

/**
 * A value of a row may be read-only (written under `as const`), and one wider than the column's type is taken as
 * {@link Widened} says: the type of a literal is widened in the callback of `map`.
 */
// @implements COL-4, COND-13
type RowPair<P> = P extends readonly [infer C, infer X]
  ? C extends Column<infer V, any>
    ? readonly [C, ReadonlyValue<V> | Widened<V, X> | WriteValue<V> | null | undefined | symbol]
    : never
  : never;

/** `V` as `as const` writes it. */
// @implements COL-4, COND-13
type ReadonlyValue<V> = V extends readonly (infer E)[] ? readonly ReadonlyValue<E>[] : V extends object ? { readonly [K in keyof V]: ReadonlyValue<V[K]> } : V;

/** The hooks of a middleware that take part in a method, not in a statement. */
// @implements MW-1, GEN-9
const METHOD_HOOKS = ['find', 'findOne', 'findById', 'count', 'create', 'createMany', 'update', 'updateMany', 'delete', 'query'] as const;

// Transaction context of the current async execution
// @implements TX-10-2, TX-7
interface TransactionContext {
  connection: DBConnection;
  /** The connection the transaction was opened on, when it was given (`connection` is what func sees) */
  opened?: DBConnection;
  handler?: DBHandler;
  /** It was begun on a connection of the driver, with a middleware registered, and not on the pools of the SCP runtime. */
  readonly onDriver?: true;
}

// Has a transaction begun on a connection of the driver ({@link TransactionContext.onDriver})? Until then no statement looks for one
// @implements TX-15, MW-1
let driverTransactions = false;

// SCP-route connections returned by `acquireConnection()` → the SCP pool connection they stand for
// @implements TX-7-2
const scpAcquired = new WeakMap<DBConnection, AsyncConnection>();

// Connections `acquireConnection()` returned inside a request: each stands for the request's writer
// connection, and holds it — for a transaction given that connection — until `release()`; `kept`: which one it was
// @implements TX-7-2, REQ-2
interface ScopeAcquired {
  kept: unknown;
  hold: () => Promise<{ conn: AsyncConnection | DBConnection; release: (destroy: boolean) => Promise<void> | void }>;
}
// @implements TX-7-2, REQ-2
const scopeAcquired = new WeakMap<DBConnection, ScopeAcquired>();

// Which database a connection of `acquireConnection()` is one of
// @implements TX-7
const acquiredFrom = new WeakMap<DBConnection, ContextStore<TransactionContext>>();

// Writer context for withWriter() (read-only writer access)
// @implements RW-3
interface WriterContext {
  readonly: true;  // Marker to indicate write operations should fail
}

/** What DBModel uses of a context of the current async execution (an {@link AsyncSlot} or an `AsyncLocalStorage`). */
// @implements TX-10-2, RW-3
type ContextStore<T> = Pick<AsyncSlot<T>, 'getStore' | 'run'>;

// The transaction context (an AsyncSlot: the slots share one AsyncLocalStorage)
// @implements TX-9, TX-10-2
const transactionContext = new AsyncSlot<TransactionContext>();

// The writer context (for withWriter())
// @implements RW-3
const writerContext = new AsyncSlot<WriterContext>();

/**
 * Get current transaction connection (if in a transaction)
 */
// @implements TX-3
export function getTransactionConnection(): DBConnection | undefined {
  return transactionContext.getStore()?.connection;
}

// ============================================
// DBModel - Base Model Class
// ============================================

/** The casts of each driver, made once. */
// @implements COL-2
const readTypeCasts: Partial<Record<'postgres' | 'mysql' | 'sqlite', TypeCastFunctions>> = {};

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
 * @category Core
 */
// @implements MODEL-1, API-1
export abstract class DBModel {
  // ============================================
  // Static Table Configuration (Override in derived classes)
  // ============================================

  /** @internal Table name — use getTableName() for external access */
  protected static TABLE_NAME: string = '';

  /**
   * Returns the model class with type-safe column properties.
   * Use this instead of manual casting with `ColumnsOf`.
   */
  // @implements MODEL-1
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
  protected static FIND_FILTER: Conds | CondObject | null = null;

  /**
   * SQL query for query-based models (view models, aggregations, etc.)
   * When defined, the model uses this query as a CTE instead of TABLE_NAME.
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

  /** Database config @internal */
  protected static _dbConfig: DBConfig | null = null;

  /** Limit config for safety guards @internal */
  protected static _limitConfig: LimitConfig = {};

  /** How many times the configuration, or a limit of a model, was set. @internal */
  static _configured = 0;

  /** Configuration options for reader/writer separation @internal */
  protected static _configOptions: DBConfigOptions = {};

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
   * / single-DB / sqlite behavior unchanged). The routed reader/writer pools and the
   * ctx seam (middleware + tx-pinning) all come from here.
   *
   * The runtime belongs to the class that holds the config, and every model of that class shares it: a transaction
   * holds a connection of one runtime's pools, so a model with a runtime of its own would write outside it. @internal
   */
  // @implements CONF-1, CONF-8, RW-1
  protected static _getScpRuntime(): RuntimeContext | null {
    if (this._scpRuntime === false) return null;
    // A cached runtime is reusable only while its pools are still open — i.e. its generation still matches.
    // After a `closeAllPools()` bumped the generation, the cache points at a closed pool; fall through to
    // rebuild rather than hand back a runtime whose `acquire()` throws "pool after end" (#182).
    if (this._scpRuntime !== null && this._scpRuntimeGen === scpRuntimeGeneration()) return this._scpRuntime;
    const owner = this._scpRuntimeOwner();
    const config = this._dbConfig;
    const driver = config?.driver ?? (config ? 'postgres' : undefined);
    if (config === null || driver === 'sqlite' || driver === undefined) {
      owner._scpRuntime = false;
      return null;
    }
    try {
      const rt = buildContextFromConfig(
        // The fields of the config were checked when it was set (`DBHandler`); `toConnectionConfig` reads each of them.
        { ...config, driver: driver as 'postgres' | 'mysql' },
        {
          ...(this._configOptions.writerConfig !== undefined ? { writerConfig: this._configOptions.writerConfig as never } : {}),
          ...(this._configOptions.logger !== undefined ? { logger: this._configOptions.logger } : {}),
        },
      );
      owner._scpRuntime = rt;
      owner._scpRuntimeGen = scpRuntimeGeneration();
      return rt;
    } catch {
      // The pg/mysql peer dep is unavailable (or pool construction failed) — fall back to the v1 path.
      owner._scpRuntime = false;
      return null;
    }
  }

  /** The class that holds the config this class uses: `DBModel`, or the nearest base class with a config of its own. */
  // @implements MDB-1
  private static _scpRuntimeOwner(): typeof DBModel {
    return Object.prototype.hasOwnProperty.call(this, '_scpRuntime') ? this : (Object.getPrototypeOf(this) as typeof DBModel)._scpRuntimeOwner();
  }

  /**
   * Reset the cached SCP runtime (called on `setConfig`). This clears the CACHE only; it does not close
   * the displaced runtime's pools, because `setConfig` is synchronous and closing is not.
   *
   * It used to say the caller closed them. It did not — `setConfig` only called this — so every
   * reconfigure leaked a routed pool set with no handle left to reach it. The displaced runtime stays in
   * `dbmodel-runtime`'s own registry and is closed by `closeAllPools()`. @internal
   */
  // @implements CONF-1-1
  protected static _resetScpRuntime(): void {
    this._scpRuntime = null;
  }

  /**
   * Is the SCP execution path usable RIGHT NOW? An `execute` hook is given a statement as it is written, with `?`
   * ({@link _applyExecuteMiddleware}), and the pools of the SCP runtime take it rendered for the database: with a
   * middleware registered, the statements run on the pools of the driver, and a transaction that began there stays there
   * when its middlewares are taken off. Phase F-2 (#105). @internal
   */
  // @implements MW-1
  protected static _scpUsable(): boolean {
    return registeredHere().length === 0 && !(driverTransactions && this._getTransactionContext().getStore()?.onDriver);
  }

  /**
   * Initialize DBModel with database config.
   * Call this once at application startup. A later call replaces the config and every option: an option it does
   * not give has its default, not the value of the earlier call.
   */
  // @implements CONF-1, CONF-1-1, CONF-3, LIMIT-1
  static setConfig(
    config: DBConfig,
    options?: DBConfigOptions
  ): void {
    initDBHandler(config, {
      writerConfig: options?.writerConfig, 
      logger: options?.logger,
    });
    this._dbConfig = config;
    this._limitConfig = {
      findHardLimit: options?.findHardLimit,
      hasManyHardLimit: options?.hasManyHardLimit,
    };
    this._configOptions = { ...options };
    DBModel._configured++;
    // Phase F-2 (#105): drop the cached SCP runtime so the next op rebuilds it from the new config
    // (new reader/writer pools + routing). The v1 DBHandler above still owns its own pools (used by
    // the v1 fallback path + tx-context bridging); the SCP runtime owns the routed pools for the
    // SCP execution path. Rebuilt lazily on first use.
    this._resetScpRuntime();
  }

  /**
   * Get current limit configuration.
   */
  // @implements LIMIT-1
  static getLimitConfig(): LimitConfig {
    return { ...this._limitConfig };
  }

  /**
   * Update limit configuration.
   */
  // @implements LIMIT-1
  static setLimitConfig(config: LimitConfig): void {
    this._limitConfig = { ...this._limitConfig, ...config };
    DBModel._configured++;
  }

  /**
   * Get database config
   */
  // @implements CONF-1
  static getDBConfig(): DBConfig | null {
    return this._dbConfig;
  }

  /**
   * Get the database driver type.
   * Returns 'postgres', 'mysql', or 'sqlite'.
   */
  // @implements CONF-1
  static getDriverType(): 'postgres' | 'mysql' | 'sqlite' {
    return this.getHandler().getDriverType();
  }

  /**
   * The casts for the values this model's driver returns; the configured ones where no handler is
   * initialized. Read by the `typeCastFromDB` that `@model` generates. @internal
   */
  // @implements COL-2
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
   * How the current driver writes the casts and the lists of a condition on this model.
   * Returns undefined if DBHandler is not initialized (safe for tests).
   * @internal
   */
  // @implements SQL-2
  protected static _getSqlCastFormatter(joined = false): SqlCastFormatter | undefined {
    let driver: DriverType;
    try {
      driver = this.getDriverType();
    } catch {
      // DBHandler not initialized - return undefined (no casting)
      return undefined;
    }
    let formatters = DBModel._formatters.get(this);
    if (formatters === undefined) DBModel._formatters.set(this, (formatters = {}));
    const of = joined ? (`${driver} joined` as const) : driver;
    return (formatters[of] ??= listFormatter(driver, tableNameOf(this as unknown as ModelClassLike), this._columnTypes(), this.isQueryBased(), uncastColumns(this as unknown as ModelClassLike), joined));
  }

  /** The declared SQL type of each column. @internal */
  // @implements SQL-2, REL-1-1
  /** Whether `column` holds a list: an array column, a JSON column, or a passthrough column (of a type the declaration does not say). */
  // @implements SEC-1, COL-1
  private static _holdsList(): (column: string) => boolean {
    const types = this._columnTypes() ?? {};
    const uncast = uncastColumns(this as unknown as ModelClassLike);
    const lists = new Set([...uncast, ...Object.keys(types).filter((column) => typeHoldsList(types[column]))]);
    return (column) => lists.has(column);
  }

  /**
   * Each key and value of a row of a batch write is one value, but for a column that holds a list: PostgreSQL would spread a
   * list into the values of the other rows, so that rows it does not name are written. A key is checked as it is given, a
   * value as it is stored.
   */
  // @implements SEC-1, CRUD-6, CRUD-8
  private static _assertBatchValues(given: readonly Record<string, unknown>[], stored: readonly Record<string, unknown>[], keys: readonly string[]): void {
    const holds = this._holdsList();
    for (let i = 0; i < stored.length; i++) {
      for (const key of keys) if (key in given[i] && !holds(key)) assertOneValue(given[i][key], key);
      for (const column in stored[i]) if (typeof stored[i][column] === 'object' && !holds(column)) assertOneValue(stored[i][column], column);
    }
  }

  /**
   * The rows of a batch write as their values of passthrough columns are bound when a row is written alone: SQLite takes a
   * list as its JSON text, and a time that is none fails.
   */
  // @implements CRUD-6, CRUD-8, COL-3
  private static _passedThrough(records: Record<string, unknown>[], driver: DriverType): Record<string, unknown>[] {
    const uncast = [...uncastColumns(this as unknown as ModelClassLike)];
    if (uncast.length === 0) return records;
    return records.map((record) => {
      let out = record;
      for (const column of uncast) {
        const value = record[column];
        if (value instanceof Date) assertTime(value);
        else if (driver === 'sqlite' && Array.isArray(value)) out = { ...out, [column]: JSON.stringify(value) };
      }
      return out;
    });
  }

  /**
   * A row written alone on MySQL, an object or a list of a passthrough column as createMany writes it: its JSON, which the
   * server writes in its own form (`["a", "b"]`). mysql2 writes an object as `[object Object]` and a list as its elements.
   */
  // @implements CRUD-5, CRUD-6, COL-3
  private static _documentText(record: Record<string, unknown>): Record<string, unknown> {
    if (this.getDriverType() !== 'mysql') return record;
    let out = record;
    for (const column of uncastColumns(this as unknown as ModelClassLike)) {
      const value = record[column];
      // Encoded as a field of a record of a batch write, and read out of the JSON by the server, as there.
      if (isListOrObject(value)) out = { ...out, [column]: dbDynamic("JSON_EXTRACT(?, '$[0].v')", [encodeJsonParam('mysql', [{ v: value }])]) };
    }
    return out;
  }

  /**
   * The declared types of the columns. On MySQL, which compares a text and a number by other rules than two of one kind, a column of
   * `@column.passthrough()`, whose type the declaration does not say, is none of them.
   */
  private static _columnTypes(): ColumnTypes | undefined {
    const model = this as unknown as ModelClassLike;
    const types = deriveModelColumns(model)[tableNameOf(model)];
    const uncast = uncastColumns(model);
    return types === undefined || uncast.size === 0 || this._getConditionTypeCast()?.driverName !== 'mysql' ? types : Object.fromEntries(Object.entries(types).filter(([column]) => !uncast.has(column)));
  }

  /** The declared SQL type of each of `columns`, `undefined` for one the declaration does not type. @internal */
  // @implements REL-1-1
  static _typesOf(columns: readonly string[]): (string | undefined)[] {
    const types = this._columnTypes() ?? {};
    return columns.map((column) => types[column]);
  }

  /** {@link _getSqlCastFormatter} of each model, by driver, and for a statement that joins its table. @internal */
  private static readonly _formatters = new WeakMap<typeof DBModel, Partial<Record<DriverType | `${DriverType} joined`, SqlCastFormatter>>>();

  /**
   * A subquery's `[column, value]` conditions, each literal value bound the way the column's family
   * writes it (see {@link _getConditionTypeCast}); a correlation reference passes through, and a condition
   * whose value is `SKIP` is left out. A list is written by the types of the model of its column, which is not the one the
   * statement is on, or by its values where that one says no type.
   * @internal
   */
  // @implements COND-5, COND-6, COND-12, SQL-2, SEC-1
  protected static _subqueryConditions(
    conditions: ReadonlyArray<readonly [Column<any, any>, unknown]>
  ): SubqueryCondition[] {
    const typeCast = this._getConditionTypeCast();
    return conditions
      .filter(([, value]) => value !== SKIP)
      .map(([col, value]) => ({
        column: col,
        value: value instanceof DBToken ? comparedTime(col, value, typeCast) : serializeCondValue(col, value, typeCast),
        ...(isListOrObject(value) || value instanceof DBToken ? { columnTypes: (col.modelClass as typeof DBModel | undefined)?._columnTypes() ?? {}, uncast: col.modelClass && uncastColumns(col.modelClass as unknown as ModelClassLike) } : {}),
      }));
  }

  /** Conditions on this model, their values bound as its columns write them. @internal */
  // @implements COND-1, COND-12
  static _conditionRecord(conditions: Conds | CondObject, qualifier?: string): ConditionObject {
    return condsToRecord(conditions, this._getConditionTypeCast(), qualifier, this) as ConditionObject;
  }

  /**
   * The driver's type cast a condition value binds with — the one a create / update serializes with.
   * Returns undefined if DBHandler is not initialized, like {@link _getSqlCastFormatter}.
   * @internal
   */
  // @implements COND-12
  protected static _getConditionTypeCast(): DriverTypeCast | undefined {
    try {
      return getTypeCast(this.getDriverType());
    } catch {
      return undefined;
    }
  }

  /**
   * Get a DBHandler instance for this model: the transaction's handler inside a transaction, else the
   * default handler (whose reads `execute()` sends to the writer inside `withWriter()`).
   * @internal
   */
  // @implements RW-1, RW-3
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
   * Get transaction context storage.
   * Override in subclass to use independent transaction context.
   * @internal
   */
  // @implements MDB-1
  protected static _getTransactionContext(): ContextStore<TransactionContext> {
    return transactionContext;
  }

  /**
   * Get writer context storage.
   * Override in subclass to use independent writer context.
   * @internal
   */
  // @implements MDB-1, RW-3
  protected static _getWriterContext(): ContextStore<WriterContext> {
    return writerContext;
  }

  /**
   * Check if currently in a withWriter context.
   */
  // @implements RW-3
  static inWriterContext(): boolean {
    return this._getWriterContext().getStore() !== undefined;
  }

  // ============================================
  // Middleware System
  // ============================================

  /**
   * Register a middleware class to intercept DBModel methods.
   * 
   * Each request gets its own middleware instance via AsyncLocalStorage.
   * 
   * @param MiddlewareClass - Middleware class to register
   * @returns Function to unregister the middleware
   */
  // @implements MW-1
  static use(MiddlewareClass: MiddlewareClass): () => void {
    const registered = registeredHere();
    registered.push(MiddlewareClass);
    
    return () => {
      const index = registered.indexOf(MiddlewareClass);
      if (index !== -1) {
        registered.splice(index, 1);
      }
    };
  }

  /**
   * Same as {@link createMiddleware}.
   */
  // @implements MW-1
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
  // @implements MW-1
  static removeMiddleware(MiddlewareClass: MiddlewareClass): boolean {
    const registered = registeredHere();
    const index = registered.indexOf(MiddlewareClass);
    if (index !== -1) {
      registered.splice(index, 1);
      return true;
    }
    return false;
  }

  /**
   * Clear all middlewares (useful for testing)
   */
  // @implements MW-1
  static clearMiddlewares(): void {
    registeredHere().length = 0;
  }

  /**
   * Get registered middleware classes
   */
  // @implements MW-1
  static getMiddlewares(): readonly MiddlewareClass[] {
    return registeredHere();
  }

  /**
   * Apply middlewares to a core function (with model context)
   * @internal
   */
  // @implements MW-1, MW-2
  private static _applyMiddleware<Args extends unknown[], R>(
    methodName: 'find' | 'findOne' | 'findById' | 'count' | 'create' | 'createMany' | 'update' | 'updateMany' | 'delete' | 'query',
    core: (...args: Args) => Promise<R>,
    args: Args
  ): Promise<R> {
    const registered = registeredHere();
    // Fast path: no middlewares registered
    if (registered.length === 0) {
      return core(...args);
    }
    
    let next: (...a: Args) => Promise<R> = core;
    for (let i = registered.length - 1; i >= 0; i--) {
      const MWClass = registered[i];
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
  // @implements MW-1
  private static _applyExecuteMiddleware(
    core: (sql: string, params?: unknown[]) => Promise<ExecuteResult>,
    sql: string,
    params?: unknown[]
  ): Promise<ExecuteResult> {
    const registered = registeredHere();
    // Fast path: no middlewares registered
    if (registered.length === 0) {
      return core(sql, params);
    }
    
    let bits: ReturnType<typeof bitColumns>;
    let next: typeof core = async (s, p) => {
      const read = await core(s, p);
      bits = bitColumns(read.rows);
      return read;
    };
    for (let i = registered.length - 1; i >= 0; i--) {
      const MWClass = registered[i];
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
  // @implements QM-1
  private static _withClause(custom: SelectOptions['cte'], params: unknown[], withQuery = true): string {
    const ctes: string[] = [];
    if (custom) {
      ctes.push(`${custom.name} AS (${custom.sql})`);
      append(params, custom.params ?? []);
    }
    const query = withQuery && custom?.name !== this.getCTEAlias() ? this._resolveQuery() : null;
    if (query) {
      ctes.push(`${this.getCTEAlias()} AS (${query.sql})`);
      append(params, query.params);
    }
    return ctes.length > 0 ? `WITH ${ctes.join(', ')} ` : '';
  }

  /**
   * Build SELECT SQL from conditions and options
   * @param byKey - The read of `findById`: the order and the grouping the model declares are not its own
   * @internal
   */
  // @implements CRUD-1, MODEL-2, MODEL-3, COND-3, QM-1
  protected static _buildSelectSQL<T extends typeof DBModel>(
    this: T,
    conditions: ConditionObject,
    options: SelectOptions = {},
    byKey = false
  ): { sql: string; params: unknown[] } {
    // A `tableName` of the options is a text, of one table or of more: the columns stand alone beside it
    const formatter = this._getSqlCastFormatter(Boolean(options.join) && !options.tableName);
    const params: unknown[] = [];
    const tableName = options.tableName || (this.isQueryBased() ? this.getCTEAlias() : this.TABLE_NAME);
    const selectCols = options.select || this.SELECT_COLUMN;
    const arranged = this._arranged(options, () => this.getDriverType(), byKey);
    // The values are bound in the order of the text: WITH, then JOIN, then WHERE, then OFFSET
    let sql = this._withClause(options.cte, params);

    // Handle JOIN params (prepended to condition params)
    if (options.joinParams && options.joinParams.length > 0) {
      append(params, options.joinParams);
    }

    const whereClause = this._whereClause(conditions, params, formatter);

    sql += `SELECT ${selectCols} FROM ${tableName}`;
    
    // Add JOIN clause if provided
    if (options.join) {
      sql += ` ${options.join}`;
    }
    
    if (whereClause) {
      sql += ` WHERE ${whereClause}`;
    }

    if (arranged.group) {
      sql += ` GROUP BY ${arranged.group}`;
    }

    if (arranged.order) {
      sql += ` ORDER BY ${arranged.order}`;
    }

    // The pages of one size are one text, whose plan the database keeps
    if (options.limit !== undefined) {
      sql += ` LIMIT ${pageCountText('LIMIT', options.limit)}`;
    }

    if (options.offset !== undefined) {
      sql += ' OFFSET ?';
      params.push(boundCount('OFFSET', options.offset).bind);
    }

    // Row lock (` FOR UPDATE` / ` FOR SHARE`) — rendered by the ONE `lockTail` aggregation point the
    // SCP `compileSelect` also consumes, so the imperative and the compiled text cannot drift.
    sql += lockTail(options, () => this.getDriverType());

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
   */
  // @implements RAW-3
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
      append(params, options.joinParams);
    }

    const normalizedCond = normalizeConditions(conditions);
    const whereClause = normalizedCond.compile(params, this._getSqlCastFormatter());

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
      const orderStr = orderToString(options.order, () => this.getDriverType());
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
  // @implements CRUD-1
  private static async _select<T extends typeof DBModel>(
    this: T,
    conditions: ConditionObject,
    options: SelectOptions = {}
  ): Promise<InstanceType<T>[]> {
    // A `find` shape is only known PER REQUEST (`{where:{age:{gt:x}}}`), so it is built imperatively —
    // compile-free — by the v1 builder. It still reaches the DB through the SCP ctx seam: `query` →
    // `execute` → `_scpRawExecute`, so routing, middleware and an ambient transaction pin all apply.
    const { sql, params } = this._buildSelectSQL(conditions, options);
    await this._takeLock(options);
    return this.query(sql, params);
  }

  /** Before a read that asks for a lock, on SQLite: the statement that takes it, in a transaction. */
  // @implements CRUD-9
  private static async _takeLock(options: SelectOptions): Promise<void> {
    const from = options.tableName || (this.isQueryBased() ? this.getCTEAlias() : this.TABLE_NAME);
    const lock = lockStatement(options, () => this.getDriverType(), this, from, options.cte?.name);
    if (lock !== undefined && this.inTransaction()) await this.execute(lock);
  }

  /** How a relation of this model with a LIMIT per parent is read ({@link import('./scp/makesql/compile-relation').compileSingleKeyLimited}). @internal */
  // @implements REL-3, QM-1
  static _limitedRead(): { dialect: DriverType; tableName: string; select: string; ranked: string; cte?: { name: string; sql: string; params: unknown[] }; formatter?: SqlCastFormatter } {
    const [tableName, query] = [this.getTableName(), this._resolveQuery()];
    return { dialect: this.getDriverType(), tableName, select: this.SELECT_COLUMN, ranked: '*', cte: query === null ? undefined : { name: tableName, ...query }, formatter: this._getSqlCastFormatter() };
  }

  /** What this model selects in a statement that joins `table` with the keys it looks for. @internal */
  // @implements REL-1-1
  static _selectOf(table: string): string {
    return selectOf(table, this.SELECT_COLUMN);
  }

  /**
   * The model's default filter (`@model({ filter })` → FIND_FILTER) as a condition object, or `undefined`
   * when it declares none. The one conversion every read that applies the filter consumes: the select and
   * count builders, and the per-parent window of a `limit`ed relation. @internal
   */
  // @implements MODEL-3
  static _findFilterConditions(qualifier?: string): ConditionObject | undefined {
    if (!this.FIND_FILTER) return undefined;
    return this._conditionRecord(this.FIND_FILTER, qualifier);
  }

  /**
   * The conditions a statement on this model's rows runs with: its OWN conditions AND the model's
   * default filter as one group after them (`withDefaultFilter`). Every read and write that addresses
   * existing rows — find / findOne / count / findById / update / delete / updateMany / relation loads —
   * applies the filter through this and {@link _scopeFragment}. `qualifier` names the table's alias. @internal
   */
  // @implements MODEL-3
  static _scopedConditions(conditions: ConditionObject | undefined, qualifier?: string): ConditionObject {
    return withDefaultFilter(conditions, this._findFilterConditions(qualifier));
  }

  /**
   * The WHERE text (without `WHERE`) of a statement built from a condition object: the
   * {@link _scopedConditions} compiled once, its values appended to `params`. The ONE WHERE compile of the
   * select, count, update and delete builders. @internal
   */
  // @implements MODEL-3, COND-7
  protected static _whereClause(conditions: ConditionObject, params: unknown[], formatter?: SqlCastFormatter): string {
    return normalizeConditions(this._scopedConditions(conditions)).compile(params, formatter);
  }

  /**
   * The default filter as a WHERE fragment for a statement whose WHERE a dialect builder assembles as
   * text (findById, updateMany): `(<filter>)` and its values, ANDed AFTER the builder's own predicate.
   * `undefined` when the model declares none. @internal
   */
  // @implements MODEL-3, MODEL-3-1
  protected static _scopeFragment(qualifier?: string): { sql: string; params: unknown[] } | undefined {
    return defaultFilterFragment(this._findFilterConditions(qualifier), this._getSqlCastFormatter());
  }

  /** Does a middleware take part in `find`, `create`, …, or only in the statements they run? @internal */
  // @implements GEN-9
  static _changesMethods(): boolean {
    return registeredHere().some((m) => {
      const instance = m.getCurrentContext() as Partial<Record<string, unknown>>;
      return METHOD_HOOKS.some((name) => typeof instance[name] === 'function');
    });
  }

  /**
   * Where generated code runs the statements of this model: on the connections of its methods, through the middleware of
   * its `execute`. The statement of a write, `INSERT` for one, fails outside a transaction as the method does. @internal
   */
  // @implements GEN-8, TX-9
  static _statements(write?: string): AsyncExecutionContext {
    if (write !== undefined) this._checkWriteAllowed(write);
    const rt = this._getScpRuntime();
    if (rt !== null && this._scpUsable()) return rt.ctx;
    const owner = this._scpRuntimeOwner();
    let made = DBModel._executing.get(owner);
    if (made === undefined) {
      const connection: AsyncConnection = {
        // The generated code reads each column as its declared type; a record is made of what `find` has, and of the integers of SQLite.
        execute: async (sql, params, as) => {
          const { rows } = await owner._execute(sql, [...params], as?.keys, as?.record === undefined || owner.getDriverType() === 'sqlite');
          return as?.record === undefined ? rows : (rows.map((row) => as.record!.ofRow(row)) as typeof rows);
        },
        run: async (sql, params) => ({ changes: (await owner.execute(sql, [...params])).rowCount ?? 0, lastInsertRowid: 0 }),
      };
      const ctx: AsyncExecutionContext = {
        connectionFor: () => connection,
        middleware: new MiddlewareChain(),
        withConnection: () => ctx,
        inTransaction: () => owner.inTransaction(),
      };
      DBModel._executing.set(owner, (made = ctx));
    }
    return made;
  }

  private static readonly _executing = new WeakMap<object, AsyncExecutionContext>();

  /** What `@model` and the class say of its statements, for {@link import('./behaviors').modelStamp}: `said` reads each option, or leaves it out. @internal */
  // @implements GEN-8
  static _declaration(said: <T>(option: keyof typeof STATICS, read: () => T) => T | undefined): Record<string, unknown> {
    return {
      table: this.getTableName(),
      updateTable: this.UPDATE_TABLE_NAME,
      select: this.SELECT_COLUMN,
      order: said('order', () => this.DEFAULT_ORDER),
      filter: said('filter', () => this.FIND_FILTER),
      group: said('group', () => this.getGroupByClause()),
      query: said('query', () => this._resolveQuery()),
      connection: connectionOf(this as unknown as ModelClassLike),
    };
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
  // @implements LIMIT-1, REL-3
  static async _selectForRelation<T extends typeof DBModel>(
    this: T,
    conditionsOrSql: ConditionObject | string,
    optionsOrParams: SelectOptions | unknown[] = {},
    relationConfig?: {
      hardLimit?: number | null;
      propertyKey?: string;
      sourceModelName?: string;
      /** A column the statement (raw SQL) adds for itself: the instances do not have it. */
      without?: string;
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
    
    const query = this.query as (this: T, sql: string, params: unknown[], without?: string) => Promise<InstanceType<T>[]>;
    const results = await query.call(this, sql, params, relationConfig?.without) as InstanceType<T>[];
    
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
  // @implements CRUD-1, MODEL-3, QM-1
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
  // @implements TX-9, RW-3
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
  // @implements CRUD-4, CRUD-5, CRUD-7, SQL-2, TX-9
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
    const serialized = rawRecords.map(r => serializeRecord(this, r, typeCast));
    const passed = Array.isArray(values) ? this._passedThrough(serialized, driverType) : serialized;
    // MySQL writes its values in the statement, a document as its JSON.
    const records = passed.map(r => this._documentText(r));
    // A time that is none fails here as in the published version, which writes NULL where a middleware is registered.
    if (driverType === 'mysql' && !Array.isArray(values) && this._getScpRuntime() !== null && this._scpUsable() && !(options.conflict && !options.onConflict)) {
      for (const value of Object.values(records[0])) if (value instanceof Date) assertTime(value);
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
    if (Array.isArray(values)) this._assertBatchValues(rawRecords, records, [...getPrimaryKey(this).columns, ...(onConflictCols ?? [])]);

    const conflict = {
      ...(onConflictCols !== undefined ? { onConflict: onConflictCols } : {}),
      ...(options.onConflictIgnore !== undefined ? { onConflictIgnore: options.onConflictIgnore } : {}),
      ...(onConflictUpdateCols !== undefined ? { onConflictUpdate: onConflictUpdateCols } : {}),
    };
    const written = { tableName, records, rawRecords, sqlCastMap, ...conflict, ...(options.returning !== undefined ? { returning: options.returning } : {}) };
    // The records of a list are one parameter, or one per column; a record is a statement of its values.
    const statements = compileInsertMany(driverType, { ...written, one: !Array.isArray(values), ...(options.returning || Array.isArray(values) ? { columnTypes: this._columnTypes() } : {}), ...(options.returning ? { pk: getPrimaryKey(this), uncast: uncastColumns(this as unknown as ModelClassLike) } : {}) });
    if (statements[0].keys !== undefined && options.conflict) throw new Error('MySQL cannot return the keys of a create with a conflict clause of its own: use onConflict');

    const allResults: InstanceType<T>[] = [];
    for (const { sql: insert, params, keys, records: written } of statements) {
      let sql = insert;
      if (!options.onConflict && options.conflict) {
        // The caller's own conflict clause, before RETURNING. SQLite reads one after `FROM x` as the ON of a join.
        sql = sql.replace(/ RETURNING.*$/, '');
        sql += `${driverType === 'sqlite' && Array.isArray(values) ? ' WHERE true' : ''} ${options.conflict}`;
        if (options.returning) {
          sql += ` RETURNING ${options.returning}`;
        }
      }
      const result = await this._execute(sql, params as unknown[], keys?.plan ?? undefined);
      if (keys !== undefined) result.rows = writtenRows(keys, written, result.rows);
      const instances = this._createInstances<T>(result.rows as Record<string, unknown>[]);
      append(allResults, instances);
    }

    return allResults;
  }

  /**
   * Build UPDATE SQL and execute with query middleware
   * @internal
   */
  // @implements MODEL-3, CRUD-4, TX-9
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
    const serializedValues = this._documentText(serializeRecord(this, values, typeCast));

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

    const { rows } = await this._writeWhere('UPDATE', `UPDATE ${tableName} SET ${setClauses.join(', ')}`, params, conditions, options.returning, () => {
      // A key that is written as the condition has it stays.
      const kept = (c: string): boolean => String((conditions[c] as { value?: unknown } | undefined)?.value ?? conditions[c]) === String(serializedValues[c]);
      return whereKeys(tableName, options.returning!, Object.keys(serializedValues).filter((c) => !(c in conditions && kept(c))));
    });
    return this._createInstances<T>(rows);
  }

  /** Run an UPDATE / a DELETE with its WHERE, returning the columns `returning` of its rows: on MySQL, by `keys`. @internal */
  // @implements CRUD-3, CRUD-4-1, MODEL-3
  private static _writeWhere(what: string, head: string, params: unknown[], conditions: ConditionObject, returning: readonly string[] | undefined, keys: () => KeysOf): Promise<ExecuteResult> {
    const bound: unknown[] = [];
    const formatter = this._getSqlCastFormatter();
    const where = this._whereClause(conditions, bound, formatter);
    // The statement must carry conditions of its OWN: the default filter alone never selects the rows.
    if ((this.FIND_FILTER ? normalizeConditions(conditions).compile([], formatter) : where) === '') {
      throw new Error(`${what} requires conditions`);
    }
    const plan = returning === undefined || this.getDriverType() !== 'mysql' ? undefined : withWhere(keys(), { sql: where, params: bound }).plan!;
    const sql = `${head} WHERE ${where}${returning === undefined || plan !== undefined ? '' : ` RETURNING ${returning.join(', ')}`}`;
    return this._execute(sql, [...params, ...bound], plan);
  }

  /**
   * Build DELETE SQL and execute with query middleware
   * @internal
   */
  // @implements MODEL-3, CRUD-4, TX-9
  private static async _delete<T extends typeof DBModel>(
    this: T,
    conditions: ConditionObject,
    options: InternalDeleteOptions = {}
  ): Promise<InstanceType<T>[]> {
    // Write operations require a transaction
    this._checkWriteAllowed('DELETE');

    const tableName = options.tableName || this.getUpdateTableName();
    const { rows } = await this._writeWhere('DELETE', `DELETE FROM ${tableName}`, [], conditions, options.returning, () => whereKeys(tableName, options.returning!));
    return this._createInstances<T>(rows);
  }

  /**
   * Create model instance from raw row data
   * @internal
   */
  // @implements CRUD-1, COL-2
  protected static _createInstance<T extends typeof DBModel>(
    this: T,
    row: Record<string, unknown>,
    without?: string,
    bits = true
  ): InstanceType<T> {
    const instance = new (this as unknown as new () => InstanceType<T>)();
    if (without === undefined) Object.assign(instance, row);
    else for (const name in row) if (name !== without) (instance as Record<string, unknown>)[name] = row[name];
    if (bits) readBits(row, instance as Record<string, unknown>, (column) => bitsAs(getColumnMeta(this)?.get(column)));
    instance.typeCastFromDB();
    return instance;
  }

  /** The instances of the rows of one result ({@link _createInstance}). */
  // @implements CRUD-1, COL-2, COL-8
  private static _createInstances<T extends typeof DBModel>(this: T, rows: Record<string, unknown>[], without?: string): InstanceType<T>[] {
    const bits = bitColumns(rows) !== undefined;
    return rows.map((row) => this._createInstance<T>(row, without, bits));
  }

  /**
   * The instance of a row of keys a write returns. An integer past a BIGINT, and bytes under a declaration of a
   * text or a decimal, are given as the driver gives them, as 2.3.12 does: the checks of the cast are of the rows a read gives.
   */
  // @implements CRUD-4, CRUD-4-1
  private static _writtenKeyInstance<T extends typeof DBModel>(this: T, row: Record<string, unknown>): InstanceType<T> {
    const past = Object.entries(row).filter(([name, v]) => (typeof v === 'bigint' ? BigInt.asIntN(64, v) !== v : v instanceof Uint8Array && /^(?:TEXT|NUMERIC)$/.test(this._typesOf([name])[0] ?? '')));
    if (past.length === 0) return this._createInstance<T>(row);
    return Object.assign(this._createInstance<T>(Object.fromEntries(Object.entries(row).filter(([name]) => !past.some(([p]) => p === name)))), Object.fromEntries(past));
  }

  /**
   * Route a raw `(sql, params)` through the SCP ctx seam (the escape-hatch / Fragment path) via
   * `rawExecuteAsync`: a statement that returns rows runs the READ seam, any other the WRITE seam, and
   * only a certainly read-only statement (`isReadOnlyStatement`) is routed to the reader — `INSERT …
   * RETURNING` goes to the writer. The seam applies the connection routing;
   * inside a SCP `transaction(fn)` the ALS pin resolves the tx connection so the statement joins the
   * transaction. Outside one, a statement {@link isResendableStatement} allows is sent once more after a
   * connection error. `keys`: {@link import('./scp/exec-context').StatementIntent.keys}. Phase F-2 (#105). @internal
   */
  // @implements RAW-2, TX-8, CRUD-4-1
  protected static _scpRawExecute(sql: string, params: unknown[], rt: RuntimeContext, keys?: MysqlKeys): Promise<RawResult> {
    const ctx = rt.ctx as unknown as AsyncExecutionContext;
    // v1-built SQL uses `?` placeholders; the SCP seam passes SQL verbatim, so renumber `?`→`$N` for
    // postgres (mysql keeps `?`) — the conversion v1's DBHandler did on the imperative path.
    return rawExecuteAsync(ctx, renderRawSql(sql, rt.dialect), params, { resend: isResendableStatement, keys });
  }

  /**
   * `DBConnection.query` for an SCP connection: the SQL runs through {@link _scpRawExecute} inside a pin of
   * `conn` (the transaction's guarded pin, or an acquired connection), so it reaches that connection and
   * never a pooled one. @internal
   */
  // @implements TX-7, TX-7-2
  protected static _scpPinnedQuery(pin: PinnedTx, rt: RuntimeContext): DBConnection['query'] {
    return (sql, params, keys) => runWithPinnedAsyncConnection(rt.ctx, pin, async () => {
      const { rows, rowCount } = await this._scpRawExecute(sql, params ?? [], rt, keys);
      return { rows, rowCount: rowCount ?? rows.length };
    });
  }

  /**
   * Build PkeyResult from rows containing primary key values
   * @internal
   */
  // @implements CRUD-2, CRUD-3
  protected static _buildPkeyResult(written: readonly DBModel[], pkeyColumns: Column[]): PkeyResult {
    const names = columnsToNames(pkeyColumns);
    return { key: pkeyColumns, values: written.map((row) => names.map((name) => (row as unknown as Record<string, unknown>)[name])) };
  }

  // ============================================
  // Static Convenience Values
  // ============================================

  /** Same as {@link dbTrue}. */
  static readonly true = new DBBoolValue(true);

  /** Same as {@link dbFalse}. */
  static readonly false = new DBBoolValue(false);

  /** Same as {@link dbNull}. */
  static readonly null = new DBNullValue();

  /** Same as {@link dbNotNull}. */
  static readonly notNull = new DBNotNullValue();

  /** Same as {@link dbNow}. */
  static readonly now = dbNow();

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
   */
  // @implements COND-5
  static inSubquery<T extends typeof DBModel, S, Q extends ReadonlyArray<readonly [Column<any, any>, unknown]>, K extends Column<any, S> = never>(
    this: T,
    keyPairs: KeyPair | CompositeKeyPairs,
    conditions: SubqueryArg<S, Q, K> = [] as unknown as SubqueryArg<S, Q, K>
  ): readonly [string, DBSubquery] {
    // Parse key pairs (same logic as relation decorators)
    const pairs = Array.isArray(keyPairs[0]) ? keyPairs as CompositeKeyPairs : [keyPairs as KeyPair];
    const parentColumns = pairs.map(pair => pair[0]);
    const selectColumns = pairs.map(pair => pair[1]);
    
    // Get target table name from selectColumns (they all have same tableName)
    const targetTableName = selectColumns[0]?.tableName ?? '';
    // Column already has tableName, pass directly
    const subqueryConditions = this._subqueryConditions(conditions as ReadonlyArray<readonly [Column<any, any>, unknown]>);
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
   */
  // @implements COND-5
  static notInSubquery<T extends typeof DBModel, S, Q extends ReadonlyArray<readonly [Column<any, any>, unknown]>, K extends Column<any, S> = never>(
    this: T,
    keyPairs: KeyPair | CompositeKeyPairs,
    conditions: SubqueryArg<S, Q, K> = [] as unknown as SubqueryArg<S, Q, K>
  ): readonly [string, DBSubquery] {
    // Parse key pairs (same logic as relation decorators)
    const pairs = Array.isArray(keyPairs[0]) ? keyPairs as CompositeKeyPairs : [keyPairs as KeyPair];
    const parentColumns = pairs.map(pair => pair[0]);
    const selectColumns = pairs.map(pair => pair[1]);
    
    // Get target table name from selectColumns (they all have same tableName)
    const targetTableName = selectColumns[0]?.tableName ?? '';
    // Column already has tableName, pass directly
    const subqueryConditions = this._subqueryConditions(conditions as ReadonlyArray<readonly [Column<any, any>, unknown]>);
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
   */
  // @implements COND-5
  static exists<S, Q extends ReadonlyArray<readonly [Column<any, any>, unknown]>, K extends Column<any, S> = never>(
    conditions: SubqueryArg<S, Q, K>
  ): readonly [string, DBExists] {
    // Get target table name from conditions (they all have same tableName)
    const targetTableName = (conditions[0]?.[0] as Column<any, any> | undefined)?.tableName ?? '';
    // Column already has tableName, pass directly
    const subqueryConditions = this._subqueryConditions(conditions as ReadonlyArray<readonly [Column<any, any>, unknown]>);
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
   */
  // @implements COND-5
  static notExists<S, Q extends ReadonlyArray<readonly [Column<any, any>, unknown]>, K extends Column<any, S> = never>(
    conditions: SubqueryArg<S, Q, K>
  ): readonly [string, DBExists] {
    // Get target table name from conditions (they all have same tableName)
    const targetTableName = (conditions[0]?.[0] as Column<any, any> | undefined)?.tableName ?? '';
    // Column already has tableName, pass directly
    const subqueryConditions = this._subqueryConditions(conditions as ReadonlyArray<readonly [Column<any, any>, unknown]>);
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
  // @implements COL-5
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
  // @implements MODEL-2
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

  /** The GROUP BY and the ORDER BY of a read of the model: what the read gives, else what the model has, but of `findById` (`byKey`). The generated code has them of here too. @internal */
  // @implements MODEL-2, GEN-2
  static _arranged(given: { readonly group?: string; readonly order?: OrderSpec | string | null }, dialect: () => DriverType, byKey = false): { readonly group?: string; readonly order?: string } {
    return { group: given.group || (byKey ? undefined : this.getGroupByClause()) || undefined, order: orderToString(given.order || (byKey ? null : this.DEFAULT_ORDER), dialect) || undefined };
  }

  // ============================================
  // Static Table Name Accessors
  // ============================================

  /**
   * Get table name for SELECT queries.
   * For query-based models, returns the CTE alias (TABLE_NAME).
   */
  // @implements MODEL-1
  static getTableName(): string {
    return this.TABLE_NAME;
  }

  /**
   * Get the CTE alias for query-based models.
   * @internal
   */
  // @implements QM-1
  static getCTEAlias(): string {
    return this.TABLE_NAME || 'derived';
  }

  /**
   * Resolve QUERY to a SQL string and params.
   * Handles both string and SqlFragment QUERY types.
   * @internal
   */
  // @implements QM-1
  static _resolveQuery(): { sql: string; params: unknown[] } | null {
    if (this.QUERY === null) return null;
    if (typeof this.QUERY === 'string') {
      return { sql: this.QUERY, params: this._queryParams ? [...this._queryParams] : [] };
    }
    // SqlFragment: params come from the fragment, plus any _queryParams
    const fragmentParams = [...this.QUERY.params];
    if (this._queryParams) {
      append(fragmentParams, this._queryParams);
    }
    return { sql: this.QUERY.sql, params: fragmentParams };
  }

  /**
   * Check if this model is query-based (uses QUERY instead of TABLE_NAME)
   */
  // @implements QM-1
  static isQueryBased(): boolean {
    return this.QUERY !== null;
  }

  /**
   * Create a new model class bound to specific query parameters.
   * Used for parameterized query-based models.
   * Accepts either `{ sql, params }` object or a `SqlFragment` from `sql` tagged template.
   *
   * Name the model (`@model('...')`) differently from every table the query reads: the query becomes a
   * common table expression of that name, and SQLite rejects a name that reads itself as a circular reference.
   *
   * @param queryConfig - Query configuration with sql and params, or SqlFragment
   * @returns A new model class with bound parameters
   */
  // @implements QM-1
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
  // @implements MODEL-2, QM-1
  static getUpdateTableName(): string {
    if (this.QUERY) {
      throw new Error('Query-based models cannot be updated or deleted directly');
    }
    return this.UPDATE_TABLE_NAME ?? this.TABLE_NAME;
  }

  // ============================================
  // Instance Properties (set by query results)
  // ============================================

  /** Instance reference to the static class @internal */
  protected _modelClass: typeof DBModel;

  /** Per-instance cache for loaded relations (lazy-initialized) @internal */
  _relationCache: Map<string, unknown> | null = null;

  /** Reference to the relation context (for batch loading) */
  private _relationContext: LazyRelationContext | null = null;

  /** Deferred context info: [sourceClass, records] set by _select, resolved on first relation access @internal */
  _deferredContext: [typeof DBModel, DBModel[]] | null = null;

  // @implements MODEL-1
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
  // @implements REL-1
  _setRelationContext(context: LazyRelationContext): void {
    this._relationContext = context;
    this._deferredContext = null;
  }

  /**
   * Get the relation context (or create one for single record).
   * @internal
   */
  // @implements REL-1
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
  // @implements REL-7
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
  // @implements REL-1, REL-2, REL-3, LIMIT-1
  async _loadRelation(
    relationType: RelationType,
    target: Column,
    config: {
      sourceKeys: string[];
      targetKeys: string[];
      order: OrderSpec | null;
      where?: Conds | CondObject;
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
        ? TargetClass._conditionRecord(config.where)
        : undefined,
      order: orderToString(config.order, () => TargetClass.getDriverType()),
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
  // @implements REL-2
  static _registerModel(name: string, modelClass: typeof DBModel): void {
    DBModel._modelRegistry.set(name, modelClass);
  }

  /**
   * Get a model class by name from the registry.
   * @internal
   */
  // @implements REL-2
  static _getModelByName(name: string): typeof DBModel | undefined {
    return DBModel._modelRegistry.get(name);
  }

  /** A model of the class `base`, which `createDBBase()` made. @internal */
  // @implements GEN-6
  static _modelIn(base: typeof DBModel): typeof DBModel | undefined {
    return [...DBModel._modelRegistry.values()].find((m) => m.prototype instanceof base);
  }

  /**
   * The name a model class is declared by. `User.name` is not it where the model has a column `name`; a class
   * `withQuery()` made has its model's.
   * @internal
   */
  // @implements GEN-8, LIMIT-1
  static _nameOfModel(modelClass: typeof DBModel): string {
    return (modelClass as { _modelName?: string })._modelName ?? modelClass.name;
  }

  // ============================================
  // Instance Methods - Type Casting
  // ============================================

  /**
   * Called after loading from DB to convert types
   * Override in derived class to implement type conversions
   * @internal
   */
  // @implements COL-2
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
  // @implements COL-5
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
  // @implements COL-5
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
  // @implements COL-5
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
  // @implements COL-5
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
  // @implements MODEL-4
  clone<T extends DBModel>(this: T): T {
    const copy = Object.create(Object.getPrototypeOf(this));
    return Object.assign(copy, this);
  }

  /**
   * Copy properties from another object
   */
  // @implements MODEL-4
  assign(source: Partial<this>): this {
    return Object.assign(this, source);
  }

  // ============================================
  // Instance Methods - Serialization
  // ============================================

  /**
   * Convert to plain object
   */
  // @implements MODEL-4
  toObject(): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    const columns = getColumnMeta(this.constructor);
    for (const key of Object.keys(this)) {
      if (!key.startsWith('_') || columns?.has(key)) {
        result[key] = (this as Record<string, unknown>)[key];
      }
    }
    return result;
  }

  /**
   * Convert to JSON-serializable object
   */
  // @implements MODEL-4
  toJSON(): Record<string, unknown> {
    return this.toObject();
  }

  // ============================================
  // Static Utility Methods
  // ============================================

  /**
   * Create an instance from a plain object
   */
  // @implements MODEL-4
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
  // @implements MODEL-4
  static fromObjects<T extends DBModel>(
    this: new () => T,
    objs: Record<string, unknown>[]
  ): T[] {
    return objs.map((obj) => (this as any).fromObject(obj));
  }

  /**
   * Get column values from an array of model instances
   */
  // @implements MODEL-4
  static columnList<T extends DBModel>(
    records: T[],
    columnName: string
  ): unknown[] {
    return records.map((r) => (r as Record<string, unknown>)[columnName]);
  }

  /**
   * Create a hash map by property value
   */
  // @implements MODEL-4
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
  // @implements MODEL-4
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
  // @implements MODEL-4
  static idList<T extends DBModel>(records: T[], column?: string): unknown[] {
    const col = column || columnsToNames(this._getPkeyColumnsWithDefault())[0];
    return this.columnList(records, col);
  }

  /**
   * Generate LIKE pattern string
   *
   * On SQLite the condition must name the escape character: [sql`${User.name} LIKE ? ESCAPE '\\'`, pattern]
   */
  // @implements COND-4
  static makeLikeString(src: string, front: boolean = true, back: boolean = true): string {
    return makeLikeString(src, front, back);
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
   */
  // @implements COND-3
  static or<T extends typeof DBModel, G extends readonly (CondsOf<T> | CondObject)[], K extends Column<any, InstanceType<T>> = never>(
    this: T,
    ...condGroups: (((G & CheckedGroups<G>) | KeyedList<K>[]) & ConditionsOfModel<T>) | CondsOf<typeof DBModel>[]
  ): OrCondOf<T> {
    return createOrCond<T>(condGroups as readonly (CondsOf<T> | CondObject)[]);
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
   */
  // @implements CRUD-1, LIMIT-1, MW-1
  static find<
    T extends typeof DBModel,
    C extends CondsOf<T> = CondsOf<T>,
    O extends CondsByColumn = never,
    K extends Column<any, InstanceType<T>> = never
  >(
    this: T,
    conditions: CondsArg<C, O, K, T>,
    options?: SelectOptions
  ): Promise<InstanceType<T>[]> {
    const core = async (conds: Conds | CondObject, opts?: SelectOptions): Promise<InstanceType<T>[]> => {
      const conditionRecord = this._conditionRecord(conds);
      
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
          DBModel._nameOfModel(this)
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
   */
  // @implements CRUD-1, MW-1
  static findOne<
    T extends typeof DBModel,
    C extends CondsOf<T> = CondsOf<T>,
    O extends CondsByColumn = never,
    K extends Column<any, InstanceType<T>> = never
  >(
    this: T,
    conditions: CondsArg<C, O, K, T>,
    options?: SelectOptions
  ): Promise<InstanceType<T> | null> {
    const core = async (conds: Conds | CondObject, opts?: SelectOptions): Promise<InstanceType<T> | null> => {
      const conditionRecord = this._conditionRecord(conds);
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
   * @param options - The options of `find`. The order, the grouping and the `findHardLimit` of the model are not added
   * @returns Array of model instances (empty array if no matches)
   */
  // @implements CRUD-1, CRUD-7, SQL-2, MW-1
  static findById<T extends typeof DBModel>(
    this: T,
    pkeyResult: Pick<PkeyResult, 'values'>,
    options?: SelectOptions
  ): Promise<InstanceType<T>[]> {
    const core = async (
      input: Pick<PkeyResult, 'values'>,
      opts?: SelectOptions
    ): Promise<InstanceType<T>[]> => {
      let { values } = input;

      if (!values || values.length === 0) {
        return [];
      }

      const pkey = this._getPkeyColumnsWithDefault();
      if (values.some(holdsSkip)) throw skipAsValue(`a key of findById(), columns (${columnsToNames(pkey).join(', ')})`);
      const holds = this._holdsList();
      const names = columnsToNames(pkey);
      for (const row of values) (row as readonly unknown[]).forEach((key, i) => {
        // A `dbRaw()` and the like is written as SQL.
        assertValue(key, names[i] ?? names[0]);
        if (!holds(names[i] ?? names[0])) assertOneValue(key, names[i] ?? names[0]);
      });
      if (this.getDriverType() === 'postgres' && values.some((row) => row.some((key) => key instanceof Uint8Array))) {
        const columns = pkey.map((_, i) => besideBytes(values.map((row) => row[i])));
        values = values.map((_, row) => columns.map((keys) => keys[row]));
      }
      // In a join the keys name their table: the other one may have columns of the same names.
      // A `tableName` of the options is a text, of one table or of more: it is not taken apart, and the keys stand alone
      const table = opts?.join && !opts.tableName ? tableOf(this.isQueryBased() ? this.getCTEAlias() : this.getTableName()).ref : undefined;
      const keys = this._conditionRecord([pkey.length === 1 ? [pkey[0], values.map((v) => v[0])] : [pkey, values]], pkey.length === 1 ? table : undefined);
      const { sql, params } = this._buildSelectSQL(keys, opts, true);
      if (opts !== undefined) await this._takeLock(opts);

      const result = await this.execute(sql, params);
      return this._readTogether(this._createInstances<T>(result.rows as Record<string, unknown>[]));
    };
    return this._applyMiddleware('findById', core, [pkeyResult, options]);
  }

  /**
   * Count records using type-safe condition tuples.
   *
   * @param conditions - Array of condition tuples
   * @returns Count
   */
  // @implements CRUD-1, MW-1
  static count<
    T extends typeof DBModel,
    C extends CondsOf<T> = CondsOf<T>,
    O extends CondsByColumn = never,
    K extends Column<any, InstanceType<T>> = never
  >(
    this: T,
    conditions: CondsArg<C, O, K, T>
  ): Promise<number> {
    const core = async (conds: Conds | CondObject): Promise<number> => {
      const conditionRecord = this._conditionRecord(conds);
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
   */
  // @implements CRUD-2, CRUD-5, MW-1
  static create<
    T extends typeof DBModel,
    P extends readonly (readonly [Column<any, any>, any])[]
  >(
    this: T,
    pairs: P & CVs<P>,
    options: InsertOptions<InstanceType<T>> & { returning: true }
  ): Promise<PkeyResult>;
  static create<
    T extends typeof DBModel,
    P extends readonly (readonly [Column<any, any>, any])[]
  >(
    this: T,
    pairs: P & CVs<P>,
    options?: InsertOptions<InstanceType<T>>
  ): Promise<PkeyResult | null>;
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
      
      return this._buildPkeyResult(instances, pkeyColumns);
    };
    return this._applyMiddleware('create', core, [pairs, options]);
  }

  /**
   * Create multiple records using type-safe column-value tuples.
   *
   * The rows are not split into batches: split a very large list yourself.
   *
   * @param pairsArray - Array of tuple arrays
   * @param options - Insert options (returning: true to get PkeyResult)
   * @returns null by default, or PkeyResult if returning: true
   */
  // @implements CRUD-2, CRUD-8, MW-1
  static createMany<T extends typeof DBModel, R extends readonly (readonly (readonly [Column<any, any>, any])[])[], K extends Column<any, any> = never>(
    this: T,
    pairsArray: (R & CVRows<R>) | KeyedRows<K>,
    options: InsertOptions<InstanceType<T>> & { returning: true }
  ): Promise<PkeyResult>;
  static createMany<T extends typeof DBModel, R extends readonly (readonly (readonly [Column<any, any>, any])[])[], K extends Column<any, any> = never>(
    this: T,
    pairsArray: (R & CVRows<R>) | KeyedRows<K>,
    options?: InsertOptions<InstanceType<T>>
  ): Promise<PkeyResult | null>;
  static createMany<T extends typeof DBModel, R extends readonly (readonly (readonly [Column<any, any>, any])[])[], K extends Column<any, any> = never>(
    this: T,
    pairsArray: (R & CVRows<R>) | KeyedRows<K>,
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
      
      return this._buildPkeyResult(instances, pkeyColumns);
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
   */
  // @implements CRUD-2, CRUD-3, MW-1
  static update<
    T extends typeof DBModel,
    V extends readonly (readonly [Column<any, any>, any])[],
    C extends CondsOf<T> = CondsOf<T>,
    O extends CondsByColumn = never,
    K extends Column<any, InstanceType<T>> = never
  >(
    this: T,
    conditions: CondsArg<C, O, K, T>,
    values: V & CVs<V>,
    options: UpdateOptions & { returning: true }
  ): Promise<PkeyResult>;
  static update<
    T extends typeof DBModel,
    V extends readonly (readonly [Column<any, any>, any])[],
    C extends CondsOf<T> = CondsOf<T>,
    O extends CondsByColumn = never,
    K extends Column<any, InstanceType<T>> = never
  >(
    this: T,
    conditions: CondsArg<C, O, K, T>,
    values: V & CVs<V>,
    options?: UpdateOptions
  ): Promise<PkeyResult | null>;
  static update<
    T extends typeof DBModel,
    V extends readonly (readonly [Column<any, any>, any])[],
    C extends CondsOf<T> = CondsOf<T>,
    O extends CondsByColumn = never,
    K extends Column<any, InstanceType<T>> = never
  >(
    this: T,
    conditions: CondsArg<C, O, K, T>,
    values: V & CVs<V>,
    options?: UpdateOptions
  ): Promise<PkeyResult | null> {
    const core = async (
      conds: Conds | CondObject,
      vals: readonly (readonly [Column<any, any>, any])[],
      opts?: UpdateOptions
    ): Promise<PkeyResult | null> => {
      const conditionRecord = this._conditionRecord(conds);
      const valueRecord = pairsToRecord(vals);
      
      if (!opts?.returning) {
        // No RETURNING - just update
        await this._update(conditionRecord, valueRecord, {});
        return null;
      }
      
      const pkeyColumns = this._getPkeyColumnsWithDefault();
      const instances = await this._update(conditionRecord, valueRecord, { returning: columnsToNames(pkeyColumns) });
      return this._buildPkeyResult(instances, pkeyColumns);
    };
    return this._applyMiddleware('update', core, [conditions, values, options]);
  }

  /**
   * Delete records matching conditions
   * @param conditions - Filter conditions
   * @param options - Delete options (returning: true to get PkeyResult)
   * @returns null by default, or PkeyResult if returning: true
   */
  // @implements CRUD-2, CRUD-3, MW-1
  static delete<
    T extends typeof DBModel,
    C extends CondsOf<T> = CondsOf<T>,
    O extends CondsByColumn = never,
    K extends Column<any, InstanceType<T>> = never
  >(
    this: T,
    conditions: CondsArg<C, O, K, T>,
    options: DeleteOptions & { returning: true }
  ): Promise<PkeyResult>;
  static delete<
    T extends typeof DBModel,
    C extends CondsOf<T> = CondsOf<T>,
    O extends CondsByColumn = never,
    K extends Column<any, InstanceType<T>> = never
  >(
    this: T,
    conditions: CondsArg<C, O, K, T>,
    options?: DeleteOptions
  ): Promise<PkeyResult | null>;
  static delete<
    T extends typeof DBModel,
    C extends CondsOf<T> = CondsOf<T>,
    O extends CondsByColumn = never,
    K extends Column<any, InstanceType<T>> = never
  >(
    this: T,
    conditions: CondsArg<C, O, K, T>,
    options?: DeleteOptions
  ): Promise<PkeyResult | null> {
    const core = async (conds: Conds | CondObject, opts?: DeleteOptions): Promise<PkeyResult | null> => {
      const conditionRecord = this._conditionRecord(conds);
      
      if (!opts?.returning) {
        // No RETURNING - just delete
        await this._delete(conditionRecord, {});
        return null;
      }
      
      const pkeyColumns = this._getPkeyColumnsWithDefault();
      const instances = await this._delete(conditionRecord, { returning: columnsToNames(pkeyColumns) });
      return this._buildPkeyResult(instances, pkeyColumns);
    };
    return this._applyMiddleware('delete', core, [conditions, options]);
  }

  /**
   * Update multiple records with different values per row.
   * Uses efficient bulk update strategies (UNNEST for PostgreSQL, VALUES for MySQL/SQLite).
   *
   * `keyColumns` must identify each row (the primary key or a unique constraint) and every row must give them;
   * the other columns are set. The rows are not split into batches: split a very large list yourself.
   * Do not give the same row twice in one call: which of its values is written is not determined.
   *
   * @param rows - Array of [Column, value][] tuples, each representing one row's values
   * @param options - Options including keyColumns to identify rows
   * @returns null by default, or PkeyResult if returning: true
   */
  // @implements CRUD-6, CRUD-3, CRUD-4, CRUD-7, WRITE-1, TX-9, MW-1
  static updateMany<T extends typeof DBModel, R extends readonly (readonly (readonly [Column<any, any>, any])[])[], K extends Column<any, any> = never>(
    this: T,
    rows: (R & CVRows<R>) | KeyedRows<K>,
    options: UpdateManyOptions & { returning: true }
  ): Promise<PkeyResult>;
  static updateMany<T extends typeof DBModel, R extends readonly (readonly (readonly [Column<any, any>, any])[])[], K extends Column<any, any> = never>(
    this: T,
    rows: (R & CVRows<R>) | KeyedRows<K>,
    options: UpdateManyOptions
  ): Promise<PkeyResult | null>;
  static updateMany<T extends typeof DBModel, R extends readonly (readonly (readonly [Column<any, any>, any])[])[], K extends Column<any, any> = never>(
    this: T,
    rows: (R & CVRows<R>) | KeyedRows<K>,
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
      const serialized = rawRecords.map(r => serializeRecord(this, r, sqlBuilder.typeCast));
      this._assertBatchValues(rawRecords, serialized, keyColumnNames);
      const rowRecords = this._passedThrough(serialized, driverType);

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

      // MySQL writes its values in the statement, a document as its JSON.
      const written = driverType === 'mysql' ? rowRecords.map((r) => this._documentText(r)) : rowRecords;
      const { sql, params, keys } = compileUpdateMany(driverType, {
        tableName,
        keyColumns: keyColumnNames,
        updateColumns: valueColumnNames,
        records: written,
        rawRecords,
        sqlCastMap,
        skipMap,
        ...(opts.returning ? (driverType === 'mysql' ? { pk: pkeyColumnNames, uncast: uncastColumns(this as unknown as ModelClassLike) } : { returning: sqlBuilder.buildReturning(tableName, pkeyColumnNames, 't') }) : {}),
        scope: (qualifier) => this._scopeFragment(qualifier),
      }, this._columnTypes());

      const result = await this._execute(sql, params as unknown[], keys?.plan ?? undefined);

      if (!opts.returning) {
        return null;
      }

      return this._buildPkeyResult(result.rows.map((row) => this._writtenKeyInstance<T>(row as Record<string, unknown>)), pkeyColumns);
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
   */
  // @implements RAW-2, TX-9-1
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
    return this._execute(sql, params);
  }

  /** {@link execute} of a statement, with what gives the primary keys of the rows it writes on MySQL ({@link MysqlKeys}), and `exact` as {@link DBConnection.query} takes it. @internal */
  // @implements RAW-2, CRUD-4-1
  static _execute(sql: string, params?: unknown[], keys?: MysqlKeys, exact = false): Promise<ExecuteResult> {
    // Before a middleware sees the statement: nothing of it is sent.
    const skipped = params?.findIndex(holdsSkip) ?? -1;
    if (skipped >= 0) return Promise.reject(skipAsValue(`parameter ${skipped + 1} of the statement`));
    const core = async (s: string, p?: unknown[]): Promise<ExecuteResult> => {
      // Phase F-2 (#105): the ESCAPE-HATCH / Fragment path through the SCP ctx seam. When the SCP
      // runtime is active (and no middleware), route raw execute/query THROUGH the seam so an
      // ambient SCP transaction pin (the tx connection) and reader/writer routing
      // apply — the SAME central point every SCP-generated statement uses. A SELECT/RETURNING
      // runs the read seam; any other statement the write seam (writer routing). This is what lets a v1
      // -fallback op (CTE / QUERY view / updateMany / findById) join a `transaction(fn)` correctly.
      const rt = this._getScpRuntime();
      if (rt !== null && this._scpUsable()) {
        const { rows, rowCount } = await this._scpRawExecute(s, p || [], rt, keys);
        return { rows, rowCount: rowCount ?? rows.length };
      }

      const handler = this.getHandler();

      // The writer for any statement that is not certainly read-only (INSERT … RETURNING, SELECT … FOR
      // UPDATE included), and inside withWriter.
      const readOnly = isReadOnlyStatement(s);
      const useWriter = !readOnly || this._getWriterContext().getStore() !== undefined;
      const result = useWriter
        ? await handler.executeOnWriter(s, p || [], readOnly, keys, exact)
        : await handler.execute(s, p || [], exact);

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
   */
  // @implements RAW-1, MW-1
  static query<T extends typeof DBModel>(
    this: T,
    sql: string,
    params?: unknown[]
  ): Promise<InstanceType<T>[]>;
  // `without`: a column the statement adds for itself, which the instances do not have
  static query<T extends typeof DBModel>(
    this: T,
    sql: string,
    params?: unknown[],
    without?: string
  ): Promise<InstanceType<T>[]> {
    const core = async (s: string, p?: unknown[]): Promise<InstanceType<T>[]> => {
      // Calls execute() to go through execute middleware
      const result = await this.execute(s, p);
      
      // Create model instances from raw rows
      return this._readTogether(this._createInstances<T>(result.rows, without));
    };
    return this._applyMiddleware('query', core, [sql, params]);
  }

  /** The rows of one read, whose relations are each loaded once for all of them. */
  // @implements REL-1
  private static _readTogether<R extends DBModel>(instances: R[]): R[] {
    // Defer relation context setup — only materialized on first relation access
    if (instances.length > 1) {
      const deferredRef: [typeof DBModel, DBModel[]] = [this, instances];
      for (const inst of instances) inst._deferredContext = deferredRef;
    }
    return instances;
  }

  // ============================================
  // Transaction Support
  // ============================================

  /**
   * Check if currently in a transaction
   */
  // @implements TX-9
  static inTransaction(): boolean {
    return this._getTransactionContext().getStore() !== undefined;
  }

  /**
   * Execute a function within a transaction
   * All model operations inside the callback will use the same database connection.
   * Supports automatic retry on deadlock/serialization errors.
   *
   * A `transaction()` inside a transaction of the same class joins it (there are no savepoints). SQLite has
   * one connection: overlapping transactions run one after the other and statements outside them wait, and
   * waiting longer than `DBConfig.timeout` (30 seconds by default) is an error.
   *
   * @param func - Function to execute within transaction
   * @param options - Transaction options (retry settings)
   * @returns Result of the function
   */
  // @implements TX-10, TX-10-2, TX-7-1, REQ-1, TX-12
  static transaction<R>(
    func: () => Promise<R>,
    options: TransactionOptions = {}
  ): Promise<R> {
    // Outside any request scope the transaction is a request scope of its own (its connections are given
    // back when it settles)
    if (currentRequestScope() === undefined) return openRequestScope(() => this.transaction(func, options));
    if (options.connection === undefined && !this.inTransaction()) return this._transactionOn(func, options, undefined);
    return this._transactionGiven(func, options);
  }

  /** {@link transaction} inside another, or on a connection given to it. @internal */
  // @implements TX-7, TX-7-1, TX-10-2
  private static async _transactionGiven<R>(func: () => Promise<R>, options: TransactionOptions): Promise<R> {
    const txContext = this._getTransactionContext();

    // Check if already in a transaction (nested transaction)
    const outer = txContext.getStore();
    if (outer) {
      // A connection given to a nested transaction must be the outer transaction's own connection
      assertNestedConnection(options.connection, outer.opened);
      // Already in a transaction, just execute the function
      return func();
    }

    const database = options.connection !== undefined ? acquiredFrom.get(options.connection) : undefined;
    if (database !== undefined && database !== txContext) throw new Error('transaction(): the connection given is one of another database');

    // A connection acquireConnection() returned inside the request stands for the request's writer
    // connection: the transaction holds that connection for its duration and then only gives the hold
    // back, under the rules of a given connection (not retried on a connection error, not released by
    // the transaction — the request keeps it). A connection the transaction's last attempt left in an
    // unknown state is dropped from the request with the hold; the next statement takes a new one.
    const acquired = options.connection !== undefined ? scopeAcquired.get(options.connection) : undefined;
    if (acquired === undefined) return this._transactionOn(func, options, undefined);
    const held = await acquired.hold();
    let broken = false;
    try {
      const { kept } = held.conn;
      if (acquired.kept !== undefined && kept !== undefined && kept !== acquired.kept) throw new Error('transaction(): the connection given broke');
      return await this._transactionOn(func, options, { conn: held.conn, report: (b) => { broken = b; } });
    } finally {
      await held.release(broken);
    }
  }

  /**
   * {@link transaction} outside an enclosing transaction. `held`: the request's connection a given
   * `options.connection` acquired inside the request stands for (held by the caller), and the receiver of
   * whether each attempt left it in an unknown state.
   * @internal
   */
  // @implements TX-1, TX-2, TX-4, TX-7, TX-10, TX-11, TX-13, RW-2, TX-15
  protected static async _transactionOn<R>(
    func: () => Promise<R>,
    options: TransactionOptions,
    held: { conn: unknown; report: (broken: boolean) => void } | undefined,
  ): Promise<R> {
    const txContext = this._getTransactionContext();

    // Phase F-2 (#105): when the SCP runtime is active (and no middleware), open the transaction on
    // the SCP tx runtime (`scpTransaction` — one owned pooled connection pinned in the SCP ALS, the
    // isolation-aware BEGIN/COMMIT + #81 retry). Every op inside `func` joins it: a statement via the SCP seam (the ALS
    // pin resolves the tx connection; no new BEGIN). We
    // ALSO set the v1 `transactionContext` marker (a sentinel connection) so v1 code that checks
    // `inTransaction()` / `_checkWriteAllowed` / `getCurrentConnection()` still sees an active tx.
    const rt = this._getScpRuntime();
    if (rt !== null && this._scpUsable()) {
      // A given connection runs on the SCP pool's connection it was acquired as (inside a request: the
      // request's writer connection, held by `transaction`)
      const given = held !== undefined ? (held.conn as AsyncConnection) : options.connection ? scpAcquired.get(options.connection) : undefined;
      if (options.connection && given === undefined) {
        throw new Error('transaction(): the connection option was not acquired by acquireConnection() on this SCP runtime');
      }
      if (held !== undefined) reportGivenConnectionOutcome(given!, held.report);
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

    let attempt = 0;
    // Set when the previous attempt failed with a connection error: the pool may still hold dead
    // connections, so this attempt runs only on a connection that passed a probe (at most retryLimit tried, and two: the one that broke may be there still).
    let afterConnectionError = false;
    let replaced = false;

    while (true) {
      attempt++;
      // A failure to acquire the connection is this attempt's failure (the go / rust / python / php
      // transaction retry decides it the same way). A given connection is released by whoever acquired it,
      // never here.
      let connection: DBConnection | undefined;
      let control: TransactionControl<Awaited<ReturnType<DBConnection['query']>>> | undefined;
      let destroyConnection = false;
      let committing = false;

      try {
        const conn = (held?.conn as DBConnection | undefined) ?? options.connection ?? await handler.getConnection(afterConnectionError ? Math.max(retryLimit, 2) : undefined);
        connection = conn;
        assertNoneBegun(conn);
        // func sees the connection only through this guard; BEGIN/COMMIT/ROLLBACK use `conn` directly and pass the
        // `execute` hooks of the middlewares.
        control = new TransactionControl((s, p) => conn.query(s, p as unknown[]), () => (registeredHere().length === 0 ? undefined : (s, send) => this._applyExecuteMiddleware(send, s, [])), () => this.getDriverType() === 'mysql');
        const guard = createTransactionGuard(this._configOptions.logger ?? defaultLogger, conn, control);
        const guarded: DBConnection = {
          query: (sql, params, key, exact) => guard.run(sql, () => conn.query(sql, params, key, exact)),
          release: (error) => conn.release(error),
        };
        await control.begin(['BEGIN']);

        const context: TransactionContext = { connection: guarded, opened: options.connection ?? conn, onDriver: true };
        const body = (): Promise<R> => txContext.run(context, func);
        const result = await guard.settle(() => conn.holding?.(body) ?? body());

        if (rollbackOnly) {
          // Rollback instead of commit (for preview/dry-run scenarios)
          if (guard.ended()) control.open = false;
          else await control.rollback();
        } else {
          guard.assertOpen();
          committing = true;
          await control.commit(guard.failure());
        }
        return result;
      } catch (error) {
        // A connection in an unknown state is destroyed (a retry, and the request's next statement, take a
        // fresh one): after a connection error, a failed BEGIN, a failed ROLLBACK (below), or a statement left
        // unfinished when func settled (TransactionClosedError). After a clean ROLLBACK it is kept.
        // Without a BEGIN of ours there is nothing to undo, and the connection may hold a transaction of its owner
        await control?.undo();
        destroyConnection = control !== undefined && (!control.begun || control.open || error instanceof TransactionClosedError || (error instanceof Error && isConnectionError(error)));

        // Nothing was sent before a BEGIN that failed: it is run once more on another connection
        if (control?.begun === false && !replaced && options.connection === undefined && error instanceof Error && isConnectionError(error)) {
          replaced = afterConnectionError = true;
          attempt--;
          continue;
        }

        // A connection error at COMMIT leaves the outcome unknown (the server may have committed
        // before the response was lost): re-running func could write twice, so throw instead.
        // On a given connection a connection error is thrown too: a new connection cannot be taken.
        if (
          retryOnError &&
          attempt < retryLimit &&
          control?.committed !== true &&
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
        else held?.report(destroyConnection);
      }
    }
  }

  /**
   * Acquire a writer connection (the one `transaction()` takes) and return it. Pass it as
   * `TransactionOptions.connection` to open transactions on it, so that connections can be taken in the
   * same order by every process. The caller releases it with `release()`, which is safe to call twice;
   * `release(error)` destroys the connection instead of returning it to the pool.
   *
   * Inside a request scope it is the request's writer connection: its statements wait for the request's
   * statements ahead of them, and a transaction given it runs as a transaction given no connection — on
   * that same connection. `release()` does nothing (the connection is given back at the end of the
   * request). `release(error)` destroys the connection, after the request's statements ahead of it; the
   * request's later statements run on a connection taken anew. After the end of the request it is a
   * connection of its own, as described above. Outside any request scope it is an `SqlOutsideScopeError`.
   */
  // @implements TX-7-2, REQ-2
  static async acquireConnection(): Promise<DBConnection> {
    const rt = this._getScpRuntime();
    const logger = (): Logger => this._configOptions.logger ?? defaultLogger;
    let query: DBConnection['query'];
    let free: (error?: Error | boolean) => void;
    let scpConnection: AsyncConnection | undefined;
    let transactionEnded: DBConnection['transactionEnded'];
    let commitsFirst: boolean | undefined;
    let inTransaction: DBConnection['inTransaction'];
    let hold: ScopeAcquired['hold'] | undefined;
    let taken: { readonly kept?: unknown } | undefined;
    if (currentConnectionTable() !== undefined) {
      // The request's writer connection is taken now (held, and kept by the request), so connections are
      // taken in the order acquireConnection() is called; inside a transaction the transaction holds it.
      const outer = this._getTransactionContext().getStore();
      if (rt !== null && this._scpUsable()) {
        const pool = rt.ctx.connectionPoolFor({ write: true });
        if (outer === undefined) {
          const own = await pool.acquire();
          await pool.release(own, false);
          taken = own;
        }
        const conn = rt.ctx.connectionFor({ write: true });
        taken ??= currentPinnedAsyncConnection(rt.ctx)?.opened;
        query = this._scpPinnedQuery({ conn, db: null, opened: conn }, rt);
        hold = async () => {
          const held = await pool.acquire();
          return { conn: held, release: (destroy) => pool.release(held, destroy) };
        };
      } else {
        const handler = this.getHandler();
        taken = outer?.opened && (scopeAcquired.get(outer.opened) ?? outer.opened);
        if (outer === undefined) {
          const own = await handler.getConnection();
          own.release();
          taken = own;
        }
        query = (sql, params, key, exact) => handler.executeWrite(sql, params ?? [], key, exact);
        hold = async () => {
          const held = await handler.getConnection();
          return { conn: held, release: (destroy) => held.release(destroy || undefined) };
        };
      }
      // As a transaction drops the request's connection a connection error left: hold it, release it destroyed
      const destroy = hold;
      free = (error) => {
        if (!error) return;
        destroy()
          .then((held) => held.release(true))
          .catch((e: unknown) => logger().error('Failed to release the acquired connection', e));
      };
    } else if (rt !== null && this._scpUsable()) {
      const pool = rt.ctx.connectionPoolFor({ write: true });
      const conn = await pool.acquire();
      scpConnection = conn;
      query = this._scpPinnedQuery({ conn, db: null, opened: conn }, rt);
      free = (error) => {
        pool.release(conn, !!error).catch((e: unknown) => logger().error('Failed to release the acquired connection', e));
      };
    } else {
      const conn = await this.getHandler().getConnection();
      query = (sql, params, key, exact) => conn.query(sql, params, key, exact);
      free = (error) => conn.release(error);
      transactionEnded = conn.transactionEnded?.bind(conn);
      ({ commitsFirst } = conn);
      inTransaction = conn.inTransaction?.bind(conn);
    }
    let released = false;
    const connection: DBConnection = {
      // The table of the request sees the statements on the request's connection; those on one of its own are seen here
      query: hold !== undefined ? query : async (sql, ...rest) => {
        const on = scpConnection ?? connection;
        try {
          const answer = await query(sql, ...rest);
          ranByHand(on, sql);
          return answer;
        } catch (error) {
          await failedByHand(on, sql, error);
          throw error;
        }
      },
      transactionEnded,
      commitsFirst,
      inTransaction,
      release: (error) => {
        if (released) return;
        released = true;
        free(error);
      },
    };
    acquiredFrom.set(connection, this._getTransactionContext());
    if (scpConnection) scpAcquired.set(connection, scpConnection);
    if (hold) scopeAcquired.set(connection, { kept: taken?.kept, hold });
    return connection;
  }

  /**
   * Sleep for specified milliseconds
   */
  // @implements TX-10
  private static sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Get current transaction connection
   * Use this to execute raw SQL queries within a transaction
   *
   * @returns Current DBConnection if in a transaction, null otherwise
   */
  // @implements TX-3
  static getCurrentConnection(): DBConnection | null {
    const context = this._getTransactionContext().getStore();
    return context?.connection ?? null;
  }

  /**
   * @deprecated Use getCurrentConnection() instead
   * @internal
   */
  // @implements TX-3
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
   */
  // @implements RW-3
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
    // The SCP route picks its pool from the SCP writer scope of this class's context, the v1 route from this
    // marker: both are entered, and neither reaches the reads of another database.
    const rt = this._getScpRuntime();
    return wCtx.run(context, () => (rt !== null ? rt.ctx.withWriter(func) : scpWithWriter(func)));
  }

  // ============================================
  // Multi-Database Support
  // ============================================

  /**
   * Create an independent database base class.
   * Use this to connect to multiple databases with isolated configurations.
   * The connections, limits and writer settings are the class's own; middlewares are shared by every class.
   *
   * @param config - Database configuration
   * @param options - Configuration options (writerConfig, limits, etc.)
   * @returns A new DBModel subclass with its own connection pool
   */
  // @implements MDB-1, GEN-6
  static createDBBase(
    config: DBConfig,
    options?: DBConfigOptions
  ): typeof DBModel {
    // Dedicated contexts for this base class
    const baseTransactionContext = new AsyncSlot<TransactionContext>();
    const baseWriterContext = new AsyncSlot<WriterContext>();

    // Create dedicated handler for this base class
    const handler = new DBHandler(config, {
      writerConfig: options?.writerConfig,
      logger: options?.logger,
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
      protected static _configOptions: DBConfigOptions = { ...options };
      // Phase F-2 (#105): this base class gets its OWN SCP runtime slot (built lazily from ITS config),
      // isolated from DBModel's default-config runtime and from other base classes — otherwise a
      // sqlite/mysql base would inherit DBModel's shared pg runtime and route its SQL to the wrong DB.
      protected static _scpRuntime: RuntimeContext | null | false = null;

      // Override to use this base class's transaction context
      protected static _getTransactionContext(): ContextStore<TransactionContext> {
        return baseTransactionContext;
      }

      // Override to use this base class's writer context
      protected static _getWriterContext(): ContextStore<WriterContext> {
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
   */
  // @implements CRUD-10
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

