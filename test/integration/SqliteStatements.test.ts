/** SQLite keeps no list of the statements it ran, so what it is sent is what its driver is given. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';
import { closeAllPools, DBModel, Middleware, type Logger } from '../../src';
import { Conformance } from '../../conformance/declarations';

// @verifies FR-022-03
it('the statement a hook and the logger are given is the one SQLite gets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lm-statements-'));
  const logged: unknown[][] = [];
  const logger: Logger = { debug: (...line) => { logged.push(line); }, info() {}, warn() {}, error() {} };
  DBModel.setConfig({ driver: 'sqlite', database: join(dir, 'own.db') }, { logger });
  const hooked: [string, unknown[]][] = [];
  const Seen = DBModel.createMiddleware({ execute(next, sql, params) { hooked.push([sql, params ?? []]); return next(sql, params); } });
  const sent: [string, unknown[]][] = [];
  const prepare = Database.prototype.prepare;
  vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
    const statement = prepare.call(this, sql);
    for (const run of ['all', 'run'] as const) {
      const own = statement[run].bind(statement) as (...params: unknown[]) => never;
      statement[run] = ((...params: unknown[]) => { sent.push([sql, params.flat()]); return own(...params); }) as never;
    }
    return statement;
  } as never);
  onTestFinished(async () => {
    vi.restoreAllMocks();
    DBModel.removeMiddleware(Seen);
    await closeAllPools();
    rmSync(dir, { recursive: true });
  });
  await Middleware.run(async () => {
    await DBModel.execute('CREATE TABLE conf_posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT, status TEXT, created_at TEXT)');
    DBModel.use(Seen);
    for (const call of [() => Conformance.posts(1n), () => Conformance.postsByIds([10n, 11n])]) {
      sent.length = 0;
      await call();
      const [sql, params] = hooked.at(-1)!;
      expect(params).toHaveLength(1);
      expect(sent).toEqual([[sql, params]]);
      expect(logged).toContainEqual([`SQL: ${sql}`, params]);
    }
  });
  expect(hooked).toHaveLength(2);
});

// @verifies CONF-3, CONF-3-1, MW-1-1, FR-022-03
it.each([
  ['a middleware does not pass COMMIT on', false, '', ['BEGIN', 'INSERT INTO t (v) VALUES (1)', 'ROLLBACK']],
  ['a middleware rewrites the SQL', true, ' /* mine */', ['BEGIN /* mine */', 'INSERT INTO t (v) VALUES (1) /* mine */', 'COMMIT /* mine */']],
])('the logger reports the statements sent to the database: %s', async (_, passesCommit, rewrite, sent) => {
  const logged: string[] = [];
  const logger: Logger = { debug: (message) => { if (message.startsWith('SQL: ')) logged.push(message.slice(5)); }, info() {}, warn() {}, error() {} };
  DBModel.setConfig({ driver: 'sqlite', database: ':memory:' }, { logger });
  const Changes = DBModel.createMiddleware({
    execute(next, sql, params) {
      if (sql === 'COMMIT' && !passesCommit) return Promise.resolve(undefined as never);
      return next(sql + rewrite, params);
    },
  });
  onTestFinished(async () => {
    DBModel.removeMiddleware(Changes);
    await closeAllPools();
  });
  await Middleware.run(async () => {
    await DBModel.execute('CREATE TABLE t (v INT)');
    DBModel.use(Changes);
    logged.length = 0;
    const done = DBModel.transaction(async () => void (await DBModel.execute('INSERT INTO t (v) VALUES (1)')));
    if (passesCommit) await done;
    else await expect(done).rejects.toThrow("did not pass 'COMMIT' on");
    expect(logged).toEqual(sent);
  });
});
