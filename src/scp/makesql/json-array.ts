/**
 * litedbmodel v2 SCP — a list of values, on the three dialects.
 *
 * PostgreSQL binds an array (`= ANY(?)`, `UNNEST(?::t[], …)`) and SQLite its JSON text, which `json_each` expands: ONE parameter. MySQL
 * takes a parameter for each value (`IN (?, …)`), which the generated code writes at the call (`value-lists.ts`). The records of a
 * batch write are the JSON text on MySQL too, read by `JSON_TABLE`, each element as the declared type of the column it is compared
 * with, so the comparison is exact (#376).
 *
 * What `DBModel` and the generated code write is made here alone. That the three name the same rows is in
 * `test/scp/json-array-parity.test.ts`.
 */

import { HAS_NULL, LIST_START, listPart, NO_TIMES_OF_DAY, NULLS_LEFT_OUT, TIMES_OF_DAY, VALUE_NUMBER } from './value-lists';
import { append } from '../../append';
import { conditionNames, DBToken, ownColumn, TEXT_OR_PLACEHOLDER, type OtherTable, type SqlCastFormatter } from '../../DBValues';
import { formatLocalDateTime } from '../../TypeCast';
import { holdsSkip, skipAsValue } from '../../Column';
import { getSqlCastFormatter } from '../../drivers';
import { BYTES, normalizeSqlTypeToken, pgElementType, sqlTypeToBcScalar, isExactNumber } from '../coltype';
import type { Dialect } from './handler';
import { inferPgType, pgAnyOf, pgCastArray, pgUnnestArray, pgUnnestArrayForms } from '../../drivers/pg-array-param';
import { tableOf } from '../../drivers/types';
import { assertOneValue, isListOrObject } from '../../one-value';

export { assertOneValue, isListOrObject };
import { Unsupported } from '../unsupported';

/** Dialects that use the single-JSON-param array forms (everything except PostgreSQL). */
// @implements SQL-2
export type JsonArrayDialect = 'mysql' | 'sqlite';

/**
 * The DECLARED SQL type of each column a condition object names (`column → 'BIGINT'`), from the model's
 * schema. A column absent here has no known type and takes the untyped form ({@link mysqlKeyRead}).
 */
// @implements SQL-2
export type ColumnTypes = Readonly<Record<string, string>>;

/** The name of a column, with its table or without. */
// @implements SQL-2
const COLUMN_NAME = '(?:(?:`[^`]+`|[\\p{L}_$][\\p{L}\\p{N}_$]*)\\.)*(?:`[^`]+`|[\\p{L}_$][\\p{L}\\p{N}_$]*)';
/** What a comparison follows where nothing before it is of its first operand: `price + tax IN (?)` is one of the sum. */
// @implements SQL-2
const CONDITION_START = '(?:\\(|\\b(?:AND|OR|NOT|WHERE|ON|HAVING|WHEN)\\s)';

/** A column at the end of a piece of a condition, where the comparison it starts stands alone, and what is before it. @internal */
// @implements SQL-2
export const COLUMN_LAST = new RegExp(`^(|[\\s\\S]*${CONDITION_START}\\s*)(${COLUMN_NAME})$`, 'iu');

/** A column in parentheses of its own, `(c) IN (…)`, is the column. */
// @implements SQL-2
const IN_PARENTHESES = new RegExp(`((?:^|${CONDITION_START})\\s*)\\(\\s*(${COLUMN_NAME})\\s*\\)(?=\\s*$|\\s+(?:NOT\\s+)?(?:IN|BETWEEN)\\b)`, 'giu');
/** The quoted texts and the comments of a condition where MySQL takes `\` for an escape, as it does by default, and `#` for a comment. */
// @implements SQL-2
const ESCAPED_TEXT = /'(?:[^'\\]|\\[\s\S]|'')*'|"(?:[^"\\]|\\[\s\S]|"")*"|`[^`]*`|(?:#|--)[^\n]*|\/\*[\s\S]*?\*\//g;
/** `text` without the parentheses around a column alone. What stands in a quoted text or a comment, whether a `\` in it is an escape or not, is left as it is. */
// @implements SQL-2
function withoutParentheses(text: string): string {
  let quoted: RegExpMatchArray[] | undefined;
  return text.replace(IN_PARENTHESES, (found: string, lead: string, column: string, at: number) => {
    quoted ??= [...text.matchAll(TEXT_OR_PLACEHOLDER), ...text.matchAll(ESCAPED_TEXT)];
    return quoted.some((q) => q.index! < at && at < q.index! + q[0].length) ? found : lead + column;
  });
}

/** What a list is read with: each is written here, and {@link LIST_FORMS} is made of the same. */
// @implements SQL-2, SQL-3
const jsonColumn = (name: string, type: string, path: string): string => `${name} ${type} PATH '${path}'`;
// @implements SQL-2, SQL-3
const jsonUnquote = (name: string): string => `JSON_UNQUOTE(${name})`;
// @implements SQL-2, SQL-3
const KEYS = '_keys';
// @implements SQL-2, SQL-3
const JSON_EACH = 'json_each(?)';
/** An element of {@link JSON_EACH}. `value` is a column, which keeps a TEXT column from reading a number as text; `+value` is
 * not one, and compares as a parameter of `IN (?)` does. */
// @implements SQL-2, SQL-3
const EACH_VALUE = '+value';
// @implements SQL-2, SQL-3
const jsonPath = (path: string): string => `json_extract(value, '${path}')`;
// @implements SQL-2, SQL-3
const unnestOf = (arrays: string): string => `UNNEST(${arrays})`;
// @implements SQL-2, SQL-3
const listSubquery = (select: string, from: string): string => `SELECT ${select} FROM ${from}`;
/**
 * What a batch is compiled with in place of its keys, whose number is no part of the text: the list of a key column. Its
 * one key has a part made at start, so that no value of a condition is taken for it.
 */
// @implements REL-1-1
export const PLACEHOLDER_KEYS: unknown[] = [`keys${Math.random().toString(36).slice(2)}`];

/** The declared type of the column of `table` that `ref` names, as the database reads a name: in any case, and in quotes. */
// @implements SQL-2, COL-3
export function typeNamed(columnTypes: ColumnTypes, table: string, ref: string): string | undefined {
  const name = ownColumn(ref.replace(/`/g, ''), table)?.toLowerCase();
  return Object.entries(columnTypes).find(([column]) => column.toLowerCase() === name)?.[1];
}

/** The type of an element compared with a DECIMAL column, before the values are known ({@link decimalList} writes the scale). */
// @implements SQL-2, COL-3
export const DECIMAL_LIST = 'DECIMAL(65,s)';

/** Starts a statement of generated code that has a {@link DECIMAL_LIST}: the runtime removes it and writes the scales.
 * At the head, what a runtime adds after the statement (a part, a tail, the lock of a read) leaves it there. */
// @implements SQL-2, COL-3
export const DECIMAL_MARK = '/*d*/';

/**
 * `text` with the scale of its first {@link DECIMAL_LIST}, from the values of the column it reads ({@link scaleOf}).
 * `DECIMAL(65,s)` holds 65 − s digits before the point and rounds what has more after it, so no smaller or larger scale
 * reads every value a DECIMAL column may hold.
 */
// @implements SQL-2, COL-3
export function decimalList(text: string, values: readonly unknown[]): string {
  return text.includes(DECIMAL_LIST) ? text.replace(DECIMAL_LIST, `DECIMAL(65,${scaleOf(values)})`) : text;
}

/** The most digits a value of `values` has after the point, the zeros at its end left out: 30 at most, as a column has. */
// @implements SQL-2, COL-3
function scaleOf(values: readonly unknown[]): number {
  let scale = 0;
  for (const value of values) {
    const digits = String(value);
    if (digits.includes('e') || digits.includes('E')) {
      const [, fraction = '', exponent = '0'] = /^\s*[+-]?\d*(?:\.(\d*))?(?:[eE]([+-]?\d+))?/.exec(digits)!;
      scale = Math.max(scale, fraction.replace(/0+$/, '').length - Number(exponent));
      continue;
    }
    // Without an exponent the digits are counted in place: a regular expression for each value of a long list costs.
    const point = digits.indexOf('.');
    if (point < 0) continue;
    let end = digits.length;
    while (digits.charCodeAt(end - 1) === 48) end--;
    scale = Math.max(scale, end - point - 1);
  }
  return Math.min(scale, 30);
}

/**
 * `sql`, a statement of generated code, with the scale of each {@link DECIMAL_LIST} outside a text, from the values of the
 * list the `?` before it takes (the list, or its JSON), at the path that follows it (`$`, `$[n]` or `$.name`). A fraction
 * is a string in the JSON of a list of MySQL, so parsing it keeps its digits.
 */
// @implements SQL-2, COL-3
export function writeScales(sql: string, params: readonly unknown[]): string {
  const holes: number[] = [];
  const texts: (readonly [number, number])[] = [];
  for (const found of sql.matchAll(TEXT_OR_PLACEHOLDER)) {
    if (found[0] === '?') holes.push(found.index);
    else texts.push([found.index, found.index + found[0].length]);
  }
  return sql.replace(/DECIMAL\(65,s\)(?= PATH '([^']*)')/g, (match: string, path: string, at: number) => {
    if (texts.some(([start, end]) => start <= at && at < end)) return match;
    const param = params[holes.filter((hole) => hole < at).length - 1];
    // A list left out is none: it matches no row, at any scale.
    let values = ((typeof param === 'string' ? JSON.parse(param) : param) ?? []) as unknown[];
    if (path.startsWith('$[')) values = values.map((e) => (e as unknown[])[Number(path.slice(2, -1))]);
    else if (path.startsWith('$.')) values = values.map((e) => (e as Record<string, unknown>)[path.slice(2)]);
    return `DECIMAL(65,${scaleOf(values)})`;
  });
}

/**
 * How MySQL reads ONE key element out of the JSON param: the columns of its `JSON_TABLE`, what a column is equal to, the element as the
 * type of the column, and what else holds of the column (`also`), by names that are none of the application.
 */
// @implements SQL-2, COL-3
export interface KeyElement {
  readonly columns: readonly string[];
  readonly select: string;
  readonly value: string;
  readonly also?: (column: string, text?: string) => string;
}

/** How the elements of a list are read: as `type`, and with `asText` as their texts too. */
// @implements SQL-2, COL-3
interface ElementRead {
  readonly type: string;
  readonly text: boolean;
  readonly asText: boolean;
  /** Its values have more digits before the point and after it than one DECIMAL holds. */
  readonly wide: boolean;
  /** One of them has more than 30 decimals, which a DECIMAL would round. */
  readonly fine: boolean;
  /** One of them is no number: a DECIMAL reads it as NULL. */
  readonly mixed: boolean;
}

/**
 * How a column declared `sqlType` is compared with the elements of a list, so that it finds the rows `=` of each finds. MySQL compares a
 * column of texts with a number, and a column of numbers with a text it reads, as `DOUBLE`s: '001', '1' and '1.0' are one to it, and so are
 * neighbours of 16 digits. So an element that is a text is compared as its text, and in a column of numbers as a number too. A number is
 * compared as a number, as it is alone. `values` are those of the list; without them, in generated code, the elements are what the type
 * of the column gives, a text for a DECIMAL.
 */
// @implements SQL-2, COL-3
function elementRead(sqlType: string | undefined, values?: readonly unknown[]): ElementRead {
  const read = { ...mysqlKeyRead(sqlType), asText: false, wide: false, fine: false, mixed: false };
  if (sqlType === undefined || sqlType.endsWith('[]')) return read;
  if (values === undefined) return { ...read, asText: read.type === DECIMAL_LIST };
  // A number under the last decimal of the type would be read as 0.
  if (!values.some((v) => (typeof v === 'string' ? !read.text || v.length > 15 : typeof v === 'number' && v !== 0 && Math.abs(v) < 1e-30))) return read;
  let [whole, fraction] = [0, 0];
  let long = false;
  let numbers = true;
  for (const v of values) {
    if (v === null || typeof v === 'boolean') continue;
    const digits = digitsOf(v);
    if (digits === undefined) {
      numbers = false;
      continue;
    }
    long ||= digits[0] + digits[1] > 15;
    [whole, fraction] = [Math.max(whole, digits[0]), Math.max(fraction, digits[1])];
  }
  const parts = { wide: whole + Math.min(fraction, 30) > 65, fine: fraction > 30, mixed: !numbers };
  // The column of a list read as texts may be one of numbers, which a DOUBLE tells apart but for those of many digits.
  if (read.text) return long ? { type: DECIMAL_LIST, text: false, asText: true, ...parts } : read;
  if (read.type !== DECIMAL_LIST && !(read.type === 'DOUBLE' ? long : whole > 35)) return { ...read, asText: true, fine: read.type !== 'DOUBLE' && fraction > 30, mixed: !numbers };
  return { type: DECIMAL_LIST, text: false, asText: true, ...parts };
}

/** Is `v` a day with a time of it, to a column of dates that is declared as one of texts or of times? */
// @implements SQL-2, COL-3
const isTimeOfDay = (v: unknown): boolean => /^\s*(?:\d{12}(?:\d\d)?(?:\.\d*)?\s*$|\d+[-/]\d+[-/]\d+[T\s]+\d)/.test(String(v));

/** The declared types of a column of dates whose list is read as texts. */
// @implements SQL-2, COL-3
const READ_AS_TEXTS = /^(?:(?:VAR)?CHAR|TEXT|UUID|DATE|DATETIME|TIMESTAMP(?:TZ)?)$/;

/** {@link elementRead} applied to one element, called `name` in the `JSON_TABLE` that is called `table` where that is given. */
// @implements SQL-2, COL-3
export function mysqlKeyElement(name: string, path: string, sqlType: string | undefined, values?: readonly unknown[], table = ''): KeyElement {
  if (sqlType === BYTES) return { columns: [jsonColumn(name, 'JSON', path)], select: `UNHEX(${jsonUnquote(`${table}${name}`)})`, value: `${table}${name}` };
  const read = elementRead(sqlType, values);
  const [item, value, whole, time] = ['item', 'value', 'whole', 'time'].map((of) => `_lm_${of}_${name}`);
  if (!read.asText) {
    if (READ_AS_TEXTS.test(sqlType ?? '') && values?.some(isTimeOfDay) === true) {
      const text = jsonUnquote(`${table}${item}`);
      return { columns: [jsonColumn(item, 'JSON', path), jsonColumn(time, 'DATETIME(6)', path)], select: text, value: text, also: (column) => wholeDay(column, `${table}${time}`) };
    }
    const select = read.text ? jsonUnquote(`${table}${name}`) : `${table}${name}`;
    return { columns: [jsonColumn(name, values === undefined ? read.type : decimalList(read.type, values), path)], select, value: select };
  }
  const scaled = values === undefined ? read.type : decimalList(read.type, read.wide ? ['1e-30'] : values);
  const select = jsonUnquote(`${table}${item}`);
  return {
    columns: [jsonColumn(item, 'JSON', path), jsonColumn(value, scaled, path), ...(read.wide ? [jsonColumn(whole, 'DECIMAL(65,0)', path)] : []), jsonColumn(time, 'DATETIME(6)', path)],
    select,
    value: `${table}${value}`,
    // A column of texts is compared with no number: a write fails where a row of it is none. A DOUBLE equals no DECIMAL of many
    // digits, and a day or a time is '240104' as a text and another number.
    also: (column, text = select) =>
      `(COERCIBILITY(${column}) < 5 OR ${column} = ${table}${value}${read.fine ? ` AND ${text} NOT REGEXP '[.][0-9]{30,}[1-9]'` : ''}${read.wide ? ` OR ${column} = ${table}${whole}` : ''}${read.mixed ? ` OR ${table}${value} IS NULL AND COERCIBILITY(IFNULL(${column}, ${column})) >= 5` : ''} OR ${comparedAsText(column, `${table}${time}`)})`,
  };
}

/**
 * Is `column`, which is not one of texts, to be found by the text of an element: is it a DOUBLE or a TIME, or a day or the time of one
 * that is `time`, the element as a time? A DATE equals a text with a time of the day, which `=` with that value does not find.
 */
// @implements SQL-2, COL-3
const comparedAsText = (column: string, time: string): string =>
  `JSON_TYPE(JSON_EXTRACT(JSON_ARRAY(${column}), '$[0]')) IN ('DOUBLE', 'TIME') OR ${NO_NUMBER(column)} AND ${column} = ${time}`;

/** The text of a number, as MySQL reads one, with its sign, its digits before and after the point and its exponent. */
// @implements SQL-2, COL-3
const NUMBER_TEXT = /^\s*[+-]?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?\s*$/;

/** How many digits `v` has before the point and after it, the zeros at its ends left out; `undefined` where it is no number. */
// @implements SQL-2, COL-3
export function digitsOf(v: unknown): readonly [number, number] | undefined {
  const [, whole = '', fraction = '', exponent = '0'] = NUMBER_TEXT.exec(String(v)) ?? [];
  if (whole === '' && fraction === '') return undefined;
  const moved = Number(exponent);
  return [Math.max(0, whole.replace(/^0+/, '').length + moved), Math.max(0, fraction.replace(/0+$/, '').length - moved)];
}

/**
 * How MySQL reads a KEY element that is compared with a column — the ONE key rule of every MySQL
 * single-JSON-param form: the membership predicates ({@link inListPredicate} / {@link tupleInPredicate})
 * and the batch UPDATE's JOIN key (`json-batch.ts` `mysqlUpdateManyJson`). Chosen from the key column's
 * DECLARED type so the comparison against the column is SAME-TYPED and exact (#376):
 *
 *  - integer / boolean → `DECIMAL(65,30)`, DECIMAL / NUMERIC → {@link DECIMAL_LIST}: an integer or decimal column compares to a
 *    decimal EXACTLY, and the element is read exactly whether it arrives as a JSON number (a bc `int`,
 *    {@link encodeJsonParam}) or as a digit string (a decimal is a bc `string`). A `JSON_UNQUOTE`d string
 *    would instead be compared as DOUBLE, which put every key past 2^53 — and every long-digit decimal —
 *    onto its double neighbours (`1234567890123456789` matched `…700`, `…701`, `…800`).
 *  - FLOAT / DOUBLE / REAL → `DOUBLE`.
 *  - every other type (text, uuid, date/time, json) → the element as text (`JSON_UNQUOTE`), so the
 *    column's own collation / temporal conversion applies, and arbitrary-length text survives (a
 *    `CHAR`-typed column would truncate at 255).
 *  - NO declared type → the JSON value itself: MySQL compares the column converted to JSON with the
 *    element under JSON rules, which is exact for a number key and for a string key alike and never
 *    widens to DOUBLE. It is strict on the JSON type — a digit string does not match an integer or
 *    decimal column — so the schema-carrying paths (emitter, relation, write node, decorator adapter)
 *    pass the declared type.
 *
 * An undeclared/unknown SQL type is a hard error ({@link sqlTypeToBcScalar}), never a silent text read.
 */
// @implements SQL-2, COL-3
export function mysqlKeyRead(sqlType: string | undefined): { type: string; text: boolean } {
  return sqlType === undefined ? { type: 'JSON', text: false } : mysqlJsonRead(sqlType);
}

/**
 * How MySQL reads a JSON element for a column of the DECLARED SQL type `sqlType`: the `JSON_TABLE`
 * column type, and whether the read is the element's unquoted text. The ONE rule every MySQL
 * single-JSON-param form compares a column by when the schema is known — the keys ({@link mysqlKeyRead})
 * and the records an insert-or-ignore tells duplicates by (`tx.ts`). The columns a batch writes are read by
 * `json-batch.ts` `mysqlJsonTableColumn`:
 * integer / boolean → `DECIMAL(65,30)`, DECIMAL / NUMERIC → {@link DECIMAL_LIST}, FLOAT / DOUBLE → `DOUBLE`, everything else
 * → `JSON` read as text. An unknown SQL type is a hard error ({@link sqlTypeToBcScalar}).
 */
// @implements SQL-2, COL-3
export function mysqlJsonRead(sqlType: string): { type: string; text: boolean } {
  if (sqlType.endsWith('[]')) return { type: 'JSON', text: true }; // An array is stored as its JSON text.
  const scalar = sqlTypeToBcScalar(sqlType);
  const base = normalizeSqlTypeToken(sqlType);
  if (base === 'DECIMAL' || base === 'NUMERIC') return { type: DECIMAL_LIST, text: false };
  if (scalar === 'int' || scalar === 'bool') return { type: 'DECIMAL(65,30)', text: false };
  if (scalar === 'float') return { type: 'DOUBLE', text: false };
  return { type: 'JSON', text: true };
}

/**
 * The STATIC, value-length-INDEPENDENT membership predicate for `col` — the ONE place each dialect's
 * IN-list TEXT lives, so a caller never re-spells it. `columnType` is the column's DECLARED
 * SQL type when the caller has the schema:
 *
 *  - **PostgreSQL**: `col = ANY(?)` with NO element-type cast (#46). A value-inferred cast is wrong for
 *    every column whose type is not recoverable from the values (`inferPgArrayType([])` = `text[]` →
 *    `integer = text` on an EMPTY int list; a uuid list is indistinguishable from text) — no-cast lets
 *    PG infer the array type FROM THE COLUMN, which is correct for int / uuid / bigint / bool /
 *    timestamp / numeric alike. This is the form a GENERATED module needs: one param, fixed text.
 *  - **MySQL**: `IN (?, …)`, a `?` for each value, written at the call ({@link laidOut}): what stands for one is of `columnType` ({@link valuePlace}).
 *    Texts that may be numbers are listed twice. `nullable`: a value may be null.
 *  - **SQLite**: the `json_each` subquery, each element compared as a parameter of `IN (?)` is.
 */
// @implements SQL-2, COND-10-1
export function inListPredicate(dialect: Dialect, col: string, columnType?: string, not = false, given?: Given, nullable = false): string {
  if (dialect === 'postgres') return `${col} ${not ? '<> ALL' : '= ANY'}(?)`;
  const isIn = not ? 'NOT IN' : 'IN';
  if (dialect === 'sqlite') return `${col} ${isIn} (${listSubquery(columnType === BYTES ? 'unhex(value)' : EACH_VALUE, JSON_EACH)})`;
  const place = valuePlace(columnType, given);
  const [, ahead = '', named] = COLUMN_LAST.exec(col) ?? [];
  if (named === undefined || given !== 'text' || place === AS_TIME) return `${col} ${isIn} (${listPart(place)})`;
  // A null beside them changes how MySQL compares the texts of a list: it is told of by itself.
  const left = nullable ? NULLS_LEFT_OUT : '';
  // The texts of numbers are compared as `DOUBLE`s, and the column may be of other values than is declared, or of no declared type:
  // where it is one of numbers they are compared exactly, for a list after the index has found the rows by the texts.
  const isNumber = columnType === undefined || columnType === 'text' || isDecimal(columnType) || sqlTypeToBcScalar(columnType) === 'int';
  const listed = `${named} ${isIn} (${listPart(`?${left}`)})`;
  const exact = `${named} ${isIn} (${listPart(`CAST(? AS ${DECIMAL_LIST})${left}`)})`;
  if (!not) {
    const found = isNumber ? `(${listed} AND (${NO_NUMBER(named)} OR ${exact}))` : listed;
    return `${ahead}${nullable ? `(${found} OR ${listPart(HAS_NULL)})` : found}`;
  }
  // MySQL compares the params of a prepared statement with a TIME column by how they are written, and in a tuple as times: the times of
  // a list are looked for in both ways. No index is used for a tuple, nor for what is in no list.
  const texts = `${listed} AND (${listPart(NO_TIMES_OF_DAY)} OR (${named}, 1) NOT IN (${listPart(`(?${left}${TIMES_OF_DAY}, 1)`)}))`;
  const none = isNumber ? `(${NO_NUMBER(named)} AND ${texts} OR NOT ${NO_NUMBER(named)} AND ${exact})` : texts;
  return `${ahead}(${none}${nullable ? ` AND NOT ${listPart(HAS_NULL)}` : ''})`;
}

/** MySQL: `ref`, of the declared type `type`, is one of the keys of a relation, which are taken once for each place of a list. */
// @implements REL-1, SQL-2
function relationKeys(ref: string, type: string): { sql: string; params: unknown[] } {
  // The keys are of the column as it is, which may be one of texts: those that are no times are found by the texts.
  const sql = valuePlace(type) === AS_TIME ? `(${ref} IN (${listPart(AS_TIME)}) OR ${ref} IN (${listPart('?')}))` : inListPredicate('mysql', ref, type, false, isDecimal(type) ? 'text' : undefined);
  return { sql, params: sql.split(LIST_START).slice(1).map(() => PLACEHOLDER_KEYS) };
}

/**
 * MySQL compares `IN (?)` with a DATE column as the time it is, and a row of a subquery by its day alone. So of a column of dates,
 * which its text tells, only an element without a time of the day is one.
 */
// @implements SQL-2, COND-14
const wholeDay = (col: string, time: string): string => `((CONCAT(${col}) LIKE '____-__-__') IS NOT TRUE OR (${time} = DATE(${time})) IS NOT FALSE)`;

/** The declared types of a column of texts. */
// @implements SQL-2
const TEXTS = /^(?:(?:VAR)?CHAR|TEXT|UUID)$/;

/** What the values of a list are known to be: numbers or booleans, or texts. */
// @implements SQL-2, COND-12
export type Given = 'number' | 'text';

// @implements SQL-2, SQL-3
const AS_DECIMAL = 'CAST(? AS DECIMAL(65,30))';
// @implements SQL-2, SQL-3
const AS_TIME = 'CAST(? AS DATETIME(6))';
/**
 * What stands in the generated code for a value of a list that is compared with a column of `type`: MySQL compares the texts of a list
 * with a DECIMAL as `DOUBLE`s, and reads the offset of a time only of a time. The scale is written for each value ({@link laidOut}).
 * `given`: the values are numbers, which a column of texts is compared with as their texts, or texts, which one of integers is
 * compared with as numbers.
 */
// @implements SQL-2, COL-3, COND-12, COND-14
export function valuePlace(type: string | undefined, given?: Given): string {
  if (type === BYTES) return 'UNHEX(?)';
  if (type === undefined || type === 'text' || type === 'timestamp') return '?';
  if (isDecimal(type) || (given === 'text' && sqlTypeToBcScalar(type) === 'int')) return `CAST(? AS ${DECIMAL_LIST})`;
  const token = normalizeSqlTypeToken(type);
  return /^(?:DATE|DATETIME|TIMESTAMP(?:TZ)?)$/.test(token) ? AS_TIME : given === 'number' && TEXTS.test(token) ? 'CONCAT(?)' : '?';
}
/** How a value of a tuple is read for a column of the declared type `type`: the type of the column `name` of its JSON_TABLE, and what is selected of it. */
// @implements SQL-2, REL-1-1
function tupleRead(name: string, type: string | undefined): { readonly type: string; readonly select: string } {
  if (type === BYTES) return { type: 'JSON', select: `UNHEX(${jsonUnquote(name)})` };
  // A value compared as it is with a column of no declared type: MySQL makes the column one of JSON.
  if (type === undefined) return { type: 'JSON', select: name };
  const scalar = sqlTypeToBcScalar(type);
  if (scalar === 'int' || scalar === 'bool' || isDecimal(type)) return { type: 'DECIMAL(65,30)', select: name };
  return scalar === 'float' ? { type: 'DOUBLE', select: name } : { type: 'JSON', select: jsonUnquote(name) };
}
/** Is the column one of days or of times? */
// @implements SQL-2, SQL-3
const isTime = (col: string): string => `(COERCIBILITY(${col}) = 5 AND ${NO_NUMBER(col)})`;
/** Is the column one of texts, of days or of times? The last two are texts to IFNULL. MySQL knows it before it reads a row. */
// @implements SQL-2, SQL-3
export const NO_NUMBER = (col: string): string => `COERCIBILITY(IFNULL(${col}, ${col})) < 5`;
/** A number with all its decimals. */
// @implements SQL-2
const fullNumber = (value: string): string => `${value} + CAST(0 AS DECIMAL(65,30))`;
/** {@link inListPredicate} of bytes: PostgreSQL takes their base64, MySQL and SQLite their hex, and the statement decodes each. */
// @implements SQL-2, GEN-12-5
export function bytesListPredicate(dialect: Dialect, col: string, not = false): string {
  if (dialect === 'postgres') return `${col} ${not ? '<> ALL' : '= ANY'}(${pgBytes('base64')})`;
  return inListPredicate(dialect, col, BYTES, not);
}

/** PostgreSQL: a list of bytes that is bound as the texts of them. */
// @implements REL-1-1, GEN-12-5
export const pgBytes = (texts: 'base64' | 'hex'): string => `ARRAY(SELECT decode(v, '${texts}') FROM unnest(?::text[]) AS t(v))`;

/** PostgreSQL: a column of bytes `ref` is one of a list of keys. */
// @implements REL-1-1
export const pgAnyBytes = (ref: string): string => `${ref} = ANY(${pgBytes('hex')})`;

/**
 * The STATIC composite-key membership predicate — the multi-column sibling of
 * {@link inListPredicate}, with the SAME property: a FIXED number of `?`, independent of how many key
 * tuples are bound. `columnTypes` are the key columns' DECLARED SQL types (positional with `columns`;
 * `undefined` where unknown), from the SCHEMA — never from the values, which are unknown at compile and
 * empty often enough to matter:
 *
 *  - **PostgreSQL**: `(t.k1, t.k2) IN (SELECT * FROM UNNEST(?::<T1>, ?::<T2>))` — ONE array param PER
 *    key column (the constant-param form; v1's `dbTupleIn` binds 2×N params instead, which is the
 *    degradation this replaces). `UNNEST` needs its argument types, derived here from the declared type
 *    ({@link pgElementType}). Deriving them from the VALUES is not an option: an EMPTY
 *    key set infers `text[]` and the statement fails `operator does not exist: integer = text` at plan
 *    time — the same trap #46 hit on the single-key IN-list, which could drop the cast entirely because
 *    `= ANY` infers from the column while `UNNEST` cannot. A key without one fails.
 *  - **MySQL**: a `JSON_TABLE` IN-subquery over the tuples, a `?` for each value, written at the call of a list for each column ({@link laidOut}).
 *  - **SQLite**: a `json_each` IN-subquery projecting the tuple's ordinal paths.
 *
 * Every dialect's form is an IN over a subquery the planner evaluates ONCE — the whole point of binding
 * the key set as a single param. A CORRELATED predicate over the same param (an `EXISTS` whose body
 * compares against the outer row) re-expands the key set for every outer row and leaves the key columns
 * unusable as an index lookup, so the batch load degrades as rows × keys.
 *
 * The columns are written as `<table>.<column>`, or with `qualify` false as they are given. `tables` has the table of a column
 * that is of another one; with `qualify` 'others' only such a column is written with its table.
 *
 * This is the ONE text for composite membership: the relation batch builders
 * ({@link import('./compile-relation').compileCompositeKeyStaticUnlimited}) consume the same function.
 */
// @implements SQL-2, REL-1-1
export function tupleInPredicate(
  dialect: Dialect,
  table: string,
  columns: readonly string[],
  columnTypes?: readonly (string | undefined)[],
  fromQuery = false,
  qualify: boolean | 'others' = true,
  tables: readonly (string | undefined)[] = [],
  given: readonly (Given | undefined)[] = [],
): string {
  const { table: name, ref } = tableOf(table);
  const bytes = columns.map((_, i) => columnTypes?.[i] === BYTES);
  const own = qualify === 'others' ? '' : `${ref}.`;
  const qualified = qualify === false ? columns : columns.map((k, i) => `${tables[i] === undefined ? own : `${tableOf(tables[i]).ref}.`}${k}`);
  if (dialect === 'postgres') {
    const unnest = columns
      .map((column, i) => {
        const declared = columnTypes?.[i];
        // Bytes are a list of their base64, decoded where the list is read.
        if (bytes[i]) return '?::text[]';
        if (declared === undefined) throw new Unsupported(`the type of the key '${column}' of '${table}' is not declared`);
        const arrayType = `${pgElementType(declared)}[]`;
        // A QUERY view-model reads a CTE: there is no table to take a datetime's type from
        const other = tables[i];
        if (other !== undefined) return pgUnnestArray(arrayType, tableOf(other).table, column);
        return fromQuery ? pgCastArray(arrayType) : pgUnnestArray(arrayType, name, column);
      })
      .join(', ');
    const of = columns.map((_, i) => `k${i}`);
    const each = bytes.includes(true) ? listSubquery(of.map((k, i) => (bytes[i] ? `decode(${k}, 'base64')` : k)).join(', '), `${unnestOf(unnest)} AS t(${of.join(', ')})`) : listSubquery('*', unnestOf(unnest));
    return `(${qualified.join(', ')}) IN (${each})`;
  }
  if (dialect === 'mysql') {
    // MySQL reads integers by the index of integers, and locks no other row.
    if (columns.every((_, i) => given[i] !== 'text' && columnTypes?.[i] !== undefined && columnTypes[i] !== BYTES && sqlTypeToBcScalar(columnTypes[i]) === 'int')) return `(${qualified.join(', ')}) IN (${listPart(`(${columns.map(() => '?').join(', ')})`)})`;
    // Each value is read as the type its column is declared with, whatever the column is: in the tuples of a list MySQL compares them in others.
    const reads = columns.map((_, i) => tupleRead(`c${i}`, columnTypes?.[i]));
    const each = columns.map((_, i) => (given[i] === 'number' && columnTypes?.[i] !== undefined && isTextType(columnTypes[i]) ? 'CONCAT(?)' : '?')).join(', ');
    return `(${qualified.join(', ')}) IN (${listSubquery(reads.map((r) => r.select).join(', '), `JSON_TABLE(JSON_ARRAY(${listPart(`JSON_ARRAY(${each})`)}), '$[*]' COLUMNS(${reads.map((r, i) => jsonColumn(`c${i}`, r.type, `$[${i}]`)).join(', ')})) _lm_keys`)})`;
  }
  const projected = columns.map((_, i) => (bytes[i] ? `unhex(${jsonPath(`$[${i}]`)})` : jsonPath(`$[${i}]`))).join(', ');
  return `(${qualified.join(', ')}) IN (${listSubquery(projected, JSON_EACH)})`;
}

/**
 * The keys of a list joined to the rows of `table` whose `columns` the database takes for equal to them: the source, the
 * condition, and the number of the key in the list, from 1. A key of one column is an element of the list, of several a tuple
 * (PostgreSQL: a list for each column). `types` are those the columns are declared with; `fromQuery`: `table` is a CTE.
 */
// @implements REL-1-1, SQL-2
export function numberedKeys(dialect: Dialect, table: string, columns: readonly string[], types: readonly (string | undefined)[], fromQuery: boolean): { readonly from: string; readonly on: string; readonly number: string } {
  const { table: name, ref } = tableOf(table);
  const of = columns.map((_, i) => `k${i}`);
  const at = (i: number): string => (columns.length === 1 ? '$' : `$[${i}]`);
  const on = (key: (i: number) => string): string => columns.map((column, i) => `${ref}.${column} = ${key(i)}`).join(' AND ');
  if (dialect === 'postgres') {
    const arrays = columns.map((column, i) => {
      const type = types[i];
      if (type === undefined) throw new Unsupported(`the type of the key '${column}' of '${table}' is not declared`);
      if (type === BYTES) return pgBytes('hex');
      const arrayType = `${pgElementType(type)}[]`;
      return fromQuery ? pgCastArray(arrayType) : pgUnnestArray(arrayType, name, column);
    });
    return { from: `${unnestOf(arrays.join(', '))} WITH ORDINALITY AS ${KEYS}(${of.join(', ')}, n)`, on: on((i) => `${KEYS}.k${i}`), number: `${KEYS}.n` };
  }
  if (dialect === 'mysql') {
    return { from: `(VALUES ${listPart(`ROW(${[VALUE_NUMBER, ...columns.map((_, i) => valuePlace(types[i]))].join(', ')})`)}) AS ${KEYS}(n, ${of.join(', ')})`, on: on((i) => `${KEYS}.k${i}`), number: `${KEYS}.n` };
  }
  const element = (i: number): string => (columns.length === 1 ? `+${KEYS}.value` : `json_extract(${KEYS}.value, '${at(i)}')`);
  return { from: `${JSON_EACH} ${KEYS}`, on: on((i) => (types[i] === BYTES ? `unhex(${element(i)})` : element(i))), number: `${KEYS}.key + 1` };
}

/** Where a form of {@link shapeOf} has an argument. */
// @implements SQL-3
const HOLE = '\u0000';

/** A regular expression of `text`: `parts` in its holes, and a placeholder as it is written or as PostgreSQL numbers it. */
// @implements SQL-3
function shapeOf(text: string, ...parts: string[]): string {
  return text
    .split(HOLE)
    .map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\?/g, '(?:\\?|\\$\\d+)'))
    .reduce((shape, piece, i) => shape + parts[i - 1] + piece);
}

/** {@link shapeOf} of a text whose arguments are all names of columns or tables. */
// @implements SQL-3
const ofColumns = (text: string): string => shapeOf(text, ...text.split(HOLE).slice(1).map(() => COLUMN_NAME));
// @implements SQL-3
const many = (item: string): string => `${item}(?:, ${item})*`;
/** The expression a parameter is typed as: a column of a NULL row, or of no rows. */
// @implements SQL-3
const SPECIMEN = '\\((?:SELECT [^()]+ LIMIT 0\\)|NULL::[^()]+\\)\\.[^()\\[\\]]+)';
// @implements SQL-3
const ARRAY = `(?:${pgUnnestArrayForms(`${HOLE}[]`, HOLE)
  .map((form, i) => shapeOf(form, i === 0 ? '[a-z]+' : SPECIMEN))
  .join('|')})`;
// @implements SQL-3
const subquery = (select: string, from: string): string => `(?<=\\()${shapeOf(listSubquery(HOLE, HOLE), select, from)}(?=\\))`;

/**
 * Where a statement has the forms of a list as they are written here: the names before a `(` in them
 * are of built-in functions that read nothing but their arguments ({@link import('../raw').isResendableStatement}).
 */
// @implements SQL-2, SQL-3
export const LIST_FORMS = new RegExp(
  [
    subquery(`(?:\\+value|${many(shapeOf(jsonPath(HOLE), '\\$\\[\\d+\\]'))})`, shapeOf(JSON_EACH)),
    subquery('\\*', shapeOf(unnestOf(HOLE), many(ARRAY))),
    // The values of a list that are compared exactly, each a parameter.
    ofColumns(isTime(HOLE)),
    ofColumns(NO_NUMBER(HOLE)),
    ofColumns(fullNumber(HOLE)),
    shapeOf(AS_DECIMAL).replace('30', '\\d+'),
    shapeOf(AS_TIME),
    shapeOf('UNHEX(?)'),
    // The tuples of a list of the generated code.
    '\\bUNHEX(?=\\(JSON_UNQUOTE\\()', '\\bJSON_UNQUOTE\\(c\\d+\\)', '\\bJSON_TABLE(?=\\(JSON_ARRAY\\()', '\\bJSON_ARRAY(?=\\()', "(?<=' )COLUMNS(?=\\()", 'DECIMAL\\(65,30\\)(?= PATH)', '\\bTIME\\(6\\)(?= PATH)',
    shapeOf('CONCAT(?)'),
  ].join('|'),
  'gu',
);

/** The JSON text of the list an array column holds: `JSON.stringify`'s, which writes no `bigint`, save where the list has one. */
// @implements SQL-2, COL-8
export function listColumnJson(dialect: Dialect, list: unknown): string {
  return Array.isArray(list) && list.some((v) => typeof v === 'bigint') ? encodeJsonArrayParam(dialect, list) : JSON.stringify(list);
}

/**
 * Encode an array as the ONE JSON param a server-side form expands — the SINGLE array encoder, shared
 * by {@link listFormatter} (the imperative path) and the leaf transport's `encodeParams` (the generated
 * path), so the two can never diverge. MySQL/SQLite bind every array this way; PostgreSQL binds its
 * scalar arrays natively and only its composite key TUPLE sets here ({@link tupleInPredicate} /
 * the composite relation batch):
 *
 *  - a bc `int` arrives as a `BigInt`, which `JSON.stringify` cannot emit → coerced to a JSON number
 *    (`json_each` / `JSON_TABLE` compare numerically);
 *  - a BOOLEAN element serializes to `1`/`0` on MySQL, NOT JSON `true`/`false`: `JSON_UNQUOTE(v)` on
 *    JSON `true` yields the STRING `'true'`, which MySQL coerces to `0` against a TINYINT(1) — silently
 *    mismatching. `1`/`0` is exactly what v1's `col IN (?)` bound (mysql2 sends a JS bool as `1`/`0`).
 *    SQLite's `json_each` coerces JSON booleans natively, so it keeps them as-is.
 *  - a number MySQL would not read as it is goes as its text ({@link encodeJsonParam}).
 */
// @implements SQL-2
export function encodeJsonArrayParam(dialect: Dialect, values: readonly unknown[]): string {
  // JSON writes a symbol in an array as null, so a SKIP in a list would be read as a NULL.
  if (holdsSkip(values)) throw skipAsValue('an item of a list');
  return encodeJsonParam(dialect, values);
}

/** A time the application made of no time (`new Date(NaN)`) is no value: JSON would write it as null. */
// @implements SQL-2, COL-3
export function assertTime(v: Date): void {
  if (Number.isNaN(v.getTime())) throw new RangeError('Invalid time value');
}

/**
 * Marks a bc `int` while it passes through `JSON.stringify`, which refuses a BigInt outright. The
 * sentinel is spliced back out as a bare JSON number token below, so the digits survive. So does a number of a list that
 * is written in another form than its own ({@link sqliteJsonValue}).
 */
// @implements COL-3, SQL-2
const BIGINT_SENTINEL = `\u0000int${Math.random().toString(36).slice(2)}:`;
// As `JSON.stringify` writes it.
const MARK = JSON.stringify(BIGINT_SENTINEL).slice(0, -1);
// @implements COL-3, SQL-2
const MARKED = new RegExp(`${MARK.replace(/\\/g, '\\\\')}(-?\\d+)"`, 'g');

/** The signed 64-bit range — bc's `int`, and the integers MySQL's JSON `DECIMAL` read takes as numbers (#383). */
// @implements COL-3
const INT64_MIN = -(2n ** 63n);
// @implements COL-3
const INT64_MAX = 2n ** 63n - 1n;

/** Whether MySQL takes a value from a JSON number, or from a JSON boolean, as it is. */
// @implements SQL-2, COL-3
export function isInt64(v: unknown): boolean {
  if (typeof v === 'number') return Number.isInteger(v) && Math.abs(v) < 2 ** 63;
  return typeof v === 'boolean' || (typeof v === 'bigint' && v >= INT64_MIN && v <= INT64_MAX);
}

/**
 * A number MySQL would round (a fraction) or read as another (an integer past 64 bits) out of a JSON number, as the text
 * it reads exactly. It stores neither NaN nor an infinity, and would read their texts as other values in some columns.
 */
// @implements SQL-2, COL-3, SEC-4
function numberText(name: string, v: number): string {
  if (!Number.isFinite(v)) throw new Unsupported(`MySQL cannot store NaN or an infinity (in '${name}')`);
  return String(v);
}

/**
 * The ONE JSON-param serializer every single-JSON-param form goes through — the array/tuple sets here and
 * the batch record sets in {@link import('./json-batch')} alike. Both bind values that came OFF a read, so
 * both meet the same two cases (a bc `int` is a `BigInt`, which `JSON.stringify` refuses; a MySQL boolean
 * must ride as 1/0), and a second bare `JSON.stringify` would silently diverge on either.
 *
 * A bc `int` is written as a JSON NUMBER TOKEN carrying every digit — `JSON.stringify` cannot emit one
 * (it throws on a BigInt), and routing it through `Number` LOSES the value: an id past 2^53 was rounded
 * inside the JSON text and the rounded id is what MySQL/SQLite stored, silently. JSON numbers are
 * arbitrary-precision by grammar, and both `JSON_TABLE` (MySQL) and `json_each` (SQLite) read an
 * integer literal within i64 exactly — which is the whole range bc's `int` admits.
 *
 * A BigInt OUTSIDE i64 (a BIGINT UNSIGNED value past 2^63-1, as a TS read returns it) is written as a
 * JSON digit STRING instead: MySQL reads a JSON integer above the signed 64-bit max into `DECIMAL` as a
 * NEGATIVE number (2^63+5 → -9223372036854775803), so a key compared through the `DECIMAL(65,30)` read
 * ({@link mysqlJsonRead}) matched nothing and the write was silently lost; the digit string is read
 * exactly (#383).
 *
 * On MySQL a `number` of a list — an element of it, or a field or cell of one — that is not an integer of 64 bits goes as
 * its text ({@link numberText}); one deeper is part of a document, and stays. `asIs` names the fields of keys of no declared
 * type: the JSON value itself is what MySQL compares with the column, and a text equals no number ({@link mysqlKeyRead}).
 *
 * What JSON would write as null, or as another value, fails or is written as it is, as it is where it is bound alone.
 */
// @implements SQL-2, COL-3, GEN-4-1
export function encodeJsonParam(dialect: Dialect, payload: readonly unknown[], asIs?: ReadonlySet<string>): string {
  return encodeList(payload, dialect, asIs);
}

/** The field of a document a generated method of TypeScript takes that names, joined with `,`, the ones it does not have and that it would hold as null. */
// @implements GEN-12-3, GEN-12-4
export const ABSENT = '_absent';

/** The field of such a document that holds what the caller gave, which is what is written: it may have fields its type does not. */
// @implements GEN-12-3, GEN-12-4
export const GIVEN = '_litedbmodel_given';

/** `v`, a document or a list of them, with what the caller gave in place of each record that keeps it: nothing in that is read again. */
// @implements GEN-12-3, GEN-12-4
function asGiven(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(asGiven);
  if (v === null || typeof v !== 'object' || !Object.prototype.hasOwnProperty.call(v, GIVEN)) return v;
  const { [GIVEN]: given, ...own } = v as Record<string, unknown>;
  return given ?? Object.fromEntries(Object.entries(own).map(([name, x]) => [name, asGiven(x)]));
}

/** `payload` as the document of a JSON column: a boolean and a time in it are the ones of JSON, whatever the database. */
// @implements GEN-12-3, GEN-12-4
export function encodeJsonDocument(payload: unknown): string {
  return documentJson(asGiven(payload));
}

/** `payload`, a document or a part of one: an integer in it is a number, whatever its size where `dialect` stores it. */
// @implements GEN-12-3, GEN-12-4, COL-3
function documentJson(payload: unknown, dialect?: Dialect, key = ''): string {
  const tagged = JSON.stringify(payload, (name, v: unknown) => (typeof v === 'bigint' ? markedInteger(v, dialect, name || key) : v));
  // Unquote the tagged values back into bare number tokens. A text of the caller has the mark only if it has the part of it
  // made at start.
  return tagged.includes(MARK) ? tagged.replace(MARKED, '$1') : tagged;
}

/** An integer as {@link documentJson} marks it: one of more than 64 bits is its digits as a text, which SQLite stores as no integer. */
// @implements COL-3, SQL-2
function markedInteger(v: bigint, dialect: Dialect | undefined, key: string): string {
  if (v >= INT64_MIN && v <= INT64_MAX) return `${BIGINT_SENTINEL}${v}`;
  if (dialect === 'sqlite') throw new RangeError(`SQLite cannot store an integer over 64 bits (in '${key}')`);
  return v.toString();
}

/** Writes the cells of a list: `cell(key, v)` is the JSON of `v`, or `undefined` for one an object leaves out. */
// @implements SQL-2, COL-3
export function jsonCells(dialect: Dialect, asIs?: ReadonlySet<string>): (key: string, v: unknown) => string | undefined {
  const mysql = dialect === 'mysql';
  return (key, given) => {
    let v = given;
    if (v === null) return 'null';
    if (typeof v === 'string') return v.startsWith(BIGINT_SENTINEL) ? v.slice(BIGINT_SENTINEL.length) : JSON.stringify(v);
    if (v instanceof Date) {
      // MySQL reads a time as its driver writes one. It compares a list with a time that is none as with no time, and rejects a written one by itself.
      if (mysql) return `"${formatLocalDateTime(v)}"`;
      if (dialect === 'sqlite') assertTime(v);
      // What `JSON.stringify` writes, which takes twice the time.
      return v.toJSON === Date.prototype.toJSON && !Number.isNaN(v.getTime()) ? `"${v.toISOString()}"` : JSON.stringify(v);
    }
    if (v instanceof Uint8Array) return `"${Buffer.from(v).toString('hex')}"`;
    // A `toJSON` of the application, of BigInt too, says what stands for the value.
    if (typeof (v as { toJSON?: unknown } | undefined)?.toJSON === 'function') v = (v as { toJSON(key: string): unknown }).toJSON(key);
    switch (typeof v) {
      case 'number':
        if (mysql && !isInt64(v) && !asIs?.has(key)) return JSON.stringify(numberText(key, v));
        return Number.isFinite(v) ? String(v) : dialect === 'sqlite' && !Number.isNaN(v) ? `${v < 0 ? '-' : ''}9e999` : 'null';
      case 'boolean': return mysql ? (v ? '1' : '0') : String(v);
      case 'bigint': return v >= INT64_MIN && v <= INT64_MAX ? v.toString() : JSON.stringify(markedInteger(v, dialect, key));
      case 'undefined': return undefined;
      case 'function':
      case 'symbol': throw new TypeError(`a ${typeof v} is no value of a statement (in '${key}')`);
      default: return Array.isArray(v) && v.every((x) => typeof x === 'bigint') ? encodeList(v, dialect) : documentJson(v, dialect, key);
    }
  };
}

/** The list of a parameter: an element of it is a value, or a tuple or a record of values. */
// @implements SQL-2, COL-3
function encodeList(payload: readonly unknown[], dialect: Dialect, asIs?: ReadonlySet<string>): string {
  const cell = jsonCells(dialect, asIs);
  const holds = (v: unknown): v is object => typeof v === 'object' && v !== null && !(v instanceof Date) && !(v instanceof Uint8Array) && typeof (v as { toJSON?: unknown }).toJSON !== 'function';
  let json = '';
  for (let i = 0; i < payload.length; i++) {
    const v = payload[i];
    let text: string;
    if (!holds(v)) text = cell(String(i), v) ?? 'null';
    else if (Array.isArray(v)) {
      let cells = '';
      for (let j = 0; j < v.length; j++) cells += `${j === 0 ? '' : ','}${cell(String(j), v[j]) ?? 'null'}`;
      text = `[${cells}]`;
    } else {
      let fields = '';
      for (const [key, value] of Object.entries(v)) {
        // A field of a row to write that is a list: SQLite binds none. A cell of a key tuple may be one, of a column that holds it.
        if (dialect === 'sqlite' && Array.isArray(value)) throw new TypeError(`a list is no value of a column (in '${key}')`);
        const field = cell(key, value);
        if (field !== undefined) fields += `${fields === '' ? '' : ','}${JSON.stringify(key)}:${field}`;
      }
      text = `{${fields}}`;
    }
    json += i === 0 ? text : `,${text}`;
  }
  return `[${json}]`;
}

/**
 * A value of a column of `type` in the JSON of SQLite, as it is bound alone: a whole number is an integer in JSON, of which a
 * column of texts holds `7` where it holds `7.0` of the one bound. `undefined`: the column is of numbers, which holds the same.
 */
// @implements SQL-2, COL-3
export function sqliteJsonValue(type: string | undefined): ((v: unknown) => unknown) | undefined {
  if (type === undefined || type === 'BIGINT' || type === 'DOUBLE' || type === 'BOOLEAN') return undefined;
  return (v) => {
    const n = typeof v === 'boolean' ? Number(v) : v;
    return typeof n === 'number' && Number.isInteger(n) && Math.abs(n) < 1e21 ? `${BIGINT_SENTINEL}${Object.is(n, -0) ? '-0' : n}.0` : v;
  };
}

/** Whether SQLite 3.47 to 3.51 may read the last digits of a number of the JSON wrong: it does below about 1e-83 and above 1e118. */
// @implements SQL-2, COL-3
export function isFarNumber(v: unknown): boolean {
  if (typeof v !== 'number' || v === 0) return false;
  const size = Math.abs(v);
  return size > 1e115 || size < 1e-80;
}

/**
 * What writes a condition's list, or its key tuples, as ONE parameter ({@link SqlCastFormatter.member}): the length of the
 * list is not part of the statement. `table` is the one the conditions are on, `columnTypes` the declared types of its
 * columns; an element of a column that is not one of them takes the type its values have. `uncast` are its columns of a type
 * that the declaration does not say, which may hold a list or an object. `joined`: the statement joins `table` with others, which
 * may have columns of the same names: the columns of a key are written with their table, as the generated code writes them.
 */
// @implements SQL-2, COND-10-1
export function listFormatter(dialect: Dialect, table = '', columnTypes: ColumnTypes = {}, fromQuery = false, uncast?: ReadonlySet<string>, joined = false): SqlCastFormatter {
  const format = getSqlCastFormatter(dialect);
  // A column of another table (`t.c`) is not one of them: its values take the types they have.
  const declared = (ref: string): string | undefined => columnTypes[ownColumn(ref, table) ?? ''];
  const typeOf = (ref: string, values: readonly unknown[]): string => declared(ref) ?? inferPgType(values);
  // Bytes and lists have no form as an element.
  const each = (values: readonly unknown[]): boolean => values.some((v) => v instanceof Uint8Array || Array.isArray(v));
  const one = (values: readonly unknown[]): unknown[] => [encodeJsonParam(dialect, values)];
  // Bytes, with or without nulls: PostgreSQL takes them as they are, MySQL and SQLite in hex, which the statement decodes.
  const bytesOnly = (values: readonly unknown[]): boolean => values.some((v) => v instanceof Uint8Array) && values.every((v) => v === null || v instanceof Uint8Array);
  const member = (text: string, values: readonly unknown[], cast?: string, not?: boolean): { sql: string; params: unknown[] } | undefined => {
    const ref = dialect === 'mysql' ? withoutParentheses(text) : text;
    const bytes = bytesOnly(values);
    // The conditions before it in one text are no part of the column.
    const [, ahead = '', named] = COLUMN_LAST.exec(ref) ?? [];
    const column = named ?? ref;
    if (!bytes && each(values)) return undefined;
    if (dialect === 'sqlite' && values.some(isFarNumber)) return undefined;
    // A list of arrays is two-dimensional in one parameter, which `ANY` compares with the elements.
    if (cast?.endsWith('[]')) return undefined;
    // The keys of a relation compiled ahead are not known yet.
    if (values === PLACEHOLDER_KEYS && dialect === 'mysql') return relationKeys(ref, typeOf(column, values));
    if (values === PLACEHOLDER_KEYS && dialect === 'sqlite') return { sql: inListPredicate(dialect, ref, typeOf(column, values), not), params: one(values) };
    if (dialect === 'mysql') {
      const { sql, params } = valuesIn(column, declared(column), values, not, named !== undefined);
      return { sql: `${ahead}${sql}`, params };
    }
    if (dialect === 'postgres') return { sql: cast === undefined ? inListPredicate(dialect, ref, undefined, not) : pgAnyOf(ref, `${cast}[]`, not), params: [values] };
    if (bytes) return { sql: bytesListPredicate(dialect, ref, not), params: one(values) };
    const asBound = sqliteJsonValue(declared(column));
    return { sql: inListPredicate(dialect, ref, typeOf(column, values), not), params: one(asBound === undefined ? values : values.map(asBound)) };
  };
  const keyColumns = (columns: readonly string[], of: readonly (OtherTable | undefined)[] = []): readonly string[] => (joined ? columns.map((c, i) => `${tableOf(of[i]?.table ?? table).ref}.${c}`) : columns);
  return Object.assign((placeholder: string, sqlType: string) => format(placeholder, sqlType), {
    now: format.now,
    on: (other: string, types: ColumnTypes, untyped?: ReadonlySet<string>) => listFormatter(dialect, other, types, false, untyped),
    // A list or an object is refused where every word of the condition that is no operator is a column of a type that holds none.
    holdsList: (text: string, object = false) => {
      // mysql2 writes a list as its values, so there no list is one value.
      if (dialect === 'mysql' && !object) return false;
      // `= ANY(?)` and `<> ALL(?)` of PostgreSQL take a list.
      if (dialect === 'postgres' && /\b(?:ANY|ALL)\s*\(\s*\?/i.test(text)) return true;
      const named = conditionNames(text);
      if (named.length === 0) return object || dialect === 'postgres';
      return named.some((word) => columnTypes[word] === undefined || uncast?.has(word) === true || /\[\]$|^jsonb?$/i.test(columnTypes[word]!));
    },
    // mysql2 writes the list of an `IN (?)` among other placeholders as its values.
    spreadsIn: dialect === 'mysql',
    keyColumns,
    member,
    ...(dialect === 'mysql' ? { exactly: (text: string, values: readonly unknown[]) => exactText(text, values, declared), declared: (ref: string) => typeNamed(columnTypes, table, ref) } : {}),
    tuples: (columns: readonly string[], tuples: readonly (readonly unknown[])[], of: readonly (OtherTable | undefined)[] = []) => {
      const lists = columns.map((_, i) => tuples.map((t) => t[i]));
      const bytes = lists.map(bytesOnly);
      // Bytes beside other values in one column have no one form.
      if (lists.some((l, i) => !bytes[i] && l.some((v) => v instanceof Uint8Array))) return undefined;
      if (dialect === 'sqlite' && lists.some((l) => l.some(isFarNumber))) return undefined;
      if (dialect === 'mysql') return tuplesIn(keyColumns(columns, of), columns.map((c, i) => of[i]?.columnTypes[c] ?? declared(c)), tuples);
      const types = columns.map((c, i) => {
        if (bytes[i] && dialect !== 'postgres') return BYTES;
        const type = of[i]?.columnTypes[c] ?? typeOf(c, lists[i]);
        // A `REAL` is another number than the digits of its value: PostgreSQL takes the type of the column, as of a value alone.
        return dialect === 'postgres' && isFloat(type) ? 'TEXT' : type;
      });
      const sql = tupleInPredicate(dialect, table, columns, types, fromQuery, joined, of.map((t) => t?.table));
      const asBound = dialect === 'sqlite' ? columns.map((c, i) => sqliteJsonValue(of[i]?.columnTypes[c] ?? declared(c))) : [];
      return { sql, params: dialect === 'postgres' ? lists : one(asBound.some((f) => f !== undefined) ? tuples.map((t) => t.map((v, i) => asBound[i]?.(v) ?? v)) : tuples) };
    },
  });
}

/** Is a column of the declared type `type` a DECIMAL? */
// @implements SQL-2, COL-3
export const isDecimal = (type: string | undefined): boolean => type !== undefined && !type.endsWith('[]') && isExactNumber(type);
/** Is `v` a text of a number of more digits than a `DOUBLE` tells apart? */
// @implements SQL-2, COL-3
const isLongNumber = (v: unknown): boolean => typeof v === 'string' && v.length > 15 && digitsOf(v) !== undefined;
/** Is a column of the declared type `type` one of texts? */
// @implements SQL-2, COL-3
export const isTextType = (type: string | undefined): boolean => type !== undefined && TEXTS.test(normalizeSqlTypeToken(type));
/** What a value of a list is bound as, a parameter of its own: an object as its JSON, and in a column of texts a number as its text. A function or a symbol is none. */
// @implements SQL-2, COL-3
export function besideOthers(type: string | undefined): (v: unknown) => unknown {
  const texts = isTextType(type);
  const cell = jsonCells('mysql');
  return (v) => {
    if (v === null || v === undefined || typeof v === 'string' || v instanceof Date || v instanceof Uint8Array || (typeof v !== 'object' && typeof v !== 'function' && typeof v !== 'symbol' && !texts)) return v;
    const text = cell('', v);
    return text?.startsWith('"') ? JSON.parse(text) : text;
  };
}

/** The type to compare a list of a condition written as text by: a column declared one of texts or of `DOUBLE`s may hold decimals or times, and is compared as one of no known type. */
// @implements SQL-2, COL-3
const numberType = (type: string | undefined): string | undefined => (isTextType(type) || isFloat(type) ? undefined : type);
/** Is a column of the declared type `type` a number of four or eight bytes? */
// @implements SQL-2, COL-3
const isFloat = (type: string | undefined): boolean => type !== undefined && /^(?:FLOAT|DOUBLE|REAL)/.test(normalizeSqlTypeToken(type));

/** The placeholder of `v` in a list, or among the keys of a table of values, for a column of times: MySQL reads the offset of a text where it compares one, and not in a list of several. */
// @implements SQL-2, COND-14
export function placeInList(type: string | undefined): (v: unknown) => string {
  if (type === undefined || !/^(?:DATETIME|TIMESTAMP(?:TZ)?)$/.test(normalizeSqlTypeToken(type))) return () => '?';
  return (v) => (typeof v === 'string' && /\d[+-]\d\d:\d\d$/.test(v) ? AS_TIME : '?');
}

/**
 * MySQL: `ref [NOT] IN` a list, a parameter for each of its values, which finds the rows by an index beside the other conditions of an
 * `OR` too. MySQL compares the texts of a list with a column of numbers as `DOUBLE`s: the rows found so are then compared exactly.
 */
// @implements SQL-2, FR-002-13, COL-3
export function valuesIn(ref: string, declared: string | undefined, list: readonly unknown[], not = false, isColumn = true, inText = false): { sql: string; params: unknown[] } {
  const values = list.map(besideOthers(declared));
  // MySQL compares a column of numbers with the text of one beside a null as a `DOUBLE`, also where the list has no other value.
  const besideNull = isTextType(declared) && values.includes(null) && values.some((v) => typeof v === 'string' && digitsOf(v) !== undefined);
  const type = inText || besideNull ? numberType(declared) : declared;
  const place = placeInList(type);
  const all = (of: readonly unknown[], one = place, isIn = 'IN'): string => `${ref} ${isIn} (${of.map(one).join(', ')})`;
  // Beside a null MySQL finds no row by the text of a number above those of a BIGINT.
  const apart = values.includes(null) && values.some((v) => isLongNumber(v)) ? values.filter((v) => v !== null) : undefined;
  if (isColumn && type === undefined && values.some(isOffsetTime)) {
    // Of no known type: only a column of times is compared with the times. Texts all: in a list with a time MySQL reads the others as times, or fails.
    const isTimes = isTime(ref);
    const times = all(values, (v) => (isOffsetTime(v) ? `CONCAT(${AS_TIME})` : '?'));
    const found = `((NOT ${isTimes} AND ${all(values)}) OR (${isTimes} AND ${times}))`;
    return { sql: not ? `(NOT ${found})` : found, params: [...values, ...values] };
  }
  if (!isColumn || !values.some((v) => isLongNumber(v) || (isDecimal(type) && typeof v === 'string') || besideNull || (type === undefined && isFraction(v)))) return { sql: all(values, place, not ? 'NOT IN' : 'IN'), params: values };
  const fits: unknown[] = [];
  const others: unknown[] = [];
  for (const v of values) (v === null || v === undefined || (typeof v === 'string' && fitsDecimal(v) && !(type === undefined && SHORT_NUMBER.test(v))) ? fits : others).push(v);
  const exact = [NO_NUMBER(ref), ...(fits.length === 0 ? [] : [all(fits, () => AS_DECIMAL)]), ...others.map(() => `${ref} = ?`)];
  const found = `(${apart === undefined ? all(values) : `(${all(apart)} OR NULL)`} AND (${exact.join(' OR ')}))`;
  return { sql: not ? `(NOT ${found})` : found, params: [...(apart ?? values), ...fits, ...others] };
}

/** A text that a column of years reads as another year than its number says. */
// @implements SQL-2, COL-3
const SHORT_NUMBER = /^\s*\+?\d{1,2}(?:\.\d*)?\s*$/;
/** Is `v` the text of a number with a fraction, which a `DOUBLE` reads as the number of other rows of a DECIMAL column too? */
// @implements SQL-2, COL-3
const isFraction = (v: unknown): boolean => typeof v === 'string' && v.includes('.') && digitsOf(v) !== undefined;
/** Is `v` a day and a time with an offset, which MySQL reads as one? A text of another column may only end as one does. */
// @implements SQL-2, COND-14
function isOffsetTime(v: unknown): boolean {
  const [found, year, month, day, hour] = (typeof v === 'string' ? WHOLE_TIME.exec(v) : null) ?? [];
  return found !== undefined && Number(hour) < 24 && Number(day) > 0 && Number(day) <= new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
}
// @implements SQL-2, COND-14
const WHOLE_TIME = /^(\d{4})-(0[1-9]|1[0-2])-(\d\d)[T ](\d\d):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?[+-](?:0\d|1[0-3]):[0-5]\d$/;

/** Is `v` a number, or the text of one, that {@link AS_DECIMAL} keeps every digit of? The text of a zero is the year 2000 to a column of years. */
// @implements SQL-2, COL-3
export const fitsDecimal = (v: unknown): boolean => (typeof v === 'string' ? !/^0+$/.test(v) : typeof v === 'number') && hasFewDigits(v);
/** Does {@link AS_DECIMAL} hold every digit of the number `v`? */
// @implements SQL-2, COL-3
const hasFewDigits = (v: unknown): boolean => digitsOf(v)?.every((n, i) => n <= [35, 30][i]) === true;

/** {@link valuesIn} of key tuples. */
// @implements SQL-2, FR-002-13, COL-3
export function tuplesIn(columns: readonly string[], types: readonly (string | undefined)[], tuples: readonly (readonly unknown[])[]): { sql: string; params: unknown[] } {
  const each = types.map(besideOthers);
  const places = types.map(placeInList);
  const rows = tuples.map((t) => t.map((v, i) => each[i](v)));
  const among = (place: (v: unknown, i: number) => string): string => `(${columns.join(', ')}) IN (${rows.map((t) => `(${t.map(place).join(', ')})`).join(', ')})`;
  const sql = among((v, i) => places[i](v));
  // In tuples MySQL makes a fraction the integer of a column of integers.
  const isNumber = (v: unknown, i: number): boolean => isLongNumber(v) || (typeof v === 'string' ? isDecimal(types[i]) || digitsOf(v)?.[1] !== 0 && digitsOf(v) !== undefined : typeof v === 'number' && !Number.isInteger(v));
  const numbers = columns.filter((_, i) => rows.some((t) => isNumber(t[i], i)));
  if (numbers.length === 0) return { sql, params: rows.flat() };
  const one = (t: readonly unknown[]): string => `(${columns.map((c, i) => `${c} = ${places[i](t[i])}`).join(' AND ')})`;
  // Of one tuple MySQL compares the text of a number as a `DOUBLE`, but each of its values alone exactly.
  if (rows.length === 1) return { sql: one(rows[0]), params: rows[0] };
  // A tuple whose value for one of these columns is no number is compared by itself: beside a number, MySQL fails for its text in an update.
  const holds = (t: readonly unknown[]): boolean => t.every((v, i) => !numbers.includes(columns[i]) || v === null || v === undefined || fitsDecimal(typeof v === 'bigint' ? String(v) : v));
  const fits = rows.filter(holds);
  const others = rows.filter((t) => !holds(t));
  // A day is another number than its text. In tuples MySQL makes the numbers those of the column, a text of a column of texts: each is one of a sum.
  // Where all of them are texts, the first list is exact.
  const exact = [
    ...numbers.map(isTime),
    `(${numbers.map(NO_NUMBER).join(' AND ')})`,
    ...(fits.length === 0 ? [] : [`(${columns.map((c) => (numbers.includes(c) ? fullNumber(c) : c)).join(', ')}) IN (${fits.map((t) => `(${t.map((v, i) => (numbers.includes(columns[i]) ? AS_DECIMAL : places[i](v))).join(', ')})`).join(', ')})`]),
    ...others.map(one),
  ];
  return { sql: `(${sql} AND (${exact.join(' OR ')}))`, params: [...rows.flat(), ...fits.flat(), ...others.flat()] };
}

/** A number written in a list, which MySQL compares exactly. */
// @implements SQL-2, COL-3
const FIXED_NUMBER = '[+-]?\\d+(?:\\.\\d+)?';
/** `c BETWEEN ? AND ?` and `c IN (?, …)` of a column alone, and `? IN (c, …)`, where a condition of its own may stand. */
// @implements SQL-2, COL-3
const COMPARED = new RegExp(
  `(^|${CONDITION_START})(\\s*)(${COLUMN_NAME})\\s+(NOT\\s+)?(?:(BETWEEN)\\s+\\?\\s+AND\\s+\\?(?=\\s*(?:$|\\)|(?:AND|OR)\\b))|IN\\s*\\((\\s*(?:\\?|${FIXED_NUMBER})(?:\\s*,\\s*(?:\\?|${FIXED_NUMBER}))*\\s*)\\))|(^|${CONDITION_START})(\\s*)\\?\\s+(NOT\\s+)?IN\\s*\\((\\s*${COLUMN_NAME}(?:\\s*,\\s*${COLUMN_NAME})*\\s*)\\)`,
  'giu',
);

/** What a tuple is written of: a `?`, a number, a text or a name. */
// @implements SQL-2, COL-3
const ITEM = `(?:\\?|${FIXED_NUMBER}|'[^'\\\\]*'|${COLUMN_NAME})`;
/** `(c, …) [NOT] IN ((?, …))` of one tuple, where a condition of its own may stand. */
// @implements SQL-2, COL-3
const ONE_TUPLE = new RegExp(
  `((?:^|${CONDITION_START})\\s*\\(\\s*${COLUMN_NAME}(?:\\s*,\\s*${COLUMN_NAME})+\\s*\\))\\s*(NOT\\s+)?IN\\s*\\(\\s*(\\(\\s*${ITEM}(?:\\s*,\\s*${ITEM})+\\s*\\))\\s*\\)`,
  'giu',
);

/** `(c, …) [NOT] IN (` and a list of several tuples. */
// @implements SQL-2, COND-14
const TUPLES = new RegExp(
  `((?:^|${CONDITION_START})\\s*\\(\\s*(${COLUMN_NAME}(?:\\s*,\\s*${COLUMN_NAME})+)\\s*\\)\\s*(?:NOT\\s+)?IN\\s*\\()(\\s*\\(\\s*${ITEM}(?:\\s*,\\s*${ITEM})+\\s*\\)(?:\\s*,\\s*\\(\\s*${ITEM}(?:\\s*,\\s*${ITEM})+\\s*\\))+\\s*\\))`,
  'giu',
);
/** How many `?` of `text` are placeholders: one in a quoted text or a comment is none. */
// @implements SQL-2, COL-3
const holesOf = (text: string): number => [...text.matchAll(TEXT_OR_PLACEHOLDER)].filter(([found]) => found === '?').length;

/** MySQL: `text` with the times with an offset of a list of several tuples as times, which it reads the offset of only alone, for the columns declared of times. */
// @implements SQL-2, COND-14
function timesOfTuples(text: string, values: readonly unknown[], declared: (ref: string) => string | undefined): { text: string; values: readonly unknown[] } {
  if (!values.some(isOffsetTime)) return { text, values };
  const out: unknown[] = [];
  let taken = 0;
  const sql = text.replace(TUPLES, (whole: string, head: string, columns: string, tuples: string, at: number) => {
    const first = holesOf(text.slice(0, at));
    const count = whole.split('?').length - 1;
    if (holesOf(text.slice(0, at + whole.length)) - first !== count) return whole;
    append(out, values.slice(taken, first));
    taken = first;
    const names = columns.match(new RegExp(COLUMN_NAME, 'gu'))!;
    let item = 0;
    return head + tuples.replace(new RegExp(ITEM, 'gu'), (piece) => {
      const name = names[item++ % names.length];
      if (piece !== '?') return piece;
      const value = values[taken++];
      out.push(value);
      return placeInList(declared(name))(value);
    });
  });
  return { text: sql, values: [...out, ...values.slice(taken)] };
}

/**
 * MySQL: `text`, a condition of several `?`, with what it compares as `DOUBLE`s written as what it compares exactly. It takes the texts of
 * numbers for `DOUBLE`s in a list, in a list of one tuple, and in a `BETWEEN` of a text and a number, of a number with an exponent or of a DECIMAL column, though `=`, `>=` and `<=` of one text are exact.
 */
// @implements SQL-2, COL-3
function exactText(written: string, given: readonly unknown[], declared: (ref: string) => string | undefined): { text: string; values: unknown[] } {
  const { text: condition, values } = timesOfTuples(withoutParentheses(written), given, declared);
  const text = condition.replace(ONE_TUPLE, (whole: string, columns: string, not: string | undefined, tuple: string, at: number) => {
    const first = holesOf(condition.slice(0, at));
    const count = whole.split('?').length - 1;
    const isOne = holesOf(condition.slice(0, at + whole.length)) - first === count && values.slice(first, first + count).some(isLongNumber);
    return isOne ? `${columns} ${not === undefined ? '=' : '<>'} ${tuple}` : whole;
  });
  const out: unknown[] = [];
  let [taken, at, sql] = [0, 0, ''];
  for (const found of text.matchAll(COMPARED)) {
    const [whole, before = found[7], space = found[8], ref, not = found[9], between, items, , , , columns] = found;
    const first = holesOf(text.slice(0, found.index));
    const count = whole.split('?').length - 1;
    // A `?` in a quoted text or a comment is none.
    if (holesOf(text.slice(0, found.index + whole.length)) - first !== count) continue;
    const compared = values.slice(first, first + count);
    if (columns !== undefined) {
      // The list of one value is that value.
      const [value] = Array.isArray(compared[0]) && compared[0].length === 1 ? (compared[0] as unknown[]) : compared;
      const each = columns.match(new RegExp(COLUMN_NAME, 'gu'))!;
      if (each.every((c) => placeInList(declared(c))(value) === AS_TIME)) {
        append(out, [...values.slice(taken, first), value]);
        sql += `${text.slice(at, found.index)}${before}${space}${AS_TIME} ${not === undefined ? '' : 'NOT '}IN (${columns})`;
        [taken, at] = [first + count, found.index + whole.length];
        continue;
      }
      const isUnknown = each.some((c) => declared(c) === undefined);
      if (typeof value !== 'string' || !(isLongNumber(value) || each.some((c) => isDecimal(declared(c))) || (isUnknown && (isFraction(value) || isOffsetTime(value))))) continue;
      // The offset of a text is read where it is compared alone.
      const asGiven = isOffsetTime(value) ? '' : `? IN (${columns}) AND `;
      append(out, [...values.slice(taken, first), ...(asGiven === '' ? [] : [value]), ...each.map(() => value)]);
      sql += `${text.slice(at, found.index)}${before}${space}${not === undefined ? '' : 'NOT '}(${asGiven}(${each.map((c) => `${c} = ?`).join(' OR ')}))`;
      [taken, at] = [first + count, found.index + whole.length];
      continue;
    }
    const list = between === undefined && compared.length === 1 && Array.isArray(compared[0]) ? (compared[0] as unknown[]) : compared;
    const type = numberType(declared(ref));
    const decimal = isDecimal(type);
    const hasToken = list.some((v) => v instanceof DBToken);
    if (list.length === 0 || (hasToken && between === undefined) || list.some((v) => Array.isArray(v))) continue;
    // Beside a number a text is one too: a column of texts would compare the one bound as a text and the other as a number.
    const isMixed = between !== undefined && compared.some((v) => typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean');
    if (!(decimal && (hasToken || list.some((v) => typeof v === 'string'))) && !list.some((v) => isLongNumber(between !== undefined && (typeof v === 'number' || typeof v === 'bigint') ? String(v) : v) || placeInList(type)(v) === AS_TIME || (type === undefined && (isFraction(v) || isOffsetTime(v))))) continue;
    // MySQL reads a text that is no number as one here too, but not a day or an empty one.
    const asNumber = (v: unknown): boolean => typeof v === 'string' && (hasFewDigits(v) || (decimal && digitsOf(v) === undefined && !/^\s*(?:\d+-\d|$)/.test(v)));
    const [low, high] = compared.map((v) => (isMixed && asNumber(v) ? AS_DECIMAL : '?'));
    const exact = between === undefined ? valuesIn(ref, declared(ref), list, not !== undefined, true, true) : { sql: not === undefined ? `(${ref} >= ${low} AND ${ref} <= ${high})` : `(${ref} < ${low} OR ${ref} > ${high})`, params: compared };
    const fixed = (items ?? '').split(',').map((v) => v.trim()).filter((v) => v !== '' && v !== '?');
    const beside = fixed.length === 0 ? exact.sql : `(${exact.sql} ${not === undefined ? 'OR' : 'AND'} ${ref} ${not === undefined ? 'IN' : 'NOT IN'} (${fixed.join(', ')}))`;
    append(out, [...values.slice(taken, first), ...exact.params]);
    sql += `${text.slice(at, found.index)}${before}${space}${beside}`;
    [taken, at] = [first + count, found.index + whole.length];
  }
  return { text: sql + text.slice(at), values: [...out, ...values.slice(taken)] };
}
