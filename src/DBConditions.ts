/**
 * litedbmodel - Condition Builder
 */

import { DBToken, DBSubquery, DBExists, asOperand, listItem, replacePlaceholders, syntaxOf, type SqlCastFormatter } from './DBValues';
import type { ListPlace } from './drivers/MysqlHelper';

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
const COLUMN_BEFORE = /(?:([\p{L}_][\p{L}\p{N}_$]*)[`"]?\.[`"]?)?([\p{L}_][\p{L}\p{N}_$]*)[`"]?\s*(?:(<=>|<>|!=|<=|>=|=|<|>)|(?:NOT\s+)?(?:(LIKE)|(BETWEEN)|IN\s*\())\s*$/iu;
const COLUMN_AFTER = /^\s*(<=>|<>|!=|<=|>=|=|<|>)\s*(?:[`"]?[\p{L}_][\p{L}\p{N}_$]*[`"]?\.)*[`"]?([\p{L}_][\p{L}\p{N}_$]*)/u;
/** The operators that test for equality; `IN` is one too. */
const EQUALITY = new Set(['=', '<=>', '<>', '!=']);

/** The `?`s of a condition: how many there are, and what is compared with those up to `end`, where the text says it. */
export interface Compared {
  readonly count: number;
  /** `table` is what qualifies `name` before it, where something does; `equals` where they are tested for equality. */
  readonly runs: readonly { readonly name: string | undefined; readonly table?: string; readonly equals?: boolean; readonly between?: boolean; readonly end: number }[];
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
  const runs: { name: string | undefined; table?: string; equals?: boolean; between?: boolean; end: number }[] = [];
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
    between = found?.[5] !== undefined;
    const after = found ? undefined : COLUMN_AFTER.exec(read.slice(at + 1, at + 200));
    const equals = found ? found[4] === undefined && !between && (found[3] === undefined || EQUALITY.has(found[3])) : after ? EQUALITY.has(after[1]) : false;
    runs.push({ name: found?.[2] ?? after?.[2], table: found?.[1], equals, between, end: count });
  }
  const compared = { count, runs };
  if (text.length > 300) return compared;
  if (COMPARED.size >= 1000) COMPARED.delete(COMPARED.keys().next().value!);
  COMPARED.set(text, compared);
  return compared;
}

/**
 * How the value of one `?` is compared with a column: as an item of a list of several (the rows of a list included), as
 * one value tested for equality, as a bound of BETWEEN, or otherwise.
 */
export interface Placed {
  readonly name: string | undefined;
  readonly table?: string;
  readonly as: 'list' | 'one' | 'between' | 'other';
}

type Name = Pick<Placed, 'name' | 'table'>;

/** The `( … )` of an IN that is open: its columns, what stands in it, and the `?` before IN where one does. */
interface ListOpen {
  readonly columns: readonly Name[];
  readonly from: number;
  readonly value: number | undefined;
  readonly found: { index: number; column: number }[];
  several: boolean;
}

const NAME_AT_END = /(?:([\p{L}_][\p{L}\p{N}_$]*)[`"]?\.[`"]?)?([\p{L}_][\p{L}\p{N}_$]*)[`"]?\s*$/u;

function nameAtEnd(text: string): Name {
  const found = NAME_AT_END.exec(text.slice(-200));
  return { name: found?.[2], table: found?.[1] };
}

/** The columns left of an IN: a name, or names in parentheses. What a function makes of a column is none. */
function columnsBefore(left: string): readonly Name[] {
  if (!left.endsWith(')')) return [nameAtEnd(left)];
  let depth = 0;
  for (let i = left.length - 1; i >= 0; i--) {
    if (left[i] === ')') depth++;
    else if (left[i] === '(' && --depth === 0) {
      const head = left.slice(Math.max(0, i - 20), i);
      if (/[\p{L}\p{N}_$]\s*$/u.test(head) && !/(?:^|[^\p{L}\p{N}_$])(?:AND|OR|XOR|NOT|WHERE|WHEN|ON|HAVING)\s*$/iu.test(head)) return [];
      return left.slice(i + 1, -1).split(',').map(nameAtEnd);
    }
  }
  return [];
}

/** Places the `?`s that stand in the list of an IN: `name IN (…)`, `(a, b) IN ((…), …)` and `? IN (name, …)`. */
function placeInLists(syntax: string, place: (index: number, column: Name, as: Placed['as']) => void): void {
  const open: ({ list: ListOpen } | { row: ListOpen; column: number } | object)[] = [];
  let index = 0;
  for (let i = 0; i < syntax.length; i++) {
    const c = syntax[i];
    const top = open[open.length - 1] as { list?: ListOpen; row?: ListOpen; column: number } | undefined;
    if (c === '(') {
      const head = syntax.slice(Math.max(0, i - 300), i);
      const found = /(?<![\p{L}\p{N}_$])IN\s*$/iu.exec(head);
      if (found && !/^\s*(?:SELECT|WITH)\b/i.test(syntax.slice(i + 1, i + 20))) {
        const left = syntax.slice(0, i - head.length + found.index).replace(/\s*(?<![\p{L}\p{N}_$])NOT\s*$/iu, '').trimEnd();
        const value = left.endsWith('\x01') ? left.split('\x01').length - 2 : undefined;
        open.push({ list: { columns: value === undefined ? columnsBefore(left) : [], from: i + 1, value, found: [], several: false } });
      } else if (top?.list && /[(,]\s*$/.test(head)) {
        top.list.several = true;
        open.push({ row: top.list, column: 0 });
      } else {
        open.push({});
      }
    } else if (c === ',') {
      if (top?.list) top.list.several = true;
      else if (top?.row) top.column++;
    } else if (c === ')') {
      open.pop();
      const list = top?.list;
      if (!list) continue;
      for (const { index: at, column } of list.found) place(at, list.columns[column] ?? { name: undefined }, list.several ? 'list' : 'one');
      // `? IN (a, b)`: the value is compared with the columns of the list
      if (list.value !== undefined) place(list.value, nameAtEnd(syntax.slice(list.from, i).split(',')[0]), 'list');
    } else if (c === '\x01') {
      const list = top?.list ?? top?.row;
      list?.found.push({ index, column: top?.row ? top.column : 0 });
      index++;
    }
  }
}

/** What was read of the short texts, as {@link COMPARED}. */
const PLACED = new Map<string, readonly Placed[]>();

/** How each `?` of the condition `text` is compared. @internal */
export function placedIn(text: string): readonly Placed[] {
  const known = PLACED.get(text);
  if (known !== undefined) return known;
  const placed: Placed[] = [];
  for (const { name, table, equals, between, end } of comparedWith(text).runs) {
    while (placed.length < end) placed.push({ name, table, as: between ? 'between' : equals ? 'one' : 'other' });
  }
  if (/(?<![\p{L}\p{N}_$])IN\s*\(/iu.test(text)) placeInLists(syntaxOf(text), (index, column, as) => { placed[index] = { ...column, as }; });
  if (text.length > 300) return placed;
  if (PLACED.size >= 1000) PLACED.delete(PLACED.keys().next().value!);
  PLACED.set(text, placed);
  return placed;
}

/** `name [NOT] IN (?, …)` where nothing before the name takes it first, as `price + name` does (and `||` in a mode of MySQL). */
// eslint-disable-next-line no-control-regex -- \x01 is what syntaxOf() puts for a placeholder
const LIST = /(?<=^\s*|\(\s*|(?<![\p{L}\p{N}_$.])(?:AND|OR|XOR|NOT|WHERE|ON|HAVING|WHEN)\s+|&&\s*)((?:[`"]?([\p{L}_][\p{L}\p{N}_$]*)[`"]?\.)?[`"]?([\p{L}_][\p{L}\p{N}_$]*)[`"]?)\s+(NOT\s+)?IN\s*\(\s*\x01(?:\s*,\s*\x01)*\s*\)/giu;

/** What was read of the short texts, as {@link COMPARED}. */
const LISTS = new Map<string, readonly ListPlace[]>();

/** The lists that columns of the condition `text` are compared with, one `?` or more each. @internal */
export function listsIn(text: string): readonly ListPlace[] {
  const known = LISTS.get(text);
  if (known !== undefined) return known;
  const places: ListPlace[] = [];
  if (/(?<![\p{L}\p{N}_$])IN\s*\(/iu.test(text)) {
    const syntax = syntaxOf(text);
    const marks = (part: string): number => part.split('\x01').length - 1;
    for (const found of syntax.matchAll(LIST)) {
      const [whole, column, table, name, not] = found;
      if (/^(?:NOT|AND|OR|XOR)$/i.test(name)) continue;
      const first = marks(syntax.slice(0, found.index));
      places.push({ column, name, table, not: not !== undefined, first, end: first + marks(whole), from: found.index, to: found.index + whole.length });
    }
  }
  if (text.length > 300) return places;
  if (LISTS.size >= 1000) LISTS.delete(LISTS.keys().next().value!);
  LISTS.set(text, places);
  return places;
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
    const items = values.map((v) => (Array.isArray(v) && v.some((one) => one instanceof DBToken) ? v.map((one) => listItem(one, params, '?', formatter)).join(', ') : listItem(v, params, '?', formatter)));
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
