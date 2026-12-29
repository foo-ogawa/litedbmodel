/**
 * litedbmodel - Request scope
 *
 * One request's state: its middleware instances and its connections. Everything the request
 * does — at any `await` depth — shares it, and other requests have their own. A request scope is opened
 * by `Middleware.run` at the request entry, by a `transaction()` / `withWriter()` called outside any
 * scope (a scope of its own), and by the Node HTTP server for each HTTP request it serves. SQL runs only
 * inside a request scope.
 */
import { AsyncSlot } from './AsyncSlot';
import * as diagnosticsChannel from 'diagnostics_channel';
import { failedByHand, hasBegun, isConnectionError, ranByHand, waitForConnection, type TransactionConnection } from './connection-errors';
import { defaultLogger } from './drivers/types';
import { SqlOutsideScopeError } from './types';

/** The state of one request. */
// @implements REQ-1, REQ-2, MW-2, RW-2
export interface RequestScope {
  /** Middleware instances, by middleware class. */
  readonly middlewares: Map<Function, object>;
  /** The request's connections: one per pool, from the request's first statement on it to the end of the scope. */
  readonly connections: ConnectionTable;
  /** The response of the HTTP request the scope belongs to, when a Node HTTP server serves one. */
  readonly response?: HttpResponse;
  /** The middlewares registered in the scope, when it does not have those of the process (`Middleware.run` with `inherit: false`). */
  readonly registered?: object[];
}

/** The part of a Node `http.ServerResponse` a request scope uses: whether it closed, and its 'close'. */
// @implements REQ-1, REQ-2
export interface HttpResponse {
  readonly closed: boolean;
  once(event: 'close', listener: () => void): unknown;
}

// @implements REQ-1
const scopes = new AsyncSlot<RequestScope>();

/** The current request's scope, or `undefined` outside any request scope. */
// @implements REQ-1, MW-2
export function currentRequestScope(): RequestScope | undefined {
  return scopes.getStore();
}

/** Run `fn` with `scope` as the current request scope. */
// @implements MW-2, REQ-4
export function runInRequestScope<R>(scope: RequestScope, fn: () => R): R {
  return scopes.run(scope, fn);
}

// @implements REQ-1
const OUTSIDE_SCOPE =
  'litedbmodel: SQL outside a request scope — run the work inside `await Middleware.run(async () => { … })` ' +
  "(HTTP servers: `fastify.addHook('onRequest', (req, reply, done) => Middleware.run(done))`)";
// @implements REQ-1
const END_NOT_KNOWN =
  'litedbmodel: SQL in a Middleware.run scope whose end is not known (its function returned no Promise, outside ' +
  'an HTTP request) — return the work as a Promise: `await Middleware.run(async () => { … })`';

/**
 * Open a new request scope and run `fn` in it. While the enclosing request scope holds its connections,
 * the new scope uses them, and they are given back at the enclosing scope's end. Otherwise the scope has
 * connections of its own, given back at its end:
 * - `fn` returns a Promise ⇒ when it settles (fulfilled or rejected); the result settles the same way;
 * - otherwise (the `done` callback form), inside an HTTP request ⇒ when its response closes (the response
 *   ends, or the client goes away); outside one the end is not known, so SQL in the scope is an
 *   {@link SqlOutsideScopeError}.
 * `registered` is the scope's own list of middlewares; without it the scope has that of the enclosing one.
 */
// @implements REQ-1, REQ-2, REQ-4
export function openRequestScope<R>(fn: () => R, registered?: object[]): R {
  const enclosing = scopes.getStore();
  const held = enclosing !== undefined && enclosing.connections.isOpen ? enclosing.connections : undefined;
  const scope = newRequestScope(enclosing?.response, held, registered ?? enclosing?.registered);
  if (held !== undefined) return scopes.run(scope, fn);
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
      (value) => connections.end()?.then(() => value) ?? value,
      (error: unknown) => {
        const ended = connections.end();
        if (ended === undefined) throw error;
        return ended.then(() => { throw error; });
      },
    ) as R;
  }
  if (response === undefined) void connections.refuse();
  else closeWithResponse(connections, response);
  return result;
}

/** A new request scope: its own middleware instances; `connections` (its own when not given); `response` for an HTTP request. */
// @implements REQ-1, MW-2
function newRequestScope(response: HttpResponse | undefined, connections = new ConnectionTable(), registered?: object[]): RequestScope {
  return { middlewares: new Map(), connections, ...(response !== undefined ? { response } : {}), ...(registered !== undefined ? { registered } : {}) };
}

/** Give `connections` back when `response` closes (at once if it already has). */
// @implements REQ-1, REQ-2
function closeWithResponse(connections: ConnectionTable, response: HttpResponse): void {
  if (response.closed) void connections.close();
  else response.once('close', () => void connections.close());
}

// Each HTTP request a Node HTTP server serves (`http` / `https`, and the frameworks on them) is a request
// scope, from the start of the request to the close of its response. The server publishes the start on
// this diagnostics channel, synchronously in the async context the request is handled in, so the scope
// entered here is the one its handlers see. On a Node without the channel nothing is entered.
// @implements REQ-1
const subscribe = (diagnosticsChannel as { subscribe?: (name: string, onMessage: (message: unknown) => void) => void }).subscribe;
// @implements REQ-1
if (typeof subscribe === 'function') {
  subscribe('http.server.request.start', (message) => {
    const response = (message as { response?: HttpResponse }).response;
    if (response === undefined) return;
    const scope = newRequestScope(response);
    scopes.enterWith(scope);
    closeWithResponse(scope.connections, response);
  });
}

/**
 * The connection table SQL runs on: the current request's. Its connections are the request's while the
 * request lasts; after its end, each statement takes a connection of its own. Throws
 * {@link SqlOutsideScopeError} outside any request scope, and in a scope whose end is not known.
 */
// @implements REQ-1, REQ-2
export function requestConnectionTable(): ConnectionTable {
  const table = scopes.getStore()?.connections;
  if (table === undefined) throw new SqlOutsideScopeError(OUTSIDE_SCOPE);
  if (table.isRefused) throw new SqlOutsideScopeError(END_NOT_KNOWN);
  return table;
}

/** The current request's connection table while it holds connections, or `undefined`. */
// @implements REQ-2
export function currentConnectionTable(): ConnectionTable | undefined {
  const table = scopes.getStore()?.connections;
  return table !== undefined && table.isOpen ? table : undefined;
}

/**
 * Run `close` (closing pools) after the current request gave its connections back. A pool's close waits
 * for every connection lent out of it, and a request holds its connections until its end, so closing a
 * pool inside the request would wait for the request itself. The request's later statements take their
 * own connections. Connections other requests hold are waited for by the pool's close, as always.
 * Outside a request that holds its connections, `close` runs as is.
 */
// @implements CONF-4
export function closeAfterRequestConnections<T>(close: () => Promise<T>): Promise<T> {
  const table = currentConnectionTable();
  return table === undefined ? close() : table.close().then(close);
}

/** How the connection of one pool is taken and given back, and how long a statement waits for its turn on it. */
// @implements REQ-2, TX-11
export interface ConnectionSource<C> {
  /** Take a connection from the pool, whose wait for a free one is bounded there. */
  readonly open: () => Promise<C>;
  /** Give `conn` back to the pool; `destroy` ⇒ the pool drops it. */
  readonly close: (conn: C, destroy: boolean) => void | Promise<void>;
  /**
   * The longest a statement waits for the statements ahead of it on the connection: the pool's own
   * bound on the wait for a connection. `undefined` or `0` ⇒ no bound.
   */
  readonly waitMillis?: number;
  /** This source, taking only a connection that passed a check: {@link ConnectionTable.statement} re-sends on it. */
  readonly checked?: ConnectionSource<C>;
}

/** A connection one caller (a transaction) holds alone until {@link HeldConnection.release}. */
// @implements REQ-2
export interface HeldConnection<C> {
  readonly conn: C;
  /** `conn`, when the request keeps it; `undefined` for a connection of the caller's own. */
  readonly kept?: C;
  /** Run `op` on the connection after the earlier statements of this holder have finished. */
  serial<R>(op: (conn: C) => Promise<R>): Promise<R>;
  /** End the hold, once. `destroy` ⇒ the connection is dropped and the next statement takes a new one. */
  release(destroy: boolean): Promise<void>;
}

/** The pools whose connection the transactions around the current execution hold. */
// @implements REQ-2, MDB-1
const heldPools = new AsyncSlot<readonly object[]>();

/**
 * Run `fn`, the body of a transaction that holds the request's connection of `pool`: what another database of the same pool
 * runs in it takes a connection of its own, since it is outside that transaction and cannot wait for its end.
 */
// @implements REQ-2, MDB-1
export function runHolding<R>(pool: object, fn: () => R): R {
  return heldPools.run([...(heldPools.getStore() ?? []), pool], fn);
}

/** One pool's connection in a table. */
// @implements REQ-2
interface Lane {
  conn: unknown;
  close: ((conn: unknown, destroy: boolean) => void | Promise<void>) | undefined;
  /** The latest statement that asked for the connection: the next one goes after it. */
  last: LaneHold<unknown> | undefined;
}

/**
 * The connections of one request scope — the one place a request keeps connections. Per pool (the
 * key), one connection: taken at the request's first statement on that pool, used by every later one,
 * given back when the table closes. A pool the request does not use is never taken from.
 *
 * Statements on one connection run one at a time, in the order they ask; a transaction holds the
 * connection for its whole body ({@link hold}), so a statement outside it waits until it ends — but
 * not one its body runs ({@link runHolding}). A statement waits for its turn at most the pool's own bound on the wait for a connection.
 *
 * Per database (the key the caller passes to {@link route}), once the request uses the writer, every
 * statement of the request that follows uses the writer too — also after the table closed.
 *
 * After {@link close}, a statement that reaches the table still runs — on a connection of its own, taken
 * and given back for it. After {@link refuse} (a scope whose end is not known), a statement is an
 * {@link SqlOutsideScopeError}.
 */
// @implements REQ-2
export class ConnectionTable {
  private opened = true;
  private refused = false;
  private readonly lanes = new Map<object, Lane>();
  private readonly writers = new Set<object>();

  /** Does the table hold connections (not yet closed)? */
  // @implements REQ-2
  get isOpen(): boolean {
    return this.opened;
  }

  /** Is the table of a scope whose end is not known ({@link refuse})? */
  // @implements REQ-1
  get isRefused(): boolean {
    return this.refused;
  }

  /**
   * The pool of `db` (a database's reader/writer pair) a statement runs on: the writer for a statement
   * the routing sends to the writer (`toWriter`: a write, a `withWriter` read), and
   * for every statement after the request first used the writer — also after the table closed; the
   * reader otherwise.
   */
  // @implements RW-2, REQ-3
  route<P>(db: object, reader: P, writer: P, toWriter: boolean): P {
    if (toWriter) {
      this.writers.add(db);
      return writer;
    }
    return this.writers.has(db) ? writer : reader;
  }

  /**
   * Run `fn` on the request's connection of `pool`, after the statements ahead of it. A connection error
   * drops the connection; the next statement takes a new one. After a connection error — in taking the
   * connection or in `fn` — a statement whose `sql` `resend` allows is run once more, with a connection
   * taken from `source.checked` when the request has none by then.
   */
  // @implements REQ-2, TX-8, TX-11, SQL-3
  async statement<C extends TransactionConnection, R>(pool: object, source: ConnectionSource<C>, sql: string, fn: (conn: C) => Promise<R>, resend?: (sql: string) => boolean): Promise<R> {
    let held: HeldConnection<C> | undefined;
    let broken = false;
    let again: ConnectionSource<C> | undefined;
    try {
      const taken = this.take(pool, source);
      held = taken instanceof LaneHold ? taken : await taken;
      const answer = await fn(held.conn);
      ranByHand(held.conn, sql);
      return answer;
    } catch (error) {
      broken = error instanceof Error && isConnectionError(error);
      if (held !== undefined && !broken) await failedByHand(held.conn, sql, error);
      if (broken && resend?.(sql) === true) again = source.checked;
      if (again === undefined) throw error;
    } finally {
      if (held instanceof LaneHold && !broken) held.giveTurn();
      else await held?.release(broken);
    }
    return this.statement(pool, again, sql, fn);
  }

  /** Hold the request's connection of `pool` alone (a transaction), after the statements ahead of it. */
  // @implements REQ-2
  async hold<C>(pool: object, source: ConnectionSource<C>): Promise<HeldConnection<C>> {
    return this.take(pool, source);
  }

  /** {@link hold}, without a Promise when the connection is there and no statement is ahead. */
  // @implements REQ-1, REQ-2
  private take<C>(pool: object, source: ConnectionSource<C>): LaneHold<C> | Promise<HeldConnection<C>> {
    if (this.refused) throw new SqlOutsideScopeError(END_NOT_KNOWN);
    if (!this.opened) return ownConnection(source);
    let lane = this.lanes.get(pool);
    if (lane === undefined) {
      lane = { conn: undefined, close: undefined, last: undefined };
      this.lanes.set(pool, lane);
    }
    const ahead = lane.last?.isFinished() === false ? lane.last : undefined;
    if (ahead !== undefined && heldPools.getStore()?.includes(pool) === true) return ownConnection(source);
    const held = new LaneHold<C>(lane, ahead);
    lane.last = held;
    if (held.ahead !== undefined || lane.conn === undefined) return this.wait(lane, held, source);
    held.conn = lane.conn as C;
    return held;
  }

  /** Wait for the turn of `held`, and take the connection from its pool when the lane has none. */
  // @implements REQ-2
  private async wait<C>(lane: Lane, held: LaneHold<C>, source: ConnectionSource<C>): Promise<HeldConnection<C>> {
    try {
      if (held.ahead !== undefined) {
        await waitForConnection(held.ahead.whenFinished(), source.waitMillis);
        held.ahead = undefined;
      }
      if (lane.conn === undefined) {
        lane.conn = await source.open();
        lane.close = source.close as Lane['close'];
      }
    } catch (error) {
      held.giveTurn();
      throw error;
    }
    held.conn = lane.conn as C;
    return held;
  }

  /** Call `done` once when the table closes, for the first ask with `key`. `false` for a later one, or after it closed. */
  // @implements REQ-2, CONF-11
  atClose(key: object, done: () => void): boolean {
    if (!this.opened || this.lanes.has(key)) return false;
    this.lanes.set(key, { conn: key, close: done, last: undefined });
    return true;
  }

  /**
   * Close the table of a scope whose end is not known: give its connections back as {@link close} does;
   * later statements are an {@link SqlOutsideScopeError}.
   */
  // @implements REQ-1
  refuse(): Promise<void> {
    this.refused = true;
    return this.close();
  }

  /** {@link close}, or `undefined` at once when the request took no connection. */
  // @implements REQ-2
  end(): Promise<void> | undefined {
    if (this.opened && this.lanes.size > 0) return this.close();
    this.opened = false;
    return undefined;
  }

  /**
   * Close the table: wait until the statements queued on each connection have finished, then give every
   * connection back to its pool. Later statements take their own connections.
   */
  // @implements REQ-2
  async close(): Promise<void> {
    if (!this.opened) return;
    this.opened = false;
    const { lanes } = this;
    if (lanes.size === 0) return;
    // A request usually uses one pool: its lane is closed without a list of them.
    if (lanes.size === 1) {
      const lane = lanes.values().next().value!;
      lanes.clear();
      await closeLane(lane);
      return;
    }
    const all = [...lanes.values()];
    lanes.clear();
    await Promise.all(all.map(closeLane));
  }
}

/** Wait until the statements queued on `lane` have finished, then give its connection back to its pool. */
// @implements REQ-2
async function closeLane(lane: Lane): Promise<void> {
  if (lane.last?.isFinished() === false) await lane.last.whenFinished();
  const conn = lane.conn;
  lane.conn = undefined;
  // A transaction the application began and left open must not be the next request's
  if (conn !== undefined && lane.close !== undefined) await giveBack(lane.close, conn, hasBegun(conn as TransactionConnection));
}

/**
 * The hold of a lane's connection: its statements run one at a time; `release` passes the turn on. A Promise is
 * made only for a statement that waits — a request's statements usually come one after the other.
 */
// @implements REQ-2
class LaneHold<C> implements HeldConnection<C> {
  conn!: C;
  // @implements TX-7
  get kept(): C {
    return this.conn;
  }
  /** Statements of this holder that are not finished; `inner` settles after the latest of them. */
  private running = 0;
  private inner: Promise<unknown> | undefined;
  private released = false;
  private passed = false;
  private finished: Promise<void> | undefined;
  private pass: (() => void) | undefined;

  /** `ahead`: the statement this one waits for. */
  // @implements REQ-2
  constructor(
    private readonly lane: Lane,
    public ahead: LaneHold<unknown> | undefined,
  ) {}

  // @implements REQ-2
  serial<R>(op: (conn: C) => Promise<R>): Promise<R> {
    const run = this.running === 0 ? started(op, this.conn) : this.inner!.then(() => op(this.conn));
    this.running++;
    const done = (): void => {
      this.running--;
    };
    this.inner = run.then(done, done);
    return run;
  }

  // @implements REQ-2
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

  /** Pass the turn on, once. */
  // @implements REQ-2
  giveTurn(): void {
    this.passed = true;
    this.pass?.();
  }

  /** Have this statement and every one ahead of it passed the turn on? */
  // @implements REQ-2
  isFinished(): boolean {
    return this.passed && this.ahead?.isFinished() !== false;
  }

  /** Settles when {@link isFinished}. */
  // @implements REQ-2
  whenFinished(): Promise<void> {
    this.finished ??= (this.ahead?.whenFinished() ?? Promise.resolve()).then(() =>
      this.passed ? undefined : new Promise<void>((resolve) => {
        this.pass = resolve;
      }),
    );
    return this.finished;
  }
}

/** `op(conn)`, a synchronous throw as a rejection. */
// @implements REQ-2
function started<C, R>(op: (conn: C) => Promise<R>, conn: C): Promise<R> {
  try {
    return op(conn);
  } catch (error) {
    return Promise.reject(error);
  }
}

/** A connection taken for one caller, after the table closed or beside the request's: given back on release. */
// @implements REQ-2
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

/** Give a connection back to its pool; a failure to do so is logged, never thrown into the request. */
// @implements REQ-2
async function giveBack<C>(close: (conn: C, destroy: boolean) => void | Promise<void>, conn: C, destroy: boolean): Promise<void> {
  try {
    await close(conn, destroy);
  } catch (error) {
    defaultLogger.error('Failed to release a connection of the request scope', error);
  }
}
