/**
 * litedbmodel - Condition Builder
 */

import { DBToken, DBSubquery, DBExists, asOperand, castOfList, comparedItems, oneTupleIsExact, replacePlaceholders, splitAtPlaceholders, type SqlCastFormatter } from './DBValues';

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

/** A `?` compared with a list of columns, and that list after it. */
const REVERSED_LIST = /\?\s*(?:NOT\s+)?IN\s*\(\s*[`A-Za-z_]/i;
const COLUMNS_AFTER = /^\s*(?:NOT\s+)?IN\s*\(\s*((?:`?\w+`?\.)?`?\w+`?(?:\s*,\s*(?:`?\w+`?\.)?`?\w+`?)*)\s*\)/i;

/** The column, as written, whose list a `?` at the end of this text opens. */
const LIST_BEFORE = /((?:`?\w+`?\.)?`?\w+`?)\s+(?:NOT\s+)?IN\s*\(\s*$/i;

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
      return value.compile(params, undefined, formatter);
    }

    // Handle __subquery__ special key for IN/NOT IN subquery
    if (key === '__subquery__' && value instanceof DBSubquery) {
      return value.compile(params, undefined, formatter);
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
          return oneTupleIsExact(sql, rawParams, formatter);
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

    // A key carrying its own `?` placeholders (e.g. "column > ?", sql`${Col} BETWEEN ? AND ?`): the value
    // fills them — whatever its type, `null` and booleans included — so it is bound, never rendered.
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

      const placeholders = comparedItems(value, params, formatter?.columnCast?.(key), formatter);
      return `${key} IN (${placeholders.join(', ')})`;
    }

    // Default: equality
    params.push(value);
    return `${key} = ?`;
  }

  /**
   * Compile custom operator condition
   * Key already contains ? placeholders, just push params in order.
   *
   * The params are bound by POSITION, so the values must fill exactly the key's placeholders: one more or
   * one fewer shifts every later condition's value onto the wrong `?`. A count that does not match throws.
   */
  protected compileCustomOperator(
    key: string,
    value: ConditionValue,
    params: unknown[],
    formatter?: SqlCastFormatter
  ): string {
    const placeholderCount = countPlaceholders(key);
    const valueCount = Array.isArray(value) ? value.length : 1;
    // A single `?` receiving an array is the `IN (?)` list idiom (any length); otherwise one value per `?`.
    if (!(Array.isArray(value) && placeholderCount === 1) && valueCount !== placeholderCount) {
      throw new Error(
        `condition '${key}' has ${placeholderCount} placeholder(s) but ${valueCount} value(s)`
      );
    }
    key = oneTupleIsExact(key, Array.isArray(value) ? value : [value], formatter);
    // A list written with other items beside a `?` is compared as a list, whatever the number of values.
    const listed = !/\(\s*\?\s*\)\s*\)?\s*$/.test(key);
    const cast = formatter?.listPlaceholder === undefined ? undefined : formatter.columnCast?.(key);
    // Only one value per `?`: an array for a lone `?` is the list idiom below, an empty one included.
    if (formatter?.listPlaceholder !== undefined && REVERSED_LIST.test(key) && (Array.isArray(value) ? value.length : 1) === placeholderCount) {
      // `? IN (a, b)` compares the value with each column: it has the columns' type where all of them are written so.
      const pieces = splitAtPlaceholders(key);
      return (Array.isArray(value) ? value : [value]).reduce<string>((text, item, i) => {
        const casts = COLUMNS_AFTER.exec(pieces[i + 1])?.[1].split(',').map((column) => formatter.columnCast?.(column.trim()));
        const exact = casts !== undefined && casts.every((one) => formatter.listPlaceholder!('0.5', one) !== '?');
        const [placeholder] = comparedItems([item], params, exact ? casts[0] : undefined, formatter, '?', true);
        return `${text}${placeholder}${pieces[i + 1]}`;
      }, pieces[0]);
    }
    if (Array.isArray(value)) {
      // A single `?` receiving an array is the `IN (?)` list idiom
      // (e.g. sql`${Col} IN (?)` or `col.notIn([...])`): expand the lone
      // placeholder to match the array arity, so the one `?` becomes
      // `?, ?, …`. When the key already has as many `?` as values (e.g.
      // `col BETWEEN ? AND ?`), it is a positional match — leave it as-is.
      if (placeholderCount === 1 && value.length === 0) {
        // Empty `IN (?)` list — expand to `IN (NULL)` (a valid, matches-nothing membership test)
        // rather than the invalid `IN ()` or a `?` with no bound param. No params pushed.
        return replacePlaceholders(key, () => 'NULL');
      }
      // In a condition of several `?`, mysql2 would spread a list as quoted texts: one that must be written as
      // numbers is spread here, compared with the column written before it.
      const typed = formatter?.listPlaceholder;
      if (placeholderCount > 1 && typed !== undefined && value.some(Array.isArray)) {
        const pieces = splitAtPlaceholders(key);
        return value.reduce<string>((text, item, i) => {
          const column = Array.isArray(item) && item.length > 1 ? LIST_BEFORE.exec(pieces[i])?.[1] : undefined;
          const cast = column === undefined ? undefined : castOfList(item as unknown[], formatter?.columnCast?.(column), formatter);
          const spread = cast !== undefined && (item as unknown[]).some((one) => typed(one, cast) !== '?');
          const items = comparedItems(spread ? (item as unknown[]) : [item], params, cast, formatter);
          return `${text}${items.join(', ')}${pieces[i + 1]}`;
        }, pieces[0]);
      }
      // Every value in its place, in the order they are bound; an SQL value is its text there.
      const items = comparedItems(value, params, cast, formatter, '?', listed || value.length > 1);
      if (placeholderCount === 1 && value.length !== 1) {
        const expanded = items.join(', ');
        return replacePlaceholders(key, () => expanded);
      }
      if (items.some((item) => item !== '?')) {
        let next = 0;
        return replacePlaceholders(key, () => items[next++]);
      }
    } else if (cast !== undefined && listed) {
      const [placeholder] = comparedItems([value], params, cast, formatter, '?', true);
      return replacePlaceholders(key, () => placeholder);
    } else {
      // Single placeholder
      params.push(value);
    }
    // Return key as-is (already contains ? placeholders)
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
 * Add ONE condition to a {@link ConditionObject} as one more AND member. The object is keyed by the
 * column / SQL fragment / special key (`__or__`, `__exists__`, `__subquery__`, `__tuple__`, `__raw__`),
 * so a second member under a key already present would REPLACE the first and its predicate would vanish
 * from the WHERE. A repeat is nested as its own AND group under a fresh `__and_<n>__` key instead — the
 * nested-`DBConditions` member {@link DBConditions.compile} already renders as `(…)`.
 *
 * The one rule every builder of a condition object adds a member by.
 * @internal
 */
export function putCondition(target: ConditionObject, key: string, value: ConditionValue): void {
  if (!Object.prototype.hasOwnProperty.call(target, key)) {
    target[key] = value;
    return;
  }
  let n = 0;
  let nestedKey: string;
  do {
    nestedKey = `__and_${++n}__`;
  } while (Object.prototype.hasOwnProperty.call(target, nestedKey));
  target[nestedKey] = new DBConditions({ [key]: value });
}

/**
 * AND the given condition objects into one, member by member through {@link putCondition} (in order, so
 * the bound values keep their positions). `undefined` parts are skipped.
 * @internal
 */
export function mergeConditions(...parts: ReadonlyArray<ConditionObject | undefined>): ConditionObject {
  const out: ConditionObject = {};
  for (const part of parts) {
    if (part === undefined) continue;
    for (const [key, value] of Object.entries(part)) putCondition(out, key, value);
  }
  return out;
}

/**
 * AND a model's default filter (`@model({ filter })` → FIND_FILTER) onto `conditions` as ONE
 * parenthesized group — the `… AND (<filter>)` the select builder renders it as. `undefined` / empty ⇒
 * the conditions unchanged. The one form every read that applies the filter to a condition object uses:
 * a relation batch (v1 window and SCP) and a declared read endpoint.
 * @internal
 */
export function withDefaultFilter(conditions: ConditionObject | undefined, filter: ConditionObject | undefined): ConditionObject {
  const out = mergeConditions(conditions);
  if (filter !== undefined && Object.keys(filter).length > 0) {
    putCondition(out, '__filter__', new DBConditions(filter));
  }
  return out;
}

/**
 * The SAME default-filter group as {@link withDefaultFilter}, compiled to a WHERE fragment — for a
 * statement whose WHERE is assembled as text (a dialect builder's key predicate, the SCP write compiler)
 * rather than from a condition object: `(<filter>)` and its bound values, which the statement ANDs AFTER
 * its own predicate. `undefined` when the model declares no filter.
 * @internal
 */
export function defaultFilterFragment(
  filter: ConditionObject | undefined,
  formatter?: SqlCastFormatter
): { sql: string; params: unknown[] } | undefined {
  const group = withDefaultFilter(undefined, filter);
  if (Object.keys(group).length === 0) return undefined;
  const params: unknown[] = [];
  const sql = new DBConditions(group).compile(params, formatter);
  return { sql, params };
}
