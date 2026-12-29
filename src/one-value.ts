/** Where one value is taken: a key of a row, a value of a batch write, an element of a list. */

/** A list or a plain object: where one value is taken, PostgreSQL would spread a list into the other values. */
// @implements SEC-1, SQL-2
export function isListOrObject(v: unknown): boolean {
  if (typeof v !== 'object' || v === null) return false;
  if (Array.isArray(v)) return true;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
}

/** The failure of what is no value where a value is taken: a `TypeError` of the call, and a place generation names. */
// @implements SQL-2, GEN-19
export class NotAValue extends TypeError {}

/**
 * Marks what `sql`, `sql.raw` and `sql.ref` make: a part of a statement. A fragment's text is spliced into the statement
 * verbatim, so "is this SQL?" decides whether a value becomes SQL text or a bound parameter. It must not be answerable by
 * the value's shape, which `JSON.parse` produces at will (#344): a symbol is what no JSON value carries.
 */
// @implements SEC-1
export const SQL_PART: unique symbol = Symbol('litedbmodel.sqlPart');

/**
 * Fails the kinds no value position takes, whatever the column: SQL that `sql` made, and a function (a column, a model),
 * also as an element of a list. Whether a list itself is taken depends on the column ({@link assertOneValue}).
 */
// @implements SEC-1, SQL-2
export function assertValue(v: unknown, column?: string): void {
  // Every element of a list passes here: a value of no object costs its type check alone.
  if (typeof v !== 'object' || v === null) {
    if (typeof v === 'function') throw notAValue('a function is no value of a column', column);
  } else if (SQL_PART in v) {
    throw notAValue('what sql makes is no value: write it in the sql, or use dbRaw()', column);
  } else if (Array.isArray(v)) {
    for (const element of v) assertValue(element, column);
  }
}

// @implements SEC-1, SQL-2
function notAValue(why: string, column: string | undefined): NotAValue {
  return new NotAValue(column === undefined ? why : `${why} (in '${column}')`);
}

/** Fails a key or a value that is a list or an object, before a statement is sent. `column` names it (none: not known), never its value. */
// @implements SEC-1, SQL-2
export function assertOneValue(v: unknown, column?: string): void {
  if (isListOrObject(v)) throw new NotAValue(`${Array.isArray(v) ? 'a list' : 'an object'} is no value of a column${column === undefined ? '' : ` (in '${column}')`}`);
}
