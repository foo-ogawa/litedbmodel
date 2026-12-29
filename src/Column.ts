/**
 * litedbmodel - Column Type Definition
 *
 * Provides type-safe column references as callable functions with condition builder methods.
 * Column instances are callable - calling them returns the column name as a string,
 * which can be used as computed property keys in object literals.
 *
 * @example
 * ```typescript
 * // Call to get column name for computed property key
 * await User.findAll({ [User.id()]: 1 });
 *
 * // Use condition builder methods (spread syntax)
 * await User.findAll({ ...User.id.eq(1) });
 *
 * // Template literal also works
 * await User.findAll({ [`${User.id} > ?`]: 10 });
 * ```
 */

import { DBNoValue, DBArrayValue, dbTupleIn, DBCast, DBCastArray, DBToken, DBTupleIn, asNoValue, isPlainObject, listAsValue, replacePlaceholders } from './DBValues';
import { type SqlFragment, type SqlTypedFragment, type SqlCondition, isSqlTypedFragment, isAnySqlFragment, assertNoFragment, columnNamed, columnsOf } from './SqlFragment';
import { comparedWith, countPlaceholders, listsIn, placedIn, putCondition, type Compared, type ConditionObject, type ConditionValue } from './DBConditions';
import type { DriverTypeCast } from './drivers/types';
import { isDatetime } from './drivers/pg-array-type';
import { DBExactList, DBExactLists, asBound, asTimes, exactTuples, isDecimalType, isExactList, itemsOf } from './drivers/MysqlHelper';

// ============================================
// OrderColumn Class (Type-safe ORDER BY)
// ============================================

/** 
 * Sort direction for ORDER BY 
 * @internal
 */
export type SortDirection = 'ASC' | 'DESC';

/** 
 * NULLS position for ORDER BY
 * @internal
 */
export type NullsPosition = 'FIRST' | 'LAST' | null;

/**
 * Type-safe ORDER BY column reference.
 * Returned by `Column.desc()`, `Column.asc()` methods.
 *
 * @typeParam ModelType - The model class this column belongs to
 *
 * @example
 * ```typescript
 * // Single column
 * User.created_at.desc()
 *
 * // Multiple columns
 * [User.name.asc(), User.created_at.desc()]
 *
 * // With NULLS position
 * User.updated_at.descNullsLast()
 * ```
 * 
 * @internal
 */
export class OrderColumn<ModelType = unknown> {
  /** Brand for type discrimination */
  readonly _brand = 'OrderColumn' as const;

  constructor(
    /** The database column name */
    public readonly columnName: string,
    /** The model class name (for debugging) */
    public readonly modelName: string,
    /** Sort direction */
    public readonly direction: SortDirection,
    /** NULLS position */
    public readonly nulls: NullsPosition = null
  ) {}

  /**
   * Convert to SQL ORDER BY string
   */
  toString(): string {
    let result = `${this.columnName} ${this.direction}`;
    if (this.nulls) {
      result += ` NULLS ${this.nulls}`;
    }
    return result;
  }

  /** Phantom type for model association (compile-time only) */
  readonly __model?: ModelType;
}

/**
 * Type guard to check if a value is an OrderColumn instance.
 * @internal
 */
export function isOrderColumn(value: unknown): value is OrderColumn {
  return value instanceof OrderColumn || (
    typeof value === 'object' &&
    value !== null &&
    '_brand' in value &&
    (value as { _brand: string })._brand === 'OrderColumn'
  );
}

/**
 * OrderColumn type for a specific model.
 * Used for type-safe ORDER BY constraints.
 * @internal
 */
export type OrderColumnOf<Model> = OrderColumn<Model>;

/**
 * Type-safe ORDER BY specification (no raw strings allowed).
 * Use for DEFAULT_ORDER and relation order parameters.
 * @internal
 */
export type OrderSpec = OrderColumn | OrderColumn[];

/**
 * Convert OrderColumn or OrderColumn array to SQL string.
 * @internal
 */
export function orderToString(order: OrderSpec | string | null | undefined): string | undefined {
  if (!order) return undefined;
  if (typeof order === 'string') return order;
  if (Array.isArray(order)) {
    return order.map(o => o.toString()).join(', ');
  }
  return order.toString();
}

// ============================================
// Column Interface (Callable Function + Methods)
// ============================================

/**
 * Type-safe column reference as a callable function.
 *
 * @typeParam ValueType - The TypeScript type of the column value
 * @typeParam ModelType - The model class this column belongs to (for relation type safety)
 *
 * - Call `User.id()` to get the column name as a string (for computed property keys)
 * - Use methods like `User.id.eq(1)` for condition builders
 * - Use in template literals: `${User.id}` (calls toString())
 */
export interface Column<ValueType = unknown, ModelType = unknown> {
  /** Call to get column name as string (for computed property keys) */
  (): string;

  /** The database column name */
  readonly columnName: string;

  /** The property name on the model class (may differ from columnName) */
  readonly propertyName: string;

  /** The database table name */
  readonly tableName: string;

  /** The model class name (for debugging and static analysis) */
  readonly modelName: string;

  /**
   * The model `@model` made this column for — what a relation's key column names as its target. Class
   * names are not unique, so `modelName` does not identify it. Absent on a bare `createColumn` column.
   * @internal
   */
  readonly modelClass?: object;

  /** Brand for type discrimination - enables static analysis to distinguish from regular variables */
  readonly _brand: 'Column';

  /** SQL type for automatic casting in conditions (e.g., 'uuid') */
  readonly sqlCast?: string;

  /** The declared type says that a value of the column is no list. @internal */
  readonly oneValue?: boolean;

  /** Whether the declared type says that the column holds a text (a UUID is one) @internal */
  readonly text?: boolean;

  /** The column family's serializer: a condition value binds exactly as a written value does */
  readonly serialize?: (value: unknown, typeCast?: DriverTypeCast) => unknown;

  /** Phantom type for model association (compile-time only, not used at runtime) */
  readonly __model?: ModelType;

  // ============================================
  // Condition Builder Methods
  // ============================================

  /**
   * Equal condition (column = value)
   * @example User.id.eq(1) → { id: 1 }
   */
  eq(value: ValueType): Record<string, ValueType | DBCast>;

  /**
   * Not equal condition (column != value)
   * @example User.status.ne('deleted') → { 'status != ?': 'deleted' }
   */
  ne(value: ValueType): Record<string, ValueType | DBCast>;

  /**
   * Greater than condition (column > value)
   * @example User.age.gt(18) → { 'age > ?': 18 }
   */
  gt(value: ValueType): Record<string, ValueType | DBCast>;

  /**
   * Greater than or equal condition (column >= value)
   * @example User.age.gte(18) → { 'age >= ?': 18 }
   */
  gte(value: ValueType): Record<string, ValueType | DBCast>;

  /**
   * Less than condition (column < value)
   * @example User.age.lt(65) → { 'age < ?': 65 }
   */
  lt(value: ValueType): Record<string, ValueType | DBCast>;

  /**
   * Less than or equal condition (column <= value)
   * @example User.age.lte(65) → { 'age <= ?': 65 }
   */
  lte(value: ValueType): Record<string, ValueType | DBCast>;

  /**
   * LIKE condition (column LIKE pattern)
   * @example User.name.like('%test%') → { 'name LIKE ?': '%test%' }
   */
  like(pattern: string): Record<string, string>;

  /**
   * NOT LIKE condition (column NOT LIKE pattern)
   * @example User.name.notLike('%test%') → { 'name NOT LIKE ?': '%test%' }
   */
  notLike(pattern: string): Record<string, string>;

  /**
   * ILIKE condition (case-insensitive LIKE, PostgreSQL specific)
   * @example User.name.ilike('%TEST%') → { 'name ILIKE ?': '%TEST%' }
   */
  ilike(pattern: string): Record<string, string>;

  /**
   * BETWEEN condition (column BETWEEN from AND to)
   * @example User.age.between(18, 65) → { 'age BETWEEN ? AND ?': [18, 65] }
   */
  between(from: ValueType, to: ValueType): Record<string, [ValueType, ValueType]>;

  /**
   * IN condition (column IN (values))
   * An empty list matches no row.
   * @example User.status.in(['active', 'pending']) → { 'status IN (?)': DBArrayValue }
   */
  in(values: ValueType[]): Record<string, DBArrayValue | DBCastArray>;

  /**
   * NOT IN condition (column NOT IN (values))
   * @example User.status.notIn(['deleted', 'banned'])
   */
  notIn(values: ValueType[]): Record<string, ValueType[] | DBCastArray>;

  /**
   * IS NULL condition
   * @example User.deleted_at.isNull() → { 'deleted_at IS NULL': true }
   */
  isNull(): Record<string, true>;

  /**
   * IS NOT NULL condition
   * @example User.email.isNotNull() → { 'email IS NOT NULL': true }
   */
  isNotNull(): Record<string, true>;

  // ============================================
  // Order By Helpers (return OrderColumn for type safety)
  // ============================================

  /**
   * Ascending order
   * @example User.created_at.asc() → OrderColumn('created_at', 'ASC')
   */
  asc(): OrderColumn<ModelType>;

  /**
   * Descending order
   * @example User.created_at.desc() → OrderColumn('created_at', 'DESC')
   */
  desc(): OrderColumn<ModelType>;

  /**
   * Ascending order with NULLS FIRST
   * @example User.updated_at.ascNullsFirst() → OrderColumn with NULLS FIRST
   */
  ascNullsFirst(): OrderColumn<ModelType>;

  /**
   * Ascending order with NULLS LAST
   * @example User.updated_at.ascNullsLast() → OrderColumn with NULLS LAST
   */
  ascNullsLast(): OrderColumn<ModelType>;

  /**
   * Descending order with NULLS FIRST
   * @example User.updated_at.descNullsFirst() → OrderColumn with NULLS FIRST
   */
  descNullsFirst(): OrderColumn<ModelType>;

  /**
   * Descending order with NULLS LAST
   * @example User.updated_at.descNullsLast() → OrderColumn with NULLS LAST
   */
  descNullsLast(): OrderColumn<ModelType>;

  // ============================================
  // String Conversion
  // ============================================

  /**
   * Returns column name (for template literals)
   * @example `${User.id}` → 'id'
   */
  toString(): string;
}

// ============================================
// Column Factory Function
// ============================================

/**
 * Create a callable Column instance.
 *
 * @typeParam ValueType - The TypeScript type of the column value
 * @typeParam ModelType - The model class this column belongs to
 * @param columnName - The database column name
 * @param tableName - The database table name
 * @param modelName - The model class name (for debugging)
 * @param propertyName - The property name on the model (defaults to columnName)
 * @param sqlCast - SQL type for automatic casting in conditions (e.g., 'uuid')
 * @param serialize - The column family's serializer, applied to a condition value before it binds
 * @param oneValue - Whether the declared type says that a value of the column is no list
 * @param text - Whether the declared type says that the column holds a text
 * @returns A callable Column function with condition builder methods
 *
 * @example
 * ```typescript
 * const id = createColumn<number, User>('id', 'users', 'User');
 *
 * // As computed property key
 * const conditions = { [id()]: 1 };
 *
 * // With condition builder
 * const conditions = { ...id.eq(1) };
 * ```
 * 
 * @internal
 */
export function createColumn<ValueType, ModelType = unknown>(
  columnName: string,
  tableName: string,
  modelName: string,
  propertyName?: string,
  sqlCast?: string,
  serialize?: (value: unknown, typeCast?: DriverTypeCast) => unknown,
  oneValue?: boolean,
  text?: boolean
): Column<ValueType, ModelType> {
  // The callable function itself - returns column name as string
  const fn = function (): string {
    return columnName;
  } as Column<ValueType, ModelType>;

  // Property name defaults to column name if not provided
  const propName = propertyName ?? columnName;

  // Add readonly properties
  Object.defineProperty(fn, 'columnName', {
    value: columnName,
    writable: false,
    enumerable: true,
  });
  Object.defineProperty(fn, 'propertyName', {
    value: propName,
    writable: false,
    enumerable: true,
  });
  Object.defineProperty(fn, 'tableName', {
    value: tableName,
    writable: false,
    enumerable: true,
  });
  Object.defineProperty(fn, 'modelName', {
    value: modelName,
    writable: false,
    enumerable: true,
  });
  Object.defineProperty(fn, '_brand', {
    value: 'Column',
    writable: false,
    enumerable: true,
  });
  Object.defineProperty(fn, 'sqlCast', {
    value: sqlCast,
    writable: false,
    enumerable: true,
  });
  Object.defineProperty(fn, 'oneValue', { value: oneValue });
  Object.defineProperty(fn, 'text', { value: text });
  Object.defineProperty(fn, 'serialize', {
    value: serialize,
    writable: false,
    enumerable: false,
  });
  // __model is a phantom type - not set at runtime, only used for TypeScript type checking

  // Condition builder methods - wrap with DBCast if sqlCast is specified
  // A datetime takes the type of its column (see isDatetime)
  if (sqlCast && !isDatetime(sqlCast)) {
    // With type casting (e.g., UUID columns)
    fn.eq = (value: ValueType) => ({ [columnName]: new DBCast(value, sqlCast, '=') });
    fn.ne = (value: ValueType) => ({ [`${columnName} != ?`]: new DBCast(value, sqlCast, '!=') });
    fn.gt = (value: ValueType) => ({ [`${columnName} > ?`]: new DBCast(value, sqlCast, '>') });
    fn.gte = (value: ValueType) => ({ [`${columnName} >= ?`]: new DBCast(value, sqlCast, '>=') });
    fn.lt = (value: ValueType) => ({ [`${columnName} < ?`]: new DBCast(value, sqlCast, '<') });
    fn.lte = (value: ValueType) => ({ [`${columnName} <= ?`]: new DBCast(value, sqlCast, '<=') });
    fn.in = (values: ValueType[]) => ({ [`${columnName} IN (?)`]: new DBCastArray(values, sqlCast) });
    fn.notIn = (values: ValueType[]) => ({ [`${columnName} NOT`]: new DBCastArray(values, sqlCast) });
  } else {
    // Without type casting (default behavior)
    fn.eq = (value: ValueType) => ({ [columnName]: value });
    fn.ne = (value: ValueType) => ({ [`${columnName} != ?`]: value });
    fn.gt = (value: ValueType) => ({ [`${columnName} > ?`]: value });
    fn.gte = (value: ValueType) => ({ [`${columnName} >= ?`]: value });
    fn.lt = (value: ValueType) => ({ [`${columnName} < ?`]: value });
    fn.lte = (value: ValueType) => ({ [`${columnName} <= ?`]: value });
    fn.in = (values: ValueType[]) => ({ [`${columnName} IN (?)`]: new DBArrayValue(values) });
    fn.notIn = (values: ValueType[]) => ({ [`${columnName} NOT IN (?)`]: values });
  }
  
  // String operations - no sqlCast needed (always string comparison)
  fn.like = (pattern: string) => ({ [`${columnName} LIKE ?`]: pattern });
  fn.notLike = (pattern: string) => ({
    [`${columnName} NOT LIKE ?`]: pattern,
  });
  fn.ilike = (pattern: string) => ({ [`${columnName} ILIKE ?`]: pattern });
  fn.between = (from: ValueType, to: ValueType) => ({
    [`${columnName} BETWEEN ? AND ?`]: [from, to] as [ValueType, ValueType],
  });
  fn.isNull = () => ({ [`${columnName} IS NULL`]: true });
  fn.isNotNull = () => ({ [`${columnName} IS NOT NULL`]: true });

  // Order by helpers - return OrderColumn for type safety
  fn.asc = () => new OrderColumn<ModelType>(columnName, modelName, 'ASC');
  fn.desc = () => new OrderColumn<ModelType>(columnName, modelName, 'DESC');
  fn.ascNullsFirst = () => new OrderColumn<ModelType>(columnName, modelName, 'ASC', 'FIRST');
  fn.ascNullsLast = () => new OrderColumn<ModelType>(columnName, modelName, 'ASC', 'LAST');
  fn.descNullsFirst = () => new OrderColumn<ModelType>(columnName, modelName, 'DESC', 'FIRST');
  fn.descNullsLast = () => new OrderColumn<ModelType>(columnName, modelName, 'DESC', 'LAST');

  // String conversion for template literals
  fn.toString = () => columnName;

  return fn;
}

// ============================================
// Type Guard
// ============================================

/**
 * Type guard to check if a value is a Column instance.
 *
 * @example
 * ```typescript
 * if (isColumn(value)) {
 *   console.log(value.columnName);
 * }
 * ```
 * 
 * @internal
 */
export function isColumn(value: unknown): value is Column {
  return (
    typeof value === 'function' &&
    '_brand' in value &&
    (value as { _brand: string })._brand === 'Column'
  );
}

// ============================================
// Utility Types for Auto-generating Column Types
// ============================================

/**
 * Auto-generate Column types from model instance properties.
 * Excludes functions and private properties (starting with _).
 * 
 * **Note:** Use `Model.asModel()` instead of manually using this type.
 * 
 * @typeParam T - The model instance type
 *
 * @example
 * ```typescript
 * @model('users')
 * class User extends DBModel {
 *   @column() id?: number;
 *   @column() name?: string;
 *   @column() is_active?: boolean;
 * }
 *
 * // Use asModel() to get type-safe Column references
 * const UserModel = User.asModel();
 *
 * // Now UserModel.id, UserModel.name work as Column references
 * await UserModel.find([[UserModel.name, 'John']]);
 * await UserModel.find([[UserModel.id, 1]]);
 * ```
 * 
 * @internal
 */
export type ColumnsOf<T> = {
  -readonly [K in keyof T as T[K] extends Function
    ? never
    : K extends `_${string}`
      ? never
      : K]-?: Column<NonNullable<T[K]>, T>;
};

/**
 * Extract the model type from a Column.
 * Useful for relation type constraints.
 *
 * @example
 * ```typescript
 * type UserModel = ModelOfColumn<typeof User.id>; // UserModel
 * ```
 * 
 * @internal
 */
export type ModelOfColumn<C> = C extends Column<unknown, infer M> ? M : never;

/**
 * Column type for a specific model.
 * Used in relation method signatures for type safety.
 *
 * @example
 * ```typescript
 * // Only accepts columns from User model
 * function process(col: ColumnOf<User>) { ... }
 * ```
 * 
 * @internal
 */
export type ColumnOf<Model> = Column<unknown, Model>;

/**
 * Helper to convert Column array to column names string array.
 * Useful for getPkeyColumns and similar methods.
 * @internal
 */
export function columnsToNames(columns: Column[]): string[] {
  return columns.map(c => c.columnName);
}

// ============================================
// Type-Safe Builder Classes for Dynamic CRUD
// ============================================

/**
 * Type-safe builder for update/create value pairs.
 * Use array literals for static values, builder for dynamic construction.
 *
 * @example
 * ```typescript
 * // Static values - use array literal directly (type-checked)
 * await User.create([
 *   [User.name, 'John'],
 *   [User.email, 'john@example.com'],
 * ]);
 *
 * // Dynamic construction - use Values builder
 * const updates = new Values<User>();
 * if (body.name) updates.add(User.name, body.name);
 * if (body.email) updates.add(User.email, body.email);
 * await User.update([[User.id, id]], updates.build());
 *
 * // Mixed: initial values + dynamic additions
 * const values = new Values<User>([
 *   [User.created_at, new Date()],
 * ]);
 * if (body.name) values.add(User.name, body.name);
 * await User.create(values.build());
 * ```
 * 
 * @category Column
 */
export class Values<Model> {
  private pairs: [Column<any, any>, unknown][] = [];

  /**
   * Create a Values builder, optionally with initial pairs.
   */
  constructor(initial?: readonly (readonly [Column<any, Model>, unknown])[]) {
    if (initial) {
      this.pairs = initial.map(([col, val]) => [col, val]);
    }
  }

  /**
   * Add a type-safe column-value pair.
   */
  add<V>(column: Column<V, Model>, value: V | null | undefined): this {
    this.pairs.push([column, value]);
    return this;
  }

  /**
   * Build the final array for use with update/create.
   */
  build(): readonly (readonly [Column<any, any>, unknown])[] {
    return this.pairs;
  }

  /**
   * Get the number of pairs.
   */
  get length(): number {
    return this.pairs.length;
  }
}

/**
 * Type-safe builder for query conditions.
 * Use array literals for static conditions, builder for dynamic construction.
 *
 * @example
 * ```typescript
 * // Static conditions - use array literal directly
 * const users = await User.find([
 *   [User.deleted, false],
 *   [User.is_active, true],
 * ]);
 *
 * // Dynamic construction - use Conditions builder
 * const where = new Conditions<User>();
 * where.add(User.deleted, false);
 * if (query.name) where.addRaw(`${User.name} LIKE ?`, `%${query.name}%`);
 * const users = await User.find(where.build());
 *
 * // Mixed: initial conditions + dynamic additions
 * const where = new Conditions<User>([
 *   [User.deleted, false],
 * ]);
 * if (query.active) where.add(User.is_active, true);
 * ```
 * 
 * @category Column
 */
export class Conditions<Model> {
  private conds: CondElement[] = [];

  /**
   * Create a Conditions builder, optionally with initial conditions.
   */
  constructor(initial?: Conds) {
    if (initial) {
      this.conds = [...initial];
    }
  }

  /**
   * Add a type-safe column equality condition.
   */
  add<V>(column: Column<V, Model>, value: V | null | undefined): this {
    this.conds.push([column, value] as Cond);
    return this;
  }

  /**
   * Add a raw condition with template literal (e.g., `${User.age} > ?`).
   */
  addRaw(condition: string, value?: unknown): this {
    if (value !== undefined) {
      this.conds.push([condition, value] as Cond);
    } else {
      this.conds.push([condition] as Cond);
    }
    return this;
  }

  /**
   * Add a type-safe sql-tagged condition.
   *
   * @example
   * ```typescript
   * const where = new Conditions<User>();
   * where.addSql(sql`${User.age} > ?`, 18);
   * where.addSql(sql`${User.deleted_at} IS NULL`);
   * ```
   */
  addSql<V>(fragment: SqlTypedFragment<V, Model>, value: V): this;
  addSql(fragment: SqlTypedFragment<any, Model>): this;
  addSql<V>(fragment: SqlTypedFragment<V, Model>, value?: V): this {
    if (value !== undefined) {
      this.conds.push([fragment, value] as unknown as Cond);
    } else {
      // Value-free condition (IS NULL, etc.) — push as direct SqlTypedFragment
      this.conds.push(fragment as unknown as CondElement);
    }
    return this;
  }

  /**
   * Add an OR condition group.
   */
  or(...condGroups: readonly Conds[]): this {
    this.conds.push({ _type: 'or', conditions: condGroups });
    return this;
  }

  /**
   * Build the final array for use with find/count/delete.
   */
  build(): Conds {
    return this.conds;
  }

  /**
   * Get the number of conditions.
   */
  get length(): number {
    return this.conds.length;
  }
}

// ============================================
// Type-Safe Tuple API
// ============================================

/**
 * Type-safe column-value pair tuple.
 * The value type V is inferred from the Column's value type.
 *
 * @example
 * ```typescript
 * // Type-safe: only accepts string for User.name
 * [User.name, 'John']      // ✅ OK
 * [User.name, 123]         // ❌ Type error
 * [User.is_active, true]   // ✅ OK
 * [User.is_active, 'yes']  // ❌ Type error
 * ```
 */
/**
 * A single Column-Value tuple with type checking.
 * The value must match the Column's generic type V.
 * @internal
 */
export type CV<C extends Column<any, any>> =
  C extends Column<infer V, any> ? readonly [C, V | null | undefined | SkipType] : never;

/**
 * Validate an array of column-value pairs at compile time.
 * Each element must have a value type matching its Column's value type.
 * Allows null/undefined for nullable fields, and SKIP for conditional fields.
 *
 * @example
 * ```typescript
 * // All pairs are type-checked:
 * await User.create([
 *   [User.name, 'John'],           // ✅ OK: string
 *   [User.age, 25],                // ✅ OK: number
 *   [User.bio, null],              // ✅ OK: null for nullable fields
 *   [User.email, body.email ?? SKIP], // ✅ OK: SKIP if undefined
 *   // [User.name, 123],           // ❌ Compile error (type mismatch)
 * ]);
 * ```
 * 
 * @internal
 */
export type CVs<T extends readonly (readonly [Column<any, any>, any])[]> = {
  [K in keyof T]: T[K] extends readonly [infer C, any]
    ? C extends Column<infer V, any>
      ? readonly [C, V | null | undefined | SkipType]
      : never
    : never;
};

// ============================================
// SKIP Sentinel Value
// ============================================

/**
 * Sentinel value to skip a field in create/update operations.
 * Use with conditional expressions to keep code as expressions instead of statements.
 *
 * @example
 * ```typescript
 * // Instead of:
 * const updates = new Values<User>();
 * if (body.name !== undefined) updates.add(User.name, body.name);
 * if (body.email !== undefined) updates.add(User.email, body.email);
 *
 * // You can write:
 * await User.update(conds, [
 *   [User.name, body.name ?? SKIP],
 *   [User.email, body.email ?? SKIP],
 * ]);
 * ```
 */
export const SKIP = Symbol.for('litedbmodel.SKIP');
export type SkipType = typeof SKIP;

/**
 * Fail when `value` is `SKIP` or a list that holds it: it leaves out a whole condition or column, and is no value to send.
 * @internal
 */
export function assertNoSkip(value: unknown, where: () => string): void {
  if (value === SKIP || (Array.isArray(value) && value.includes(SKIP))) {
    throw new Error(`litedbmodel: SKIP is not a value (${where()}): SKIP leaves out a whole condition, so build the list or params without it, or write the condition only when there is a value`);
  }
}

/**
 * Convert tuple pairs to a record object.
 * Filters out pairs where value is SKIP.
 * Used internally by create/update methods.
 * @internal
 */
export function pairsToRecord(
  pairs: readonly (readonly [Column<any, any>, unknown])[]
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [col, value] of pairs) {
    if (value !== SKIP) {
      assertNoSkip(value, () => `column ${col.tableName}.${col.columnName}`);
      assertNoFragment(value, () => col.columnName);
      result[col.columnName] = value;
    }
  }
  return result;
}

// ============================================
// Condition Tuple Types
// ============================================

/**
 * Single condition tuple (legacy, accepts any Column).
 * @deprecated Use CondOf<M> for type-safe conditions
 * @internal
 */
export type Cond = 
  | readonly [Column<any, any>, unknown]
  | readonly [Column<any, any>[], unknown[][]]  // Composite key IN: [[Col1, Col2], [[v1, v2], [v3, v4]]]
  | readonly [SqlTypedFragment<any, any>, unknown]  // sql tag tuple: [sql`${Col} > ?`, value]
  | readonly [string, unknown]
  | readonly [string];

/**
 * Extract instance type from a model class type.
 * If M is already an instance type, returns M unchanged.
 * @internal
 */
type ModelInstance<M> = M extends new (...args: any[]) => infer I ? I : M;

/**
 * Type-safe single condition tuple for a specific model.
 * - [Column, value] for equality conditions (Column must belong to model M)
 * - [string, value] for custom conditions with parameter
 * - [string] for conditions without parameter (IS NULL, etc.)
 *
 * @typeParam M - The model class type (typeof Model) or instance type (Model)
 *
 * @example
 * ```typescript
 * [User.id, 1]                      // id = 1
 * [`${User.name} LIKE ?`, '%test%'] // name LIKE '%test%'
 * [`${User.age} > ?`, 18]           // age > 18
 * [`${User.deleted_at} IS NULL`]    // deleted_at IS NULL (no value)
 * ```
 * 
 * @internal
 */
export type CondOf<M> = 
  | readonly [Column<any, ModelInstance<M>>, unknown]
  | readonly [Column<any, ModelInstance<M>>[], unknown[][]]  // Composite key IN
  | readonly [SqlTypedFragment<any, ModelInstance<M>>, unknown]  // Pattern A: sql tag tuple
  | readonly [string, unknown]
  | readonly [string];

/**
 * OR condition marker (legacy)
 * @deprecated Use OrCondOf<M> for type-safe OR conditions
 * @internal
 */
export interface OrCond {
  readonly _type: 'or';
  readonly conditions: readonly Conds[];
}

/**
 * Type-safe OR condition marker for a specific model.
 * @typeParam M - The model class type
 * @internal
 */
export interface OrCondOf<M> {
  readonly _type: 'or';
  readonly conditions: readonly CondsOf<M>[];
}

/**
 * Condition element (single condition, OR group, or SKIP) - legacy
 * @deprecated Use CondElementOf<M> for type-safe conditions
 * @internal
 */
export type CondElement = Cond | OrCond | SkipType | SqlCondition | SqlTypedFragment | SqlFragment;

/**
 * Type-safe condition element for a specific model.
 * @typeParam M - The model class type
 * @internal
 */
export type CondElementOf<M> =
  | CondOf<M>
  | OrCondOf<M>
  | SkipType
  | SqlCondition<ModelInstance<M>>    // Pattern B / value-free condition
  | SqlTypedFragment<any, ModelInstance<M>>  // Value-free condition (IS NULL)
  | SqlFragment;                      // General sql fragment as condition

/**
 * Array of condition elements (legacy).
 * @deprecated Use CondsOf<M> for type-safe conditions
 * @internal
 */
export type Conds = readonly CondElement[];

/**
 * Type-safe array of condition elements for a specific model.
 * Use SKIP to conditionally exclude conditions.
 *
 * @typeParam M - The model class type
 *
 * @example
 * ```typescript
 * await User.find([
 *   [User.deleted, false],
 *   [`${User.name} LIKE ?`, query.name ? `%${query.name}%` : SKIP],
 *   query.role ? User.or([[User.role, 'admin']], [[User.role, 'mod']]) : SKIP,
 * ]);
 * ```
 * 
 * @internal
 */
export type CondsOf<M> = readonly CondElementOf<M>[];

/**
 * Create a type-safe OR condition.
 * Use `Model.or()` instead of calling this directly.
 * @internal
 */
export function createOrCond<M>(condGroups: readonly CondsOf<M>[]): OrCondOf<M> {
  return { _type: 'or', conditions: condGroups };
}

/**
 * Check if a condition element is an OR condition
 * @internal
 */
export function isOrCond(cond: CondElement | CondElementOf<any>): cond is OrCond | OrCondOf<any> {
  return typeof cond === 'object' && cond !== null && '_type' in cond && cond._type === 'or';
}

/**
 * Bind a condition value the way the column's family writes it (`typeCast` is the driver's), so a
 * value matches what a create / update stored — a `Date` on a `@column.datetime()` column included.
 * An array is an IN list: each element binds on its own. `undefined` stays itself: written as NULL, it would name
 * every row whose column is null.
 * @internal
 */
export function serializeCondValue(col: Column<any, any>, value: unknown, typeCast?: DriverTypeCast): unknown {
  // A text, a number and the like is no list, no object, no SQL and no SKIP: it is only written as the column stores it
  if (value === null || value === undefined || (typeof value !== 'object' && typeof value !== 'function' && typeof value !== 'symbol')) {
    return value === undefined ? value : asCompared(col, col.serialize === undefined ? value : col.serialize(value, typeCast), typeCast);
  }
  assertNoSkip(value, () => `column ${col.tableName}.${col.columnName}`);
  assertNoFragment(value, () => col.columnName);
  const serialize = col.serialize;
  // An SQL value is no value of the column's type: it stays as it is
  const one = (v: unknown): unknown => {
    if (typeof v === 'function') throw asNoValue(v, col.columnName);
    return serialize === undefined || v instanceof DBToken ? v : serialize(v, typeCast);
  };
  const bound = Array.isArray(value) ? value.map(one) : one(value);
  return asCompared(col, assertOneEach(bound, col.columnName, typeCast, () => col.oneValue === true), typeCast);
}

/**
 * `value` that `=` or IN compares with `col`, as MySQL compares it with the column. It compares a text with a number as
 * numbers, where `'abc'` is 0: a number or a boolean for a column of texts is sent as the text it is stored as there. It
 * compares a list that holds a text with a column of numbers as DOUBLEs: see {@link exactList}.
 * @internal
 */
export function asCompared(col: Column<any, any>, value: unknown, typeCast: DriverTypeCast | undefined): unknown {
  if (typeCast?.driverName !== 'mysql') return value;
  return col.text === true ? textOf(value) : listOf(value, col.sqlCast);
}

/** A list that IN compares with a column of `sqlCast`: as written, or by `dbIn()` and the like. */
function listOf(value: unknown, sqlCast: string | undefined): unknown {
  const values = itemsOf(value);
  return isExactList(values, sqlCast) ? new DBExactList(values) : value;
}

/** Whether `value` is a text, or holds one. */
function hasText(value: unknown): boolean {
  if (typeof value === 'string') return true;
  const list = value instanceof DBToken ? value.value : value;
  return Array.isArray(list) ? list.some(hasText) : typeof list === 'string';
}

/** `value` as MySQL writes it in a column of texts: an exponent has no `+`, and one of -15 or more is written out. */
function numberText(value: number | bigint): string {
  const text = String(value);
  const [, sign, digits, fraction = '', plus, exponent] = /^(-?)(\d)(?:\.(\d+))?e([+-])(\d+)$/.exec(text) ?? [];
  if (plus === undefined) return text;
  if (plus === '+') return text.replace('+', '');
  return Number(exponent) > 15 ? text : `${sign}0.${'0'.repeat(Number(exponent) - 1)}${digits}${fraction}`;
}

const TEXT_TYPE = /^(?:text|uuid|(?:var)?char)/i;

function textOf(value: unknown): unknown {
  if (typeof value === 'number' || typeof value === 'bigint') return numberText(value);
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (Array.isArray(value)) {
    // Most lists are of texts already, and may be long
    for (const v of value) if (typeof v !== 'string') return value.map(textOf);
    return value;
  }
  if (value instanceof DBArrayValue) return new DBArrayValue((value.value as unknown[]).map(textOf));
  if (value instanceof DBToken && value.constructor === DBToken) return new DBToken(textOf(value.value), value.operator);
  // MySQL is sent the value of a cast without the cast
  if (value instanceof DBCast && TEXT_TYPE.test(value.sqlType)) return new DBCast(textOf(value.value), value.sqlType, value.operator);
  if (value instanceof DBCastArray && TEXT_TYPE.test(value.sqlType)) return new DBCastArray(textOf(value.value) as unknown[], value.sqlType);
  return value;
}

const isNumberOrBoolean = (value: unknown): boolean => {
  const v = value instanceof DBCast ? value.value : valueOf(value);
  return typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean' || (v instanceof DBArrayValue || v instanceof DBCastArray ? (v.value as unknown[]).some(isNumberOrBoolean) : false);
};

/** The column a key without a `?` is, and what qualifies it. */
function wholeKey(text: string): Compared {
  const parts = text.replace(/[`"]/g, '').split('.');
  return { count: 1, runs: [{ name: parts[parts.length - 1], table: parts[parts.length - 2], end: 1 }] };
}

/** {@link asCompared} of the values of the condition `text`: each `?` takes the one of the column it is compared with. `built` is what `sql` made of it. */
function asComparedIn(value: unknown, text: string, typeCast: DriverTypeCast | undefined, isOneValue: ((column: string, text?: boolean) => boolean) | undefined, built: unknown, columnType: ColumnType | undefined): unknown {
  if (typeCast?.driverName !== 'mysql') return value;
  if (!(value instanceof DBTupleIn) && !(Array.isArray(value) ? value.some(isNumberOrBoolean) : isNumberOrBoolean(value)) && !hasText(value)) return value;
  const isText = (name: string | undefined): boolean => name !== undefined && (columnNamed(built, name)?.text ?? isOneValue?.(name, true)) === true;
  const typeOf = (name: string | undefined, table: string | undefined): string | undefined => {
    if (name === undefined) return undefined;
    // A table that qualifies the name says which of the columns of that name it is
    const given = table === undefined ? columnNamed(built, name) : columnsOf(built).find((col) => col.columnName === name && col.tableName.split('.').pop() === table);
    return given ? given.sqlCast : columnType?.(name, table);
  };
  if (value instanceof DBTupleIn) return exactTuples(value, value.columns.map((name) => { const parts = name.split('.'); return typeOf(parts.pop(), parts.pop()); }));
  // A key without a `?` is the column itself
  if (!text.includes('?')) {
    const [{ name, table }] = wholeKey(text).runs;
    return isText(name) ? textOf(value) : asTimes(listOf(value, typeOf(name, table)), typeOf(name, table));
  }
  const { count, runs } = comparedWith(text);
  const placed = placedIn(text);
  /** The value of the `?` at `i`, as it is compared there. */
  const sentAt = (v: unknown, i: number): unknown => (placed[i] !== undefined && isText(placed[i].name) ? textOf(v) : v);
  const given = !Array.isArray(value) || count === 1 ? [value] : value;
  const sent = given.map(sentAt);
  // MySQL compares a DECIMAL between a text and a number as DOUBLEs
  let start = 0;
  for (const { name, table, between, end } of runs) {
    const bounds = given.slice(start, end);
    if (between && bounds.some((v) => typeof v === 'string') && bounds.some((v) => typeof v !== 'string') && isDecimalType(typeOf(name, table))) {
      for (let i = start; i < end; i++) sent[i] = asBound(given[i]);
    }
    start = end;
  }
  // Times with offsets among several `?` of one column, or in the list of one
  let from = 0;
  for (const { name, table, end } of runs) {
    const type = isText(name) ? undefined : typeOf(name, table);
    if (type === 'timestamp') {
      const times = end - from > 1 ? asTimes(sent.slice(from, end), type) as unknown[] : [asTimes(sent[from], type)];
      times.forEach((time, i) => { sent[from + i] = time; });
    }
    from = end;
  }
  const lists = listsIn(text).filter(({ name, table, first, end }) => !isText(name) && isExactList(sent.slice(first, end).flatMap(itemsOf), typeOf(name, table)));
  if (lists.length > 0 && sent.length === count) return new DBExactLists(sent, lists);
  if (sent.every((v, i) => v === given[i])) return value;
  return given === value ? sent : sent[0];
}

/** The declared SQL type of the column `name` of the model of the statement, qualified by `table` where something does. @internal */
export type ColumnType = (name: string, table?: string) => string | undefined;

/** The value a bare token holds: one value, whatever its operator. Any other value is itself. */
const valueOf = (v: unknown): unknown => (v instanceof DBToken && v.constructor === DBToken ? v.value : v);

/**
 * `value` of the condition `place`, whose list has one value for each `?`. mysql2 writes a list among them as its elements,
 * which would be more values of the condition; SQLite and PostgreSQL compare a column with the text of the list, which is
 * right for a column of an array or JSON type only (`oneValue` says that it is of another one). An object is compared as its
 * text likewise, and a function is a value of no column.
 * @internal
 */
export function assertOneEach(value: unknown, place: string, typeCast?: DriverTypeCast, oneValue?: () => boolean): unknown {
  if (value instanceof DBTupleIn) value.tuples.forEach((tuple) => assertOneEach(tuple, place, typeCast, oneValue));
  const list = value instanceof DBToken ? value.value : value;
  // A text, a number and the like is one value, and most values are
  if (list === null || (typeof list !== 'object' && typeof list !== 'function')) return value;
  assertNoFragment(list, () => place);
  // The value of a bare token is one value; the list of `dbIn()`, and one written as it is, is a value each
  const each = Array.isArray(list) && valueOf(value) === value ? list : [list];
  for (const given of each) {
    if (given === null || (typeof given !== 'object' && typeof given !== 'function')) continue;
    const v = valueOf(given);
    const isList = Array.isArray(v);
    if (typeof v === 'function' || (isList && typeCast?.driverName === 'mysql') || ((isList || isPlainObject(v)) && oneValue?.() === true)) throw asNoValue(v, place);
  }
  return value;
}

/** `values` of the several `?` of the condition `text`, none a list where its columns have none: only mysql2 writes one, for `IN (?)`. */
function assertOneInEach(values: unknown, text: string, typeCast: DriverTypeCast | undefined, oneValue: () => boolean): unknown {
  assertNoFragment(values, () => text);
  if (!Array.isArray(values)) return values;
  const given = values.map(valueOf);
  const wrong = given.find((v) => typeof v === 'function' || (isPlainObject(v) && oneValue()));
  if (wrong !== undefined) throw asNoValue(wrong, text);
  if (!given.some(Array.isArray) || !oneValue()) return values;
  const before = replacePlaceholders(text, () => '\0').split('\0');
  given.forEach((value, i) => {
    const inList = typeCast?.driverName === 'mysql' && /\bIN\s*\([^()]*$/i.test(before.slice(0, i + 1).join('?'));
    if (Array.isArray(value) && !inList) throw listAsValue(text);
  });
  return values;
}

/**
 * Whether every column that the condition `text` names has values that are no lists. Any other word leaves it open. A column
 * that `sql` was given (`columns`) is that one, also of another model; any other name is one of the model of the statement.
 */
function namesOneValues(text: string, isOneValue: ((column: string, text?: boolean) => boolean) | undefined, columns: readonly Column<any, any>[]): boolean {
  const names = (text.match(/'[^']*'|[\p{L}_][\p{L}\p{N}_$]*/gu) ?? []).filter((word) => !/^(?:AND|OR|NOT|IN|BETWEEN|LIKE|ILIKE|IS|NULL)$/i.test(word));
  return names.length > 0 && names.every((name) => {
    const given = columns.filter((col) => col.columnName === name);
    return given.length > 0 ? given.every((col) => col.oneValue === true) : isOneValue?.(name) === true || columns.some((col) => col.tableName.split('.').includes(name));
  });
}

/** The entry of a condition without a value. `true` is its value too, unless the text holds a `?` it would fill. */
function valueless(text: string): [string, unknown] {
  return [text, text.includes('?') ? new DBNoValue() : true];
}

/**
 * Convert a single condition to key-value pair.
 * Returns null if the condition should be skipped.
 */
function condToKeyValue(cond: Cond, typeCast?: DriverTypeCast, isOneValue?: (column: string, text?: boolean) => boolean, columnType?: ColumnType): [string, unknown] | null {
  if (cond.length === 1) {
    // No value condition like [${User.deleted_at} IS NULL]
    return valueless(cond[0] as string);
  }
  const [keyOrCol, value] = cond;
  // Skip if value is SKIP
  if (value === SKIP) {
    return null;
  }
  
  // Handle composite key IN condition: [[Col1, Col2], [[v1, v2], [v3, v4]]]
  if (Array.isArray(keyOrCol)) {
    const columns = keyOrCol as Column<any, any>[];
    const tuples = (value as unknown[][]).map(t => t.map((v, i) => {
      const bound = serializeCondValue(columns[i], v, typeCast);
      if (typeof bound === 'object' && bound !== null) assertOneEach([bound], columns[i].columnName, typeCast, () => columns[i].oneValue === true);
      return bound;
    }));
    const columnNames = columns.map(col => col.columnName);
    const rows = dbTupleIn(columnNames, tuples);
    return ['__tuple__', typeCast?.driverName === 'mysql' ? exactTuples(rows, columns.map((col) => col.sqlCast)) : rows];
  }

  // Handle SqlTypedFragment tuple: [sql`${Col} > ?`, value]
  const text = isSqlTypedFragment(keyOrCol) ? keyOrCol.sql : keyOrCol;
  if (typeof text === 'string') {
    // Of several `?`, each takes the value in its place, which is a list where the text has one
    const oneValue = () => namesOneValues(text, isOneValue, columnsOf(keyOrCol));
    const checked = countPlaceholders(text) > 1 ? assertOneInEach(value, text, typeCast, oneValue) : assertOneEach(value, text, typeCast, oneValue);
    return [text, asComparedIn(checked, text, typeCast, isOneValue, keyOrCol, columnType)];
  }
  
  // Column object - check if it has sqlCast
  const col = keyOrCol as Column<any, any>;
  const sqlCast = col.sqlCast;
  
  // Don't wrap if value is already a DBToken (e.g., dbIn, dbNull, DBCast, etc.)
  if (value instanceof DBToken) {
    const compared = asCompared(col, assertOneEach(value, col.columnName, typeCast, () => col.oneValue === true), typeCast);
    return [col.columnName, typeCast?.driverName === 'mysql' ? asTimes(compared, sqlCast) : compared];
  }
  const bound = serializeCondValue(col, value, typeCast);
  
  // A datetime takes the type of its column (see isDatetime), and null is IS NULL
  if (sqlCast && !isDatetime(sqlCast) && bound !== null) {
    // Wrap value with DBCast/DBCastArray for type casting
    if (Array.isArray(bound)) {
      return [col.columnName, new DBCastArray(bound, sqlCast)];
    }
    if (bound instanceof DBExactList) return [col.columnName, bound];
    return [col.columnName, new DBCast(bound, sqlCast, '=')];
  }
  
  return [col.columnName, typeCast?.driverName === 'mysql' ? asTimes(bound, sqlCast) : bound];
}

/**
 * Convert condition tuples to a ConditionObject.
 * Handles regular conditions, OR conditions, and SKIP.
 * @internal
 */
/**
 * Convert a SqlCondition/SqlFragment/SqlTypedFragment to key-value pair(s).
 * @internal
 */
function sqlFragmentToKeyValue(
  frag: SqlCondition | SqlFragment | SqlTypedFragment,
  typeCast?: DriverTypeCast,
  isOneValue?: (column: string, text?: boolean) => boolean,
  columnType?: ColumnType
): [string, unknown] | null {
  if (frag.params.length === 0) {
    // Value-free condition (e.g., IS NULL)
    return valueless(frag.sql);
  }
  // The lists of the template have one `?` for each value by now: a list that is left is one value, and stays one
  const [first] = frag.params;
  // An SQL value stays in the list: it goes where its `?` is
  const alone = frag.params.length === 1 && !Array.isArray(first) && !(first instanceof DBToken && !Array.isArray(first.value));
  const value = alone ? first : [...frag.params];
  const checked = assertOneEach(value, frag.sql, typeCast, () => namesOneValues(frag.sql, isOneValue, columnsOf(frag)));
  return [frag.sql, asComparedIn(checked, frag.sql, typeCast, isOneValue, frag, columnType)];
}

export function condsToRecord(
  conditions: Conds,
  typeCast?: DriverTypeCast,
  isOneValue?: (column: string, text?: boolean) => boolean,
  columnType?: ColumnType
): Record<string, unknown> {
  const result: ConditionObject = {};
  
  for (const cond of conditions) {
    // Skip SKIP elements
    if (cond === SKIP) {
      continue;
    }
    if (isOrCond(cond)) {
      const orGroups = cond.conditions.map(group => condsToRecord(group as Conds, typeCast, isOneValue, columnType));
      putCondition(result, '__or__', orGroups);
    } else if (isAnySqlFragment(cond)) {
      // Direct SqlCondition / SqlFragment / SqlTypedFragment as condition element
      const kv = sqlFragmentToKeyValue(cond, typeCast, isOneValue, columnType);
      if (kv !== null) {
        const [key, value] = kv;
        putCondition(result, key, value as ConditionValue);
      }
    } else {
      const kv = condToKeyValue(cond as Cond, typeCast, isOneValue, columnType);
      if (kv === null) continue;
      const [key, value] = kv;
      putCondition(result, key, value as ConditionValue);
    }
  }
  return result;
}
