/**
 * litedbmodel v2 SCP — the dialect placeholder render.
 */

import { toDollarPlaceholders } from '../dialect';
import { textMemo } from './text-memo';

/** The dialect placeholder form: PostgreSQL uses `$N`, SQLite keep `?`. */
// @implements CONF-1
export type Dialect = 'postgres' | 'sqlite';

/**
 * Render `?` placeholders into the dialect form.
 *
 * - PostgreSQL: `?` → `$1, $2, …` left-to-right. A `?` in a string literal, a quoted name or a comment is
 *   NOT a placeholder and is left untouched ({@link replacePlaceholders}). The v1 driver
 *   (`src/drivers/postgres.ts`) renders with it too.
 * - SQLite: `?` unchanged.
 *
 */
// @implements SQL-1, GEN-15
export function renderPlaceholders(sql: string, dialect: Dialect): string {
  return dialect === 'postgres' ? dollarText(sql) : sql;
}

/** A statement's PostgreSQL text. */
// @implements SQL-1
const dollarText = textMemo(toDollarPlaceholders);
