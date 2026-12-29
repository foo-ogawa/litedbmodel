/**
 * `hasManyHardLimit` caps the rows of a `hasMany`, and of no other relation, in `DBModel` and in the generated code.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, hasMany, Middleware, model } from '../../src';
import { boundAndDirect, CONFIG, DIALECTS } from '../helpers/bound';
import { RelationLimitsRepo } from './authored/relation-limits-repo';

// @verifies LIMIT-1-01, FR-031-03, GEN-8-01
describe.each(DIALECTS)('relations of more rows than hasManyHardLimit, on %s', (dialect) => {
  const { own, seed } = boundAndDirect({
    source: 'test/integration/authored/relation-limits-repo.ts',
    behavior: 'RelationLimitsRepo',
    target: RelationLimitsRepo,
    tables: ['rl_children', 'rl_parents'],
    schema: () => [
      'DROP TABLE IF EXISTS rl_children',
      'DROP TABLE IF EXISTS rl_parents',
      'CREATE TABLE rl_parents (id BIGINT PRIMARY KEY, name VARCHAR(20))',
      'CREATE TABLE rl_children (id BIGINT PRIMARY KEY, parent_id BIGINT)',
      'INSERT INTO rl_parents (id) VALUES (1), (2)',
      'INSERT INTO rl_children (id, parent_id) VALUES (10, 1), (11, 1), (12, 2)',
    ],
    calls: { withChildren: [[]], withFirst: [[]], withParent: [[]] },
    fails: ['withChildren'],
    loaded: { withFirst: ['first'], withParent: ['parent'] },
    outside: true,
  }, dialect);

  it('hasOne and belongsTo give each row its own', async () => {
    await Middleware.run(async () => {
      await seed();
      const parents = (await own.withFirst()) as { first: Promise<{ id: bigint }> }[];
      expect(await Promise.all(parents.map(async (p) => (await p.first).id))).toEqual([10n, 12n]);
      const children = (await own.withParent()) as { parent: Promise<{ id: bigint }> }[];
      expect(await Promise.all(children.map(async (c) => (await c.parent).id))).toEqual([1n, 1n, 2n]);
      await expect(own.withChildren()).rejects.toThrow('limit is 1');
    });
  });
});

@model('rl_items')
class LimitedModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.bigint() parent_id?: bigint;
}
const Limited = LimitedModel.asModel();

/** A model with a relation of `limit` rows for each parent, by one key and by two. */
function parentOf(limit: number) {
  @model('rl_items')
  class ParentModel extends DBModel {
    @column.bigint({ primaryKey: true }) id!: bigint;
    @column.bigint() parent_id?: bigint;
    @hasMany(() => [Parent.id, Limited.parent_id], { limit, order: () => Limited.id.asc() }) declare byOne: Promise<LimitedModel[]>;
    @hasMany(() => [[Parent.id, Limited.parent_id], [Parent.parent_id, Limited.parent_id]], { limit, order: () => Limited.id.asc() }) declare byTwo: Promise<LimitedModel[]>;
  }
  const Parent = ParentModel.asModel();
  return Parent;
}

// @verifies SEC-1, REL-3
describe.each(DIALECTS)('the limit of a relation, on %s', (dialect) => {
  beforeAll(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    await Middleware.run(async () => {
      await DBModel.execute('DROP TABLE IF EXISTS rl_items');
      await DBModel.execute('CREATE TABLE rl_items (id BIGINT PRIMARY KEY, parent_id BIGINT)');
      await DBModel.execute('INSERT INTO rl_items VALUES (1, 1), (2, 1), (3, 1), (4, 2)');
    });
  });
  afterAll(async () => {
    await Middleware.run(() => DBModel.execute('DROP TABLE rl_items'));
    await closeAllPools();
  });

  it.each(['byOne', 'byTwo'] as const)('%s is a count of rows, or fails before its statement is sent', async (relation) => {
    await Middleware.run(async () => {
      const sent: string[] = [];
      const off = DBModel.use(DBModel.createMiddleware({ execute: async (next, sql, params) => { sent.push(sql); return next(sql, params); } }));
      try {
        expect(await (await parentOf(2).find([], { order: 'id' }))[0][relation]).toHaveLength(2);
        for (const limit of ['1) OR (1=1', "'", '１', '1\n', '', '1', 1.5, -1, Number.NaN]) {
          const [first] = await parentOf(limit as number).find([], { order: 'id' });
          sent.length = 0;
          await expect(first[relation], JSON.stringify(limit)).rejects.toThrow('must be a non-negative integer');
          expect(sent).toEqual([]);
        }
      } finally {
        off();
      }
    });
  });
});
