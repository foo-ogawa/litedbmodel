/**
 * Which values a column takes, by the type it is declared with. A value of any other type fails before a statement is sent:
 * nothing is converted, and nothing is left to what the database makes of a value of another type. This table is the one
 * place that says so, for `DBModel` and for the code generated from it.
 */
import { assertValue, NotAValue } from './one-value';

/**
 * What a value is. `whole` is a number that holds an integer exactly (up to 2^53), `number` any other finite one, `numeral`
 * a text that writes a number, `time` a `Date` and `noTime` an invalid one.
 */
// @implements COL-4
export type ValueKind = 'text' | 'numeral' | 'integer' | 'whole' | 'number' | 'infinite' | 'nan' | 'boolean' | 'time' | 'noTime' | 'bytes' | 'object' | 'list';

/** What is done with a value: it is written, or compared with the column. `key` names a row, as `findById` and `updateMany` do. */
// @implements COL-4
export type Use = 'write' | 'equal' | 'list' | 'tuple' | 'range' | 'like' | 'key';

// @implements COL-4
interface Taken {
  readonly takes: readonly ValueKind[];
  readonly uses: readonly Use[];
  /** The column holds a list, and `takes` are its elements. */
  readonly list?: true;
  /** What to do in place of a use the column is not for. */
  readonly instead?: string;
  /** The databases that can compare the column; each of them when there is none. */
  readonly comparedOn?: string;
}

const ORDERED = ['write', 'equal', 'list', 'tuple', 'range', 'key'] as const;
const LIST = { uses: ['write', 'equal', 'list'], list: true, comparedOn: 'postgres' } as const;

/** Of each `@column` family: the values it takes, and what may be done with them. */
// @implements COL-3, COL-4, COL-10, COND-12
export const VALUE_TYPES = {
  text: { takes: ['text'], uses: [...ORDERED, 'like'] },
  uuid: { takes: ['text'], uses: ORDERED },
  bigint: { takes: ['integer', 'whole'], uses: ORDERED },
  float: { takes: ['whole', 'number', 'infinite', 'nan'], uses: ORDERED },
  decimal: { takes: ['numeral', 'integer'], uses: ORDERED },
  boolean: { takes: ['boolean'], uses: ['write', 'equal', 'list', 'tuple', 'key'] },
  datetime: { takes: ['text', 'time'], uses: ORDERED },
  date: { takes: ['text'], uses: ORDERED },
  json: { takes: ['text', 'whole', 'number', 'boolean', 'object', 'list'], uses: ['write'], instead: 'compare a value inside the document, or declare a column of texts @column.text()' },
  passthrough: { takes: ['text', 'bytes'], uses: ORDERED },
  stringArray: { ...LIST, takes: ['text'] },
  intArray: { ...LIST, takes: ['integer', 'whole'] },
  bigintArray: { ...LIST, takes: ['integer', 'whole'] },
  numericArray: { ...LIST, takes: ['numeral', 'integer', 'whole', 'number'] },
  booleanArray: { ...LIST, takes: ['boolean'] },
  datetimeArray: { ...LIST, takes: ['text', 'time'] },
} as const satisfies Readonly<Record<string, Taken>>;

/** The `@column` family a column is declared with. */
// @implements COL-1
export type Family = keyof typeof VALUE_TYPES;

/** Does a column of `family` hold a list? */
// @implements COL-1
export const ofLists = (family: Family): boolean => (VALUE_TYPES[family] as Taken).list === true;

/** By family, the `typeof` of the values it takes whichever they are. A column of lists has none: its elements are looked at. */
// @implements COL-4
export const TAKEN_AS_THEY_ARE = Object.fromEntries((Object.entries(VALUE_TYPES) as [Family, Taken][]).map(([family, { takes, list }]) =>
  [family, list ? undefined : takes.includes('text') ? 'string' : takes.includes('integer') ? 'bigint' : takes.includes('boolean') ? 'boolean' : undefined])) as Readonly<Record<Family, string | undefined>>;

/** The numbers a database has no value of in a column of floating-point numbers. */
// @implements COL-3, COL-8
const NOT_HELD: Readonly<Record<string, readonly ValueKind[]>> = { mysql: ['infinite', 'nan'], sqlite: ['nan'] };

const NAMES: Readonly<Record<ValueKind, string>> = {
  text: 'a text', numeral: 'a text of a number', integer: 'a bigint', whole: 'a number', number: 'a number with a fraction, or past 2^53,', infinite: 'an infinite number',
  nan: 'NaN', boolean: 'a boolean', time: 'a Date', noTime: 'an invalid Date', bytes: 'bytes', object: 'an object', list: 'a list',
};
const USES: Readonly<Record<Use, string>> = {
  write: 'written', equal: 'compared', list: 'compared with a list', tuple: 'compared in a list of several columns', range: 'compared by order', like: 'compared by LIKE', key: 'used as a key',
};

/** Does `text` write a number, as a DECIMAL column reads one? The leaves of the other languages port it (`numeral`). */
// @implements COL-4
export const isNumeral = (text: string): boolean => NUMERAL.test(text);
const NUMERAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

/** What `value` is; `undefined` for a function and a symbol, which are no values. */
// @implements COL-4
export function kindOf(value: unknown): ValueKind | undefined {
  switch (typeof value) {
    case 'string': return 'text';
    case 'bigint': return 'integer';
    case 'boolean': return 'boolean';
    case 'number': return Number.isSafeInteger(value) ? 'whole' : Number.isFinite(value) ? 'number' : Number.isNaN(value) ? 'nan' : 'infinite';
    case 'object': return Array.isArray(value) ? 'list' : value instanceof Date ? (Number.isNaN(value.getTime()) ? 'noTime' : 'time') : value instanceof Uint8Array ? 'bytes' : 'object';
    default: return undefined;
  }
}

/** Does a column of `family` take a value of `kind`? A text is a numeral only where it is known to be one: `value` is, or it is an argument that is checked when it is given. */
// @implements COL-4
function takesKind({ takes }: Taken, kind: ValueKind, value: unknown, driver: string | undefined): boolean {
  if (kind === 'text' && !takes.includes('text')) return takes.includes('numeral') && (typeof value !== 'string' || isNumeral(value));
  return takes.includes(kind) && !(driver !== undefined && NOT_HELD[driver]?.includes(kind) === true);
}

/** Fails what is done with a column of `family`, whatever the value. `column` names it. */
// @implements COL-4, COND-1
export function checkUse(family: Family, column: string, use: Use, driver?: string): void {
  const { uses, comparedOn, instead }: Taken = VALUE_TYPES[family];
  if (uses.includes(use) && (use === 'write' || comparedOn === undefined || driver === undefined || comparedOn === driver)) return;
  throw new NotAValue(`a column declared @column.${family}() cannot be ${USES[use]}${driver === undefined || !uses.includes(use) ? '' : ` on ${driver}`} (in '${column}')${instead === undefined ? '' : `: ${instead}`}`);
}

/** What a column takes, in words: each kind of number once. */
// @implements COL-4
const takenBy = ({ takes }: Taken): string => takes.filter((k) => !(takes.includes('number') && ['whole', 'infinite', 'nan'].includes(k))).map((k) => (k === 'number' ? 'a number' : k === 'whole' ? 'a number that is an integer up to 2^53' : NAMES[k])).join(' or ');

/** Fails a value of `kind` that a column of `family` does not take. The failure names the column and the two types, never the value. */
// @implements COL-4, COL-10
export function checkKind(family: Family, column: string, kind: ValueKind | undefined, driver?: string, value?: unknown): void {
  if (kind !== undefined && takesKind(VALUE_TYPES[family], kind, value, driver)) return;
  assertValue(value, column); // what `sql` makes, and a function, say so themselves
  const taken: Taken = VALUE_TYPES[family];
  const what = kind === undefined ? 'a function or a symbol' : kind === 'text' && taken.takes.includes('numeral') ? 'a text that writes no number' : NAMES[kind];
  throw new NotAValue(`${what} is no ${ofLists(family) ? 'element' : 'value'} of a column declared @column.${family}(), which takes ${takenBy(taken)} (in '${column}')`);
}

/** Fails `value`, one value or, of a column of lists, a list, unless a column of `family` takes it. `null` is no value of any type, and each takes it. */
// @implements COL-4, COL-10
export function checkValue(family: Family, column: string, value: unknown, driver?: string): void {
  if (typeof value === TAKEN_AS_THEY_ARE[family] || value === null || value === undefined) return;
  if (!ofLists(family)) return checkKind(family, column, kindOf(value), driver, value);
  if (!Array.isArray(value)) throw new NotAValue(`${NAMES[kindOf(value) ?? 'object']} is no value of a column declared @column.${family}(), which takes a list (in '${column}')`);
  for (const element of value) if (element !== null && element !== undefined) checkKind(family, column, kindOf(element), driver, element);
}

/** A column by its name, and the family it is declared with, where that is known. */
// @implements COL-1
export interface Declared {
  readonly family?: Family;
  readonly columnName: string;
}

/** Fails two columns compared with each other that are declared with different types, and those that cannot be a key. */
// @implements REL-1, COND-5
export function checkKeys(a: Declared, b: Declared): void {
  if (a.family === undefined || b.family === undefined) return;
  checkUse(a.family, a.columnName, 'key');
  checkUse(b.family, b.columnName, 'key');
  if (a.family !== b.family) throw new NotAValue(`'${a.columnName}' is declared @column.${a.family}() and '${b.columnName}' @column.${b.family}(): columns compared with each other are declared alike`);
}

/** {@link checkValue} of a value that is known at the call only: `kind` is what it is, or with `list` what each value of the list is. */
// @implements COL-4, GEN-11
export function checkArgument(family: Family, column: string, { kind, list }: { readonly kind: ValueKind | undefined; readonly list: boolean }, use: Use, driver?: string): void {
  const lists = ofLists(family);
  const compared = use === 'equal' && list && !lists ? 'list' : use;
  checkUse(family, column, compared, driver);
  // The elements of a list of lists are lists, whose own elements are of the type its declaration says.
  if (lists && (!list || (compared === 'list' && kind !== 'list'))) throw new NotAValue(`${NAMES[kind ?? 'object']} is no value of a column declared @column.${family}(), which takes a list (in '${column}')`);
  if (!lists || compared !== 'list') checkKind(family, column, list && !lists && use === 'write' ? 'list' : kind, driver);
}
