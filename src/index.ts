/**
 * litedbmodel - An ORM for PostgreSQL, MySQL and SQLite that keeps the SQL it runs visible and safe to operate.
 *
 * Supports PostgreSQL, MySQL and SQLite databases.
 *
 * @packageDocumentation
 */

// What an application calls and what it names in its own code. Everything else is internal: it has no
// compatibility promise and is not exported.

// ============================================
// Models
// ============================================
export { DBModel, getTransactionConnection } from './DBModel';
export {
  model,
  column,
  hasMany,
  belongsTo,
  hasOne,
  getModelColumnNames,
  type ColumnOptions,
  type ColumnDecorator,
  type RelationDecorator,
  type RelationDecoratorOptions,
  type KeyPair,
  type CompositeKeyPairs,
  type KeysFactory,
  type ModelClassDecorator,
} from './decorators';
// In the inferred types of what a user's code exports (a condition record): without a name here, such a project
// cannot write its declarations.
export type { ConditionObject } from './DBConditions';
export {
  isColumn,
  type Column,
  type ColumnsOf,
  type OrderColumn,
  type OrderSpec,
  type Cond,
  type Conds,
  type CondElementOf,
  type CondsOf,
  type OrCondOf,
  type CVs,
  type Widened,
  type WriteValue,
  Values,
  Conditions,
  SKIP,
  type SkipType,
} from './Column';

// ============================================
// Values and SQL in a condition
// ============================================
export {
  dbNull,
  dbNotNull,
  dbTrue,
  dbFalse,
  dbNow,
  dbIn,
  dbDynamic,
  dbRaw,
  dbImmediate,
  dbCast,
  dbCastIn,
  dbUuid,
  dbUuidIn,
  parentRef,
  // What these return: a caller names the type, and does not build one.
  type DBNullValue,
  type DBNotNullValue,
  type DBBoolValue,
  type DBArrayValue,
  type DBDynamicValue,
  type DBRawValue,
  type DBImmediateValue,
  type DBCast,
  type DBCastArray,
  type DBParentRef,
  type DBSubquery,
  type DBExists,
} from './DBValues';
export { sql, type SqlFragment, type SqlTypedFragment, type SqlCondition, type SqlInterpolation, type SqlRaw, type SqlRef } from './SqlFragment';
export { castToDatetime, castToJson, formatLocalDate, formatUTCDate } from './TypeCast';

// ============================================
// Middleware
// ============================================
export {
  Middleware,
  createMiddleware,
  type MiddlewareClass,
  type MiddlewareConfig,
  type CreatedMiddlewareClass,
  type ExecuteResult,
  type NextFind,
  type NextFindOne,
  type NextFindById,
  type NextCount,
  type NextCreate,
  type NextCreateMany,
  type NextUpdate,
  type NextUpdateMany,
  type NextDelete,
  type NextExecute,
  type NextQuery,
} from './Middleware';

// ============================================
// Connections
// ============================================
export { DBHandler, closeAllPools, initDBHandler, getDBHandler, type DBConfig, type DBConnection } from './DBHandler';
export { createPostgresDriver, createSqliteDriver, type PostgresDriver, type SqliteDriver, type DBDriver, type DBDriverOptions, type QueryResult } from './drivers';

// ============================================
// Options, results and errors
// ============================================
export type {
  SelectOptions,
  InsertOptions,
  UpdateOptions,
  DeleteOptions,
  UpdateManyOptions,
  TransactionOptions,
  Logger,
  LimitConfig,
  ModelOptions,
  DBConfigOptions,
  Mysql2ConnectionOptions,
  PostgresConnectionOptions,
  PostgresSslOptions,
  PkeyResult,
} from './types';
export {
  LimitExceededError,
  WriteOutsideTransactionError,
  SqlOutsideScopeError,
  WriteInReadOnlyContextError,
  TransactionClosedError,
  TransactionRolledBackError,
} from './types';
export { isConnectionError } from './connection-errors';

// ============================================
// Code generation (`@behavior` methods → go / rust / python / php / typescript)
// ============================================
export { generateBehaviors, lowerBehaviors } from './generate';
export type { GenerateSpec, LowerSpec } from './scp/emit';
export { bindBehaviors, generatedRuntime } from './behaviors';
