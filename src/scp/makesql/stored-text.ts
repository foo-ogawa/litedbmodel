/**
 * SQLite gives a date column back as the text it stores. A driver may read that text as a time and write it
 * anew (go's does, by the declared type of the column), so a statement selects the column as an expression,
 * which declares none.
 */

import { sqlTypeToMaterializeClass, type ColumnTypeResolver } from '../coltype';
import type { Dialect } from './handler';

/** The SELECT-list text of a table's columns. */
export function selectedColumns(dialect: Dialect, table: string, columns: readonly string[], typeOf: ColumnTypeResolver | undefined): string[] {
  return columns.map((column) => (isStoredDate(dialect, table, column, typeOf) ? `+${column} AS ${column}` : column));
}

/**
 * An ORDER BY beside {@link selectedColumns}. A bare name means the selected expression, which no index
 * serves, so it is written as the column of the table.
 */
export function orderByColumns(dialect: Dialect, table: string, columns: readonly string[], order: string | undefined, typeOf: ColumnTypeResolver | undefined): string | undefined {
  const dates = new Set(columns.filter((column) => isStoredDate(dialect, table, column, typeOf)));
  if (order === undefined || dates.size === 0 || /\bselect\b/i.test(order)) return order;
  // A string, a quoted name, a qualified name, a function call or a name
  return order.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|\w+(?:\s*\.\s*\w+)+|\w+\s*\(|\w+/g, (token) => (dates.has(token) ? `${table}.${token}` : token));
}

function isStoredDate(dialect: Dialect, table: string, column: string, typeOf: ColumnTypeResolver | undefined): boolean {
  if (dialect !== 'sqlite' || typeOf === undefined || !/^\w+$/.test(column)) return false;
  return sqlTypeToMaterializeClass(typeOf(table, column)) === 'date';
}
