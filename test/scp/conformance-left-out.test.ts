/** What the corpus of `conformance/cases/FR-025-places.ts` holds, written by hand from the seed in `conformance/harness.ts`: the corpus is captured from the pipeline, and cannot say by itself whether a result is right. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { exec } from '../../conformance/cases/FR-025-places';
import type { ExecVector } from '../../conformance/harness';

const { vectors } = JSON.parse(readFileSync(join(__dirname, '../../conformance/vectors/exec.json'), 'utf8')) as { vectors: ExecVector[] };
type Row = Record<string, unknown>;
const id = (v: unknown): number => Number((v as { $bigint?: string }).$bigint ?? v);
const ids = (rows: unknown): number[] => (rows as Row[]).map((r) => id(r.id));
const state = (v: ExecVector): Row[] => v.expectedDbState![0].rows as Row[];
const reads = (...expected: number[]) => (v: ExecVector): void => expect(ids(v.expectedResult)).toEqual(expected);
/** The titles of the posts 10, 11 and 12 after a write; none of a post that is gone. */
const titles = (...expected: (string | null)[]) => (v: ExecVector): void => {
  const after = new Map(state(v).map((r) => [id(r.id), r.title]));
  expect([10, 11, 12].map((post) => after.get(post) ?? null)).toEqual(expected);
};
/** The names of the users 1, 2 and 3 after a write; none of a user that is gone. */
const names = (...expected: (string | null)[]) => (v: ExecVector): void => {
  const after = new Map(state(v).map((r) => [id(r.id), r.name]));
  expect([1, 2, 3].map((user) => after.get(user) ?? null)).toEqual(expected);
};

const HELD: Record<string, (v: ExecVector) => void> = {
  // Of user 1 the posts 10 and 11, of 2 the post 12; the second relation keeps the titles 'a1' and 'b1'.
  'usersWithNarrowedPosts: in the where of a relation': (v) =>
    expect((v.expectedResult as unknown as Row[]).map((u) => [ids(u.unnarrowedPosts), ids(u.namedPosts)])).toEqual([[[10, 11], [10]], [[12], [12]], [[], []]]),
  // The authors: of every post 1 and 2, of a draft 1, of 'b1' 2, of the live 'a2' none.
  'usersPosted: in inSubquery(), every condition is left out': reads(1, 2),
  'usersPosted: in inSubquery(), the second is left out': reads(1),
  'usersPosted: in inSubquery(), the first is left out': reads(2),
  'usersPosted: in inSubquery(), none is left out': reads(),
  'usersWithPost: in exists(), every condition is left out': reads(1, 2),
  'usersWithPost: in exists(), the second is left out': reads(1),
  'usersWithPost: in exists(), the first is left out': reads(2),
  'usersWithPost: in exists(), none is left out': reads(),
  // The other users.
  'usersNotPosted: in notInSubquery(), every condition is left out': reads(3),
  'usersNotPosted: in notInSubquery(), the second is left out': reads(2, 3),
  'usersNotPosted: in notInSubquery(), the first is left out': reads(1, 3),
  'usersNotPosted: in notInSubquery(), none is left out': reads(1, 2, 3),
  'usersWithoutPost: in notExists(), every condition is left out': reads(3),
  'usersWithoutPost: in notExists(), the second is left out': reads(2, 3),
  'usersWithoutPost: in notExists(), the first is left out': reads(1, 3),
  'usersWithoutPost: in notExists(), none is left out': reads(1, 2, 3),
  'someUsersPosted: in a subquery and beside it, both are left out': reads(2),
  'someUsersPosted: in a subquery, beside a condition that is not left out': reads(1),
  'someUsersPosted: beside a subquery whose condition is not left out': reads(1),
  'postsOfQuery: on a query with a value, the condition is left out': reads(10, 11),
  'postsOfQuery: on a query with a value, the condition is not left out': reads(11),
  'retitlePosts: UPDATE, the condition is left out': titles('new', 'new', 'b1'),
  'retitlePosts: UPDATE, the condition is not left out': titles('a1', 'new', 'b1'),
  'retitlePostsOfEither: UPDATE, a side of the or() is left out': titles('a1', 'new', 'b1'),
  'retitlePostsOfEither: UPDATE, the whole or() is left out': titles('new', 'a2', 'new'),
  'renameUsersPosted: UPDATE, the condition of inSubquery() is left out': names('new', 'new', 'Cy'),
  'renameUsersPosted: UPDATE, the condition of inSubquery() is not left out': names('new', 'Bob', 'Cy'),
  'renameUsersWithoutPost: UPDATE, the condition of notExists() is left out': names('Ada', 'Bob', 'new'),
  'renameUsersWithoutPost: UPDATE, the condition of notExists() is not left out': names('Ada', 'new', 'new'),
  'removePosts: DELETE, the condition is left out': titles(null, null, 'b1'),
  'removePosts: DELETE, the condition is not left out': titles('a1', null, 'b1'),
  'removePostsOfEither: DELETE, a side of the or() is left out': titles('a1', 'a2', null),
  'removePostsOfEither: DELETE, the whole or() is left out': titles(null, 'a2', null),
  'removeUsersNotPosted: DELETE, the condition of notInSubquery() is left out': names('Ada', 'Bob', null),
  'removeUsersNotPosted: DELETE, the condition of notInSubquery() is not left out': names('Ada', null, null),
  'removeUsersWithPost: DELETE, the condition of exists() is left out': names(null, null, 'Cy'),
  'removeUsersWithPost: DELETE, the condition of exists() is not left out': names(null, 'Bob', 'Cy'),
  // Every part but 14 has no `gone`, and 2 is the only one of the kind 'y'. The default of `post_count` is 0.
  'usersOfParts: in a subquery, a null beside what is left out': reads(1, 2, 3),
  'usersOfParts: in a subquery, a null beside what is not': reads(2),
  'usersOfParts: in a subquery, the same condition with a value': reads(),
  // Every post has a status.
  'usersOfPosts: in a subquery, a null that no row has': reads(),
  'usersOfPosts: in a subquery, a value in its place': reads(1),
  'changeUser: UPDATE to null, beside a column that is left out': (v) =>
    expect(state(v).map((r) => [id(r.id), r.name, id(r.post_count)])).toEqual([[1, null, 2], [2, 'Bob', 1], [3, 'Cy', 0]]),
  'createCountedUsers: a column left out in one row of a batch has its default': (v) =>
    expect(state(v).filter((r) => id(r.id) > 4).map((r) => [id(r.id), r.name, id(r.post_count)])).toEqual([[5, null, 0], [6, 'Di', 4]]),
  // The default of `note` is 'empty', of `label` 'unnamed' and of `amount` 7.
  'createNotedSettings: a null is written in the rows of a batch, not the default': (v) =>
    expect(state(v).filter((r) => id(r.id) > 4).map((r) => [id(r.id), r.label, r.note, id(r.amount)])).toEqual([[5, 'unnamed', null, 9], [6, 'x', 'n6', 7]]),
};

// @verifies COND-6, FR-025-05, FR-025-06, FR-025-07
it('each case is held here', () => {
  expect(Object.keys(HELD).sort()).toEqual(exec.map((c) => c.id).sort());
});

// @verifies COND-6, FR-025-05, FR-025-06, FR-025-07
it.each(Object.keys(HELD))('%s', (name) => {
  const found = vectors.filter((v) => v.case === name);
  expect(found.map((v) => v.dialect).sort()).toEqual(['mysql', 'postgres', 'sqlite']);
  for (const v of found) HELD[name](v);
});
