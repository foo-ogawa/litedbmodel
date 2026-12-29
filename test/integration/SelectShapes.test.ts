/**
 * The generated methods give the rows `DBModel` gives where the table and the declaration do not have the same columns: a
 * column the table alone has, one the declaration alone has, another order of the columns, expressions of a `select`, a
 * `join` with columns of the same name, and columns added or dropped while the connections stay.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { describe, expect, it } from 'vitest';
import { DBModel, Middleware } from '../../src';
import { boundAndDirect, DIALECTS, type Dialect } from '../helpers/bound';
import { ExpressionRepo, SelectRepo, User } from './authored/select-repo';

/** The columns in another order than the declaration's, with columns it does not have before, between and after them. */
const JSON_TYPE: Readonly<Record<Dialect, string>> = { sqlite: 'TEXT', postgres: 'JSONB', mysql: 'JSON' };
const SCHEMA = (dialect: Dialect): string[] => [
  'DROP TABLE IF EXISTS sx_users',
  'DROP TABLE IF EXISTS sx_posts',
  'DROP TABLE IF EXISTS sx_notes',
  `CREATE TABLE sx_notes (other ${JSON_TYPE[dialect]}, doc ${JSON_TYPE[dialect]}, at ${dialect === 'mysql' ? 'DATETIME' : 'TIMESTAMP'}, id BIGINT PRIMARY KEY)`,
  `INSERT INTO sx_notes (id, at, doc, other) VALUES (1, '2026-01-02 03:04:05', '{"a": 1}', '{"b": [1, "x"]}'), (2, '2026-01-02 03:04:05', NULL, '"text"'), (3, NULL, '{"a": 3}', NULL)`,
  'CREATE TABLE sx_users (note VARCHAR(20), email VARCHAR(20), middle VARCHAR(20), name VARCHAR(20), id BIGINT PRIMARY KEY, tail VARCHAR(20))',
  'CREATE TABLE sx_posts (created_at VARCHAR(20), title VARCHAR(20), user_id BIGINT, note VARCHAR(20), id BIGINT PRIMARY KEY)',
  "INSERT INTO sx_users (id, name, email, note, middle, tail) VALUES (1, 'ann', 'a@x', 'n1', 'm1', 't1'), (2, 'bob', NULL, NULL, NULL, NULL)",
  "INSERT INTO sx_posts (id, user_id, title, created_at, note) VALUES (10, 1, 'p', '2026-01-01', 'x'), (11, 1, 'q', NULL, NULL)",
];

/** `find` as written, kept before the generated code takes its place. */
const FIND = SelectRepo.find.bind(SelectRepo);

// @verifies GEN-14-01, GEN-14-02, GEN-14-04, GEN-2, FR-017-02
describe.each(DIALECTS)('reads where the table and the declaration differ, on %s', (dialect) => {
  boundAndDirect({
    source: 'test/integration/authored/select-repo.ts',
    behavior: 'SelectRepo',
    target: SelectRepo,
    tables: ['sx_users', 'sx_posts'],
    schema: () => SCHEMA(dialect),
    calls: {
      find: [[]],
      readFirst: [[1n], [2n], [3n], [9n]],
      limited: [[]],
      findOne: [[1n], [3n]],
      findById: [[1n]],
      withPosts: [[]],
      withNarrow: [[]],
      keyedSelect: [[]],
      missing: [[]],
      star: [[]],
      alias: [[]],
      queried: [[]],
      view: [[]],
      joined: [[]],
      byIdsWithPosts: [[[1n, 2n]], [[]]],
      byIdJoined: [[1n]],
      joinedIds: [[[]]],
    },
    loaded: { withPosts: ['posts'], byIdsWithPosts: ['posts'], limited: ['first'], withNarrow: ['narrow'], keyedSelect: ['posts'] },
    outside: true,
  }, dialect);
});

// @verifies GEN-14-02, GEN-14-05, FR-017-02
describe.each(DIALECTS)('the expressions of a select, on %s', (dialect) => {
  boundAndDirect({
    source: 'test/integration/authored/select-repo.ts',
    behavior: 'ExpressionRepo',
    target: ExpressionRepo,
    tables: ['sx_users'],
    schema: () => SCHEMA(dialect),
    calls: { upperAsName: [[]], upperAsOther: [[]], upperCaseAlias: [[]], coalesce: [[]], distinct: [[]], tableStar: [[]], counted: [[]] },
    outside: true,
  }, dialect);
});

// @verifies GEN-14-02, GEN-14-04
describe.each(DIALECTS)('columns added and dropped while the connections stay, on %s', (dialect) => {
  const bound = boundAndDirect({
    source: 'test/integration/authored/select-repo.ts',
    behavior: 'SelectRepo',
    target: SelectRepo,
    tables: ['sx_users', 'sx_posts'],
    schema: () => SCHEMA(dialect),
    calls: { find: [[]] },
    outside: true,
  }, dialect);

  it('reads each column by its name', async () => {
    const rows = async (method: () => Promise<unknown>) => JSON.stringify(await method(), (_k, v) => (typeof v === 'bigint' ? `${v}n` : v)); // its text has the order of the columns, too
    await Middleware.run(async () => {
      await bound.seed();
      const changes = [
        dialect === 'mysql' ? 'ALTER TABLE sx_users ADD COLUMN early VARCHAR(20) FIRST' : 'ALTER TABLE sx_users ADD COLUMN early VARCHAR(20)',
        'ALTER TABLE sx_users ADD COLUMN later VARCHAR(20)',
        'ALTER TABLE sx_users DROP COLUMN middle',
      ];
      for (const change of changes) {
        expect(await rows(() => bound.methods.find())).toEqual(await rows(() => FIND()));
        await DBModel.execute(change);
        expect(await rows(() => bound.methods.find()), change).toEqual(await rows(() => FIND()));
      }
    });
  });
});

// @verifies GEN-14-03
describe.each(DIALECTS)('a select without the key of a relation the caller reads, on %s', (dialect) => {
  const bound = boundAndDirect({
    source: 'test/integration/authored/select-repo.ts',
    behavior: 'SelectRepo',
    target: SelectRepo,
    tables: ['sx_users', 'sx_posts'],
    schema: () => SCHEMA(dialect),
    calls: { childKeyUnread: [[]], parentKeyUnread: [[]] },
    outside: true,
  }, dialect);

  it('gives what DBModel gives', async () => {
    const read = async (users: unknown, relation: string) =>
      JSON.stringify(await Promise.all((users as Record<string, unknown>[]).map(async (u) => await u[relation])), (_k, v) => (typeof v === 'bigint' ? `${v}n` : v));
    await Middleware.run(async () => {
      await bound.seed();
      // the child's select leaves out `user_id`
      expect(await read(await bound.methods.childKeyUnread(), 'titles')).toEqual(await read(await User.find([], { order: User.id.asc() }), 'titles'));
      // the parent's select leaves out `id`
      expect(await read(await bound.methods.parentKeyUnread(), 'posts')).toEqual(await read(await User.find([], { select: 'name', order: User.name.asc() }), 'posts'));
    });
  });
});
