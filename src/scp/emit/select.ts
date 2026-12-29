/**
 * The columns a read names (GEN-14): the `select` of the call, or else of the model read, or else `*`, written as it is.
 * The text is read only to type the row: which of its columns are declared ones.
 */

import type { DialectName } from '../dialect';

/** A read's columns: `sql` is its SELECT list as written, `columns` the declared columns of its rows. */
// @implements GEN-14
export interface Selected {
  readonly sql: string;
  readonly columns: readonly string[];
  /** The names it gives that the model does not declare, and the items that have no name. */
  readonly undeclared: readonly string[];
  readonly unnamed: readonly string[];
}

// @implements GEN-14
export function selected(call: string | undefined, model: { readonly SELECT_COLUMN: string }, declared: readonly string[], dialect: DialectName): Selected {
  const sql = call ?? model.SELECT_COLUMN;
  const columns: string[] = [];
  const undeclared: string[] = [];
  const unnamed: string[] = [];
  items(sql).forEach((written, i) => {
    const item = i === 0 ? written.replace(/^DISTINCT\s+/i, '') : written;
    if (/(^|\.)\s*\*$/.test(item)) {
      columns.push(...declared);
      return;
    }
    const name = nameOf(item, dialect);
    if (name === undefined) unnamed.push(written);
    else if (declared.includes(name)) columns.push(name);
    else undeclared.push(name);
  });
  // Of two columns of one name the later one gives the value: one field.
  return { sql, columns: [...new Set(columns)], undeclared, unnamed };
}

/** The items of a SELECT list: cut at the commas outside parentheses and quotes. */
// @implements GEN-14
function items(sql: string): string[] {
  const found: string[] = [];
  let depth = 0;
  let quote = '';
  let from = 0;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (quote !== '') {
      if (c === quote) quote = '';
    } else if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === ',' && depth === 0) {
      found.push(sql.slice(from, i));
      from = i + 1;
    }
  }
  found.push(sql.slice(from));
  return found.map((s) => s.trim()).filter((s) => s !== '');
}

/**
 * The name the database gives a column of `item`: its alias, or the column it names; `undefined` for an expression with
 * neither, whose name differs from database to database. PostgreSQL folds a name that is not quoted to lower case.
 */
// @implements GEN-14
function nameOf(item: string, dialect: DialectName): string | undefined {
  const given =
    /(?:\s+AS\s+|(?<=[\w)\]'"`])\s+)("[^"]+"|`[^`]+`|[A-Za-z_]\w*)$/i.exec(item)?.[1] ??
    /^(?:(?:"[^"]+"|`[^`]+`|[A-Za-z_]\w*)\s*\.\s*)*("[^"]+"|`[^`]+`|[A-Za-z_]\w*)$/.exec(item)?.[1];
  if (given === undefined || /^(END|NULL|TRUE|FALSE)$/i.test(given)) return undefined;
  if (/^["`]/.test(given)) return given.slice(1, -1);
  return dialect === 'postgres' ? given.toLowerCase() : given;
}
