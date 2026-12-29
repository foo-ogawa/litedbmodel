/**
 * litedbmodel - MySQL Helper Functions
 *
 * Provides type conversion utilities and MySQL-specific helpers.
 */

import { DBImmediateValue, numberText, wordText, type SqlCastFormatter } from '../DBValues';
import { arrayInteger } from '../TypeCast';

// ============================================
// Type Casting: DB -> TypeScript
// ============================================

/**
 * Cast a value to Date or null
 * MySQL returns Date objects directly for DATETIME/TIMESTAMP columns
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
 * MySQL BOOLEAN is actually TINYINT(1), stored as 0/1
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
  // Buffer (BIT type)
  if (Buffer.isBuffer(val)) {
    return val[0] !== 0;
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
 * A JSON column's value. `mysql2` decodes the JSON field type, so the value arrives as the JSON value
 * itself — object, array, string, number or boolean — and is returned as is.
 */
// @implements COL-2
export function castToJson(val: unknown): unknown {
  return val ?? null;
}

// ============================================
// Immediate Value Generators (MySQL syntax)
// ============================================

/**
 * Generate CURRENT_TIMESTAMP immediate value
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
// MySQL JSON Helpers
// ============================================

/**
 * The JSON text of `val` as a MySQL JSON value. A quoted literal's escaping depends on the server's
 * sql_mode (`\` is an escape unless NO_BACKSLASH_ESCAPES), so the text travels as a hexadecimal literal
 * of its UTF-8 bytes, which no sql_mode reads differently and no value can close.
 */
// @implements SEC-3
function jsonLiteral(val: unknown): DBImmediateValue {
  const hex = Buffer.from(JSON.stringify(val), 'utf8').toString('hex');
  return new DBImmediateValue(`CAST(CONVERT(X'${hex}' USING utf8mb4) AS JSON)`);
}

/**
 * Generate MySQL JSON array from integers
 */
// @implements SEC-3
export function jsonIntArray(val: number[]): DBImmediateValue {
  return jsonLiteral(val);
}

/**
 * Generate MySQL JSON array from strings
 */
// @implements SEC-3
export function jsonStringArray(val: string[]): DBImmediateValue {
  return jsonLiteral(val);
}

/**
 * Generate MySQL JSON object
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
  interval: 'SECOND' | 'MINUTE' | 'HOUR' | 'DAY'
): DBImmediateValue {
  return new DBImmediateValue(`DATE_ADD(NOW(), INTERVAL ${numberText(val, 'TimeAfter value')} ${wordText(interval, ['SECOND', 'MINUTE', 'HOUR', 'DAY'], 'TimeAfter interval')})`);
}

/**
 * Generate date after current date
 */
// @implements SEC-3
export function DayAfter(val: number): DBImmediateValue {
  return new DBImmediateValue(`DATE_ADD(CURDATE(), INTERVAL ${numberText(val, 'DayAfter value')} DAY)`);
}

// ============================================
// Utility Functions
// ============================================

export { makeLikeString } from '../DBValues';

// ============================================
// Type Mapping
// ============================================

/**
 * MySQL to TypeScript type mapping
 */
// @implements SEC-3
export const MYSQL_TYPE_TO_TS: Record<string, string> = {
  tinyint: 'number',
  smallint: 'number',
  mediumint: 'number',
  int: 'number',
  integer: 'number',
  bigint: 'number',
  float: 'number',
  double: 'number',
  decimal: 'number',
  numeric: 'number',
  char: 'string',
  varchar: 'string',
  text: 'string',
  tinytext: 'string',
  mediumtext: 'string',
  longtext: 'string',
  blob: 'Buffer',
  tinyblob: 'Buffer',
  mediumblob: 'Buffer',
  longblob: 'Buffer',
  binary: 'Buffer',
  varbinary: 'Buffer',
  date: 'Date',
  datetime: 'Date',
  timestamp: 'Date',
  time: 'string',
  year: 'number',
  json: 'Record<string, unknown>',
  boolean: 'boolean',
  bool: 'boolean',
  bit: 'boolean',
  enum: 'string',
  set: 'string',
};

/**
 * Convert MySQL type to TypeScript type
 */
// @implements SEC-3
export function mysqlTypeToTsType(mysqlType: string): string {
  // Handle TINYINT(1) as boolean
  if (mysqlType.toLowerCase().startsWith('tinyint(1)')) {
    return 'boolean';
  }
  const normalized = mysqlType.toLowerCase().split('(')[0].trim();
  return MYSQL_TYPE_TO_TS[normalized] || 'unknown';
}

// ============================================
// SQL Type Casting for Parameters
// ============================================

/**
 * Format a placeholder with SQL type cast for MySQL.
 * MySQL doesn't require explicit casting for UUID (stored as CHAR(36) or BINARY).
 * 
 * @param placeholder - The placeholder string (e.g., '?')
 * @param _sqlCast - The SQL type (ignored for MySQL)
 * @returns The placeholder unchanged
 */
// @implements COND-8
export const formatSqlCast: SqlCastFormatter = Object.assign((placeholder: string, _sqlCast: string) => placeholder, { spreadsIn: true });

/**
 * Check if a SQL type needs explicit casting in conditions.
 * MySQL never needs explicit casting for UUID.
 */
// @implements SEC-3
export function needsSqlCast(_sqlCast: string): boolean {
  return false;
}


/** The conflict clause of an insert-or-ignore: the row that is there stays as it is. */
// @implements CRUD-5, CRUD-5-1
export function mysqlIgnore(table: string, conflict: readonly string[]): string {
  // Beside `SELECT … FROM JSON_TABLE(…)` the bare name is that of two columns.
  return ` ON DUPLICATE KEY UPDATE ${conflict[0]} = ${table}.${conflict[0]}`;
}
