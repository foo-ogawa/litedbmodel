import type { ExecCase } from '../harness';

// @implements GEN-2
export const exec: readonly ExecCase[] = [
  // Each kind of condition by itself, on a page after the first: the rows it leaves out are not of the page.
  { id: 'partsOfKindPage: equal', entry: 'partsOfKindPage', input: { kind: 'x', limit: 3, offset: 2 }, verifies: ['FR-024-01'] },
  { id: 'partsOfHeightPage: comparisons', entry: 'partsOfHeightPage', input: { low: 10, below: 21, limit: 3, offset: 1 }, verifies: ['FR-024-01'] },
  { id: 'partsOfHeightPage: comparisons, of fewer rows than the page', entry: 'partsOfHeightPage', input: { low: 15, below: 21, limit: 3, offset: 1 }, verifies: ['FR-024-01'] },
  { id: 'partsNamedLikePage: LIKE', entry: 'partsNamedLikePage', input: { pattern: 'ab%', limit: 3, offset: 4 }, verifies: ['FR-024-01'] },
  { id: 'partsOfDepthPage: BETWEEN', entry: 'partsOfDepthPage', input: { low: 10, high: 20, limit: 3, offset: 5 }, verifies: ['FR-024-01'] },
  { id: 'partsNotGonePage: NULL', entry: 'partsNotGonePage', input: { limit: 2, offset: 1 }, verifies: ['FR-024-01'] },
  { id: 'eitherPage: OR', entry: 'eitherPage', input: { above: 0, status: 'draft', authorId: 2, limit: 2, offset: 1 }, verifies: ['FR-024-01'] },
  { id: 'eitherPage: OR, with rows after the page', entry: 'eitherPage', input: { above: 0, status: 'live', authorId: 1, limit: 1, offset: 1 }, verifies: ['FR-024-01'] },
  { id: 'usersWithPostOfStatusPage: a subquery', entry: 'usersWithPostOfStatusPage', input: { status: 'live', limit: 1, offset: 1 }, verifies: ['FR-024-01'] },
  { id: 'usersWithPostOfStatusPage: a subquery of one row', entry: 'usersWithPostOfStatusPage', input: { status: 'draft', limit: 1, offset: 1 }, verifies: ['FR-024-01'] },
  {
    id: 'partsBetween: nulls last on gone and first on seen with tied rows',
    entry: 'partsBetween',
    input: { first: 1, end: 16 },
    verifies: ['FR-024-03'],
  },
  {
    id: 'page: complete ordered post sequence',
    entry: 'page',
    input: { limit: 3, offset: 0 },
    verifies: ['FR-024-04'],
  },
  {
    id: 'page: first post in the one-row traversal',
    entry: 'page',
    input: { limit: 1, offset: 0 },
    verifies: ['FR-024-04'],
  },
  {
    id: 'page: second post in the one-row traversal',
    entry: 'page',
    input: { limit: 1, offset: 1 },
    verifies: ['FR-024-04'],
  },
  {
    id: 'page: third post in the one-row traversal',
    entry: 'page',
    input: { limit: 1, offset: 2 },
    verifies: ['FR-024-04'],
  },
];
