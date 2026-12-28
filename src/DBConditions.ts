/**
 * litedbmodel - Condition Builder
 */

import { DBToken, DBSubquery, DBExists, asOperand, listItem, replacePlaceholders, type SqlCastFormatter } from './DBValues';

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

export function countPlaceholders(text: string): number {
  return text.includes('?') ? comparedWith(text).count : 0;
}

/** What stands between the column of a condition and its `?`, at the end of the text before it, and at the start of the one after it. */
const COLUMN_BEFORE = /([\p{L}_][\p{L}\p{N}_$]*)[`"]?\s*(?:<=>|<>|!=|<=|>=|=|<|>|(?:NOT\s+)?(?:LIKE|(BETWEEN)|IN\s*\())\s*$/iu;
const COLUMN_AFTER = /^\s*(?:<=>|<>|!=|<=|>=|=|<|>)\s*(?:[`"]?[\p{L}_][\p{L}\p{N}_$]*[`"]?\.)*[`"]?([\p{L}_][\p{L}\p{N}_$]*)/u;

/** The `?`s of a condition: how many there are, and what is compared with those up to `end`, where the text says it. */
export interface Compared {
  readonly count: number;
  readonly runs: readonly { readonly name: string | undefined; readonly end: number }[];
}

/** What was read of the short texts. An application has few of these; the oldest go first. */
const COMPARED = new Map<string, Compared>();

/** The column each `?` of the condition `text` is compared with. @internal */
export function comparedWith(text: string): Compared {
  const known = COMPARED.get(text);
  if (known !== undefined) return known;
  // A `?` in a string, a name or a comment is no placeholder
  const mark = /['"`$]|--|\/\*/.test(text) ? '\0' : '?';
  const read = mark === '?' ? text : replacePlaceholders(text, () => mark);
  const runs: { name: string | undefined; end: number }[] = [];
  let count = 0;
  let between = false;
  for (let start = 0, at = read.indexOf(mark); at >= 0; start = at + 1, at = read.indexOf(mark, start)) {
    const last = runs[runs.length - 1];
    count++;
    // The next one of a list is of the column of the one before it: `, ` is how sql() writes one
    if (last !== undefined && at - start === 2 && read.startsWith(', ', start)) {
      last.end = count;
      continue;
    }
    const before = read.slice(Math.max(start, at - 200), at);
    if (last !== undefined && (between ? /^\s*AND\s*$/i : /^\s*,\s*$/).test(before)) {
      last.end = count;
      between = false;
      continue;
    }
    const found = COLUMN_BEFORE.exec(before);
    between = found?.[2] !== undefined;
    runs.push({ name: found?.[1] ?? COLUMN_AFTER.exec(read.slice(at + 1, at + 200))?.[1], end: count });
  }
  const compared = { count, runs };
  if (text.length > 300) return compared;
  if (COMPARED.size >= 1000) COMPARED.delete(COMPARED.keys().next().value!);
  COMPARED.set(text, compared);
  return compared;
}

/** The keys of a condition object that name no column or SQL text: the members this library writes itself. */
const SPECIAL_KEY = /^__(?:or|exists|subquery|raw|tuple|filter|and_\d+)__$/;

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

    // Handle nested DBConditions; one that holds no condition adds nothing
    if (value instanceof DBConditions) {
      const sql = value.compile(params, formatter);
      return sql && `(${sql})`;
    }

    // A special key whose value is not of its kind adds nothing
    if (SPECIAL_KEY.test(key)) {
      return '';
    }

    // A key with its own `?` placeholders: the value fills them, `null`, booleans and arrays included
    if (countPlaceholders(key) > 0) {
      return this.compileCustomOperator(key, value, params, formatter);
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

      const placeholders = value.map((v) => listItem(v, params, '?', formatter));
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
    params: unknown[],
    formatter?: SqlCastFormatter
  ): string {
    const values = Array.isArray(value) ? value : [value];
    const placeholders = countPlaceholders(key);
    if (placeholders === 1 && Array.isArray(value)) {
      const list = values.map((v) => listItem(v, params, '?', formatter)).join(', ') || 'NULL';
      return replacePlaceholders(key, () => list);
    }
    if (values.length !== placeholders) {
      throw new Error(`condition '${key}' has ${placeholders} placeholder(s) but ${values.length} value(s)`);
    }
    const items = values.map((v) => listItem(v, params, '?', formatter));
    let next = 0;
    return items.some((item) => item !== '?') ? replacePlaceholders(key, () => items[next++]) : key;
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
