/**
 * Reads of no row to 50,000, lists of 20,000 values, and writes of 20,000 rows: called as written, and with the code generated
 * of `conformance/declarations.ts`. The other languages read the same rows (`test/fixtures/large-volume.sql`).
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, DBModel, generateBehaviors, Middleware, type DBConfig } from '../../src';
import { Conformance } from '../../conformance/declarations';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

const ROOT = resolve(__dirname, '../..');
const CONFIG: Record<'postgres' | 'mysql' | 'sqlite', DBConfig> = { postgres: pgConfig, mysql: mysqlConfig, sqlite: { driver: 'sqlite', database: ':memory:' } };
const LIST = 20_000;

const SCHEMA = readFileSync(resolve(ROOT, 'test/fixtures/large-volume.sql'), 'utf8').split('\n').filter((line) => line !== '' && !line.startsWith('--'));
const DROP = SCHEMA.slice(0, 4);

const run = (statements: string[]): Promise<void> => Middleware.run(async () => { for (const s of statements) await DBModel.execute(s); });
const upTo = (n: number, from = 1): bigint[] => Array.from({ length: n }, (_, i) => BigInt(from + i));

// @verifies CRUD-1, SQL-2, REL-1, CRUD-5, CRUD-6, GEN-2
describe.skipIf(skipIntegrationTests).each(['postgres', 'mysql', 'sqlite'] as const)('a large number of rows and of values (%s)', (dialect) => {
  beforeAll(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    await run(SCHEMA);
  }, 60_000);
  afterAll(async () => {
    await run(DROP);
    await closeAllPools();
  });

  const suite = (): void => {
    it.each([[20_001n, 0], [5n, 1], [2n, 999], [3n, 1_000], [4n, 1_001], [1n, 50_000]] as const)('author %i has %i posts', async (author, n) => {
      const posts = await Middleware.run(() => Conformance.posts(author));
      expect(posts.length).toBe(n);
      expect(new Set(posts.map((p) => p.id)).size).toBe(n);
      expect(posts.every((p) => p.author_id === author)).toBe(true);
    }, 60_000);

    it('a list names 20,000 rows', async () => {
      const posts = await Middleware.run(() => Conformance.postsByIds(upTo(LIST, 40_001)));
      expect(posts.map((p) => p.id)).toEqual(upTo(LIST, 40_001));
    }, 60_000);

    it('20,000 parents have their own children', async () => {
      await Middleware.run(async () => {
        const users = await Conformance.usersWithPosts();
        expect(users.map((u) => u.id)).toEqual(upTo(LIST));
        const posts = await Promise.all(users.map((u) => u.posts));
        expect(posts.slice(0, 4).map((p) => p.length)).toEqual([50_000, 999, 1_000, 1_001]);
        expect(posts.slice(4).map((p) => p.map((x) => x.id))).toEqual(upTo(LIST - 4, 53_001).map((id) => [id]));
      });
    }, 60_000);

    it('20,000 rows are written in one call', async () => {
      const tags = upTo(LIST).map((id) => ({ id, post_id: id, label: `tag ${id}` }));
      await Middleware.run(async () => {
        await DBModel.transaction(() => Conformance.createTags(tags));
        const keys = await DBModel.transaction(() => Conformance.relabelTagsReturning(tags.map(({ id }) => ({ id, label: `new ${id}` }))));
        expect(keys?.values.map(([id]) => id).sort((a, b) => Number(a) - Number(b))).toEqual(upTo(LIST));
        const [{ n, first, last }] = (await DBModel.execute("SELECT COUNT(*) AS n, MIN(CASE WHEN id = 1 THEN label END) AS first, MIN(CASE WHEN id = 20000 THEN label END) AS last FROM conf_tags WHERE label LIKE 'new %'")).rows;
        expect([Number(n), first, last]).toEqual([LIST, 'new 1', 'new 20000']);
        await DBModel.execute('DELETE FROM conf_tags');
      });
    }, 60_000);
  };

  describe('as written', suite);

  describe('the generated code', () => {
    const methods = Conformance as unknown as Record<string, unknown>;
    const own = Object.fromEntries(['posts', 'postsByIds', 'usersWithPosts', 'createTags', 'relabelTagsReturning'].map((name) => [name, methods[name]]));
    const all = { ...methods };
    beforeAll(async () => {
      const out = resolve(ROOT, 'conformance/.generated', `large-volume-${dialect}`, 'conformance.ts');
      mkdirSync(dirname(out), { recursive: true });
      await generateBehaviors({
        source: resolve(ROOT, 'conformance/declarations.ts'), behavior: 'Conformance', dialect, lang: 'typescript', out,
        leafImport: resolve(ROOT, 'src/scp/leaf-transport.js'), runtimeImport: resolve(ROOT, 'src/index.js'),
      });
      await import(out);
      for (const name of Object.keys(own)) expect(methods[name], 'the generated code is in its place').not.toBe(own[name]);
    }, 60_000);
    afterAll(() => { Object.assign(methods, all, own); });
    suite();
  });
});
