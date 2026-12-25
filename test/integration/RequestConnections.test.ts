/**
 * One connection per database per request, on a Node HTTP server (live PostgreSQL / MySQL / SQLite).
 * Each HTTP request is a request scope — with no line added, and with `Middleware.run(done)` at the
 * request entry — and holds one connection per database from its first statement to the close of its
 * response.
 *
 *   (a) every statement of one request — reads issued together outside a transaction, and the
 *       transaction — runs on the same connection (`pg_backend_pid()` / `CONNECTION_ID()`);
 *   (b) the connection goes back after the response: with a pool of ONE, requests one after the other
 *       all get it;
 *   (c) two requests at the same time run on different connections; one's ROLLBACK does not undo the
 *       other's committed write;
 *   (d) a client that goes away before the response: the connection still goes back;
 *   (e) two databases on the same pool: a transaction of one inside a transaction of the other runs on a
 *       connection of its own;
 *   (f) more requests at the same time than the pools hold, each using two databases: all finish;
 *   (g) a pool whose `connect` the application replaced (`getPool()`) is called for the request's connection;
 *   (i) a response kept open (server-sent events) holds its connection until it closes;
 *   (j) two databases on one pool of TWO connections, used by more requests at the same time: each request
 *       uses one connection for both, and all finish (PG and MySQL);
 *   (k) a request that runs a statement, then `Middleware.run` (Promise or done form), then a statement uses
 *       one connection; as many such requests at the same time as the pool holds all finish.
 *
 * Requires live PG (:5433) and MySQL (:3307).
 */
import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as http from 'node:http';
import { Client } from 'pg';
import { DBModel, Middleware } from '../../src';
import type { DBHandler } from '../../src/DBHandler';
import { skipIntegrationTests, pgConfig, mysqlConfig, sqliteConfig } from '../helpers/setup';

const TBL = 'request_connections_items';
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// One connection in the pool, and a short wait for it: a connection not given back fails the next request.
const PgOne = DBModel.createDBBase({ ...pgConfig, max: 1, timeout: 3 });
// Two connections: two requests at the same time.
const PgTwo = DBModel.createDBBase({ ...pgConfig, max: 2, timeout: 3 });
// Five connections: statements of one request issued together could each take one.
const PgMany = DBModel.createDBBase({ ...pgConfig, max: 5, idleTimeoutMillis: 10001 });
const MyMany = DBModel.createDBBase({ ...mysqlConfig, max: 5 });
const Lite = DBModel.createDBBase({ ...sqliteConfig });
// Two databases on the SAME pool (the same configuration).
const SharedA = DBModel.createDBBase({ ...pgConfig, max: 4, idleTimeoutMillis: 10002 });
const SharedB = DBModel.createDBBase({ ...pgConfig, max: 4, idleTimeoutMillis: 10002 });
// Two databases on two pools of TWO connections each, for more requests at the same time than they hold.
const SmallA = DBModel.createDBBase({ ...pgConfig, max: 2, timeout: 10, idleTimeoutMillis: 10003 });
const SmallB = DBModel.createDBBase({ ...pgConfig, max: 2, timeout: 10, idleTimeoutMillis: 10004 });
// Two databases on one pool of TWO connections (the same configuration), for more requests at the same time.
const PairPgA = DBModel.createDBBase({ ...pgConfig, max: 2, timeout: 10, idleTimeoutMillis: 10006 });
const PairPgB = DBModel.createDBBase({ ...pgConfig, max: 2, timeout: 10, idleTimeoutMillis: 10006 });
const PairMyA = DBModel.createDBBase({ ...mysqlConfig, max: 2, timeout: 10 });
const PairMyB = DBModel.createDBBase({ ...mysqlConfig, max: 2, timeout: 10 });
// A pool of TWO connections for requests that call Middleware.run after a statement.
const PgRun = DBModel.createDBBase({ ...pgConfig, max: 2, timeout: 3, idleTimeoutMillis: 10007 });
// The application replaces this pool's `connect` (to read the password again on each new connection).
const Rotating = DBModel.createDBBase({ ...pgConfig, max: 2, idleTimeoutMillis: 10005 });

const handlerOf = (Base: typeof DBModel): DBHandler => (Base as unknown as { getHandler(): DBHandler }).getHandler();
const pgPid = async (Base: typeof DBModel): Promise<number> => Number((await Base.execute('SELECT pg_backend_pid() AS pid')).rows[0].pid);
const myId = async (Base: typeof DBModel): Promise<number> => Number((await Base.execute('SELECT CONNECTION_ID() AS id')).rows[0].id);

let connectCalls = 0;
let rolledBackInserted: (() => void) | undefined;
let committed: Promise<void> | undefined;
let finishCommit: (() => void) | undefined;
let sse: http.ServerResponse | undefined;

/** The application's routes: each returns the JSON body, or keeps the response (server-sent events). */
async function route(path: string, res: http.ServerResponse): Promise<unknown> {
  switch (path) {
    case '/pids/pg': {
      const outside = await Promise.all([1, 2, 3, 4].map(() => pgPid(PgMany)));
      const inTx = await PgMany.transaction(() => pgPid(PgMany));
      return [...outside, inTx];
    }
    case '/pids/mysql': {
      const outside = await Promise.all([1, 2, 3, 4].map(() => myId(MyMany)));
      const inTx = await MyMany.transaction(() => myId(MyMany));
      return [...outside, inTx];
    }
    case '/sqlite': {
      await Lite.execute('CREATE TABLE IF NOT EXISTS lite_items (id INTEGER PRIMARY KEY, label TEXT)');
      await Lite.transaction(async () => { await Lite.execute("INSERT INTO lite_items (label) VALUES ('x')"); });
      const counts = await Promise.all([1, 2, 3].map(async () => Number((await Lite.execute('SELECT COUNT(*) AS n FROM lite_items')).rows[0].n)));
      return counts;
    }
    case '/one':
      return pgPid(PgOne);
    case '/slow':
      await PgOne.execute('SELECT pg_sleep(0.3)');
      return 'slow';
    case '/rollback': {
      const pid = await pgPid(PgTwo);
      await PgTwo.transaction(async () => {
        await PgTwo.execute(`INSERT INTO ${TBL} (id, label) VALUES (1, 'rolled-back')`);
        rolledBackInserted?.();
        await committed;
        throw new Error('roll back');
      }).catch(() => undefined);
      return pid;
    }
    case '/commit': {
      const pid = await pgPid(PgTwo);
      await PgTwo.transaction(async () => {
        await PgTwo.execute(`INSERT INTO ${TBL} (id, label) VALUES (2, 'committed')`);
      });
      finishCommit?.();
      return pid;
    }
    case '/nested':
      return SharedA.transaction(async () => {
        const a = await pgPid(SharedA);
        const b = await SharedB.transaction(() => pgPid(SharedB));
        return [a, b];
      });
    case '/two-dbs': {
      const a = Number((await SmallA.execute('SELECT pg_sleep(0.05), pg_backend_pid() AS pid')).rows[0].pid);
      const b = await SmallB.transaction(async () => Number((await SmallB.execute('SELECT pg_sleep(0.05), pg_backend_pid() AS pid')).rows[0].pid));
      return [a, b];
    }
    case '/pair/pg': {
      const a = Number((await PairPgA.execute('SELECT pg_sleep(0.05), pg_backend_pid() AS pid')).rows[0].pid);
      const b = await PairPgB.transaction(() => pgPid(PairPgB));
      return [a, b];
    }
    case '/pair/mysql': {
      const a = Number((await PairMyA.execute('SELECT SLEEP(0.05) AS s, CONNECTION_ID() AS id')).rows[0].id);
      const b = await PairMyB.transaction(() => myId(PairMyB));
      return [a, b];
    }
    case '/inner-run/promise': {
      const a = await pgPid(PgRun);
      const b = await Middleware.run(() => pgPid(PgRun));
      return [a, b, await pgPid(PgRun)];
    }
    case '/inner-run/done': {
      const a = await pgPid(PgRun);
      const b = await new Promise<number>((resolve, reject) => {
        Middleware.run(() => { pgPid(PgRun).then(resolve, reject); });
      });
      return [a, b, await pgPid(PgRun)];
    }
    case '/rotating':
      return [await pgPid(Rotating), await pgPid(Rotating)];
    case '/sse':
      await pgPid(PgOne);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: open\n\n');
      sse = res;
      return undefined;
    default:
      throw new Error(`no route ${path}`);
  }
}

/** A node:http server for `route`; `withLine` wraps each request in `Middleware.run(done)` at its entry. */
async function serve(withLine: boolean): Promise<{ base: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const handle = (): void => {
      route(req.url ?? '/', res).then(
        (body) => { if (body !== undefined) res.end(JSON.stringify({ ok: true, body })); },
        (e: Error) => res.end(JSON.stringify({ ok: false, error: e.message })),
      );
    };
    if (withLine) Middleware.run(handle);
    else handle();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

describe.skipIf(skipIntegrationTests)('one connection per database per HTTP request (PG / MySQL / SQLite)', () => {
  let plain: Awaited<ReturnType<typeof serve>>;
  let withLine: Awaited<ReturnType<typeof serve>>;
  const get = async (path: string, at = plain.base, init?: RequestInit): Promise<unknown> => {
    const reply = (await fetch(`${at}${path}`, init).then((r) => r.json())) as { ok: boolean; body?: unknown; error?: string };
    if (!reply.ok) throw new Error(reply.error);
    return reply.body;
  };

  beforeAll(async () => {
    const client = new Client(pgConfig);
    await client.connect();
    try {
      await client.query(`DROP TABLE IF EXISTS ${TBL}`);
      await client.query(`CREATE TABLE ${TBL} (id INTEGER PRIMARY KEY, label TEXT NOT NULL)`);
    } finally {
      await client.end();
    }
    const pool = handlerOf(Rotating).getPool() as { connect: (...args: unknown[]) => unknown };
    const connect = pool.connect.bind(pool);
    pool.connect = (...args: unknown[]) => {
      connectCalls++;
      return connect(...args);
    };
    plain = await serve(false);
    withLine = await serve(true);
  });

  afterAll(async () => {
    await plain.close();
    await withLine.close();
  });

  it('(a) every statement of one request runs on one connection (PG, no line added)', async () => {
    const pids = (await get('/pids/pg')) as number[];
    expect(pids).toHaveLength(5);
    expect(new Set(pids).size).toBe(1);
  });

  it('(a) every statement of one request runs on one connection (PG, with Middleware.run)', async () => {
    const pids = (await get('/pids/pg', withLine.base)) as number[];
    expect(pids).toHaveLength(5);
    expect(new Set(pids).size).toBe(1);
  });

  it('(a) every statement of one request runs on one connection (MySQL, no line added and with Middleware.run)', async () => {
    for (const at of [plain.base, withLine.base]) {
      const ids = (await get('/pids/mysql', at)) as number[];
      expect(ids).toHaveLength(5);
      expect(new Set(ids).size).toBe(1);
    }
  });

  it('(a) a request runs its transaction and reads on SQLite\'s one connection', async () => {
    expect(await get('/sqlite')).toEqual([1, 1, 1]);
  });

  it('(b) the connection goes back after the response: with a pool of one, requests one after the other all get it', async () => {
    for (let i = 0; i < 3; i++) expect(typeof (await get('/one'))).toBe('number');
    for (let i = 0; i < 3; i++) expect(typeof (await get('/one', withLine.base))).toBe('number');
  });

  it('(c) two requests at the same time run on different connections; one\'s ROLLBACK does not undo the other\'s write', async () => {
    const inserted = new Promise<void>((resolve) => { rolledBackInserted = resolve; });
    committed = new Promise<void>((resolve) => { finishCommit = resolve; });
    const rollback = get('/rollback');
    await inserted;
    const commitPid = await get('/commit');
    expect(commitPid).not.toBe(await rollback);
    const client = new Client(pgConfig);
    await client.connect();
    try {
      const { rows } = await client.query(`SELECT label FROM ${TBL} ORDER BY id`);
      expect(rows.map((r) => r.label)).toEqual(['committed']);
    } finally {
      await client.end();
    }
  });

  it('(d) a client that goes away before the response: the connection goes back, the next request gets it', async () => {
    const abort = new AbortController();
    const gone = fetch(`${plain.base}/slow`, { signal: abort.signal }).catch(() => 'aborted');
    await sleep(100);
    abort.abort();
    expect(await gone).toBe('aborted');
    expect(typeof (await get('/one'))).toBe('number');
  });

  it('(e) two databases on the same pool: a transaction of one runs inside a transaction of the other', async () => {
    const [a, b] = (await get('/nested')) as number[];
    expect(a).not.toBe(b);
  });

  it('(f)(h) more requests at the same time than the pools hold, each using two databases: all finish', async () => {
    const results = (await Promise.all([1, 2, 3, 4, 5, 6].map(() => get('/two-dbs')))) as number[][];
    expect(results).toHaveLength(6);
    for (const [a, b] of results) expect(a).not.toBe(b);
  }, 20000);


  it('(j) two databases on one pool of two connections, used by six requests at the same time: all finish, one connection each (PG / MySQL)', async () => {
    for (const path of ['/pair/pg', '/pair/mysql']) {
      const results = (await Promise.all([1, 2, 3, 4, 5, 6].map(() => get(path)))) as number[][];
      expect(results).toHaveLength(6);
      for (const [a, b] of results) expect(a).toBe(b);
    }
  }, 30000);

  it('(k) statement, Middleware.run, statement: one connection per request; two such requests at once on a pool of two both finish', async () => {
    for (const path of ['/inner-run/promise', '/inner-run/done']) {
      const results = (await Promise.all([get(path), get(path, withLine.base)])) as number[][];
      for (const pids of results) expect(new Set(pids).size).toBe(1);
    }
  }, 15000);
  it('(g) the connect of a pool the application replaced is called for the request\'s connection', async () => {
    const before = connectCalls;
    const [first, second] = (await get('/rotating')) as number[];
    expect(first).toBe(second);
    expect(connectCalls).toBe(before + 1);
  });

  it('(i) a response kept open holds its connection until it closes; another request waits for it', async () => {
    const stream = await fetch(`${plain.base}/sse`);
    const reader = stream.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('data: open');
    let other: unknown;
    const waiting = get('/one').then((pid) => { other = pid; });
    await sleep(500);
    expect(other).toBeUndefined(); // the pool's one connection is the open response's
    sse!.end();
    await reader.cancel();
    await waiting;
    expect(typeof other).toBe('number');
  });
});
