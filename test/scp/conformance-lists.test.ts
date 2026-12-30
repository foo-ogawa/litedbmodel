// @verifies FR-002-02, FR-002-03, FR-002-05, FR-002-06, FR-002-07, FR-002-08, FR-002-09
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ExecVector } from '../../conformance/harness';

const { vectors } = JSON.parse(readFileSync(join(__dirname, '../../conformance/vectors/exec.json'), 'utf8')) as { vectors: ExecVector[] };
type Row = Record<string, unknown>;
const rows = (value: unknown) => value as Row[];
const integer = (value: unknown) => BigInt((value as { $bigint?: string }).$bigint ?? String(value));
const small = (value: unknown) => Number(integer(value));
const ids = (value: unknown) => rows(value).map((r) => small(r.id));
const state = (v: ExecVector) => rows(v.expectedDbState![0]!.rows);
const sql = (v: ExecVector) => v.expectedStatements.map((s) => s.sql);
/** The statements without how long their lists are: MySQL takes a parameter for each value, the others one for the list. */
const ofAnyLength = (v: ExecVector) => sql(v).map((text) => (v.dialect === 'mysql' ? text.replace(/IN \(\?(?:, \?)*\)/g, 'IN (?)') : text));

// Derive each expectation from the seed, independently of the captured results.
const posts = [[[12, 'b1']], [[11, 'a2'], [12, 'b1']], [[10, 'a1'], [11, 'a2'], [12, 'b1']]];
const families = [[1, [10, 11]], [2, [12]], [3, []]];
const tags = [[100, 10, 'greeting'], [101, 10, 'first'], [102, 12, 'world']];
const added = [[2147483647, 12, null], [2147483646, 10, 'first'], [103, 11, 'first']];
// IDs at 03:00, 04:30 and midnight, in that order.
const moved = [[[], [1, 2], [3]], [[], [1], [2, 3]], [[3], [1], [2]]];

const low = [2n, -9223372036854775808n, ''];
const zero = [3n, 0n, 'zero'];
const high = [9007199254740993n, 9223372036854775807n, 'max'];
const empty = [9007199254740994n, null, null];
const seed = [low, zero, high, empty];
const first = [9007199254740995n, null, 'new'];
const second = [9007199254740996n, 9223372036854775807n, null];
const changed = [9007199254740993n, null, 'changed'];
const filled = [9007199254740994n, -9223372036854775808n, null];
const bigRows = (value: unknown) => rows(value).map((r) => [integer(r.id), r.n === null ? null : integer(r.n), r.body]);

it.each(['sqlite', 'postgres', 'mysql'])('list operations [%s]', (dialect) => {
  const cases = new Map<string, ExecVector>();
  for (const v of vectors) if (v.dialect === dialect) cases.set(v.case, v);
  function get(name: string): ExecVector {
    const v = cases.get(name);
    if (!v) throw new Error(`Missing ${name} [${dialect}]`);
    return v;
  }
  function lengths(entry: string, label = 'list length') {
    const series = [1, 2, 3].map((size) => get(`${entry}: ${label} ${size}`));
    const one = ofAnyLength(series[0]!);
    expect(one.length, entry).toBeGreaterThan(0);
    for (const v of series.slice(1)) expect(ofAnyLength(v), v.case).toEqual(one);
    return series;
  }
  for (const entry of ['postsByIds', 'postsOfIds']) {
    lengths(entry).forEach((v, i) => {
      expect(rows(v.expectedResult).map((r) => [small(r.id), r.title]), v.case).toEqual(posts[i]);
    });
  }
  // The SQL of the lists is 12 and 'b1': the post 12. There is no post 99, and the post left by the two titles is 11.
  for (const [name, want] of [
    ['postsOfIdOrSql: a list of 10 and SQL', [[10, 'a1'], [12, 'b1']]],
    ['postsOfIdOrSql: a list of 99 and SQL', [[12, 'b1']]],
    ['postsOfTitleOrSql: a list of a text and SQL', [[10, 'a1'], [12, 'b1']]],
    ['postsOfNeitherTitle: not in a list of a text and SQL', [[11, 'a2']]],
  ] as const) expect(rows(get(name).expectedResult).map((r) => [small(r.id), r.title]), name).toEqual(want);
  expect(ids(get('filesOfBodies: a list of bytes').expectedResult)).toEqual([3, 4]);
  // NOT IN leaves the row whose body is NULL, and with an empty list names no row, as DBModel writes it.
  expect(ids(get('filesNotOfBodies: a list of bytes').expectedResult)).toEqual([1]);
  for (const name of ['filesOfBodies', 'filesNotOfBodies']) expect(ids(get(`${name}: an empty list of bytes`).expectedResult), name).toEqual([]);
  for (const [name, left] of [
    ['removeFilesOfBodies: a list of bytes', [1, 2]], ['removeFilesNotOfBodies: a list of bytes', [2, 3, 4]],
    ['removeFilesOfBodies: an empty list of bytes', [1, 2, 3, 4]], ['removeFilesNotOfBodies: an empty list of bytes', [1, 2, 3, 4]],
  ] as const) expect(ids(state(get(name))), name).toEqual(left);
  // The seed has the bytes 00FF80 with 1 (a) and 2 (b), 00FF81 with 1 (c) and 00 with 1 (d).
  const noted = (value: unknown) => rows(value).map((r) => [small(r.part), r.note]);
  expect(noted(get('blobsOfKeys: keys of bytes and a number').expectedResult)).toEqual([[2, 'b'], [1, 'c']]);
  expect(noted(state(get('noteBlobs: rows named by bytes and a number')))).toEqual([[1, 'a'], [1, 'c'], [2, 'x'], [1, 'y']]);
  // 00FF81 with 2 names no row, and gives no key. Bytes are base64: AP+A is 00FF80.
  const returned = get('noteBlobsReturning: the key of the row that was there');
  expect(noted(state(returned))).toEqual([[1, 'a'], [1, 'c'], [1, 'd'], [2, 'x']]);
  expect(returned.expectedResult).toEqual({ key: ['data', 'part'], values: [{ data: 'AP+A', part: { $bigint: '2' } }] });
  // Of the posts 10, 11 and 12, and of the tags 100, 101 and 102.
  for (const [entry, one, two] of [['postsInSql', [10], [10, 12]], ['postsNotInSql', [11, 12], [11]]] as const) {
    const [first, second] = [1, 2].map((n) => get(`${entry}: a list of ${n} in SQL`));
    expect([ids(first!.expectedResult), ids(second!.expectedResult)], entry).toEqual([one, two]);
    expect(ofAnyLength(second!), entry).toEqual(ofAnyLength(first!));
  }
  expect(ids(state(get('removeTagsInSql: a list in SQL')))).toEqual([101]);
  expect(ids(state(get('removeTagsNotInSql: a list in SQL')))).toEqual([100, 102]);
  lengths('usersWithPostsByIds', 'parent count').forEach((v, i) => {
    expect(sql(v).length, v.case).toBeGreaterThan(1);
    expect(rows(v.expectedResult).map((u) => [small(u.id), ids(u.posts)]), v.case).toEqual(families.slice(0, i + 1));
  });
  lengths('createTags').forEach((v, i) => {
    expect(state(v).map((r) => [small(r.id), small(r.post_id), r.label]), v.case)
      .toEqual([...tags, ...added.slice(0, i + 1).reverse()]);
  });
  lengths('moveStamps').forEach((v, i) => {
    expect(v.expectedDbState!.map((s) => ids(s.rows)), v.case).toEqual([[1, 2, 3], ...moved[i]!]);
  });

  const read = (name: string) => bigRows(get(name).expectedResult);
  const byNumber = [read('bigsOfN: scalar -9223372036854775808'), read('bigsOfN: scalar 9223372036854775807')];
  expect(byNumber).toEqual([[low], [high]]);
  expect(read('bigsOfNs: repeated maximum and minimum')).toEqual(byNumber.flat());
  const byKey = [read('bigOf: scalar key 9007199254740993'), read('bigOf: scalar key 9007199254740994')];
  expect(byKey).toEqual([[high], [empty]]);
  expect(read('bigsOfIds: repeated key and null fields')).toEqual(byKey.flat());

  // Each scalar starts with a fresh seed. Combine its effect with the other scalar's effect.
  const written = (name: string, expected: unknown[]) => {
    const actual = bigRows(state(get(name)));
    expect(actual, name).toEqual(expected);
    return actual;
  };
  const a = written('createBig: scalar key 9007199254740995', [...seed, first]);
  const b = written('createBig: scalar key 9007199254740996', [...seed, second]);
  written('createBigs: null number and null text', [...a, b[4]]);
  const c = written('changeBig: scalar key 9007199254740993', [low, zero, changed, empty]);
  const d = written('changeBig: scalar key 9007199254740994', [low, zero, high, filled]);
  written('changeBigs: swap null and non-null numbers', [low, zero, c[2], d[3]]);
  const e = written('removeBig: scalar key 9007199254740993', [low, zero, empty]);
  const f = written('removeBig: scalar key 2', [zero, high, empty]);
  written('removeBigs: repeated key', e.filter(([id]) => f.some(([key]) => id === key)));

  const early = ids(get('stampsAt: scalar 2026-06-01 03:00:00').expectedResult);
  const late = ids(get('stampsAt: scalar 2026-06-02 00:00:00').expectedResult);
  expect([early, late]).toEqual([[1], [3]]);
  expect(ids(get('stampsIn: repeated time').expectedResult)).toEqual([...early, ...late]);

  const created = get('createFiles: distinct binary bodies and null');
  const replaced = get('replaceFiles: skip missing key and replace existing body');
  const sizes = (v: ExecVector) => state(v).map((r) => [small(r.id), r.bytes === null ? null : small(r.bytes)]);
  expect(ids(created.expectedResult)).toEqual([3]);
  expect(sizes(created)).toEqual([[1, 3], [2, null], [3, 3]]);
  expect(ids(replaced.expectedResult)).toEqual([4]);
  expect(sizes(replaced)).toEqual([[4, 3]]);
});
