/**
 * litedbmodel v2 SCP — the **ExecutionContext + central execute/run seam** (Phase A / #75).
 *
 * This module is the CONTRACT-DEFINING artifact for Phase A: it fixes the shape every runtime
 * (TS here; rust #76 / go #77 / py #78 / php #79 port it) follows. It replaces the raw `driver`
 * parameter with an
 * {@link ExecutionContext} that carries:
 *
 *   1. a **connection provider** — {@link ExecutionContext.connectionFor}`(intent)` resolves WHICH
 *      connection a statement runs on (tx-owned / reader / writer / named-DB; Phase A only wires the
 *      tx-owned + single-DB cases, the rest are B/C/D on this same seam);
 *   2. a **middleware chain** — {@link ExecutionContext.middleware}, wrapping every SQL (empty in
 *      Phase A = passthrough; the registration API is Phase D — this is only the hook point);
 *   3. {@link ExecutionContext.withConnection}`(conn, tx)` — derive a tx-scoped ctx that pins ONE
 *      connection so every statement in a transaction body of the tx's own database (an unnamed one, or one naming that database) runs on it.
 *
 * ## The central seam (§2 of the design) — ALL SQL funnels through here
 *
 * ```
 *   execute(ctx, sql, params) -> Rows      // SELECT / RETURNING reads
 *   run(ctx, sql, params)     -> RunInfo   // INSERT/UPDATE/DELETE, BEGIN/COMMIT/ROLLBACK
 * ```
 *
 * Both do the SAME three things, in order:
 *   ① run the middleware chain (empty ⇒ passthrough, behavior unchanged);
 *   ② resolve the connection via `ctx.connectionFor(intent)`;
 *   ③ execute on that connection (the ONLY driver contact point).
 *
 * Every direct `driver.prepare(sql).all()/run()` in the read / tx / relation path is replaced by a
 * call through this seam. A `grep` for `.prepare(` outside this file's connection adapters must come
 * up empty in the runtime SQL path — that is the AC.
 *
 * ## Two flavors — sync (SQLite) and async (live PG / MySQL)
 *
 * The in-process better-sqlite3 path is **synchronous** (and must stay byte-identical to the frozen
 * conformance corpus), so it uses a {@link SyncConnection} and the {@link execute} / {@link run}
 * seam. The live PG / MySQL path is **async + pooled**, where per-execution connection ownership is
 * what actually fixes the concurrent-tx isolation bug; it uses an {@link AsyncConnection} and the
 * {@link executeAsync} / {@link runAsync} seam plus {@link withTransactionAsync}.
 *
 * Both flavors implement the SAME contract shape (`connectionFor` / `middleware` / `withConnection`
 * / a central seam / `withTransaction`); the native ports mirror whichever their runtime needs
 * (rust/go = the owned-connection async model; py = contextvars; php = the single-connection sync
 * model — same contract, no ALS since PHP is 1-request-1-process).
 *
 * ## Per-execution connection ownership (§3) — the concurrent-tx fix
 *
 * A transaction acquires ONE connection, scopes it into an {@link AsyncLocalStorage} ctx, runs its
 * body (every statement of the tx's own database resolves that connection via `connectionFor`, and a statement
 * naming a DIFFERENT database is rejected), COMMITs/ROLLBACKs, and
 * releases it. Concurrent transactions each run in their own ALS ctx with their own connection —
 * **isolated**. There is NO driver-global single-slot writer (the shared-slot model — `pool.query`
 * per statement, or a `Mutex<Option<writer>>` — is what corrupts concurrent transactions; see the
 * `test/integration/tx-isolation` proof).
 */

import type { MysqlKeys } from './makesql/mysql-returning';
import { AsyncSlot } from '../AsyncSlot';
import {
  type TransactionOptions,
  beginStatements,
  resolveTxOptions,
  isRetryableTxError,
  sleep,
} from './tx-options';
import {
  type RoutingConfig,
  ConnectionRegistry,
  assertRoutableNamedDb,
  assertTxDbAgrees,
  resolvePool,
  withWriter as scopeWithWriter,
} from './connection-routing';
import type { Dialect } from './makesql/handler';
import { currentRequestScope, openRequestScope, requestConnectionTable, runHolding, type ConnectionSource, type ConnectionTable, type HeldConnection } from '../RequestScope';
import { statementOn } from '../drivers/sqlite-statement';
import { executeHooks } from '../Middleware';
import { isConnectionError as defaultIsConnectionError, isUnretriedConnectionError, assertNestedConnection, assertNoneBegun, createTransactionGuard, acquireCheckedConnection, isCommit, notPassedOn, TransactionControl, type TransactionConnection } from '../connection-errors';
import { defaultLogger, type Logger } from '../drivers/types';
import { TransactionClosedError } from '../types';

// ── Statement intent & the driver contact (§5) ────────────────────────────────

/**
 * What a statement needs from the connection provider (§3): whether it writes (so it must go to a
 * writer / the tx-owned connection, never a read replica) and an optional named DB (multi-DB
 * routing, Phase B). Phase A resolves only `write` (tx-owned vs. primary) and ignores `db` (single
 * DB); the field is in the contract now so the native ports declare the SAME shape and B/C/D extend
 * the resolver — not the seam.
 */
// @implements RW-1, MDB-1, TX-8, CRUD-4-1
export interface StatementIntent {
  /** The statement writes (INSERT/UPDATE/DELETE or BEGIN/COMMIT/ROLLBACK) ⇒ writer / tx connection. */
  readonly write: boolean;
  /** Named-DB routing key (multi-DB, Phase B). Absent ⇒ the primary DB. */
  readonly db?: string;
  /** How a JSON column's cell arrives ({@link AsyncConnection.execute}). Absent ⇒ parsed, as the driver does. */
  readonly json?: 'text';
  /** On MySQL, which has no RETURNING: what gives the primary keys of the rows the statement writes. */
  readonly keys?: MysqlKeys;
  /**
   * May this row-returning `sql`, which failed with a connection error outside a transaction, be sent once
   * more? A connection taken for that must pass a `SELECT 1` probe. Absent ⇒ every statement is sent once.
   */
  readonly resend?: (sql: string) => boolean;
  /** What each row is made into, in the place of a record of its columns. Absent ⇒ the raw driver rows. */
  readonly record?: RowRecord;
}

/** How {@link AsyncConnection.execute} reads a statement's rows — the read-side facts of its {@link StatementIntent}. */
// @implements CRUD-4-1, GEN-12
export type ReadAs = Pick<StatementIntent, 'json' | 'keys' | 'record'>;

/** Gives the value of the driver for a cell of a column. */
export type CellParser = (cell: any) => unknown;

/**
 * What the rows of a statement are made into: one value each.
 */
export interface RowRecord {
  /** Of the cells as the connection receives them, of the columns `names`. `parse[i]` gives the value of the driver for one of column `i` that is not null. */
  ofCells(names: readonly string[], parse: readonly CellParser[]): (cells: readonly unknown[]) => unknown;
  /** Of a row as the driver gives it (a middleware takes part in the statement). */
  ofRow(row: Record<string, unknown>): unknown;
}

/** A SELECT / RETURNING result: the raw driver rows. */
// @implements RAW-2
export type Rows = Record<string, unknown>[];

/** A non-returning write summary (INSERT/UPDATE/DELETE affected + last insert id). */
// @implements RAW-2, TX-13
export interface RunInfo {
  readonly changes: number;
  readonly lastInsertRowid: number | bigint;
  /** `ROLLBACK` on the answer to a COMMIT that saved nothing (PostgreSQL). @internal */
  readonly command?: string;
}

/**
 * The ONE driver contact point (§5) — a single owned SQLite connection (better-sqlite3 `Database`,
 * or one pooled handle). The seam is the ONLY caller; the runtime SQL path never touches a driver
 * directly. `prepareRaw` is escape-hatched ONLY for the read path's `safeIntegers` toggle (a
 * better-sqlite3 statement-level knob the #59 BIGINT de-box needs) — it is NOT a general driver door.
 */
// @implements COL-3, TX-9
export interface SyncConnection {
  /** Run a SELECT / RETURNING statement; resolve the raw rows. */
  execute(sql: string, params: readonly unknown[]): Rows;
  /**
   * Run a SELECT in better-sqlite3 `safeIntegers` mode (the #59 BIGINT-exact read: int8 comes back
   * as an EXACT `bigint`, not a rounded JS number). A backend with no such toggle falls back to a
   * plain {@link SyncConnection.execute}. Kept BEHIND the seam so the read walker never touches a
   * raw prepared statement — the `safeIntegers` knob is a driver detail, not a runtime-path concern.
   */
  executeSafeIntegers(sql: string, params: readonly unknown[]): Rows;
  /** Run a non-returning write / DDL / tx-control statement; resolve the affected summary. */
  run(sql: string, params: readonly unknown[]): RunInfo;
  /** Is a transaction the CALLER began open on this connection? Absent ⇒ the driver cannot tell. */
  inTransaction?(): boolean;
}

/** The async twin: one OWNED pooled connection (PG client / mysql2 connection). */
// @implements REQ-2, CRUD-4-1
export interface AsyncConnection extends TransactionConnection {
  /**
   * `as.json: 'text'` ⇒ a JSON column's cell is the database's own text (the generated code's declared type), not the
   * parsed value; `as.keys` ⇒ the rows are the keys of those the statement writes ({@link StatementIntent.keys});
   * `as.record` ⇒ the rows are what it makes of them.
   */
  execute(sql: string, params: readonly unknown[], as?: ReadAs): Promise<Rows>;
  run(sql: string, params: readonly unknown[]): Promise<RunInfo>;
}

// ── Middleware chain (§4) — the hook point (empty in Phase A) ──────────────────

/** The terminal of a middleware chain: resolve the connection + execute (the seam's ②③). */
// @implements MW-1
export type SeamNext<T> = (sql: string, params: readonly unknown[]) => T;

/** One middleware: wrap a statement, delegating to `next` (Phase D supplies the registration API). */
// @implements MW-1
export type Middleware<T> = (sql: string, params: readonly unknown[], next: SeamNext<T>, write: boolean) => T;

/**
 * A source of the CURRENT SQL-level middleware stack, resolved at `wrap` time (§4, Phase D). A ctx
 * built by the backward-compat factories carries a source that reads the ambient/global
 * {@link import('./middleware').MiddlewareRegistry} — so a middleware registered AFTER the ctx was
 * built (the normal `DBModel.use(...)`-then-query order) is still seen, and a per-context registry
 * override (concurrent-request isolation) is honored. Absent ⇒ a fixed (possibly empty) stack.
 */
// @implements MW-1
export type MiddlewareStackSource = () => readonly Middleware<unknown>[];

/**
 * The ordered middleware chain a ctx carries (§4). `wrap` folds the middlewares around `next`
 * (the connection-resolve + execute terminal). An EMPTY chain is a pure passthrough — `wrap`
 * returns `next(sql, params)` verbatim, so an unregistered chain is byte-identical. The chain is
 * generic over the seam result type `T` so ONE shape serves both the sync (`Rows`/`RunInfo`) and
 * async (`Promise<…>`) seams.
 *
 * The stack is resolved by a {@link MiddlewareStackSource} at EACH `wrap` (Phase D) rather than
 * captured at construction, so registration (`DBModel.use`) that happens after the ctx is built is
 * still honored and per-execution-scope registries (concurrent isolation) resolve correctly. A chain
 * constructed with an explicit fixed stack (or none) still works — that stack is its constant source.
 */
// @implements MW-1
export class MiddlewareChain {
  /** Resolve the CURRENT registered SQL-level middlewares, outermost first, at `wrap` time. */
  private readonly source: MiddlewareStackSource;

  // @implements MW-1
  constructor(stackOrSource: readonly Middleware<unknown>[] | MiddlewareStackSource = []) {
    this.source = typeof stackOrSource === 'function' ? stackOrSource : () => stackOrSource;
  }

  /** Is the chain empty RIGHT NOW (⇒ this `wrap` is a guaranteed passthrough)? */
  // @implements MW-1
  get isEmpty(): boolean {
    return this.source().length === 0;
  }

  /** Fold the chain around `next`, then invoke it. Empty chain ⇒ `next(sql, params)` verbatim. */
  // @implements MW-1
  wrap<T>(sql: string, params: readonly unknown[], next: SeamNext<T>, write = false): T {
    const stack = this.source();
    if (stack.length === 0) return next(sql, params);
    let fn = next as SeamNext<unknown>;
    for (let i = stack.length - 1; i >= 0; i--) {
      const mw = stack[i];
      const inner = fn;
      fn = (s, p) => mw(s, p, inner, write);
    }
    return fn(sql, params) as T;
  }
}

// ── The ExecutionContext contract (§2 / §5) ───────────────────────────────────

/**
 * The SYNC execution context (better-sqlite3). Carries the connection provider, the middleware
 * chain, and `withConnection` to derive a tx-scoped ctx. The statement leaves run on THIS (not a raw driver).
 */
// @implements RW-1, MW-1
export interface ExecutionContext {
  /** Resolve WHICH connection a statement runs on (§3). Phase A: the tx-owned conn, else the primary. */
  connectionFor(intent: StatementIntent): SyncConnection;
  /** The middleware chain wrapping every SQL (§4). Empty in Phase A. */
  readonly middleware: MiddlewareChain;
  /** Derive a tx-scoped ctx pinning `conn` (every statement of the tx's own database (an unnamed one, or one naming that database) resolves it while `tx` is true). */
  withConnection(conn: SyncConnection, tx: boolean): ExecutionContext;
  /** Would a statement run inside an open transaction? */
  inTransaction(): boolean;
}

/** The ASYNC execution context (live PG / MySQL) — the same contract, async connections. */
// @implements RW-1, MW-1
export interface AsyncExecutionContext {
  connectionFor(intent: StatementIntent): AsyncConnection;
  readonly middleware: MiddlewareChain;
  withConnection(conn: AsyncConnection, tx: boolean): AsyncExecutionContext;
  /** Would a statement run inside an open transaction? */
  inTransaction(): boolean;
}

// ── The central seam (§2) — the ONLY place SQL meets a connection ─────────────

/**
 * Central READ seam (sync): ① middleware chain, ② resolve the connection, ③ execute. Every read
 * (primary read node, relation batch) funnels through here.
 */
// @implements MW-1, RW-1
export function execute(ctx: ExecutionContext, sql: string, params: readonly unknown[], intent: StatementIntent = { write: false }): Rows {
  return ctx.middleware.wrap<Rows>(sql, params, (s, p) => ctx.connectionFor(intent).execute(s, p));
}

/**
 * Central READ seam (sync) in `safeIntegers` mode (§2 + the #59 BIGINT-exact read). Same
 * middleware → connectionFor → execute path, but the terminal runs the SELECT in exact-integer mode
 * so int8/BIGINT columns materialize without rounding. Used by the read walker for a BIGINT-
 * projecting node; a non-BIGINT node uses the plain {@link execute}.
 */
// @implements MW-1, COL-3
export function executeSafe(ctx: ExecutionContext, sql: string, params: readonly unknown[], intent: StatementIntent = { write: false }): Rows {
  return ctx.middleware.wrap<Rows>(sql, params, (s, p) => ctx.connectionFor(intent).executeSafeIntegers(s, p));
}

/**
 * Central WRITE seam (sync): ① middleware chain, ② resolve the connection, ③ run. Every write and
 * every tx-control statement (BEGIN/COMMIT/ROLLBACK) funnels through here (writes ⇒ `intent.write`).
 */
// @implements MW-1, RW-1
export function run(ctx: ExecutionContext, sql: string, params: readonly unknown[], intent: StatementIntent = { write: true }): RunInfo {
  return ctx.middleware.wrap<RunInfo>(sql, params, (s, p) => ctx.connectionFor(intent).run(s, p), true);
}

/** Central READ seam (async) — the live PG / MySQL twin of {@link execute}. */
// @implements MW-1, RW-1
export function executeAsync(ctx: AsyncExecutionContext, sql: string, params: readonly unknown[], intent: StatementIntent = { write: false }): Promise<Rows> {
  return ctx.middleware.wrap<Promise<Rows>>(sql, params, (s, p) => ctx.connectionFor(intent).execute(s, p, intent));
}

/** Central WRITE seam (async) — the live PG / MySQL twin of {@link run}. */
// @implements MW-1, RW-1
export function runAsync(ctx: AsyncExecutionContext, sql: string, params: readonly unknown[], intent: StatementIntent = { write: true }): Promise<RunInfo> {
  return ctx.middleware.wrap<Promise<RunInfo>>(sql, params, (s, p) => ctx.connectionFor(intent).run(s, p), true);
}


// ── Sync ctx (SQLite) — the backward-compat driver wrapper (§6) ───────────────

/** The minimal synchronous SQLite driver surface (better-sqlite3 `Database`) the runtime accepts. */
// @implements COL-3, TX-9
export interface SqliteDriver {
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
    safeIntegers?(v: boolean): unknown;
  };
  /** better-sqlite3's own answer: a transaction is open, whoever began it. */
  readonly inTransaction?: boolean;
}

/** Adapt a better-sqlite3 `Database` to the {@link SyncConnection} seam (the ONE driver contact). */
// @implements COL-3, TX-9
export function connectionForDriver(driver: SqliteDriver): SyncConnection {
  return {
    execute(sql, params) {
      return statementOn(driver, sql, false).all(...params) as Rows;
    },
    executeSafeIntegers(sql, params) {
      // better-sqlite3: run in exact-integer mode so int8/BIGINT arrives as a bigint (the #59 hole:
      // a JS number would round it). A driver without the toggle degrades to a plain `.all` (its
      // rows come back in whatever exact form it natively uses — pg/mysql string BIGINT).
      return statementOn(driver, sql, true).all(...params) as Rows;
    },
    run(sql, params) {
      return statementOn(driver, sql, false).run(...params);
    },
    inTransaction: () => driver.inTransaction === true,
  };
}

/**
 * A thin, single-DB, middleware-free {@link ExecutionContext} over ONE connection. A tx-scoped ctx
 * (`withConnection(conn, true)`) pins that connection for every statement of the tx's own database —
 * this is the per-execution connection ownership (§3). This ctx holds ONE connection and no registry,
 * so the transaction opened on the default and "the tx's own database" is the UNNAMED statement: one
 * naming a DIFFERENT database is REJECTED by `connectionFor` (`assertTxDbAgrees`) rather than run on
 * the pin. Absent a pinned tx connection, it returns the base connection (the single-DB Phase A case;
 * the reader/writer split and the named-DB registry live on the ROUTED ctx,
 * {@link PooledAsyncContext}).
 */
// @implements RW-1, MDB-1, TX-9
class BasicContext implements ExecutionContext {
  readonly middleware: MiddlewareChain;
  private readonly base: SyncConnection;
  /** The pinned tx connection (present ⇒ this is a tx-scoped ctx; every statement of the tx's own database (an unnamed one, or one naming that database) uses it). */
  private readonly pinned: SyncConnection | null;

  // @implements RW-1
  constructor(base: SyncConnection, middleware: MiddlewareChain, pinned: SyncConnection | null) {
    this.base = base;
    this.middleware = middleware;
    this.pinned = pinned;
  }

  // @implements RW-1, MDB-1, GEN-6, GEN-6-1
  connectionFor(intent: StatementIntent): SyncConnection {
    // STEP 1: the tx-owned (pinned) connection, for every statement of the tx's own database — a statement
    // naming a DIFFERENT database is rejected, because it cannot be honored on the pin, so it is LOUD rather
    // than silently run there (`assertTxDbAgrees`). This ctx holds ONE connection and no registry, so the transaction
    // opened on the default: every named statement disagrees.
    if (this.pinned !== null) {
      assertTxDbAgrees(intent.db, null);
      return this.pinned;
    }
    // No pin: a statement that NAMES a database has nowhere to go here either — this ctx holds no
    // registry — so it is LOUD, exactly as an unregistered name is on the routed ctx
    // (`ConnectionRegistry.pairFor`). Returning the base connection instead would run the statement
    // against a DIFFERENT database than the one its model declares, silently, which is the whole defect
    // named-DB lowering exists to close (#217): the wrong DB reads a missing table or, worse, a
    // same-named one.
    assertRoutableNamedDb(intent.db, 'a single-connection (non-routed) execution context');
    return this.base;
  }

  // @implements RW-1
  withConnection(conn: SyncConnection, tx: boolean): ExecutionContext {
    return new BasicContext(this.base, this.middleware, tx ? conn : null);
  }

  // @implements TX-9
  inTransaction(): boolean {
    return this.pinned !== null || this.base.inTransaction?.() === true;
  }
}

/**
 * **Backward-compat wrapper (§6).** Wrap a raw better-sqlite3 `Database` in a thin
 * {@link ExecutionContext}: reader = writer = the same driver, a single DB. Its middleware chain
 * resolves the ambient/global SQL-level {@link import('./middleware').MiddlewareRegistry} at wrap
 * time (Phase D), so a middleware registered via `DBModel.use(...)` intercepts the SQL — and, when
 * NO middleware is registered, the chain is empty and the seam is a pure passthrough to
 * `driver.prepare(...).all()/run()`, i.e. **byte-identical** (the conformance/livedb runners
 * register none, so they are unchanged).
 */
// @implements MW-1, RW-1, CONF-13
export function contextForDriver(driver: SqliteDriver): ExecutionContext {
  return new BasicContext(connectionForDriver(driver), new MiddlewareChain(executeHooks as MiddlewareStackSource), null);
}

/**
 * Build a sync ctx directly over a {@link SyncConnection} (for a caller that already owns a
 * connection adapter — e.g. a non-better-sqlite3 sync backend). Same single-DB / ambient-middleware
 * shape as {@link contextForDriver}.
 */
// @implements MW-1, RW-1
export function contextForConnection(conn: SyncConnection): ExecutionContext {
  return new BasicContext(conn, new MiddlewareChain(executeHooks as MiddlewareStackSource), null);
}

// ── Async ctx (live PG / MySQL) — per-execution connection ownership (§3) ──────

/**
 * A pool that hands out an OWNED connection per acquire and takes it back on release. This is the
 * substrate for per-execution connection ownership: a transaction `acquire()`s ONE connection,
 * runs its whole body on it, then `release()`s it. Concurrent transactions acquire DISTINCT
 * connections ⇒ isolation. (`pg.Pool.connect()` / `mysql2 pool.getConnection()` fit this shape.)
 */
// @implements REQ-2, TX-4
export interface AsyncConnectionPool {
  /** Check out one owned connection for the caller's exclusive use. */
  acquire(): Promise<AsyncConnection>;
  /** Return a connection to the pool. `destroy` ⇒ drop it (a poisoned/aborted connection). */
  release(conn: AsyncConnection, destroy?: boolean): Promise<void>;
}

/**
 * What the ALS pin carries: the transaction's OWNED connection and the NAME of the database it opened
 * on (`null` ⇒ the default connection). The name has to ride HERE and nowhere else on this plane,
 * because {@link PooledAsyncContext.withConnection} returns `this` — the tx-scoped ctx is not a distinct
 * object, so a per-scope fact cannot be a field on it. `connectionFor` reads both: the connection to run
 * on, and the name a NAMED statement must agree with ({@link assertTxDbAgrees}). The four ports carry the
 * same pair on their tx-scoped ctx (the go / python / rust `connection` field, php's).
 */
// @implements RW-1, MDB-1
export interface PinnedTx {
  readonly conn: AsyncConnection;
  /** The connection NAME the transaction opened on (`null` ⇒ the default connection). */
  readonly db: string | null;
  /** The bare connection the transaction was opened on (`conn` is the body's guard around it). */
  readonly opened: AsyncConnection;
}

/** Per-async-execution ambient ctx: the ALS slot carrying the tx-scoped connection (§3). */
// @implements RW-1
const asyncCtxStore = new AsyncSlot<ReadonlyMap<AsyncExecutionContext, PinnedTx>>();

/**
 * A pooled async {@link AsyncExecutionContext}. Outside a transaction, `connectionFor` runs a statement
 * on the current request's connection of the pool it routes to (one connection per pool per request,
 * one statement at a time; see `ConnectionTable` in `src/RequestScope.ts`). Inside a transaction,
 * {@link withTransactionAsync} pins ONE connection into the ALS store; `connectionFor` returns THAT for
 * every statement in the body of the tx's own database (an unnamed one, or one naming that database — a
 * statement naming a DIFFERENT database is rejected), so the whole tx runs on one owned connection —
 * isolated from concurrent transactions of other requests.
 */
// @implements RW-1, RW-2, REQ-1, REQ-2, MDB-1
export class PooledAsyncContext implements AsyncExecutionContext {
  readonly middleware: MiddlewareChain;
  /** Receives the failure of a statement issued through a transaction's connection after its body settled. */
  readonly logger: Logger;
  /**
   * The full routing config (§3 steps 2-4): the multi-DB {@link ConnectionRegistry}. A ctx built from a
   * single `pool` synthesizes a default-only registry (reader === writer), so its resolution is
   * byte-identical to the Phase A/B single-pool path. A ctx built with a {@link RoutingConfig} (via
   * {@link setConfig}) gets reader/writer separation and named-DB routing.
   */
  private readonly routing: RoutingConfig;

  /** {@link sourceOf}, by pool — built on first use. */
  private sources: WeakMap<AsyncConnectionPool, ConnectionSource<AsyncConnection>> | undefined;

  /**
   * Construct from EITHER a single {@link AsyncConnectionPool} (backward-compat: default connection,
   * reader === writer — byte-identical to Phase A/B) OR a full {@link RoutingConfig}
   * (Phase C: reader/writer separation + named-DB routing). `logger` is {@link PooledAsyncContext.logger} (the
   * `defaultLogger` of the drivers when absent).
   */
  // @implements RW-1, MW-1
  constructor(
    poolOrRouting: AsyncConnectionPool | RoutingConfig,
    middleware: MiddlewareChain = new MiddlewareChain(executeHooks as MiddlewareStackSource),
    logger: Logger = defaultLogger,
  ) {
    this.middleware = middleware;
    this.logger = logger;
    this.routing = isRoutingConfig(poolOrRouting)
      ? poolOrRouting
      : // Single-pool backward-compat: default-only registry (reader === writer) ⇒ every intent lands on the one pool.
        { registry: ConnectionRegistry.singleDefault(poolOrRouting) };
  }

  // @implements RW-1, REQ-1, REQ-2, MDB-1, TX-8
  connectionFor(intent: StatementIntent): AsyncConnection {
    // STEP 1 (§3): inside a tx, the ALS-pinned owned connection is resolved FIRST — every statement
    // of the tx's own database (an unnamed one, or one naming that database) on the SAME conn (the per-execution ownership the concurrent-tx
    // fix depends on); one naming a DIFFERENT database is rejected below. The tx pin is a per-scope fact
    // only the ctx's ALS holds, so it is resolved HERE, before the pool-selection steps.
    const pinned = currentPinnedAsyncConnection(this);
    if (pinned !== undefined) {
      // A statement that names a DIFFERENT database than the transaction opened on cannot be honored on
      // the pinned connection — a transaction is ONE connection on ONE database — so it is LOUD rather
      // than silently executed against the transaction's database (#217). An unnamed statement, and one
      // naming the SAME database, run on the pin exactly as before.
      assertTxDbAgrees(intent.db, pinned.db);
      return pinned.conn;
    }
    // STEPS 2-4 (§3): named-DB → reader/writer split → withWriter. `resolvePool`
    // returns WHICH pool serves this intent; the statement runs on the request's connection of that
    // pool, after the request's statements ahead of it (after the end of the request, on a connection
    // of its own). Outside any request scope it is an `SqlOutsideScopeError`.
    const table = requestConnectionTable();
    const pool = resolvePool(intent, this.routing);
    const source = this.sourceOf(pool, intent.db);
    const resend = intent.resend;
    return {
      execute: (sql, params, as) => table.statement(pool, source, sql, (c) => c.execute(sql, params, as), resend),
      run: (sql, params) => table.statement(pool, source, sql, (c) => c.run(sql, params)),
    };
  }

  // @implements RW-1
  withConnection(_conn: AsyncConnection, _tx: boolean): AsyncExecutionContext {
    // Deriving a tx-scoped ctx pins the connection via the ALS run in withTransactionAsync (not by
    // mutating this object); the derived ctx shares the routing + middleware and is never used to
    // acquire (the ALS-pinned connection is what `connectionFor` returns for every statement of the tx's own database).
    return this;
  }

  // @implements TX-9
  inTransaction(): boolean {
    return currentPinnedAsyncConnection(this) !== undefined;
  }

  /**
   * The WRITER pool of the connection a transaction runs against (so `withTransactionAsync` acquires
   * the tx's owned connection from the right pool). A transaction is a write ⇒ the writer pool of the
   * named connection (`intent.db`). Absent `db` ⇒ the default connection's writer.
   *
   * It is the request's connection of that writer pool: `acquire` holds it for the transaction (after
   * the request's statements ahead of it) and runs the transaction's statements on it one at a time;
   * `release` ends the hold, and `destroy` drops the connection so the next statement takes a new one.
   * After the end of the request, `acquire` takes a connection of its own. Outside any request scope it
   * is an `SqlOutsideScopeError`.
   */
  // @implements RW-1, REQ-2, REQ-3, MDB-1, GEN-6
  connectionPoolFor(intent: StatementIntent = { write: true }): AsyncConnectionPool {
    const pair = this.routing.registry.pairFor(intent.db);
    const table = requestConnectionTable();
    const pool = table.route(pair, pair.reader, pair.writer, true);
    return heldConnectionPool(table, pool, this.sourceOf(pool, intent.db));
  }

  /** How the request's connection of `pool` (a pool of connection `db`) is taken and given back. */
  // @implements REQ-2, TX-8, TX-11, CONF-8
  private sourceOf(pool: AsyncConnectionPool, db: string | undefined): ConnectionSource<AsyncConnection> {
    this.sources ??= new WeakMap();
    let source = this.sources.get(pool);
    if (source === undefined) {
      const plain = {
        open: () => pool.acquire(),
        close: (conn: AsyncConnection, destroy: boolean) => pool.release(conn, destroy),
        waitMillis: this.routing.registry.pairFor(db).connectTimeoutMillis,
      };
      // at most the default `retryLimit` connections are checked
      source = { ...plain, checked: { ...plain, open: () => acquireProbed(pool, resolveTxOptions().retryLimit) } };
      this.sources.set(pool, source);
    }
    return source;
  }

  /** The default connection's writer pool (backward-compat accessor for the single-DB tx path). */
  // @implements RW-1
  get connectionPool(): AsyncConnectionPool {
    return this.routing.registry.pairFor(undefined).writer;
  }

  /**
   * Run `fn` with the reads of database `db` on this context pinned to its writer ({@link scopeWithWriter}):
   * the reads of the other databases keep their own routing. Absent `db` ⇒ the default connection.
   */
  // @implements RW-3, MDB-1
  withWriter<R>(fn: () => Promise<R>, db?: string): Promise<R> {
    return scopeWithWriter(fn, this.routing.registry.pairFor(db));
  }
}

/** Narrow the {@link PooledAsyncContext} ctor arg: is it a {@link RoutingConfig} (vs. a bare pool)? */
// @implements RW-1
function isRoutingConfig(x: AsyncConnectionPool | RoutingConfig): x is RoutingConfig {
  return typeof x === 'object' && x !== null && 'registry' in x;
}

/** Take a connection of `pool` that passes the `SELECT 1` probe ({@link acquireCheckedConnection}). */
// @implements TX-8, TX-11
function acquireProbed(pool: AsyncConnectionPool, attempts: number): Promise<AsyncConnection> {
  return acquireCheckedConnection(() => pool.acquire(), (c, probe) => c.execute(probe, []), (c) => pool.release(c, true), attempts);
}

/**
 * The request's connection of `pool` as the {@link AsyncConnectionPool} a transaction takes its
 * connection from ({@link PooledAsyncContext.connectionPoolFor}): `acquire` holds the connection in
 * `table`, `release` ends the hold (`destroy` ⇒ the connection is dropped from the table).
 */
// @implements REQ-2
function heldConnectionPool(table: ConnectionTable, pool: AsyncConnectionPool, source: ConnectionSource<AsyncConnection>): AsyncConnectionPool {
  return {
    acquire: async () => new HeldTxConnection(await table.hold(pool, source), pool),
    async release(conn, destroy) {
      if (conn instanceof HeldTxConnection) await conn.held.release(destroy === true);
    },
  };
}

/** The connection a transaction holds: its statements run on it one at a time. */
// @implements REQ-2
class HeldTxConnection implements AsyncConnection {
  readonly transactionEnded?: (error: unknown) => Promise<boolean>;
  readonly commitsFirst?: boolean;

  // @implements REQ-2
  constructor(readonly held: HeldConnection<AsyncConnection>, readonly pool: AsyncConnectionPool) {
    const ended = held.conn.transactionEnded;
    this.commitsFirst = held.conn.commitsFirst;
    if (ended !== undefined) this.transactionEnded = (error) => held.serial(async (c) => ended.call(c, error));
  }

  // @implements TX-10-3
  inTransaction(): boolean | undefined {
    return this.held.conn.inTransaction?.();
  }

  // @implements TX-7
  get kept(): unknown {
    return this.held.kept;
  }

  // @implements REQ-2
  execute(sql: string, params: readonly unknown[], as?: ReadAs): Promise<Rows> {
    return this.held.serial((c) => c.execute(sql, params, as));
  }

  // @implements REQ-2
  run(sql: string, params: readonly unknown[]): Promise<RunInfo> {
    return this.held.serial((c) => c.run(sql, params));
  }
}

/**
 * Run `fn` inside the ALS scope with `conn` pinned as the ambient tx connection (§3), together with
 * `db` — the connection NAME the transaction opened on. Every `connectionFor` inside `fn` (async
 * boundaries included) returns `conn` for a statement of the tx's own database — an unnamed one, or
 * one naming `db`; one naming a DIFFERENT database is REJECTED there (`assertTxDbAgrees`), because a
 * transaction is ONE connection on ONE database. This is the TS per-execution ownership mechanism
 * (v1 `DBModel.ts` `txContext.run`); the native ports use
 * task-local (rust) / `context.Context` (go) / contextvars (py) / an explicit arg (php) for the
 * SAME effect.
 */
// @implements RW-1, MDB-1
export function runWithPinnedAsyncConnection<R>(owner: AsyncExecutionContext, pin: PinnedTx, fn: () => Promise<R>): Promise<R> {
  const run = (): Promise<R> => asyncCtxStore.run(new Map(asyncCtxStore.getStore()).set(owner, pin), fn);
  return pin.opened instanceof HeldTxConnection ? runHolding(pin.opened.pool, run) : run();
}

/**
 * The transaction pinned in the CURRENT async scope — its owned connection AND the connection NAME it
 * opened on ({@link PinnedTx}) — or `undefined` if not inside a transaction.
 * {@link withTransactionAsync} reads this to detect a NESTED transaction (an inner
 * `withTransactionAsync` running inside an outer's ALS scope joins the outer instead of opening a
 * new physical transaction), and `connectionFor` reads the name to reject a statement that names a
 * DIFFERENT database than the transaction opened on. The native ports read their task-local /
 * contextvar / `context.Context` for the SAME nested detection.
 */
// @implements TX-10-2, MDB-1
export function currentPinnedAsyncConnection(owner: AsyncExecutionContext): PinnedTx | undefined {
  return asyncCtxStore.getStore()?.get(owner);
}

// ── The async per-execution-ownership transaction (§3) — the concurrent-tx fix ─

/** By given connection: the holder's receiver of whether {@link withTransactionAsync} left the connection in an unknown state. */
// @implements TX-7, TX-7-2
const givenConnectionOutcomes = new WeakMap<AsyncConnection, (broken: boolean) => void>();

/**
 * Have `report` receive, after each attempt of a transaction given `conn`, whether the attempt left `conn`
 * in an unknown state (the same decision that destroys an owned connection). The transaction still does
 * not release a given connection; its holder applies the last decision when it gives the connection back.
 */
// @implements TX-7, TX-7-2
export function reportGivenConnectionOutcome(conn: AsyncConnection, report: (broken: boolean) => void): void {
  givenConnectionOutcomes.set(conn, report);
}

/**
 * Run a transaction with **per-execution connection ownership** (§3, the concurrent-tx fix) plus the
 * full Phase B tx-completeness contract (#81): isolation level, nested-tx join, rollbackOnly, and
 * whole-tx retry with per-attempt connection acquisition.
 *
 * **Per attempt** (up to `retryLimit`):
 *   1. acquire ONE fresh connection from the pool (a retry after a connection error thus RECONNECTS, and
 *      takes only a connection that passed a `SELECT 1` probe — {@link acquireCheckedConnection});
 *   2. pin it into the ALS ctx (`runWithPinnedAsyncConnection`) so EVERY statement `fn` issues
 *      of the tx's own database resolves THAT connection — never a fresh pooled one, and a statement
 *      naming a DIFFERENT database is rejected instead;
 *   3. issue the isolation-aware BEGIN ({@link beginStatements}: PG `BEGIN ISOLATION LEVEL …`;
 *      MySQL a preceding `SET TRANSACTION ISOLATION LEVEL …` then `BEGIN`). The connection of the request may have
 *      broken while it was not used: a BEGIN that fails with a connection error is run once more on another one, whatever
 *      the retry options are, since nothing was sent before it;
 *   4. run `fn(txCtx)` → `COMMIT` (or `ROLLBACK` if `rollbackOnly`, still returning the body result). The
 *      statements of step 3, the COMMIT and the ROLLBACK pass the `execute` hooks of the middlewares;
 *   5. on a body/commit error `ROLLBACK` and either RETRY (retryable error + attempts remain, with
 *      exponential backoff `retryDuration·2^(k-1)`) or re-raise;
 *   6. release the connection back to the pool (DESTROYED if the ROLLBACK itself failed, or the whole
 *      tx errored non-cleanly — a poisoned connection must not re-enter the pool).
 *
 * **Nested**: if a tx-owned connection is ALREADY pinned in the ALS (an outer `withTransactionAsync`
 * on this async chain), the inner call JOINS the outer — it runs `fn` directly on the outer's ctx
 * with NO new BEGIN/COMMIT/acquire, so the whole nested body is one physical transaction (an inner
 * error propagates and rolls back the WHOLE tx). Mirrors v1 `DBModel.transaction` :2794-2797.
 *
 * Concurrent (non-nested) `withTransactionAsync` calls of different requests each run on their own
 * request's connection and pin it in their OWN ALS scope, so their writes never cross-talk — the
 * isolation the shared-slot model violates; those of one request run one after the other on the
 * request's connection. Outside any request scope a transaction is a request scope of its own.
 */
// @implements TX-1, TX-2, TX-3, TX-4, TX-7, TX-7-1, TX-10, TX-10-1, TX-10-2, TX-11, TX-13, REQ-1, RW-2, MW-1-1
export async function withTransactionAsync<R>(
  ctx: PooledAsyncContext,
  fn: (txCtx: AsyncExecutionContext) => Promise<R>,
  opts: TransactionOptions = {},
  dialect: Dialect = 'postgres',
  isConnectionError: (e: Error) => boolean = defaultIsConnectionError,
  connection?: string,
): Promise<R> {
  // Outside any request scope the transaction is a request scope of its own (its connection is given
  // back when it settles).
  if (currentRequestScope() === undefined) return openRequestScope(() => withTransactionAsync(ctx, fn, opts, dialect, isConnectionError, connection));
  // NESTED-TX JOIN (§ mirror v1 :2794): already inside a tx on this async chain ⇒ join the outer.
  // No new connection, no BEGIN/COMMIT — the inner body is part of the outer physical transaction. One that
  // names another database is refused.
  const outer = currentPinnedAsyncConnection(ctx);
  if (outer !== undefined) {
    assertTxDbAgrees(connection, outer.db);
    // A given connection must be the outer transaction's own (else an error, never silently ignored).
    assertNestedConnection(opts.connection, outer.opened);
    // Reuse the outer's ctx (`connectionFor` already returns the pinned conn for every statement
    // of the tx's own database). Isolation/retry/
    // rollbackOnly options on a NESTED call are ignored — the outer transaction owns them.
    return fn(ctx.withConnection(outer.conn, true));
  }

  const resolved = resolveTxOptions(opts);
  const begins = beginStatements(dialect, resolved.isolation);
  // Named-DB routing (§3-4): a transaction is a write ⇒ acquire from the WRITER pool of the target
  // connection (`connection` name, or the default). Single-DB ⇒ the one default writer pool.
  const pool = ctx.connectionPoolFor({ write: true, ...(connection !== undefined ? { db: connection } : {}) });

  let attempt = 0;
  // Set when the previous attempt failed with a connection error: the pool may still hold dead
  // connections, so this attempt runs only on a connection that passed a probe (at most retryLimit tried, and two: the one that broke may be there still).
  let afterConnectionError = false;
  let replaced = false;
  for (;;) {
    attempt++;
    // A failure to acquire the connection is this attempt's failure (the go / rust / python / php
    // transaction retry decides it the same way). A given connection is released by whoever acquired it,
    // never here.
    const acquired: { conn: AsyncConnection } | { error: unknown } = await (opts.connection !== undefined
      ? Promise.resolve(opts.connection)
      : afterConnectionError
        ? acquireProbed(pool, Math.max(resolved.retryLimit, 2))
        : pool.acquire()
    ).then(async (conn): Promise<{ conn: AsyncConnection }> => {
      try {
        assertNoneBegun(conn);
      } catch (error) {
        if (opts.connection === undefined) await pool.release(conn, false);
        throw error;
      }
      return { conn };
    }).catch((error: unknown) => ({ error }));

    let committing = false;
    let committed = false;
    let begun = true;
    let attemptResult: { ok: true; value: R } | { ok: false; error: unknown };
    if ('error' in acquired) {
      attemptResult = { ok: false, error: acquired.error };
    } else {
      const { conn } = acquired;
      const txCtx = ctx.withConnection(conn, true);

      // One attempt: BEGIN…body…COMMIT/ROLLBACK on the pinned conn. Returns `{ ok, value }` on success
      // or `{ ok:false, error }` on failure — so the release + retry decision happens OUTSIDE the ALS
      // run and the connection is released EXACTLY once per attempt.
      // The body sees the connection only through this pin; it is CLOSED when the body settles, so a
      // statement started in the body but reaching the connection later (or after the connection was
      // returned to the pool) is rejected instead of being sent. The isolation SET before a BEGIN, the BEGIN, the
      // COMMIT and the ROLLBACK are not statements of the application: they go to `conn` itself, past the pin,
      // through the `execute` hooks of the middlewares (`control`).
      const control = new TransactionControl<RunInfo>((s, p = []) => conn.run(s, p), () => (ctx.middleware.isEmpty ? undefined : (s, send) => ctx.middleware.wrap<Promise<unknown>>(s, [], send, true)), () => dialect === 'mysql');
      const guard = createTransactionGuard(ctx.logger, conn, control);
      const pinned: AsyncConnection = {
        execute: (sql, params, as) => {
          // After a failure, what a COMMIT did is in its answer, which `execute` does not give
          if (guard.failure() !== undefined && isCommit(sql)) return guard.run(sql, () => conn.run(sql, params)).then(() => []);
          return guard.run(sql, () => conn.execute(sql, params, as));
        },
        run: (sql, params) => guard.run(sql, () => conn.run(sql, params)),
      };
      attemptResult = await runWithPinnedAsyncConnection(ctx, { conn: pinned, db: connection ?? null, opened: conn }, async (): Promise<{ ok: true; value: R } | { ok: false; error: unknown }> => {
        try {
          await control.begin(begins);
          const r = await guard.settle(() => fn(txCtx));
          // rollbackOnly (dry-run): ROLLBACK but still return the body result — no committed change.
          if (resolved.rollbackOnly) await control.rollback();
          else {
            guard.assertOpen();
            committing = true;
            await control.commit(guard.failure());
          }
          return { ok: true, value: r };
        } catch (error) {
          await control.undo();
          return { ok: false, error };
        }
      });

      // A connection in an unknown state is destroyed, so a retry (and the request's next statement) takes
      // a fresh one: after a connection error, a failed BEGIN, a failed ROLLBACK, or a statement left
      // unfinished when the body settled (TransactionClosedError). After a clean ROLLBACK of a failed
      // statement, and after a commit, the connection is kept.
      committed = control.committed;
      begun = control.begun;
      const broken = control.open || (!attemptResult.ok && (!control.begun || attemptResult.error instanceof TransactionClosedError || (attemptResult.error instanceof Error && isConnectionError(attemptResult.error))));
      if (opts.connection === undefined) await pool.release(conn, broken);
      else givenConnectionOutcomes.get(conn)?.(broken);
    }

    if (attemptResult.ok) return attemptResult.value;

    const error: unknown = attemptResult.error;
    if (!begun && !replaced && opts.connection === undefined && error instanceof Error && isConnectionError(error)) {
      replaced = afterConnectionError = true;
      attempt--;
      continue;
    }
    // A connection error at COMMIT leaves the outcome unknown (the server may have committed before the
    // response was lost): re-running the body could write twice, so it is thrown, not retried.
    // On a given connection a connection error is thrown too: a new connection cannot be taken.
    const unretried = isUnretriedConnectionError(error, { committing, givenConnection: opts.connection !== undefined }, isConnectionError);
    if (resolved.retryOnError && attempt < resolved.retryLimit && !committed && !unretried && isRetryableTxError(error, isConnectionError)) {
      afterConnectionError = error instanceof Error && isConnectionError(error);
      await sleep(resolved.retryDuration * Math.pow(2, attempt - 1));
      continue; // RETRY the whole transaction on a fresh connection
    }
    throw error;
  }
}

// ── The PUBLIC user-controlled transaction boundary (§ Phase B-core / #86) ─────

/**
 * **The public user-controlled transaction boundary** (#86) — the REAL transaction feature v2 was
 * missing. `transaction(ctx, fn, options?)` opens ONE boundary the caller wraps around MULTIPLE
 * arbitrary operations so they commit or roll back TOGETHER:
 *
 * ```ts
 * await transaction(ctx, async () => {
 *   await A.create(...);   // ← every op inside joins this ONE boundary:
 *   await B.update(...);   //    one connection, one BEGIN…COMMIT, all-or-nothing.
 * }, { isolation: 'serializable' });
 * ```
 *
 * ## What it does (v1 `DBModel.transaction` :2787 parity, on the SCP seam)
 *
 * It acquires ONE pooled connection, issues the isolation-aware `BEGIN`
 * ({@link import('./tx-options').beginStatements}), PINS that connection into the ALS ctx, runs
 * `fn`, then `COMMIT` (or `ROLLBACK` on a body error / `options.rollbackOnly`), with the #81 retry
 * loop (deadlock / serialization / connection error) wrapped around the WHOLE boundary. It is a thin
 * façade over {@link withTransactionAsync}: the ONE mechanism — the same acquire → pin → BEGIN →
 * body → COMMIT/ROLLBACK → release + retry — powers both.
 *
 * ## The ambient-tx JOIN — how operations participate (the core #86 fix)
 *
 * `fn` takes NO connection argument. Instead the pinned connection lives in the ALS
 * ({@link currentPinnedAsyncConnection}). Every operation `fn` issues — a write or a read via the async seam —
 * detects that ambient pinned connection and runs its statements on THAT connection **without opening
 * its own BEGIN/COMMIT** (`withTransactionAsync`'s nested-join, :495). So N operations inside one
 * `transaction(fn)` produce exactly ONE BEGIN + ONE COMMIT on ONE connection. Outside a
 * `transaction(fn)` the ambient pin is absent, so a bare write sees
 * no ambient tx and the write=tx guard fires ({@link WriteOutsideTransactionError}).
 *
 * NESTED `transaction()` joins the outer (one physical BEGIN/COMMIT; an inner error rolls back the
 * WHOLE tx) — again via `withTransactionAsync`'s nested-join. Isolation/retry/rollbackOnly options on
 * a nested call are ignored (the outer owns them). This is the API REFERENCE the native ports
 * (#82-85) mirror.
 */
// @implements TX-10, TX-10-2, MDB-1
export function transaction<R>(
  ctx: PooledAsyncContext,
  fn: () => Promise<R>,
  options: TransactionOptions = {},
  dialect: Dialect = 'postgres',
  isConnectionError: (e: Error) => boolean = defaultIsConnectionError,
  connection?: string,
): Promise<R> {
  // The boundary is `withTransactionAsync` with a body that ignores the tx ctx — ambient operations
  // resolve the pinned connection through the ALS, not an explicit arg (v1 `txContext.run(func)`).
  // `connection` (Phase C-2) routes the tx to a NAMED connection's writer pool (default when absent).
  return withTransactionAsync(ctx, () => fn(), options, dialect, isConnectionError, connection);
}

/**
 * **The SYNC transaction boundary (#141)** — the sync twin of {@link withTransactionAsync} for the
 * in-process better-sqlite3 runtime. Pins ONE connection for the whole transaction (BEGIN…COMMIT on
 * the same conn — the per-execution ownership the async path gets from the pool), issues the
 * isolation-aware `BEGIN` ({@link beginStatements}), runs `fn(txCtx)`, then COMMITs or
 * ROLLBACKs by the body's signal:
 *   - `{ commit: true, value }`  → `COMMIT`, return `value`;
 *   - `{ commit: false, value }` → `ROLLBACK`, return `value` (a gate short-circuit / rollbackOnly —
 *     no committed change, but the body result is still returned, e.g. the short-circuit reason);
 *   - a THROW from `fn`           → best-effort `ROLLBACK`, re-raise (the caller maps the driver error).
 *
 * Every statement `fn` issues of the tx's own database (an unnamed one, or one naming that database) resolves the pinned tx connection via
 * `connectionFor` (the tx-owned conn), so the whole body runs atomically on one connection; one naming a
 * DIFFERENT database is rejected instead of joining it. This is the boundary the write/tx leaf
 * path runs inside; BEGIN/COMMIT/ROLLBACK go to the connection itself, as {@link withTransactionAsync}'s do, and
 * the isolation SET, BEGIN, COMMIT and ROLLBACK pass the `execute` hooks of the middlewares on their way.
 */
// @implements TX-10-1, MW-1-1
export function withTransactionSync<R>(
  outer: ExecutionContext,
  fn: (txCtx: ExecutionContext) => { commit: boolean; value: R },
  dialect: Dialect = 'sqlite',
  isolation?: TransactionOptions['isolation'],
): R {
  const conn = outer.connectionFor({ write: true });
  const ctx = outer.withConnection(conn, true);
  // The transaction is open on the connection: neither a COMMIT nor a ROLLBACK ran since its BEGIN
  let open = false;
  // The isolation SET before a BEGIN, the BEGIN, the COMMIT and the ROLLBACK pass the `execute` hooks of the middlewares.
  // Did a hook pass it on? What counts is the answer of the connection, as for `TransactionControl`.
  const control = (sql: string, opens: boolean): boolean => {
    let ran: { failure?: unknown } | undefined;
    outer.middleware.wrap(sql, [], (s, p) => {
      ran = {};
      try {
        const info = conn.run(s, p);
        open = opens;
        return info;
      } catch (failure) {
        ran = { failure };
        throw failure;
      }
    }, true);
    if (ran !== undefined && 'failure' in ran) throw (ran as { failure: unknown }).failure;
    return ran !== undefined;
  };
  let withheld = false;
  try {
    // The last of the statements is the BEGIN; MySQL sends the isolation SET before it
    beginStatements(dialect, isolation).forEach((sql, i, { length }) => {
      if (!control(sql, i === length - 1)) throw notPassedOn(sql);
    });
    const r = fn(ctx);
    if (r.commit) {
      withheld = !control('COMMIT', false);
      if (withheld) throw notPassedOn('COMMIT');
    } else if (!control('ROLLBACK', false)) conn.run('ROLLBACK', []);
    return r.value;
  } catch (e) {
    // The caller is given the original failure, whatever becomes of the ROLLBACK
    for (const rollBack of [() => withheld || control('ROLLBACK', false), () => conn.run('ROLLBACK', [])]) {
      try {
        if (open) rollBack();
      } catch {
        // The next one, on the connection itself
      }
    }
    throw e;
  }
}
