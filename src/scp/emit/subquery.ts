/**
 * A subquery some of whose conditions are left out per call (`SKIP`). The text of a subquery is written when the code is
 * generated, so what may be left out is written as items of the WHERE around it: the subquery up to its conditions, each of
 * its conditions that may be left out, and its `)`. The items of a WHERE are joined with `AND`, so the first and the last
 * hold a `1 = 1` where they would otherwise end or begin with no condition. With all of them left out, the subquery selects
 * what the one written without them does.
 */

import { SKIP, type Column } from '../../Column';
import { Optional } from './value';

/** One item of a list that may be left out. */
// @implements GEN-15
export interface Item {
  readonly skipped: string;
  readonly sql: string;
  readonly params: readonly unknown[];
}

/** The condition of `inSubquery()`, `exists()`, …: its key and the subquery, and the conditions inside it that may be left out. */
// @implements COND-5, COND-6
export class SubqueryWithOptional {
  constructor(readonly condition: readonly [string, unknown], readonly optional: readonly Optional[]) {}
}

/**
 * What a subquery's builder gives for `args`, whose list at `at` has conditions that may be left out. The builder is given
 * them left out (it still reads the target table from their columns); `bound` gives each the type of its column.
 */
// @implements COND-5, COND-6
export function withOptional(builder: (...a: unknown[]) => unknown, args: readonly unknown[], at: number, bound: (pair: readonly [Column, unknown]) => unknown): SubqueryWithOptional {
  const optional: Optional[] = [];
  const kept = (args[at] as readonly unknown[]).map((c) => {
    const o = c instanceof Optional ? c : Array.isArray(c) && c[1] instanceof Optional ? c[1] : undefined;
    if (o === undefined) return c;
    const pair = (c instanceof Optional ? c.value : [(c as unknown[])[0], o.value]) as readonly [Column, unknown];
    optional.push(new Optional(o.skipped, bound(pair)));
    return [pair[0], SKIP];
  });
  return new SubqueryWithOptional(builder(...args.map((a, i) => (i === at ? kept : a))) as readonly [string, unknown], optional);
}

/**
 * The items of a WHERE for a subquery written as `text` without the conditions that may be left out, and those (`inner`).
 * `conditioned`: `text` has conditions of its own, so it already has its `WHERE`.
 */
// @implements GEN-15, COND-6
export function subqueryItems(text: { readonly sql: string; readonly params: readonly unknown[] }, conditioned: boolean, inner: readonly Item[]): Item[] {
  if (!text.sql.endsWith(')')) throw new Error(`emit: a subquery is not written as '… (SELECT …)': ${text.sql}`);
  return [
    { skipped: 'false', sql: `${text.sql.slice(0, -1)}${conditioned ? '' : ' WHERE 1 = 1'}`, params: text.params },
    ...inner,
    { skipped: 'false', sql: '1 = 1)', params: [] },
  ];
}
