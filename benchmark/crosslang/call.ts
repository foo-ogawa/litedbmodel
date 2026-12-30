/** One operation of the bench, called with its declared inputs (`contract.ts`) as an application calls a method. */

import { DBModel } from '../../dist/index.cjs';
import { Bench } from './behaviors.js';
import { ORM_WRITE_OP_IDS } from './contract.js';

/** The arguments of the methods that take any, by their names in the declared inputs. */
// @implements BENCH-1
const ARGS: Readonly<Record<string, readonly string[]>> = {
  filterPaginateSort: ['published'],
  nestedFindAll: ['parents'],
  nestedRelations: ['parents'],
  compositeRelations: ['parents'],
  findFirst: ['name'],
  findUnique: ['email'],
  nestedFindFirst: ['name'],
  nestedFindUnique: ['email'],
  create: ['email', 'name'],
  update: ['id', 'name'],
  upsert: ['email', 'name'],
  createMany: ['rows'],
  upsertMany: ['rows'],
  updateMany: ['rows'],
  nestedCreate: ['email', 'name', 'title'],
  nestedUpsert: ['email', 'name', 'title'],
  nestedUpdate: ['id', 'name', 'title'],
  delete: ['email', 'name'],
};
// @implements BENCH-1
const methods = Bench as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;

/** A write runs in a transaction, as in every cell: BEGIN + the statements of the method + COMMIT. */
// @implements BENCH-1
export function callBench(op: string, input: Readonly<Record<string, unknown>>): Promise<unknown> {
  const args = (ARGS[op] ?? []).map((name) => (typeof input[name] === 'number' && name !== 'parents' ? BigInt(input[name] as number) : input[name]));
  return ORM_WRITE_OP_IDS.has(op) ? DBModel.transaction(() => methods[op](...args)) : methods[op](...args);
}
