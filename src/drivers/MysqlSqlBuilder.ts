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
  FindByPkeysOptions,
  SqlBuildResult,
} from './types';
import { castToJson } from './MysqlHelper';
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

/**
 * `JOIN (VALUES ROW(?, …), …) AS v(_v0, …) ON t.c = v._v0 AND …` — matches rows of the table aliased `t`
 * against whole key tuples (never per column). Pushes the tuple values onto `params` in order. The value columns
 * are numbered: named as the table's, they would make an unqualified name ambiguous.
 */
function keyTupleJoin(columns: string[], tuples: unknown[][], params: unknown[]): string {
  const rows = tuples.map(tuple => {
    params.push(...tuple.map((value, i) => oneValue(columns[i], value)));
    return `ROW(${tuple.map(() => '?').join(', ')})`;
  });
  const on = columns.map((col, i) => `t.${col} = v._v${i}`).join(' AND ');
  return `JOIN (VALUES ${rows.join(', ')}) AS v(${columns.map((_, i) => `_v${i}`).join(', ')}) ON ${on}`;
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
          rowValues.push(val.compile(params));
        } else {
          params.push(oneValue(col, val));
          rowValues.push('?');
        }
      }
      
      // Add skip flags
      for (const col of skipColumnsNeeded) {
        const isSkipped = skipMap.get(i)?.has(col) ?? false;
        params.push(isSkipped);
        rowValues.push('?');
      }
      
      valueRowDefs.push(`ROW(${rowValues.join(', ')})`);
    }

    // Numbered, as in keyTupleJoin
    const valueOf = new Map(allValueCols.map((col, i) => [col, `_v${i}`]));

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
    const whereConditions = keyColumns.map(col => `t.${col} = v.${valueOf.get(col)}`);

    const sql = `UPDATE ${tableName} AS t ` +
          `JOIN (VALUES ${valueRowDefs.join(', ')}) AS v(${[...valueOf.values()].join(', ')}) ` +
          `ON ${whereConditions.join(' AND ')}${filter?.(params) ?? ''} ` +
          `SET ${setClauses.join(', ')}`;

    return { sql, params };
  },

  buildSelectPkeys(options: SelectPkeysOptions): SqlBuildResult {
    const { tableName, pkeyColumns, keyColumns, keyValues, filter } = options;
    const params: unknown[] = [];

    if (keyColumns.length === 1) {
      // Single key: WHERE col IN (?)
      params.push(keyValues.map(kv => kv[0]));
      const sql = `SELECT DISTINCT ${pkeyColumns.join(', ')} FROM ${tableName} WHERE ${keyColumns[0]} IN (?)${filter?.(params) ?? ''}`;
      return { sql, params };
    }

    // Composite key: match the key TUPLES (#375). Per-column `k1 IN (…) AND k2 IN (…)` matched the
    // cross product of the values, i.e. rows the UPDATE (which joins on the tuples) never touched.
    const join = keyTupleJoin(keyColumns, keyValues, params);
    const sql = `SELECT DISTINCT ${pkeyColumns.map(col => `t.${col}`).join(', ')} FROM ${tableName} AS t ${join}${filter?.(params) ?? ''}`;
    return { sql, params };
  },

  buildFindByPkeys(options: FindByPkeysOptions): SqlBuildResult {
    const { tableName, pkeyColumns, pkeyValues, selectColumn, filter } = options;
    const params: unknown[] = [];

    if (pkeyColumns.length === 1) {
      // Single PK: WHERE id IN (?, ?, ...)
      const placeholders = pkeyValues.map(() => '?').join(', ');
      params.push(...pkeyValues.map(v => oneValue(pkeyColumns[0], v[0])));
      const sql = `SELECT ${selectColumn} FROM ${tableName} WHERE ${pkeyColumns[0]} IN (${placeholders})${filter?.(params) ?? ''}`;
      return { sql, params };
    }

    // Composite PK: JOIN (VALUES ROW(...)) AS v ON ...
    const join = keyTupleJoin(pkeyColumns, pkeyValues, params);
    const selectCol = selectColumn === '*' ? 't.*' : selectColumn;
    const sql = `SELECT ${selectCol} FROM ${tableName} AS t ${join}${filter?.(params) ?? ''}`;
    return { sql, params };
  },

  buildReturning(): string | undefined {
    // MySQL does not support RETURNING clause
    return undefined;
  },
};

