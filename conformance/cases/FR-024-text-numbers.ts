import type { ExecCase } from '../harness';

/** A number that the caller casts to a text finds the row of that text, and none whose text begins with it or is no number. */
// @implements GEN-2
export const exec: readonly ExecCase[] = [
  { id: 'labelsCast: an integer that is cast to a text', entry: 'labelsCast', input: { n: 7n }, verifies: ['FR-024-01'] },
];
