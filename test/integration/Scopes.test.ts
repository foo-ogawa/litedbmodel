/**
 * `transaction()` and `withWriter()` written in a `@behavior` method: the generated code opens them where the method does,
 * with the options it gives, and gives and leaves what the method does.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { describe, expect, it } from 'vitest';
import { DBModel, lowerBehaviors, Middleware, WriteInReadOnlyContextError } from '../../src';
import { boundAndDirect, DIALECTS, type Dialect } from '../helpers/bound';
import { Log, LogDB, LogsRepo, ScopesRepo } from './authored/scopes-repo';

const SOURCE = 'test/integration/authored/scopes-repo.ts';
const schema = (dialect: Dialect): string[] => [
  'DROP TABLE IF EXISTS sc_accounts',
  'DROP TABLE IF EXISTS sc_users',
  `CREATE TABLE sc_users (id ${{ postgres: 'BIGSERIAL PRIMARY KEY', mysql: 'BIGINT AUTO_INCREMENT PRIMARY KEY', sqlite: 'INTEGER PRIMARY KEY AUTOINCREMENT' }[dialect]}, email VARCHAR(40) NOT NULL, name VARCHAR(40))`,
  'CREATE TABLE sc_accounts (id BIGINT PRIMARY KEY, user_id BIGINT NOT NULL, balance BIGINT NOT NULL)',
  "INSERT INTO sc_users (email, name) VALUES ('a@x', 'A'), ('b@x', NULL)",
  'INSERT INTO sc_accounts (id, user_id, balance) VALUES (1, 1, 100), (2, 2, 5), (3, 1, 7)',
];

// @verifies GEN-3
describe.each(DIALECTS)('%s', (dialect) => {
  // @verifies GEN-3
  const { methods, own, seed } = boundAndDirect({
    source: SOURCE,
    behavior: 'ScopesRepo',
    target: ScopesRepo,
    tables: ['sc_users', 'sc_accounts'],
    schema,
    outside: true,
    loaded: { withAccounts: ['accounts'] },
    calls: {
      rename: [['a@x', 'Z'], ['none', 'Z']],
      fill: [[1n, 50n]],
      add: [['c@x']],
      addAndRead: [['c@x']],
      preview: [[1n, 'Z']],
      move: [[1n, 2n, 30n, 1, false], [1n, 2n, 30n, 1, true], [9n, 2n, 1n, 2, false]],
      nested: [[1n]],
      fresh: [[1n], [2n], [9n]],
      withAccounts: [[1n], [9n]],
      between: [[1n], [9n]],
      addAll: [[[]]],
      renameAll: [[[]]],
      writeInWriter: [['c@x']],
      failing: [[1n]],
    },
    fails: ['addAll', 'renameAll', 'writeInWriter', 'failing'],
  }, dialect);

  // @verifies FR-008-03
  it('commits, undoes and fails as written', async () => {
    for (const m of [own, methods]) {
      await Middleware.run(async () => {
        await seed();
        const names = async (): Promise<unknown[]> => (await DBModel.execute('SELECT name FROM sc_users ORDER BY id')).rows.map((r) => r.name);
        expect(await m.preview(1n, 'Z')).toMatchObject([{ id: 1n, name: 'Z' }]);
        expect(await names()).toEqual(['A', null]);
        await expect(m.failing(1n)).rejects.not.toHaveProperty('name', 'PlanFailure');
        expect(await names()).toEqual(['A', null]);
        await expect(m.writeInWriter('c@x')).rejects.toBeInstanceOf(WriteInReadOnlyContextError);
        await m.rename('a@x', 'Z');
        expect(await names()).toEqual(['Z', null]);
      });
    }
  });
});

// @verifies GEN-3, GEN-6
describe('a base of createDBBase()', () => {
  const { methods, own } = boundAndDirect({ source: SOURCE, behavior: 'LogsRepo', target: LogsRepo, tables: [], schema: () => [], calls: { log: [] } }, 'sqlite');

  it('has transactions of its own', async () => {
    for (const m of [own, methods]) {
      await Middleware.run(async () => {
        await LogDB.execute('DROP TABLE IF EXISTS sc_logs');
        await LogDB.execute('CREATE TABLE sc_logs (id INTEGER PRIMARY KEY, text TEXT NOT NULL)');
        expect(await m.log(1n, 'one')).toBe(1);
        expect(await Log.find([])).toMatchObject([{ id: 1n, text: 'one' }]);
      });
    }
  });

  it('is named by its variable in the other languages', async () => {
    const { source } = await lowerBehaviors({ source: SOURCE, behavior: 'LogsRepo', dialect: 'sqlite', language: 'go' });
    expect(source).toContain('Db.transaction(() => Steps.log_1(id, text), "LogDB", null)');
    expect(source).toContain('Db.withWriter(() => Steps.log_2(), "LogDB")');
  });
});
