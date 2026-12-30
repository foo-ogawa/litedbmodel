// The code between `#region` and `#endregion` is what docs/usage.md shows (`npm run docs:check`).
import { expect, it } from 'vitest';
// #region quickstart DBModel
import { DBModel, Middleware, model, column } from 'litedbmodel';

@model('users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
}
const User = UserModel.asModel();

DBModel.setConfig({ driver: 'sqlite', database: ':memory:' });

async function main(): Promise<string[]> {
  return Middleware.run(async () => {
    // Writes run inside a transaction
    await DBModel.transaction(async () => {
      await User.create([[User.name, 'John']]);
      await User.create([[User.name, 'Alice']]);
    });
    const users = await User.find([[User.name, 'Alice']]);
    return users.map((u) => `${u.id}:${u.name}`);
  });
}
// #endregion

// @verifies MODEL-1, CRUD-1-01, MODEL-1-01
it('docs/usage.md quickstart', async () => {
  await Middleware.run(() => DBModel.execute('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)'));
  expect(await main()).toEqual(['2:Alice']);
});
