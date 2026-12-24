/**
 * litedbmodel v2 SCP — the single-JSON-param BATCH forms (createMany INSERT,
 * updateMany UPDATE) for MySQL 8 + SQLite (epic #43 / #45).
 *
 * v1 emits a multi-VALUES INSERT / `VALUES ROW(…)`-join (MySQL) / `CASE WHEN` (SQLite)
 * UPDATE, binding one param per cell. These forms instead encode the whole group's rows
 * as ONE JSON array-of-objects param and expand it SERVER-side:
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
import { encodeJsonParam, fractionText, isInt64, mysqlKeyRead, type ColumnTypes } from './json-array';
import { sqlTypeToBcScalar } from '../coltype';
import type { Dialect } from './handler';
import type { MakeSQL } from './makesql';
import { takeScope, type ScopeFragment } from '../../drivers/types';

/** MySQL/SQLite batch dialects. */
export type JsonArrayDialect = 'mysql' | 'sqlite';

/** True if any row carries a DBToken value (can't be JSON-encoded → v1 fallback). */
export function rowsHaveDbToken(rows: Record<string, unknown>[], columns: string[]): boolean {
  for (const r of rows) {
    for (const c of columns) {
      if (r[c] instanceof DBToken) return true;
    }
  }
  return false;
}

/** Reads a JSON element as its text. */
const MYSQL_TEXT = { colType: 'JSON', selectExpr: (ref: string): string => `JSON_UNQUOTE(${ref})` };
/** Reads a JSON element as a number: a boolean is 1 or 0, and a text that is no number fails the statement. */
const MYSQL_NUMBER = { colType: 'JSON', selectExpr: (ref: string): string => `CAST(${ref} AS DECIMAL(65,30))` };
/** Reads a JSON element as the MySQL type `colType`. */
const mysqlRead = (colType: string): typeof MYSQL_TEXT => ({ colType, selectExpr: (ref) => ref });

/**
 * The MySQL `JSON_TABLE` COLUMNS type + SELECT expression for a column — the ONE typing point of the
 * batch rows. A value is read as a number only by a type that takes every value of the column as it is; any
 * other goes as its text, which the column itself reads:
 *
 * - by the column's DECLARED SQL type, when the caller has the schema (the codegen batch write,
 *   `tx.ts` `compileWriteNode`, which compiles with NO records): an integer and a boolean are numbers;
 * - otherwise by EVERY non-null serialized value in the group — never the first one alone (#378):
 *   - every value a boolean or an integer of 64 bits → `BIGINT` (JSON true/false → 1/0),
 *   - every value such an integer or a number `DECIMAL(65,30)` takes as it is → `DECIMAL(65,30)`,
 *   - every value an object / array → `JSON` kept as JSON (json columns),
 *   - anything else (also a number that `DECIMAL(65,30)` would round), or an all-null column → `JSON`,
 *     then `JSON_UNQUOTE(...)` in the SELECT, so arbitrary-length text (beyond CHAR's 255 cap) and
 *     JSON-null → SQL NULL work.
 *
 * Returns `{ colType, selectExpr }` where `selectExpr` is applied to the JSON_TABLE
 * output column reference (e.g. `jt.name`).
 */
export function mysqlJsonTableColumn(
  col: string,
  rows: Record<string, unknown>[],
  declaredType?: string,
): { colType: string; selectExpr: (ref: string) => string } {
  if (declaredType !== undefined) {
    return ['int', 'bool'].includes(sqlTypeToBcScalar(declaredType)) ? MYSQL_NUMBER : MYSQL_TEXT;
  }
  let kind: 'none' | 'int' | 'number' | 'object' | 'text' = 'none';
  for (const r of rows) {
    const v = r[col];
    if (v === null || v === undefined) continue;
    const k = isInt64(v) ? 'int' : isShortNumber(v) ? 'number' : typeof v === 'object' ? 'object' : 'text';
    if (kind === 'none' || kind === k) kind = k;
    else if ((kind === 'int' || kind === 'number') && (k === 'int' || k === 'number')) kind = 'number';
    else kind = 'text';
  }
  if (kind === 'int') return mysqlRead('BIGINT');
  if (kind === 'number') return mysqlRead('DECIMAL(65,30)');
  // Object/array serialized value (e.g. a json column) — keep as JSON.
  return kind === 'object' ? mysqlRead('JSON') : MYSQL_TEXT;
}

/** Whether `DECIMAL(65,30)` takes a number as it is: 17 digits, none beyond the 30th decimal. */
function isShortNumber(v: unknown): boolean {
  return typeof v === 'number' && Math.abs(v) >= 1e-13 && Math.abs(v) < 1e35;
}

/**
 * Serialize a group's rows to a JSON array-of-objects string, keeping only `columns`.
 * A JSON-string value produced by v1's serializer (e.g. a `@column.json()` column whose
 * serializer already `JSON.stringify`'d it) is passed through as-is — it becomes a JSON
 * string element, matching what v1 binds. `undefined` cells are dropped (the group is
 * homogeneous by construction, so every column is present in every row).
 */
function rowsToJson(dialect: Dialect, rows: Record<string, unknown>[], columns: string[]): string {
  const objects = rows.map((r) => {
    const o: Record<string, unknown> = {};
    for (const c of columns) o[c] = cellOf(dialect, c, r[c]);
    return o;
  });
  return encodeJsonParam(dialect, objects);
}

/** A cell of the JSON param: a fraction goes to MySQL as {@link fractionText}. */
function cellOf(dialect: Dialect, column: string, v: unknown): unknown {
  if (typeof v === 'number' && dialect === 'mysql' && !isInt64(v)) return fractionText(column, v);
  return v === undefined ? null : v;
}

// ============================================================================
// Batch INSERT — one JSON param, server-side expansion.
// ============================================================================

export interface JsonInsertOptions {
  tableName: string;
  columns: string[];
  records: Record<string, unknown>[];
  onConflict?: string[];
  onConflictIgnore?: boolean;
  onConflictUpdate?: 'all' | string[];
  /** The DECLARED SQL types of the columns, when the caller has the schema (MySQL). */
  columnTypes?: ColumnTypes;
  returning?: string;
}

/**
 * Build the MySQL single-JSON-param batch INSERT. `INSERT [IGNORE] INTO t (cols)
 * SELECT <typed exprs> FROM JSON_TABLE(?, '$[*]' COLUMNS(…)) jt [ON DUPLICATE KEY …]`.
 */
export function mysqlInsertJson(opts: JsonInsertOptions): MakeSQL {
  const { tableName, columns, records, onConflict, onConflictIgnore, onConflictUpdate, columnTypes, returning } = opts;
  const jtCols: string[] = [];
  const selectExprs: string[] = [];
  for (const col of columns) {
    const { colType, selectExpr } = mysqlJsonTableColumn(col, records, columnTypes?.[col]);
    jtCols.push(`${col} ${colType} PATH '$.${col}'`);
    selectExprs.push(selectExpr(`jt.${col}`));
  }
  const jsonParam = rowsToJson('mysql', records, columns);
  const source =
    `SELECT ${selectExprs.join(', ')} ` +
    `FROM JSON_TABLE(?, '$[*]' COLUMNS(${jtCols.join(', ')})) jt`;

  let sql: string;
  if (onConflict && onConflictIgnore) {
    sql = `INSERT IGNORE INTO ${tableName} (${columns.join(', ')}) ${source}`;
  } else if (onConflict && onConflictUpdate) {
    const updateCols = onConflictUpdate === 'all' ? columns : onConflictUpdate;
    const updateClauses = updateCols.map((c) => `${c} = VALUES(${c})`);
    sql = `INSERT INTO ${tableName} (${columns.join(', ')}) ${source} ON DUPLICATE KEY UPDATE ${updateClauses.join(', ')}`;
  } else {
    sql = `INSERT INTO ${tableName} (${columns.join(', ')}) ${source}`;
  }
  if (returning) sql += ` RETURNING ${returning}`;
  return { sql, params: [jsonParam] };
}

/**
 * Build the SQLite single-JSON-param batch INSERT. `INSERT [OR IGNORE] INTO t (cols)
 * SELECT json_extract(value,'$.c'), … FROM json_each(?) [ON CONFLICT … DO …]`.
 * `json_extract` returns each cell's natural type; SQLite affinity coerces on insert.
 */
export function sqliteInsertJson(opts: JsonInsertOptions): MakeSQL {
  const { tableName, columns, records, onConflict, onConflictIgnore, onConflictUpdate, returning } = opts;
  const selectExprs = columns.map((c) => `json_extract(value, '$.${c}')`);
  const jsonParam = rowsToJson('sqlite', records, columns);
  const source = `SELECT ${selectExprs.join(', ')} FROM json_each(?)`;

  let sql: string;
  if (onConflict && onConflictIgnore) {
    sql = `INSERT INTO ${tableName} (${columns.join(', ')}) ${source} WHERE true ON CONFLICT (${onConflict.join(', ')}) DO NOTHING`;
  } else if (onConflict && onConflictUpdate) {
    const updateCols = onConflictUpdate === 'all' ? columns : onConflictUpdate;
    const updateClauses = updateCols.map((c) => `${c} = excluded.${c}`);
    // SQLite grammar disambiguation (#67): in an `INSERT … SELECT … ON CONFLICT … DO UPDATE`, the
    // parser cannot tell whether `ON CONFLICT` binds to the SELECT's source or is the upsert clause
    // unless a `WHERE` terminates the SELECT — without it SQLite raises `near "DO": syntax error`.
    // A `WHERE true` is the standard, semantically-neutral terminator (SQLite docs "Parsing Ambiguity").
    // Every SELECT-sourced `ON CONFLICT` needs it; the plain INSERT does not.
    sql = `INSERT INTO ${tableName} (${columns.join(', ')}) ${source} WHERE true ON CONFLICT (${onConflict.join(', ')}) DO UPDATE SET ${updateClauses.join(', ')}`;
  } else {
    sql = `INSERT INTO ${tableName} (${columns.join(', ')}) ${source}`;
  }
  if (returning) sql += ` RETURNING ${returning}`;
  return { sql, params: [jsonParam] };
}

// ============================================================================
// Batch UPDATE — one JSON param, server-side expansion + SKIP-column preserved.
// ============================================================================

export interface JsonUpdateManyOptions {
  tableName: string;
  keyColumns: string[];
  updateColumns: string[];
  records: Record<string, unknown>[];
  /** record-index → set of SKIP column names (leave DB value unchanged for those). */
  skipMap?: Map<number, Set<string>>;
  /** The DECLARED SQL types of the key + update columns, when the caller has the schema (MySQL, #381). */
  columnTypes?: ColumnTypes;
  returning?: string;
  /** The model's default filter, ANDed after the statement's own predicate ({@link ScopeFragment}). */
  scope?: ScopeFragment;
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
export function mysqlUpdateManyJson(opts: JsonUpdateManyOptions): MakeSQL {
  const { tableName, keyColumns, updateColumns, records, skipMap = new Map(), columnTypes, returning, scope } = opts;
  const allColumns = [...keyColumns, ...updateColumns];

  const skipColumnsNeeded = new Set<string>();
  for (const s of skipMap.values()) for (const c of s) skipColumnsNeeded.add(c);

  // A key of no declared type is compared as the JSON value it is, where a text matches no number ({@link mysqlKeyRead}).
  const untyped = new Set(keyColumns.filter((c) => columnTypes?.[c] === undefined));

  // Build the JSON payload: each row's data columns + the _skip_ flags (0/1).
  const skipCols = [...skipColumnsNeeded];
  const payload = records.map((r, i) => {
    const o: Record<string, unknown> = {};
    for (const c of allColumns) o[c] = untyped.has(c) ? r[c] ?? null : cellOf('mysql', c, r[c]);
    for (const c of skipCols) o[`_skip_${c}`] = skipMap.get(i)?.has(c) ? 1 : 0;
    return o;
  });
  const jsonParam = encodeJsonParam('mysql', payload);

  const jtCols: string[] = [];
  const selectExprOf = new Map<string, (ref: string) => string>();
  for (const col of allColumns) {
    // A KEY column is COMPARED with the target row, so it takes the one key rule the membership
    // predicates use ({@link mysqlKeyRead}: the declared type, else the JSON value — never text, which
    // MySQL compares with a numeric column as DOUBLE). An update column is WRITTEN, so it is typed for
    // the write ({@link mysqlJsonTableColumn}).
    if (keyColumns.includes(col)) {
      const read = mysqlKeyRead(columnTypes?.[col]);
      jtCols.push(`${col} ${read.type} PATH '$.${col}'`);
      selectExprOf.set(col, read.text ? (ref) => `JSON_UNQUOTE(${ref})` : (ref) => ref);
      continue;
    }
    const { colType, selectExpr } = mysqlJsonTableColumn(col, records, columnTypes?.[col]);
    jtCols.push(`${col} ${colType} PATH '$.${col}'`);
    selectExprOf.set(col, selectExpr);
  }
  for (const c of skipCols) jtCols.push(`_skip_${c} BIGINT PATH '$._skip_${c}'`);

  const setClauses = updateColumns.map((col) => {
    const vExpr = selectExprOf.get(col)!(`v.${col}`);
    return skipColumnsNeeded.has(col)
      ? `u.${col} = IF(v._skip_${col}, u.${col}, ${vExpr})`
      : `u.${col} = ${vExpr}`;
  });
  const onConditions = keyColumns.map((k) => `u.${k} = ${selectExprOf.get(k)!(`v.${k}`)}`);

  // Target aliased `u`, JSON_TABLE derived rows aliased `v`; the two aliases only need to
  // differ from each other so `u.col` / `v.col` are unambiguous. (v1's MySQL builder used
  // `AS t`; `u` here just keeps the target distinct from the `v` derived table — not a
  // correctness requirement, purely disambiguation.)
  let sql =
    `UPDATE ${tableName} AS u ` +
    `JOIN JSON_TABLE(?, '$[*]' COLUMNS(${jtCols.join(', ')})) AS v ` +
    `ON ${onConditions.join(' AND ')} ` +
    `SET ${setClauses.join(', ')}`;
  // The default filter, qualified by the target alias `u`; its values bind after the ONE JSON param.
  const params: unknown[] = [jsonParam];
  const filter = takeScope(scope, params, 'u');
  if (filter !== '') sql += ` WHERE ${filter}`;
  if (returning) sql += ` RETURNING ${returning}`;
  return { sql, params };
}

/**
 * Build the SQLite batch UPDATE over `json_each(?)`, SKIP preserved. A single JSON
 * array-of-objects (keys + update values + `_skip_c` flags) carries every row.
 *
 * NOTE on params: the SAME one JSON string is bound to EACH `?` — one per update column's
 * correlated sub-SELECT plus one for the WHERE — so `params` has `updateColumns.length + 1`
 * entries, ALL equal to that single JSON value. The row COUNT never multiplies the param
 * count (the N-placeholder explosion is what this replaces); the repetition is only across
 * the (fixed) number of SET columns, and the SQL text stays static regardless of row count.
 *
 * Each update column becomes a correlated lookup into the json array by matching key(s):
 *   `c = (SELECT CASE WHEN json_extract(je.value,'$._skip_c') THEN <table>.c
 *                     ELSE json_extract(je.value,'$.c') END
 *         FROM json_each(?) je
 *         WHERE json_extract(je.value,'$.k') = <table>.k [AND …] LIMIT 1)`
 * and the WHERE clause restricts affected rows to the keys present in the json array.
 */
export function sqliteUpdateManyJson(opts: JsonUpdateManyOptions): MakeSQL {
  const { tableName, keyColumns, updateColumns, records, skipMap = new Map(), returning, scope } = opts;
  const allColumns = [...keyColumns, ...updateColumns];
  const skipColumnsNeeded = new Set<string>();
  for (const s of skipMap.values()) for (const c of s) skipColumnsNeeded.add(c);
  const skipCols = [...skipColumnsNeeded];

  const payload = records.map((r, i) => {
    const o: Record<string, unknown> = {};
    for (const c of allColumns) o[c] = r[c] === undefined ? null : r[c];
    for (const c of skipCols) o[`_skip_${c}`] = skipMap.get(i)?.has(c) ? 1 : 0;
    return o;
  });
  const jsonParam = encodeJsonParam('sqlite', payload);

  const params: unknown[] = [];
  const keyMatch = keyColumns.map((k) => `json_extract(je.value, '$.${k}') = ${tableName}.${k}`).join(' AND ');

  const setClauses = updateColumns.map((col) => {
    params.push(jsonParam);
    const valueExpr = skipColumnsNeeded.has(col)
      ? `CASE WHEN json_extract(je.value, '$._skip_${col}') THEN ${tableName}.${col} ELSE json_extract(je.value, '$.${col}') END`
      : `json_extract(je.value, '$.${col}')`;
    return (
      `${col} = (SELECT ${valueExpr} FROM json_each(?) je ` +
      `WHERE ${keyMatch} LIMIT 1)`
    );
  });

  // WHERE: restrict to the affected keys — an IN over a subquery evaluated ONCE, single or composite.
  // A correlated `EXISTS (… WHERE json_extract(je.value,'$.k') = t.k)` re-expands the batch for every
  // row of the table and makes the key columns unusable as an index lookup, which is the whole point of
  // restricting by them.
  params.push(jsonParam);
  const projected = keyColumns.map((k) => `json_extract(value, '$.${k}')`).join(', ');
  const target = keyColumns.length === 1 ? keyColumns[0] : `(${keyColumns.map((k) => `${tableName}.${k}`).join(', ')})`;
  const whereClause = `${target} IN (SELECT ${projected} FROM json_each(?))`;

  const filter = takeScope(scope, params);
  let sql = `UPDATE ${tableName} SET ${setClauses.join(', ')} WHERE ${whereClause}${filter === '' ? '' : ` AND ${filter}`}`;
  if (returning) sql += ` RETURNING ${returning}`;
  return { sql, params };
}
