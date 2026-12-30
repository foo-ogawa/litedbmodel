/**
 * litedbmodel - Type Cast Interface
 *
 * Provides database-agnostic type conversion utilities.
 * The actual implementation is selected based on the configured driver.
 */

// ============================================
// Type Cast Interface
// ============================================

/**
 * Interface for type casting functions.
 * Different database drivers may have different implementations.
 * @internal
 */
// @implements COL-2
export interface TypeCastFunctions {
  castToDatetime(val: unknown): Date | null;
  castToBoolean(val: unknown): boolean | null;
  castToIntegerArray(val: unknown): number[];
  castToNumericArray(val: unknown): (number | null)[];
  castToStringArray(val: unknown): string[];
  castToBooleanArray(val: unknown): (boolean | null)[];
  castToJson(val: unknown): unknown;
}

// ============================================
// Default Implementation (Database Agnostic)
// ============================================
/**
 * An element of an integer list, as `intArray()` gives it: a number. One beyond the safe integers fails: no number is it.
 */
// @implements COL-2
export function arrayInteger(v: unknown): number {
  if (typeof v === 'number' && Number.isSafeInteger(v)) return v;
  // A number is not read through its text: 1e21 would be read as 1.
  const n = typeof v === 'number' ? Math.trunc(v) : parseInt(String(v), 10);
  if (Number.isNaN(n)) return 0;
  if (!Number.isSafeInteger(n)) throw new Error(`intArray: ${String(v)} is beyond the safe integers, so no number holds it`);
  return n;
}


/**
 * Default type cast implementation that works for most databases.
 * This is used when no specific driver is configured.
 */
// @implements COL-2
export const defaultTypeCast: TypeCastFunctions = {
  castToDatetime(val: unknown): Date | null {
    if (val === null || val === undefined) return null;
    if (val instanceof Date) return val;
    if (typeof val === 'string' || typeof val === 'number') {
      const date = new Date(val);
      return isNaN(date.getTime()) ? null : date;
    }
    return null;
  },

  castToBoolean(val: unknown): boolean | null {
    if (val === null || val === undefined) return null;
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') return val !== 0;
    if (typeof val === 'string') {
      const lower = val.toLowerCase();
      if (lower === 'true' || lower === 't' || lower === '1') return true;
      if (lower === 'false' || lower === 'f' || lower === '0') return false;
    }
    return null;
  },

  castToIntegerArray(val: unknown): number[] {
    if (val === null || val === undefined) return [];
    if (Array.isArray(val)) {
      return val.map(arrayInteger);
    }
    if (typeof val === 'string') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(val);
      } catch {
        // Try PostgreSQL array format
        return parsePostgresArray(val).map(arrayInteger);
      }
      if (Array.isArray(parsed)) {
        return parsed.map(arrayInteger);
      }
    }
    return [];
  },

  castToNumericArray(val: unknown): (number | null)[] {
    if (val === null || val === undefined) return [];
    if (Array.isArray(val)) {
      return val.map((v) => {
        if (v === null || v === undefined) return null;
        const n = parseFloat(String(v));
        return isNaN(n) ? null : n;
      });
    }
    if (typeof val === 'string') {
      try {
        const parsed = JSON.parse(val);
        if (Array.isArray(parsed)) {
          return parsed.map((v) => {
            if (v === null) return null;
            const n = parseFloat(String(v));
            return isNaN(n) ? null : n;
          });
        }
      } catch {
        return parsePostgresArray(val).map((v) => {
          if (v === 'NULL' || v === '') return null;
          const n = parseFloat(v);
          return isNaN(n) ? null : n;
        });
      }
    }
    return [];
  },

  castToStringArray(val: unknown): string[] {
    if (val === null || val === undefined) return [];
    if (Array.isArray(val)) return val.map((v) => String(v));
    if (typeof val === 'string') {
      try {
        const parsed = JSON.parse(val);
        if (Array.isArray(parsed)) return parsed.map((v) => String(v));
      } catch {
        return parsePostgresArray(val);
      }
    }
    return [];
  },

  castToBooleanArray(val: unknown): (boolean | null)[] {
    if (val === null || val === undefined) return [];
    if (Array.isArray(val)) {
      return val.map((v) => defaultTypeCast.castToBoolean(v));
    }
    if (typeof val === 'string') {
      try {
        const parsed = JSON.parse(val);
        if (Array.isArray(parsed)) {
          return parsed.map((v) => defaultTypeCast.castToBoolean(v));
        }
      } catch {
        return parsePostgresArray(val).map((v) => defaultTypeCast.castToBoolean(v));
      }
    }
    return [];
  },


  // A string is JSON text to decode; any other value is already a JSON value
  castToJson(val: unknown): unknown {
    if (val === null || val === undefined) return null;
    if (typeof val !== 'string') return val;
    try {
      return JSON.parse(val);
    } catch {
      return null;
    }
  },
};

/**
 * The elements of a PostgreSQL array literal, `null` for an unquoted `NULL` as `pg` reads a `text[]`; a quoted `"NULL"` is
 * that text. `pg` leaves an array of a type it has no parser for (an enum) as such a literal.
 */
// @implements COL-2, COL-8-1
export function pgArrayElements(literal: string): (string | null)[] {
  if (!literal || literal === '{}') return [];

  let content = literal.trim();
  if (content.startsWith('{') && content.endsWith('}')) {
    content = content.slice(1, -1);
  }

  if (content === '') return [];

  const result: (string | null)[] = [];
  let current = '';
  let quoted = false;
  let inQuotes = false;
  let escaped = false;

  for (let i = 0; i < content.length; i++) {
    const char = content[i];

    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }

    if (char === '\\') {
      escaped = true;
      continue;
    }

    if (char === '"') {
      inQuotes = !inQuotes;
      quoted = true;
      continue;
    }

    if (char === ',' && !inQuotes) {
      result.push(!quoted && current === 'NULL' ? null : current);
      current = '';
      quoted = false;
      continue;
    }

    current += char;
  }

  result.push(!quoted && current === 'NULL' ? null : current);

  return result;
}

/**
 * The list of a JSON text. Where it holds an integer beyond the safe integers, each integer is given as its text, which no
 * `number` would hold exactly. A list with other than integers and nulls is as `JSON.parse` gives it.
 */
// @implements COL-8-1
export function jsonIntegerList(text: string): unknown {
  const list: unknown = JSON.parse(text);
  if (!Array.isArray(list) || list.every((x) => typeof x !== 'number' || Number.isSafeInteger(x))) return list;
  return /^\s*\[[\s\d,nul-]*\]\s*$/.test(text) ? text.match(/-?\d+|null/g)!.map((e) => (e === 'null' ? null : e)) : list;
}

/** {@link pgArrayElements} for the array casts, which give an unquoted `NULL` as that text. */
// @implements COL-2
function parsePostgresArray(literal: string): string[] {
  return pgArrayElements(literal).map((e) => e ?? 'NULL');
}

// ============================================
// Global Type Cast Provider
// ============================================

// @implements COL-2
let currentTypeCast: TypeCastFunctions = defaultTypeCast;

/**
 * Set the type cast implementation to use.
 * Call this when initializing the database connection.
 * @internal
 */
// @implements COL-2, CONF-1
export function setTypeCastImpl(impl: TypeCastFunctions): void {
  currentTypeCast = impl;
}

/**
 * Get the current type cast implementation.
 * @internal
 */
// @implements COL-2
export function getTypeCast(): TypeCastFunctions {
  return currentTypeCast;
}

// ============================================
// Exported Functions (Use Current Implementation)
// ============================================

/** Cast a value to Date or null */
// @implements COL-2
export function castToDatetime(val: unknown): Date | null {
  return currentTypeCast.castToDatetime(val);
}

/** A json / jsonb column's value */
// @implements COL-2
export function castToJson(val: unknown): unknown {
  return currentTypeCast.castToJson(val);
}

/** Format Date as YYYY-MM-DD using local time components */
// @implements COL-7
export function formatLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Format Date as YYYY-MM-DD using UTC components */
// @implements COL-7
export function formatUTCDate(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Format Date as YYYY-MM-DD HH:MM:SS.mmm using local time components */
// @implements GEN-4-1
export function formatLocalDateTime(d: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${formatLocalDate(d)} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

