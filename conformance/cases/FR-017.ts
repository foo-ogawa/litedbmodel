import type { ExecCase } from '../harness';

/** The text of a `select` is in the statement as written, and each database gives the same rows. */
// @implements GEN-14
export const exec: readonly ExecCase[] = [
  { id: 'select: an expression named as a declared column', entry: 'selectUpper', input: {}, verifies: ['FR-017-02'] },
  { id: 'select: a column named as another declared column', entry: 'selectRenamed', input: {}, verifies: ['FR-017-02'] },
  { id: 'select: a function of two columns named as one of them', entry: 'selectCoalesced', input: {}, verifies: ['FR-017-02'] },
  { id: 'select: DISTINCT', entry: 'selectDistinct', input: {}, verifies: ['FR-017-02'] },
  { id: 'select: every column of one table', entry: 'selectTableStar', input: {}, verifies: ['FR-017-02'] },
  { id: 'select: spaces and commas as written', entry: 'selectSpaced', input: {}, verifies: ['FR-017-02'] },
  { id: 'select: two columns of one name in a join, of which the later gives the value', entry: 'selectJoined', input: {}, verifies: ['FR-017-02'] },
];
