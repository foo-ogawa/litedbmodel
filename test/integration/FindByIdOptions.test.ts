/**
 * `findById` takes the options of `find`: the rows are those `find` gives for the same keys, from `DBModel` and from the
 * generated code. The order and the grouping a model declares for `find` are not added.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { describe, expect, it } from 'vitest';
import { DBModel, Middleware } from '../../src';
import { boundAndDirect, DIALECTS } from '../helpers/bound';
import { FindByIdRepo, Item, Owner } from './authored/find-by-id-repo';

const SCHEMA = [
  'DROP TABLE IF EXISTS fo_items',
  'DROP TABLE IF EXISTS fo_owners',
  'CREATE TABLE fo_owners (id BIGINT PRIMARY KEY, name VARCHAR(20))',
  'CREATE TABLE fo_items (owner BIGINT, id BIGINT, name VARCHAR(20), PRIMARY KEY (owner, id))',
  'DROP TABLE IF EXISTS fo_marks',
  'CREATE TABLE fo_marks (of_owner BIGINT PRIMARY KEY, mark VARCHAR(20))',
  "INSERT INTO fo_marks (of_owner, mark) VALUES (1, 'red'), (2, 'blue')",
  'DROP TABLE IF EXISTS fo_names',
  'CREATE TABLE fo_names (id BIGINT PRIMARY KEY, name VARCHAR(20))',
  "INSERT INTO fo_names (id, name) VALUES (1, 'other'), (9, 'other')",
  "INSERT INTO fo_owners (id, name) VALUES (1, 'ann'), (2, 'bob'), (3, 'cid')",
  "INSERT INTO fo_items (owner, id, name) VALUES (1, 1, 'a'), (1, 2, 'b'), (2, 1, 'c'), (3, 1, 'z')",
];

const row = (id: bigint, name: string) => ({ id, name });
const item = (owner: bigint, id: bigint, name: string) => ({ owner, id, name });

/** What each call gives. */
const GIVES: Record<string, [args: unknown[], rows: object[]][]> = {
  plain: [[[[2n, 1n]], [row(1n, 'ann'), row(2n, 'bob')]], [[[]], []]],
  page: [[[[1n, 2n, 3n], 1, 1], [row(2n, 'bob')]], [[[1n, 2n, 3n], 5, 0], [row(1n, 'ann'), row(2n, 'bob'), row(3n, 'cid')]]],
  none: [[[1n], []]],
  joined: [[[1n], [row(1n, 'a'), row(1n, 'b')]], [[3n], []]],
  joinedMany: [[[[1n, 2n]], [row(1n, 'a'), row(2n, 'c')]]],
  grouped: [[[[1n, 2n, 3n]], [row(1n, 'b'), row(2n, 'c')]]],
  joinedAs: [[[[1n, 2n, 3n]], [row(1n, 'red'), row(2n, 'blue')]]],
  appended: [[[1n], [row(1n, 'ann')]]],
  ofCte: [[[[1n, 2n]], [row(2n, 'bob')]]],
  pairs: [[[1n, 2n], [item(1n, 2n, 'b'), item(2n, 1n, 'c')]]],
  pairsJoined: [[[[{ owner: 1n, id: 2n }, { owner: 2n, id: 1n }]], [item(1n, 2n, 'ann'), item(2n, 1n, 'bob')]]],
  queried: [[[[1n, 2n, 9n]], [row(1n, 'ann'), row(2n, 'bob')]]],
  queriedWith: [[[2n, [{ owner: 1n, id: 2n }, { owner: 2n, id: 1n }]], [item(2n, 1n, 'c')]]],
  found: [[[[{ owner: 1n, id: 2n }, { owner: 2n, id: 1n }]], [item(1n, 2n, 'b'), item(2n, 1n, 'c')]]],
  foundEither: [[[1n, 2n, 'z'], [item(1n, 2n, 'b'), item(3n, 1n, 'z')]]],
  foundJoined: [[[1n, 'red'], [item(1n, 1n, 'a'), item(1n, 2n, 'b')]], [[2n, 'blue'], [item(2n, 1n, 'c')]]],
  foundWhere: [[[1n, 2n, 3n], [item(1n, 2n, 'b')]], [[1n, 2n, 9n], []]],
};

// @verifies CRUD-1-02, QM-1-01, FR-014-03, GEN-8-01
describe.each(DIALECTS)('the options of findById, on %s', (dialect) => {
  const { methods, own, seed } = boundAndDirect({
    source: 'test/integration/authored/find-by-id-repo.ts',
    behavior: 'FindByIdRepo',
    target: FindByIdRepo,
    tables: ['fo_items', 'fo_owners', 'fo_names', 'fo_marks'],
    schema: () => SCHEMA,
    calls: Object.fromEntries(Object.entries(GIVES).map(([name, calls]) => [name, calls.map(([args]) => args)])),
    outside: true,
  }, dialect);

  it.each(Object.keys(GIVES))('%s gives the rows its options ask for', async (name) => {
    await Middleware.run(async () => {
      await seed();
      for (const [args, rows] of GIVES[name]) {
        for (const read of [own[name], methods[name]]) {
          expect(((await read(...args)) as object[]).map((r) => ({ ...r }))).toEqual(rows.map((r) => expect.objectContaining(r)));
        }
      }
    });
  });

  it('gives no other rows where the tableName is of two tables: which has the key is not told', async () => {
    await Middleware.run(async () => {
      await seed();
      const two = 'fo_items AS x INNER JOIN fo_items AS y ON y.owner = x.owner';
      await expect(Item.findById({ values: [[1n, 2n]] }, { tableName: two, select: 'x.name' })).rejects.toThrow(/ambiguous/i);
      await expect(Item.findById({ values: [[1n, 2n]] }, { tableName: 'fo_items AS x', join: 'INNER JOIN fo_items AS y ON y.owner = x.owner', select: 'x.name' })).rejects.toThrow(/ambiguous/i);
      await expect(Owner.findById({ values: [[1n]] }, { tableName: 'fo_owners, fo_items' })).rejects.toThrow(/ambiguous/i);
    });
  });

  it('the order and the grouping of the model are not added', async () => {
    await Middleware.run(async () => {
      await seed();
      const statements: string[] = [];
      const off = DBModel.use(DBModel.createMiddleware({
        execute(next, sql, params) {
          statements.push(sql);
          return next(sql, params);
        },
      }));
      try {
        await Owner.findById({ values: [[1n]] });
        await FindByIdRepo.appended(1n);
      } finally {
        off();
      }
      expect(statements).toHaveLength(2);
      for (const sql of statements) expect(sql).not.toMatch(/ORDER BY|GROUP BY/);
    });
  });
});
