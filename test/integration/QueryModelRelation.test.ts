/** A relation to a QUERY model reads the QUERY, with a `limit` or without, on every dialect. */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, closeAllPools, column, hasMany, model, sql } from '../../src';
import type { ColumnsOf } from '../../src';
import { mysqlConfig, pgConfig } from '../helpers/setup';

const configs = {
  sqlite: { database: ':memory:', driver: 'sqlite', max: 1 },
  postgres: { ...pgConfig, driver: 'postgres' },
  mysql: { ...mysqlConfig, driver: 'mysql' },
} as const;

function defineModels(driver: keyof typeof configs) {
  const Base = DBModel.createDBBase(configs[driver] as never);

  @model('qmr_parent')
  class ParentModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() grp?: bigint;
    @hasMany(() => [Parent.id, Named.parent_id], { order: () => Named.id.asc() })
    declare all: Promise<NamedModel[]>;
    @hasMany(() => [Parent.id, Named.parent_id], { limit: 2, order: () => Named.id.asc() })
    declare few: Promise<NamedModel[]>;
    @hasMany(() => [[Parent.id, Named.parent_id], [Parent.grp, Named.grp]], { limit: 2, order: () => Named.id.asc(), where: () => [[Named.score, 1]] })
    declare fewByPair: Promise<NamedModel[]>;
    @hasMany(() => [Parent.id, Derived.parent_id], { limit: 2, order: () => Derived.id.asc() })
    declare fewDerived: Promise<DerivedModel[]>;
    @hasMany(() => [[Parent.id, Derived.parent_id], [Parent.grp, Derived.grp]], { limit: 2, order: () => Derived.id.asc(), where: () => [[Derived.score, 1]] })
    declare fewDerivedByPair: Promise<DerivedModel[]>;
  }
  const Parent = ParentModel as typeof ParentModel & ColumnsOf<ParentModel>;

  // The QUERY is named as the table it reads
  @model('qmr_child')
  class NamedModel extends Base {
    static QUERY = sql`SELECT * FROM qmr_child WHERE state = ${'open'}`;
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() parent_id?: bigint;
    @column.bigint() grp?: bigint;
    @column.bigint() score?: bigint;
  }
  const Named = NamedModel as typeof NamedModel & ColumnsOf<NamedModel>;

  // The QUERY is named as no table
  @model('qmr_open')
  class DerivedModel extends Base {
    static QUERY = sql`SELECT * FROM qmr_child WHERE state = ${'open'}`;
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() parent_id?: bigint;
    @column.bigint() grp?: bigint;
    @column.bigint() score?: bigint;
  }
  const Derived = DerivedModel as typeof DerivedModel & ColumnsOf<DerivedModel>;
  return { Base, Parent, Derived };
}

afterAll(() => closeAllPools());

// @verifies QM-1-01, REL-3-01, FR-035-01
describe.each(['sqlite', 'postgres', 'mysql'] as const)('%s', (driver) => {
  let m: ReturnType<typeof defineModels>;

  const drop = async () => { for (const t of ['qmr_child', 'qmr_parent']) await m.Base.execute(`DROP TABLE IF EXISTS ${t}`); };
  beforeAll(async () => {
    m = defineModels(driver); // here, since a relation finds its target by class name
    await drop();
    await m.Base.execute('CREATE TABLE qmr_parent (id INT PRIMARY KEY, grp INT)');
    await m.Base.execute('CREATE TABLE qmr_child (id INT PRIMARY KEY, parent_id INT, grp INT, state VARCHAR(10), score INT)');
    await m.Base.execute('INSERT INTO qmr_parent VALUES (1, 10), (2, 20)');
    await m.Base.execute(`INSERT INTO qmr_child VALUES
      (1, 1, 10, 'closed', 1), (2, 1, 10, 'open', 1), (3, 1, 99, 'open', 1), (4, 1, 10, 'open', 1), (5, 1, 10, 'open', 1),
      (6, 2, 20, 'closed', 1), (7, 2, 20, 'open', 0), (8, 2, 20, 'open', 1)`);
    return drop;
  });

  const load = async (relation: 'all' | 'few' | 'fewByPair' | 'fewDerived' | 'fewDerivedByPair') => {
    const parents = await m.Parent.find([], { order: 'id' });
    return Promise.all(parents.map(async (p) => (await p[relation] as { id?: number }[]).map((c) => Number(c.id))));
  };

  // SQLite rejects a CTE that reads a table of its own name
  if (driver !== 'sqlite') {
    it('without a limit', async () => {
      expect(await load('all')).toEqual([[2, 3, 4, 5], [7, 8]]);
    });
    it('the first rows of each parent', async () => {
      expect(await load('few')).toEqual([[2, 3], [7, 8]]);
      expect(await load('fewByPair')).toEqual([[2, 4], [8]]);
    });
  }
  it('the first rows of each parent, for a QUERY named as no table', async () => {
    expect(await load('fewDerived')).toEqual([[2, 3], [7, 8]]);
    expect(await load('fewDerivedByPair')).toEqual([[2, 4], [8]]);
  });
  it('buildSelectSQL of a QUERY model reads the QUERY', async () => {
    const params: unknown[] = [];
    const { sql: text } = m.Derived.buildSelectSQL({ parent_id: 2 }, { order: 'id' }, params);
    expect((await m.Derived.query(text, params)).map((r) => Number(r.id))).toEqual([7, 8]);
  });
});

// @verifies QM-1
it('buildSelectSQL puts the QUERY beside a custom CTE, once', () => {
  const { Derived } = defineModels('sqlite');
  const query = "SELECT * FROM qmr_child WHERE state = ?";
  const cte = (name: string) => ({ name, sql: 'SELECT ? AS n', params: ['c'] });
  expect(Derived.buildSelectSQL({ id: 1 }, { cte: cte('c') }))
    .toEqual({ sql: `WITH c AS (SELECT ? AS n), qmr_open AS (${query}) SELECT * FROM qmr_open WHERE id = ?`, params: ['c', 'open', 1] });
  expect(Derived.buildSelectSQL({ n: 1 }, { cte: cte('c'), tableName: 'c' }))
    .toEqual({ sql: 'WITH c AS (SELECT ? AS n) SELECT * FROM c WHERE n = ?', params: ['c', 1] });
  expect(Derived.buildSelectSQL({ n: 1 }, { cte: cte('qmr_open') }))
    .toEqual({ sql: 'WITH qmr_open AS (SELECT ? AS n) SELECT * FROM qmr_open WHERE n = ?', params: ['c', 1] });
});
