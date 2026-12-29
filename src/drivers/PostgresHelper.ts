/**
 * litedbmodel - PostgreSQL Helper Functions
 *
 * Provides type conversion utilities and PostgreSQL-specific helpers.
 */

import { arrayInteger, pgArrayElements } from '../TypeCast';
import { DBDynamicValue, DBImmediateValue, escapeSqlQuotes, numberText, wordText } from '../DBValues';

// ============================================
// Type Casting: DB -> TypeScript
// ============================================

/**
 * Cast a value to Date or null
 */
// @implements COL-2
export function castToDatetime(val: unknown): Date | null {
  if (val === null || val === undefined) {
    return null;
  }
  if (val instanceof Date) {
    return val;
  }
  if (typeof val === 'string' || typeof val === 'number') {
    const date = new Date(val);
    return isNaN(date.getTime()) ? null : date;
  }
  return null;
}

/**
 * Cast a value to boolean or null
 */
// @implements COL-2
export function castToBoolean(val: unknown): boolean | null {
  if (val === null || val === undefined) {
    return null;
  }
  if (typeof val === 'boolean') {
    return val;
  }
  if (typeof val === 'string') {
    const lower = val.toLowerCase();
    if (lower === 'true' || lower === 't' || lower === '1') {
      return true;
    }
    if (lower === 'false' || lower === 'f' || lower === '0') {
      return false;
    }
  }
  if (typeof val === 'number') {
    return val !== 0;
  }
  return null;
}

/**
 * Cast a value to integer array
 */
// @implements COL-2
export function castToIntegerArray(val: unknown): number[] {
  if (val === null || val === undefined) {
    return [];
  }
  if (Array.isArray(val)) {
    return val.map(arrayInteger);
  }
  if (typeof val === 'string') {
    return pgArrayParse(val).map(arrayInteger);
  }
  return [];
}

/**
 * Cast a value to numeric array (with nulls)
 */
// @implements COL-2
export function castToNumericArray(val: unknown): (number | null)[] {
  if (val === null || val === undefined) {
    return [];
  }
  if (Array.isArray(val)) {
    return val.map((v) => {
      if (v === null || v === undefined) return null;
      if (typeof v === 'number') return v;
      const n = parseFloat(String(v));
      return isNaN(n) ? null : n;
    });
  }
  if (typeof val === 'string') {
    return pgArrayParse(val).map((v) => {
      if (v === 'NULL' || v === '') return null;
      const n = parseFloat(v);
      return isNaN(n) ? null : n;
    });
  }
  return [];
}

/**
 * Cast a value to string array
 */
// @implements COL-2
export function castToStringArray(val: unknown): string[] {
  if (val === null || val === undefined) {
    return [];
  }
  if (Array.isArray(val)) {
    return val.map((v) => String(v));
  }
  if (typeof val === 'string') {
    return pgArrayParse(val);
  }
  return [];
}

/**
 * Cast a value to boolean array (with nulls)
 */
// @implements COL-2
export function castToBooleanArray(val: unknown): (boolean | null)[] {
  if (val === null || val === undefined) {
    return [];
  }
  if (Array.isArray(val)) {
    return val.map((v) => castToBoolean(v));
  }
  if (typeof val === 'string') {
    return pgArrayParse(val).map((v) => castToBoolean(v));
  }
  return [];
}

/**
 * A json / jsonb column's value. `pg` decodes json / jsonb by the column's type OID, so the value
 * arrives as the JSON value itself — object, array, string, number or boolean — and is returned as is.
 */
// @implements COL-2
export function castToJson(val: unknown): unknown {
  return val ?? null;
}

// ============================================
// PostgreSQL Array Parser
// ============================================

/**
 * Parse a PostgreSQL array literal string
 */
// @implements COL-2
export function pgArrayParse(literal: string): string[] {
  return pgArrayElements(literal).map((e) => e ?? 'NULL');
}

/**
 * A PostgreSQL array literal (`{…}`). Every string is quoted: unquoted, an empty string, `null`, and
 * leading or trailing white space do not read back as themselves.
 */
// @implements COL-2
export function pgArrayLiteral(values: readonly unknown[]): string {
  const elements = values.map((v) => {
    if (v === null || v === undefined) return 'NULL';
    return typeof v === 'string' ? `"${v.replace(/[\\"]/g, '\\$&')}"` : String(v);
  });
  return `{${elements.join(',')}}`;
}

// ============================================
// Immediate Value Generators
// ============================================

/**
 * Generate NOW() immediate value
 */
// @implements SEC-3
export function Now(): DBImmediateValue {
  return new DBImmediateValue('NOW()');
}

/**
 * Generate NULL immediate value
 */
// @implements SEC-3
export function Null(): DBImmediateValue {
  return new DBImmediateValue('NULL');
}

/**
 * Generate TRUE immediate value
 */
// @implements SEC-3
export function True(): DBImmediateValue {
  return new DBImmediateValue('TRUE');
}

/**
 * Generate FALSE immediate value
 */
// @implements SEC-3
export function False(): DBImmediateValue {
  return new DBImmediateValue('FALSE');
}

// ============================================
// PostgreSQL Array Literal Generators
// ============================================

/**
 * Generate PostgreSQL integer array literal
 */
// @implements SEC-3
export function pgIntArray(
  val: number[],
  type: string = 'INTEGER'
): DBImmediateValue {
  if (val.length === 0) {
    return new DBImmediateValue(`ARRAY[]::${type}[]`);
  }
  return new DBImmediateValue(`ARRAY[${val.map((v) => numberText(v, 'pgIntArray element')).join(',')}]::${type}[]`);
}

/**
 * Generate PostgreSQL string array literal
 *
 * @param val - Array of strings
 * @param escape - Escape function (should escape single quotes)
 * @param type - PostgreSQL type (default: TEXT)
 */
// @implements SEC-3
export function pgStringArray(
  val: string[],
  escape?: (s: string) => string,
  type: string = 'TEXT'
): DBImmediateValue {
  if (val.length === 0) {
    return new DBImmediateValue(`ARRAY[]::${type}[]`);
  }
  const escFn = escape || defaultEscape;
  const elements = val.map((v) => `'${escFn(v)}'`);
  return new DBImmediateValue(`ARRAY[${elements.join(',')}]::${type}[]`);
}

// ============================================
// Time Calculation Helpers
// ============================================

/**
 * Generate interval after current time
 */
// @implements SEC-3
export function TimeAfter(
  val: number,
  interval: 'second' | 'minute' | 'hour' | 'day'
): DBImmediateValue {
  return new DBImmediateValue(`NOW() + INTERVAL '${numberText(val, 'TimeAfter value')} ${wordText(interval, ['second', 'minute', 'hour', 'day'], 'TimeAfter interval')}'`);
}

/**
 * Generate interval after current time. `interval` is any unit PostgreSQL reads (`'week'`).
 */
// @implements SEC-3
export function DayAfter(val: number, interval: string = 'day'): DBDynamicValue {
  return new DBDynamicValue('NOW() + ?::interval', [`${numberText(val, 'DayAfter value')} ${interval}`]);
}

// ============================================
// Utility Functions
// ============================================

/**
 * Default escape function for SQL strings
 */
// @implements SEC-3
function defaultEscape(s: string): string {
  return escapeSqlQuotes(s);
}

export { makeLikeString } from '../DBValues';

// ============================================
// SQL Type Casting for Parameters
// ============================================

/**
 * Format a placeholder with SQL type cast for PostgreSQL.
 * PostgreSQL requires explicit casting for UUID comparisons.
 * 
 * @param placeholder - The placeholder string (e.g., '?')
 * @param sqlCast - The SQL type to cast to (e.g., 'uuid')
 * @returns The formatted placeholder (e.g., '?::uuid')
 */
// @implements COND-8
export function formatSqlCast(placeholder: string, sqlCast: string): string {
  return `${placeholder}::${sqlCast}`;
}

/**
 * Check if a SQL type needs explicit casting in conditions.
 * PostgreSQL needs casting for UUID type.
 */
// @implements SEC-3
export function needsSqlCast(sqlCast: string): boolean {
  // UUID type needs explicit casting in PostgreSQL
  return sqlCast === 'uuid';
}

