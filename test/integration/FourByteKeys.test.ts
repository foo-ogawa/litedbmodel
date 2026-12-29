/**
 * Relations whose keys are floating-point columns. Of `DOUBLE PRECISION` / `DOUBLE`, a row has the children of its own key.
 * A key of four bytes (`REAL`, `FLOAT`) that they do not hold exactly is read as the number of its shortest text, and compared
 * as one of eight bytes: a column of four bytes has no row of it, and one of eight bytes has the row of that number.
 */
import 'reflect-metadata';
import { afterAll, describe, expect, it } from 'vitest';
import { DBModel, Middleware, closeAllPools, column, hasMany, model } from '../../src';
import type { SelectOptions } from '../../src/types';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

/** Four bytes hold the last two exactly. */
const VALUES = ['0.1', '-0.3', '1.5', '7'];

/** The ids of the children of each parent, whose keys are of the types `from` (the parents) and `to` (the children). */
async function childrenOf(db: 'postgres' | 'mysql', from: string, to: string): Promise<number[][]> {
  const Base = DBModel.createDBBase(db === 'postgres' ? pgConfig : mysqlConfig);
  const [parents, children] = ['p', 'c'].map((name) => `ts_four_bytes_${name}_${from}_${to}_${process.pid}`.replace(/ /g, '_').toLowerCase());
  @model(children)
  class ChildModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.float() k?: number;
  }
  const Child = ChildModel.asModel();
  @model(parents)
  class ParentModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.float() k?: number;
    @hasMany(() => [Parent.k, Child.k], { order: () => Child.id.asc() })
    declare children: Promise<ChildModel[]>;
  }
  const Parent = ParentModel.asModel();
  const tables = [[parents, from], [children, to]] as const;
  await Base.transaction(async () => {
    for (const [table, type] of tables) {
      await Base.execute(`CREATE TABLE ${table} (id INT PRIMARY KEY, k ${type})`);
      await Base.execute(`INSERT INTO ${table} VALUES ${VALUES.map((v, n) => `(${n}, ${v})`).join(', ')}`);
    }
  });
  try {
    const rows = await Parent.find([], { order: 'id' });
    return await Promise.all(rows.map(async (row) => (await row.children).map((child) => Number(child.id))));
  } finally {
    await Base.transaction(async () => {
      for (const [table] of tables) await Base.execute(`DROP TABLE ${table}`);
    });
  }
}

describe.skipIf(skipIntegrationTests)('a relation by floating-point columns', () => {
  afterAll(() => closeAllPools());

  // @verifies REL-1
  it.each([['postgres', 'DOUBLE PRECISION'], ['mysql', 'DOUBLE']] as const)('%s, %s: a row has the children of its key', (db, type) =>
    Middleware.run(async () => {
      expect(await childrenOf(db, type, type)).toEqual([[0], [1], [2], [3]]);
    })
  );

  // @verifies REL-1-02
  it.each([['postgres', 'REAL'], ['mysql', 'FLOAT']] as const)('%s, %s: a key that four bytes do not hold exactly has no children', (db, type) =>
    Middleware.run(async () => {
      expect(await childrenOf(db, type, type)).toEqual([[], [], [2], [3]]);
    })
  );

  // @verifies REL-1-03
  it.each([['postgres', 'DOUBLE PRECISION', 'REAL'], ['mysql', 'DOUBLE', 'FLOAT']] as const)('%s, from %s to %s: a key that four bytes do not hold exactly has no children', (db, from, to) =>
    Middleware.run(async () => {
      expect(await childrenOf(db, from, to)).toEqual([[], [], [2], [3]]);
    })
  );

  // @verifies REL-1-03
  it.each([['postgres', 'REAL', 'DOUBLE PRECISION'], ['mysql', 'FLOAT', 'DOUBLE']] as const)('%s, from %s to %s: a row has the children of the number that its key is read as', (db, from, to) =>
    Middleware.run(async () => {
      expect(await childrenOf(db, from, to)).toEqual([[0], [1], [2], [3]]);
    })
  );

  // @verifies REL-1
  it('PostgreSQL, DOUBLE PRECISION: the parents are of another table, of a CTE, or have the key by another name', () =>
    Middleware.run(async () => {
      DBModel.setConfig(pgConfig);
      const [parents, children] = ['of', 'in'].map((name) => `ts_four_bytes_${name}_${process.pid}`);
      @model(children)
      class ChildModel extends DBModel {
        @column.bigint({ primaryKey: true }) id?: bigint;
        @column.float() k?: number;
      }
      const Child = ChildModel.asModel();
      /** The children of the rows that `options` read of a model, which has the key as `key` and no table of its own. */
      const read = async (key: 'k' | 'other', options: SelectOptions): Promise<number[][]> => {
        @model('ts_four_bytes_no_table')
        class ParentModel extends DBModel {
          @column.bigint({ primaryKey: true }) id?: bigint;
          @column.float() k?: number;
          @column.float() other?: number;
          @hasMany(() => [Parent[key], Child.k], { order: () => Child.id.asc() })
          declare children: Promise<ChildModel[]>;
        }
        const Parent = ParentModel.asModel();
        const rows = await Parent.find([], { order: 'id', ...options });
        return Promise.all(rows.map(async (row) => (await row.children).map((child) => Number(child.id))));
      };
      await DBModel.transaction(async () => {
        for (const table of [parents, children]) {
          await DBModel.execute(`CREATE TABLE ${table} (id INT PRIMARY KEY, k DOUBLE PRECISION)`);
          await DBModel.execute(`INSERT INTO ${table} VALUES ${VALUES.map((v, n) => `(${n}, ${v})`).join(', ')}`);
        }
      });
      try {
        const own = [[0], [1], [2], [3]];
        expect(await read('k', { tableName: parents })).toEqual(own);
        expect(await read('k', { tableName: 'rows_of', cte: { name: 'rows_of', sql: `SELECT id, k FROM ${parents}`, params: [] } })).toEqual(own);
        expect(await read('other', { tableName: parents, select: 'id, k AS other' })).toEqual(own);
      } finally {
        await DBModel.transaction(async () => {
          for (const table of [parents, children]) await DBModel.execute(`DROP TABLE ${table}`);
        });
      }
    })
  );
});
