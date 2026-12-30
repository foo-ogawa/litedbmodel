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
import { selectOfPkeys } from './types';
import { asTimes, castToJson, exactKey, exactKeys, exactList, exactTuples, formatSqlCast, isExactList } from './MysqlHelper';
import { DBToken, DBTupleIn, listAsValue } from '../DBValues';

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

/** Whether the driver sends a number as `1e-7` or `1e+21`, which MySQL takes for a DOUBLE. */
function isWrittenWithExponent(value: unknown): value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  const size = Math.abs(value);
  return size >= 1e21 || (size < 1e-6 && size > 0);
}

/**
 * Whether MySQL would drop digits of the values of one column of `VALUES ROW(...), ROW(...)`. The column has one type for
 * every row: with one DOUBLE in it, that is DOUBLE, which has not the digits of a large integer in another row.
 */
function losesDigits(values: unknown[]): boolean {
  return values.some((value) => typeof value === 'bigint' && !Number.isSafeInteger(Number(value))) && values.some(isWrittenWithExponent);
}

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

/** The text that stands for `value`, which is bound: an SQL value, such as a DECIMAL text, writes its own. */
function placeholder(value: unknown, params: unknown[]): string {
  if (value instanceof DBToken) return value.compile(params, undefined, formatSqlCast);
  params.push(value);
  return '?';
}

/**
 * `JOIN (VALUES ROW(?, …), …) AS v(_v0, …) ON t.c = v._v0 AND …` — matches rows of `table`
 * against whole key tuples (never per column). Pushes the tuple values onto `params` in order. The value columns
 * are numbered: named as the table's, they would make an unqualified name ambiguous.
 */
function keyTupleJoin(table: string, columns: string[], tuples: unknown[][], params: unknown[], types?: Map<string, string>): string {
  const keys = tuples.map(tuple => tuple.map((value, i) => oneValue(columns[i], value)));
  const numbers = columns.map((col, i) => exactKeys(keys.map(tuple => tuple[i]), types?.get(col)));
  const rows = keys.map((tuple, row) => {
    const beside = numbers.filter((of) => of !== undefined).map((of) => of[row]);
    return `ROW(${[...tuple, ...beside].map((value) => placeholder(value, params)).join(', ')})`;
  });
  const names = [...columns.map((_, i) => `_v${i}`), ...columns.map((_, i) => `_n${i}`).filter((_, i) => numbers[i] !== undefined)];
  const on = columns.map((col, i) => numbers[i] === undefined ? `${table}.${col} = v._v${i}` : exactKey(`${table}.${col}`, `v._v${i}`, `v._n${i}`)).join(' AND ');
  return `JOIN (VALUES ${rows.join(', ')}) AS v(${names.join(', ')}) ON ${on}`;
}

/** `column IN (…)` of the keys of rows. */
function keyIn(column: string, keys: unknown[], params: unknown[], type: string | undefined): string {
  return isExactList(keys, type) ? exactList(column, keys, params) : `${column} IN (${(asTimes(keys, type) as unknown[]).map((key) => placeholder(key, params)).join(', ')})`;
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
      autoIncrement,
    } = options;

    const params: unknown[] = [];
    const valueRows: string[] = [];

    for (const record of records) {
      const rowValues: string[] = [];
      for (const col of columns) {
        const val = record[col];
        if (val instanceof DBToken) {
          rowValues.push(val.compile(params, undefined, formatSqlCast));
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
      sql += ` RETURNING ${returning}${autoIncrement ? ` /*auto_increment=${autoIncrement}*/` : ''}`;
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
      filter,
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

    // The keys as exact numbers, where they are compared as such too
    const numbers = new Map(keyColumns.map((col) => [col, exactKeys(records.map((record) => record[col]), sqlCastMap?.get(col))]));
    const numbered = keyColumns.filter((col) => numbers.get(col) !== undefined);
    const asText = new Set(allColumns.filter((col) => losesDigits(records.map((record) => record[col]))));

    // Build VALUES rows with skip flags
    const valueRowDefs: string[] = [];
    const allValueCols = [...allColumns];
    for (const col of skipColumnsNeeded) {
      allValueCols.push(`_skip_${col}`);
    }

    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      const rowValues: string[] = [];
      
      // Add regular columns
      for (const col of allColumns) {
        const val = record[col];
        if (val instanceof DBToken) {
          rowValues.push(val.compile(params, undefined, formatSqlCast));
        } else {
          const value = oneValue(col, val);
          params.push(asText.has(col) && isWrittenWithExponent(value) ? String(value) : value);
          rowValues.push('?');
        }
      }
      
      // Add skip flags
      for (const col of skipColumnsNeeded) {
        const isSkipped = skipMap.get(i)?.has(col) ?? false;
        params.push(isSkipped);
        rowValues.push('?');
      }
      for (const col of numbered) rowValues.push(placeholder(numbers.get(col)![i], params));
      
      valueRowDefs.push(`ROW(${rowValues.join(', ')})`);
    }

    // Numbered, as in keyTupleJoin
    const valueOf = new Map(allValueCols.map((col, i) => [col, `_v${i}`]));
    const numberOf = new Map(numbered.map((col, i) => [col, `_n${i}`]));

    // Build SET clause with IF for skip flags
    const setClauses: string[] = [];
    for (const col of updateColumns) {
      if (skipColumnsNeeded.has(col)) {
        setClauses.push(`t.${col} = IF(v.${valueOf.get(`_skip_${col}`)}, t.${col}, v.${valueOf.get(col)})`);
      } else {
        setClauses.push(`t.${col} = v.${valueOf.get(col)}`);
      }
    }

    // Build WHERE clause for key columns
    const whereConditions = keyColumns.map(col => numberOf.has(col) ? exactKey(`t.${col}`, `v.${valueOf.get(col)}`, `v.${numberOf.get(col)}`) : `t.${col} = v.${valueOf.get(col)}`);

    const sql = `UPDATE ${tableName} AS t ` +
          `JOIN (VALUES ${valueRowDefs.join(', ')}) AS v(${[...valueOf.values(), ...numberOf.values()].join(', ')}) ` +
          `ON ${whereConditions.join(' AND ')}${filter?.(params) ?? ''} ` +
          `SET ${setClauses.join(', ')}`;

    return { sql, params };
  },

  buildSelectPkeys(options: SelectPkeysOptions): SqlBuildResult {
    const { tableName, pkeyColumns, keyColumns, keyValues, sqlCastMap, filter } = options;
    const params: unknown[] = [];

    if (keyColumns.length === 1) {
      // Single key: WHERE col IN (?)
      const list = keyIn(keyColumns[0], keyValues.map(kv => kv[0]), params, sqlCastMap?.get(keyColumns[0]));
      const sql = `SELECT DISTINCT ${pkeyColumns.join(', ')} FROM ${tableName} WHERE ${list}${filter?.(params) ?? ''}`;
      return { sql, params };
    }

    // Composite key: match the key TUPLES (#375). Per-column `k1 IN (…) AND k2 IN (…)` matched the
    // cross product of the values, i.e. rows the UPDATE (which joins on the tuples) never touched.
    const join = keyTupleJoin('t', keyColumns, keyValues, params, sqlCastMap);
    const sql = `SELECT DISTINCT ${pkeyColumns.map(col => `t.${col}`).join(', ')} FROM ${tableName} AS t ${join}${filter?.(params) ?? ''}`;
    return { sql, params };
  },

  compositePkeyAlias: 't',

  matchPkeys({ ref, pkeyColumns, pkeyValues, sqlCastMap }: PkeyMatchOptions): PkeyMatch {
    const params: unknown[] = [];
    if (pkeyColumns.length === 1) {
      // Single PK: id IN (?, ?, ...)
      const values = pkeyValues.map(v => oneValue(pkeyColumns[0], v[0]));
      const name = ref === undefined ? pkeyColumns[0] : `${ref}.${pkeyColumns[0]}`;
      return { where: keyIn(name, values, params, sqlCastMap?.get(pkeyColumns[0])), params };
    }
    // Composite PK: JOIN (VALUES ROW(...)) AS v ON ...
    if (ref) return { join: keyTupleJoin(ref, pkeyColumns, pkeyValues, params, sqlCastMap), params };
    // (col1, col2) IN ((?, ?), ...)
    const rows = new DBTupleIn(pkeyColumns, pkeyValues.map(tuple => tuple.map((value, i) => oneValue(pkeyColumns[i], value))));
    return { where: exactTuples(rows, pkeyColumns.map((col) => sqlCastMap?.get(col))).compile(params), params };
  },

  buildFindByPkeys(options) {
    return selectOfPkeys(mysqlSqlBuilder, options);
  },

  buildReturning(): string | undefined {
    // MySQL does not support RETURNING clause
    return undefined;
  },
};

