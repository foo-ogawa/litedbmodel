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
  SqlBuildResult,
} from './types';
import { takeScope, writtenSql } from './types';
import { assertOneValue } from '../one-value';
import { castToJson, formatSqlCast, pgArrayLiteral } from './PostgresHelper';
import { castsWrittenValue, inferPgType, isDatetimeArray, pgColumnFromJson, pgUnnestArray } from './pg-array-param';
import { DBToken } from '../DBValues';
import { columnList, textOf, type StatementList, type StatementShape } from './statement-shape';
import { listColumnJson } from '../scp/makesql/json-array';

// ============================================
// PostgreSQL Type Cast Implementation
// ============================================

/**
 * PostgreSQL type cast implementation
 */
// @implements COL-6, COL-2
export const postgresTypeCast: DriverTypeCast = {
  driverName: 'postgres',

  serializeArray<T>(val: T[]): string {
    if (val === null || val === undefined) return null as unknown as string;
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
};

// ============================================
// Helper Functions
// ============================================

/**
 * Get element type from PostgreSQL array type (e.g., 'int[]' -> 'int')
 */
// @implements SQL-2
function getArrayElementType(arrayType: string): string {
  if (!arrayType.endsWith('[]')) return arrayType;
  return arrayType.slice(0, -2);
}

/** The type of a list of base64 texts whose column is bytes: the values the generated code writes to one. */
// @implements GEN-12-5
export const PG_BASE64 = 'base64';

/**
 * Build SQL expression to convert JSON text to target PostgreSQL type.
 * Handles NULL and empty array values gracefully.
 */
// @implements SQL-2
function buildJsonToTypeExpr(colRef: string, pgType: string, table: string, column: string): string {
  if (pgType === 'jsonb' || pgType === 'json') {
    return `${colRef}::${pgType}`;
  }
  if (pgType === PG_BASE64) return `decode(${colRef}, 'base64')`;
  if (isDatetimeArray(pgType)) return pgColumnFromJson(colRef, table, column);
  if (pgType.endsWith('[]')) {
    const elemType = getArrayElementType(pgType);
    // Use CASE to handle NULL values (jsonb_array_elements_text fails on NULL)
    // Use COALESCE to handle empty arrays (array_agg returns NULL for empty input)
    return `CASE WHEN ${colRef} IS NULL THEN NULL ELSE COALESCE((SELECT array_agg(elem::${elemType}) FROM jsonb_array_elements_text(${colRef}::jsonb) AS elem), ARRAY[]::${pgType}) END`;
  }
  return colRef;
}

/** A byte string has no place in an array parameter (SQL-2): it is bound by itself. */
// @implements SQL-2
function isBytes(v: unknown): boolean {
  return v instanceof Uint8Array;
}

/**
 * The values of one column in the rows of a statement: beside bytes, a text or any other value is the bytes of its UTF-8. As a
 * text PostgreSQL would read it as a `bytea` is written, where `\` begins an escape, and take other bytes.
 */
// @implements SQL-2
export function besideBytes(values: readonly unknown[]): readonly unknown[] {
  if (!values.some(isBytes)) return values;
  return values.map((v) => (v === null || v === undefined || isBytes(v) || v instanceof DBToken ? v : Buffer.from(String(v))));
}

/**
 * Whether no record gives the column a value. With no declared type there is then nothing to infer one from, so
 * the statement writes `NULL`, which takes the type of the column.
 */
// @implements SQL-2
function isAllNull(records: readonly Record<string, unknown>[], column: string, sqlCast: string | undefined): boolean {
  return sqlCast === undefined && records.every((r) => r[column] === null || r[column] === undefined);
}

// ============================================
// PostgreSQL SQL Builder
// ============================================

/** The values of one column are one array: PostgreSQL would spread a list among them into the other rows. */
// @implements SEC-1, SQL-2
function assertNoList(values: readonly unknown[], column: string): void {
  for (const value of values) assertOneValue(Array.isArray(value) ? value : null, column);
}

/**
 * PostgreSQL SQL Builder implementation
 */
// @implements SQL-2, CRUD-5, CRUD-6, COND-6, MODEL-3
export const postgresSqlBuilder: SqlBuilder & { buildUpdateMany(options: UpdateManyBuildOptions): SqlBuildResult } = {
  driverType: 'postgres',
  typeCast: postgresTypeCast,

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
      made,
    } = options;

    const params: unknown[] = [];

    if (options.batch ?? records.length > 1) {
      const listed = made === undefined ? columns : columns.filter((c) => !made.has(c));
      const unnestArrays: string[] = [];
      const selectExprs: string[] = [];
      let byValue = false;

      for (const col of listed) {
        const sqlCast = sqlCastMap.get(col);
        // Find first non-null value to infer type
        let pgType = sqlCast;
        if (!pgType && rawRecords) pgType = inferPgType(rawRecords.map((r) => r[col]).filter((v) => !(v instanceof DBToken)));
        pgType = pgType || 'text';

        const isArrayType = pgType.endsWith('[]') && pgType !== 'jsonb' && pgType !== 'json';
        const isJsonType = pgType === 'jsonb' || pgType === 'json' || pgType === PG_BASE64;

        // Collect values for this column
        const colValues = records.map((r, idx) => {
          const serializedVal = r[col];
          if (serializedVal instanceof DBToken || isBytes(serializedVal)) {
            byValue = true;
            return serializedVal;
          }

          if (isArrayType) {
            // Array types: use raw value and JSON.stringify
            const rawVal = rawRecords?.[idx]?.[col];
            if (rawVal === null || rawVal === undefined) return null;
            return listColumnJson('postgres', rawVal);
          }

          // A list of a column read as JSON from its values (a column of no declared type) goes as its text, as updateMany sends it
          if (isJsonType && Array.isArray(serializedVal)) return JSON.stringify(serializedVal);
          // JSON and scalar types: use serialized value as-is
          return serializedVal;
        });

        if (byValue) break;
        if (!isArrayType && !isJsonType) assertNoList(colValues, col);

        params.push(colValues);

        // Array types: pass as text[] and convert via jsonb_array_elements_text
        // JSON types: pass as text[] and cast to jsonb
        // Scalar types: pass as their actual type
        if (isArrayType) {
          unnestArrays.push(`?::text[]`);
          selectExprs.push(buildJsonToTypeExpr(`v.${col}`, pgType, tableName, col));
        } else if (isJsonType) {
          unnestArrays.push(`?::text[]`);
          selectExprs.push(buildJsonToTypeExpr(`v.${col}`, pgType, tableName, col));
        } else {
          unnestArrays.push(pgUnnestArray(`${pgType}[]`, tableName, col));
          selectExprs.push(isAllNull(records, col, sqlCast) ? 'NULL' : `v.${col}`);
        }
      }

      // With no value of its own form, use UNNEST
      if (!byValue) {
        const returned = returning ? ` RETURNING ${returning}` : '';
        const assign = (c: string): string => `${c} = EXCLUDED.${c}`;
        const target = onConflict ? ` ON CONFLICT (${onConflict.join(', ')})` : '';
        const conflict: StatementList = onConflict && !onConflictIgnore && onConflictUpdate
          ? onConflictUpdate === 'all'
            ? { ...columnList(columns, assign, returned), lead: `${target} DO UPDATE SET ` }
            : { lead: `${target} DO UPDATE SET `, join: ', ', items: onConflictUpdate.map((c) => ({ sql: assign(c) })), tail: returned }
          : { lead: '', join: '', items: [], tail: target + (onConflict && onConflictIgnore ? ' DO NOTHING' : '') + returned };
        const shape: StatementShape = {
          head: `INSERT INTO ${tableName} (`,
          lists: [
            columnList(columns, (c) => c, ') SELECT '),
            { lead: '', join: ', ', items: columns.map((column) => made?.get(column) ?? { sql: selectExprs[listed.indexOf(column)], column }), tail: ' FROM UNNEST(' },
            { lead: '', join: ', ', items: listed.map((column, i) => ({ sql: unnestArrays[i], params: [params[i]], column })), tail: ') AS v(' },
            columnList(listed, (c) => c, ')'),
            conflict,
          ],
        };
        return { ...textOf(shape), shape };
      }

      // Fall through to VALUES clause
      params.length = 0;
    }

    // Single record, or SQL values or byte strings: Use VALUES clause
    const valueRows: string[] = [];
    const values = records.length > 1 ? new Map(columns.map((col) => [col, besideBytes(records.map((r) => r[col]))])) : undefined;
    for (const [row, record] of records.entries()) {
      const rowValues: string[] = [];
      for (const col of columns) {
        const val = values === undefined ? record[col] : values.get(col)![row];
        if (val instanceof DBToken) {
          rowValues.push(val.compile(params, undefined, formatSqlCast));
        } else {
          params.push(val);
          const sqlCast = sqlCastMap.get(col);
          // Skip explicit cast for timestamp/date types - pg driver handles Date objects correctly
          // Explicit cast interferes with pg's Date serialization
          if (castsWrittenValue(sqlCast)) {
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
      scope,
    } = options;

    const params: unknown[] = [];
    const written = writtenSql(records, updateColumns, keyColumns, 't', formatSqlCast);
    const allColumns = [...keyColumns, ...updateColumns.filter((c) => written.get(c)?.all !== true)];
    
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
      const bytes = records.some((r) => isBytes(r[col]));
      let pgType = bytes ? 'bytea' : sqlCast;
      if (!pgType && rawRecords) pgType = inferPgType(rawRecords.map((r) => r[col]).filter((v) => !(v instanceof DBToken)));
      pgType = pgType || 'text';
      colTypes.set(col, pgType);

      const isArrayType = pgType.endsWith('[]') && pgType !== 'jsonb' && pgType !== 'json';
      const isJsonType = pgType === 'jsonb' || pgType === 'json' || pgType === PG_BASE64;

      const colValues = records.map((r, idx) => {
        // For skipped columns, we still need a placeholder value
        if (skipMap.get(idx)?.has(col)) {
          return null;
        }
        const serializedVal = r[col];
        if (serializedVal instanceof DBToken) {
          // A value written may be SQL ({@link writtenSql}); a key that finds its row may not.
          if (keyColumns.includes(col)) throw new Error(`updateMany: the key '${col}' of a row is a value, not SQL`);
          return null;
        }
        if (isArrayType) {
          const rawVal = rawRecords?.[idx]?.[col];
          if (rawVal === null || rawVal === undefined) return null;
          return listColumnJson('postgres', rawVal);
        }
        if (isJsonType && serializedVal !== null && serializedVal !== undefined) {
          return typeof serializedVal === 'string' ? serializedVal : JSON.stringify(serializedVal);
        }
        return serializedVal;
      });

      if (!isArrayType && !isJsonType) assertNoList(colValues, col);
      if (bytes) {
        params.push(...besideBytes(colValues));
        unnestArrays.push(`ARRAY[${colValues.map(() => '?').join(', ')}]::bytea[]`);
        continue;
      }
      params.push(colValues);

      if (isArrayType || isJsonType) {
        unnestArrays.push(`?::text[]`);
      } else {
        unnestArrays.push(pgUnnestArray(`${pgType}[]`, tableName, col));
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

    // A value of the batch as the type of its column, in the SET clause and against a key alike
    const typed = (col: string): string => buildJsonToTypeExpr(`v.${col}`, colTypes.get(col)!, tableName, col);

    // Build SET clause
    const setClauses: string[] = [];
    const setParams: unknown[] = [];
    for (const col of updateColumns) {
      const own = written.get(col);
      const valueExpr = own?.all || isAllNull(records, col, sqlCastMap.get(col)) ? 'NULL' : typed(col);
      const left = (own: string, given: string): string => `CASE WHEN v._skip_${col} THEN ${own} ELSE ${given} END`;
      // The column may be `json` or `jsonb`, and a CASE takes values of one type: the text of each, which keeps the document left as it is
      const asText = skipColumnsNeeded.has(col) && (colTypes.get(col) === 'json' || colTypes.get(col) === 'jsonb');
      const value = asText ? left(`t.${col}::text`, `${valueExpr}::text`) : skipColumnsNeeded.has(col) ? left(`t.${col}`, valueExpr) : valueExpr;
      const set = own?.set(value, asText ? (sql) => `(${sql})::text` : undefined) ?? { sql: value, params: [] };
      setClauses.push(`${col} = ${asText ? `(${set.sql})::json` : set.sql}`);
      setParams.push(...set.params);
    }

    // Build WHERE clause for key columns, then the default filter (qualified by the target alias `t`)
    const whereConditions = keyColumns.map(col => `t.${col} = ${typed(col)}`);
    const filter = takeScope(scope, params, 't');
    if (filter !== '') whereConditions.push(filter);

    const allUnnestCols = [...allColumns, ...skipFlagCols];
    let sql = `UPDATE ${tableName} AS t SET ${setClauses.join(', ')} ` +
          `FROM UNNEST(${unnestArrays.join(', ')}) AS v(${allUnnestCols.join(', ')}) ` +
          `WHERE ${whereConditions.join(' AND ')}`;

    if (returning) {
      sql += ` RETURNING ${returning}`;
    }

    return { sql, params: [...setParams, ...params] };
  },

  buildReturning(_tableName: string, columns: string[], alias?: string): string | undefined {
    // PostgreSQL: Use alias if provided (e.g., t.col for UPDATE ... AS t)
    const prefix = alias ? `${alias}.` : '';
    return columns.map(col => `${prefix}${col}`).join(', ');
  },

};

