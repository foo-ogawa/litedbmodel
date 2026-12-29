/**
 * litedbmodel - Type Cast Interface
 *
 * Provides database-agnostic type conversion utilities.
 * The actual implementation is selected based on the configured driver.
 */
import { pgArrayParse } from './drivers/PostgresHelper';


// ============================================
// Type Cast Interface
// ============================================

/**
 * Interface for type casting functions.
 * Different database drivers may have different implementations.
 * @internal
 */
export interface TypeCastFunctions {
  castToDatetime(val: unknown): Date | null;
  castToBoolean(val: unknown): boolean | null;
  castToIntegerArray(val: unknown): number[];
  castToNumericArray(val: unknown): (number | null)[];
  castToStringArray(val: unknown): string[];
  castToBooleanArray(val: unknown): (boolean | null)[];
  castToDatetimeArray(val: unknown): (Date | null)[];
  castToJson(val: unknown): unknown;
}

// ============================================
// Default Implementation (Database Agnostic)
// ============================================

/**
 * Default type cast implementation that works for most databases.
 * This is used when no specific driver is configured.
 */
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
      return val.map((v) => {
        const n = parseInt(String(v), 10);
        return isNaN(n) ? 0 : n;
      });
    }
    if (typeof val === 'string') {
      try {
        const parsed = JSON.parse(val);
        if (Array.isArray(parsed)) {
          return parsed.map((v) => {
            const n = parseInt(String(v), 10);
            return isNaN(n) ? 0 : n;
          });
        }
      } catch {
        // Try PostgreSQL array format
        return pgArrayParse(val).map((v) => {
          const n = parseInt(v, 10);
          return isNaN(n) ? 0 : n;
        });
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
        return pgArrayParse(val).map((v) => {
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
        return pgArrayParse(val);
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
        return pgArrayParse(val).map((v) => defaultTypeCast.castToBoolean(v));
      }
    }
    return [];
  },

  castToDatetimeArray(val: unknown): (Date | null)[] {
    if (val === null || val === undefined) return [];
    if (Array.isArray(val)) {
      return val.map((v) => defaultTypeCast.castToDatetime(v));
    }
    if (typeof val === 'string') {
      try {
        const parsed = JSON.parse(val);
        if (Array.isArray(parsed)) {
          return parsed.map((v) => defaultTypeCast.castToDatetime(v));
        }
      } catch {
        return pgArrayParse(val).map((v) => defaultTypeCast.castToDatetime(v));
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

// ============================================
// Global Type Cast Provider
// ============================================

let currentTypeCast: TypeCastFunctions = defaultTypeCast;

/**
 * Set the type cast implementation to use.
 * Call this when initializing the database connection.
 * @internal
 */
export function setTypeCastImpl(impl: TypeCastFunctions): void {
  currentTypeCast = impl;
}

/**
 * Reset to default type cast implementation.
 * @internal
 */
export function resetTypeCastImpl(): void {
  currentTypeCast = defaultTypeCast;
}

/**
 * Get the current type cast implementation.
 * @internal
 */
export function getTypeCast(): TypeCastFunctions {
  return currentTypeCast;
}

// ============================================
// Exported Functions (Use Current Implementation)
// ============================================

/** @internal */
export function castToDatetime(val: unknown): Date | null {
  return currentTypeCast.castToDatetime(val);
}

/** @internal */
export function castToBoolean(val: unknown): boolean | null {
  return currentTypeCast.castToBoolean(val);
}

/** @internal */
export function castToIntegerArray(val: unknown): number[] {
  return currentTypeCast.castToIntegerArray(val);
}

/** @internal */
export function castToNumericArray(val: unknown): (number | null)[] {
  return currentTypeCast.castToNumericArray(val);
}

/** @internal */
export function castToStringArray(val: unknown): string[] {
  return currentTypeCast.castToStringArray(val);
}

/** @internal */
export function castToBooleanArray(val: unknown): (boolean | null)[] {
  return currentTypeCast.castToBooleanArray(val);
}

/** @internal */
export function castToDatetimeArray(val: unknown): (Date | null)[] {
  return currentTypeCast.castToDatetimeArray(val);
}

/** @internal */
export function castToJson(val: unknown): unknown {
  return currentTypeCast.castToJson(val);
}

/** The `BIT(n)` columns of the rows a driver read, whose cells are their binary digits: `'00000101'` for 5. */
const bitColumns = new WeakMap<object, readonly string[]>();

/** Says which columns of `rows` are `BIT(n)`. The rows keep the text. @internal */
export function bitColumnsRead(rows: readonly object[], columns: readonly string[]): void {
  bitColumns.set(rows, columns);
}

/** The columns {@link bitColumnsRead} was told of. @internal */
export function bitColumnsOf(rows: readonly object[]): readonly string[] {
  return bitColumns.get(rows) ?? [];
}

/** Format Date as YYYY-MM-DD using local time components */
export function formatLocalDate(d: Date): string {
  const y = String(d.getFullYear()).padStart(4, '0');
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Format Date as YYYY-MM-DD using UTC components */
export function formatUTCDate(d: Date): string {
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

