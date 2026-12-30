// The `#region <symbol>` blocks are shown on the API page of that symbol (`npm run docs:check`).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, closeAllPools, model, column, Values, SKIP } from 'litedbmodel';
import { mysqlConfig, pgConfig, sqliteConfig } from '../helpers/setup';

@model('example_accounts')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
  @column.text() name?: string;
  @column.text() email?: string;
  @column.bigint() age?: bigint;
}
const User = UserModel.asModel();

const rows = async () => (await User.find([], { order: User.id.asc() })).map((u) => `${u.name}:${u.email}:${u.age}`);

const dialects = [
  ['sqlite', sqliteConfig, 'id INTEGER PRIMARY KEY, name TEXT, email TEXT UNIQUE, age INTEGER'],
  ['postgres', pgConfig, 'id SERIAL PRIMARY KEY, name TEXT, email TEXT UNIQUE, age INTEGER'],
  ['mysql', mysqlConfig, 'id INT AUTO_INCREMENT PRIMARY KEY, name TEXT, email VARCHAR(255) UNIQUE, age INTEGER'],
] as const;

// @verifies CRUD-1-01, CRUD-2-01, CRUD-5-01, CRUD-6-01, COND-9-01, CRUD-8-01
describe.each(dialects)('API examples: reading and writing on %s', (_, config, columns) => {
  beforeAll(() => { DBModel.setConfig(config); });
  afterAll(() => closeAllPools());
  const reset = async () => {
    await DBModel.execute('DROP TABLE IF EXISTS example_accounts');
    await DBModel.execute(`CREATE TABLE example_accounts (${columns})`);
  };

  it('create, createMany and upsert', async () => {
    await reset();
    await DBModel.transaction(async () => {
      // #region DBModel.create
      const created = await User.create(
        [[User.name, 'John'], [User.email, 'john@example.com'], [User.age, 30n]],
        { returning: true },
      );
      // Upsert: update the name when the email is already there
      await User.create(
        [[User.name, 'Johnny'], [User.email, 'john@example.com']],
        { onConflict: User.email, onConflictUpdate: [User.name] },
      );
      // #endregion
      expect(created?.values).toEqual([[1n]]);
      // #region DBModel.createMany
      await User.createMany([
        [[User.name, 'Jane'], [User.email, 'jane@example.com'], [User.age, 25n]],
        // A SKIP value leaves the column to the database default
        [[User.name, 'Bob'], [User.email, 'bob@example.com'], [User.age, SKIP]],
      ]);
      // #endregion
    });
    expect(await rows()).toEqual(['Johnny:john@example.com:30', 'Jane:jane@example.com:25', 'Bob:bob@example.com:null']);
  });

  it('update, updateMany and delete', async () => {
    await reset();
    await DBModel.transaction(async () => {
      await User.createMany([
        [[User.name, 'a'], [User.email, 'a@example.com'], [User.age, 1n]],
        [[User.name, 'b'], [User.email, 'b@example.com'], [User.age, 2n]],
        [[User.name, 'c'], [User.email, 'c@example.com'], [User.age, 3n]],
      ]);
      // #region DBModel.update
      const age: bigint | undefined = undefined;
      // `?? SKIP` writes the column only when there is a value
      await User.update([[User.id, 1n]], [[User.name, 'A'], [User.age, age ?? SKIP]]);
      // #endregion
      // #region DBModel.updateMany
      // Each row carries its key columns and the columns to change
      await User.updateMany(
        [
          [[User.id, 2n], [User.age, 20n]],
          [[User.id, 3n], [User.age, 30n]],
        ],
        { keyColumns: [User.id] },
      );
      // #endregion
      // #region DBModel.delete
      const deleted = await User.delete([[User.id, 3n]], { returning: true });
      // #endregion
      expect(deleted?.values).toEqual([[3n]]);
      // No matching row: an empty list, not null
      expect((await User.update([[User.id, 99n]], [[User.name, 'z']], { returning: true }))?.values).toEqual([]);
    });
    expect(await rows()).toEqual(['A:a@example.com:1', 'b:b@example.com:20']);
  });

  it('find, findOne, findById and count', async () => {
    await reset();
    await DBModel.transaction(() => User.createMany([
      [[User.name, 'a'], [User.email, 'a@example.com'], [User.age, 20n]],
      [[User.name, 'b'], [User.email, 'b@example.com'], [User.age, 40n]],
    ]));
    // #region DBModel.find
    const users = await User.find([[User.age, [20n, 40n]]], { order: User.age.desc(), limit: 10 });
    // #endregion
    expect(users.map((u) => u.name)).toEqual(['b', 'a']);
    const name: string | undefined = undefined;
    // #region DBModel.find
    // A SKIP condition is left out: every row
    const everyone = await User.find([[User.name, name ?? SKIP]]);
    // #endregion
    expect(everyone).toHaveLength(2);
    // An undefined value in a condition matches no row
    expect(await User.find([[User.name, undefined as unknown as string]])).toEqual([]);
    // #region DBModel.findOne
    const one = await User.findOne([[User.email, 'a@example.com']]);
    // #endregion
    expect(one?.name).toBe('a');
    // #region DBModel.findById
    const [first] = await User.findById({ values: [[1n]] });
    // #endregion
    expect(first?.name).toBe('a');
    // #region DBModel.count
    const adults = await User.count([[`${User.age} >= ?`, 18n]]);
    // #endregion
    expect(adults).toBe(2);
  });

  it('transaction', async () => {
    await reset();
    // #region DBModel.transaction
    // The writes commit together when the function returns; its value is returned
    const total = await DBModel.transaction(async () => {
      await User.create([[User.name, 'a'], [User.email, 'a@example.com']]);
      await User.create([[User.name, 'b'], [User.email, 'b@example.com']]);
      return User.count([]);
    });
    // #endregion
    expect(total).toBe(2);
    await reset();
    // #region DBModel.transaction
    // A function that throws rolls its writes back
    const failure = await DBModel.transaction(async () => {
      await User.create([[User.name, 'x'], [User.email, 'x@example.com']]);
      throw new Error('undone');
    }).catch((e: Error) => e.message);
    // #endregion
    expect(failure).toBe('undone');
    expect(await rows()).toEqual([]);
  });

  it('builder for values', async () => {
    await reset();
    const input = { name: 'n', email: 'n@example.com', age: 50n as bigint | undefined };
    // #region Values
    const values = new Values<UserModel>();
    values.add(User.name, input.name);
    values.add(User.email, input.email);
    if (input.age !== undefined) values.add(User.age, input.age);
    await DBModel.transaction(() => User.create(values.build()));

    const found = await User.find([[User.name, input.name]]);
    // #endregion
    expect(found.map((u) => u.email)).toEqual(['n@example.com']);
  });

  it('createMany and updateMany in chunks', { timeout: 60_000 }, async () => {
    await reset();
    const input = Array.from({ length: 12_000 }, (_, i) => ({ name: `u${i}`, email: `u${i}@example.com`, age: 1n }));
    // #region DBModel.createMany DBModel.updateMany
    // createMany and updateMany do not split a large list: split it yourself, inside one transaction
    const CHUNK = 1000;
    await DBModel.transaction(async () => {
      for (let i = 0; i < input.length; i += CHUNK) {
        await User.createMany(input.slice(i, i + CHUNK).map((r) => [[User.name, r.name], [User.email, r.email], [User.age, r.age]]));
      }
    });
    const users = await User.find([], { order: User.id.asc() });
    await DBModel.transaction(async () => {
      for (let i = 0; i < users.length; i += CHUNK) {
        await User.updateMany(users.slice(i, i + CHUNK).map((u) => [[User.id, u.id!], [User.age, 2n]]), { keyColumns: User.id });
      }
    });
    // #endregion
    expect(await User.count([[User.age, 2n]])).toBe(12_000);
  });
});
