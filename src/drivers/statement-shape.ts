/**
 * A statement taken apart at its lists: the columns of an INSERT, the assignments of a SET, the conditions of a WHERE.
 *
 * The generated code leaves an item out per call (`SKIP`), so it needs the items one by one; everything else needs the
 * text. A builder makes the parts, and {@link textOf} the text of them.
 */

/** One item of a list: its SQL, and what its `?`s bind. */
// @implements GEN-15, COND-6
export interface ListItem {
  readonly sql: string;
  readonly params?: readonly unknown[];
  /** The column it is of. An item without one stays in every call. */
  readonly column?: string;
}

/** `lead` + the items joined by `join` + `tail`. A list with no item has neither. */
// @implements GEN-15, COND-6
export interface StatementList {
  readonly lead: string;
  readonly join: string;
  readonly items: readonly ListItem[];
  /** The text after the list, which stays when the list has no item. */
  readonly tail: string;
  readonly tailParams?: readonly unknown[];
}

// @implements GEN-15, COND-6
export interface StatementShape {
  readonly head: string;
  readonly lists: readonly StatementList[];
}

/** The statement, with every item. */
// @implements GEN-15
export function textOf(shape: StatementShape): { sql: string; params: unknown[] } {
  let sql = shape.head;
  const params: unknown[] = [];
  for (const list of shape.lists) {
    if (list.items.length > 0) sql += list.lead + list.items.map((i) => i.sql).join(list.join);
    sql += list.tail;
    for (const i of list.items) params.push(...(i.params ?? []));
    params.push(...(list.tailParams ?? []));
  }
  return { sql, params };
}

/** A list of columns, or of one expression per column. */
// @implements GEN-15
export function columnList(columns: readonly string[], sql: (column: string) => string, tail: string, tailParams: readonly unknown[] = []): StatementList {
  return { lead: '', join: ', ', items: columns.map((column) => ({ sql: sql(column), column })), tail, tailParams };
}
