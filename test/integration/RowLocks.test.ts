/**
 * What a read that asks for a lock does to another connection, on PostgreSQL and MySQL: a write to a row it gives waits. One to a row
 * that a list of primary keys does not name does not, but where MySQL reads more rows than those it gives. A read whose rows the
 * database would not lock fails.
 * `SqliteRowLock.test.ts` has the lock of SQLite.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { column, DBModel, generateBehaviors, Middleware, model, type ColumnsOf } from '../../src';
import { boundAndDirect, CONFIG, DIALECTS } from '../helpers/bound';
import { mysqlConfig } from '../helpers/setup';
import { request } from '../helpers/requests';
import { Locking, Named, Pair, Row, RowLockRepo, QueryLockRepo } from './authored/row-lock-repo';

const SOURCE = 'test/integration/authored/row-lock-repo.ts';
const SCHEMA = [
  'DROP TABLE IF EXISTS rl_items',
  'DROP TABLE IF EXISTS rl_owners',
  'CREATE TABLE rl_owners (id BIGINT PRIMARY KEY, team BIGINT, name VARCHAR(20))',
  'CREATE INDEX rl_team ON rl_owners (team)',
  'CREATE TABLE rl_items (owner BIGINT, id BIGINT, name VARCHAR(20), PRIMARY KEY (owner, id))',
  "INSERT INTO rl_owners (id, team, name) VALUES (1, 1, 'ann'), (2, 2, 'bob'), (3, 3, 'cid')",
  "INSERT INTO rl_items (owner, id, name) VALUES (1, 1, 'a'), (1, 2, 'b'), (2, 1, 'c')",
];
const REFUSED = 'forUpdate and forShare lock the rows of a table';

/** Of the statements of another connection, those that wait for the transaction `read` ran in. */
async function waiting(read: () => Promise<unknown>, statements: readonly string[]): Promise<string[]> {
  let commit!: () => void;
  const committed = new Promise<void>((done) => { commit = done; });
  let first!: Promise<unknown>;
  await new Promise<void>((done, failed) => {
    first = request(() => DBModel.transaction(async () => {
      await read();
      done();
      await committed;
    }));
    first.catch(failed);
  });
  const ended = new Set<string>();
  const writes = statements.map((s) => request(() => DBModel.transaction(() => DBModel.execute(s))).then(() => ended.add(s)));
  // A write that waits for nothing takes no more than a few ms
  await new Promise((done) => { setTimeout(done, 300); });
  const waited = statements.filter((s) => !ended.has(s));
  commit();
  await Promise.all([first, ...writes]);
  return waited;
}
const rename = (id: number): string => `UPDATE rl_owners SET name = 'other' WHERE id = ${id}`;
const renameItem = (owner: number, id: number): string => `UPDATE rl_items SET name = 'other' WHERE owner = ${owner} AND id = ${id}`;

// @verifies CRUD-9-01, CRUD-9-02, FR-043-01
describe.each(DIALECTS.filter((d) => d !== 'sqlite'))('a read with a lock, on %s', (dialect) => {
  const { methods, own, seed } = boundAndDirect({
    source: SOURCE,
    behavior: 'RowLockRepo',
    target: RowLockRepo,
    tables: ['rl_owners', 'rl_items'],
    schema: () => SCHEMA,
    calls: { byId: [[[1n]], [[1n, 3n]], [[]]], byIdShared: [[[1n]]], byList: [[[1n, 1n, 9n]]], byAlias: [[[1n, 2n]]], byTeam: [[[1n]]], byListIfGiven: [[1n, [1n]], [2n]], byPair: [[1n, 2n]], next: [[[1n, 2n], 1]] },
  }, dialect);

  it.each<[string, unknown[], string[], string[]]>([
    ['byId', [[1n]], [rename(1)], [rename(2), rename(3)]],
    ['byId', [[1n, 3n]], [rename(1), rename(3)], [rename(2)]],
    ['byIdShared', [[1n]], [rename(1)], [rename(2)]],
    ['byList', [[1n]], [rename(1)], [rename(2)]],
    ['byAlias', [[1n]], [rename(1)], [rename(2)]],
    ['byTeam', [[1n]], [rename(1)], []],
    ['byListIfGiven', [1n, [1n]], [rename(1)], []],
    ['byPair', [1n, 2n], [renameItem(1, 2)], [renameItem(1, 1), renameItem(2, 1)]],
  ])('%s locks the rows it gives, and none that is not in its list: %#', async (name, args, held, free) => {
    for (const read of [own[name], methods[name]]) {
      await request(() => seed());
      expect(await waiting(() => read(...args), [...held, ...free])).toEqual(held);
    }
  });

  it('locks one row of a queue: the next is free for another connection', async () => {
    await request(async () => {
      await seed();
      // A table of enough rows for its indexes to be used
      await DBModel.execute(`INSERT INTO rl_owners (id, team, name) VALUES ${Array.from({ length: 200 }, (_, i) => `(${i + 10}, ${(i % 3) + 1}, 'n')`).join(', ')}`);
      await DBModel.execute(dialect === 'mysql' ? 'ANALYZE TABLE rl_owners' : 'ANALYZE rl_owners');
    });
    for (const read of [own.next, methods.next]) {
      expect(await waiting(() => read([1n, 2n], 1), [rename(1), rename(2), rename(10), rename(13)])).toEqual([rename(1)]);
    }
  });

  it('shares the rows it gives with another read that has the shared lock', async () => {
    await request(() => seed());
    for (const read of [own.byIdShared, methods.byIdShared]) expect(await waiting(() => read([1n]), ['SELECT id FROM rl_owners WHERE id = 1 FOR SHARE'])).toEqual([]);
  });

  it('locks a row read again, and one read by a QUERY that has the lock in it', async () => {
    await request(() => seed());
    expect(await waiting(async () => (await Row.findOne([[Row.id, 1n]]))!.reload(true), [rename(1), rename(2)])).toEqual([rename(1)]);
    expect(await waiting(() => Locking.find([]), [rename(1)])).toEqual([rename(1)]);
    expect(await waiting(() => Row.findById({ values: [[1n]] }), [rename(1)])).toEqual([]);
  });
});

// @verifies CRUD-9-03
describe.each(DIALECTS)('a read of a query with a lock, on %s', (dialect) => {
  beforeAll(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    await Middleware.run(async () => { for (const s of SCHEMA) await DBModel.execute(s); });
  });

  it('fails before a statement is sent', () => Middleware.run(async () => {
    const [ann] = await Named.find([[Named.id, 1n]]);
    const recent = { cte: { name: 'recent', sql: 'SELECT id, team, name FROM rl_owners', params: [] }, tableName: 'recent AS r' };
    const statements: string[] = [];
    const off = DBModel.use(DBModel.createMiddleware({
      execute(next, sql, params) {
        statements.push(sql);
        return next(sql, params);
      },
    }));
    try {
      await expect(ann.reload(true)).rejects.toThrow(REFUSED);
      for (const lock of [{ forUpdate: true }, { forShare: true }]) {
        for (const read of [
          () => Named.find([[Named.id, 1n]], lock),
          () => Named.findOne([[Named.id, 1n]], lock),
          () => Named.findById({ values: [[1n]] }, lock),
          () => Named.withQuery({ sql: 'SELECT id, name FROM rl_owners', params: [] }).find([], lock),
          () => Row.find([['r.id', 1n]], { ...lock, ...recent }),
          () => Row.findById({ values: [[1n]] }, { ...lock, ...recent }),
          () => Row.find([], { ...lock, tableName: '(SELECT id, team, name FROM rl_owners) AS r' }),
        ]) await expect(read()).rejects.toThrow(REFUSED);
      }
    } finally {
      off();
    }
    expect(statements).toEqual([]);
    // A cte beside the table, and the table named in place of the QUERY
    await DBModel.transaction(async () => {
      expect(await Row.find([[Row.id, 1n]], { forUpdate: true, cte: recent.cte })).toHaveLength(1);
      expect(await Named.find([[Named.id, 1n]], { forUpdate: true, tableName: 'rl_owners' })).toHaveLength(1);
      expect(await Pair.findById({ values: [[1n, 2n]] }, { forUpdate: true })).toHaveLength(1);
    });
  }));

  it.each(['QueryLockRepo', 'QueryByIdLockRepo', 'CteLockRepo'])('is not generated: %s', async (behavior) => {
    expect(QueryLockRepo).toBeDefined();
    const ROOT = resolve(__dirname, '../..');
    const out = resolve(ROOT, 'conformance/.generated', `${behavior}-${dialect}`, 'bound.ts');
    mkdirSync(dirname(out), { recursive: true });
    for (const lang of ['typescript', 'go'] as const) {
      await expect(generateBehaviors({ source: resolve(ROOT, SOURCE), behavior, dialect, lang, out, leafImport: resolve(ROOT, 'src/scp/leaf-transport.js') } as never)).rejects.toThrow(REFUSED);
    }
  });
});

// MySQL locks the rows it reads to find those it gives. How many it reads is its own estimate, up to the whole of the table: of these
// tables, one or two keys are found by an index.
// @verifies CRUD-9-01
describe.each([100, 2000])('the rows MySQL locks in a table of %i rows', (size) => {
  const Admin = DBModel.createDBBase({ ...mysqlConfig, user: process.env.TEST_MYSQL_ROOT_USER || 'root', password: process.env.TEST_MYSQL_ROOT_PASSWORD || 'testpass' });
  @model('rl_counted')
  class LockedModel extends Admin {
    @column.bigint({ primaryKey: true }) id?: bigint;
  }
  const Locked = LockedModel.asModel();
  // Its key is another index than the PRIMARY of the table
  @model('rl_counted')
  class ByCodeModel extends Admin {
    @column.bigint({ primaryKey: true }) code?: bigint;
  }
  const ByCode = ByCodeModel.asModel();
  beforeAll(() => Middleware.run(async () => {
    const numbers = Array.from({ length: size }, (_, i) => i + 1);
    for (const statement of [
      'DROP TABLE IF EXISTS rl_counted',
      'CREATE TABLE rl_counted (id BIGINT PRIMARY KEY, code BIGINT NOT NULL, body TEXT, UNIQUE KEY (code))',
      `INSERT INTO rl_counted (id, code) VALUES ${numbers.map((n) => `(${n}, ${n})`).join(', ')}`,
      'ANALYZE TABLE rl_counted',
    ]) await Admin.execute(statement);
  }));
  afterAll(() => Middleware.run(() => Admin.execute('DROP TABLE IF EXISTS rl_counted')));

  const most = Array.from({ length: size * 0.9 }, (_, i) => BigInt(i + 1));
  it.each<[string, () => Promise<unknown[]>, number]>([
    ['one key', () => Locked.findById({ values: [[2n]] }, { forUpdate: true }), 1],
    ['keys in an order', () => Locked.find([[Locked.id, [1n, 3n]]], { order: Locked.id.asc(), forUpdate: true }), 2],
    ['two keys of another index', () => ByCode.findById({ values: [[1n], [2n]] }, { forUpdate: true }), 2],
    ['most of the keys', () => Locked.findById({ values: most.map((id) => [id]) }, { forUpdate: true }), size],
    ['only the keys, most of them', () => Locked.find([[Locked.id, most]], { select: 'id', forUpdate: true }), size],
  ])('%s', async (_name, read, bound) => {
    await request(() => Admin.transaction(async () => {
      const rows = await read();
      const { rows: [{ n }] } = await Admin.execute(
        "SELECT COUNT(DISTINCT LOCK_DATA) AS n FROM performance_schema.data_locks WHERE LOCK_TYPE = 'RECORD' AND INDEX_NAME = 'PRIMARY' AND OBJECT_NAME = 'rl_counted' AND LOCK_DATA <> 'supremum pseudo-record'",
      );
      expect(rows.length).toBeGreaterThan(0);
      expect(Number(n)).toBeGreaterThanOrEqual(rows.length);
      expect(Number(n)).toBeLessThanOrEqual(bound);
    }));
  });
});

describe('a read of a table with an index hint', () => {
  // @verifies CRUD-1-02
  it('names the columns of its keys by the table, on mysql', async () => {
    DBModel.setConfig(CONFIG.mysql);
    await Middleware.run(async () => {
      for (const s of SCHEMA) await DBModel.execute(s);
      for (const [tableName, ref] of [['rl_items FORCE INDEX (PRIMARY)', 'rl_items'], ['rl_items x USE INDEX (PRIMARY)', 'x'], ['rl_items AS x IGNORE INDEX (PRIMARY)', 'x']]) {
        const join = `INNER JOIN (SELECT 1 AS one) s ON s.one = ${ref}.owner`;
        expect(await Pair.findById({ values: [[1n, 2n]] }, { tableName, join, select: `${ref}.name` })).toMatchObject([{ name: 'b' }]);
        expect(await Pair.find([[[Pair.owner, Pair.id], [[1n, 2n]]]], { tableName })).toMatchObject([{ name: 'b' }]);
      }
    });
  });
});

// @verifies CRUD-4
describe('updateMany with returning on mysql', () => {
  @model('rl_many')
  class ManyModel extends DBModel {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() code?: string;
    @column.bigint() n?: bigint;
  }
  const Many = ManyModel.asModel() as typeof ManyModel & ColumnsOf<ManyModel>;
  const ROWS = 5000;

  beforeAll(() => request(async () => {
    DBModel.setConfig(mysqlConfig);
    await DBModel.execute('DROP TABLE IF EXISTS rl_many');
    await DBModel.execute('CREATE TABLE rl_many (id BIGINT PRIMARY KEY, code VARCHAR(20) NOT NULL UNIQUE, n BIGINT)');
    await DBModel.transaction(() => Many.createMany(Array.from({ length: ROWS }, (_, i) => [[Many.id, BigInt(i + 1)], [Many.code, `c${i + 1}`], [Many.n, 0n]])));
    await DBModel.execute('ANALYZE TABLE rl_many');
  }));
  afterAll(() => request(async () => { await DBModel.execute('DROP TABLE IF EXISTS rl_many'); }));

  it.each(['id', 'code'] as const)('locks the rows it updates and no other, by the key %s', async (key) => {
    const picked = Array.from({ length: 1500 }, (_, i) => i * 3 + 1);
    let commit!: () => void;
    const committed = new Promise<void>((done) => { commit = done; });
    let first!: Promise<unknown>;
    await new Promise<void>((done, failed) => {
      first = request(() => DBModel.transaction(async () => {
        const updated = await Many.updateMany(picked.map((i) => [[Many[key], key === 'id' ? BigInt(i) : `c${i}`], [Many.n, 1n]]) as never, { keyColumns: Many[key], returning: true });
        expect(updated?.values).toHaveLength(picked.length);
        done();
        await committed;
      }));
      first.catch(failed);
    });
    const free = await request(() => DBModel.transaction(async () => (await DBModel.execute('SELECT id FROM rl_many FOR UPDATE SKIP LOCKED')).rows.length));
    let inserted = false;
    const insert = request(() => DBModel.transaction(() => DBModel.execute(`INSERT INTO rl_many VALUES (${ROWS + 1}, 'z', 0)`))).then(() => { inserted = true; });
    await new Promise((done) => { setTimeout(done, 300); });
    const waitedForNothing = inserted;
    commit();
    await Promise.all([first, insert]);
    await request(() => DBModel.transaction(() => DBModel.execute(`DELETE FROM rl_many WHERE id = ${ROWS + 1}`)));
    expect({ free, inserted: waitedForNothing }).toEqual({ free: ROWS - picked.length, inserted: true });
  });
});
