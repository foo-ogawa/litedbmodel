/**
 * A list given as an element of a tuple of a condition on several columns names no row: it is not spread into the
 * values of the other tuples, on a read, an update or a delete.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, model, type ColumnsOf } from '../../src';
import { CONFIG, DIALECTS } from '../helpers/bound';

describe.each(DIALECTS)('a list as an element of a tuple on %s', (dialect) => {
  @model('tuple_list_rows')
  class RowModel extends DBModel {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() status?: string;
  }
  const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;

  const rows = async () => (await DBModel.execute('SELECT id, status FROM tuple_list_rows ORDER BY id')).rows.map((r) => `${r.id} ${r.status}`);
  const CONDITIONS = {
    'one tuple': [[1n, ['a', 'b']]],
    'one tuple with a null': [[1n, ['a', null]]],
    'two tuples': [[1n, ['a', 'b']], [2n, ['c', 'd']]],
  } as const;
  /** What the statement gives, or `[]` when it is refused: either way no row is named. */
  const none = async (run: () => Promise<unknown>) => run().catch(() => []);

  beforeAll(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    await DBModel.execute('DROP TABLE IF EXISTS tuple_list_rows');
    await DBModel.execute('CREATE TABLE tuple_list_rows (id INT PRIMARY KEY, status VARCHAR(20))');
  });
  beforeEach(async () => {
    await DBModel.execute('DELETE FROM tuple_list_rows');
    await DBModel.execute("INSERT INTO tuple_list_rows VALUES (1, 'a'), (2, 'b')");
  });
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS tuple_list_rows');
    await closeAllPools();
  });

  it.each(Object.keys(CONDITIONS) as (keyof typeof CONDITIONS)[])('%s names no row', async (name) => {
    const condition = [[[Row.id, Row.status], CONDITIONS[name]]] as never;
    expect(await none(() => Row.find(condition))).toEqual([]);
    await none(() => DBModel.transaction(() => Row.update(condition, [[Row.status, 'x']] as never)));
    await none(() => DBModel.transaction(() => Row.delete(condition)));
    expect(await rows()).toEqual(['1 a', '2 b']);
  });
});
