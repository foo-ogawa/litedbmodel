/**
 * litedbmodel - Condition Builder
 */

import { DBToken, DBSubquery, DBExists, asOperand, type SqlCastFormatter } from './DBValues';

// ============================================
// Types
// ============================================

/** @internal */
export type ConditionValue =
  | string
  | number
  | boolean
  | null
  | Date
  | unknown[]
  | DBToken
  | DBConditions;

/** @internal */
export type ConditionObject = Record<string, ConditionValue>;

/**
 * `text` with each placeholder replaced. A `?` inside quotes (`E'…'` and `$tag$…$tag$` included) or a comment is text, not a placeholder.
 * @internal
 */
export function replacePlaceholders(text: string, replace: () => string): string {
  return text.replace(/\b[Ee]'[^'\\]*(?:(?:\\[\s\S]|'')[^'\\]*)*'|'[^']*'|"[^"]*"|`[^`]*`|--[^\r\n]*|\/\*[\s\S]*?\*\/|(?<![\w$])(\$(?:[A-Za-z_]\w*)?\$)[\s\S]*?\1|\?/g, (part) => (part === '?' ? replace() : part));
}

function countPlaceholders(text: string): number {
  let count = 0;
  replacePlaceholders(text, () => { count++; return '?'; });
  return count;
}

// ============================================
// DBConditions - Condition Builder Class
// ============================================

/** @internal */
export class DBConditions {
  protected conditions: ConditionObject;
  protected operator: 'AND' | 'OR';
  protected nested: Array<{ conditions: DBConditions; operator: 'AND' | 'OR' }>;

  constructor(conditions: ConditionObject = {}, operator: 'AND' | 'OR' = 'AND') {
    this.conditions = conditions;
    this.operator = operator;
    this.nested = [];
  }

  /**
   * Add conditions with specified operator
   */
  add(
    conditions: DBConditions | ConditionObject,
    operator: 'AND' | 'OR' = 'AND'
  ): DBConditions {
    if (conditions instanceof DBConditions) {
      this.nested.push({ conditions, operator });
    } else {
      const cond = new DBConditions(conditions, operator);
      this.nested.push({ conditions: cond, operator });
    }
    return this;
  }

  /**
   * Compile conditions to SQL WHERE clause
   * @param params - Parameter array to append values
   * @param formatter - Optional SQL cast formatter (for driver-specific casting)
   * @returns SQL WHERE clause (without 'WHERE' keyword)
   */
  compile(params: unknown[], formatter?: SqlCastFormatter): string {
    const parts: string[] = [];

    // Compile main conditions
    for (const [key, value] of Object.entries(this.conditions)) {
      const sql = this.compileCondition(key, value, params, formatter);
      if (sql) {
        parts.push(asOperand(sql));
      }
    }

    // Compile nested conditions
    for (const nested of this.nested) {
      const nestedSql = nested.conditions.compile(params, formatter);
      if (nestedSql) {
        // Don't add operator here - it will be added by the join
        parts.push(`(${nestedSql})`);
      }
    }

    if (parts.length === 0) {
      return '';
    }

    // Join with operator
    return parts.join(` ${this.operator} `);
  }

  /**
   * Compile a single condition
   */
  protected compileCondition(
    key: string,
    value: ConditionValue,
    params: unknown[],
    formatter?: SqlCastFormatter
  ): string {
    // Handle __or__ special key for OR conditions
    if (key === '__or__' && Array.isArray(value)) {
      const orParts: string[] = [];
      for (const group of value as ConditionObject[]) {
        const groupCond = new DBConditions(group, 'AND');
        const groupSql = groupCond.compile(params, formatter);
        if (groupSql) {
          orParts.push(`(${groupSql})`);
        }
      }
      if (orParts.length > 0) {
        return `(${orParts.join(' OR ')})`;
      }
      return '';
    }

    // Handle __exists__ special key for EXISTS/NOT EXISTS subquery
    if (key === '__exists__' && value instanceof DBExists) {
      return value.compile(params);
    }

    // Handle __subquery__ special key for IN/NOT IN subquery
    if (key === '__subquery__' && value instanceof DBSubquery) {
      return value.compile(params);
    }

    // Handle __raw__ special key for raw SQL conditions
    if (key === '__raw__') {
      if (typeof value === 'string') {
        return value;
      }
      if (Array.isArray(value)) {
        // Check if it's [sql, params] format (first element is string, second is array)
        if (value.length === 2 && typeof value[0] === 'string' && Array.isArray(value[1])) {
          const [sql, rawParams] = value as [string, unknown[]];
          params.push(...rawParams);
          return sql;
        }
        // Multiple raw conditions - join with AND
        const rawParts = value.filter(v => typeof v === 'string') as string[];
        if (rawParts.length > 0) {
          return rawParts.map(asOperand).join(' AND ');
        }
      }
      return '';
    }

    // Handle DBToken instances (must be before __ key skip to handle __tuple__)
    if (value instanceof DBToken) {
      return value.compile(params, key, formatter);
    }

    // Skip other nested conditions (keys starting with __)
    if (key.startsWith('__')) {
      if (value instanceof DBConditions) {
        return `(${value.compile(params, formatter)})`;
      }
      return '';
    }

    // Handle nested DBConditions
    if (value instanceof DBConditions) {
      return `(${value.compile(params, formatter)})`;
    }

    // A key with its own `?` placeholders: the value fills them, `null`, booleans and arrays included
    if (countPlaceholders(key) > 0) {
      return this.compileCustomOperator(key, value, params);
    }

    // Handle null
    if (value === null) {
      return `${key} IS NULL`;
    }

    // Handle boolean
    if (typeof value === 'boolean') {
      if (value && key.includes(' ')) {
        // Key is a SQL expression (e.g., "deleted_at IS NULL", "col >= NOW() - INTERVAL '1 day'")
        return key;
      }
      return `${key} = ${value ? 'TRUE' : 'FALSE'}`;
    }

    // Handle array (IN clause)
    if (Array.isArray(value)) {
      if (value.length === 0) {
        return '1 = 0'; // Always false
      }

      const placeholders = value.map((v) => {
        params.push(v);
        return '?';
      });
      return `${key} IN (${placeholders.join(', ')})`;
    }

    // Default: equality
    params.push(value);
    return `${key} = ?`;
  }

  /**
   * Compile custom operator condition
   * The key holds the `?` placeholders and the values are bound by position, so there must be one value per
   * placeholder: any other count would give a later condition the wrong value. An array for a single
   * placeholder is a list (`IN (?)`); an empty one matches nothing.
   */
  protected compileCustomOperator(
    key: string,
    value: ConditionValue,
    params: unknown[]
  ): string {
    const values = Array.isArray(value) ? value : [value];
    const placeholders = countPlaceholders(key);
    if (placeholders === 1 && Array.isArray(value)) {
      params.push(...values);
      return replacePlaceholders(key, () => values.map(() => '?').join(', ') || 'NULL');
    }
    if (values.length !== placeholders) {
      throw new Error(`condition '${key}' has ${placeholders} placeholder(s) but ${values.length} value(s)`);
    }
    params.push(...values);
    return key;
  }

  /**
   * Check if conditions are empty
   */
  isEmpty(): boolean {
    return (
      Object.keys(this.conditions).length === 0 && this.nested.length === 0
    );
  }

  /**
   * Get the raw conditions object
   */
  getConditions(): ConditionObject {
    return this.conditions;
  }
}

// ============================================
// DBOrConditions - OR condition builder
// ============================================

/** @internal */
export class DBOrConditions extends DBConditions {
  constructor(conditions: ConditionObject = {}) {
    super(conditions, 'OR');
  }
}

// ============================================
// Helper Functions
// ============================================

/**
 * Create AND conditions
 * @internal
 */
export function and(conditions: ConditionObject): DBConditions {
  return new DBConditions(conditions, 'AND');
}

/**
 * Create OR conditions
 * @internal
 */
export function or(conditions: ConditionObject): DBOrConditions {
  return new DBOrConditions(conditions);
}

/**
 * Normalize conditions - convert plain object to DBConditions if needed
 * @internal
 */
export function normalizeConditions(
  conditions: DBConditions | ConditionObject
): DBConditions {
  if (conditions instanceof DBConditions) {
    return conditions;
  }
  return new DBConditions(conditions);
}


/**
 * Add one AND member to a condition object. The object holds one value per key (a column, a SQL text, or a
 * special key such as `__or__`), so a member whose key is taken goes in as a nested group of its own;
 * assigning it would drop the member already there from the WHERE.
 * @internal
 */
export function putCondition(target: ConditionObject, key: string, value: ConditionValue): void {
  let slot = key;
  for (let n = 1; Object.prototype.hasOwnProperty.call(target, slot); n++) slot = `__and_${n}__`;
  target[slot] = slot === key ? value : new DBConditions({ [key]: value });
}
