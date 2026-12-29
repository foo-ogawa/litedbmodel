/**
 * litedbmodel - MySQL SQL Builder
 *
 * Implements SQL building for MySQL with VALUES ROW syntax.
 */

import type {
  DriverTypeCast,
  SqlBuilder,
  InsertBuildOptions,
  UpdateManyBuildOptions,
  SelectPkeysOptions,
  PkeyMatchOptions,
  PkeyMatch,
  SqlBuildResult,
} from './types';
import { selectByPkeys, takeScope } from './types';
import { castToJson, exactPlaceholder, heldKey, isNumberText, listPlaceholder, matchesBoth, mysqlNumber, pushKey, timePlaceholder } from './MysqlHelper';
import { DBToken, listAsValue } from '../DBValues';

// ============================================
// MySQL Type Cast Implementation
// ============================================

/**
 * MySQL type cast implementation
 * Uses JSON format for arrays since MySQL doesn't have native array types.
 */
export const mysqlTypeCast: DriverTypeCast = {
  driverName: 'mysql',

  serializeArray<T>(val: T[]): string | null {
    if (val === null || val === undefined) return null;
    return JSON.stringify(val);
  },

  deserializeArray<T>(val: unknown): T[] | null {
    if (val === null || val === undefined) return null;
    if (Array.isArray(val)) return val as T[];
    if (typeof val === 'string') {
      try {
        const parsed = JSON.parse(val);
        return Array.isArray(parsed) ? parsed as T[] : null;
      } catch {
        return null;
      }
    }
    return null;
  },

  serializeJson(val: unknown): string | null {
    if (val === null || val === undefined) return null;
    return JSON.stringify(val);
  },

  deserializeJson<T>(val: unknown): T | null {
    return castToJson(val) as T | null;
  },

  serializeBooleanArray(val: (boolean | null)[]): string | null {
    if (val === null || val === undefined) return null;
    return JSON.stringify(val);
  },

  deserializeBooleanArray(val: unknown): (boolean | null)[] | null {
    if (val === null || val === undefined) return null;
    if (Array.isArray(val)) return val as (boolean | null)[];
    if (typeof val === 'string') {
      try {
        const parsed = JSON.parse(val);
        return Array.isArray(parsed) ? parsed as (boolean | null)[] : null;
      } catch {
        return null;
      }
    }
    return null;
  },

  /**
   * MySQL: return Date object as-is, let mysql2 driver handle conversion
   * Note: MySQL DATETIME has no timezone - values stored/retrieved in server timezone
   */
  serializeDatetime(val: Date): Date {
    return val;
  },

  /**
   * MySQL: return Date object as-is, let mysql2 driver handle conversion
   */
  serializeDate(val: Date): Date {
    return val;
  },
};

// ============================================
// MySQL SQL Builder
// ============================================

/**
 * MySQL SQL Builder implementation
 */
/**
 * `value`, which one placeholder of a statement for several rows stands for. mysql2 writes a list there as its elements:
 * more values than the row has columns, or the keys of more rows than one.
 */
function oneValue(column: string, value: unknown): unknown {
  if (Array.isArray(value)) throw listAsValue(column);
  return value;
}

/** The name, beside the key columns of a table of VALUES, of the number the text of key `i` is. */
const numberName = (i: number): string => `_ldbm_n${i}`;

/** The key `i`, called `col`, of the table `ref` matched with the VALUES table `v`. */
function keyMatch(ref: string, col: string, i: number, numbered: boolean): string {
  return numbered ? matchesBoth(`${ref}.${col}`, `v.${col}`, `v.${numberName(i)}`) : `${ref}.${col} = v.${col}`;
}

/**
 * `JOIN (VALUES ROW(?, …), …) AS v(cols) ON t.c = v.c AND …` — matches rows of the table called `ref`
 * against whole key tuples (never per column). Pushes the tuple values onto `params` in order.
 */
function keyTupleJoin(columns: string[], tuples: unknown[][], params: unknown[], sqlCastMap?: Map<string, string>, ref = 't'): string {
  const numbered = columns.map((col, i) => tuples.some(tuple => isNumberText(tuple[i], sqlCastMap?.get(col))));
  const rows = tuples.map(tuple => `ROW(${tuple.flatMap((value, i) => pushKey(oneValue(columns[i], value), sqlCastMap?.get(columns[i]), numbered[i], params)).join(', ')})`);
  const names = columns.flatMap((col, i) => (numbered[i] ? [col, numberName(i)] : [col]));
  const on = columns.map((col, i) => keyMatch(ref, col, i, numbered[i])).join(' AND ');
  return `JOIN (VALUES ${rows.join(', ')}) AS v(${names.join(', ')}) ON ${on}`;
}

export const mysqlSqlBuilder: SqlBuilder = {
  driverType: 'mysql',
  typeCast: mysqlTypeCast,
  supportsReturning: false,

  buildInsert(options: InsertBuildOptions): SqlBuildResult {
    const {
      tableName,
      columns,
      records,
      onConflict,
      onConflictIgnore,
      onConflictUpdate,
      returning,
    } = options;

    const params: unknown[] = [];
    const valueRows: string[] = [];

    for (const record of records) {
      const rowValues: string[] = [];
      for (const col of columns) {
        const val = record[col];
        if (val instanceof DBToken) {
          rowValues.push(val.compile(params));
        } else {
          params.push(records.length > 1 ? oneValue(col, val) : val);
          rowValues.push('?');
        }
      }
      valueRows.push(`(${rowValues.join(', ')})`);
    }

    let sql: string;

    if (onConflict) {
      if (onConflictIgnore) {
        sql = `INSERT IGNORE INTO ${tableName} (${columns.join(', ')}) VALUES ${valueRows.join(', ')}`;
      } else if (onConflictUpdate) {
        const updateCols = onConflictUpdate === 'all' ? columns : onConflictUpdate;
        const updateClauses = updateCols.map(c => `${c} = VALUES(${c})`);
        sql = `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES ${valueRows.join(', ')} ON DUPLICATE KEY UPDATE ${updateClauses.join(', ')}`;
      } else {
        sql = `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES ${valueRows.join(', ')}`;
      }
    } else {
      sql = `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES ${valueRows.join(', ')}`;
    }

    // MySQL doesn't support RETURNING natively, but the driver simulates it
    if (returning) {
      sql += ` RETURNING ${returning}`;
    }

    return { sql, params };
  },

  buildUpdateMany(options: UpdateManyBuildOptions): SqlBuildResult {
    const {
      tableName,
      keyColumns,
      updateColumns,
      records,
      sqlCastMap,
      skipMap = new Map(),
      scope,
    } = options;

    const params: unknown[] = [];
    const allColumns = [...keyColumns, ...updateColumns];
    
    // Collect skip flags needed
    const skipColumnsNeeded = new Set<string>();
    for (const skipSet of skipMap.values()) {
      for (const col of skipSet) {
        skipColumnsNeeded.add(col);
      }
    }

    // MySQL gives a column of the rows one type: `DOUBLE` where one of its numbers has an exponent, which an integer past
    // 2^53 beside it does not survive. There the numbers go as their digits.
    const some = (col: string, is: (v: unknown) => boolean): boolean => records.some((r) => is(r[col]));
    const large = (v: unknown): boolean => typeof v === 'bigint' && !Number.isSafeInteger(Number(v));
    const exponent = (v: unknown): boolean => typeof v === 'number' && v !== 0 && (Math.abs(v) >= 1e21 || Math.abs(v) < 1e-6);
    const wide = new Set(allColumns.filter((col) => some(col, large) && some(col, exponent)));

    // Build VALUES rows with skip flags
    const valueRowDefs: string[] = [];
    // A key column with the text of a number among its values has the numbers beside it ({@link matchesBoth}).
    const numbered = keyColumns.map((col) => some(col, (v) => isNumberText(v, sqlCastMap?.get(col))));
    const allValueCols = allColumns.flatMap((col, i) => (numbered[i] ? [col, numberName(i)] : [col]));
    for (const col of skipColumnsNeeded) {
      allValueCols.push(`_skip_${col}`);
    }

    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      const rowValues: string[] = [];
      
      // Add regular columns
      // The keys are the first of the columns.
      allColumns.forEach((col, c) => {
        const val = record[col];
        if (val instanceof DBToken) {
          rowValues.push(val.compile(params));
          if (numbered[c]) rowValues.push(val.compile(params));
          return;
        }
        const value = oneValue(col, val);
        const written = wide.has(col) ? mysqlNumber(value) : value;
        if (c < keyColumns.length) {
          rowValues.push(...pushKey(value, sqlCastMap?.get(col), numbered[c], params, written));
          return;
        }
        params.push(written);
        rowValues.push('?');
      });
      
      // Add skip flags
      for (const col of skipColumnsNeeded) {
        const isSkipped = skipMap.get(i)?.has(col) ?? false;
        params.push(isSkipped);
        rowValues.push('?');
      }
      
      valueRowDefs.push(`ROW(${rowValues.join(', ')})`);
    }

    // Build SET clause with IF for skip flags
    const setClauses: string[] = [];
    for (const col of updateColumns) {
      if (skipColumnsNeeded.has(col)) {
        setClauses.push(`t.${col} = IF(v._skip_${col}, t.${col}, v.${col})`);
      } else {
        setClauses.push(`t.${col} = v.${col}`);
      }
    }

    // Build WHERE clause for key columns
    const whereConditions = keyColumns.map((col, i) => keyMatch('t', col, i, numbered[i]));

    const sql = `UPDATE ${tableName} AS t ` +
          `JOIN (VALUES ${valueRowDefs.join(', ')}) AS v(${allValueCols.join(', ')}) ` +
          `ON ${whereConditions.join(' AND ')} ` +
          `SET ${setClauses.join(', ')}`;
    // The default filter, qualified by the target alias `t` (its values bind after every VALUES row).
    const filter = takeScope(scope, params, 't');
    const scoped = `${sql}${filter === '' ? '' : ` WHERE ${filter}`}`;

    return { sql: scoped, params };
  },

  buildSelectPkeys(options: SelectPkeysOptions): SqlBuildResult {
    const { tableName, pkeyColumns, keyColumns, keyValues, scope } = options;
    const params: unknown[] = [];

    if (keyColumns.length === 1) {
      // Single key: WHERE col IN (?). A list MySQL would compare as DOUBLE is written value by value.
      const values = keyValues.map(kv => oneValue(keyColumns[0], kv[0]));
      const typed = values.map(value => listPlaceholder(value, options.sqlCastMap?.get(keyColumns[0])));
      const expanded = values.length > 1 && typed.some(placeholder => placeholder !== '?');
      if (expanded) params.push(...values);
      else params.push(values);
      const list = expanded ? typed.join(', ') : '?';
      const filter = takeScope(scope, params);
      const sql = `SELECT DISTINCT ${pkeyColumns.join(', ')} FROM ${tableName} WHERE ${keyColumns[0]} IN (${list})${filter === '' ? '' : ` AND ${filter}`}`;
      return { sql, params };
    }

    // Composite key: match the key TUPLES (#375). Per-column `k1 IN (…) AND k2 IN (…)` matched the
    // cross product of the values, i.e. rows the UPDATE (which joins on the tuples) never touched.
    const join = keyTupleJoin(keyColumns, keyValues, params, options.sqlCastMap);
    const filter = takeScope(scope, params, 't');
    const sql = `SELECT DISTINCT ${pkeyColumns.map(col => `t.${col}`).join(', ')} FROM ${tableName} AS t ${join}${filter === '' ? '' : ` WHERE ${filter}`}`;
    return { sql, params };
  },

  joinsCompositePkeys: true,

  buildPkeyMatch({ ref, pkeyColumns, pkeyValues, sqlCastMap }: PkeyMatchOptions): PkeyMatch {
    const params: unknown[] = [];
    if (pkeyColumns.length > 1) {
      if (ref !== undefined) return { join: keyTupleJoin(pkeyColumns, pkeyValues, params, sqlCastMap, ref), params, ref };
      // (col1, col2) IN ((?, ?), ...)
      const casts = pkeyColumns.map((col) => sqlCastMap?.get(col));
      const timed = (bound: unknown, i: number): string => (pkeyValues.length > 1 ? timePlaceholder(bound, casts[i]) : '?');
      const tuples = (item: (value: unknown, i: number) => unknown, placeholder: (bound: unknown, i: number) => string = timed): string =>
        pkeyValues.map((key) => `(${key.map((value, i) => {
          const bound = item(oneValue(pkeyColumns[i], value), i);
          params.push(bound);
          return placeholder(bound, i);
        }).join(', ')})`).join(', ');
      // A text that is no number stays one, beside the numbers of the other keys.
      const number = (value: unknown, i: number): unknown => (typeof value === 'string' && !isNumberText(value, casts[i]) ? value : heldKey(value, casts[i]));
      const exact = (bound: unknown, i: number): string => {
        const placeholder = exactPlaceholder(bound, casts[i]);
        return placeholder === '?' ? timed(bound, i) : placeholder;
      };
      const columns = pkeyColumns.join(', ');
      if (!pkeyValues.some((key) => key.some((value, i) => isNumberText(value, casts[i])))) {
        return { where: `(${columns}) IN (${tuples(number, exact)})`, params };
      }
      // Both ways: the tuples as the version before compares them, and as texts or as numbers.
      const first = tuples((value) => value);
      const texts = tuples((value) => (typeof value === 'number' || typeof value === 'bigint' ? String(value) : value));
      const read = pkeyColumns.map((col) => `CONCAT(${col})`).join(', ');
      // MySQL reads no number of a one-row list of several columns as a date, so one row is compared column by column.
      const numbers = pkeyValues.length === 1
        ? pkeyColumns.map((col, i) => {
          const bound = number(oneValue(col, pkeyValues[0][i]), i);
          params.push(bound);
          return `${col} = ${exact(bound, i)}`;
        }).join(' AND ')
        : `(${columns}) IN (${tuples(number, exact)})`;
      return { where: `((${columns}) IN (${first}) AND ((${read}) IN (${texts}) OR (${numbers})))`, params };
    }

    // Single PK: id IN (?, ?, ...)
    params.push(...pkeyValues.map(v => oneValue(pkeyColumns[0], v[0])));
    const sqlCast = pkeyValues.length > 1 ? sqlCastMap?.get(pkeyColumns[0]) : undefined;
    return { where: `${ref === undefined ? '' : `${ref}.`}${pkeyColumns[0]} IN (${pkeyValues.map(v => listPlaceholder(v[0], sqlCast)).join(', ')})`, params, ref };
  },

  buildFindByPkeys: (options) => selectByPkeys(mysqlSqlBuilder, options),

  buildReturning(): string | undefined {
    // MySQL does not support RETURNING clause
    return undefined;
  },
};

