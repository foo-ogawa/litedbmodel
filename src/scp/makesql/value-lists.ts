/**
 * The lists of a statement of the generated code on MySQL, which takes one `?` for each of their values. The part of the statement
 * that is said once for each value is between {@link LIST_START} and {@link LIST_END}, where each `?` takes a list.
 */

import { replacePlaceholders } from '../../DBValues';
import { digitsOf } from './json-array';

/** Starts a statement that has such a part. */
// @implements SQL-2
export const LIST_MARK = '/*v*/';
// @implements SQL-2
export const LIST_START = '/*[*/';
// @implements SQL-2
export const LIST_END = '/*]*/';
/** How a time is read, by which a part tells that its values are times. */
// @implements SQL-2, COND-14
const TIME = ' AS DATETIME(6))';
/** What is around the values of a list for a column of times, where each is a time of no day (`10:11:12`): the column is one of these. */
// @implements SQL-2, COND-14
const AS_TIMES_OF_DAY = ["SELECT v FROM JSON_TABLE(JSON_ARRAY(", "), '$[*]' COLUMNS(v TIME(6) PATH '$')) _lm_times"] as const;
/** In such a part, the number of the value from 1. */
// @implements SQL-2, REL-1
export const VALUE_NUMBER = '/*n*/';
/** In such a part, that the nulls of its list are left out, unless it has nothing else. */
// @implements SQL-2, COND-10
export const NULLS_LEFT_OUT = '/*0*/';
/** The part that is NULL where its list has a null, and FALSE where it has none. */
// @implements SQL-2, COND-10
export const HAS_NULL = '/*1*/?';
/** In such a part, that its list is NULL where it is not one of several values with a time of no day (`10:11:12`). */
// @implements SQL-2, COND-10
export const TIMES_OF_DAY = '/*3*/';
/** The part that is FALSE where its list is such a one, and TRUE where it is none. */
// @implements SQL-2, COND-10
export const NO_TIMES_OF_DAY = '/*3*/?';
/** Such a part, `places` being what stands for one value: a `?`, or one for each column of a key. */
// @implements SQL-2
export const listPart = (places: string): string => `${LIST_START}${places}${LIST_END}`;

/** How a value of a DECIMAL column is read. The scale is that of the value where the most digits do not fit in the most common one. */
// @implements SQL-2, COL-3
const DECIMAL = 'CAST(? AS DECIMAL(65,s))';
const DECIMAL_COMMON = 'CAST(? AS DECIMAL(65,30))';
/** A number no DECIMAL column holds: one more digit after the point than a column has. */
// @implements SQL-2, COL-3
const NO_DECIMAL = `0.${'0'.repeat(30)}1`;

/** Is `v` a text that starts as a time of no day does (`10:11:12`)? */
// @implements SQL-2, COND-10
const isTimeOfDay = (v: unknown): boolean => typeof v === 'string' && /^\s*-?\d+:\d/.test(v);

/** What stands for `v`, a value compared with a DECIMAL column: none of its digits is written in the statement. */
// @implements SQL-2, COL-3
function decimalPlace(v: unknown): string {
  if (typeof v !== 'string') return DECIMAL_COMMON;
  const digits = digitsOf(v);
  // Of a text that is no number it is not known whether a number is one.
  if (digits === undefined) return 'NULL';
  const [whole, fraction] = digits;
  if (whole <= 35 && fraction <= 30) return DECIMAL_COMMON;
  return fraction > 30 || whole + fraction > 65 ? NO_DECIMAL : DECIMAL.replace('s', String(fraction));
}

/**
 * A statement with each part written as many times as its lists are long, and their values as its params, in the order of the text.
 * The lists of one part are of one length: a list for each column of a key. An empty list, and one that was left out, is one NULL,
 * which no row is equal to. One time alone is written twice: with an index MySQL finds by `= ?` the rows of a time with fewer decimals.
 * A statement without the mark is as it was.
 */
// @implements SQL-2, COND-10, COND-14
export function laidOut(sql: string, params: unknown[]): { sql: string; params: unknown[] } {
  if (!sql.startsWith(LIST_MARK)) return { sql, params };
  const [head, ...pieces] = sql.slice(LIST_MARK.length).split(LIST_START);
  const bound: unknown[] = [];
  let n = 0;
  const outside = (text: string): string => {
    replacePlaceholders(text, () => (bound.push(params[n++]), '?'));
    return text;
  };
  let text = outside(head);
  for (const piece of pieces) {
    const [written, rest] = piece.split(LIST_END);
    let part = written.replaceAll(NULLS_LEFT_OUT, '').replaceAll(TIMES_OF_DAY, '');
    let lists = params.slice(n, (n += part.split('?').length - 1)) as (readonly unknown[] | null)[];
    const holds = !written.includes(TIMES_OF_DAY) || (lists[0] !== null && lists[0].length > 1 && lists[0].some(isTimeOfDay));
    if (written === NO_TIMES_OF_DAY) {
      text += (holds ? 'FALSE' : 'TRUE') + outside(rest);
      continue;
    }
    if (part === HAS_NULL) {
      text += (lists[0]?.length && lists[0].every((v) => v !== null && v !== undefined) ? 'FALSE' : 'NULL') + outside(rest);
      continue;
    }
    if (!holds) lists = [null];
    if (written.includes(NULLS_LEFT_OUT)) lists = lists.map((list) => list?.filter((v) => v !== null && v !== undefined) ?? null);
    const ofDay = part === `CAST(?${TIME}` && lists[0]?.some(isTimeOfDay) === true && lists[0].every((v) => v === null || v === undefined || isTimeOfDay(v));
    if (ofDay) part = '?';
    const alone = lists[0]?.length === 1 && part.includes(TIME) && !part.includes(VALUE_NUMBER);
    const [length, times] = [Math.max(lists[0]?.length ?? 0, 1), alone ? 2 : 1];
    const decimals = part.split(DECIMAL).length > 1;
    // The places of a value, each with the text before it.
    const places = decimals ? part.split(/(CAST\(\? AS DECIMAL\(65,s\)\)|\?)/) : [];
    const rows: string[] = [];
    for (let r = 0; r < length * times; r++) {
      const at = r % length;
      let row = decimals ? '' : part;
      if (!decimals) for (const list of lists) bound.push(list?.[at] ?? null);
      else {
        for (let i = 0; i < places.length; i++) {
          const value = i % 2 === 1 ? (lists[(i - 1) / 2]?.[at] ?? null) : undefined;
          const place = places[i] === DECIMAL ? decimalPlace(value) : places[i];
          if (i % 2 === 1 && place.includes('?')) bound.push(value);
          row += place;
        }
      }
      rows.push(row.replace(VALUE_NUMBER, String(at + 1)));
    }
    const values = rows.join(', ');
    text += (ofDay ? AS_TIMES_OF_DAY.join(values) : values) + outside(rest);
  }
  return { sql: text, params: bound };
}
