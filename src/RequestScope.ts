/**
 * litedbmodel - Request scope
 *
 * One request's state: its middleware instances, its commits (writer-sticky) and its connections. The
 * scope is opened by `Middleware.run` at the request entry, and by the Node HTTP server for each HTTP
 * request it serves; everything the request does — at any `await` depth — shares it, and other requests
 * have their own. Outside a scope there is no request state.
 */
import { AsyncLocalStorage } from 'async_hooks';
import * as diagnosticsChannel from 'diagnostics_channel';
import { isConnectionError } from './connection-errors';
import { defaultLogger } from './drivers/types';

/** The state of one request. */
export interface RequestScope {
  /** Middleware instances, by middleware class. */
  readonly middlewares: Map<Function, object>;
  /** Time of the request's last commit, by writer-sticky clock. */
  readonly commits: Map<object, number>;
  /** The request's connections: one per pool, from the request's first statement on it to the end of the request. */
  readonly connections: ConnectionTable;
  /** The response of the HTTP request the scope belongs to, when a Node HTTP server serves one. */
  readonly response?: HttpResponse;
  /**
   * The request's connections held by the transactions this async chain runs inside, by key (the pool):
   * a statement of the chain on that pool runs on the held connection.
   */
  readonly holding?: ReadonlyMap<object, HeldConnection<unknown>>;
}

/** The part of a Node `http.ServerResponse` a request scope uses: whether it closed, and its 'close'. */
export interface HttpResponse {
  readonly closed: boolean;
  once(event: 'close', listener: () => void): unknown;
}

const scopes = new AsyncLocalStorage<RequestScope>();

/** The current request's scope, or `undefined` outside any request scope. */
export function currentRequestScope(): RequestScope | undefined {
  return scopes.getStore();
}

/** Run `fn` with `scope` as the current request scope. */
export function runInRequestScope<R>(scope: RequestScope, fn: () => R): R {
  return scopes.run(scope, fn);
}

/**
 * Open a new request scope and run `fn` in it, with its own middleware instances and commits. Inside a
 * request that still holds its connections, the new scope uses that request's connections (one per pool
 * per request) — and what its transactions hold — and leaves giving them back to that request's end.
 * Otherwise the scope holds its own connections until its end:
 * - `fn` returns a Promise ⇒ the end is when it settles (fulfilled or rejected); the result settles the same way;
 * - otherwise (the `done` callback form), inside an HTTP request ⇒ the end is when its response closes (the
 *   response ended, or the client went away); outside one the end is not known, so the request holds no
 *   connections and each statement takes its own.
 */
export function openRequestScope<R>(fn: () => R): R {
  const enclosing = scopes.getStore();
  if (enclosing !== undefined && enclosing.connections.isOpen) return scopes.run(newRequestScope(enclosing.response, enclosing), fn);
  const scope = newRequestScope(enclosing?.response);
  const { connections, response } = scope;
  let result: R;
  try {
    result = scopes.run(scope, fn);
  } catch (error) {
    void connections.close();
    throw error;
  }
  if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
    return Promise.resolve(result).then(
      (value) => connections.close().then(() => value),
      (error: unknown) => connections.close().then(() => { throw error; }),
    ) as R;
  }
  if (response === undefined) void connections.close();
  else closeWithResponse(connections, response);
  return result;
}

/**
 * A new request scope: its own middleware instances and commits; `response` for an HTTP request. Its
 * connections are those of `holder` (a request still holding its connections), with what `holder`'s
 * transactions hold, or else a table of its own.
 */
function newRequestScope(response: HttpResponse | undefined, holder?: RequestScope): RequestScope {
  return {
    middlewares: new Map(),
    commits: new Map(),
    connections: holder?.connections ?? new ConnectionTable(),
    ...(response !== undefined ? { response } : {}),
    ...(holder?.holding !== undefined ? { holding: holder.holding } : {}),
  };
}

/** Give `connections` back when `response` closes (at once if it already has). */
function closeWithResponse(connections: ConnectionTable, response: HttpResponse): void {
  if (response.closed) void connections.close();
  else response.once('close', () => void connections.close());
}

// Each HTTP request a Node HTTP server serves (`http` / `https`, and the frameworks on them) is a request
// scope, from the start of the request to the close of its response. The server publishes the start on
// this diagnostics channel, synchronously in the async context the request is handled in, so the scope
// entered here is the one its handlers see. On a Node without the channel nothing is entered.
const subscribe = (diagnosticsChannel as { subscribe?: (name: string, onMessage: (message: unknown) => void) => void }).subscribe;
if (typeof subscribe === 'function') {
  subscribe('http.server.request.start', (message) => {
    const response = (message as { response?: HttpResponse }).response;
    if (response === undefined) return;
    const scope = newRequestScope(response);
    scopes.enterWith(scope);
    closeWithResponse(scope.connections, response);
  });
}

/** The current request's connection table while it holds connections, or `undefined`. */
export function currentConnectionTable(): ConnectionTable | undefined {
  const table = scopes.getStore()?.connections;
  return table !== undefined && table.isOpen ? table : undefined;
}

/**
 * Has the current request used the writer of `db` (a database: its reader pool)? A statement that runs
 * after the end of a request that used the writer goes to the writer too.
 */
export function currentRequestUsedWriter(db: object): boolean {
  return scopes.getStore()?.connections.usedWriter(db) ?? false;
}

/** The request's connection of `key` held by a transaction this async chain runs inside, or `undefined`. */
export function currentlyHeld(key: object): HeldConnection<unknown> | undefined {
  return scopes.getStore()?.holding?.get(key);
}

/** Run `fn` (a transaction's body) with `held` as the request's held connection of `key` in its async chain. */
export function runHolding<R>(key: object, held: HeldConnection<unknown>, fn: () => R): R {
  const scope = scopes.getStore();
  if (scope === undefined) return fn();
  return scopes.run({ ...scope, holding: new Map(scope.holding).set(key, held) }, fn);
}

/**
 * Run `close` (closing pools) after the current request gave its connections back. A pool's close waits
 * for every connection lent out of it, and a request holds its connections until its end, so closing a
 * pool inside the request would wait for the request itself. The request's later statements take their
 * own connections. Connections other requests hold are waited for by the pool's close, as always.
 * Outside a request that holds its connections, `close` runs as is.
 */
export function closeAfterRequestConnections<T>(close: () => Promise<T>): Promise<T> {
  const table = currentConnectionTable();
  return table === undefined ? close() : table.close().then(close);
}

/** How the connection of one pool is taken and given back, and how long a statement waits for its turn on it. */
export interface ConnectionSource<C> {
  /** Take a connection from the pool. */
  readonly open: () => Promise<C>;
  /** Give `conn` back to the pool; `destroy` ⇒ the pool drops it. */
  readonly close: (conn: C, destroy: boolean) => void | Promise<void>;
  /**
   * The longest a statement waits for the statements ahead of it on the connection: the pool's own
   * bound on the wait for a connection. `undefined` or `0` ⇒ no bound.
   */
  readonly waitMillis?: number;
}

/** A connection one caller (a transaction) holds alone until {@link HeldConnection.release}. */
export interface HeldConnection<C> {
  readonly conn: C;
  /** Run `op` on the connection after the earlier statements of this holder have finished. */
  serial<R>(op: (conn: C) => Promise<R>): Promise<R>;
  /** End the hold, once. `destroy` ⇒ the connection is dropped and the next statement takes a new one. */
  release(destroy: boolean): Promise<void>;
}

/** One pool's connection in a table, and the statements queued for it. */
interface Lane {
  conn: unknown;
  close: ((conn: unknown, destroy: boolean) => void | Promise<void>) | undefined;
  /** Settles when every statement queued so far has had its turn. */
  tail: Promise<void>;
  /** Statements holding or waiting for the connection. */
  queued: number;
}

/**
 * The connections of one request scope — the one place a request keeps connections. Per pool (the key),
 * one connection: taken at the request's first statement on it, used by every later one, given back when
 * the table closes. A pool the request does not use is never taken from. Two databases on one pool share
 * its connection; a transaction of one that starts inside the other's takes a connection of its own.
 *
 * Statements on one connection run one at a time, in the order they ask; a transaction holds the
 * connection for its whole body ({@link hold}), so a statement outside it waits until it ends. A
 * statement waits for its turn at most the pool's own bound on the wait for a connection.
 *
 * Per database (the key the caller passes to {@link route}), once the request uses the writer, every
 * statement of the request that follows uses the writer too — also after the table closed.
 *
 * After {@link close}, a statement that reaches the table still runs — on a connection of its own, taken
 * and given back for it.
 */
export class ConnectionTable {
  private opened = true;
  private readonly lanes = new Map<object, Lane>();
  private readonly writers = new Set<object>();

  /** Does the table hold connections (not yet closed)? */
  get isOpen(): boolean {
    return this.opened;
  }

  /** Has the request used the writer of `db`? */
  usedWriter(db: object): boolean {
    return this.writers.has(db);
  }

  /**
   * The pool of `db` (a database's reader/writer pair) a statement runs on: the writer for a statement
   * the routing sends to the writer (`toWriter`: a write, a `withWriter` read, a writer-sticky read), and
   * for every statement after the request first used the writer; the reader otherwise.
   */
  route<P>(db: object, reader: P, writer: P, toWriter: boolean): P {
    if (toWriter) {
      this.writers.add(db);
      return writer;
    }
    return this.writers.has(db) ? writer : reader;
  }

  /**
   * Run `fn` on the request's connection of `key`, after the statements ahead of it. A connection error
   * drops the connection; the next statement takes a new one.
   */
  async statement<C, R>(key: object, source: ConnectionSource<C>, fn: (conn: C) => Promise<R>): Promise<R> {
    const held = await this.hold(key, source);
    let broken = false;
    try {
      return await fn(held.conn);
    } catch (error) {
      broken = error instanceof Error && isConnectionError(error);
      throw error;
    } finally {
      await held.release(broken);
    }
  }

  /** Hold the request's connection of `key` alone (a transaction), after the statements ahead of it. */
  async hold<C>(key: object, source: ConnectionSource<C>): Promise<HeldConnection<C>> {
    if (!this.opened) return ownConnection(source);
    let lane = this.lanes.get(key);
    if (lane === undefined) {
      lane = { conn: undefined, close: undefined, tail: Promise.resolve(), queued: 0 };
      this.lanes.set(key, lane);
    }
    const ahead = lane.tail;
    const busy = lane.queued > 0;
    let pass!: () => void;
    const mine = new Promise<void>((resolve) => {
      pass = resolve;
    });
    lane.tail = ahead.then(() => mine);
    lane.queued++;
    const owner = lane;
    let passed = false;
    const giveTurn = (): void => {
      if (passed) return;
      passed = true;
      owner.queued--;
      pass();
    };
    try {
      if (busy) await waitTurn(ahead, source.waitMillis);
      if (lane.conn === undefined) {
        lane.conn = await source.open();
        lane.close = source.close as Lane['close'];
      }
    } catch (error) {
      giveTurn();
      throw error;
    }
    return new LaneHold<C>(lane, lane.conn as C, giveTurn);
  }

  /**
   * Close the table: wait until the statements queued on each connection have finished, then give every
   * connection back to its pool. Later statements take their own connections.
   */
  async close(): Promise<void> {
    if (!this.opened) return;
    this.opened = false;
    const lanes = [...this.lanes.values()];
    this.lanes.clear();
    await Promise.all(
      lanes.map(async (lane) => {
        await lane.tail;
        const conn = lane.conn;
        lane.conn = undefined;
        if (conn !== undefined && lane.close !== undefined) await giveBack(lane.close, conn, false);
      }),
    );
  }
}

/** The hold of a lane's connection: its statements run one at a time; `release` passes the turn on. */
class LaneHold<C> implements HeldConnection<C> {
  private inner: Promise<unknown> = Promise.resolve();
  private released = false;

  constructor(
    private readonly lane: Lane,
    readonly conn: C,
    private readonly giveTurn: () => void,
  ) {}

  serial<R>(op: (conn: C) => Promise<R>): Promise<R> {
    const run = this.inner.then(() => op(this.conn));
    this.inner = run.then(noop, noop);
    return run;
  }

  async release(destroy: boolean): Promise<void> {
    if (this.released) return;
    this.released = true;
    try {
      if (destroy && this.lane.conn === this.conn && this.lane.close !== undefined) {
        this.lane.conn = undefined;
        await giveBack(this.lane.close, this.conn, true);
      }
    } finally {
      this.giveTurn();
    }
  }
}

/** A connection taken for one caller after the table closed: given back on release. */
async function ownConnection<C>(source: ConnectionSource<C>): Promise<HeldConnection<C>> {
  const conn = await source.open();
  let released = false;
  return {
    conn,
    serial: (op) => op(conn),
    async release(destroy) {
      if (released) return;
      released = true;
      await giveBack(source.close, conn, destroy);
    },
  };
}

/** Wait for `ahead`, at most `waitMillis` (the pool's bound on the wait for a connection). */
function waitTurn(ahead: Promise<void>, waitMillis: number | undefined): Promise<void> {
  if (waitMillis === undefined || waitMillis <= 0) return ahead;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout exceeded when trying to get a connection (${waitMillis} ms)`)), waitMillis);
  });
  return Promise.race([ahead, late]).finally(() => clearTimeout(timer));
}

/** Give a connection back to its pool; a failure to do so is logged, never thrown into the request. */
async function giveBack<C>(close: (conn: C, destroy: boolean) => void | Promise<void>, conn: C, destroy: boolean): Promise<void> {
  try {
    await close(conn, destroy);
  } catch (error) {
    defaultLogger.error('Failed to release a connection of the request scope', error);
  }
}

function noop(): void {}
