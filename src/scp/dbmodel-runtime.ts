/**
 * litedbmodel v2 SCP — the DBModel ActiveRecord ↔ SCP RUNTIME bridge (Phase F-2, epic #74, issue #105).
 *
 * The runtime glue that puts `DBModel`'s pooled execution on the Phase A-E substrate
 * (`exec-context.ts` / `connection-routing.ts` / `middleware.ts` / `tx-options.ts`): **connection wiring**
 * ({@link buildContextFromConfig}) — a v1 `DBConfig` (+ `writerConfig` / reader/writer split) → a
 * {@link PooledAsyncContext} over REAL pg / mysql2 pools (via `pgPoolFactory` / `mysqlPoolFactory` +
 * `buildRoutingConfig`) and a `close()`. This is the C3 `setConfig → ConnectionRegistry → pool` path.
 * Every statement DBModel issues goes through this ONE ctx, so routing, middleware and an ambient
 * transaction pin apply uniformly (the pin serves every statement of the tx's own database; a statement
 * naming a DIFFERENT database is rejected).
 *
 * There is NO runtime read-compile here. A read whose SHAPE is fixed is declared on the `@behavior` /
 * `@leaf` authoring surface and lowered by `bc generate`; a read whose shape is only known per request
 * (`find({where:{age:{gt:x}}})`) runs the v1 imperative builder — compile-free — and reaches the DB
 * through the SAME ctx seam via `DBModel.execute`.
 *
 * The public API + README code are UNCHANGED: `DBModel`'s method signatures / return shapes are
 * identical; this module is an INTERNAL execution substrate.
 */

// @implements COL-1
import 'reflect-metadata';
import {
  buildRoutingConfig,
  type PoolCloser,
  type ConnectionConfig,
  type ResolvedConnectionConfig,
  type PoolFactory,
  closeEach,
  writerConfigOf,
} from './connection-routing';
import { PooledAsyncContext } from './exec-context';
import {
  pgPoolFactory,
  mysqlPoolFactory,
  type PgTypesLike,
} from './makesql/pool-executor';
import { renderPlaceholders } from './makesql/handler';
import type { DialectName } from './dialect';
import type { Mysql2ConnectionOptions, PostgresConnectionOptions, Logger } from '../types';

// ── Connection wiring (setConfig → PooledAsyncContext over real pools) ──────────────────────────

/** A v1 `DBConfig`-shaped input (host/port/database/user/password + pool sizing + keepAlive). */
// @implements CONF-1, CONF-8, CONF-11, TX-6
export interface RuntimeDbConfig {
  readonly host?: string;
  readonly port?: number;
  readonly database?: string;
  readonly user?: string;
  readonly password?: string;
  readonly max?: number;
  /** Seconds allowed for getting a connection (v1 `DBConfig.timeout`). */
  readonly timeout?: number;
  /** Seconds a statement may run (v1 `DBConfig.queryTimeout`; postgres: absent or 0 ⇒ 30 s; mysql: absent or 0 ⇒ none). */
  readonly queryTimeout?: number;
  readonly idleTimeoutMillis?: number;
  readonly keepAlive?: boolean;
  readonly keepAliveInitialDelayMillis?: number;
  readonly mysql2?: Mysql2ConnectionOptions;
  readonly postgres?: PostgresConnectionOptions;
  /** Minimum pooled connections kept open (v1 `DBConfig.minPool`). */
  readonly minPool?: number;
  /** PG `search_path` (v1 `DBConfig.searchPath`). */
  readonly searchPath?: string;
  /** PostgreSQL: whether a repeated statement is prepared (v1 `DBConfig.preparedStatements`). */
  readonly preparedStatements?: boolean;
  readonly driver?: 'postgres' | 'mysql' | 'sqlite';
}

/** Options for {@link buildContextFromConfig} — reader/writer split (C3 / v1 parity). */
// @implements RW-1, RW-2
export interface RuntimeContextOptions {
  /** A distinct WRITER connection config (reader/writer replica split). Absent ⇒ reader === writer. */
  readonly writerConfig?: RuntimeDbConfig;
  /** Receives the statements of the pools, their errors and the failures of statements issued after a transaction (default: the `defaultLogger` of the drivers). */
  readonly logger?: Logger;
}

/** The assembled runtime context: the routed ctx, the dialect, and a closer. */
// @implements CONF-1, CONF-4
export interface RuntimeContext {
  /**
   * The Phase A-E execution context (routing + middleware + tx-pinning) over real pools. This IS the
   * async read/write seam every statement funnels through — a v1-built SELECT via `DBModel.execute`,
   * a v1-built write, and a generated module via
   * `bindAsync(leafHandlersAsync({ execAsync: ctx, dialect }))`.
   */
  readonly ctx: PooledAsyncContext;
  /** The compiled SQL dialect (`postgres` / `mysql`). */
  readonly dialect: DialectName;
  /** Shut every constructed pool (v1 `closeAllPools`). */
  readonly close: PoolCloser;
}

/** The v1 postgres `queryTimeout` default (30 s), in the scp contract unit (ms). */
// @implements TX-6
const PG_DEFAULT_QUERY_TIMEOUT_MS = 30000;

/** Map a {@link RuntimeDbConfig} to the C3 {@link ConnectionConfig} pool-construction knobs. */
// @implements CONF-8, CONF-11, TX-6
export function toConnectionConfig(config: RuntimeDbConfig): ConnectionConfig {
  return {
    ...(config.host !== undefined ? { host: config.host } : {}),
    ...(config.port !== undefined ? { port: config.port } : {}),
    ...(config.database !== undefined ? { database: config.database } : {}),
    ...(config.user !== undefined ? { user: config.user } : {}),
    ...(config.password !== undefined ? { password: config.password } : {}),
    // A `max` of 0 reaches the pool: `pg` reads it as 10, `mysql2` as no limit.
    ...(config.max !== undefined ? { maxPool: config.max } : {}),
    // The wait for a connection: absent ⇒ 30 s, 0 ⇒ no limit.
    ...(config.timeout !== undefined ? { connectTimeoutMillis: config.timeout * 1000 } : {}),
    ...(config.queryTimeout ? { queryTimeout: config.queryTimeout * 1000 } : {}),
    ...(config.idleTimeoutMillis !== undefined ? { idleTimeoutMillis: config.idleTimeoutMillis } : {}),
    ...(config.keepAlive !== undefined ? { keepAlive: config.keepAlive } : {}),
    ...(config.keepAliveInitialDelayMillis !== undefined ? { keepAliveInitialDelayMillis: config.keepAliveInitialDelayMillis } : {}),
    ...(config.mysql2 !== undefined ? { mysql2: config.mysql2 } : {}),
    ...(config.postgres !== undefined ? { postgres: config.postgres } : {}),
    ...(config.minPool !== undefined ? { minPool: config.minPool } : {}),
    ...(config.searchPath !== undefined ? { searchPath: config.searchPath } : {}),
    ...(config.preparedStatements !== undefined ? { preparedStatements: config.preparedStatements } : {}),
  };
}

/** Lazily `require` the pg module (optional peer dep). */
// @implements CONF-1
function requirePg(): { Pool: new (config: Record<string, unknown>) => { end?: () => Promise<void> }; types: PgTypesLike } {
  return require('pg');
}

/** Lazily `require` the mysql2/promise module (optional peer dep). */
// @implements CONF-1
function requireMysql2(): { createPool(config: Record<string, unknown>): { end?: () => Promise<void> } } {
  return require('mysql2/promise');
}

/**
 * A {@link PoolFactory} that builds the reader pool from the primary config and (when the setup asks
 * for `separateWriter`) the writer pool from `writerConfig` — a genuine reader/writer replica split on
 * distinct hosts. `buildRoutingConfig` calls this with the resolved config so sizing/keepAlive/de-box
 * options land at pool construction; the writer role overlays the `writerConfig` connection params.
 */
// @implements RW-1
function splitPoolFactory(baseFactory: PoolFactory, writerConfig: RuntimeDbConfig | undefined): PoolFactory {
  return (resolved: ResolvedConnectionConfig, role: 'reader' | 'writer') => {
    if (role === 'writer' && writerConfig !== undefined) {
      const overlaid = { ...resolved, ...toConnectionConfig(writerConfig) } as ResolvedConnectionConfig;
      return baseFactory(overlaid, 'writer');
    }
    return baseFactory(resolved, role);
  };
}

/**
 * Build a Phase A-E {@link PooledAsyncContext} + reader executor from a v1 `DBConfig` (the
 * `setConfig → ConnectionRegistry → pool` wiring). Constructs a REAL pg / mysql2 pool via
 * `buildRoutingConfig` + the driver pool factory (sizing/keepAlive applied at pool construction), wires
 * the default connection, and — when `writerConfig` is present — a distinct writer pool (reader/writer
 * replica split).
 *
 * `sqlite` is NOT routed here (it keeps the v1 in-proc path). Throws for an unsupported driver.
 */
// @implements CONF-1, RW-1, TX-6
export function buildContextFromConfig(config: RuntimeDbConfig, options: RuntimeContextOptions = {}): RuntimeContext {
  const driver = config.driver ?? 'postgres';
  if (driver === 'sqlite') {
    throw new Error('scp dbmodel-runtime: the sqlite dialect is not routed through the async SCP runtime (v1 in-proc path).');
  }
  const dialect: DialectName = driver === 'mysql' ? 'mysql' : 'postgres';

  const baseFactory: PoolFactory = dialect === 'mysql' ? mysqlPoolFactory(requireMysql2() as never, options.logger) : pgPoolFactory(requirePg() as never, options.logger);
  const writerConfig = options.writerConfig === undefined ? undefined : writerConfigOf(config, options.writerConfig);
  const hasWriter = writerConfig !== undefined;
  const built = buildRoutingConfig(
    [{
      config: {
        ...toConnectionConfig(config),
        driver,
        // v1 PostgresDriver: absent or 0 ⇒ 30 s `statement_timeout`. v1 MySQL had no server-side limit,
        // so MySQL keeps the scp default (0 ⇒ none) and only an explicit value is applied.
        ...(driver === 'postgres' && !config.queryTimeout ? { queryTimeout: PG_DEFAULT_QUERY_TIMEOUT_MS } : {}),
      },
      poolFactory: hasWriter ? splitPoolFactory(baseFactory, writerConfig) : baseFactory,
      separateWriter: hasWriter,
    }],
  );
  const ctx = new PooledAsyncContext(built.routing, undefined, options.logger);

  // The `ctx` (PooledAsyncContext) IS the async read/write seam — there is no separate reader executor.
  // The closer is REGISTERED as well as returned: a caller that drops its `RuntimeContext` without
  // awaiting `close()` (which `DBModel.setConfig` does on every reconfigure) would otherwise leak the
  // pools with no handle left to reach them. `closeAllScpRuntimes` is the drain.
  const runtime: RuntimeContext = {
    ctx,
    dialect,
    close: async () => {
      liveClosers.delete(built.close);
      await built.close();
    },
  };
  liveClosers.add(built.close);
  return runtime;
}

/**
 * Every pool set this module has constructed and not yet closed.
 *
 * The same shape `src/drivers/mysql.ts` uses for the v1 pools: the module that CREATES the pools owns
 * the registry that can close them. Without it, `closeAllPools()` closed the v1 caches only and the
 * routed SCP pools stayed open — `closeAllPools()` resolved in 0ms with three live sockets, and a
 * consumer process could not exit.
 */
// @implements CONF-4
const liveClosers = new Set<PoolCloser>();

/**
 * Bumped every time {@link closeAllScpRuntimes} closes the pools. `DBModel` caches its `RuntimeContext`
 * per (sub)class; that cache holds pools this generation counter invalidates — after a `closeAllPools()`,
 * a cached runtime points at a CLOSED pool, and the next op must rebuild rather than reuse it (#182). The
 * counter is the seam: the closer lives here (this module owns the pools), the cache lives on `DBModel`,
 * and they agree through this monotonically increasing token.
 */
// @implements CONF-4
let scpRuntimeGen = 0;

/** The current SCP-runtime generation; a cached runtime built at an older generation is stale (#182). */
// @implements CONF-4
export function scpRuntimeGeneration(): number {
  return scpRuntimeGen;
}

/**
 * Close every pool set {@link buildContextFromConfig} has constructed — including runtimes their owner
 * discarded without closing. Part of the v1 `closeAllPools()` teardown, alongside the per-driver caches.
 * Bumps {@link scpRuntimeGeneration} so `DBModel`'s cached runtimes rebuild instead of reusing a now-closed
 * pool (#182).
 */
// @implements CONF-4
export async function closeAllScpRuntimes(): Promise<void> {
  const closers = [...liveClosers];
  liveClosers.clear();
  scpRuntimeGen++;
  await closeEach(closers);
}

/**
 * Render a v1-built raw SQL string (with `?` placeholders) to the ctx dialect's placeholder form for
 * the escape-hatch seam path: `postgres` renumbers `?`→`$N` (string-literal-aware, via the SAME
 * `renderPlaceholders` the makesql render uses); `mysql` keeps `?`. v1's DBHandler did this `?`→`$N`
 * conversion on the imperative path — the SCP seam passes SQL verbatim to the driver, so the raw path
 * must renumber here to stay byte-equivalent. Phase F-2 (#105).
 */
// @implements SQL-1, RAW-2
export function renderRawSql(sql: string, dialect: DialectName): string {
  return renderPlaceholders(sql, dialect === 'postgres' ? 'postgres' : dialect === 'mysql' ? 'mysql' : 'sqlite');
}
