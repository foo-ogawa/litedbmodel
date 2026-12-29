/**
 * `SKIP` wherever it can be written. In place of a condition's value it leaves that condition out: on its own, inside `or()`,
 * in the `where` of a relation and in the four subqueries, of a read, an update and a delete. Anywhere else it is only a
 * value, which fails before the statement runs.
 *
 * The PostgreSQL and MySQL legs need the servers (`npm run docker:up`); the SQLite leg runs in-process.
 */

import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, dbCast, dbDynamic, dbIn, hasMany, model, parentRef, SKIP, sql, type ColumnsOf, type DBConfig } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests, sqliteConfig } from '../helpers/setup';

const SKIPPED = SKIP as unknown as bigint;

const DIALECTS: [name: string, config: DBConfig, tags: string, live: boolean][] = [
  ['postgres', { ...pgConfig, driver: 'postgres' }, 'INT[]', true],
  ['mysql', mysqlConfig, 'JSON', true],
  ['sqlite', sqliteConfig, 'TEXT', false],
];

// @verifies FR-025-06, COND-5-02, COND-6-02
describe.each(DIALECTS.filter(([, , , live]) => !live || !skipIntegrationTests))('SKIP on %s', (_dialect, config, tagsType) => {
  const Base = DBModel.createDBBase(config);

  @model('skip_place_bans')
  class BanModel extends Base {
    @column.bigint({ primaryKey: true }) user_id?: bigint;
    @column.text() reason?: string;
  }
  const Ban = BanModel.asModel() as typeof BanModel & ColumnsOf<BanModel>;

  @model('skip_place_users')
  class UserModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() name?: string;
    @column.intArray() tags?: number[];
    @hasMany(() => [User.id, Ban.user_id], { where: () => [[Ban.reason, SKIP]] })
    declare bans: Promise<BanModel[]>;
  }
  const User = UserModel.asModel() as typeof UserModel & ColumnsOf<UserModel>;

  @model('skip_place_view')
  class ViewModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
  }
  const View = ViewModel.asModel() as typeof ViewModel & ColumnsOf<ViewModel>;

  const drop = async () => {
    await Base.execute('DROP TABLE IF EXISTS skip_place_users');
    await Base.execute('DROP TABLE IF EXISTS skip_place_bans');
  };
  beforeAll(async () => {
    await drop();
    await Base.execute(`CREATE TABLE skip_place_users (id INT PRIMARY KEY, name VARCHAR(20), tags ${tagsType})`);
    await Base.execute('CREATE TABLE skip_place_bans (user_id INT PRIMARY KEY, reason VARCHAR(20))');
  });
  // Three users, one of them banned.
  beforeEach(async () => {
    await Base.execute('DELETE FROM skip_place_users');
    await Base.execute('DELETE FROM skip_place_bans');
    await Base.execute("INSERT INTO skip_place_users (id, name) VALUES (1, 'a'), (2, 'b'), (3, 'c')");
    await Base.execute("INSERT INTO skip_place_bans (user_id, reason) VALUES (1, 'x')");
  });
  afterAll(async () => {
    await drop();
    await closeAllPools();
  });

  const ids = async (conditions: unknown) => (await User.find(conditions as never, { order: User.id.asc() })).map((u: UserModel) => Number(u.id));
  const rows = async () => (await User.find([], { order: User.id.asc() })).map((u: UserModel) => [Number(u.id), u.name]);

  const banned = () => User.inSubquery([[User.id, Ban.user_id]], [[Ban.reason, SKIP]]);
  const PLACES: [place: string, conditions: () => unknown[], selected: number[]][] = [
    ['on its own', () => [[User.name, SKIP], [User.id, 2n]], [2]],
    ['inside or()', () => [User.or([[User.name, SKIP], [User.id, 3n]], [[User.id, 2n]])], [2, 3]],
    ['in inSubquery()', () => [banned()], [1]],
    ['in notInSubquery()', () => [User.notInSubquery([[User.id, Ban.user_id]], [[Ban.reason, SKIP]])], [2, 3]],
    ['in exists()', () => [User.exists([[Ban.user_id, parentRef(User.id)], [Ban.reason, SKIP]])], [1]],
    ['in notExists()', () => [User.notExists([[Ban.user_id, parentRef(User.id)], [Ban.reason, SKIP]])], [2, 3]],
    ['in a subquery inside or()', () => [User.or([banned()], [[User.id, 3n]])], [1, 3]],
    ['beside a condition that stays in inSubquery()', () => [User.inSubquery([[User.id, Ban.user_id]], [[Ban.reason, SKIP], [Ban.user_id, 1n]])], [1]],
    ['beside a condition that stays in a subquery', () => [User.notInSubquery([[User.id, Ban.user_id]], [[Ban.reason, SKIP], [Ban.user_id, 2n]])], [1, 2, 3]],
    ['as every condition of exists()', () => [User.exists([[Ban.reason, SKIP]])], [1, 2, 3]],
    ['as every condition of notExists(), with one user', () => [[User.id, 2n], User.notExists([[Ban.reason, SKIP]])], []],
  ];

  it.each(PLACES)('%s, a read leaves the condition out', async (_place, conditions, selected) => {
    expect(await ids(conditions())).toEqual(selected);
  });

  it.each(PLACES)('%s, an update leaves the condition out', async (_place, conditions, selected) => {
    await Base.transaction(() => User.update(conditions() as never, [[User.name, 'u']]));
    expect(await ids([[User.name, 'u']])).toEqual(selected);
  });

  it.each(PLACES)('%s, a delete leaves the condition out', async (_place, conditions, selected) => {
    await Base.transaction(() => User.delete(conditions() as never));
    expect(await ids([])).toEqual([1, 2, 3].filter((id) => !selected.includes(id)));
  });

  it('on a query-based model, the condition is left out', async () => {
    const Users = View.withQuery({ sql: 'SELECT id FROM skip_place_users' });
    const found = await Users.find([[View.id, SKIP]], { order: View.id.asc() });
    expect(found.map((v) => Number(v.id))).toEqual([1, 2, 3]);
  });

  it('in the where of a relation, the condition is left out', async () => {
    const user = await User.findOne([[User.id, 1n]]);
    expect((await user!.bans).map((b) => Number(b.user_id))).toEqual([1]);
  });

  const VALUES: [place: string, run: () => Promise<unknown>, named: string][] = [
    ['a value of sql``', () => User.find([sql`${User.id} > ${SKIPPED}`]), 'in sql`id > ?`'],
    ['a bound of BETWEEN', () => User.find([sql`${User.id} BETWEEN ${1n} AND ${SKIPPED}`]), 'in sql`id BETWEEN ? AND ?`'],
    ['an item of a list in sql``', () => User.find([sql`${User.id} IN (${[1n, SKIPPED]})`]), 'in sql`id IN (?`'],
    ['an item of a list', () => User.find([[User.id, [1n, SKIPPED]]]), 'column skip_place_users.id'],
    ['a value of a composite key', () => User.find([[[User.id, User.name], [[1n, SKIP]]]] as never), 'column skip_place_users.name'],
    ['a key of a list of composite keys', () => User.find([[[User.id, User.name], [SKIP]]] as never), 'the list of keys (id, name)'],
    ['an item of a list in a subquery', () => User.find([User.inSubquery([[User.id, Ban.user_id]], [[Ban.reason, ['x', SKIP] as never]])]), 'column skip_place_bans.reason'],
    ['an item of dbIn()', () => User.find([[User.id, dbIn([1n, SKIPPED])]]), 'an item of the list of id'],
    ['the value of dbCast()', () => User.find([[User.id, dbCast(SKIPPED, 'int')]]), 'parameter 1 of the statement'],
    ['a param of dbDynamic()', () => User.find([[User.id, dbDynamic('ABS(?)', [SKIP])]]), 'parameter 1 of the statement'],
    ['an item of the list of a text condition', () => User.find([[`${User.id} BETWEEN ? AND ?`, [1n, SKIPPED]]]), 'parameter 2 of the statement'],
    ['a key of findById()', () => User.findById({ values: [[1n], [SKIPPED]] }), 'a key of findById(), columns (id)'],
    ['a param of query()', () => User.query('SELECT * FROM skip_place_users WHERE id > ?', [SKIP]), 'parameter 1 of the statement'],
    ['a param of withQuery()', () => View.withQuery({ sql: 'SELECT id FROM skip_place_users WHERE id > ?', params: [SKIP] }).find([]), 'parameter 1 of the statement'],
    ['a param of execute()', () => Base.execute('DELETE FROM skip_place_users WHERE id > ?', [SKIP]), 'parameter 1 of the statement'],
    ['an item of an array column that is written', () => Base.transaction(() => User.update([[User.id, 1n]], [[User.name, 'u'], [User.tags, [1, SKIP as unknown as number]]])), 'column skip_place_users.tags'],
    ['an item of a list in a delete', () => Base.transaction(() => User.delete([[User.id, [1n, SKIPPED]]])), 'column skip_place_users.id'],
  ];

  it.each(VALUES)('%s is refused, and no row changes', async (_place, run, named) => {
    const before = await rows();
    const failure = await (async () => run())().then(
      () => undefined,
      (e: Error) => e.message
    );
    expect(failure).toContain(`SKIP is not a value (${named}`);
    expect(await rows()).toEqual(before);
  });
});
