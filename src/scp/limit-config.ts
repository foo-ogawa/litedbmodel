/**
 * litedbmodel v2 SCP — the row limits of a read (`DBModel.setLimitConfig`, a relation's `hardLimit`), in the code generated
 * of it: a read that forgot its WHERE, or a relation fanning out, fails instead of loading everything.
 *
 * The limit is part of the statement, which reads `LIMIT limit + 1`; whoever runs it fails when it gets that many. `null`
 * and `undefined` are no limit. A relation with a `limit` per parent has no other: its rows are bounded.
 */

import { LimitExceededError } from './errors';

/** The check of a `find`: `cap` rows are read as `LIMIT cap + 1`, so that the total is over it is all that is known. */
// @implements LIMIT-1, GEN-10
export function assertFindHardLimit(rows: readonly unknown[], cap: number | undefined, model?: string): void {
  if (cap !== undefined && rows.length > cap) throw new LimitExceededError(cap, rows.length, 'find', model);
}

/**
 * The RELATION runaway guard, resolved at compile onto a {@link import('./relation').RelationOp} and
 * carried verbatim to whoever fetches that relation's child rows: the effective batch-total `limit`
 * plus the identity the error reports (`model` = the child TABLE, `relation` = the relation name).
 *
 * It is a PLAIN JSON record on purpose. The compiled op is the SSoT, and the same record is what the
 * emitter bakes into the generated relation child fetch (`leaf-transport.Db.executeSQL`'s `guard`
 * port), so the generated module enforces the cap the declaration resolved to — there is no
 * second config surface anywhere downstream, in any language.
 */
// @implements LIMIT-1, GEN-10
export interface RelationGuard {
  /** The effective batch-total row cap. */
  readonly limit: number;
  /** The model that declares the relation — what `LimitExceededError.modelName` reports. */
  readonly model?: string;
  /** The relation NAME — what `LimitExceededError.relationName` reports. */
  readonly relation: string;
}

/**
 * The relation hard-limit POST-FETCH check — the ONE `count > cap ⇒ throw` primitive for the relation
 * context: the `executeSQL` leaf runs it on the raw child rows of a guarded relation fetch — the only place the raw child
 * rows exist (past `group` the graph is nested, and SCP itself has no throw).
 *
 * The batch reads `LIMIT cap + 1`, as the find twin does (v1 `_selectForRelation` parity), so `count` is
 * `cap + 1`: that the total is over the cap is all that is known.
 * `guard == null` ⇒ the relation baked no cap (disabled, or an intrinsic per-parent `limit` window
 * whose fanout is already bounded) ⇒ no check.
 */
// @implements LIMIT-1, GEN-10
export function assertRelationHardLimit(rows: readonly unknown[], guard: RelationGuard | null | undefined): void {
  if (guard === null || guard === undefined) return;
  if (rows.length > guard.limit) {
    throw new LimitExceededError(guard.limit, rows.length, 'relation', guard.model, guard.relation);
  }
}
