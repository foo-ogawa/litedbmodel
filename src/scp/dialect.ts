/**
 * litedbmodel v2 SCP — dialect strategy table (WS6, #26).
 *
 * The dialect differences asked for by name, as a closed strategy record: deterministic NULL ordering for an
 * `ORDER BY … NULLS` requirement ({@link Dialect.orderByNulls}), and the `?`→`$N` pass of Postgres
 * ({@link toDollarPlaceholders}). Collation / timezone / float semantics are OUT OF SCOPE (documented, not silently
 * defaulted).
 */

import { replacePlaceholders } from '../DBValues';

/** The SQL dialects the Backend Compile targets (PG/MySQL/SQLite). */
// @implements CONF-1
export type DialectName = 'sqlite' | 'postgres' | 'mysql';

/**
 * A dialect strategy. One frozen record per dialect (the SSoT). Every method is a pure text producer — no side
 * effects, no hidden fallback.
 */
// @implements COND-11
export interface Dialect {
  readonly name: DialectName;

  /**
   * Deterministic NULL ordering for an `ORDER BY <expr> <dir>` term when the model requires it
   * (`ORDER BY … NULLS` is forced). Postgres supports `NULLS FIRST/LAST` natively; SQLite
   * (3.30+) also supports it; MySQL does NOT, so the convention is emulated with a leading
   * `<expr> IS NULL` sort key. Returns the full ORDER BY term text.
   */
  orderByNulls(expr: string, dir: 'ASC' | 'DESC', nulls: 'FIRST' | 'LAST'): string;
}

// ── `?`→`$N` final one-pass (Postgres only) ───────────────────────────────────

/**
 * Replace each placeholder in a fully-assembled SQL string with `$1, $2, …` left-to-right
 * (Postgres). This is the final one-pass conversion: it runs ONCE over the final flat SQL
 * text, so placeholder numbering is a plain running counter — the number-reassignment problem
 * cannot reappear (there is no per-fragment renumbering). Which `?` is a placeholder is
 * `replacePlaceholders`'s reading: one in a string, a quoted name or a comment is text.
 */
// @implements SQL-1, SQL-1-2
export function toDollarPlaceholders(sql: string): string {
  let n = 0;
  return replacePlaceholders(sql, () => `$${++n}`);
}

// ── The three frozen dialect strategies (SSoT) ─────────────────────────────────

/** SQLite. NULL ordering uses the native `NULLS FIRST/LAST` (SQLite 3.30+). */
// @implements COND-11
export const SQLITE: Dialect = Object.freeze({
  name: 'sqlite',
  orderByNulls(expr: string, dir: 'ASC' | 'DESC', nulls: 'FIRST' | 'LAST'): string {
    return `${expr} ${dir} NULLS ${nulls}`;
  },
});

/** Postgres. NULL ordering uses native `NULLS FIRST/LAST`. */
// @implements COND-11, SQL-1
export const POSTGRES: Dialect = Object.freeze({
  name: 'postgres',
  orderByNulls(expr: string, dir: 'ASC' | 'DESC', nulls: 'FIRST' | 'LAST'): string {
    return `${expr} ${dir} NULLS ${nulls}`;
  },
});

/** MySQL. NULL ordering is emulated with a leading `<expr> IS NULL` sort key (MySQL has no `NULLS FIRST/LAST`). */
// @implements COND-11
export const MYSQL: Dialect = Object.freeze({
  name: 'mysql',
  orderByNulls(expr: string, dir: 'ASC' | 'DESC', nulls: 'FIRST' | 'LAST'): string {
    // MySQL: emulate NULLS FIRST/LAST with a leading `IS NULL` key.
    //   NULLS FIRST → `expr IS NULL DESC, expr <dir>` (nulls sort as 1, before 0... wait)
    // In MySQL, NULL sorts LOWEST by default. `expr IS NULL` is 1 for null, 0 otherwise.
    //   NULLS FIRST: nulls must come first → order the IS-NULL flag DESC (1 before 0).
    //   NULLS LAST:  nulls must come last  → order the IS-NULL flag ASC  (0 before 1).
    const flagDir = nulls === 'FIRST' ? 'DESC' : 'ASC';
    return `${expr} IS NULL ${flagDir}, ${expr} ${dir}`;
  },
});

/** Resolve a {@link DialectName} to its frozen {@link Dialect} strategy (fail-closed). */
// @implements COND-11
const DIALECTS: Record<DialectName, Dialect> = Object.freeze({
  sqlite: SQLITE,
  postgres: POSTGRES,
  mysql: MYSQL,
});

/** Look up a dialect strategy by name (throws on an unknown dialect — no silent default). */
// @implements COND-11
export function dialectFor(name: DialectName): Dialect {
  const d = DIALECTS[name];
  if (d === undefined) {
    throw new Error(`scp dialect: unknown dialect '${String(name)}' (known: ${Object.keys(DIALECTS).join(', ')})`);
  }
  return d;
}
