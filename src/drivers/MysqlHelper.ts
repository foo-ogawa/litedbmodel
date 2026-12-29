/**
 * litedbmodel - MySQL Helper Functions
 *
 * Provides type conversion utilities and MySQL-specific helpers.
 */

import { DBImmediateValue, numberText, splitAtPlaceholders, takeMarks, unitText, UNKNOWN_COLUMN, type SqlCastFormatter } from '../DBValues';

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
 * The JSON text of `val` as a MySQL JSON value. A quoted literal's escaping depends on the server's
 * sql_mode (`\` is an escape unless NO_BACKSLASH_ESCAPES), so the text travels as a hexadecimal literal
 * of its UTF-8 bytes, which no sql_mode reads differently and no value can close.
 */
function jsonLiteral(val: unknown): DBImmediateValue {
  const hex = Buffer.from(JSON.stringify(val), 'utf8').toString('hex');
  return new DBImmediateValue(`CAST(CONVERT(X'${hex}' USING utf8mb4) AS JSON)`);
}

export const INT64_MIN = -(2n ** 63n);
export const INT64_MAX = 2n ** 63n - 1n;

/** Whether `v` is an integer of 64 bits, or a boolean, which MySQL takes as 1 or 0. */
export const isInt64 = (v: unknown): boolean =>
  typeof v === 'boolean' || (typeof v === 'bigint' ? v >= INT64_MIN && v <= INT64_MAX : Number.isInteger(v) && Math.abs(v as number) < 2 ** 63);

/**
 * A number for the JSON of a MySQL param: one that is no integer of 64 bits goes as its digits in a text, which every
 * type reads exactly. Out of a JSON number, MySQL reads a fraction to about 16 digits (1e-30 as 9.999999999999999e-31),
 * and so stores another number. NaN and the infinities, which MySQL has no value for, fail here: JSON has none of them
 * either, and the column would get NULL.
 */
export function mysqlNumber(v: unknown): unknown {
  if (typeof v !== 'number' || isInt64(v)) return v;
  if (!Number.isFinite(v)) throw new RangeError(`litedbmodel: MySQL has no value for ${v}`);
  return String(v).replace('e+', 'e');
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
  return new DBImmediateValue(`DATE_ADD(NOW(), INTERVAL ${numberText(val, 'TimeAfter value')} ${unitText(interval, 'TimeAfter interval', ['second', 'minute', 'hour', 'day'])})`);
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
export function empty2null<T>(val: T): T | DBImmediateValue {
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
  listPlaceholder,
  heldKey,
  timePlaceholder,
  unknownCast,
});

/** Marks a `?` compared with a DECIMAL or BIGINT column whose value is the text of a number ({@link numbersWritten}). */
const NUMBER_MARK = '/*n*/';
/** Marks a `?` whose value is written as a number literal ({@link numbersWritten}). */
const LITERAL_MARK = '/*l*/';
/** A `?` whose value is written as a number literal where it is the text of a number. */
export const LITERAL_PLACEHOLDER = `?${LITERAL_MARK}`;
/** The column types compared exactly only with a number literal. */
const EXACT_CAST = /^\s*(?:numeric|decimal|bigint)\b/i;
const PLAIN_TEXT = /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*$/;
const NUMBER_TEXT = /^\s*([+-]?)(?=\.?\d)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?\s*$/;

/**
 * The number literal that compares with every value of a DECIMAL column as `text` does, or `undefined` when `text` is
 * not the text of a number. MySQL reads a literal with an exponent as a DOUBLE and cuts one of more than 81 digits, so
 * the digits are written in their places; digits no column holds (more than 65, or more than 30 after the point) give
 * way to ones that keep the order against every value of a column.
 */
export function exactLiteral(text: string): string | undefined {
  if (text.length <= 30 && PLAIN_TEXT.test(text)) return text.trim();
  const found = NUMBER_TEXT.exec(text);
  if (found === null) return undefined;
  const [, sign, whole, fraction = '', exponent = '0'] = found;
  const all = whole + fraction;
  const first = all.search(/[1-9]/);
  if (first < 0) return '0';
  let last = all.length;
  while (all[last - 1] === '0') last--;
  const digits = all.slice(first, last);
  const point = whole.length - first + Number(exponent); // digits before the point
  const minus = sign === '-' ? '-' : '';
  if (point > 65) return `${minus}1${'0'.repeat(65)}`; // above every value of a column
  const integer = point > 0 ? digits.slice(0, point).padEnd(point, '0') : '0';
  const scale = Math.min(30, 65 - Math.max(point, 0));
  let rest = point >= 0 ? digits.slice(point) : '0'.repeat(Math.min(-point, scale + 1)) + digits;
  if (rest.length > scale) rest = `${rest.slice(0, scale)}1`; // between the same two values of a column
  return rest === '' ? `${minus}${integer}` : `${minus}${integer}.${rest}`;
}

/** The literal to write for `value`; `undefined` when it is not a number, or mysql2 already writes it exactly. */
function literalOf(value: unknown): string | undefined {
  if (typeof value === 'string') return exactLiteral(value);
  // mysql2 (^3.25) writes a number and a bigint unquoted, as their text: exact but for an exponent or more than 30
  // digits. A bigint is compared, not written out, so a long list of ids costs no text for each.
  if (typeof value === 'bigint') return value < MANY_DIGITS && value > -MANY_DIGITS ? undefined : exactLiteral(String(value));
  if (typeof value !== 'number' || Number.isSafeInteger(value)) return undefined;
  const text = String(value);
  return text.includes('e') ? exactLiteral(text) : undefined;
}

/** The smallest number of 31 digits. */
const MANY_DIGITS = 10n ** 30n;

/** The text of a date and time with its offset from UTC. */
const OFFSET_TIME = /\d[+-]\d\d:\d\d$/;
const TIME_CAST = /^\s*timestamp(?:tz)?\s*$/i;

/**
 * The placeholder of a value among several compared with a column of `sqlCast`: MySQL reads the offset of a text where it
 * compares one value, and not in a list of several, so a time with an offset is cast where the column is one of times.
 */
export function timePlaceholder(value: unknown, sqlCast: string | undefined): string {
  return typeof value === 'string' && sqlCast !== undefined && TIME_CAST.test(sqlCast) && OFFSET_TIME.test(value)
    ? 'CAST(? AS DATETIME(6))'
    : '?';
}

/**
 * The placeholder of a value compared, among others or in a join, with a DECIMAL or BIGINT column. mysql2 writes a
 * string in quotes, and MySQL compares such a join, and a list of quoted values (with numbers or NULL among them, for
 * BIGINT), as DOUBLE, which finds other rows: the number is written unquoted, and compares exactly.
 */
export function listPlaceholder(value: unknown, sqlCast: string | undefined): string {
  if (sqlCast === UNKNOWN_COLUMN) return isOffsetTime(value) ? `?${NUMBER_MARK}` : '?';
  if (!isExactNumber(value, sqlCast)) return timePlaceholder(value, sqlCast);
  // An integer below 2^53 names one BIGINT as DOUBLE too: a list of these only stays as given, and costs no more.
  if (typeof value === 'string' && BIGINT_CAST.test(sqlCast!) && INTEGER_TEXT.test(value) && Number.isSafeInteger(Number(value))) return '?';
  return `?${NUMBER_MARK}`;
}

/**
 * The `sqlCast` a list is compared with where the type of its column is not known: that of a DECIMAL column with a text a DOUBLE
 * reads as the number of other rows too ({@link bothWays} compares any column but one of numbers as given), and
 * {@link UNKNOWN_COLUMN} with a time with an offset, which is compared alone.
 */
export function unknownCast(values: readonly unknown[]): string | undefined {
  if (values.some(isOffsetTime)) return UNKNOWN_COLUMN;
  return values.some((v) => typeof v === 'string' && (isLong(v) || literalOf(v)?.includes('.') === true)) ? 'decimal' : undefined;
}

/** Is `value` a day and a time with an offset, which MySQL reads as one? A text of another column may only end as one does. */
function isOffsetTime(value: unknown): boolean {
  const [found, year, month, day, hour] = (typeof value === 'string' ? WHOLE_TIME.exec(value) : null) ?? [];
  return found !== undefined && Number(hour) < 24 && Number(day) > 0 && Number(day) <= new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
}
const WHOLE_TIME = /^(\d{4})-(0[1-9]|1[0-2])-(\d\d)[T ](\d\d):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?[+-](?:0\d|1[0-3]):[0-5]\d$/;

const BIGINT_CAST = /^\s*bigint\b/i;
const INTEGER_TEXT = /^ *[+-]?\d+ *$/;

/** Is `value` to be written as a number literal where a column of `sqlCast` is compared with it exactly? */
function isExactNumber(value: unknown, sqlCast: string | undefined): boolean {
  return sqlCast !== undefined && EXACT_CAST.test(sqlCast) && literalOf(value) !== undefined;
}

/**
 * `value` as a key compared column with column — in a row of a list of keys, or of a table of VALUES — or `null` where no
 * DECIMAL column holds its digits: such a comparison rounds it to 30 decimals or 65 digits, which names another key.
 */
export function heldKey(value: unknown, sqlCast: string | undefined): unknown {
  if (sqlCast === undefined || !EXACT_CAST.test(sqlCast)) return value;
  const literal = literalOf(value);
  if (literal === undefined) return value;
  const [whole, fraction = ''] = literal.replace(/^[+-]/, '').split('.');
  return fraction.length > 30 || whole.length + fraction.length > 65 ? null : value;
}

/** A value mysql2 writes as its text, unquoted. */
class NumberLiteral {
  constructor(private readonly text: string) {}

  toSqlString(): string {
    return this.text;
  }
}

/** One item of a list the library or a condition writes, and a column by its name. */
const ITEM = String.raw`(?:\?(?:\/\*n\*\/)?|-?\d+(?:\.\d+)?|NULL|'[^'?\\]*'|\w+\(\s*\))`;
const NAME = String.raw`(?:\x60?\w+\x60?\.)?\x60?\w+\x60?`;
/** Where an operand starts: after anything else, what precedes may bind the first name of a part, not the whole of it. */
const BEFORE = String.raw`(?<=(?:^|[(,]|(?<![\w$.\x60])(?:AND|OR|WHERE|ON|HAVING|WHEN))\s*)`;
/** Where an operand ends, for `BETWEEN`, whose last value an operator after it would bind. */
const AFTER = String.raw`(?=\s*(?:$|[),;]|(?:AND|OR|XOR|ORDER|GROUP|HAVING|LIMIT|FOR|THEN|ELSE|END|UNION|WINDOW|LOCK)(?![\w$])))`;
/** `column [NOT] IN (items)`, `column [NOT] BETWEEN ? AND ?` and `? [NOT] IN (columns)`, each an operand of its own. */
const MARKED = new RegExp(
  BEFORE +
    String.raw`(?<![\w\x60.])(?:(\(\s*${NAME}\s*\)|${NAME})(\s+NOT)?\s+(?:IN\s*\(\s*(${ITEM}(?:\s*,\s*${ITEM})*)\s*\)|BETWEEN\s+(\?(?:\/\*n\*\/)?)\s+AND\s+(\?(?:\/\*n\*\/)?)${AFTER})` +
    String.raw`|\?\/\*n\*\/(\s+NOT)?\s+IN\s*\(\s*(${NAME}(?:\s*,\s*${NAME})*)\s*\))`,
  'gi'
);

/**
 * False for a column of numbers, true for any other: a text, bytes, an `ENUM`, a `SET`, a date or a time. A constant of
 * the column, whose comparison with numbers is then not evaluated. A date must not be: MySQL reads a number of a list as
 * a date only where every item of the list is one.
 */
export const comparedAsGiven = (column: string): string => `COERCIBILITY(${column}) < 5 OR COERCIBILITY(IFNULL(${column}, ${column})) < 5`;

/** A text a YEAR column may read as another year than its number says: of one or two digits, or of no number. */
const readAsYear = (value: unknown): boolean => typeof value === 'string' && (SHORT_NUMBER.test(value) || literalOf(value) === undefined);
const SHORT_NUMBER = /^\s*\+?\d{1,2}(\.\d*)?\s*$/;
/** A number of more digits than a DOUBLE holds apart. */
const isLong = (value: unknown): boolean => (literalOf(value)?.replace(/^[^1-9]*|\./g, '').length ?? 0) > 15;
/** A number of more digits than a DOUBLE holds apart, which one reads as a year. */
const besideYear = (value: unknown): boolean => isLong(value) && /^(?:19\d\d|20\d\d|21\d\d)$/.test(String(Number(literalOf(value))));
/**
 * True of a value of the four digits of a year, the only values a YEAR holds but 0. A column of numbers compares such a
 * value exactly as given, so the row is left as the version before finds it.
 */
const holdsYear = (column: string): string => `(${column} + 0 BETWEEN 1901 AND 2155 AND ${column} + 0 = FLOOR(${column} + 0))`;

/** The values bound as texts, as a column compared as a text reads them. */
const asTexts = (values: unknown[]): unknown[] => values.map((v) => (typeof v === 'number' || typeof v === 'bigint' ? String(v) : v));

/** One marked part of a statement and the values it binds, written to name a row of a number column by its number. */
function bothWays(found: RegExpMatchArray, values: unknown[]): [string, unknown[]] {
  const [text, column, not, items, low, high, reversedNot, columns] = found;
  if (column !== undefined && values.some(isOffsetTime)) {
    // MySQL reads the offset of a text it compares alone, and in a list only of a time: a column of times is compared with those.
    if (items === undefined) return [`(${not === undefined ? '' : 'NOT '}(${column} >= ${low} AND ${column} <= ${high}))`.split(NUMBER_MARK).join(''), values];
    const isTime = `(COERCIBILITY(${column}) = 5 AND COERCIBILITY(IFNULL(${column}, ${column})) < 5)`;
    const times = items.split(`?${NUMBER_MARK}`).join('CONCAT(CAST(? AS DATETIME(6)))'); // texts all: in a list with a time MySQL reads the others as times, or fails
    const both = `((NOT ${isTime} AND ${column} IN (${items.split(NUMBER_MARK).join('')})) OR (${isTime} AND ${column} IN (${times})))`;
    return [not === undefined ? both : `(NOT ${both})`, [...values, ...values]];
  }
  // Numbers with no text of a number among them are compared as the numbers they are.
  if (!values.some((v) => typeof v === 'string' && literalOf(v) !== undefined)) return [text.split(NUMBER_MARK).join(LITERAL_MARK), values];
  if (column !== undefined) {
    // The statement of the version before, which a number column compares as DOUBLE, narrowed there by the numbers.
    const given = items === undefined ? `${column} BETWEEN ${low} AND ${high}` : `${column} IN (${items})`;
    const year = values.some(readAsYear) && !values.some(besideYear) ? `${holdsYear(column)} OR ` : '';
    const both = `(${given} AND (${comparedAsGiven(column)} OR ${year}${given.split(NUMBER_MARK).join(LITERAL_MARK)}))`;
    return [not === undefined ? both : `(NOT ${both})`, [...values, ...values]];
  }
  const names = columns.split(',').map((name) => name.trim());
  const each = names.map((name) => `CONCAT(${name})`).join(', ');
  // Column by column: MySQL reads no number of a list of columns as a date.
  const numbered = names.map((name) => `${LITERAL_PLACEHOLDER} = ${name}`).join(' OR ');
  const both = `(? IN (${columns}) AND (? IN (${each}) OR ${numbered}))`;
  return [reversedNot === undefined ? both : `(NOT ${both})`, [values[0], ...asTexts(values), ...names.map(() => values[0])]];
}

/** `sql` with each marked part written both ways ({@link bothWays}), and its values. */
function comparedBothWays(sql: string, values: unknown[]): [string, unknown[]] {
  let text = '';
  const bound: unknown[] = [];
  let from = 0;
  let used = 0;
  const places = (part: string): number => splitAtPlaceholders(part).length - 1;
  for (const found of sql.matchAll(MARKED)) {
    if (!found[0].includes(NUMBER_MARK)) continue;
    const before = sql.slice(from, found.index);
    const kept = places(before);
    const own = found[0].split('?').length - 1; // no text of a part holds one
    const [written, its] = bothWays(found, values.slice(used + kept, used + kept + own));
    text += before + written;
    // One by one: a list longer than the arguments of a call can be.
    for (let i = used; i < used + kept; i++) bound.push(values[i]);
    for (const value of its) bound.push(value);
    used += kept + own;
    from = found.index + found[0].length;
  }
  return [text + sql.slice(from), [...bound, ...values.slice(used)]];
}

/**
 * `target`, comparing each list {@link listPlaceholder} marked as given and, in a number column, as numbers too, writing
 * the numbers as literals and removing the marks: a mark of any other form is dropped, which leaves the statement of the version
 * before. Only the text of a number is written unquoted; mysql2 quotes any other value. A middleware sees the statement
 * with the marks and the values the application gave.
 */
export function numbersWritten(target: { query(sql: string, values?: unknown[]): Promise<[unknown, unknown]> }) {
  return {
    query(sql: string, values?: unknown[]): Promise<[unknown, unknown]> {
      if (values === undefined || !(sql.includes(NUMBER_MARK) || sql.includes(LITERAL_MARK))) return target.query(sql, values);
      const [both, bound] = sql.includes(NUMBER_MARK) ? comparedBothWays(sql, values) : [sql, values];
      const written = bound.slice();
      const text = takeMarks(both, LITERAL_MARK, (place) => {
        const literal = literalOf(written[place]);
        if (literal !== undefined) written[place] = new NumberLiteral(literal);
      });
      return target.query(text.split(NUMBER_MARK).join(''), written);
    },
  };
}

/**
 * The placeholders of the key `value` of one row of a table of VALUES, or of one tuple, whose values are pushed onto
 * `params`. A text stays a text; with `numbered` its number follows, `NULL` where the text is no number. Digits no
 * DECIMAL column holds are bound as `NULL` ({@link heldKey}). `written` is what is bound for `value`.
 */
export function pushKey(value: unknown, sqlCast: string | undefined, numbered: boolean, params: unknown[], written = value): string[] {
  const text = typeof value === 'string';
  const bound = heldKey(written, sqlCast);
  params.push(bound);
  const own = text ? '?' : exactPlaceholder(bound, sqlCast);
  if (!numbered) return [own];
  const number = text && literalOf(value) === undefined ? null : heldKey(written, sqlCast);
  params.push(number);
  return [own, exactPlaceholder(number, sqlCast)];
}

/** {@link listPlaceholder} where no list is rewritten: the number alone is compared. */
export function exactPlaceholder(value: unknown, sqlCast: string | undefined): string {
  return isExactNumber(value, sqlCast) ? LITERAL_PLACEHOLDER : '?';
}

/** Does a key compared with a column of `sqlCast` hold the text of a number, so that its number goes beside it? */
export function isNumberText(value: unknown, sqlCast: string | undefined): boolean {
  return typeof value === 'string' && isExactNumber(value, sqlCast);
}

/**
 * The column `own` matched with `text` and, a number column, with the number of that text where it has one. The number is
 * compared only where the text matches, so that no other row is compared with a number.
 */
export function matchesBoth(own: string, text: string, number: string): string {
  return `${own} = ${text} AND IF(${own} = ${text}, ${comparedAsGiven(own)} OR ${number} IS NULL OR ${own} = ${number}, FALSE)`;
}

/**
 * Check if a SQL type needs explicit casting in conditions.
 * MySQL never needs explicit casting for UUID.
 */
export function needsSqlCast(_sqlCast: string): boolean {
  return false;
}

