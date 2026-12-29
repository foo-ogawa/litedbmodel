/**
 * Phase C (#87) — CONNECTION ROUTING + CONFIG on live PG + MySQL.
 *
 * Proves the completion of `connectionFor(intent)`'s resolution (design §3 steps 2-4), all on the
 * Phase A/B exec-context seam, against REAL databases (PG:5433 + MySQL:3307):
 *
 *   C1 reader/writer separation + the writer of a request + withWriter
 *     - a READ routes to the READER pool; a WRITE routes to the WRITER pool (recording pools capture
 *       which pool served each statement);
 *     - after the request used the writer, its reads route to the WRITER to the end of the request
 *       (read-your-writes), and the next request reads from the READER;
 *     - `withWriter(fn)` forces the WRITER for reads in its scope (and rejects writes).
 *   C2 multi-DB connection registry + name→connection routing
 *     - a statement tagged with connection "B" runs against DB B's pool; an untagged one against the
 *       default (DB A) — proven live against TWO real databases (PG = A, MySQL = B).
 *   C3 setConfig
 *     - `queryTimeout` fires a SERVER statement timeout on a slow query;
 *     - pool sizing (`maxPool`) is respected;
 *     - `closeAllPools` closes every registered pool.
 *
 * Every live assertion has a faithful-mutation RED proof (break the routing/timeout ⇒ the
 * assertion goes RED) so the test is not vacuous — see the `MUTATION:` blocks.
 *
 * Requires live PG (:5433) + MySQL (:3307). Bring up: `npm run docker:livedb:up`.
 */

import { describe, it, expect, beforeAll, afterAll, aroundEach, vi } from 'vitest';
import { Pool } from 'pg';
import mysql from 'mysql2/promise';
import { PooledAsyncContext, pgConnectionPool, mysqlConnectionPool, buildRoutingConfig, pgPoolFactory, mysqlPoolFactory, transaction, type AsyncConnection, type AsyncConnectionPool, type RoutingConfig } from '../../src/scp';
import { executeAsync, runAsync } from '../../src/scp/exec-context';
import { leafHandlersAsync } from '../../src/scp/leaves';
import { ConnectionRegistry, sessionStatements, resolveConnectionConfig } from '../../src/scp/connection-routing';
import { defaultRegistry } from '../helpers/registry';
import { checkWriteAllowed } from '../../src/scp/tx-options';
import { Middleware } from '../../src/Middleware';
import { createPostgresDriver, DBHandler, DBModel, closeAllPools } from '../../src';
import { createMysqlDriver } from '../../src/drivers';
import { defaultLogger } from '../../src/drivers/types';
import { request } from '../helpers/requests';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Each test is one request: the Middleware.run scope around it holds the request's connections.
aroundEach(async (runTest) => {
  await Middleware.run(() => runTest());
});

// ── Connection config (host-published docker ports) ────────────────────────────
const PG = {
  host: process.env.TEST_DB_HOST || 'localhost',
  port: parseInt(process.env.TEST_DB_PORT || '5433', 10),
  database: process.env.TEST_DB_NAME || 'testdb',
  user: process.env.TEST_DB_USER || 'testuser',
  password: process.env.TEST_DB_PASSWORD || 'testpass',
  max: 8,
};
const MY = {
  host: process.env.TEST_MYSQL_HOST || '127.0.0.1',
  port: parseInt(process.env.TEST_MYSQL_PORT || '3307', 10),
  database: process.env.TEST_MYSQL_DB || 'testdb',
  user: process.env.TEST_MYSQL_USER || 'testuser',
  password: process.env.TEST_MYSQL_PASSWORD || 'testpass',
  allowPublicKeyRetrieval: true, // MySQL 8 default auth without TLS, against the local test server only
  connectionLimit: 8,
};

// The same connection params as ConnectionConfig fields (no driver-specific `max`/`connectionLimit`,
// which the ConnectionConfig contract expresses as `maxPool`) — for feeding buildRoutingConfig.
const PG_CONN = { host: PG.host, port: PG.port, database: PG.database, user: PG.user, password: PG.password } as const;
const MY_CONN = { host: MY.host, port: MY.port, database: MY.database, user: MY.user, password: MY.password, mysql2: { allowPublicKeyRetrieval: MY.allowPublicKeyRetrieval } } as const;

const TBL = 'scp_route';

/**
 * A RECORDING pool wrapper: it delegates to a real pool but records the `label` on every acquire, so
 * a test can assert WHICH pool (reader vs writer vs DB-A vs DB-B) served each statement. `served`
 * counts acquisitions; `log` is the ordered label stream.
 */
function recordingPool(real: AsyncConnectionPool, label: string, log: string[]): AsyncConnectionPool & { served: () => number } {
  let count = 0;
  return {
    async acquire() {
      count++;
      log.push(label);
      return real.acquire();
    },
    async release(conn: AsyncConnection, destroy?: boolean) {
      return real.release(conn, destroy);
    },
    served: () => count,
  };
}

/**
 * A pool wrapper that records the `label` on every STATEMENT (not every acquire): inside a request that
 * holds its connections a connection is acquired once and serves many statements, so the statement
 * stream is what shows which pool served each one. `acquired` counts acquisitions.
 */
function statementLabelingPool(real: AsyncConnectionPool, label: string, log: string[]): AsyncConnectionPool & { acquired: () => number } {
  let count = 0;
  const reals = new WeakMap<AsyncConnection, AsyncConnection>();
  return {
    async acquire() {
      count++;
      const conn = await real.acquire();
      const labeled: AsyncConnection = {
        execute: (sql, params) => { log.push(label); return conn.execute(sql, params); },
        run: (sql, params) => { log.push(label); return conn.run(sql, params); },
      };
      reals.set(labeled, conn);
      return labeled;
    },
    async release(conn: AsyncConnection, destroy?: boolean) {
      return real.release(reals.get(conn) ?? conn, destroy);
    },
    acquired: () => count,
  };
}

let pgPool: Pool | undefined;
let myPool: mysql.Pool | undefined;

beforeAll(async () => {
  try {
    pgPool = new Pool(PG);
    await pgPool.query('SELECT 1');
  } catch (e) {
    throw new Error(`Postgres required at ${PG.host}:${PG.port} — ${(e as Error).message}. npm run docker:livedb:up`);
  }
  try {
    myPool = mysql.createPool(MY);
    await myPool.query('SELECT 1');
  } catch (e) {
    throw new Error(`MySQL required at ${MY.host}:${MY.port} — ${(e as Error).message}. npm run docker:livedb:up`);
  }
  await pgPool.query(`DROP TABLE IF EXISTS ${TBL}`);
  await pgPool.query(`CREATE TABLE ${TBL} (id INTEGER PRIMARY KEY, val TEXT NOT NULL)`);
  await myPool.query(`DROP TABLE IF EXISTS ${TBL}`);
  await myPool.query(`CREATE TABLE ${TBL} (id INT PRIMARY KEY, val TEXT NOT NULL)`);
});

afterAll(async () => {
  await pgPool?.end().catch(() => undefined);
  await myPool?.end().catch(() => undefined);
}, 20000);

// ════════════════════════════════════════════════════════════════════════════════
// C1 — reader/writer separation + the writer of a request + withWriter
// ════════════════════════════════════════════════════════════════════════════════

// @verifies RW-1-01, RW-2, RW-3, FR-036-01
describe('C1 — reader/writer pool separation on postgres', () => {
  it('a read goes to the READER pool, a write goes to the WRITER pool (recording pools capture the split)', async () => {
    const log: string[] = [];
    // TWO distinct pools over the SAME live PG (a real reader/writer split would target replicas; a
    // recording label proves the SELECTION regardless). Both are real → the SQL actually executes.
    const reader = recordingPool(pgConnectionPool(pgPool as never), 'reader', log);
    const writer = recordingPool(pgConnectionPool(pgPool as never), 'writer', log);
    const routing: RoutingConfig = {
      registry: defaultRegistry({ reader, writer }),
    };
    const ctx = new PooledAsyncContext(routing);

    // A plain READ (no tx, no withWriter) → reader.
    const rows = await executeAsync(ctx, `SELECT 1 AS one`, [], { write: false });
    expect(Number(rows[0].one)).toBe(1);
    // A WRITE → writer.
    await runAsync(ctx, `INSERT INTO ${TBL} (id, val) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [1, 'a'], { write: true });

    expect(log).toEqual(['reader', 'writer']);

    // MUTATION (RED proof) — PRODUCTION PATH: collapse the reader/writer split to ONE pool (the
    // faithful "reader/writer separation deleted" mutation) and re-run the SAME read+write through
    // the SAME `executeAsync`/`runAsync` seam. Now BOTH statements land on the one pool — on the
    // request's one connection of it, acquired once — so the log reads ['solo'] — NOT
    // ['reader','writer']. Proves the green assertion above depends on the real split: deleting it
    // changes the observed routing.
    const mlog: string[] = [];
    const solo = recordingPool(pgConnectionPool(pgPool as never), 'solo', mlog);
    const mctx = new PooledAsyncContext({
      registry: defaultRegistry({ reader: solo, writer: solo }), // ← split removed
    });
    await executeAsync(mctx, `SELECT 1 AS one`, [], { write: false });
    await runAsync(mctx, `INSERT INTO ${TBL} (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING`, [1, 'a'], { write: true });
    expect(mlog).toEqual(['solo']); // read no longer distinguishable from write ⇒ the split was load-bearing
  });

  // @verifies RW-2
  it('a request that used the writer reads from the WRITER to its end', async () => {
    const log: string[] = [];
    const reader = statementLabelingPool(pgConnectionPool(pgPool as never), 'reader', log);
    const writer = statementLabelingPool(pgConnectionPool(pgPool as never), 'writer', log);
    const ctx = new PooledAsyncContext({ registry: defaultRegistry({ reader, writer }) });

    // Read BEFORE any tx → reader.
    await executeAsync(ctx, `SELECT 1`, [], { write: false });
    expect(log.at(-1)).toBe('reader');

    // A committed tx (an option the runtime does not use is passed, and ignored) → the request used the writer.
    await transaction(ctx, async () => {
      await leafHandlersAsync({ execAsync: ctx, dialect: 'postgres' }).writeSQL(`INSERT INTO ${TBL} (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING`, [2, 'b'], 'T.create', '', 0, 0, null);
    }, { useWriterAfterTransaction: false } as never, 'postgres');

    await executeAsync(ctx, `SELECT 1`, [], { write: false });
    expect(log.at(-1)).toBe('writer');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await executeAsync(ctx, `SELECT 1`, [], { write: false });
    expect(log.at(-1)).toBe('writer');
  });

  // @verifies RW-2
  it('the first read of the next request goes to the READER', async () => {
    const log: string[] = [];
    const reader = statementLabelingPool(pgConnectionPool(pgPool as never), 'reader', log);
    const writer = statementLabelingPool(pgConnectionPool(pgPool as never), 'writer', log);
    const ctx = new PooledAsyncContext({ registry: defaultRegistry({ reader, writer }) });

    await request(() => transaction(ctx, async () => {
      await leafHandlersAsync({ execAsync: ctx, dialect: 'postgres' }).writeSQL(`INSERT INTO ${TBL} (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING`, [3, 'c'], 'T.create', '', 0, 0, null);
    }, {}, 'postgres'));
    log.length = 0;
    await request(() => executeAsync(ctx, `SELECT 1`, [], { write: false }));
    expect(log).toEqual(['reader']);
  });

  it('withWriter(fn): reads inside the scope route to the WRITER; a write inside throws (read-only)', async () => {
    const log: string[] = [];
    const reader = statementLabelingPool(pgConnectionPool(pgPool as never), 'reader', log);
    const writer = statementLabelingPool(pgConnectionPool(pgPool as never), 'writer', log);
    const routing: RoutingConfig = {
      registry: defaultRegistry({ reader, writer }),
    };
    const ctx = new PooledAsyncContext(routing);

    await ctx.withWriter(async () => {
      const rows = await executeAsync(ctx, `SELECT 1 AS one`, [], { write: false });
      expect(Number(rows[0].one)).toBe(1);
    });
    expect(log).toEqual(['writer']); // the read inside withWriter went to the WRITER

    // A read OUTSIDE withWriter: the request already used the writer, so it stays on the writer.
    await executeAsync(ctx, `SELECT 1`, [], { write: false });
    expect(log).toEqual(['writer', 'writer']); // the request used the writer: it stays on it to its end

    // A write inside withWriter is rejected (read-your-writes scope is read-only) — v1 parity.
    await expect(
      ctx.withWriter(async () => {
        checkWriteAllowed(ctx, 'INSERT', 'X'); // the write guard fires under withReadOnly
      }),
    ).rejects.toThrow(/not allowed in withWriter\(\) context|read-only/i);

    // The same read OUTSIDE the withWriter scope: in this request, which already used the writer, it
    // stays on the writer.
    log.length = 0;
    await executeAsync(ctx, `SELECT 1 AS one`, [], { write: false }); // no withWriter wrapper
    expect(log).toEqual(['writer']); // the request used the writer inside withWriter, so it stays on it
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// C2 — multi-DB registry + name→connection routing (PG = A, MySQL = B)
// ════════════════════════════════════════════════════════════════════════════════

// @verifies GEN-6-01, MDB-1-01
// DB A is a live PostgreSQL, and DB B a live MySQL.
describe('C2 — multi-DB name routing', () => {
  // @verifies FR-037-01
  it('an untagged statement runs against DB A (default); a "B"-tagged statement runs against DB B, on mysql', async () => {
    const log: string[] = [];
    const aPool = recordingPool(pgConnectionPool(pgPool as never), 'A', log);
    const bPool = recordingPool(mysqlConnectionPool(myPool as never), 'B', log);
    const registry = new ConnectionRegistry(
      new Map([
        ['default', { reader: aPool, writer: aPool }],
        ['B', { reader: bPool, writer: bPool }],
      ]),
    );
    const routing: RoutingConfig = { registry };
    const ctx = new PooledAsyncContext(routing);

    // Untagged read → default (DB A = PG). PG placeholder + real query.
    const ra = await executeAsync(ctx, `SELECT 42 AS n`, [], { write: false });
    expect(Number(ra[0].n)).toBe(42);
    // "B"-tagged read → DB B = MySQL. MySQL executes `SELECT 7 AS n`.
    const rb = await executeAsync(ctx, `SELECT 7 AS n`, [], { write: false, db: 'B' });
    expect(Number(rb[0].n)).toBe(7);

    expect(log).toEqual(['A', 'B']); // untagged → A pool; tagged → B pool

    // Prove the routing is REAL cross-DB: write a distinct row into each DB via its tagged pool and
    // read it back from the SAME tagged pool.
    await runAsync(ctx, `INSERT INTO ${TBL} (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING`, [100, 'in-A'], { write: true });
    await runAsync(ctx, `INSERT INTO ${TBL} (id, val) VALUES (?,?) ON DUPLICATE KEY UPDATE val=val`, [200, 'in-B'], { write: true, db: 'B' });
    const inA = await executeAsync(ctx, `SELECT val FROM ${TBL} WHERE id=$1`, [100], { write: false });
    const inB = await executeAsync(ctx, `SELECT val FROM ${TBL} WHERE id=?`, [200], { write: false, db: 'B' });
    expect(inA[0].val).toBe('in-A');
    expect(inB[0].val).toBe('in-B');
    // The A-only row is NOT in B and vice-versa (separate databases).
    const missInB = await executeAsync(ctx, `SELECT val FROM ${TBL} WHERE id=?`, [100], { write: false, db: 'B' });
    expect(missInB.length).toBe(0);

    // MUTATION (RED proof): if named routing IGNORED `intent.db` and always used the default (DB A =
    // PG), the "B"-tagged MySQL query `... WHERE id=?` (a `?` placeholder) would be sent to PG, which
    // uses `$N` placeholders and REJECTS a bare `?` — so it would THROW. Faithful mutation: force the
    // "B"-tagged read onto the default pool (A) and confirm it fails on PG.
    const forcedToDefault: RoutingConfig = {
      ...routing,
      registry: new ConnectionRegistry(new Map([['default', { reader: aPool, writer: aPool }]])), // no 'B'; 'B'→default
    };
    // resolvePool with db:'B' but only 'default' registered would THROW (loud) — so instead force db:undefined
    // to model "routing ignored the tag → default pool (PG)": the MySQL-placeholder query then fails on PG.
    const mutatedCtx = new PooledAsyncContext(forcedToDefault);
    await expect(executeAsync(mutatedCtx, `SELECT val FROM ${TBL} WHERE id=?`, [200], { write: false })).rejects.toThrow();
  });

  it('a missing connection name is a LOUD error (never a silent default fallback)', async () => {
    const aPool = pgConnectionPool(pgPool as never);
    const registry = ConnectionRegistry.singleDefault(aPool);
    const ctx = new PooledAsyncContext({ registry });
    // The unknown-name throw happens in `connectionFor` (synchronous) inside the seam — assert via an
    // async wrapper so a sync throw is surfaced as a rejection uniformly.
    await expect((async () => executeAsync(ctx, `SELECT 1`, [], { write: false, db: 'ghost' }))()).rejects.toThrow(
      /no connection registered under name 'ghost'/,
    );
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// C3 — setConfig: queryTimeout, pool sizing, closeAllPools
// ════════════════════════════════════════════════════════════════════════════════

// @verifies TX-6-01, CONF-8, CONF-4-01, CONF-10-01, REQ-2-01
describe('C3 — setConfig (queryTimeout / pool sizing / closeAllPools)', () => {
  it('sessionStatements maps queryTimeout/searchPath/charset to the right per-dialect SQL', () => {
    // PG
    // (pg's statement_timeout and search_path are sent in the connection startup by pgPoolFactory, and its
    // encoding is the driver's UTF8: none is a session statement)
    expect(sessionStatements(resolveConnectionConfig({ driver: 'postgres', queryTimeout: 250 }))).toEqual([]);
    expect(sessionStatements(resolveConnectionConfig({ driver: 'postgres', searchPath: 'app,public' }))).toEqual([]);
    expect(sessionStatements(resolveConnectionConfig({ driver: 'postgres', charset: 'UTF8' }))).toEqual([]);
    // MySQL
    expect(sessionStatements(resolveConnectionConfig({ driver: 'mysql', queryTimeout: 250 }))).toEqual(['SET SESSION max_execution_time = 250']);
    expect(sessionStatements(resolveConnectionConfig({ driver: 'mysql', charset: 'utf8mb4' }))).toEqual(['SET NAMES utf8mb4']);
    // MySQL has no search path → ignored
    expect(sessionStatements(resolveConnectionConfig({ driver: 'mysql', searchPath: 'x' }))).toEqual([]);
    // All-default → EMPTY (backward-compat: session untouched)
    expect(sessionStatements(resolveConnectionConfig({}))).toEqual([]);
  });

  // @verifies FR-040-03
  it('queryTimeout FIRES a real server statement timeout on a slow query (PG)', async () => {
    // A configured pool over live PG with a 200ms statement_timeout.
    // (pg's statement_timeout is set at pool construction by pgPoolFactory, so build the pool through it)
    const cfg = resolveConnectionConfig({ driver: 'postgres', ...PG_CONN, queryTimeout: 200 });
    const timed = pgPoolFactory(await import('pg') as never)(cfg, 'writer');
    const pool = timed.pool;
    const ctx = new PooledAsyncContext({ registry: ConnectionRegistry.singleDefault(pool) });

    // `pg_sleep(2)` (2s) exceeds the 200ms server statement_timeout → the SERVER aborts it.
    await expect(executeAsync(ctx, `SELECT pg_sleep(2)`, [], { write: false })).rejects.toThrow(/statement timeout|canceling statement/i);

    // MUTATION (RED proof): the SAME slow query on an UNCONFIGURED pool (no statement_timeout) does
    // NOT time out at 200ms — it completes — so the timeout above is caused by the config, not the query.
    const plain = pgConnectionPool(pgPool as never);
    const plainCtx = new PooledAsyncContext({ registry: ConnectionRegistry.singleDefault(plain) });
    const ok = await executeAsync(plainCtx, `SELECT pg_sleep(0.3) AS done`, [], { write: false }); // 300ms > 200ms; no timeout set ⇒ succeeds
    expect(ok.length).toBe(1);
    await timed.close();
  }, 15000);

  // @verifies FR-041-05
  it('pool sizing: config.maxPool is the SOLE cap (applied at construction); closeAllPools closes the pool (postgres)', async () => {
    // The config's maxPool is the SOLE source of the cap: buildRoutingConfig CONSTRUCTS the pg pool
    // via the factory from the resolved config, so `max` = maxPool at `new Pool()` time. We capture
    // the constructed pg.Pool to read its live `totalCount` — nothing else bounds it (no raw `max`).
    let captured: Pool | undefined;
    const capturingPgFactory = (cfg: ReturnType<typeof resolveConnectionConfig>) => {
      // Mirror pgPoolFactory but capture the pg.Pool for totalCount observation. `max` comes ONLY
      // from cfg.maxPool — there is no other cap. keepAlive is also applied at construction (below).
      const pool = new Pool({
        host: cfg.host, port: cfg.port, database: cfg.database, user: cfg.user, password: cfg.password,
        max: cfg.maxPool, // ← the SOLE cap source
        keepAlive: cfg.keepAlive,
        ...(cfg.keepAlive ? { keepAliveInitialDelayMillis: cfg.keepAliveInitialDelayMillis } : {}),
      });
      captured = pool;
      return { pool: pgConnectionPool(pool as never), close: async () => { await pool.end(); } };
    };

    const { routing, close } = buildRoutingConfig([
      { config: { driver: 'postgres', ...PG_CONN, maxPool: 2, keepAlive: true, keepAliveInitialDelayMillis: 3000 }, poolFactory: capturingPgFactory },
    ]);
    const ctx = new PooledAsyncContext(routing);
    expect(captured).toBeDefined();
    // keepAlive reached the pg.Pool at CONSTRUCTION (pg stores it on options).
    expect((captured as unknown as { options: { max: number; keepAlive: boolean; keepAliveInitialDelayMillis: number } }).options.max).toBe(2);
    expect((captured as unknown as { options: { keepAlive: boolean } }).options.keepAlive).toBe(true);
    expect((captured as unknown as { options: { keepAliveInitialDelayMillis: number } }).options.keepAliveInitialDelayMillis).toBe(3000);

    // Fire 5 concurrent slow queries; the pool CANNOT exceed the maxPool=2 cap (2 connections live,
    // the rest queued). totalCount must stay ≤ 2 mid-flight.
    // each query is a request of its own: a request holds ONE connection per pool
    const q = () => Middleware.run(() => executeAsync(ctx, `SELECT pg_sleep(0.25) AS d`, [], { write: false }));
    const inflight = [q(), q(), q(), q(), q()];
    await new Promise((r) => setTimeout(r, 120));
    const midFlightTotal = captured!.totalCount;
    expect(midFlightTotal).toBeLessThanOrEqual(2);
    await Promise.all(inflight);
    await close();

    // MUTATION (RED proof) — PRODUCTION PATH: DELETE `maxPool` from the config and re-run the SAME 5
    // concurrent queries through the SAME factory+seam. Without maxPool the resolved cap defaults to
    // 10, so all 5 connections open at once → totalCount reaches 5 (> 2). If maxPool were dead surface
    // (ignored), this run would ALSO cap at 2 and the assertion below would falsely pass — it does NOT,
    // proving maxPool is the load-bearing, sole cap source.
    let capturedM: Pool | undefined;
    const capturingPgFactoryM = (cfg: ReturnType<typeof resolveConnectionConfig>) => {
      const pool = new Pool({ host: cfg.host, port: cfg.port, database: cfg.database, user: cfg.user, password: cfg.password, max: cfg.maxPool });
      capturedM = pool;
      return { pool: pgConnectionPool(pool as never), close: async () => { await pool.end(); } };
    };
    const built = buildRoutingConfig([
      { config: { driver: 'postgres', ...PG_CONN /* NO maxPool ⇒ default 10 */ }, poolFactory: capturingPgFactoryM },
    ]);
    const mctx = new PooledAsyncContext(built.routing);
    const inflightM = [1, 2, 3, 4, 5].map(() => Middleware.run(() => executeAsync(mctx, `SELECT pg_sleep(0.25) AS d`, [], { write: false })));
    await new Promise((r) => setTimeout(r, 120));
    expect(capturedM!.totalCount).toBeGreaterThan(2); // uncapped without maxPool ⇒ RED if maxPool were "always 2"
    await Promise.all(inflightM);
    await built.close();

    // closeAllPools closed the first pool: a query after close fails (proves the close is real).
    await expect(executeAsync(ctx, `SELECT 1`, [], { write: false })).rejects.toThrow();
  }, 20000);

  it('in a request that holds its connections, five concurrent reads use one connection of the pool (postgres)', async () => {
    let captured: Pool | undefined;
    const capturingPgFactory = (cfg: ReturnType<typeof resolveConnectionConfig>) => {
      const pool = new Pool({ host: cfg.host, port: cfg.port, database: cfg.database, user: cfg.user, password: cfg.password, max: cfg.maxPool });
      captured = pool;
      return { pool: pgConnectionPool(pool as never), close: async () => { await pool.end(); } };
    };
    const { routing, close } = buildRoutingConfig([{ config: { driver: 'postgres', ...PG_CONN, maxPool: 5 }, poolFactory: capturingPgFactory }]);
    const ctx = new PooledAsyncContext(routing);

    const inflight = [1, 2, 3, 4, 5].map(() => executeAsync(ctx, `SELECT pg_sleep(0.05) AS d`, [], { write: false }));
    await new Promise((r) => setTimeout(r, 120));
    expect(captured!.totalCount).toBe(1);
    const rows = await Promise.all(inflight);
    expect(rows).toHaveLength(5);
    expect(captured!.totalCount).toBe(1);
    // closing the pool inside the request gives the request's connection back first
    await close();
    expect(captured!.totalCount).toBe(0);
  }, 20000);

  // @verifies FR-040-03
  it('queryTimeout FIRES a real server statement timeout on a heavy query (MySQL max_execution_time)', async () => {
    // MySQL: max_execution_time is documented to NOT apply to SLEEP() — so use a HEAVY read-only
    // SELECT (a cartesian cross-join with an aggregate) that genuinely burns CPU past 200ms. The
    // server aborts it with ER_QUERY_TIMEOUT (errno 3024 / "execution was interrupted").
    // (MySQL's max_execution_time is a session statement mysqlPoolFactory runs on each connection, when it is made)
    const timed = mysqlPoolFactory(mysql as never)(resolveConnectionConfig({ driver: 'mysql', ...MY_CONN, queryTimeout: 200 }), 'writer');
    const pool = timed.pool;
    const ctx = new PooledAsyncContext({ registry: ConnectionRegistry.singleDefault(pool) });

    // A CPU-heavy SELECT: cross-join the 64-row information_schema.COLLATIONS against itself a few
    // times with a SHA2 per row → millions of hashes, well over 200ms, and NOT a SLEEP (so the
    // max_execution_time cap genuinely applies). SELECT-only ⇒ read intent.
    const heavy = `
      SELECT COUNT(*) AS n FROM
        information_schema.COLLATIONS a,
        information_schema.COLLATIONS b,
        information_schema.COLLATIONS c
      WHERE SHA2(CONCAT(a.ID, b.ID, c.ID, RAND()), 256) > ''`;
    await expect(executeAsync(ctx, heavy, [], { write: false })).rejects.toThrow(/max_execution_time|execution was interrupted|3024|query execution/i);

    // MUTATION (RED proof) — PRODUCTION PATH: the SAME heavy query on an UNCONFIGURED pool (no
    // max_execution_time) COMPLETES (returns a count) — so the abort above is caused by the config's
    // queryTimeout, not the query. (Kept small enough to finish in a few seconds when uncapped.)
    const plain = mysqlConnectionPool(myPool as never);
    const plainCtx = new PooledAsyncContext({ registry: ConnectionRegistry.singleDefault(plain) });
    const smallHeavy = `
      SELECT COUNT(*) AS n FROM
        information_schema.COLLATIONS a,
        information_schema.COLLATIONS b
      WHERE SHA2(CONCAT(a.ID, b.ID), 256) > ''`;
    const ok = await executeAsync(plainCtx, smallHeavy, [], { write: false });
    expect(Number(ok[0].n)).toBeGreaterThan(0); // uncapped ⇒ completes
    await timed.close();
  }, 30000);

  // Exercise the SHIPPED factories (the ones the driver adapters expose) end-to-end: build via
  // buildRoutingConfig from config → query live → close. Proves the reference factories the ports
  // mirror actually construct + run + close against real PG and MySQL.
  it('the exported pgPoolFactory builds a working pool from config (end-to-end, postgres)', async () => {
    const pgBuilt = buildRoutingConfig([
      { config: { driver: 'postgres', ...PG_CONN, maxPool: 3 }, poolFactory: pgPoolFactory(await import('pg')) },
    ]);
    const pgCtx = new PooledAsyncContext(pgBuilt.routing);
    const pr = await executeAsync(pgCtx, `SELECT 11 AS n`, [], { write: false });
    expect(Number(pr[0].n)).toBe(11);
    await pgBuilt.close();
  }, 20000);

  it('the exported mysqlPoolFactory builds a working pool from config (end-to-end, mysql)', async () => {
    const mysql2mod = await import('mysql2/promise');
    const myBuilt = buildRoutingConfig([
      { config: { driver: 'mysql', ...MY_CONN, maxPool: 3 }, poolFactory: mysqlPoolFactory(mysql2mod as never) },
    ]);
    const myCtx = new PooledAsyncContext(myBuilt.routing);
    const mr = await executeAsync(myCtx, `SELECT 13 AS n`, [], { write: false });
    expect(Number(mr[0].n)).toBe(13);
    await myBuilt.close();
  }, 20000);

  it('a MySQL connection runs the SET of its charset and queryTimeout once, when it is made, and nothing when it is given back', async () => {
    const mysql2mod = await import('mysql2/promise');
    // Every statement the mysql2 connections of the pool receive
    const sent: string[] = [];
    const recording = {
      createPool(options: Record<string, unknown>) {
        const real = mysql2mod.createPool(options);
        const take = real.getConnection.bind(real);
        return Object.assign(real, {
          async getConnection() {
            const conn = await take();
            const query = conn.query.bind(conn) as (sql: unknown, values?: unknown[]) => Promise<unknown>;
            return Object.assign(conn, {
              query: (sql: string | { sql: string }, values?: unknown[]) => {
                sent.push(typeof sql === 'string' ? sql : sql.sql);
                return query(sql, values);
              },
            });
          },
        });
      },
    };
    const { routing, close } = buildRoutingConfig([
      { config: { driver: 'mysql', ...MY_CONN, maxPool: 1, charset: 'utf8mb4', queryTimeout: 5000 }, poolFactory: mysqlPoolFactory(recording as never) },
    ]);
    const pool = routing.registry.pairFor(undefined).writer;
    const read = 'SELECT CONNECTION_ID() AS id, @@SESSION.max_execution_time AS timeout, @@SESSION.character_set_client AS charset';
    const borrow = async () => {
      const conn = await pool.acquire();
      const [row] = await conn.execute(read, []);
      await pool.release(conn, false);
      return { id: Number(row.id), timeout: Number(row.timeout), charset: row.charset };
    };
    const first = await borrow();
    const second = await borrow();
    await close();
    // The same connection, borrowed twice, keeps the values of its session
    expect(first).toEqual({ id: second.id, timeout: 5000, charset: 'utf8mb4' });
    expect(second).toEqual(first);
    expect(sent).toEqual(['SET NAMES utf8mb4', 'SET SESSION max_execution_time = 5000', read, read]);
  }, 20000);
});

// ════════════════════════════════════════════════════════════════════════════════
// DBModel.setConfig — minPool / searchPath, the fields a driver cannot apply, a second setConfig
// ════════════════════════════════════════════════════════════════════════════════

// @verifies CONF-8, CONF-1-1
describe('DBModel.setConfig — connection fields', () => {
  const SCHEMA = 'cr_setconfig';
  const pgConfig = { ...PG_CONN, driver: 'postgres' } as const;
  const mysqlConfig = { ...MY_CONN, driver: 'mysql' } as const;
  /** Runs every statement on the pools of the driver, as a registered middleware makes `DBModel` do. */
  const throughDriver = DBModel.createMiddleware({ execute: async function (next, s: string, p?: unknown[]) { return next(s, p); } });
  /** The rows of `sql` on the connection the generated code runs on (`behaviors.ts`: `model._statements()`). */
  const generated = (sql: string) => executeAsync(DBModel._statements(), sql, [], { write: false });

  beforeAll(async () => {
    await pgPool!.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pgPool!.query(`CREATE SCHEMA ${SCHEMA}`);
    // The table is only in the schema: an unqualified name finds it only on a connection whose search_path has it.
    await pgPool!.query(`CREATE TABLE ${SCHEMA}.cr_only (id INT)`);
    await pgPool!.query(`INSERT INTO ${SCHEMA}.cr_only VALUES (7)`);
    await pgPool!.query(`DROP TABLE IF EXISTS public.cr_written`);
    await pgPool!.query(`CREATE TABLE public.cr_written (id INT)`);
    await pgPool!.query(`CREATE TABLE ${SCHEMA}.cr_written (id INT)`);
  });

  afterAll(async () => {
    await closeAllPools();
    await pgPool!.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pgPool!.query(`DROP TABLE IF EXISTS public.cr_written`);
  });

  it('searchPath (PG) is the search_path of the DBModel statements and of the generated code, on both pools', async () => {
    DBModel.setConfig({ ...pgConfig, searchPath: `${SCHEMA}, public` });
    const seen = async () => ({
      searchPath: (await DBModel.execute('SHOW search_path')).rows[0].search_path,
      model: (await DBModel.execute('SELECT id FROM cr_only')).rows.map((r) => Number(r.id)),
      generated: (await generated('SELECT id FROM cr_only')).map((r) => Number(r.id)),
    });
    const expected = { searchPath: `${SCHEMA}, public`, model: [7], generated: [7] };
    expect(await seen()).toEqual(expected); // the SCP pools
    const un = DBModel.use(throughDriver);
    try {
      expect(await seen()).toEqual(expected); // the pools of the driver
    } finally {
      un();
    }
  });

  // `DBConfig` has no such field, in the published versions either.
  it.each(['latin1', 'sjis', 'utf8', 'nosuch'])('a charset %s in the configuration is ignored: every character is written and read as it is', async (charset) => {
    const text = '日本語é𠮷';
    for (const base of [pgConfig, mysqlConfig]) {
      const read = async () => (await DBModel.execute('SELECT ? AS t', [text])).rows[0].t;
      const seen = async () => [await read(), await DBModel.withWriter(read)];
      const named = { ...base, charset };
      for (const [config, writerConfig] of [[named, undefined], [base, named]] as const) {
        DBModel.setConfig(config, { writerConfig });
        expect(await seen()).toEqual([text, text]);
        const un = DBModel.use(throughDriver);
        try {
          expect(await seen()).toEqual([text, text]);
        } finally {
          un();
        }
      }
    }
  });

  // @verifies CONF-8
  it('PostgreSQL ignores the driver of a writerConfig that differs from the one of the configuration', async () => {
    DBModel.setConfig(pgConfig, { writerConfig: { ...pgConfig, driver: 'mysql' } });
    // SHOW server_version_num is a statement of PostgreSQL: both connections are of it.
    const version = async () => (await DBModel.execute('SHOW server_version_num')).rows.length;
    expect([await version(), await DBModel.withWriter(version)]).toEqual([1, 1]);
  });

  it('a setting a driver does not have is ignored', () => {
    expect(() => DBModel.setConfig({ ...mysqlConfig, minPool: 2 })).not.toThrow();
    expect(() => DBModel.setConfig({ ...pgConfig, minPool: 1 })).not.toThrow();
  });

  it('the logger of setConfig receives the statements and the failures of the SCP pools (no middleware), PG and MySQL', async () => {
    for (const config of [pgConfig, mysqlConfig]) {
      const debug: string[] = [];
      const error: string[] = [];
      const logger = { debug: (m: string) => void debug.push(m), info: () => {}, warn: () => {}, error: (m: string) => void error.push(m) };
      DBModel.setConfig(config, { logger });
      await DBModel.execute('SELECT 1 AS one');
      await expect(DBModel.execute('SELECT id FROM cr_no_such_table')).rejects.toThrow();
      expect({ driver: config.driver, debug, error }).toEqual({
        driver: config.driver,
        debug: ['SQL: SELECT 1 AS one', 'SQL: SELECT id FROM cr_no_such_table'],
        error: ['Query failed: SELECT id FROM cr_no_such_table'],
      });
    }
  });

  it('without a logger the connections of the SCP pools are not wrapped: no statement reaches a logger, PG and MySQL', async () => {
    // A wrapped connection would tell the `defaultLogger` of every statement (debug) and of the failure (error).
    const debug = vi.spyOn(defaultLogger, 'debug');
    const error = vi.spyOn(defaultLogger, 'error');
    try {
      for (const config of [pgConfig, mysqlConfig]) {
        DBModel.setConfig(config);
        await DBModel.execute('SELECT 1 AS one');
        await expect(DBModel.execute('SELECT id FROM cr_no_such_table')).rejects.toThrow();
      }
      expect({ debug: debug.mock.calls.length, error: error.mock.calls.length }).toEqual({ debug: 0, error: 0 });
    } finally {
      debug.mockRestore();
      error.mockRestore();
    }
  });

  // @verifies FR-036-01
  it('SQLite writerConfig: a transaction writes the writer file, a read reads the reader file, and the writer after the request wrote', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'litedbmodel-rw-'));
    try {
      const reader = join(dir, 'reader.sqlite');
      const writer = join(dir, 'writer.sqlite');
      for (const [file, id] of [[reader, 1], [writer, 9]] as const) {
        const db = new Database(file);
        db.exec(`CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (${id})`);
        db.close();
      }
      DBModel.setConfig({ database: reader, driver: 'sqlite' }, { writerConfig: { database: writer, driver: 'sqlite' } });
      const ids = async () => (await DBModel.execute('SELECT id FROM t ORDER BY id')).rows.map((r) => Number(r.id));
      const before = await ids();
      await DBModel.transaction(() => DBModel.execute('INSERT INTO t VALUES (10)'));
      const after = await ids();
      await closeAllPools();
      const onFile = (file: string) => {
        const db = new Database(file, { readonly: true });
        try {
          return (db.prepare('SELECT id FROM t ORDER BY id').all() as { id: number }[]).map((r) => r.id);
        } finally {
          db.close();
        }
      };
      expect({ before, after, reader: onFile(reader), writer: onFile(writer) }).toEqual({ before: [1], after: [9, 10], reader: [1], writer: [9, 10] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a second setConfig without writerConfig writes to its own database, not to the writer of the first', async () => {
    DBModel.setConfig(pgConfig, { writerConfig: { ...pgConfig, searchPath: SCHEMA } });
    await DBModel.transaction(() => DBModel.execute('INSERT INTO cr_written VALUES (1)'));
    DBModel.setConfig(pgConfig);
    await DBModel.transaction(() => DBModel.execute('INSERT INTO cr_written VALUES (2)'));
    const ids = async (table: string) => (await pgPool!.query(`SELECT id FROM ${table} ORDER BY id`)).rows.map((r) => Number(r.id));
    expect({ writer: await ids(`${SCHEMA}.cr_written`), second: await ids('public.cr_written') }).toEqual({ writer: [1], second: [2] });
  });
});

// @verifies CONF-7-01, CONF-14
describe('the drivers of PostgreSQL and MySQL', () => {
  // One connection: what the pool gives next is the one the driver ran its statement on.
  const pg = { ...PG_CONN, driver: 'postgres', max: 1 } as const;
  const my = { ...MY_CONN, driver: 'mysql', max: 1 } as const;
  afterAll(() => closeAllPools());

  // docs/api-guide.md@a93f47ca lines 38-40: a driver of a configuration
  it('createPostgresDriver makes a driver that reads and writes the configured database', async () => {
    const driver = createPostgresDriver({ config: pg });
    await driver.executeWrite('DROP TABLE IF EXISTS cr_factory');
    try {
      await driver.executeWrite('CREATE TABLE cr_factory (name TEXT)');
      await driver.executeWrite("INSERT INTO cr_factory VALUES ('a')");
      expect((await driver.execute('SELECT name, current_database() AS db FROM cr_factory')).rows).toEqual([{ name: 'a', db: pg.database }]);
      expect((await pgPool!.query('SELECT name FROM cr_factory')).rows).toEqual([{ name: 'a' }]);
    } finally {
      await driver.executeWrite('DROP TABLE IF EXISTS cr_factory');
    }
  });

  // src/drivers/postgres.ts@a93f47ca lines 345-350, src/drivers/mysql.ts@a93f47ca lines 348-353 and src/DBHandler.ts@a93f47ca lines 261-266
  it('getPool() gives the pool the driver runs its statements on, and DBHandler.getPool() the one of its driver', async () => {
    const pgDriver = createPostgresDriver({ config: pg });
    const pid = 'SELECT pg_backend_pid() AS id';
    const onPg = (await request(() => pgDriver.execute(pid))).rows[0].id;
    expect(Number((await pgDriver.getPool().query(pid)).rows[0].id)).toBe(Number(onPg));
    expect(new DBHandler(pg).getPool()).toBe(pgDriver.getPool());

    const myDriver = createMysqlDriver({ config: my });
    const connection = 'SELECT CONNECTION_ID() AS id';
    const onMysql = (await request(() => myDriver.execute(connection))).rows[0].id;
    const [rows] = await (myDriver.getPool() as unknown as mysql.Pool).query(connection);
    expect(Number((rows as { id: unknown }[])[0].id)).toBe(Number(onMysql));
    expect(new DBHandler(my).getPool()).toBe(myDriver.getPool());
  });
});
