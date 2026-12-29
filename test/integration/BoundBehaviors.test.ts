/**
 * The methods of a class, as the application wrote them and with the code generated of them in their place
 * (`bindBehaviors`): the same call gives the same value, leaves the same rows in the database, and runs as many statements.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { describe, expect, it } from 'vitest';
import { DBModel, LimitExceededError, Middleware, sql, WriteOutsideTransactionError, type Column } from '../../src';
import { boundAndDirect, DIALECTS, type Dialect, type Method } from '../helpers/bound';
import { Event, Post, Repo, User } from '../scp/lower-repo';

const TABLES = ['comments', 'posts', 'users', 'events', 'members', 'invites'].map((t) => `repo_${t}`);
const schema = (dialect: Dialect): string[] => {
  const id = { postgres: 'SERIAL PRIMARY KEY', mysql: 'INT AUTO_INCREMENT PRIMARY KEY', sqlite: 'INTEGER PRIMARY KEY AUTOINCREMENT' }[dialect];
  return [
    ...TABLES.map((t) => `DROP TABLE IF EXISTS ${t}`),
    `CREATE TABLE repo_users (id ${id}, name VARCHAR(50), email VARCHAR(50) UNIQUE, status VARCHAR(20), birth_date DATE, updated_at ${dialect === 'mysql' ? 'DATETIME' : 'TIMESTAMP'} NULL)`,
    `CREATE TABLE repo_posts (id ${id}, author_id INT, title VARCHAR(50))`,
    `CREATE TABLE repo_comments (id ${id}, post_id INT, body VARCHAR(50))`,
    'CREATE TABLE repo_events (id INT PRIMARY KEY, kind VARCHAR(20))',
    'CREATE TABLE repo_members (tenant_id INT, user_id INT, role VARCHAR(20), PRIMARY KEY (tenant_id, user_id))',
    'CREATE TABLE repo_invites (group_id INT, email VARCHAR(50), PRIMARY KEY (group_id, email))',
    "INSERT INTO repo_users (name, email, status, birth_date) VALUES ('Ada', 'a@x', 'a', '2000-01-02'), ('Bob', 'b@x', 'b', NULL), ('50%_off', 'c@x', NULL, NULL)",
    "INSERT INTO repo_posts (author_id, title) VALUES (1, 'a1'), (1, 'a2'), (2, 'b1')",
    "INSERT INTO repo_comments (post_id, body) VALUES (1, 'c1'), (1, 'c2'), (3, 'c3')",
    "INSERT INTO repo_events (id, kind) VALUES (1, 'x'), (2, 'x'), (3, 'y')",
    "INSERT INTO repo_members (tenant_id, user_id, role) VALUES (1, 1, 'admin'), (2, 3, 'admin'), (2, 1, 'user')",
  ];
};

/** A call of every method, of every kind of argument it takes. */
const CALLS: Record<string, unknown[][]> = {
  findByEmail: [['a@x'], ['none']],
  search: [['a', 10, 'a'], [null, 2], ['', 10, 'b']],
  byStatus: [['a'], [null]],
  bornToday: [[]],
  matching: [['50%'], ['none']],
  byIds: [[[1n, 3n]], [[]]],
  pageOf: [[[1n, 3n]], [[1n, 3n], 5], [[3n], 5], [[1n, 2n, 3n], 2, 1], [[], 5]],
  pageOfNames: [[['Ada', 'Bob']], [['Ada', 'Bob'], 5]],
  pageBut: [[[2n]], [[2n], 5], [[1n, 2n], 5]],
  counted: [['a'], ['none']],
  withPosts: [[]],
  titles: [[]],
  sqlRange: [['1999-01-01', '2001-01-01']],
  sqlIn: [[['a', 'b']], [[]]],
  sqlNull: [[]],
  sqlInside: [[0n, 'A%', [1n, 2n]]],
  sqlEscape: [['50%']],
  events: [['x']],
  members: [['admin']],
  named: [['Ada'], ['none']],
  usersWithPosts: [[]],
  usersWithComments: [[]],
  usersWithTitled: [[]],
  usersWithCappedPosts: [[]],
  postDetail: [[1n], [99n]],
  create: [['d@x', 'Dee']],
  createWithPost: [['d@x', 'Dee', 'd1']],
  join: [[1n, 2n, 'admin']],
  invite: [[1n, 'x@x']],
  remove: [[1n], [99n]],
  setStatus: [[1n, 'z'], [1n, null]],
  patch: [[1n, 'N', 'n@x'], [1n, 'N'], [1n]],
  upsert: [['a@x', 'N'], ['a@x'], ['new@x', 'N']],
  rename: [[1n, 'N'], [99n, 'N']],
  retitle: [[1n, 'N']],
  nestedUpdate: [[1n, 'N', 'T'], [99n, 'N', 'T']],
  createMany: [[[{ email: 'd@x', name: 'D' }, { email: 'e@x', name: 'E' }]], [[]]],
  createSome: [[[{ email: 'd@x', name: 'D' }, { email: 'e@x' }]], [[]]],
  updateSome: [[[{ id: 1n, name: 'N', status: 's' }, { id: 2n, status: 's' }]], [[]]],
  updateChunks: [[[{ id: 1n, name: 'N' }, { id: 2n, name: 'M' }]], [[]], [Array.from({ length: 1001 }, (_, i) => ({ id: BigInt(1001 - i), name: `C${i}` }))]], // the last: two statements
};

const LOADED: Record<string, readonly string[]> = {
  usersWithPosts: ['posts'], usersWithComments: ['posts', 'comments'], usersWithTitled: ['titled', 'firstTitled'], usersWithCappedPosts: ['cappedPosts'],
};

// @verifies GEN-2-01, GEN-8, GEN-9-01, GEN-10-01, FR-017-01, CRUD-7, REL-5
describe.each(DIALECTS)('%s', (dialect) => {
  const { sqlEscape, ...calls } = CALLS;
  const { methods, own, seed } = boundAndDirect({
    source: 'test/scp/lower-repo.ts', behavior: 'Repo', target: Repo, tables: TABLES, schema, loaded: LOADED,
    calls: dialect === 'sqlite' ? { ...calls, sqlEscape } : calls, // the form SQLite needs
    row: ({ updated_at, ...row }) => ({ ...row, ...(updated_at === undefined ? {} : { updated: updated_at !== null }) }),
  }, dialect);

  it('fails as the method does: a limit, a write outside a transaction, an error of the database', async () => {
    await Middleware.run(async () => {
      await seed();
      const failure = async (call: () => Promise<unknown>): Promise<Error> => call().then(() => { throw new Error('it did not fail'); }, (e: Error) => e);
      await expect(methods.create('d@x', 'D')).rejects.toThrow(WriteOutsideTransactionError);
      expect((await failure(() => methods.create('d@x', 'D'))).message).toBe((await failure(() => own.create('d@x', 'D'))).message);
      for (const rows of [[], [{ email: 'd@x', name: 'D' }]]) { // with no rows no statement would be sent: it is asked before
        const [bound, direct] = [await failure(() => methods.createMany(rows)), await failure(() => own.createMany(rows))];
        expect(bound).toBeInstanceOf(WriteOutsideTransactionError);
        expect(bound.message).toBe(direct.message);
      }
      const taken = async (m: Method): Promise<Error & { code?: unknown }> => failure(() => DBModel.transaction(() => m('a@x', 'D'), { retryOnError: false }));
      const [bound, direct] = [await taken(methods.create), await taken(own.create)];
      expect([bound.constructor.name, bound.code, bound.message]).toEqual([direct.constructor.name, direct.code, direct.message]);

      Event.setLimitConfig({ findHardLimit: 1 });
      try {
        // Another limit than the generated one: the method the application wrote runs.
        const e = await failure(() => methods.events('x'));
        expect(e).toBeInstanceOf(LimitExceededError);
        expect(e).toMatchObject({ limit: 1, modelName: 'EventModel' });
      } finally {
        Event.setLimitConfig({ findHardLimit: 1000 });
      }
      await DBModel.execute(`INSERT INTO repo_posts (author_id, title) VALUES ${Array.from({ length: 501 }, () => "(1, 'x')").join(', ')}`);
      const [over, was] = [await failure(() => methods.usersWithCappedPosts()), await failure(() => own.usersWithCappedPosts().then(async (users) => (users as { cappedPosts: Promise<unknown> }[])[0].cappedPosts))];
      expect(over).toBeInstanceOf(LimitExceededError);
      expect({ ...over }).toEqual({ ...was });
      expect(over.message).toBe(was.message);
    });
  });

  it('a middleware of a method runs the method: it is given the model and its conditions', async () => {
    const Own = DBModel.createMiddleware({
      find: async function (model, next, conditions, options) {
        return next([...conditions, ...(model === (User as unknown) ? [[User.name, 'Bob'] as const] : [])] as never, options);
      },
    });
    await Middleware.run(async () => {
      await seed();
      const off = DBModel.use(Own);
      try {
        expect(((await methods.usersWithPosts()) as { name?: string }[]).map((u) => u.name)).toEqual(['Bob']);
      } finally {
        off();
      }
      expect(await methods.usersWithPosts()).toHaveLength(3);
    });
  });

  describe('the hooks of an operation kind, on the generated methods', () => {
    type Hook = (this: unknown, model: unknown, next: (...a: unknown[]) => Promise<unknown>, ...args: unknown[]) => Promise<unknown>;
    /** A middleware of `hooks`, whose `execute` adds the first word of every statement but those of the transaction to `events`. */
    const using = (events: string[], hooks: Record<string, Hook>) =>
      DBModel.createMiddleware({
        ...(hooks as Record<never, never>),
        execute: async function (next, sql, params) {
          const word = sql.trimStart().split(/\s/)[0].toUpperCase();
          if (word !== 'BEGIN' && word !== 'COMMIT') events.push(`execute:${word}`);
          return next(sql, params);
        },
      });
    /** Run `call` in a request and a transaction over the tables made again, with `mws` registered. */
    const within = async <T>(mws: readonly Parameters<typeof DBModel.use>[0][], call: () => Promise<T>): Promise<T> =>
      Middleware.run(async () => {
        await seed();
        const offs = mws.map((mw) => DBModel.use(mw));
        try {
          return await DBModel.transaction(call);
        } finally {
          offs.forEach((off) => off());
        }
      });

    // @verifies CRUD-4-1
    it('fires the matching op-kind hook (find/create/update/delete/query), before/after observed', async () => {
      const KINDS: readonly [string, string, unknown[], string][] = [
        ['find', 'search', ['a', 10], 'SELECT'],
        ['create', 'create', ['d@x', 'Dee'], 'INSERT'],
        ['update', 'setStatus', [1n, 'z'], 'UPDATE'],
        ['delete', 'remove', [1n], 'DELETE'],
        ['query', 'named', ['Ada'], 'SELECT'],
      ];
      for (const [kind, name, args, word] of KINDS) {
        const events: string[] = [];
        const hook: Hook = async function (_model, next, ...a) {
          events.push(`${kind}:before`);
          const r = await next(...a);
          events.push(`${kind}:after`);
          return r;
        };
        await within([using(events, { [kind]: hook })], () => methods[name](...args));
        expect(events, name).toEqual([`${kind}:before`, `execute:${word}`, `${kind}:after`]);
      }
    });

    // @verifies CRUD-4-1
    it('RED proof: a hook of a DIFFERENT kind does not fire', async () => {
      const events: string[] = [];
      const create: Hook = async function (_model, next, ...a) {
        events.push('create');
        return next(...a);
      };
      const found = await within([using(events, { create })], () => methods.search('a', 10));
      expect((found as { name?: string }[]).map((u) => u.name)).toEqual(['Ada']);
      expect(events).toEqual(['execute:SELECT']);
    });

    // @verifies CRUD-4-1
    it('method hooks compose in first-registered-outermost order + can add conditions', async () => {
      const order: string[] = [];
      let givenToB: unknown[] = [];
      const A: Hook = async function (_model, next, conditions, options) {
        order.push('A');
        return next([...(conditions as unknown[]), [User.status, ['a', 'b']]], options);
      };
      const B: Hook = async function (_model, next, conditions, options) {
        order.push('B');
        givenToB = conditions as unknown[];
        return next([...givenToB, [sql`${User.name} <> ?`, 'Ada']], options);
      };
      const found = await within([using([], { find: A }), using([], { find: B })], () => methods.usersWithPosts());
      expect(order).toEqual(['A', 'B']); // A outer, B inner
      expect(givenToB).toEqual([[User.status, ['a', 'b']]]); // B is given what A added
      expect((found as { name?: string }[]).map((u) => u.name)).toEqual(['Bob']); // both conditions hold
    });

    // @verifies CRUD-4-1
    it('Model.query fires a query method hook AND flows through the execute seam', async () => {
      const events: string[] = [];
      const query: Hook = async function (_model, next, ...a) {
        events.push(`query:${(a[0] as string).split(' ')[0]}`);
        return next(...a);
      };
      const found = await within([using(events, { query })], () => methods.named('Bob'));
      expect((found as { name?: string }[]).map((u) => u.name)).toEqual(['Bob']);
      expect(events).toEqual(['query:SELECT', 'execute:SELECT']);
    });

    // @verifies CRUD-4-1
    it('a query method hook fires around Model.query, and is given the model, the statement and its params', async () => {
      const events: string[] = [];
      const query: Hook = async function (model, next, statement, params) {
        events.push('query:before');
        expect([model, statement, params]).toEqual([User, expect.stringContaining('WHERE name = ?'), ['Ada']]);
        const r = await next(statement, params);
        events.push('query:after');
        return r;
      };
      const found = await within([using(events, { query })], () => methods.named('Ada'));
      expect((found as unknown[]).every((u) => u instanceof User)).toBe(true);
      expect(events).toEqual(['query:before', 'execute:SELECT', 'query:after']);
    });

    // @verifies CRUD-4-1
    it('the TenantMiddleware of the README runs as written', async () => {
      const TenantMiddleware = DBModel.createMiddleware({
        state: { tenantId: 0, queryCount: 0 },
        find: async function (model, next, conditions, options) {
          this.queryCount++;
          const tenantCol = (model as { tenant_id?: Column }).tenant_id;
          if (tenantCol) {
            conditions = [[tenantCol, this.tenantId], ...conditions] as never;
          }
          return next(conditions, options);
        },
      });
      const [members, users, count] = await within([TenantMiddleware], async () => {
        TenantMiddleware.getCurrentContext().tenantId = 2;
        return [await methods.members('admin'), await methods.usersWithPosts(), TenantMiddleware.getCurrentContext().queryCount];
      });
      expect((members as { tenant_id?: bigint; user_id?: bigint }[]).map((m) => [m.tenant_id, m.user_id])).toEqual([[2n, 3n]]);
      expect(users).toHaveLength(3); // no tenant_id: the conditions stay as they are
      expect(count).toBe(2);
    });
  });

  // @verifies CRUD-7
  // @verifies REL-5
  it('with no row to write and no parent, sends no statement', async () => {
    await Middleware.run(async () => {
      await seed();
      let statements = 0;
      const off = DBModel.use(DBModel.createMiddleware({
        execute: async function (next, sql, params) {
          statements++;
          return next(sql, params);
        },
      }));
      const sent = async (call: () => Promise<unknown>): Promise<number> => {
        statements = 0;
        await call();
        return statements;
      };
      try {
        for (const m of [own, methods]) {
          await DBModel.transaction(async () => {
            expect(await sent(() => m.createSome([]))).toBe(0);
            expect(await sent(() => m.updateSome([]))).toBe(0);
            expect(await sent(() => m.updateChunks([]))).toBe(0);
          });
        }
        await DBModel.execute('DELETE FROM repo_users');
        // The rest is what a parent would have.
        for (const m of [own, methods]) expect(await sent(async () => { for (const u of (await m.usersWithComments()) as InstanceType<typeof User>[]) await u.posts; })).toBe(1);
      } finally {
        off();
      }
    });
  });

  it('a relation that was not read with the row is read when it is used, for all the rows at once', async () => {
    await Middleware.run(async () => {
      await seed();
      let statements: string[] = [];
      const off = DBModel.use(DBModel.createMiddleware({
        execute: async function (next, sql, params) {
          statements.push(sql);
          return next(sql, params);
        },
      }));
      try {
        const users = (await methods.usersWithPosts()) as InstanceType<typeof User>[];
        statements = [];
        const posts = (await Promise.all(users.map((u) => u.posts))).flat();
        expect(posts.every((p) => p instanceof Post)).toBe(true);
        expect((await Promise.all(posts.map((p) => p.comments))).flat().map((c) => c.body)).toEqual(['c1', 'c2', 'c3']);
        expect(statements).toHaveLength(1);
      } finally {
        off();
      }
    });
  });
});
