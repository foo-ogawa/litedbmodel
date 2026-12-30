// @verifies FR-024-01, FR-024-03, FR-024-04
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ExecVector } from '../../conformance/harness';

const { vectors } = JSON.parse(readFileSync(join(__dirname, '../../conformance/vectors/exec.json'), 'utf8')) as { vectors: ExecVector[] };

function ids(name: string, dialect: ExecVector['dialect']): number[] {
  const found = vectors.filter((v) => v.case === name && v.dialect === dialect);
  expect(found, name).toHaveLength(1);
  const rows = found[0]!.expectedResult as unknown as { id: number | string | { $bigint: string } }[];
  return rows.map(({ id }) => Number(typeof id === 'object' ? id.$bigint : id));
}

const dialects = ['mysql', 'postgres', 'sqlite'] as const;

// @verifies FR-024-01
it.each(dialects)('%s gives the rows of each kind of condition, in its order, on a page after the first', (dialect) => {
  // The rows of the condition in the order, with those before the page, those of it, and the rest of the 15 parts, 3 posts and 3 users.
  const pages = {
    'partsOfKindPage: equal': [11, 10, 9], // 15, 14 | 11, 10, 9 | 8 …: 13, 12 and 2 are of other kinds
    'partsOfHeightPage: comparisons': [7, 1, 3], // the height 20 of 2 | 15 of 7, 10 of 1 and 3 | …: 6 has 21, and 5 has 9
    'partsOfHeightPage: comparisons, of fewer rows than the page': [7], // 2 | 15 of 7: 1, 3 and the others have 10
    'partsNamedLikePage: LIKE': [11, 9, 8], // 15, 14, 13, 12 | 11, 9, 8 | …: 10 is 'xbc'
    'partsOfDepthPage: BETWEEN': [10, 7, 6], // 15, 14, 13, 12, 11 | 10, 7, 6 | …: 9 has 21, and 8 has 9
    'partsNotGonePage: NULL': [13, 12], // 15 | 13, 12 | …: 14 is gone
    'eitherPage: OR': [11], // 12, of the author 2 | 11, a draft: 10 is neither
    'eitherPage: OR, with rows after the page': [11], // 12 | 11 | 10
    'usersWithPostOfStatusPage: a subquery': [1], // 2 | 1: 3 has no post
    'usersWithPostOfStatusPage: a subquery of one row': [], // 1, who alone has a draft |
  };
  for (const [name, want] of Object.entries(pages)) expect(ids(name, dialect), name).toEqual(want);
});

// @verifies FR-024-03
it.each(dialects)('%s places null gone last and null seen first within ties', (dialect) => {
  // Only 14 has gone set. Of the rest, only 15 has no seen value.
  expect(ids('partsBetween: nulls last on gone and first on seen with tied rows', dialect))
    .toEqual([14, 15, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
});

// @verifies FR-024-04
it.each(dialects)('%s returns every seeded post once across one-row pages', (dialect) => {
  const posts = [10, 11, 12];
  expect(ids('page: complete ordered post sequence', dialect)).toEqual(posts);
  const pages = ['first', 'second', 'third'].map((position) =>
    ids(`page: ${position} post in the one-row traversal`, dialect));
  expect(pages).toEqual(posts.map((id) => [id]));
});
