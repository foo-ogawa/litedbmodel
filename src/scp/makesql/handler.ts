/**
 * litedbmodel v2 SCP — the dialect placeholder render.
 */

import { toDollarPlaceholders } from '../dialect';
import { textMemo } from './text-memo';

/** The dialect placeholder form: PostgreSQL uses `$N`, MySQL/SQLite keep `?`. */
// @implements CONF-1
export type Dialect = 'postgres' | 'mysql' | 'sqlite';

/**
 * Render `?` placeholders into the dialect form.
 *
 * - PostgreSQL: `?` → `$1, $2, …` left-to-right. A `?` in a string literal, a quoted name or a comment is
 *   NOT a placeholder and is left untouched ({@link replacePlaceholders}). The v1 driver
 *   (`src/drivers/postgres.ts`) renders with it too.
 * - MySQL / SQLite: `?` unchanged.
 *
 * The text it takes is final: the lists of MySQL, a `?` for each value, are written before it (`value-lists.ts`), and on
 * PostgreSQL and SQLite an array is ONE param (`json-array.ts` / `json-batch.ts`).
 */
// @implements SQL-1, GEN-15
export function renderPlaceholders(sql: string, dialect: Dialect): string {
  return dialect === 'postgres' ? dollarText(sql) : sql;
}

/** A statement's PostgreSQL text. */
// @implements SQL-1
const dollarText = textMemo(toDollarPlaceholders);
