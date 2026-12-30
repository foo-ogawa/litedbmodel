/** What a read of a model sends and gives does not depend on the relations the model declares: the two are compared in `test/scp/declared-relations.test.ts`. */
import type { ExecCase } from '../harness';

// @implements GEN-2
export const exec: readonly ExecCase[] = [
  { id: 'boxesAlone: a model that declares relations, read without them', entry: 'boxesAlone', input: { ids: [1, 2, 4] }, verifies: ['FR-003-03'] },
  { id: 'plainBoxes: the same table by a model that declares none', entry: 'plainBoxes', input: { ids: [1, 2, 4] }, verifies: ['FR-003-03'] },
];
