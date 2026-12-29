/**
 * A condition on `null` is `IS NULL`. In a method that is generated the value is known at the call only: whatever it is
 * written as, the rows are those of `DBModel`.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { describe, expect, it } from 'vitest';
import { DBModel, Middleware } from '../../src';
import { boundAndDirect, DIALECTS } from '../helpers/bound';
import { FullRepo, NullsRepo } from './authored/nulls-repo';

// @verifies GEN-4
describe.each(DIALECTS)('%s', (dialect) => {
  const { methods, own, seed } = boundAndDirect({
    source: 'test/integration/authored/nulls-repo.ts',
    behavior: 'NullsRepo',
    target: NullsRepo,
    tables: ['nl_rows'],
    schema: () => [
      'DROP TABLE IF EXISTS nl_rows',
      'CREATE TABLE nl_rows (id BIGINT PRIMARY KEY, t VARCHAR(9), n BIGINT, b BOOLEAN, up BIGINT)',
      "INSERT INTO nl_rows (id, t, n, b, up) VALUES (1, 'a', 1, TRUE, NULL), (2, NULL, NULL, NULL, 1), (3, NULL, 3, FALSE, 2), (4, 'a', NULL, NULL, 2), (5, 'none', 5, TRUE, 4)",
    ],
    calls: {
      // `undefined` where the type of the argument has none: it matches no row
      byArgument: [['a', 1n, true], [null, null, null], ['a', null, null], [null, 3n, false], [undefined, undefined, undefined], ['a', undefined, null]],
      byOptional: [['a'], []],
      asserted: [['a'], []],
      skipped: [['a'], []],
      computed: [[1n], [2n], [9n]],
      chosen: [[1n], [2n], [9n]],
      leftOut: [['a'], [null], []],
      byChoice: [['a', true], ['a', false]],
      byField: [[1n], [2n], [9n], [undefined]],
      byFieldOrNull: [[1n], [2n], [9n]],
      byConst: [[1n], [2n]],
      byRelation: [[1n], [2n], [3n]],
      byObject: [['a'], [null]],
      inOr: [['a', 2n], [null, 1n]],
      inSubquery: [['a'], [null]],
      noneThere: [['a'], ['z'], [null]],
      bound: [['a'], [null]],
      rewrite: [[1n, null], [2n, 'z'], [2n, null], [3n, 'z']],
      remove: [[undefined, false], ['a', false], [null, false], ['a', true], [null, true]],
    },
  }, dialect);

  it('finds the rows that hold null', async () => {
    for (const m of [own, methods]) {
      await Middleware.run(async () => {
        await seed();
        expect(await m.byArgument(null, null, null)).toMatchObject([{ id: 2n }]);
        expect(await m.byField(2n)).toMatchObject([{ id: 2n }, { id: 3n }]);
        expect(await m.byFieldOrNull(2n)).toMatchObject([{ id: 2n }]);
        expect(await m.inOr(null, 1n)).toMatchObject([{ id: 1n }, { id: 2n }, { id: 3n }]);
        expect(await m.inSubquery(null)).toMatchObject([{ id: 1n }, { id: 2n }]);
        expect(await m.bound(null)).toBe(0);
        await DBModel.transaction(() => m.rewrite(2n, 'z'));
        expect((await DBModel.execute("SELECT id FROM nl_rows WHERE t = 'z'")).rows.map((r) => Number(r.id))).toEqual([2]);
      });
    }
  });
});

// @verifies GEN-16-01, FR-019-01
describe.each(DIALECTS)('a column declared to hold no null, on %s', (dialect) => {
  const { methods, own, seed } = boundAndDirect({
    source: 'test/integration/authored/nulls-repo.ts',
    behavior: 'FullRepo',
    target: FullRepo,
    tables: ['nl_rows'],
    schema: () => [
      'DROP TABLE IF EXISTS nl_rows',
      'CREATE TABLE nl_rows (id BIGINT PRIMARY KEY, t VARCHAR(9), up BIGINT)',
      "INSERT INTO nl_rows (id, t, up) VALUES (1, NULL, 1), (2, 'b', 1), (3, 'c', 4), (4, 'd', 4)",
    ],
    calls: { rows: [[2n]], field: [[2n], [9n]], related: [[3n], [9n]] },
  }, dialect);

  // A NULL there is a row the declaration does not know: the generated code fails, as in the other languages.
  it('fails where the generated code reads a NULL in it', async () => {
    await Middleware.run(async () => {
      await seed();
      expect(await own.rows(1n)).toMatchObject([{ id: 1n, t: null }, { t: 'b' }, { t: 'c' }, { t: 'd' }]);
      for (const call of [() => methods.rows(1n), () => methods.field(1n), () => methods.related(1n), () => methods.related(2n)]) {
        await expect(call()).rejects.toMatchObject({ code: 'TYPE_MISMATCH' });
      }
    });
  });
});
