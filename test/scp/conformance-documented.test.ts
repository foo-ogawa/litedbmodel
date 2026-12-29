/**
 * The frozen conformance corpus holds what the documentation says, for the cases below, on the three databases.
 *
 * The corpus is captured from the pipeline, so it cannot say by itself whether a result is right. Each expected value here is
 * written by hand from the seed in `conformance/harness.ts` and the line of the documentation, or the published test, that
 * its comment names; the other languages are compared with the same corpus.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeValue, type ExecVector, type ExpectErrorVector, type Vector } from '../../conformance/harness';

const vectorsIn = (suite: string): Vector[] => (JSON.parse(readFileSync(join(__dirname, `../../conformance/vectors/${suite}.json`), 'utf8')) as { vectors: Vector[] }).vectors;
const exec = vectorsIn('exec') as ExecVector[];
const guard = vectorsIn('guard') as ExpectErrorVector[];

/** The vectors of a case: one per database. */
function onEach<V extends ExecVector | ExpectErrorVector>(vectors: readonly V[], name: string): V[] {
  const found = vectors.filter((v) => v.case === name);
  expect(found.map((v) => v.dialect).sort(), name).toEqual(['mysql', 'postgres', 'sqlite']);
  return found;
}

/** The case gives `result` on every database, and leaves `states`, the rows of each query on its tables. */
function gives(name: string, result: unknown, ...states: unknown[][]): void {
  it(name, () => {
    for (const v of onEach(exec, name)) {
      expect(v.expectedResult, v.dialect).toEqual(encodeValue(result));
      expect((v.expectedDbState ?? []).map((s) => s.rows), v.dialect).toEqual(encodeValue(states));
    }
  });
}

// A write without `returning` gives null: README.md@a93f47ca line 417.

// @verifies COL-5-01, COND-10
describe('conformance corpus: a column named otherwise than its property', () => {
  // README.md@a93f47ca lines 301 and 340-343: property `email`, column `mail_addr`; the key takes a column name too. The condition is
  // `eq`: docs/api/interfaces/Column.md@a93f47ca line 45
  gives('accountOf: a row by a column named otherwise', { id: 2n, email: 'bob@example.com', name: 'Bob', origin: 'seed' });
  // README.md@a93f47ca line 349: `columnName` is the database column name
  gives('renameAccount: UPDATE of a column named otherwise', null, [
    { account_id: 1n, mail_addr: 'ada@example.com', display_name: 'Ada', constructor: null },
    { account_id: 2n, mail_addr: 'bob@example.com', display_name: 'Bobby', constructor: 'seed' },
  ]);
});

// @verifies CRUD-5-01
describe('conformance corpus: onConflictUpdate', () => {
  // README.md@a93f47ca lines 534-538 and ReadmeConformance.test.ts@a93f47ca lines 514-522: the row that is there gets the
  // columns of `onConflictUpdate`, so it keeps its id
  gives('saveAccount: onConflictUpdate on an address that is there', null, [
    { account_id: 1n, mail_addr: 'ada@example.com', display_name: 'Ada L.', constructor: null },
    { account_id: 2n, mail_addr: 'bob@example.com', display_name: 'Bob', constructor: 'seed' },
  ]);
  // README.md@a93f47ca line 534: "Insert or update"
  gives('saveAccount: onConflictUpdate on a new address', null, [
    { account_id: 1n, mail_addr: 'ada@example.com', display_name: 'Ada', constructor: null },
    { account_id: 2n, mail_addr: 'bob@example.com', display_name: 'Bob', constructor: 'seed' },
    { account_id: 9n, mail_addr: 'cy@example.com', display_name: 'Cy', constructor: null },
  ]);
});

// @verifies COND-10-01
describe('conformance corpus: the condition methods of a column', () => {
  // docs/api/interfaces/Column.md@a93f47ca lines 79 (ne), 105 (gt), 131 (gte), 157 (lt), 183 (lte), 209 (like), 235 (notLike),
  // 287 (between), 314 (in), 341 (notIn), 367 (isNull) and 387 (isNotNull): only parts 1 and 2 hold for all of them
  gives('matchingParts: the condition methods of a column', [{ id: 1n }, { id: 2n }]);
});

// @verifies COND-8
describe('conformance corpus: the value helpers', () => {
  // docs/api-guide.md@a93f47ca lines 279 (dbNull), 280 (dbNotNull) and 284 (dbIn), docs/api/functions/dbTrue.md@a93f47ca line 11
  // and dbFalse.md line 11: only parts 1 and 2 hold for all of them
  gives('partsByHelpers: dbTrue, dbFalse, dbNull, dbNotNull and dbIn', [{ id: 1n }, { id: 2n }]);
  // docs/api-guide.md@a93f47ca line 290 (dbNow writes the time) and docs/api/functions/dbNull.md@a93f47ca line 11 ("a NULL
  // value"): stamp 4 has a time, and stamp 1 has none any more
  gives('stampNow: dbNow and dbNull written', null, [{ id: 2n }, { id: 3n }, { id: 4n }]);
});

// @verifies COND-2, COND-1-02
describe('conformance corpus: the sql template', () => {
  // docs/sql-tagged-template.md@a93f47ca lines 177-184: columns, a model and a list in one template. Tags 100 and 102 are of
  // posts 10 and 12, and 'b1' is the title of post 12
  gives('postsTagged: a sql template with columns, a model and a list', [{ id: 10n, title: 'a1' }]);
  // docs/sql-tagged-template.md@a93f47ca line 184: a value is a parameter. Tag 100 is before the first one asked for
  gives('postsTagged: the tag it starts from', [{ id: 12n, title: 'b1' }]);
  // README.md@a93f47ca line 1610: "Values interpolated via `${}` are automatically parameterized". 'world' is the tag of post 12
  gives('postsTagged: a value that is SQL', [{ id: 12n, title: 'b1' }]);
  // docs/sql-tagged-template.md@a93f47ca lines 179 (sql.raw), 180 (sql.ref), 182 (a nested template) and 185 (null): posts 10 and
  // 12 have a tag of the list, and the query takes the last of them
  gives('newestTaggedOf: sql.ref, sql.raw, null and a nested template', [{ id: 12n, author: 'Bob', note: null }]);

  // README.md@a93f47ca line 1610, and docs/sql-tagged-template.md@a93f47ca line 15 for the value beside the template
  it('sends a value as a parameter, whatever is in it', () => {
    for (const v of onEach(exec, 'postsTagged: a value that is SQL')) {
      expect(v.expectedStatements, v.dialect).toHaveLength(1);
      const [{ sql, params }] = v.expectedStatements;
      expect(params, v.dialect).toEqual(expect.arrayContaining(["' OR '1'='1", "a1' OR '1'='1"]));
      expect(sql, v.dialect).not.toContain("'1'");
    }
  });
});

// @verifies COND-4-01
describe('conformance corpus: a text in a LIKE pattern', () => {
  const phrases = [{ id: 1n, body: '50% off' }, { id: 2n, body: '500 off' }, { id: 3n, body: 'a_b\\c' }, { id: 4n, body: 'axb\\c' }, { id: 5n, body: 'a_bc' }];
  // README.md@a93f47ca lines 656-661 and StoredValues.test.ts@a93f47ca line 95: `50%` is not in '500 off'
  gives('phrasesWith: a text with %', [{ id: 1n, body: '50% off' }], phrases);
  // README.md@a93f47ca lines 656-661 and StoredValues.test.ts@a93f47ca line 96: `_` is not any character, and `\` is one
  gives('phrasesWith: a text with _ and \\', [{ id: 3n, body: 'a_b\\c' }], phrases);
});

// @verifies COND-3-01
describe('conformance corpus: or(), order, limit and offset', () => {
  // README.md@a93f47ca lines 671-677: `or()` is one condition beside the other, and `desc()` the order. Posts 11 and 12 are above
  // 10; one is of author 1 and the other `live`
  gives('eitherPage: or() in one parenthesis, descending', [{ id: 12n }, { id: 11n }]);
  // Mysql.test.ts@a93f47ca lines 419-431: `offset` leaves out the first rows, and `limit` ends the page
  gives('eitherPage: limit and offset', [{ id: 11n }]);
});

// @verifies COND-12, COND-14
describe('conformance corpus: a Date in a condition', () => {
  const stamps = [1n, 2n, 3n, 4n, 5n].map((id) => ({ id }));
  // DatetimeTimezone.test.ts@a93f47ca line 191: a Date finds the row it was written to
  gives('stampsWrittenAt: a Date compared with a datetime column', [{ id: 4n }], stamps);
  // docs/api-guide.md@a93f47ca line 127: a Date in a condition written as text. Stamp 5 is after it, and stamp 4 is not
  gives('stampsWrittenAfter: a Date in a condition written as text', [{ id: 5n }], stamps);
});

// @verifies CRUD-1-01
describe('conformance corpus: findOne, findById and count', () => {
  // docs/api/classes/DBModel.md@a93f47ca lines 1384 and 1412: "Find first record", "Model instance or null"
  gives('newestPostOf: findOne gives the first row', { id: 11n, title: 'a2' });
  // docs/api/classes/DBModel.md@a93f47ca line 1412: null when there is none
  gives('newestPostOf: findOne of no row is null', null);
  // README.md@a93f47ca lines 498-505: the rows of the keys
  gives('postsOfIds: findById, one key of no row', [{ id: 10n, title: 'a1' }, { id: 12n, title: 'b1' }]);
  // docs/api/classes/DBModel.md@a93f47ca line 1476: "Count records". Posts 10 and 12 are `live`
  gives('countPosts: count', 2n);
});

// @verifies MODEL-2-01
describe('conformance corpus: the default options of a model', () => {
  // README.md@a93f47ca lines 254 and 256, and ReadmeConformance.test.ts@a93f47ca line 457: the columns of `select`, in the `order`
  gives('entries: the order and the select of the model', [{ id: 2n, title: 'B' }, { id: 1n, title: 'A' }]);
  // README.md@a93f47ca line 257: `updateTable` is the table of INSERT and UPDATE, and the other one stays as it is
  gives('writeEntries: the updateTable of the model', null, [
    { id: 1n, title: 'A2', created_at: '2026-01-01' },
    { id: 3n, title: 'C', created_at: '2026-03-01' },
  ], [
    { id: 1n, title: 'A', created_at: '2026-01-01' },
    { id: 2n, title: 'B', created_at: '2026-02-01' },
  ]);
  // README.md@a93f47ca line 258: `group` is the GROUP BY. Author 1 has two posts
  gives('postAuthors: the group of the model', [{ author_id: 1n }, { author_id: 2n }]);
});

// @verifies MODEL-3-01
describe('conformance corpus: where a default filter does not apply', () => {
  const note = (id: bigint, author_id: bigint, body: string, archived: bigint) => ({ id, author_id, body, archived });
  // README.md@a93f47ca line 262: not to `create`
  gives('createArchivedNote: create of a row the default filter excludes', null, [
    note(1n, 1n, 'n1', 0n), note(2n, 1n, 'n2 archived', 1n), note(3n, 2n, 'n3', 0n), note(4n, 3n, 'n4 archived', 1n), note(5n, 2n, 'n5', 1n),
  ]);
  // README.md@a93f47ca line 262: not to an upsert, which updates note 2, and only the column of `onConflictUpdate`
  gives('saveNote: onConflictUpdate of a row the default filter excludes', null, [
    note(1n, 1n, 'n1', 0n), note(2n, 1n, 'n2 saved', 1n), note(3n, 2n, 'n3', 0n), note(4n, 3n, 'n4 archived', 1n),
  ]);
  // README.md@a93f47ca line 262: not to the subquery of `exists()`. The one note of user 3 is archived
  gives('usersWithAnyNote: exists() without the default filter of its target', [{ id: 1n }, { id: 2n }, { id: 3n }]);
});

// @verifies RAW-1-01, MODEL-3-01
describe('conformance corpus: Model.query', () => {
  // README.md@a93f47ca line 1188: "The SQL you write is exactly what runs", so the archived notes are in it (line 262); docs/api-guide.md@a93f47ca
  // lines 330-332: a `?` takes a value, and the rows are of the model
  gives('rawPostCounts: Model.query of an aggregate', [{ author_id: 1n, posts: 1n }]);
  gives('rawNotes: Model.query', [
    { id: 2n, author_id: 1n, body: 'n2 archived', archived: 1n },
    { id: 3n, author_id: 2n, body: 'n3', archived: 0n },
    { id: 4n, author_id: 3n, body: 'n4 archived', archived: 1n },
  ]);
});

// @verifies COND-5-01, COND-7-01, COND-11
describe('conformance corpus: subqueries, and the order of NULLs', () => {
  // Of the authors of 'a1' and 'b1', Ada and Bob, the author of 'b1' is left out
  gives('usersBySubqueries: inSubquery and notInSubquery', [{ id: 1n }]);
  gives('usersWithoutNote: notExists', [{ id: 1n }, { id: 3n }]);
  // Part 14 alone has a `gone`, and part 15 no `seen`
  gives('partsBetween: two conditions on one column, and NULLs last and first', [{ id: 14n }, { id: 15n }, { id: 13n }]);
});

// @verifies QM-1-01
describe('conformance corpus: a query-based model', () => {
  // README.md@a93f47ca lines 1310-1329: the query is a CTE, and the condition, the order and the page are of its rows, posts 10 and 11
  gives('firstTwoPage: condition, order and page on a query', [{ id: 10n, title: 'a1' }]);
  // README.md@a93f47ca lines 1331-1374: the arguments of `withQuery` are in the CTE, so a post out of the period is in no count
  gives('authorReport: a query with arguments, a condition, an order and a page', [
    { author_id: 1n, author: 'Ada', posts: 2n, statuses: 2n, total: 4n, first_at: '2026-02-01' },
    { author_id: 2n, author: 'Bob', posts: 1n, statuses: 1n, total: 1n, first_at: '2026-01-15' },
  ]);
  gives('authorReport: the period is applied before the rows are counted', [{ author_id: 1n, author: 'Ada', posts: 1n, statuses: 1n, total: 2n, first_at: '2026-02-01' }]);
  gives('authorReport: the second page', [{ author_id: 2n, author: 'Bob', posts: 1n, statuses: 1n, total: 1n, first_at: '2026-01-15' }]);
  gives('countReported: count of a query with arguments', 1n);
  gives('messageStats: an aggregate from a time on', [
    { to_box: 'a', from_box: 'x', n: 2n, first_at: 1766800001000n, last_at: 1766800004000n },
    { to_box: 'b', from_box: 'x', n: 1n, first_at: 1766800003000n, last_at: 1766800003000n },
    { to_box: 'a', from_box: 'y', n: 1n, first_at: 1766800002000n, last_at: 1766800002000n },
  ]);
  gives('messageStats: no row from the time on', []);
  gives('messageStatsOf: with a condition, an order and a page', [{ to_box: 'a', from_box: 'y', n: 1n, first_at: 1766800002000n, last_at: 1766800002000n }]);
  gives('readStats: the rows of a NULL time are not counted', [{ to_box: 'a', n: 1n }, { to_box: 'b', n: 1n }]);
  gives('messageBounds: the first and the last time', [{ n: 4n, first_at: 1766800001000n, last_at: 1766800004000n }]);
  gives('messageBounds: NULL times of no row', [{ n: 0n, first_at: null, last_at: null }]);
  gives('postCountsOfView: a view of the database', [{ author_id: 1n, posts: 2n }]);
  // README.md@a93f47ca lines 1310-1329: the one row of the query is of Bob, though Ada has a post with a tag, too
  gives('newestTaggedOf: the condition is on the row of the query', []);
});

// @verifies WRITE-1-01
describe('conformance corpus: rows that list their columns in different orders', () => {
  // README.md@a93f47ca lines 439-442: a row is a list of [column, value], and each value is of the column beside it
  gives('createTwoTags: rows that list their columns in different orders', null, [
    { id: 100n, post_id: 10n, label: 'greeting' },
    { id: 101n, post_id: 10n, label: 'first' },
    { id: 102n, post_id: 12n, label: 'world' },
    { id: 103n, post_id: 11n, label: 'x' },
    { id: 104n, post_id: 11n, label: 'y' },
  ]);
  // README.md@a93f47ca lines 466-470: the same for updateMany
  gives('relabelTwoTags: rows that list their columns in different orders', null, [
    { id: 100n, post_id: 10n, label: 're-100' },
    { id: 101n, post_id: 10n, label: 'first' },
    { id: 102n, post_id: 12n, label: 're-102' },
  ]);
});

// @verifies CRUD-8-01
describe('conformance corpus: the statements of a batch', () => {
  // README.md@a93f47ca lines 571-579: the slices of the loop are all written
  gives('relabelTagsInSlices: one UPDATE per slice', null, [
    { id: 100n, post_id: 10n, label: 'r0' },
    { id: 101n, post_id: 10n, label: 'r1' },
    { id: 102n, post_id: 12n, label: 'r2' },
  ]);
  // README.md@a93f47ca lines 571-579: a batch is not split, and a loop writes each slice (3 rows by 2) on its own
  it.each([
    ['createTwoTags: rows that list their columns in different orders', 1],
    ['relabelTwoTags: rows that list their columns in different orders', 1],
    ['relabelTagsInSlices: one UPDATE per slice', 2],
  ])('%s: %i statement(s)', (name, count) => {
    for (const v of onEach(exec, name)) expect(v.expectedStatements, v.dialect).toHaveLength(count);
  });
});

// @verifies GEN-16-01, FR-019-01
describe('conformance corpus: a column declared to hold no null', () => {
  // README.md@a93f47ca lines 278 and 283: a TEXT is a string, and an integer a bigint
  gives('namesOf: a column that holds no null', [{ id: 1n, name: 'Ada' }]);
  // GEN-16: a NULL read from a property declared without the `?` fails. The error is each language's own, so the vector has none
  it('fails on a NULL, after the same one statement', () => {
    for (const v of onEach(guard, 'guard: a NULL in a column that holds no null → throw')) {
      const named = onEach(exec, 'namesOf: a column that holds no null').find((n) => n.dialect === v.dialect)!;
      expect(v.kind).toBe('expect-error');
      expect(v.expectedError).toBeUndefined();
      expect(v.expectedStatements.map((s) => s.sql), v.dialect).toEqual(named.expectedStatements.map((s) => s.sql));
    }
  });
});

// @verifies CRUD-7-01
describe('conformance corpus: a batch of no row, and findById of no key', () => {
  const tags = [
    { id: 100n, post_id: 10n, label: 'greeting' },
    { id: 101n, post_id: 10n, label: 'first' },
    { id: 102n, post_id: 12n, label: 'world' },
  ];
  // README.md@a93f47ca line 417: null without `returning`
  gives('createTags: createMany of no row', null, tags);
  gives('renameNotes: updateMany of no row', null, [
    { id: 1n, author_id: 1n, body: 'n1', archived: 0n },
    { id: 2n, author_id: 1n, body: 'n2 archived', archived: 1n },
    { id: 3n, author_id: 2n, body: 'n3', archived: 0n },
    { id: 4n, author_id: 3n, body: 'n4 archived', archived: 1n },
  ]);
  // README.md@a93f47ca line 557: "`{ key: [...], values: [] }` when no rows affected (not `null`)", and PkeyResult.test.ts@a93f47ca
  // lines 281-288 for updateMany of no row
  gives('createTagsReturning: createMany of no row', { key: ['id'], values: [] }, tags);
  gives('relabelTagsReturning: updateMany of no row', { key: ['id'], values: [] }, tags);
  // PkeyResult.test.ts@a93f47ca lines 360-363: no key gives no row
  gives('postsOfIds: findById of no key', []);

  // src/DBModel.ts@a93f47ca lines 1128-1130 (createMany), 2799-2802 (updateMany) and 2450-2452 (findById) return before a statement
  it.each([
    'createTags: createMany of no row',
    'createTagsReturning: createMany of no row',
    'renameNotes: updateMany of no row',
    'relabelTagsReturning: updateMany of no row',
    'postsOfIds: findById of no key',
  ])('%s: no statement', (name) => {
    for (const v of onEach(exec, name)) expect(v.expectedStatements, v.dialect).toEqual([]);
  });
});

// @verifies COND-10-1
describe('conformance corpus: a list of no value in a condition', () => {
  // DBValues.test.ts@a93f47ca lines 173-177: `in` of no value is false
  gives('matchingParts: in of no value', []);
  // src/DBConditions.ts@a93f47ca lines 236-238: NOT IN of no value holds for none. Parts 1, 2 and 13 hold for every other condition
  gives('matchingParts: notIn of no value', []);
  // The same in a write: no tag is relabelled or removed
  gives('writeByLists: in and notIn of no value', null, [
    { id: 100n, post_id: 10n, label: 'greeting' },
    { id: 101n, post_id: 10n, label: 'first' },
    { id: 102n, post_id: 12n, label: 'world' },
  ]);
  // docs/api/interfaces/Column.md@a93f47ca lines 314 (in) and 341 (notIn): tag 100 is of the one list, and only tag 102 is not of
  // the other
  gives('writeByLists: in and notIn of values', null, [{ id: 101n, post_id: 10n, label: 'first' }]);
});
