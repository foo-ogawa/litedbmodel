/**
 * litedbmodel - SQLite SQL Builder
 *
 * Implements SQL building for SQLite with CASE WHEN syntax for batch updates.
 */

import type {
  DriverTypeCast,
  SqlBuilder,
  InsertBuildOptions,
  SqlBuildResult,
} from './types';
import { castToJson, formatSqlCast } from './SqliteHelper';
import { DBToken } from '../DBValues';
import { listColumnJson } from '../scp/makesql/json-array';

// ============================================
// SQLite Type Cast Implementation
// ============================================

/**
 * SQLite type cast implementation
 * Uses JSON format for arrays since SQLite doesn't have native array types.
 */
// @implements COL-2
export const sqliteTypeCast: DriverTypeCast = {
  driverName: 'sqlite',

  serializeArray<T>(val: T[]): string | null {
    if (val === null || val === undefined) return null;
    return listColumnJson('sqlite', val);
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
   * SQLite: return Date object as-is, let better-sqlite3 driver handle conversion
   * Note: SQLite stores as TEXT - values stored/retrieved in server timezone
   */
  serializeDatetime(val: Date): Date {
    return val;
  },
};

// ============================================
// SQLite SQL Builder
// ============================================

/**
 * SQLite SQL Builder implementation
 */
// @implements CRUD-5, CRUD-2
export const sqliteSqlBuilder: SqlBuilder = {
  driverType: 'sqlite',
  typeCast: sqliteTypeCast,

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

    let sql: string;

    if (onConflict) {
      if (onConflictIgnore) {
        sql = `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES ${valueRows.join(', ')} ON CONFLICT (${onConflict.join(', ')}) DO NOTHING`;
      } else if (onConflictUpdate) {
        const updateCols = onConflictUpdate === 'all' ? columns : onConflictUpdate;
        const updateClauses = updateCols.map(c => `${c} = excluded.${c}`);
        sql = `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES ${valueRows.join(', ')} ON CONFLICT (${onConflict.join(', ')}) DO UPDATE SET ${updateClauses.join(', ')}`;
      } else {
        sql = `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES ${valueRows.join(', ')}`;
      }
    } else {
      sql = `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES ${valueRows.join(', ')}`;
    }

    if (returning) {
      sql += ` RETURNING ${returning}`;
    }

    return { sql, params };
  },

  buildReturning(tableName: string, columns: string[]): string | undefined {
    // SQLite: Use tableName.col format (no alias support in UPDATE)
    return columns.map(col => `${tableName}.${col}`).join(', ');
  },
};

