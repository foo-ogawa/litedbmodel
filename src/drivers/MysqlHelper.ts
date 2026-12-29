/**
 * litedbmodel - MySQL Helper Functions
 *
 * Provides type conversion utilities and MySQL-specific helpers.
 */

import { DBArrayValue, DBCastArray, DBImmediateValue, DBToken, DBTupleIn, listItem, numberText, replacePlaceholders, timeUnit, type SqlCastFormatter } from '../DBValues';

// ============================================
// Type Casting: DB -> TypeScript
// ============================================

/**
 * Cast a value to Date or null
 * MySQL returns Date objects directly for DATETIME/TIMESTAMP columns
 */
export function castToDatetime(val: unknown): Date | null {
  if (val === null || val === undefined) {
    return null;
  }
  if (val instanceof Date) {
    return val;
  }
  if (typeof val === 'string' || typeof val === 'number') {
    const date = new Date(val);
    return isNaN(date.getTime()) ? null : date;
  }
  return null;
}

/**
 * Cast a value to boolean or null
 * MySQL BOOLEAN is actually TINYINT(1), stored as 0/1
 */
export function castToBoolean(val: unknown): boolean | null {
  if (val === null || val === undefined) {
    return null;
  }
  if (typeof val === 'boolean') {
    return val;
  }
  if (typeof val === 'number') {
    return val !== 0;
  }
  if (typeof val === 'string') {
    const lower = val.toLowerCase();
    if (lower === 'true' || lower === '1') {
      return true;
    }
    if (lower === 'false' || lower === '0') {
      return false;
    }
  }
  // Buffer (BIT type)
  if (Buffer.isBuffer(val)) {
    return val[0] !== 0;
  }
  return null;
}

/**
 * Cast a JSON string to array of integers
 */
export function castToIntegerArray(val: unknown): number[] {
  if (val === null || val === undefined) {
    return [];
  }
  if (Array.isArray(val)) {
    return val.map((v) => {
      const n = parseInt(String(v), 10);
      return isNaN(n) ? 0 : n;
    });
  }
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) {
        return parsed.map((v) => {
          const n = parseInt(String(v), 10);
          return isNaN(n) ? 0 : n;
        });
      }
    } catch {
      // Not valid JSON
    }
  }
  return [];
}

/**
 * Cast a JSON string to array of strings
 */
export function castToStringArray(val: unknown): string[] {
  if (val === null || val === undefined) {
    return [];
  }
  if (Array.isArray(val)) {
    return val.map((v) => String(v));
  }
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) {
        return parsed.map((v) => String(v));
      }
    } catch {
      // Not valid JSON
    }
  }
  return [];
}

/**
 * A JSON column's value. `mysql2` decodes the JSON field type, so the value arrives as the JSON value
 * itself — object, array, string, number or boolean — and is returned as is.
 */
export function castToJson(val: unknown): unknown {
  return val ?? null;
}

// ============================================
// Immediate Value Generators (MySQL syntax)
// ============================================

/**
 * Generate CURRENT_TIMESTAMP immediate value
 */
export function Now(): DBImmediateValue {
  return new DBImmediateValue('NOW()');
}

/**
 * Generate NULL immediate value
 */
export function Null(): DBImmediateValue {
  return new DBImmediateValue('NULL');
}

/**
 * Generate TRUE immediate value
 */
export function True(): DBImmediateValue {
  return new DBImmediateValue('TRUE');
}

/**
 * Generate FALSE immediate value
 */
export function False(): DBImmediateValue {
  return new DBImmediateValue('FALSE');
}

// ============================================
// MySQL JSON Helpers
// ============================================

/**
 * The JSON text of `val` as a JSON value. Whether `\` escapes in a quoted literal depends on the server's
 * sql_mode, so the text is written as the hexadecimal literal of its UTF-8 bytes.
 */
function jsonLiteral(val: unknown): DBImmediateValue {
  const hex = Buffer.from(JSON.stringify(val), 'utf8').toString('hex');
  return new DBImmediateValue(`CAST(CONVERT(X'${hex}' USING utf8mb4) AS JSON)`);
}

/**
 * Generate MySQL JSON array from integers
 */
export function jsonIntArray(val: number[]): DBImmediateValue {
  return jsonLiteral(val);
}

/**
 * Generate MySQL JSON array from strings
 */
export function jsonStringArray(val: string[]): DBImmediateValue {
  return jsonLiteral(val);
}

/**
 * Generate MySQL JSON object
 */
export function jsonObject(val: Record<string, unknown>): DBImmediateValue {
  return jsonLiteral(val);
}

// ============================================
// Time Calculation Helpers
// ============================================

/**
 * Generate datetime after current time
 */
export function TimeAfter(
  val: number,
  interval: 'SECOND' | 'MINUTE' | 'HOUR' | 'DAY'
): DBImmediateValue {
  const unit = timeUnit(interval, /^(?:second|minute|hour|day)$/i, 'TimeAfter interval');
  return new DBImmediateValue(`DATE_ADD(NOW(), INTERVAL ${numberText(val, 'TimeAfter value')} ${unit})`);
}

/**
 * Generate date after current date
 */
export function DayAfter(val: number): DBImmediateValue {
  return new DBImmediateValue(`DATE_ADD(CURDATE(), INTERVAL ${numberText(val, 'DayAfter value')} DAY)`);
}

// ============================================
// Utility Functions
// ============================================

/**
 * Convert empty string to NULL
 */
export function empty2null(val: unknown): unknown | DBImmediateValue {
  if (val === '' || val === undefined) {
    return new DBImmediateValue('NULL');
  }
  return val;
}

/**
 * Generate LIKE pattern string
 */
export function makeLikeString(
  src: string,
  front: boolean = true,
  back: boolean = true
): string {
  // Escape special LIKE characters
  const escaped = src.replace(/[%_\\]/g, '\\$&');
  const prefix = front ? '%' : '';
  const suffix = back ? '%' : '';
  return `${prefix}${escaped}${suffix}`;
}

// ============================================
// Type Mapping
// ============================================

/**
 * MySQL to TypeScript type mapping
 */
export const MYSQL_TYPE_TO_TS: Record<string, string> = {
  tinyint: 'number',
  smallint: 'number',
  mediumint: 'number',
  int: 'number',
  integer: 'number',
  bigint: 'number',
  float: 'number',
  double: 'number',
  decimal: 'number',
  numeric: 'number',
  char: 'string',
  varchar: 'string',
  text: 'string',
  tinytext: 'string',
  mediumtext: 'string',
  longtext: 'string',
  blob: 'Buffer',
  tinyblob: 'Buffer',
  mediumblob: 'Buffer',
  longblob: 'Buffer',
  binary: 'Buffer',
  varbinary: 'Buffer',
  date: 'Date',
  datetime: 'Date',
  timestamp: 'Date',
  time: 'string',
  year: 'number',
  json: 'Record<string, unknown>',
  boolean: 'boolean',
  bool: 'boolean',
  bit: 'boolean',
  enum: 'string',
  set: 'string',
};

/**
 * Convert MySQL type to TypeScript type
 */
export function mysqlTypeToTsType(mysqlType: string): string {
  // Handle TINYINT(1) as boolean
  if (mysqlType.toLowerCase().startsWith('tinyint(1)')) {
    return 'boolean';
  }
  const normalized = mysqlType.toLowerCase().split('(')[0].trim();
  return MYSQL_TYPE_TO_TS[normalized] || 'unknown';
}

// ============================================
// SQL Type Casting for Parameters
// ============================================

/**
 * Format a placeholder with SQL type cast for MySQL.
 * MySQL doesn't require explicit casting for UUID (stored as CHAR(36) or BINARY).
 *
 * @param placeholder - The placeholder string (e.g., '?')
 * @param _sqlCast - The SQL type (ignored for MySQL)
 * @returns The placeholder unchanged
 */
export const formatSqlCast: SqlCastFormatter = Object.assign((placeholder: string, _sqlCast: string) => placeholder, {
  spreadsLists: true,
  listOf: (values: unknown[], sqlType: string) => (isExactList(values, sqlType) ? new DBExactList(values) : undefined),
});

// ============================================
// Comparisons with exact numbers (DECIMAL, BIGINT)
//
// mysql2 writes a text as a quoted literal, a number and a bigint without quotes. MySQL compares some texts with a
// DECIMAL or a BIGINT column as DOUBLEs, which hold some 15 digits: neighbouring values are equal there. So is a number
// that is written with an exponent. Such a value is written as the numeral it is, without quotes, which MySQL reads as
// that exact number:
//
// | compared in                                | written as numerals                     |
// |--------------------------------------------|-----------------------------------------|
// | a list of several (IN, NOT IN)             | its texts and numbers with an exponent  |
// | a list of rows (`(a, b) IN ((…))`)          | the same                                |
// | a column of rows (`JOIN (VALUES …)`)        | the same                                |
// | BETWEEN a text and what is no text         | both bounds                             |
// | one value (`=`, `<>`, a list of one)        | only one that MySQL does not hold       |
//
// MySQL cuts or clamps a number that its types do not hold, to one that a row may hold: such a value names no row.
// ============================================

export function isDecimalType(sqlCast: string | undefined): boolean {
  return sqlCast !== undefined && /^\s*(?:numeric|decimal|dec|fixed)\b/i.test(sqlCast);
}

function isBigintType(sqlCast: string | undefined): boolean {
  return sqlCast !== undefined && /^\s*(?:bigint|int8)\b/i.test(sqlCast);
}

// ============================================
// Times with offsets from UTC
//
// MySQL reads the offset of a text where it compares one value, and not in a list of several: such a value of a list that
// is compared with a column of times is cast to a DATETIME, which is what one value alone is compared as.
// ============================================

/** The text of a date and time with its offset from UTC. */
const OFFSET_TIME = /\d[+-]\d\d:\d\d$/;

class DBOffsetTime extends DBToken {
  compile(params: unknown[]): string {
    params.push(this.value);
    return 'CAST(? AS DATETIME(6))';
  }
}

/** `value`, one of several compared with a column of `sqlCast`: a time with an offset as it is compared as one. */
function asTime(value: unknown, sqlCast: string | undefined): unknown {
  return sqlCast === 'timestamp' && typeof value === 'string' && OFFSET_TIME.test(value) ? new DBOffsetTime(value) : value;
}

/** A list of two or more values compared with a column of `sqlCast`, each as {@link asTime} gives it; any other value as it is. @internal */
export function asTimes(values: unknown, sqlCast: string | undefined): unknown {
  if (sqlCast !== 'timestamp') return values;
  if (values instanceof DBArrayValue) {
    const items = values.value as unknown[];
    const times = asTimes(items, sqlCast) as unknown[];
    return times === items ? values : new DBArrayValue(times);
  }
  if (!Array.isArray(values) || values.length < 2) return values;
  const times = values.map((value) => asTime(value, sqlCast));
  return times.every((value, i) => value === values[i]) ? values : times;
}

/** Whether a column of `sqlCast` holds exact numbers that a DOUBLE does not. */
export function isExactType(sqlCast: string | undefined): boolean {
  return isDecimalType(sqlCast) || isBigintType(sqlCast);
}

/**
 * Digits, with a minus sign and a point at most. Written into a statement without quotes, it is that number and nothing
 * else: no other text is written so.
 */
const NUMERAL = /^-?\d+(?:\.\d+)?$/;

/**
 * A number, as a parameter that mysql2 writes without quotes: `text` is a {@link NUMERAL}. It reads as the text in a log,
 * as JSON too. Frozen, so that nothing on the way to the driver changes what is written.
 */
class DBNumeral {
  readonly #text: string;

  constructor(text: string) {
    this.#text = text;
    Object.freeze(this);
  }

  /** How mysql2 writes the parameter, in every SQL mode */
  toSqlString(): string {
    return this.#text;
  }

  toString(): string {
    return this.#text;
  }

  toJSON(): string {
    return this.#text;
  }
}

/** The digits before and after the point of the number that `text` spells, as far as it spells one, zeros not counted. */
function digitsOf(text: string): [whole: number, scale: number] {
  const [, whole = '', fraction = '', exponent = '0'] = /^\s*[+-]?0*(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?/i.exec(text) ?? [];
  let length = fraction.length;
  while (length > 0 && fraction[length - 1] === '0') length--;
  return [Math.max(0, whole.length + Number(exponent)), Math.max(0, length - Number(exponent))];
}

/** A text that is no plain numeral (spaces, a plus sign, an exponent, other characters): it stays a quoted text, and is cast. */
class DBDecimalText extends DBToken {
  constructor(text: string, private readonly type?: string) {
    super(text);
  }

  compile(params: unknown[]): string {
    params.push(this.value);
    if (this.type !== undefined) return `CAST(? AS ${this.type})`;
    const [whole, scale] = digitsOf(this.value as string);
    return `CAST(? AS DECIMAL(${Math.max(1, whole + scale)},${scale}))`;
  }
}

/** Whether no DECIMAL holds a number of these digits. */
const tooLong = (whole: number, scale: number): boolean => scale > 30 || whole + scale > 65;

/** What MySQL reads as a number, whole. */
const NUMBER = /^[ \t-\r]*[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d{1,3})?[ \t-\r]*$/i;

/** `text` as the exact number that it spells; `undefined` where it spells none, or one that no DECIMAL holds. */
function numberOf(text: string): unknown {
  if (!NUMBER.test(text) || tooLong(...digitsOf(text))) return undefined;
  return NUMERAL.test(text) ? new DBNumeral(text) : new DBDecimalText(text);
}

/**
 * Whether `values`, compared with a column of `sqlCast`, may name rows of numbers next to them where MySQL compares them as
 * DOUBLEs: with a DECIMAL that is any of them, and with a BIGINT one that is not an integer up to 2^53 - 1.
 */
function hasNeighbours(values: readonly unknown[], sqlCast: string | undefined): boolean {
  if (!isBigintType(sqlCast)) return true;
  return values.some((value) => value !== null && !(typeof value === 'string' ? /^-?\d{1,16}$/.test(value) && Number.isSafeInteger(Number(value)) : Number.isSafeInteger(typeof value === 'bigint' ? Number(value) : value)));
}

/** The text of an integer that a number does not hold, as mysql2 gives one that it reads: a BIGINT has up to 20 digits. */
const isBigInteger = (value: unknown): boolean => typeof value === 'string' && /^-?[1-9]\d{15,19}$/.test(value) && !Number.isSafeInteger(Number(value));

/**
 * Whether `values`, two or more that a column of `sqlCast` is compared with, are compared as an {@link exactList}: where
 * the column is declared to hold exact numbers and one of them is the text of a number, or where it has no declared type and
 * they are what is read of a BIGINT, numbers and the texts of those past 2^53.
 * @internal
 */
export function isExactList(values: readonly unknown[], sqlCast: string | undefined): boolean {
  if (values.length < 2 || (sqlCast === undefined ? !values.some(isBigInteger) || !values.some((v) => typeof v === 'number' || typeof v === 'bigint') : !isExactType(sqlCast))) return false;
  let texts = false;
  for (const value of values) {
    if (typeof value === 'string') texts ||= numberOf(value) !== undefined;
    // A number that is written with an exponent is a DOUBLE, and so would the others be beside it
    else if (typeof value === 'number' ? String(value).includes('e') && numberOf(String(value)) === undefined : value !== null && typeof value !== 'bigint' && typeof value !== 'boolean') return false;
  }
  return texts && hasNeighbours(values, sqlCast);
}

/**
 * Whether `column` holds numbers of its own, and is one of the `exact` ones: COERCIBILITY is less than 5 of a text, bytes or
 * an ENUM, and a time, of which it is 5 as of a number, is written with `-` after four digits or with `:`. MySQL compares
 * those with the values as they are: `'240101'` is a day too.
 */
const exactly = (column: string, exact: string): string => `(COERCIBILITY(${column}) < 5 OR ${exact} OR ${column} LIKE '____-__-__%' OR ${column} LIKE '%:%')`;

/**
 * `column IN (…)`, of which a column of numbers has to be equal to one of the exact numbers too. MySQL compares a list that
 * holds a text with such a column as DOUBLEs, which are equal for numbers next to each other. A column of texts is compared
 * with the list as it is: a number would name `'001'` and `'1.0'` for 1. The declared type does not say which it is.
 * @internal
 */
export function exactList(column: string, values: readonly unknown[], params: unknown[], not = false): string {
  const list = (items: readonly unknown[]): string => items.map((value) => listItem(value, params)).join(', ');
  // Without any NULL among the numbers, NOT would name rows, where NOT IN of a list with NULL names none
  if (not && values.includes(null)) return `${column} NOT IN (${list(values)})`;
  const numbers: unknown[] = [];
  const years = new Set<number>();
  const days = new Set<string>();
  for (const value of values) {
    const number = typeof value === 'string' ? numberOf(value) : exactNumber(value);
    if (number !== undefined) numbers.push(number);
    if (typeof value !== 'string') continue;
    const [year, day] = [yearOf(value), number === undefined ? yearOfDay(value) : undefined];
    if (year !== undefined) years.add(year);
    if (day !== undefined) days.add(day);
  }
  return `(${not ? 'NOT (' : ''}${column} IN (${list(values)}) AND ${exactly(column, `${column} IN (${list([...numbers, ...years])})${days.size > 0 ? ` OR CONCAT(${column}) IN (${list([...days])})` : ''}`)}${not ? ')' : ''})`;
}

/** The year that a YEAR column takes one or two digits for. In a column of other numbers the list as it is names no 2024 for `'24'`. */
function yearOf(text: string): number | undefined {
  return text.length <= 2 && /^\d\d?$/.test(text) ? Number(text) + (Number(text) < 70 ? 2000 : 1900) : undefined;
}

/** The year of a day, which MySQL compares with a YEAR and with any number: a DATE refuses that number, but not its text. */
function yearOfDay(text: string): string | undefined {
  return /^(\d{4})-\d/.exec(text)?.[1];
}

/** A number that JavaScript writes with an exponent as the exact number it spells; any other as it is. */
function exactNumber(value: unknown): unknown {
  return typeof value === 'number' && String(value).includes('e') ? numberOf(String(value)) : value;
}

/** A bound of BETWEEN beside one that is no text: a text that is no number, such as a day, and a number that the types do not hold stay as they are. @internal */
export function asBound(value: unknown): unknown {
  return (typeof value === 'string' ? numberOf(value) : exactNumber(value)) ?? value;
}

/** A list that is compared as an {@link exactList}, by a column or by a text with its `?`. @internal */
export class DBExactList extends DBToken {
  constructor(values: readonly unknown[]) {
    super([...values], 'IN');
  }

  compile(params: unknown[], key = ''): string {
    const values = this.value as unknown[];
    const [, column, not] = /^\s*((?:[`"]?[\p{L}_][\p{L}\p{N}_$]*[`"]?\.){0,2}[`"]?[\p{L}_][\p{L}\p{N}_$]*[`"]?)(\s+NOT)?\s*$/iu.exec(key) ?? [];
    // Of any other text, the list belongs to a part of it
    if (column === undefined) return `${key} IN (${values.map((value) => listItem(value, params)).join(', ')})`;
    return exactList(column, values, params, not !== undefined);
  }
}

/** `values` that a column of `sqlCast` is compared with, as the value of a condition. @internal */
export function keyList(values: unknown[], sqlCast: string | undefined): unknown[] | DBToken {
  return isExactList(values, sqlCast) ? new DBExactList(values) : asTimes(values, sqlCast) as unknown[];
}

/** One row of keys, or rows of one column, as {@link exactTuples} has them compared. */
class DBExactTuples extends DBTupleIn {
  compile(params: unknown[], _key?: string, formatter?: SqlCastFormatter): string {
    if (this.columns.length === 1) return exactList(this.columns[0], this.tuples.map(([value]) => value), params);
    return `(${this.columns.map((column, i) => `${column} = ${listItem(this.tuples[0][i], params, '?', formatter)}`).join(' AND ')})`;
  }
}

/**
 * `(columns) IN (rows)`. MySQL compares each column of several rows exactly, but a BIGINT with the text of one row as
 * DOUBLEs: one row is written as an `=` for each column. Rows of one column are a list of that column.
 * @internal
 */
export function exactTuples(rows: DBTupleIn, types: readonly (string | undefined)[]): DBTupleIn {
  const { columns } = rows;
  if (rows.tuples.length > 1 && types.includes('timestamp')) rows = new DBTupleIn(columns, rows.tuples.map((tuple) => tuple.map((value, i) => asTime(value, types[i]))));
  const { tuples } = rows;
  const exact = columns.length === 1
    ? isExactList(tuples.map(([value]) => value), types[0])
    : tuples.length === 1 && tuples[0].some((value, i) => typeof value === 'string' && isExactType(types[i]) && numberOf(value) !== undefined && yearOf(value) === undefined);
  return exact ? new DBExactTuples(columns, tuples) : rows;
}

/** Lists in a condition with its own `?`: `column` is compared with the values of the `?` from `first` up to `end`. @internal */
export interface ListPlace {
  readonly column: string;
  readonly name: string;
  readonly table: string | undefined;
  readonly not: boolean;
  readonly first: number;
  readonly end: number;
  /** Where `column [NOT] IN (…)` stands in the text. */
  readonly from: number;
  readonly to: number;
}

/** The values of the `?` of a condition, of which those at `places` are lists that are compared as an {@link exactList}. @internal */
export class DBExactLists extends DBToken {
  constructor(values: readonly unknown[], private readonly places: readonly ListPlace[]) {
    super([...values]);
  }

  compile(params: unknown[], key = ''): string {
    const values = this.value as unknown[];
    let next = 0;
    // A list among the values of several `?` is written by mysql2
    const rest = (text: string): string => replacePlaceholders(text, () => {
      const value = values[next++];
      if (!Array.isArray(value)) return listItem(value, params);
      if (value.some((v) => v instanceof DBToken)) return value.map((v) => listItem(v, params)).join(', ');
      params.push(value);
      return '?';
    });
    let sql = '';
    let at = 0;
    for (const { column, not, first, end, from, to } of this.places) {
      sql += rest(key.slice(at, from));
      sql += exactList(column, values.slice(first, end).flatMap(itemsOf), params, not);
      next = end;
      at = to;
    }
    return sql + rest(key.slice(at));
  }
}

/** The items of a list, or the one value that `value` is. @internal */
export function itemsOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return value instanceof DBArrayValue || value instanceof DBCastArray ? value.value as unknown[] : [value];
}

/**
 * The keys of one column of `JOIN (VALUES …)`, as exact numbers beside the keys themselves; `undefined` where they are not
 * needed. NULL stands for a text that spells no number, and a year for a day. As one key is compared as many are, one text is enough.
 * @internal
 */
export function exactKeys(values: readonly unknown[], sqlCast: string | undefined): unknown[] | undefined {
  if (!isExactType(sqlCast) || values.some((value) => value !== null && !['string', 'number', 'bigint'].includes(typeof value))) return undefined;
  if (!values.some((value) => typeof value === 'string' && numberOf(value) !== undefined) || !hasNeighbours(values, sqlCast)) return undefined;
  return joinedNumbers(values.map((value) => (typeof value === 'string' && numberOf(value) === undefined ? yearOfDay(value) ?? null : value)));
}

/** The key `column` of a `JOIN (VALUES …)` is `key`, and the `number` it spells, as in {@link exactList}. @internal */
export function exactKey(column: string, key: string, number: string): string {
  return `${column} = ${key} AND ${exactly(column, `${column} = ${number}`)}`;
}

/**
 * The keys of one column of `JOIN (VALUES …)`. MySQL gives the column one type for all of them, and that is DOUBLE where
 * one of them is a DOUBLE (a number written with an exponent is), or where no DECIMAL holds the digits of all of them.
 */
function joinedNumbers(values: unknown[]): unknown[] {
  let whole = 0;
  let scale = 0;
  const sent = values.map((value) => {
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') return value;
    const text = String(value);
    const point = text.indexOf('.');
    let before = (point < 0 ? text.length : point) - (text.startsWith('-') ? 1 : 0);
    let after = point < 0 ? 0 : text.length - point - 1;
    // A numeral is written as it is where its digits, zeros included, are those of a DECIMAL
    const written = typeof value === 'string' && after <= 30 && before + after <= 65 && NUMERAL.test(text);
    if (!written) [before, after] = digitsOf(text);
    // No column holds such a number, and NULL names no row
    if (after > 30 || before + after > 65) return null;
    whole = Math.max(whole, before);
    scale = Math.max(scale, after);
    if (written) return new DBNumeral(text);
    return typeof value === 'string' || text.includes('e') ? new DBDecimalText(text) : value;
  });
  // With one type for all the texts, MySQL reports the value that does not fit in it
  return whole + scale > 65 ? values.map((v) => (typeof v === 'string' ? new DBDecimalText(v, 'DECIMAL(65,30)') : v)) : sent;
}

/**
 * Check if a SQL type needs explicit casting in conditions.
 * MySQL never needs explicit casting for UUID.
 */
export function needsSqlCast(_sqlCast: string): boolean {
  return false;
}

