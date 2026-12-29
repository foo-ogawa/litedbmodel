/**
 * litedbmodel - Value Wrapper Classes
 * 
 * Provides special value types for SQL generation.
 * These classes allow fine-grained control over how values are rendered in SQL.
 * 
 * @packageDocumentation
 */

// ============================================
// Type Definitions
// ============================================

/**
 * Function type for formatting SQL placeholders with type casts.
 * Used to inject driver-specific casting logic.
 * 
 * @example
 * ```typescript
 * // PostgreSQL formatter
 * const pgFormatter: SqlCastFormatter = (placeholder, sqlType) => `${placeholder}::${sqlType}`;
 * 
 * // SQLite/MySQL formatter (no casting needed)
 * const noCastFormatter: SqlCastFormatter = (placeholder, _sqlType) => placeholder;
 * ```
 */
export type SqlCastFormatter = ((placeholder: string, sqlType: string) => string) & {
  /** The driver writes a list as its values, so that a list is never one value (mysql2). */
  readonly spreadsLists?: boolean;
  /** The placeholder of one value of a list compared with a column whose `sqlCast` is `sqlCast`. */
  readonly listPlaceholder?: (value: unknown, sqlCast: string | undefined) => string;
  /** `value` as a key compared column with column with a column of `sqlCast`: `null` where it names no key. */
  readonly heldKey?: (value: unknown, sqlCast: string | undefined) => unknown;
  /** The placeholder of a value of a row of several in a list of tuples, where it is not a plain `?`. */
  readonly timePlaceholder?: (value: unknown, sqlCast: string | undefined) => string;
  /** The `sqlCast` of the column a condition key names, {@link UNKNOWN_COLUMN} where it is none of the model's table. */
  readonly columnCast?: (key: string) => string | undefined;
  /** The `sqlCast` a list is compared with where its column is an {@link UNKNOWN_COLUMN}. */
  readonly unknownCast?: (values: readonly unknown[]) => string | undefined;
};

/** The `sqlCast` of a column no declaration says the type of: one of a joined table or an alias, or one inside a longer text. @internal */
export const UNKNOWN_COLUMN = 'unknown';

/** The `sqlCast` the list `values` is compared with, of a column of `sqlCast`. @internal */
export const castOfList = (values: readonly unknown[], sqlCast: string | undefined, formatter?: SqlCastFormatter): string | undefined =>
  (sqlCast === UNKNOWN_COLUMN ? formatter?.unknownCast?.(values) : sqlCast);

// ============================================
// DBToken - Base class for value wrappers
// ============================================

/**
 * Base class for all value wrapper types.
 * Value wrappers control how values are compiled into SQL fragments.
 * 
 * @internal
 */
export class DBToken {
  value: unknown;
  operator: string;

  constructor(value: unknown, operator: string = '=') {
    this.value = value;
    this.operator = operator;
  }

  /**
   * Compile the token to SQL fragment
   * @param params - Parameter array to append values
   * @param key - Column name (optional)
   * @param _formatter - Optional formatter (used by DBCast subclasses)
   * @returns SQL fragment
   */
  compile(params: unknown[], key?: string, _formatter?: SqlCastFormatter): string {
    params.push(this.value);
    if (key) {
      return `${key} ${this.operator} ?`;
    }
    return '?';
  }
}

/**
 * One value of a list of a condition, or of a cast: an SQL value (`dbRaw()`, `dbDynamic()`, `dbCast()`) is its SQL text; any other one is
 * bound, and is its `placeholder`. A list or a condition is no one value: `dbIn([])` is `1 = 0`, which MySQL finds equal to
 * nearly every text. @internal
 */
export function listItem(value: unknown, params: unknown[], placeholder = '?', formatter?: SqlCastFormatter): string {
  if (value instanceof DBToken) {
    if (Array.isArray(value.value) || value instanceof DBArrayValue || value instanceof DBCastArray || value instanceof DBTupleIn || value instanceof DBSubquery || value instanceof DBExists) throw listAsValue('dbIn()');
    return value.compile(params, undefined, formatter);
  }
  params.push(value);
  return placeholder;
}

/** The items of a list compared with a column whose `sqlCast` is `sqlCast`, each bound as {@link listItem} binds it. @internal */
export function comparedItems(values: unknown[], params: unknown[], sqlCast: string | undefined, formatter?: SqlCastFormatter, placeholder = '?', listed = values.length > 1): string[] {
  // One value is compared as the column's type; MySQL compares a list of two or more strings as DOUBLE.
  const typed = listed ? formatter?.listPlaceholder : undefined;
  const cast = typed === undefined ? undefined : castOfList(values, sqlCast, formatter);
  return values.map((v) => listItem(v, params, typed?.(v, cast) ?? placeholder, formatter));
}

/**
 * The value of a condition that has none: the text is the whole predicate and nothing is bound, whatever
 * `?` it holds. @internal
 */
export class DBNoValue extends DBToken {
  constructor() {
    super(true);
  }

  compile(_params: unknown[], key?: string): string {
    return key ?? '';
  }
}

// ============================================
// DBImmediateValue - Literal value (no parameter binding)
// ============================================

/**
 * Represents a literal SQL value that is NOT parameter-bound.
 * Use with caution - values are inserted directly into SQL.
 * 
 * @example
 * ```typescript
 * // Insert NOW() function call
 * await User.create([
 *   [User.created_at, dbImmediate('NOW()')],
 * ]);
 * ```
 * 
 * @internal
 */
export class DBImmediateValue extends DBToken {
  constructor(value: string) {
    super(value, '=');
  }

  compile(_params: unknown[], key?: string): string {
    if (key) {
      return `${key} ${this.operator} ${this.value}`;
    }
    return String(this.value);
  }
}

/**
 * A value spliced INTO an immediate SQL text (a {@link DBImmediateValue} the driver helpers build) is part
 * of the statement, so it must be encoded for the statement's lexical rules. These two are the rules the
 * helpers share.
 */

/**
 * The content of a standard SQL string literal (`'…'`): every `'` doubled. Complete for SQLite and for
 * PostgreSQL (standard_conforming_strings, the default since 9.1). NOT for MySQL, whose default sql_mode
 * also reads `\` as an escape. @internal
 */
export function escapeSqlQuotes(text: string): string {
  return text.replace(/'/g, "''");
}

/**
 * A number rendered inline as SQL text: only a finite `number` may reach it. A request value is a string
 * at run time whatever the `number` type says, and spliced as text it becomes SQL. @internal
 */
export function numberText(value: unknown, what: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${what} must be a finite number (got ${typeof value})`);
  }
  return String(value);
}

/** `value`, which is one of `units`, in any case. @internal */
export function unitText(value: unknown, what: string, units: readonly string[]): string {
  if (typeof value !== 'string' || !units.includes(value.toLowerCase())) {
    throw new TypeError(`${what} must be one of ${units.join(', ')}`);
  }
  return value;
}

/**
 * What a SQL text holds that a `?` in it is not a placeholder of, then the placeholder itself: an escape
 * string (`E'…'`, where `\` escapes), a string, a quoted name (`"…"`, `` `…` ``), a line or block comment
 * and a dollar-quoted string (`$tag$ … $tag$`). An opener that is never closed is an ordinary character.
 */
const TEXT_OR_PLACEHOLDER =
  /(?<![\w$])[eE]'(?:[^'\\]|\\[\s\S]|'')*'|'[^']*'|"[^"]*"|`[^`]*`|--[^\n]*|\/\*[\s\S]*?\*\/|(?<![\w$])\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$|\?/g;

/**
 * `text` with every placeholder replaced: the one reading of which `?` is a placeholder, for the conditions
 * that bind values, the PostgreSQL `$N` render and the assembly of nested statements alike. The other
 * runtimes port it; `conformance/vectors/placeholders.tsv` holds what all five agree on. @internal
 */
export function replacePlaceholders(text: string, replace: () => string): string {
  return text.replace(TEXT_OR_PLACEHOLDER, (part) => (part === '?' ? replace() : part));
}

/** `text` without its `mark` comments, `marked` being told the place of each placeholder `mark` follows. @internal */
export function takeMarks(text: string, mark: string, marked: (place: number) => void): string {
  // Without a quoted string or another comment, every `?` is a placeholder: the text is only cut, which is much cheaper.
  if (!/['"`$]|--|\/\*(?![nl]\*\/)/.test(text)) {
    const pieces = text.split('?');
    for (let i = 1; i < pieces.length; i++) {
      if (!pieces[i].startsWith(mark)) continue;
      pieces[i] = pieces[i].slice(mark.length);
      marked(i - 1);
    }
    return pieces.join('?');
  }
  let place = -1;
  return text.replace(TEXT_OR_PLACEHOLDER, (found: string, _tag: string | undefined, at: number) => {
    if (found !== '?') return found === mark ? '' : found;
    place++;
    if (text.startsWith(mark, at + 1)) marked(place);
    return found;
  });
}

/** `text` cut at its placeholders: one more piece than there are placeholders. @internal */
export function splitAtPlaceholders(text: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  for (const match of text.matchAll(TEXT_OR_PLACEHOLDER)) {
    if (match[0] !== '?') continue;
    pieces.push(text.slice(start, match.index));
    start = match.index + 1;
  }
  pieces.push(text.slice(start));
  return pieces;
}

const NAME = '(?:(?:`[^`]+`|[\\p{L}_$][\\p{L}\\p{N}_$]*)\\.)*(?:`[^`]+`|[\\p{L}_$][\\p{L}\\p{N}_$]*)';
/** A `?`, a number, a text or a name. */
const ITEM = `(?:\\?|[+-]?\\d+(?:\\.\\d+)?|'[^'\\\\]*'|${NAME})`;
/** `(c, …) [NOT] IN ((?, …))` of one tuple, where a condition of its own may stand. */
const ONE_TUPLE = new RegExp(
  `((?:^|\\(|\\b(?:AND|OR|NOT)\\s)\\s*\\(\\s*${NAME}(?:\\s*,\\s*${NAME})+\\s*\\))\\s*(NOT\\s+)?IN\\s*\\(\\s*(\\(\\s*${ITEM}(?:\\s*,\\s*${ITEM})+\\s*\\))\\s*\\)`,
  'giu',
);

/** Is `v` the text of a number of more digits than a DOUBLE keeps? */
const isLongNumber = (v: unknown): boolean => typeof v === 'string' && v.length > 15 && /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\s*$/.test(v);

/**
 * `text` with a list of ONE tuple written as `=` or `<>` where it has the text of a long number: MySQL compares that of such
 * a list with a column of integers as a DOUBLE, which other rows have too. @internal
 */
export function oneTupleIsExact(text: string, values: readonly unknown[], formatter: SqlCastFormatter | undefined): string {
  if (formatter?.listPlaceholder === undefined || !values.some(isLongNumber)) return text;
  const before = (end: number): number => splitAtPlaceholders(text.slice(0, end)).length - 1;
  return text.replace(ONE_TUPLE, (whole: string, columns: string, not: string | undefined, tuple: string, at: number) => {
    const [first, end] = [before(at), before(at + whole.length)];
    // A `?` in a quoted text or a comment is none.
    const isOne = end - first === whole.split('?').length - 1 && values.slice(first, end).some(isLongNumber);
    return isOne ? `${columns} ${not === undefined ? '=' : '<>'} ${tuple}` : whole;
  });
}

/** What binds no tighter than AND in some dialect (`||` is OR on MySQL). */
const LOOSER_THAN_AND = /\b(?:OR|XOR)\b|\|\|/i;

/**
 * Whether `sql` is ONE `( … )` group. A parenthesis in a literal, a quoted name or a comment is not
 * syntax, so a text that may hold one is never reported as a group.
 */
function isOneGroup(sql: string): boolean {
  if (!sql.startsWith('(') || /['"`\\$#]|--|\/\*/.test(sql)) return false;
  let depth = 0;
  for (let i = 0; i < sql.length; i++) {
    if (sql[i] === '(') depth++;
    else if (sql[i] === ')' && --depth === 0) return i === sql.length - 1;
  }
  return false;
}

/**
 * A predicate as an operand of AND / OR — parenthesized when the operator it is joined with would split an
 * OR inside it. An extra pair of parentheses changes nothing and a missing one changes the rows, so the
 * text is left as written only when it certainly needs no group. @internal
 */
export function asOperand(sql: string): string {
  return LOOSER_THAN_AND.test(sql) && !isOneGroup(sql.trim()) ? `(${sql})` : sql;
}

// ============================================
// DBNullValue - NULL value
// ============================================

/**
 * Represents SQL NULL for IS NULL conditions.
 * 
 * @example
 * ```typescript
 * // Find users with no email
 * await User.find([[User.email, dbNull()]]);
 * // → WHERE email IS NULL
 * ```
 * 
 * @internal
 */
export class DBNullValue extends DBImmediateValue {
  constructor() {
    super('NULL');
    this.operator = 'IS';
  }

  compile(_params: unknown[], key?: string): string {
    if (key) {
      return `${key} IS NULL`;
    }
    return 'NULL';
  }
}

// ============================================
// DBNotNullValue - NOT NULL value
// ============================================

/**
 * Represents SQL NOT NULL for IS NOT NULL conditions.
 * 
 * @example
 * ```typescript
 * // Find users with email set
 * await User.find([[User.email, dbNotNull()]]);
 * // → WHERE email IS NOT NULL
 * ```
 * 
 * @internal
 */
export class DBNotNullValue extends DBImmediateValue {
  constructor() {
    super('NOT NULL');
    this.operator = 'IS';
  }

  compile(_params: unknown[], key?: string): string {
    if (key) {
      return `${key} IS NOT NULL`;
    }
    return 'NOT NULL';
  }
}

// ============================================
// DBBoolValue - Boolean value
// ============================================

/**
 * Represents SQL TRUE or FALSE literal.
 * 
 * @example
 * ```typescript
 * await User.find([[User.is_active, dbTrue()]]);
 * // → WHERE is_active = TRUE
 * ```
 * 
 * @internal
 */
export class DBBoolValue extends DBImmediateValue {
  constructor(value: boolean) {
    super(value ? 'TRUE' : 'FALSE');
  }
}

// ============================================
// DBArrayValue - Array value (for IN clause)
// ============================================

/**
 * Represents an array of values for IN clause.
 * 
 * @example
 * ```typescript
 * await User.find([[User.status, dbIn(['active', 'pending'])]]);
 * // → WHERE status IN ('active', 'pending')
 * ```
 * 
 * @internal
 */
export class DBArrayValue extends DBToken {
  constructor(values: unknown[]) {
    super(values, 'IN');
  }

  compile(params: unknown[], key?: string, formatter?: SqlCastFormatter): string {
    const arr = this.value as unknown[];
    if (arr.length === 0) {
      // Empty array - always false condition
      return '1 = 0';
    }

    const placeholders = comparedItems(arr, params, key === undefined ? undefined : formatter?.columnCast?.(key), formatter);

    if (key) {
      return `${key} IN (${placeholders.join(', ')})`;
    }
    return `(${placeholders.join(', ')})`;
  }
}

// ============================================
// DBDynamicValue - Dynamic value (function calls etc.)
// ============================================

/**
 * Represents a dynamic SQL expression with parameters.
 * Useful for database functions with runtime parameters.
 * 
 * @example
 * ```typescript
 * await User.update(
 *   [[User.id, 1]],
 *   [[User.search_vector, dbDynamic("to_tsvector('english', ?)", [text])]],
 * );
 * ```
 * 
 * @internal
 */
export class DBDynamicValue extends DBToken {
  func: string;
  values: unknown[];

  constructor(func: string, values: unknown[] = []) {
    super(null, '=');
    this.func = func;
    this.values = values;
  }

  compile(params: unknown[], key?: string): string {
    // Push values to params (? placeholders in func are used directly)
    for (const val of this.values) {
      params.push(val);
    }

    if (key) {
      return `${key} ${this.operator} ${this.func}`;
    }
    return this.func;
  }
}

// ============================================
// DBRawValue - Raw SQL expression
// ============================================

/**
 * Represents a raw SQL expression for SET clauses.
 * Use for expressions like incrementing counters.
 * 
 * @example
 * ```typescript
 * await User.update(
 *   [[User.id, 1]],
 *   [[User.login_count, dbRaw('login_count + 1')]],
 * );
 * // → SET login_count = login_count + 1
 * ```
 * 
 * @internal
 */
export class DBRawValue extends DBImmediateValue {
  constructor(sql: string) {
    super(sql);
  }

  compile(_params: unknown[], key?: string): string {
    if (key) {
      return `${key} = ${this.value}`;
    }
    return String(this.value);
  }
}

// ============================================
// DBTupleIn - Composite key IN clause
// ============================================

/**
 * Represents a composite key IN clause: (col1, col2) IN ((v1, v2), (v3, v4), ...)
 * 
 * @example
 * ```typescript
 * const tupleIn = new DBTupleIn(['tenant_id', 'id'], [[1, 10], [1, 20], [2, 30]]);
 * // → (tenant_id, id) IN ((1, 10), (1, 20), (2, 30))
 * ```
 * 
 * @internal
 */
export class DBTupleIn extends DBToken {
  columns: string[];
  tuples: unknown[][];

  constructor(columns: string[], tuples: unknown[][]) {
    super(null, 'IN');
    this.columns = columns;
    this.tuples = tuples;
  }

  compile(params: unknown[], _key?: string, formatter?: SqlCastFormatter): string {
    if (this.tuples.length === 0) {
      // Empty tuples - always false condition
      return '1 = 0';
    }

    // MySQL compares rows of one column as a list of values, not column by column.
    const tuplePlaceholders = this.columns.length === 1
      // Where lists are rewritten (MySQL), the list of one column is written as a list of values.
      ? comparedItems(this.tuples.flat(), params, formatter?.columnCast?.(this.columns[0]), formatter).map(item => (formatter?.listPlaceholder === undefined ? `(${item})` : item))
      : this.tuples.map(tuple => `(${tuple.map((val, i) => {
        const cast = formatter?.columnCast?.(this.columns[i]);
        const placeholder = this.tuples.length > 1 ? formatter?.timePlaceholder?.(val, cast) : undefined;
        return listItem(formatter?.heldKey === undefined ? val : formatter.heldKey(val, cast), params, placeholder ?? '?', formatter);
      }).join(', ')})`);

    const sql = `(${this.columns.join(', ')}) IN (${tuplePlaceholders.join(', ')})`;
    return this.tuples.length === 1 ? oneTupleIsExact(sql, this.tuples[0], formatter) : sql;
  }
}

// ============================================
// Factory functions for convenience
// ============================================

/**
 * Create a NULL value
 */
export function dbNull(): DBNullValue {
  return new DBNullValue();
}

/**
 * Create a NOT NULL value
 */
export function dbNotNull(): DBNotNullValue {
  return new DBNotNullValue();
}

/**
 * Create a boolean TRUE value
 */
export function dbTrue(): DBBoolValue {
  return new DBBoolValue(true);
}

/**
 * Create a boolean FALSE value
 */
export function dbFalse(): DBBoolValue {
  return new DBBoolValue(false);
}

/**
 * Create a NOW() value
 */
export function dbNow(): DBImmediateValue {
  return new DBImmediateValue('NOW()');
}

/**
 * Create an array value for IN clause
 */
export function dbIn(values: unknown[]): DBArrayValue {
  return new DBArrayValue(values);
}

/**
 * Create a dynamic value (function call with parameters)
 */
export function dbDynamic(func: string, values: unknown[] = []): DBDynamicValue {
  return new DBDynamicValue(func, values);
}

/**
 * Create a raw SQL expression
 */
export function dbRaw(sql: string): DBRawValue {
  return new DBRawValue(sql);
}

/**
 * Create an immediate value (literal, no binding)
 */
export function dbImmediate(value: string): DBImmediateValue {
  return new DBImmediateValue(value);
}

// ============================================
// DBCast - Type cast value for SQL
// ============================================

/**
 * Default formatter - applies PostgreSQL-style cast.
 * @internal
 */
const defaultFormatter: SqlCastFormatter = (placeholder, sqlType) => `${placeholder}::${sqlType}`;

/**
 * Represents a value that should be cast to a specific SQL type.
 * The actual cast format depends on the formatter passed at compile time.
 * 
 * @example
 * ```typescript
 * // Cast string to UUID
 * new DBCast('123e4567-e89b-12d3-a456-426614174000', 'uuid');
 * // → ?::uuid (with default/PostgreSQL formatter)
 * // → ? (with SQLite/MySQL formatter that returns placeholder unchanged)
 * ```
 * 
 * @internal
 */
export class DBCast extends DBToken {
  /** The SQL type to cast to (e.g., 'uuid', 'jsonb', 'text[]') */
  readonly sqlType: string;

  constructor(value: unknown, sqlType: string, operator: string = '=') {
    super(value, operator);
    this.sqlType = sqlType;
  }

  /**
   * Compile to SQL fragment with type cast
   * @param params - Parameter array to append values
   * @param key - Column name (optional)
   * @param formatter - Optional function to format placeholder with cast (driver-specific)
   */
  compile(params: unknown[], key?: string, formatter?: SqlCastFormatter): string {
    const format = formatter ?? defaultFormatter;
    // A list or an object that is not one value of the type would be compared as text, or a list as each of its values: other rows, without an error.
    const v = this.value;
    const json = /^jsonb?$/i.test(this.sqlType);
    if (typeof v === 'function' || (isPlainObject(v) && !json) || (Array.isArray(v) && (formatter?.spreadsLists === true || !(json || this.sqlType.endsWith('[]'))))) throw asNoValue(v, key ?? 'dbCast()');
    const item = listItem(this.value, params, '?', formatter);
    const placeholder = format(item === '?' ? item : `(${item})`, this.sqlType);
    if (key) {
      return `${key} ${this.operator} ${placeholder}`;
    }
    return placeholder;
  }
}

/**
 * Represents an array of values for IN clause with type cast.
 * 
 * @example
 * ```typescript
 * new DBCastArray(['uuid1', 'uuid2'], 'uuid');
 * // → id IN (?::uuid, ?::uuid) (PostgreSQL)
 * // → id IN (?, ?) (SQLite/MySQL)
 * ```
 * 
 * @internal
 */
export class DBCastArray extends DBToken {
  /** The SQL type to cast to */
  readonly sqlType: string;

  constructor(values: unknown[], sqlType: string) {
    super(values, 'IN');
    this.sqlType = sqlType;
  }

  /**
   * Compile to SQL fragment
   * @param params - Parameter array to append values
   * @param key - Column name (optional)
   * @param formatter - Optional function to format placeholder with cast (driver-specific)
   */
  compile(params: unknown[], key?: string, formatter?: SqlCastFormatter): string {
    const arr = this.value as unknown[];
    if (arr.length === 0) {
      // Empty array - always false condition
      return '1 = 0';
    }

    const format = formatter ?? defaultFormatter;
    const placeholder = format('?', this.sqlType);
    const placeholders = comparedItems(arr, params, this.sqlType, formatter, placeholder);

    if (key) {
      return `${key} IN (${placeholders.join(', ')})`;
    }
    return `(${placeholders.join(', ')})`;
  }
}

/**
 * Create a type-cast value
 * 
 * @param value - The value to cast
 * @param sqlType - The SQL type to cast to (e.g., 'uuid', 'jsonb')
 * @param operator - The comparison operator (default: '=')
 */
export function dbCast(value: unknown, sqlType: string, operator: string = '='): DBCast {
  return new DBCast(value, sqlType, operator);
}

/**
 * Create a type-cast UUID value
 * 
 * @param value - The UUID string value
 * @param operator - The comparison operator (default: '=')
 * 
 * @example
 * ```typescript
 * await User.find([[User.id, dbUuid('123e4567-e89b-12d3-a456-426614174000')]]);
 * // → WHERE id = ?::uuid
 * ```
 */
export function dbUuid(value: string, operator: string = '='): DBCast {
  return new DBCast(value, 'uuid', operator);
}

/**
 * Create a type-cast array for IN clause
 * 
 * @param values - Array of values
 * @param sqlType - The SQL type to cast each value to
 */
export function dbCastIn(values: unknown[], sqlType: string): DBCastArray {
  return new DBCastArray(values, sqlType);
}

/**
 * Create a type-cast UUID array for IN clause
 * 
 * @param values - Array of UUID strings
 * 
 * @example
 * ```typescript
 * await User.find([[User.id, dbUuidIn(['uuid1', 'uuid2'])]]);
 * // → WHERE id IN (?::uuid, ?::uuid)
 * ```
 */
export function dbUuidIn(values: string[]): DBCastArray {
  return new DBCastArray(values, 'uuid');
}

/**
 * Create a composite key IN clause
 * 
 * @param columns - Array of column names
 * @param tuples - Array of value tuples (each tuple matches the columns)
 * @returns DBTupleIn instance
 * 
 * @example
 * ```typescript
 * // (tenant_id, id) IN ((1, 10), (1, 20), (2, 30))
 * const condition = dbTupleIn(['tenant_id', 'id'], [[1, 10], [1, 20], [2, 30]]);
 * 
 * // With Column references
 * const condition = dbTupleIn(
 *   [User.tenant_id.columnName, User.id.columnName],
 *   [[1, 10], [1, 20]]
 * );
 * ```
 * 
 * @internal
 */
export function dbTupleIn(columns: string[], tuples: unknown[][]): DBTupleIn {
  return new DBTupleIn(columns, tuples);
}

// ============================================
// DBParentRef - Parent table column reference (for correlated subqueries)
// ============================================

/** 
 * Column reference interface (compatible with Column type)
 * @internal
 */
export interface ColumnRef {
  columnName: string;
  tableName: string;
}

/**
 * Parent table column reference for correlated subqueries.
 * Use this to reference a column from the outer query inside a subquery.
 * Outputs as table.column format for unambiguous references.
 * 
 * @example
 * ```typescript
 * import { parentRef } from 'litedbmodel';
 * 
 * // SELECT * FROM users WHERE users.id IN (
 * //   SELECT orders.user_id FROM orders WHERE orders.user_id = users.id
 * // )
 * await User.find([
 *   User.inSubquery([User.id], Order, [Order.user_id], [
 *     [Order.user_id, parentRef(User.id)]
 *   ])
 * ]);
 * ```
 * 
 * @internal
 */
export class DBParentRef extends DBToken {
  /** The parent column name */
  readonly columnName: string;
  /** The parent table name */
  readonly tableName: string;

  constructor(column: ColumnRef) {
    super(null, '=');
    this.columnName = column.columnName;
    this.tableName = column.tableName;
  }

  /**
   * Compile to SQL - returns table.column format
   */
  compile(_params: unknown[], _key?: string): string {
    return `${this.tableName}.${this.columnName}`;
  }
}

/**
 * Create a parent table column reference for correlated subqueries.
 * 
 * @param column - The column from the parent (outer) query (type-safe Column reference)
 * @returns DBParentRef instance
 * 
 * @example
 * ```typescript
 * // Reference parent's id column in subquery
 * await User.find([
 *   User.inSubquery([User.id], Order, [Order.user_id], [
 *     [Order.user_id, parentRef(User.id)]
 *   ])
 * ]);
 * ```
 */
export function parentRef(column: ColumnRef): DBParentRef {
  return new DBParentRef(column);
}

// ============================================
// DBSubquery - Subquery for IN/NOT IN conditions
// ============================================

/** 
 * Subquery condition info for building SQL
 * @internal
 */
export interface SubqueryCondition {
  column: ColumnRef;
  value: unknown;
}

/**
 * Subquery value for IN/NOT IN conditions.
 * Supports both single and composite key subqueries.
 * Uses table.column format for unambiguous column references.
 * 
 * @example
 * ```typescript
 * // Single key: users.id IN (SELECT orders.user_id FROM orders WHERE orders.status = 'paid')
 * new DBSubquery(
 *   [User.id],        // Parent columns (Column type)
 *   'orders',
 *   [Order.user_id],  // SELECT columns (Column type)
 *   [{ column: Order.status, value: 'paid' }],
 *   'IN'
 * );
 * ```
 * 
 * @internal
 */
export class DBSubquery extends DBToken {
  constructor(
    /** Parent columns to match (single or composite key) - accepts Column type directly */
    public readonly parentColumns: ColumnRef[],
    /** Target table name for subquery */
    public readonly tableName: string,
    /** Columns to SELECT in subquery (must match parentColumns length) - accepts Column type directly */
    public readonly selectColumns: ColumnRef[],
    /** WHERE conditions for subquery */
    public readonly conditions: SubqueryCondition[],
    /** Operator: IN or NOT IN */
    public readonly subqueryOperator: 'IN' | 'NOT IN' = 'IN'
  ) {
    super(null, subqueryOperator);
  }

  /** Format column as table.column */
  private formatColumn(col: ColumnRef): string {
    return `${col.tableName}.${col.columnName}`;
  }

  /**
   * Compile to SQL with parameter binding
   */
  compile(params: unknown[], _key?: string, formatter?: SqlCastFormatter): string {
    const whereParts: string[] = [];

    for (const cond of this.conditions) {
      const colRef = this.formatColumn(cond.column);
      if (cond.value instanceof DBParentRef) {
        // Correlated subquery: reference parent column
        whereParts.push(`${colRef} = ${cond.value.compile(params)}`);
      } else if (cond.value instanceof DBToken) {
        // Other DBToken types
        whereParts.push(cond.value.compile(params, colRef, formatter));
      } else if (cond.value === null) {
        whereParts.push(`${colRef} IS NULL`);
      } else if (Array.isArray(cond.value)) {
        // IN clause within subquery
        if (cond.value.length === 0) {
          whereParts.push('1 = 0');
        } else {
          const placeholders = comparedItems(cond.value, params, (cond.column as { sqlCast?: string }).sqlCast, formatter);
          whereParts.push(`${colRef} IN (${placeholders.join(', ')})`);
        }
      } else {
        // Regular value
        params.push(cond.value);
        whereParts.push(`${colRef} = ?`);
      }
    }

    const whereClause = whereParts.length > 0 ? ` WHERE ${whereParts.map(asOperand).join(' AND ')}` : '';
    const selectClause = this.selectColumns.map(c => this.formatColumn(c)).join(', ');
    const subquery = `SELECT ${selectClause} FROM ${this.tableName}${whereClause}`;

    // Single column vs composite key
    if (this.parentColumns.length === 1) {
      return `${this.formatColumn(this.parentColumns[0])} ${this.subqueryOperator} (${subquery})`;
    } else {
      // Composite key: (table.col1, table.col2) IN (SELECT ...)
      const parentColList = this.parentColumns.map(c => this.formatColumn(c)).join(', ');
      return `(${parentColList}) ${this.subqueryOperator} (${subquery})`;
    }
  }
}

// ============================================
// DBExists - EXISTS/NOT EXISTS subquery condition
// ============================================

/**
 * EXISTS or NOT EXISTS subquery condition.
 * Uses table.column format for unambiguous column references.
 * 
 * @example
 * ```typescript
 * // EXISTS (SELECT 1 FROM orders WHERE orders.user_id = users.id)
 * new DBExists('orders', [{ column: Order.user_id, value: parentRef(User.id) }], false);
 * ```
 * 
 * @internal
 */
export class DBExists extends DBToken {
  constructor(
    /** Target table name for subquery */
    public readonly tableName: string,
    /** WHERE conditions for subquery - accepts Column type directly */
    public readonly conditions: SubqueryCondition[],
    /** If true, use NOT EXISTS instead of EXISTS */
    public readonly notExists: boolean = false
  ) {
    super(null, notExists ? 'NOT EXISTS' : 'EXISTS');
  }

  /** Format column as table.column */
  private formatColumn(col: ColumnRef): string {
    return `${col.tableName}.${col.columnName}`;
  }

  /**
   * Compile to SQL with parameter binding
   */
  compile(params: unknown[], _key?: string, formatter?: SqlCastFormatter): string {
    const whereParts: string[] = [];

    for (const cond of this.conditions) {
      const colRef = this.formatColumn(cond.column);
      if (cond.value instanceof DBParentRef) {
        // Correlated subquery: reference parent column
        whereParts.push(`${colRef} = ${cond.value.compile(params)}`);
      } else if (cond.value instanceof DBToken) {
        // Other DBToken types
        whereParts.push(cond.value.compile(params, colRef, formatter));
      } else if (cond.value === null) {
        whereParts.push(`${colRef} IS NULL`);
      } else if (Array.isArray(cond.value)) {
        // IN clause within subquery
        if (cond.value.length === 0) {
          whereParts.push('1 = 0');
        } else {
          const placeholders = comparedItems(cond.value, params, (cond.column as { sqlCast?: string }).sqlCast, formatter);
          whereParts.push(`${colRef} IN (${placeholders.join(', ')})`);
        }
      } else {
        // Regular value
        params.push(cond.value);
        whereParts.push(`${colRef} = ?`);
      }
    }

    const whereClause = whereParts.length > 0 ? ` WHERE ${whereParts.map(asOperand).join(' AND ')}` : '';
    const subquery = `SELECT 1 FROM ${this.tableName}${whereClause}`;

    return `${this.operator} (${subquery})`;
  }
}

/**
 * The failure of a statement for several rows that is given a list as the value of one column of one row.
 * @internal
 */
export function listAsValue(column: string): TypeError {
  return new TypeError(`a list is no value of a column (in '${column}')`);
}

/** An object with members of its own, as `JSON.parse` makes: no value of a column that holds no JSON. A `Date` or bytes is none. @internal */
export function isPlainObject(v: unknown): boolean {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
}

/** The failure of a list, an object or a function where one value of a column is taken. @internal */
export function asNoValue(v: unknown, column: string): TypeError {
  return Array.isArray(v) ? listAsValue(column) : new TypeError(`${typeof v === 'function' ? 'a function' : 'an object'} is no value of a column (in '${column}')`);
}

/** The error for an SQL value (`dbRaw()`) where a statement for many rows binds the values of a column. @internal */
export function sqlAsValue(column: string): TypeError {
  return new TypeError(`an SQL value such as dbRaw() is not taken here (in '${column}')`);
}
