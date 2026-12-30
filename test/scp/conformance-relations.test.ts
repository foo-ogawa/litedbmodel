/** What the corpus of `conformance/cases/FR-030.ts` holds, written by hand from the seed in `conformance/harness.ts`: the corpus is captured from the pipeline, and cannot say by itself whether a result is right. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ExecVector } from '../../conformance/harness';

const { vectors } = JSON.parse(readFileSync(join(__dirname, '../../conformance/vectors/exec.json'), 'utf8')) as { vectors: ExecVector[] };
type Row = Record<string, unknown>;
const id = (v: unknown): number => Number((v as { $bigint?: string }).$bigint ?? v);
/** The id of a row, or those of a list of them. */
const ids = (of: unknown): unknown => (Array.isArray(of) ? of.map((r: Row) => id(r.id)) : of === null ? null : id((of as Row).id));

/** Of each relation, the ids of the children of each parent: `[parent, children]`. The first parent is also read alone. */
const CHILDREN: Record<string, [number, unknown][]> = {
  // Posts 10 (live) and 11 (draft) are of user 1, post 12 (live) of user 2.
  livePosts: [[1, [10]], [2, [12]], [3, []]],
  author: [[10, 1], [11, 1], [12, 2]],
  // Profiles 1 and 2 are of member 1, and the first is its profile.
  profile: [[1, 1], [2, 3]],
  // Member 1 is of group 1 and member 2 of group 2: items 2 and 3 are of a member, and of the group of the other.
  items: [[1, [1]], [2, [4]]],
  item: [[1, 1], [2, 4]],
  lastItems: [[1, [1]], [2, [4]]],
  member: [[1, 1], [2, null], [3, null], [4, 2]],
  // The times of the slots 1 and 2 differ in the last of six digits.
  bookings: [[1, [11]], [2, [12]], [3, [13]]],
  roomBookings: [[1, [11]], [2, [12]], [3, [13]]],
  // Below 13 by the relation, above 11 by the model.
  keptBookings: [[2, [12]], [1, []], [3, []]],
  queriedById: [[1, [11]], [2, [12]], [3, [13]]],
  queriedByAt: [[1, [11]], [2, [12]], [3, [13]]],
  queriedByRoom: [[1, [11]], [2, [12]], [3, [13]]],
  lastQueriedByAt: [[1, [11]], [2, [12]], [3, [13]]],
  lastQueriedByRoom: [[1, [11]], [2, [12]], [3, [13]]],
  // Lit: 11, 13 and 18. Not: 12, 14, 16 and 17. The levels: 0.5 of 11, 14 and 18; 90.28571428571429 of 12 alone; 2.75 of 13.
  lampsByLit: [[1, [11, 13, 18]], [2, [12, 14, 16, 17]], [3, [11, 13, 18]], [4, []]],
  lampsByLevel: [[1, [11, 14, 18]], [2, [12]], [3, [13]], [4, [11, 14, 18]]],
  lampsByBoth: [[1, [11, 18]], [2, [12]], [3, [13]], [4, []]],
  lastLampByBoth: [[1, [18]], [2, [12]], [3, [13]], [4, []]],
  // Shelf 10 has the tags 100 and 101, and shelf 12 the tag 102.
  labels: [[10, [100, 101]], [12, [102]]],
  // Mates 1 and 2 are of one team. (The old mates, of another table, are below.)
  pals: [[1, [1, 2]], [2, [1, 2]]],
  // Uses 11 and 12 are of the bytes of token 1, 11 alone of its part; 13 of those of token 2, of another part. Token 3 has none.
  tokenUses: [[1, [11, 12]], [2, [13]], [3, []], [4, []]],
  lastTokenUse: [[1, [12]], [2, [13]], [3, []], [4, []]],
  partUses: [[1, [11]], [2, []], [3, []], [4, []]],
  lastPartUse: [[1, [11]], [2, []], [3, []], [4, []]],
  tokenOf: [[11, 1], [12, 1], [13, 2], [14, null], [15, null]],
  // Post 11 is newer than post 10. The posts of user 1 are two, and one row of the authors, which has no id.
  newPosts: [[1, [11, 10]], [2, [12]], [3, []]],
  oldPosts: [[1, [10, 11]], [2, [12]], [3, []]],
  firstPost: [[1, [10]], [2, [12]], [3, []]],
  newPost: [[1, 11], [2, 12], [3, null]],
  // Payments 11 and 12 have the amount and the time of payers 1 and 2, with more digits; no payment is of payer 3. As texts, `1.0` and `1.00` are two.
  paidByAmount: [[1, [11]], [2, [12]], [3, []]],
  paidByAt: [[1, [11]], [2, [12]], [3, []]],
  paidByUid: [[1, [11]], [2, [12]], [3, []]],
  paidByExact: [[1, []], [2, [12]], [3, []]],
  paidByAmountAndAt: [[1, [11]], [2, [12]], [3, []]],
  paidByCode: [[1, [11]], [2, [12]], [3, []]],
  // `AB` is `ab` by the collation of MySQL alone. Payment 11 is `AB` of part 1, payment 14 `ab` of part 2.
  paidByWord: [[1, [14]], [2, [12]], [3, []]],
  lastPaidByWord: [[1, [14]], [2, [12]], [3, []]],
  paidByPartAndWord: [[1, []], [2, [12]], [3, []]],
  payerByWord: [[11, null], [12, 2], [13, null], [14, 1]],
};
const ON_MYSQL: typeof CHILDREN = { paidByWord: [[1, [11, 14]], [2, [12]], [3, []]], paidByPartAndWord: [[1, [11]], [2, [12]], [3, []]], payerByWord: [[11, 1], [12, 2], [13, null], [14, 1]] };
/** The one statement more, by which the database is asked for the keys equal to those without a row (FR-001-06), of the rows read together. */
const ASKED: Record<string, readonly string[]> = { paidByUid: ['mysql'], paidByCode: ['postgres'], paidByWord: ['mysql'], paidByPartAndWord: ['mysql'], payerByWord: ['mysql', 'postgres', 'sqlite'] };
/** SQLite has the UUIDs as texts, of which `AA` is not `aa`. */
const ON_SQLITE: typeof CHILDREN = { paidByUid: [[1, []], [2, [12]], [3, []]] };

const found = (name: string): ExecVector[] => {
  const of = vectors.filter((v) => v.case === name);
  expect(of.map((v) => v.dialect).sort(), name).toEqual(['mysql', 'postgres', 'sqlite']);
  return of;
};

// @verifies REL-1-01, REL-2-01, REL-3-01, FR-001-01, FR-001-02, FR-001-03, FR-030-07, FR-030-10
it.each(Object.keys(CHILDREN))('uses: %s', (relation) => {
  const of = (rows: Row[]): unknown => rows.map((r) => [id(r.id), ids(r[relation])]);
  const children = (v: ExecVector): [number, unknown][] => (v.dialect === 'sqlite' && ON_SQLITE[relation]) || (v.dialect === 'mysql' && ON_MYSQL[relation]) || CHILDREN[relation];
  for (const v of found(`uses: ${relation} of one row`)) expect(of(v.expectedResult as unknown as Row[]), v.dialect).toEqual([children(v)[0]]);
  for (const v of found(`uses: ${relation} of the rows read together`)) {
    expect(of(v.expectedResult as unknown as Row[]), v.dialect).toEqual([...children(v)].sort((a, b) => a[0] - b[0]));
    expect(v.expectedStatements, v.dialect).toHaveLength(ASKED[relation]?.includes(v.dialect) === true ? 3 : 2); // the parents, and the relation
  }
});

// @verifies GEN-7
it('uses: each column of one type has the value of its own', () => {
  for (const v of found('uses: labels of the rows read together')) expect((v.expectedResult as unknown as Row[]).map(({ zone, Body, class: kind, area, code }) => [zone, Body, kind, area, code]), v.dialect).toEqual([['z1', 'b1', 'k1', null, 'c1'], [null, 'b2', 'k2', 'a2', 'c2']]);
});

// @verifies GEN-7, FR-030-07
it('uses: the same relation of two models of the same columns reads the table of each', () => {
  for (const v of found('uses: pals of one row of another model')) expect((v.expectedResult as unknown as Row[]).map((m) => ids(m.pals)), v.dialect).toEqual([[1, 3]]);
  for (const v of found('uses: pals of the rows read together of another model')) expect((v.expectedResult as unknown as Row[]).map((m) => ids(m.pals)), v.dialect).toEqual([[1, 3], [2], [1, 3]]);
  for (const v of found('matesRead: the same relation of two models, read in the method')) {
    const { now, old } = v.expectedResult as unknown as { now: unknown[]; old: unknown[] };
    expect([now.map(id), old.map(id)], v.dialect).toEqual([[2, 2], [2, 1, 2]]);
  }
});

// @verifies FR-001-02, FR-001-03
it('tokensRead: relations keyed by bytes, read in the method', () => {
  for (const v of found('tokensRead: relations keyed by bytes, read in the method')) {
    expect((v.expectedResult as unknown as Row[]).map((t) => [t.id, t.uses, t.parts, t.last].map((x) => (Array.isArray(x) ? x.map(id) : id(x)))), v.dialect).toEqual([[1, [11, 12], [11], [12]], [2, [13], [], [13]], [3, [], [], []], [4, [], [], []]]);
    expect(v.expectedStatements, v.dialect).toHaveLength(4);
  }
});

// @verifies MODEL-2-02, FR-026-01
it('uses: of a model with a group of its own', () => {
  for (const relation of ['asAuthor', 'asLastAuthor']) {
    for (const v of found(`uses: ${relation} of the rows read together`)) expect((v.expectedResult as unknown as Row[]).map((w) => (w[relation] as Row[]).map((a) => id(a.author_id))), v.dialect).toEqual([[1], [2], []]);
  }
  for (const v of found('writersRead: relations of models with an order and a group of their own, read in the method')) {
    expect((v.expectedResult as unknown as Row[]).map((w) => [id(w.id), (w.posts as unknown[]).map(id), id(w.authors)]), v.dialect).toEqual([[1, [11, 10], 1], [2, [12], 1], [3, [], 0]]);
  }
});

// @verifies FR-001-03, FR-001-06
it('uses: a relation of a text whose keys are all met sends no statement more', () => {
  for (const v of found('uses: payerByWord of rows that all have one as it is written')) {
    expect((v.expectedResult as unknown as Row[]).map((r) => ids(r.payerByWord)), v.dialect).toEqual([2, 1]);
    expect(v.expectedStatements, v.dialect).toHaveLength(2);
  }
  const read = (name: string, of: (r: Row) => unknown): Record<string, unknown> => Object.fromEntries(found(name).map((v) => [v.dialect, (v.expectedResult as unknown as Row[]).map(of)]));
  expect(read('payersRead: a relation of a text, read in the method', (r) => id(r.paid))).toEqual({ mysql: [2, 1, 0], postgres: [1, 1, 0], sqlite: [1, 1, 0] });
  expect(read('paymentsRead: a relation of a text to one row, read in the method', (r) => (r.payer === null ? null : id(r.payer)))).toEqual({ mysql: [1, 2, null, 1], postgres: [null, 2, null, 1], sqlite: [null, 2, null, 1] });
});

// @verifies FR-030-03, FR-030-04, FR-030-08, FR-001-04, FR-001-05
it('uses: of several levels, of a filter, and of no key', () => {
  const rows = (name: string): Row[][] => found(name).map((v) => v.expectedResult as unknown as Row[]);
  for (const v of found('uses: none, and no statement is sent for a relation')) expect(v.expectedStatements, v.dialect).toHaveLength(1);
  for (const users of rows('uses: three levels, each by one statement')) {
    // The authors of the live posts are their users, who have the notes 1 and 3 (2 and 4 are archived); tag 100 and 101 are of post 10.
    expect(users.map((u) => (u.livePosts as Row[]).map((p) => [id(p.id), ids(p.author), ids((p.author as Row).notes), ids(p.tags)]))).toEqual([[[10, 1, [1], [100, 101]]], [[12, 2, [3], [102]]], []]);
  }
  for (const v of found('uses: three levels, each by one statement')) expect(v.expectedStatements, v.dialect).toHaveLength(5);
  // Of the users 1 and 3: note 1, and none, since note 4 is archived. The first post of user 1 is 10, of its two.
  for (const users of rows('uses: a relation to a model with a filter, whose rows it leaves out')) expect(users.map((u) => ids(u.notes))).toEqual([[1], []]);
  for (const users of rows('uses: other relations of the rows of the same method')) expect(users.map((u) => [ids(u.notes), ids(u.topPosts)])).toEqual([[[1], [10]], [[3], [12]], [[], []]]);
  // Profile 3 alone has a mentor, member 1, whose item is 1.
  for (const v of found('uses: of rows whose keys are all null')) expect(v.expectedStatements, v.dialect).toHaveLength(1);
  for (const profiles of rows('uses: of rows of which one has a key')) expect(profiles.map((p) => (p.mentor === null ? null : [ids(p.mentor), ids((p.mentor as Row).items)]))).toEqual([null, null, [1, [1]]]);
});
