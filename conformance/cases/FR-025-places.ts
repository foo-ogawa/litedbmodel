/**
 * A condition left out per call, by where it is written: alone, inside an `or()`, in a relation, in each kind of subquery, in
 * the conditions of an update and a delete, and on a model that is a query. Users 1 and 2 wrote posts, 3 wrote none; the posts
 * are 10 (of 1, live, 'a1'), 11 (of 1, draft, 'a2') and 12 (of 2, live, 'b1').
 *
 * Those of a read alone, inside an `or()` and on `ConfFirstTwo` are in `harness.ts` (`optionalOnlyFeed`, `eitherFeed`, `viewFeed`).
 */
import { POSTS_STATE, type ExecCase, type GuardCase } from '../harness';

const USERS_STATE = 'SELECT id, name, post_count FROM conf_users ORDER BY id';
const read = { verifies: ['FR-025-06'] } as const;
const posts = { writes: true, dbState: [POSTS_STATE], ...read } as const;
const users = { writes: true, dbState: [USERS_STATE], ...read } as const;

/** Each kind of subquery, with none, either and both of its conditions given. */
const KINDS = [['usersPosted', 'inSubquery()'], ['usersNotPosted', 'notInSubquery()'], ['usersWithPost', 'exists()'], ['usersWithoutPost', 'notExists()']] as const;
const GIVEN = [
  ['every condition is left out', {}],
  ['the second is left out', { status: 'draft' }],
  ['the first is left out', { title: 'b1' }],
  ['none is left out', { status: 'live', title: 'a2' }], // no post is both
] as const;

// @implements GEN-2
export const exec: readonly ExecCase[] = [
  // In a relation.
  { id: 'usersWithNarrowedPosts: in the where of a relation', entry: 'usersWithNarrowedPosts', input: {}, relationFields: { unnarrowedPosts: ['id', 'author_id', 'title', 'status', 'created_at'], namedPosts: ['id', 'author_id', 'title', 'status', 'created_at'] }, ...read },
  // In each kind of subquery.
  ...KINDS.flatMap(([entry, kind]) => GIVEN.map(([given, input]): ExecCase => ({ id: `${entry}: in ${kind}, ${given}`, entry, input, ...read }))),
  { id: 'someUsersPosted: in a subquery and beside it, both are left out', entry: 'someUsersPosted', input: { minId: 2, limit: 5 }, ...read },
  { id: 'someUsersPosted: in a subquery, beside a condition that is not left out', entry: 'someUsersPosted', input: { minId: 1, limit: 5, name: 'Ada' }, ...read },
  { id: 'someUsersPosted: beside a subquery whose condition is not left out', entry: 'someUsersPosted', input: { minId: 1, limit: 5, status: 'draft' }, ...read },
  // On a model that is a query.
  { id: 'postsOfQuery: on a query with a value, the condition is left out', entry: 'postsOfQuery', input: { authorId: 1, limit: 5 }, ...read },
  { id: 'postsOfQuery: on a query with a value, the condition is not left out', entry: 'postsOfQuery', input: { authorId: 1, limit: 5, title: 'a2' }, ...read },
  // In the conditions of an UPDATE.
  { id: 'retitlePosts: UPDATE, the condition is left out', entry: 'retitlePosts', input: { ids: [10, 11], to: 'new' }, ...posts },
  { id: 'retitlePosts: UPDATE, the condition is not left out', entry: 'retitlePosts', input: { ids: [10, 11], to: 'new', status: 'draft' }, ...posts },
  { id: 'retitlePostsOfEither: UPDATE, a side of the or() is left out', entry: 'retitlePostsOfEither', input: { ids: [10, 11, 12], to: 'new', status: 'draft' }, ...posts },
  { id: 'retitlePostsOfEither: UPDATE, the whole or() is left out', entry: 'retitlePostsOfEither', input: { ids: [10, 12], to: 'new' }, ...posts },
  { id: 'renameUsersPosted: UPDATE, the condition of inSubquery() is left out', entry: 'renameUsersPosted', input: { to: 'new' }, ...users },
  { id: 'renameUsersPosted: UPDATE, the condition of inSubquery() is not left out', entry: 'renameUsersPosted', input: { to: 'new', status: 'draft' }, ...users },
  { id: 'renameUsersWithoutPost: UPDATE, the condition of notExists() is left out', entry: 'renameUsersWithoutPost', input: { to: 'new' }, ...users },
  { id: 'renameUsersWithoutPost: UPDATE, the condition of notExists() is not left out', entry: 'renameUsersWithoutPost', input: { to: 'new', status: 'draft' }, ...users },
  // In those of a DELETE.
  { id: 'removePosts: DELETE, the condition is left out', entry: 'removePosts', input: { ids: [10, 11] }, ...posts },
  { id: 'removePosts: DELETE, the condition is not left out', entry: 'removePosts', input: { ids: [10, 11], status: 'draft' }, ...posts },
  { id: 'removePostsOfEither: DELETE, a side of the or() is left out', entry: 'removePostsOfEither', input: { ids: [10, 11, 12], authorId: 2 }, ...posts },
  { id: 'removePostsOfEither: DELETE, the whole or() is left out', entry: 'removePostsOfEither', input: { ids: [10, 12] }, ...posts },
  { id: 'removeUsersNotPosted: DELETE, the condition of notInSubquery() is left out', entry: 'removeUsersNotPosted', input: {}, ...users },
  { id: 'removeUsersNotPosted: DELETE, the condition of notInSubquery() is not left out', entry: 'removeUsersNotPosted', input: { status: 'draft' }, ...users },
  { id: 'removeUsersWithPost: DELETE, the condition of exists() is left out', entry: 'removeUsersWithPost', input: {}, ...users },
  { id: 'removeUsersWithPost: DELETE, the condition of exists() is not left out', entry: 'removeUsersWithPost', input: { status: 'draft' }, ...users },
  // A null is not left out there either: of the parts, 14 alone has a `gone`, and 2 alone is of the kind 'y'.
  { id: 'usersOfParts: in a subquery, a null beside what is left out', entry: 'usersOfParts', input: { gone: null }, verifies: ['FR-025-05', 'FR-025-06'] },
  { id: 'usersOfParts: in a subquery, a null beside what is not', entry: 'usersOfParts', input: { gone: null, kind: 'y' }, verifies: ['FR-025-05', 'FR-025-06'] },
  { id: 'usersOfParts: in a subquery, the same condition with a value', entry: 'usersOfParts', input: { gone: 'g' }, verifies: ['FR-025-05', 'FR-025-06'] },
  { id: 'usersOfPosts: in a subquery, a null that no row has', entry: 'usersOfPosts', input: { status: null }, verifies: ['FR-025-05', 'FR-025-06'] },
  { id: 'usersOfPosts: in a subquery, a value in its place', entry: 'usersOfPosts', input: { status: 'draft' }, verifies: ['FR-025-05', 'FR-025-06'] },
  { id: 'changeUser: UPDATE to null, beside a column that is left out', entry: 'changeUser', input: { id: 1, name: null }, ...users, verifies: ['FR-025-02', 'FR-025-05'] },
  { id: 'createCountedUsers: a column left out in one row of a batch has its default', entry: 'createCountedUsers', input: { rows: [{ id: 5, name: null }, { id: 6, name: 'Di', post_count: 4 }] }, writes: true, dbState: [USERS_STATE], verifies: ['FR-025-07'] },
  { id: 'createNotedSettings: a null is written in the rows of a batch, not the default', entry: 'createNotedSettings', input: { rows: [{ id: 5, note: null, amount: 9 }, { id: 6, note: 'n6', label: 'x' }] }, writes: true, dbState: ['SELECT id, label, note, amount FROM conf_settings ORDER BY id'], verifies: ['FR-025-05', 'FR-025-07'] },
];

// @implements GEN-2
export const guard: readonly GuardCase[] = [];
