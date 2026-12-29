/**
 * litedbmodel - Decorators for Model Definition
 *
 * Provides decorators to simplify model definition by automatically:
 * - Setting TABLE_NAME from @model('table_name') decorator
 * - Creating static Column properties for type-safe column references
 * - Generating typeCastFromDB() for automatic type conversion
 * - Creating relation getters from @hasMany, @belongsTo, @hasOne decorators
 */

import 'reflect-metadata';
import { DBToken } from './DBValues';
import { type Column, type OrderSpec, createColumn, orderToString, type Conds } from './Column';
import type { DriverTypeCast } from './drivers/types';
import { pgArrayLiteral } from './drivers/PostgresHelper';
import { formatLocalDate, getTypeCast, type TypeCastFunctions } from './TypeCast';
import type { ModelOptions } from './types';

// ============================================
// Metadata Keys
// ============================================

const COLUMNS_KEY = Symbol('litedbmodel:columns');
const RELATIONS_KEY = Symbol('litedbmodel:relations');

// ============================================
// Types
// ============================================

/** Reads a value from the database; `casts` are the conversions of the model's own driver */
type TypeCastFn = (value: unknown, casts: TypeCastFunctions) => unknown;

/** Serialize function signature (converts JS value to DB value) */
type SerializeFn = (value: unknown, typeCast?: DriverTypeCast) => unknown;

/** 
 * Column metadata stored by decorators 
 * @internal
 */
export interface ColumnMeta {
  columnName: string;
  typeCast?: TypeCastFn;
  serialize?: SerializeFn;
  primaryKey?: boolean;
  /** SQL type for automatic casting in conditions (e.g., 'uuid') */
  sqlCast?: string;
  /** The column is declared with a value that is no list, and has no `sqlCast` to say so. @internal */
  oneValue?: boolean;
  /** The type of the property says that the column holds a text. @internal */
  text?: boolean;
}

// ============================================
// Relation Types
// ============================================

/** 
 * Relation type 
 * @internal
 */
export type RelationType = 'hasMany' | 'belongsTo' | 'hasOne';

/** 
 * Key pair: [sourceKey, targetKey] 
 * @internal
 */
export type KeyPair = readonly [Column<unknown, unknown>, Column<unknown, unknown>];

/** 
 * Composite key pairs: [[sourceKey1, targetKey1], [sourceKey2, targetKey2], ...] 
 * @internal
 */
export type CompositeKeyPairs = readonly KeyPair[];

/** 
 * Factory function that returns key pair(s) 
 * @internal
 */
export type KeysFactory = () => KeyPair | CompositeKeyPairs;

/** 
 * Relation options (order, where, limit) 
 * @internal
 */
export interface RelationDecoratorOptions {
  /** Order by specification */
  order?: () => OrderSpec;
  /** Additional filter conditions */
  where?: () => Conds;
  /**
   * SQL LIMIT for hasMany relations.
   * Limits the number of records returned per parent key.
   * Uses LATERAL JOIN (PostgreSQL) or ROW_NUMBER (MySQL/SQLite) for efficient batch loading.
   * @example
   * ```typescript
   * @hasMany(() => [User.id, Post.author_id], {
   *   limit: 10,  // Only load 10 posts per user
   *   order: () => Post.created_at.desc(),
   * })
   * declare recentPosts: Promise<Post[]>;
   * ```
   */
  limit?: number;
  /**
   * Hard limit for hasMany relations (throws exception if exceeded).
   * Overrides the global hasManyHardLimit setting.
   * Set to null to disable the limit check for this relation.
   * @example
   * ```typescript
   * @hasMany(() => [User.id, Post.author_id], {
   *   hardLimit: 500,  // Throw if user has > 500 posts
   * })
   * declare posts: Promise<Post[]>;
   * 
   * @hasMany(() => [User.id, Log.user_id], {
   *   hardLimit: null,  // Allow unlimited logs
   * })
   * declare logs: Promise<Log[]>;
   * ```
   */
  hardLimit?: number | null;
}

/** 
 * Relation metadata stored by decorators 
 * @internal
 */
export interface RelationMeta {
  propertyKey: string;
  type: RelationType;
  keysFactory: KeysFactory;
  options?: RelationDecoratorOptions;
}

// ============================================
// Internal Helper
// ============================================

const toNumber: TypeCastFn = (v) => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const n = Number(v);
  return isNaN(n) ? null : n;
};

const toBigInt: TypeCastFn = (v) => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  try {
    return BigInt(v as string | number);
  } catch {
    return null;
  }
};

const toBoolean: TypeCastFn = (v, casts) => {
  if (v === undefined) return undefined;
  return casts.castToBoolean(v);
};

/**
 * The value of a `BIT(n)` cell of PostgreSQL, the text of its binary digits, as a property declared a number, a
 * `bigint` or a boolean reads it. For any other property the cell stays its text. @internal
 */
export function bitValue(modelClass: object, propKey: string, cell: unknown): unknown {
  const typeCast = getColumnMeta(modelClass)?.get(propKey)?.typeCast;
  if (typeof cell !== 'string' || !/^[01]+$/.test(cell)) return cell;
  if (typeCast === toBoolean) return cell.includes('1');
  return typeCast === toNumber || typeCast === toBigInt ? BigInt(`0b${cell}`) : cell;
}

/** Result of type inference from design:type metadata */
interface InferredTypeInfo {
  typeCast: TypeCastFn;
  serialize?: SerializeFn;
  sqlCast?: string;
}

/**
 * Infer type cast function from design:type metadata
 * Returns undefined if type cannot be inferred (Array, Object, etc.)
 * Note: All type casts preserve null (DB NULL -> JS null)
 */
function inferTypeCastFromDesignType(
  target: object,
  propertyKey: string
): InferredTypeInfo | undefined {
  const designType = Reflect.getMetadata('design:type', target, propertyKey);
  
  if (!designType) return undefined;
  
  switch (designType) {
    case Boolean:
      return {
        typeCast: toBoolean,
        sqlCast: 'boolean',
      };
    case Date:
      // Auto-inferred Date: same behavior as @column.datetime()
      return {
        typeCast: (v, casts) => {
          if (v === undefined) return undefined;
          return casts.castToDatetime(v);
        },
        // Delegate to driver-specific serializeDatetime
        serialize: (val, typeCast) => {
          if (val === null || val === undefined) return null;
          if (val instanceof Date) {
            return typeCast?.serializeDatetime(val) ?? val;
          }
          return val;
        },
        sqlCast: 'timestamp',
      };
    case Number:
      return {
        typeCast: toNumber,
      };
    case BigInt:
      return {
        typeCast: toBigInt,
        sqlCast: 'bigint',
      };
    // Array, Object, String, and other types require explicit specification
    default:
      return undefined;
  }
}

/** Options for registerColumn */
interface RegisterColumnOptions {
  columnName: string;
  typeCast?: TypeCastFn;
  serialize?: SerializeFn;
  skipAutoInfer?: boolean;
  primaryKey?: boolean;
  /** SQL type for automatic casting in conditions (e.g., 'uuid') */
  sqlCast?: string;
  oneValue?: boolean;
}

/**
 * Register column metadata on the model class
 */
function registerColumn(
  target: object,
  propertyKey: string,
  options: RegisterColumnOptions
): void {
  const constructor = target.constructor;

  // Get or create columns map
  const columns: Map<string, ColumnMeta> =
    Reflect.getMetadata(COLUMNS_KEY, constructor) || new Map();

  // Auto-infer type info if not explicitly provided
  let finalTypeCast = options.typeCast;
  let finalSerialize = options.serialize;
  let finalSqlCast = options.sqlCast;
  
  if (!options.skipAutoInfer) {
    const inferred = inferTypeCastFromDesignType(target, propertyKey);
    if (inferred) {
      // Use inferred values only if not explicitly provided
      if (!finalTypeCast) finalTypeCast = inferred.typeCast;
      if (!finalSerialize) finalSerialize = inferred.serialize;
      if (!finalSqlCast) finalSqlCast = inferred.sqlCast;
    }
  }

  columns.set(propertyKey, {
    columnName: options.columnName,
    typeCast: finalTypeCast,
    serialize: finalSerialize,
    primaryKey: options.primaryKey,
    sqlCast: finalSqlCast,
    // The type of the property says it of a column whose decorator does not
    oneValue: options.oneValue ?? (!options.typeCast && !options.serialize && [String, Number].includes(Reflect.getMetadata('design:type', target, propertyKey))),
    text: options.oneValue === undefined && !options.typeCast && !options.serialize && Reflect.getMetadata('design:type', target, propertyKey) === String,
  });

  Reflect.defineMetadata(COLUMNS_KEY, columns, constructor);
}

/** Options that can be passed to @column decorator */
export interface ColumnOptions {
  /** Custom column name (defaults to property name) */
  columnName?: string;
  /** Mark this column as part of the primary key */
  primaryKey?: boolean;
}

/**
 * Create a column decorator with optional type cast and serialize
 * @param typeCast - Function to convert DB value to JS value (read)
 * @param serialize - Function to convert JS value to DB value (write)
 * @param skipAutoInfer - If true, skip auto-inference even if typeCast is undefined
 * @param sqlCast - SQL type for automatic casting in conditions (e.g., 'uuid')
 */
function createColumnDecorator(
  typeCast?: TypeCastFn,
  serialize?: SerializeFn,
  skipAutoInfer = false,
  sqlCast?: string,
  oneValue?: boolean
) {
  return function (columnNameOrOptions?: string | ColumnOptions): PropertyDecorator {
    return function (target: object, propertyKey: string | symbol) {
      const propKey = String(propertyKey);
      // If typeCast is explicitly provided, skip auto-inference
      const shouldSkipAutoInfer = skipAutoInfer || typeCast !== undefined;
      
      // Parse options
      let columnName: string;
      let primaryKey: boolean | undefined;
      
      if (typeof columnNameOrOptions === 'string') {
        columnName = columnNameOrOptions;
      } else if (columnNameOrOptions) {
        columnName = columnNameOrOptions.columnName || propKey;
        primaryKey = columnNameOrOptions.primaryKey;
      } else {
        columnName = propKey;
      }
      
      registerColumn(target, propKey, {
        columnName,
        typeCast,
        serialize,
        skipAutoInfer: shouldSkipAutoInfer,
        primaryKey,
        sqlCast,
        oneValue,
      });
    };
  };
}

// ============================================
// Serialize Functions (JS -> DB)
// ============================================

/**
 * Serialize function type that optionally accepts driver type cast helper.
 * @internal
 */
export type SerializeFunction = (val: unknown, typeCast?: DriverTypeCast) => unknown;

/**
 * Serialize array using driver's type cast if available.
 * Falls back to PostgreSQL format for backward compatibility.
 */
function serializeArray(val: unknown, typeCast?: DriverTypeCast): unknown {
  if (val === null || val === undefined) return null;
  if (!Array.isArray(val)) return val;
  
  // Use driver's serialize if available
  if (typeCast?.serializeArray) {
    return typeCast.serializeArray(val);
  }
  
  // No driver given: PostgreSQL
  return pgArrayLiteral(val);
}

/**
 * Serialize boolean array using driver's type cast if available.
 * Falls back to PostgreSQL format for backward compatibility.
 */
function serializeBooleanArray(val: unknown, typeCast?: DriverTypeCast): unknown {
  if (val === null || val === undefined) return null;
  if (!Array.isArray(val)) return val;
  
  // Use driver's serialize if available
  if (typeCast?.serializeBooleanArray) {
    return typeCast.serializeBooleanArray(val as (boolean | null)[]);
  }
  
  // Fallback: PostgreSQL format
  const mapped = val.map(v => v === null ? 'NULL' : (v ? 't' : 'f'));
  return `{${mapped.join(',')}}`;
}

/**
 * Serialize JSON using driver's type cast if available.
 */
function serializeJson(val: unknown, typeCast?: DriverTypeCast): unknown {
  if (val === null || val === undefined) return null;
  
  // Use driver's serialize if available
  if (typeCast?.serializeJson) {
    return typeCast.serializeJson(val);
  }
  
  // Fallback: JSON.stringify
  if (typeof val === 'string') return val; // Already serialized
  return JSON.stringify(val);
}

// ============================================
// @column Decorator and Variants
// ============================================

/**
 * Column decorator for defining model properties.
 *
 * **Auto-inference**: For simple types (boolean, number, Date, bigint),
 * type conversion is automatically inferred from the TypeScript property type.
 * No need to use explicit variants like `@column.boolean()`.
 *
 * Auto-inferred types:
 * ```typescript
 * @column() id?: number;          // Auto: Number conversion
 * @column() name?: string;        // No conversion needed
 * @column() is_active?: boolean;  // Auto: Boolean conversion
 * @column() created_at?: Date;    // Auto: DateTime conversion
 * @column() large_id?: bigint;    // Auto: BigInt conversion
 * @column('custom_name') prop?: string;  // Custom column name
 * ```
 *
 * Explicit type conversion required (cannot be auto-inferred):
 * ```typescript
 * @column.stringArray() tags?: string[];           // Array element type unknown
 * @column.intArray() scores?: number[];            // Array element type unknown
 * @column.json<MyType>() data?: MyType;            // Generic type unknown
 * @column.date() birth_date?: string;              // date vs datetime distinction
 * @column.decimal() price?: string;               // NUMERIC / DECIMAL — exact decimal string
 * ```
 *
 * Note: The explicit variants (`@column.boolean()`, `@column.datetime()`, etc.)
 * still work and can be used when you want to be explicit about the conversion.
 * 
 * @category Decorators
 */
export const column = Object.assign(
  // Basic @column() - no type conversion
  createColumnDecorator(),
  {
    // ============================================
    // Primitive Types
    // ============================================

    /**
     * Boolean type conversion
     * Converts 't'/'f', 'true'/'false', 1/0 to boolean
     * Preserves null for nullable columns, undefined stays undefined
     * @example @column.boolean() is_active?: boolean;
     */
    boolean: (columnNameOrOptions?: string | ColumnOptions) =>
      createColumnDecorator(
        toBoolean,
        undefined,  // no custom serialize
        false,      // allow auto-inference
        'boolean'   // sqlCast for updateMany type inference
      )(columnNameOrOptions),

    /**
     * Number type conversion (from string)
     * Preserves null for nullable columns, undefined stays undefined
     * @example @column.number() amount?: number;
     */
    number: (columnNameOrOptions?: string | ColumnOptions) =>
      createColumnDecorator(toNumber, undefined, undefined, undefined, true)(columnNameOrOptions),

    /**
     * BigInt type conversion
     * Preserves null for nullable columns, undefined stays undefined
     * @example @column.bigint() large_id?: bigint;
     */
    bigint: (columnNameOrOptions?: string | ColumnOptions) =>
      createColumnDecorator(
        toBigInt,
        undefined,  // no custom serialize
        false,      // allow auto-inference
        'bigint'    // sqlCast for WHERE/INSERT type casting
      )(columnNameOrOptions),

    // ============================================
    // Date/Time Types
    // ============================================

    /**
     * DateTime type conversion (timestamp, timestamptz)
     * Preserves null for nullable columns, undefined stays undefined
     * 
     * Timezone handling:
     * - PostgreSQL: Serializes to ISO 8601 UTC string with 'Z' suffix for explicit timezone
     * - MySQL/SQLite: Passes Date object to driver (driver-dependent timezone handling)
     * 
     * @example @column.datetime() created_at?: Date;
     */
    datetime: (columnNameOrOptions?: string | ColumnOptions) =>
      createColumnDecorator(
        (v, casts) => {
          if (v === undefined) return undefined;
          return casts.castToDatetime(v);
        },
        // Delegate to driver-specific serializeDatetime
        (val, typeCast) => {
          if (val === null || val === undefined) return null;
          if (val instanceof Date) {
            return typeCast?.serializeDatetime(val) ?? val;
          }
          return val;
        },
        false,      // allow auto-inference
        'timestamp' // sqlCast for updateMany type inference
      )(columnNameOrOptions),

    /**
     * Date type conversion — returns YYYY-MM-DD string.
     * Preserves null for nullable columns, undefined stays undefined.
     * 
     * DB values (Date object or string) are normalized to 'YYYY-MM-DD' string.
     * On write, string values are passed through; Date objects are formatted as 'YYYY-MM-DD'.
     * 
     * @example @column.date() birth_date?: string;
     */
    date: (columnNameOrOptions?: string | ColumnOptions) =>
      createColumnDecorator(
        (v) => {
          if (v === undefined) return undefined;
          if (v === null) return null;
          if (typeof v === 'string') {
            const match = v.match(/^(\d{4}-\d{2}-\d{2})/);
            return match ? match[1] : null;
          }
          if (v instanceof Date) {
            return isNaN(v.getTime()) ? null : formatLocalDate(v);
          }
          if (typeof v === 'number') {
            const dt = new Date(v);
            return isNaN(dt.getTime()) ? null : formatLocalDate(dt);
          }
          return null;
        },
        (val) => {
          if (val === null || val === undefined) return null;
          if (typeof val === 'string') return val;
          if (val instanceof Date) {
            return isNaN(val.getTime()) ? null : formatLocalDate(val);
          }
          return val;
        },
        false,      // allow auto-inference
        'date'      // sqlCast for updateMany type inference
      )(columnNameOrOptions),

    // ============================================
    // Array Types
    // ============================================

    /**
     * String array type conversion (text[])
     * Preserves null for nullable columns, undefined stays undefined
     * @example @column.stringArray() tags?: string[];
     */
    stringArray: (columnNameOrOptions?: string | ColumnOptions) =>
      createColumnDecorator(
        (v, casts) => {
          if (v === undefined) return undefined;
          if (v === null) return null;
          return casts.castToStringArray(v);
        },
        serializeArray,
        false,
        'text[]'
      )(columnNameOrOptions),

    /**
     * Integer array type conversion (integer[])
     * Preserves null for nullable columns, undefined stays undefined
     * @example @column.intArray() scores?: number[];
     */
    intArray: (columnNameOrOptions?: string | ColumnOptions) =>
      createColumnDecorator(
        (v, casts) => {
          if (v === undefined) return undefined;
          if (v === null) return null;
          return casts.castToIntegerArray(v);
        },
        serializeArray,
        false,
        'int[]'
      )(columnNameOrOptions),

    /**
     * Numeric array type conversion (numeric[], allows null elements)
     * Preserves null for nullable columns, undefined stays undefined
     * @example @column.numericArray() values?: (number | null)[];
     */
    numericArray: (columnNameOrOptions?: string | ColumnOptions) =>
      createColumnDecorator(
        (v, casts) => {
          if (v === undefined) return undefined;
          if (v === null) return null;
          return casts.castToNumericArray(v);
        },
        serializeArray,
        false,
        'numeric[]'
      )(columnNameOrOptions),

    /**
     * Boolean array type conversion (boolean[])
     * Preserves null for nullable columns, undefined stays undefined
     * @example @column.booleanArray() flags?: (boolean | null)[];
     */
    booleanArray: (columnNameOrOptions?: string | ColumnOptions) =>
      createColumnDecorator(
        (v, casts) => {
          if (v === undefined) return undefined;
          if (v === null) return null;
          return casts.castToBooleanArray(v);
        },
        serializeBooleanArray,
        false,
        'boolean[]'
      )(columnNameOrOptions),

    /**
     * DateTime array type conversion (timestamp[])
     * Preserves null for nullable columns, undefined stays undefined
     * @example @column.datetimeArray() event_dates?: (Date | null)[];
     */
    datetimeArray: (columnNameOrOptions?: string | ColumnOptions) =>
      createColumnDecorator(
        (v, casts) => {
          if (v === undefined) return undefined;
          if (v === null) return null;
          return casts.castToDatetimeArray(v);
        },
        // Written as the driver writes any array, each Date as its ISO string
        (val, typeCast) => serializeArray(Array.isArray(val) ? val.map((v) => (v instanceof Date ? v.toISOString() : v)) : val, typeCast),
        false,
        'timestamp[]'
      )(columnNameOrOptions),

    // ============================================
    // JSON Types
    // ============================================

    /**
     * JSON/JSONB type conversion
     * Preserves null for nullable columns, undefined stays undefined
     * @example @column.json() metadata?: Record<string, unknown>;
     * @example @column.json<UserSettings>() settings?: UserSettings;
     */
    json: <T = Record<string, unknown>>(columnNameOrOptions?: string | ColumnOptions) =>
      createColumnDecorator(
        (v, casts) => {
          if (v === undefined) return undefined;
          if (v === null) return null;
          return casts.castToJson(v) as T;
        },
        serializeJson,
        false,
        'jsonb'
      )(columnNameOrOptions),

    // ============================================
    // UUID Type (PostgreSQL)
    // ============================================

    /**
     * UUID type with automatic casting for PostgreSQL.
     * Automatically adds ::uuid cast to conditions and INSERT/UPDATE values.
     * Preserves null for nullable columns, undefined stays undefined.
     * 
     * @example 
     * ```typescript
     * @column.uuid() id?: string;
     * @column.uuid({ primaryKey: true }) id?: string;
     * 
     * // Conditions automatically cast to UUID:
     * await User.find([[User.id, 'uuid-string']]);
     * // → WHERE id = ?::uuid
     * 
     * // IN clauses also cast:
     * await User.find([[User.id, ['uuid1', 'uuid2']]]);
     * // → WHERE id IN (?::uuid, ?::uuid)
     * ```
     */
    /**
     * Exact decimal type (NUMERIC / DECIMAL) — read back as its exact decimal STRING (a JS number
     * rounds past 2^53). The family states the column is `numeric`, so a write binds the string as a
     * numeric — a batch write (`createMany` / `updateMany`) included.
     * @example @column.decimal() price?: string;
     */
    decimal: (columnNameOrOptions?: string | ColumnOptions) =>
      createColumnDecorator(
        (v) => {
          if (v === undefined || v === null) return v;
          // pg / mysql2 already hand back the exact decimal string; SQLite hands back a number
          return typeof v === 'string' ? v : String(v);
        },
        undefined,  // no custom serialize
        true,       // Skip auto-inference
        'numeric'   // SQL type for WHERE / INSERT / batch-write casting
      )(columnNameOrOptions),

    uuid: (columnNameOrOptions?: string | ColumnOptions) =>
      createColumnDecorator(
        (v) => {
          if (v === undefined) return undefined;
          if (v === null) return null;
          // UUID values from DB are typically already strings
          return String(v);
        },
        undefined,  // No serialization needed - handled by sqlCast
        true,       // Skip auto-inference
        'uuid'      // SQL type for casting
      )(columnNameOrOptions),

    // ============================================
    // Custom Type Conversion
    // ============================================

    /**
     * Custom type conversion with user-provided function
     * @example @column.custom((v) => String(v).toUpperCase()) status?: string;
     * @example @column.custom((v) => v, (v) => JSON.stringify(v)) data?: MyType; // with serializer
     */
    custom: <T>(
      castFn: (value: unknown) => T,
      serializeFn?: SerializeFn,
      columnNameOrOptions?: string | ColumnOptions
    ) =>
      createColumnDecorator((v) => castFn(v), serializeFn)(columnNameOrOptions),
  }
);

// ============================================
// Relation Decorators
// ============================================

/**
 * Register relation metadata on the model class
 */
function registerRelation(
  target: object,
  propertyKey: string,
  type: RelationType,
  keysFactory: KeysFactory,
  options?: RelationDecoratorOptions
): void {
  const constructor = target.constructor;

  // Get or create relations array
  const relations: RelationMeta[] =
    Reflect.getMetadata(RELATIONS_KEY, constructor) || [];

  relations.push({
    propertyKey,
    type,
    keysFactory,
    options,
  });

  Reflect.defineMetadata(RELATIONS_KEY, relations, constructor);
}

/**
 * HasMany relation decorator (1:N).
 * Defines a one-to-many relationship where this model has many related records.
 *
 * @param keys - Factory function returning [sourceKey, targetKey] or composite key pairs
 * @param options - Optional order and where clauses
 *
 * @example
 * ```typescript
 * // Single key relation
 * @hasMany(() => [User.id, Post.author_id])
 * declare posts: Promise<Post[]>;
 *
 * // With options
 * @hasMany(() => [User.id, Post.author_id], {
 *   order: () => Post.created_at.desc(),
 *   where: () => [[Post.is_deleted, false]],
 * })
 * declare activePosts: Promise<Post[]>;
 *
 * // Composite key relation
 * @hasMany(() => [
 *   [TenantUser.tenant_id, TenantPost.tenant_id],
 *   [TenantUser.id, TenantPost.author_id],
 * ])
 * declare posts: Promise<TenantPost[]>;
 * ```
 * 
 * @category Decorators
 */
export function hasMany(
  keys: KeysFactory,
  options?: RelationDecoratorOptions
): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    registerRelation(target, String(propertyKey), 'hasMany', keys, options);
  };
}

/**
 * BelongsTo relation decorator (N:1).
 * Defines a many-to-one relationship where this model belongs to a parent record.
 *
 * @param keys - Factory function returning [sourceKey, targetKey] or composite key pairs
 * @param options - Optional order and where clauses
 *
 * @example
 * ```typescript
 * // Single key relation
 * @belongsTo(() => [Post.author_id, User.id])
 * declare author: Promise<User | null>;
 *
 * // Composite key relation
 * @belongsTo(() => [
 *   [TenantPost.tenant_id, TenantUser.tenant_id],
 *   [TenantPost.author_id, TenantUser.id],
 * ])
 * declare author: Promise<TenantUser | null>;
 * ```
 * 
 * @category Decorators
 */
export function belongsTo(
  keys: KeysFactory,
  options?: RelationDecoratorOptions
): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    registerRelation(target, String(propertyKey), 'belongsTo', keys, options);
  };
}

/**
 * HasOne relation decorator (1:1).
 * Defines a one-to-one relationship where this model has one related record.
 *
 * @param keys - Factory function returning [sourceKey, targetKey] or composite key pairs
 * @param options - Optional order and where clauses
 *
 * @example
 * ```typescript
 * // Single key relation
 * @hasOne(() => [User.id, UserProfile.user_id])
 * declare profile: Promise<UserProfile | null>;
 *
 * // Composite key relation
 * @hasOne(() => [
 *   [TenantUser.tenant_id, TenantProfile.tenant_id],
 *   [TenantUser.id, TenantProfile.user_id],
 * ])
 * declare profile: Promise<TenantProfile | null>;
 * ```
 * 
 * @category Decorators
 */
export function hasOne(
  keys: KeysFactory,
  options?: RelationDecoratorOptions
): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    registerRelation(target, String(propertyKey), 'hasOne', keys, options);
  };
}

/**
 * Get relation metadata from a model class
 * @internal
 */
export function getRelationMeta(modelClass: object): RelationMeta[] {
  return (
    (modelClass as { _relationMeta?: RelationMeta[] })._relationMeta ||
    Reflect.getMetadata(RELATIONS_KEY, modelClass) ||
    []
  );
}

// ============================================
// @model Class Decorator
// ============================================

/**
 * Model class decorator.
 *
 * Can be used with or without table name:
 * - `@model` - uses class name as table name (via TABLE_NAME)
 * - `@model('users')` - sets TABLE_NAME to 'users'
 *
 * Automatically:
 * 1. Sets static TABLE_NAME property (if table name provided)
 * 2. Creates static Column properties for each @column decorated property
 * 3. Generates typeCastFromDB() method from @column type conversion settings
 * 4. Creates relation getters from @hasMany, @belongsTo, @hasOne decorators
 *
 * @example
 * ```typescript
 * @model('users')
 * class User extends DBModel {
 *   @column() id?: number;
 *   @column() name?: string;
 *   @column.boolean() is_active?: boolean;
 *   @column.datetime() created_at?: Date;
 *
 *   @hasMany(() => [User.id, Post.author_id])
 *   declare posts: Promise<Post[]>;
 * }
 *
 * // Usage - call column to get name as string for computed property key
 * await User.findAll({ [User.id()]: 1 });
 *
 * // Or use condition builders with spread
 * await User.findAll({ ...User.is_active.eq(true) });
 *
 * // Access relations
 * const user = await User.findOne([[User.id, 1]]);
 * const posts = await user.posts;  // Batch loads with other users in context
 * ```
 * 
 * @category Decorators
 */
// Overload 1: @model (without arguments)
export function model<T extends { new (...args: unknown[]): object }>(
  constructor: T
): T;
// Overload 2: @model('table_name')
export function model(
  tableName: string
): <T extends { new (...args: unknown[]): object }>(constructor: T) => T;
// Overload 3: @model('table_name', options)
export function model(
  tableName: string,
  options: ModelOptions
): <T extends { new (...args: unknown[]): object }>(constructor: T) => T;
// Implementation
export function model<T extends { new (...args: unknown[]): object }>(
  tableNameOrConstructor: string | T,
  options?: ModelOptions
): T | (<U extends { new (...args: unknown[]): object }>(constructor: U) => U) {
  // Called as @model('table_name') or @model('table_name', options)
  if (typeof tableNameOrConstructor === 'string') {
    const tableName = tableNameOrConstructor;
    return function <U extends { new (...args: unknown[]): object }>(
      constructor: U
    ): U {
      return applyModelDecorator(constructor, tableName, options);
    };
  }

  // Called as @model (without parentheses or arguments)
  return applyModelDecorator(tableNameOrConstructor);
}

/**
 * Check if keys are composite (array of pairs) or single pair
 * Single pair: [sourceColumn, targetColumn]
 * Composite: [[sourceCol1, targetCol1], [sourceCol2, targetCol2], ...]
 */
function isCompositeKeys(keys: KeyPair | CompositeKeyPairs): keys is CompositeKeyPairs {
  // If first element is an array, it's composite (array of pairs)
  // If first element is a Column (function), it's a single pair
  return Array.isArray(keys[0]);
}

/**
 * Parse key pair(s) into source and target key arrays
 */
function parseKeys(keys: KeyPair | CompositeKeyPairs): {
  sourceKeys: string[];
  targetKeys: string[];
  target: Column;
} {
  if (isCompositeKeys(keys)) {
    // Composite keys: [[sourceKey1, targetKey1], [sourceKey2, targetKey2], ...]
    const sourceKeys = keys.map(pair => pair[0].columnName);
    const targetKeys = keys.map(pair => pair[1].columnName);
    return { sourceKeys, targetKeys, target: keys[0][1] };
  } else {
    // Single key pair: [sourceKey, targetKey]
    const [sourceKey, targetKey] = keys;
    return {
      sourceKeys: [sourceKey.columnName],
      targetKeys: [targetKey.columnName],
      target: targetKey,
    };
  }
}

/**
 * Internal function to apply the model decorator
 */
function applyModelDecorator<T extends { new (...args: unknown[]): object }>(
  constructor: T,
  tableName?: string,
  options?: ModelOptions
): T {
  const columns: Map<string, ColumnMeta> =
    Reflect.getMetadata(COLUMNS_KEY, constructor) || new Map();
  const relations: RelationMeta[] =
    Reflect.getMetadata(RELATIONS_KEY, constructor) || [];
  const modelName = constructor.name;

  // 0. Set TABLE_NAME if provided
  if (tableName) {
    Object.defineProperty(constructor, 'TABLE_NAME', {
      value: tableName,
      writable: false,
      enumerable: true,
      configurable: false,
    });
  }

  // 0.1 Apply model options (order, filter, select, updateTable, group)
  if (options) {
    if (options.order) {
      const orderFn = options.order;
      Object.defineProperty(constructor, 'DEFAULT_ORDER', {
        get: () => orderFn(),
        enumerable: true,
        configurable: false,
      });
    }
    if (options.filter) {
      const filterFn = options.filter;
      Object.defineProperty(constructor, 'FIND_FILTER', {
        get: () => filterFn(),
        enumerable: true,
        configurable: false,
      });
    }
    if (options.select !== undefined) {
      Object.defineProperty(constructor, 'SELECT_COLUMN', {
        value: options.select,
        writable: false,
        enumerable: true,
        configurable: false,
      });
    }
    if (options.updateTable !== undefined) {
      Object.defineProperty(constructor, 'UPDATE_TABLE_NAME', {
        value: options.updateTable,
        writable: false,
        enumerable: true,
        configurable: false,
      });
    }
    if (options.group) {
      const groupFn = options.group;
      Object.defineProperty(constructor, 'DEFAULT_GROUP', {
        get: () => groupFn(),
        enumerable: true,
        configurable: false,
      });
    }
  }

  if (tableName) {
    const short = tableName.split('.').pop()!;
    TABLE_MODELS.set(short, (TABLE_MODELS.get(short) ?? new Set()).add(constructor));
  }

  // 1. Add static Column properties (callable functions)
  // Use tableName if provided, otherwise derive from model name (lowercase)
  const effectiveTableName = tableName ?? modelName.toLowerCase();
  for (const [propKey, meta] of columns) {
    const col = createColumn(meta.columnName, effectiveTableName, modelName, propKey, meta.sqlCast, meta.serialize, isOneValue(meta), isText(meta));
    Object.defineProperty(col, 'modelClass', { value: constructor });
    Object.defineProperty(constructor, propKey, {
      value: col,
      writable: false,
      enumerable: true,
      configurable: false,
    });
  }

  // 2. Pre-filter columns with typeCast for faster DB reads (optimization)
  const typeCastColumns: Array<[string, TypeCastFn]> = [];
  for (const [propKey, meta] of columns) {
    if (meta.typeCast) {
      typeCastColumns.push([propKey, meta.typeCast]);
    }
  }

  // 3. Generate typeCastFromDB() method
  const originalTypeCast = constructor.prototype.typeCastFromDB;

  // Fast path: if no columns need type casting and no original method
  if (typeCastColumns.length === 0 && !originalTypeCast) {
    constructor.prototype.typeCastFromDB = function () {
      // no-op
    };
  } else {
    constructor.prototype.typeCastFromDB = function () {
      // Call original typeCastFromDB if exists
      if (originalTypeCast) {
        originalTypeCast.call(this);
      }

      if (typeCastColumns.length === 0) return;
      const model = this.constructor as { _getReadCasts?: () => TypeCastFunctions };
      const casts = model._getReadCasts?.() ?? getTypeCast();
      // Apply decorator-defined type casts (pre-filtered, no condition check)
      for (const [propKey, typeCast] of typeCastColumns) {
        const currentValue = (this as Record<string, unknown>)[propKey];
        (this as Record<string, unknown>)[propKey] = typeCast(currentValue, casts);
      }
    };
  }

  // 4. Store column metadata for introspection (ESLint plugin, etc.)
  Object.defineProperty(constructor, '_columnMeta', {
    value: columns,
    writable: false,
    enumerable: false,
    configurable: false,
  });

  // 5. Create relation getters from @hasMany, @belongsTo, @hasOne decorators
  for (const relation of relations) {
    const { propertyKey, type, keysFactory, options } = relation;
    // Pre-compute cache key for fast lookup (relationType:propertyKey)
    const cacheKey = `${type}:${propertyKey}`;

    Object.defineProperty(constructor.prototype, propertyKey, {
      get: function () {
        // Fast path: return cached value directly (no Promise overhead)
        if (this._relationCache && this._relationCache.has(cacheKey)) {
          return this._relationCache.get(cacheKey);
        }

        // Slow path: load relation and cache result
        // Call the factory to get keys (lazy resolution for circular references)
        const keys = keysFactory();
        const { sourceKeys, targetKeys, target } = parseKeys(keys);

        // Build relation config
        const order = options?.order ? orderToString(options.order()) : null;
        // Call internal relation method
        return this._loadRelation(type, target, {
          sourceKeys,
          targetKeys,
          order,
          where: options?.where?.(),
          limit: options?.limit,
          hardLimit: options?.hardLimit,
          relationName: propertyKey,
        });
      },
      enumerable: true,
      configurable: false,
    });
  }

  // 6. Store relation metadata for introspection
  Object.defineProperty(constructor, '_relationMeta', {
    value: relations,
    writable: false,
    enumerable: false,
    configurable: false,
  });

  // 7. Register model in the registry, for a relation whose key column carries no model class
  // The DBModel._registerModel method is called with the constructor
  const ctor = constructor as unknown as { _registerModel?: (name: string, cls: unknown) => void };
  if (typeof ctor._registerModel === 'function') {
    ctor._registerModel(modelName, constructor);
  }

  return constructor;
}

// ============================================
// Utility Functions
// ============================================

/**
 * Get column metadata from a model class
 * Useful for building tools and plugins
 * Uses cached _columnMeta property (faster than Reflect.getMetadata)
 * @internal
 */
export function getColumnMeta(
  modelClass: object
): Map<string, ColumnMeta> | undefined {
  // Fast path: use cached _columnMeta property (set by @model decorator)
  const cached = (modelClass as { _columnMeta?: Map<string, ColumnMeta> })._columnMeta;
  if (cached) {
    return cached;
  }
  // Fallback to Reflect.getMetadata for classes without @model decorator
  return Reflect.getMetadata(COLUMNS_KEY, modelClass);
}

/** Whether the declared type of a column says that its value is no list. A type that is not declared leaves it open. */
function isOneValue(meta: ColumnMeta): boolean {
  if (meta.sqlCast !== undefined) return !meta.sqlCast.endsWith('[]') && !meta.sqlCast.startsWith('json');
  return meta.oneValue === true;
}

/** Whether the declared type of a column is a text, or a UUID, which MySQL and SQLite hold as one. */
function isText(meta: ColumnMeta): boolean {
  return meta.sqlCast === 'uuid' || meta.text === true;
}

/** Whether `name` is a column of the model that holds a text ({@link isText}). @internal */
export function isTextColumn(modelClass: object, name: string): boolean {
  let texts = TEXT_COLUMNS.get(modelClass);
  if (texts === undefined) TEXT_COLUMNS.set(modelClass, (texts = new Set([...(getColumnMeta(modelClass)?.values() ?? [])].filter(isText).map((meta) => meta.columnName))));
  return texts.has(name);
}

const TEXT_COLUMNS = new WeakMap<object, ReadonlySet<string>>();

/** Whether `name` is a column of the model whose value is no list ({@link isOneValue}), or its table, which qualifies one. @internal */
export function isOneValueColumn(modelClass: object, name: string): boolean {
  for (const meta of getColumnMeta(modelClass)?.values() ?? []) if (meta.columnName === name) return isOneValue(meta);
  return ((modelClass as { TABLE_NAME?: string }).TABLE_NAME ?? '').split('.').includes(name);
}

/**
 * The declared SQL type of the column `name` of the model, by its column name alone (MySQL takes one in any case).
 * A `table` that qualifies the name is to be a table of the model. @internal
 */
export function columnSqlType(modelClass: object, name: string, table?: string): string | undefined {
  const { TABLE_NAME, UPDATE_TABLE_NAME } = modelClass as { TABLE_NAME?: string; UPDATE_TABLE_NAME?: string | null };
  if (table !== undefined && ![TABLE_NAME, UPDATE_TABLE_NAME].some((own) => own?.split('.').pop() === table)) return undefined;
  let types = COLUMN_TYPES.get(modelClass);
  if (types === undefined) COLUMN_TYPES.set(modelClass, (types = new Map([...(getColumnMeta(modelClass)?.values() ?? [])].map((meta) => [meta.columnName.toLowerCase(), meta.sqlCast]))));
  return types.get(name.toLowerCase());
}

const COLUMN_TYPES = new WeakMap<object, ReadonlyMap<string, string | undefined>>();

/** The models of each table, by the table name without its schema: for the columns of a joined table. */
const TABLE_MODELS = new Map<string, Set<object>>();

/**
 * The declared SQL type of the column `name` of a table that `join` joins, `table` (its name or alias) qualifying it where
 * something does; none unless the models of those tables that have the column declare the same. @internal
 */
export function joinedColumnType(join: string, name: string, table?: string): string | undefined {
  const joined = [...join.matchAll(/\bJOIN\s+[`"]?([\w$.]+)[`"]?(?:\s+(?:AS\s+)?(?!(?:ON|USING|INNER|LEFT|RIGHT|CROSS|JOIN|STRAIGHT_JOIN|NATURAL)\b)[`"]?(\w+))?/gi)]
    .map(([, full, alias]) => ({ table: full.split('.').pop()!, alias }))
    .filter((one) => table === undefined || one.table === table || one.alias === table);
  const types = joined.flatMap((one) => [...(TABLE_MODELS.get(one.table) ?? [])].flatMap((model) => {
    columnSqlType(model, name); // reads the types of the model
    const columns = COLUMN_TYPES.get(model)!;
    return columns.has(name.toLowerCase()) ? [columns.get(name.toLowerCase())] : [];
  }));
  return types.every((type) => type === types[0]) ? types[0] : undefined;
}

/**
 * Get all column names from a model class
 * @internal
 */
export function getModelColumnNames(modelClass: object): string[] {
  const meta = getColumnMeta(modelClass);
  if (!meta) return [];
  return Array.from(meta.values()).map((m) => m.columnName);
}

/**
 * Get all property names with @column decorator from a model class
 * @internal
 */
export function getModelPropertyNames(modelClass: object): string[] {
  const meta = getColumnMeta(modelClass);
  if (!meta) return [];
  return Array.from(meta.keys());
}

// ============================================
// Serialize Cache (Performance Optimization)
// ============================================

/** Cache for serialize function lookup maps (key: propName or columnName -> serialize fn) */
const serializeMapCache = new WeakMap<object, Map<string, SerializeFn>>();

/**
 * Get or build serialize function lookup map for a model class.
 * Cached for O(1) lookup per key instead of O(n) iteration.
 * @internal
 */
function getSerializeMap(modelClass: object): Map<string, SerializeFn> {
  let map = serializeMapCache.get(modelClass);
  if (!map) {
    map = new Map();
    // Use _columnMeta directly (faster than Reflect.getMetadata)
    const meta = (modelClass as { _columnMeta?: Map<string, ColumnMeta> })._columnMeta;
    if (meta) {
      for (const [propKey, m] of meta) {
        if (m.serialize) {
          map.set(propKey, m.serialize);
          if (m.columnName !== propKey) {
            map.set(m.columnName, m.serialize);
          }
        }
      }
    }
    serializeMapCache.set(modelClass, map);
  }
  return map;
}

// ============================================
// SQL Cast Cache (Performance Optimization)
// ============================================

/** Cache for sqlCast lookup maps (key: propName or columnName -> sqlCast string) */
const sqlCastMapCache = new WeakMap<object, Map<string, string>>();

/**
 * Get or build sqlCast lookup map for a model class.
 * Returns a map of column/property names to their SQL cast types.
 * Cached for O(1) lookup per key.
 * @internal
 */
export function getSqlCastMap(modelClass: object): Map<string, string> {
  let map = sqlCastMapCache.get(modelClass);
  if (!map) {
    map = new Map();
    const meta = (modelClass as { _columnMeta?: Map<string, ColumnMeta> })._columnMeta;
    if (meta) {
      for (const [propKey, m] of meta) {
        if (m.sqlCast) {
          map.set(propKey, m.sqlCast);
          if (m.columnName !== propKey) {
            map.set(m.columnName, m.sqlCast);
          }
        }
      }
    }
    sqlCastMapCache.set(modelClass, map);
  }
  return map;
}

/**
 * Serialize a record's values for database insertion/update.
 * Applies the serialize function defined in column decorators.
 * Uses cached lookup map for O(1) per-key performance.
 * @param modelClass - The model class with column metadata
 * @param record - The record to serialize
 * @param typeCast - Optional driver type cast helper for driver-specific serialization
 * @returns Serialized record — a new object when any value was serialized; the input is never
 *   mutated (callers such as the batch INSERT keep the input alongside the result as `rawRecords`)
 */
export function serializeRecord(
  modelClass: object,
  record: Record<string, unknown>,
  typeCast?: DriverTypeCast
): Record<string, unknown> {
  const serializeMap = getSerializeMap(modelClass);

  // Fast path: no serializers defined
  if (serializeMap.size === 0) {
    return record;
  }

  // Copy on the first serialized key, so a record with no serialized column costs nothing.
  let result = record;
  for (const key of Object.keys(record)) {
    const serialize = serializeMap.get(key);
    const value = record[key];
    // An SQL value is no value of the type of the column: it is written as SQL
    if (serialize && !(value instanceof DBToken)) {
      if (result === record) {
        result = { ...record };
      }
      result[key] = serialize(value, typeCast);
    }
  }

  return result;
}
