/** One statement for a relation, whatever its kind, its key and the number of parents; none when no parent has a key. */
import type { ExecCase } from '../harness';

const box = ['id', 'owner_id', 'room', 'spot'];
const relationFields = { owner: ['id', 'name'], place: ['name', 'room', 'spot'], ownerSeal: box, placeSeal: box, ownerNotes: ['id', 'author_id', 'body', 'archived'], placeLines: ['order_id', 'line_no', 'sku'] };

// @implements GEN-2
export const exec: readonly ExecCase[] = [
  { id: 'boxesWithAll: one parent', entry: 'boxesWithAll', input: { ids: [1] }, verifies: ['FR-001-03'] },
  { id: 'boxesWithAll: many parents, two of one key', entry: 'boxesWithAll', input: { ids: [1, 2, 3] }, relationFields, verifies: ['FR-001-03', 'FR-030-05', 'FR-030-10'] },
  { id: 'boxesWithAll: some parents have no key', entry: 'boxesWithAll', input: { ids: [1, 2, 4, 6] }, relationFields, verifies: ['FR-001-03', 'FR-030-05', 'FR-030-10'] },
  { id: 'boxesWithAll: no parent', entry: 'boxesWithAll', input: { ids: [99] }, verifies: ['FR-001-04'] },
  { id: 'boxesWithAll: one parent, and its keys are null', entry: 'boxesWithAll', input: { ids: [4] }, verifies: ['FR-001-04'] },
  { id: 'boxesWithAll: many parents, and all their keys are null', entry: 'boxesWithAll', input: { ids: [4, 5] }, verifies: ['FR-001-04'] },
  { id: 'boxesWithAll: a key of two columns, one of them null', entry: 'boxesWithAll', input: { ids: [6] }, verifies: ['FR-001-04'] },
];
