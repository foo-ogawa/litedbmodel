import type { ExecCase } from '../harness';

const read = { verifies: ['FR-024-05', 'FR-024-06'] };

/** A number or a boolean for a column of texts finds the row of its text, and none whose text begins with it or is no number. */
// @implements GEN-2
export const exec: readonly ExecCase[] = [
  { id: 'labelsOfNumber: an integer, where another text begins with it', entry: 'labelsOfNumber', input: { n: 7n }, ...read },
  { id: 'labelsOfNumber: 0, where other texts are no number', entry: 'labelsOfNumber', input: { n: 0n }, ...read },
  { id: 'labelsOfNumbers: a list of integers', entry: 'labelsOfNumbers', input: { ns: [7n, 0n] }, ...read },
  { id: 'labelsKeyed: an integer in the keys of a list, where another text begins with it', entry: 'labelsKeyed', input: { first: 1n, second: 2n, n: 7n }, ...read },
  { id: 'labelsCast: an integer that is cast to a text', entry: 'labelsCast', input: { n: 7n }, ...read },
  { id: 'labelsOfFraction: a number with a fraction', entry: 'labelsOfFraction', input: { n: 1.5 }, ...read },
  { id: 'labelsOfFraction: a whole number', entry: 'labelsOfFraction', input: { n: 1 }, ...read },
  { id: 'labelsOfFlag: true', entry: 'labelsOfFlag', input: { flag: true }, ...read },
  { id: 'labelsOfFlag: false, where other texts are no number', entry: 'labelsOfFlag', input: { flag: false }, ...read },
];
