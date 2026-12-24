/**
 * litedbmodel v2 SCP — the dialect placeholder render.
 */

import { toDollarPlaceholders } from '../dialect';

/** The dialect placeholder form: PostgreSQL uses `$N`, MySQL/SQLite keep `?`. */
export type Dialect = 'postgres' | 'mysql' | 'sqlite';

/**
 * Render `?` placeholders into the dialect form.
 *
 * - PostgreSQL: `?` → `$1, $2, …` left-to-right. A `?` in a string literal, a quoted name or a comment is
 *   NOT a placeholder and is left untouched ({@link replacePlaceholders}). The v1 driver
 *   (`src/drivers/postgres.ts`) renders with it too.
 * - MySQL / SQLite: `?` unchanged.
 *
 * There is NO array placeholder-count-expansion for ANY dialect (epic #43/#45): every
 * array/batch surface now binds the whole array/rows as ONE param against STATIC SQL
 * text — PG via `= ANY(?::t[])` / `UNNEST`, MySQL/SQLite via a single JSON param expanded
 * server-side (`MEMBER OF` / `JSON_TABLE` / `json_each`; see `json-array.ts`/`json-batch.ts`).
 * So `renderPlaceholders` is a pure `?`→`$N` mapping with a fixed placeholder count.
 */
export function renderPlaceholders(sql: string, dialect: Dialect): string {
  return dialect === 'postgres' ? toDollarPlaceholders(sql) : sql;
}
