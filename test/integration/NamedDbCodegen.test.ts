/**
 * #217 — NAMED-DB ROUTING reaches the CODEGEN path, end to end, against TWO REAL DATABASES.
 *
 *   two models on TWO connections, and methods over them (`test/scp/emit-models.ts`)
 *     → `lowerBehaviors`                         (the model's connection → `opts.db`)
 *     → `bc generate --lang typescript-native`
 *     → `bindJsonAsync(leafHandlersAsync(routedCtx))`
 *     → a ROUTED PooledAsyncContext with TWO named connections registered
 *     → LIVE PostgreSQL
 *
 * ## Why two databases, and why they cannot both hold the table
 *
 * A single-DB run cannot tell a HONORED connection name from a DROPPED one — both statements reach the
 * same server and return the same rows. That is exactly why the defect survived: the conformance and
 * livedb suites are single-DB, and the named-DB tests hand-built their intents and never asked whether
 * a declaration could produce one. So this gate registers TWO connections whose reachable tables are
 * DISJOINT: `default` sees `public`, and `analytics` is a pool whose every connection is made with the
 * search_path `<schema>` (the shipped `ConnectionConfig.searchPath`, sent in the connection startup by `pgPoolFactory`).
 * `scp217_users` exists ONLY in the analytics schema and `scp217_posts` ONLY in public, so a statement
 * that lands on the wrong connection does not return the wrong rows — it cannot see a table at all.
 * A green result is therefore unforgeable, and the RED half is measured below rather than reasoned about.
 *
 * ## The two surfaces a connection name must reach (v1 parity)
 *
 *  - a CROSS-DB RELATION — v1 `LazyRelation.ts:236` batch-loads a relation on the TARGET model's driver
 *    ("Use target model's driver type (important for multi-DB scenarios)"), so `postsWithAuthor` reads
 *    its parent page on `default` and its batched child SELECT on `analytics`;
 *  - a METHOD whose OWN model is on another connection — v1 gives a model that authority through its
 *    `createDBBase` handler — so `usersOnB` (read) and `renameUserOnB` (write) run entirely there.
 *
 * Requires live PG (:5433). Bring up: `npm run docker:livedb:up`.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { lowerBehaviors } from '../../src';
import { buildRoutingConfig, leafHandlersAsync, pgPoolFactory, PooledAsyncContext, transaction, type PoolCloser } from '../../src/scp';
import { executeAsync } from '../../src/scp/exec-context';
import { generatedModule } from '../helpers/generated-module';
import { NAMED_DB } from '../scp/emit-models';

const PG = {
  host: process.env.TEST_DB_HOST || 'localhost',
  port: parseInt(process.env.TEST_DB_PORT || '5433', 10),
  database: process.env.TEST_DB_NAME || 'testdb',
  user: process.env.TEST_DB_USER || 'testuser',
  password: process.env.TEST_DB_PASSWORD || 'testpass',
};

/** The connection params as `ConnectionConfig` fields (what `buildRoutingConfig` takes). */
const PG_CONN = { driver: 'postgres', host: PG.host, port: PG.port, database: PG.database, user: PG.user, password: PG.password } as const;

/** The SCHEMA that IS the `analytics` database for this gate (reached only via its own connection). */
const B_SCHEMA = 'scp217_analytics';

const NAMED = { source: resolve(__dirname, '../scp/emit-models.ts'), behavior: 'NamedDb', dialect: 'postgres' } as const;

interface UserRow { id: bigint; name: string | null }
interface PostWithAuthor { id: bigint; author_id: bigint | null; title: string | null; author: UserRow | null }

/** The generated methods of `NamedDb`. */
interface NamedDb {
  postsWithAuthor(): Promise<PostWithAuthor[]>;
  usersOnB(): Promise<UserRow[]>;
  renameUserOnB(i: { name: string; id: number }): Promise<null>;
}

let ddl: Pool;
let emittedSource: string;

/**
 * Generate and bind, over a ROUTED ctx with BOTH connections registered. `edit` rewrites the LOWERED SOURCE before it is
 * generated, which is how the negative controls below drop or corrupt the ONE thing under test (the connection name) while
 * every other link in the chain — bc, the leaf transport, the routing config, the server — stays production.
 */
async function build(edit?: (source: string) => string): Promise<{ facade: NamedDb; execAsync: PooledAsyncContext; close: PoolCloser }> {
  const { module } = await generatedModule<NamedDb>(NAMED, edit);

  // TWO named connections, each its OWN constructed pool, through the SHIPPED pg pool factory. The
  // `analytics` one carries `searchPath`, so every connection it hands out sees ONLY that schema — the
  // reason a mis-routed statement fails instead of quietly reading the other database's table.
  const built = buildRoutingConfig([
    { config: { ...PG_CONN }, poolFactory: pgPoolFactory(await import('pg')) },
    { name: NAMED_DB, config: { ...PG_CONN, searchPath: B_SCHEMA }, poolFactory: pgPoolFactory(await import('pg')) },
  ]);
  const execAsync = new PooledAsyncContext(built.routing);
  return { facade: module.bindJsonAsync(leafHandlersAsync({ execAsync, dialect: 'postgres' })), execAsync, close: built.close };
}

// @verifies GEN-6-01
describe('#217 named-DB routing — declaration → codegen → two live postgres databases', () => {
  beforeAll(async () => {
    ddl = new Pool(PG);
    await ddl.query(`DROP SCHEMA IF EXISTS ${B_SCHEMA} CASCADE`);
    await ddl.query('DROP TABLE IF EXISTS public.scp217_posts');
    await ddl.query('DROP TABLE IF EXISTS public.scp217_users');
    await ddl.query(`CREATE SCHEMA ${B_SCHEMA}`);
    // DB "A" (default / public): the parent page ONLY.
    await ddl.query('CREATE TABLE public.scp217_posts (id INT PRIMARY KEY, author_id INT, title TEXT)');
    await ddl.query("INSERT INTO public.scp217_posts VALUES (10,1,'a1'),(11,2,'b1')");
    // DB "B" (analytics): the relation TARGET, which is the table of the other methods too, ONLY. There is
    // deliberately NO scp217_users in public, so routing to A cannot silently succeed.
    await ddl.query(`CREATE TABLE ${B_SCHEMA}.scp217_users (id INT PRIMARY KEY, name TEXT)`);
    await ddl.query(`INSERT INTO ${B_SCHEMA}.scp217_users VALUES (1,'Ada'),(2,'Bob')`);
    emittedSource = (await lowerBehaviors(NAMED)).source;
  }, 120_000);

  afterAll(async () => {
    if (ddl !== undefined) {
      await ddl.query(`DROP SCHEMA IF EXISTS ${B_SCHEMA} CASCADE`);
      await ddl.query('DROP TABLE IF EXISTS public.scp217_posts');
      await ddl.end();
    }
  });

  // @verifies FR-037-01
  it('the two databases are genuinely disjoint — neither table is reachable from the other connection', async () => {
    // The premise every assertion below rests on, asserted rather than assumed: if `public` also held
    // scp217_users, a dropped connection name would still return rows and this whole gate would be
    // vacuous (which is how the single-DB suites stayed green with the name never lowered at all).
    await expect(ddl.query('SELECT 1 FROM public.scp217_users')).rejects.toThrow(/does not exist/);
    await expect(ddl.query(`SELECT 1 FROM ${B_SCHEMA}.scp217_posts`)).rejects.toThrow(/does not exist/);
  });

  // @verifies FR-037-02
  it('a CROSS-DB relation resolves: the parent page from A, the batched child SELECT from B', async () => {
    const { facade, close } = await build();
    try {
      // Unforgeable: the authors can only have come from the analytics connection — `scp217_users` does
      // not exist on the default one, and the parent rows can only have come from the default —
      // `scp217_posts` does not exist on analytics.
      expect(await facade.postsWithAuthor()).toEqual([
        { id: 10n, author_id: 1n, title: 'a1', author: { id: 1n, name: 'Ada' } },
        { id: 11n, author_id: 2n, title: 'b1', author: { id: 2n, name: 'Bob' } },
      ]);
    } finally {
      await close();
    }
  }, 120_000);

  // @verifies FR-037-01
  it('a method of a model on the other connection runs its READ and its WRITE there', async () => {
    const { facade, execAsync, close } = await build();
    try {
      expect(await facade.usersOnB()).toEqual([{ id: 1n, name: 'Ada' }, { id: 2n, name: 'Bob' }]);
      // The WRITE lands in B too — proven by reading it back through B and by B's own table being the
      // only place the row exists.
      await transaction(execAsync, () => facade.renameUserOnB({ name: 'Ada2', id: 1 }), {}, 'postgres', undefined, NAMED_DB);
      const back = await ddl.query(`SELECT name FROM ${B_SCHEMA}.scp217_users WHERE id = 1`);
      expect(back.rows[0].name).toBe('Ada2');
      await ddl.query(`UPDATE ${B_SCHEMA}.scp217_users SET name = 'Ada' WHERE id = 1`);
    } finally {
      await close();
    }
  }, 120_000);

  it('NEGATIVE CONTROL — dropping the lowered name runs the statements against the PARENT\'s database', async () => {
    // The faithful mutation of the ONE thing #217 adds: the `db` field goes back to `null`
    // (as before #217, when there was no `db` at all). Everything else — bc, the leaf, the two
    // registered connections, the server — is untouched. Both surfaces must go RED, and they must go red
    // by hitting the DEFAULT connection, where the analytics table does not exist.
    const dropName = (s: string) => s.replaceAll(`db: "${NAMED_DB}"`, 'db: null');
    expect(dropName(emittedSource)).not.toContain(NAMED_DB); // the mutation really removed it
    const { facade, close } = await build(dropName);
    try {
      await expect(facade.postsWithAuthor()).rejects.toThrow(/scp217_users.*does not exist|does not exist.*scp217_users/s);
      await expect(facade.usersOnB()).rejects.toThrow(/scp217_users.*does not exist|does not exist.*scp217_users/s);
    } finally {
      await close();
    }
  }, 120_000);

  it('NEGATIVE CONTROL — an UNREGISTERED name is LOUD, never a silent fall back to the default', async () => {
    const ghost = (s: string) => s.replaceAll(`db: "${NAMED_DB}"`, 'db: "ghost"');
    const { facade, close } = await build(ghost);
    try {
      await expect(facade.usersOnB()).rejects.toThrow(/no connection registered under name 'ghost'/);
    } finally {
      await close();
    }
  }, 120_000);

  it('a ctx that registered only the default REJECTS the name at the seam (no silent fall back)', async () => {
    // The registry half of fail-closed, on the SEAM rather than through a generated module: a routed ctx
    // that never registered `analytics` must refuse the statement. Falling back to the default connection
    // is the same wrong-database execution the dropped name causes.
    const built = buildRoutingConfig([{ config: { ...PG_CONN }, poolFactory: pgPoolFactory(await import('pg')) }]);
    const routedWithoutB = new PooledAsyncContext(built.routing);
    try {
      // `connectionFor` throws SYNCHRONOUSLY inside the seam, so the async wrapper surfaces it uniformly
      // as a rejection (the same shape `ConnectionRouting.test.ts` asserts the unknown-name throw with).
      await expect((async () => executeAsync(routedWithoutB, 'SELECT 1', [], { write: false, db: NAMED_DB }))()).rejects.toThrow(
        /no connection registered under name 'analytics'/,
      );
    } finally {
      await built.close();
    }
  }, 60_000);
});
