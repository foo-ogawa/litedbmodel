/**
 * litedbmodel - Value Wrapper Classes
 * 
 * Provides special value types for SQL generation.
 * These classes allow fine-grained control over how values are rendered in SQL.
 * 
 * @packageDocumentation
 */

import { append } from './append';
import { holdsSkip, skipAsValue } from './Column';
import { assertOneValue, assertValue, isListOrObject, NotAValue } from './one-value';
import type { Family, Use, ValueKind } from './value-types';
export { NotAValue };

// ============================================
// Type Definitions
// ============================================

/**
 * Function type for formatting SQL placeholders with type casts.
 * Used to inject driver-specific casting logic.
 */
// @implements COND-8, SQL-2, REL-1-1
export interface SqlCastFormatter {
  (placeholder: string, sqlType: string): string;
  /** The current time in this database's SQL. Default `NOW()`. @internal */
  readonly now?: string;
  /** `ref` is one of `values` (`not`: none of them), which are ONE parameter; `cast` is a type to give them. Absent, or nothing: a placeholder per value. @internal */
  readonly member?: (ref: string, values: readonly unknown[], cast?: string, not?: boolean) => { sql: string; params: unknown[] } | undefined;
  /** The same for `columns`, compared with key tuples. @internal */
  readonly tuples?: (columns: readonly string[], tuples: readonly (readonly unknown[])[], of?: readonly (OtherTable | undefined)[]) => { sql: string; params: unknown[] } | undefined;
  /** The names of the `columns` of a key in the statement. Absent: as they are. @internal */
  readonly keyColumns?: (columns: readonly string[], of?: readonly (OtherTable | undefined)[]) => readonly string[];
  /** Does the column `text` names hold a list (`object`: an object), so that it is one value of it? Absent: not asked. @internal */
  readonly holdsList?: (text: string, object?: boolean) => boolean;
  /** The text of a condition of several `?`, with its values, where the database does not compare it as it is written. Absent: as it is. @internal */
  readonly exactly?: (text: string, values: readonly unknown[]) => { text: string; values: unknown[] };
  /** The declared type of the column `ref` names, where a list is written by it. @internal */
  readonly declared?: (ref: string) => string | undefined;
  /** A list is written as its values, and is never one value (mysql2). @internal */
  readonly spreadsIn?: boolean;
  /** This for the conditions on another table, whose columns have the declared types `columnTypes`. @internal */
  readonly on?: (table: string, columnTypes: Readonly<Record<string, string>>, uncast?: ReadonlySet<string>) => SqlCastFormatter;
}

// ============================================
// DBToken - Base class for value wrappers
// ============================================

/**
 * Base class for all value wrapper types.
 * Value wrappers control how values are compiled into SQL fragments.
 * 
 * @internal
 */
// @implements COND-8
export class DBToken {
  /** @internal */
  value: unknown;
  /** @internal */
  operator: string;

  /** @internal */
  // @implements COND-8
  constructor(value: unknown, operator: string = '=') {
    this.value = value;
    this.operator = operator;
  }

  /** It stands for a value that is known at the call only: what that is, or what the values of a list of them are. @internal */
  // @implements COL-4, GEN-4
  argument?(): { readonly kind: ValueKind | undefined; readonly list: boolean } | undefined;

  /** It stands for a number or a boolean that is known at the call only, and is compared with a text from here on. @internal */
  // @implements COND-12, GEN-4
  asText?(): this;

  /**
   * Compile the token to SQL fragment
   * @param params - Parameter array to append values
   * @param key - Column name (optional)
   * @param _formatter - Optional formatter (used by DBCast subclasses)
   * @returns SQL fragment
   * @internal
   */
  // @implements COND-8
  compile(params: unknown[], key?: string, _formatter?: SqlCastFormatter): string {
    params.push(this.value);
    if (key) {
      return `${key} ${this.operator} ?`;
    }
    return '?';
  }
}

/**
 * The value of a condition that has none: the text is the whole predicate and nothing is bound, whatever
 * `?` it holds. @internal
 */
// @implements COND-2
export class DBNoValue extends DBToken {
  /** @internal */
  // @implements COND-2
  constructor() {
    super(true);
  }

  /** @internal */
  // @implements COND-2
  compile(_params: unknown[], key?: string): string {
    return key ?? '';
  }
}

// ============================================
// DBImmediateValue - Literal value (no parameter binding)
// ============================================

/**
 * Represents a literal SQL value that is NOT parameter-bound.
 * Use with caution - values are inserted directly into SQL.
 * 
 */
// @implements SEC-1, COND-8
export class DBImmediateValue extends DBToken {
  /** @internal */
  // @implements SEC-1, COND-8
  constructor(value: string) {
    super(value, '=');
    assertValue(value);
  }

  /** @internal */
  // @implements SEC-1, COND-8
  compile(_params: unknown[], key?: string): string {
    if (key) {
      return atPlaceholder(key, String(this.value)) ?? `${key} ${this.operator} ${this.value}`;
    }
    return String(this.value);
  }
}

/** Is `value` the default of the column (`dbImmediate('DEFAULT')`)? A row leaves such a column out: SQLite has no word for it. @internal */
// @implements CRUD-1, COND-8
export const isDefault = (value: unknown): boolean => value instanceof DBImmediateValue && value.value === 'DEFAULT';

/** The current time, as the database writes it. @internal */
// @implements COND-8
export class DBNowValue extends DBImmediateValue {
  // @implements COND-8
  constructor() {
    super('NOW()');
  }

  /** @internal */
  // @implements COND-8
  override compile(_params: unknown[], key?: string, formatter?: SqlCastFormatter): string {
    const now = formatter?.now ?? this.value;
    return key ? (atPlaceholder(key, String(now)) ?? `${key} = ${now}`) : String(now);
  }
}

/**
 * A value spliced INTO an immediate SQL text (a {@link DBImmediateValue} the driver helpers build) is part
 * of the statement, so it must be encoded for the statement's lexical rules. These two are the rules the
 * helpers share.
 */

/**
 * The content of a standard SQL string literal (`'…'`): every `'` doubled. Complete for SQLite and for
 * PostgreSQL (standard_conforming_strings, the default since 9.1). NOT for MySQL, whose default sql_mode
 * also reads `\` as an escape. @internal
 */
// @implements SEC-1
export function escapeSqlQuotes(text: string): string {
  return text.replace(/'/g, "''");
}

/**
 * A number rendered inline as SQL text: only a finite `number` may reach it. A request value is a string
 * at run time whatever the `number` type says, and spliced as text it becomes SQL. @internal
 */
// @implements SEC-1
export function numberText(value: unknown, what: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${what} must be a finite number (got ${typeof value})`);
  }
  return String(value);
}

/** The one of `words` that `value` is, in letters of either case. @internal */
// @implements SEC-1, SEC-3
export function wordText(value: unknown, words: readonly string[], what: string): string {
  const word = typeof value === 'string' ? words.find((w) => w.toLowerCase() === value.toLowerCase()) : undefined;
  if (word === undefined) throw new TypeError(`${what} must be one of ${words.join(', ').toLowerCase()}`);
  return word;
}

/**
 * What a SQL text holds that a `?` in it is not a placeholder of, then the placeholder itself: an escape
 * string (`E'…'`, where `\` escapes), a string, a quoted name (`"…"`, `` `…` ``), a line or block comment
 * and a dollar-quoted string (`$tag$ … $tag$`). An opener that is never closed is an ordinary character.
 */
// @implements SQL-1
export const TEXT_OR_PLACEHOLDER =
  /(?<![\w$])[eE]'(?:[^'\\]|\\[\s\S]|'')*'|'[^']*'|"[^"]*"|`[^`]*`|--[^\n]*|\/\*[\s\S]*?\*\/|(?<![\w$])\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$|\?/g;


/** The lists `sql` got as values of an interpolated list: each stands where one value is taken. @internal */
// @implements SQL-2
export const nestedLists = new WeakSet<object>();

/** `list`, marked as one of {@link nestedLists} on a copy of it. @internal */
// @implements SQL-2
export function nestedList(list: readonly unknown[]): unknown[] {
  const one = [...list];
  nestedLists.add(one);
  return one;
}

/** A table that is not the one of the statement, with the declared SQL types of its columns. @internal */
export interface OtherTable {
  readonly table: string;
  readonly columnTypes: Readonly<Record<string, string>>;
}

/** The words of a condition that name no column. */
// @implements SQL-2
const CONDITION_WORDS = new Set(['AND', 'OR', 'NOT', 'IN', 'BETWEEN', 'LIKE', 'ILIKE', 'IS', 'NULL', 'ESCAPE', 'ANY', 'ALL', 'SIMILAR', 'TO', 'TRUE', 'FALSE', 'EXISTS']);

/** The names in the text of a condition, without the table that one is written with: its columns, and any function. @internal */
// @implements SQL-2
export function conditionNames(text: string): string[] {
  const words = text.replace(/'(?:[^']|'')*'/g, '').replace(/\b\w+\./g, '').match(/[A-Za-z_]\w*/g) ?? [];
  return words.filter((word) => !CONDITION_WORDS.has(word.toUpperCase()));
}

/** Is a list one value of the SQL type: an array type or JSON. @internal */
// @implements SEC-1, COND-8
export const typeHoldsList = (sqlType: string): boolean => /\[\]$|^jsonb?$/i.test(sqlType);

/** The column of `table` that `ref` (`c`, `t.c`) names; none where it is one of another table. @internal */
// @implements SQL-2, COND-14
export function ownColumn(ref: string, table: string): string | undefined {
  const dot = ref.lastIndexOf('.');
  const of = ref.slice(0, Math.max(dot, 0));
  return dot < 0 || of === table || table.endsWith(`.${of}`) ? ref.slice(dot + 1) : undefined;
}

/** A list (also an argument list of generated code) or an object where one value is taken is refused, unless the column holds them. @internal */
// @implements SQL-2, COND-8
export function refuseList(v: unknown, text: string | undefined, formatter?: SqlCastFormatter): void {
  // A value of no object is no list, no object and no SQL: a long list of them costs its type checks alone.
  if (typeof v !== 'object' && typeof v !== 'function') return;
  assertValue(v, text);
  const argument = (v as { isList?: boolean } | null)?.isList === true;
  if ((argument || isListOrObject(v)) && formatter?.holdsList?.(text ?? '', !argument && !Array.isArray(v)) !== true) assertOneValue(argument ? [] : v, text);
}

/** The SQL of a token that stands where one value is: a list or a condition is none. @internal */
// @implements SQL-2, COND-8
export function valueSql(token: DBToken, params: unknown[], formatter?: SqlCastFormatter): string {
  if (token instanceof DBArrayValue || token instanceof DBCastArray || token instanceof DBTupleIn || token instanceof DBSubquery || token instanceof DBExists || (token instanceof DBCast && Array.isArray(token.value))) {
    throw new NotAValue("a list is no value of a column (in 'dbIn()')");
  }
  return token.compile(params, undefined, formatter);
}

/** A key that has one `?` takes the SQL of a value there: `col = ?` given `dbRaw(…)`. */
// @implements SQL-1, COND-8
function atPlaceholder(key: string, sql: string): string | undefined {
  return splitAtPlaceholders(key).length === 2 ? replacePlaceholders(key, () => sql) : undefined;
}

/**
 * `text` with every placeholder replaced: the one reading of which `?` is a placeholder, for the conditions
 * that bind values, the PostgreSQL `$N` render and the assembly of nested statements alike. The other
 * runtimes port it; `conformance/vectors/placeholders.tsv` holds what all five agree on. @internal
 */
// @implements SQL-1, COND-2, SQL-1-1
export function replacePlaceholders(text: string, replace: () => string): string {
  return text.replace(TEXT_OR_PLACEHOLDER, (part) => (part === '?' ? replace() : part));
}

/** `text` cut at its placeholders: one more piece than there are placeholders. @internal */
// @implements SQL-1
export function splitAtPlaceholders(text: string): string[] {
  if (!text.includes('?')) return [text];
  const pieces: string[] = [];
  let start = 0;
  for (const match of text.matchAll(TEXT_OR_PLACEHOLDER)) {
    if (match[0] !== '?') continue;
    pieces.push(text.slice(start, match.index));
    start = match.index + 1;
  }
  pieces.push(text.slice(start));
  return pieces;
}

/** What stands between the column of a condition and its `?`, at the end of the text before it, and at the start of the one after it. */
// @implements COND-2, COND-12
const COLUMN_BEFORE = /((?:[`"]?[\p{L}_][\p{L}\p{N}_$]*[`"]?\.)*)[`"]?([\p{L}_][\p{L}\p{N}_$]*)[`"]?\s*(?:(<=>|<>|!=|=)|<=|>=|<|>|(?:NOT\s+)?(?:(I?LIKE)|(BETWEEN)|(IN)\s*\())\s*$/iu;
// @implements COND-2, COND-12
const COLUMN_AFTER = /^\s*(?:(<=>|<>|!=|=)|<=|>=|<|>)\s*((?:[`"]?[\p{L}_][\p{L}\p{N}_$]*[`"]?\.)*)[`"]?([\p{L}_][\p{L}\p{N}_$]*)/u;

/**
 * What binds before a comparison does, at the end of the text before a column or a value, and at the start of the one after it: an
 * operator, a cast of PostgreSQL (`?::bigint`), whose `::` a type follows, which is no column (`at::date`, `n::character varying`),
 * and what makes the name before it a function or a type (`now()`, `date '2026-01-02'`).
 */
// @implements COND-2, COND-12
const OPERATOR_BEFORE = /(?:[-+*/%|&^~#@]|::(?:\s*(?:bit|character|double|national|time|timestamp|with|without)\b)*|\b(?:DIV|MOD))\s*$/i;
// @implements COND-2, COND-12
const OPERATOR_AFTER = /^\s*(?:[-+*/%|&^#@(']|::|\b(?:DIV|MOD)\b)/i;

/** The `?`s of a condition: how many there are, and what is compared with those up to `end`, and how, where the text says it. */
export interface Compared {
  readonly count: number;
  readonly runs: readonly { readonly name: string | undefined; /** What qualifies the name, with its `.`. */ readonly of: string; readonly use: Use; readonly end: number }[];
}

/** Is the place `at` of `text` in a subquery? A name without a table is there a column of what the subquery reads. */
// @implements COND-2, COL-4
function inSubquery(text: string, at: number): boolean {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    if (text[i] === ')') depth++;
    else if (text[i] === '(' && depth > 0) depth--;
    else if (text[i] === '(' && SUBQUERY.test(text.slice(i, i + 40))) return true;
  }
  return false;
}
const SUBQUERY = /\(\s*(?:SELECT|WITH)\b/i;

/** What was read of the short texts. An application has few of these; the oldest go first. */
// @implements COND-2, COND-12
const COMPARED = new Map<string, Compared>();

/** The column each `?` of the condition `text` is compared with. @internal */
// @implements COND-2, COND-12
export function comparedWith(text: string): Compared {
  const known = COMPARED.get(text);
  if (known !== undefined) return known;
  // A `?` in a string, a name or a comment is no placeholder
  const mark = /['"`$]|--|\/\*/.test(text) ? '\0' : '?';
  const read = mark === '?' ? text : replacePlaceholders(text, () => mark);
  const runs: { name: string | undefined; of: string; use: Use; end: number }[] = [];
  // Without what is in quotes, which can hold a parenthesis
  const nested = SUBQUERY.test(read) ? read.replace(/'(?:[^']|'')*'|"[^"]*"|`[^`]*`/g, (quoted) => ' '.repeat(quoted.length)) : undefined;
  let count = 0;
  let between = false;
  for (let start = 0, at = read.indexOf(mark); at >= 0; start = at + 1, at = read.indexOf(mark, start)) {
    const last = runs[runs.length - 1];
    count++;
    const rest = read[at + 1] === ',' || read[at + 1] === ')' ? '' : read.slice(at + 1, at + 200);
    const cast = rest !== '' && OPERATOR_AFTER.test(rest);
    // The next one of a list is of the column of the one before it: `, ` is how sql() writes one
    if (last !== undefined && !cast && at - start === 2 && read.startsWith(', ', start)) {
      last.end = count;
      continue;
    }
    const before = read.slice(Math.max(start, at - 200), at);
    if (last !== undefined && !cast && (between ? /^\s*AND\s*$/i : /^\s*,\s*$/).test(before)) {
      last.end = count;
      between = false;
      continue;
    }
    const found = COLUMN_BEFORE.exec(before);
    between = found?.[5] !== undefined;
    const after = found === null ? COLUMN_AFTER.exec(rest) : null;
    const use = found?.[4] !== undefined ? 'like' : found?.[6] !== undefined ? 'list' : (found?.[3] ?? after?.[1]) !== undefined ? 'equal' : 'range';
    // A column or a value that an operator takes first is a part of what is compared
    const alone = found !== null ? !cast && !OPERATOR_BEFORE.test(before.slice(0, found.index)) : after !== null && !OPERATOR_BEFORE.test(before) && !OPERATOR_AFTER.test(rest.slice(after[0].length));
    const of = (found?.[1] ?? after?.[2] ?? '').replace(/[`"]/g, '');
    runs.push({ name: alone && (of !== '' || nested === undefined || !inSubquery(nested, at)) ? (found?.[2] ?? after?.[3]) : undefined, of, use, end: count });
  }
  const compared = { count, runs };
  if (text.length > 300) return compared;
  if (COMPARED.size >= 1000) COMPARED.delete(COMPARED.keys().next().value!);
  COMPARED.set(text, compared);
  return compared;
}

/** {@link TEXT_OR_PLACEHOLDER}, and a numbered placeholder of PostgreSQL (`$1`). */
// @implements RAW-2, GEN-19
const TEXT_OR_NUMBER = new RegExp(`${TEXT_OR_PLACEHOLDER.source}|(?<![\\w$])\\$(\\d+)`, 'g');

/** How many values `text` takes. On PostgreSQL one that numbers its placeholders takes as many as the largest number, each once, whatever their order. @internal */
// @implements RAW-2, GEN-19
export function valuesTaken(text: string, numbered: boolean): number {
  const marks = splitAtPlaceholders(text).length - 1;
  return numbered ? [...text.matchAll(TEXT_OR_NUMBER)].reduce((most, m) => Math.max(most, Number(m[2] ?? 0)), marks) : marks;
}

/** What binds no tighter than AND in some dialect (`||` is OR on MySQL). */
// @implements COND-3, COND-7
const LOOSER_THAN_AND = /\b(?:OR|XOR)\b|\|\|/i;

/**
 * Whether `sql` is ONE `( … )` group. A parenthesis in a literal, a quoted name or a comment is not
 * syntax, so a text that may hold one is never reported as a group.
 */
// @implements COND-3, COND-7
function isOneGroup(sql: string): boolean {
  if (!sql.startsWith('(') || /['"`\\$#]|--|\/\*/.test(sql)) return false;
  let depth = 0;
  for (let i = 0; i < sql.length; i++) {
    if (sql[i] === '(') depth++;
    else if (sql[i] === ')' && --depth === 0) return i === sql.length - 1;
  }
  return false;
}

/**
 * A predicate as an operand of AND / OR — parenthesized when the operator it is joined with would split an
 * OR inside it. An extra pair of parentheses changes nothing and a missing one changes the rows, so the
 * text is left as written only when it certainly needs no group. @internal
 */
// @implements COND-3, COND-7
export function asOperand(sql: string): string {
  return LOOSER_THAN_AND.test(sql) && !isOneGroup(sql.trim()) ? `(${sql})` : sql;
}

// ============================================
// DBNullValue - NULL value
// ============================================

/**
 * Represents SQL NULL for IS NULL conditions.
 * 
 */
// @implements COND-8
export class DBNullValue extends DBImmediateValue {
  /** @internal */
  // @implements COND-8
  constructor() {
    super('NULL');
    this.operator = 'IS';
  }

  /** @internal */
  // @implements COND-8
  compile(_params: unknown[], key?: string): string {
    if (key) {
      return `${key} IS NULL`;
    }
    return 'NULL';
  }
}

// ============================================
// DBNotNullValue - NOT NULL value
// ============================================

/**
 * Represents SQL NOT NULL for IS NOT NULL conditions.
 * 
 */
// @implements COND-8
export class DBNotNullValue extends DBImmediateValue {
  /** @internal */
  // @implements COND-8
  constructor() {
    super('NOT NULL');
    this.operator = 'IS';
  }

  /** @internal */
  // @implements COND-8
  compile(_params: unknown[], key?: string): string {
    if (key) {
      return `${key} IS NOT NULL`;
    }
    return 'NOT NULL';
  }
}

// ============================================
// DBBoolValue - Boolean value
// ============================================

/**
 * Represents SQL TRUE or FALSE literal.
 * 
 */
// @implements COND-8
export class DBBoolValue extends DBImmediateValue {
  /** @internal */
  // @implements COND-8
  constructor(value: boolean) {
    super(value ? 'TRUE' : 'FALSE');
  }
}

// ============================================
// DBArrayValue - Array value (for IN clause)
// ============================================

/**
 * Represents an array of values for IN clause.
 * 
 */
// @implements COND-8, CRUD-7
export class DBArrayValue extends DBToken {
  /** @internal */
  // @implements COND-8
  constructor(values: unknown[]) {
    super(values, 'IN');
  }

  /** @internal */
  // @implements COND-8, SQL-2, COND-10-1
  compile(params: unknown[], key?: string, formatter?: SqlCastFormatter): string {
    return memberOf(key, this.value as unknown[], params, formatter);
  }
}

// @implements SQL-2
const IN_LIST = /^([\s\S]+?)\s+(NOT\s+)?IN\s*\(\s*\?\s*\)$/i;

/** `ref IN (?)`, `ref NOT IN (?)`: what a condition's text compares with its list. @internal */
// @implements SQL-2
export function listOf(text: string): { ref: string; not: boolean } | undefined {
  const m = IN_LIST.exec(text);
  return m === null ? undefined : { ref: m[1], not: m[2] !== undefined };
}

/**
 * The condition that a column has one of `values`: `key` is the column, or the text of the condition with a `?` for the
 * list. An empty one holds for no row, `NOT IN` included. @internal
 */
// @implements SQL-2, COND-10-1
export function memberOf(key: string | undefined, values: readonly unknown[], params: unknown[], formatter?: SqlCastFormatter, cast?: string): string {
  if (holdsSkip(values)) throw skipAsValue(`an item of the list${key === undefined ? '' : ` of ${key}`}`);
  // A list where one value is taken is refused, unless the column holds lists: mysql2 would write it as its values.
  for (const v of values) refuseList(v, key, formatter);
  const text = key !== undefined && splitAtPlaceholders(key).length > 1;
  if (values.length === 0) return text ? replacePlaceholders(key, () => 'NULL') : '1 = 0';
  const list = text ? listOf(key) : key === undefined ? undefined : { ref: key, not: false };
  // A list that holds SQL (`dbRaw`, `dbNow`) is written element by element: the SQL where it stands, `?` for each value.
  const written = values.some((v) => v instanceof DBToken);
  const member = list === undefined || written ? undefined : formatter?.member?.(list.ref, values, cast, list.not);
  if (member !== undefined) {
    append(params, member.params);
    return member.sql;
  }
  // More is written after the list, or around it.
  const exact = text && list === undefined && !written ? formatter?.exactly?.(key, [values]) : undefined;
  if (exact !== undefined && exact.text !== key) {
    append(params, exact.values);
    return exact.text;
  }
  const placeholder = cast === undefined ? '?' : (formatter ?? defaultFormatter)('?', cast);
  const asType = (sql: string): string => (cast === undefined ? sql : (formatter ?? defaultFormatter)(`(${sql})`, cast));
  const all = values.map((v) => (v instanceof DBToken ? asType(valueSql(v, params, formatter)) : (params.push(v), placeholder))).join(', ');
  if (key === undefined) return `(${all})`;
  return text ? replacePlaceholders(key, () => all) : `${key} IN (${all})`;
}

/** The list `value` (or the token of one) of a condition on a column of another table than the statement's: it is written by the types of that one. @internal */
// @implements SQL-2, COND-10-1
export class DBListOfTable extends DBToken {
  // @implements SQL-2
  constructor(value: readonly unknown[] | DBToken, private readonly of: OtherTable) {
    super(value, 'IN');
  }

  /** @internal */
  // @implements SQL-2, COND-10-1
  compile(params: unknown[], key?: string, formatter?: SqlCastFormatter): string {
    const own = formatter?.on?.(this.of.table, this.of.columnTypes) ?? formatter;
    return this.value instanceof DBToken ? this.value.compile(params, key, own) : memberOf(key, this.value as readonly unknown[], params, own);
  }
}

// ============================================
// DBDynamicValue - Dynamic value (function calls etc.)
// ============================================

/**
 * Represents a dynamic SQL expression with parameters.
 * Useful for database functions with runtime parameters.
 * 
 */
// @implements SEC-1
export class DBDynamicValue extends DBToken {
  /** @internal */
  func: string;
  /** @internal */
  values: unknown[];

  /** @internal */
  // @implements SEC-1
  constructor(func: string, values: unknown[] = []) {
    super(null, '=');
    assertValue(values);
    this.func = func;
    this.values = values;
  }

  /** @internal */
  // @implements SEC-1
  compile(params: unknown[], key?: string): string {
    // Push values to params (? placeholders in func are used directly)
    for (const val of this.values) {
      params.push(val);
    }

    if (key) {
      return atPlaceholder(key, this.func) ?? `${key} ${this.operator} ${this.func}`;
    }
    return this.func;
  }
}

// ============================================
// DBRawValue - Raw SQL expression
// ============================================

/**
 * Represents a raw SQL expression for SET clauses.
 * Use for expressions like incrementing counters.
 * 
 */
// @implements SEC-1
export class DBRawValue extends DBImmediateValue {
  /** @internal */
  // @implements SEC-1
  constructor(sql: string) {
    super(sql);
  }

  /** @internal */
  // @implements SEC-1
  compile(_params: unknown[], key?: string): string {
    if (key) {
      return atPlaceholder(key, String(this.value)) ?? `${key} = ${this.value}`;
    }
    return String(this.value);
  }
}

// ============================================
// DBTupleIn - Composite key IN clause
// ============================================

/**
 * Represents a composite key IN clause: (col1, col2) IN ((v1, v2), (v3, v4), ...)
 * 
 * @internal
 */
// @implements REL-1, REL-2
export class DBTupleIn extends DBToken {
  /** @internal */
  columns: string[];
  /** @internal */
  tuples: unknown[][];

  /** @internal */
  // @implements REL-1, REL-2
  constructor(columns: string[], tuples: unknown[][], private readonly of?: readonly (OtherTable | undefined)[]) {
    super(null, 'IN');
    assertValue(tuples);
    this.columns = columns;
    this.tuples = tuples;
  }

  /** @internal */
  // @implements REL-1-1, SQL-2
  compile(params: unknown[], _key?: string, formatter?: SqlCastFormatter): string {
    if (this.tuples.length === 0) {
      // Empty tuples - always false condition
      return '1 = 0';
    }
    // One parameter for the list takes a value of each column, no symbol (SKIP) and no list (which
    // PostgreSQL would spread into the values of the other tuples): any other list is
    // written value by value, for the database or its driver to take or refuse
    let one = formatter?.tuples !== undefined;
    for (const tuple of this.tuples) {
      if (tuple.length !== this.columns.length) one = false;
      for (let i = 0; i < tuple.length; i++) {
        const v = tuple[i];
        if (typeof v === 'symbol') one = false;
        else if (typeof v === 'object' || typeof v === 'function') {
          refuseList(v, this.columns[i], formatter);
          if (v instanceof DBToken || Array.isArray(v)) one = false;
        }
      }
    }
    const member = one ? formatter?.tuples?.(this.columns, this.tuples, this.of) : undefined;
    if (member !== undefined) {
      append(params, member.params);
      return member.sql;
    }

    const tuplePlaceholders = this.tuples.map(tuple => {
      const placeholders = tuple.map(val => {
        if (val instanceof DBToken) return valueSql(val, params, formatter);
        params.push(val);
        return '?';
      });
      return `(${placeholders.join(', ')})`;
    });

    return `(${(formatter?.keyColumns?.(this.columns, this.of) ?? this.columns).join(', ')}) IN (${tuplePlaceholders.join(', ')})`;
  }
}

// ============================================
// Factory functions for convenience
// ============================================

/**
 * Create a NULL value
 */
// @implements COND-8
export function dbNull(): DBNullValue {
  return new DBNullValue();
}

/**
 * Create a NOT NULL value
 */
// @implements COND-8
export function dbNotNull(): DBNotNullValue {
  return new DBNotNullValue();
}

/**
 * Create a boolean TRUE value
 */
// @implements COND-8
export function dbTrue(): DBBoolValue {
  return new DBBoolValue(true);
}

/**
 * Create a boolean FALSE value
 */
// @implements COND-8
export function dbFalse(): DBBoolValue {
  return new DBBoolValue(false);
}

/**
 * The current time of the database (`NOW()`; `CURRENT_TIMESTAMP` on SQLite), to write or to compare with
 */
// @implements COND-8
export function dbNow(): DBImmediateValue {
  return new DBNowValue();
}

/**
 * Create an array value for IN clause
 */
// @implements COND-8
export function dbIn(values: unknown[]): DBArrayValue {
  return new DBArrayValue(values);
}

/**
 * Create a dynamic value (function call with parameters)
 */
// @implements SEC-1
export function dbDynamic(func: string, values: unknown[] = []): DBDynamicValue {
  return new DBDynamicValue(func, values);
}

/**
 * Create a raw SQL expression
 */
// @implements SEC-1
export function dbRaw(sql: string): DBRawValue {
  return new DBRawValue(sql);
}

/**
 * Create an immediate value (literal, no binding)
 */
// @implements SEC-1
export function dbImmediate(value: string): DBImmediateValue {
  return new DBImmediateValue(value);
}

// ============================================
// DBCast - Type cast value for SQL
// ============================================

/**
 * Default formatter - applies PostgreSQL-style cast.
 * @internal
 */
// @implements COND-8
const defaultFormatter: SqlCastFormatter = (placeholder, sqlType) => `${placeholder}::${sqlType}`;

/**
 * Represents a value that should be cast to a specific SQL type.
 * The actual cast format depends on the formatter passed at compile time.
 * 
 */
// @implements COND-8
export class DBCast extends DBToken {
  /** The SQL type to cast to (e.g., 'uuid', 'jsonb', 'text[]') @internal */
  readonly sqlType: string;

  /** @internal */
  // @implements COND-8
  constructor(value: unknown, sqlType: string, operator: string = '=') {
    super(value, operator);
    assertValue(value);
    this.sqlType = sqlType;
  }

  /**
   * Compile to SQL fragment with type cast
   * @param params - Parameter array to append values
   * @param key - Column name (optional)
   * @param formatter - Optional function to format placeholder with cast (driver-specific)
   * @internal
   */
  // @implements COND-8
  compile(params: unknown[], key?: string, formatter?: SqlCastFormatter): string {
    const format = formatter ?? defaultFormatter;
    // A list or an object that is not one value of the type would be compared as text, or as each of its values: other rows, without an error.
    if (!typeHoldsList(this.sqlType) || (formatter?.spreadsIn === true && Array.isArray(this.value))) assertOneValue(this.value, key ?? 'dbCast()');
    // SQL to cast (`dbRaw`) is written inside the cast; a value is bound.
    const sql = [DBImmediateValue, DBDynamicValue, DBCast, DBArrayValue, DBCastArray, DBTupleIn, DBSubquery, DBExists].some((kind) => this.value instanceof kind);
    const inner = this.value instanceof DBToken ? valueSql(this.value, params, formatter) : (params.push(this.value), '?');
    const placeholder = format(sql ? `(${inner})` : inner, this.sqlType);
    if (!key) return placeholder;
    return splitAtPlaceholders(key).length > 1 ? replacePlaceholders(key, () => placeholder) : `${key} ${this.operator} ${placeholder}`;
  }
}

/**
 * Represents an array of values for IN clause with type cast.
 * 
 */
// @implements COND-8
export class DBCastArray extends DBToken {
  /** The SQL type to cast to @internal */
  readonly sqlType: string;

  /** @internal */
  // @implements COND-8
  constructor(values: unknown[], sqlType: string) {
    super(values, 'IN');
    this.sqlType = sqlType;
  }

  /**
   * Compile to SQL fragment
   * @param params - Parameter array to append values
   * @param key - Column name (optional)
   * @param formatter - Optional function to format placeholder with cast (driver-specific)
   * @internal
   */
  // @implements COND-8
  compile(params: unknown[], key?: string, formatter?: SqlCastFormatter): string {
    return memberOf(key, this.value as unknown[], params, formatter, this.sqlType);
  }
}

/**
 * Create a type-cast value
 * 
 * @param value - The value to cast
 * @param sqlType - The SQL type to cast to (e.g., 'uuid', 'jsonb')
 * @param operator - The comparison operator (default: '=')
 */
// @implements COND-8
export function dbCast(value: unknown, sqlType: string, operator: string = '='): DBCast {
  return new DBCast(value, sqlType, operator);
}

/**
 * Create a type-cast UUID value
 * 
 * @param value - The UUID string value
 * @param operator - The comparison operator (default: '=')
 */
// @implements COND-8
export function dbUuid(value: string, operator: string = '='): DBCast {
  return new DBCast(value, 'uuid', operator);
}

/**
 * Create a type-cast array for IN clause
 * 
 * @param values - Array of values
 * @param sqlType - The SQL type to cast each value to
 */
// @implements COND-8
export function dbCastIn(values: unknown[], sqlType: string): DBCastArray {
  return new DBCastArray(values, sqlType);
}

/**
 * Create a type-cast UUID array for IN clause
 * 
 * @param values - Array of UUID strings
 */
// @implements COND-8
export function dbUuidIn(values: string[]): DBCastArray {
  return new DBCastArray(values, 'uuid');
}

/**
 * Create a composite key IN clause
 * 
 * @param columns - Array of column names
 * @param tuples - Array of value tuples (each tuple matches the columns)
 * @returns DBTupleIn instance
 * 
 * @internal
 */
// @implements REL-1, REL-2
export function dbTupleIn(columns: string[], tuples: unknown[][]): DBTupleIn {
  return new DBTupleIn(columns, tuples);
}

// ============================================
// DBParentRef - Parent table column reference (for correlated subqueries)
// ============================================

/** 
 * Column reference interface (compatible with Column type)
 * @internal
 */
// @implements COND-5
export interface ColumnRef {
  /** @internal */
  columnName: string;
  /** @internal */
  tableName: string;
  /** @internal */
  family?: Family;
}

/**
 * Parent table column reference for correlated subqueries.
 * Use this to reference a column from the outer query inside a subquery.
 * Outputs as table.column format for unambiguous references.
 * 
 */
// @implements COND-5
export class DBParentRef extends DBToken {
  /** The parent column name @internal */
  readonly columnName: string;
  /** The parent table name @internal */
  readonly tableName: string;
  /** The family the parent column is declared with @internal */
  readonly family?: Family;

  /** @internal */
  // @implements COND-5
  constructor(column: ColumnRef) {
    super(null, '=');
    this.columnName = column.columnName;
    this.tableName = column.tableName;
    this.family = column.family;
  }

  /**
   * Compile to SQL - returns table.column format
   * @internal
   */
  // @implements COND-5
  compile(_params: unknown[], _key?: string): string {
    return `${this.tableName}.${this.columnName}`;
  }
}

/**
 * Create a parent table column reference for correlated subqueries.
 * 
 * @param column - The column from the parent (outer) query (type-safe Column reference)
 * @returns DBParentRef instance
 */
// @implements COND-5
export function parentRef(column: ColumnRef): DBParentRef {
  return new DBParentRef(column);
}

// ============================================
// DBSubquery - Subquery for IN/NOT IN conditions
// ============================================

/** 
 * Subquery condition info for building SQL
 * @internal
 */
// @implements COND-5
export interface SubqueryCondition {
  column: ColumnRef;
  /** @internal */
  value: unknown;
  /** The declared SQL types of the columns of the model `column` is of, where `value` is a list, an object or a token. @internal */
  columnTypes?: Readonly<Record<string, string>>;
  /** Its columns of a type that the declaration does not say. @internal */
  uncast?: ReadonlySet<string>;
}

/** The WHERE of a subquery on `table`, `''` without conditions. Each is written by the types of its own model's columns, not of the model the statement is on. */
// @implements COND-5, SQL-2, SEC-1
function subqueryWhere(table: string, conditions: readonly SubqueryCondition[], params: unknown[], formatter?: SqlCastFormatter): string {
  if (conditions.length === 0) return '';
  const whereParts = conditions.map(({ column, value, columnTypes, uncast }) => {
    const colRef = `${column.tableName}.${column.columnName}`;
    const own = columnTypes === undefined ? formatter : formatter?.on?.(table, columnTypes, uncast) ?? formatter;
    // A correlated subquery names a column of the statement it is in.
    if (value instanceof DBParentRef) return `${colRef} = ${value.compile(params)}`;
    if (value instanceof DBToken) return value.compile(params, colRef, own);
    if (value === null) return `${colRef} IS NULL`;
    if (Array.isArray(value)) return memberOf(colRef, value, params, own);
    refuseList(value, colRef, own);
    params.push(value);
    return `${colRef} = ?`;
  });
  return ` WHERE ${whereParts.map(asOperand).join(' AND ')}`;
}

/**
 * Subquery value for IN/NOT IN conditions.
 * Supports both single and composite key subqueries.
 * Uses table.column format for unambiguous column references.
 * 
 */
// @implements COND-5
export class DBSubquery extends DBToken {
  /** @internal */
  // @implements COND-5
  constructor(
    /** Parent columns to match (single or composite key) - accepts Column type directly */
    public readonly parentColumns: ColumnRef[],
    /** Target table name for subquery */
    public readonly tableName: string,
    /** Columns to SELECT in subquery (must match parentColumns length) - accepts Column type directly */
    public readonly selectColumns: ColumnRef[],
    /** WHERE conditions for subquery */
    public readonly conditions: SubqueryCondition[],
    /** Operator: IN or NOT IN */
    public readonly subqueryOperator: 'IN' | 'NOT IN' = 'IN'
  ) {
    super(null, subqueryOperator);
  }

  /** Format column as table.column @internal */
  // @implements COND-5
  private formatColumn(col: ColumnRef): string {
    return `${col.tableName}.${col.columnName}`;
  }

  /**
   * Compile to SQL with parameter binding
   * @internal
   */
  // @implements COND-5
  compile(params: unknown[], _key?: string, formatter?: SqlCastFormatter): string {
    const whereClause = subqueryWhere(this.tableName, this.conditions, params, formatter);
    const selectClause = this.selectColumns.map(c => this.formatColumn(c)).join(', ');
    const subquery = `SELECT ${selectClause} FROM ${this.tableName}${whereClause}`;

    // Single column vs composite key
    if (this.parentColumns.length === 1) {
      return `${this.formatColumn(this.parentColumns[0])} ${this.subqueryOperator} (${subquery})`;
    } else {
      // Composite key: (table.col1, table.col2) IN (SELECT ...)
      const parentColList = this.parentColumns.map(c => this.formatColumn(c)).join(', ');
      return `(${parentColList}) ${this.subqueryOperator} (${subquery})`;
    }
  }
}

// ============================================
// DBExists - EXISTS/NOT EXISTS subquery condition
// ============================================

/**
 * EXISTS or NOT EXISTS subquery condition.
 * Uses table.column format for unambiguous column references.
 * 
 */
// @implements COND-5
export class DBExists extends DBToken {
  /** @internal */
  // @implements COND-5
  constructor(
    /** Target table name for subquery */
    public readonly tableName: string,
    /** WHERE conditions for subquery - accepts Column type directly */
    public readonly conditions: SubqueryCondition[],
    /** If true, use NOT EXISTS instead of EXISTS */
    public readonly notExists: boolean = false
  ) {
    super(null, notExists ? 'NOT EXISTS' : 'EXISTS');
  }

  /**
   * Compile to SQL with parameter binding
   * @internal
   */
  // @implements COND-5
  compile(params: unknown[], _key?: string, formatter?: SqlCastFormatter): string {
    const whereClause = subqueryWhere(this.tableName, this.conditions, params, formatter);
    const subquery = `SELECT 1 FROM ${this.tableName}${whereClause}`;

    return `${this.operator} (${subquery})`;
  }
}


/**
 * Generate LIKE pattern string: `\` before each `%`, `_` and `\`, then `%` before it when `front` and after it when
 * `back`. On SQLite the condition must name the escape character: [sql`${User.name} LIKE ? ESCAPE '\\'`, pattern]
 */
// @implements COND-4
export function makeLikeString(src: string, front: boolean = true, back: boolean = true): string {
  const escaped = src.replace(/[%_\\]/g, '\\$&');
  return `${front ? '%' : ''}${escaped}${back ? '%' : ''}`;
}
