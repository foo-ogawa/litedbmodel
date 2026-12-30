/**
 * litedbmodel - SQLite Helper Functions
 *
 * Provides type conversion utilities and SQLite-specific helpers.
 */

import { arrayInteger } from '../TypeCast';
import { DBImmediateValue, escapeSqlQuotes, numberText, wordText, type SqlCastFormatter } from '../DBValues';

// ============================================
// Type Casting: DB -> TypeScript
// ============================================

/**
 * Cast a value to Date or null
 * SQLite stores dates as ISO strings or Unix timestamps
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
 * SQLite stores booleans as 0/1
 */
// @implements COL-2
export function castToBoolean(val: unknown): boolean | null {
  if (val === null || val === undefined) {
    return null;
  }
  if (typeof val === 'boolean') {
    return val;
  }
  if (typeof val === 'number') {
    return val !== 0;
  }
  if (typeof val === 'string') {
    const lower = val.toLowerCase();
    if (lower === 'true' || lower === '1') {
      return true;
    }
    if (lower === 'false' || lower === '0') {
      return false;
    }
  }
  return null;
}

/**
 * Cast a JSON string to array of integers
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
    // Only the parse may fail here: an element that is no number this list holds fails the read.
    let parsed: unknown;
    try {
      parsed = JSON.parse(val);
    } catch {
      return []; // Not valid JSON
    }
    if (Array.isArray(parsed)) {
      return parsed.map(arrayInteger);
    }
  }
  return [];
}

/**
 * Cast a JSON string to array of strings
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
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) {
        return parsed.map((v) => String(v));
      }
    } catch {
      // Not valid JSON
    }
  }
  return [];
}

/**
 * A JSON column's value. SQLite has no JSON type: the value arrives as its stored JSON text and is
 * decoded here, once. A column declared `JSON` has NUMERIC affinity, so a JSON number is stored and
 * read back as a number.
 */
// @implements COL-2
export function castToJson(val: unknown): unknown {
  if (val === null || val === undefined) {
    return null;
  }
  if (typeof val === 'object' || typeof val === 'number') {
    return val;
  }
  if (typeof val === 'string') {
    try {
      return JSON.parse(val);
    } catch {
      return null;
    }
  }
  return null;
}

// ============================================
// Immediate Value Generators (SQLite syntax)
// ============================================

/**
 * Generate CURRENT_TIMESTAMP immediate value
 */
// @implements SEC-3
export function Now(): DBImmediateValue {
  return new DBImmediateValue("datetime('now')");
}

/**
 * Generate NULL immediate value
 */
// @implements SEC-3
export function Null(): DBImmediateValue {
  return new DBImmediateValue('NULL');
}

/**
 * Generate TRUE immediate value (1 in SQLite)
 */
// @implements SEC-3
export function True(): DBImmediateValue {
  return new DBImmediateValue('1');
}

/**
 * Generate FALSE immediate value (0 in SQLite)
 */
// @implements SEC-3
export function False(): DBImmediateValue {
  return new DBImmediateValue('0');
}

// ============================================
// SQLite Array/JSON Helpers
// ============================================

/** The JSON text of `val` as a SQLite string literal (every `'` doubled, so a value cannot close it). */
// @implements SEC-3
function jsonLiteral(val: unknown): DBImmediateValue {
  return new DBImmediateValue(`'${escapeSqlQuotes(JSON.stringify(val))}'`);
}

/**
 * Generate SQLite JSON array from integers
 */
// @implements SEC-3
export function jsonIntArray(val: number[]): DBImmediateValue {
  return jsonLiteral(val);
}

/**
 * Generate SQLite JSON array from strings
 */
// @implements SEC-3
export function jsonStringArray(val: string[]): DBImmediateValue {
  return jsonLiteral(val);
}

/**
 * Generate SQLite JSON object
 */
// @implements SEC-3
export function jsonObject(val: Record<string, unknown>): DBImmediateValue {
  return jsonLiteral(val);
}

// ============================================
// Time Calculation Helpers
// ============================================

/**
 * Generate datetime after current time
 */
// @implements SEC-3
export function TimeAfter(
  val: number,
  interval: 'seconds' | 'minutes' | 'hours' | 'days'
): DBImmediateValue {
  return new DBImmediateValue(`datetime('now', '+${numberText(val, 'TimeAfter value')} ${wordText(interval, ['seconds', 'minutes', 'hours', 'days'], 'TimeAfter interval')}')`);
}

/**
 * Generate date after current date
 */
// @implements SEC-3
export function DayAfter(val: number): DBImmediateValue {
  return new DBImmediateValue(`date('now', '+${numberText(val, 'DayAfter value')} days')`);
}

// ============================================
// Utility Functions
// ============================================

export { makeLikeString } from '../DBValues';

// ============================================
// Type Mapping
// ============================================

/**
 * SQLite to TypeScript type mapping
 */
// @implements SEC-3
export const SQLITE_TYPE_TO_TS: Record<string, string> = {
  integer: 'number',
  int: 'number',
  real: 'number',
  float: 'number',
  double: 'number',
  text: 'string',
  varchar: 'string',
  char: 'string',
  blob: 'Buffer',
  boolean: 'boolean',
  datetime: 'Date',
  date: 'Date',
  timestamp: 'Date',
  json: 'Record<string, unknown>',
};

/**
 * Convert SQLite type to TypeScript type
 */
// @implements SEC-3
export function sqliteTypeToTsType(sqliteType: string): string {
  const normalized = sqliteType.toLowerCase().split('(')[0].trim();
  return SQLITE_TYPE_TO_TS[normalized] || 'unknown';
}

// ============================================
// SQL Type Casting for Parameters
// ============================================

/**
 * Format a placeholder with SQL type cast for SQLite.
 * SQLite doesn't support type casting in the PostgreSQL sense.
 * UUID is stored as TEXT and doesn't need casting.
 * 
 * @param placeholder - The placeholder string (e.g., '?')
 * @param _sqlCast - The SQL type (ignored for SQLite)
 * @returns The placeholder unchanged
 */
// @implements COND-8
export const formatSqlCast: SqlCastFormatter = Object.assign((placeholder: string, _sqlCast: string) => placeholder, { now: 'CURRENT_TIMESTAMP' });

/**
 * Check if a SQL type needs explicit casting in conditions.
 * SQLite never needs explicit casting.
 */
// @implements SEC-3
export function needsSqlCast(_sqlCast: string): boolean {
  return false;
}

