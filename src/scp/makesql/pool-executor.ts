/**
 * litedbmodel v2 SCP — the pooled PG connections of the async execution seam (#40).
 *
 * Concurrent executions each check out a DISTINCT pooled connection, so requests that run at the same time
 * do not wait for each other. The statements of ONE generated operation run one after the other. These
 * factories adapt a `pg.Pool` to {@link AsyncConnectionPool}; the statements they receive
 * are rendered already (`$N` for postgres) and their params flat.
 *
 * `pg` is an optional peer dependency loaded dynamically — importing this module does not
 * force it into a consumer that only uses the sync better-sqlite3 conformance path.
 */

import type { AsyncConnection, AsyncConnectionPool, CellParser, RowRecord, Rows } from '../exec-context';
import { bitsReader } from '../coltype';
import type { PostgresSslOptions } from '../../types';
import { type ConnectionConfig, type ResolvedConnectionConfig, type PoolFactory, type PoolCloser } from '../connection-routing';
import { LeasedClientGuard, guardIdlePoolErrors, pgInTransaction, type LeasedClientLike } from '../../connection-errors';
import { PREPARES, queryPg, type PgQueryable, type PgReadOptions } from '../../drivers/pg-statement';
import { defaultLogger, type Logger } from '../../drivers/types';
import { closeAfterRequestConnections } from '../../RequestScope';

// ── TS read-path driver de-box config (issue #59) ─────────────────────────────
// The read-path materializer (`materializeCell`) coerces each driver cell to the JS form its SQL
// column type declares (BIGINT→bigint, DATE→string, …). For that to be LOSSLESS the driver must
// hand the value over in a coercible form:
//   - PG: int8 (OID 20) already arrives as a STRING; DATE/TIMESTAMP/TIMESTAMPTZ arrive as a JS
//     Date by default (TZ-shifted). `configurePgDeboxTypeParsers` registers `pg` type parsers so
//     the date family arrives as its NATIVE TEXTUAL form (carrying TZ for timestamptz) — the
//     value-preserving string the materializer expects. This is a GLOBAL `pg` setting (pg has no
//     per-pool parser), applied once by the consumer that owns the pg import.

/** PG type OIDs for the integer family, the date/time family with its arrays, and JSON. */
// @implements COL-2, COL-3
const PG_OID = { INT2: 21, INT4: 23, INT8: 20, DATE: 1082, TIMESTAMP: 1114, TIMESTAMPTZ: 1184, TIME: 1083, TIMETZ: 1266, JSON: 114, JSONB: 3802, TEXT_ARRAY: 1009, DATE_ARRAY: 1182, TIMESTAMP_ARRAY: 1115, TIMESTAMPTZ_ARRAY: 1185 } as const;

/** The minimal `pg.types` surface: the parser of an OID, and the registration of one. */
// @implements COL-2
export interface PgTypesLike {
  getTypeParser(oid: number): (value: string) => unknown;
  setTypeParser(oid: number, parser: (value: string) => unknown): void;
}

/** Keeps the text of the driver. */
export const asString = (v: string): string => v;
/** Reads an integer column. */
export const asBigInt = (v: string): bigint => BigInt(v);

/** The arrays whose elements `pg` makes a `Date` of, in the time zone of the process. */
// @implements COL-2, COL-8
const PG_TIME_ARRAYS: ReadonlySet<number> = new Set([PG_OID.DATE_ARRAY, PG_OID.TIMESTAMP_ARRAY, PG_OID.TIMESTAMPTZ_ARRAY]);

/** The parsers that give a value as its column is declared. */
// @implements COL-2, COL-3, COL-8
const PG_DECLARED: ReadonlyMap<number, (text: string) => unknown> = new Map<number, (text: string) => unknown>([
  ...[PG_OID.INT2, PG_OID.INT4, PG_OID.INT8].map((oid) => [oid, asBigInt] as const),
  ...[PG_OID.DATE, PG_OID.TIMESTAMP, PG_OID.TIMESTAMPTZ, PG_OID.TIME, PG_OID.TIMETZ].map((oid) => [oid, asString] as const),
]);

/**
 * Register `pg` type parsers so the read-path de-box (issue #59) gets coercible values: the
 * DATE/TIMESTAMP/TIMESTAMPTZ/TIME family is returned as its NATIVE TEXTUAL string (NOT a JS Date),
 * honoring the `date→string` outType and carrying the TZ for timestamptz; and the int2/int4/int8 family
 * as a BigInt, the TS plane's `int` value model. Idempotent. Call ONCE, before building the pool, from
 * the consumer that owns the `pg` module (`import { types } from 'pg'; configurePgDeboxTypeParsers(types)`).
 *
 * WHY the GLOBAL parser (a documented, deliberate exception): `pg`'s default DATE parser builds a JS
 * `Date` at LOCAL midnight, which shifts the UTC CALENDAR DAY (e.g. `2026-07-14` → a Date whose UTC
 * day is `2026-07-13`). That loss happens INSIDE the driver, BEFORE the materializer sees the value —
 * so materializer-side coercion CANNOT recover the correct calendar day from the already-shifted
 * Date. Reading the native text (this parser) is the only lossless option, and `pg` exposes type
 * parsers only at module (process-global) scope. It is set ONCE at pool creation, not per read. The
 * materializer's `Date → ISO string` path remains as a defensive fallback for any driver/config that
 * still slips a Date through, but the correct-day guarantee for pg DATE comes from this parser.
 */

// @implements COL-2, COL-3, COL-8
export function configurePgDeboxTypeParsers(types: PgTypesLike): void {
  // An INTEGER column must arrive in bc's `int` value model, which on the TS plane is a BigInt. `pg`'s
  // defaults hand back a JS number for int2/int4 and a string for int8, and bc classifies a JS number as
  // FLOAT — so a column declared `Int` failed its outType check with `expected int, got float` on every
  // read. The OID says the column is an integer, so nothing is guessed from the value: a REAL column
  // whose value happens to be integral still arrives as a float. sqlite gets the same guarantee from
  // better-sqlite3's `safeIntegers`.
  for (const [oid, parse] of PG_DECLARED) types.setTypeParser(oid, parse);
  // An array of dates or times as the texts of its elements, as a column of one is its text.
  for (const oid of PG_TIME_ARRAYS) types.setTypeParser(oid, types.getTypeParser(PG_OID.TEXT_ARRAY));
}

// ── Phase A (#75): OWNED-connection pool adapters — the per-execution-ownership substrate ─────
//
// A statement outside a transaction is acquire-run-release on the pool. A TRANSACTION needs ONE owned connection
// held across BEGIN…COMMIT — the
// `AsyncConnectionPool` contract (`../exec-context`). These adapters expose a pg pool as
// that owned-connection pool so `withTransactionAsync` pins one connection per tx and concurrent
// transactions never share a connection.

/** A pg `Pool` that hands out an owned `PoolClient` (`connect()` → `release()`). */
// @implements REQ-2
export interface PgOwnedPoolLike {
  connect(): Promise<PgPoolClientLike>;
}
/** The pg `PoolClient`: parameterized `query`, and `release(destroy?)` back to the pool. */
// @implements TX-5
export interface PgPoolClientLike extends LeasedClientLike, PgQueryable {
  /** The parser `query` uses for a column type (`pg`'s `Client`). */
  getTypeParser?(oid: number, format?: string): (value: string) => unknown;
  /** What the server last said: `'I'` outside a transaction, `'T'` or `'E'` in one. An older `pg` does not keep it. */
  getTransactionStatus?(): string | null;
  release(destroy?: Error | boolean): void;
}

/** Each row of `rows`, a list of cells, made into what `record` makes of it, in the place of it. */
function modelsOf(rows: Rows, record: RowRecord, columns: readonly { readonly name: string }[], parse: readonly CellParser[]): Rows {
  const make = record.ofCells(columns.map((c) => c.name), parse) as (cells: unknown) => Rows[number];
  for (let i = 0; i < rows.length; i++) rows[i] = make(rows[i]);
  return rows;
}

/** The rows as the text of their cells, which a {@link RowRecord} is made of. */
const CELLS_AS_TEXT: PgReadOptions = { rowMode: 'array', types: { getTypeParser: () => asString } };

type PgParsing = Pick<PgPoolClientLike, 'getTypeParser'>;
const pgParserOf = (client: PgParsing) => (oid: number, format?: string): ((value: string) => unknown) =>
  PG_DECLARED.get(oid) ?? client.getTypeParser!(PG_TIME_ARRAYS.has(oid) ? PG_OID.TEXT_ARRAY : oid, format);


/** Reads a JSON document, and each time of an array, as its text. Per query: `pg`'s own parsers are the whole process's. */
// @implements COL-8
export function pgJsonAsText(client: PgParsing): PgReadOptions | undefined {
  const parserOf = pgParserOf(client);
  const textOf = (oid: number, format?: string) => (oid === PG_OID.JSON || oid === PG_OID.JSONB ? asString : parserOf(oid, format));
  return client.getTypeParser && { types: { getTypeParser: textOf } };
}

/** Adapt a pg `PoolClient` to the {@link AsyncConnection} seam (one owned connection). */
// @implements TX-13
function pgConnection(client: PgPoolClientLike, prepares: boolean): AsyncConnection {
  const parserOf = pgParserOf(client);
  const jsonAsText = pgJsonAsText(client);
  return {
    async execute(sql, params, as) {
      if (as?.record !== undefined) {
        const { rows, fields } = await queryPg(client, sql, params as unknown[], prepares, CELLS_AS_TEXT);
        // `pg` reads a type it has no parser for as its text.
        const text = client.getTypeParser!(0);
        const parse = fields!.map(({ dataTypeID }) => bitsReader(dataTypeID) ?? parserOf(dataTypeID)).map((p) => (p === text ? asString : p));
        return modelsOf(rows, as.record, fields!, parse);
      }
      const r = await queryPg(client, sql, params as unknown[], prepares, as?.json === 'text' && jsonAsText ? jsonAsText : undefined);
      return r.rows as Rows;
    },
    async run(sql, params) {
      const { rowCount, command } = await queryPg(client, sql, params as unknown[], prepares);
      const changes = rowCount ?? 0;
      return command === 'ROLLBACK' ? { changes, lastInsertRowid: 0, command } : { changes, lastInsertRowid: 0 };
    },
    inTransaction: () => pgInTransaction(client),
  };
}

/**
 * A connection that tells `logger` of its statements as the v1 drivers do: `SQL: <sql>` (debug) before each, and
 * `Query failed: <sql>` (error) with the failure. The pool adapters of both drivers hand out their connections in it
 * when they are given a logger, and the connections as they are otherwise (no work per statement).
 */
// @implements CONF-3
function loggedConnection(conn: AsyncConnection, logger: Logger): AsyncConnection {
  const logged = async <T>(sql: string, params: readonly unknown[], send: () => Promise<T>): Promise<T> => {
    logger.debug(`SQL: ${sql}`, params);
    try {
      return await send();
    } catch (error) {
      logger.error(`Query failed: ${sql}`, error);
      throw error;
    }
  };
  return {
    ...conn,
    execute: (sql, params, as) => logged(sql, params, () => conn.execute(sql, params, as)),
    run: (sql, params) => logged(sql, params, () => conn.run(sql, params)),
  };
}

/**
 * Adapt a pg `Pool` to the {@link AsyncConnectionPool} contract — `acquire` checks out an owned
 * `PoolClient`, `release` returns it (destroyed on a poisoned tx). Feed this to
 * `withTransactionAsync` for per-execution connection ownership. A given `logger` receives the statements
 * ({@link loggedConnection}); it, or the `defaultLogger`, the errors of a leased client. Each client's
 * connection is made at its first lease and handed out at every later one.
 */
// @implements TX-4, TX-5, CONF-13
export function pgConnectionPool(pool: PgOwnedPoolLike, logger?: Logger, { preparedStatements = PREPARES }: Pick<ConnectionConfig, 'preparedStatements'> = {}): AsyncConnectionPool {
  type Lease = { readonly client: PgPoolClientLike; readonly conn: AsyncConnection; readonly guard: LeasedClientGuard };
  const byClient = new WeakMap<PgPoolClientLike, Lease>();
  const byConn = new WeakMap<AsyncConnection, Lease>();
  return {
    async acquire() {
      const client = await pool.connect();
      let lease = byClient.get(client);
      if (lease === undefined) {
        const conn = logger === undefined ? pgConnection(client, preparedStatements) : loggedConnection(pgConnection(client, preparedStatements), logger);
        lease = { client, conn, guard: new LeasedClientGuard(client, logger ?? defaultLogger) };
        byClient.set(client, lease);
        byConn.set(conn, lease);
      }
      // pg-pool detaches its idle 'error' listener while the client is leased: receive it here.
      lease.guard.lease();
      return lease.conn;
    },
    async release(conn, destroy) {
      const lease = byConn.get(conn);
      lease?.client.release(lease.guard.settle(destroy === true));
    },
  };
}

// ── Phase C (#87): driver POOL FACTORIES — sizing/keepAlive applied at construction ───────────
//
// `buildRoutingConfig` (connection-routing.ts) OWNS pool construction so the C3 config's CONSTRUCTION
// knobs — pool sizing (`minPool`/`maxPool`) + `keepAlive`/`keepAliveInitialDelayMillis` — reach the
// real driver at `new pg.Pool({ max, … })` time (a
// pre-built pool can no longer accept them). These factories map a {@link ResolvedConnectionConfig}
// to the driver's pool options and return the owned-connection {@link AsyncConnectionPool} adapter +
// a closer. The configured sizing is thus the SOLE source of the pool cap. Session knobs
// that PostgreSQL takes at the connection startup (statement_timeout, search_path) are pool options too.

/** A pg `Pool` the factory constructs: owned-connection surface + `end()` (the closer). */
// @implements CONF-4, TX-5-1
export type PgOwnedPoolWithEnd = PgOwnedPoolLike & { end(): Promise<void>; on(event: 'error', listener: (err: Error) => void): unknown };

/** The `pg` module surface the pool factory needs: an OWNED-connection `Pool` ctor + `types`. */
// @implements CONF-8
export interface PgFactoryModuleLike {
  Pool: new (config: Record<string, unknown>) => PgOwnedPoolWithEnd;
  types: PgTypesLike;
}

/**
 * `postgres.ssl` as the `ssl` of `pg`, which then asks for TLS whatever `PGSSLMODE` says and fails on a server
 * without it. `host` is what the certificate is checked against: not every `pg` of the peer range passes it on, and
 * Node.js then checks an IP address as the name `localhost`. `rejectUnauthorized` is written, so `NODE_TLS_REJECT_UNAUTHORIZED` does
 * not turn the check off.
 */
// @implements CONF-5
function pgSslOptions({ ca, cert, key, rejectUnauthorized, verifyIdentity }: PostgresSslOptions, host: string | undefined): Record<string, unknown> {
  return {
    ...(host !== undefined ? { host } : {}),
    ...(ca !== undefined ? { ca } : {}),
    ...(cert !== undefined ? { cert } : {}),
    ...(key !== undefined ? { key } : {}),
    rejectUnauthorized: rejectUnauthorized !== false,
    ...(verifyIdentity === false ? { checkServerIdentity: () => undefined } : {}),
  };
}

/**
 * The `pg` options that say where to connect and what the connection is made with: the connection target, and the
 * `search_path` as an option of the connection startup (no statement is run for it). The v1 driver
 * (`src/drivers/postgres.ts`) and {@link pgPoolFactory} both build their pools on it and add their sizing.
 */
// @implements CONF-8, CONF-5
export function pgConnectionOptions(
  config: Pick<ResolvedConnectionConfig, 'host' | 'port' | 'database' | 'user' | 'password' | 'searchPath' | 'postgres'>,
): Record<string, unknown> {
  return {
    ...(config.host !== undefined ? { host: config.host } : {}),
    ...(config.port !== undefined ? { port: config.port } : {}),
    ...(config.database !== undefined ? { database: config.database } : {}),
    ...(config.user !== undefined ? { user: config.user } : {}),
    ...(config.password !== undefined ? { password: config.password } : {}),
    // libpq's options syntax: a whitespace character or a backslash in a value is preceded by a backslash.
    ...(config.searchPath !== undefined ? { options: `-c search_path=${config.searchPath.replace(/[\s\\]/g, (c) => `\\${c}`)}` } : {}),
    ...(config.postgres?.ssl ? { ssl: pgSslOptions(config.postgres.ssl, config.host) } : {}),
  };
}

/**
 * A {@link PoolFactory} for `pg`: constructs a `new pg.Pool(...)` from a {@link ResolvedConnectionConfig},
 * applying the pool SIZING (`max` = `maxPool`, `min` = `minPool`) and `keepAlive` /
 * `keepAliveInitialDelayMillis` AT CONSTRUCTION — the config is the sole source of the cap. Connection
 * target and the `search_path` come from {@link pgConnectionOptions}. Registers the read-path de-box
 * type parsers (issue #59, global, idempotent) once. Returns the owned-connection adapter + closer (which first gives the current request's connections back, `closeAfterRequestConnections`).
 *
 * `role` is accepted for the reader/writer replica split; the caller may vary host per role via the
 * config it passes. `Pool` is the `pg.Pool` ctor (peer dep, passed in — this module imports no driver).
 */
// @implements CONF-8, CONF-11, CONF-4, TX-6, TX-5-1
export function pgPoolFactory(pg: PgFactoryModuleLike, logger?: Logger): PoolFactory {
  return (config: ResolvedConnectionConfig, _role: 'reader' | 'writer'): { pool: AsyncConnectionPool; close: PoolCloser } => {
    // `pg` sends `client_encoding=UTF8` in every startup and reads text as UTF-8.
    if (config.charset !== undefined && !/^utf-?8$/i.test(config.charset)) {
      throw new Error(`charset '${config.charset}' is not supported on PostgreSQL: the pg driver sends and reads UTF8 only`);
    }
    configurePgDeboxTypeParsers(pg.types);
    const pool = new pg.Pool({
      ...pgConnectionOptions(config),
      // SIZING (construction knob): the config is the sole source of the cap.
      max: config.maxPool,
      min: config.minPool,
      // pg-pool bounds BOTH a new connection and the wait for a free one with this one limit.
      connectionTimeoutMillis: config.connectTimeoutMillis,
      idleTimeoutMillis: config.idleTimeoutMillis,
      // Server-side statement timeout, sent in the connection startup (no per-statement SET/RESET).
      ...(config.queryTimeout > 0 ? { statement_timeout: config.queryTimeout } : {}),
      // keepAlive (construction knob): TCP keepalive for serverless/long-idle connections.
      keepAlive: config.keepAlive,
      ...(config.keepAlive ? { keepAliveInitialDelayMillis: config.keepAliveInitialDelayMillis } : {}),
    });
    guardIdlePoolErrors(pool, logger ?? defaultLogger);
    return { pool: pgConnectionPool(pool, logger, config), close: () => closeAfterRequestConnections(() => pool.end()) };
  };
}
