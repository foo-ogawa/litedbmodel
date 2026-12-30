/**
 * An `or()` whose conditions are all left out is no condition, wherever it is in the list: the statement is the one written
 * without it.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { afterAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { closeAllPools, column, DBModel, Middleware, model, SKIP, type ColumnsOf } from '../../src';
import { CONFIG, DIALECTS } from '../helpers/bound';
import { skipIntegrationTests } from '../helpers/setup';

@model('eo_rows')
class RowModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.bigint() a!: bigint;
  @column.bigint() b!: bigint;
}
const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;

/** `a = a OR b = b`: a side is left out where it has no value. */
const either = (a?: bigint, b?: bigint) => Row.or([[Row.a, a ?? SKIP]], [[Row.b, b ?? SKIP]]);
const some = [either(1n, 2n), either(2n), either(undefined, 3n)];
const none = either();

/** Lists with an `or()` that is empty, and each without it. */
const LISTS = [
  { name: 'the second of two', list: [some[0], none], without: [some[0]] },
  { name: 'the first of two', list: [none, some[0]], without: [some[0]] },
  { name: 'both of two', list: [none, none], without: [] },
  { name: 'the second of three', list: [some[0], none, some[1]], without: [some[0], some[1]] },
  { name: 'the last two of three', list: [some[2], none, none], without: [some[2]] },
  { name: 'the last two, after a column', list: [[Row.a, 1n], none, none], without: [[Row.a, 1n]] },
  { name: 'the second, before a column', list: [some[0], none, [Row.id, 1n]], without: [some[0], [Row.id, 1n]] },
] as const;

describe.skipIf(skipIntegrationTests).each(DIALECTS)('an or() with no condition left, on %s', (dialect) => {
  beforeEach(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    await Middleware.run(async () => {
      await DBModel.execute('DROP TABLE IF EXISTS eo_rows');
      await DBModel.execute('CREATE TABLE eo_rows (id BIGINT PRIMARY KEY, a BIGINT, b BIGINT)');
      await DBModel.execute('INSERT INTO eo_rows (id, a, b) VALUES (1, 1, 1), (2, 1, 2), (3, 2, 2), (4, 3, 3)');
    });
  });
  afterAll(async () => {
    await Middleware.run(() => DBModel.execute('DROP TABLE IF EXISTS eo_rows'));
    await closeAllPools();
  });

  /** What `run` gives, or the failure of it, the statements it sends, and the rows it leaves; nothing of it is kept. */
  const outcome = async (run: () => Promise<unknown>): Promise<unknown> => {
    const sent: unknown[] = [];
    const Seen = DBModel.createMiddleware({ execute(next, sql, params) { sent.push([sql, params ?? []]); return next(sql, params); } });
    let given: unknown;
    await DBModel.transaction(async () => {
      const off = DBModel.use(Seen);
      onTestFinished(off);
      given = await run().catch((e: unknown) => String(e));
      off();
    }, { rollbackOnly: true });
    return { given, sent };
  };

  it.each(LISTS)('$name', async ({ list, without }) => {
    const ways: [string, (conds: never) => Promise<unknown>][] = [
      ['find', (conds) => Row.find(conds, { order: Row.id.asc() })],
      ['findOne', (conds) => Row.findOne(conds, { order: Row.id.asc() })],
      ['count', (conds) => Row.count(conds)],
      ['update', (conds) => Row.update(conds, [[Row.b, 9n]])],
      ['delete', (conds) => Row.delete(conds)],
      ['a group of an or()', (conds) => Row.find([Row.or(conds, [[Row.id, 4n]])], { order: Row.id.asc() })],
    ];
    await Middleware.run(async () => {
      for (const [way, run] of ways) expect(await outcome(() => run(list as never)), way).toEqual(await outcome(() => run(without as never)));
    });
  });
});
