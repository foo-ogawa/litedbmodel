/**
 * `SKIP` leaves a condition out wherever a condition is written, the conditions of a subquery included, and is refused
 * inside a value: the rows are those of the same call written without the condition, or none is touched.
 *
 * Requires live PG (:5433) and MySQL (:3307).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, column, dbIn, DBModel, hasMany, model, SKIP, sql, type ColumnsOf, type DBConfig } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

const CONFIGS: Record<string, DBConfig> = { postgres: pgConfig, mysql: mysqlConfig, sqlite: { driver: 'sqlite', database: ':memory:' } as DBConfig };

describe.skipIf(skipIntegrationTests).each(Object.keys(CONFIGS))('where SKIP is written (%s)', (dialect) => {
  const Base = DBModel.createDBBase(CONFIGS[dialect]);

  @model('skp_posts')
  class PostModel extends Base {
    @column({ primaryKey: true }) id?: number;
    @column() user_id?: number;
    @column() status?: string;
  }
  const Post = PostModel as typeof PostModel & ColumnsOf<PostModel>;

  @model('skp_users')
  class UserModel extends Base {
    @column({ primaryKey: true }) id?: number;
    @column() name?: string;
    @column.stringArray() tags?: string[];
    @hasMany(() => [User.id, Post.user_id], { where: () => [[Post.status, SKIP]] as never, order: () => Post.id.asc() })
    declare posts: Promise<PostModel[]>;
  }
  const User = UserModel as typeof UserModel & ColumnsOf<UserModel>;

  const tables = async (statements: string[]) => { for (const s of statements) await Base.execute(s); };
  beforeAll(() => tables([
    'DROP TABLE IF EXISTS skp_posts', 'DROP TABLE IF EXISTS skp_users',
    `CREATE TABLE skp_users (id INT PRIMARY KEY, name VARCHAR(20), tags ${dialect === 'postgres' ? 'TEXT[]' : dialect === 'mysql' ? 'JSON' : 'TEXT'})`,
    'CREATE TABLE skp_posts (id INT PRIMARY KEY, user_id INT, status VARCHAR(20))',
  ]));
  beforeEach(() => tables([
    'DELETE FROM skp_posts', 'DELETE FROM skp_users',
    "INSERT INTO skp_users (id, name) VALUES (1, 'a'), (2, 'b'), (3, 'c')",
    "INSERT INTO skp_posts VALUES (10, 1, 'x'), (11, 2, 'y')",
  ]));
  afterAll(() => tables(['DROP TABLE skp_posts', 'DROP TABLE skp_users']));

  const rows = async () => (await Base.execute('SELECT id, name, tags FROM skp_users ORDER BY id')).rows.map((r) => ({ ...r }));
  /** What a read gives, and what an update and a delete leave. */
  const effects = async (conds: unknown[]) => {
    const seen: unknown[] = [(await User.find(conds as never, { order: User.id.asc() })).map((u) => u.id)];
    for (const write of [() => User.update(conds as never, [[User.name, 'new']]), () => User.delete(conds as never)]) {
      await Base.transaction(async () => { await write(); seen.push(await rows()); }, { rollbackOnly: true });
    }
    return seen;
  };

  const pair = [[User.id, Post.user_id]] as const;
  type Inner = [unknown, unknown][];
  const kinds: Record<string, (inner: Inner) => unknown> = {
    inSubquery: (inner) => User.inSubquery(pair as never, inner as never),
    notInSubquery: (inner) => User.notInSubquery(pair as never, inner as never),
    exists: (inner) => User.exists([[Post.user_id, 1], ...inner] as never),
    notExists: (inner) => User.notExists([[Post.user_id, 9], ...inner] as never),
  };
  describe.each(Object.keys(kinds))('%s', (kind) => {
    it('leaves out the condition, some or all of them', async () => {
      const of = (inner: Inner) => effects([[User.id, [1, 2, 3]], kinds[kind](inner)]);
      const without = await of([]);
      expect(await of([[Post.status, SKIP]])).toEqual(without);
      expect(await of([[Post.status, SKIP], [Post.id, SKIP]])).toEqual(without);
      expect(await of([[Post.status, SKIP], [Post.status, 'y']])).toEqual(await of([[Post.status, 'y']]));
    });
    it('leaves it out inside or()', async () => {
      const of = (inner: Inner) => effects([User.or([kinds[kind](inner)] as never, [[User.id, 3]])]);
      expect(await of([[Post.status, SKIP]])).toEqual(await of([]));
    });
  });

  it('an exists whose conditions are all left out asks for any row', async () => {
    expect((await effects([User.exists([[Post.status, SKIP]] as never)]))[0]).toEqual([1, 2, 3]);
    expect((await effects([[User.id, 1], User.notExists([[Post.status, SKIP]] as never)]))[0]).toEqual([]);
  });

  it('is left out alone, inside or() and in a relation', async () => {
    const all = await effects([[User.id, [1, 2]]]);
    expect(await effects([[User.id, [1, 2]], [User.name, SKIP], [sql`${User.id} > ?`, SKIP], SKIP])).toEqual(all);
    expect(await effects([[User.id, [1, 2]], User.or([[User.name, SKIP], [User.id, 1]], [[User.id, 2]])])).toEqual(all);
    const [first] = await User.find([[User.id, 1]]);
    expect((await first.posts).map((p) => p.id)).toEqual([10]);
  });

  const inside: Record<string, () => Promise<unknown>> = {
    'a value of a sql template': async () => User.delete([sql`${User.id} > ${SKIP as never}`]),
    'a list of a sql template': async () => User.delete([sql`${User.id} IN (${[1, SKIP] as never})`]),
    'one of two values': async () => User.delete([[sql`${User.id} BETWEEN ? AND ?`, [1, SKIP]]] as never),
    'an element of a list': async () => User.delete([[User.id, [1, SKIP]]] as never),
    'an element of a list in a subquery': async () => User.delete([User.inSubquery(pair as never, [[Post.status, ['x', SKIP]]] as never)]),
    'a key of a tuple': async () => User.delete([[[User.id, User.name], [[1, 'a'], [2, SKIP]]]] as never),
    'a parameter of execute': async () => Base.execute('DELETE FROM skp_users WHERE id > ?', [SKIP]),
    'a parameter of query': async () => User.query('SELECT * FROM skp_users WHERE id > ?', [SKIP]),
    'a parameter of withQuery': async () => User.withQuery({ sql: 'SELECT * FROM skp_users WHERE id > ?', params: [SKIP] }).find([]),
    'a key of findById': async () => User.findById({ values: [[1], [SKIP]] } as never),
    'a value of dbIn': async () => User.delete([[User.id, dbIn([1, SKIP])]] as never),
    'an element of a list that update writes': async () => User.update([[User.id, 1]], [[User.tags, ['p', SKIP as never]]]),
    'an element of a list that create writes': async () => User.create([[User.id, 9], [User.tags, ['p', SKIP as never]]]),
    'an element of a list that createMany writes': async () => User.createMany([[[User.id, 9], [User.tags, ['p', SKIP as never]]]]),
    'an element of a list that updateMany writes': async () => User.updateMany([[[User.id, 1], [User.tags, ['p', SKIP as never]]]], { keyColumns: User.id as never }),
  };
  it.each(Object.keys(inside))('is refused as %s, and nothing changes', async (place) => {
    const before = await rows();
    await expect(Base.transaction(inside[place])).rejects.toThrow(/SKIP is not a value/);
    expect(await rows()).toEqual(before);
  });
});

afterAll(() => closeAllPools());
