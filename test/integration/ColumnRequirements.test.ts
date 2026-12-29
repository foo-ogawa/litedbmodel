/**
 * What a read gives with every condition left out, and of a NULL, on each database: the methods as they are written, and the
 * code generated of them.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { describe, expect, it, onTestFinished } from 'vitest';
import { DBModel, Middleware } from '../../src';
import { boundAndDirect, DIALECTS } from '../helpers/bound';
import { ColumnRepo, FullColumnRepo, MoreColumnRepo } from './authored/column-repo';

const schema = (): string[] => [
  'DROP TABLE IF EXISTS cl_rows',
  'CREATE TABLE cl_rows (id BIGINT PRIMARY KEY, title VARCHAR(9), size BIGINT, done BOOLEAN, up BIGINT NOT NULL)',
  "INSERT INTO cl_rows (id, title, size, done, up) VALUES (1, 'a', 1, TRUE, 1), (2, NULL, 2, TRUE, 1), (3, 'c', NULL, TRUE, 1), (4, 'd', 4, NULL, 1), (5, 'e', 5, FALSE, 2)",
];

// @verifies FR-013-02, FR-019-03
describe.each(DIALECTS)('conditions that can all be left out, on %s', (dialect) => {
  const { methods, own, seed } = boundAndDirect({
    source: 'test/integration/authored/column-repo.ts',
    behavior: 'ColumnRepo',
    target: ColumnRepo,
    tables: ['cl_rows'],
    schema,
    calls: { found: [[], ['a'], [undefined, 4n], ['a', 1n]], one: [[], ['c']], counted: [[], ['a']] },
  }, dialect);

  // @verifies FR-013-02
  it('a read with every condition left out has no WHERE and gives all the rows', async () => {
    const sent: [string, unknown[]][] = [];
    const Seen = DBModel.createMiddleware({ execute(next, sql, params) { sent.push([sql, params ?? []]); return next(sql, params); } });
    await Middleware.run(async () => {
      await seed();
      DBModel.use(Seen);
      onTestFinished(() => { DBModel.removeMiddleware(Seen); });
      for (const reads of [own, methods]) {
        const ids = async (name: string) => ((await reads[name]()) as { id: bigint }[]).map((row) => row.id);
        expect(await ids('found')).toEqual([1n, 2n, 3n, 4n, 5n]);
        expect(await reads.one()).toMatchObject({ id: 1n });
        expect(Number(await reads.counted())).toBe(5);
      }
    });
    expect(sent).toHaveLength(6);
    for (const [sql, params] of sent) {
      expect(sql).not.toMatch(/where/i);
      expect(params).toEqual([]);
    }
  });

  // @verifies FR-019-03
  it('a NULL in a column that can hold one is null', async () => {
    await Middleware.run(async () => {
      await seed();
      for (const reads of [own, methods]) {
        expect(await reads.found()).toMatchObject([
          { id: 1n, title: 'a', size: 1n, done: true }, { id: 2n, title: null, size: 2n, done: true }, { id: 3n, title: 'c', size: null, done: true },
          { id: 4n, title: 'd', size: 4n, done: null }, { id: 5n, title: 'e', size: 5n, done: false },
        ]);
      }
    });
  });
});

// @verifies FR-019-02
describe.each(DIALECTS)('columns declared to hold no null, on %s', (dialect) => {
  const { methods, seed } = boundAndDirect({
    source: 'test/integration/authored/column-repo.ts',
    behavior: 'FullColumnRepo',
    target: FullColumnRepo,
    tables: ['cl_rows'],
    schema,
    calls: { titles: [[1n], [9n]], sizes: [[1n]], dones: [[1n]], title: [[1n]], withParent: [[1n]] },
  }, dialect);

  // @verifies FR-019-02
  it('the failure of a NULL in one names the column', async () => {
    await Middleware.run(async () => {
      await seed();
      for (const [column, read] of [
        ['title', () => methods.titles(2n)], ['size', () => methods.sizes(3n)], ['done', () => methods.dones(4n)], ['title', () => methods.title(2n)],
        ['title', () => methods.withParent(2n)], ['title', () => methods.withParent(5n)],
      ] as const) {
        const failure = await read().then((value) => value, (e: unknown) => e);
        expect(failure).toMatchObject({ code: 'TYPE_MISMATCH', message: expect.stringMatching(new RegExp(`\\b${column}\\b`)) });
      }
    });
  });
});

// @verifies GEN-14-02
describe.each(DIALECTS)('a column the table does not have, on %s', (dialect) => {
  const { methods, own, seed } = boundAndDirect({
    source: 'test/integration/authored/column-repo.ts',
    behavior: 'MoreColumnRepo',
    target: MoreColumnRepo,
    tables: ['cl_rows'],
    schema,
    calls: { withMore: [[[1n, 2n]]] },
  }, dialect);

  // @verifies GEN-14-02
  it('is a field of undefined in a row of a relation, which JSON leaves out', async () => {
    await Middleware.run(async () => {
      await seed();
      for (const reads of [own, methods]) {
        const [first, second] = (await reads.withMore([1n, 2n])) as { below: Promise<{ id: bigint; title: string | null; subtitle?: unknown }[]> }[];
        const rows = [...(await first!.below), ...(await second!.below)];
        expect(rows.map((row) => [row.id, row.title])).toEqual([[1n, 'a'], [2n, null], [3n, 'c'], [4n, 'd'], [5n, 'e']]);
        for (const row of rows) {
          expect(Object.hasOwn(row, 'subtitle')).toBe(true);
          expect(row.subtitle).toBeUndefined();
          expect(JSON.parse(JSON.stringify(row, (_key, value) => (typeof value === 'bigint' ? String(value) : value)))).not.toHaveProperty('subtitle');
        }
      }
    });
  });
});
