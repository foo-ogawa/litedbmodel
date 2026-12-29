/**
 * litedbmodel v2 SCP — `makeSQL`: the ONE shape of a composed statement.
 *
 *     - `sql`    — tuned dialect SQL text (`?` placeholders).
 *     - `params` — value list. Each element is EITHER a bound value (an opaque SQL value:
 *                  number/string/bool/null/Date/array/object/…) OR a **nested `makeSQL`** marked by
 *                  {@link nestedMakeSQL}, whose `sql` is spliced at the corresponding `?` and whose
 *                  params flow inline. An unmarked object — whatever its shape — is a bound value (#345).
 *     - `skip?`  — presence condition. When satisfied, the node contributes NOTHING.
 *
 * `= ANY`, `CROSS JOIN LATERAL`, `UNNEST`, cast, subquery and batch shapes are ALL TEXT inside `sql`,
 * never modeled. An array/rows param is ONE value with STATIC text on every dialect
 * (epic #43/#45): PostgreSQL `= ANY(?::t[])` / `UNNEST`, SQLite a single JSON param expanded server-side, MySQL that for the
 * rows of a batch, and a list as a part of the text that is written for each value at the call (`value-lists.ts`).
 */

import { append } from '../../append';
import { splitAtPlaceholders } from '../../DBValues';
import { Unsupported } from '../unsupported';

/**
 * A bound SQL param value OR a nested `makeSQL` (subquery / sub-expression).
 *
 * A nested `makeSQL` in a param slot is how subqueries are represented: its `sql`
 * splices into the parent's `?` position and its params flow into the parent's param
 * stream in order. This is the ONLY recursion; there is no other SQL-structure
 * vocabulary.
 */
// @implements GEN-15, COND-5
export type SqlParam = unknown | MakeSQL;

/**
 * The `makeSQL` port bundle — the ONLY structural type.
 *
 * `sql` is complete tuned SQL text with `?` placeholders (leading connector included
 * where the composition needs it, exactly as the original builder emits). `params`
 * are 1:1 with the top-level `?` (a bound value fills one `?`; a nested `makeSQL`
 * param splices its own `sql`, which may contain further `?`). `skip`, when `true`,
 * omits the whole component (sql AND params).
 */
// @implements GEN-15
export interface MakeSQL {
  sql: string;
  params: SqlParam[];
  /** Presence condition already resolved to a boolean at bind/eval time. */
  skip?: boolean;
}

/**
 * The mark a nested `makeSQL` carries. A nested node's `sql` is spliced into the statement text, so
 * "is this param a nested node?" decides whether it becomes SQL text or a bound parameter. It must
 * not be answered by SHAPE: a bound value is often end-user data (a `create()` value, a plan input),
 * and `JSON.parse` yields `{ sql: '…', params: [] }` as easily as any other object — it was spliced
 * into the INSERT as SQL (#345). A module-private Symbol is the one property no JSON value carries.
 */
// @implements SEC-1
const NESTED_MAKESQL: unique symbol = Symbol('litedbmodel.nestedMakeSQL');

/**
 * Mark `node` as a nested `makeSQL` for a param slot (a subquery / sub-expression): its `sql` is
 * spliced at the `?` and its params flow inline. This is the ONLY way to nest — any other param,
 * whatever its shape, is a bound value.
 */
// @implements SEC-1, COND-5
export function nestedMakeSQL(node: MakeSQL): MakeSQL {
  Object.defineProperty(node, NESTED_MAKESQL, { value: true });
  return node;
}

/** A nested-`makeSQL` param is one {@link nestedMakeSQL} marked; every other param is a bound value. */
// @implements SEC-1
export function isMakeSQL(p: SqlParam): p is MakeSQL {
  return typeof p === 'object' && p !== null && (p as { [NESTED_MAKESQL]?: unknown })[NESTED_MAKESQL] === true;
}

// ============================================================================
// Assembly — flatten a MakeSQL (with nested-makeSQL params + skip) to `{ sql, params }`.
//
// ============================================================================

/** A fully-assembled statement: complete SQL text (`?`) + a flat ordered value list. */
// @implements GEN-15
export interface AssembledSql {
  sql: string;
  params: unknown[];
}

/**
 * Assemble one `makeSQL` into `{ sql, params }`.
 *
 * - If `skip` is true, this component contributes nothing: returns empty text + no
 *   params (the caller composes over the survivors).
 * - Otherwise interleave the literal `sql` (cut at its placeholders) with each param: a bound
 *   value emits a single `?` and contributes its value; a nested `makeSQL` splices
 *   its assembled `sql` and contributes its assembled params (recursively). A nested
 *   `makeSQL` that is itself skipped contributes empty text + no params.
 */
// @implements GEN-15, COND-6, SEC-1
export function assembleMakeSQL(node: MakeSQL): AssembledSql {
  if (node.skip === true) return { sql: '', params: [] };

  const chunks = splitAtPlaceholders(node.sql);
  if (chunks.length - 1 !== node.params.length) {
    throw new Unsupported(
      `makeSQL placeholder/param mismatch: ${chunks.length - 1} '?' vs ${node.params.length} params in ${JSON.stringify(node.sql)}`
    );
  }

  let sql = chunks[0];
  const params: unknown[] = [];
  for (let i = 0; i < node.params.length; i++) {
    const p = node.params[i];
    if (isMakeSQL(p)) {
      const inner = assembleMakeSQL(p);
      sql += inner.sql + chunks[i + 1];
      append(params, inner.params);
    } else {
      sql += '?' + chunks[i + 1];
      params.push(p);
    }
  }
  return { sql, params };
}
