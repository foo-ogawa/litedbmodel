/** The records of one read, which load their relations together. */

import type { DBModel } from '../../src';
import { LazyRelationContext } from '../../src/LazyRelation';

export function createRelationContext(modelClass: typeof DBModel, records: DBModel[]): LazyRelationContext {
  return new LazyRelationContext(modelClass, records);
}

/** The first record that uses a relation loads it for all of them. */
export async function preloadRelations<T extends DBModel>(records: T[], accessor: (record: T) => Promise<unknown>): Promise<void> {
  if (records.length > 0) await accessor(records[0]);
}
