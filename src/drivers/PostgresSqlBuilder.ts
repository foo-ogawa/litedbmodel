/**
 * litedbmodel - PostgreSQL SQL Builder
 *
 * Implements SQL building for PostgreSQL with UNNEST optimizations.
 */

import type {
  DriverTypeCast,
  SqlBuilder,
  InsertBuildOptions,
  UpdateManyBuildOptions,
  FindByPkeysOptions,
  SqlBuildResult,
} from './types';
import { castToJson, pgArrayLiteral } from './PostgresHelper';
import { castsWritten, columnParam, datetimesFromJson, equalsAny, inferPgType, isDatetime, unnestParam } from './pg-array-type';
import { DBToken } from '../DBValues';
import { formatUTCDate } from '../TypeCast';

// ============================================
// PostgreSQL Type Cast Implementation
// ============================================

/**
 * PostgreSQL type cast implementation
 */
export const postgresTypeCast: DriverTypeCast = {
  driverName: 'postgres',

  serializeArray<T>(val: T[]): string {
    if (val === null || val === undefined) return null as unknown as string;
    // PostgreSQL array format: {val1,val2,val3}
    return pgArrayLiteral(val);
  },

  deserializeArray<T>(val: unknown): T[] | null {
    if (val === null || val === undefined) return null;
    // PostgreSQL driver returns native arrays
    if (Array.isArray(val)) return val as T[];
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
    const mapped = val.map(v => v === null ? 'NULL' : (v ? 't' : 'f'));
    return `{${mapped.join(',')}}`;
  },

  deserializeBooleanArray(val: unknown): (boolean | null)[] | null {
    if (val === null || val === undefined) return null;
    if (Array.isArray(val)) return val as (boolean | null)[];
    return null;
  },

  /**
   * PostgreSQL: serialize to ISO 8601 UTC string for explicit timezone handling
   * This ensures TIMESTAMP WITH TIME ZONE stores the correct UTC moment
   */
  serializeDatetime(val: Date): string {
    return val.toISOString();
  },

  /**
   * PostgreSQL: serialize to UTC date string (YYYY-MM-DD)
   * Uses UTC components to avoid timezone-related date shifts
   */
  serializeDate(val: Date): string {
    return formatUTCDate(val);
  },
};

// ============================================
// Helper Functions
// ============================================

/**
 * Get element type from PostgreSQL array type (e.g., 'int[]' -> 'int')
 */
function getArrayElementType(arrayType: string): string {
  if (!arrayType.endsWith('[]')) return arrayType;
  return arrayType.slice(0, -2);
}

/**
 * Build SQL expression to convert JSON text to target PostgreSQL type.
 * Handles NULL and empty array values gracefully.
 */
function buildJsonToTypeExpr(colRef: string, pgType: string, table: string, column: string): string {
  if (pgType === 'jsonb' || pgType === 'json') {
    return `${colRef}::${pgType}`;
  }
  if (isDatetime(pgType)) return datetimesFromJson(colRef, table, column);
  if (pgType.endsWith('[]')) {
    const elemType = getArrayElementType(pgType);
    // Use CASE to handle NULL values (jsonb_array_elements_text fails on NULL)
    // Use COALESCE to handle empty arrays (array_agg returns NULL for empty input)
    return `CASE WHEN ${colRef} IS NULL THEN NULL ELSE COALESCE((SELECT array_agg(elem::${elemType}) FROM jsonb_array_elements_text(${colRef}::jsonb) AS elem), ARRAY[]::${pgType}) END`;
  }
  return colRef;
}

/**
 * Whether a batch holds no value for a column that declares no type. There is no type to bind its NULLs with;
 * written as `NULL`, they take the column's.
 */
function givesNoValue(records: Record<string, unknown>[], column: string, sqlCast: string | undefined): boolean {
  return sqlCast === undefined && records.every((r) => r[column] === null || r[column] === undefined);
}

// ============================================
// PostgreSQL SQL Builder
// ============================================

/**
 * PostgreSQL SQL Builder implementation
 */
export const postgresSqlBuilder: SqlBuilder = {
  driverType: 'postgres',
  typeCast: postgresTypeCast,
  supportsReturning: true,

  buildInsert(options: InsertBuildOptions): SqlBuildResult {
    const {
      tableName,
      columns,
      records,
      rawRecords,
      sqlCastMap = new Map(),
      onConflict,
      onConflictIgnore,
      onConflictUpdate,
      returning,
    } = options;

    const params: unknown[] = [];

    // Use UNNEST for batch INSERT (2+ records)
    if (records.length > 1) {
      const unnestArrays: string[] = [];
      const selectExprs: string[] = [];
      let hasDBToken = false;

      for (const col of columns) {
        const sqlCast = sqlCastMap.get(col);
        const pgType = sqlCast || inferPgType((rawRecords ?? records).map(r => r[col]));

        const isArrayType = pgType.endsWith('[]') && pgType !== 'jsonb' && pgType !== 'json';
        const isJsonType = pgType === 'jsonb' || pgType === 'json';

        // Collect values for this column
        const colValues = records.map((r, idx) => {
          const serializedVal = r[col];
          if (serializedVal instanceof DBToken) {
            hasDBToken = true;
            return serializedVal;
          }

          if (isArrayType) {
            // Array types: use raw value and JSON.stringify
            const rawVal = rawRecords?.[idx]?.[col];
            if (rawVal === null || rawVal === undefined) return null;
            return JSON.stringify(rawVal);
          }

          // JSON and scalar types: use serialized value as-is, but a list no type was declared for
          return isJsonType && Array.isArray(serializedVal) ? JSON.stringify(serializedVal) : serializedVal;
        });

        if (hasDBToken) break;

        params.push(columnParam(col, colValues));

        // Array types: pass as text[] and convert via jsonb_array_elements_text
        // JSON types: pass as text[] and cast to jsonb
        // Scalar types: pass as their actual type
        if (isArrayType) {
          unnestArrays.push(`?::text[]`);
          selectExprs.push(buildJsonToTypeExpr(`v.${col}`, pgType, tableName, col));
        } else if (isJsonType) {
          unnestArrays.push(`?::text[]`);
          selectExprs.push(`v.${col}::${pgType}`);
        } else {
          unnestArrays.push(unnestParam(pgType, tableName, col));
          selectExprs.push(givesNoValue(records, col, sqlCast) ? 'NULL' : `v.${col}`);
        }
      }

      // If no DBToken, use UNNEST
      if (!hasDBToken) {
        let sql = `INSERT INTO ${tableName} (${columns.join(', ')}) ` +
              `SELECT ${selectExprs.join(', ')} ` +
              `FROM UNNEST(${unnestArrays.join(', ')}) AS v(${columns.join(', ')})`;

        // Handle ON CONFLICT
        if (onConflict) {
          sql += ` ON CONFLICT (${onConflict.join(', ')})`;
          if (onConflictIgnore) {
            sql += ' DO NOTHING';
          } else if (onConflictUpdate) {
            const updateCols = onConflictUpdate === 'all' ? columns : onConflictUpdate;
            const updateClauses = updateCols.map(c => `${c} = EXCLUDED.${c}`);
            sql += ` DO UPDATE SET ${updateClauses.join(', ')}`;
          }
        }

        if (returning) {
          sql += ` RETURNING ${returning}`;
        }

        return { sql, params };
      }

      // Fall through to VALUES clause (DBToken detected)
      params.length = 0;
    }

    // Single record or DBToken fallback: Use VALUES clause
    const valueRows: string[] = [];
    for (const record of records) {
      const rowValues: string[] = [];
      for (const col of columns) {
        const val = record[col];
        if (val instanceof DBToken) {
          rowValues.push(val.compile(params));
        } else {
          params.push(val);
          const sqlCast = sqlCastMap.get(col);
          // Skip explicit cast for timestamp/date types - pg driver handles Date objects correctly
          // Explicit cast interferes with pg's Date serialization
          if (castsWritten(sqlCast)) {
            rowValues.push(`?::${sqlCast}`);
          } else {
            rowValues.push('?');
          }
        }
      }
      valueRows.push(`(${rowValues.join(', ')})`);
    }

    let sql = `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES ${valueRows.join(', ')}`;

    if (onConflict) {
      sql += ` ON CONFLICT (${onConflict.join(', ')})`;
      if (onConflictIgnore) {
        sql += ' DO NOTHING';
      } else if (onConflictUpdate) {
        const updateCols = onConflictUpdate === 'all' ? columns : onConflictUpdate;
        const updateClauses = updateCols.map(c => `${c} = EXCLUDED.${c}`);
        sql += ` DO UPDATE SET ${updateClauses.join(', ')}`;
      }
    }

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
      rawRecords,
      sqlCastMap = new Map(),
      skipMap = new Map(),
      returning,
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

    // Build column types and values
    const unnestArrays: string[] = [];
    const colTypes = new Map<string, string>();

    for (const col of allColumns) {
      const sqlCast = sqlCastMap.get(col);
      // A key of no declared type is no list either: one would be read as the value of an array column
      if (sqlCast === undefined && keyColumns.includes(col)) columnParam(col, records.map((r) => r[col]));
      const pgType = sqlCast || inferPgType((rawRecords ?? records).map(r => r[col]));
      colTypes.set(col, pgType);

      const isArrayType = pgType.endsWith('[]') && pgType !== 'jsonb' && pgType !== 'json';
      const isJsonType = pgType === 'jsonb' || pgType === 'json';

      const colValues = records.map((r, idx) => {
        // For skipped columns, we still need a placeholder value
        if (skipMap.get(idx)?.has(col)) {
          return null;
        }
        const serializedVal = r[col];
        if (isArrayType) {
          const rawVal = rawRecords?.[idx]?.[col];
          if (rawVal === null || rawVal === undefined) return null;
          return JSON.stringify(rawVal);
        }
        if (isJsonType && serializedVal !== null && serializedVal !== undefined) {
          return typeof serializedVal === 'string' ? serializedVal : JSON.stringify(serializedVal);
        }
        return serializedVal;
      });

      params.push(columnParam(col, colValues));
      
      if (isArrayType || isJsonType) {
        unnestArrays.push(`?::text[]`);
      } else {
        unnestArrays.push(unnestParam(pgType, tableName, col));
      }
    }

    // Add skip flag columns
    const skipFlagCols: string[] = [];
    for (const col of skipColumnsNeeded) {
      skipFlagCols.push(`_skip_${col}`);
      const flagValues = records.map((_, idx) => skipMap.get(idx)?.has(col) ?? false);
      params.push(flagValues);
      unnestArrays.push(`?::boolean[]`);
    }

    // The value columns are numbered: named as the table's, they would make an unqualified name in the
    // model's filter ambiguous
    const valueOf = new Map([...allColumns, ...skipFlagCols].map((col, i) => [col, `_v${i}`]));

    // Build SET clause
    const setClauses: string[] = [];
    for (const col of updateColumns) {
      const pgType = colTypes.get(col)!;
      const isArrayType = pgType.endsWith('[]') && pgType !== 'jsonb' && pgType !== 'json';
      const isJsonType = pgType === 'jsonb' || pgType === 'json';

      let valueExpr: string;
      if (isArrayType) {
        valueExpr = buildJsonToTypeExpr(`v.${valueOf.get(col)}`, pgType, tableName, col);
      } else if (isJsonType) {
        valueExpr = `v.${valueOf.get(col)}::${pgType}`;
      } else {
        valueExpr = givesNoValue(records, col, sqlCastMap.get(col)) ? 'NULL' : `v.${valueOf.get(col)}`;
      }

      if (skipColumnsNeeded.has(col)) {
        setClauses.push(`${col} = CASE WHEN v.${valueOf.get(`_skip_${col}`)} THEN t.${col} ELSE ${valueExpr} END`);
      } else {
        setClauses.push(`${col} = ${valueExpr}`);
      }
    }

    // Build WHERE clause for key columns
    const whereConditions = keyColumns.map(col => `t.${col} = v.${valueOf.get(col)}`);

    let sql = `UPDATE ${tableName} AS t SET ${setClauses.join(', ')} ` +
          `FROM UNNEST(${unnestArrays.join(', ')}) AS v(${[...valueOf.values()].join(', ')}) ` +
          `WHERE ${whereConditions.join(' AND ')}${filter?.(params) ?? ''}`;

    if (returning) {
      sql += ` RETURNING ${returning}`;
    }

    return { sql, params };
  },

  buildFindByPkeys(options: FindByPkeysOptions): SqlBuildResult {
    const { tableName, pkeyColumns, pkeyValues, selectColumn, sqlCastMap, filter } = options;
    const params: unknown[] = [];

    if (pkeyColumns.length === 1) {
      // Single PK: WHERE id = ANY($1::type[])
      const colValues = columnParam(pkeyColumns[0], pkeyValues.map(v => v[0]));
      params.push(colValues);
      const sqlCast = sqlCastMap?.get(pkeyColumns[0]);
      const pgType = sqlCast || inferPgType(colValues);
      const sql = `SELECT ${selectColumn} FROM ${tableName} WHERE ${equalsAny(pkeyColumns[0], pgType)}${filter?.(params) ?? ''}`;
      return { sql, params };
    }

    // Composite PK: WHERE (col1, col2) IN (SELECT * FROM UNNEST(...))
    const unnestArrays: string[] = [];
    for (let i = 0; i < pkeyColumns.length; i++) {
      const colValues = columnParam(pkeyColumns[i], pkeyValues.map(v => v[i]));
      params.push(colValues);
      const sqlCast = sqlCastMap?.get(pkeyColumns[i]);
      const pgType = sqlCast || inferPgType(colValues);
      unnestArrays.push(unnestParam(pgType, tableName, pkeyColumns[i]));
    }
    const sql = `SELECT ${selectColumn} FROM ${tableName} ` +
          `WHERE (${pkeyColumns.join(', ')}) IN (SELECT * FROM UNNEST(${unnestArrays.join(', ')}))${filter?.(params) ?? ''}`;
    return { sql, params };
  },

  buildReturning(_tableName: string, columns: string[], alias?: string): string | undefined {
    // PostgreSQL: Use alias if provided (e.g., t.col for UPDATE ... AS t)
    const prefix = alias ? `${alias}.` : '';
    return columns.map(col => `${prefix}${col}`).join(', ');
  },
};
