/**
 * litedbmodel - Column Type Definition
 *
 * Provides type-safe column references as callable functions.
 * Column instances are callable - calling them returns the column name as a string,
 * which can be used as computed property keys in object literals.
 */

import { DBNoValue, DBArrayValue, DBBoolValue, DBListOfTable, DBParentRef, DBTupleIn, DBCast, DBCastArray, DBToken, nestedLists, comparedWith, conditionNames, ownColumn, type DBDynamicValue, type DBImmediateValue, type OtherTable } from './DBValues';
import { assertOneValue, assertValue, isListOrObject } from './one-value';
import { checkArgument, checkKeys, checkUse, checkValue, TAKEN_AS_THEY_ARE, type Family, type Use } from './value-types';
import { type SqlFragment, type SqlTypedFragment, type SqlCondition, isSqlTypedFragment, isAnySqlFragment, columnNamed, columnsOf, typedFragment } from './SqlFragment';
import type { DriverTypeCast } from './drivers/types';
import { castsConditionValue } from './drivers/pg-array-param';
import { formatLocalDate } from './TypeCast';
import { putCondition, type ConditionObject, type ConditionValue } from './DBConditions';
import { dialectFor, type DialectName } from './scp/dialect';

// ============================================
// OrderColumn Class (Type-safe ORDER BY)
// ============================================

/** 
 * Sort direction for ORDER BY 
 * @internal
 */
// @implements COND-3
export type SortDirection = 'ASC' | 'DESC';

/** 
 * NULLS position for ORDER BY
 * @internal
 */
// @implements COND-11
export type NullsPosition = 'FIRST' | 'LAST' | null;

/**
 * Type-safe ORDER BY column reference.
 * Returned by `Column.desc()`, `Column.asc()` methods.
 *
 * @typeParam ModelType - The model class this column belongs to
 *
 * @internal
 */
// @implements COND-3, MODEL-2, REL-3
export class OrderColumn<ModelType = unknown> {
  /** Brand for type discrimination */
  readonly _brand = 'OrderColumn' as const;

  // @implements COND-3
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
  // @implements COND-3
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
 * Type-safe ORDER BY specification (no raw strings allowed).
 * Use for DEFAULT_ORDER and relation order parameters.
 */
// @implements COND-3, MODEL-2, REL-3
export type OrderSpec = OrderColumn | OrderColumn[];

/**
 * Convert OrderColumn or OrderColumn array to SQL string.
 * @internal
 */
// @implements COND-3, COND-11
export function orderToString(order: OrderSpec | string | null | undefined, dialect: () => DialectName): string | undefined {
  if (!order || typeof order === 'string') return order || undefined;
  return (Array.isArray(order) ? order : [order])
    .map((o) => (o.nulls ? dialectFor(dialect()).orderByNulls(o.columnName, o.direction, o.nulls) : o.toString()))
    .join(', ');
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
 * - Use `asc()` / `desc()` (and the NULLS FIRST / LAST variants) to order by the column
 * - Use in template literals: `${User.id}` (calls toString())
 */
// @implements MODEL-1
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
  /** The declared type says that a value is no list and no object. @internal */
  readonly oneValue?: boolean;
  /** The `@column` family it is declared with, which says the values it takes. @internal */
  readonly family?: Family;

  /** Brand for type discrimination - enables static analysis to distinguish from regular variables */
  readonly _brand: 'Column';

  /** SQL type for automatic casting in conditions (e.g., 'uuid') */
  readonly sqlCast?: string;

  /** The column family's serializer: a condition value binds exactly as a written value does */
  readonly serialize?: (value: unknown, typeCast?: DriverTypeCast) => unknown;

  /** Phantom type for model association (compile-time only, not used at runtime) */
  readonly __model?: ModelType;

  // ============================================
  // Condition Builder Methods
  // ============================================

  /**
   * Equal condition (column = value)
   */
  eq(value: ValueType): Record<string, ValueType | DBCast>;

  /**
   * Not equal condition (column != value)
   */
  ne(value: ValueType): Record<string, ValueType | DBCast>;

  /**
   * Greater than condition (column > value)
   */
  gt(value: ValueType): Record<string, ValueType | DBCast>;

  /**
   * Greater than or equal condition (column >= value)
   */
  gte(value: ValueType): Record<string, ValueType | DBCast>;

  /**
   * Less than condition (column < value)
   */
  lt(value: ValueType): Record<string, ValueType | DBCast>;

  /**
   * Less than or equal condition (column <= value)
   */
  lte(value: ValueType): Record<string, ValueType | DBCast>;

  /**
   * LIKE condition (column LIKE pattern)
   */
  like(pattern: string): Record<string, string>;

  /**
   * NOT LIKE condition (column NOT LIKE pattern)
   */
  notLike(pattern: string): Record<string, string>;

  /**
   * ILIKE condition (case-insensitive LIKE, PostgreSQL specific)
   */
  ilike(pattern: string): Record<string, string>;

  /**
   * BETWEEN condition (column BETWEEN from AND to)
   */
  between(from: ValueType, to: ValueType): Record<string, [ValueType, ValueType]>;

  /**
   * IN condition (column IN (values))
   * Note: Arrays are automatically converted to IN clause by litedbmodel
   */
  in(values: ValueType[]): Record<string, DBArrayValue | DBCastArray>;

  /**
   * NOT IN condition (column NOT IN (values))
   */
  notIn(values: ValueType[]): Record<string, ValueType[] | DBCastArray>;

  /**
   * IS NULL condition
   */
  isNull(): Record<string, true>;

  /**
   * IS NOT NULL condition
   */
  isNotNull(): Record<string, true>;

  // ============================================
  // Order By Helpers (return OrderColumn for type safety)
  // ============================================

  /**
   * Ascending order
   */
  asc(): OrderColumn<ModelType>;

  /**
   * Descending order
   */
  desc(): OrderColumn<ModelType>;

  /**
   * Ascending order with NULLS FIRST
   */
  ascNullsFirst(): OrderColumn<ModelType>;

  /**
   * Ascending order with NULLS LAST
   */
  ascNullsLast(): OrderColumn<ModelType>;

  /**
   * Descending order with NULLS FIRST
   */
  descNullsFirst(): OrderColumn<ModelType>;

  /**
   * Descending order with NULLS LAST
   */
  descNullsLast(): OrderColumn<ModelType>;

  // ============================================
  // String Conversion
  // ============================================

  /**
   * Returns column name (for template literals)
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
 * @returns A callable Column
 *
 * @internal
 */
// @implements MODEL-1, COND-2, COND-3
export function createColumn<ValueType, ModelType = unknown>(
  columnName: string,
  tableName: string,
  modelName: string,
  propertyName?: string,
  sqlCast?: string,
  serialize?: (value: unknown, typeCast?: DriverTypeCast) => unknown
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
  Object.defineProperty(fn, 'serialize', {
    value: serialize,
    writable: false,
    enumerable: false,
  });
  // __model is a phantom type - not set at runtime, only used for TypeScript type checking

  // Condition builder methods - wrap with DBCast if the family casts its values. Each kind has a key of its own, so that
  // two kinds of one column are both kept in one object of conditions.
  if (castsConditionValue(sqlCast)) {
    // With type casting (e.g., UUID columns)
    fn.eq = (value: ValueType) => conditionOn(fn, columnName, new DBCast(value, sqlCast, '='));
    fn.ne = (value: ValueType) => conditionOn(fn, `${columnName} != ?`, new DBCast(value, sqlCast, '!='));
    fn.gt = (value: ValueType) => conditionOn(fn, `${columnName} > ?`, new DBCast(value, sqlCast, '>'));
    fn.gte = (value: ValueType) => conditionOn(fn, `${columnName} >= ?`, new DBCast(value, sqlCast, '>='));
    fn.lt = (value: ValueType) => conditionOn(fn, `${columnName} < ?`, new DBCast(value, sqlCast, '<'));
    fn.lte = (value: ValueType) => conditionOn(fn, `${columnName} <= ?`, new DBCast(value, sqlCast, '<='));
    fn.in = (values: ValueType[]) => conditionOn(fn, `${columnName} IN (?)`, new DBCastArray(values, sqlCast));
    fn.notIn = (values: ValueType[]) => conditionOn(fn, `${columnName} NOT IN (?)`, new DBCastArray(values, sqlCast));
  } else {
    // Without type casting (default behavior)
    fn.eq = (value: ValueType) => conditionOn(fn, columnName, value);
    fn.ne = (value: ValueType) => conditionOn(fn, `${columnName} != ?`, value);
    fn.gt = (value: ValueType) => conditionOn(fn, `${columnName} > ?`, value);
    fn.gte = (value: ValueType) => conditionOn(fn, `${columnName} >= ?`, value);
    fn.lt = (value: ValueType) => conditionOn(fn, `${columnName} < ?`, value);
    fn.lte = (value: ValueType) => conditionOn(fn, `${columnName} <= ?`, value);
    fn.in = (values: ValueType[]) => conditionOn(fn, `${columnName} IN (?)`, new DBArrayValue(values));
    fn.notIn = (values: ValueType[]) => conditionOn(fn, `${columnName} NOT IN (?)`, values);
  }
  
  // String operations - no sqlCast needed (always string comparison)
  fn.like = (pattern: string) => conditionOn(fn, `${columnName} LIKE ?`, pattern);
  fn.notLike = (pattern: string) => conditionOn(fn, `${columnName} NOT LIKE ?`, pattern);
  fn.ilike = (pattern: string) => conditionOn(fn, `${columnName} ILIKE ?`, pattern);
  fn.between = (from: ValueType, to: ValueType) => conditionOn(fn, `${columnName} BETWEEN ? AND ?`, [from, to] as [ValueType, ValueType]);
  fn.isNull = () => conditionOn(fn, `${columnName} IS NULL`, true);
  fn.isNotNull = () => conditionOn(fn, `${columnName} IS NOT NULL`, true);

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

/** The column whose method gave the value of a condition (`User.at.gt(date)`): a list, a Date, or what the library writes one as. */
// @implements SQL-2
const methodColumns = new WeakMap<object, Column<any, any>>();

/** The condition `text` on `col`, as a method of the column gives it. A list and a Date are copies: the ones given may be compared with other columns too. @internal */
// @implements COND-10, SQL-2
export function conditionOn<V>(col: Column<any, any>, text: string, value: V): Record<string, V> {
  const own = (Array.isArray(value) ? [...(value as unknown[])] : value instanceof Date ? new Date(value) : value) as V;
  if (typeof own === 'object' && own !== null) methodColumns.set(own, col);
  return { [text]: own };
}

/** The conditions of an object: one that a method of a column of another table than that of `model` gave is on that column. @internal */
// @implements COND-10, SQL-2
export function conditionsIn(conditions: CondObject, model: ColumnsHolder | undefined): [string | Column<any, any> | SqlTypedFragment, unknown][] {
  return Object.entries(conditions).map(([text, value]) => {
    const col = typeof value === 'object' && value !== null ? methodColumns.get(value) : undefined;
    return [col === undefined || otherTable(col, model) === undefined ? text : text === col.columnName ? col : typedFragment(text, col), value];
  });
}

// ============================================
// Type Guard
// ============================================

/** Is `value` a column of a model, such as `User.name`? */
// @implements COND-2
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
 * Excludes functions and what every model has.
 * 
 * **Note:** Use `Model.asModel()` instead of manually using this type.
 * 
 * @typeParam T - The model instance type
 *
 * @internal
 */
// @implements MODEL-1
export type ColumnsOf<T> = {
  -readonly [K in keyof T as T[K] extends Function
    ? never
    : K extends '_deferredContext'
      ? never
      : K]-?: Column<NonNullable<T[K]>, T>;
};

/**
 * Helper to convert Column array to column names string array.
 * Useful for getPkeyColumns and similar methods.
 * @internal
 */
// @implements CRUD-2, MODEL-2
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
 * @category Column
 */
// @implements COND-9
export class Values<Model> {
  private pairs: [Column<any, any>, unknown][] = [];

  /**
   * Create a Values builder, optionally with initial pairs.
   */
  // @implements COND-9
  constructor(initial?: readonly (readonly [Column<any, Model>, unknown])[]) {
    if (initial) {
      this.pairs = initial.map(([col, val]) => [col, val]);
    }
  }

  /**
   * Add a type-safe column-value pair.
   */
  // @implements COND-9
  add<V>(column: Column<V, Model>, value: WriteValue<TypeOfColumn<V>> | null | undefined | SkipType): this;
  add<V, X extends string | number | object | null | undefined | SkipType>(column: Column<V, Model>, value: X & (Widened<TypeOfColumn<V>, X> | null | undefined | SkipType)): this;
  add<X>(column: Column<any, Model>, value: Unchecked<X>): this;
  add(column: Column<any, Model>, value: unknown): this {
    this.pairs.push([column, value]);
    return this;
  }

  /**
   * Build the final array for use with update/create.
   */
  // @implements COND-9
  build(): readonly (readonly [Column<any, any>, unknown])[] {
    return this.pairs;
  }

  /**
   * Get the number of pairs.
   */
  // @implements COND-9
  get length(): number {
    return this.pairs.length;
  }
}

/**
 * Type-safe builder for query conditions.
 * Use array literals for static conditions, builder for dynamic construction.
 *
 * @category Column
 */
// @implements COND-9
export class Conditions<Model> {
  private conds: CondElement[] = [];

  /**
   * Create a Conditions builder, optionally with initial conditions.
   */
  // @implements COND-9
  constructor(initial?: Conds) {
    if (initial) {
      this.conds = [...initial];
    }
  }

  /**
   * Add a type-safe column equality condition. A list is an IN condition.
   */
  // @implements COND-9
  add<V>(column: Column<V, Model>, value: ComparedValue<TypeOfColumn<V>>): this;
  add<V, X extends string | number | object | null | undefined | SkipType>(column: Column<V, Model>, value: X & (Widened<TypeOfColumn<V>, X> | null | undefined | SkipType)): this;
  add<X>(column: Column<any, Model>, value: Unchecked<X>): this;
  add(column: Column<any, Model>, value: unknown): this {
    this.conds.push([column, value] as Cond);
    return this;
  }

  /**
   * Add a raw condition with template literal (e.g., `${User.age} > ?`).
   */
  // @implements COND-9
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
   */
  // @implements COND-9, COND-2
  addSql<V>(fragment: SqlTypedFragment<V, Model>, value: Exclude<ComparedValue<TypeOfColumn<V>>, undefined>): this;
  addSql<V, X extends string | number | object | null | SkipType>(fragment: SqlTypedFragment<V, Model>, value: X & (Widened<TypeOfColumn<V>, X> | null | SkipType)): this;
  addSql<X>(fragment: SqlTypedFragment<any, Model>, value: Unchecked<X>): this;
  addSql(fragment: SqlTypedFragment<any, Model>): this;
  addSql(fragment: SqlTypedFragment<any, Model>, value?: unknown): this {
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
  // @implements COND-9, COND-3
  or(...condGroups: readonly (Conds | CondObject)[]): this {
    this.conds.push({ _type: 'or', conditions: condGroups });
    return this;
  }

  /**
   * Build the final array for use with find/count/delete.
   */
  // @implements COND-9
  build(): Conds {
    return this.conds;
  }

  /**
   * Get the number of conditions.
   */
  // @implements COND-9
  get length(): number {
    return this.conds.length;
  }
}

/**
 * Validate an array of column-value pairs at compile time.
 * Each element must have a value type matching its Column's value type.
 * Allows null/undefined for nullable fields, and SKIP for conditional fields.
 *
 * @internal
 */
// @implements MODEL-1, COND-6, COL-4
export type CVs<T extends readonly unknown[]> = {
  [K in keyof T]: CheckedPair<T[K]>;
};

// The types below are not exported: a user's declarations print them expanded, with exported names only.

/** A value itself, or what a list of them holds. */
// @implements COL-4, COND-13
type Leaf<X> = X extends readonly (infer Y)[] ? Y : X;

/**
 * One `[column, value]` of a write, its value checked against its column; a union of pairs is checked member by member.
 * `symbol` is what `SKIP` is read as in a row an array method builds; no column value is a symbol.
 * A value whose type is not known (`PkeyResult.values`, a row of `execute()`) is taken as it is.
 */
// @implements COL-4, COND-13
type CheckedPair<P> = P extends readonly [infer C, infer X]
  ? unknown extends Leaf<X>
    ? P
    : C extends Column<infer V, any>
      ? readonly [C, WriteValue<V> | null | undefined | symbol]
      : never
  : never;

/** What `Conditions` compares a column of value type `V` with: what a write takes, or a list of those. */
// @implements COL-4, COND-13
type ComparedValue<V> = WriteValue<V> | null | undefined | SkipType | readonly (WriteValue<V> | null | undefined)[];

/**
 * What a value of type `X`, wider than the column's `V`, is taken as: `string` for a column of string literals, `number`
 * for one of number literals, and the same in the elements of a list and the fields of an object. So a value kept in a
 * variable, and a literal widened in the callback of `map`, are taken. A builder keeps the type of a literal given
 * itself, and refuses one outside the union; a condition and a row of a list widen it first, and take it.
 *
 * @internal
 */
// @implements COL-4, COND-13
export type Widened<V, X> = string extends X ? ([V] extends [string | null | undefined] ? string : never)
  : number extends X ? ([V] extends [number | null | undefined] ? number : never)
  : X extends readonly (infer Y)[] ? (V extends readonly (infer E)[] ? readonly (E | Widened<E, Y>)[] : never)
  : X extends object ? (V extends object ? { readonly [K in keyof V]: V[K] | Widened<V[K], K extends keyof X ? X[K] : never> } : never)
  : never;

/** A value of type `X` whose type is not known (`PkeyResult.values`, a row of `execute()`), and no other. */
// @implements COL-4, COND-13
type Unchecked<X> = X & (unknown extends Leaf<X> ? unknown : never);

/** `V` as the column gives it: a parameter of this type does not take part in inferring `V`. */
// @implements COL-4, COND-13
type TypeOfColumn<V> = [V][V extends unknown ? 0 : never];

/**
 * What a column ACCEPTS on write, given the type it READS BACK.
 *
 * A `@column.datetime()` column reads its own textual form and takes a `Date` too, which the driver's own serializer writes;
 * a `@column.decimal()` one takes a `bigint`. The type of a property does not say which family declares it, so to TypeScript
 * every column read as a string takes both: one of another family fails when it is given, before a statement is sent
 * ({@link checkValue}). An integer column takes a `number` that is an integer. Every column takes `dbNow()`, `dbRaw()` and `dbDynamic()`.
 *
 * @category Column
 */
// @implements COND-13, COL-3, COL-4
export type WriteValue<V> = V | DBImmediateValue | DBDynamicValue | (V extends string ? Date | bigint : V extends bigint ? number : never);

// ============================================
// SKIP Sentinel Value
// ============================================

/**
 * Leaves a value out: a write leaves the column as it is (an insert takes the database default), and a
 * condition is dropped. An `undefined` value is skipped in a write too; in a condition it matches no row.
 * Use with conditional expressions to keep code as expressions instead of statements.
 */
// @implements COND-6
export const SKIP = Symbol.for('litedbmodel.SKIP');
// @implements COND-6
export type SkipType = typeof SKIP;

/**
 * `SKIP` leaves out a whole condition or column. A `SKIP` that is only a value, or an item of a list, leaves out nothing
 * and must not reach the database.
 * @internal
 */
// @implements COND-6
export function holdsSkip(value: unknown): boolean {
  return value === SKIP || (Array.isArray(value) && value.includes(SKIP));
}

/** @internal */
// @implements COND-6
export function skipAsValue(place: string): Error {
  return new Error(
    `litedbmodel: SKIP is not a value (${place}): SKIP leaves out a whole condition, so build the list or params without it, or write the condition only when there is a value`
  );
}

/**
 * Convert tuple pairs to a record object.
 * Leaves out a pair whose value is SKIP or `undefined`: a column with no value given is not written.
 * Used internally by create/update methods.
 * @internal
 */
// @implements COND-6
export function pairsToRecord(
  pairs: readonly (readonly [Column<any, any>, unknown])[]
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [col, value] of pairs) {
    if (value !== SKIP && value !== undefined) {
      if (holdsSkip(value)) throw skipAsValue(`column ${col.tableName}.${col.columnName}`);
      assertValue(value, col.columnName);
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
// @implements COND-1, COND-2
export type Cond = 
  | readonly [Column<any, any>, unknown]
  | readonly [Column<any, any>[], (readonly unknown[])[] | symbol]  // Composite key IN (`symbol`: SKIP): [[Col1, Col2], [[v1, v2], [v3, v4]]]
  | readonly [SqlTypedFragment<any, any>, unknown]  // sql tag tuple: [sql`${Col} > ?`, value]
  | readonly [string, unknown]
  | readonly [string];

/**
 * Extract instance type from a model class type.
 * If M is already an instance type, returns M unchanged.
 * @internal
 */
// @implements COND-1
type ModelInstance<M> = M extends new (...args: any[]) => infer I ? I : M;

/**
 * Type-safe single condition tuple for a specific model.
 * - [Column, value] for equality conditions (Column must belong to model M)
 * - [string, value] for custom conditions with parameter
 * - [string] for conditions without parameter (IS NULL, etc.)
 *
 * @typeParam M - The model class type (typeof Model) or instance type (Model)
 *
 * @internal
 */
// @implements COND-1, COND-2
type CondOf<M> = 
  | readonly [Column<any, ModelInstance<M>>, unknown]
  | readonly [Column<any, ModelInstance<M>>[], (readonly unknown[])[] | symbol]  // Composite key IN (`symbol`: SKIP)
  // The same, written in place: the columns keep their order, so each value of a key is checked against its column, and
  // a row is read as a tuple (`[]`), so its length is checked
  | readonly [[Column<any, ModelInstance<M>>, ...Column<any, ModelInstance<M>>[]], (readonly unknown[] | [])[]]
  | readonly [SqlTypedFragment<any, ModelInstance<M>>, unknown]  // Pattern A: sql tag tuple
  | readonly [string, unknown]
  | readonly [string];

/**
 * OR condition marker (legacy)
 * @deprecated Use OrCondOf<M> for type-safe OR conditions
 * @internal
 */
// @implements COND-3
export interface OrCond {
  readonly _type: 'or';
  readonly conditions: readonly (Conds | CondObject)[];
}

/** What an OR condition of a model holds. Not exported: a user's declarations print it expanded. */
// @implements COL-4, COND-13
type OrElement<M> = { readonly _type: 'or'; readonly conditions: readonly (CondsOf<M> | CondObject)[] };

/**
 * Type-safe OR condition marker for a specific model.
 * @typeParam M - The model class type
 * @internal
 */
// @implements COND-3
export type OrCondOf<M> = OrElement<M>;

/**
 * Condition element (single condition, OR group, or SKIP) - legacy
 * @deprecated Use CondElementOf<M> for type-safe conditions
 * @internal
 */
// @implements COND-1, COND-2, COND-3, COND-6
export type CondElement = Cond | OrCond | SkipType | SqlCondition<any> | SqlTypedFragment<any, any> | SqlFragment;

/** One condition of the model `M`: what an element of {@link CondsOf} is. */
// @implements COND-1, COND-2, COND-3, COND-6
export type CondElementOf<M> =
  | CondOf<M>
  | OrElement<M>
  | SkipType
  | SqlCondition<ModelInstance<M>>    // Pattern B / value-free condition
  | SqlTypedFragment<any, ModelInstance<M>>  // Value-free condition (IS NULL)
  | SqlFragment;                      // General sql fragment as condition

/**
 * Conditions as an object, which the columns make and `...` puts together:
 * `{ ...User.age.gt(18), ...User.is_active.eq(true) }`. All of them hold.
 */
// @implements COND-10
export type CondObject = Readonly<Record<string, unknown>>;

/**
 * Array of condition elements (legacy).
 * @deprecated Use CondsOf<M> for type-safe conditions
 */
// @implements COND-1
export type Conds = readonly CondElement[];

/**
 * Type-safe array of condition elements for a specific model.
 * Use SKIP to conditionally exclude conditions.
 *
 * @typeParam M - The model class type
 */
// @implements COND-1, COND-10
export type CondsOf<M> = readonly CondElementOf<M>[];

/**
 * Create a type-safe OR condition.
 * Use `Model.or()` instead of calling this directly.
 * @internal
 */
// @implements COND-3
export function createOrCond<M>(condGroups: readonly (CondsOf<M> | CondObject)[]): OrCondOf<M> {
  return { _type: 'or', conditions: condGroups };
}

/**
 * Check if a condition element is an OR condition
 * @internal
 */
// @implements COND-3
export function isOrCond(cond: CondElement | CondElementOf<any>): cond is OrCond | OrCondOf<any> {
  return typeof cond === 'object' && cond !== null && '_type' in cond && cond._type === 'or';
}

/**
 * Bind a condition value the way the column's family writes it (`typeCast` is the driver's), so a
 * value matches what a create / update stored — a `Date` on a `@column.datetime()` column included.
 * An array is an IN list: each element binds on its own. `undefined` stays itself: a serializer writes it as
 * NULL, and a condition would then name every row whose column is null.
 * @internal
 */
// @implements COND-12
export function serializeCondValue(col: Column<any, any>, value: unknown, typeCast?: DriverTypeCast, use: Use = 'equal'): unknown {
  if (holdsSkip(value)) throw skipAsValue(`column ${col.tableName}.${col.columnName}`);
  // An element of a list is checked where it is converted here, or else where it is written (`refuseList`).
  if (!Array.isArray(value)) assertValue(value, col.columnName);
  // `[column, a list]` is membership in the list (COND-1)
  checkCompared(col, value, use === 'equal' && Array.isArray(value) ? 'list' : use, typeCast);
  const { serialize } = col;
  if (serialize === undefined || value === undefined) return value;
  // SQL (`dbRaw`, `dbNow`) is no value of the column: it is written into the statement.
  const one = (v: unknown): unknown => (v instanceof DBToken ? v : serialize(v, typeCast));
  return Array.isArray(value) ? value.map(one) : one(value);
}

/**
 * Fails a value a condition compares `col` with, unless the column takes it and can be compared so ({@link checkValue}). A list
 * is checked by each of its values, and so is one that `dbIn()` or a method of the column made. SQL, and a value the caller
 * casts (`dbCast()`), are the caller's.
 */
// @implements COL-4, COND-12
function checkCompared(col: Column<any, any>, value: unknown, use: Use, typeCast: DriverTypeCast | undefined): void {
  const { family, columnName } = col;
  // A SKIP in the place of a value is named where the statement is made
  if (family === undefined || value === null || value === undefined || value === SKIP) return;
  const driver = typeCast?.driverName;
  if (value instanceof DBToken) {
    const argument = value.argument?.();
    if (argument !== undefined) return checkArgument(family, columnName, argument, use, driver);
    if (value instanceof DBParentRef) return checkKeys(value, col);
    if (value instanceof DBBoolValue) return checkCompared(col, true, use, typeCast);
    if (value instanceof DBArrayValue) return checkCompared(col, value.value, 'list', typeCast);
    if ((value instanceof DBCast || value instanceof DBCastArray) && methodColumns.get(value) === col) return checkCompared(col, value.value, use, typeCast);
    return;
  }
  checkUse(family, columnName, use, driver);
  if (use !== 'list' || !Array.isArray(value)) return checkValue(family, columnName, value, driver);
  const taken = TAKEN_AS_THEY_ARE[family];
  for (const v of value) {
    if (typeof v === taken) continue;
    if (v instanceof DBToken) checkCompared(col, v, use, typeCast);
    else if (v !== SKIP) checkValue(family, columnName, v, driver);
  }
}

/** A type of texts of a cast: MySQL is sent the value of a cast without the cast. */
// @implements COND-12
const TEXT_TYPE = /^(?:text|uuid|(?:var)?char)/i;

/** `value` of a condition as a text: a number or a boolean by `written`, and an argument of the generated code by itself. */
// @implements COND-12, GEN-4
function textOf(value: unknown, written: Written): unknown {
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return written(value);
  if (Array.isArray(value)) {
    // Most lists are of texts already, and may be long
    for (const v of value) if (typeof v !== 'string') return value.map((v) => textOf(v, written));
    return value;
  }
  if (value instanceof DBToken && value.asText !== undefined) return value.asText();
  if (value instanceof DBArrayValue) return new DBArrayValue(textOf(value.value, written) as unknown[]);
  if (value instanceof DBCast && TEXT_TYPE.test(value.sqlType)) return new DBCast(textOf(value.value, written), value.sqlType, value.operator);
  if (value instanceof DBCastArray && TEXT_TYPE.test(value.sqlType)) return new DBCastArray(textOf(value.value, written) as unknown[], value.sqlType);
  return value;
}

/** `value` as MySQL writes it in a column of texts: an exponent has no `+`, and one of -15 or more is written out. */
// @implements COND-12, CRUD-5-1
function storedText(value: number | bigint | boolean): string {
  if (typeof value === 'boolean') return value ? '1' : '0';
  const text = String(value);
  const [, sign, digits, fraction = '', plus, exponent] = /^(-?)(\d)(?:\.(\d+))?e([+-])(\d+)$/.exec(text) ?? [];
  if (plus === undefined) return text;
  if (plus === '+') return text.replace('+', '');
  return Number(exponent) > 15 ? text : `${sign}0.${'0'.repeat(Number(exponent) - 1)}${digits}${fraction}`;
}

// @implements COND-12
type Written = (value: number | bigint | boolean) => unknown;

/** By database, what a number or a boolean compared with a text is sent as: PostgreSQL's driver sends any value as a text. */
// @implements COND-12, GEN-4
const WRITTEN: Readonly<Record<string, Written>> = { mysql: storedText, postgres: (value) => value };

/** `value`, that the caller casts to a type of texts, as a text: MySQL is sent the value of a cast without the cast. */
// @implements COND-8, COND-12
function castToText(value: unknown, typeCast: DriverTypeCast | undefined): unknown {
  const written = WRITTEN[typeCast?.driverName as string];
  if (written === undefined) return value;
  return Array.isArray(value) ? (value.some((v) => v instanceof DBCast) ? value.map((v) => castToText(v, typeCast)) : value) : value instanceof DBCast || value instanceof DBCastArray ? textOf(value, written) : value;
}

/** The columns of a model, by name. */
// @implements COND-12
const COLUMNS = new WeakMap<object, ReadonlyMap<string, Column<any, any>>>();

/** {@link checkCompared} of the values of the condition `text`: each `?` with the column it is compared with, where the text says one. `built` is what `sql` made of it. */
// @implements COL-4, COND-2, COND-12
function checkTexts(value: unknown, text: string, typeCast: DriverTypeCast | undefined, model: ColumnsHolder | undefined, built?: unknown): void {
  let own = model === undefined ? undefined : COLUMNS.get(model);
  if (model !== undefined && own === undefined) {
    const columns = [...(model._columnMeta?.keys() ?? [])].map((property) => (model as unknown as Record<string, Column<any, any>>)[property]);
    COLUMNS.set(model, (own = new Map(columns.map((col) => [col.columnName, col]))));
  }
  const check = (name: string | undefined, of: string, v: unknown, use: Use): void => {
    if (name === undefined) return;
    const col = columnNamed(built, name) ?? own?.get(name);
    // The same name of another table is a column that only the text knows.
    if (col !== undefined && ownColumn(of + name, col.tableName) === name) checkCompared(col, v, use, typeCast);
  };
  // A key without a `?` is the column itself
  const dot = text.lastIndexOf('.') + 1;
  if (!text.includes('?')) return check(text.slice(dot), text.slice(0, dot), value, Array.isArray(value) ? 'list' : 'equal');
  const { count, runs } = comparedWith(text);
  // The value of the one `?`, or a list: of the values for it, or, for `IN (?)`, the list itself
  if (!Array.isArray(value) || count === 1) {
    const [{ name, of, use }] = runs;
    return !Array.isArray(value) || use === 'list' ? check(name, of, value, use) : value.forEach((v) => check(name, of, v, use));
  }
  let start = 0;
  for (const { name, of, use, end } of runs) {
    for (let i = start; i < end; i++) check(name, of, value[i], use);
    start = end;
  }
}

// @implements COND-10
function isList(conditions: Conds | CondObject): conditions is Conds {
  return Array.isArray(conditions);
}

/** The class of a model, as far as its columns are read here. @internal */
// @implements COND-14
export type ColumnsHolder = object & { readonly _columnMeta?: ReadonlyMap<string, { readonly columnName: string }> };

/** The column of `model` the text of a condition names, when it names one. @internal */
// @implements COND-14
export function columnIn(model: ColumnsHolder | undefined, text: string): Column<any, any> | undefined {
  const names = text.replace(/'(?:[^']|'')*'|["`]/g, '').match(/\w+(?:\.\w+)*/g) ?? [];
  const columns = [...(model?._columnMeta?.keys() ?? [])].map((property) => (model as unknown as Record<string, Column<any, any>>)[property]);
  const named = columns.filter((c) => names.some((name) => ownColumn(name, c.tableName) === c.columnName));
  return named.length === 1 ? named[0] : undefined;
}

/** The other table `col` is of, where a statement of `model` compares it with a list. */
// @implements SQL-2
function otherTable(col: Column<any, any> | undefined, model: ColumnsHolder | undefined): OtherTable | undefined {
  // By its name: a model of `withQuery()` has the columns of the model it is made of.
  if (model === undefined || col?.modelClass === undefined || col.modelClass === model || col.tableName === (model as { getTableName?(): string }).getTableName?.()) return undefined;
  const { _columnTypes: types } = col.modelClass as { _columnTypes?(): Readonly<Record<string, string>> | undefined };
  return { table: col.tableName, columnTypes: types?.call(col.modelClass) ?? {} };
}

/** `value` for the condition `text` on `col`: a list for a column of another table than that of `model` has the types of its own. The values of two `?` or more are no list. */
// @implements SQL-2, COND-10-1
function listOfColumn(text: string, col: Column<any, any> | undefined, value: unknown, model: ColumnsHolder | undefined): unknown {
  const list = Array.isArray(value) ? !nestedLists.has(value) && (!text.includes('?') || comparedWith(text).count === 1) : value instanceof DBArrayValue || value instanceof DBCastArray;
  const of = list ? otherTable(col, model) : undefined;
  return of === undefined ? value : new DBListOfTable(value as unknown[] | DBToken, of);
}

/**
 * A `Date` compared with `col` as the instant it is, in the form of the driver, also one that `dbIn()` or a method of the column
 * (`User.at.eq()`) holds. One the caller casts to the type of the column is, for a column of days, its day in the time zone the
 * program runs in. Every other value is bound as it is, and so is one of a cast to another type.
 */
// @implements COND-14, COND-12
export function comparedTime(col: Column<any, any> | undefined, value: unknown, typeCast?: DriverTypeCast, inDays = false): unknown {
  if (Array.isArray(value)) {
    const compared = value.map((v) => comparedTime(col, v, typeCast, inDays));
    if (nestedLists.has(value)) nestedLists.add(compared);
    return compared;
  }
  const cast = (value instanceof DBCast || value instanceof DBCastArray) && value.sqlType === col?.sqlCast;
  if (value instanceof DBArrayValue || cast) {
    const held = value.value;
    if (!(held instanceof Date || (Array.isArray(held) && held.some((v) => v instanceof Date)))) return value;
    return Object.assign(Object.create(Object.getPrototypeOf(value) as object) as DBToken, value, { value: comparedTime(col, held, typeCast, cast && col?.sqlCast === 'date') });
  }
  if (!(value instanceof Date)) return value;
  return inDays ? formatLocalDate(value) : (typeCast?.serializeDatetime(value) ?? value);
}

/** `value` as a condition compares `col` with it: what the column takes, as the column stores it. @internal */
// @implements COL-4, COND-12, COND-14
export function comparedValue(col: Column<any, any>, value: unknown, typeCast?: DriverTypeCast): unknown {
  if (!(value instanceof DBToken)) return serializeCondValue(col, value, typeCast);
  checkCompared(col, value, value.argument?.()?.list === true ? 'list' : 'equal', typeCast);
  return castToText(comparedTime(col, value, typeCast), typeCast);
}

/**
 * Fails a list or an object among the values of the condition `text` on `columns`, one of which is of another model than
 * `model`, the one of the statement: the statement checks its values by the types of its own columns only. Any name in the
 * text that is no such column leaves it open.
 */
// @implements SEC-1, SQL-2
function refuseJoined(value: unknown, text: string, columnsOfText: () => readonly Column<any, any>[], model: ColumnsHolder | undefined, typeCast?: DriverTypeCast): void {
  if (!(Array.isArray(value) ? value : [value]).some((v) => typeof v === 'object' && v !== null)) return;
  const mysql = typeCast?.driverName === 'mysql';
  // On MySQL a list is refused, or written as the values of its `IN (?)`, where the statement is written
  const isWrong = (v: unknown): boolean => {
    if (typeof v !== 'object' || v === null) return false;
    return isListOrObject(v) ? !(mysql && Array.isArray(v)) : v !== value && (v as { isList?: boolean }).isList === true && (v as { inForm?: boolean }).inForm !== true;
  };
  // The values of a list, also of one that `dbIn()` made
  const inList = (v: unknown): unknown => (v instanceof DBToken && !(v instanceof DBCast) && Array.isArray(v.value) ? v.value.find(isWrong) : isWrong(v) ? v : undefined);
  let wrong: unknown;
  if (!Array.isArray(value)) wrong = inList(value);
  else for (const v of value) if (typeof v === 'object' && (wrong = inList(v)) !== undefined) break;
  if (wrong === undefined || /\b(?:ANY|ALL)\s*\(/i.test(text)) return;
  assertValue(wrong, text);
  const columns = columnsOfText();
  if (columns.every((col) => col.modelClass === model)) return;
  const own = [...(model?._columnMeta?.keys() ?? [])].map((property) => (model as unknown as Record<string, Column<any, any>>)[property]);
  const named = (name: string) => [columns, own].map((some) => some.filter((col) => col.columnName === name)).find((some) => some.length > 0);
  const names = conditionNames(text);
  if (names.length > 0 && names.every((name) => named(name)?.every((col) => col.oneValue === true))) assertOneValue(isListOrObject(wrong) ? wrong : [], text);
}

/** The member of a condition that has no value: `true`, or where a `?` in the text would take it, no value at all. */
// @implements COND-2
function withoutValue(text: string): [string, unknown] {
  return [text, text.includes('?') ? new DBNoValue() : true];
}

/**
 * Convert a single condition to key-value pair.
 * Returns null if the condition should be skipped.
 */
// @implements COND-1, COND-6
function condToKeyValue(cond: Cond, typeCast?: DriverTypeCast, qualifier?: string, model?: ColumnsHolder): [string, unknown] | null {
  // A column key names the column through `qualifier` when the statement aliases its table.
  const nameOf = (c: Column<any, any>): string => (qualifier === undefined ? c.columnName : `${qualifier}.${c.columnName}`);
  if (cond.length === 1) {
    // No value condition like [${User.deleted_at} IS NULL]
    return withoutValue(cond[0] as string);
  }
  const [keyOrCol, value] = cond;
  // Skip if value is SKIP
  if (value === SKIP) {
    return null;
  }
  
  // Handle composite key IN condition: [[Col1, Col2], [[v1, v2], [v3, v4]]]
  if (Array.isArray(keyOrCol)) {
    const columns = keyOrCol as Column<any, any>[];
    if (holdsSkip(value)) throw skipAsValue(`the list of keys (${columns.map(nameOf).join(', ')})`);
    const tuples = (value as unknown[][]).map(t => t.map((v, i) => serializeCondValue(columns[i], v, typeCast, 'tuple')));
    const columnNames = columns.map(nameOf);
    columns.forEach((col, i) => col.modelClass !== model && refuseJoined(tuples.map((t) => t[i]), col.columnName, () => [col], model, typeCast));
    return ['__tuple__', new DBTupleIn(columnNames, tuples, columns.map((col) => otherTable(col, model)))];
  }

  // Handle SqlTypedFragment tuple: [sql`${Col} > ?`, value]
  if (isSqlTypedFragment(keyOrCol)) {
    refuseJoined(value, keyOrCol.sql, () => columnsOf(keyOrCol), model, typeCast);
    checkTexts(value, keyOrCol.sql, typeCast, model, keyOrCol);
    return [keyOrCol.sql, listOfColumn(keyOrCol.sql, keyOrCol.column, castToText(comparedTime(keyOrCol.column, value, typeCast), typeCast), model)];
  }
  
  if (typeof keyOrCol === 'string') {
    checkTexts(value, keyOrCol, typeCast, model);
    return [keyOrCol, castToText(comparedTime(columnIn(model, keyOrCol), value, typeCast), typeCast)];
  }
  
  // Column object - check if it has sqlCast
  const col = keyOrCol as Column<any, any>;
  const sqlCast = col.sqlCast;
  if (col.modelClass !== model) refuseJoined(value, col.columnName, () => [col], model, typeCast);
  
  // Don't wrap if value is already a DBToken (e.g., dbIn, dbNull, DBCast, etc.)
  if (value instanceof DBToken) {
    return [nameOf(col), listOfColumn(nameOf(col), col, comparedValue(col, value, typeCast), model)];
  }
  const bound = comparedValue(col, value, typeCast);
  
  if (castsConditionValue(sqlCast) && bound !== null) {
    // Wrap value with DBCast/DBCastArray for type casting
    if (Array.isArray(bound)) {
      return [nameOf(col), listOfColumn(nameOf(col), col, new DBCastArray(bound, sqlCast), model)];
    }
    return [nameOf(col), new DBCast(bound, sqlCast, '=')];
  }
  
  return [nameOf(col), listOfColumn(nameOf(col), col, bound, model)];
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
// @implements COND-2
function sqlFragmentToKeyValue(
  frag: SqlCondition | SqlFragment | SqlTypedFragment,
  typeCast?: DriverTypeCast,
  model?: ColumnsHolder
): [string, unknown] | null {
  if ('list' in frag && frag.list !== undefined) {
    refuseJoined(frag.list.values, frag.sql, () => columnsOf(frag), model, typeCast);
    checkTexts(frag.list.values, frag.list.sql, typeCast, model, frag);
    return [frag.list.sql, listOfColumn(frag.list.sql, frag.column, castToText(comparedTime(frag.column, [...frag.list.values], typeCast), typeCast), model)];
  }
  if (frag.params.length === 0) {
    // Value-free condition (e.g., IS NULL)
    return withoutValue(frag.sql);
  }
  checkTexts(frag.params.length === 1 && !Array.isArray(frag.params[0]) ? frag.params[0] : frag.params, frag.sql, typeCast, model, frag);
  const params = comparedTime('column' in frag ? frag.column : undefined, [...frag.params], typeCast) as unknown[];
  // Several values (BETWEEN ? AND ?) are the list of them, and so is one that is a list itself: it is one value
  const value = params.length === 1 && !Array.isArray(params[0]) ? params[0] : params;
  refuseJoined(value, frag.sql, () => columnsOf(frag), model, typeCast);
  return [frag.sql, castToText(value, typeCast)];
}

// @implements COND-1, COND-3, COND-6, COND-7
export function condsToRecord(
  conditions: Conds | CondObject,
  typeCast?: DriverTypeCast,
  qualifier?: string,
  model?: ColumnsHolder
): Record<string, unknown> {
  // Every element is one more AND member: `putCondition` keeps a repeated key (a second `or()`, the same
  // column twice, two `exists()`) instead of letting it replace the first.
  const result: ConditionObject = {};

  for (const cond of isList(conditions) ? conditions : (conditionsIn(conditions, model) as Conds)) {
    // Skip SKIP elements
    if (cond === SKIP) {
      continue;
    }
    if (isOrCond(cond)) {
      const orGroups = cond.conditions.map(group => condsToRecord(group, typeCast, qualifier, model));
      // One whose conditions are all left out is no condition.
      if (orGroups.some((group) => Object.keys(group).length > 0)) putCondition(result, '__or__', orGroups as ConditionValue);
    } else if (isAnySqlFragment(cond)) {
      // Direct SqlCondition / SqlFragment / SqlTypedFragment as condition element
      const kv = sqlFragmentToKeyValue(cond, typeCast, model);
      if (kv !== null) {
        const [key, value] = kv;
        putCondition(result, key, value as ConditionValue);
      }
    } else {
      const kv = condToKeyValue(cond as Cond, typeCast, qualifier, model);
      if (kv === null) continue;
      const [key, value] = kv;
      putCondition(result, key, value as ConditionValue);
    }
  }
  return result;
}
