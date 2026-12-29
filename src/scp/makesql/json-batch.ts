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
import { UNCAST_SQL_TYPE, sqlTypeToBcScalar } from '../coltype';
import { encodeJsonParam, mysqlJsonRead, mysqlKeyRead, type ColumnTypes } from './json-array';
import { isInt64, mysqlNumber } from '../../drivers/MysqlHelper';
import type { Dialect } from './handler';
import type { MakeSQL } from './makesql';
import { takeScope, type ScopeFragment } from '../../drivers/types';

/** MySQL/SQLite batch dialects. */
export type JsonArrayDialect = 'mysql' | 'sqlite';

/** True if any row carries a DBToken value or bytes (can't be JSON-encoded → v1 fallback). */
export function rowsBeyondJson(rows: Record<string, unknown>[], columns: string[]): boolean {
  for (const r of rows) {
    for (const c of columns) {
      if (r[c] instanceof DBToken || r[c] instanceof Uint8Array) return true;
    }
  }
  return false;
}

/**
 * The type `JSON_TABLE` reads a column of numbers as: the first that holds every value of it as it is, or `undefined`
 * where the column has another value than a number or a boolean, or no one type holds them all. `JSON_TABLE` gives NULL for
 * a value its column does not hold (or another number, for an integer past 64 bits), where the same value bound as a `?` is
 * stored or refused.
 */
function numericType(col: string, rows: Record<string, unknown>[]): string | undefined {
  let [some, int64, integer, decimal, double] = [false, true, true, true, true];
  for (const r of rows) {
    const v = r[col];
    if (v === null || v === undefined) continue;
    some = true;
    if (typeof v === 'number') {
      const size = Math.abs(v);
      if (Number.isInteger(v) && size < 2 ** 63) continue;
      int64 = false;
      // Below 1e21 a number is written without an exponent. It has at most 17 digits: from 1e-13 up, none is beyond the 30th decimal.
      if (!Number.isInteger(v) || size >= 1e21) integer = false;
      if (!(size >= 1e-13 && size < 1e21)) decimal = false;
      if (!Number.isFinite(v)) return undefined;
    } else if (typeof v === 'bigint') {
      if (v >= -EXACT && v <= EXACT) continue;
      double = false;
      if (isInt64(v)) continue;
      int64 = false;
      const size = v < 0n ? -v : v;
      if (size >= 10n ** 65n) integer = false;
      if (size >= 10n ** 35n) decimal = false;
    } else if (typeof v !== 'boolean') return undefined;
  }
  return !some ? undefined : int64 ? 'BIGINT' : integer ? 'DECIMAL(65,0)' : decimal ? `DECIMAL(65,${rows.length === 1 ? decimals(rows[0][col] as number) : 30})` : double ? 'DOUBLE' : undefined;
}
/** How many decimals a number is written with. One alone is read with just these: a column of text keeps the zeros of more. */
function decimals(v: number): number {
  const [digits, exponent = '0'] = String(v).split('e');
  return Math.max(0, (digits.split('.')[1] ?? '').length - Number(exponent));
}
/** The integers a `DOUBLE` holds, without a gap. */
const EXACT = 2n ** 53n;

/**
 * The MySQL `JSON_TABLE` COLUMNS type + SELECT expression for a column — the ONE typing point of the
 * batch rows. Two sources, one rule:
 *
 * - the column's DECLARED SQL type, when the caller has the schema (the codegen batch write,
 *   `tx.ts` `compileWriteNode`, which compiles with NO records): as the membership predicates type it
 *   ({@link mysqlJsonRead}), but for a type whose values not every one fits, which is read as text;
 * - otherwise EVERY non-null serialized value in the group — never the first one alone (#378): a key
 *   column typed `BIGINT` from a leading `1` made MySQL silently round a later `1.5` to `2`, so the batch
 *   UPDATE's JOIN wrote a row no record named. Chosen so the extracted value coerces to the target
 *   column like v1's bound `?`:
 *   - every value a boolean or a number → the type of {@link numericType}, which holds each of them,
 *   - every value an object / array → `JSON` kept as JSON (json columns),
 *   - strings, a mix of kinds, numbers no one type holds, or an all-null column → `JSON`, then
 *     `JSON_UNQUOTE(...)` in the SELECT so arbitrary-length text (beyond CHAR's 255 cap) and JSON-null
 *     → SQL NULL work.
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
    // An uncast column is a DOUBLE as well as a BIGINT. A number written with an exponent may be beyond a DECIMAL, and goes as
    // its text; the others are the text of a DECIMAL. Either has zeros enough to be too long for a BIT, which would store the
    // text `5` as 53.
    if (declaredType === UNCAST_SQL_TYPE) {
      return {
        colType: 'JSON',
        selectExpr: (ref) => {
          const text = `JSON_UNQUOTE(${ref})`;
          return `IF(LOCATE('e', ${text}), INSERT(${text}, LOCATE('e', ${text}), 0, IF(LOCATE('.', ${text}), '00000000', '.00000000')), CAST(${text} AS DECIMAL(65,30)))`;
        },
      };
    }
    // A DECIMAL has more digits than a type of `JSON_TABLE` holds, which MySQL reads whole out of a text.
    const text = sqlTypeToBcScalar(declaredType) === 'string';
    return { colType: text ? 'JSON' : mysqlJsonRead(declaredType).type, selectExpr: text ? (ref) => `JSON_UNQUOTE(${ref})` : (ref) => ref };
  }
  const type = numericType(col, rows);
  if (type !== undefined) return { colType: type, selectExpr: (ref) => ref };
  // Object/array serialized value (e.g. a json column) — keep as JSON.
  if (rows.every((r) => typeof (r[col] ?? null) === 'object') && rows.some((r) => r[col] != null)) return { colType: 'JSON', selectExpr: (ref) => ref };
  // string, date-as-string, json-string, a mix of kinds, or all-null column → text via JSON_UNQUOTE.
  return { colType: 'JSON', selectExpr: (ref) => `JSON_UNQUOTE(${ref})` };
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
    for (const c of columns) o[c] = r[c] === undefined ? null : dialect === 'mysql' ? mysqlNumber(r[c]) : r[c];
    return o;
  });
  return encodeJsonParam(dialect, objects);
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
  /**
   * The columns' declared SQL types, where the schema is known and the records are not (the codegen batch write). Every
   * column is then read as text, but one declared an integer or a boolean: as text, MySQL stores the character codes of
   * the digits in a BIT.
   */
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
    const type = columnTypes?.[col] ?? UNCAST_SQL_TYPE;
    const whole = type !== UNCAST_SQL_TYPE && ['int', 'bool'].includes(sqlTypeToBcScalar(type));
    const { colType, selectExpr } = whole ? { colType: 'DECIMAL(65,0)', selectExpr: (ref: string) => ref } : mysqlJsonTableColumn(col, records);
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

  // Build the JSON payload: each row's data columns + the _skip_ flags (0/1).
  const skipCols = [...skipColumnsNeeded];
  const payload = records.map((r, i) => {
    const o: Record<string, unknown> = {};
    // A key of no declared type is compared as the JSON value it is; the type of the others reads the digits of a text.
    for (const c of keyColumns) o[c] = r[c] === undefined ? null : columnTypes?.[c] === undefined ? r[c] : mysqlNumber(r[c]);
    for (const c of updateColumns) o[c] = r[c] === undefined ? null : mysqlNumber(r[c]);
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
