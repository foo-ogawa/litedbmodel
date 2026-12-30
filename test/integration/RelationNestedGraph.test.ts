/**
 * #150 — a relation op's nested children must be TYPED and POPULATED, end-to-end.
 *
 * The regression this pins: the `group` leaf used to declare its output as an EMPTY `{obj:{}}` and the
 * relation terminal was recorded with no result type, so a component's `outputType` came out as
 * `{arr:{obj:{}}}`. Typed-native codegen then generated an EMPTY struct and returned rows whose nested
 * child list carried no fields. ROW COUNTS were always correct — which is exactly why the defect
 * survived every test that only counted rows. This test therefore asserts the CHILD FIELDS.
 *
 * The path is the real one:
 *
 *   `./authored/relation-model.ts` (a model with a `hasMany`, and a method that reads it)
 *     → `lowerBehaviors` → `bc generate --lang typescript-native`
 *     → `bindJsonAsync(leafHandlersAsync(ctx))` → LIVE PostgreSQL
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { PooledAsyncContext } from '../../src/scp/exec-context';
import { pgConnectionPool } from '../../src/scp/makesql/pool-executor';
import { leafHandlersAsync } from '../../src/scp/leaves';
import { generatedModule } from '../helpers/generated-module';

const PG = {
  host: process.env.TEST_DB_HOST || 'localhost',
  port: parseInt(process.env.TEST_DB_PORT || '5433', 10),
  database: process.env.TEST_DB_NAME || 'testdb',
  user: process.env.TEST_DB_USER || 'testuser',
  password: process.env.TEST_DB_PASSWORD || 'testpass',
};

/** What the generated method gives. */
interface PostRow { id: bigint; title: string | null; author_id: bigint | null }
interface UserWithPosts { id: bigint; name: string | null; posts: PostRow[] }

let pool: Pool;
let usersWithPosts: () => Promise<UserWithPosts[]>;

// @verifies REL-1-01, GEN-7
describe('#150 relation nested graph — declared child type, populated children (live Postgres)', () => {
  beforeAll(async () => {
    const { module } = await generatedModule<{ usersWithPosts: () => Promise<UserWithPosts[]> }>({
      source: resolve(__dirname, 'authored/relation-model.ts'), behavior: 'Rel', dialect: 'postgres',
    });

    pool = new Pool(PG);
    await pool.query('DROP TABLE IF EXISTS p150_posts; DROP TABLE IF EXISTS p150_users');
    await pool.query('CREATE TABLE p150_users (id INT PRIMARY KEY, name TEXT)');
    await pool.query('CREATE TABLE p150_posts (id INT PRIMARY KEY, title TEXT, author_id INT)');
    await pool.query("INSERT INTO p150_users VALUES (1,'Ada'),(2,'Bob')");
    await pool.query("INSERT INTO p150_posts VALUES (10,'a1',1),(11,'a2',1),(12,'b1',2)");

    const execAsync = new PooledAsyncContext(pgConnectionPool(pool as never));
    usersWithPosts = module.bindJsonAsync(leafHandlersAsync({ execAsync, dialect: 'postgres' })).usersWithPosts;
  }, 60_000);

  afterAll(async () => {
    if (pool !== undefined) {
      await pool.query('DROP TABLE IF EXISTS p150_posts; DROP TABLE IF EXISTS p150_users');
      await pool.end();
    }
  });

  it('nests the children under each parent with their REAL FIELDS (not an empty struct)', async () => {
    const rows = await usersWithPosts();

    // Row counts — the part that was ALWAYS right, kept so a shape change is still caught.
    expect(rows.map((u) => u.id)).toEqual([1n, 2n]);
    expect(rows.map((u) => u.posts.length)).toEqual([2, 1]);

    // The #150 assertion: every nested child carries its declared fields with real values.
    expect(rows[0].posts).toEqual([
      { id: 10n, title: 'a1', author_id: 1n },
      { id: 11n, title: 'a2', author_id: 1n },
    ]);
    expect(rows[1].posts).toEqual([{ id: 12n, title: 'b1', author_id: 2n }]);

    // Fail loudly on the exact old symptom — a child object with no keys.
    for (const u of rows) for (const p of u.posts) expect(Object.keys(p).sort()).toEqual(['author_id', 'id', 'title']);
  });
});
