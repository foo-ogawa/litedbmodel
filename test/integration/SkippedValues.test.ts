/**
 * A value or a condition that is left out (`SKIP`) in some calls: the generated methods leave the rows, give the keys and run
 * the statements that `DBModel` does, whichever of them are left out, all of them included.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { describe } from 'vitest';
import { boundAndDirect, DIALECTS, type Dialect } from '../helpers/bound';
import { SkipsRepo } from './authored/skips-repo';

/** Every choice of which of `given` are left out, each in its place. */
const choices = (...given: unknown[]): unknown[][] =>
  given.reduce<unknown[][]>((all, v) => all.flatMap((before) => [[...before, v], [...before, undefined]]), [[]]);
/** The records of every choice of which fields of `row` are left out. */
const records = <T extends object>(row: T): T[] =>
  choices(...Object.values(row)).map((values) => Object.fromEntries(Object.keys(row).map((k, i) => [k, values[i]]).filter(([, v]) => v !== undefined)) as T);

const ID: Record<Dialect, string> = { postgres: 'BIGSERIAL PRIMARY KEY', mysql: 'BIGINT AUTO_INCREMENT PRIMARY KEY', sqlite: 'INTEGER PRIMARY KEY AUTOINCREMENT' };

// @verifies COND-6
describe.each(DIALECTS)('what is left out on %s', (dialect) => {
  const nameless = [{ n: 5n }, { name: 'x', n: 6n }, {}];
  boundAndDirect({
    source: 'test/integration/authored/skips-repo.ts',
    behavior: 'SkipsRepo',
    target: SkipsRepo,
    tables: ['sk_items', 'sk_tags'],
    // MySQL numbers the rows of `INSERT ... SELECT` in the generated code with other gaps than those of the `VALUES` of DBModel.
    gapped: dialect === 'mysql' ? ['ignoreMany', 'createInSlices'] : [],
    schema: () => [
      'DROP TABLE IF EXISTS sk_items',
      `CREATE TABLE sk_items (id ${ID[dialect]}, code VARCHAR(40) UNIQUE DEFAULT NULL, name VARCHAR(40) DEFAULT 'unnamed', n BIGINT DEFAULT 1)`,
      `INSERT INTO sk_items (code, name, n) VALUES ('a', 'A', 10), ('b', 'B', 20), ('c', 'C', 30)`,
      'DROP TABLE IF EXISTS sk_tags',
      'CREATE TABLE sk_tags (id BIGINT PRIMARY KEY, item_id BIGINT, label VARCHAR(9))',
      "INSERT INTO sk_tags (id, item_id, label) VALUES (1, 1, 'x'), (2, 2, 'y'), (3, 3, NULL)",
    ],
    calls: {
      create: choices('x', 5n).map((c) => ['new', ...c]),
      createQuietly: choices('x', 5n).map((c) => ['new', ...c]),
      createWithId: choices(50n, 'given'),
      upsertAll: ['a', 'new'].flatMap((code) => choices('x', 5n).map((c) => [code, ...c])),
      upsertSome: ['a', 'new'].flatMap((code) => choices('x', 5n).map((c) => [code, ...c])),
      ignored: ['a', 'new'].flatMap((code) => choices('x').map((c) => [code, ...c])),
      createMany: [[records({ code: 'k', name: 'x', n: 5n }).map((r, i) => (r.code === undefined ? r : { ...r, code: `k${i}` })).filter((r) => Object.keys(r).length > 0)], [[]]],
      createManyQuietly: [[[{}]], [[{ code: 'k' }, {}, { name: 'x' }]]],
      createManyWithIds: [[[{ id: 50n, code: 'k' }, { code: 'l' }]], [[{ code: 'k' }]], [[{ id: 50n, code: 'k' }]]],
      upsertMany: [[[{ code: 'a', name: 'x' }, { code: 'k' }, { code: 'b', n: 5n }, { code: 'l', name: 'y', n: 6n }]], [[{ code: 'a' }]]],
      ignoreMany: [[[{ code: 'a', name: 'x' }, { code: 'k' }, { code: 'b' }, { code: 'l', name: 'y' }]], [[{ code: 'a' }]]],
      createInSlices: [[[{ code: 'k', name: 'x' }, { code: 'l' }, { code: 'm' }, { code: 'n' }, { code: 'o', name: 'y' }]]],
      // One row is in three slices, with other columns left out in the second: the last one stays.
      upsertInSlices: [[[{ code: 'a', name: 'x', n: 1n }, { code: 'k', n: 2n }, { code: 'a', n: 3n }, { code: 'l', name: 'y', n: 4n }, { code: 'a', name: 'z', n: 5n }, { code: 'k', n: 6n }]], [[{ code: 'a', name: 'x', n: 1n }, { code: 'k', name: 'x', n: 2n }, { code: 'a', name: 'z', n: 3n }, { code: 'b', n: 4n }, { code: 'a', n: 5n }]]],
      createTwo: choices('x', 5n).map(([name, n]) => ['k', name, 'l', n]),
      update: choices('x', 5n).map((c) => [1n, ...c]),
      updateQuietly: choices('x', 5n).map((c) => [1n, ...c]),
      updateWhere: choices('b', 'x').map((c) => [2n, ...c]),
      updateMany: [[nameless.map((r, i) => ({ id: BigInt(i + 1), ...r }))], [[{ id: 1n }, { id: 2n }]], [[{ id: 1n, name: 'x' }]], [[]]],
      delete: choices('b').map((c) => [2n, ...c]),
      find: choices(10n, 'a', 'A'),
      count: [...choices('a', ['a', 'b']), [undefined, []]],
      inTagged: choices('x'),
      notInTagged: choices('x'),
      withTag: choices('x'),
      anyTag: [...choices('x'), ['none']],
      untagged: choices('x', 1n),
      twoSubqueries: choices(2n, 'x', 'y'),
      taggedOrNot: ['x', null].flatMap((label) => choices(1n).map((c) => [label, ...c])),
      numbered: ['A', null].flatMap((name) => choices('b').map((c) => [name, ...c])),
      updateTaggedOrNot: ['x', null].flatMap((label) => choices(1n).map((c) => [label, ...c])),
      updateTagged: choices('y'),
      deleteUntagged: choices('x', 3n),
    },
  }, dialect);
});
