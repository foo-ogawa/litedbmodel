/**
 * litedbmodel - MySQL SQL Builder
 *
 * Implements SQL building for MySQL with VALUES ROW syntax.
 */

import type {
  DriverTypeCast,
  SqlBuilder,
  InsertBuildOptions,
  SqlBuildResult,
} from './types';
import { castToJson, formatSqlCast, mysqlIgnore } from './MysqlHelper';
import { DBToken } from '../DBValues';
import { listColumnJson } from '../scp/makesql/json-array';

// ============================================
// MySQL Type Cast Implementation
// ============================================

/**
 * MySQL type cast implementation
 * Uses JSON format for arrays since MySQL doesn't have native array types.
 */
// @implements COL-2, GEN-4-1
export const mysqlTypeCast: DriverTypeCast = {
  driverName: 'mysql',

  serializeArray<T>(val: T[]): string | null {
    if (val === null || val === undefined) return null;
    return listColumnJson('mysql', val);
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
};

// ============================================
// MySQL SQL Builder
// ============================================

/**
 * MySQL SQL Builder implementation
 */
// @implements CRUD-5, CRUD-2
export const mysqlSqlBuilder: SqlBuilder = {
  driverType: 'mysql',
  typeCast: mysqlTypeCast,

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
          rowValues.push(val.compile(params, undefined, formatSqlCast));
        } else {
          params.push(val);
          rowValues.push('?');
        }
      }
      valueRows.push(`(${rowValues.join(', ')})`);
    }

    let sql = `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES ${valueRows.join(', ')}`;
    if (onConflict && onConflictIgnore) {
      // With `returning` a duplicate is told by the failure of the plain INSERT (src/scp/makesql/mysql-returning.ts)
      if (!returning) sql += mysqlIgnore(tableName, onConflict);
    } else if (onConflict && onConflictUpdate) {
      sql += ` ON DUPLICATE KEY UPDATE ${(onConflictUpdate === 'all' ? columns : onConflictUpdate).map((c) => `${c} = VALUES(${c})`).join(', ')}`;
    }
    return { sql, params };
  },

  buildReturning(): string | undefined {
    // MySQL does not support RETURNING clause
    return undefined;
  },
};

