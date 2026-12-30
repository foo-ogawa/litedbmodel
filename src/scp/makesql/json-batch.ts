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
import { encodeJsonDocument, isFarNumber, jsonCells, sqliteJsonValue, type ColumnTypes, type JsonArrayDialect } from './json-array';
import type { Dialect } from './handler';
import type { MakeSQL } from './makesql';
import { takeScope, writtenSql, type ScopeFragment, type WrittenSql } from '../../drivers/types';
import { getSqlCastFormatter } from '../../drivers';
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
