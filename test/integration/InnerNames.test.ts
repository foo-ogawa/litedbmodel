/**
 * The names a statement gives what it numbers begin with `_lm_`: a column of the application may have any other.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, Middleware, closeAllPools, column, hasMany, model, type ColumnsOf } from '../../src';
import { CONFIG, DIALECTS } from '../helpers/bound';

// @verifies SQL-2, LIMIT-1, CRUD-5-1
describe.each(DIALECTS)('a column of a name the statements once used (%s)', (dialect) => {
  const Base = DBModel.createDBBase(CONFIG[dialect]);
  @model('in_children')
  class ChildModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() parent_id?: bigint;
    @column.bigint() _rn?: bigint;
    @column.bigint() _n?: bigint;
  }
  const Child = ChildModel as typeof ChildModel & ColumnsOf<ChildModel>;
  @model('in_parents')
  class ParentModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @hasMany(() => [Parent.id, Child.parent_id], { order: () => Child.id.desc(), limit: 1 }) declare last: Promise<ChildModel[]>;
  }
  const Parent = ParentModel as typeof ParentModel & ColumnsOf<ParentModel>;

  beforeAll(async () => {
    for (const table of ['in_children', 'in_parents']) await Base.execute(`DROP TABLE IF EXISTS ${table}`);
    await Base.execute('CREATE TABLE in_parents (id BIGINT PRIMARY KEY)');
    await Base.execute('CREATE TABLE in_children (id BIGINT PRIMARY KEY, parent_id BIGINT, _rn BIGINT, _n BIGINT)');
    await Base.execute('INSERT INTO in_parents VALUES (1), (2)');
    await Base.execute('INSERT INTO in_children VALUES (1, 1, 1, 7), (2, 1, 5, 8), (3, 2, 9, 9)');
  });
  afterAll(async () => {
    for (const table of ['in_children', 'in_parents']) await Base.execute(`DROP TABLE IF EXISTS ${table}`);
    await closeAllPools();
  });

  it('is read by a relation of a limit', async () => {
    await Middleware.run(async () => {
      const last = await Promise.all((await Parent.find([], { order: Parent.id.asc() })).map((parent) => parent.last));
      expect(last.map((rows) => rows.map((c) => [c.id, c._rn, c._n]))).toEqual([[[2n, 5n, 8n]], [[3n, 9n, 9n]]]);
    });
  });

  it('is written by a createMany that leaves the duplicates out', async () => {
    const made = await Base.transaction(() => Child.createMany([[[Child.id, 3n], [Child._n, 1n]], [[Child.id, 4n], [Child._n, 2n]]], { onConflict: Child.id, onConflictIgnore: true, returning: true }));
    expect(made?.values).toEqual([[4n]]);
    expect((await Child.find([[Child.id, [3n, 4n]]], { order: Child.id.asc() })).map((c) => c._n)).toEqual([9n, 2n]);
  });
});
