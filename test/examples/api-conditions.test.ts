// The code between `#region` and `#endregion` is what docs/usage.md shows (`npm run docs:check`).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools } from '../../src';
import { mysqlConfig, pgConfig, sqliteConfig } from '../helpers/setup';
// #region conditions sql
import { DBModel, Middleware, model, column, sql } from 'litedbmodel';

@model('team_members')
class MemberModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
  @column.bigint() age?: bigint;
  @column.text() status?: string;
  @column.text() deleted_at?: string;
}
const Member = MemberModel.asModel();

async function search(text: string, minAge: bigint, statuses: string[]) {
  const names = (members: MemberModel[]) => members.map((m) => m.name);

  return {
    // `?` placeholders in the template, values in the tuple
    between: names(await Member.find([[sql`${Member.age} BETWEEN ? AND ?`, [minAge, 65n]]])),
    // A list: write the parentheses yourself
    inList: names(await Member.find([sql`${Member.status} IN (${statuses})`])),
    inTuple: names(await Member.find([[sql`${Member.status} IN (?)`, statuses]])),
    // No value
    alive: names(await Member.find([sql`${Member.deleted_at} IS NULL`])),
    // Values written in the template become parameters
    older: names(await Member.find([sql`${Member.age} > ${minAge}`])),
    // LIKE on text that may contain % or _ (the escape character as a value works on all three databases)
    contains: names(await Member.find([[sql`${Member.name} LIKE ? ESCAPE ?`, [Member.makeLikeString(text), '\\']]])),
  };
}
// #endregion

// @verifies COND-2-01, COND-1-02, COND-4-01
describe.each([['sqlite', sqliteConfig], ['postgres', pgConfig], ['mysql', mysqlConfig]])('docs/usage.md conditions on %s', (_, config) => {
  beforeAll(async () => {
    DBModel.setConfig(config);
    await DBModel.execute('DROP TABLE IF EXISTS team_members');
    await DBModel.execute('CREATE TABLE team_members (id INTEGER PRIMARY KEY, name TEXT, age INTEGER, status TEXT, deleted_at TEXT)');
    await DBModel.execute("INSERT INTO team_members VALUES (1, 'a_1', 20, 'active', NULL), (2, 'ab1', 40, 'pending', '2026-01-01'), (3, 'bob', 70, 'closed', NULL)");
  });
  afterAll(() => closeAllPools());

  it('finds the rows of every form', async () => {
    const result = await Middleware.run(() => search('a_', 18n, ['active', 'pending']));
    for (const names of Object.values(result)) names.sort();
    expect(result).toEqual({
      between: ['a_1', 'ab1'],
      inList: ['a_1', 'ab1'],
      inTuple: ['a_1', 'ab1'],
      alive: ['a_1', 'bob'],
      older: ['a_1', 'ab1', 'bob'],
      contains: ['a_1'],
    });
  });
});
