/**
 * litedbmodel v2 SCP — the single-JSON-param BATCH forms (createMany INSERT,
 * updateMany UPDATE) for MySQL 8 + SQLite (epic #43 / #45).
 *
 * v1 emits a multi-VALUES INSERT / `VALUES ROW(…)`-join (MySQL) / `CASE WHEN` (SQLite)
 * UPDATE, binding one param per cell. These forms instead encode the whole group's rows
 * as ONE JSON param and expand it SERVER-side. A row in it is a record by the names of its columns, or, where `DBModel` writes
 * to SQLite (`lists`), the list of their values (`$[0]` for `$.c`), which it reads faster:
 *
 *   MySQL  INSERT  `INSERT INTO t (cols) SELECT <exprs> FROM JSON_TABLE(?, '$[*]'
 *                     COLUMNS(c <T> PATH '$.c', …)) jt`
 *   MySQL  UPDATE  `UPDATE t AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(…)) AS v(…)
 *                     ON u.k = v.k SET u.c = IF(v._skip_c, u.c, v.c), …`
 *   SQLite INSERT  `INSERT INTO t (cols) SELECT json_extract(value,'$.c'), … FROM json_each(?)`
 *   SQLite UPDATE  `UPDATE t SET c = CASE <WHEN key THEN …> END … WHERE k IN
 *                     (SELECT json_extract(value,'$.k') FROM json_each(?))` — one json param.
 *
 * ONE JSON param per group; the SQL text is STATIC (no per-row placeholder explosion).
 * Correctness bar is RESULT PARITY vs v1, proven on real MySQL 8 + SQLite. PostgreSQL is
 * untouched (UNNEST). A DBToken value (e.g. `NOW()`) cannot be JSON-encoded, so a group
 * carrying one falls back to v1's builder for that group (rare; keeps correctness).
 */

import { DBToken } from '../../DBValues';
import { formatLocalDateTime } from '../../TypeCast';
import { encodeJsonDocument, isFarNumber, isInt64, jsonCells, sqliteJsonValue, type ColumnTypes, type JsonArrayDialect } from './json-array';
import { inRange, joinedKeys, ORDINAL, recordKeys, sameKey, writtenKeyRead, type KeysOf } from './mysql-returning';
import { sqlTypeToBcScalar } from '../coltype';
import { storedText } from '../../Column';
import type { Dialect } from './handler';
import type { MakeSQL } from './makesql';
import { takeScope, writtenSql, type ScopeFragment, type WrittenSql } from '../../drivers/types';
import { getSqlCastFormatter } from '../../drivers';
import { mysqlIgnore } from '../../drivers/MysqlHelper';
import { columnList, textOf, type ListItem, type StatementList, type StatementShape } from '../../drivers/statement-shape';

/** Are the values of `col` bytes? They are hex in the JSON. */
// @implements SQL-2
function holdsBytes(col: string, rows: readonly Record<string, unknown>[]): boolean {
  return rows.some((r) => r[col] instanceof Uint8Array);
}

/** Are some values of `col` bytes and others not, `NULL` aside? Those others are not read from hex. */
// @implements SQL-2
function mixesBytes(col: string, rows: readonly Record<string, unknown>[]): boolean {
  return holdsBytes(col, rows) && rows.some((r) => r[col] !== null && r[col] !== undefined && !(r[col] instanceof Uint8Array) && !(r[col] instanceof DBToken));
}

/**
 * The records of the JSON, for the columns that mix bytes and other values. MySQL, whose column of them is of bytes, takes
 * each other value as the bytes of its text; SQLite, whose column keeps the type of each value, is told which are bytes
 * (`_bytes_<col>`).
 */
// @implements SQL-2, COL-3
function withBytes(dialect: Dialect, records: Record<string, unknown>[], rows: readonly Record<string, unknown>[], columns: readonly string[]): Record<string, unknown>[] {
  const mixed = columns.filter((c) => mixesBytes(c, rows));
  if (mixed.length === 0) return records;
  return records.map((o, i) => {
    const out = { ...o };
    for (const c of mixed) {
      const v = rows[i][c];
      if (dialect === 'sqlite') out[`_bytes_${c}`] = v instanceof Uint8Array ? 1 : 0;
      else if (v !== null && v !== undefined && !(v instanceof Uint8Array) && !(v instanceof DBToken)) out[c] = Buffer.from(textOfValue(v), 'utf8');
    }
    return out;
  });
}

/** The text MySQL stores for a value that is not bytes, as it is bound alone. */
// @implements COL-3
function textOfValue(v: unknown): string {
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (v instanceof Date) return formatLocalDateTime(v);
  return typeof v === 'object' ? encodeJsonDocument(v) : String(v);
}

/** Where a row of the JSON has a column. */
// @implements SQL-2
type PathOf = (column: string) => string;

/** `col` of a row in the JSON of SQLite, each cell of its natural type. */
// @implements SQL-2
function sqliteRead(col: string, rows: readonly Record<string, unknown>[], at: PathOf): string {
  const cell = `json_extract(value, '${at(col)}')`;
  if (mixesBytes(col, rows)) return `iif(json_extract(value, '${at(`_bytes_${col}`)}'), unhex(${cell}), ${cell})`;
  return holdsBytes(col, rows) ? `unhex(${cell})` : cell;
}

/**
 * How the rows of the JSON of SQLite take a value of each of `columns`: a number and a boolean as they are bound alone
 * ({@link sqliteJsonValue}). `far`: some are numbers it may read wrong ({@link isFarNumber}), and the rows are bound value by value.
 */
// @implements SQL-2, COL-3
function sqliteCells(columns: readonly string[], types: ColumnTypes = {}): { readonly take: (i: number, v: unknown) => unknown; far: boolean } {
  const reads = columns.map((c) => sqliteJsonValue(types[c]));
  const cells = {
    far: false,
    take: (i: number, v: unknown): unknown => {
      if (typeof v !== 'number' && typeof v !== 'boolean') return v;
      cells.far ||= isFarNumber(v);
      return reads[i] === undefined ? v : reads[i](v);
    },
  };
  return cells;
}

/** True if any row carries a DBToken value (can't be JSON-encoded → v1 fallback). */
// @implements COND-8
export function rowsHaveDbToken(rows: Record<string, unknown>[], columns: string[]): boolean {
  for (const r of rows) {
    for (const c of columns) {
      if (r[c] instanceof DBToken) return true;
    }
  }
  return false;
}

/** Reads a JSON element as its text, which the column itself reads. */
// @implements SQL-2
const MYSQL_TEXT = { colType: 'JSON', selectExpr: (ref: string): string => `JSON_UNQUOTE(${ref})` };

/** The same of a column that has numbers or booleans too, which {@link inTexts} writes as texts. */
// @implements SQL-2, CRUD-5-1
const MYSQL_MIXED = { ...MYSQL_TEXT };

/**
 * Reads a JSON element as an integer or a boolean (1 or 0), of which a column of texts takes the digits alone: a text that is no
 * number fails the statement.
 */
// @implements SQL-2, COL-3
const MYSQL_INTEGER = { colType: 'JSON', selectExpr: (ref: string): string => `CAST(${ref} AS DECIMAL(65,0))` };

/** The same of a float. `CAST(… AS DOUBLE)` reads an empty text as 0, so that one is cast as a `DECIMAL`, which fails. */
// @implements SQL-2, COL-3
const MYSQL_FLOAT = { colType: 'JSON', selectExpr: (ref: string): string => `IF(JSON_UNQUOTE(${ref}) = '', CAST(${ref} AS DECIMAL(65,30)), CAST(${ref} AS DOUBLE))` };

/** The integers a `DOUBLE` holds, each as itself. */
// @implements SQL-2, COL-3
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** Whether a `DOUBLE` does not hold the integer, or a column of texts takes an exponent of it. */
// @implements SQL-2, COL-3
function isLong(v: unknown): boolean {
  if (typeof v === 'bigint') return v > MAX_SAFE || v < -MAX_SAFE;
  return Number.isInteger(v) && Math.abs(v as number) >= 1e15 && Math.abs(v as number) < 1e21;
}

/** Whether `DECIMAL(65,30)` takes a number as it is: 17 digits, none beyond the 30th decimal. */
// @implements SQL-2, COL-3
function isShortNumber(v: unknown): boolean {
  return typeof v === 'number' && Math.abs(v) >= 1e-13 && Math.abs(v) < 1e35;
}

/**
 * Reads numbers of which one is halfway between two integers as decimals, each with the decimals it is written with, so that a
 * column of texts takes no more of them. A column of integers rounds 2.5 to 3 of a decimal, as of a record written alone, and to
 * the even 2 of a `DOUBLE`.
 */
// @implements SQL-2, COL-3
const MYSQL_HALVES = {
  colType: 'CHAR(64)',
  selectExpr: (ref: string): string => {
    // '1.5e-7' has the one decimal of 1.5 and seven more
    const decimals = `IF(LOCATE('.', ${ref}) = 0, 0, CHAR_LENGTH(SUBSTRING_INDEX(SUBSTRING_INDEX(${ref}, 'e', 1), '.', -1)))`;
    return `ROUND(CAST(${ref} AS DECIMAL(65,30)), ${decimals} + IF(LOCATE('e-', ${ref}) = 0, 0, SUBSTRING_INDEX(${ref}, 'e-', -1)))`;
  },
};

/** Whether {@link MYSQL_HALVES} reads the numbers of a column as they are, and one of them is such a half. */
// @implements SQL-2, COL-3
function hasHalves(col: string, rows: readonly Record<string, unknown>[]): boolean {
  let half = false;
  for (const { [col]: v } of rows) {
    if (v === null || v === undefined || typeof v === 'bigint') continue;
    if (typeof v !== 'number' || (v !== 0 && Math.abs(v) < 1e-13) || Math.abs(v) >= 1e21) return false;
    half ||= Math.abs(v % 1) === 0.5;
  }
  return half;
}

/** Is it an integer a `DECIMAL` of 65 digits takes? */
// @implements SQL-2, COL-3
function isWide(v: unknown): boolean {
  return typeof v === 'bigint' && v > -(10n ** 65n) && v < 10n ** 65n;
}

/**
 * The MySQL `JSON_TABLE` COLUMNS type + SELECT expression for a column a batch WRITES — the ONE typing point
 * of the batch rows. A value is read as a number only by a type that takes every value of the column as it is;
 * any other goes as its text, which the column itself reads. Two sources, one rule:
 *
 * - the column's DECLARED SQL type, when the caller has the schema (the codegen batch write,
 *   `tx.ts` `compileWriteNode`, which compiles with NO records): an integer, a boolean and a float are
 *   numbers — as a text, a `BIT` column stores the codes of the digits — and a text that is no number fails;
 *   a `DECIMAL`, which may hold more digits than a `JSON_TABLE` column of numbers does, is a text. So is a
 *   column of texts. But where every value of the call is a number or a boolean, the column goes by the values, below,
 *   as a record written alone does: the column of the database may be of another type than the declared one;
 * - otherwise EVERY non-null serialized value in the group — never the first one alone (#378): a key
 *   column typed `BIGINT` from a leading `1` made MySQL silently round a later `1.5` to `2`, so the batch
 *   UPDATE's JOIN wrote a row no record named:
 *   - every value a boolean or an integer of 64 bits → `BIGINT` (JSON true/false → 1/0),
 *   - every value a boolean or an integer, some past 64 bits → `DECIMAL(65,0)`: as a text, a `BIT` column stores the codes of the digits,
 *   - every value a number → `DOUBLE`, what a record written alone sends: a column of texts takes `1.5` of
 *     it, where a `DECIMAL(65,30)` is `1.500000…`. An integer that a `DOUBLE` does not hold, or writes with an exponent, goes as its text beside a fraction.
 *     With a number halfway between two integers among them, which a column of integers rounds otherwise of a `DOUBLE`, each is a decimal,
 *     and a key that is read back (`exact`) is compared as a `DECIMAL(65,30)`, where that takes it as it is,
 *   - every value an object / array → `JSON` kept as JSON (json columns),
 *   - anything else, or an all-null column → `JSON`, then
 *     `JSON_UNQUOTE(...)` in the SELECT, so arbitrary-length text (beyond CHAR's 255 cap) and
 *     JSON-null → SQL NULL work.
 *
 * Returns `{ colType, selectExpr }` where `selectExpr` is applied to the JSON_TABLE
 * output column reference (e.g. `jt.name`).
 */
// @implements SQL-2, COL-3
export function mysqlJsonTableColumn(
  col: string,
  rows: Record<string, unknown>[],
  declaredType?: string,
  exact = false,
): { colType: string; selectExpr: (ref: string) => string } {
  const numbers = rows.some((r) => r[col] != null) && rows.every((r) => r[col] == null || ['number', 'bigint', 'boolean'].includes(typeof r[col]));
  if (declaredType !== undefined && !numbers && !holdsBytes(col, rows)) {
    // An array is stored as its JSON text.
    const scalar = declaredType.endsWith('[]') ? 'string' : sqlTypeToBcScalar(declaredType);
    return scalar === 'string' ? MYSQL_TEXT : scalar === 'float' ? MYSQL_FLOAT : MYSQL_INTEGER;
  }
  if (holdsBytes(col, rows)) return { colType: 'JSON', selectExpr: (ref) => `UNHEX(JSON_UNQUOTE(${ref}))` };
  let kind: 'none' | 'int' | 'number' | 'object' | 'text' = 'none';
  let mixed = false;
  for (const r of rows) {
    const v = r[col];
    if (v === null || v === undefined) continue;
    const k = isInt64(v) ? 'int' : (exact ? isShortNumber(v) : typeof v === 'number') ? 'number' : typeof v === 'object' && !(v instanceof Date) ? 'object' : 'text'; // a time is a text in the JSON
    if (kind === 'none' || kind === k) kind = k;
    else if ((kind === 'int' || kind === 'number') && (k === 'int' || k === 'number')) kind = 'number';
    else {
      mixed ||= k === 'int' || k === 'number' || kind === 'int' || kind === 'number';
      kind = 'text';
    }
  }
  if (kind === 'int') return { colType: 'BIGINT', selectExpr: (ref) => ref };
  if (kind === 'number' && exact) return { colType: 'DECIMAL(65,30)', selectExpr: (ref) => ref };
  if (kind === 'number' && !rows.some((r) => isLong(r[col]))) return hasHalves(col, rows) ? MYSQL_HALVES : { colType: 'DOUBLE', selectExpr: (ref) => ref };
  if (kind === 'text' && !exact && rows.every((r) => r[col] == null || isInt64(r[col]) || isWide(r[col]))) return MYSQL_INTEGER;
  // Object/array serialized value (e.g. a json column) — keep as JSON.
  if (kind === 'object') return { colType: 'JSON', selectExpr: (ref) => ref };
  // string, date-as-string, json-string, a mix of kinds, or all-null column → text via JSON_UNQUOTE.
  return mixed || kind === 'number' ? MYSQL_MIXED : MYSQL_TEXT;
}

/** How {@link mysqlInsertJson} reads the columns of `records` that are a number or a text. */
// @implements CRUD-5-1
export function writtenReads(columns: readonly string[], records: Record<string, unknown>[]): Record<string, { type: string; text: boolean }> {
  return Object.fromEntries(columns.flatMap((c) => {
    const { colType: type, selectExpr } = mysqlJsonTableColumn(c, records, undefined, true);
    const text = selectExpr(c) === `JSON_UNQUOTE(${c})`;
    return text || type !== 'JSON' ? [[c, { type, text }]] : [];
  }));
}

/**
 * `records`, their numbers and booleans in `texts` as MySQL stores the one of a record written alone: `JSON_UNQUOTE` gives those
 * of the JSON. NaN and an infinity, which it stores none of, stay for {@link encodeJsonParam} to refuse.
 */
// @implements SQL-2, CRUD-5-1
function inTexts(records: Record<string, unknown>[], texts: readonly string[]): Record<string, unknown>[] {
  const isNumber = (v: unknown): v is number | boolean => Number.isFinite(v) || typeof v === 'boolean';
  if (texts.length === 0) return records;
  return records.map((r) => ({ ...r, ...Object.fromEntries(texts.flatMap((c) => { const v = r[c]; return isNumber(v) ? [[c, storedText(v)]] : []; })) }));
}

/** Where the rows {@link rowsToJson} writes for SQLite have a column: `columns`, then the flags of those that mix bytes. */
// @implements SQL-2
function pathsOf(rows: readonly Record<string, unknown>[], columns: readonly string[], lists: boolean): PathOf {
  if (!lists) return (column) => `$.${column}`;
  const places = new Map([...columns, ...columns.filter((c) => mixesBytes(c, rows)).map((c) => `_bytes_${c}`)].map((c, i) => [c, i]));
  return (column) => `$[${places.get(column)}]`;
}

/**
 * Serialize a group's rows to a JSON string, a list of records or, with `lists`, of the lists of their values, keeping only `columns`.
 * A JSON-string value produced by v1's serializer (e.g. a `@column.json()` column whose
 * serializer already `JSON.stringify`'d it) is passed through as-is — it becomes a JSON
 * string element, matching what v1 binds. `undefined` cells are dropped (the group is
 * homogeneous by construction, so every column is present in every row).
 */
// @implements SQL-2, WRITE-1
function rowsToJson(dialect: Dialect, rows: Record<string, unknown>[], columns: readonly string[], lists: boolean, take: (i: number, v: unknown) => unknown = (_, v) => v, asIs?: ReadonlySet<string>): string {
  const mixed = withBytes(dialect, rows, rows, columns);
  const cell = jsonCells(dialect, asIs);
  const flags = mixed === rows ? [] : columns.filter((c) => `_bytes_${c}` in mixed[0]).map((c) => `_bytes_${c}`);
  const [open, close] = lists ? ['[', ']'] : ['{', '}'];
  const names = [...columns, ...flags].map((c) => (lists ? '' : `${JSON.stringify(c)}:`));
  let json = '';
  for (let n = 0; n < rows.length; n++) {
    let fields = '';
    for (let i = 0; i < columns.length; i++) {
      const v = mixed[n][columns[i]] ?? null;
      if (dialect === 'sqlite' && Array.isArray(v)) throw new TypeError(`a list is no value of a column (in '${columns[i]}')`);
      const text = cell(columns[i], take(i, v)) ?? (lists ? 'null' : undefined);
      if (text !== undefined) fields += `${fields === '' ? '' : ','}${names[i]}${text}`;
    }
    flags.forEach((flag, i) => (fields += `,${names[columns.length + i]}${String(mixed[n][flag])}`));
    json += `${n === 0 ? '' : ','}${open}${fields}${close}`;
  }
  return `[${json}]`;
}

// ============================================================================
// Batch INSERT — one JSON param, server-side expansion.
// ============================================================================

// @implements SQL-2, CRUD-5
export interface JsonInsertOptions {
  tableName: string;
  columns: string[];
  records: Record<string, unknown>[];
  onConflict?: string[];
  onConflictIgnore?: boolean;
  onConflictUpdate?: 'all' | string[];
  returning?: string;
  /** The DECLARED SQL types of the columns, when the caller has the schema (MySQL). */
  columnTypes?: ColumnTypes;
  /** The columns every record writes by one SQL (`dbNow()`), which the JSON has no value of. */
  made?: ReadonlyMap<string, ListItem>;
  /** SQLite: a row of the JSON is the list of its values, as `DBModel` writes it, and not a record of them, as the generated code does. */
  lists?: boolean;
}

/**
 * Build the MySQL single-JSON-param batch INSERT. `INSERT INTO t (cols)
 * SELECT <typed exprs> FROM JSON_TABLE(?, '$[*]' COLUMNS(…)) jt [ON DUPLICATE KEY …]`. An insert-or-ignore
 * with `returning` is a plain INSERT of some of the records ({@link import('./mysql-returning').MysqlKeys.duplicates}).
 */
// @implements SQL-2, CRUD-5, CRUD-8
export function mysqlInsertJson(opts: JsonInsertOptions): MakeSQL & { readonly shape: StatementShape } {
  const { tableName, columns, records, onConflict, onConflictIgnore, onConflictUpdate, returning, columnTypes, made } = opts;
  const listed = columns.filter((c) => made?.has(c) !== true);
  const some = onConflict !== undefined && onConflictIgnore === true && returning !== undefined;
  const jtCols: string[] = [];
  const selectExprs: string[] = [];
  const texts: string[] = [];
  for (const col of listed) {
    const read = mysqlJsonTableColumn(col, records, columnTypes?.[col]);
    if (read === MYSQL_MIXED) texts.push(col);
    jtCols.push(`${col} ${read.colType} PATH '$.${col}'`);
    selectExprs.push(read.selectExpr(`jt.${col}`));
  }
  const jsonParam = rowsToJson('mysql', inTexts(records, texts), listed, false);
  const assign = (c: string): string => `${c} = VALUES(${c})`;
  return madeOf({
    head: `INSERT INTO ${tableName} (`,
    lists: [
      columnList(columns, (c) => c, ') SELECT '),
      { lead: '', join: ', ', items: columns.map((column) => made?.get(column) ?? { sql: selectExprs[listed.indexOf(column)], column }), tail: ` FROM JSON_TABLE(?, '$[*]' COLUMNS(${some ? `${ORDINAL}, ` : ''}`, tailParams: [jsonParam] },
      columnList(listed, (c) => jtCols[listed.indexOf(c)], `)) jt${some ? inRange('jt') : ''}`),
      onConflict && !onConflictIgnore && onConflictUpdate
        ? updateList(' ON DUPLICATE KEY UPDATE ', columns, onConflictUpdate, assign, '')
        : { lead: '', join: '', items: [], tail: onConflict && onConflictIgnore && !returning ? mysqlIgnore(tableName, onConflict) : '' },
    ],
  });
}

/** A statement, and its parts. */
// @implements GEN-4, GEN-15
function madeOf(shape: StatementShape): MakeSQL & { readonly shape: StatementShape } {
  return { ...textOf(shape), shape };
}

/** What an upsert updates: `all` is the columns the statement inserts, a named column is updated in every call. */
// @implements CRUD-5
function updateList(lead: string, columns: readonly string[], update: 'all' | readonly string[], assign: (column: string) => string, tail: string): StatementList {
  return update === 'all' ? { ...columnList(columns, assign, tail), lead } : { lead, join: ', ', items: update.map((c) => ({ sql: assign(c) })), tail };
}

/**
 * Build the SQLite single-JSON-param batch INSERT. `INSERT [OR IGNORE] INTO t (cols)
 * SELECT json_extract(value,'$.c'), … FROM json_each(?) [ON CONFLICT … DO …]`.
 * `json_extract` returns each cell's natural type; SQLite affinity coerces on insert. `far`: SQLite may read a number of the
 * records wrong, which this statement is then not for ({@link sqliteCells}).
 */
// @implements SQL-2, CRUD-5, CRUD-8
export function sqliteInsertJson(opts: JsonInsertOptions): MakeSQL & { readonly shape: StatementShape; readonly far: boolean } {
  const { tableName, columns, records, onConflict, onConflictIgnore, onConflictUpdate, returning, columnTypes, made, lists = false } = opts;
  const listed = columns.filter((c) => made?.has(c) !== true);
  const at = pathsOf(records, listed, lists);
  const cells = sqliteCells(listed, columnTypes);
  const jsonParam = rowsToJson('sqlite', records, listed, lists, cells.take);
  const returned = returning ? ` RETURNING ${returning}` : '';
  // SQLite reads an `ON CONFLICT` after `SELECT … FROM x` as the ON of a join, unless a WHERE ends the SELECT (#67).
  const target = onConflict ? ` WHERE true ON CONFLICT (${onConflict.join(', ')})` : '';
  const updates = onConflict !== undefined && !onConflictIgnore && onConflictUpdate !== undefined;
  const statement = madeOf({
    head: `INSERT INTO ${tableName} (`,
    lists: [
      columnList(columns, (c) => c, ') SELECT '),
      { lead: '', join: ', ', items: columns.map((column) => made?.get(column) ?? { sql: sqliteRead(column, records, at), column }), tail: ' FROM json_each(?)', tailParams: [jsonParam] },
      updates
        ? updateList(`${target} DO UPDATE SET `, columns, onConflictUpdate, (c) => `${c} = excluded.${c}`, returned)
        : { lead: '', join: '', items: [], tail: (onConflict && onConflictIgnore ? `${target} DO NOTHING` : '') + returned },
    ],
  });
  return { ...statement, far: cells.far };
}

// ============================================================================
// Batch UPDATE — one JSON param, server-side expansion + SKIP-column preserved.
// ============================================================================

// @implements CRUD-6, SQL-2, COND-6, MODEL-3
export interface JsonUpdateManyOptions {
  tableName: string;
  keyColumns: string[];
  updateColumns: string[];
  records: Record<string, unknown>[];
  /** record-index → set of SKIP column names (leave DB value unchanged for those). */
  skipMap?: Map<number, Set<string>>;
  /** The DECLARED SQL types of the key + update columns, when the caller has the schema (MySQL, #381). */
  columnTypes?: ColumnTypes;
  /** The key columns of no declared type: with no records, what is written to one cannot be read back. */
  uncast?: ReadonlySet<string>;
  returning?: string;
  /** MySQL, which has no RETURNING: the primary key to return. */
  pk?: readonly string[];
  /** The model's default filter, ANDed after the statement's own predicate ({@link ScopeFragment}). */
  scope?: ScopeFragment;
  /** The update columns every record writes by one SQL, when there are no records to say so. */
  made?: Readonly<Record<string, DBToken>>;
  /** As {@link JsonInsertOptions.lists}. */
  lists?: boolean;
}

/** The records of a batch UPDATE as its one parameter, with the flags of what they leave out, and what it sets by SQL. */
// @implements SQL-2, COND-6, CRUD-6
function updatePayload(dialect: JsonArrayDialect, table: string, opts: JsonUpdateManyOptions): { param: string; far: boolean; listed: string[]; columns: string[]; skipped: Set<string>; written: Map<string, WrittenSql> } {
  const { keyColumns, updateColumns, records, skipMap = new Map(), lists = false } = opts;
  // A key that finds its row is a value of the parameter; MySQL writes one that is SQL into the statement, before this.
  for (const key of keyColumns) if (records.some((r) => r[key] instanceof DBToken)) throw new Error(`updateMany: the key '${key}' of a row is a value, not SQL`);
  const skipped = new Set<string>();
  for (const s of skipMap.values()) for (const c of s) skipped.add(c);
  const { made } = opts;
  const written = writtenSql(made === undefined ? records : [made], updateColumns, keyColumns, table, getSqlCastFormatter(dialect));
  const columns = [...keyColumns, ...updateColumns.filter((c) => written.get(c)?.all !== true)];
  const cells = dialect === 'sqlite' ? sqliteCells(columns, opts.columnTypes) : undefined;
  const payload = records.map((r, i) => {
    const o: Record<string, unknown> = {};
    columns.forEach((c, at) => {
      const v = r[c] === undefined || r[c] instanceof DBToken ? null : r[c];
      o[c] = cells === undefined ? v : cells.take(at, v);
    });
    for (const c of skipped) o[`_skip_${c}`] = skipMap.get(i)?.has(c) ? 1 : 0;
    return o;
  });
  const untyped = new Set(keyColumns.filter((c) => opts.columnTypes?.[c] === undefined));
  const listed = [...columns, ...[...skipped].map((c) => `_skip_${c}`)];
  return { param: rowsToJson(dialect, payload, listed, lists, undefined, untyped), far: cells?.far === true, listed, columns, skipped, written };
}

/**
 * Build the MySQL single-JSON-param batch UPDATE: JSON_TABLE join with the SKIP-column
 * `IF(v._skip_c, u.c, v.c)` logic preserved. Each row's `_skip_c` flag is carried inside
 * the ONE JSON param (as `0`/`1`), so the SQL text stays static.
 *
 *   UPDATE t AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(k <T> PATH '$.k', c <T> PATH '$.c',
 *     _skip_c BIGINT PATH '$._skip_c', …)) AS v ON u.k = v.k
 *     SET u.c = IF(v._skip_c, u.c, v.c), …
 */
// @implements CRUD-6, SQL-2, COND-6
export function mysqlUpdateManyJson(opts: JsonUpdateManyOptions): MakeSQL & { readonly keys?: KeysOf } {
  const { tableName, keyColumns, updateColumns, records, columnTypes, uncast, pk, scope } = opts;
  const reads = new Map(updateColumns.filter((c) => !keyColumns.includes(c)).map((c) => [c, mysqlJsonTableColumn(c, records, columnTypes?.[c])]));
  const texts = updateColumns.filter((c) => reads.get(c) === MYSQL_MIXED);
  const { param, columns, skipped, written } = updatePayload('mysql', 'u', { ...opts, records: inTexts(records, texts) });

  // The values of a column of the records, where they are those of a call: a shape compiled without records has none.
  const valuesOf = (k: string): unknown[] | undefined => {
    const values = records.map((r) => r[k]).filter((v) => v !== undefined);
    return values.length === 0 ? undefined : values;
  };
  const keyed = recordKeys(keyColumns, columnTypes, 'v', valuesOf);
  // A key of bytes is hex in the JSON.
  for (const read of keyed.reads) if (holdsBytes(read.key, records)) read.select = `UNHEX(JSON_UNQUOTE(v.${read.key}))`;
  const jtCols: string[] = [...keyed.columns];
  const selectExprOf = new Map<string, (ref: string) => string>();
  for (const col of columns) {
    // A KEY column is COMPARED with the target row, so it takes the one key rule the membership
    // predicates use ({@link recordKeys}: the declared type, else the JSON value — never text, which
    // MySQL compares with a numeric column as DOUBLE). An update column is WRITTEN, so it is typed for
    // the write ({@link mysqlJsonTableColumn}).
    if (keyColumns.includes(col)) continue;
    const { colType, selectExpr } = reads.get(col)!;
    jtCols.push(`${col} ${colType} PATH '$.${col}'`);
    selectExprOf.set(col, selectExpr);
  }
  for (const c of skipped) jtCols.push(`_skip_${c} BIGINT PATH '$._skip_${c}'`);

  const params: unknown[] = [param];
  const setClauses = updateColumns.map((col) => {
    const read = selectExprOf.get(col)?.(`v.${col}`) ?? 'NULL';
    const value = skipped.has(col) ? `IF(v._skip_${col}, u.${col}, ${read})` : read;
    const set = written.get(col)?.set(value) ?? { sql: value, params: [] };
    params.push(...set.params);
    return `u.${col} = ${set.sql}`;
  });
  const joined = (cols: readonly string[]): string =>
    `${tableName} AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(${cols.join(', ')})) AS v ON ${keyed.reads.map((r) => sameKey(`u.${r.key}`, r)).join(' AND ')}`;

  // Target aliased `u`, JSON_TABLE derived rows aliased `v`; the two aliases only need to
  // differ from each other so `u.col` / `v.col` are unambiguous. (v1's MySQL builder used
  // `AS t`; `u` here just keeps the target distinct from the `v` derived table — not a
  // correctness requirement, purely disambiguation.)
  // The default filter, qualified by the target alias `u`; its values bind last.
  const scoped: unknown[] = [];
  const filter = takeScope(scope, scoped, 'u');
  const where = filter === '' ? '' : ` WHERE ${filter}`;
  return {
    sql: `UPDATE ${joined(jtCols)} SET ${setClauses.join(', ')}${where}`,
    params: [...params, ...scoped],
    ...(pk === undefined ? {} : { keys: returnedKeys(pk) }),
  };

  /**
   * The primary keys of the rows written. Where the records write them, a row is found after the write by what they wrote (a value
   * SQL makes names no row). A default filter cannot be asked then, as the write may change what it names: the keys are what the
   * records write, read before it of the rows the filter admits.
   */
  function returnedKeys(pk: readonly string[]): KeysOf {
    const params = [param, ...scoped];
    const set = pk.filter((c) => updateColumns.includes(c));
    if (set.length === 0) return joinedKeys(pk, { sql: joined(keyed.columns) + where, params });
    const flags = (cols: readonly string[]): string[] => cols.filter((c) => skipped.has(c)).map((c) => `_skip_${c} BIGINT PATH '$._skip_${c}'`);
    if (filter === '') {
      const known = set.filter((c) => !written.has(c));
      const as = recordKeys(known, columnTypes, 'v', valuesOf);
      const after = joined([...keyed.columns, ...as.columns, ...flags(known)]) + as.reads.map((r) => ` AND ${skipped.has(r.key) ? `(v._skip_${r.key} = 1 OR (${sameKey(`u.${r.key}`, r)}))` : sameKey(`u.${r.key}`, r)}`).join('');
      return joinedKeys(pk, { sql: joined(keyed.columns), params }, after);
    }
    // What SQL makes is not in the records, and bytes are in them as their hex: neither is read of them as it is written.
    const reads = new Map(set.map((c) => [c, writtenKeyRead(c, written.has(c) || holdsBytes(c, records) || (opts.made !== undefined && uncast?.has(c) === true) ? undefined : columnTypes?.[c], 'v', 'u', records.map((r) => r[c]).filter((x) => x !== undefined))]));
    const select = pk.map((c) => {
      const read = reads.get(c)?.select;
      if (read === undefined) return `u.${c}`;
      return skipped.has(c) ? `IF(v._skip_${c}, u.${c}, ${read})` : read;
    });
    return joinedKeys(pk, { sql: joined([...keyed.columns, ...[...reads.values()].map((r) => r.column), ...flags(set)]) + where, params }, undefined, select);
  }
}

/**
 * Build the SQLite single-JSON-param batch UPDATE: the target joined to the rows of the ONE JSON param, which are read once.
 *
 *   UPDATE t SET c = CASE WHEN v._skip_c THEN t.c ELSE v.c END, …
 *     FROM (SELECT json_extract(value, '$.k') AS k, … FROM json_each(?)) AS v WHERE t.k = v.k
 *
 * Rows with a number SQLite may read wrong ({@link sqliteCells}) are bound value by value: `FROM (SELECT column1 AS k, … FROM (VALUES (?, …), …))`.
 */
// @implements CRUD-6, SQL-2, COND-6, MODEL-3
export function sqliteUpdateManyJson(opts: JsonUpdateManyOptions): MakeSQL {
  const { tableName, keyColumns, updateColumns, records, returning, scope } = opts;
  const { param, far, listed, columns, skipped, written } = updatePayload('sqlite', tableName, opts);
  const at = pathsOf(records, listed, opts.lists === true);

  const params: unknown[] = [];
  const setClauses = updateColumns.map((col) => {
    const read = written.get(col)?.all ? 'NULL' : `v.${col}`;
    const value = skipped.has(col) ? `CASE WHEN v._skip_${col} THEN ${tableName}.${col} ELSE ${read} END` : read;
    const set = written.get(col)?.set(value) ?? { sql: value, params: [] };
    params.push(...set.params);
    return `${col} = ${set.sql}`;
  });
  const cells = [...columns, ...[...skipped].map((c) => `_skip_${c}`)];
  if (far) records.forEach((r, i) => params.push(...columns.map((c) => (r[c] instanceof DBToken ? null : r[c])), ...[...skipped].map((c) => (opts.skipMap?.get(i)?.has(c) ? 1 : 0))));
  else params.push(param);
  const rows = cells.map((c, i) => `${far ? `column${i + 1}` : sqliteRead(c, records, at)} AS ${c}`).join(', ');
  const source = far ? `(VALUES ${records.map(() => `(${cells.map(() => '?').join(', ')})`).join(', ')})` : 'json_each(?)';
  const on = keyColumns.map((k) => `${tableName}.${k} = v.${k}`).join(' AND ');
  const filter = takeScope(scope, params, tableName);
  let sql = `UPDATE ${tableName} SET ${setClauses.join(', ')} FROM (SELECT ${rows} FROM ${source}) AS v WHERE ${on}${filter === '' ? '' : ` AND ${filter}`}`;
  if (returning) sql += ` RETURNING ${returning}`;
  return { sql, params };
}
