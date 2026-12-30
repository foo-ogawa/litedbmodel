/**
 * litedbmodel v2 SCP — the **connection routing + config contract** (Phase C / #87).
 *
 * This module is the **API REFERENCE** for Phase C — the 4 native ports (rust #88 / go #89 / py #90
 * / php #91) mirror THIS contract exactly (config field names + defaults, the connection-registry
 * shape, `withWriter` semantics, and the `connectionFor(intent)` resolution ORDER). It builds ON the
 * Phase A {@link import('./exec-context').ExecutionContext} seam and the Phase A/B owned-connection
 * transaction runtime; it does NOT re-implement the seam — it supplies the pieces
 * {@link import('./exec-context').PooledAsyncContext.connectionFor} uses to complete its resolution.
 *
 * ## The `connectionFor(intent)` resolution order (design §3, v1 `DBModel.ts:313` parity)
 *
 * A statement's connection is resolved in THIS priority (first match wins):
 *   1. **active tx connection** — inside a transaction, the tx-owned connection (Phase A). A statement
 *      naming a DIFFERENT database than the transaction opened on is REJECTED there rather than routed
 *      ({@link assertTxDbAgrees}) — a transaction cannot span two databases.
 *   2. **writer scope** — inside a {@link withWriter} of the database, and after the request used the
 *      database's writer (to the end of the request), a READ goes to the WRITER pool (Phase C — here).
 *   3. **read=reader / write=writer** — otherwise a read goes to the reader pool, a write to the
 *      writer pool (reader/writer separation; single-pool config ⇒ reader === writer, Phase C).
 *   4. **named-DB routing** — the target pool is selected by `intent.db` (the connection NAME carried
 *      by the bundle/model metadata) against the {@link ConnectionRegistry}; absent ⇒ the DEFAULT
 *      connection. Named-DB selection happens FIRST (it picks WHICH connection's reader/writer split
 *      steps 2-3 then apply to), so the order above is really: pick the named connection, then within
 *      it apply tx-pin / writer scope / reader-writer. (Phase C, decorator-free — the routing key is
 *      config + bundle/model metadata; decorator wiring is Phase F.)
 *
 * ## Backward-compat (the hard constraint)
 *
 * Single DB, `reader === writer` (one pool), empty config, unnamed connection ⇒ BYTE-IDENTICAL to the
 * Phase A/B single-pool behavior. A {@link ConnectionRegistry} built from ONE pool routes every
 * intent to that ONE pool, and the writer scope only ever diverts to a pool that is the SAME
 * object — so nothing observable changes. The existing `new PooledAsyncContext(pool)` /
 * `new PooledAsyncContext(pool, middleware)` constructors keep working unchanged.
 */

import { PREPARES } from '../drivers/pg-statement';
import type { AsyncConnectionPool } from './exec-context';
import type { Mysql2ConnectionOptions, PostgresConnectionOptions } from '../types';
import { closeAfterRequestConnections, currentRequestScope, openRequestScope, requestConnectionTable } from '../RequestScope';

// ── The runtime config (C3) — mirrors v1 DBConfig/DBConfigOptions ──────────────

/**
 * Per-connection database config (C3) — the knobs a pool is built with. Mirrors v1
 * `DBConfig`/`DBHandler` (`src/DBHandler.ts`, `src/types.ts`): connection target + pool sizing +
 * per-statement/keepalive/session knobs. Every field is optional with a documented default; the 4
 * native ports MUST expose the SAME field names + defaults. This is a DATA contract — it describes
 * how to BUILD a pool; the actual `pg.Pool` / `mysql2.createPool` construction lives in the driver
 * adapters (`makesql/pool-executor.ts`), which read these fields.
 */
// @implements CONF-1, CONF-8, CONF-11, TX-6
export interface ConnectionConfig {
  /** Driver dialect for this connection. @default 'postgres' */
  readonly driver?: 'postgres' | 'mysql' | 'sqlite';
  /** DB host (server-based dialects). */
  readonly host?: string;
  /** DB port. */
  readonly port?: number;
  /** DB name (or file path for sqlite). */
  readonly database?: string;
  /** Username. */
  readonly user?: string;
  /** Password. */
  readonly password?: string;
  /**
   * Per-statement timeout in MILLISECONDS, enforced by the SERVER so a runaway query is aborted.
   * PG: `statement_timeout` passed to the `pg.Pool` at construction (`pgPoolFactory`; a custom
   * {@link PoolFactory} must pass it itself). MySQL: session `max_execution_time`, set once when the connection is made.
   * `0`/absent ⇒ no statement timeout (the engine default). v1 exposed this as `queryTimeout` in SECONDS
   * on the pg CLIENT (`query_timeout`); the v2 contract is server-side ms so it fires uniformly across drivers.
   * @default 0 (no timeout)
   */
  readonly queryTimeout?: number;
  /** Enable TCP keepalive on pooled connections (recommended for serverless). @default false */
  readonly keepAlive?: boolean;
  /** ms before the first keepalive probe. @default 10000 (when keepAlive) */
  readonly keepAliveInitialDelayMillis?: number;
  /** Minimum pooled connections kept warm. @default 0 */
  readonly minPool?: number;
  /** Maximum pooled connections. @default 10 */
  readonly maxPool?: number;
  /**
   * Upper bound in MILLISECONDS on getting a connection: opening a new one, and waiting for a free one
   * when the pool is at `maxPool`. `0` ⇒ no limit. @default 30000
   */
  readonly connectTimeoutMillis?: number;
  /** MILLISECONDS an unused pooled connection stays open before it is closed. @default 10000 */
  readonly idleTimeoutMillis?: number;
  /**
   * PG `search_path` (schema routing), sent in the connection startup (`pgPoolFactory`; a custom {@link PoolFactory}
   * must pass it itself).
   */
  readonly searchPath?: string;
  /**
   * MySQL connection charset, `SET NAMES <charset>`, run once when the connection is made. PG: the `pg` driver sends and reads UTF8 only, so
   * `pgPoolFactory` takes `UTF8` and fails on any other value.
   */
  readonly charset?: string;
  /**
   * PostgreSQL: whether a statement that repeats is a prepared statement of the connection, which the server parses once.
   * `false` where a pooler gives each transaction another connection.
   * @default true
   */
  readonly preparedStatements?: boolean;
  /** Options of the TypeScript `mysql2` driver; the native ports use other drivers and have no counterpart. */
  readonly mysql2?: Mysql2ConnectionOptions;
  /** TLS of a PostgreSQL connection (`pgPoolFactory`). */
  readonly postgres?: PostgresConnectionOptions;
}

/** The resolved (defaults-applied) config the pool builder consumes — no `undefined` holes on the knobs. */
// @implements CONF-8, CONF-11, TX-6
export interface ResolvedConnectionConfig {
  readonly driver: 'postgres' | 'mysql' | 'sqlite';
  readonly host?: string;
  readonly port?: number;
  readonly database?: string;
  readonly user?: string;
  readonly password?: string;
  readonly queryTimeout: number;
  readonly keepAlive: boolean;
  readonly keepAliveInitialDelayMillis: number;
  readonly minPool: number;
  readonly maxPool: number;
  readonly connectTimeoutMillis: number;
  readonly idleTimeoutMillis: number;
  readonly preparedStatements: boolean;
  readonly searchPath?: string;
  readonly charset?: string;
  readonly mysql2?: Mysql2ConnectionOptions;
  readonly postgres?: PostgresConnectionOptions;
}

/**
 * `mysql2` on another database than MySQL, and `postgres.ssl` on another than PostgreSQL, fail: no TLS setting is
 * dropped without notice.
 */
// @implements CONF-2, CONF-8
export function checkDriverSettings(config: { readonly mysql2?: unknown; readonly postgres?: { readonly ssl?: unknown } }, driver: string, what: string): void {
  if (driver !== 'mysql' && config.mysql2 != null) throw new Error(`${what}: 'mysql2' is not supported by the ${driver} driver`);
  if (driver !== 'postgres' && config.postgres?.ssl != null) throw new Error(`${what}: 'postgres.ssl' is not supported by the ${driver} driver`);
}

/**
 * Apply the C3 defaults (queryTimeout=0, keepAlive=false, minPool=0, maxPool=10,
 * connectTimeoutMillis=30000, idleTimeoutMillis=10000).
 */
// @implements CONF-1, CONF-8, CONF-11, TX-6
export function resolveConnectionConfig(config: ConnectionConfig = {}): ResolvedConnectionConfig {
  return {
    driver: config.driver ?? 'postgres',
    ...(config.host !== undefined ? { host: config.host } : {}),
    ...(config.port !== undefined ? { port: config.port } : {}),
    ...(config.database !== undefined ? { database: config.database } : {}),
    ...(config.user !== undefined ? { user: config.user } : {}),
    ...(config.password !== undefined ? { password: config.password } : {}),
    queryTimeout: config.queryTimeout ?? 0,
    keepAlive: config.keepAlive ?? false,
    keepAliveInitialDelayMillis: config.keepAliveInitialDelayMillis ?? 10000,
    minPool: config.minPool ?? 0,
    maxPool: config.maxPool ?? 10,
    connectTimeoutMillis: config.connectTimeoutMillis ?? 30000,
    idleTimeoutMillis: config.idleTimeoutMillis ?? 10000,
    preparedStatements: config.preparedStatements ?? PREPARES,
    ...(config.searchPath !== undefined ? { searchPath: config.searchPath } : {}),
    ...(config.charset !== undefined ? { charset: config.charset } : {}),
    ...(config.mysql2 !== undefined ? { mysql2: config.mysql2 } : {}),
    ...(config.postgres !== undefined ? { postgres: config.postgres } : {}),
  };
}

/**
 * The SESSION statements a connection runs to honor a {@link ResolvedConnectionConfig}: once, in order, when the
 * connection is made (`mysqlPoolFactory` and the v1 MySQL driver, through `takeMysqlConnection`; a custom
 * {@link PoolFactory} must run them itself). Nothing is run when the connection is borrowed or given back. This is
 * the per-dialect mapping the port agents mirror; it is pure (no connection contact) so it is testable in isolation:
 *
 *   - **charset**: MySQL `SET NAMES <charset>`.
 *   - **statement timeout** (`queryTimeout` > 0): MySQL `SET SESSION max_execution_time = <ms>`
 *     (server-side, ms). PG has none here: its `statement_timeout` is a `pg.Pool` option set at pool
 *     construction (`pgPoolFactory`).
 *
 * PG has no session statement: its `search_path` is sent in the connection startup and its encoding is the `pg`
 * driver's UTF8 (`pgConnectionOptions`).
 *
 * A key with no value emits nothing (⇒ empty array for an all-default config ⇒ the session is
 * untouched, backward-compatible). sqlite has no server session ⇒ empty.
 */
// @implements CONF-8, TX-6
export function sessionStatements(config: ResolvedConnectionConfig): readonly string[] {
  const out: string[] = [];
  const dialect = config.driver;
  if (dialect === 'sqlite') return out;
  if (config.charset !== undefined && dialect === 'mysql') out.push(`SET NAMES ${config.charset}`);
  if (config.queryTimeout > 0 && dialect === 'mysql') {
    out.push(`SET SESSION max_execution_time = ${config.queryTimeout}`);
  }
  return out;
}

// ── Reader/writer pool pair (C1) ───────────────────────────────────────────────

/**
 * A reader/writer pool PAIR for ONE named connection (C1). `reader` serves read-intent statements;
 * `writer` serves write-intent statements, `withWriter` reads, and the reads after the request used the writer. When a
 * connection has no separate replica, `reader === writer` is the SAME pool object — reader/writer
 * routing then always lands on that one pool (the single-pool backward-compat case).
 */
// @implements RW-1, CONF-8
export interface ReaderWriterPools {
  readonly reader: AsyncConnectionPool;
  readonly writer: AsyncConnectionPool;
  /**
   * The pools' bound in MILLISECONDS on the wait for a connection ({@link ConnectionConfig.connectTimeoutMillis}).
   * Inside a request scope a statement waits at most this long for its turn on the request's connection.
   * Absent or `0` ⇒ no bound.
   */
  readonly connectTimeoutMillis?: number;
}

/** Build a {@link ReaderWriterPools} where reader === writer (single-pool, backward-compat). */
// @implements RW-1
export function singlePoolPair(pool: AsyncConnectionPool): ReaderWriterPools {
  return { reader: pool, writer: pool };
}

/** Build a {@link ReaderWriterPools} from a distinct reader + writer pool (reader/writer separation). */
// @implements RW-1
export function readerWriterPair(reader: AsyncConnectionPool, writer: AsyncConnectionPool): ReaderWriterPools {
  return { reader, writer };
}

// ── The connection registry (C2) — name → reader/writer pools ──────────────────

/** The reserved name of the DEFAULT (unnamed) connection. An `intent.db` of `undefined` uses this. */
// @implements MDB-1, GEN-6
export const DEFAULT_CONNECTION = 'default';

/**
 * Reject a statement that NAMES a database on a context that holds NO connection registry (the single
 * -connection / non-routed contexts: the TS `BasicContext`, and each language's `for_driver` twin). The
 * companion of {@link ConnectionRegistry.pairFor}'s unknown-name throw, and for the same reason: a name
 * that cannot be resolved must be LOUD, because the alternative is running the statement against
 * whatever single connection the context happens to hold — a DIFFERENT database than the statement's
 * model declares. That silent substitution is the defect named-DB lowering closes (#217), and a
 * single-DB deployment is exactly where it would go unnoticed.
 *
 * `undefined`/`null` (the default connection) passes — that IS the single-connection case.
 */
// @implements MDB-1, GEN-6
export function assertRoutableNamedDb(db: string | undefined | null, contextDescription: string): void {
  if (effectiveConnection(db) === DEFAULT_CONNECTION) return;
  throw new Error(
    `scp connection routing: a statement names connection '${db}', but it is executing on ` +
      `${contextDescription} — there is no connection registry to resolve the name against. Build the ` +
      `context from a RoutingConfig (setConfig/ConnectionRegistry), or drop the connection tag on the model.`,
  );
}

/** A connection name reduced to its effective identity: unnamed ⇒ {@link DEFAULT_CONNECTION}. */
// @implements MDB-1, GEN-6
function effectiveConnection(db: string | undefined | null): string {
  return db === undefined || db === null ? DEFAULT_CONNECTION : db;
}

/**
 * Reject a statement whose named database is NOT the one the active transaction opened on.
 *
 * A transaction is ONE connection on ONE database: a statement that names a DIFFERENT database cannot
 * be executed atomically with it, in any language, by any amount of routing. So there are exactly two
 * possible behaviors and no third — run it on the transaction's database (silently the WRONG one), or
 * refuse. The first is the silent default §7 forbids, and it is what the tx pin did: the pin is resolved
 * BEFORE routing (it must be — per-execution ownership depends on it), so `intent.db` was dropped
 * unread and even an UNREGISTERED name never surfaced.
 *
 * `txDb` is the transaction's own connection name, which every language's tx-scoped ctx carries (the go /
 * python / rust `connection` field, the php `RoutingExecutionContext`'s, the TS ALS pin's). An UNNAMED
 * statement agrees with any transaction — that is the ordinary in-body statement, and it is the shape
 * every named-DB tx gate pins (a tx on `B` runs its body on `B`). A statement naming the SAME database
 * agrees too, and runs on the pin.
 */
// @implements MDB-1, GEN-6
export function assertTxDbAgrees(db: string | undefined | null, txDb: string | undefined | null): void {
  if (db === undefined || db === null) return; // an unnamed statement belongs to whatever the tx pinned
  const want = effectiveConnection(db);
  const open = effectiveConnection(txDb);
  if (want === open) return;
  throw new Error(
    `scp connection routing: a statement names connection '${want}', but it is executing inside a ` +
      `transaction opened on '${open}' — a transaction is ONE connection on ONE database, so the two ` +
      `cannot both be honored. Open the transaction on '${want}', or issue the statement outside it.`,
  );
}

/**
 * The multi-DB connection registry (C2): a map from a connection NAME → its {@link ReaderWriterPools}.
 * `connectionFor(intent)` selects the pair by `intent.db` (the connection name the bundle/model
 * metadata carries — decorator-free, from config + metadata; decorator wiring is Phase F), falling
 * back to {@link DEFAULT_CONNECTION} when unnamed. Selecting a name that was never registered is a
 * LOUD error (a real wiring bug — never a silent default fallback, which would run a query on the
 * wrong DB; mirrors the V0 cross-DB relation registry's loud-fail policy).
 *
 * A single-DB deployment registers exactly one connection under {@link DEFAULT_CONNECTION} with
 * `reader === writer` ⇒ every intent routes to that one pool ⇒ byte-identical to Phase A/B.
 */
// @implements MDB-1, GEN-6
export class ConnectionRegistry {
  /** name → reader/writer pools. */
  private readonly connections: Map<string, ReaderWriterPools>;

  // @implements MDB-1
  constructor(connections: ReadonlyMap<string, ReaderWriterPools>) {
    this.connections = new Map(connections);
  }

  /**
   * Build a registry from ONE pool as the default connection (reader === writer). This is the
   * backward-compat path: {@link import('./exec-context').PooledAsyncContext} built from a single
   * pool wraps it here so its `connectionFor` routes every intent to that one pool.
   */
  // @implements RW-1
  static singleDefault(pool: AsyncConnectionPool): ConnectionRegistry {
    return new ConnectionRegistry(new Map([[DEFAULT_CONNECTION, singlePoolPair(pool)]]));
  }

  /** The reader/writer pair for `name` (or {@link DEFAULT_CONNECTION} when `undefined`). Loud on a missing name. */
  // @implements MDB-1, GEN-6
  pairFor(name: string | undefined): ReaderWriterPools {
    const key = effectiveConnection(name);
    const pair = this.connections.get(key);
    if (pair === undefined) {
      const known = [...this.connections.keys()].map((k) => `'${k}'`).join(', ');
      throw new Error(
        `scp connection routing: no connection registered under name '${key}' ` +
          `(known: ${known || '<none>'}). Register it via setConfig/ConnectionRegistry, or drop the ` +
          `connection tag on the bundle/model.`,
      );
    }
    return pair;
  }

  /** The registered connection names (for diagnostics / `closeAllPools`). */
  // @implements MDB-1
  names(): readonly string[] {
    return [...this.connections.keys()];
  }
}

/** Incremental {@link ConnectionRegistry} builder (name → pools). */
// @implements MDB-1
export class ConnectionRegistryBuilder {
  private readonly connections = new Map<string, ReaderWriterPools>();

  /** Register `name` → its reader/writer pools (chainable). Re-adding a name overwrites it. */
  // @implements MDB-1
  add(name: string, pools: ReaderWriterPools): this {
    this.connections.set(name, pools);
    return this;
  }

  /** Finalize into an immutable {@link ConnectionRegistry}. */
  // @implements MDB-1
  build(): ConnectionRegistry {
    if (this.connections.size === 0) {
      throw new Error('scp connection routing: ConnectionRegistry must have at least the default connection');
    }
    return new ConnectionRegistry(this.connections);
  }
}

// ── withWriter (C1) ────────────────────────────────────────────────────────────

import { AsyncSlot } from '../AsyncSlot';

/** Ambient "route reads to the writer" marker (mirror v1 `withWriter` writer context): the databases (reader/writer pairs) whose reads go to the writer. */
// @implements RW-3
const writerScopeStore = new AsyncSlot<ReadonlySet<ReaderWriterPools>>();

/** True if the current async scope is inside a {@link withWriter} scope of the database `pair`. */
// @implements RW-3
export function inWriterScope(pair: ReaderWriterPools): boolean {
  return writerScopeStore.getStore()?.has(pair) === true;
}

/**
 * Run `fn` with the reads of the database `pair` pinned to its WRITER pool (mirror v1 `DBModel.withWriter`):
 * every read `fn` issues on that database resolves its writer pool (read-your-writes without replication
 * lag); the reads of the other databases keep their own routing. Because this ALSO enters a
 * {@link import('./tx-options').withReadOnly} scope, ANY write inside `fn` throws
 * {@link import('../types').WriteInReadOnlyContextError}. Nested `withWriter` of the same database is
 * idempotent (already in its writer scope ⇒ just run `fn`). Inside a transaction the tx-owned connection
 * already wins in `connectionFor`, so a `withWriter` there is a no-op on routing (matches v1 :2941).
 * Without `pair` (a context without routing) only the request scope and the read-only scope apply.
 *
 * @param fn the read-your-writes scope body.
 * @param pair the database whose reads go to its writer.
 */
// @implements RW-3, REQ-1
export function withWriter<R>(fn: () => Promise<R>, pair?: ReaderWriterPools): Promise<R> {
  // Outside any request scope withWriter is a request scope of its own.
  if (currentRequestScope() === undefined) return openRequestScope(() => withWriter(fn, pair));
  const scope = writerScopeStore.getStore();
  if (pair === undefined || scope?.has(pair) === true) return scope !== undefined ? fn() : withReadOnlyAsync(fn);
  // Enter BOTH the writer-routing marker and the read-only (write-reject) marker — v1's single
  // writerContext is both. `withReadOnly` (tx-options) owns the write-reject half.
  return writerScopeStore.run(new Set(scope).add(pair), () => withReadOnlyAsync(fn));
}

// ── The routing options a PooledAsyncContext carries (C1+C2+C3) ────────────────

/**
 * The routing configuration a {@link import('./exec-context').PooledAsyncContext} carries to complete
 * its `connectionFor(intent)` resolution (steps 2-4): the multi-DB {@link ConnectionRegistry}. Absent ⇒
 * the ctx falls back to its single default pool — the byte-identical Phase A/B path.
 */
// @implements RW-1, RW-2, MDB-1
export interface RoutingConfig {
  readonly registry: ConnectionRegistry;
}

// ── The core resolution (steps 2-4) — the ONE routing function the ports mirror ─

/**
 * Resolve WHICH pool serves a statement given its {@link import('./exec-context').StatementIntent}
 * and the routing config — the completion of `connectionFor`'s steps 2-4 (step 1, the tx-pin, is
 * handled by the ctx BEFORE calling this, since only the ctx holds the ALS pin). The order:
 *
 *   1. **named-DB** (`intent.db`) selects the {@link ReaderWriterPools} pair (loud on unknown name).
 *   2. within that pair: a WRITE ⇒ the writer pool.
 *   3. a READ in a {@link withWriter} scope of that pair ⇒ the writer pool (read-your-writes).
 *   4. otherwise a READ ⇒ the reader pool.
 *
 * Once a statement of the current request went to the pair's writer by these steps, every later
 * statement of the request on that pair goes to the writer too, to the end of the request; the next
 * request starts on the reader. Outside any request scope it is an `SqlOutsideScopeError`.
 *
 * Single-pool (reader === writer) ⇒ every branch returns the same pool (backward-compat).
 */
// @implements RW-1, RW-2, RW-3, REQ-3, MDB-1
export function resolvePool(intent: { readonly write: boolean; readonly db?: string }, routing: RoutingConfig): AsyncConnectionPool {
  const pair = routing.registry.pairFor(intent.db);
  // The request decides (write / withWriter of this pair ⇒ writer, and the writer after the request used it).
  return requestConnectionTable().route(pair, pair.reader, pair.writer, intent.write || inWriterScope(pair));
}

// ── setConfig / closeAllPools (C3 public surface) ──────────────────────────────

/** A pool CLOSER — closes a pool's underlying connections (pg `pool.end()` / mysql2 `pool.end()`). */
// @implements CONF-4
export type PoolCloser = () => Promise<void>;

/**
 * A driver's pool factory: BUILD a pool from a {@link ResolvedConnectionConfig}, returning the
 * {@link AsyncConnectionPool} seam adapter plus a {@link PoolCloser}. This is where the CONSTRUCTION
 * knobs — pool sizing (`minPool`/`maxPool`) + `keepAlive`/`keepAliveInitialDelayMillis` — reach the
 * real driver (`new pg.Pool({ max, keepAlive, … })` / `mysql2.createPool({ connectionLimit, … })`),
 * because those are pool-CONSTRUCTION options a pre-built pool can no longer accept.
 *
 * `buildRoutingConfig` OWNS the call to this factory with the RESOLVED config, so the configured
 * sizing/keepAlive is the SOLE source of the pool's cap — there is no second raw `new Pool({max})`
 * path. `role` lets a factory build a distinct replica pool for the reader vs. the writer (e.g. a
 * different host) while sharing the same sizing config; a factory that returns the SAME pool for both
 * roles collapses to single-pool (reader === writer).
 *
 * The module stays driver-AGNOSTIC: the factory is supplied by the peer-dep-owning caller (this file
 * imports no driver). The pool-executor adapters (`makesql/pool-executor.ts`) provide the concrete
 * pg/mysql2 factories; the port agents (#88-91) supply their language's equivalent — the SAME shape.
 */
// @implements CONF-8, RW-1
export type PoolFactory = (config: ResolvedConnectionConfig, role: 'reader' | 'writer') => { pool: AsyncConnectionPool; close: PoolCloser };

/**
 * One connection's inputs to {@link buildRoutingConfig}: its NAME (default when absent), its
 * {@link ConnectionConfig} (connection params + sizing + keepAlive + session knobs), and a
 * {@link PoolFactory} that `buildRoutingConfig` CALLS with the resolved config to construct the
 * pool(s) — so sizing/keepAlive are applied at construction and the config is the sole cap source.
 *
 * `separateWriter: true` asks the factory for a DISTINCT writer pool (reader/writer replica split);
 * otherwise the factory's reader pool is reused as the writer (single-pool, reader === writer).
 */
// @implements CONF-1, RW-1, MDB-1
export interface ConnectionSetup {
  readonly name?: string; // default connection when absent
  readonly config?: ConnectionConfig;
  /** The driver pool factory (built by `buildRoutingConfig` with the resolved config — sizing/keepAlive land here). */
  readonly poolFactory: PoolFactory;
  /** Build a distinct writer pool via the factory (replica split). Default false ⇒ reader === writer. */
  readonly separateWriter?: boolean;
}

/**
 * The C3 `setConfig` result: the {@link RoutingConfig} a {@link import('./exec-context').PooledAsyncContext}
 * runs on, plus a `close()` that shuts every constructed pool ({@link closeAllPools}). Build it from
 * one or more {@link ConnectionSetup}s (the one named `default`, or the first unnamed, is the default
 * connection).
 *
 * For each setup: resolve the config, CALL its {@link PoolFactory} to construct the pool(s) — so
 * `minPool`/`maxPool`/`keepAlive`/`keepAliveInitialDelayMillis` are applied at `new Pool()` /
 * `createPool()` time (the config is the SOLE source of the cap). The factory also applies the SESSION knobs (the MySQL
 * charset/queryTimeout, {@link sessionStatements}) once on each connection, when it is made.
 */
// @implements CONF-1, CONF-8, RW-1, MDB-1
export function buildRoutingConfig(
  setups: readonly ConnectionSetup[],
): { routing: RoutingConfig; close: PoolCloser } {
  if (setups.length === 0) throw new Error('scp setConfig: at least one connection setup is required');
  // Every setup is looked at before a pool is built.
  for (const s of setups) checkDriverSettings(s.config ?? {}, s.config?.driver ?? 'postgres', 'scp setConfig');
  const builder = new ConnectionRegistryBuilder();
  const closers: PoolCloser[] = [];
  for (const s of setups) {
    const resolved = resolveConnectionConfig(s.config);
    // CONSTRUCT the reader pool from the resolved config (sizing/keepAlive land at `new Pool()`).
    const readerBuilt = s.poolFactory(resolved, 'reader');
    closers.push(readerBuilt.close);
    const reader = readerBuilt.pool;
    let pair: ReaderWriterPools;
    if (s.separateWriter === true) {
      const writerBuilt = s.poolFactory(resolved, 'writer');
      closers.push(writerBuilt.close);
      pair = readerWriterPair(reader, writerBuilt.pool);
    } else {
      pair = singlePoolPair(reader); // reader === writer (one constructed pool)
    }
    builder.add(s.name ?? DEFAULT_CONNECTION, { ...pair, connectTimeoutMillis: resolved.connectTimeoutMillis });
  }
  const routing: RoutingConfig = { registry: builder.build() };
  return { routing, close: () => closeRouting(closers) };
}

/** Run every DISTINCT closer (deduped by identity), one after another, then throw the first failure (if any). */
// @implements CONF-4
export async function closeEach(closers: readonly PoolCloser[]): Promise<void> {
  const failures: unknown[] = [];
  for (const c of new Set(closers)) await c().catch((e: unknown) => void failures.push(e));
  if (failures.length > 0) throw failures[0];
}

/** The writer's config: what `writerConfig` leaves out, a `queryTimeout` of 0 included, is that of the main config. */
// @implements CONF-1, CONF-8
export function writerConfigOf<C extends object>(config: C, writerConfig: C): C {
  const written = Object.entries(writerConfig).filter(([key, value]) => value !== undefined && !(key === 'queryTimeout' && value === 0));
  return { ...config, ...Object.fromEntries(written) } as C;
}

/** Close every DISTINCT pool closer (deduped by identity), then throw the first failure (if any), after the current request gave its connections back. */
// @implements CONF-4
function closeRouting(closers: readonly PoolCloser[]): Promise<void> {
  return closeAfterRequestConnections(() => closeEach(closers));
}

// ── read-only async scope (bridge to tx-options withReadOnly for the async body) ─

import { withReadOnly } from './tx-options';

/**
 * Run an ASYNC `fn` inside the tx-options read-only scope. `withReadOnly` is generic over its body's
 * return, so an async body's Promise is carried through the ALS run correctly (the marker stays set
 * across the awaits inside `fn` because ALS spans the async chain). Kept here so {@link withWriter}
 * composes the write-reject half without exec-context needing to know about it.
 */
// @implements RW-3
function withReadOnlyAsync<R>(fn: () => Promise<R>): Promise<R> {
  return withReadOnly(fn);
}
