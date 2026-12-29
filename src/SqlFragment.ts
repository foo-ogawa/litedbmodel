/**
 * litedbmodel - SQL Tagged Template Literal
 *
 * Provides a `sql` tagged template function for type-safe SQL fragments.
 * Supports condition tuples (Pattern A/B), withQuery, QUERY, and execute.
 *
 * @packageDocumentation
 */

import { append } from './append';
import { type Column, isColumn, holdsSkip, skipAsValue } from './Column';
import { DBParentRef, nestedList } from './DBValues';
import { SQL_PART } from './one-value';

// ============================================
// Types
// ============================================

/**
 * A general SQL fragment with parameterized values.
 * Used for withQuery, QUERY, and execute.
 */
// @implements COND-2, QM-1, RAW-2
export interface SqlFragment {
  readonly _tag: 'SqlFragment';
  readonly sql: string;
  readonly params: readonly unknown[];
}

/**
 * A typed SQL fragment that preserves the Column's value type.
 * Used as the first element of a condition tuple (Pattern A).
 *
 * @typeParam V - The value type of the referenced Column
 * @typeParam M - The model type the Column belongs to
 */
// @implements COND-2
export interface SqlTypedFragment<V = unknown, M = unknown> {
  readonly _tag: 'SqlTypedFragment';
  readonly sql: string;
  readonly params: readonly unknown[];
  /** The column it is of. @internal */
  readonly column?: Column<any, any>;
  /** @internal */
  readonly __valueType?: V;
  /** @internal */
  readonly __modelType?: M;
}

/**
 * A SQL condition with embedded parameter values.
 * Used for Pattern B (value-embedded) conditions and value-free conditions (IS NULL).
 *
 * @typeParam M - The model type the Column belongs to
 */
// @implements COND-2
export interface SqlCondition<M = unknown> {
  readonly _tag: 'SqlCondition';
  readonly sql: string;
  readonly params: readonly unknown[];
  /** The column it is of. @internal */
  readonly column?: Column<any, any>;
  /** The same with its one list beside the text: `status IN (?)`. @internal */
  readonly list?: { readonly sql: string; readonly values: readonly unknown[] };
  /** @internal */
  readonly __modelType?: M;
}

/**
 * Raw SQL string that bypasses parameterization.
 * Created via `sql.raw()`. Only usable inside `sql` tagged templates.
 */
// @implements SEC-1
export class SqlRaw {
  readonly _tag = 'SqlRaw' as const;
  readonly [SQL_PART] = true;
  // @implements SEC-1
  constructor(readonly value: string) {}
  // @implements SEC-1
  toString(): string {
    return this.value;
  }
}

/** What a {@link SqlRef} was made of. */
const REFERRED: unique symbol = Symbol('litedbmodel.referred');

/**
 * Table-qualified column reference (e.g., `users.id`).
 * Created via `sql.ref()`. Only usable inside `sql` tagged templates.
 */
// @implements COND-2
export class SqlRef {
  readonly _tag = 'SqlRef' as const;
  readonly [SQL_PART] = true;
  readonly tableName: string;
  readonly columnName: string;
  readonly [REFERRED]: unknown;

  // @implements COND-2
  constructor(column: { tableName: string; columnName: string }) {
    this.tableName = column.tableName;
    this.columnName = column.columnName;
    this[REFERRED] = column;
  }

  /** The column it was made of, where that is one of a model. @internal */
  // @implements SEC-1, COND-2
  get columns(): readonly Column<any, any>[] {
    return isColumn(this[REFERRED]) ? [this[REFERRED]] : [];
  }

  // @implements COND-2
  toString(): string {
    return `${this.tableName}.${this.columnName}`;
  }
}

// ============================================
// SqlInterpolation - Allowed interpolation value types
// ============================================

/**
 * Union of all types allowed as interpolated values in `sql` tagged templates.
 */
// @implements COND-2
export type SqlInterpolation =
  | Column<any, any>
  | SqlRaw
  | SqlRef
  | DBParentRef
  | SqlFragment
  | SqlCondition<any>
  | SqlTypedFragment<any, any>
  | number
  | string
  | boolean
  | Date
  | bigint
  | null
  | undefined
  | readonly number[]
  | readonly string[]
  | readonly bigint[]
  | readonly boolean[]
  | readonly Date[]
  | { TABLE_NAME: string }
  | { getTableName(): string };

// ============================================
// Type Guards
// ============================================

/** The columns that the fragment `value` was built with, those of a fragment in it included; none of any other value. @internal */
// @implements SEC-1, COND-2
export function columnsOf(value: unknown): readonly Column<any, any>[] {
  const given = typeof value === 'object' && value !== null ? (value as { [SQL_PART]?: unknown })[SQL_PART] : undefined;
  return (Array.isArray(given) ? given : []).flatMap((one) => (isColumn(one) ? [one] : one instanceof SqlRef ? one.columns : columnsOf(one)));
}

/** The first column of {@link columnsOf} that is called `name`. @internal */
// @implements COND-2, COND-12
export function columnNamed(value: unknown, name: string): Column<any, any> | undefined {
  const given = typeof value === 'object' && value !== null ? (value as { [SQL_PART]?: unknown })[SQL_PART] : undefined;
  if (Array.isArray(given)) for (const one of given) {
    const col = isColumn(one) ? one : one instanceof SqlRef ? one.columns[0] : columnNamed(one, name);
    if (col?.columnName === name) return col;
  }
  return undefined;
}

/** Mark a fragment `sql()` built with its `values`, and with the one column it is of, and its list. Non-enumerable: they do not show in spreads, JSON or equality. */
// @implements SEC-1, COND-14
function marked<T extends SqlFragment | SqlTypedFragment | SqlCondition>(fragment: T, values: readonly unknown[], column?: Column, list?: SqlCondition['list']): T {
  Object.defineProperty(fragment, SQL_PART, { value: values });
  if (column !== undefined) Object.defineProperty(fragment, 'column', { value: column });
  if (list !== undefined) Object.defineProperty(fragment, 'list', { value: list });
  return fragment;
}

/** The condition `text` on `col`, whose values are given beside it. @internal */
// @implements COND-2, SEC-1
export function typedFragment(text: string, col: Column<any, any>): SqlTypedFragment {
  return marked({ _tag: 'SqlTypedFragment', sql: text, params: [] }, [col], col);
}

// @implements SEC-1
function isMarkedFragment(value: unknown, tag: string): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { [SQL_PART]?: unknown })[SQL_PART]) &&
    (value as { _tag?: unknown })._tag === tag
  );
}

// @implements COND-2, SEC-1
export function isSqlFragment(value: unknown): value is SqlFragment {
  return isMarkedFragment(value, 'SqlFragment');
}

// @implements COND-2, SEC-1
export function isSqlTypedFragment(value: unknown): value is SqlTypedFragment {
  return isMarkedFragment(value, 'SqlTypedFragment');
}

// @implements COND-2, SEC-1
export function isSqlCondition(value: unknown): value is SqlCondition {
  return isMarkedFragment(value, 'SqlCondition');
}

/**
 * Matches any of SqlFragment, SqlTypedFragment, or SqlCondition.
 */
// @implements COND-2, SEC-1
export function isAnySqlFragment(
  value: unknown
): value is SqlFragment | SqlTypedFragment | SqlCondition {
  return isSqlFragment(value) || isSqlTypedFragment(value) || isSqlCondition(value);
}

// @implements SEC-1
export function isSqlRaw(value: unknown): value is SqlRaw {
  return value instanceof SqlRaw;
}

// @implements COND-2
export function isSqlRef(value: unknown): value is SqlRef {
  return value instanceof SqlRef;
}

// ============================================
// Internal helpers
// ============================================

/**
 * A model class interpolated as its table name. Only a class (a function) qualifies: a plain object
 * with a `TABLE_NAME` string is what `JSON.parse` returns for `{"TABLE_NAME": "..."}`, and accepting
 * it would splice a request value into the statement as SQL text (#344).
 */
// @implements COND-2, SEC-1
function hasTableName(value: unknown): value is { TABLE_NAME: string } {
  return (
    typeof value === 'function' &&
    'TABLE_NAME' in value &&
    typeof (value as { TABLE_NAME: unknown }).TABLE_NAME === 'string' &&
    !isColumn(value)
  );
}

// @implements COND-2
function isIdentifierLike(val: unknown): boolean {
  return (
    isColumn(val) ||
    hasTableName(val) ||
    isSqlRaw(val) ||
    isSqlRef(val) ||
    val instanceof DBParentRef
  );
}

/**
 * Process a single interpolation value: append SQL part and collect params.
 */
// @implements COND-2, COND-5, SEC-1
function processInterpolation(
  val: unknown,
  sqlParts: string[],
  params: unknown[]
): void {
  if (holdsSkip(val)) throw skipAsValue(`in sql\`${sqlParts.join('')}?\``);
  if (isColumn(val)) {
    sqlParts.push(val.columnName);
  } else if (hasTableName(val)) {
    sqlParts.push((val as { TABLE_NAME: string }).TABLE_NAME);
  } else if (isSqlRaw(val)) {
    sqlParts.push(val.value);
  } else if (isSqlRef(val)) {
    sqlParts.push(`${val.tableName}.${val.columnName}`);
  } else if (val instanceof DBParentRef) {
    sqlParts.push(`${val.tableName}.${val.columnName}`);
  } else if (isAnySqlFragment(val)) {
    sqlParts.push(val.sql);
    if ('params' in val && Array.isArray(val.params)) {
      append(params, val.params);
    }
  } else if (Array.isArray(val)) {
    if (val.length === 0) {
      sqlParts.push('NULL');
    } else {
      const placeholders = val.map(() => '?');
      for (const v of val) {
        params.push(Array.isArray(v) ? nestedList(v) : v);
      }
      sqlParts.push(placeholders.join(', '));
    }
  } else if (val === null || val === undefined) {
    sqlParts.push('NULL');
  } else {
    params.push(val);
    sqlParts.push('?');
  }
}

// ============================================
// sql tagged template function (overloads)
// ============================================

/**
 * Writes a condition or a SQL fragment whose values are passed as parameters.
 *
 * - Values beside the template: `[sql\`${Col} LIKE ?\`, value]`, `[sql\`${Col} BETWEEN ? AND ?\`, [low, high]]`,
 *   `[sql\`${Col} IN (?)\`, values]`.
 * - Values written in the template: `sql\`${Col} > ${value}\``. For a list, write the parentheses:
 *   `sql\`${Col} IN (${values})\``.
 * - No value: `sql\`${Col} IS NULL\``.
 * - `?` is always a placeholder, so PostgreSQL's `?`, `?|` and `?&` JSONB operators cannot be written:
 *   call `jsonb_exists`, `jsonb_exists_any` or `jsonb_exists_all` instead.
 * - To search for text that may contain `%` or `_`, pass `Model.makeLikeString(text)` to `LIKE`
 *   with the escape character as a value — `[sql\`${Col} LIKE ? ESCAPE ?\`, [pattern, '\\\\']]` — which works on
 *   all three databases.
 */
// @implements COND-2
export function sql<V, M>(
  strings: TemplateStringsArray,
  col: Column<V, M>
): SqlTypedFragment<V, M>;

/**
 * Single Column + 1 value → SqlCondition (Pattern B: `sql\`${Col} > ${value}\``).
 */
export function sql<V, M>(
  strings: TemplateStringsArray,
  col: Column<V, M>,
  value: V
): SqlCondition<M>;

/**
 * Single Column + 2 values → SqlCondition (Pattern B: BETWEEN).
 */
export function sql<V, M>(
  strings: TemplateStringsArray,
  col: Column<V, M>,
  v1: V,
  v2: V
): SqlCondition<M>;

/**
 * Single Column + array → SqlCondition (Pattern B: IN).
 */
export function sql<V, M>(
  strings: TemplateStringsArray,
  col: Column<V, M>,
  values: readonly V[]
): SqlCondition<M>;

/**
 * Multiple Columns / TABLE_NAME only → SqlFragment (for QUERY).
 */
export function sql(
  strings: TemplateStringsArray,
  ...values: (Column<any, any> | { TABLE_NAME: string } | SqlRaw | SqlRef | DBParentRef)[]
): SqlFragment;

/**
 * General: mixed interpolation → SqlFragment (for withQuery / execute).
 */
export function sql(
  strings: TemplateStringsArray,
  ...values: SqlInterpolation[]
): SqlFragment;

// Implementation
export function sql(
  strings: TemplateStringsArray,
  ...values: unknown[]
): SqlFragment | SqlTypedFragment | SqlCondition {
  // Analyze interpolated values
  let firstColumn: Column<any, any> | null = null;
  let columnCount = 0;
  let valueCount = 0;
  let otherIdentifierCount = 0;

  for (const val of values) {
    if (isColumn(val)) {
      columnCount++;
      if (!firstColumn) firstColumn = val;
    } else if (isIdentifierLike(val)) {
      otherIdentifierCount++;
    } else if (isAnySqlFragment(val)) {
      otherIdentifierCount++;
    } else {
      valueCount++;
    }
  }

  // Condition patterns: exactly 1 Column, no other identifiers, first interpolation is the Column
  const isConditionPattern =
    columnCount === 1 && otherIdentifierCount === 0 && isColumn(values[0]);

  // Single Column, no values → SqlTypedFragment (Pattern A / IS NULL)
  if (isConditionPattern && valueCount === 0 && values.length === 1) {
    const col = values[0] as Column;
    return typedFragment(strings[0] + col.columnName + strings[1], col);
  }

  // Build SQL and params
  const sqlParts: string[] = [];
  const params: unknown[] = [];

  for (let i = 0; i < strings.length; i++) {
    sqlParts.push(strings[i]);
    if (i < values.length) {
      processInterpolation(values[i], sqlParts, params);
    }
  }

  const sqlString = sqlParts.join('');

  // Single Column + value(s) only → SqlCondition (Pattern B)
  if (isConditionPattern && valueCount > 0) {
    return marked({
      _tag: 'SqlCondition',
      sql: sqlString,
      params,
    } as SqlCondition, values, values[0] as Column, Array.isArray(values[1]) && valueCount === 1 ? { sql: `${strings[0]}${(values[0] as Column).columnName}${strings[1]}?${strings[2]}`, values: values[1] } : undefined);
  }

  // Default: SqlFragment
  return marked({
    _tag: 'SqlFragment' as const,
    sql: sqlString,
    params,
  }, values);
}

// ============================================
// Helper methods on sql
// ============================================

/**
 * Create a raw SQL string that is embedded directly (not parameterized).
 * Use for dynamic SQL keywords like ORDER direction, DISTINCT, etc.
 *
 * **SECURITY WARNING: Never pass user input to sql.raw().
 * Values from request parameters, headers, query strings, body fields,
 * or unvalidated LLM output must use parameterized queries instead.**
 */
// @implements SEC-1
sql.raw = function (value: string): SqlRaw {
  return new SqlRaw(value);
};

/**
 * Create a table-qualified column reference (e.g., `users.id`).
 * Use for JOINs where table disambiguation is needed.
 */
// @implements COND-2
sql.ref = function (column: { tableName: string; columnName: string }): SqlRef {
  return new SqlRef(column);
};
