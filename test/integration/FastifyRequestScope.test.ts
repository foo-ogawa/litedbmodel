/**
 * A Fastify application on the Node HTTP server (live PG): each HTTP request is a request scope — with no
 * line added, and with the README's `onRequest` line — and holds one connection per pool from its first
 * statement to the close of its response.
 *
 *   (1) every statement of one request — reads issued together outside a transaction, and the
 *       transaction — runs on the same connection (one `pg_backend_pid()`), with and without the line, on
 *       the SCP path and on the v1 path (a registered middleware routes DBModel through the v1 path);
 *   (2) the connection goes back to the pool after the response: with a pool of ONE connection,
 *       requests one after the other all get it;
 *   (3) two requests at the same time run on different connections, and one's ROLLBACK does not undo
 *       the other's committed write;
 *   (4) a client that goes away before the response: the connection still goes back (the request's
 *       running statement finishes first), and the next request gets it from a pool of ONE.
 *
 * Requires live PG (:5433). Bring up: `npm run docker:livedb:up`.
 */
import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { DBModel, Middleware, model, column } from '../../src';
import { skipIntegrationTests, pgConfig } from '../helpers/setup';

const TBL = 'fastify_scope_items';
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// One connection in the pool, and a short wait for it: a connection not given back fails the next request fast.
const OneConnection = DBModel.createDBBase({ ...pgConfig, max: 1, timeout: 2 });
// Two connections: two requests at the same time.
const TwoConnections = DBModel.createDBBase({ ...pgConfig, max: 2, timeout: 2 });
// Five connections: statements of one request issued together could each take one.
const ManyConnections = DBModel.createDBBase({ ...pgConfig, max: 5, timeout: 2 });

@model(TBL)
class OneItemModel extends OneConnection {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() label?: string;
}
const OneItem = OneItemModel.asModel();

@model(TBL)
class TwoItemModel extends TwoConnections {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() label?: string;
}
const TwoItem = TwoItemModel.asModel();

@model(TBL)
class ManyItemModel extends ManyConnections {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() label?: string;
}
const ManyItem = ManyItemModel.asModel();

async function adminQuery(sql: string): Promise<void> {
  const client = new Client(pgConfig);
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

const pidOf = async (Model: typeof DBModel): Promise<number> => Number((await Model.execute('SELECT pg_backend_pid() AS pid')).rows[0].pid);

let rolledBackInserted: (() => void) | undefined;
let committed: Promise<void> | undefined;
let finishCommit: (() => void) | undefined;

/** The application: routes that run SQL through DBModel — with or without the README's `onRequest` line. */
function buildApp(withLine: boolean): FastifyInstance {
  const app = Fastify({ forceCloseConnections: true }); // the test client keeps its sockets alive
  if (withLine) app.addHook('onRequest', (_req, _reply, done) => Middleware.run(done));
  app.get<{ Params: { pool: 'one' | 'many' } }>('/pids/:pool', async (req) => {
    const Item = req.params.pool === 'one' ? OneItem : ManyItem;
    const outside = await Promise.all([1, 2, 3, 4].map(() => pidOf(Item)));
    const inTx = await Item.transaction(() => pidOf(Item));
    return { pids: [...outside, inTx] };
  });
  app.get('/slow', async () => {
    await OneItem.execute('SELECT pg_sleep(0.3)');
    return { ok: true };
  });
  // (3) the request whose transaction rolls back, after the other request committed during it
  app.get('/rollback', async () => {
    const pid = await pidOf(TwoItem);
    await TwoItem.transaction(async () => {
      await TwoItem.execute(`INSERT INTO ${TBL} (id, label) VALUES (1, 'rolled-back')`);
      rolledBackInserted?.();
      await committed;
      throw new Error('roll back');
    }).catch(() => undefined);
    return { pid };
  });
  app.get('/commit', async () => {
    const pid = await pidOf(TwoItem);
    await TwoItem.transaction(async () => {
      await TwoItem.execute(`INSERT INTO ${TBL} (id, label) VALUES (2, 'committed')`);
    });
    finishCommit?.();
    return { pid };
  });
  return app;
}

// @verifies FR-006-01, REQ-2-01
describe.skipIf(skipIntegrationTests)('Fastify on the Node HTTP server: one connection per HTTP request (PG)', () => {
  let plain: FastifyInstance; // no line added: the Node HTTP server makes each request a request scope
  let withLine: FastifyInstance; // the README's onRequest line
  let base: string;
  let baseWithLine: string;
  const get = (path: string, init?: RequestInit, at = base) => fetch(`${at}${path}`, init).then((r) => r.json() as Promise<Record<string, unknown>>);

  beforeAll(async () => {
    await adminQuery(`DROP TABLE IF EXISTS ${TBL}`);
    await adminQuery(`CREATE TABLE ${TBL} (id INTEGER PRIMARY KEY, label TEXT NOT NULL)`);
    plain = buildApp(false);
    withLine = buildApp(true);
    base = await plain.listen({ port: 0, host: '127.0.0.1' });
    baseWithLine = await withLine.listen({ port: 0, host: '127.0.0.1' });
  });

  afterAll(async () => {
    await plain.close();
    await withLine.close();
  });

  // @verifies FR-006-01, FR-005-01
  it('(1) every statement of one request runs on the same connection (SCP path, no line added)', async () => {
    const { pids } = (await get('/pids/many')) as { pids: number[] };
    expect(pids).toHaveLength(5);
    expect(new Set(pids).size).toBe(1);
  });

  it('(1) every statement of one request runs on the same connection (SCP path, with the onRequest line)', async () => {
    const { pids } = (await get('/pids/many', undefined, baseWithLine)) as { pids: number[] };
    expect(pids).toHaveLength(5);
    expect(new Set(pids).size).toBe(1);
  });

  it('(1) every statement of one request runs on the same connection (v1 path, no line added)', async () => {
    const unregister = DBModel.use(DBModel.createMiddleware({})); // any middleware routes DBModel through the v1 path
    try {
      const { pids } = (await get('/pids/many')) as { pids: number[] };
      expect(pids).toHaveLength(5);
      expect(new Set(pids).size).toBe(1);
    } finally {
      unregister();
    }
  });

  it('(2) the connection goes back after the response: with a pool of one, requests one after the other all get it', async () => {
    for (let i = 0; i < 3; i++) {
      const { pids } = (await get('/pids/one')) as { pids: number[] };
      expect(pids).toHaveLength(5);
    }
  });

  // @verifies FR-005-05, FR-006-03
  it('(3) two requests at the same time run on different connections; one\'s ROLLBACK does not undo the other\'s write', async () => {
    const inserted = new Promise<void>((resolve) => { rolledBackInserted = resolve; });
    committed = new Promise<void>((resolve) => { finishCommit = resolve; });
    const rollback = get('/rollback');
    await inserted;
    const commit = await get('/commit');
    const rolledBack = await rollback;
    expect(commit.pid).not.toBe(rolledBack.pid);
    const client = new Client(pgConfig);
    await client.connect();
    try {
      const { rows } = await client.query(`SELECT label FROM ${TBL} ORDER BY id`);
      expect(rows.map((r) => r.label)).toEqual(['committed']);
    } finally {
      await client.end();
    }
  });

  it('(4) a client that goes away before the response: the connection goes back, the next request gets it', async () => {
    const abort = new AbortController();
    const gone = fetch(`${base}/slow`, { signal: abort.signal }).catch(() => 'aborted');
    await sleep(100);
    abort.abort();
    expect(await gone).toBe('aborted');
    const { pids } = (await get('/pids/one')) as { pids: number[] };
    expect(pids).toHaveLength(5);
  });
});
