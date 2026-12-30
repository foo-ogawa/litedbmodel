// What every TypeScript mode expects of a run — the statement counts the safety pass asserts.
//
// The op INPUTS are not here: they come from the artifact every language reads
// (`.setup/<dialect>.json` `inputs`, declared in `benchmark/crosslang/contract.ts` and resolved by
// `cell.ts` `resolveInput`), so the three TypeScript modes and the eight other cells bind the same
// values. What remains below is the per-op statement count, which each of the ten cells still
// declares for itself.

/**
 * The statement count each op must issue. Relations prove 1 parent + 1 batched child per LEVEL
 * (N+1-free) regardless of parent fan-out; a write is one transaction: BEGIN + its ONE
 * statement (a batch too) + COMMIT, or BEGIN + 2 + COMMIT for the ops that write twice.
 * Identical to the go/rust/python/php cells' expectations.
 */
// @implements BENCH-1
export const EXPECTED_STATEMENTS: Readonly<Record<string, number>> = {
  findAll: 1,
  filterPaginateSort: 1,
  findFirst: 1,
  findUnique: 1,
  nestedFindAll: 2,
  nestedFindFirst: 2,
  nestedFindUnique: 2,
  nestedRelations: 3,
  compositeRelations: 3,
  create: 3,
  update: 3,
  upsert: 3,
  createMany: 3,
  upsertMany: 3,
  updateMany: 3,
  nestedCreate: 4,
  nestedUpsert: 4,
  nestedUpdate: 4,
  delete: 4,
};

/** The writes: each runs in one transaction. */
// @implements BENCH-1
export const TX_OPS: ReadonlySet<string> = new Set([
  'create',
  'update',
  'upsert',
  'createMany',
  'upsertMany',
  'updateMany',
  'nestedCreate',
  'nestedUpsert',
  'nestedUpdate',
  'delete',
]);
