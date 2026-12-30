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

import { conditionNames, ownColumn, type OtherTable, type SqlCastFormatter } from '../../DBValues';
import { holdsSkip, skipAsValue } from '../../Column';
import { getSqlCastFormatter } from '../../drivers';
import { BYTES, normalizeSqlTypeToken, pgElementType, isExactNumber } from '../coltype';
import type { Dialect } from './handler';
import { inferPgType, pgAnyOf, pgCastArray, pgUnnestArray, pgUnnestArrayForms } from '../../drivers/pg-array-param';
import { tableOf } from '../../drivers/types';
import { assertOneValue, isListOrObject } from '../../one-value';

export { assertOneValue, isListOrObject };
import { Unsupported } from '../unsupported';

/** Dialects that use the single-JSON-param array forms (everything except PostgreSQL). */
// @implements SQL-2
export type Given = "number" | "text";
export type JsonArrayDialect = 'sqlite';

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

/** The text of a number with its sign, its digits before and after the point and its exponent. */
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
 * The STATIC, value-length-INDEPENDENT membership predicate for `col` — the ONE place each dialect's
 * IN-list TEXT lives, so a caller never re-spells it. `columnType` is the column's DECLARED
 * SQL type when the caller has the schema:
 *
 *  - **PostgreSQL**: `col = ANY(?)` with NO element-type cast (#46). A value-inferred cast is wrong for
 *    every column whose type is not recoverable from the values (`inferPgArrayType([])` = `text[]` →
 *    `integer = text` on an EMPTY int list; a uuid list is indistinguishable from text) — no-cast lets
 *    PG infer the array type FROM THE COLUMN, which is correct for int / uuid / bigint / bool /
 *    timestamp / numeric alike. This is the form a GENERATED module needs: one param, fixed text.
 *  - **SQLite**: the `json_each` subquery, each element compared as a parameter of `IN (?)` is.
 */
// @implements SQL-2, COND-10-1
export function inListPredicate(dialect: Dialect, col: string, columnType?: string, not = false, _given?: Given, _nullable = false): string {
  if (dialect === 'postgres') return `${col} ${not ? '<> ALL' : '= ANY'}(?)`;
  const isIn = not ? 'NOT IN' : 'IN';
  return `${col} ${isIn} (${listSubquery(columnType === BYTES ? 'unhex(value)' : EACH_VALUE, JSON_EACH)})`;
}

/** The declared types of a column of texts. */
// @implements SQL-2
const TEXTS = /^(?:(?:VAR)?CHAR|TEXT|UUID)$/;

/** {@link inListPredicate} of bytes: PostgreSQL takes their base64, SQLite their hex, and the statement decodes each. */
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
  _given: readonly (Given | undefined)[] = [],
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
    shapeOf('UNHEX(?)'),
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
 * path), so the two can never diverge. SQLite binds every array this way; PostgreSQL binds its
 * scalar arrays natively and only its composite key TUPLE sets here ({@link tupleInPredicate} /
 * the composite relation batch):
 *
 *  - a bc `int` arrives as a `BigInt`, which `JSON.stringify` cannot emit → coerced to a JSON number
 *    (`json_each` / `JSON_TABLE` compare numerically);
 *    SQLite's `json_each` coerces JSON booleans natively, so it keeps them as-is.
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

const INT64_MAX = (1n << 63n) - 1n;
const INT64_MIN = -(1n << 63n);

/** Bind the rows of a batch as a JSON array. */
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
export function jsonCells(dialect: Dialect, _asIs?: ReadonlySet<string>): (key: string, v: unknown) => string | undefined {
  return (key, given) => {
    let v = given;
    if (v === null) return 'null';
    if (typeof v === 'string') return v.startsWith(BIGINT_SENTINEL) ? v.slice(BIGINT_SENTINEL.length) : JSON.stringify(v);
    if (v instanceof Date) {
      // MySQL reads a time as its driver writes one. It compares a list with a time that is none as with no time, and rejects a written one by itself.
      if (dialect === 'sqlite') assertTime(v);
      // What `JSON.stringify` writes, which takes twice the time.
      return v.toJSON === Date.prototype.toJSON && !Number.isNaN(v.getTime()) ? `"${v.toISOString()}"` : JSON.stringify(v);
    }
    if (v instanceof Uint8Array) return `"${Buffer.from(v).toString('hex')}"`;
    // A `toJSON` of the application, of BigInt too, says what stands for the value.
    if (typeof (v as { toJSON?: unknown } | undefined)?.toJSON === 'function') v = (v as { toJSON(key: string): unknown }).toJSON(key);
    switch (typeof v) {
      case 'number':
        return Number.isFinite(v) ? String(v) : dialect === 'sqlite' && !Number.isNaN(v) ? `${v < 0 ? '-' : ''}9e999` : 'null';
      case 'boolean': return String(v);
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
  // Bytes, with or without nulls: PostgreSQL takes them as they are, SQLite in hex, which the statement decodes.
  const bytesOnly = (values: readonly unknown[]): boolean => values.some((v) => v instanceof Uint8Array) && values.every((v) => v === null || v instanceof Uint8Array);
  const member = (text: string, values: readonly unknown[], cast?: string, not?: boolean): { sql: string; params: unknown[] } | undefined => {
    const ref = text;
    const bytes = bytesOnly(values);
    // The conditions before it in one text are no part of the column.
    const [, , named] = COLUMN_LAST.exec(ref) ?? [];
    const column = named ?? ref;
    if (!bytes && each(values)) return undefined;
    if (dialect === 'sqlite' && values.some(isFarNumber)) return undefined;
    // A list of arrays is two-dimensional in one parameter, which `ANY` compares with the elements.
    if (cast?.endsWith('[]')) return undefined;
    // The keys of a relation compiled ahead are not known yet.
    if (values === PLACEHOLDER_KEYS && dialect === 'sqlite') return { sql: inListPredicate(dialect, ref, typeOf(column, values), not), params: one(values) };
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
      // `= ANY(?)` and `<> ALL(?)` of PostgreSQL take a list.
      if (dialect === 'postgres' && /\b(?:ANY|ALL)\s*\(\s*\?/i.test(text)) return true;
      const named = conditionNames(text);
      if (named.length === 0) return object || dialect === 'postgres';
      return named.some((word) => columnTypes[word] === undefined || uncast?.has(word) === true || /\[\]$|^jsonb?$/i.test(columnTypes[word]!));
    },
    // mysql2 writes the list of an `IN (?)` among other placeholders as its values.
    spreadsIn: false,
    keyColumns,
    member,
    tuples: (columns: readonly string[], tuples: readonly (readonly unknown[])[], of: readonly (OtherTable | undefined)[] = []) => {
      const lists = columns.map((_, i) => tuples.map((t) => t[i]));
      const bytes = lists.map(bytesOnly);
      // Bytes beside other values in one column have no one form.
      if (lists.some((l, i) => !bytes[i] && l.some((v) => v instanceof Uint8Array))) return undefined;
      if (dialect === 'sqlite' && lists.some((l) => l.some(isFarNumber))) return undefined;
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
/** Is a column of the declared type `type` one of texts? */
// @implements SQL-2, COL-3
export const isTextType = (type: string | undefined): boolean => type !== undefined && TEXTS.test(normalizeSqlTypeToken(type));
/** Is a column of the declared type `type` a number of four or eight bytes? */
// @implements SQL-2, COL-3
const isFloat = (type: string | undefined): boolean => type !== undefined && /^(?:FLOAT|DOUBLE|REAL)/.test(normalizeSqlTypeToken(type));
